"""log_measurement / log_analysis: one call records a run with its numbers,
figures, and files, live or through the spool."""

from __future__ import annotations

import subprocess
import uuid
from pathlib import Path

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.engine import Engine
from sqlmodel import Session, select

from app.config import Settings
from app.main import create_app
from labcore.models.edges import ProvenanceEdge
from labcore.models.entities import AnalysisRun, Artifact, MeasurementRun
from labcore.service import create_entity
from labdata import LabData, Spool
from labdata.log import clean_results, git_commit
from labdata.session import MeasurementSession

PNG = b"\x89PNG\r\n\x1a\nfake image bytes"


class FakeFigure:
    """Stands in for a matplotlib Figure: anything with savefig."""

    def __init__(self, label: str = "", content: bytes = PNG) -> None:
        self.label = label
        self.content = content

    def get_label(self) -> str:
        return self.label

    def savefig(self, path: Path, **kwargs: object) -> None:
        assert kwargs["format"] == "png"
        Path(path).write_bytes(self.content)


@pytest.fixture()
def catalog(engine: Engine):
    with Session(engine) as session:
        project = create_entity(session, "project", {"name": "FL-A"})
        setup = create_entity(
            session,
            "experiment_setup",
            {"name": "Cooldown 9", "project_id": project["id"]},
        )
        device = create_entity(session, "device", {"name": "FL-A die 3"})
        instrument = create_entity(session, "instrument", {"name": "VNA"})
        session.commit()
    return {
        "project": project,
        "setup": setup,
        "device": device,
        "instrument": instrument,
    }


@pytest.fixture()
def app(engine: Engine, tmp_path: Path):
    return create_app(
        engine, settings=Settings(storage_root=tmp_path / "storage")
    )


def _session(http: httpx.Client, tmp_path: Path) -> MeasurementSession:
    return MeasurementSession(client=LabData(http), spool=Spool(tmp_path / "spool"))


def _offline(tmp_path: Path, status: int | None = None) -> MeasurementSession:
    def respond(request: httpx.Request) -> httpx.Response:
        if status is None:
            raise httpx.ConnectError("catalog unreachable", request=request)
        return httpx.Response(status, request=request, json={"detail": "no"})

    http = httpx.Client(transport=httpx.MockTransport(respond), base_url="http://x")
    return _session(http, tmp_path)


def _edges(engine: Engine, src_id: object) -> set[tuple[str, str]]:
    with Session(engine) as session:
        rows = session.exec(
            select(ProvenanceEdge).where(
                ProvenanceEdge.src_id == uuid.UUID(str(src_id))
            )
        ).all()
    return {(edge.relation, str(edge.dst_id)) for edge in rows}


def _annotations(engine: Engine, record_id: object) -> dict[str, Artifact]:
    with Session(engine) as session:
        edges = session.exec(
            select(ProvenanceEdge).where(
                ProvenanceEdge.dst_id == uuid.UUID(str(record_id)),
                ProvenanceEdge.relation == "annotates",
            )
        ).all()
        artifacts = [session.get(Artifact, edge.src_id) for edge in edges]
    return {artifact.name: artifact for artifact in artifacts}


def test_log_measurement_resolves_refs_and_inherits_project(
    engine: Engine, app, catalog: dict, tmp_path: Path
) -> None:
    with TestClient(app) as http:
        run = _session(http, tmp_path).log_measurement(
            "FL-A power sweep",
            setup=catalog["setup"]["accession"],
            device=catalog["device"]["id"],
            instrument=catalog["instrument"],
            kind="power_sweep",
            results={"n_resonators": np.int64(384), "qi_median": np.float64(2.1e5)},
            body="Notes.",
        )

    assert run["accession"].startswith("MR-")
    assert run["kind"] == "power_sweep"
    assert run["body"] == "Notes."
    assert run["project_id"] == str(catalog["project"]["id"])
    with Session(engine) as session:
        stored = session.get(MeasurementRun, uuid.UUID(run["id"]))
        assert stored.results == {"n_resonators": 384, "qi_median": 2.1e5}
        assert type(stored.results["n_resonators"]) is int
    assert _edges(engine, run["id"]) == {
        ("measured_in", str(catalog["setup"]["id"])),
        ("refers_to", str(catalog["device"]["id"])),
        ("performed_on", str(catalog["instrument"]["id"])),
    }


