import {
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  type Entity,
  type FabStepBatchStep,
  type SearchResult,
} from "../../api/client";
import {
  type BatchAttempt,
  DISCARDED_BATCH_WARNING,
  isUncertainOutcome,
  newBatchAttempt,
  sendBatch,
  UncertainBatchNotice,
} from "../../components/batchSubmit";
import { paramDefsOf, paramText, stepParams } from "../../components/StepParams";
import { loadDropdownOptions, optionLabel } from "../../components/TemplateForm";
import { datetimeLocalNow } from "../../components/datetime";

/* Catch-up entry for a wafer's fab flow: one row per step, typed from a
   logbook, submitted together. The server numbers the steps after the
   wafer's last one. */

interface StepRow {
  id: number;
  performedAt: string;
  recipeId: string;
  instrumentId: string;
  // Text typed per recipe parameter key.
  typed: Record<string, string>;
  body: string;
}


// Uncategorized machines stay listed, as in the single-step form.
function isFabMachine(option: SearchResult): boolean {
  const category = (option as unknown as Record<string, unknown>).category;
  return !category || category === "fab";
}

export const FAB_OPTIONS_ERROR =
  "Recipes and machines could not be loaded; steps can still be entered.";

/** Recipe and fab machine choices for step rows; null error while fine. */
export function useFabStepOptions(): {
  recipes: SearchResult[];
  machines: SearchResult[];
  loadError: string | null;
} {
  const [recipes, setRecipes] = useState<SearchResult[]>([]);
  const [machines, setMachines] = useState<SearchResult[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.all([loadDropdownOptions("fab_recipe"), loadDropdownOptions("instrument")])
      .then(([recipeOptions, instrumentOptions]) => {
        if (!cancelled) {
          setRecipes(recipeOptions);
          setMachines(instrumentOptions.filter(isFabMachine));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError(FAB_OPTIONS_ERROR);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { recipes, machines, loadError };
}

export function FabStepTable({
  wafer,
  onCreated,
}: {
  wafer: Entity;
  onCreated: (steps: Entity[]) => void;
}): ReactElement {
  const nextId = useRef(1);
  const [rows, setRows] = useState<StepRow[]>(() => [
    { id: 0, performedAt: datetimeLocalNow(), recipeId: "", instrumentId: "", typed: {}, body: "" },
  ]);
  const { recipes, machines, loadError } = useFabStepOptions();
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // Set after a failure whose outcome is unknown: the rows freeze and only
  // this exact request (same source_key) is sent again.
  const [uncertain, setUncertain] = useState<BatchAttempt | null>(null);

  useEffect(() => {
    if (loadError) {
      setError(loadError);
    }
  }, [loadError]);

  useEffect(() => {
    if (focusRow !== null) {
      formRef.current
        ?.querySelector<HTMLInputElement>(`[data-row="${focusRow}"] input`)
        ?.focus();
      setFocusRow(null);
    }
  }, [focusRow]);

  const defsFor = (row: StepRow) =>
    paramDefsOf(recipes.find((recipe) => recipe.id === row.recipeId));

  function update(id: number, patch: Partial<StepRow>): void {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  // A new row starts on the previous row's date: a logbook page is one day.
  function addRow(): void {
    const id = nextId.current++;
    setRows((current) => [
      ...current,
      {
        id,
        performedAt: current.at(-1)?.performedAt ?? datetimeLocalNow(),
        recipeId: "",
        instrumentId: "",
        typed: {},
        body: "",
      },
    ]);
    setFocusRow(id);
  }

  // Enter moves on (adding a row at the end) instead of submitting; Ctrl or
  // Cmd+Enter submits from anywhere.
  function onKeyDown(event: KeyboardEvent<HTMLFormElement>): void {
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) {
      return;
    }
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) {
      formRef.current?.requestSubmit();
      return;
    }
    const rowId = Number(event.target.closest<HTMLElement>("[data-row]")?.dataset.row);
    const index = rows.findIndex((row) => row.id === rowId);
    if (index === rows.length - 1) {
      addRow();
    } else if (index >= 0) {
      setFocusRow(rows[index + 1].id);
    }
  }

  function buildSteps(): FabStepBatchStep[] {
    const steps: FabStepBatchStep[] = [];
    for (const row of rows) {
      const params = stepParams(defsFor(row), row.typed, {});
      const body = row.body.trim();
      // A row with nothing but its carried-over date is an unused row.
      if (!row.recipeId && !row.instrumentId && !body && Object.keys(params).length === 0) {
        continue;
      }
      const step: FabStepBatchStep = {};
      if (row.performedAt) {
        const performed = new Date(row.performedAt);
        if (Number.isNaN(performed.getTime())) {
          throw new Error(`Step ${steps.length + 1} has an invalid date.`);
        }
        step.performed_at = performed.toISOString();
      }
      if (row.recipeId) {
        step.recipe_id = row.recipeId;
      }
      if (row.instrumentId) {
        step.instrument_id = row.instrumentId;
      }
      if (Object.keys(params).length > 0) {
        step.params = params;
      }
      if (body) {
        step.body = body;
      }
      steps.push(step);
    }
    if (steps.length === 0) {
      throw new Error("Fill in at least one step.");
    }
    return steps;
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setIsSubmitting(true);
    let attempt: BatchAttempt | null = uncertain;
    try {
      attempt ??= newBatchAttempt([wafer.id], buildSteps());
      const result = await sendBatch(attempt);
      setUncertain(null);
      onCreated(result.wafers.flatMap((entry) => entry.steps));
    } catch (submitError: unknown) {
      if (attempt && isUncertainOutcome(submitError)) {
        setUncertain(attempt);
      } else {
        setError(submitError instanceof Error ? submitError.message : "The steps could not be saved.");
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <form
      aria-label="Add several steps"
      className="step-table"
      onKeyDown={onKeyDown}
      onSubmit={(event) => void submit(event)}
      ref={formRef}
    >
      <p className="field-hint">
        One row per step, in order, numbered after {wafer.name || wafer.accession}'s
        last step. Enter moves to the next row (adding one at the end);
        Ctrl+Enter saves.
      </p>
      <fieldset className="step-table-rows" disabled={isSubmitting || uncertain !== null}>
        {rows.map((row, index) => {
          const defs = defsFor(row);
          const n = index + 1;
          return (
            <div className="step-table-row" data-row={row.id} key={row.id}>
              <span aria-hidden="true" className="fab-flow-index">
                {n}
              </span>
              <label>
                <span>Performed</span>
                <input
                  aria-label={`Step ${n} performed at`}
                  onChange={(event) => update(row.id, { performedAt: event.target.value })}
                  type="datetime-local"
                  value={row.performedAt}
                />
              </label>
              <label>
                <span>Recipe</span>
                <select
                  aria-label={`Step ${n} recipe`}
                  onChange={(event) => update(row.id, { recipeId: event.target.value })}
                  value={row.recipeId}
                >
                  <option value="">None</option>
                  {recipes.map((recipe) => (
                    <option key={recipe.id} value={recipe.id}>
                      {optionLabel(recipe)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Machine</span>
                <select
                  aria-label={`Step ${n} machine`}
                  onChange={(event) => update(row.id, { instrumentId: event.target.value })}
                  value={row.instrumentId}
                >
                  <option value="">None</option>
                  {machines.map((machine) => (
                    <option key={machine.id} value={machine.id}>
                      {optionLabel(machine)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="step-table-params">
                {defs.map((def) => (
                  <label key={def.key}>
                    <span>
                      <code>{def.key}</code>
                    </span>
                    <input
                      aria-label={`Step ${n} ${def.key}`}
                      onChange={(event) =>
                        update(row.id, { typed: { ...row.typed, [def.key]: event.target.value } })
                      }
                      type="text"
                      value={paramText(def, row.typed)}
                    />
                  </label>
                ))}
              </div>
              <label className="step-table-notes">
                <span>Notes</span>
                <input
                  aria-label={`Step ${n} notes`}
                  onChange={(event) => update(row.id, { body: event.target.value })}
                  type="text"
                  value={row.body}
                />
              </label>
              <button
                aria-label={`Remove step ${n}`}
                className="icon-button icon-button--danger"
                disabled={rows.length === 1}
                onClick={() => setRows((current) => current.filter((other) => other.id !== row.id))}
                type="button"
              >
                ×
              </button>
            </div>
          );
        })}
      </fieldset>
      {uncertain ? (
        <UncertainBatchNotice
          disabled={isSubmitting}
          onDiscard={() => {
            setUncertain(null);
            setError(DISCARDED_BATCH_WARNING);
          }}
        />
      ) : null}
      {error ? (
        <p aria-live="polite" className="form-message form-message--error">
          {error}
        </p>
      ) : null}
      <div className="step-table-actions">
        <button
          className="secondary-button"
          disabled={isSubmitting || uncertain !== null}
          onClick={addRow}
          type="button"
        >
          + Row
        </button>
        <button className="primary-button" disabled={isSubmitting} type="submit">
          {isSubmitting
            ? "Saving…"
            : uncertain
              ? "Retry"
              : `Save ${rows.length} step${rows.length === 1 ? "" : "s"}`}
        </button>
      </div>
    </form>
  );
}
