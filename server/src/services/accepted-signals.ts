import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, issueComments, issues } from "@paperclipai/db";

// "Accepted" signal for user-created issues (PEN-255). Record-only: derived on
// read from existing tables (issues, issue status activity, issue comments), so
// there is no new storage and no migration. The rule is deliberately simple:
// an issue is accepted when, within ACCEPTANCE_WINDOW_HOURS of first reaching
// `done`, it was not reopened/cancelled and its creator added no comment.
export const ACCEPTANCE_WINDOW_HOURS = 48;

export type AcceptedSignalRejectReason = "reopened" | "cancelled" | "creator_comment";

export type AcceptedSignalClassification = {
  firstDoneAt: Date | null;
  /** firstDoneAt + window; acceptance is final after this instant. */
  decidesAt: Date | null;
  /** Creator comments strictly before the first `done`. */
  creatorCommentsBeforeDone: number;
  /** Creator comments after the first `done`, inside the window. */
  creatorCommentsAfterDone: number;
  /** Times the issue entered `done`. */
  doneCount: number;
  /** Times the issue left `done` for an open status (done ↔ todo flips). */
  reopenCount: number;
  /** null = still inside the window with no rejection yet. */
  accepted: boolean | null;
  rejectReason: AcceptedSignalRejectReason | null;
  /** accepted with zero creator comments before done. */
  zeroCommentAccepted: boolean | null;
};

export function classifyAcceptedSignal(input: {
  /** Status values in chronological order, from issue status activity. */
  statusEvents: Array<{ status: string; at: Date }>;
  /** Non-deleted comments written by the issue creator. */
  creatorCommentTimes: Date[];
  now: Date;
  windowHours?: number;
}): AcceptedSignalClassification {
  const windowMs = (input.windowHours ?? ACCEPTANCE_WINDOW_HOURS) * 3_600_000;
  const events = [...input.statusEvents].sort((a, b) => a.at.getTime() - b.at.getTime());

  let firstDoneAt: Date | null = null;
  let doneCount = 0;
  let reopenCount = 0;
  let firstExitAfterDone: { status: string; at: Date } | null = null;
  let previous: string | null = null;
  for (const event of events) {
    if (event.status === previous) continue;
    if (event.status === "done") {
      doneCount += 1;
      firstDoneAt ??= event.at;
    } else if (previous === "done") {
      if (event.status !== "cancelled") reopenCount += 1;
      firstExitAfterDone ??= event;
    }
    previous = event.status;
  }

  if (!firstDoneAt) {
    return {
      firstDoneAt: null,
      decidesAt: null,
      creatorCommentsBeforeDone: input.creatorCommentTimes.length,
      creatorCommentsAfterDone: 0,
      doneCount,
      reopenCount,
      accepted: null,
      rejectReason: null,
      zeroCommentAccepted: null,
    };
  }

  const doneMs = firstDoneAt.getTime();
  const decidesAt = new Date(doneMs + windowMs);
  const creatorCommentsBeforeDone = input.creatorCommentTimes.filter((at) => at.getTime() < doneMs).length;
  const creatorCommentsAfterDone = input.creatorCommentTimes.filter(
    (at) => at.getTime() >= doneMs && at.getTime() <= decidesAt.getTime(),
  ).length;

  let rejectReason: AcceptedSignalRejectReason | null = null;
  if (firstExitAfterDone && firstExitAfterDone.at.getTime() <= decidesAt.getTime()) {
    rejectReason = firstExitAfterDone.status === "cancelled" ? "cancelled" : "reopened";
  } else if (creatorCommentsAfterDone > 0) {
    rejectReason = "creator_comment";
  }

  const accepted = rejectReason ? false : input.now.getTime() >= decidesAt.getTime() ? true : null;
  return {
    firstDoneAt,
    decidesAt,
    creatorCommentsBeforeDone,
    creatorCommentsAfterDone,
    doneCount,
    reopenCount,
    accepted,
    rejectReason,
    zeroCommentAccepted: accepted === null ? null : accepted && creatorCommentsBeforeDone === 0,
  };
}

export type AcceptedSignalRow = {
  issueId: string;
  identifier: string | null;
  title: string;
  status: string;
  creatorUserId: string;
  createdAt: string;
  firstDoneAt: string;
  decidesAt: string;
  creatorCommentsBeforeDone: number;
  creatorCommentsAfterDone: number;
  doneCount: number;
  reopenCount: number;
  accepted: boolean | null;
  rejectReason: AcceptedSignalRejectReason | null;
  zeroCommentAccepted: boolean | null;
};

export type AcceptedSignalSummary = {
  /** Issues that reached done in the window (decided + pending). */
  total: number;
  /** Issues whose acceptance is final (the baseline sample). */
  decided: number;
  pending: number;
  accepted: number;
  zeroCommentAccepted: number;
  /** accepted / decided, percent with one decimal; null when decided = 0. */
  acceptedRatePercent: number | null;
  /** zeroCommentAccepted / decided — the PEN-255 headline metric. */
  zeroCommentAcceptedRatePercent: number | null;
  meanCreatorCommentsBeforeDone: number | null;
  reopenedIssues: number;
};

export type AcceptedSignalReport = {
  companyId: string;
  generatedAt: string;
  windowHours: number;
  filter: { creatorUserId: string | null; doneSince: string | null; doneUntil: string | null };
  summary: AcceptedSignalSummary;
  issues: AcceptedSignalRow[];
};

function percent(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null;
}

