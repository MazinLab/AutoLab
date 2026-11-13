"""Project matrix: fab parameters joined to measured and analyzed results."""

from __future__ import annotations

import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlmodel import Session

from labcore.matrix import project_matrix
from labcore.projects import ProjectNotFoundError
from labcore.service import create_entity


def _refers(dst: dict) -> list[dict]:
    return [{"relation": "refers_to", "dst_id": dst["id"]}]


def _step(session: Session, wafer: dict, index: int, params: dict, recipe: dict | None = None) -> dict:
    links = _refers(wafer) + (_refers(recipe) if recipe else [])
    return create_entity(session, "fab_step", {"step_index": index, "params": params}, links=links)


def _run(session: Session, target: dict, started: str, results: dict) -> dict:
    return create_entity(
        session,
        "measurement_run",
        {"name": "M", "started_at": started, "results": results},
        links=_refers(target),
    )


def _analysis(session: Session, source: dict, results: dict) -> dict:
    return create_entity(
        session,
        "analysis_run",
        {"name": "A", "results": results},
        links=[{"relation": "derived_from", "dst_id": source["id"]}],
    )


def _device(session: Session, project: dict, name: str, wafer: dict | None) -> dict:
    links = [{"relation": "derived_from", "dst_id": wafer["id"]}] if wafer else []
    return create_entity(session, "device", {"name": name, "project_id": project["id"]}, links=links)


def _cells(row: dict) -> dict:
    return {key: cell["value"] for key, cell in row["values"].items()}


@pytest.fixture()
def project(session: Session) -> dict:
    return create_entity(session, "project", {"name": "Air bridges"})


def test_fab_params_latest_step_wins_and_columns_follow_flow(session: Session, project: dict) -> None:
    wafer = create_entity(session, "wafer", {"name": "W1", "project_id": project["id"]})
    expose = create_entity(session, "fab_recipe", {"name": "Expose"})
    _step(session, wafer, 1, {"time_s": 60, "dose_mj_cm2": 15}, expose)
    bake = _step(session, wafer, 2, {"temp_c": 110})
    rerun = _step(session, wafer, 4, {"time_s": 75}, expose)

    matrix = project_matrix(session, project["id"])

    labels = [(c["group"], c["label"]) for c in matrix["columns"]]
    assert labels == [
        ("fab", "Expose: dose_mj_cm2"),
        ("fab", "Expose: time_s"),
        ("fab", "step 2: temp_c"),
    ]
    (row,) = matrix["rows"]
    by_label = {c["label"]: row["values"][c["key"]] for c in matrix["columns"]}
    assert by_label["Expose: time_s"]["value"] == 75
    assert by_label["Expose: time_s"]["source"] == {"id": str(rerun["id"]), "accession": rerun["accession"]}
    # The re-run did not record a dose, so the earlier run's value stands.
    assert by_label["Expose: dose_mj_cm2"]["value"] == 15
    assert by_label["step 2: temp_c"]["source"]["id"] == str(bake["id"])
    assert row["wafer"] is None and row["entity_type"] == "wafer"


