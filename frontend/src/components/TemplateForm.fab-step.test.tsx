import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import templates from "../../../app/data/templates.json";
import { ApiError, type Entity, type EntityTemplate, type EntityType } from "../api/client";
import { TemplateForm, resetDropdownOptionsCache } from "./TemplateForm";

const apiMocks = vi.hoisted(() => ({
  createEdge: vi.fn(),
  createEntity: vi.fn(),
  createFabStepBatch: vi.fn(),
  getEntity: vi.fn(),
  getLineageGraph: vi.fn(),
  getPrinters: vi.fn(),
  listAllEntities: vi.fn(),
  listEntities: vi.fn(),
  patchEntity: vi.fn(),
  searchEntities: vi.fn(),
  uploadArtifact: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, ...apiMocks };
});

const fabStep = (templates as EntityTemplate[]).find((t) => t.name === "Fab Step")!;

function entity(id: string, entityType: EntityType, extra: Record<string, unknown> = {}): Entity {
  return {
    id,
    accession: id.toUpperCase(),
    entity_type: entityType,
    name: id,
    description: "",
    extra: {},
    source_key: null,
    created_by_id: null,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    version: 1,
    ...extra,
  };
}

const waferA = entity("wafer-a", "wafer");
const waferB = entity("wafer-b", "wafer");
const recipe = entity("recipe-1", "fab_recipe", {
  param_defs: [{ key: "time_s", default: 60 }, { key: "power_W" }],
});

beforeEach(() => {
  apiMocks.getPrinters.mockResolvedValue([]);
  apiMocks.listAllEntities.mockResolvedValue([]);
  apiMocks.searchEntities.mockResolvedValue([]);
  apiMocks.getLineageGraph.mockResolvedValue({ nodes: [], edges: [] });
  apiMocks.listEntities.mockImplementation((entityType: string) =>
    Promise.resolve(
      entityType === "wafer" ? [waferA, waferB] : entityType === "fab_recipe" ? [recipe] : [],
    ),
  );
  apiMocks.createEntity.mockResolvedValue(entity("step-1", "fab_step"));
  apiMocks.getEntity.mockResolvedValue({ data: recipe, etag: '"v2"' });
});

afterEach(() => {
  cleanup();
  resetDropdownOptionsCache();
  vi.clearAllMocks();
});

async function pick(label: string | RegExp, id: string): Promise<void> {
  const select = (await screen.findByLabelText(label)) as HTMLSelectElement;
  await waitFor(() => expect([...select.options].some((option) => option.value === id)).toBe(true));
  await userEvent.selectOptions(select, id);
}

const submit = () => userEvent.click(screen.getByRole("button", { name: /^Create/ }));

