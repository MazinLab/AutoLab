import { useEffect } from "react";

import type { Entity } from "../../api/client";

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function formatBytes(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  if (value < 1024) {
    return `${value} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = units[0];
  for (const nextUnit of units.slice(1)) {
    if (size < 1024) {
      break;
    }
    size /= 1024;
    unit = nextUnit;
  }
  return `${size.toFixed(size >= 10 ? 0 : 1)} ${unit}`;
}

export function artifactDownloadUrl(artifact: Entity): string {
  return `/api/artifacts/${encodeURIComponent(artifact.id)}/download`;
}

export function ArtifactCard({
  artifact,
  onZoom,
}: {
  artifact: Entity;
  onZoom?: (artifact: Entity) => void;
}) {
  const downloadUrl = artifactDownloadUrl(artifact);
  const mediaType = stringField(artifact.media_type);
  const dataFormat = stringField(artifact.data_format);
  const size = formatBytes(artifact.size_bytes);
  const displayName = artifact.name || artifact.accession;
  const meta = [mediaType || dataFormat || "File", size]
    .filter(Boolean)
    .join(" · ");

  if (mediaType.startsWith("image/")) {
    // Plots are the payload: show them full size inline, no click required.
    return (
      <figure className="artifact-figure">
        <button
          aria-label={`View ${displayName} full screen`}
          className="artifact-figure-zoom"
          onClick={() => onZoom?.(artifact)}
          type="button"
        >
          <img alt={displayName} loading="lazy" src={downloadUrl} />
        </button>
        <figcaption className="artifact-figure-caption">
          <div>
            <h3>{displayName}</h3>
            <p>{meta}</p>
          </div>
          <a href={downloadUrl} download>
            Download
          </a>
        </figcaption>
      </figure>
    );
  }

  return (
    <article className="artifact-card">
      <div className="artifact-file-type" aria-hidden="true">
        {(dataFormat || mediaType || "file").slice(0, 8)}
      </div>
      <div>
        <h3>{displayName}</h3>
        <p>{meta}</p>
        <a href={downloadUrl} download>
          Download
        </a>
      </div>
    </article>
  );
}

export function ImageLightbox({
  artifact,
  onClose,
}: {
  artifact: Entity;
  onClose: () => void;
}) {
  const displayName = artifact.name || artifact.accession;

  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      aria-label={displayName}
      aria-modal="true"
      className="image-lightbox"
      onClick={onClose}
      role="dialog"
    >
      <button
        aria-label="Close full screen view"
        className="image-lightbox-close"
        onClick={onClose}
        type="button"
      >
        ×
      </button>
      <img alt={displayName} src={artifactDownloadUrl(artifact)} />
      <p className="image-lightbox-caption">{displayName}</p>
    </div>
  );
}
