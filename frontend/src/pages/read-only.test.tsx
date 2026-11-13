import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EntityTemplate } from "../api/client";
import { MountPage } from "./mount";
import { NewEntityPage } from "./new";
import { QuickNotePage } from "./notes";

const apiMocks = vi.hoisted(() => ({
  getPrinters: vi.fn(),
  getTemplates: vi.fn(),
  getWhoami: vi.fn(),
  listEntities: vi.fn(),
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, ...apiMocks };
});

vi.mock("../scanner/useScanner", () => ({
  useScanner: () => ({ videoRef: { current: null }, status: "unavailable", error: null }),
}));

const waferTemplate: EntityTemplate = {
  name: "Wafer",
  entity_type: "wafer",
  group: "fab",
  fields: [{ name: "name", label: "Wafer Name", type: "text", required: true }],
  body: false,
};

function whoami(canWrite: boolean) {
  return { login: null, person: null, mapped: false, can_write: canWrite };
}

function renderAt(path: string, page: React.ReactElement) {
  return render(<MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>);
}

beforeEach(() => {
  apiMocks.getTemplates.mockReset().mockResolvedValue([waferTemplate]);
  apiMocks.getPrinters.mockReset().mockResolvedValue([]);
  apiMocks.listEntities.mockReset().mockResolvedValue([]);
  apiMocks.getWhoami.mockReset().mockResolvedValue(whoami(false));
});

afterEach(() => {
  cleanup();
});

describe("read only capture pages", () => {
  it("warns before the quick note form and disables saving", async () => {
    renderAt("/notes/new", <QuickNotePage />);
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toMatch(/^Read only\..*Turn on Tailscale/);
    // The banner leads the page, ahead of every input.
    expect(
      banner.compareDocumentPosition(screen.getByLabelText("Markdown note")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save note" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("locks the whole New record form, submit included", async () => {
    renderAt("/new?template=Wafer", <NewEntityPage />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    const submit = await screen.findByRole("button", { name: /Create wafer/i });
    expect(submit.matches(":disabled")).toBe(true);
    expect(screen.getByLabelText("Wafer Name *").matches(":disabled")).toBe(true);
  });

  it("warns on the mount page", async () => {
    renderAt("/mount", <MountPage />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Read only/);
  });

  it("keeps offline distinct: no banner and saving stays enabled", async () => {
    apiMocks.getWhoami.mockRejectedValue(new TypeError("Failed to fetch"));
    renderAt("/notes/new", <QuickNotePage />);
    await waitFor(() => expect(apiMocks.getWhoami).toHaveBeenCalled());
    // Let the rejected whoami settle before asserting nothing appeared.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Save note" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });
});
