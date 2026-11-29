import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, goals, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  assignGoalTeams,
  summarizeTeamUtilization,
  teamUtilizationService,
  teamUtilizationWindowStart,
  type TeamUtilizationAgent,
} from "../services/team-utilization.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const OLD = new Date("2026-11-01T00:00:00.000Z");

function agent(id: string, reportsTo: string | null, createdAt = OLD, title: string | null = null): TeamUtilizationAgent {
  return { id, name: id.toUpperCase(), title, reportsTo, createdAt };
}

function stuckIssue(identifier: string, assigneeAgentId: string | null) {
  return { id: `i-${identifier}`, identifier, title: "x", blockedHours: 42, assigneeAgentId };
}

describe("teamUtilizationWindowStart", () => {
  it("cuts days at 02:00 UTC", () => {
    expect(teamUtilizationWindowStart(new Date("2026-11-28T17:00:00.000Z")).toISOString())
      .toBe("2026-11-28T02:00:00.000Z");
    expect(teamUtilizationWindowStart(new Date("2026-11-28T01:59:59.000Z")).toISOString())
      .toBe("2026-11-27T02:00:00.000Z");
    expect(teamUtilizationWindowStart(new Date("2026-11-28T02:00:00.000Z")).toISOString())
      .toBe("2026-11-28T02:00:00.000Z");
  });
});

describe("assignGoalTeams", () => {
  it("puts each agent on the nearest goal owner's team and splits the rest into staff and mirrors", () => {
    const roster = [
      agent("ceo", null),
      agent("cao", "ceo"),
      agent("dev", "cao"),
      agent("hopg", "ceo"),
      agent("buyer", "hopg"),
      // Owner under another owner's team: the nearest owner wins.
      agent("lead", "dev"),
      agent("worker", "lead"),
      agent("secretary", "ceo"),
      agent("mirror", "ceo", OLD, "Kai 的镜像"),
      agent("mirror-helper", "mirror"),
      // A mirror inside a goal team stays on the team.
      agent("dev-mirror", "cao", OLD, "Dev 的镜像"),
    ];
    const { ownerOf, unassignedOf } = assignGoalTeams(roster, new Set(["cao", "hopg", "lead"]));
    expect(Object.fromEntries(ownerOf)).toEqual({
      cao: "cao",
      dev: "cao",
      "dev-mirror": "cao",
      hopg: "hopg",
      buyer: "hopg",
      lead: "lead",
      worker: "lead",
    });
    expect(Object.fromEntries(unassignedOf)).toEqual({
      ceo: "staff",
      secretary: "staff",
      mirror: "mirror",
      "mirror-helper": "mirror",
    });
  });

  it("survives a reporting cycle", () => {
    const { ownerOf, unassignedOf } = assignGoalTeams([agent("a", "b"), agent("b", "a")], new Set());
    expect(ownerOf.size + unassignedOf.size).toBe(2);
  });
});

