import { type ReactElement, useEffect, useRef, useState } from "react";

import {
  ApiError,
  currentActorId,
  getFabFlow,
  saveFabFlow,
  type Entity,
  type FabFlowRef,
  type FabFlowSaveRequest,
  type FabFlowSaveStep,
  type FabFlowStep,
  type FabFlowStepFields,
  type ParamDef,
  type ResultValue,
  type SearchResult,
} from "../../api/client";
import { isUncertainOutcome, UncertainBatchNotice } from "../../components/batchSubmit";
import { toDatetimeLocal } from "../../components/datetime";
import { parseResultValue } from "../../components/ResultsFieldEditor";
import { paramDefsOf } from "../../components/StepParams";
import { optionLabel } from "../../components/TemplateForm";
import { READ_ONLY_EXPLANATION } from "../../shell/connection";
import { useFabStepOptions } from "./FabStepTable";

/* A wafer's saved fab flow as one editable table: change any step, insert,
   reorder, and remove, then save everything in one request. Existing steps
   send only what changed, so untouched steps are left alone. */

interface FlowRow {
  key: number;
  // The step as loaded, and its position in the loaded flow; null and -1
  // for a row inserted in this editor.
  step: FabFlowStep | null;
  loadedPos: number;
  performedAt: string;
  recipeId: string;
  instrumentId: string;
  // Text per parameter key the user has typed into; other keys show the
  // loaded value (or, for a new recipe, its default).
  typed: Record<string, string>;
  body: string;
  removed: boolean;
}

type StepFields = Omit<FabFlowStepFields, "step_index">;

// One save, frozen for resending: the body and the actor it was made as.
interface SaveAttempt {
  request: FabFlowSaveRequest;
  actor: string | null;
}

export const CONFLICT_MESSAGE =
  "Someone changed this wafer's steps since the editor opened, so nothing " +
  "was saved. Reload to edit the current flow; the edits made here will be lost.";

const DISCARDED_SAVE_WARNING =
  "The earlier save may have gone through. Saving again never applies " +
  "anything twice; if it reports a conflict, reload to see the current flow.";

const hasOwn = (map: object, key: string): boolean => Object.hasOwn(map, key);

function rowFromStep(step: FabFlowStep, key: number, loadedPos: number): FlowRow {
  return {
    key,
    step,
    loadedPos,
    performedAt: toDatetimeLocal(step.performed_at),
    recipeId: step.recipe?.id ?? "",
    instrumentId: step.instrument?.id ?? "",
    typed: {},
    body: step.body,
    removed: false,
  };
}

function loadedParams(row: FlowRow): Record<string, ResultValue> {
  return row.step?.params ?? {};
}

function paramKeys(row: FlowRow, defs: ParamDef[]): string[] {
  return [
    ...new Set([
      ...defs.map((def) => def.key),
      ...Object.keys(loadedParams(row)),
      ...Object.keys(row.typed),
    ]),
  ];
}

function defaultOf(defs: ParamDef[], key: string): ResultValue | undefined {
  return defs.find((def) => def.key === key)?.default;
}

// Recipe defaults prefill only rows whose recipe is new: on a loaded step a
// blank parameter means it was not recorded, not that the default applies.
function paramText(row: FlowRow, defs: ParamDef[], key: string): string {
  if (hasOwn(row.typed, key)) {
    return row.typed[key];
  }
  const loaded = loadedParams(row);
  if (hasOwn(loaded, key)) {
    return String(loaded[key]);
  }
  const usesDefaults = !row.step || row.recipeId !== (row.step.recipe?.id ?? "");
  const fallback = defaultOf(defs, key);
  return usesDefaults && fallback !== undefined ? String(fallback) : "";
}

