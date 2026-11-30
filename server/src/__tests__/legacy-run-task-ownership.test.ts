import { describe, expect, it } from "vitest";
import { assertLegacyRunTaskOwnership } from "../legacy-run-task-ownership.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const ownerAgentId = "33333333-3333-4333-8333-333333333333";
const peerAgentId = "44444444-4444-4444-8444-444444444444";

const handedOffRun = (overrides: Record<string, unknown> = {}) => ({
  companyId,
  runtimeMode: "legacy",
  contextSnapshot: { issueId },
  resultJson: { agentSelfHandoff: { issueId, fromAgentId: ownerAgentId, assigneeAgentId: peerAgentId } },
  ...overrides,
});
const issue = (assigneeAgentId: string | null, assigneeUserId: string | null = null) =>
  ({ id: issueId, companyId, assigneeAgentId, assigneeUserId });

describe("assertLegacyRunTaskOwnership", () => {
  it("rejects a run's writes to the task it handed to another agent", () => {
    expect(() => assertLegacyRunTaskOwnership(handedOffRun(), issue(peerAgentId)))
      .toThrow(expect.objectContaining({ details: expect.objectContaining({ code: "issue_handed_off" }) }));
  });

  it("allows the handing-off write itself while the run's agent still owns the task", () => {
    expect(() => assertLegacyRunTaskOwnership(handedOffRun(), issue(ownerAgentId))).not.toThrow();
  });

  it("ignores runs without a hand-off record, native runs, and other tasks", () => {
    expect(() => assertLegacyRunTaskOwnership(handedOffRun({ resultJson: null }), issue(peerAgentId))).not.toThrow();
    expect(() => assertLegacyRunTaskOwnership(handedOffRun({ runtimeMode: "native" }), issue(peerAgentId))).not.toThrow();
    expect(() => assertLegacyRunTaskOwnership(
      handedOffRun({ contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }), issue(peerAgentId),
    )).not.toThrow();
    expect(() => assertLegacyRunTaskOwnership(handedOffRun({
      resultJson: { agentSelfHandoff: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fromAgentId: ownerAgentId } },
    }), issue(peerAgentId))).not.toThrow();
  });

  it("keeps rejecting writes after a human hand-off", () => {
    expect(() => assertLegacyRunTaskOwnership(handedOffRun({ resultJson: null }), issue(null, "board-user")))
      .toThrow(expect.objectContaining({ details: expect.objectContaining({ code: "issue_handed_off" }) }));
  });
});
