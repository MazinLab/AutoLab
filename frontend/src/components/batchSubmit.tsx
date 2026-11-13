import type { ReactElement } from "react";

import {
  ApiError,
  createFabStepBatch,
  type FabStepBatchResult,
  type FabStepBatchStep,
} from "../api/client";
import { isNetworkFailure } from "../offline/outbox";

/* One fab step batch submit. Its source_key makes a retry of the same
   request safe: the server returns the original steps instead of creating
   more. After a failure whose outcome is unknown the attempt is frozen and
   only ever resent as is. */

export interface BatchAttempt {
  waferIds: string[];
  steps: FabStepBatchStep[];
  sourceKey: string;
}

export function newBatchAttempt(waferIds: string[], steps: FabStepBatchStep[]): BatchAttempt {
  return { waferIds, steps, sourceKey: `web:${crypto.randomUUID()}` };
}

export function sendBatch(attempt: BatchAttempt): Promise<FabStepBatchResult> {
  return createFabStepBatch(attempt.waferIds, attempt.steps, attempt.sourceKey);
}

/** The request may have committed: no response, or a gateway/server error
 * past the point where a proxy can tell. A 4xx is a definite rejection. */
export function isUncertainOutcome(error: unknown): boolean {
  return isNetworkFailure(error) || (error instanceof ApiError && error.status >= 500);
}

export const UNCERTAIN_BATCH_MESSAGE =
  "The save could not be confirmed: the connection failed before the " +
  "server answered, so the steps may or may not have been saved. Retry " +
  "sends exactly the same request and never saves it twice.";

export const DISCARDED_BATCH_WARNING =
  "The earlier attempt may have been saved. Check the fab flow before " +
  "saving again, or these steps may be recorded twice.";

export function UncertainBatchNotice({
  disabled,
  onDiscard,
}: {
  disabled: boolean;
  onDiscard: () => void;
}): ReactElement {
  return (
    <div aria-live="polite" className="form-message form-message--error uncertain-batch">
      <p>{UNCERTAIN_BATCH_MESSAGE}</p>
      <button className="text-button" disabled={disabled} onClick={onDiscard} type="button">
        Discard and edit
      </button>
    </div>
  );
}
