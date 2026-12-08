import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const AGENT_ACTOR_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_RUN_ID = "44444444-4444-4444-8444-444444444444";
const PAUSED_AGENT_ID = "22222222-2222-4222-8222-222222222222";
const IDLE_AGENT_ID = "33333333-3333-4333-8333-333333333333";

const agentStatusById: Record<string, string> = {
  [AGENT_ACTOR_ID]: "idle",
  [PAUSED_AGENT_ID]: "paused",
  [IDLE_AGENT_ID]: "idle",
};

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  findOpenAncestorCreatedByAgent: vi.fn(),
  assertCheckoutOwner: vi.fn(async () => ({ adoptedFromRunId: null })),
  update: vi.fn(),
  create: vi.fn(),
  createChild: vi.fn(),
  decomposeAcceptedPlan: vi.fn(),
  addComment: vi.fn(),
  findMentionedAgents: vi.fn(async () => []),
  getRelationSummaries: vi.fn(async () => ({ blockedBy: [], blocks: [] })),
  listWakeableBlockedDependents: vi.fn(async () => []),
  getWakeableParentAfterChildCompletion: vi.fn(async () => null),
  getCurrentScheduledRetry: vi.fn(async () => null),
  getDependencyReadiness: vi.fn(async () => ({
    blockerIssueIds: [],
    isDependencyReady: false,
    unresolvedBlockerCount: 0,
  })),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
}));

const mockObserveCrossIssueInfluence = vi.hoisted(() => vi.fn(async () => null));
const mockLogActivity = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
const mockProjectService = vi.hoisted(() => ({ getById: vi.fn() }));
const mockDecide = vi.hoisted(() => vi.fn());
const mockTaskRouting = vi.hoisted(() => ({
  resolveOwnerDefault: vi.fn(),
  assertTeamDelegationAllowed: vi.fn(),
  resolveAssignmentChallenge: vi.fn(),
}));

vi.mock("../services/fast-responses.js", () => ({
  enqueueFastResponse: vi.fn(async () => undefined),
}));

vi.mock("../services/project-task-routing.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/project-task-routing.js")>(),
  projectTaskRoutingService: () => mockTaskRouting,
}));

vi.mock("../services/cross-issue-influence-limit.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/cross-issue-influence-limit.js")>(),
  observeCrossIssueInfluence: mockObserveCrossIssueInfluence,
}));

vi.mock("../services/index.js", () => ({
  companyService: () => ({
    getById: vi.fn(async () => ({ id: "company-1" })),
  }),
  accessService: () => ({
    canUser: vi.fn(async () => true),
    decide: mockDecide,
    hasPermission: vi.fn(async () => true),
  }),
  agentService: () => ({
    getById: vi.fn(async (id: string) => ({
      id,
      companyId: "company-1",
      status: agentStatusById[id] ?? "idle",
    })),
    resolveByReference: vi.fn(async (_companyId: string, raw: string) => ({
      ambiguous: false,
      agent: {
        id: raw,
        companyId: "company-1",
        status: agentStatusById[raw] ?? "idle",
        orgChainHealth: { status: "healthy" },
      },
    })),
  }),
  companySkillService: () => ({
    completeTestRunForIssue: vi.fn(async () => null),
  }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  feedbackService: () => ({
    listIssueVotesForUser: vi.fn(async () => []),
    saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
  }),
  goalService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
    })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  issueApprovalService: () => ({}),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueRecoveryActionService: () => ({
    getActiveForIssue: vi.fn(async () => null),
    listActiveForIssues: vi.fn(async () => new Map()),
  }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => ({
    expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
    expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
    expireRequestConfirmationsSupersededByHistoricalComments: vi.fn(async () => []),
  }),
  logActivity: mockLogActivity,
  projectService: () => mockProjectService,
  routineService: () => ({
    syncRunStatusForIssue: vi.fn(async () => undefined),
  }),
  workProductService: () => ({}),
}));

import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { unprocessable } from "../errors.js";

const OWNER_AGENT_ID = "55555555-5555-4555-8555-555555555555";
const DELEGATOR_AGENT_ID = "66666666-6666-4666-8666-666666666666";
const PROJECT_ID = "77777777-7777-4777-8777-777777777777";
const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type Actor = Record<string, unknown>;

function boardActor(): Actor {
  return {
    type: "board",
    userId: "local-board",
    companyIds: ["company-1"],
    source: "local_implicit",
    isInstanceAdmin: false,
  };
}

function agentActor(): Actor {
  return {
    type: "agent",
    agentId: AGENT_ACTOR_ID,
    companyId: "company-1",
    source: "agent_key",
    runId: AGENT_RUN_ID,
  };
}