describe("Fab Step form", () => {
  it("defaults Performed At to now and keeps the entered date and parameters on the next step", async () => {
    render(<TemplateForm onCreated={vi.fn()} template={fabStep} />);
    const performed = screen.getByLabelText("Performed At") as HTMLInputElement;
    expect(Math.abs(new Date(performed.value).getTime() - Date.now())).toBeLessThan(120_000);

    await pick("Wafer *", waferA.id);
    await pick("Recipe", recipe.id);
    fireEvent.change(performed, { target: { value: "2026-03-04T09:30" } });
    await userEvent.type(screen.getByLabelText("power_W"), "200");
    await waitFor(() => expect((screen.getByLabelText(/Step Index/) as HTMLInputElement).value).toBe("1"));
    await submit();
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalledTimes(1));
    await submit();
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalledTimes(2));

    const expected = {
      performed_at: new Date("2026-03-04T09:30").toISOString(),
      params: { time_s: 60, power_W: 200 },
    };
    expect(apiMocks.createEntity.mock.calls[0][1]).toMatchObject(expected);
    expect(apiMocks.createEntity.mock.calls[1][1]).toMatchObject(expected);
  });

  it("adds an ad hoc parameter to the step and remembers it on the recipe", async () => {
    apiMocks.patchEntity.mockImplementation((_type: string, _id: string, patch: Record<string, unknown>) =>
      Promise.resolve({ data: { ...recipe, ...patch }, etag: '"v3"' }),
    );
    render(<TemplateForm onCreated={vi.fn()} template={fabStep} />);
    await pick("Wafer *", waferA.id);
    await pick("Recipe", recipe.id);
    fireEvent.change(screen.getByLabelText(/Step Index/), { target: { value: "4" } });
    await userEvent.type(screen.getByLabelText("New parameter key"), "dose_mJ");
    await userEvent.type(screen.getByLabelText("New parameter value"), "15");
    await userEvent.click(screen.getByRole("button", { name: "Add parameter" }));
    expect((screen.getByLabelText("Remember new parameters on this recipe") as HTMLInputElement).checked).toBe(true);
    await submit();

    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalled());
    expect(apiMocks.createEntity.mock.calls[0][1].params).toEqual({ time_s: 60, dose_mJ: 15 });
    await waitFor(() =>
      expect(apiMocks.patchEntity).toHaveBeenCalledWith(
        "fab_recipe",
        recipe.id,
        { param_defs: [{ key: "time_s", default: 60 }, { key: "power_W" }, { key: "dose_mJ" }] },
        '"v2"',
      ),
    );
    // Now a recipe parameter, it keeps its value for the next step.
    expect(((await screen.findByLabelText("dose_mJ")) as HTMLInputElement).value).toBe("15");
  });

  it("still creates the step when remembering the parameter fails", async () => {
    apiMocks.patchEntity.mockRejectedValue(new Error("409 version conflict"));
    const onCreated = vi.fn();
    render(<TemplateForm onCreated={onCreated} template={fabStep} />);
    await pick("Wafer *", waferA.id);
    await pick("Recipe", recipe.id);
    fireEvent.change(screen.getByLabelText(/Step Index/), { target: { value: "4" } });
    await userEvent.type(screen.getByLabelText("New parameter key"), "dose_mJ");
    await userEvent.type(screen.getByLabelText("New parameter value"), "15");
    await userEvent.click(screen.getByRole("button", { name: "Add parameter" }));
    await submit();

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "step-1" })));
    expect(await screen.findByText(/could not be added to the recipe/)).toBeTruthy();
  });

  it("submits several wafers through the batch endpoint and shares one upload", async () => {
    const stepA = entity("step-a", "fab_step");
    const stepB = entity("step-b", "fab_step");
    apiMocks.createFabStepBatch.mockResolvedValue({
      wafers: [
        { wafer_id: waferA.id, steps: [stepA] },
        { wafer_id: waferB.id, steps: [stepB] },
      ],
    });
    apiMocks.uploadArtifact.mockResolvedValue(entity("art-1", "artifact"));
    apiMocks.createEdge.mockResolvedValue({ id: "edge-1" });
    const onBatchCreated = vi.fn();
    render(<TemplateForm onBatchCreated={onBatchCreated} template={fabStep} />);
    await pick("Wafer *", waferA.id);
    await userEvent.click(await screen.findByRole("button", { name: /Another wafer/ }));
    await pick("Another wafer", waferB.id);
    await pick("Recipe", recipe.id);
    const photo = new File(["x"], "after-etch.jpg", { type: "image/jpeg" });
    await userEvent.upload(screen.getByLabelText("Add attachments"), photo);
    // The server numbers each wafer's step; no index is asked for.
    expect(screen.queryByLabelText(/Step Index/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Create 2 steps" }));

    await waitFor(() => expect(onBatchCreated).toHaveBeenCalledWith([stepA, stepB]));
    expect(apiMocks.createEntity).not.toHaveBeenCalled();
    expect(apiMocks.createFabStepBatch).toHaveBeenCalledWith(
      [waferA.id, waferB.id],
      [{ performed_at: expect.any(String), params: { time_s: 60 }, body: "", recipe_id: recipe.id }],
      expect.stringMatching(/^web:/),
    );
    expect(apiMocks.uploadArtifact).toHaveBeenCalledTimes(1);
    expect(apiMocks.uploadArtifact).toHaveBeenCalledWith(photo, { linkEntityId: stepA.id });
    expect(apiMocks.createEdge).toHaveBeenCalledWith({
      src_id: "art-1",
      relation: "annotates",
      dst_id: stepB.id,
    });
  });

  async function pickTwoWafers(): Promise<void> {
    await pick("Wafer *", waferA.id);
    await userEvent.click(await screen.findByRole("button", { name: /Another wafer/ }));
    await pick("Another wafer", waferB.id);
  }

  it("freezes an unconfirmed multi wafer save and retries the identical request", async () => {
    apiMocks.createFabStepBatch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<TemplateForm template={fabStep} />);
    await pickTwoWafers();
    await userEvent.click(screen.getByRole("button", { name: "Create 2 steps" }));

    expect(await screen.findByText(/could not be confirmed/)).toBeTruthy();
    expect(screen.queryByText(/queued/)).toBeNull();
    // An edit now would mint a new key and could save the batch twice.
    expect((screen.getByLabelText("Wafer *") as HTMLSelectElement).disabled).toBe(true);
    apiMocks.createFabStepBatch.mockResolvedValueOnce({
      wafers: [{ wafer_id: waferA.id, steps: [entity("step-a", "fab_step")] }],
    });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(apiMocks.createFabStepBatch).toHaveBeenCalledTimes(2));
    const [first, second] = apiMocks.createFabStepBatch.mock.calls;
    expect(second).toEqual(first);
  });

  it("discarding an unconfirmed save warns, unlocks the form, and uses a new key", async () => {
    apiMocks.createFabStepBatch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<TemplateForm template={fabStep} />);
    await pickTwoWafers();
    await userEvent.click(screen.getByRole("button", { name: "Create 2 steps" }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard and edit" }));

    expect(screen.getByText(/may have been saved/)).toBeTruthy();
    expect((screen.getByLabelText("Wafer *") as HTMLSelectElement).disabled).toBe(false);
    apiMocks.createFabStepBatch.mockResolvedValueOnce({ wafers: [] });
    await userEvent.click(screen.getByRole("button", { name: "Create 2 steps" }));
    await waitFor(() => expect(apiMocks.createFabStepBatch).toHaveBeenCalledTimes(2));
    const [first, second] = apiMocks.createFabStepBatch.mock.calls;
    expect(second[2]).not.toBe(first[2]);
  });

  it("leaves the form editable after a definite rejection", async () => {
    apiMocks.createFabStepBatch.mockRejectedValueOnce(new ApiError(422, "unknown recipe"));
    render(<TemplateForm template={fabStep} />);
    await pickTwoWafers();
    await userEvent.click(screen.getByRole("button", { name: "Create 2 steps" }));

    expect(await screen.findByText("unknown recipe")).toBeTruthy();
    expect(screen.queryByText(/could not be confirmed/)).toBeNull();
    expect((screen.getByLabelText("Wafer *") as HTMLSelectElement).disabled).toBe(false);
  });

  it("keeps a recipe picked while the previous recipe's update is in flight", async () => {
    const recipeB = entity("recipe-2", "fab_recipe", { param_defs: [] });
    apiMocks.listEntities.mockImplementation((entityType: string) =>
      Promise.resolve(
        entityType === "wafer" ? [waferA] : entityType === "fab_recipe" ? [recipe, recipeB] : [],
      ),
    );
    let finishPatch: (value: unknown) => void = () => undefined;
    apiMocks.patchEntity.mockReturnValue(new Promise((resolve) => (finishPatch = resolve)));
    render(<TemplateForm onCreated={vi.fn()} template={fabStep} />);
    await pick("Wafer *", waferA.id);
    await pick("Recipe", recipe.id);
    fireEvent.change(screen.getByLabelText(/Step Index/), { target: { value: "4" } });
    await userEvent.type(screen.getByLabelText("New parameter key"), "dose_mJ");
    await userEvent.type(screen.getByLabelText("New parameter value"), "15");
    await userEvent.click(screen.getByRole("button", { name: "Add parameter" }));
    await submit();
    await waitFor(() => expect(apiMocks.patchEntity).toHaveBeenCalled());

    await pick("Recipe", recipeB.id);
    finishPatch({ data: { ...recipe, param_defs: [{ key: "dose_mJ" }] }, etag: '"v3"' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await submit();
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalledTimes(2));
    const links = apiMocks.createEntity.mock.calls[1][1].links;
    expect(links).toContainEqual({ relation: "refers_to", dst_id: recipeB.id });
    expect(links).not.toContainEqual({ relation: "refers_to", dst_id: recipe.id });
  });

  it("prefills a cloned step's parameters against its recipe", async () => {
    render(
      <TemplateForm
        initialEntityRefs={{
          wafer: { id: waferA.id, entity_type: "wafer", accession: "WAFER-A", name: "wafer-a" },
          recipe: { id: recipe.id, entity_type: "fab_recipe", accession: "RECIPE-1", name: "recipe-1" },
        }}
        initialParams={{ time_s: 90, dose_mJ: 15 }}
        template={fabStep}
      />,
    );
    // The bare reference is loaded so the recipe's inputs appear.
    expect(((await screen.findByLabelText("time_s")) as HTMLInputElement).value).toBe("90");
    expect((screen.getByLabelText("power_W") as HTMLInputElement).value).toBe("");
    expect(((await screen.findByLabelText("Value for dose_mJ")) as HTMLInputElement).value).toBe("15");
    fireEvent.change(screen.getByLabelText(/Step Index/), { target: { value: "2" } });
    await submit();
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalled());
    expect(apiMocks.createEntity.mock.calls[0][1].params).toEqual({ time_s: 90, dose_mJ: 15 });
  });

  it("offers no extra wafers when the form carries a supersedes link", async () => {
    render(
      <TemplateForm extraLinks={[{ relation: "supersedes", dst_id: "step-old" }]} template={fabStep} />,
    );
    await pick("Wafer *", waferA.id);
    expect(screen.queryByRole("button", { name: /Another wafer/ })).toBeNull();
  });

  it("refuses to submit while a parameter row is invalid", async () => {
    render(<TemplateForm onCreated={vi.fn()} template={fabStep} />);
    await pick("Wafer *", waferA.id);
    fireEvent.change(screen.getByLabelText(/Step Index/), { target: { value: "1" } });
    await userEvent.type(screen.getByLabelText("New parameter key"), "dose_mJ");
    await userEvent.type(screen.getByLabelText("New parameter value"), "15");
    await userEvent.click(screen.getByRole("button", { name: "Add parameter" }));
    await userEvent.clear(screen.getByLabelText("Value for dose_mJ"));
    await submit();
    expect(await screen.findByText(/Parameters: fix or remove/)).toBeTruthy();
    expect(apiMocks.createEntity).not.toHaveBeenCalled();
  });

  it("defaults Performed At to the local wall clock across a daylight saving change", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T10:30:00Z"));
    try {
      render(<TemplateForm template={fabStep} />);
      // 10:30 UT on the fall-back day is 02:30 PST.
      expect((screen.getByLabelText("Performed At") as HTMLInputElement).value).toBe("2026-11-01T02:30");
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
