import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockOkrProgress = vi.hoisted(() => ({ report: vi.fn() }));
const readCondition = vi.hoisted(() => ({ policy: "issue-read" }));
const mockIssueReadSqlCondition = vi.hoisted(() => vi.fn(async () => readCondition));

vi.mock("../services/okr-progress.js", () => ({
  okrProgressService: () => mockOkrProgress,
}));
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

describe("GET /companies/:companyId/dashboard/okr-progress", () => {
  beforeEach(() => {
    mockOkrProgress.report.mockReset();
    mockIssueReadSqlCondition.mockClear();
    mockOkrProgress.report.mockResolvedValue({ objectives: [] });
  });

  it("returns the report for a member, looking source documents up through the issue read condition", async () => {
    const app = await createApp(boardActor);
    const res = await request(app).get("/api/companies/company-1/dashboard/okr-progress");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ objectives: [] });
    expect(mockOkrProgress.report).toHaveBeenCalledWith("company-1", { readCondition });
  });

  it("rejects a caller from another company before touching the data", async () => {
    const app = await createApp(boardActor);
    const res = await request(app).get("/api/companies/company-2/dashboard/okr-progress");
    expect(res.status).toBe(403);
    expect(mockOkrProgress.report).not.toHaveBeenCalled();
  });

  it("rejects an agent of another company", async () => {
    const app = await createApp({ type: "agent", companyId: "company-2", agentId: "agent-1" });
    const res = await request(app).get("/api/companies/company-1/dashboard/okr-progress");
    expect(res.status).toBe(403);
    expect(mockOkrProgress.report).not.toHaveBeenCalled();
  });
});
