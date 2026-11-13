import type { ReactElement } from "react";

import { uploadArtifact, type Entity } from "../api/client";

/* Attachment machinery shared by the quick note, the setup log composer, and
   the record page's attach control: picking (camera, file picker, clipboard),
   the selected-file list with per-file errors, and per-file upload. */

export function fileKey(file: File): string {
  return `${file.name}:${file.size}`;
}

/** Merge newly picked files, skipping name+size duplicates. */
export function mergeFiles(current: File[], added: Iterable<File>): File[] {
  const next = [...current];
  for (const file of added) {
    if (!next.some((existing) => fileKey(existing) === fileKey(file))) {
      next.push(file);
    }
  }
  return next;
}

export interface UploadOutcome {
  uploaded: Entity[];
  failed: File[];
  // Error message per failed file, keyed by fileKey.
  errors: Record<string, string>;
}

/** Upload each file on its own so one failure never hides the others. */
export async function uploadFilesTo(
  entityId: string,
  files: File[],
  relation: "annotates" | "refers_to" = "annotates",
): Promise<UploadOutcome> {
  const outcome: UploadOutcome = { uploaded: [], failed: [], errors: {} };
  for (const file of files) {
    try {
      outcome.uploaded.push(
        await uploadArtifact(file, { linkEntityId: entityId, relation }),
      );
    } catch (error: unknown) {
      outcome.failed.push(file);
      outcome.errors[fileKey(file)] =
        error instanceof Error ? error.message : "The upload failed.";
    }
  }
  return outcome;
}

// Browsers name clipboard images "image.png" (or nothing); several pastes in
// one entry would then collide as duplicates and all read the same.
const GENERIC_PASTE_NAME = /^(image\.\w+|blob)?$/i;

/** Files on a paste event (screenshots, copied images), renamed by time
 * when the browser gave them a generic name. Empty for a text paste. */
export function pastedFiles(clipboard: Pick<DataTransfer, "files"> | null): File[] {
  const files = Array.from(clipboard?.files ?? []);
  const stamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, "")
    .replace("T", "-");
  return files.map((file, index) => {
    if (!GENERIC_PASTE_NAME.test(file.name)) {
      return file;
    }
    const extension = file.type.split("/")[1]?.split("+")[0] || "bin";
    const suffix = files.length > 1 ? `-${index + 1}` : "";
    return new File([file], `pasted-${stamp}${suffix}.${extension}`, {
      type: file.type,
    });
  });
}

/** Camera and file-picker buttons; the labels are the buttons and the
 * inputs are hidden by the shared .attachment-browse rule. */
export function AttachSources({
  className = "attach-sources",
  disabled = false,
  filesLabel = "Attach files",
  onAdd,
}: {
  className?: string;
  disabled?: boolean;
  filesLabel?: string;
  onAdd: (files: File[]) => void;
}): ReactElement {
  const pick = (input: HTMLInputElement): void => {
    // Copy now: Safari empties this FileList in place when the input is
    // cleared, which happens before React runs any state updater.
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length > 0) {
      onAdd(files);
    }
  };
  return (
    <div className={className}>
      <label className="attachment-browse attach-source">
        Take photo
        <input
          accept="image/*"
          aria-label="Take a photo to attach"
          capture="environment"
          disabled={disabled}
          onChange={(event) => pick(event.target)}
          type="file"
        />
      </label>
      <label className="attachment-browse attach-source">
        Choose files
        <input
          aria-label={filesLabel}
          disabled={disabled}
          multiple
          onChange={(event) => pick(event.target)}
          type="file"
        />
      </label>
    </div>
  );
}

/** Selected files, each with its upload error (if any) and a Remove button. */
export function AttachmentList({
  className = "attachment-list",
  disabled = false,
  errors,
  files,
  onRemove,
}: {
  className?: string;
  disabled?: boolean;
  errors: Record<string, string>;
  files: File[];
  onRemove: (index: number) => void;
}): ReactElement | null {
  if (files.length === 0) {
    return null;
  }
  return (
    <ul className={className}>
      {files.map((file, index) => (
        <li key={fileKey(file)}>
          <span className="attachment-name">{file.name}</span>
          {errors[fileKey(file)] ? (
            <span className="attachment-error">{errors[fileKey(file)]}</span>
          ) : null}
          <button
            aria-label={`Remove ${file.name}`}
            className="text-button"
            disabled={disabled}
            onClick={() => onRemove(index)}
            type="button"
          >
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}
