import { type ReactElement, useSyncExternalStore } from "react";

import { getWhoami } from "../api/client";

/* One whoami poll shared by every component that needs to know whether a
   write will be accepted. It starts with the first subscriber and stops with
   the last, so pages rendered without the shell (and tests) still work. */

export type ConnectionStatus = "checking" | "offline" | "read-only" | "connected";

const STATUS_REFRESH_MS = 60_000;

let status: ConnectionStatus = "checking";
// Only the newest whoami request may set the status; an offline event or a
// stop bumps the counter so every outstanding answer is ignored.
let latestRequest = 0;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

function setStatus(next: ConnectionStatus): void {
  if (next !== status) {
    status = next;
    listeners.forEach((listener) => listener());
  }
}

function start(): () => void {
  const refresh = (): void => {
    const request = ++latestRequest;
    getWhoami()
      .then((whoami) => {
        if (request === latestRequest) {
          setStatus(whoami.can_write === false ? "read-only" : "connected");
        }
      })
      .catch(() => {
        if (request === latestRequest) {
          setStatus("offline");
        }
      });
  };
  const onOffline = (): void => {
    latestRequest += 1;
    setStatus("offline");
  };
  refresh();
  const timer = window.setInterval(refresh, STATUS_REFRESH_MS);
  window.addEventListener("online", refresh);
  window.addEventListener("offline", onOffline);
  return () => {
    latestRequest += 1;
    status = "checking";
    window.clearInterval(timer);
    window.removeEventListener("online", refresh);
    window.removeEventListener("offline", onOffline);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    stop = start();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop?.();
      stop = null;
    }
  };
}

export function useConnectionStatus(): ConnectionStatus {
  return useSyncExternalStore(subscribe, () => status);
}

/** False only when the server has said it will refuse this client's writes.
 * Offline still counts as writable: creates queue in the outbox. */
export function useCanWrite(): boolean {
  return useConnectionStatus() !== "read-only";
}

export const READ_ONLY_EXPLANATION =
  "This device is not connected through the lab tailnet, so nothing can be " +
  "saved from here. Turn on Tailscale (with Tailscale DNS on), then reload.";

/** Shown above any form whose writes the server will refuse. */
export function ReadOnlyBanner(): ReactElement | null {
  if (useCanWrite()) {
    return null;
  }
  return (
    <div className="readonly-banner" role="alert">
      <strong>Read only.</strong> {READ_ONLY_EXPLANATION}
    </div>
  );
}
