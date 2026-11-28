import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  assignTeamLines,
  summarizeTeamUtilization,
  teamUtilizationService,
  teamUtilizationWindowStart,
  type TeamUtilizationAgent,
} from "../services/team-utilization.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const OLD = new Date("2026-11-01T00:00:00.000Z");

function agent(id: string, reportsTo: string | null, createdAt = OLD): TeamUtilizationAgent {
  return { id, name: id.toUpperCase(), reportsTo, createdAt };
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

describe("assignTeamLines", () => {
  it("groups by the head under the top and folds solo direct reports into the top's line", () => {
    const roster = [
      agent("ceo", null),
      agent("cao", "ceo"),
      agent("dev", "cao"),
      agent("coo", "ceo"),
      agent("growth", "coo"),
      agent("buyer", "growth"),
      agent("secretary", "ceo"),
    ];
    const lines = assignTeamLines(roster);
    expect(Object.fromEntries(lines)).toEqual({
      ceo: "ceo",
      cao: "cao",
      dev: "cao",
      coo: "coo",
      growth: "coo",
      buyer: "coo",
      secretary: "ceo",
    });
  });

  it("survives a reporting cycle", () => {
    const lines = assignTeamLines([agent("a", "b"), agent("b", "a")]);
    expect(lines.size).toBe(2);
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
      stuck: [{ id: "i1", identifier: "PEN-170", title: "x", blockedHours: 42 }],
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
    });
    expect(report.days.map((day) => day.rosterAgents)).toEqual([1, 2]);
    expect(report.lines).toEqual([
      { headAgentId: "a0", headName: "A0", activeAgents: 2, rosterAgents: 2, ratePercent: 100 },
    ]);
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
    expect(report.lines.map((line) => [line.headName, line.activeAgents, line.rosterAgents])).toEqual([
      ["CAO", 2, 2],
      ["CEO", 0, 1],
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
