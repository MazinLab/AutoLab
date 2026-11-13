"""Batch fabrication step entry.

Steps are often transcribed after the fact, many at once and for several
wafers that went through the same flow. Each step still goes through
``create_entity`` so events, attribution, and validation match a single
create; the caller's transaction makes the batch all or nothing.
"""

from __future__ import annotations

import uuid

from sqlalchemy import func
from sqlmodel import Session, select

from labcore.models.base import EntityRegistry
from labcore.models.edges import ProvenanceEdge, RelationType
from labcore.models.entities import FabStep
from labcore.service import create_entity

MAX_BATCH_STEPS = 1000  # wafers x steps; one transaction, one request


class TargetNotFoundError(LookupError):
    pass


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
