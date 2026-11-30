import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockReleaseTrain = vi.hoisted(() => ({ report: vi.fn(), issueStatus: vi.fn() }));
const readCondition = vi.hoisted(() => ({ policy: "issue-read" }));
const mockIssueReadSqlCondition = vi.hoisted(() => vi.fn(async () => readCondition));

vi.mock("../services/release-train.js", () => ({
  releaseTrainService: () => mockReleaseTrain,
}));
vi.mock("../services/okr-progress.js", () => ({ okrProgressService: () => ({ report: vi.fn() }) }));
vi.mock("../services/team-utilization.js", () => ({ teamUtilizationService: () => ({ report: vi.fn() }) }));
vi.mock("../services/dashboard.js", () => ({ dashboardService: () => ({ summary: vi.fn() }) }));
vi.mock("../services/recovery-observability.js", () => ({
  DEFAULT_RECOVERY_RATE_THRESHOLD_PERCENT: 2,
  MAX_WINDOW_WEEKS: 104,
  recoveryObservabilityService: () => ({ report: vi.fn() }),
}));
vi.mock("../services/accepted-signals.js", () => ({ acceptedSignalsService: () => ({}) }));
vi.mock("../services/authorization.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/authorization.js")>()),
  issueReadSqlCondition: mockIssueReadSqlCondition,
}));

async function createApp(actor: Record<string, unknown>) {
  const [{ errorHandler }, { dashboardRoutes }] = await Promise.all([
    import("../middleware/index.js"),
    import("../routes/dashboard.js"),
  ]);
  const app = express();
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", dashboardRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const boardActor = {
  type: "board",
  userId: "user-1",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
};

describe("GET /companies/:companyId/dashboard/release-train", () => {
  beforeEach(() => {
    mockReleaseTrain.report.mockReset();
    mockIssueReadSqlCondition.mockClear();
    mockReleaseTrain.report.mockResolvedValue({ available: true, tickets: [] });
  });

  it("returns the report for a member, resolving tickets through the issue read condition", async () => {
    const app = await createApp(boardActor);
    const res = await request(app).get("/api/companies/company-1/dashboard/release-train");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true, tickets: [] });
    expect(mockReleaseTrain.report).toHaveBeenCalledWith("company-1", { readCondition });
  });

  it("rejects a caller from another company before touching the data", async () => {
    const app = await createApp(boardActor);
    const res = await request(app).get("/api/companies/company-2/dashboard/release-train");
    expect(res.status).toBe(403);
    expect(mockReleaseTrain.report).not.toHaveBeenCalled();
  });

  it("rejects an agent of another company", async () => {
    const app = await createApp({ type: "agent", companyId: "company-2", agentId: "agent-1" });
    const res = await request(app).get("/api/companies/company-1/dashboard/release-train");
    expect(res.status).toBe(403);
    expect(mockReleaseTrain.report).not.toHaveBeenCalled();
  });
});

describe("GET /companies/:companyId/dashboard/release-train/issues/:identifier", () => {
  beforeEach(() => {
    mockReleaseTrain.issueStatus.mockReset();
    mockIssueReadSqlCondition.mockClear();
    mockReleaseTrain.issueStatus.mockResolvedValue({ available: true, state: "none" });
  });

  it("returns the ticket's line through the same company gate and issue read condition", async () => {
    const app = await createApp(boardActor);
    const res = await request(app).get("/api/companies/company-1/dashboard/release-train/issues/pen-475");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true, state: "none" });
    expect(mockReleaseTrain.issueStatus).toHaveBeenCalledWith("company-1", "PEN-475", { readCondition });
  });

  it("rejects another company before touching the data", async () => {
    const board = await request(await createApp(boardActor)).get("/api/companies/company-2/dashboard/release-train/issues/PEN-1");
    expect(board.status).toBe(403);
    const agent = await request(await createApp({ type: "agent", companyId: "company-2", agentId: "agent-1" }))
      .get("/api/companies/company-1/dashboard/release-train/issues/PEN-1");
    expect(agent.status).toBe(403);
    expect(mockReleaseTrain.issueStatus).not.toHaveBeenCalled();
  });
});
