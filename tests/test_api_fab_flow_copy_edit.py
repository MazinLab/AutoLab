"""Copying a wafer's fab flow onto a new wafer and bulk editing a flow."""

from __future__ import annotations

from fastapi.testclient import TestClient


def _post(client: TestClient, entity_type: str, payload: dict) -> dict:
    response = client.post(f"/api/{entity_type}", json=payload)
    assert response.status_code == 201, response.text
    return response.json()


def _flow(client: TestClient, wafer: dict) -> list[dict]:
    response = client.get(f"/api/entities/{wafer['id']}/fab_flow")
    assert response.status_code == 200
    return response.json()["steps"]


def _step_count(client: TestClient) -> int:
    response = client.get("/api/fab_step", params={"limit": 0, "with_count": True})
    return int(response.headers["X-Total-Count"])


def _events(client: TestClient, entity_id: str) -> int:
    return len(client.get(f"/api/entities/{entity_id}/events").json()["events"])


def _source_wafer(client: TestClient) -> tuple[dict, dict, dict]:
    """ON4-like: recipe and machine links, params, a multi-line note, a
    performed date, and two steps sharing one index."""
    wafer = _post(client, "wafer", {"name": "ON4"})
    recipe = _post(client, "fab_recipe", {"name": "ICP2 - #178 - Ta/Nb/W etch"})
    machine = _post(client, "instrument", {"name": "ICP#2", "category": "fab"})
    response = client.post(
        "/api/fab_step/batch",
        json={
            "wafer_ids": [wafer["id"]],
            "steps": [
                {
                    "step_index": 1,
                    "recipe_id": recipe["id"],
                    "instrument_id": machine["id"],
                    "params": {"etch_time_s": 210},
                    "body": "etch time = 3:30\netch stopped = endpoint",
                    "performed_at": "2026-09-14T10:00:00-07:00",
                },
                {"step_index": 2, "body": "soak in NMP"},
                {"step_index": 2, "body": "water quench"},
            ],
        },
    )
    assert response.status_code == 201, response.text
    return wafer, recipe, machine


def _copy(client: TestClient, source: dict, target: dict, source_key: str = "web:copy-1"):
    return client.post(
        f"/api/entities/{target['id']}/fab_flow/copy",
        json={"source_wafer_id": source["id"], "source_key": source_key},
    )


def _row(step: dict, **changes: object) -> dict:
    """The editor's view of a loaded step, as it sends it back."""
    return {
        "id": step["id"],
        "version": step["version"],
        "step_index": step["step_index"],
        "recipe_id": step["recipe"]["id"] if step["recipe"] else None,
        "instrument_id": step["instrument"]["id"] if step["instrument"] else None,
        "performed_at": step["performed_at"],
        "params": step["params"],
        "body": step["body"],
        **changes,
    }


def _save(client: TestClient, wafer: dict, steps: list[dict], deleted=(), source_key="web:edit-1"):
    return client.put(
        f"/api/entities/{wafer['id']}/fab_flow",
        json={"steps": steps, "deleted": list(deleted), "source_key": source_key},
    )


def test_copy_reproduces_the_flow_without_dates_and_links_each_source(client: TestClient) -> None:
    source, recipe, machine = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    soak = _flow(client, source)[1]
    metadata = {"performed_at": "logbook p. 12", "body": "a metadata note"}
    assert client.patch(f"/api/fab_step/{soak['id']}", json={"extra": metadata}).status_code == 200

    response = _copy(client, source, target)
    assert response.status_code == 201, response.text
    copies = response.json()["steps"]
    originals = _flow(client, source)

    assert [s["step_index"] for s in copies] == [1, 2, 2]
    assert [s["body"] for s in copies] == [s["body"] for s in originals]
    assert copies[0]["recipe"]["id"] == recipe["id"]
    assert copies[0]["instrument"]["id"] == machine["id"]
    assert copies[0]["params"] == {"etch_time_s": 210}
    assert all(s["performed_at"] is None for s in copies)
    assert copies[1]["extra"] == metadata and copies[1]["body"] == "soak in NMP"
    assert {s["accession"] for s in copies}.isdisjoint(s["accession"] for s in originals)
    assert [s["copied_from"]["id"] for s in copies] == [s["id"] for s in originals]
    assert all(s["unchanged_since_copy"] for s in copies)
    # The source flow is untouched: copies refer to source steps, not to ON4.
    assert len(originals) == 3
    assert not any(s["unchanged_since_copy"] or s["copied_from"] for s in originals)


