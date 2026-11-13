"""The project matrix: fab parameters beside measured results.

One row per wafer and per device in a project; a device row follows its
parent wafer (its ``derived_from`` wafer) and inherits that wafer's
values, overlaid by its own. Cells name the record that supplied them so
the UI can link back.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable

from sqlmodel import Session, SQLModel, or_, select

from labcore.models.base import EntityRegistry
from labcore.models.edges import ProvenanceEdge, RelationType
from labcore.models.entities import (
    AnalysisRun,
    Device,
    FabRecipe,
    FabStep,
    MeasurementRun,
    Note,
    Wafer,
)
from labcore.projects import _require_project

GROUPS = ("fab", "wafer_measurement", "device_measurement", "analysis")

Values = dict[str, dict]  # column key -> {"value", "source"}


def _ref(reg: EntityRegistry) -> dict:
    return {"id": str(reg.id), "accession": reg.accession}


def _referrers(
    session: Session, cls: type[SQLModel], dst_ids: Iterable[uuid.UUID]
) -> list[tuple[uuid.UUID, EntityRegistry, SQLModel]]:
    """(referred id, registry, row) for every ``cls`` record that refers_to one of dst_ids."""
    return list(
        session.exec(
            select(ProvenanceEdge.dst_id, EntityRegistry, cls)
            .join(EntityRegistry, EntityRegistry.id == ProvenanceEdge.src_id)  # type: ignore[arg-type]
            .join(cls, cls.id == EntityRegistry.id)  # type: ignore[attr-defined]
            .where(
                ProvenanceEdge.relation == RelationType.REFERS_TO,
                ProvenanceEdge.dst_id.in_(list(dst_ids)),  # type: ignore[attr-defined]
            )
        ).all()
    )


def _rows_of(
    session: Session, cls: type[SQLModel], where
) -> list[tuple[EntityRegistry, SQLModel]]:
    return list(
        session.exec(
            select(EntityRegistry, cls)
            .join(cls, cls.id == EntityRegistry.id)  # type: ignore[attr-defined]
            .where(where)
            .order_by(EntityRegistry.created_at, EntityRegistry.id)  # type: ignore[arg-type]
        ).all()
    )


def _parent_wafers(
    session: Session, device_ids: list[uuid.UUID]
) -> dict[uuid.UUID, tuple[EntityRegistry, Wafer]]:
    """Device -> its derived_from wafer (earliest link wins)."""
    rows = session.exec(
        select(ProvenanceEdge.src_id, EntityRegistry, Wafer)
        .join(EntityRegistry, EntityRegistry.id == ProvenanceEdge.dst_id)  # type: ignore[arg-type]
        .join(Wafer, Wafer.id == EntityRegistry.id)  # type: ignore[arg-type]
        .where(
            ProvenanceEdge.relation == RelationType.DERIVED_FROM,
            ProvenanceEdge.src_id.in_(device_ids),  # type: ignore[attr-defined]
        )
        .order_by(ProvenanceEdge.created_at, ProvenanceEdge.id)  # type: ignore[arg-type]
    ).all()
    parents: dict[uuid.UUID, tuple[EntityRegistry, Wafer]] = {}
    for device_id, reg, wafer in rows:
        parents.setdefault(device_id, (reg, wafer))
    return parents


class _Matrix:
    def __init__(self) -> None:
        self.values: dict[uuid.UUID, Values] = {}
        # column key -> (group, label, sort key within the group)
        self.columns: dict[str, tuple[str, str, tuple]] = {}

    def put(
        self,
        entity_id: uuid.UUID,
        key: str,
        group: str,
        label: str,
        value: object,
        source: EntityRegistry,
        order: tuple = (),
    ) -> None:
        """Later puts win, so callers feed records oldest first."""
        self.values.setdefault(entity_id, {})[key] = {"value": value, "source": _ref(source)}
        if key not in self.columns or order < self.columns[key][2]:
            self.columns[key] = (group, label, order)


def _fab(session: Session, matrix: _Matrix, wafer_ids: set[uuid.UUID]) -> None:
    steps = _referrers(session, FabStep, wafer_ids)
    recipes = {
        step_id: (recipe_id, name)
        for step_id, recipe_id, name in session.exec(
            select(ProvenanceEdge.src_id, FabRecipe.id, FabRecipe.name)
            .join(FabRecipe, FabRecipe.id == ProvenanceEdge.dst_id)  # type: ignore[arg-type]
            .where(
                ProvenanceEdge.relation == RelationType.REFERS_TO,
                ProvenanceEdge.src_id.in_([reg.id for _, reg, _ in steps]),  # type: ignore[attr-defined]
            )
        ).all()
    }
    # Highest step_index last, so a recipe re-run overwrites the earlier run.
    steps.sort(
        key=lambda r: (r[2].step_index, r[2].performed_at or r[1].created_at, r[1].created_at, r[1].id)
    )
    for wafer_id, reg, step in steps:
        if reg.id in recipes:
            recipe_id, recipe_name = recipes[reg.id]
            stem, prefix = f"fab:{recipe_id}", recipe_name
        else:
            stem, prefix = f"fab:step:{step.step_index}", f"step {step.step_index}"
        for param, value in step.params.items():
            matrix.put(
                wafer_id,
                f"{stem}:{param}",
                "fab",
                f"{prefix}: {param}",
                value,
                reg,
                (step.step_index, prefix, param),
            )


def _results(
    matrix: _Matrix,
    records: list[tuple[uuid.UUID, EntityRegistry, SQLModel]],
    group: str,
    keep: set[uuid.UUID],
) -> None:
    for entity_id, reg, record in records:
        if entity_id in keep:
            for key, value in record.results.items():
                matrix.put(entity_id, f"{group}:{key}", group, key, value, reg, (key,))


def _measurements(
    session: Session, matrix: _Matrix, wafer_ids: set[uuid.UUID], device_ids: set[uuid.UUID]
) -> None:
    runs = _referrers(session, MeasurementRun, wafer_ids | device_ids)
    runs.sort(key=lambda r: (r[2].started_at or r[1].created_at, r[1].created_at, r[1].id))
    _results(matrix, runs, "wafer_measurement", wafer_ids)
    _results(matrix, runs, "device_measurement", device_ids)


def _analyses(session: Session, matrix: _Matrix, entity_ids: set[uuid.UUID]) -> None:
    experiments = select(Note.id).where(Note.template == "Experiment")
    measurements = select(MeasurementRun.id)
    sources: dict[uuid.UUID, set[uuid.UUID]] = {}
    for src_id, dst_id in session.exec(
        select(ProvenanceEdge.src_id, ProvenanceEdge.dst_id).where(
            ProvenanceEdge.relation == RelationType.REFERS_TO,
            ProvenanceEdge.dst_id.in_(entity_ids),  # type: ignore[attr-defined]
            or_(
                ProvenanceEdge.src_id.in_(experiments),  # type: ignore[attr-defined]
                ProvenanceEdge.src_id.in_(measurements),  # type: ignore[attr-defined]
            ),
        )
    ).all():
        sources.setdefault(src_id, set()).add(dst_id)
    rows = session.exec(
        select(ProvenanceEdge.dst_id, EntityRegistry, AnalysisRun)
        .join(EntityRegistry, EntityRegistry.id == ProvenanceEdge.src_id)  # type: ignore[arg-type]
        .join(AnalysisRun, AnalysisRun.id == EntityRegistry.id)  # type: ignore[arg-type]
        .where(
            ProvenanceEdge.relation == RelationType.DERIVED_FROM,
            ProvenanceEdge.dst_id.in_(list(sources)),  # type: ignore[attr-defined]
        )
        .order_by(EntityRegistry.created_at, EntityRegistry.id)  # type: ignore[arg-type]
    ).all()
    records = [
        (entity_id, reg, analysis)
        for source_id, reg, analysis in rows
        for entity_id in sources[source_id]
    ]
    _results(matrix, records, "analysis", entity_ids)


def _brief(reg: EntityRegistry, row: SQLModel) -> dict:
    return {"id": str(reg.id), "accession": reg.accession, "name": row.name}


def project_matrix(session: Session, project_id: uuid.UUID) -> dict:
    """{"columns": [{"key", "group", "label"}], "rows": [...]} for one project.

    Within a key, the latest record wins: the highest step_index for fab
    parameters, the latest run or analysis for results. Only columns with
    at least one value are listed.
    """
    _require_project(session, project_id)
    wafers = _rows_of(session, Wafer, Wafer.project_id == project_id)
    devices = _rows_of(session, Device, Device.project_id == project_id)
    parents = _parent_wafers(session, [reg.id for reg, _ in devices])
    wafer_ids = {reg.id for reg, _ in wafers} | {reg.id for reg, _ in parents.values()}
    device_ids = {reg.id for reg, _ in devices}

    matrix = _Matrix()
    _fab(session, matrix, wafer_ids)
    _measurements(session, matrix, wafer_ids, device_ids)
    _analyses(session, matrix, wafer_ids | device_ids)

    def row(reg: EntityRegistry, entity: SQLModel, parent: tuple | None) -> dict:
        values = dict(matrix.values.get(parent[0].id, {})) if parent else {}
        values.update(matrix.values.get(reg.id, {}))
        return {
            **_brief(reg, entity),
            "entity_type": reg.entity_type,
            "wafer": _brief(*parent) if parent else None,
            "values": values,
        }

    in_project = {reg.id for reg, _ in wafers}
    children: dict[uuid.UUID | None, list] = {}
    for reg, device in devices:
        parent = parents.get(reg.id)
        home = parent[0].id if parent and parent[0].id in in_project else None
        children.setdefault(home, []).append((reg, device))
    rows = []
    for wafer_reg, wafer in wafers:
        rows.append(row(wafer_reg, wafer, None))
        rows.extend(row(reg, d, parents[reg.id]) for reg, d in children.get(wafer_reg.id, []))
    # Devices whose wafer is outside the project close the table, grouped
    # by that wafer; devices with no known wafer come last.
    strays = sorted(
        children.get(None, []),
        key=lambda r: (0, parents[r[0].id][0].accession) if r[0].id in parents else (1, ""),
    )
    rows.extend(row(reg, d, parents.get(reg.id)) for reg, d in strays)

    # Every value belongs to an entity on some row, so every column is shown.
    columns = sorted(
        matrix.columns,
        key=lambda k: (GROUPS.index(matrix.columns[k][0]), matrix.columns[k][2]),
    )
    return {
        "columns": [
            {"key": k, "group": matrix.columns[k][0], "label": matrix.columns[k][1]}
            for k in columns
        ],
        "rows": rows,
    }
