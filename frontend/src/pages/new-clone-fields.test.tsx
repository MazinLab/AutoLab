import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import templates from "../../../app/data/templates.json";
import type { Entity, EntityType, LineageGraph } from "../api/client";
import { resetDropdownOptionsCache } from "../components/TemplateForm";
import { NewEntityPage } from "./new";

const apiMocks = vi.hoisted(() => ({
  createEntity: vi.fn(),
  getEntity: vi.fn(),
  getLineageGraph: vi.fn(),
  getPrinters: vi.fn(),
  getRegistry: vi.fn(),
  getTemplates: vi.fn(),
  listAllEntities: vi.fn(),
  listEntities: vi.fn(),
  searchEntities: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, ...apiMocks };
});

function record(id: string, entityType: EntityType, extra: Record<string, unknown> = {}): Entity {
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

const node = (entity: Entity) => ({
  id: entity.id,
  entity_type: entity.entity_type,
  accession: entity.accession,
  depth: 1,
  name: entity.name,
});

// The source record, its typed row, and its outbound links.
function serve(source: Entity, graph: LineageGraph, others: Entity[] = []): void {
  apiMocks.getRegistry.mockResolvedValue({ id: source.id, entity_type: source.entity_type });
  apiMocks.getEntity.mockImplementation((_type: string, id: string) => {
    const found = [source, ...others].find((entity) => entity.id === id);
    return found ? Promise.resolve({ data: found, etag: '"v1"' }) : Promise.reject(new Error("404"));
  });
  apiMocks.getLineageGraph.mockResolvedValue(graph);
}

function renderAt(url: string): void {
  render(
    <MemoryRouter initialEntries={[url]}>
      <NewEntityPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  apiMocks.getTemplates.mockResolvedValue(templates);
  apiMocks.getPrinters.mockResolvedValue([]);
  apiMocks.listAllEntities.mockResolvedValue([]);
  apiMocks.listEntities.mockResolvedValue([]);
  apiMocks.searchEntities.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  resetDropdownOptionsCache();
  vi.clearAllMocks();
});

describe("clone and supersede of the new fields", () => {
  const wafer = record("wafer-1", "wafer");
  const recipe = record("recipe-1", "fab_recipe", {
    param_defs: [{ key: "time_s", default: 60 }, { key: "power_W" }],
  });

  it("supersedes a fab step with its parameters, on the single record path", async () => {
    const step = record("step-1", "fab_step", {
      step_index: 3,
      params: { time_s: 90, dose_mJ: 15 },
    });
    serve(
      step,
      {
        nodes: [node(wafer), node(recipe)],
        edges: [
          { src_id: step.id, dst_id: wafer.id, relation: "refers_to" },
          { src_id: step.id, dst_id: recipe.id, relation: "refers_to" },
        ],
      },
      [recipe],
    );
    apiMocks.createEntity.mockResolvedValue(record("step-2", "fab_step"));
    renderAt(`/new?supersede=${step.id}`);

    expect(((await screen.findByLabelText("time_s")) as HTMLInputElement).value).toBe("90");
    expect(((await screen.findByLabelText("Value for dose_mJ")) as HTMLInputElement).value).toBe("15");
    // The supersedes edge rides on a single create; no batch of wafers.
    expect(screen.queryByRole("button", { name: /Another wafer/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Create fab step" }));
    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalled());
    const payload = apiMocks.createEntity.mock.calls[0][1];
    expect(payload.params).toEqual({ time_s: 90, dose_mJ: 15 });
    expect(payload.links).toContainEqual({ relation: "supersedes", dst_id: step.id });
  });

  it("clones a recipe with its parameter list", async () => {
    serve(recipe, { nodes: [], edges: [] });
    renderAt(`/new?from=${recipe.id}`);
    expect(((await screen.findByLabelText("Value for time_s")) as HTMLInputElement).value).toBe("60");
    expect(screen.getByLabelText("Key for power_W")).toBeTruthy();
  });
});

describe("measurement clones pick their template", () => {
  it("treats a run with a project and a setup as a Device Measurement", async () => {
    const setup = record("es-1", "experiment_setup");
    const run = record("mr-1", "measurement_run", { project_id: "proj-1" });
    serve(run, {
      nodes: [node(setup)],
      edges: [{ src_id: run.id, dst_id: setup.id, relation: "measured_in" }],
    });
    renderAt(`/new?from=${run.id}`);
    expect(await screen.findByRole("heading", { name: "Device Measurement" })).toBeTruthy();
  });

  it("treats a run that only refers to a wafer as a Wafer Measurement", async () => {
    const wafer = record("wafer-1", "wafer");
    const run = record("mr-2", "measurement_run");
    serve(run, {
      nodes: [node(wafer)],
      edges: [{ src_id: run.id, dst_id: wafer.id, relation: "refers_to" }],
    });
    renderAt(`/new?from=${run.id}`);
    expect(await screen.findByRole("heading", { name: "Wafer Measurement" })).toBeTruthy();
  });
});