def test_copy_refuses_bad_targets_and_replays_on_its_source_key(client: TestClient) -> None:
    source, _, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    empty = _post(client, "wafer", {"name": "blank"})
    recipe = _post(client, "fab_recipe", {"name": "R"})

    assert _copy(client, source, source).status_code == 422
    assert _copy(client, empty, target).status_code == 422
    assert _copy(client, recipe, target).status_code == 422
    assert _copy(client, {"id": "01a0a159-e582-7052-9d80-9a25c05add12"}, target).status_code == 404

    first = _copy(client, source, target)
    assert first.status_code == 201
    replay = _copy(client, source, target)
    assert replay.status_code == 201
    assert replay.json() == first.json()
    assert _copy(client, source, target, source_key="web:copy-2").status_code == 409
    assert len(_flow(client, target)) == 3


def test_edit_changes_inserts_and_deletes_in_one_save(client: TestClient) -> None:
    source, _, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    etch, soak, quench = _copy(client, source, target).json()["steps"]
    other = _post(client, "fab_recipe", {"name": "Piranha Clean"})

    response = _save(
        client,
        target,
        [
            _row(etch, body="etch time = 4:10", params={"etch_time_s": 250}),
            {"step_index": 2, "recipe_id": other["id"], "body": "10 minutes"},
            _row(soak, step_index=3, recipe_id=other["id"]),
            _row(quench, step_index=3, extra={"body": "metadata"}),
        ],
        deleted=[],
    )
    assert response.status_code == 200, response.text
    steps = response.json()["steps"]

    assert [s["body"] for s in steps] == ["etch time = 4:10", "10 minutes", "soak in NMP", "water quench"]
    assert steps[3]["extra"] == {"body": "metadata"}
    assert [s["step_index"] for s in steps] == [1, 2, 3, 3]
    assert steps[1]["recipe"]["id"] == other["id"] and steps[1]["copied_from"] is None
    assert steps[2]["recipe"]["id"] == other["id"]
    # Edited content clears the copy tag; a renumbered but otherwise
    # identical copy keeps it, since its notes are still the source's.
    assert [s["unchanged_since_copy"] for s in steps] == [False, False, False, True]
    quench_now = steps[3]
    response = _save(
        client,
        target,
        [_row(s) for s in steps[:3]],
        deleted=[{"id": quench_now["id"], "version": quench_now["version"]}],
        source_key="web:edit-2",
    )
    assert response.status_code == 200, response.text
    assert [s["body"] for s in response.json()["steps"]] == ["etch time = 4:10", "10 minutes", "soak in NMP"]
    assert client.get(f"/api/fab_step/{quench_now['id']}").status_code == 404


def test_a_link_only_change_bumps_the_version(client: TestClient) -> None:
    source, _, machine = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    steps = _copy(client, source, target).json()["steps"]
    soak = steps[1]
    rows = [{"id": s["id"], "version": s["version"]} for s in steps]

    response = _save(client, target, [rows[0], {**rows[1], "instrument_id": machine["id"]}, rows[2]])
    assert response.status_code == 200, response.text
    assert response.json()["steps"][1]["version"] == soak["version"] + 1

    # So an editor that loaded the step before that change conflicts.
    response = _save(client, target, [rows[0], {**rows[1], "body": "stale"}, rows[2]], source_key="web:e2")
    assert response.status_code == 412


def test_fields_a_row_omits_keep_a_concurrent_change(client: TestClient) -> None:
    source, _, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    steps = _copy(client, source, target).json()["steps"]
    rows = [{"id": s["id"], "version": s["version"]} for s in steps]
    # After the editor loaded the flow, a colleague sets the soak step's
    # recipe from the step's own page, which links without a version bump.
    piranha = _post(client, "fab_recipe", {"name": "Piranha Clean"})
    assert client.post(
        "/api/edges", json={"src_id": steps[1]["id"], "relation": "refers_to", "dst_id": piranha["id"]}
    ).status_code == 201

    response = _save(client, target, [rows[0], {**rows[1], "body": "soak in NMP, 9 hours"}, rows[2]])

    assert response.status_code == 200, response.text
    soak = response.json()["steps"][1]
    assert soak["body"] == "soak in NMP, 9 hours"
    assert soak["recipe"]["id"] == piranha["id"]


def test_unchanged_rows_are_not_written(client: TestClient) -> None:
    source, _, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    steps = _copy(client, source, target).json()["steps"]
    before = [_events(client, s["id"]) for s in steps]

    response = _save(client, target, [_row(s) for s in steps])

    assert response.status_code == 200, response.text
    assert [s["version"] for s in response.json()["steps"]] == [s["version"] for s in steps]
    assert [_events(client, s["id"]) for s in steps] == before