function rowParams(row: FlowRow, defs: ParamDef[]): Record<string, ResultValue> {
  const loaded = loadedParams(row);
  // No prototype: a key such as "__proto__" stays an ordinary entry.
  const params: Record<string, ResultValue> = Object.create(null);
  for (const key of paramKeys(row, defs)) {
    const text = paramText(row, defs, key);
    const before = hasOwn(loaded, key) ? loaded[key] : defaultOf(defs, key);
    if (hasOwn(loaded, key) && text === String(loaded[key])) {
      params[key] = loaded[key];
    } else if (text.trim() !== "") {
      // A string value stays a string when edited ("015" -> "016").
      params[key] = typeof before === "string" ? text.trim() : parseResultValue(text);
    }
  }
  return params;
}

function rowFields(row: FlowRow, defs: ParamDef[]): StepFields {
  let performedAt: string | null = null;
  if (row.step && row.performedAt === toDatetimeLocal(row.step.performed_at)) {
    // Unchanged: send the stored instant, not a minute-rounded copy.
    performedAt = row.step.performed_at;
  } else if (row.performedAt) {
    const performed = new Date(row.performedAt);
    if (Number.isNaN(performed.getTime())) {
      throw new Error("A step has an invalid date.");
    }
    performedAt = performed.toISOString();
  }
  return {
    recipe_id: row.recipeId || null,
    instrument_id: row.instrumentId || null,
    performed_at: performedAt,
    params: rowParams(row, defs),
    body: row.body,
  };
}

function sameValues(a: Record<string, ResultValue>, b: Record<string, ResultValue>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => hasOwn(b, key) && b[key] === a[key])
  );
}

// Only what differs from the loaded step: an omitted field is left as the
// server has it now, which may include someone else's later edit.
function changedFields(step: FabFlowStep, fields: FabFlowStepFields): Partial<FabFlowStepFields> {
  const loaded: FabFlowStepFields = {
    step_index: step.step_index,
    recipe_id: step.recipe?.id ?? null,
    instrument_id: step.instrument?.id ?? null,
    performed_at: step.performed_at,
    params: step.params,
    body: step.body,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([key, value]) =>
      key === "params"
        ? !sameValues(fields.params, loaded.params)
        : value !== loaded[key as keyof FabFlowStepFields],
    ),
  );
}

// Recipe, machine, params, or notes differ from the loaded step; a date
// change or a new number alone does not count.
function contentEdited(row: FlowRow, defs: ParamDef[]): boolean {
  const { step } = row;
  return (
    step !== null &&
    (row.recipeId !== (step.recipe?.id ?? "") ||
      row.instrumentId !== (step.instrument?.id ?? "") ||
      row.body !== step.body ||
      !sameValues(rowParams(row, defs), step.params))
  );
}

function isEdited(row: FlowRow, defs: ParamDef[]): boolean {
  return (
    row.step !== null &&
    (row.performedAt !== toDatetimeLocal(row.step.performed_at) || contentEdited(row, defs))
  );
}

/** Step numbers by row key. As many existing rows as possible keep their
 * loaded number (so gaps, a 0 start, and deletions survive, and a move
 * renumbers only the span it crosses); the others count up from the row
 * before. A row that directly follows the step it shared a number with
 * when loaded, still in loaded order, keeps sharing that row's number. */
