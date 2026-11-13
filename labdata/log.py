"""One call at the end of a script or notebook records what was done.

    run = labdata.log_measurement("FL-A power sweep", setup="ES-2026-0009",
                                  results={"qi_median": 2.1e5}, figures=[fig])
    labdata.log_analysis("Mattis-Bardeen fit", source=run, results=...)

Each call is journaled whole (payload, references, and files, with figures
already rendered) before the catalog is contacted, so an unreachable catalog
loses nothing: the call returns a pending stub and ``python -m labdata
flush`` finishes it later. References (accession codes, UUIDs, or records
returned by an earlier call, pending ones included) resolve at send time.
"""

from __future__ import annotations

import logging
import math
import re
import shutil
import subprocess
import uuid
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import TYPE_CHECKING

import httpx

from labdata.save import _slug
from labdata.spool import describe, is_retryable

if TYPE_CHECKING:
    from labdata.session import MeasurementSession

logger = logging.getLogger(__name__)

Ref = uuid.UUID | str | Mapping[str, object]

# The server validates too (labcore.results); checking here makes a bad key
# fail in the script instead of in the dead-letter queue.
_RESULT_KEY = re.compile(r"[A-Za-z0-9_./%+-]+")

_default: MeasurementSession | None = None


def log_measurement(
    name: str,
    *,
    setup: Ref | None = None,
    device: Ref | None = None,
    wafer: Ref | None = None,
    instrument: Ref | None = None,
    project: Ref | None = None,
    kind: str = "",
    results: Mapping[str, object] | None = None,
    figures: Iterable[object] | Mapping[str, object] = (),
    files: Iterable[str | Path] = (),
    body: str = "",
    extra: Mapping[str, object] | None = None,
    session: MeasurementSession | None = None,
) -> dict:
    """Record a measurement_run with its key numbers, figures, and files.

    The run is ``measured_in`` the setup, ``refers_to`` the device and
    wafer, and ``performed_on`` the instrument. It joins ``project``, or
    else the project of the setup, device, or wafer. ``results`` keys carry
    their units (``qi_median``, ``tc_k``). Figures are anything with
    ``savefig``, uploaded as PNG; files are uploaded as is. Both
    ``annotates`` the run. Returns the record, or a stub with
    ``pending: True`` when the catalog is unreachable.
    """
    session = session or _default_session()
    payload = {**(extra or {}), "name": name, "results": clean_results(results)}
    if kind:
        payload["kind"] = kind
    if body:
        payload["body"] = body
    refs = [
        ("measured_in", setup if setup is not None else session.setup_id, True),
        ("refers_to", device if device is not None else session.device_id, True),
        ("refers_to", wafer, True),
        (
            "performed_on",
            instrument if instrument is not None else session.instrument_id,
            False,
        ),
    ]
    return _log(session, "measurement_run", payload, refs, project, figures, files)


def log_analysis(
    name: str,
    *,
    source: Ref | list[Ref] | None = None,
    software: Ref | None = None,
    project: Ref | None = None,
    results: Mapping[str, object] | None = None,
    figures: Iterable[object] | Mapping[str, object] = (),
    files: Iterable[str | Path] = (),
    body: str = "",
    extra: Mapping[str, object] | None = None,
    session: MeasurementSession | None = None,
) -> dict:
    """Record an analysis_run ``derived_from`` its source(s).

    ``source`` is an Experiment note or measurement run (or a list of them);
    ``software`` becomes ``refers_to``. The project comes from ``project``
    or the first source that has one. The current git commit of the working
    directory is recorded when there is one, suffixed ``-dirty`` when the
    tree has uncommitted changes. Otherwise as ``log_measurement``.
    """
    session = session or _default_session()
    payload = {**(extra or {}), "name": name, "results": clean_results(results)}
    if body:
        payload["body"] = body
    commit = git_commit()
    if commit:
        payload.setdefault("git_commit", commit)
    sources = source if isinstance(source, list) else [source]
    refs = [("derived_from", ref, True) for ref in sources]
    refs.append(("refers_to", software, False))
    return _log(session, "analysis_run", payload, refs, project, figures, files)


