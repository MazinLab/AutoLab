"""Write-ahead outbox for catalog writes.

Every write is journaled as one JSON entry before the catalog is contacted,
and ``send`` replays an entry the same way live and from ``flush``. Entry
kinds:

    register  (no "kind" key) artifact payload + edges for a file already in
              the shared store; replayed by source_key
    upload    a local file to send over HTTP, with its links and metadata;
              replayed by source_key
    log       a measurement_run or analysis_run: payload, references to
              resolve, project, and files to upload as ``annotates``;
              replayed by source_key, each file by ``<source_key>:file:<n>``

Files a log entry owns (rendered figures, copies of the caller's files) live
in ``blobs/<entry stem>/`` and are removed when the entry completes.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import uuid
from pathlib import Path
from typing import cast

import httpx

from labdata.client import LabData

logger = logging.getLogger(__name__)


class SpoolJournalError(RuntimeError):
    """The spool journal could not be written after a completed acquisition.

    The data file is preserved; ``data_path``/``sidecar_path``/``source_key``
    carry everything needed to register the artifact manually or re-journal
    the sidecar once the spool is healthy again.
    """

    def __init__(
        self,
        message: str,
        *,
        data_path: Path,
        sidecar_path: Path | None,
        source_key: str,
    ) -> None:
        super().__init__(message)
        self.data_path = data_path
        self.sidecar_path = sidecar_path
        self.source_key = source_key


class UnresolvedReference(ValueError):
    """An entry refers to a spooled record that failed to reach the catalog."""


class Spool:
    def __init__(self, dir: Path) -> None:
        # Absolute, so blob paths written into entries survive a chdir and
        # `python -m labdata flush` works from any directory.
        self.dir = Path(dir).expanduser().resolve()
        self.dir.mkdir(parents=True, exist_ok=True)

    def journal(self, op_id: uuid.UUID, entry: dict) -> Path:
        serialized = json.dumps(
            entry,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
        path = self.dir / f"{op_id}.json"
        temporary = self.dir / f".{op_id}.{uuid.uuid4().hex}.tmp"
        try:
            with temporary.open("x", encoding="utf-8") as stream:
                stream.write(serialized)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
        return path

    def blob_dir(self, op_id: uuid.UUID) -> Path:
        return self.dir / "blobs" / str(op_id)

    def pending(self) -> list[Path]:
        return sorted(self.dir.glob("*.json"))

    def dead(self) -> list[Path]:
        return sorted((self.dir / "dead").glob("*.json"))

    def send(self, client: LabData, path: Path) -> dict:
        """Replay one entry; on success remove it and its blobs.

        Returns the artifact or record the catalog sent back. HTTP errors
        propagate, leaving the entry in place.
        """
        result = self._replay(client, self.read(path))
        path.unlink(missing_ok=True)
        shutil.rmtree(self.dir / "blobs" / path.stem, ignore_errors=True)
        return result

    def flush(self, client: LabData) -> int:
        completed = 0
        for path in self.pending():
            if not path.exists():
                # Sent earlier in this flush as another entry's dependency.
                completed += 1
                continue
            try:
                self.send(client, path)
            except httpx.HTTPError as exc:
                if is_auth_error(exc):
                    # Every other entry would get the same answer.
                    logger.warning("spool flush stopped: %s", describe(exc))
                    break
                if is_retryable(exc):
                    logger.warning(
                        "spool replay failed for %s: %s", path.name, exc
                    )
                else:
                    self.dead_letter(path, exc)
                continue
            except UnresolvedReference as exc:
                logger.warning("spool entry %s held back: %s", path.name, exc)
                continue
            except (OSError, UnicodeError, ValueError, KeyError) as exc:
                self._quarantine(path, exc)
                continue
            completed += 1
        return completed

    def dead_letter(self, path: Path, error: Exception) -> None:
        """Move a permanently rejected entry to dead/ so it stops retrying
        but stays recoverable (fix the payload, move it back to the spool
        root, flush again)."""
        dead_dir = self.dir / "dead"
        try:
            dead_dir.mkdir(exist_ok=True)
            os.replace(path, dead_dir / path.name)
        except OSError:
            logger.exception(
                "failed to dead-letter rejected spool entry %s", path
            )
            return
        logger.error(
            "catalog permanently rejected spool entry %s: %s", path.name, error
        )

    def _replay(self, client: LabData, entry: dict) -> dict:
        match entry.get("kind", "register"):
            case "register":
                return client.register_artifact(
                    entry["artifact"], entry["source_key"], links=entry["edges"]
                )
            case "upload":
                return client.upload(
                    Path(entry["path"]),
                    name=entry["name"],
                    links=entry["links"],
                    metadata=entry["metadata"],
                    source_key=entry["source_key"],
                )
            case _:
                return self._replay_log(client, entry)

    def _replay_log(self, client: LabData, entry: dict) -> dict:
        payload = dict(entry["payload"])
        links = []
        inherited = None
        for ref in entry["refs"]:
            target = self._resolve(client, ref["ref"])
            links.append({"relation": ref["relation"], "dst_id": target["id"]})
            if ref["inherit_project"] and inherited is None:
                inherited = target.get("project_id")
        if entry["project"] is not None:
            payload["project_id"] = self._resolve(client, entry["project"])["id"]
        elif inherited is not None:
            payload["project_id"] = inherited
        record = client.create_entity(
            entry["entity_type"],
            payload,
            source_key=entry["source_key"],
            links=links,
        )
        annotates = [{"relation": "annotates", "dst_id": record["id"]}]
        for index, file in enumerate(entry["files"], start=1):
            client.upload(
                Path(file["path"]),
                filename=file["name"],
                links=annotates,
                source_key=f"{entry['source_key']}:file:{index}",
            )
        return record

    def _resolve(self, client: LabData, ref: str | dict) -> dict:
        if isinstance(ref, str):
            return client.get(ref)
        # A record logged while the catalog was unreachable: send its entry
        # first, or, if it already went, replay its source_key, which
        # returns the existing record unchanged. A dependency that failed
        # never reached the catalog, and replaying its key would create a
        # record holding only a name.
        path = self.dir / f"{ref['op_id']}.json"
        if path.exists():
            return self.send(client, path)
        for failed in ("dead", "quarantine"):
            if (self.dir / failed / path.name).exists():
                raise UnresolvedReference(
                    f"depends on {ref['entity_type']} {ref['name']!r}, whose "
                    f"spool entry is in {failed}/{path.name}; fix and flush it first"
                )
        return client.create_entity(
            ref["entity_type"], {"name": ref["name"]}, source_key=ref["source_key"]
        )

    @staticmethod
    def read(path: Path) -> dict:
        with path.open(encoding="utf-8") as stream:
            entry = json.load(stream, parse_constant=_reject_nonfinite)
        json.dumps(entry, allow_nan=False)
        if not isinstance(entry, dict):
            raise ValueError("spool entry must be a JSON object")
        if not isinstance(entry.get("source_key"), str):
            raise ValueError("spool entry source_key must be a string")
        match entry.get("kind", "register"):
            case "register":
                if not isinstance(entry.get("artifact"), dict):
                    raise ValueError("spool entry artifact must be a JSON object")
                _require_links(entry.get("edges"))
            case "upload":
                if not isinstance(entry.get("path"), str):
                    raise ValueError("upload entry path must be a string")
                _require_links(entry.get("links"))
            case "log":
                if not (
                    isinstance(entry.get("entity_type"), str)
                    and isinstance(entry.get("payload"), dict)
                    and isinstance(entry.get("refs"), list)
                    and isinstance(entry.get("files"), list)
                ):
                    raise ValueError("log entry is missing its record fields")
            case kind:
                raise ValueError(f"unknown spool entry kind {kind!r}")
        return cast(dict, entry)

    def _quarantine(self, path: Path, error: Exception) -> None:
        quarantine_dir = self.dir / "quarantine"
        try:
            quarantine_dir.mkdir(exist_ok=True)
            os.replace(path, quarantine_dir / path.name)
        except OSError:
            logger.exception(
                "failed to quarantine malformed spool entry %s", path
            )
            return
        logger.warning(
            "quarantined malformed spool entry %s: %s", path.name, error
        )


def _require_links(links: object) -> None:
    if not isinstance(links, list) or not all(
        isinstance(link, dict)
        and isinstance(link.get("relation"), str)
        and isinstance(link.get("dst_id", link.get("dst_accession")), str)
        for link in links
    ):
        raise ValueError("spool entry edges must be valid JSON objects")


def _reject_nonfinite(value: str) -> None:
    raise ValueError(f"non-finite JSON value: {value}")


def is_auth_error(error: httpx.HTTPError) -> bool:
    return isinstance(error, httpx.HTTPStatusError) and (
        error.response.status_code in (401, 403)
    )


def is_retryable(error: httpx.HTTPError) -> bool:
    """Transport failures and server-side conditions (5xx, 429) may resolve
    on their own, and 401/403 means this machine has no tailnet identity
    right now, not that the payload is wrong. Any other HTTP status is a
    permanent rejection of this payload and retrying cannot fix it."""
    if isinstance(error, httpx.HTTPStatusError):
        code = error.response.status_code
        return code >= 500 or code == 429 or is_auth_error(error)
    return True


def describe(error: httpx.HTTPError) -> str:
    if is_auth_error(error):
        code = cast(httpx.HTTPStatusError, error).response.status_code
        return (
            f"the catalog refused the write (HTTP {code}): this machine has "
            "no tailnet identity right now. Entries stay pending; join the "
            "lab tailnet, then run `python -m labdata flush`."
        )
    return str(error)
