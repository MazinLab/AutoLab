"""Fabrication flows: batch step entry, copying a flow, and bulk editing.

Steps are often transcribed after the fact, many at once and for several
wafers that went through the same flow, and the next wafer usually repeats
most of the last one's flow. Every write still goes through
``create_entity``/``update_entity``/``delete_entity`` so events,
attribution, and validation match single edits; the caller's transaction
makes each operation all or nothing.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from sqlalchemy import func, update
from sqlmodel import Session, select

from labcore.lineage import add_edge, remove_edge
from labcore.models.base import EntityRegistry
from labcore.models.edges import ProvenanceEdge, RelationType
from labcore.models.entities import FabStep
from labcore.service import (
    _split_payload,
    _validate_typed_payload,
    create_entity,
    delete_entity,
    update_entity,
)

MAX_BATCH_STEPS = 1000  # wafers x steps; one transaction, one request


class TargetNotFoundError(LookupError):
    pass


class FlowNotEmptyError(ValueError):
    """Copying onto a wafer that already has steps would interleave two flows."""


class StaleFlowError(RuntimeError):
    """The wafer's steps changed after the client loaded them."""


def _parse_id(value: object, field: str) -> uuid.UUID:
    try:
        return uuid.UUID(str(value))
    except ValueError:
        raise ValueError(f"{field} must be a UUID, got {value!r}") from None


def _require_types(session: Session, ids: set[uuid.UUID], entity_type: str) -> None:
    found = dict(
        session.exec(
            select(EntityRegistry.id, EntityRegistry.entity_type).where(
                EntityRegistry.id.in_(ids)  # type: ignore[attr-defined]
            )
        ).all()
    )
    missing = sorted(str(i) for i in ids - found.keys())
    if missing:
        raise TargetNotFoundError(f"unknown {entity_type} id(s): {', '.join(missing)}")
    wrong = sorted(str(i) for i, etype in found.items() if etype != entity_type)
    if wrong:
        raise ValueError(f"not a {entity_type}: {', '.join(wrong)}")


def _lock_wafers(session: Session, wafer_ids: set[uuid.UUID]) -> None:
    """Serialize changes to these wafers' flows until the transaction ends,
    so two writers cannot both see the same membership or next index.

    Postgres row locks in id order; SQLite has a single writer. NO KEY
    UPDATE, because the foreign key check of any edge to the wafer takes
    KEY SHARE: a plain FOR UPDATE would deadlock against a single step
    create that holds the accession counter and waits on that check.
    """
    session.exec(
        select(EntityRegistry.id)
        .where(EntityRegistry.id.in_(wafer_ids))  # type: ignore[attr-defined]
        .order_by(EntityRegistry.id)
        .with_for_update(key_share=True)
    ).all()


def _same(a: object, b: object) -> bool:
    """JSON equality: True is not 1, and a missing key is not a null one.
    1 and 1.0 stay equal, since JSON does not tell them apart either."""
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(map(_same, a, b))
    return isinstance(a, bool) == isinstance(b, bool) and a == b