export function stepNumbers(rows: FlowRow[]): Map<number, number> {
  const live = rows.filter((row) => !row.removed);
  const floor = Math.min(1, ...live.flatMap((row) => (row.step ? [row.step.step_index] : [])));
  const tiesBack = live.map((row, i) => {
    const before = live[i - 1];
    return Boolean(
      before?.step &&
        row.step &&
        before.step.step_index === row.step.step_index &&
        before.loadedPos < row.loadedPos,
    );
  });
  // needs[i]: numbers taken by live[0..i-1] (a tied row takes none).
  const needs = [0];
  tiesBack.forEach((tied, i) => needs.push(needs[i] + (tied ? 0 : 1)));
  // kept[i]: most rows keeping their number among live[0..i] with live[i]
  // one of them (0: it cannot); from[i]: the kept row before it.
  const kept: number[] = [];
  const from: number[] = [];
  live.forEach((row, i) => {
    kept[i] = 0;
    from[i] = -1;
    if (!row.step) {
      return;
    }
    const n = row.step.step_index;
    if (n - floor >= needs[i]) {
      kept[i] = 1;
    }
    for (let j = 0; j < i; j += 1) {
      const m = live[j].step?.step_index;
      if (kept[j] === 0 || m === undefined) {
        continue;
      }
      const fits =
        n > m ? n - m - 1 >= needs[i] - needs[j + 1] : j === i - 1 && tiesBack[i];
      if (fits && kept[j] + 1 > kept[i]) {
        kept[i] = kept[j] + 1;
        from[i] = j;
      }
    }
  });
  let last = -1;
  kept.forEach((count, i) => {
    if (count > 0 && (last < 0 || count >= kept[last])) {
      last = i;
    }
  });
  const keeps = new Set<number>();
  for (let i = last; i >= 0; i = from[i]) {
    keeps.add(i);
  }
  const numbers = new Map<number, number>();
  let previous = floor - 1;
  live.forEach((row, i) => {
    const n =
      keeps.has(i) && row.step
        ? row.step.step_index
        : tiesBack[i]
          ? previous
          : previous + 1;
    numbers.set(row.key, n);
    previous = n;
  });
  return numbers;
}

// A loaded recipe or machine missing from the option list (an instrument of
// another category, or a failed load) stays selectable instead of vanishing.
function withLoaded(
  options: SearchResult[],
  selectedId: string,
  loaded: FabFlowRef | null | undefined,
): { id: string; label: string }[] {
  const listed = options.map((option) => ({ id: option.id, label: optionLabel(option) }));
  if (selectedId && !options.some((option) => option.id === selectedId)) {
    const label = loaded?.id === selectedId ? loaded.name || loaded.accession : selectedId;
    return [{ id: selectedId, label }, ...listed];
  }
  return listed;
}

function removedSummary(row: FlowRow): string {
  const step = row.step;
  const firstLine = row.body.split("\n", 1)[0];
  return [step?.recipe?.name, step?.instrument?.name, firstLine, step?.accession]
    .filter(Boolean)
    .join(" · ");
}

export function AsCopiedTag({ step }: { step: FabFlowStep }): ReactElement | null {
  if (!step.unchanged_since_copy || !step.copied_from) {
    return null;
  }
  return (
    <span
      className="flow-tag flow-tag--copied"
      title={
        `Recipe, machine, parameters, and notes are still those of ` +
        `${step.copied_from.accession}, the step this was copied from.`
      }
    >
      as copied
    </span>
  );
}

