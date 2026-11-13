"""Fab step params and dates, recipe parameter definitions, measurement
results, and batch fab step entry."""

from __future__ import annotations

import uuid

from fastapi.testclient import TestClient

from labcore.fab import MAX_BATCH_STEPS


def _post(client: TestClient, entity_type: str, payload: dict) -> dict:
    response = client.post(f"/api/{entity_type}", json=payload)
    assert response.status_code == 201, response.text
    return response.json()


def _step_count(client: TestClient) -> int:
    response = client.get("/api/fab_step", params={"limit": 0, "with_count": True})
    assert response.status_code == 200
    return int(response.headers["X-Total-Count"])


def test_step_params_and_performed_at_round_trip(client: TestClient) -> None:
    step = _post(
        client,
        "fab_step",
        {
            "step_index": 1,
            "performed_at": "2026-08-12T09:30:00-07:00",
            "params": {"time_s": 60, "energy_mj_cm2": 15.0, "resist": "S1813"},
        },
    )
    fetched = client.get(f"/api/fab_step/{step['id']}").json()
    assert fetched["performed_at"].startswith("2026-08-12T16:30:00")
    assert fetched["params"] == {"time_s": 60, "energy_mj_cm2": 15.0, "resist": "S1813"}
    assert fetched["extra"] == {}


def test_invalid_params_dates_and_measurement_results_are_rejected(client: TestClient) -> None:
    for payload in [
        {"step_index": 1, "params": {"has space": 1}},
        {"step_index": 1, "params": {"flag": True}},
        {"step_index": 1, "params": {"nested": {"a": 1}}},
        {"step_index": 1, "performed_at": "2026-08-12T09:30:00"},
    ]:
        assert client.post("/api/fab_step", json=payload).status_code == 422, payload
    response = client.post("/api/measurement_run", json={"name": "Q", "results": {"q_i": [1]}})
    assert response.status_code == 422
    run = _post(client, "measurement_run", {"name": "Q", "results": {"q_i": 2.1e5}})
    assert run["results"] == {"q_i": 2.1e5}


def test_recipe_param_defs_validated_and_null_default_dropped(client: TestClient) -> None:
    for param_defs in [
        {"key": "time_s"},
        [{"default": 60}],
        [{"key": "time_s"}, {"key": "time_s", "default": 30}],
        [{"key": "time_s", "default": True}],
        [{"key": "time_s", "unit": "s"}],
    ]:
        response = client.post("/api/fab_recipe", json={"name": "R", "param_defs": param_defs})
        assert response.status_code == 422, param_defs
    recipe = _post(
        client,
        "fab_recipe",
        {"name": "Expose", "param_defs": [{"key": "time_s", "default": 60}, {"key": "dose", "default": None}]},
    )
    assert recipe["param_defs"] == [{"key": "time_s", "default": 60}, {"key": "dose"}]


def test_measurement_run_joins_a_project(client: TestClient) -> None:
    project = _post(client, "project", {"name": "P"})
    run = _post(client, "measurement_run", {"name": "Qi sweep", "project_id": project["id"]})
    assert run["project_id"] == project["id"]
    other = _post(client, "wafer", {"name": "W"})
    response = client.post("/api/measurement_run", json={"name": "x", "project_id": other["id"]})
    assert response.status_code == 422


def test_batch_creates_steps_per_wafer_with_form_edges(client: TestClient) -> None:
    wafer_a = _post(client, "wafer", {"name": "A"})
    wafer_b = _post(client, "wafer", {"name": "B"})
    recipe = _post(client, "fab_recipe", {"name": "Hf sputter"})
    machine = _post(client, "instrument", {"name": "AJA", "category": "fab"})
    person = _post(client, "person", {"name": "Ben"})

    response = client.post(
        "/api/fab_step/batch",
        headers={"X-Actor-Id": person["id"]},
        json={
            "wafer_ids": [wafer_a["id"], wafer_b["id"]],
            "steps": [
                {
                    "recipe_id": recipe["id"],
                    "instrument_id": machine["id"],
                    "performed_at": "2026-08-12T16:30:00Z",
                    "params": {"time_s": 36},
                    "name": "Sputter",
                    "operator_note": "kept in extra",
                },
                {"body": "strip resist"},
            ],
        },
    )
    assert response.status_code == 201, response.text
    groups = response.json()["wafers"]
    assert [g["wafer_id"] for g in groups] == [wafer_a["id"], wafer_b["id"]]
    assert [len(g["steps"]) for g in groups] == [2, 2]
    first = groups[0]["steps"][0]
    assert first["params"] == {"time_s": 36}
    assert first["extra"] == {"operator_note": "kept in extra"}
    assert first["created_by_id"] == person["id"]

    flow = client.get(f"/api/entities/{wafer_b['id']}/fab_flow").json()["steps"]
    assert [s["step_index"] for s in flow] == [1, 2]
    assert flow[0]["recipe"]["id"] == recipe["id"]
    assert flow[0]["instrument"]["id"] == machine["id"]
    assert flow[0]["performed_at"].startswith("2026-08-12T16:30:00")
    assert flow[1]["recipe"] is None
    events = client.get(f"/api/entities/{first['id']}/events").json()["events"]
    assert {e["action"] for e in events} >= {"created", "linked"}