def test_explicit_project_wins_over_inherited(
    engine: Engine, app, catalog: dict, tmp_path: Path
) -> None:
    with Session(engine) as session:
        other = create_entity(session, "project", {"name": "Other"})
        session.commit()
    with TestClient(app) as http:
        run = _session(http, tmp_path).log_measurement(
            "sweep", setup=catalog["setup"]["id"], project=other["accession"]
        )
    assert run["project_id"] == str(other["id"])


def test_figures_and_files_upload_and_annotate_the_record(
    engine: Engine, app, catalog: dict, tmp_path: Path
) -> None:
    fits = tmp_path / "fits.parquet"
    fits.write_bytes(b"PAR1 fit table")
    session_dir = tmp_path / "spool"
    with TestClient(app) as http:
        run = _session(http, tmp_path).log_measurement(
            "sweep",
            setup=catalog["setup"]["id"],
            figures=[FakeFigure("Resonance map"), FakeFigure(content=PNG + b"2")],
            files=[fits],
        )

    artifacts = _annotations(engine, run["id"])
    assert set(artifacts) == {"resonance-map.png", "figure-2.png", "fits.parquet"}
    storage = tmp_path / "storage"
    assert (storage / artifacts["fits.parquet"].uri).read_bytes() == b"PAR1 fit table"
    assert (storage / artifacts["resonance-map.png"].uri).read_bytes() == PNG
    assert artifacts["resonance-map.png"].media_type == "image/png"
    assert fits.exists()
    assert not Spool(session_dir).pending()
    assert not any((session_dir / "blobs").iterdir())


def test_offline_calls_journal_and_flush_completes_them_once(
    engine: Engine, app, catalog: dict, tmp_path: Path
) -> None:
    fits = tmp_path / "fits.parquet"
    fits.write_bytes(b"original fit")
    offline = _offline(tmp_path)
    run = offline.log_measurement(
        "sweep",
        setup=catalog["setup"]["accession"],
        results={"qi_median": 2.1e5},
        figures={"map": FakeFigure()},
        files=[fits],
    )
    # An analysis of a run that is itself still spooled must chain to it.
    analysis = offline.log_analysis(
        "Mattis-Bardeen fit", source=run, results={"tc_k": 1.28}
    )
    fits.write_bytes(b"overwritten after the call")

    assert run["pending"] is True and run["accession"] is None
    assert analysis["pending"] is True
    assert len(offline.spool.pending()) == 2

    with TestClient(app) as http:
        assert offline.spool.flush(LabData(http)) == 2
        assert offline.spool.flush(LabData(http)) == 0

    with Session(engine) as session:
        runs = session.exec(select(MeasurementRun)).all()
        analyses = session.exec(select(AnalysisRun)).all()
        artifact_count = len(session.exec(select(Artifact)).all())
    assert len(runs) == 1 and len(analyses) == 1
    assert runs[0].results == {"qi_median": 2.1e5}
    assert runs[0].project_id == catalog["project"]["id"]
    assert analyses[0].project_id == catalog["project"]["id"]
    assert _edges(engine, analyses[0].id) == {("derived_from", str(runs[0].id))}
    artifacts = _annotations(engine, runs[0].id)
    assert set(artifacts) == {"map.png", "fits.parquet"}
    assert artifact_count == 2
    stored = tmp_path / "storage" / artifacts["fits.parquet"].uri
    assert stored.read_bytes() == b"original fit"
    assert not offline.spool.dead()


def test_forbidden_write_stays_pending(tmp_path: Path) -> None:
    offline = _offline(tmp_path, status=403)
    run = offline.log_measurement("sweep", results={"qi_median": 1.0})

    assert run["pending"] is True
    assert offline.spool.flush(offline.client) == 0
    assert len(offline.spool.pending()) == 1
    assert not offline.spool.dead()


