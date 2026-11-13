import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Entity, EventRecord, LineageEdge, LineageNode } from "../../api/client";
import { logEntryName, SetupLog } from "./SetupLog";

const apiMocks = vi.hoisted(() => ({
  createEntity: vi.fn(),
  getEntity: vi.fn(),
  getLineageGraph: vi.fn(),
  getWhoami: vi.fn(),
  listEntities: vi.fn(),
  patchEntity: vi.fn(),
  uploadArtifact: vi.fn(),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, ...apiMocks };
});

const outboxMocks = vi.hoisted(() => ({ enqueueCreate: vi.fn() }));

vi.mock("../../offline/outbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../offline/outbox")>();
  return { ...actual, ...outboxMocks };
});

function entity(overrides: Partial<Entity> & Pick<Entity, "id" | "entity_type">): Entity {
  return {
    accession: overrides.id.toUpperCase(),
    name: "",
    description: "",
    extra: {},
    source_key: null,
    created_by_id: null,
    created_at: "2026-11-10T20:00:00Z",
    updated_at: "2026-11-10T20:00:00Z",
    version: 3,
    ...overrides,
  };
}

const setup = entity({
  id: "es-1",
  entity_type: "experiment_setup",
  name: "Cooldown 12",
  project_id: "proj-1",
  started_at: "2026-11-01T17:00:00Z",
  ended_at: null,
});
const device: LineageNode = {
  id: "dev-7",
  entity_type: "device",
  accession: "DEV-2026-0007",
  depth: 1,
  name: "Array 7",
};
const mountedEdge: LineageEdge = { src_id: device.id, relation: "mounted_in", dst_id: setup.id };
const createdNote = entity({
  id: "note-9",
  entity_type: "note",
  name: "Base temperature 9 mK",
  body: "## Base temperature **9 mK**\nStable overnight.",
  template: "Experiment",
  created_by_id: "person-1",
  created_at: "2026-11-12T22:00:00Z",
});

function renderLog(props: Partial<Parameters<typeof SetupLog>[0]> = {}) {
  const onSetupChanged = vi.fn();
  render(
    <MemoryRouter>
      <SetupLog
        etag={'"v3"'}
        events={[]}
        linked={[device]}
        notes={[]}
        onSetupChanged={onSetupChanged}
        onZoom={() => undefined}
        relatedEdges={[mountedEdge]}
        setup={setup}
        {...props}
      />
    </MemoryRouter>,
  );
  return { onSetupChanged };
}

beforeEach(() => {
  apiMocks.createEntity.mockReset().mockResolvedValue(createdNote);
  apiMocks.getEntity.mockReset();
  apiMocks.getLineageGraph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
  apiMocks.getWhoami
    .mockReset()
    .mockResolvedValue({ login: "ben", person: null, mapped: true, can_write: true });
  apiMocks.listEntities
    .mockReset()
    .mockImplementation(async (type: string) =>
      type === "person" ? [entity({ id: "person-1", entity_type: "person", name: "Ben" })] : [],
    );
  apiMocks.patchEntity.mockReset();
  apiMocks.uploadArtifact.mockReset();
  outboxMocks.enqueueCreate.mockReset();
});

function pasteFile(name: string): File {
  const file = new File([name], name, { type: "image/png" });
  fireEvent.paste(screen.getByLabelText("Log entry"), {
    clipboardData: { files: [file] },
  });
  return file;
}

function typeEntry(text: string): void {
  fireEvent.change(screen.getByLabelText("Log entry"), { target: { value: text } });
}

afterEach(() => {
  cleanup();
});

describe("logEntryName", () => {
  it("titles an entry by its first line of plain text", () => {
    expect(logEntryName("\n## Saw a **jump** in [[DEV-2026-0007]]\nmore")).toBe(
      "Saw a jump in DEV-2026-0007",
    );
    expect(logEntryName("x".repeat(200))).toHaveLength(80);
  });

  it("falls back to a timestamp for an attachments-only entry", () => {
    expect(logEntryName("  \n```\n")).toMatch(/^Log entry /);
  });
});