def next_step_indices(session: Session, wafer_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    """Wafer -> the index a new step would take: one past the highest
    existing step, or 1 on a fresh wafer (the Fab Step form's suggestion)."""
    rows = session.exec(
        select(ProvenanceEdge.dst_id, func.max(FabStep.step_index))
        .join(FabStep, FabStep.id == ProvenanceEdge.src_id)  # type: ignore[arg-type]
        .where(
            ProvenanceEdge.relation == RelationType.REFERS_TO,
            ProvenanceEdge.dst_id.in_(wafer_ids),  # type: ignore[attr-defined]
        )
        .group_by(ProvenanceEdge.dst_id)
    ).all()
    highest = dict(rows)
    return {w: highest[w] + 1 if w in highest else 1 for w in wafer_ids}


def create_fab_steps(
    session: Session,
    wafer_ids: list[object],
    steps: list[object],
    actor_id: uuid.UUID | None = None,
    *,
    source_key: str | None = None,
) -> list[dict]:
    """Create every step on every wafer, in order.

    A step may carry ``recipe_id``, ``instrument_id``, and ``step_index``;
    everything else is the fab_step payload (performed_at, params, body,
    name, and overflow into extra). An omitted step_index continues from
    the wafer's highest index so far, counting steps earlier in the batch.
    Returns [{"wafer_id", "steps": [created fab_step, ...]}] in wafer order.

    With a source_key each step gets ``<source_key>:<wafer_id>:<position>``,
    so a retried batch (response lost after commit) returns the original
    steps through create_entity's idempotent replay instead of duplicating.
    """
    if not isinstance(wafer_ids, list) or not wafer_ids:
        raise ValueError("wafer_ids must be a non-empty list")
    if not isinstance(steps, list) or not steps:
        raise ValueError("steps must be a non-empty list")
    if not all(isinstance(step, dict) for step in steps):
        raise ValueError("each step must be an object")
    wafers = list(dict.fromkeys(_parse_id(w, "wafer_ids") for w in wafer_ids))
    if len(wafers) * len(steps) > MAX_BATCH_STEPS:
        raise ValueError(
            f"batch would create {len(wafers) * len(steps)} steps; the limit is {MAX_BATCH_STEPS}"
        )

    specs = []  # (fab_step payload, step_index or None, links)
    recipes: set[uuid.UUID] = set()
    instruments: set[uuid.UUID] = set()
    for step in steps:
        payload = dict(step)
        step_index = payload.pop("step_index", None)
        recipe = payload.pop("recipe_id", None)
        instrument = payload.pop("instrument_id", None)
        links = []
        if recipe is not None:
            recipe = _parse_id(recipe, "recipe_id")
            recipes.add(recipe)
            links.append({"relation": "refers_to", "dst_id": recipe})
        if instrument is not None:
            instrument = _parse_id(instrument, "instrument_id")
            instruments.add(instrument)
            links.append({"relation": "performed_on", "dst_id": instrument})
        specs.append((payload, step_index, links))
    _require_types(session, set(wafers), "wafer")
    if recipes:
        _require_types(session, recipes, "fab_recipe")
    if instruments:
        _require_types(session, instruments, "instrument")

    _lock_wafers(session, set(wafers))
    next_index = next_step_indices(session, wafers)
    created = []
    for wafer_id in wafers:
        wafer_steps = []
        for position, (payload, step_index, links) in enumerate(specs):
            index = next_index[wafer_id] if step_index is None else step_index
            step = create_entity(
                session,
                "fab_step",
                {**payload, "step_index": index},
                actor_id,
                links=[{"relation": "refers_to", "dst_id": wafer_id}, *links],
                source_key=None if source_key is None else f"{source_key}:{wafer_id}:{position}",
            )
            next_index[wafer_id] = max(next_index[wafer_id], step["step_index"] + 1)
            wafer_steps.append(step)
        created.append({"wafer_id": wafer_id, "steps": wafer_steps})
    return created


def flow_steps(session: Session, wafer_id: uuid.UUID) -> list[tuple[FabStep, EntityRegistry]]:
    """The wafer's steps in flow order.

    step_index is the crew's ordering; when the step really happened (else
    when it was recorded) breaks ties, so a re-run of the same index keeps a
    stable, meaningful position.
    """
    rows = session.exec(
        select(FabStep, EntityRegistry)
        .join(EntityRegistry, EntityRegistry.id == FabStep.id)  # type: ignore[arg-type]
        .join(ProvenanceEdge, ProvenanceEdge.src_id == FabStep.id)  # type: ignore[arg-type]
        .where(
            ProvenanceEdge.dst_id == wafer_id,
            ProvenanceEdge.relation == RelationType.REFERS_TO,
        )
    ).all()
    return sorted(
        rows,
        key=lambda row: (
            row[0].step_index,
            row[0].performed_at or row[1].created_at,
            row[1].created_at,
            row[1].id,
        ),
    )


@dataclass
class StepLinks:
    recipe: uuid.UUID | None = None
    instrument: uuid.UUID | None = None
    copied_from: uuid.UUID | None = None


def step_links(session: Session, step_ids: set[uuid.UUID]) -> dict[uuid.UUID, StepLinks]:
    """Each step's recipe, machine, and the step it was copied from.

    A step refers_to its wafer, its recipe, and (for a copy) its source step
    with the same relation, so the target's type tells them apart.
    """
    links = {step_id: StepLinks() for step_id in step_ids}
    if not step_ids:
        return links
    rows = session.exec(
        select(ProvenanceEdge.src_id, ProvenanceEdge.relation, ProvenanceEdge.dst_id, EntityRegistry.entity_type)
        .join(EntityRegistry, EntityRegistry.id == ProvenanceEdge.dst_id)  # type: ignore[arg-type]
        .where(
            ProvenanceEdge.src_id.in_(step_ids),  # type: ignore[attr-defined]
            ProvenanceEdge.relation.in_([RelationType.REFERS_TO, RelationType.PERFORMED_ON]),  # type: ignore[attr-defined]
        )
    ).all()
    for src, relation, dst, entity_type in rows:
        match relation, entity_type:
            case RelationType.REFERS_TO, "fab_recipe":
                links[src].recipe = dst
            case RelationType.PERFORMED_ON, "instrument":
                links[src].instrument = dst
            case RelationType.REFERS_TO, "fab_step":
                links[src].copied_from = dst
    return links


def unchanged_copies(session: Session, links: dict[uuid.UUID, StepLinks]) -> set[uuid.UUID]:
    """Copied steps whose recipe, machine, params, and notes still match
    their source: the ones that may still carry the old wafer's values."""
    sources = {link.copied_from for link in links.values() if link.copied_from}
    if not sources:
        return set()
    source_links = step_links(session, sources)
    rows = {
        step.id: step
        for step in session.exec(
            select(FabStep).where(FabStep.id.in_(sources | set(links)))  # type: ignore[attr-defined]
        ).all()
    }

    def content(step_id: uuid.UUID, link: StepLinks) -> tuple:
        step = rows[step_id]
        return (link.recipe, link.instrument, step.recipe, step.name, step.params, step.body)

    return {
        step_id
        for step_id, link in links.items()
        if link.copied_from in rows
        and step_id in rows
        and _same(list(content(step_id, link)), list(content(link.copied_from, source_links[link.copied_from])))
    }


def _step_link_specs(wafer_id: uuid.UUID, recipe: uuid.UUID | None, instrument: uuid.UUID | None) -> list[dict]:
    links = [{"relation": "refers_to", "dst_id": wafer_id}]
    if recipe is not None:
        links.append({"relation": "refers_to", "dst_id": recipe})
    if instrument is not None:
        links.append({"relation": "performed_on", "dst_id": instrument})
    return links


def copy_fab_flow(
    session: Session,
    source_wafer_id: object,
    target_wafer_id: object,
    actor_id: uuid.UUID | None = None,
    *,
    source_key: str | None = None,
) -> None:
    """Give an empty wafer a copy of another wafer's steps.

    Each copy keeps the step number, recipe, machine, params, and notes but
    not the performed date (it has not happened to this wafer yet), and
    refers_to the step it came from, so copied notes stay traceable to the
    wafer they were written for.
    """
    source = _parse_id(source_wafer_id, "source_wafer_id")
    target = _parse_id(target_wafer_id, "target wafer id")
    if source == target:
        raise ValueError("a wafer cannot copy its own fab flow")
    _require_types(session, {source, target}, "wafer")
    _lock_wafers(session, {target})
    key = None if source_key is None else f"{source_key}:copy:{target}"
    if key is not None and _key_used(session, f"{key}:0"):
        return  # committed earlier; its response was lost
    if flow_steps(session, target):
        raise FlowNotEmptyError("the target wafer already has fab steps")
    steps = flow_steps(session, source)
    if not steps:
        raise ValueError("the source wafer has no fab steps")
    links = step_links(session, {step.id for step, _ in steps})
    copied_fields = set(FabStep.model_fields) - {"id", "extra", "performed_at"}
    for position, (step, _) in enumerate(steps):
        link = links[step.id]
        create_entity(
            session,
            "fab_step",
            {**{field: getattr(step, field) for field in copied_fields}, "extra": step.extra},
            actor_id,
            links=[
                *_step_link_specs(target, link.recipe, link.instrument),
                {"relation": "refers_to", "dst_id": step.id},
            ],
            source_key=None if key is None else f"{key}:{position}",
        )


def _key_used(session: Session, source_key: str) -> bool:
    return session.exec(
        select(EntityRegistry.id).where(EntityRegistry.source_key == source_key)
    ).first() is not None


_UNSET = object()


def _optional_id(row: dict, key: str) -> object:
    value = row.pop(key, _UNSET)
    return value if value is _UNSET or value is None else _parse_id(value, key)


def _set_link(
    session: Session,
    step_id: uuid.UUID,
    relation: RelationType,
    old: uuid.UUID | None,
    new: uuid.UUID | None,
    actor_id: uuid.UUID | None,
) -> None:
    if old is not None:
        remove_edge(session, step_id, relation, old, actor_id=actor_id)
    if new is not None:
        add_edge(session, step_id, relation, new, actor_id=actor_id)


def edit_fab_flow(
    session: Session,
    wafer_id: object,
    steps: list[object],
    deleted: list[object],
    actor_id: uuid.UUID | None = None,
    *,
    source_key: str | None = None,
) -> None:
    """Make the wafer's flow match ``steps``: edit, add, and delete at once.

    ``steps`` is the complete desired flow. A row with ``id`` and ``version``
    is an existing step; ``recipe_id``/``instrument_id`` set its links and
    the rest is its payload. A row without ``id`` is a new step and needs a
    ``step_index``. ``deleted`` lists ``{"id", "version"}`` of steps to drop.

    Every current step must be accounted for, else StaleFlowError: someone
    added or removed steps since the client loaded them. An existing step
    whose sent values equal its current ones is not written at all, so only
    steps the client actually changes are version-checked. Keys a row omits
    are left as they are.

    A resend after a lost response is safe. If the request inserted steps,
    their keys show it committed and the flow is returned untouched;
    otherwise its edits are no-ops or stale (412) and its deletions are gone.
    """
    wafer = _parse_id(wafer_id, "wafer id")
    _require_types(session, {wafer}, "wafer")
    _lock_wafers(session, {wafer})
    if not isinstance(steps, list) or not all(isinstance(row, dict) for row in steps):
        raise ValueError("steps must be a list of objects")
    if not isinstance(deleted, list) or not all(isinstance(row, dict) for row in deleted):
        raise ValueError("deleted must be a list of objects")

    rows = []  # (position, step id or None, version, recipe, instrument, payload)
    recipes: set[uuid.UUID] = set()
    instruments: set[uuid.UUID] = set()
    for position, row in enumerate(steps):
        payload = dict(row)
        step_id = _optional_id(payload, "id")
        version = payload.pop("version", None)
        recipe = _optional_id(payload, "recipe_id")
        instrument = _optional_id(payload, "instrument_id")
        if step_id is _UNSET or step_id is None:
            step_id = None
            if "step_index" not in payload:
                raise ValueError(f"new step {position + 1} needs a step_index")
        elif type(version) is not int:
            raise ValueError(f"step {position + 1} needs the version it was loaded at")
        if isinstance(recipe, uuid.UUID):
            recipes.add(recipe)
        if isinstance(instrument, uuid.UUID):
            instruments.add(instrument)
        rows.append((position, step_id, version, recipe, instrument, payload))
    drops = {}
    for row in deleted:
        drop_id = _parse_id(row.get("id"), "deleted id")
        if type(row.get("version")) is not int:
            raise ValueError("each deleted step needs the version it was loaded at")
        if drop_id in drops:
            raise ValueError("each step may appear once, in steps or in deleted")
        drops[drop_id] = row["version"]
    kept = [step_id for _, step_id, *_ in rows if step_id is not None]
    if len(set(kept)) != len(kept) or set(kept) & drops.keys():
        raise ValueError("each step may appear once, in steps or in deleted")
    if recipes:
        _require_types(session, recipes, "fab_recipe")
    if instruments:
        _require_types(session, instruments, "instrument")
    key = None if source_key is None else f"{source_key}:flow:{wafer}"
    inserts = [position for position, step_id, *_ in rows if step_id is None]
    if key is not None and inserts and _key_used(session, f"{key}:{inserts[0]}"):
        return  # committed earlier; its response was lost

    current = {step.id: (step, reg) for step, reg in flow_steps(session, wafer)}
    # A kept step that is gone or no longer this wafer's was deleted or
    # unlinked meanwhile (a client cannot tell the two apart): reload.
    if any(step_id not in current for step_id in kept):
        raise StaleFlowError("a step left this wafer's flow after it was loaded")
    foreign = [str(i) for i in drops if i not in current and session.get(EntityRegistry, i) is not None]
    if foreign:
        raise StaleFlowError(f"not steps of this wafer: {', '.join(foreign)}")
    if set(current) - set(kept) - drops.keys():
        raise StaleFlowError("steps were added after the flow was loaded")

    for drop_id, version in drops.items():
        if drop_id not in current:
            continue  # already gone: an earlier attempt of this request deleted it
        # Claim the version atomically: a concurrent edit after the flow was
        # read must not be deleted unseen.
        claimed = session.exec(
            update(EntityRegistry)
            .where(EntityRegistry.id == drop_id, EntityRegistry.version == version)
            .values(version=version + 1)
        )
        if claimed.rowcount == 0:
            raise StaleFlowError("a step to delete was changed after the flow was loaded")
        delete_entity(session, drop_id, actor_id, expect_type="fab_step")

    links = step_links(session, set(kept))
    for position, step_id, version, recipe, instrument, payload in rows:
        if step_id is None:
            create_entity(
                session,
                "fab_step",
                payload,
                actor_id,
                links=_step_link_specs(
                    wafer,
                    None if recipe is _UNSET else recipe,
                    None if instrument is _UNSET else instrument,
                ),
                source_key=None if key is None else f"{key}:{position}",
            )
            continue
        step = current[step_id][0]
        typed, extra = _split_payload(FabStep, payload)
        typed = _validate_typed_payload(FabStep, typed, require_required_fields=False)
        patch = {field: payload[field] for field, value in typed.items() if not _same(getattr(step, field), value)}
        changed_extra = {
            name: value
            for name, value in extra.items()
            if name not in step.extra or not _same(step.extra[name], value)
        }
        if changed_extra:
            patch["extra"] = changed_extra
        link = links[step_id]
        relink = [
            (relation, old, new)
            for relation, old, new in [
                (RelationType.REFERS_TO, link.recipe, recipe),
                (RelationType.PERFORMED_ON, link.instrument, instrument),
            ]
            if new is not _UNSET and new != old
        ]
        if not patch and not relink:
            continue
        for relation, old, new in relink:
            _set_link(session, step_id, relation, old, new, actor_id)
        # Also for a link-only change: the version then tracks every edit,
        # so a concurrent editor of the same step gets a conflict. A stale
        # version raises here and the caller's rollback undoes the relink.
        update_entity(session, step_id, patch, actor_id, expect_type="fab_step", expected_version=version)
