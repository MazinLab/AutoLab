from __future__ import annotations

import json
import mimetypes
import uuid
from collections.abc import Mapping, Sequence
from contextlib import nullcontext
from pathlib import Path
from types import TracebackType
from typing import cast

import httpx


class LabData:
    def __init__(
        self,
        http: httpx.Client,
        actor_id: uuid.UUID | str | None = None,
        upload_timeout_s: float = 600.0,
    ) -> None:
        self.http = http
        self.actor_id = actor_id
        self.upload_timeout_s = upload_timeout_s

    @classmethod
    def for_url(
        cls,
        base_url: str,
        actor_id: uuid.UUID | str | None = None,
        timeout: float = 5.0,
    ) -> LabData:
        return cls(
            httpx.Client(base_url=base_url, timeout=timeout),
            actor_id=actor_id,
        )

    def close(self) -> None:
        self.http.close()

    def __enter__(self) -> LabData:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()

    def register_artifact(
        self,
        payload: dict,
        source_key: str,
        links: list[dict] | None = None,
    ) -> dict:
        """Register an artifact and its provenance edges in ONE transaction.

        Inline links close the crash window where the artifact commits but
        its edges don't; source_key replay re-applies them idempotently.
        """
        body = dict(payload)
        body["source_key"] = source_key
        if links:
            body["links"] = links
        return self._json(
            self.http.post("/api/artifact", json=body, headers=self._headers())
        )

    def create_entity(
        self,
        entity_type: str,
        payload: dict,
        source_key: str | None = None,
        links: list[dict] | None = None,
    ) -> dict:
        """Create a catalog entity (with links) in one transaction.

        A source_key makes creation idempotent: instrument scripts can call
        this on every run start and always get the same record back.
        """
        body = dict(payload)
        if source_key is not None:
            body["source_key"] = source_key
        if links:
            body["links"] = links
        return self._json(
            self.http.post(
                f"/api/{entity_type}", json=body, headers=self._headers()
            )
        )

    def upload(
        self,
        content: Path | bytes,
        *,
        filename: str | None = None,
        name: str | None = None,
        media_type: str | None = None,
        links: Sequence[dict] = (),
        metadata: Mapping[str, object] | None = None,
        source_key: str | None = None,
    ) -> dict:
        """Send bytes to the catalog's store and register them as an artifact.

        With a source_key the upload is idempotent per operation: a replay
        returns the artifact already made (and re-applies the links).
        Without one the server deduplicates by checksum.
        """
        if filename is None:
            filename = content.name if isinstance(content, Path) else "upload.bin"
        media_type = (
            media_type
            or mimetypes.guess_type(filename)[0]
            or "application/octet-stream"
        )
        form: dict[str, str] = {}
        if name:
            form["name"] = name
        if links:
            form["links"] = json.dumps(list(links))
        if metadata:
            form["metadata"] = json.dumps(dict(metadata), allow_nan=False)
        if source_key:
            form["source_key"] = source_key
        opened = (
            content.open("rb") if isinstance(content, Path) else nullcontext(content)
        )
        with opened as body:
            response = self.http.post(
                "/api/artifacts/upload",
                data=form,
                files={"file": (filename, body, media_type)},
                headers=self._headers(),
                # Short connect so an unreachable catalog fails fast; long
                # read/write because the body may be gigabytes.
                timeout=httpx.Timeout(self.upload_timeout_s, connect=5.0),
            )
        return self._json(response)

    def get(self, ref: uuid.UUID | str) -> dict:
        """Fetch a record by UUID or accession code."""
        try:
            entity_id = uuid.UUID(str(ref))
        except ValueError:
            accession = str(ref)
        else:
            registry = self._json(
                self.http.get(f"/api/entities/{entity_id}/registry")
            )
            accession = registry["accession"]
        return self._json(self.http.get(f"/api/e/{accession}"))

    def add_edge(
        self,
        src_id: uuid.UUID | str,
        relation: str,
        dst_id: uuid.UUID | str,
    ) -> dict:
        return self._json(
            self.http.post(
                "/api/edges",
                json={
                    "src_id": str(src_id),
                    "relation": relation,
                    "dst_id": str(dst_id),
                },
                headers=self._headers(),
            )
        )

    @staticmethod
    def _json(response: httpx.Response) -> dict:
        response.raise_for_status()
        return cast(dict, response.json())

    def _headers(self) -> dict[str, str] | None:
        if self.actor_id is None:
            return None
        return {"X-Actor-Id": str(self.actor_id)}
