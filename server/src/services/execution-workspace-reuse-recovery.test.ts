import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { provisionExecutionWorkspaceForFreshnessDecision } from "./heartbeat/workspaces.js";
import {
  automaticFreshWorkspaceRetryContext,
  isExecutionWorkspaceReuseFailure,
  readAutomaticFreshWorkspaceRetry,
  readExecutionWorkspaceReuseFailure,
} from "./execution-workspace-reuse-recovery.js";

const freshness = {
  action: "keep",
  shouldRefreshConfigSnapshot: false,
} as unknown as Parameters<
  typeof provisionExecutionWorkspaceForFreshnessDecision
>[0]["workspaceConfigFreshness"];

function provision(input: {
  executionWorkspaceId: string;
  restoreExistingWorkspace: () => Promise<{ warnings?: string[] } | null>;
}) {
  return provisionExecutionWorkspaceForFreshnessDecision<{ warnings?: string[] }>({
    requestedShouldReuseExisting: true,
    existingExecutionWorkspaceId: input.executionWorkspaceId,
    issueRef: { id: randomUUID(), identifier: "PEN-2376" } as never,
    runId: randomUUID(),
    workspaceConfigFreshness: freshness,
    restoreExistingWorkspace: input.restoreExistingWorkspace,
    realizeWorkspace: async () => {
      throw new Error("reuse must not silently fall back to a new workspace");
    },
  });
}

describe("execution workspace reuse failures", () => {
  it("records restore failures as recoverable evidence without changing the message", async () => {
    const executionWorkspaceId = randomUUID();
    const error = await provision({
      executionWorkspaceId,
      restoreExistingWorkspace: async () => {
        throw new Error("the saved workspace commit could not be restored");
      },
    }).catch((caught: unknown) => caught);

    expect(isExecutionWorkspaceReuseFailure(error)).toBe(true);
    expect((error as Error).message).toContain(
      `Issue PEN-2376 requested inherited execution workspace reuse for ${executionWorkspaceId}, but the workspace could not be restored because the saved workspace commit could not be restored.`,
    );
    expect(
      readExecutionWorkspaceReuseFailure({
        resultJson: (error as { resultJson: Record<string, unknown> }).resultJson,
      }),
    ).toEqual({
      reason: "inherited_workspace_reuse_failed",
      executionWorkspaceId,
      cause: "the saved workspace commit could not be restored",
    });
  });

  it("records an unavailable workspace as evidence too", async () => {
    const executionWorkspaceId = randomUUID();
    const error = await provision({
      executionWorkspaceId,
      restoreExistingWorkspace: async () => null,
    }).catch((caught: unknown) => caught);

    expect(
      readExecutionWorkspaceReuseFailure({
        resultJson: (error as { resultJson: Record<string, unknown> }).resultJson,
      }),
    ).toEqual({
      reason: "inherited_workspace_reuse_unavailable",
      executionWorkspaceId,
      cause: null,
    });
  });

  it("keeps a restored workspace on the reuse path", async () => {
    const restored = { warnings: [] };
    await expect(
      provision({
        executionWorkspaceId: randomUUID(),
        restoreExistingWorkspace: async () => restored,
      }),
    ).resolves.toMatchObject({
      executionWorkspace: restored,
      reusedExecutionWorkspace: restored,
    });
  });

  it("round-trips the automatic retry marker and rejects malformed ones", () => {
    const sourceRunId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const context = automaticFreshWorkspaceRetryContext({
      sourceRunId,
      failure: {
        reason: "inherited_workspace_reuse_failed",
        executionWorkspaceId,
        cause: "clone failed",
      },
    });

    expect(readAutomaticFreshWorkspaceRetry(context)).toEqual({
      schema: "paperclip.automatic-fresh-workspace-retry.v1",
      sourceRunId,
      executionWorkspaceId,
      failureReason: "inherited_workspace_reuse_failed",
      failureCause: "clone failed",
    });
    expect(readAutomaticFreshWorkspaceRetry({})).toBeNull();
    expect(
      readAutomaticFreshWorkspaceRetry({
        automaticFreshWorkspaceRetry: { sourceRunId: "not-a-run" },
      }),
    ).toBeNull();
    expect(readExecutionWorkspaceReuseFailure({ resultJson: {} })).toBeNull();
    expect(readExecutionWorkspaceReuseFailure(null)).toBeNull();
  });
});