// Any query resolves to an empty row set; routing decisions come from the
// mocked project task routing service.
function stubDb(): any {
  const query: any = {};
  for (const method of ["select", "from", "where", "innerJoin", "leftJoin", "orderBy", "limit", "groupBy", "for"]) {
    query[method] = () => query;
  }
  query.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([]));
  const db: any = { select: () => query };
  db.transaction = async (effect: (tx: unknown) => unknown) => effect(db);
  return db;
}

function createApp(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", issueRoutes(stubDb() as any, {} as any));
  app.use(errorHandler);
  return app;
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: ISSUE_ID,
    companyId: "company-1",
    status: "todo",
    priority: "medium",
    projectId: PROJECT_ID,
    goalId: null,
    parentId: null,
    assigneeAgentId: AGENT_ACTOR_ID,
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: "local-board",
    identifier: "PAP-1387",
    title: "Project routing test",
    executionPolicy: null,
    executionState: null,
    hiddenAt: null,
    ...overrides,
  };
}

const project = { id: PROJECT_ID, companyId: "company-1", leadAgentId: OWNER_AGENT_ID, name: "growth-organic-share" };

function allow(input: { action?: string }) {
  return { allowed: true, action: input.action, reason: "allow_explicit_grant", explanation: "Allowed by test grant." };
}

function createdData() {
  return mockIssueService.create.mock.calls[0]?.[1] as Record<string, unknown>;
}

function activity(action: string) {
  return mockLogActivity.mock.calls
    .map((call) => call[1] as { action: string; details: Record<string, unknown> })
    .find((entry) => entry.action === action);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockIssueService.findOpenAncestorCreatedByAgent.mockResolvedValue(null);
  mockObserveCrossIssueInfluence.mockResolvedValue(null);
  mockDecide.mockImplementation(async (input: { action?: string }) => allow(input));
  mockProjectService.getById.mockResolvedValue(project);
  mockTaskRouting.resolveOwnerDefault.mockResolvedValue({ kind: "owner", agentId: OWNER_AGENT_ID });
  mockTaskRouting.assertTeamDelegationAllowed.mockResolvedValue("own_team");
  mockIssueService.create.mockImplementation(async (_companyId: string, data: Record<string, unknown>) =>
    makeIssue({
      id: String(data.id),
      title: String(data.title),
      status: String(data.status),
      assigneeAgentId: (data.assigneeAgentId as string | null | undefined) ?? null,
      assigneeUserId: (data.assigneeUserId as string | null | undefined) ?? null,
    }));
  mockIssueService.createChild.mockImplementation(async (parentId: string, data: Record<string, unknown>) => ({
    issue: makeIssue({
      id: String(data.id),
      parentId,
      title: String(data.title),
      status: String(data.status),
      assigneeAgentId: (data.assigneeAgentId as string | null | undefined) ?? null,
    }),
    parentBlockerAdded: false,
  }));
});

