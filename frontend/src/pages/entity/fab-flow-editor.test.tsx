import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACTOR_STORAGE_KEY, ApiError, type Entity, type FabFlowStep } from "../../api/client";
import { toDatetimeLocal } from "../../components/datetime";
import { resetDropdownOptionsCache } from "../../components/TemplateForm";
import { FabFlowEditor } from "./FabFlowEditor";

const apiMocks = vi.hoisted(() => ({
  getFabFlow: vi.fn(),
  listAllEntities: vi.fn(),
  saveFabFlow: vi.fn(),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, ...apiMocks };
});

const wafer = {
  id: "wafer-5",
  accession: "W-2026-0005",
  entity_type: "wafer",
  name: "ON5",
  extra: {},
} as unknown as Entity;

const etchRef = { id: "rcp-etch", entity_type: "fab_recipe" as const, accession: "RCP-1", name: "BCl3 etch" };
const etch = { ...etchRef, param_defs: [{ key: "time_s", default: 60 }] };
const icpRef = { id: "inst-icp", entity_type: "instrument" as const, accession: "INST-1", name: "ICP" };
const icp = { ...icpRef, category: "fab" };

function step(id: string, stepIndex: number, overrides: Partial<FabFlowStep> = {}): FabFlowStep {
  return {
    id,
    accession: `STEP-${id}`,
    step_index: stepIndex,
    name: "",
    body: "",
    created_at: "2026-12-01T18:00:00Z",
    performed_at: "2026-12-01T17:00:30+00:00",
    params: {},
    extra: {},
    recipe: null,
    instrument: null,
    version: 3,
    copied_from: null,
    unchanged_since_copy: false,
    ...overrides,
  };
}

const MULTILINE = "energy = 15 mJ/cm^2\ndose = -0.1\npost exp bake 90 s";

// ON4-like: step 4 is shared by two steps, one step carries a parameter its
// recipe does not define (with a numeric-looking string value), and one
// step's recipe has a default the step never recorded.
const flow: FabFlowStep[] = [
  step("s1", 1, { body: "clean" }),
  step("s2", 2, { body: MULTILINE }),
  step("s3", 3, { recipe: etchRef, instrument: icpRef }),
  step("s4a", 4, { body: "first 4" }),
  step("s4b", 4, { body: "second 4" }),
  step("s5", 5, { recipe: etchRef, params: { time_s: 60, chamber: "015" } }),
  step("s6", 6, { body: "strip" }),
];

// An existing step sends only what changed, so a recipe or machine relinked
// meanwhile survives: link changes through /api/edges do not bump the
// step's version (field updates do, and are caught by the version check).
function existing(s: FabFlowStep, changed: Record<string, unknown> = {}) {
  return { id: s.id, version: s.version, ...changed };
}

function renderEditor(steps: FabFlowStep[] = flow, canWrite = true) {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  const view = render(
    <FabFlowEditor canWrite={canWrite} onClose={onClose} onSaved={onSaved} steps={steps} wafer={wafer} />,
  );
  return { onSaved, onClose, view };
}

const saveButton = () => screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;

async function recipesLoaded(): Promise<void> {
  const select = screen.getAllByLabelText(/recipe$/)[0] as HTMLSelectElement;
  await waitFor(() => expect([...select.options].some((o) => o.value === etch.id)).toBe(true));
}

// This jsdom has no Storage; the actor id lives there.
class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

beforeEach(() => {
  Object.defineProperty(window, "localStorage", { configurable: true, value: new MemoryStorage() });
  apiMocks.listAllEntities.mockImplementation((entityType: string) =>
    Promise.resolve(entityType === "fab_recipe" ? [etch] : [icp]),
  );
});

afterEach(() => {
  cleanup();
  resetDropdownOptionsCache();
  vi.clearAllMocks();
});