def test_devices_follow_their_wafer_and_inherit_its_values(session: Session, project: dict) -> None:
    w1 = create_entity(session, "wafer", {"name": "W1", "project_id": project["id"]})
    create_entity(session, "wafer", {"name": "W2", "project_id": project["id"]})
    outside = create_entity(session, "wafer", {"name": "Wx"})
    _device(session, project, "D-loose", None)
    d_out = _device(session, project, "D-out", outside)
    d1 = _device(session, project, "D1", w1)
    _step(session, w1, 1, {"thickness_nm": 50})
    _step(session, outside, 1, {"thickness_nm": 80})

    old = _run(session, w1, "2026-08-01T00:00:00Z", {"rho_ohm_cm": 1.0, "stress_mpa": 200})
    new = _run(session, w1, "2026-08-02T00:00:00Z", {"rho_ohm_cm": 2.0})
    device_run = _run(session, d1, "2026-08-03T00:00:00Z", {"q_i": 1.5e5})
    experiment = create_entity(
        session, "note", {"name": "Cooldown 7", "template": "Experiment"}, links=_refers(d1)
    )
    _analysis(session, new, {"sheet_ohm": 5, "tc_k": 1.1})
    device_fit = _analysis(session, experiment, {"tls_hz2": 3e-17, "tc_k": 1.2})

    matrix = project_matrix(session, project["id"])
    rows = {r["name"]: r for r in matrix["rows"]}

    assert [r["name"] for r in matrix["rows"]] == ["W1", "D1", "W2", "D-out", "D-loose"]
    assert [c["group"] for c in matrix["columns"]] == [
        "fab", "wafer_measurement", "wafer_measurement",
        "device_measurement", "analysis", "analysis", "analysis",
    ]
    assert _cells(rows["W1"]) == {
        "fab:step:1:thickness_nm": 50,
        "wafer_measurement:rho_ohm_cm": 2.0,
        "wafer_measurement:stress_mpa": 200,
        "analysis:sheet_ohm": 5,
        "analysis:tc_k": 1.1,
    }
    assert rows["W1"]["values"]["wafer_measurement:stress_mpa"]["source"]["id"] == str(old["id"])
    # The device carries the wafer's columns; its own analysis overrides a shared key.
    assert _cells(rows["D1"]) == {
        **_cells(rows["W1"]),
        "device_measurement:q_i": 1.5e5,
        "analysis:tls_hz2": 3e-17,
        "analysis:tc_k": 1.2,
    }
    assert rows["D1"]["values"]["analysis:tc_k"]["source"]["id"] == str(device_fit["id"])
    assert rows["D1"]["values"]["device_measurement:q_i"]["source"]["accession"] == device_run["accession"]
    assert rows["D1"]["wafer"] == {"id": str(w1["id"]), "accession": w1["accession"], "name": "W1"}
    assert _cells(rows["W2"]) == {}
    assert rows["D-out"]["wafer"]["name"] == "Wx"
    assert _cells(rows["D-out"]) == {"fab:step:1:thickness_nm": 80}
    assert rows["D-loose"]["wafer"] is None and _cells(rows["D-loose"]) == {}


def test_query_count_does_not_grow_with_rows(session: Session, project: dict, engine) -> None:
    def populate(n: int) -> None:
        for i in range(n):
            wafer = create_entity(session, "wafer", {"name": f"W{i}", "project_id": project["id"]})
            _step(session, wafer, 1, {"t_s": i})
            _run(session, _device(session, project, f"D{i}", wafer), "2026-08-01T00:00:00Z", {"q": i})

    statements: list[str] = []

    def listener(conn, cursor, statement, *rest) -> None:
        statements.append(statement)

    def count() -> int:
        statements.clear()
        event.listen(engine, "before_cursor_execute", listener)
        try:
            project_matrix(session, project["id"])
        finally:
            event.remove(engine, "before_cursor_execute", listener)
        return len(statements)

    populate(1)
    small = count()
    assert small > 0
    populate(5)
    assert count() == small


def test_unknown_project(session: Session) -> None:
    wafer = create_entity(session, "wafer", {"name": "W"})
    for missing in (uuid.uuid4(), wafer["id"]):
        with pytest.raises(ProjectNotFoundError):
            project_matrix(session, missing)


def test_matrix_endpoint(client: TestClient) -> None:
    project = client.post("/api/project", json={"name": "P"}).json()
    client.post("/api/wafer", json={"name": "W", "project_id": project["id"]})

    response = client.get(f"/api/project/{project['id']}/matrix")

    assert response.status_code == 200
    assert response.json()["columns"] == []
    assert [r["name"] for r in response.json()["rows"]] == ["W"]
    assert client.get(f"/api/project/{uuid.uuid4()}/matrix").status_code == 404