describe("project owner default on create", () => {
  it("assigns a project task to the project owner when no assignee is sent", async () => {
    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Share flow copy", projectId: PROJECT_ID });

    expect(res.status).toBe(201);
    expect(mockTaskRouting.resolveOwnerDefault).toHaveBeenCalledWith(project);
    expect(createdData()).toMatchObject({ assigneeAgentId: OWNER_AGENT_ID, status: "todo", projectId: PROJECT_ID });
    expect(activity("issue.created")?.details).toMatchObject({
      assigneeAgentId: OWNER_AGENT_ID,
      assigneeDefaultedFrom: "project_owner",
      statusDefaultReason: "assigned_omitted_status",
    });
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      OWNER_AGENT_ID,
      expect.objectContaining({ source: "assignment" }),
    );
  });

  it("keeps an explicitly chosen agent instead of the owner", async () => {
    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Picked by hand", projectId: PROJECT_ID, assigneeAgentId: IDLE_AGENT_ID });

    expect(res.status).toBe(201);
    expect(mockTaskRouting.resolveOwnerDefault).not.toHaveBeenCalled();
    expect(createdData()).toMatchObject({ assigneeAgentId: IDLE_AGENT_ID });
    expect(activity("issue.created")?.details).not.toHaveProperty("assigneeDefaultedFrom");
  });

  it("keeps an explicit null as an unassigned task", async () => {
    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Leave it open", projectId: PROJECT_ID, assigneeAgentId: null });

    expect(res.status).toBe(201);
    expect(mockTaskRouting.resolveOwnerDefault).not.toHaveBeenCalled();
    expect(createdData().assigneeAgentId ?? null).toBeNull();
    expect(createdData().status).toBe("backlog");
  });

  it("keeps a user assignee", async () => {
    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "For me", projectId: PROJECT_ID, assigneeUserId: "local-board" });

    expect(res.status).toBe(201);
    expect(mockTaskRouting.resolveOwnerDefault).not.toHaveBeenCalled();
    expect(createdData()).toMatchObject({ assigneeUserId: "local-board" });
    expect(createdData().assigneeAgentId ?? null).toBeNull();
  });

  it("leaves a task without a project unassigned", async () => {
    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "No project" });

    expect(res.status).toBe(201);
    expect(mockTaskRouting.resolveOwnerDefault).not.toHaveBeenCalled();
    expect(createdData().assigneeAgentId ?? null).toBeNull();
  });

  it("leaves the task unassigned when the project has no runnable owner", async () => {
    mockTaskRouting.resolveOwnerDefault.mockResolvedValue({ kind: "none", reason: "owner_not_runnable" });

    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Owner paused", projectId: PROJECT_ID });

    expect(res.status).toBe(201);
    expect(createdData().assigneeAgentId ?? null).toBeNull();
    expect(createdData().status).toBe("backlog");
  });

  it("does not use the default to grant an assignment the caller could not make", async () => {
    mockDecide.mockImplementation(async (input: { action?: string }) =>
      input.action === "tasks:assign"
        ? { allowed: false, action: input.action, reason: "deny_missing_grant", explanation: "No grant." }
        : allow(input));

    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "No assign grant", projectId: PROJECT_ID });

    expect(res.status).toBe(201);
    expect(createdData().assigneeAgentId ?? null).toBeNull();
  });

  it("ignores a project owner from another company", async () => {
    mockProjectService.getById.mockResolvedValue({ ...project, companyId: "company-2" });

    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Cross company", projectId: PROJECT_ID });

    expect(res.status).toBe(404);
    expect(mockTaskRouting.resolveOwnerDefault).not.toHaveBeenCalled();
    expect(mockIssueService.create).not.toHaveBeenCalled();
  });

  it("defaults a sub-task without an assignee to the project owner", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: null }));

    const res = await request(createApp(boardActor()))
      .post(`/api/issues/${ISSUE_ID}/children`)
      .send({ title: "Child step", description: "Do it", projectId: PROJECT_ID });

    expect(res.status).toBe(201);
    const data = mockIssueService.createChild.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(data).toMatchObject({ assigneeAgentId: OWNER_AGENT_ID, status: "todo" });
    expect(activity("issue.child_created")?.details).toMatchObject({ assigneeDefaultedFrom: "project_owner" });
  });

  it("keeps a sub-task's explicit assignee", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: null }));

    const res = await request(createApp(boardActor()))
      .post(`/api/issues/${ISSUE_ID}/children`)
      .send({ title: "Child step", description: "Do it", projectId: PROJECT_ID, assigneeAgentId: IDLE_AGENT_ID });

    expect(res.status).toBe(201);
    expect(mockTaskRouting.resolveOwnerDefault).not.toHaveBeenCalled();
    expect(mockIssueService.createChild.mock.calls[0]?.[1]).toMatchObject({ assigneeAgentId: IDLE_AGENT_ID });
  });
});