def clean_results(results: Mapping[str, object] | None) -> dict:
    """Plain Python numbers and strings under valid keys, or ValueError."""
    clean = {}
    for key, value in (results or {}).items():
        if hasattr(value, "item"):  # numpy scalar or 0-d array
            value = value.item()
        if not isinstance(key, str) or not _RESULT_KEY.fullmatch(key):
            raise ValueError(
                f"result key {key!r} must match {_RESULT_KEY.pattern} "
                "(units go in the name, e.g. tc_k)"
            )
        if (
            isinstance(value, bool)
            or not isinstance(value, int | float | str)
            or (isinstance(value, float) and not math.isfinite(value))
        ):
            raise ValueError(
                f"result {key!r} must be a finite number or a string, "
                f"not {value!r}"
            )
        clean[key] = value
    return clean


def git_commit(cwd: Path | None = None) -> str:
    """HEAD of the repo containing ``cwd``, ``-dirty`` if it has uncommitted
    changes; empty outside a repo or without git."""

    def git(*args: str) -> str:
        return subprocess.run(
            ["git", *args], cwd=cwd, capture_output=True, text=True, check=True
        ).stdout.strip()

    try:
        commit = git("rev-parse", "HEAD")
        dirty = bool(git("status", "--porcelain", "--untracked-files=no"))
    except (OSError, subprocess.CalledProcessError):
        return ""
    return f"{commit}-dirty" if dirty else commit


def _log(
    session: MeasurementSession,
    entity_type: str,
    payload: dict,
    refs: list[tuple[str, Ref | None, bool]],
    project: Ref | None,
    figures: Iterable[object] | Mapping[str, object],
    files: Iterable[str | Path],
) -> dict:
    spool = session.spool
    op_id = uuid.uuid4()
    blobs = spool.blob_dir(op_id)
    blobs.mkdir(parents=True)
    try:
        staged = [*_render(figures, blobs), *_copy(files, blobs)]
    except BaseException:
        shutil.rmtree(blobs, ignore_errors=True)
        raise
    source_key = f"labdata:{op_id}"
    entry = {
        "kind": "log",
        "source_key": source_key,
        "entity_type": entity_type,
        "payload": payload,
        "refs": [
            {"relation": relation, "ref": _ref(ref), "inherit_project": inherit}
            for relation, ref, inherit in refs
            if ref is not None
        ],
        "project": None if project is None else _ref(project),
        "files": staged,
    }
    path = spool.journal(op_id, entry)
    try:
        return spool.send(session.client, path)
    except httpx.HTTPError as exc:
        if not is_retryable(exc):
            spool.dead_letter(path, exc)
            raise
        logger.warning(
            "%s %r is in the spool, not yet in the catalog: %s",
            entity_type,
            payload["name"],
            describe(exc),
        )
    return {
        "pending": True,
        "id": None,
        "accession": None,
        "entity_type": entity_type,
        "name": payload["name"],
        "op_id": str(op_id),
        "source_key": source_key,
        "spool_entry": str(path),
    }


def _ref(ref: Ref) -> str | dict:
    """Journal form of a reference: an id or accession string, or for a
    record still in the spool, what replay needs to find it."""
    if isinstance(ref, Mapping):
        if ref.get("pending"):
            return {k: ref[k] for k in ("op_id", "source_key", "entity_type", "name")}
        return str(ref["id"])
    return str(ref)


def _render(
    figures: Iterable[object] | Mapping[str, object], blobs: Path
) -> list[dict]:
    named = (
        figures.items()
        if isinstance(figures, Mapping)
        else ((_figure_label(fig), fig) for fig in figures)
    )
    staged = []
    for index, (label, figure) in enumerate(named, start=1):
        name = f"{_slug(label or f'figure-{index}')}.png"
        path = blobs / f"{index:02d}-{name}"
        figure.savefig(path, format="png", bbox_inches="tight")  # type: ignore[attr-defined]
        staged.append({"path": str(path), "name": name})
    return staged


def _figure_label(figure: object) -> str:
    get_label = getattr(figure, "get_label", None)
    return get_label() if callable(get_label) else ""


def _copy(files: Iterable[str | Path], blobs: Path) -> list[dict]:
    # Copied, not referenced: the caller may overwrite or delete the
    # original before an offline entry is flushed.
    staged = []
    for index, file in enumerate(files, start=1):
        source = Path(file)
        path = blobs / f"f{index:02d}-{source.name}"
        shutil.copy2(source, path)
        staged.append({"path": str(path), "name": source.name})
    return staged


def _default_session() -> MeasurementSession:
    global _default
    if _default is None:
        # Deferred: config imports session, which imports this module.
        from labdata.config import session_from_env

        _default = session_from_env()
    return _default
