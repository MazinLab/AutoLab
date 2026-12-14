import { type ReactElement, useEffect, useRef, useState } from "react";

import {
  ApiError,
  copyFabFlow,
  currentActorId,
  getFabFlow,
  listEntities,
  searchEntities,
  type Entity,
  type FabFlowStep,
  type SearchResult,
} from "../../api/client";
import "../results/results.css";

/* Copy another wafer's whole fab flow onto a wafer that has no steps yet:
   the retry path when copying during a clone failed, and the way to start a
   flow from an existing wafer's. */

/** One copy request, kept for resending: a retry with the same key and
 * actor returns a copy that landed without a response instead of a 409. */
export interface FlowCopyAttempt {
  sourceKey: string;
  actor: string | null;
}

/** Router state a clone leaves on the new wafer's page when its flow copy
 * failed, so the copy control opens with the source and attempt. */
export interface FlowCopyFailure extends FlowCopyAttempt {
  source: SearchResult;
  error: string;
  // Set when the server refused because the wafer already had steps: the
  // page then shows those steps with this message instead of the control.
  refusal?: string | null;
}

export function flowCopyFailureOf(state: unknown): FlowCopyFailure | null {
  const failure = (state as { flowCopyFailure?: FlowCopyFailure } | null)?.flowCopyFailure;
  return failure?.source?.id ? failure : null;
}

export function newFlowCopyAttempt(): FlowCopyAttempt {
  return { sourceKey: `web:${crypto.randomUUID()}`, actor: currentActorId() };
}

export function refusalMessage(waferLabel: string, sourceLabel: string): string {
  return `${waferLabel} already had steps, so nothing was copied from ${sourceLabel}.`;
}

/** Copy the flow. A 409 means the wafer already had steps (a replay of our
 * own copy returns 201), so nothing was copied: the wafer's current flow
 * comes back with refused set. */
export async function copyFlowOnce(
  waferId: string,
  sourceId: string,
  attempt: FlowCopyAttempt,
): Promise<{ steps: FabFlowStep[]; refused: boolean }> {
  try {
    const steps = await copyFabFlow(waferId, sourceId, attempt.sourceKey, attempt.actor);
    return { steps, refused: false };
  } catch (error: unknown) {
    if (error instanceof ApiError && error.status === 409) {
      return { steps: await getFabFlow(waferId, { fresh: true }), refused: true };
    }
    throw error;
  }
}

// Wafers whose name or description match, filtered by type on the server;
// an exact accession (which the list endpoint does not match) comes from
// the global search. Exact names rank first, then prefixes.
const LIST_LIMIT = 100;
const SHOWN_HITS = 20;

async function searchWafers(text: string, excludeId: string): Promise<SearchResult[]> {
  const [listed, searched] = await Promise.all([
    listEntities("wafer", { q: text, limit: LIST_LIMIT, order: "desc", orderBy: "updated" }),
    searchEntities(text, 10).catch(() => [] as SearchResult[]),
  ]);
  const lower = text.toLowerCase();
  const byAccession = searched.filter(
    (hit) => hit.entity_type === "wafer" && hit.accession.toLowerCase() === lower,
  );
  const rank = (hit: SearchResult) => {
    const name = (hit.name ?? "").toLowerCase();
    return name === lower ? 0 : name.startsWith(lower) ? 1 : 2;
  };
  const named = listed
    .map((row): SearchResult => ({
      id: row.id,
      entity_type: row.entity_type,
      accession: row.accession,
      name: row.name,
    }))
    .sort((a, b) => rank(a) - rank(b));
  const seen = new Set<string>([excludeId]);
  return [...byAccession, ...named]
    .filter((hit) => !seen.has(hit.id) && Boolean(seen.add(hit.id)))
    .slice(0, SHOWN_HITS);
}

type SearchState = "idle" | "loading" | "done" | "failed";

export function CopyFlowControl({
  wafer,
  failure = null,
  onCopied,
}: {
  wafer: Entity;
  failure?: FlowCopyFailure | null;
  // refusal is set when the wafer already had steps and nothing was copied.
  onCopied: (steps: FabFlowStep[], refusal: string | null) => void;
}): ReactElement {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchResult[]>([]);
  const [searchState, setSearchState] = useState<SearchState>("idle");
  const [source, setSource] = useState<SearchResult | null>(failure?.source ?? null);
  const [error, setError] = useState<string | null>(
    failure
      ? `${wafer.name || wafer.accession} was created, but its fab flow was not ` +
          `copied (${failure.error}). Copy it again here.`
      : null,
  );
  const [isCopying, setIsCopying] = useState(false);
  // Retries from the same source reuse the attempt (a clone's included).
  const attempt = useRef<{ sourceId: string; attempt: FlowCopyAttempt } | null>(
    failure ? { sourceId: failure.source.id, attempt: failure } : null,
  );
  // A copy finishing after this control is gone (page left, control
  // closed) reports to nobody.
  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    const text = query.trim();
    if (text.length < 2) {
      setHits([]);
      setSearchState("idle");
      return;
    }
    let cancelled = false;
    setSearchState("loading");
    searchWafers(text, wafer.id)
      .then((found) => {
        if (!cancelled) {
          setHits(found);
          setSearchState("done");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHits([]);
          setSearchState("failed");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [query, wafer.id]);

  async function copy(from: SearchResult): Promise<void> {
    if (attempt.current?.sourceId !== from.id) {
      attempt.current = { sourceId: from.id, attempt: newFlowCopyAttempt() };
    }
    setError(null);
    setIsCopying(true);
    try {
      const { steps, refused } = await copyFlowOnce(wafer.id, from.id, attempt.current.attempt);
      if (isMounted.current) {
        onCopied(
          steps,
          refused
            ? refusalMessage(wafer.name || wafer.accession, from.name || from.accession)
            : null,
        );
      }
    } catch (copyError: unknown) {
      if (isMounted.current) {
        setError(copyError instanceof Error ? copyError.message : "The steps could not be copied.");
      }
    } finally {
      if (isMounted.current) {
        setIsCopying(false);
      }
    }
  }

  return (
    <div className="flow-copy">
      {source ? (
        <p className="flow-copy-source">
          From <strong>{source.name || source.accession}</strong>{" "}
          <small>{source.accession}</small>{" "}
          <button
            className="text-button"
            disabled={isCopying}
            onClick={() => setSource(null)}
            type="button"
          >
            Change
          </button>
        </p>
      ) : (
        <div className="results-add">
          <input
            aria-label="Wafer to copy steps from"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search wafers by name or accession"
            type="search"
            value={query}
          />
          {hits.length > 0 ? (
            <ul className="results-add-hits">
              {hits.map((hit) => (
                <li key={hit.id}>
                  <button
                    className="text-button"
                    onClick={() => {
                      setSource(hit);
                      setQuery("");
                    }}
                    type="button"
                  >
                    {hit.name || hit.accession} <small>{hit.accession}</small>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {searchState === "loading" ? <p className="field-hint">Searching…</p> : null}
          {searchState === "done" && hits.length === 0 ? (
            <p className="field-hint">No other wafer matches.</p>
          ) : null}
          {searchState === "failed" ? (
            <p className="field-error">The search failed; try again.</p>
          ) : null}
        </div>
      )}
      {error ? (
        <p aria-live="polite" className="form-message form-message--error">
          {error}
        </p>
      ) : null}
      <div className="step-table-actions">
        <button
          className="primary-button"
          disabled={!source || isCopying}
          onClick={() => source && void copy(source)}
          type="button"
        >
          {isCopying ? "Copying…" : "Copy steps"}
        </button>
      </div>
    </div>
  );
}