describe("team delegation for agents", () => {
  it("rejects an agent creating a project task for another team's member", async () => {
    mockTaskRouting.assertTeamDelegationAllowed.mockRejectedValue(
      unprocessable("This agent is on another team.", { code: "team_delegation_requires_leader", teamLeaderAgentId: OWNER_AGENT_ID }),
    );

    const res = await request(createApp(agentActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Skip the lead", projectId: PROJECT_ID, assigneeAgentId: IDLE_AGENT_ID });

    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "team_delegation_requires_leader" });
    expect(mockTaskRouting.assertTeamDelegationAllowed).toHaveBeenCalledWith({
      project,
      actorAgentId: AGENT_ACTOR_ID,
      targetAgentId: IDLE_AGENT_ID,
    });
    expect(mockIssueService.create).not.toHaveBeenCalled();
  });

  it("checks an agent reassigning a project task", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockTaskRouting.assertTeamDelegationAllowed.mockRejectedValue(
      unprocessable("This agent is on another team.", { code: "team_delegation_requires_leader" }),
    );

    const res = await request(createApp(agentActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ assigneeAgentId: IDLE_AGENT_ID });

    expect(res.status).toBe(422);
    expect(mockTaskRouting.assertTeamDelegationAllowed).toHaveBeenCalledWith({
      project,
      actorAgentId: AGENT_ACTOR_ID,
      targetAgentId: IDLE_AGENT_ID,
      issue: expect.objectContaining({ id: ISSUE_ID }),
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not apply the rule to board users", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: null }));
    mockIssueService.update.mockResolvedValue(makeIssue({ assigneeAgentId: IDLE_AGENT_ID }));

    const res = await request(createApp(boardActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ assigneeAgentId: IDLE_AGENT_ID });

    expect(res.status).toBe(200);
    expect(mockTaskRouting.assertTeamDelegationAllowed).not.toHaveBeenCalled();
  });
});

describe("assignment challenge", () => {
  const resolution = {
    challengerAgentId: AGENT_ACTOR_ID,
    handlerAgentId: DELEGATOR_AGENT_ID,
    handlerUserId: null,
    handlerName: "Head of Growth",
    handlerSource: "delegator",
  };

  it("returns the task to the resolved handler with the reason on record", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress" }));
    mockTaskRouting.resolveAssignmentChallenge.mockResolvedValue(resolution);
    mockIssueService.update.mockResolvedValue(makeIssue({ assigneeAgentId: DELEGATOR_AGENT_ID, status: "todo" }));
    mockIssueService.addComment.mockImplementation(async (_issueId: string, body: string) => ({
      id: "comment-1",
      issueId: ISSUE_ID,
      companyId: "company-1",
      body,
      createdAt: new Date().toISOString(),
    }));

    const res = await request(createApp(agentActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ challengeAssignment: true, reassignReason: "Paid growth owns this channel, not organic." });

    expect(res.status).toBe(200);
    expect(mockTaskRouting.resolveAssignmentChallenge).toHaveBeenCalledWith(expect.objectContaining({
      challengerAgentId: AGENT_ACTOR_ID,
      project,
    }));
    const [, patch] = mockIssueService.update.mock.calls[0] as [string, Record<string, unknown>];
    expect(patch).toMatchObject({ assigneeAgentId: DELEGATOR_AGENT_ID, assigneeUserId: null, status: "todo" });
    expect(patch).not.toHaveProperty("challengeAssignment");
    expect(mockTaskRouting.assertTeamDelegationAllowed).not.toHaveBeenCalled();
    const updated = activity("issue.updated")?.details as Record<string, any>;
    expect(updated.reassignment).toMatchObject({
      kind: "challenge",
      fromAgentId: AGENT_ACTOR_ID,
      toAgentId: DELEGATOR_AGENT_ID,
      reason: "Paid growth owns this channel, not organic.",
    });
    const commentBody = String(mockIssueService.addComment.mock.calls[0]?.[1]);
    expect(commentBody).toContain("Assignment challenged");
    expect(commentBody).toContain("Head of Growth");
    expect(commentBody).toContain("Paid growth owns this channel, not organic.");
    expect(updated.assignmentChallenge).toEqual({
      challengerAgentId: AGENT_ACTOR_ID,
      handlerAgentId: DELEGATOR_AGENT_ID,
      handlerUserId: null,
      handlerSource: "delegator",
      mode: "direct",
    });
  });

  it("requires a reason", async () => {
    const res = await request(createApp(agentActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ challengeAssignment: true });

    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "assignment_challenge_reason_required" });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not let the challenger pick the target", async () => {
    const res = await request(createApp(agentActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ challengeAssignment: true, reassignReason: "Not mine", assigneeAgentId: IDLE_AGENT_ID });

    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "assignment_challenge_target_not_allowed" });
  });

  it("only lets the current assignee challenge", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: IDLE_AGENT_ID }));

    const res = await request(createApp(agentActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ challengeAssignment: true, reassignReason: "Not mine" });

    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({ code: "assignment_challenge_not_assignee" });
    expect(mockTaskRouting.resolveAssignmentChallenge).not.toHaveBeenCalled();
  });

  it("is agent-only", async () => {
    const res = await request(createApp(boardActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ challengeAssignment: true, reassignReason: "Not mine" });

    expect(res.status).toBe(403);
  });

  it("surfaces a repeated challenge instead of bouncing the task again", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue());
    const { conflict } = await import("../errors.js");
    mockTaskRouting.resolveAssignmentChallenge.mockRejectedValue(
      conflict("Already challenged", { code: "assignment_challenge_repeated" }),
    );

    const res = await request(createApp(agentActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ challengeAssignment: true, reassignReason: "Still not mine" });

    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({ code: "assignment_challenge_repeated" });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });
});