describe("summarizeTeamUtilization", () => {
  const now = new Date("2026-11-28T17:00:00.000Z");
  const roster = Array.from({ length: 10 }, (_, i) => agent(`a${i}`, i === 0 ? null : "a0"));

  it("passes when A >= 30% and nothing is stuck", () => {
    const active = new Set(["a0", "a1", "a2"]);
    const report = summarizeTeamUtilization({
      now,
      agents: roster,
      activeAgentIdsByDay: [new Set(["a1"]), active],
      openWorkAgentIds: new Set(["a1", "a2", "ghost"]),
      stuck: [],
      goals: [],
    });
    expect(report.pass).toBe(true);
    expect(report.today).toMatchObject({
      date: "2026-11-28",
      partial: true,
      activeAgents: 3,
      rosterAgents: 10,
      ratePercent: 30,
      activeRatePass: true,
    });
    expect(report.days[0]).toMatchObject({ date: "2026-11-27", partial: false, ratePercent: 10, activeRatePass: false });
    // Assignees that are not on the roster (terminated agents) don't count.
    expect(report.agentsWithOpenWork).toBe(2);
    expect(report.gaps).toEqual([]);
  });

  it("names both gaps when A is short and a ticket is stuck", () => {
    const report = summarizeTeamUtilization({
      now,
      agents: roster,
      activeAgentIdsByDay: [new Set(["a1"])],
      openWorkAgentIds: new Set(),
      stuck: [stuckIssue("PEN-170", null)],
      goals: [],
    });
    expect(report.pass).toBe(false);
    expect(report.gaps).toEqual(["A 差 2 个 agent", "B 有 1 张卡死单"]);
  });

  it("measures each day against the roster as of that day's end", () => {
    const late = agent("late", "a0", new Date("2026-11-28T10:00:00.000Z"));
    const report = summarizeTeamUtilization({
      now,
      agents: [agent("a0", null), late],
      activeAgentIdsByDay: [new Set(["a0"]), new Set(["a0", "late"])],
      openWorkAgentIds: new Set(),
      stuck: [],
      goals: [{ id: "g1", title: "O1", ownerAgentId: "a0" }],
    });
    expect(report.days.map((day) => day.rosterAgents)).toEqual([1, 2]);
    expect(report.goalTeams[0]!.days.map((day) => day.rosterAgents)).toEqual([1, 2]);
  });

  it("judges each goal team on its own A and its own stuck tickets", () => {
    // ceo -> cao (O2) -> dev1..dev3 ; ceo -> hopg (O1) -> buyer1..buyer3 ; ceo, secretary, mirror unassigned
    const team = [
      agent("ceo", null),
      agent("cao", "ceo"),
      ...[1, 2, 3].map((i) => agent(`dev${i}`, "cao")),
      agent("hopg", "ceo"),
      ...[1, 2, 3].map((i) => agent(`buyer${i}`, "hopg")),
      agent("secretary", "ceo"),
      agent("mirror", "ceo", OLD, "Kai 的镜像"),
    ];
    const report = summarizeTeamUtilization({
      now,
      agents: team,
      activeAgentIdsByDay: [new Set(["cao", "dev1", "buyer1", "secretary"])],
      openWorkAgentIds: new Set(),
      stuck: [stuckIssue("PEN-1", "buyer2"), stuckIssue("PEN-2", "ceo")],
      goals: [
        { id: "o2", title: "26Q4 O2 · 平台", ownerAgentId: "cao" },
        { id: "o1", title: "26Q4 O1 · 买量", ownerAgentId: "hopg" },
      ],
    });
    expect(report.goalTeams.map((goal) => [
      goal.goalTitle, goal.ownerName, goal.days[0]!.activeAgents, goal.days[0]!.rosterAgents, goal.pass, goal.gaps,
      goal.stuck.map((issue) => issue.identifier),
    ])).toEqual([
      ["26Q4 O1 · 买量", "HOPG", 1, 4, false, ["A 差 1 个 agent", "B 有 1 张卡死单"], ["PEN-1"]],
      ["26Q4 O2 · 平台", "CAO", 2, 4, true, [], []],
    ]);
    expect(report.unassigned).toEqual([
      { key: "staff", label: "管理 / 幕僚", activeAgents: 1, rosterAgents: 2 },
      { key: "mirror", label: "同事镜像", activeAgents: 0, rosterAgents: 1 },
    ]);
    expect(report.stuckOutsideGoals.map((issue) => issue.identifier)).toEqual(["PEN-2"]);
    // The company-wide row still counts everyone and every stuck ticket.
    expect(report.today).toMatchObject({ activeAgents: 4, rosterAgents: 11 });
    expect(report.gaps).toEqual(["B 有 2 张卡死单"]);
  });
});

