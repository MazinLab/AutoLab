"""Measurement sessions: bind instrument saves to the active experiment.

A cooldown produces hundreds of files; requiring per-save bookkeeping means
the links never happen. Instead the instrument script declares its context
once — which experiment setup, which device, optionally which measurement
run — and every ``save`` during the session automatically carries
``refers_to`` links to that context alongside the usual ``produced_by``.

``ensure_measurement_run`` creates (idempotently) the run record itself with
the same edges the web forms make: ``measured_in`` the setup, ``refers_to``
the device, ``performed_on`` the instrument.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Mapping

from labdata import log
from labdata.client import LabData
from labdata.save import _link, save
from labdata.spool import Spool

_Id = uuid.UUID | str

DEFAULT_DATA_DIR = Path.home() / "autolab-data"


def ensure_measurement_run(
    client: LabData,
    name: str,
    *,
    source_key: str,
    setup_id: _Id | None = None,
    device_id: _Id | None = None,
    instrument_id: _Id | None = None,
    kind: str = "",
    body: str = "",
    extra: Mapping[str, object] | None = None,
) -> dict:
    """Create the measurement_run for a session, idempotently.

    Safe to call on every acquisition-script start: the source_key replays
    to the same record, and its provenance edges re-apply as no-ops.
    """
    links = [
        _link(relation, ref)
        for relation, ref in (
            ("measured_in", setup_id),
            ("refers_to", device_id),
            ("performed_on", instrument_id),
        )
        if ref is not None
    ]
    payload: dict = {**(extra or {}), "name": name}
    if kind:
        payload["kind"] = kind
    if body:
        payload["body"] = body
    return client.create_entity(
        "measurement_run", payload, source_key=source_key, links=links
    )


@dataclass
class MeasurementSession:
    """Everything an instrument script needs to save linked data.

    ``run_id``/``setup_id``/``device_id`` become ``refers_to`` links on every
    artifact saved through the session; ``producer_id`` (instrument or agent)
    becomes an artifact's ``produced_by``. ``instrument_id`` is what runs
    are ``performed_on``; it is separate because the producer is often the
    writing agent, which a run is not performed on. With ``storage_dir`` (the shared artifact store
    as mounted here) files are registered by path; without it they are
    written under ``data_dir`` and uploaded over HTTP.
    """

    client: LabData
    spool: Spool
    storage_dir: Path | None = None
    data_dir: Path = DEFAULT_DATA_DIR
    producer_id: _Id | None = None
    instrument_id: _Id | None = None
    run_id: _Id | None = None
    setup_id: _Id | None = None
    device_id: _Id | None = None
    extra_related_ids: tuple[_Id, ...] = field(default_factory=tuple)

    def context_ids(self) -> list[_Id]:
        bound = (self.run_id, self.setup_id, self.device_id)
        return [i for i in (*bound, *self.extra_related_ids) if i is not None]

    def start_run(
        self,
        name: str,
        *,
        source_key: str,
        kind: str = "",
        body: str = "",
        extra: Mapping[str, object] | None = None,
    ) -> dict:
        """Create (or replay) the session's measurement_run and bind it."""
        run = ensure_measurement_run(
            self.client,
            name,
            source_key=source_key,
            setup_id=self.setup_id,
            device_id=self.device_id,
            instrument_id=self.instrument_id,
            kind=kind,
            body=body,
            extra=extra,
        )
        self.run_id = run["id"]
        return run

    def save(
        self,
        data: object,
        kind: str,
        name: str,
        *,
        related_ids: Iterable[_Id] = (),
        extra: Mapping[str, object] | None = None,
        subdir: str | Path = "",
    ) -> dict:
        return save(
            data,
            kind,
            name,
            self.storage_dir or self.data_dir,
            self.client,
            self.spool,
            producer_id=self.producer_id,
            related_ids=[*self.context_ids(), *related_ids],
            extra=extra,
            subdir=subdir,
            upload=self.storage_dir is None,
        )

    def log_measurement(self, name: str, **kwargs: object) -> dict:
        """``labdata.log_measurement`` in this session; setup, device, and
        instrument default to the session's."""
        return log.log_measurement(name, session=self, **kwargs)  # type: ignore[arg-type]

    def log_analysis(self, name: str, **kwargs: object) -> dict:
        """``labdata.log_analysis`` in this session."""
        return log.log_analysis(name, session=self, **kwargs)  # type: ignore[arg-type]
