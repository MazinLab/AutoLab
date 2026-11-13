import uuid
from datetime import UTC, datetime

from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.engine import Engine
from sqlmodel import Session

from labcore.models.base import EntityRegistry


def _search(client: TestClient, q: str, limit: int = 25) -> list[str]:
    hits = client.get("/api/search", params={"q": q, "limit": limit}).json()
    return [hit["name"] for hit in hits]


def _touch(engine: Engine, entity: dict, day: int) -> None:
    with Session(engine) as session:
        session.exec(
            update(EntityRegistry)
            .where(EntityRegistry.id == uuid.UUID(entity["id"]))
            .values(updated_at=datetime(2026, 8, day, tzinfo=UTC))
        )
        session.commit()


def test_search_ranks_accession_then_prefix_then_name_then_body(
    client: TestClient,
) -> None:
    # The note sits late in ENTITY_TYPES and the exact-accession wafer
    # matches only by accession: the order must come from rank, not from
    # entity type order or names.
    body_only = client.post(
        "/api/note", json={"name": "cooldown log", "body": "mentions probe once"}
    ).json()
    contains = client.post("/api/wafer", json={"name": "a probe wafer"}).json()
    prefix = client.post("/api/note", json={"name": "probe station notes"}).json()

    assert _search(client, "probe") == [
        prefix["name"],
        contains["name"],
        body_only["name"],
    ]
    # Competitors for the accession query: a name that starts with it
    # (rank 1 on its own) and a body that mentions it, both newer.
    accession = contains["accession"]
    client.post("/api/note", json={"name": f"{accession} follow-up"})
    client.post("/api/note", json={"name": "log", "body": f"see {accession}"})
    exact = client.get(
        "/api/search", params={"q": accession.lower(), "limit": 1}
    ).json()
    assert [h["id"] for h in exact] == [contains["id"]]


def test_search_truncates_in_rank_order_within_each_type(
    client: TestClient,
) -> None:
    # Alphabetically "a probe" sorts first; a per-type limit cut in name
    # order would drop the better (prefix) match before the global sort.
    client.post("/api/wafer", json={"name": "a probe"})
    client.post("/api/wafer", json={"name": "probe z"})

    assert _search(client, "probe", limit=1) == ["probe z"]


def test_search_prefers_recent_updates_within_a_rank(
    client: TestClient, engine: Engine
) -> None:
    older = client.post("/api/device", json={"name": "probe B"}).json()
    newer = client.post("/api/wafer", json={"name": "probe A"}).json()
    tie_a = client.post("/api/note", json={"name": "probe tie"}).json()
    tie_b = client.post("/api/note", json={"name": "probe tie"}).json()
    _touch(engine, older, 1)
    _touch(engine, newer, 2)
    _touch(engine, tie_a, 3)
    _touch(engine, tie_b, 3)

    hits = client.get("/api/search", params={"q": "probe"}).json()

    first, second = sorted([tie_a["accession"], tie_b["accession"]])
    assert [h["accession"] for h in hits] == [
        first,
        second,
        newer["accession"],
        older["accession"],
    ]