describeEmbeddedPostgres("team utilization service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-team-utilization-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("counts active agents per 02:00 window and finds only the truly stuck tickets", async () => {
    const now = new Date("2026-11-28T17:00:00.000Z");
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Penguins", issuePrefix: "PEN" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    const [ceo, cao, dev, gone, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const base = { role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {}, createdAt: OLD };
    await db.insert(agents).values([
      { ...base, id: ceo, companyId, name: "CEO" },
      { ...base, id: cao, companyId, name: "CAO", reportsTo: ceo },
      { ...base, id: dev, companyId, name: "Dev", reportsTo: cao },
      { ...base, id: gone, companyId, name: "Gone", reportsTo: cao, status: "terminated" },
      { ...base, id: other, companyId: otherCompanyId, name: "Other" },
    ]);
    const run = (agentId: string, at: string, company = companyId) => ({
      id: randomUUID(), companyId: company, agentId, invocationSource: "assignment", status: "succeeded",
      createdAt: new Date(at),
    });
    const o2 = randomUUID();
    await db.insert(goals).values([
      { id: o2, companyId, title: "26Q4 O2", level: "company", ownerAgentId: cao },
      // Only top-level goals with an owner form a team.
      { companyId, title: "KR1", parentId: o2, ownerAgentId: dev },
      { companyId, title: "No owner", level: "company" },
      { companyId: otherCompanyId, title: "Other O1", level: "company", ownerAgentId: other },
    ]);
    await db.insert(heartbeatRuns).values([
      // 11-27 window: only the 01:59 run on 11-28 belongs to it.
      run(dev, "2026-11-28T01:59:00.000Z"),
      // 11-28 window (today).
      run(dev, "2026-11-28T02:00:00.000Z"),
      run(dev, "2026-11-28T03:00:00.000Z"),
      run(cao, "2026-11-28T09:00:00.000Z"),
      run(gone, "2026-11-28T09:00:00.000Z"),
      run(other, "2026-11-28T09:00:00.000Z", otherCompanyId),
    ]);

    let n = 0;
    const issue = (fields: Record<string, unknown>) => {
      n += 1;
      return {
        id: randomUUID(), companyId, title: `Issue ${n}`, priority: "medium", issueNumber: n, identifier: `PEN-${n}`,
        status: "blocked", ...fields,
      };
    };
    const blockedLongAgo = { blockedTransitionAt: hoursAgo(48), updatedAt: hoursAgo(48) };
    const stuckNoBlocker = issue({ ...blockedLongAgo, assigneeAgentId: dev });
    const tooFresh = issue({ blockedTransitionAt: hoursAgo(12), updatedAt: hoursAgo(12) });
    const touched = issue({ blockedTransitionAt: hoursAgo(48), updatedAt: hoursAgo(5) });
    const withOwner = issue({
      ...blockedLongAgo,
      unblockDescriptor: { owner: { agentId: cao }, action: "decide" },
    });
    const waitingOnLive = issue(blockedLongAgo);
    const liveUpstream = issue({ status: "in_review", updatedAt: hoursAgo(2), assigneeAgentId: cao });
    const waitingOnSlow = issue(blockedLongAgo);
    const slowUpstream = issue({ status: "in_progress", updatedAt: hoursAgo(30) });
    const waitingOnCancelled = issue(blockedLongAgo);
    const cancelledUpstream = issue({ status: "cancelled", updatedAt: hoursAgo(30) });
    const waitingOnDone = issue(blockedLongAgo);
    const doneUpstream = issue({ status: "done", updatedAt: hoursAgo(1) });
    const parentOfLiveChild = issue(blockedLongAgo);
    const liveChild = issue({ status: "todo", updatedAt: hoursAgo(1), parentId: parentOfLiveChild.id });
    const otherCompanyStuck = { ...issue(blockedLongAgo), companyId: otherCompanyId, identifier: "OTH-1" };
    await db.insert(issues).values([
      stuckNoBlocker, tooFresh, touched, withOwner, waitingOnLive, liveUpstream, waitingOnSlow, slowUpstream,
      waitingOnCancelled, cancelledUpstream,
      waitingOnDone, doneUpstream, parentOfLiveChild, otherCompanyStuck,
    ] as any);
    await db.insert(issues).values(liveChild as any);
    const blocks = (blocker: { id: string }, blocked: { id: string }) => ({
      id: randomUUID(), companyId, issueId: blocker.id, relatedIssueId: blocked.id, type: "blocks" as const,
    });
    await db.insert(issueRelations).values([
      blocks(liveUpstream, waitingOnLive),
      blocks(slowUpstream, waitingOnSlow),
      blocks(cancelledUpstream, waitingOnCancelled),
      blocks(doneUpstream, waitingOnDone),
    ]);

    const report = await teamUtilizationService(db).report(companyId, { readCondition: sql<boolean>`true`, now });

    expect(report.days).toHaveLength(7);
    expect(report.today).toMatchObject({ date: "2026-11-28", activeAgents: 2, rosterAgents: 3, partial: true });
    expect(report.days[5]).toMatchObject({ date: "2026-11-27", activeAgents: 1, rosterAgents: 3 });
    expect(report.rosterAgents).toBe(3);
    expect(report.agentsWithOpenWork).toBe(2);
    expect(report.stuck.map((row) => row.identifier).sort()).toEqual(
      // An open dependency, however slow, is "waiting"; finished ones don't hold it.
      [stuckNoBlocker, waitingOnCancelled, waitingOnDone].map((row) => row.identifier).sort(),
    );
    expect(report.stuck.every((row) => row.blockedHours === 48)).toBe(true);
    expect(report.goalTeams.map((goal) => [goal.goalTitle, goal.days.at(-1)!.activeAgents, goal.days.at(-1)!.rosterAgents]))
      .toEqual([["26Q4 O2", 2, 2]]);
    expect(report.goalTeams[0]!.stuck.map((row) => row.identifier)).toEqual([stuckNoBlocker.identifier]);
    expect(report.unassigned).toEqual([
      { key: "staff", label: "管理 / 幕僚", activeAgents: 0, rosterAgents: 1 },
      { key: "mirror", label: "同事镜像", activeAgents: 0, rosterAgents: 0 },
    ]);
    expect(report.pass).toBe(false);
  });

  it("drops stuck tickets the caller can't read", async () => {
    const now = new Date("2026-11-28T17:00:00.000Z");
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Penguins", issuePrefix: "PEN" });
    await db.insert(issues).values({
      id: randomUUID(), companyId, title: "Hidden", priority: "medium", issueNumber: 1, identifier: "PEN-1",
      status: "blocked", blockedTransitionAt: new Date("2026-11-26T00:00:00.000Z"),
      updatedAt: new Date("2026-11-26T00:00:00.000Z"),
    });
    const report = await teamUtilizationService(db).report(companyId, { readCondition: sql<boolean>`false`, now });
    expect(report.stuck).toEqual([]);
  });
});
