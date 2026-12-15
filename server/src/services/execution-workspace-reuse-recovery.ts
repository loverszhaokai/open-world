import { z } from "zod";
import { parseObject } from "../adapters/utils.js";

/** Identifies a failed `reuse_existing` execution workspace restore.
 *
 * The run itself still fails with the generic `setup_failed` error code, so
 * every other consumer of that code keeps its current behavior. Recovery keys
 * off the structured evidence under
 * `resultJson.executionWorkspaceReuse` instead. */
export const EXECUTION_WORKSPACE_REUSE_FAILURE_CODE =
  "execution_workspace_reuse_failed";

export const EXECUTION_WORKSPACE_REUSE_EVIDENCE_KEY = "executionWorkspaceReuse";

/** Run-context marker for the single automatic fresh-workspace attempt that
 * recovery admits after a reuse failure. It records which run and workspace
 * the attempt replaces, so a second failure can name them without re-reading
 * the original run. */
export const AUTOMATIC_FRESH_WORKSPACE_RETRY_CONTEXT_KEY =
  "automaticFreshWorkspaceRetry";

export const AUTOMATIC_FRESH_WORKSPACE_RETRY_SOURCE =
  "issue.execution_workspace_reuse_recovery";

const reuseFailureReasonSchema = z.enum([
  "inherited_workspace_reuse_failed",
  "inherited_workspace_reuse_unavailable",
]);

export type ExecutionWorkspaceReuseFailureReason = z.infer<
  typeof reuseFailureReasonSchema
>;

const reuseFailureEvidenceSchema = z.object({
  reason: reuseFailureReasonSchema,
  executionWorkspaceId: z.string().min(1).nullable(),
  cause: z.string().min(1).nullable(),
});

export type ExecutionWorkspaceReuseFailureEvidence = z.infer<
  typeof reuseFailureEvidenceSchema
>;

/** A bound `reuse_existing` execution workspace could not be restored. Setup
 * records this as structured evidence so automatic recovery can admit one
 * fresh-workspace attempt instead of stranding the issue in `blocked` until a
 * person clicks Retry. The message is unchanged from the plain error it
 * replaces, so operator-facing copy keeps reading the same. */
export class ExecutionWorkspaceReuseFailure extends Error {
  code = EXECUTION_WORKSPACE_REUSE_FAILURE_CODE;
  resultJson: Record<string, unknown>;

  constructor(
    message: string,
    readonly evidence: ExecutionWorkspaceReuseFailureEvidence,
  ) {
    super(message);
    this.name = "ExecutionWorkspaceReuseFailure";
    this.resultJson = { [EXECUTION_WORKSPACE_REUSE_EVIDENCE_KEY]: evidence };
  }
}

export function isExecutionWorkspaceReuseFailure(
  error: unknown,
): error is ExecutionWorkspaceReuseFailure {
  return error instanceof ExecutionWorkspaceReuseFailure;
}

/** Reads the persisted failure evidence from a terminal run. */
export function readExecutionWorkspaceReuseFailure(
  run: { resultJson?: unknown } | null | undefined,
): ExecutionWorkspaceReuseFailureEvidence | null {
  const parsed = reuseFailureEvidenceSchema.safeParse(
    parseObject(run?.resultJson)[EXECUTION_WORKSPACE_REUSE_EVIDENCE_KEY],
  );
  return parsed.success ? parsed.data : null;
}

const automaticFreshWorkspaceRetrySchema = z.object({
  schema: z.literal("paperclip.automatic-fresh-workspace-retry.v1"),
  sourceRunId: z.string().uuid(),
  executionWorkspaceId: z.string().min(1).nullable(),
  failureReason: reuseFailureReasonSchema,
  failureCause: z.string().min(1).nullable(),
});

export type AutomaticFreshWorkspaceRetry = z.infer<
  typeof automaticFreshWorkspaceRetrySchema
>;

/** Builds the wake/run context for the automatic attempt. */
export function automaticFreshWorkspaceRetryContext(input: {
  sourceRunId: string;
  failure: ExecutionWorkspaceReuseFailureEvidence;
}): Record<string, unknown> {
  const marker: AutomaticFreshWorkspaceRetry = {
    schema: "paperclip.automatic-fresh-workspace-retry.v1",
    sourceRunId: input.sourceRunId,
    executionWorkspaceId: input.failure.executionWorkspaceId,
    failureReason: input.failure.reason,
    failureCause: input.failure.cause,
  };
  return { [AUTOMATIC_FRESH_WORKSPACE_RETRY_CONTEXT_KEY]: marker };
}

/** Reads the marker from a wake payload or a run context snapshot. */
export function readAutomaticFreshWorkspaceRetry(
  contextSnapshot: unknown,
): AutomaticFreshWorkspaceRetry | null {
  const parsed = automaticFreshWorkspaceRetrySchema.safeParse(
    parseObject(contextSnapshot)[AUTOMATIC_FRESH_WORKSPACE_RETRY_CONTEXT_KEY],
  );
  return parsed.success ? parsed.data : null;
}

/** Operator-facing description of the workspace the attempt replaced. */
export function describeAutomaticFreshWorkspaceRetry(
  attempt: AutomaticFreshWorkspaceRetry,
) {
  const workspace = attempt.executionWorkspaceId ?? "unknown workspace";
  const cause = attempt.failureCause ? ` (${attempt.failureCause})` : "";
  return (
    `Paperclip already retried this issue once in a fresh execution workspace because its bound ` +
    `\`reuse_existing\` workspace \`${workspace}\` could not be restored${cause}. ` +
    "That automatic attempt also failed, so the issue needs a person."
  );
}
