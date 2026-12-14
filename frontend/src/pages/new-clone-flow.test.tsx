import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import templates from "../../../app/data/templates.json";
import { ApiError, type Entity, type EntityType } from "../api/client";
import { resetDropdownOptionsCache } from "../components/TemplateForm";
import { flowCopyFailureOf } from "./entity/FabFlowCopy";
import { NewEntityPage } from "./new";

const apiMocks = vi.hoisted(() => ({
  copyFabFlow: vi.fn(),
  createEntity: vi.fn(),
  getEntity: vi.fn(),
  getFabFlow: vi.fn(),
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

const outboxMocks = vi.hoisted(() => ({ enqueueCreate: vi.fn() }));

vi.mock("../offline/outbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../offline/outbox")>();
  return { ...actual, enqueueCreate: outboxMocks.enqueueCreate };
});

function record(id: string, entityType: EntityType, fields: Record<string, unknown> = {}): Entity {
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
    ...fields,
  };
}

const project = record("proj-1", "project", { name: "MKID" });
const on4 = record("wafer-4", "wafer", { name: "ON4", project_id: project.id });
const on5 = record("wafer-5", "wafer", { name: "ON4 (copy)" });

function WaferStub() {
  const { id } = useParams();
  const failure = flowCopyFailureOf(useLocation().state);
  return (
    <p>
      wafer page {id}
      {failure
        ? failure.refusal
          ? ` refused: ${failure.refusal}`
          : ` copy failed from ${failure.source.accession}: ${failure.error} (key ${failure.sourceKey})`
        : ""}
    </p>
  );
}

function renderClone(): void {
  render(
    <MemoryRouter initialEntries={[`/new?from=${on4.id}`]}>
      <Routes>
        <Route element={<NewEntityPage />} path="/new" />
        <Route element={<WaferStub />} path="/entity/:id" />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  apiMocks.getTemplates.mockResolvedValue(templates);
  apiMocks.getPrinters.mockResolvedValue([]);
  apiMocks.getRegistry.mockResolvedValue({ id: on4.id, entity_type: "wafer" });
  apiMocks.getEntity.mockResolvedValue({ data: on4, etag: '"v1"' });
  apiMocks.getLineageGraph.mockResolvedValue({ nodes: [], edges: [] });
  apiMocks.getFabFlow.mockResolvedValue([{ id: "s1" }, { id: "s2" }, { id: "s3" }]);
  apiMocks.listAllEntities.mockImplementation((entityType: string) =>
    Promise.resolve(entityType === "project" ? [project] : []),
  );
  apiMocks.listEntities.mockResolvedValue([]);
  apiMocks.searchEntities.mockResolvedValue([]);
  apiMocks.createEntity.mockResolvedValue(on5);
});

afterEach(() => {
  cleanup();
  resetDropdownOptionsCache();
  vi.clearAllMocks();
});

describe("cloning a wafer with its fab flow", () => {
  it("copies the flow onto the new wafer, then opens it", async () => {
    apiMocks.copyFabFlow.mockResolvedValue([]);
    renderClone();
    const box = (await screen.findByLabelText("Copy fab flow from ON4 (3 steps)")) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /^Create/ }));

    expect(await screen.findByText(`wafer page ${on5.id}`)).toBeTruthy();
    // No actor selected: the copy is sent, and any resend would be, with none.
    expect(apiMocks.copyFabFlow).toHaveBeenCalledWith(
      on5.id,
      on4.id,
      expect.stringMatching(/^web:/),
      null,
    );
  });

  it("lands on the new wafer with the failure when the copy fails", async () => {
    apiMocks.copyFabFlow.mockRejectedValue(new ApiError(500, "boom"));
    renderClone();
    await screen.findByLabelText("Copy fab flow from ON4 (3 steps)");
    await userEvent.click(screen.getByRole("button", { name: /^Create/ }));

    await screen.findByText(/copy failed/);
    // The key rides along so the first retry can reuse it.
    const key = apiMocks.copyFabFlow.mock.calls[0][2] as string;
    expect(
      screen.getByText(`wafer page ${on5.id} copy failed from ${on4.accession}: boom (key ${key})`),
    ).toBeTruthy();
  });

  it("leaves the flow alone when unchecked", async () => {
    renderClone();
    await userEvent.click(await screen.findByLabelText("Copy fab flow from ON4 (3 steps)"));
    await userEvent.click(screen.getByRole("button", { name: /^Create/ }));

    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalled());
    expect(await screen.findByText(`Created ${on5.accession}`)).toBeTruthy();
    expect(apiMocks.copyFabFlow).not.toHaveBeenCalled();
  });

  it("offers the copy before the step count arrives, and copies anyway", async () => {
    apiMocks.getFabFlow.mockReturnValue(new Promise(() => {}));
    apiMocks.copyFabFlow.mockResolvedValue([]);
    renderClone();
    const box = (await screen.findByLabelText("Copy fab flow from ON4")) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /^Create/ }));
    expect(await screen.findByText(`wafer page ${on5.id}`)).toBeTruthy();
  });

  it("offers nothing for a source known to have no steps", async () => {
    apiMocks.getFabFlow.mockResolvedValue([]);
    renderClone();
    await screen.findByRole("button", { name: /^Create/ });
    await waitFor(() => expect(apiMocks.getFabFlow).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByLabelText(/Copy fab flow/)).toBeNull());
  });

  it("says plainly that a wafer queued offline gets no flow copy", async () => {
    apiMocks.createEntity.mockRejectedValue(new TypeError("Failed to fetch"));
    outboxMocks.enqueueCreate.mockReturnValue({ id: "queued-1" });
    renderClone();
    await screen.findByLabelText("Copy fab flow from ON4 (3 steps)");
    await userEvent.click(screen.getByRole("button", { name: /^Create/ }));

    expect(await screen.findByText(/cannot be copied offline/)).toBeTruthy();
    expect(apiMocks.copyFabFlow).not.toHaveBeenCalled();
  });

  it("reports a refused copy (the wafer already had steps) instead of success", async () => {
    apiMocks.copyFabFlow.mockRejectedValue(new ApiError(409, "already has steps"));
    renderClone();
    await screen.findByLabelText("Copy fab flow from ON4 (3 steps)");
    await userEvent.click(screen.getByRole("button", { name: /^Create/ }));

    expect(
      await screen.findByText(
        `wafer page ${on5.id} refused: ON4 (copy) already had steps, so nothing was copied from ON4.`,
      ),
    ).toBeTruthy();
    expect(apiMocks.getFabFlow).toHaveBeenLastCalledWith(on5.id, { fresh: true });
  });
});