describe("SetupLog composer", () => {
  it("files an Experiment note on the setup's project, linked to the setup and chosen device", async () => {
    const user = userEvent.setup();
    renderLog();
    const textarea = screen.getByLabelText("Log entry");
    fireEvent.change(textarea, { target: { value: createdNote.body } });
    await user.click(screen.getByRole("button", { name: "Array 7" }));
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(apiMocks.createEntity).toHaveBeenCalledTimes(1));
    expect(apiMocks.createEntity).toHaveBeenCalledWith("note", {
      name: "Base temperature 9 mK",
      body: createdNote.body,
      template: "Experiment",
      project_id: "proj-1",
      source_key: expect.stringMatching(/^web:/),
      links: [
        { relation: "refers_to", dst_id: setup.id },
        { relation: "refers_to", dst_id: device.id },
      ],
    });
    // The new entry shows at once, with its author, and the box clears.
    const entries = await screen.findByRole("list", { name: "Log entries" });
    expect(within(entries).getByText("Stable overnight.")).toBeTruthy();
    expect(await within(entries).findByText("Ben")).toBeTruthy();
    expect((textarea as HTMLTextAreaElement).value).toBe("");
  });

  it("attaches a pasted image and uploads it to the new entry", async () => {
    const plot = entity({
      id: "art-1",
      entity_type: "artifact",
      name: "pasted.png",
      media_type: "image/png",
    });
    apiMocks.uploadArtifact.mockResolvedValue(plot);
    const user = userEvent.setup();
    renderLog();

    const screenshot = new File(["png-bytes"], "image.png", { type: "image/png" });
    fireEvent.paste(screen.getByLabelText("Log entry"), {
      clipboardData: { files: [screenshot] },
    });
    expect(screen.getByText(/^pasted-\d{8}-\d{6}\.png$/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add to log" }));
    await waitFor(() => expect(apiMocks.uploadArtifact).toHaveBeenCalledTimes(1));
    expect(apiMocks.createEntity.mock.calls[0][1].name).toMatch(/^Log entry /);
    const [uploaded, options] = apiMocks.uploadArtifact.mock.calls[0];
    expect(uploaded.name).toMatch(/^pasted-.*\.png$/);
    expect(options).toEqual({ linkEntityId: createdNote.id, relation: "annotates" });
    expect(await screen.findByRole("img", { name: "pasted.png" })).toBeTruthy();
  });

  it("orders notes and linked runs newest first, dating runs by their link event", async () => {
    const run: LineageNode = {
      id: "mr-1",
      entity_type: "measurement_run",
      accession: "MR-2026-0001",
      depth: 1,
      name: "Sweep 1",
    };
    const linkEvent: EventRecord = {
      id: "ev-1",
      at: "2026-11-11T09:00:00Z",
      actor_id: null,
      action: "linked",
      entity_id: run.id,
      payload: { relation: "measured_in", dst_id: setup.id },
    };
    renderLog({
      events: [linkEvent],
      linked: [device, run],
      notes: [{ ...createdNote, created_at: "2026-11-10T08:00:00Z" }, createdNote],
    });
    const entries = await screen.findByRole("list", { name: "Log entries" });
    const items = within(entries).getAllByRole("listitem");
    expect(items.map((item) => item.className.split(" ").pop())).toEqual([
      "log-entry",
      "log-record",
      "log-entry",
    ]);
    expect(within(items[1]).getByRole("link", { name: "Sweep 1" })).toBeTruthy();
  });
});

describe("SetupLog end setup", () => {
  it("PATCHes ended_at at the chosen local time with If-Match", async () => {
    const ended = { ...setup, ended_at: "2026-11-10T18:30:00Z", version: 4 };
    apiMocks.patchEntity.mockResolvedValue({ data: ended, etag: '"v4"' });
    const user = userEvent.setup();
    const { onSetupChanged } = renderLog();

    await user.click(screen.getByRole("button", { name: "End setup" }));
    const input = screen.getByLabelText("Ended at") as HTMLInputElement;
    expect(input.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    fireEvent.change(input, { target: { value: "2026-11-10T10:30" } });
    await user.click(screen.getByRole("button", { name: "End setup" }));

    await waitFor(() => expect(onSetupChanged).toHaveBeenCalledWith({ data: ended, etag: '"v4"' }));
    expect(apiMocks.patchEntity).toHaveBeenCalledWith(
      "experiment_setup",
      setup.id,
      { ended_at: new Date("2026-11-10T10:30").toISOString() },
      '"v3"',
    );
  });

  it("refuses an end time before the setup started", async () => {
    const user = userEvent.setup();
    renderLog();
    await user.click(screen.getByRole("button", { name: "End setup" }));
    fireEvent.change(screen.getByLabelText("Ended at"), {
      target: { value: "2026-10-01T10:00" },
    });
    await user.click(screen.getByRole("button", { name: "End setup" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/before the setup started/);
    expect(apiMocks.patchEntity).not.toHaveBeenCalled();
  });

  it("shows the end time once ended and keeps the composer for late notes", () => {
    renderLog({ setup: { ...setup, ended_at: "2026-11-10T18:30:00Z" } });
    expect(screen.getByText(/^Ended /)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "End setup" })).toBeNull();
    expect(screen.getByLabelText("Log entry")).toBeTruthy();
  });
});

describe("SetupLog retained attachments", () => {
  it("keeps failed uploads bound to their entry while later entries go their own way", async () => {
    const secondNote = { ...createdNote, id: "note-10", name: "second" };
    apiMocks.createEntity
      .mockResolvedValueOnce(createdNote)
      .mockResolvedValueOnce(secondNote);
    apiMocks.uploadArtifact
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(entity({ id: "art-2", entity_type: "artifact" }));
    const user = userEvent.setup();
    renderLog();

    const first = pasteFile("first.png");
    typeEntry("first");
    await user.click(screen.getByRole("button", { name: "Add to log" }));
    expect(await screen.findByText(/was saved, but these files did not upload/)).toBeTruthy();

    const second = pasteFile("second.png");
    typeEntry("second");
    await user.click(screen.getByRole("button", { name: "Add to log" }));
    await waitFor(() => expect(apiMocks.uploadArtifact).toHaveBeenCalledTimes(2));
    expect(apiMocks.uploadArtifact.mock.calls[1]).toEqual([
      second,
      { linkEntityId: secondNote.id, relation: "annotates" },
    ]);

    await user.click(screen.getByRole("button", { name: "Retry upload" }));
    await waitFor(() => expect(apiMocks.uploadArtifact).toHaveBeenCalledTimes(3));
    expect(apiMocks.uploadArtifact.mock.calls[2]).toEqual([
      first,
      { linkEntityId: createdNote.id, relation: "annotates" },
    ]);
    expect(apiMocks.createEntity).toHaveBeenCalledTimes(2);
  });

  it("attaches files of an offline-queued entry to that entry, not a new one", async () => {
    apiMocks.createEntity
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(createdNote);
    apiMocks.uploadArtifact.mockResolvedValue(entity({ id: "art-3", entity_type: "artifact" }));
    const user = userEvent.setup();
    renderLog();

    const photo = pasteFile("photo.png");
    typeEntry("dead zone");
    await user.click(screen.getByRole("button", { name: "Add to log" }));
    await waitFor(() => expect(outboxMocks.enqueueCreate).toHaveBeenCalledTimes(1));

    await user.click(await screen.findByRole("button", { name: "Attach now" }));
    await waitFor(() => expect(apiMocks.uploadArtifact).toHaveBeenCalledTimes(1));
    // The replay carries the queued payload, so its source_key resolves to
    // the same note the outbox will create.
    expect(apiMocks.createEntity.mock.calls[1]).toEqual(apiMocks.createEntity.mock.calls[0]);
    expect(apiMocks.uploadArtifact.mock.calls[0]).toEqual([
      photo,
      { linkEntityId: createdNote.id, relation: "annotates" },
    ]);
  });
});

describe("SetupLog read only", () => {
  it("keeps the draft when access drops mid-entry and only blocks saving", async () => {
    const user = userEvent.setup();
    renderLog();
    await waitFor(() => expect(apiMocks.getWhoami).toHaveBeenCalledTimes(1));
    typeEntry("half written");
    pasteFile("camera.png");
    await user.click(screen.getByRole("button", { name: "Array 7" }));

    apiMocks.getWhoami.mockResolvedValue({
      login: null,
      person: null,
      mapped: false,
      can_write: false,
    });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    expect(await screen.findByText(/not connected through the lab tailnet/)).toBeTruthy();
    expect((screen.getByLabelText("Log entry") as HTMLTextAreaElement).value).toBe(
      "half written",
    );
    expect(screen.getByText("camera.png")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Array 7" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (screen.getByRole("button", { name: "Add to log" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.keyDown(screen.getByLabelText("Log entry"), { key: "Enter", ctrlKey: true });
    expect(apiMocks.createEntity).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "End setup" })).toBeNull();
  });
});
