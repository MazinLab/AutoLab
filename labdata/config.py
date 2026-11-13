"""Environment-based configuration for instrument PCs and notebooks.

One env-var convention instead of per-script constructor plumbing:

    AUTOLAB_URL          catalog base URL (required)
    AUTOLAB_ACTOR_ID     person/agent UUID to write as (optional: on the
                         tailnet the server attributes writes to your login)
    AUTOLAB_INSTRUMENT_ID  instrument (UUID or accession) runs logged from this
                         machine are performed_on (optional)
    AUTOLAB_STORAGE_DIR  the shared artifact store as mounted on THIS machine
                         (optional; without it files are uploaded over HTTP)
    AUTOLAB_DATA_DIR     where save() keeps local files in upload mode
                         (default: ~/autolab-data)
    AUTOLAB_SPOOL_DIR    durable outbox dir (default: ~/.autolab-spool)
    AUTOLAB_TIMEOUT_S    HTTP timeout for small calls (default 5)

``session_from_env`` is the one-call setup an acquisition script needs.
"""

from __future__ import annotations

import os
import uuid
from pathlib import Path

from labdata.client import LabData
from labdata.session import DEFAULT_DATA_DIR, MeasurementSession
from labdata.spool import Spool

_Id = uuid.UUID | str


def _require(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"{name} is not set")
    return value


def _path(name: str) -> Path | None:
    value = os.environ.get(name, "").strip()
    return Path(value).expanduser() if value else None


def client_from_env() -> LabData:
    return LabData.for_url(
        _require("AUTOLAB_URL"),
        actor_id=os.environ.get("AUTOLAB_ACTOR_ID") or None,
        timeout=float(os.environ.get("AUTOLAB_TIMEOUT_S", "5")),
    )


def spool_from_env() -> Spool:
    return Spool(_path("AUTOLAB_SPOOL_DIR") or Path.home() / ".autolab-spool")


def session_from_env(
    *,
    producer_id: _Id | None = None,
    instrument_id: _Id | None = None,
    run_id: _Id | None = None,
    setup_id: _Id | None = None,
    device_id: _Id | None = None,
) -> MeasurementSession:
    return MeasurementSession(
        client=client_from_env(),
        spool=spool_from_env(),
        storage_dir=_path("AUTOLAB_STORAGE_DIR"),
        data_dir=_path("AUTOLAB_DATA_DIR") or DEFAULT_DATA_DIR,
        producer_id=producer_id or os.environ.get("AUTOLAB_ACTOR_ID") or None,
        instrument_id=instrument_id
        or os.environ.get("AUTOLAB_INSTRUMENT_ID")
        or None,
        run_id=run_id,
        setup_id=setup_id,
        device_id=device_id,
    )
