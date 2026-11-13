import { type ReactElement, type ReactNode, useId, useState } from "react";

import type { ResultValue } from "../../api/client";
import { ResultsFieldEditor } from "../../components/ResultsFieldEditor";
import { formatResultValue } from "../results/resultsTable";
import "../results/results.css";

interface ValueMapSectionProps {
  eyebrow: string;
  title: string;
  // Plural noun for buttons and the empty state ("results", "parameters").
  noun: string;
  value: Record<string, ResultValue>;
  // Saves the edited map; rejects with the error to show.
  onSave: (next: Record<string, ResultValue>) => Promise<void>;
  canWrite: boolean;
  // Blank values allowed (recipe parameter defaults); shown as "—".
  optionalValues?: boolean;
  children?: ReactNode;
}

/* A record's key -> value map (analysis or measurement results, fab step
   parameters, recipe parameter defaults): a table to read, the results
   editor to change it. */
export function ValueMapSection({
  eyebrow,
  title,
  noun,
  value,
  onSave,
  canWrite,
  optionalValues = false,
  children,
}: ValueMapSectionProps): ReactElement {
  const headingId = useId();
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  // Saving replaces the whole map, so a row the editor cannot save (bad or
  // duplicate key) would silently delete what it held.
  const [isDraftValid, setIsDraftValid] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  async function save(): Promise<void> {
    setIsSaving(true);
    try {
      await onSave(draft);
      setIsEditing(false);
      setError(null);
    } catch (saveError: unknown) {
      setError(saveError instanceof Error ? saveError.message : "Saving failed.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <section className="entity-section" aria-labelledby={headingId}>
      <div className="section-heading">
        <div>
          <p className="eyebrow">{eyebrow}</p>
          <h2 id={headingId}>{title}</h2>
        </div>
        {canWrite && !isEditing ? (
          <button
            className="secondary-button"
            onClick={() => {
              setDraft(value);
              setIsDraftValid(true);
              setIsEditing(true);
            }}
            type="button"
          >
            Edit {noun}
          </button>
        ) : null}
      </div>
      {isEditing && canWrite ? (
        <div className="analysis-results-editor">
          <ResultsFieldEditor
            disabled={isSaving}
            noun={noun.replace(/s$/, "")}
            onChange={(next, valid) => {
              setDraft(next);
              setIsDraftValid(valid);
            }}
            optionalValues={optionalValues}
            value={draft}
          />
          <div className="analysis-results-actions">
            <button
              className="primary-button"
              disabled={isSaving || !isDraftValid}
              onClick={() => void save()}
              type="button"
            >
              Save {noun}
            </button>
            <button
              className="text-button"
              disabled={isSaving}
              onClick={() => setIsEditing(false)}
              type="button"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : Object.keys(value).length > 0 ? (
        <table className="analysis-results-table">
          <tbody>
            {Object.entries(value).map(([key, entry]) => (
              <tr key={key}>
                <th scope="row">
                  <code>{key}</code>
                </th>
                <td
                  className={typeof entry === "number" ? "results-cell--number" : undefined}
                  title={String(entry)}
                >
                  {entry === "" ? "—" : formatResultValue(entry)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty-state">No {noun} recorded.</p>
      )}
      {error ? <p className="form-message form-message--error">{error}</p> : null}
      {children}
    </section>
  );
}
