import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildClaudeWeekQuotaAlertIssue,
  CLAUDE_WEEK_QUOTA_READER_UNAVAILABLE,
  claudeWeekQuotaAlertService,
  describeQuotaFetchError,
  loadClaudeQuotaReader,
  readClaudeWeekQuotaAlertConfig,
  runClaudeWeekQuotaCheck,
  weekWindowKey,
  type ClaudeWeekQuotaAlertDeps,
  type ClaudeWeekQuotaAlertIssue,
  type ClaudeWeekQuotaAlertTier,
} from "../services/claude-week-quota-alert.js";

const TOKEN = "sk-ant-oat01-SECRET-TOKEN-VALUE";
const RESETS = "2026-12-12T03:00:00.412345+00:00";

function harness(usage: () => Promise<unknown> | unknown, token: string | null = TOKEN) {
  const created: ClaudeWeekQuotaAlertIssue[] = [];
  const alerted = new Map<string, ClaudeWeekQuotaAlertTier[]>();
  const tokensSeen: string[] = [];
  const deps: ClaudeWeekQuotaAlertDeps = {
    readToken: async () => token,
    fetchUsage: async (t) => {
      tokensSeen.push(t);
      return (await usage()) as Awaited<ReturnType<ClaudeWeekQuotaAlertDeps["fetchUsage"]>>;
    },
    alertedTiers: async (key) => alerted.get(key) ?? [],
    createAlert: async (alert) => {
      created.push(alert);
      const [key, tier] = alert.originId.split(/:(?=\d+$)/);
      alerted.set(key, [...(alerted.get(key) ?? []), Number(tier) as ClaudeWeekQuotaAlertTier]);
      return { id: `issue-${created.length}` };
    },
  };
  return { deps, created, tokensSeen };
}

const week = (utilization: number, resets_at: string = RESETS) => ({ seven_day: { utilization, resets_at } });