export function summarizeAcceptedSignals(rows: AcceptedSignalRow[]): AcceptedSignalSummary {
  const decided = rows.filter((row) => row.accepted !== null);
  const accepted = decided.filter((row) => row.accepted).length;
  const zeroCommentAccepted = decided.filter((row) => row.zeroCommentAccepted).length;
  const commentTotal = rows.reduce((sum, row) => sum + row.creatorCommentsBeforeDone, 0);
  return {
    total: rows.length,
    decided: decided.length,
    pending: rows.length - decided.length,
    accepted,
    zeroCommentAccepted,
    acceptedRatePercent: percent(accepted, decided.length),
    zeroCommentAcceptedRatePercent: percent(zeroCommentAccepted, decided.length),
    meanCreatorCommentsBeforeDone: rows.length > 0 ? Math.round((commentTotal / rows.length) * 100) / 100 : null,
    reopenedIssues: rows.filter((row) => row.reopenCount > 0).length,
  };
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function acceptedSignalsService(db: Db) {
  return {
    async report(
      companyId: string,
      options: { creatorUserId?: string | null; doneSince?: Date | null; doneUntil?: Date | null; now?: Date } = {},
    ): Promise<AcceptedSignalReport> {
      const now = options.now ?? new Date();
      const creatorFilter = options.creatorUserId
        ? sql`AND ${issues.createdByUserId} = ${options.creatorUserId}`
        : sql``;

      const issueRows = (await db.execute(sql`
        SELECT ${issues.id} AS id, ${issues.identifier} AS identifier, ${issues.title} AS title,
               ${issues.status} AS status, ${issues.createdByUserId} AS creator_user_id,
               ${issues.createdAt} AS created_at
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.createdByUserId} IS NOT NULL
          AND ${issues.hiddenAt} IS NULL
          ${creatorFilter}
      `)) as unknown as Array<{
        id: string;
        identifier: string | null;
        title: string;
        status: string;
        creator_user_id: string;
        created_at: Date | string;
      }>;
      if (issueRows.length === 0) {
        return buildReport(companyId, now, options, []);
      }

      const statusRows = (await db.execute(sql`
        SELECT ${activityLog.entityId} AS issue_id, ${activityLog.details}->>'status' AS status,
               ${activityLog.createdAt} AS at
        FROM ${activityLog}
        WHERE ${activityLog.companyId} = ${companyId}
          AND ${activityLog.entityType} = 'issue'
          AND ${activityLog.details}->>'status' IS NOT NULL
        ORDER BY ${activityLog.createdAt}, ${activityLog.id}
      `)) as unknown as Array<{ issue_id: string; status: string; at: Date | string }>;

      const commentRows = (await db.execute(sql`
        SELECT ${issueComments.issueId} AS issue_id, ${issueComments.createdAt} AS at
        FROM ${issueComments}
        JOIN ${issues} ON ${issues.id} = ${issueComments.issueId}
        WHERE ${issueComments.companyId} = ${companyId}
          AND ${issueComments.deletedAt} IS NULL
          AND ${issueComments.authorUserId} = ${issues.createdByUserId}
      `)) as unknown as Array<{ issue_id: string; at: Date | string }>;

      const statusByIssue = new Map<string, Array<{ status: string; at: Date }>>();
      for (const row of statusRows) {
        const list = statusByIssue.get(row.issue_id) ?? [];
        list.push({ status: row.status, at: toDate(row.at) });
        statusByIssue.set(row.issue_id, list);
      }
      const commentsByIssue = new Map<string, Date[]>();
      for (const row of commentRows) {
        const list = commentsByIssue.get(row.issue_id) ?? [];
        list.push(toDate(row.at));
        commentsByIssue.set(row.issue_id, list);
      }

      const rows: AcceptedSignalRow[] = [];
      for (const issue of issueRows) {
        const signal = classifyAcceptedSignal({
          statusEvents: statusByIssue.get(issue.id) ?? [],
          creatorCommentTimes: commentsByIssue.get(issue.id) ?? [],
          now,
        });
        if (!signal.firstDoneAt || !signal.decidesAt) continue;
        if (options.doneSince && signal.firstDoneAt < options.doneSince) continue;
        if (options.doneUntil && signal.firstDoneAt >= options.doneUntil) continue;
        rows.push({
          issueId: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          status: issue.status,
          creatorUserId: issue.creator_user_id,
          createdAt: toDate(issue.created_at).toISOString(),
          firstDoneAt: signal.firstDoneAt.toISOString(),
          decidesAt: signal.decidesAt.toISOString(),
          creatorCommentsBeforeDone: signal.creatorCommentsBeforeDone,
          creatorCommentsAfterDone: signal.creatorCommentsAfterDone,
          doneCount: signal.doneCount,
          reopenCount: signal.reopenCount,
          accepted: signal.accepted,
          rejectReason: signal.rejectReason,
          zeroCommentAccepted: signal.zeroCommentAccepted,
        });
      }
      rows.sort((a, b) => b.firstDoneAt.localeCompare(a.firstDoneAt));
      return buildReport(companyId, now, options, rows);
    },
  };
}

function buildReport(
  companyId: string,
  now: Date,
  options: { creatorUserId?: string | null; doneSince?: Date | null; doneUntil?: Date | null },
  rows: AcceptedSignalRow[],
): AcceptedSignalReport {
  return {
    companyId,
    generatedAt: now.toISOString(),
    windowHours: ACCEPTANCE_WINDOW_HOURS,
    filter: {
      creatorUserId: options.creatorUserId ?? null,
      doneSince: options.doneSince?.toISOString() ?? null,
      doneUntil: options.doneUntil?.toISOString() ?? null,
    },
    summary: summarizeAcceptedSignals(rows),
    issues: rows,
  };
}
