import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Entity } from "../../api/client";
import { resetDropdownOptionsCache } from "../../components/TemplateForm";
import { FabStepTable } from "./FabStepTable";

const apiMocks = vi.hoisted(() => ({
  createFabStepBatch: vi.fn(),
  listAllEntities: vi.fn(),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, ...apiMocks };
});

const wafer = {
  id: "wafer-1",
  accession: "W-2026-0001",
  entity_type: "wafer",
  name: "W1",
  extra: {},
} as unknown as Entity;

const recipe = { id: "rcp-1", entity_type: "fab_recipe", accession: "RCP-1", name: "BCl3 etch", param_defs: [{ key: "time_s", default: 60 }] };
const etcher = { id: "inst-1", entity_type: "instrument", accession: "INST-1", name: "ICP", category: "fab" };
const vna = { id: "inst-2", entity_type: "instrument", accession: "INST-2", name: "VNA", category: "experimental" };

beforeEach(() => {
  apiMocks.listAllEntities.mockImplementation((entityType: string) =>
    Promise.resolve(entityType === "fab_recipe" ? [recipe] : [etcher, vna]),
  );
  apiMocks.createFabStepBatch.mockResolvedValue({ wafers: [{ wafer_id: wafer.id, steps: [] }] });
});

afterEach(() => {
  cleanup();
  resetDropdownOptionsCache();
  vi.clearAllMocks();
});

describe("FabStepTable", () => {
  it("builds one batch request from the rows, carrying the date to new rows", async () => {
    const onCreated = vi.fn();
    render(<FabStepTable onCreated={onCreated} wafer={wafer} />);
    fireEvent.change(screen.getByLabelText("Step 1 performed at"), {
      target: { value: "2026-03-04T09:00" },
    });
    const recipeSelect = screen.getByLabelText("Step 1 recipe") as HTMLSelectElement;
    await waitFor(() => expect(recipeSelect.options.length).toBe(2));
    await userEvent.selectOptions(recipeSelect, recipe.id);
    // Only fab machines are offered.
    const machine = screen.getByLabelText("Step 1 machine") as HTMLSelectElement;
    expect([...machine.options].map((option) => option.value)).toEqual(["", etcher.id]);
    await userEvent.selectOptions(machine, etcher.id);
    expect((screen.getByLabelText("Step 1 time_s") as HTMLInputElement).value).toBe("60");
    await userEvent.type(screen.getByLabelText("Step 1 notes"), "endpoint at 40 s{Enter}");

    // Enter added a row on the same date, with the cursor in it.
    const secondDate = screen.getByLabelText("Step 2 performed at") as HTMLInputElement;
    expect(secondDate.value).toBe("2026-03-04T09:00");
    expect(document.activeElement).toBe(secondDate);
    await userEvent.type(screen.getByLabelText("Step 2 notes"), "strip resist");
    await userEvent.click(screen.getByRole("button", { name: "+ Row" }));
    await userEvent.click(screen.getByRole("button", { name: "Save 3 steps" }));

    const performedAt = new Date("2026-03-04T09:00").toISOString();
    await waitFor(() =>
      expect(apiMocks.createFabStepBatch).toHaveBeenCalledWith(
        [wafer.id],
        [
          {
            performed_at: performedAt,
            recipe_id: recipe.id,
            instrument_id: etcher.id,
            params: { time_s: 60 },
            body: "endpoint at 40 s",
          },
          // The untouched third row is dropped.
          { performed_at: performedAt, body: "strip resist" },
        ],
        expect.stringMatching(/^web:/),
      ),
    );
    expect(onCreated).toHaveBeenCalled();
  });

  it("freezes the rows after an unconfirmed save and retries the identical request", async () => {
    apiMocks.createFabStepBatch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<FabStepTable onCreated={vi.fn()} wafer={wafer} />);
    await userEvent.type(screen.getByLabelText("Step 1 notes"), "spin coat");
    await userEvent.click(screen.getByRole("button", { name: "Save 1 step" }));

    expect(await screen.findByText(/could not be confirmed/)).toBeTruthy();
    expect(screen.getByLabelText("Step 1 notes").matches(":disabled")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(apiMocks.createFabStepBatch).toHaveBeenCalledTimes(2));
    const [first, second] = apiMocks.createFabStepBatch.mock.calls;
    expect(second).toEqual(first);
  });

  it("discards an unconfirmed save only with a warning, then edits freely", async () => {
    apiMocks.createFabStepBatch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<FabStepTable onCreated={vi.fn()} wafer={wafer} />);
    await userEvent.type(screen.getByLabelText("Step 1 notes"), "spin coat");
    await userEvent.click(screen.getByRole("button", { name: "Save 1 step" }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard and edit" }));

    expect(screen.getByText(/may have been saved/)).toBeTruthy();
    expect(screen.getByLabelText("Step 1 notes").matches(":disabled")).toBe(false);
  });

  it("starts the first row on the local wall clock across a daylight saving change", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T10:30:00Z"));
    try {
      render(<FabStepTable onCreated={vi.fn()} wafer={wafer} />);
      expect((screen.getByLabelText("Step 1 performed at") as HTMLInputElement).value).toBe(
        "2026-11-01T02:30",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