describe("claude week quota alert (PEN-1259)", () => {
  it("is off unless company and recipient are configured", () => {
    expect(readClaudeWeekQuotaAlertConfig({})).toBeNull();
    expect(readClaudeWeekQuotaAlertConfig({ PAPERCLIP_CLAUDE_WEEK_QUOTA_ALERT_COMPANY_ID: "c" })).toBeNull();
    expect(readClaudeWeekQuotaAlertConfig({
      PAPERCLIP_CLAUDE_WEEK_QUOTA_ALERT_COMPANY_ID: "c",
      PAPERCLIP_CLAUDE_WEEK_QUOTA_ALERT_USER_ID: "u",
    })).toEqual({ companyId: "c", userId: "u", projectId: null });
  });

  it("stays quiet below 80% and treats early-week 0.9 as 0.9%, not 90%", async () => {
    for (const value of [0.9, 2, 79.9]) {
      const h = harness(() => week(value));
      expect((await runClaudeWeekQuotaCheck(h.deps)).status).toBe("below_threshold");
      expect(h.created).toHaveLength(0);
    }
  });

  it("alerts once at 80%, once more at 95%, and not again in the same window", async () => {
    let value = 80;
    const h = harness(() => week(value));
    expect(await runClaudeWeekQuotaCheck(h.deps)).toMatchObject({ status: "alerted", tier: 80 });
    value = 88;
    expect(await runClaudeWeekQuotaCheck(h.deps)).toMatchObject({ status: "already_alerted", tier: 80 });
    value = 95;
    expect(await runClaudeWeekQuotaCheck(h.deps)).toMatchObject({ status: "alerted", tier: 95 });
    value = 99;
    expect(await runClaudeWeekQuotaCheck(h.deps)).toMatchObject({ status: "already_alerted", tier: 95 });
    expect(h.created.map((c) => c.tier)).toEqual([80, 95]);
  });

  it("sends a single 95% alert when usage jumps past both lines", async () => {
    let value = 97;
    const h = harness(() => week(value));
    expect(await runClaudeWeekQuotaCheck(h.deps)).toMatchObject({ status: "alerted", tier: 95 });
    value = 98;
    expect((await runClaudeWeekQuotaCheck(h.deps)).status).toBe("already_alerted");
    expect(h.created.map((c) => c.tier)).toEqual([95]);
  });

  it("starts over when resets_at moves to the next week, ignoring sub-second drift", async () => {
    let resets = RESETS;
    const h = harness(() => week(85, resets));
    await runClaudeWeekQuotaCheck(h.deps);
    resets = "2026-12-12T03:00:00.987+00:00";
    expect((await runClaudeWeekQuotaCheck(h.deps)).status).toBe("already_alerted");
    resets = "2026-12-19T03:00:00.1+00:00";
    expect(await runClaudeWeekQuotaCheck(h.deps)).toMatchObject({ status: "alerted", tier: 80 });
    expect(h.created.map((c) => c.originId)).toEqual([
      "2026-12-12T03:00:00.000Z:80",
      "2026-12-19T03:00:00.000Z:80",
    ]);
  });

  it("reports unavailable, never alerts, when the quota cannot be read", async () => {
    const cases: Array<[ReturnType<typeof harness>, string]> = [
      [harness(() => week(99), null), "no unexpired host login"],
      [harness(() => { throw new Error("anthropic usage api returned 401"); }), "http 401"],
      [harness(() => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }), "timeout"],
      [harness(() => { throw new TypeError(`fetch failed for Bearer ${TOKEN}`); }), "request failed"],
      [harness(() => ({ five_hour: { utilization: 99 } })), "seven_day missing"],
      [harness(() => week(99, "not a date")), "resets_at unparseable"],
    ];
    for (const [h, reason] of cases) {
      expect(await runClaudeWeekQuotaCheck(h.deps)).toEqual({ status: "unavailable", reason });
      expect(h.created).toHaveLength(0);
    }
    const throwingToken = harness(() => week(99));
    throwingToken.deps.readToken = async () => { throw new Error(`bad file ${TOKEN}`); };
    expect(await runClaudeWeekQuotaCheck(throwingToken.deps)).toEqual({ status: "unavailable", reason: "credential unreadable" });
  });

  // PEN-1789: the adapter is loaded per check, not at module load, so a tree
  // whose node_modules resolve this package to an older copy costs one warn
  // line instead of the server's boot (that is what rolled back
  // pc-2026.12.11-17). Either shape counts as unresolvable: the import throws,
  // or it resolves to a module without the export.
  it("treats an unresolvable or outdated quota reader as unavailable, not a crash", async () => {
    await expect(loadClaudeQuotaReader(async () => {
      throw new SyntaxError("does not provide an export named 'fetchClaudeUsage'");
    })).resolves.toBeNull();
    await expect(loadClaudeQuotaReader(async () => ({ readClaudeToken: async () => TOKEN }))).resolves.toBeNull();
    await expect(loadClaudeQuotaReader(async () => ({
      readClaudeToken: async () => TOKEN,
      fetchClaudeUsage: async () => week(99),
    }))).resolves.toMatchObject({ readClaudeToken: expect.any(Function), fetchClaudeUsage: expect.any(Function) });

    // The service reports it like any other read failure: no alert, no throw.
    const db = { select: () => { throw new Error("must not reach the database"); } } as never;
    const svc = claudeWeekQuotaAlertService(db, { companyId: "c", userId: "u", projectId: null }, async () => null);
    expect(await svc.tick()).toEqual({ status: "unavailable", reason: CLAUDE_WEEK_QUOTA_READER_UNAVAILABLE });
  });

  // The boot path must not reach the adapter: nothing above the service's
  // factory may import it, or a stale copy takes the process down again.
  it("has no module-level import of the adapter package", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, "../services/claude-week-quota-alert.ts"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).not.toMatch(/from\s*"@paperclipai\/adapter-claude-local/);
    expect(code).toMatch(/=>\s*import\("@paperclipai\/adapter-claude-local\/server"\)/);
  });

  // r2 gate 1: the token stays in memory. Results, errors and the alert carry
  // no token, only HTTP status codes or fixed reasons.
  it("never puts the token into results, error reasons or the alert", async () => {
    const outputs: unknown[] = [];
    const ok = harness(() => week(96));
    outputs.push(await runClaudeWeekQuotaCheck(ok.deps), ok.created);
    expect(ok.tokensSeen).toEqual([TOKEN]);
    const failing = harness(() => { throw new Error(`anthropic usage api returned 403 ${TOKEN}`); });
    outputs.push(await runClaudeWeekQuotaCheck(failing.deps));
    expect(JSON.stringify(outputs)).not.toContain(TOKEN);
    expect(describeQuotaFetchError(new Error(`x ${TOKEN}`))).toBe("request failed");
  });

  // r2 gate 3: the alert holds only the percentage and the reset time.
  it("builds an alert with only percentage and reset time", () => {
    const alert = buildClaudeWeekQuotaAlertIssue(95.4, 95, weekWindowKey(RESETS)!);
    expect(alert.title).toBe("Claude 周额度已用 95%（过 95% 线），考虑换号");
    expect(alert.description).toContain("2026-12-12 03:00 UTC（北京时间 2026-12-12 11:00）");
    expect(alert.priority).toBe("critical");
    const text = `${alert.title}\n${alert.description}`;
    expect(text).not.toMatch(/@|loverszhaokai|kingfisher|email|accountUuid|organization|sk-ant/i);
  });

  // r2 gate 2: read-only. The service only calls readClaudeToken() and the
  // usage GET; it has no refresh call and never writes the credentials file.
  it("has no credential refresh or file write path", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, "../services/claude-week-quota-alert.ts"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).not.toMatch(/writeFile|appendFile|createWriteStream|refresh_token|refreshToken|oauth\/token|credentials\.json/);
    expect(code).not.toMatch(/logger\.\w+\([^)]*token/i);
  });
});