export function FabFlowEditor({
  wafer,
  steps,
  canWrite,
  onSaved,
  onClose,
}: {
  wafer: Entity;
  steps: FabFlowStep[];
  // False when the server refuses this client's writes: the draft stays,
  // but nothing can be saved.
  canWrite: boolean;
  // The flow as the server now has it, after a save or a reload.
  onSaved: (steps: FabFlowStep[]) => void;
  onClose: () => void;
}): ReactElement {
  const nextKey = useRef(0);
  const fromSteps = (loaded: FabFlowStep[]) =>
    loaded.map((step, pos) => rowFromStep(step, nextKey.current++, pos));
  const [rows, setRows] = useState<FlowRow[]>(() => fromSteps(steps));
  const { recipes, machines, loadError } = useFabStepOptions();
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // A save whose outcome is unknown: the table freezes and only this exact
  // request (same body, source_key, and actor) is sent again.
  const [uncertain, setUncertain] = useState<SaveAttempt | null>(null);
  const [focusKey, setFocusKey] = useState<number | null>(null);
  const tableRef = useRef<HTMLFieldSetElement>(null);

  useEffect(() => {
    if (focusKey !== null) {
      tableRef.current
        ?.querySelector<HTMLInputElement>(`[data-row="${focusKey}"] input`)
        ?.focus();
      setFocusKey(null);
    }
  }, [focusKey]);

  const defsFor = (row: FlowRow) =>
    paramDefsOf(recipes.find((recipe) => recipe.id === row.recipeId));
  const numbers = stepNumbers(rows);
  const live = rows.filter((row) => !row.removed);
  const hasChanges = rows.some(
    (row) =>
      row.step === null ||
      row.removed ||
      numbers.get(row.key) !== row.step.step_index ||
      isEdited(row, defsFor(row)),
  );
  const isFrozen = isSaving || uncertain !== null;
  const actionsDisabled = isFrozen || !canWrite;

  function update(key: number, patch: Partial<FlowRow>): void {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function insertBelow(index: number): void {
    const key = nextKey.current++;
    setRows((current) => [
      ...current.slice(0, index + 1),
      {
        key,
        step: null,
        loadedPos: -1,
        performedAt: current[index].performedAt,
        recipeId: "",
        instrumentId: "",
        typed: {},
        body: "",
        removed: false,
      },
      ...current.slice(index + 1),
    ]);
    setFocusKey(key);
  }

  function move(index: number, offset: -1 | 1): void {
    setRows((current) => {
      const next = [...current];
      [next[index], next[index + offset]] = [next[index + offset], next[index]];
      return next;
    });
  }

  // A row inserted here has no record behind it and simply goes; a saved
  // step stays visible, struck through, until the save deletes it.
  function remove(row: FlowRow): void {
    if (row.step) {
      update(row.key, { removed: true });
    } else {
      setRows((current) => current.filter((other) => other.key !== row.key));
    }
  }

  // A half-typed datetime-local reports an empty value, which would read as
  // clearing the date; only the input itself knows it is incomplete.
  function incompleteDateRow(): number | null {
    const inputs = tableRef.current?.querySelectorAll<HTMLInputElement>(
      'input[type="datetime-local"]',
    );
    for (const input of inputs ?? []) {
      if (input.validity.badInput) {
        const key = Number(input.closest<HTMLElement>("[data-row]")?.dataset.row);
        return rows.findIndex((row) => row.key === key) + 1;
      }
    }
    return null;
  }

  function buildRequest(): FabFlowSaveRequest {
    const incomplete = incompleteDateRow();
    if (incomplete !== null) {
      throw new Error(`Row ${incomplete} has an incomplete date: finish it or clear it.`);
    }
    const saveSteps = live.map((row): FabFlowSaveStep => {
      const stepIndex = numbers.get(row.key) ?? 0;
      const fields = rowFields(row, defsFor(row));
      if (
        !row.step &&
        !fields.recipe_id &&
        !fields.instrument_id &&
        !fields.body.trim() &&
        Object.keys(fields.params).length === 0
      ) {
        throw new Error(`New step ${stepIndex} is blank: fill it in or remove it.`);
      }
      const all = { step_index: stepIndex, ...fields };
      return row.step
        ? { id: row.step.id, version: row.step.version, ...changedFields(row.step, all) }
        : all;
    });
    return {
      steps: saveSteps,
      deleted: rows.flatMap((row) =>
        row.removed && row.step ? [{ id: row.step.id, version: row.step.version }] : [],
      ),
      source_key: `web:${crypto.randomUUID()}`,
    };
  }

  function reset(loaded: FabFlowStep[]): void {
    setRows(fromSteps(loaded));
    setConflict(false);
    setUncertain(null);
    setError(null);
    onSaved(loaded);
    // Nothing left to edit: the page's empty-wafer controls take over.
    if (loaded.length === 0) {
      onClose();
    }
  }

  async function save(): Promise<void> {
    setError(null);
    setConflict(false);
    let attempt: SaveAttempt | null = uncertain;
    try {
      attempt ??= { request: buildRequest(), actor: currentActorId() };
    } catch (buildError: unknown) {
      setError(buildError instanceof Error ? buildError.message : "The steps could not be saved.");
      return;
    }
    setIsSaving(true);
    try {
      reset(await saveFabFlow(wafer.id, attempt.request, attempt.actor));
    } catch (saveError: unknown) {
      if (isUncertainOutcome(saveError)) {
        setUncertain(attempt);
      } else {
        setUncertain(null);
        if (saveError instanceof ApiError && saveError.status === 412) {
          setConflict(true);
        } else {
          setError(saveError instanceof Error ? saveError.message : "The steps could not be saved.");
        }
      }
    } finally {
      setIsSaving(false);
    }
  }

  async function reload(): Promise<void> {
    setIsSaving(true);
    try {
      reset(await getFabFlow(wafer.id, { fresh: true }));
    } catch (reloadError: unknown) {
      setError(
        reloadError instanceof Error ? reloadError.message : "The fab flow could not be reloaded.",
      );
    } finally {
      setIsSaving(false);
    }
  }

  const removedCount = rows.filter((row) => row.removed).length;
  const insertedCount = rows.filter((row) => row.step === null).length;

  return (
    <div className="step-table flow-editor" role="group" aria-label="Edit fab steps">
      <p className="field-hint">
        Edit any step, insert, reorder, or remove, then save all changes at
        once. Steps tagged <em>as copied</em> still have the recipe, machine,
        parameters, and notes of the step they were copied from.
      </p>
      {loadError ? <p className="field-hint">{loadError}</p> : null}
      {canWrite ? null : (
        <p className="form-message form-message--error">
          {READ_ONLY_EXPLANATION} The edits stay here until then.
        </p>
      )}
      <fieldset className="step-table-rows" disabled={isFrozen} ref={tableRef}>
        {rows.map((row, index) => {
          const position = index + 1;
          const step = row.step;
          if (row.removed && step) {
            return (
              <div
                className="flow-edit-row flow-edit-row--removed"
                data-row={row.key}
                key={row.key}
              >
                <div className="flow-edit-head">
                  <span aria-hidden="true" className="fab-flow-index">
                    <s>{step.step_index}</s>
                  </span>
                  <span className="flow-tag flow-tag--removed">deleted on save</span>
                </div>
                <p className="flow-edit-summary">
                  <s>{removedSummary(row) || "Untitled step"}</s>
                </p>
                <div className="flow-edit-actions">
                  <button
                    aria-label={`Undo removing row ${position}`}
                    className="text-button"
                    disabled={actionsDisabled}
                    onClick={() => update(row.key, { removed: false })}
                    type="button"
                  >
                    Undo
                  </button>
                </div>
              </div>
            );
          }
          const defs = defsFor(row);
          const n = numbers.get(row.key);
          const renumbered = step !== null && n !== step.step_index;
          const edited = isEdited(row, defs);
          const label = (what: string) => `Row ${position} ${what}`;
          return (
            <div
              className={
                "flow-edit-row" +
                (edited ? " flow-edit-row--edited" : "") +
                (step ? "" : " flow-edit-row--new")
              }
              data-row={row.key}
              key={row.key}
            >
              <div className="flow-edit-head">
                <span
                  className={`fab-flow-index${renumbered ? " flow-edit-index--renumbered" : ""}`}
                  title={renumbered ? `Was step ${step.step_index}` : undefined}
                >
                  {n}
                </span>
                {step ? null : <span className="flow-tag flow-tag--new">new</span>}
                {edited ? <span className="flow-tag flow-tag--edited">edited</span> : null}
                {step && !contentEdited(row, defs) ? <AsCopiedTag step={step} /> : null}
              </div>
              <label>
                <span>Performed</span>
                <input
                  aria-label={label("performed at")}
                  onChange={(event) => update(row.key, { performedAt: event.target.value })}
                  type="datetime-local"
                  value={row.performedAt}
                />
              </label>
              <label>
                <span>Recipe</span>
                <select
                  aria-label={label("recipe")}
                  onChange={(event) => update(row.key, { recipeId: event.target.value })}
                  value={row.recipeId}
                >
                  <option value="">None</option>
                  {withLoaded(recipes, row.recipeId, step?.recipe).map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Machine</span>
                <select
                  aria-label={label("machine")}
                  onChange={(event) => update(row.key, { instrumentId: event.target.value })}
                  value={row.instrumentId}
                >
                  <option value="">None</option>
                  {withLoaded(machines, row.instrumentId, step?.instrument).map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="step-table-params">
                {paramKeys(row, defs).map((key) => (
                  <label key={key}>
                    <span>
                      <code>{key}</code>
                    </span>
                    <input
                      aria-label={label(key)}
                      onChange={(event) =>
                        update(row.key, { typed: { ...row.typed, [key]: event.target.value } })
                      }
                      type="text"
                      value={paramText(row, defs, key)}
                    />
                  </label>
                ))}
              </div>
              <label className="step-table-notes">
                <span>Notes</span>
                <textarea
                  aria-label={label("notes")}
                  onChange={(event) => update(row.key, { body: event.target.value })}
                  rows={Math.min(6, Math.max(2, row.body.split("\n").length))}
                  value={row.body}
                />
              </label>
              <div className="flow-edit-actions">
                <button
                  aria-label={`Insert a step below row ${position}`}
                  className="icon-button"
                  disabled={actionsDisabled}
                  onClick={() => insertBelow(index)}
                  title="Insert a step below"
                  type="button"
                >
                  +
                </button>
                <button
                  aria-label={`Move row ${position} up`}
                  className="icon-button"
                  disabled={actionsDisabled || index === 0}
                  onClick={() => move(index, -1)}
                  title="Move up"
                  type="button"
                >
                  ↑
                </button>
                <button
                  aria-label={`Move row ${position} down`}
                  className="icon-button"
                  disabled={actionsDisabled || index === rows.length - 1}
                  onClick={() => move(index, 1)}
                  title="Move down"
                  type="button"
                >
                  ↓
                </button>
                <button
                  aria-label={`Remove row ${position}`}
                  className="icon-button icon-button--danger"
                  disabled={actionsDisabled}
                  onClick={() => remove(row)}
                  title="Remove"
                  type="button"
                >
                  ×
                </button>
              </div>
            </div>
          );
        })}
      </fieldset>
      {uncertain ? (
        <UncertainBatchNotice
          disabled={isSaving}
          onDiscard={() => {
            setUncertain(null);
            setError(DISCARDED_SAVE_WARNING);
          }}
        />
      ) : null}
      {conflict ? (
        <div aria-live="polite" className="form-message form-message--error">
          <p>{CONFLICT_MESSAGE}</p>
          <button
            className="text-button"
            disabled={isSaving}
            onClick={() => void reload()}
            type="button"
          >
            Reload steps
          </button>
        </div>
      ) : null}
      {error ? (
        <p aria-live="polite" className="form-message form-message--error">
          {error}
        </p>
      ) : null}
      <div className="step-table-actions">
        <span className="flow-edit-count">
          {live.length} step{live.length === 1 ? "" : "s"}
          {insertedCount > 0 ? `, ${insertedCount} new` : ""}
          {removedCount > 0 ? `, ${removedCount} to delete` : ""}
        </span>
        <button
          className="secondary-button"
          disabled={isFrozen}
          onClick={onClose}
          type="button"
        >
          {hasChanges ? "Cancel" : "Close"}
        </button>
        <button
          className="primary-button"
          disabled={isSaving || !canWrite || (!hasChanges && !uncertain)}
          onClick={() => void save()}
          type="button"
        >
          {isSaving ? "Saving…" : uncertain ? "Retry" : "Save changes"}
        </button>
      </div>
    </div>
  );
}
