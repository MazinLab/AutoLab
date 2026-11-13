import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getWhoami, type Whoami } from "../api/client";
import { useConnectionStatus } from "./connection";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return { ...actual, getWhoami: vi.fn() };
});

function Probe() {
  return <p data-testid="status">{useConnectionStatus()}</p>;
}

function deferredWhoami() {
  let resolve!: (whoami: Whoami) => void;
  const promise = new Promise<Whoami>((done) => {
    resolve = done;
  });
  vi.mocked(getWhoami).mockReturnValueOnce(promise);
  return (canWrite: boolean) =>
    act(async () => {
      resolve({ login: null, person: null, mapped: false, can_write: canWrite });
      await promise;
    });
}

const status = () => screen.getByTestId("status").textContent;

beforeEach(() => {
  vi.mocked(getWhoami).mockReset();
});

afterEach(() => {
  cleanup();
});

describe("connection status", () => {
  it("ignores an older whoami answer that lands after a newer one", async () => {
    const answerFirst = deferredWhoami();
    const answerSecond = deferredWhoami();
    render(<Probe />);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await answerSecond(true);
    expect(status()).toBe("connected");
    await answerFirst(false);
    expect(status()).toBe("connected");
  });

  it("an offline event invalidates a pending whoami", async () => {
    const answer = deferredWhoami();
    render(<Probe />);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(status()).toBe("offline");
    await answer(true);
    expect(status()).toBe("offline");
  });
});
