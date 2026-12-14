import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";

interface Sweep {
  checked: number;
  skippedInspectionFailed: number;
  skippedDeliveryState: number;
  skippedDirty: number;
  skippedBackoff: number;
  archived: number;
}
const empty = () => ({ checked: 0, skippedUndelivered: 0, skippedDeliveryState: 0,
  skippedDirty: 0, skippedBackoff: 0, archived: 0 });
type Counts = ReturnType<typeof empty>;
type Snapshot = { since: string; completedAt: string; sweeps: number; last: Counts; totals: Counts };
const snapshots = new WeakMap<object, Snapshot>();

// Only completed, non-overlapping pages count. Aborted pages are not observations.
export function recordWorkspaceReaperSweep(db: object, sweep: Sweep, at = new Date()) {
  const last: Counts = { checked: sweep.checked, skippedUndelivered: sweep.skippedInspectionFailed,
    skippedDeliveryState: sweep.skippedDeliveryState, skippedDirty: sweep.skippedDirty,
    skippedBackoff: sweep.skippedBackoff, archived: sweep.archived };
  const previous = snapshots.get(db);
  const totals = { ...(previous?.totals ?? empty()) };
  for (const key of Object.keys(totals) as (keyof Counts)[]) totals[key] += last[key];
  snapshots.set(db, { since: previous?.since ?? at.toISOString(), completedAt: at.toISOString(),
    sweeps: (previous?.sweeps ?? 0) + 1, last, totals });
}

export async function readWorkspaceReaperHealth(db: Db) {
  // No subprocesses or filesystem traversal. One opt-in aggregate query; the
  // result is fresh (not cached) so operators can compare the exact SQL below.
  let activeWorkspaces: number | null = null;
  let activeCountStatus: "ok" | "unavailable" = "unavailable";
  try {
    const rows = await db.execute(sql`select count(*)::int as active from execution_workspaces where status = 'active'`);
    const raw = rows[0]?.active;
    const value = typeof raw === "number" || typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (Number.isFinite(value) && value >= 0) { activeWorkspaces = value; activeCountStatus = "ok"; }
  } catch { /* Never turn an unavailable count into zero or fail liveness. */ }
  const snapshot = snapshots.get(db);
  return { scope: "instance", activeWorkspaces, activeCountStatus, sampledAt: new Date().toISOString(),
    reaper: snapshot ?? null,
    counterSemantics: "checked=candidates per completed page; skippedUndelivered=inspection failed; skippedDeliveryState=delivery gate; skippedDirty=dirty; totals reset at process restart" };
}
