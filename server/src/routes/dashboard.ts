import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { dashboardService } from "../services/dashboard.js";
import {
  DEFAULT_RECOVERY_RATE_THRESHOLD_PERCENT,
  MAX_WINDOW_WEEKS,
  recoveryObservabilityService,
} from "../services/recovery-observability.js";
import { acceptedSignalsService } from "../services/accepted-signals.js";
import { teamUtilizationService } from "../services/team-utilization.js";
import { okrProgressService } from "../services/okr-progress.js";
import { releaseTrainService } from "../services/release-train.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { assertCompanyAccess } from "./authz.js";

function parsePositiveNumber(
  value: unknown,
  fallback: number,
  max?: number,
): number {
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return max != null ? Math.min(parsed, max) : parsed;
}

/** null when absent, undefined when present but not a valid date. */
function parseDate(value: unknown): Date | null | undefined {
  if (value === undefined || value === "") return null;
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function dashboardRoutes(db: Db) {
  const router = Router();
  const svc = dashboardService(db);
  const recoveryObservability = recoveryObservabilityService(db);
  const teamUtilization = teamUtilizationService(db);
  const okrProgress = okrProgressService(db);
  const releaseTrain = releaseTrainService(db);
  const acceptedSignals = acceptedSignalsService(db);

  router.get("/companies/:companyId/dashboard", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const summary = await svc.summary(companyId);
    res.json(summary);
  });

  router.get("/companies/:companyId/recovery-observability", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const weeks = parsePositiveNumber(req.query.weeks, 8, MAX_WINDOW_WEEKS);
    const thresholdPercent = parsePositiveNumber(
      req.query.threshold,
      DEFAULT_RECOVERY_RATE_THRESHOLD_PERCENT,
    );
    const report = await recoveryObservability.report(companyId, {
      weeks,
      thresholdPercent,
    });
    res.json(report);
  });

  // PEN-255: record-only "accepted" signal for user-created issues.
  router.get("/companies/:companyId/accepted-signals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const creatorUserId =
      typeof req.query.creatorUserId === "string" && req.query.creatorUserId.length > 0
        ? req.query.creatorUserId
        : null;
    const doneSince = parseDate(req.query.doneSince);
    const doneUntil = parseDate(req.query.doneUntil);
    if (doneSince === undefined || doneUntil === undefined) {
      res.status(400).json({ error: "doneSince/doneUntil must be ISO dates" });
      return;
    }
    const report = await acceptedSignals.report(companyId, { creatorUserId, doneSince, doneUntil });
    res.json(report);
  });

  // Team pass line (PEN-394). Same company gate as the summary above; the
  // stuck-ticket list goes through the standard issue read condition so it
  // never names a ticket the caller couldn't open.
  router.get("/companies/:companyId/dashboard/team-utilization", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const report = await teamUtilization.report(companyId, {
      readCondition: await issueReadSqlCondition(db, req.actor),
    });
    res.json(report);
  });

  // OKR progress (PEN-446). Same company gate; the two source documents are
  // looked up through the issue read condition, so a caller who can't open
  // the issue gets "missing" instead of its contents.
  router.get("/companies/:companyId/dashboard/okr-progress", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const report = await okrProgress.report(companyId, {
      readCondition: await issueReadSqlCondition(db, req.actor),
    });
    res.json(report);
  });

  // Release train timetable (PEN-460). Same company gate; the train files are
  // per instance, so tickets go through the issue read condition and a
  // company with none of them gets `available: false`.
  router.get("/companies/:companyId/dashboard/release-train", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const report = await releaseTrain.report(companyId, {
      readCondition: await issueReadSqlCondition(db, req.actor),
    });
    res.json(report);
  });

  // One ticket's train line on its detail page (PEN-475): same gates as the card,
  // the ticket itself has to be this company's and pass the issue read condition.
  router.get("/companies/:companyId/dashboard/release-train/issues/:identifier", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const status = await releaseTrain.issueStatus(companyId, (req.params.identifier as string).toUpperCase(), {
      readCondition: await issueReadSqlCondition(db, req.actor),
    });
    res.json(status);
  });

  return router;
}