describe("accepted plan decompositions", () => {
  const PLAN_REVISION_ID = "99999999-9999-4999-8999-999999999999";

  beforeEach(() => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: AGENT_ACTOR_ID }));
    mockIssueService.decomposeAcceptedPlan.mockImplementation(async (_sourceId: string, data: {
      children: Array<Record<string, unknown>>;
    }) => {
      const created = data.children.map((child) => makeIssue({
        id: String(child.id),
        parentId: ISSUE_ID,
        title: String(child.title),
        status: String(child.status),
        assigneeAgentId: (child.assigneeAgentId as string | null | undefined) ?? null,
      }));
      return {
        decomposition: { id: "decomposition-1", status: "completed" },
        childIssueIds: created.map((issue) => issue.id),
        newlyCreatedIssues: created,
      };
    });
  });

  function decomposedChildren() {
    return mockIssueService.decomposeAcceptedPlan.mock.calls[0]?.[1]?.children as Array<Record<string, unknown>>;
  }

  it("gives children without an assignee to the project owner and keeps explicit choices", async () => {
    const res = await request(createApp(agentActor()))
      .post(`/api/issues/${ISSUE_ID}/accepted-plan-decompositions`)
      .send({
        acceptedPlanRevisionId: PLAN_REVISION_ID,
        children: [
          { title: "Owner picks this up" },
          { title: "Explicitly parked", assigneeAgentId: null },
          { title: "Mine", assigneeAgentId: AGENT_ACTOR_ID },
          { title: "Owner, saved for later", status: "backlog" },
        ],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const children = decomposedChildren();
    expect(children[0]).toMatchObject({ assigneeAgentId: OWNER_AGENT_ID, status: "todo" });
    expect(children[1]).toMatchObject({ assigneeAgentId: null, status: "backlog" });
    expect(children[2]).toMatchObject({ assigneeAgentId: AGENT_ACTOR_ID, status: "todo" });
    expect(children[3]).toMatchObject({ assigneeAgentId: OWNER_AGENT_ID, status: "backlog" });
    const childActivity = mockLogActivity.mock.calls
      .map((call) => call[1] as { action: string; entityId: string; details: Record<string, unknown> })
      .filter((entry) => entry.action === "issue.child_created");
    expect(childActivity.find((entry) => entry.entityId === children[0]!.id)?.details)
      .toMatchObject({ assigneeDefaultedFrom: "project_owner" });
    expect(childActivity.find((entry) => entry.entityId === children[2]!.id)?.details)
      .not.toHaveProperty("assigneeDefaultedFrom");
  });

  it("applies the team rule to explicit agent assignees", async () => {
    mockTaskRouting.assertTeamDelegationAllowed.mockRejectedValue(
      unprocessable("This agent is on another team.", { code: "team_delegation_requires_leader" }),
    );

    const res = await request(createApp(agentActor()))
      .post(`/api/issues/${ISSUE_ID}/accepted-plan-decompositions`)
      .send({ acceptedPlanRevisionId: PLAN_REVISION_ID, children: [{ title: "Skip", assigneeAgentId: IDLE_AGENT_ID }] });

    expect(res.status).toBe(422);
    expect(mockIssueService.decomposeAcceptedPlan).not.toHaveBeenCalled();
  });
});

describe("assigneeFallback", () => {
  it("gives the task to the calling agent when the project has no usable owner", async () => {
    mockTaskRouting.resolveOwnerDefault.mockResolvedValue({ kind: "none", reason: "no_owner" });

    const res = await request(createApp(agentActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Handoff", projectId: PROJECT_ID, assigneeFallback: "actor" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(createdData()).toMatchObject({ assigneeAgentId: AGENT_ACTOR_ID, status: "todo" });
    expect(createdData()).not.toHaveProperty("assigneeFallback");
  });

  it("still prefers the project owner", async () => {
    const res = await request(createApp(agentActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Handoff", projectId: PROJECT_ID, assigneeFallback: "actor" });

    expect(res.status).toBe(201);
    expect(createdData()).toMatchObject({ assigneeAgentId: OWNER_AGENT_ID, status: "todo" });
  });

  it("is ignored for board users", async () => {
    mockTaskRouting.resolveOwnerDefault.mockResolvedValue({ kind: "none", reason: "no_owner" });

    const res = await request(createApp(boardActor()))
      .post("/api/companies/company-1/issues")
      .send({ title: "Handoff", projectId: PROJECT_ID, assigneeFallback: "actor" });

    expect(res.status).toBe(201);
    expect(createdData()).toMatchObject({ status: "backlog" });
    expect(createdData().assigneeAgentId ?? null).toBeNull();
  });
});