describe("FabFlowEditor", () => {
  it("saves an edit, insert, move, and removal as one flow, keeping shared numbers", async () => {
    apiMocks.saveFabFlow.mockResolvedValue(flow);
    renderEditor();
    await recipesLoaded();
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    // Opening and closing touches nothing.
    expect(save.disabled).toBe(true);
    // A loaded step does not pick up its recipe's default.
    expect((screen.getByLabelText("Row 3 time_s") as HTMLInputElement).value).toBe("");
    // The recipe lacks "chamber", but the step's value is shown.
    expect((screen.getByLabelText("Row 6 chamber") as HTMLInputElement).value).toBe("015");

    fireEvent.change(screen.getByLabelText("Row 1 notes"), { target: { value: "clean\nrinse" } });
    expect(screen.getByText("edited")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Row 6 time_s"), { target: { value: "75" } });
    // A string value edited stays a string.
    fireEvent.change(screen.getByLabelText("Row 6 chamber"), { target: { value: "016" } });
    await userEvent.click(screen.getByRole("button", { name: "Insert a step below row 1" }));
    // The new row starts on the date of the row above it.
    expect((screen.getByLabelText("Row 2 performed at") as HTMLInputElement).value).toBe(
      toDatetimeLocal(flow[0].performed_at),
    );
    fireEvent.change(screen.getByLabelText("Row 2 notes"), { target: { value: "dehydrate bake" } });
    // s3 is now row 4; move it above s2.
    await userEvent.click(screen.getByRole("button", { name: "Move row 4 up" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove row 8" }));
    expect(screen.getByText("deleted on save")).toBeTruthy();
    await userEvent.click(save);

    await waitFor(() => expect(apiMocks.saveFabFlow).toHaveBeenCalledTimes(1));
    const [waferId, request] = apiMocks.saveFabFlow.mock.calls[0];
    expect(waferId).toBe(wafer.id);
    expect(request.steps).toEqual([
      existing(flow[0], { body: "clean\nrinse" }),
      {
        step_index: 2,
        recipe_id: null,
        instrument_id: null,
        performed_at: new Date(toDatetimeLocal(flow[0].performed_at)).toISOString(),
        params: {},
        body: "dehydrate bake",
      },
      // s3 moved but is step 3 again: nothing changed, only accounted for.
      existing(flow[2]),
      // Renumbered steps send only the number: not the loaded recipe,
      // machine, date, or the multi-line note.
      existing(flow[1], { step_index: 4 }),
      existing(flow[3], { step_index: 5 }),
      existing(flow[4], { step_index: 5 }),
      // The param edit sends the whole map; "chamber" stays a string and
      // s3's recipe default never appears.
      existing(flow[5], { step_index: 6, params: { time_s: 75, chamber: "016" } }),
    ]);
    expect(request.deleted).toEqual([{ id: "s6", version: 3 }]);
    expect(request.source_key).toMatch(/^web:/);
  });

  it("refuses a blank inserted row instead of saving an empty step", async () => {
    renderEditor();
    await userEvent.click(screen.getByRole("button", { name: "Insert a step below row 7" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(screen.getByText(/New step 7 is blank/)).toBeTruthy();
    expect(apiMocks.saveFabFlow).not.toHaveBeenCalled();
  });

  it("tags steps still as copied, and drops the tag once the saved flow says so", async () => {
    const source = { id: "on4-s1", entity_type: "fab_step" as const, accession: "STEP-ON4-1", name: "" };
    const copied = step("c1", 1, { body: "etch 40 s", copied_from: source, unchanged_since_copy: true });
    const revised = step("c2", 2, { body: "etch 52 s", copied_from: source, unchanged_since_copy: false });
    apiMocks.saveFabFlow.mockResolvedValue([
      { ...copied, body: "etch 45 s", unchanged_since_copy: false, version: 4 },
      revised,
    ]);
    const { onSaved } = renderEditor([copied, revised]);
    await recipesLoaded();

    const tags = screen.getAllByText("as copied", { selector: ".flow-tag" });
    expect(tags).toHaveLength(1);
    expect(tags[0].getAttribute("title")).toContain("STEP-ON4-1");

    fireEvent.change(screen.getByLabelText("Row 1 notes"), { target: { value: "etch 45 s" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(screen.queryByText("as copied", { selector: ".flow-tag" })).toBeNull();
    expect(screen.queryByText("edited")).toBeNull();
  });

  it("explains a conflict and reloads the current flow, dropping local edits", async () => {
    apiMocks.saveFabFlow.mockRejectedValue(new ApiError(412, "Step STEP-s1 changed"));
    apiMocks.getFabFlow.mockResolvedValue([{ ...flow[0], body: "clean (theirs)", version: 4 }]);
    const { onSaved } = renderEditor([flow[0]]);
    fireEvent.change(screen.getByLabelText("Row 1 notes"), { target: { value: "mine" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText(/changed this wafer's steps since the editor opened/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Reload steps" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Row 1 notes") as HTMLTextAreaElement).value).toBe("clean (theirs)"),
    );
    // Past the service worker's cache, which could hold the older flow.
    expect(apiMocks.getFabFlow).toHaveBeenCalledWith(wafer.id, { fresh: true });
    expect(onSaved).toHaveBeenCalled();
    expect(screen.queryByText(/since the editor opened/)).toBeNull();
  });

  it("freezes after an unconfirmed save and resends the identical request", async () => {
    apiMocks.saveFabFlow
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new ApiError(502, "Bad Gateway"))
      .mockResolvedValue([{ ...flow[0], body: "rinse", version: 4 }]);
    window.localStorage.setItem(ACTOR_STORAGE_KEY, "actor-ben");
    renderEditor([flow[0]]);
    fireEvent.change(screen.getByLabelText("Row 1 notes"), { target: { value: "rinse" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText(/could not be confirmed/)).toBeTruthy();
    // Switching the actor dropdown must not re-attribute the resend.
    window.localStorage.setItem(ACTOR_STORAGE_KEY, "actor-other");
    expect(screen.getByLabelText("Row 1 notes").matches(":disabled")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(apiMocks.saveFabFlow).toHaveBeenCalledTimes(2));
    // A 5xx is just as uncertain: still frozen, same request again.
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(apiMocks.saveFabFlow).toHaveBeenCalledTimes(3));
    const [first, second, third] = apiMocks.saveFabFlow.mock.calls;
    expect(first[2]).toBe("actor-ben");
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    await waitFor(() =>
      expect(screen.getByLabelText("Row 1 notes").matches(":disabled")).toBe(false),
    );
  });

  it("keeps a non-contiguous flow's numbers and sends only the edited note", async () => {
    // A 0 start, a gap, a tie, and keys that are Object prototype names
    // (JSON.parse, as the API client does, makes "__proto__" an own key).
    const sparse = [
      step("p0", 0, { body: "dice" }),
      step("p3a", 3, { body: "first 3" }),
      step("p3b", 3, { body: "second 3" }),
      step("p7", 7, { params: JSON.parse('{"constructor": "x", "__proto__": "y"}') }),
    ];
    apiMocks.saveFabFlow.mockResolvedValue(sparse);
    renderEditor(sparse);
    expect(saveButton().disabled).toBe(true);
    expect([...document.querySelectorAll(".flow-edit-head .fab-flow-index")].map((n) => n.textContent))
      .toEqual(["0", "3", "3", "7"]);
    expect((screen.getByLabelText("Row 4 constructor") as HTMLInputElement).value).toBe("x");
    expect((screen.getByLabelText("Row 4 __proto__") as HTMLInputElement).value).toBe("y");

    fireEvent.change(screen.getByLabelText("Row 2 notes"), { target: { value: "first 3, redone" } });
    await userEvent.click(saveButton());
    await waitFor(() => expect(apiMocks.saveFabFlow).toHaveBeenCalled());
    expect(apiMocks.saveFabFlow.mock.calls[0][1].steps).toEqual([
      existing(sparse[0]),
      existing(sparse[1], { body: "first 3, redone" }),
      existing(sparse[2]),
      existing(sparse[3]),
    ]);
  });

  it("gives swapped tied steps their own numbers, renumbering only what it must", async () => {
    const tied = [step("t1", 1), step("t2a", 2), step("t2b", 2), step("t5", 5), step("t6", 6)];
    renderEditor(tied);
    await userEvent.click(screen.getByRole("button", { name: "Move row 3 up" }));
    expect([...document.querySelectorAll(".flow-edit-head .fab-flow-index")].map((n) => n.textContent))
      .toEqual(["1", "2", "3", "5", "6"]);
    // Moving step 1 to the end renumbers the moved span, not the whole tail.
    await userEvent.click(screen.getByRole("button", { name: "Move row 1 down" }));
    expect([...document.querySelectorAll(".flow-edit-head .fab-flow-index")].map((n) => n.textContent))
      .toEqual(["2", "3", "4", "5", "6"]);
  });

  it("refuses to save while a date is only partly typed", async () => {
    renderEditor([flow[0]]);
    const date = screen.getByLabelText("Row 1 performed at") as HTMLInputElement;
    // What a browser reports mid-typing: an empty value flagged badInput.
    Object.defineProperty(date, "validity", { value: { badInput: true } });
    fireEvent.change(date, { target: { value: "" } });
    await userEvent.click(saveButton());
    expect(screen.getByText(/Row 1 has an incomplete date/)).toBeTruthy();
    expect(apiMocks.saveFabFlow).not.toHaveBeenCalled();
  });

  it("keeps the draft but refuses to save when writes become refused", async () => {
    const { onSaved, view } = renderEditor([flow[0]]);
    fireEvent.change(screen.getByLabelText("Row 1 notes"), { target: { value: "draft" } });
    view.rerender(
      <FabFlowEditor canWrite={false} onClose={vi.fn()} onSaved={onSaved} steps={[flow[0]]} wafer={wafer} />,
    );
    expect((screen.getByLabelText("Row 1 notes") as HTMLTextAreaElement).value).toBe("draft");
    expect(saveButton().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Remove row 1" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("hides the as-copied tag once the content differs, but not for a date change", async () => {
    const source = { id: "o1", entity_type: "fab_step" as const, accession: "STEP-ON4-1", name: "" };
    renderEditor([step("c1", 1, { body: "etch 40 s", copied_from: source, unchanged_since_copy: true })]);
    const tag = () => screen.queryByText("as copied", { selector: ".flow-tag" });
    fireEvent.change(screen.getByLabelText("Row 1 performed at"), { target: { value: "2026-12-05T09:00" } });
    expect(tag()).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Row 1 notes"), { target: { value: "etch 45 s" } });
    expect(tag()).toBeNull();
  });

  it("closes once a save leaves the wafer with no steps", async () => {
    apiMocks.saveFabFlow.mockResolvedValue([]);
    const { onSaved, onClose } = renderEditor([flow[0]]);
    await userEvent.click(screen.getByRole("button", { name: "Remove row 1" }));
    await userEvent.click(saveButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledWith([]);
  });
});
