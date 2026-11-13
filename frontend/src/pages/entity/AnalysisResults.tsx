import { type ReactElement, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import {
  createEdge,
  deleteEdge,
  patchEntity,
  searchEntities,
  type Entity,
  type LineageNode,
  type SearchResult,
} from "../../api/client";
import { valueMapOf } from "../../components/StepParams";
import { entityRoute } from "./entityRoute";
import { ValueMapSection } from "./ValueMapSection";

interface AnalysisResultsProps {
  analysis: Entity;
  etag: string | null;
  // result_summary nodes this analysis refers to (from the page's depth-1 graph).
  summaries: LineageNode[];
  canWrite: boolean;
  onChanged: () => void;
}

export function AnalysisResults({
  analysis,
  etag,
  summaries,
  canWrite,
  onChanged,
}: AnalysisResultsProps): ReactElement {
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchResult[]>([]);

  useEffect(() => {
    const text = query.trim();
    if (text.length < 2) {
      setHits([]);
      return;
    }
    let cancelled = false;
    const joined = new Set(summaries.map((summary) => summary.id));
    searchEntities(text, 20)
      .then((found) => {
        if (!cancelled) {
          setHits(found.filter((hit) => hit.entity_type === "result_summary" && !joined.has(hit.id)));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHits([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [query, summaries]);

  async function join(hit: SearchResult): Promise<void> {
    try {
      await createEdge({ src_id: analysis.id, relation: "refers_to", dst_id: hit.id });
      setQuery("");
      setHits([]);
      setError(null);
      onChanged();
    } catch (joinError: unknown) {
      setError(joinError instanceof Error ? joinError.message : "Linking failed.");
    }
  }

  async function leave(summary: LineageNode): Promise<void> {
    try {
      await deleteEdge({ src_id: analysis.id, relation: "refers_to", dst_id: summary.id });
      setError(null);
      onChanged();
    } catch (leaveError: unknown) {
      setError(leaveError instanceof Error ? leaveError.message : "Unlinking failed.");
    }
  }

  return (
    <ValueMapSection
      canWrite={canWrite}
      eyebrow="Numbers"
      noun="results"
      onSave={async (draft) => {
        await patchEntity("analysis_run", analysis.id, { results: draft }, etag ?? undefined);
        onChanged();
      }}
      title="Results"
      value={valueMapOf(analysis.results)}
    >
      <h3 className="analysis-summaries-heading">Result summaries</h3>
      {summaries.length > 0 ? (
        <ul className="linked-records">
          {summaries.map((summary) => (
            <li key={summary.id}>
              <Link to={entityRoute(summary.id)}>
                <strong>{summary.name || summary.accession}</strong>
                <small>{summary.accession}</small>
              </Link>
              {canWrite ? (
                <span className="linked-record-actions">
                  <button
                    aria-label={`Leave ${summary.name || summary.accession}`}
                    className="text-button"
                    onClick={() => void leave(summary)}
                    type="button"
                  >
                    Leave
                  </button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-state">Not in any result summary.</p>
      )}
      {canWrite ? (
        <div className="results-add">
          <input
            aria-label="Add to summary"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Add to summary: search by title"
            type="search"
            value={query}
          />
          {hits.length > 0 ? (
            <ul className="results-add-hits">
              {hits.map((hit) => (
                <li key={hit.id}>
                  <button className="text-button" onClick={() => void join(hit)} type="button">
                    {hit.name || hit.accession} <small>{hit.accession}</small>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="form-message form-message--error">{error}</p> : null}
    </ValueMapSection>
  );
}
