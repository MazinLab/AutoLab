import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import templates from "../../../app/data/templates.json";
import type { EntityTemplate } from "../api/client";
import { TemplateForm, entityRefsForTarget, resetDropdownOptionsCache } from "./TemplateForm";

const apiMocks = vi.hoisted(() => ({
  createEntity: vi.fn(),
  getPrinters: vi.fn(),
  listAllEntities: vi.fn(),
  listEntities: vi.fn(),
  searchEntities: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, ...apiMocks };
});

const deviceMeasurement = (templates as EntityTemplate[]).find(
  (t) => t.name === "Device Measurement",
)!;

const record = (id: string, entity_type: string, extra: Record<string, unknown> = {}) => ({
  id,
  entity_type,
  accession: id.toUpperCase(),
  name: id,
  created_at: "2026-11-01T10:00:00Z",
  ...extra,
});
const project = record("proj-1", "project", { status: "active" });
const device = record("dev-1", "device", { project_id: "proj-1" });
const setup = record("es-1", "experiment_setup", { project_id: "proj-1" });
const vna = record("inst-1", "instrument", { category: "experimental" });

beforeEach(() => {
  apiMocks.getPrinters.mockResolvedValue([]);
  apiMocks.searchEntities.mockResolvedValue([]);
  apiMocks.listAllEntities.mockResolvedValue([project]);
  apiMocks.listEntities.mockImplementation((entityType: string) =>
    Promise.resolve(
      { device: [device], experiment_setup: [setup], instrument: [vna] }[entityType] ?? [],
    ),
  );
  apiMocks.createEntity.mockResolvedValue({ id: "mr-1", accession: "MR-1", entity_type: "measurement_run" });
});

afterEach(() => {
  cleanup();
  resetDropdownOptionsCache();
  vi.clearAllMocks();
});

async function pick(label: RegExp, id: string): Promise<void> {
  const select = (await screen.findByLabelText(label)) as HTMLSelectElement;
  await waitFor(() => expect([...select.options].some((option) => option.value === id)).toBe(true));
  await userEvent.selectOptions(select, id);
}

describe("Device Measurement form", () => {
  it("links device, setup, and instrument, inherits the project, and submits results", async () => {
    render(<TemplateForm onCreated={vi.fn()} template={deviceMeasurement} />);
    await userEvent.type(screen.getByLabelText(/Title/), "Qi vs power");
    await pick(/Device or Sample/, device.id);
    await pick(/Experiment Setup/, setup.id);
    await pick(/^Instrument/, vna.id);
    await userEvent.type(screen.getByLabelText("New result key"), "q_i");
    await userEvent.type(screen.getByLabelText("New result value"), "2e5");
    await userEvent.click(screen.getByRole("button", { name: "Add result" }));
    await userEvent.click(screen.getByRole("button", { name: "Create device measurement" }));

    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalled());
    const [entityType, payload] = apiMocks.createEntity.mock.calls[0];
    expect(entityType).toBe("measurement_run");
    expect(payload).toMatchObject({ name: "Qi vs power", project_id: "proj-1", results: { q_i: 200000 } });
    expect(payload.links).toEqual(
      expect.arrayContaining([
        { relation: "refers_to", dst_id: device.id },
        { relation: "measured_in", dst_id: setup.id },
        { relation: "performed_on", dst_id: vna.id },
      ]),
    );
  });

  it("starts the next measurement without the previous results", async () => {
    render(<TemplateForm onCreated={vi.fn()} template={deviceMeasurement} />);
    await userEvent.type(screen.getByLabelText(/Title/), "Run 1");
    await pick(/Project/, project.id);
    await userEvent.type(screen.getByLabelText("New result key"), "q_i");
    await userEvent.type(screen.getByLabelText("New result value"), "1000");
    await userEvent.click(screen.getByRole("button", { name: "Add result" }));
    await userEvent.click(screen.getByRole("button", { name: "Create device measurement" }));
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalledTimes(1));

    // The editor must not keep showing rows that would no longer be saved.
    expect(screen.queryByLabelText("Value for q_i")).toBeNull();
    await userEvent.type(screen.getByLabelText(/Title/), "Run 2");
    await userEvent.click(screen.getByRole("button", { name: "Create device measurement" }));
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalledTimes(2));
    expect(apiMocks.createEntity.mock.calls[1][1].results).toBeUndefined();
  });

  it("opens from a setup page with the setup picked and its project inherited", () => {
    const refs = entityRefsForTarget(deviceMeasurement, { ...setup, description: "", extra: {} } as never);
    expect(refs.setup?.id).toBe(setup.id);
    expect(refs.project?.id).toBe("proj-1");
  });
});