def test_batch_continues_each_wafers_own_index(client: TestClient) -> None:
    used = _post(client, "wafer", {"name": "used"})
    fresh = _post(client, "wafer", {"name": "fresh"})
    _post(
        client,
        "fab_step",
        {"step_index": 7, "links": [{"relation": "refers_to", "dst_id": used["id"]}]},
    )
    groups = client.post(
        "/api/fab_step/batch",
        json={
            "wafer_ids": [used["id"], fresh["id"]],
            "steps": [{}, {"step_index": 20}, {}],
        },
    ).json()["wafers"]
    indices = {g["wafer_id"]: [s["step_index"] for s in g["steps"]] for g in groups}
    # An explicit index moves the counter on, so later steps stay after it.
    assert indices == {used["id"]: [8, 20, 21], fresh["id"]: [1, 20, 21]}


def test_batch_is_all_or_nothing(client: TestClient) -> None:
    wafers = [_post(client, "wafer", {"name": n})["id"] for n in ("A", "B")]
    response = client.post(
        "/api/fab_step/batch",
        json={"wafer_ids": wafers, "steps": [{"params": {"t_s": 1}}, {"params": {"bad key": 1}}]},
    )
    assert response.status_code == 422
    # A negative index trips the database constraint only on the second wafer's flush.
    response = client.post(
        "/api/fab_step/batch",
        json={"wafer_ids": wafers, "steps": [{}, {"step_index": -1}]},
    )
    assert response.status_code == 409
    assert _step_count(client) == 0


def test_batch_validates_targets_and_size(client: TestClient) -> None:
    wafer = _post(client, "wafer", {"name": "A"})
    recipe = _post(client, "fab_recipe", {"name": "R"})

    def batch(wafer_ids: list, steps: list) -> int:
        return client.post(
            "/api/fab_step/batch", json={"wafer_ids": wafer_ids, "steps": steps}
        ).status_code

    assert batch([str(uuid.uuid4())], [{}]) == 404
    assert batch([wafer["id"]], [{"recipe_id": str(uuid.uuid4())}]) == 404
    assert batch([recipe["id"]], [{}]) == 422
    assert batch([wafer["id"]], [{"recipe_id": wafer["id"]}]) == 422
    assert batch([wafer["id"]], [{"instrument_id": recipe["id"]}]) == 422
    assert batch([wafer["id"]], [{"recipe_id": "not-a-uuid"}]) == 422
    assert batch([], [{}]) == 422
    assert batch([wafer["id"]], []) == 422
    assert batch([wafer["id"]], [{}] * (MAX_BATCH_STEPS + 1)) == 422
    assert _step_count(client) == 0


def test_batch_replay_with_source_key_returns_the_original_steps(client: TestClient) -> None:
    wafers = [_post(client, "wafer", {"name": n})["id"] for n in ("A", "B")]
    request = {"wafer_ids": wafers, "steps": [{"params": {"t_s": 1}}, {}], "source_key": "tablet-42"}

    first = client.post("/api/fab_step/batch", json=request)
    replay = client.post("/api/fab_step/batch", json=request)

    assert first.status_code == replay.status_code == 201
    def ids(response) -> list[str]:
        return [s["id"] for g in response.json()["wafers"] for s in g["steps"]]

    assert ids(replay) == ids(first)
    assert [s["step_index"] for s in replay.json()["wafers"][0]["steps"]] == [1, 2]
    assert _step_count(client) == 4
    events = client.get(f"/api/entities/{ids(first)[0]}/events").json()["events"]
    assert [e["action"] for e in events].count("created") == 1