def test_stale_edits_are_refused_and_save_nothing(client: TestClient) -> None:
    source, _, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    steps = _copy(client, source, target).json()["steps"]
    recipe = _post(client, "fab_recipe", {"name": "Piranha Clean"})
    # Someone else edits the last step after the editor loaded the flow.
    assert client.patch(f"/api/fab_step/{steps[2]['id']}", json={"body": "theirs"}).status_code == 200
    total = _step_count(client)

    response = _save(
        client,
        target,
        [
            {"step_index": 1, "body": "inserted"},
            _row(steps[1], recipe_id=recipe["id"]),
            _row(steps[2], body="mine"),
        ],
        deleted=[{"id": steps[0]["id"], "version": steps[0]["version"]}],
    )
    assert response.status_code == 412
    flow = _flow(client, target)
    assert [s["body"] for s in flow] == ["etch time = 3:30\netch stopped = endpoint", "soak in NMP", "theirs"]
    assert flow[1]["recipe"] is None
    assert _step_count(client) == total

    # Nor is a step deleted after someone else changed it.
    response = _save(client, target, [_row(steps[0]), _row(steps[1])], deleted=[{"id": steps[2]["id"], "version": steps[2]["version"]}])
    assert response.status_code == 412
    assert len(_flow(client, target)) == 3

    # A stale version on a row the editor did not change is harmless.
    response = _save(client, target, [_row(steps[0]), _row(steps[1], body="mine"), _row(steps[2], body="theirs")])
    assert response.status_code == 200, response.text

    # A step added by someone else would be silently dropped from the
    # editor's view of the flow, so the save is refused.
    current = _flow(client, target)
    assert client.post(
        "/api/fab_step/batch", json={"wafer_ids": [target["id"]], "steps": [{"body": "new"}]}
    ).status_code == 201
    assert _save(client, target, [_row(s, body="x") for s in current], source_key="web:e3").status_code == 412


def test_resending_a_committed_edit_converges(client: TestClient) -> None:
    source, _, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    etch, soak, quench = _copy(client, source, target).json()["steps"]
    request = (
        [_row(etch, body="changed"), {"step_index": 2, "body": "inserted"}, _row(soak, step_index=3)],
        [{"id": quench["id"], "version": quench["version"]}],
    )

    first = _save(client, target, *request)
    assert first.status_code == 200, first.text
    # The response was lost; the client resends exactly the same request.
    again = _save(client, target, *request)
    assert again.status_code == 200, again.text
    assert again.json() == first.json()
    assert [s["body"] for s in again.json()["steps"]] == ["changed", "inserted", "soak in NMP"]

    # The same key on another wafer is another operation, not a replay.
    other = _post(client, "wafer", {"name": "ON6"})
    assert _copy(client, source, other).status_code == 201
    # Inserted at the same position as on ON5, under the same key.
    on6 = _flow(client, other)
    response = _save(client, other, [_row(on6[0]), {"step_index": 2, "body": "ON6 only"}, *(_row(s, step_index=3) for s in on6[1:])])
    assert response.status_code == 200, response.text
    assert [s["body"] for s in response.json()["steps"]][1] == "ON6 only"
    assert [s["body"] for s in _flow(client, target)] == ["changed", "inserted", "soak in NMP"]


def test_edit_validates_rows(client: TestClient) -> None:
    source, recipe, _ = _source_wafer(client)
    target = _post(client, "wafer", {"name": "ON5"})
    steps = _copy(client, source, target).json()["steps"]
    rows = [_row(s) for s in steps]
    foreign = _flow(client, source)[0]

    for bad_steps, bad_deleted in [
        ([*rows, {"body": "no index"}], []),
        ([*rows, rows[0]], []),
        (rows, [{"id": rows[0]["id"], "version": rows[0]["version"]}]),
        ([{**rows[0], "version": None}, *rows[1:]], []),
        ([{**rows[0], "recipe_id": target["id"]}, *rows[1:]], []),
        ([{**rows[0], "params": {"has space": 1}}, *rows[1:]], []),
    ]:
        response = _save(client, target, bad_steps, bad_deleted)
        assert response.status_code == 422, (bad_steps, bad_deleted, response.text)
    assert _save(client, {"id": recipe["id"]}, rows).status_code == 422
    # Another wafer's step reads as one unlinked from this flow meanwhile.
    assert _save(client, target, [*rows, _row(foreign)]).status_code == 412
    assert client.patch(f"/api/fab_step/{steps[1]['id']}", json={"params": {"n": 1}}).status_code == 200
    stored = _flow(client, target)[1]
    response = _save(client, target, [rows[0], {"id": stored["id"], "version": stored["version"], "params": {"n": True}}, rows[2]])
    assert response.status_code == 422, response.text
    assert [s["version"] for s in _flow(client, target)] == [steps[0]["version"], stored["version"], steps[2]["version"]]
