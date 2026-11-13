import { type ReactElement, useId } from "react";

import {
  getEntity,
  patchEntity,
  type Entity,
  type ParamDef,
  type ResultValue,
} from "../api/client";
import { parseResultValue, ResultsFieldEditor } from "./ResultsFieldEditor";

/* Fab step parameters and the recipe parameter lists that prompt for them.
   Values follow the results rules: units in the key, numeric text becomes
   a number, anything else stays a string. */

/** A number/string map from an entity column; anything else is dropped. */
export function valueMapOf(raw: unknown): Record<string, ResultValue> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, ResultValue] =>
        typeof entry[1] === "number" || typeof entry[1] === "string",
    ),
  );
}

export function paramDefsOf(entity: unknown): ParamDef[] {
  const raw = (entity as { param_defs?: unknown } | null)?.param_defs;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (entry): entry is ParamDef =>
      typeof entry === "object" && entry !== null && typeof entry.key === "string",
  );
}

// The list editor is the results editor with optional values: a blank value
// means "no default".
export function paramDefsToMap(defs: ParamDef[]): Record<string, ResultValue> {
  return Object.fromEntries(defs.map((def) => [def.key, def.default ?? ""]));
}

export function mapToParamDefs(map: Record<string, ResultValue>): ParamDef[] {
  return Object.entries(map).map(([key, value]) =>
    value === "" ? { key } : { key, default: value },
  );
}

/** What a recipe parameter input shows: the typed value, else the default. */
export function paramText(def: ParamDef, typed: Record<string, string>): string {
  return typed[def.key] ?? (def.default === undefined ? "" : String(def.default));
}

/** The step's params: the recipe's parameters (blank ones skipped) and
 * any ad hoc ones, which win on a shared key. */
export function stepParams(
  defs: ParamDef[],
  typed: Record<string, string>,
  adhoc: Record<string, ResultValue>,
): Record<string, ResultValue> {
  const params: Record<string, ResultValue> = {};
  for (const def of defs) {
    const text = paramText(def, typed).trim();
    if (text !== "") {
      params[def.key] = parseResultValue(text);
    }
  }
  return { ...params, ...adhoc };
}

export function newParamKeys(
  defs: ParamDef[],
  adhoc: Record<string, ResultValue>,
): string[] {
  return Object.keys(adhoc).filter((key) => !defs.some((def) => def.key === key));
}

/** Append keys to a recipe's param_defs, read fresh so a concurrent edit is
 * not overwritten. Resolves to the updated recipe. */
export async function rememberParamKeys(recipeId: string, keys: string[]): Promise<Entity> {
  const { data, etag } = await getEntity("fab_recipe", recipeId);
  const defs = paramDefsOf(data);
  const added = keys.filter((key) => !defs.some((def) => def.key === key));
  if (added.length === 0) {
    return data;
  }
  const patched = await patchEntity(
    "fab_recipe",
    recipeId,
    { param_defs: [...defs, ...added.map((key) => ({ key }))] },
    etag ?? undefined,
  );
  return patched.data;
}

export function ParamDefsEditor({
  value,
  onChange,
  disabled = false,
}: {
  value: ParamDef[];
  onChange: (next: ParamDef[], valid: boolean) => void;
  disabled?: boolean;
}): ReactElement {
  return (
    <ResultsFieldEditor
      disabled={disabled}
      noun="parameter"
      onChange={(map, valid) => onChange(mapToParamDefs(map), valid)}
      optionalValues
      value={paramDefsToMap(value)}
    />
  );
}

interface StepParamsEditorProps {
  label: string;
  defs: ParamDef[];
  hasRecipe: boolean;
  typed: Record<string, string>;
  onTypedChange: (key: string, text: string) => void;
  adhoc: Record<string, ResultValue>;
  onAdhocChange: (next: Record<string, ResultValue>, valid: boolean) => void;
  // Bumped to reseed the ad hoc rows (they are owned by the editor once seeded).
  adhocEpoch: number;
  // Present only when there are ad hoc keys the recipe lacks.
  remember: { checked: boolean; onChange: (checked: boolean) => void } | null;
  disabled: boolean;
}

export function StepParamsEditor({
  label,
  defs,
  hasRecipe,
  typed,
  onTypedChange,
  adhoc,
  onAdhocChange,
  adhocEpoch,
  remember,
  disabled,
}: StepParamsEditorProps): ReactElement {
  const id = useId();
  return (
    <div className="template-field template-field--wide step-params">
      <span className="attachment-label">{label}</span>
      {defs.length > 0 ? (
        <div className="results-editor">
          {defs.map((def) => (
            <div className="results-editor-row" key={def.key}>
              <label className="step-param-key" htmlFor={`${id}-${def.key}`}>
                <code>{def.key}</code>
              </label>
              <input
                disabled={disabled}
                id={`${id}-${def.key}`}
                onChange={(event) => onTypedChange(def.key, event.target.value)}
                type="text"
                value={paramText(def, typed)}
              />
            </div>
          ))}
        </div>
      ) : (
        <p className="field-hint">
          {hasRecipe
            ? "This recipe lists no parameters yet; add any you set below."
            : "Pick a recipe to fill in its parameters, or add your own below."}
        </p>
      )}
      <ResultsFieldEditor
        disabled={disabled}
        key={adhocEpoch}
        noun="parameter"
        onChange={onAdhocChange}
        value={adhoc}
      />
      {remember ? (
        <label className="step-params-remember">
          <input
            checked={remember.checked}
            disabled={disabled}
            onChange={(event) => remember.onChange(event.target.checked)}
            type="checkbox"
          />
          Remember new parameters on this recipe
        </label>
      ) : null}
    </div>
  );
}
