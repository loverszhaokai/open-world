import { spawn, type ChildProcess } from "node:child_process";
import fsSync from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetProcessGroupScanCacheForTests,
  isProcessGroupAlive,
  PROCESS_GROUP_SCAN_TTL_MS,
} from "./local-service-supervisor.js";

const linuxOnly = process.platform === "linux" ? describe : describe.skip;

function spawnGroup(command: string): ChildProcess {
  // detached => setsid: the child leads a fresh session and process group (pgid == pid).
  return spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
}

function waitForExit(child: ChildProcess) {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function killGroup(processGroupId: number) {
  try { process.kill(-processGroupId, "SIGKILL"); } catch { /* already gone */ }
}

linuxOnly("isProcessGroupAlive (PEN-2004 fast path and shared scan)", () => {
  const groups: number[] = [];
  beforeEach(() => { __resetProcessGroupScanCacheForTests(); });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const pgid of groups.splice(0)) killGroup(pgid);
  });

  it("answers for a live leader without walking /proc", async () => {
    const child = spawnGroup("exec sleep 30");
    groups.push(child.pid!);
    const walk = vi.spyOn(fsSync, "readdirSync");
    expect(isProcessGroupAlive(child.pid!)).toBe(true);
    expect(walk).not.toHaveBeenCalled();
    killGroup(child.pid!);
    await waitForExit(child);
  });

  it("is false once every member has exited", async () => {
    const child = spawnGroup("exec sleep 30");
    groups.push(child.pid!);
    expect(isProcessGroupAlive(child.pid!)).toBe(true);
    killGroup(child.pid!);
    await waitForExit(child);
    await waitUntil(() => !isProcessGroupAlive(child.pid!));
    expect(isProcessGroupAlive(child.pid!)).toBe(false);
  });

  it("falls back to one shared /proc walk when the leader is gone but a member survives", async () => {
    // sh leads the group and spawns sleep into it; killing only sh orphans sleep inside the group.
    const leader = spawnGroup("sleep 30 & wait");
    const pgid = leader.pid!;
    groups.push(pgid);
    await waitUntil(() => {
      try { return fsSync.readdirSync("/proc").some((pid) => /^\d+$/.test(pid) && pid !== String(pgid) && readPgid(Number(pid)) === pgid); }
      catch { return false; }
    });
    process.kill(pgid, "SIGKILL");
    await waitForExit(leader);
    await waitUntil(() => { try { fsSync.readFileSync(`/proc/${pgid}/stat`); return false; } catch { return true; } });

    const walk = vi.spyOn(fsSync, "readdirSync");
    expect(isProcessGroupAlive(pgid)).toBe(true);
    expect(isProcessGroupAlive(pgid)).toBe(true);
    expect(isProcessGroupAlive(pgid)).toBe(true);
    expect(walk).toHaveBeenCalledTimes(1);

    // The shared answer expires: the next call after the TTL walks /proc again.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + PROCESS_GROUP_SCAN_TTL_MS + 1);
    expect(isProcessGroupAlive(pgid)).toBe(true);
    expect(walk).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });
});

function readPgid(pid: number): number | null {
  try {
    const stat = fsSync.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    return Number.parseInt(fields[2] ?? "", 10);
  } catch {
    return null;
  }
}
