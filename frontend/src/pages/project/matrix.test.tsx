import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectMatrix } from "../../api/client";
import { matrixToCsv } from "../results/resultsTable";
import { ProjectMatrixPage } from "./ProjectMatrixPage";

const apiMocks = vi.hoisted(() => ({
  getEntity: vi.fn(),
  getProjectMatrix: vi.fn(),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, ...apiMocks };
});

const matrix: ProjectMatrix = {
  columns: [
    { key: "fab:rcp-1:time_s", group: "fab", label: "BCl3 etch: time_s" },
    { key: "fab:rcp-2:thickness_nm", group: "fab", label: "Hf sputter: thickness_nm" },
    { key: "device_measurement:q_i", group: "device_measurement", label: "q_i" },
  ],
  rows: [
    {
      id: "w-1",
      accession: "W-2026-0001",
      name: "W1",
      entity_type: "wafer",
      wafer: null,
      values: {
        "fab:rcp-1:time_s": { value: 60, source: { id: "step-1", accession: "STEP-2026-0001" } },
      },
    },
    {
      id: "d-1",
      accession: "DEV-2026-0001",
      name: "W1, chip 3",
      entity_type: "device",
      wafer: { id: "w-1", accession: "W-2026-0001", name: "W1" },
      values: {
        "fab:rcp-1:time_s": { value: 60, source: { id: "step-1", accession: "STEP-2026-0001" } },
        "device_measurement:q_i": { value: 250000, source: { id: "mr-1", accession: "MR-2026-0001" } },
      },
    },
  ],
};

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={["/project/p-1/matrix"]}>
      <Routes>
        <Route path="/project/:id/matrix" element={<ProjectMatrixPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  apiMocks.getEntity.mockResolvedValue({
    data: { id: "p-1", accession: "PROJ-2026-0001", name: "Hf MKIDs", entity_type: "project" },
    etag: '"v1"',
  });
  apiMocks.getProjectMatrix.mockResolvedValue(matrix);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ProjectMatrixPage", () => {
  it("groups the column headers and links rows and cells to their records", async () => {
    renderPage();
    const table = await screen.findByRole("table", { name: "Project matrix" });
    const fab = within(table).getByRole("columnheader", { name: "Fab parameters" });
    expect(fab.getAttribute("colspan")).toBe("2");
    expect(within(table).getByRole("columnheader", { name: "Device measurements" }).getAttribute("colspan")).toBe("1");

    const [, waferRow, deviceRow] = within(table).getAllByRole("row").slice(1);
    expect(within(waferRow).getByRole("link", { name: "W1" }).getAttribute("href")).toBe("/entity/w-1");
    // A value links to the record that supplied it, not to the row.
    expect(within(deviceRow).getByRole("link", { name: "250000" }).getAttribute("href")).toBe("/entity/mr-1");
    expect(within(deviceRow).getByRole("link", { name: "W1, chip 3" }).getAttribute("href")).toBe("/entity/d-1");
  });

  it("explains what fills an empty matrix", async () => {
    apiMocks.getProjectMatrix.mockResolvedValue({ columns: [], rows: [] });
    renderPage();
    expect(await screen.findByText(/fab step parameters/)).toBeTruthy();
    expect(screen.getByText(/device measurements, and analyses/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Download CSV" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("drops the previous project's rows when moving to another project's matrix", async () => {
    render(
      <MemoryRouter initialEntries={["/project/p-1/matrix"]}>
        <Link to="/project/p-2/matrix">Next project</Link>
        <Routes>
          <Route path="/project/:id/matrix" element={<ProjectMatrixPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole("table", { name: "Project matrix" });
    // Project B's matrix is still on its way.
    apiMocks.getProjectMatrix.mockReturnValue(new Promise(() => undefined));
    apiMocks.getEntity.mockReturnValue(new Promise(() => undefined));
    await userEvent.click(screen.getByRole("link", { name: "Next project" }));

    expect(screen.queryByRole("table", { name: "Project matrix" })).toBeNull();
    expect(screen.queryByText("Hf MKIDs")).toBeNull();
    expect((screen.getByRole("button", { name: "Download CSV" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("writes raw values under group-qualified headers in the CSV", () => {
    expect(matrixToCsv(matrix).split("\n")).toEqual([
      "record,accession,type,wafer,Fab parameters: BCl3 etch: time_s,Fab parameters: Hf sputter: thickness_nm,Device measurements: q_i",
      "W1,W-2026-0001,wafer,,60,,",
      '"W1, chip 3",DEV-2026-0001,device,W-2026-0001,60,,250000',
    ]);
  });
});