def test_unknown_accession_raises_and_dead_letters(
    app, tmp_path: Path
) -> None:
    with TestClient(app) as http:
        session = _session(http, tmp_path)
        with pytest.raises(httpx.HTTPStatusError) as excinfo:
            session.log_measurement("sweep", setup="ES-2026-9999")

    assert excinfo.value.response.status_code == 404
    assert not session.spool.pending()
    assert len(session.spool.dead()) == 1


def test_results_are_validated_before_anything_is_journaled(
    tmp_path: Path,
) -> None:
    offline = _offline(tmp_path)
    with pytest.raises(ValueError, match="units go in the name"):
        offline.log_measurement("sweep", results={"Qi median": 1.0})
    with pytest.raises(ValueError, match="finite"):
        clean_results({"qi": np.float64("nan")})
    assert not offline.spool.pending()


def test_log_analysis_records_git_commit(
    engine: Engine, app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "analysis"
    repo.mkdir()

    def git(*args: str) -> str:
        return subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@x", *args],
            cwd=repo, check=True, capture_output=True, text=True,
        ).stdout.strip()

    git("init", "-q")
    (repo / "fit.py").write_text("print(1)\n")
    git("add", "fit.py")
    git("commit", "-q", "-m", "fit")
    head = git("rev-parse", "HEAD")
    monkeypatch.chdir(repo)

    with TestClient(app) as http:
        analysis = _session(http, tmp_path).log_analysis("fit", results={"tc_k": 1.28})
    assert analysis["git_commit"] == head

    (repo / "fit.py").write_text("print(2)\n")
    assert git_commit() == f"{head}-dirty"
    assert git_commit(tmp_path) == ""


def _counts(engine: Engine) -> tuple[int, ...]:
    from labcore.models.events import Event

    with Session(engine) as session:
        return tuple(
            len(session.exec(select(model)).all())
            for model in (MeasurementRun, Artifact, ProvenanceEdge, Event)
        )


def test_resending_a_committed_entry_changes_nothing(
    engine: Engine, app, catalog: dict, tmp_path: Path
) -> None:
    """The catalog committed everything but the response was lost, so the
    journal is still there and gets sent again."""
    import shutil

    offline = _offline(tmp_path)
    offline.log_measurement(
        "sweep",
        setup=catalog["setup"]["id"],
        figures=[FakeFigure("map"), FakeFigure("same bytes again")],
    )
    spool = offline.spool
    [journal] = spool.pending()
    saved = tmp_path / "saved"
    shutil.copytree(spool.dir, saved)

    with TestClient(app) as http:
        assert spool.flush(LabData(http)) == 1
        before = _counts(engine)
        shutil.rmtree(spool.dir)
        shutil.copytree(saved, spool.dir)
        assert journal.exists()
        assert spool.flush(LabData(http)) == 1

    assert _counts(engine) == before
    assert before[:2] == (1, 2)  # one run; identical figures stay two artifacts


def test_relative_spool_dir_flushes_from_another_directory(
    engine: Engine, app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = tmp_path / "work"
    work.mkdir()
    monkeypatch.chdir(work)
    (work / "fits.parquet").write_bytes(b"fit")

    offline = _offline(tmp_path)
    offline.spool = Spool(Path("spool"))
    offline.log_measurement("sweep", files=["fits.parquet"])

    monkeypatch.chdir(tmp_path)
    with TestClient(app) as http:
        assert Spool(work / "spool").flush(LabData(http)) == 1
    with Session(engine) as session:
        assert len(session.exec(select(Artifact)).all()) == 1


def test_dependency_in_quarantine_holds_back_the_dependent(
    engine: Engine, app, catalog: dict, tmp_path: Path, caplog
) -> None:
    offline = _offline(tmp_path)
    run = offline.log_measurement("sweep", setup=catalog["setup"]["id"])
    offline.log_analysis("fit", source=run)
    spool = offline.spool
    quarantine = spool.dir / "quarantine"
    quarantine.mkdir()
    Path(run["spool_entry"]).rename(quarantine / Path(run["spool_entry"]).name)

    with TestClient(app) as http:
        assert spool.flush(LabData(http)) == 0

    assert len(spool.pending()) == 1
    assert "quarantine/" in caplog.text
    with Session(engine) as session:
        assert not session.exec(select(MeasurementRun)).all()
        assert not session.exec(select(AnalysisRun)).all()
