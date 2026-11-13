import { type FormEvent, type ReactElement, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import {
  ApiError,
  createEntity,
  getEntity,
  getLineageGraph,
  listEntities,
  patchEntity,
  type Entity,
  type EntityInput,
  type EntityLink,
  type EntityResponse,
  type EventRecord,
  type LineageEdge,
  type LineageNode,
} from "../../api/client";
import {
  AttachSources,
  AttachmentList,
  mergeFiles,
  pastedFiles,
  uploadFilesTo,
} from "../../components/attachments";
import { Markdown } from "../../components/Markdown";
import { MarkdownEditor } from "../../components/MarkdownEditor";
import { enqueueCreate, isNetworkFailure } from "../../offline/outbox";
import { READ_ONLY_EXPLANATION, useCanWrite } from "../../shell/connection";
import { ArtifactCard } from "./ArtifactCard";
import { toDatetimeLocal } from "./EntityEditor";
import { entityRoute, logMeasurementLink } from "./entityRoute";

/* The running log on an experiment setup's page: a composer that files
   Experiment notes against the setup in one step, and the setup's notes,
   measurement runs, and analyses newest first. */

const LOG_TEMPLATE = "Experiment";
const LOGGED_RECORD_TYPES = new Set(["measurement_run", "analysis_run"]);
const NAME_LENGTH = 80;

export function isLogNote(note: Entity): boolean {
  return note.template === LOG_TEMPLATE;
}

function plainText(line: string): string {
  const text = line
    .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|~~|[`*]/g, "")
    .trim();
  // Fences and horizontal rules carry no title.
  return /^[-=_*`\s]*$/.test(text) ? "" : text;
}

function formatLocal(value: string): string {
  return new Date(value).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** An entry's title: its first line of text, markdown stripped; a timestamp
 * when the entry is only attachments. */
export function logEntryName(body: string, now = new Date()): string {
  const line = body.split(/\r?\n/).map(plainText).find(Boolean);
  if (!line) {
    return `Log entry ${formatLocal(now.toISOString())}`;
  }
  return line.length > NAME_LENGTH
    ? `${line.slice(0, NAME_LENGTH - 1).trimEnd()}…`
    : line;
}

async function noteAttachments(noteId: string): Promise<Entity[]> {
  // Uploads point at the note (artifact annotates note), so they sit
  // downstream of it.
  const graph = await getLineageGraph(noteId, {
    direction: "down",
    depth: 1,
    relations: ["annotates"],
  });
  return Promise.all(
    graph.nodes
      .filter((node) => node.id !== noteId && node.entity_type === "artifact")
      .map((node) =>
        getEntity("artifact", node.id).then((response) => response.data),
      ),
  );
}

/* Files that belong to an entry already saved or queued. They stay bound to
   it until they upload or are removed, so they never drift onto a later
   entry. A queued entry has no note yet: re-posting its payload carries the
   same source_key, which the server answers with the one note. */
interface RetainedFiles {
  note: Entity | null;
  payload: EntityInput;
  files: File[];
  errors: Record<string, string>;
}

function LogComposer({
  canWrite,
  devices,
  onAttached,
  onCreated,
  setup,
}: {
  canWrite: boolean;
  devices: LineageNode[];
  onAttached: (noteId: string, artifacts: Entity[]) => void;
  onCreated: (note: Entity) => void;
  setup: Entity;
}): ReactElement {
  const [body, setBody] = useState("");
  // Files for the next entry; retained groups hold the earlier ones.
  const [files, setFiles] = useState<File[]>([]);
  const [retained, setRetained] = useState<RetainedFiles[]>([]);
  // Device selection stays between entries: a cooldown's entries are
  // usually about the same device.
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<{
    tone: "error" | "success";
    text: string;
  } | null>(null);
  // Same idempotency scheme as the quick note: one key per entry, kept
  // across retries so an outbox replay dedupes server-side.
  const sourceKeyRef = useRef<string | null>(null);
  const hasContent = body.trim().length > 0 || files.length > 0;
  const canSave = canWrite && !isSaving;

  function retain(group: RetainedFiles): void {
    setRetained((current) => [...current, group]);
  }

  function replaceRetained(
    group: RetainedFiles,
    next: RetainedFiles | null,
  ): void {
    setRetained((current) =>
      current.flatMap((existing) =>
        existing !== group ? [existing] : next && next.files.length > 0 ? [next] : [],
      ),
    );
  }

  async function uploadRetained(group: RetainedFiles): Promise<void> {
    setIsSaving(true);
    setMessage(null);
    try {
      const note = group.note ?? (await createEntity("note", group.payload));
      if (!group.note) {
        onCreated(note);
      }
      const { uploaded, failed, errors } = await uploadFilesTo(note.id, group.files);
      if (uploaded.length > 0) {
        onAttached(note.id, uploaded);
      }
      replaceRetained(group, { ...group, note, files: failed, errors });
    } catch (error: unknown) {
      setMessage({
        tone: "error",
        text: isNetworkFailure(error)
          ? "Still offline; the files stay with their entry."
          : error instanceof Error
            ? error.message
            : "The files did not upload.",
      });
    } finally {
      setIsSaving(false);
    }
  }

  async function submit(): Promise<void> {
    if (!canSave || !hasContent) {
      return;
    }
    setIsSaving(true);
    setMessage(null);
    const sourceKey = sourceKeyRef.current ?? `web:${crypto.randomUUID()}`;
    sourceKeyRef.current = sourceKey;
    const links: EntityLink[] = [setup.id, ...deviceIds].map((id) => ({
      relation: "refers_to",
      dst_id: id,
    }));
    const projectId =
      typeof setup.project_id === "string" && setup.project_id
        ? setup.project_id
        : null;
    const payload = {
      name: logEntryName(body),
      body,
      template: LOG_TEMPLATE,
      source_key: sourceKey,
      links,
      ...(projectId ? { project_id: projectId } : {}),
    };
    const selected = files;
    try {
      const note = await createEntity("note", payload);
      sourceKeyRef.current = null;
      setBody("");
      setFiles([]);
      onCreated(note);
      const { uploaded, failed, errors } = await uploadFilesTo(note.id, selected);
      if (uploaded.length > 0) {
        onAttached(note.id, uploaded);
      }
      if (failed.length > 0) {
        retain({ note, payload, files: failed, errors });
      }
    } catch (error: unknown) {
      if (!isNetworkFailure(error)) {
        setMessage({
          tone: "error",
          text:
            error instanceof Error ? error.message : "The entry was not saved.",
        });
        return;
      }
      try {
        enqueueCreate("note", payload);
      } catch {
        setMessage({
          tone: "error",
          text:
            "You appear to be offline and the entry could not be queued. " +
            "Your draft is kept; retry when the connection returns.",
        });
        return;
      }
      sourceKeyRef.current = null;
      setBody("");
      setFiles([]);
      if (selected.length > 0) {
        retain({ note: null, payload, files: selected, errors: {} });
      }
      setMessage({
        tone: "success",
        text:
          "Offline: the entry is queued and will sync when the connection " +
          "returns.",
      });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form
      className="log-composer"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        void submit();
      }}
    >
      {/* Losing access keeps the draft (text, photos, chips) in place;
          only saving waits for access to return. */}
      {canWrite ? null : (
        <p className="readonly-banner">
          <strong>Read only.</strong> {READ_ONLY_EXPLANATION}
        </p>
      )}
      <label className="visually-hidden" htmlFor="setup-log-body">
        Log entry
      </label>
      {/* Paste and the save shortcut bubble up from MarkdownEditor's
          textarea, so the shared editor needs no hooks for them. */}
      <div
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
        onPaste={(event) => {
          const pasted = pastedFiles(event.clipboardData);
          if (pasted.length > 0) {
            event.preventDefault();
            setFiles((current) => mergeFiles(current, pasted));
          }
        }}
      >
        <MarkdownEditor
          disabled={isSaving}
          id="setup-log-body"
          onChange={setBody}
          placeholder="What happened? Paste a plot screenshot to attach it. Ctrl/⌘+Enter saves."
          rows={4}
          value={body}
        />
      </div>
      {devices.length > 0 ? (
        <div
          aria-label="Devices this entry is about"
          className="action-toggles log-composer-devices"
          role="group"
        >
          {devices.map((device) => {
            const isSelected = deviceIds.includes(device.id);
            return (
              <button
                aria-pressed={isSelected}
                className={`action-toggle${isSelected ? " action-toggle--active" : ""}`}
                key={device.id}
                onClick={() =>
                  setDeviceIds((current) =>
                    isSelected
                      ? current.filter((id) => id !== device.id)
                      : [...current, device.id],
                  )
                }
                type="button"
              >
                {device.name || device.accession}
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="log-composer-actions">
        <AttachSources
          disabled={isSaving}
          onAdd={(added) => setFiles((current) => mergeFiles(current, added))}
        />
        <button
          className="primary-button"
          disabled={!canSave || !hasContent}
          type="submit"
        >
          {isSaving ? "Saving…" : "Add to log"}
        </button>
      </div>
      <AttachmentList
        className="attach-file-list"
        disabled={isSaving}
        errors={{}}
        files={files}
        onRemove={(index) =>
          setFiles((current) => current.filter((_, i) => i !== index))
        }
      />
      {retained.map((group) => (
        <div
          className="form-message form-message--error"
          key={String(group.payload.source_key)}
        >
          <p>
            {group.note
              ? `"${group.note.name}" was saved, but these files did not upload.`
              : `"${String(group.payload.name)}" is queued offline; attach its files once you are back online.`}
          </p>
          <AttachmentList
            className="attach-file-list"
            disabled={isSaving}
            errors={group.errors}
            files={group.files}
            onRemove={(index) =>
              replaceRetained(group, {
                ...group,
                files: group.files.filter((_, i) => i !== index),
              })
            }
          />
          <button
            className="secondary-button"
            disabled={!canSave}
            onClick={() => void uploadRetained(group)}
            type="button"
          >
            {group.note ? "Retry upload" : "Attach now"}
          </button>
        </div>
      ))}
      {message ? (
        <p
          aria-live="polite"
          className={`form-message form-message--${message.tone}`}
        >
          {message.text}
        </p>
      ) : null}
    </form>
  );
}

function EndSetupControl({
  etag,
  onEnded,
  setup,
}: {
  etag: string | null;
  onEnded: (response: EntityResponse) => void;
  setup: Entity;
}): ReactElement {
  const [isOpen, setIsOpen] = useState(false);
  const [endedAt, setEndedAt] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) {
    return (
      <button
        className="secondary-button"
        onClick={() => {
          setEndedAt(toDatetimeLocal(new Date().toISOString()));
          setError(null);
          setIsOpen(true);
        }}
        type="button"
      >
        End setup
      </button>
    );
  }

  async function save(): Promise<void> {
    // datetime-local values carry no zone; Date reads them as local time.
    const ended = new Date(endedAt);
    if (Number.isNaN(ended.getTime())) {
      setError("Enter when the setup ended.");
      return;
    }
    const startedMs =
      typeof setup.started_at === "string" ? Date.parse(setup.started_at) : NaN;
    if (ended.getTime() < startedMs) {
      setError("The end time is before the setup started.");
      return;
    }
    setIsSaving(true);
    setError(null);
    try {
      onEnded(
        await patchEntity(
          setup.entity_type,
          setup.id,
          { ended_at: ended.toISOString() },
          etag ?? undefined,
        ),
      );
    } catch (saveError: unknown) {
      setError(
        saveError instanceof ApiError && saveError.status === 412
          ? "This setup changed since you loaded it. Reload the page, then end it again."
          : saveError instanceof Error
            ? saveError.message
            : "The setup could not be ended.",
      );
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <form
      className="end-setup-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label htmlFor="setup-ended-at">Ended at</label>
      <input
        id="setup-ended-at"
        onChange={(event) => setEndedAt(event.target.value)}
        required
        type="datetime-local"
        value={endedAt}
      />
      <button className="primary-button" disabled={isSaving} type="submit">
        {isSaving ? "Saving…" : "End setup"}
      </button>
      <button
        className="text-button"
        disabled={isSaving}
        onClick={() => setIsOpen(false)}
        type="button"
      >
        Cancel
      </button>
      {error ? (
        <p className="form-message form-message--error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

type LogItem =
  | { kind: "note"; at: string; actorId: string | null; note: Entity }
  | {
      kind: "record";
      at: string | null;
      actorId: string | null;
      record: LineageNode;
    };

function itemTime(item: LogItem): number {
  return item.at ? Date.parse(item.at) : -Infinity;
}

export function SetupLog({
  etag,
  events,
  linked,
  notes,
  onSetupChanged,
  onZoom,
  relatedEdges,
  setup,
}: {
  etag: string | null;
  // The setup's event history, newest first; link events date the runs.
  events: EventRecord[];
  linked: LineageNode[];
  // The setup's Experiment notes.
  notes: Entity[];
  onSetupChanged: (response: EntityResponse) => void;
  onZoom: (artifact: Entity) => void;
  relatedEdges: LineageEdge[];
  setup: Entity;
}): ReactElement {
  const canWrite = useCanWrite();
  // Entries written here since the page loaded; shown without a refetch.
  const [added, setAdded] = useState<Entity[]>([]);
  const [attachments, setAttachments] = useState<Record<string, Entity[]>>({});
  const [authors, setAuthors] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      listEntities("person", { limit: 100 }),
      listEntities("agent", { limit: 100 }),
    ])
      .then(([people, agents]) => {
        if (!cancelled) {
          setAuthors(
            Object.fromEntries(
              [...people, ...agents].map((actor) => [
                actor.id,
                actor.name || actor.accession,
              ]),
            ),
          );
        }
      })
      // Entries simply show no author.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const noteIds = notes.map((note) => note.id).join(",");
  useEffect(() => {
    let cancelled = false;
    for (const note of notes) {
      noteAttachments(note.id)
        .then((artifacts) => {
          if (!cancelled) {
            setAttachments((current) => ({ ...current, [note.id]: artifacts }));
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
    // Keyed on the ids: the parent hands over a fresh array every render.
  }, [noteIds]);

  const devices = relatedEdges
    .filter((edge) => edge.relation === "mounted_in" && edge.dst_id === setup.id)
    .map((edge) => linked.find((node) => node.id === edge.src_id))
    .filter((node): node is LineageNode => node?.entity_type === "device");

  const loadedIds = new Set(notes.map((note) => note.id));
  const items: LogItem[] = [
    ...[...added.filter((note) => !loadedIds.has(note.id)), ...notes].map(
      (note): LogItem => ({
        kind: "note",
        at: note.created_at,
        actorId: note.created_by_id,
        note,
      }),
    ),
    ...linked
      .filter((node) => LOGGED_RECORD_TYPES.has(node.entity_type))
      .map((record): LogItem => {
        const link = events.find(
          (event) =>
            event.action === "linked" &&
            (event.entity_id === record.id ||
              event.payload.dst_id === record.id),
        );
        return {
          kind: "record",
          at: link?.at ?? null,
          actorId: link?.actor_id ?? null,
          record,
        };
      }),
  ].sort((left, right) => itemTime(right) - itemTime(left));

  const endedAt =
    typeof setup.ended_at === "string" && setup.ended_at ? setup.ended_at : null;

  return (
    <section className="entity-section setup-log" aria-labelledby="setup-log-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Session</p>
          <h2 id="setup-log-heading">Running log</h2>
        </div>
        <div className="entity-header-actions">
          {canWrite ? (
            <Link className="secondary-button" to={logMeasurementLink(setup.id)}>
              Log measurement
            </Link>
          ) : null}
          {endedAt ? (
            <span className="setup-ended">Ended {formatLocal(endedAt)}</span>
          ) : canWrite ? (
            <EndSetupControl etag={etag} onEnded={onSetupChanged} setup={setup} />
          ) : null}
        </div>
      </div>
      <LogComposer
        canWrite={canWrite}
        devices={devices}
        onAttached={(noteId, artifacts) =>
          setAttachments((current) => ({
            ...current,
            [noteId]: [...(current[noteId] ?? []), ...artifacts],
          }))
        }
        onCreated={(note) =>
          setAdded((current) =>
            current.some((existing) => existing.id === note.id)
              ? current
              : [note, ...current],
          )
        }
        setup={setup}
      />
      {items.length > 0 ? (
        <ol aria-label="Log entries" className="setup-log-entries">
          {items.map((item) => {
            const author = item.actorId ? authors[item.actorId] : undefined;
            const meta = (
              <>
                {item.at ? (
                  <time dateTime={item.at}>{formatLocal(item.at)}</time>
                ) : null}
                {author ? <span>{author}</span> : null}
              </>
            );
            if (item.kind === "record") {
              return (
                <li className="log-record" key={item.record.id}>
                  {meta}
                  <span>{item.record.entity_type.replaceAll("_", " ")}</span>
                  <Link to={entityRoute(item.record.id)}>
                    {item.record.name || item.record.accession}
                  </Link>
                </li>
              );
            }
            const { note } = item;
            const body = typeof note.body === "string" ? note.body : "";
            const files = attachments[note.id] ?? [];
            return (
              <li className="note-card log-entry" key={note.id}>
                <p className="log-entry-meta">
                  {meta}
                  <Link to={entityRoute(note.id)}>{note.accession}</Link>
                </p>
                {body.trim() ? (
                  <div className="log-entry-body">
                    <Markdown source={body} />
                  </div>
                ) : (
                  <h3>{note.name || note.accession}</h3>
                )}
                {files.length > 0 ? (
                  <div className="log-entry-files">
                    {files.map((artifact) => (
                      <ArtifactCard
                        artifact={artifact}
                        key={artifact.id}
                        onZoom={onZoom}
                      />
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="empty-state">
          No entries yet. Observations, plots, and runs for this setup collect
          here.
        </p>
      )}
    </section>
  );
}
