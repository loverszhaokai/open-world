import { Router, type Request } from "express";
import { eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { createGoalSchema, updateGoalSchema } from "@paperclipai/shared";
import { trackGoalCreated } from "@paperclipai/shared/telemetry";
import { validate } from "../middleware/validate.js";
import { goalService, logActivity } from "../services/index.js";
import { forbidden } from "../errors.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
import { getTelemetryClient } from "../telemetry.js";

export function goalRoutes(db: Db) {
  const router = Router();
  const svc = goalService(db);

  /**
   * Goal status, owner, and deletion are guarded by the same rule: the board,
   * the goal's current owner, or an agent in the owner's chain of command.
   * Terminated agents are skipped (they hold no authority), but the walk keeps
   * climbing past them so active managers above still qualify. A goal without
   * an owner is board-only. Other fields keep plain company access.
   *
   * Plugins never reach this check: they write goals through the plugin host,
   * which trusts board-installed plugins that declare `goals.create` /
   * `goals.update` in their manifest, and audits those writes instead.
   */
  async function canWriteGuardedGoalFields(req: Request, ownerAgentId: string | null) {
    if (req.actor.type === "board") return true;
    if (req.actor.type !== "agent" || !req.actor.agentId || !ownerAgentId) return false;
    const visited = new Set<string>();
    let currentId: string | null = ownerAgentId;
    while (currentId && !visited.has(currentId) && visited.size <= 50) {
      visited.add(currentId);
      const node: { id: string; status: string; reportsTo: string | null } | null = await db
        .select({ id: agents.id, status: agents.status, reportsTo: agents.reportsTo })
        .from(agents)
        .where(eq(agents.id, currentId))
        .then((rows) => rows[0] ?? null);
      if (!node) return false;
      if (node.id === req.actor.agentId && node.status !== "terminated") return true;
      currentId = node.reportsTo ?? null;
    }
    return false;
  }

  function denyGoalWrite(goal: { ownerAgentId: string | null }, what: string) {
    return forbidden(
      goal.ownerAgentId
        ? `Only the goal owner, its managers, or the board can ${what}`
        : `This goal has no owner; only the board can ${what}`,
    );
  }

  router.get("/companies/:companyId/goals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.list(companyId);
    res.json(result);
  });

  router.get("/goals/:id", async (req, res) => {
    const id = req.params.id as string;
    const goal = await getAccessibleResource(req, res, svc.getById(id), "Goal not found");
    if (!goal) return;
    res.json(goal);
  });

  router.post("/companies/:companyId/goals", validate(createGoalSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const goal = await svc.create(companyId, req.body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.created",
      entityType: "goal",
      entityId: goal.id,
      details: { title: goal.title },
    });
    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackGoalCreated(telemetryClient, { goalLevel: goal.level });
    }
    res.status(201).json(goal);
  });

  router.patch("/goals/:id", validate(updateGoalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Goal not found");
    if (!existing) return;
    // Both gates are judged against the goal as it is now, independently, and
    // before anything is written: one denial rejects the whole request.
    // Re-sending the current owner is not an owner change; clearing it is.
    const statusChange = req.body.status !== undefined;
    const ownerChange =
      req.body.ownerAgentId !== undefined && (req.body.ownerAgentId ?? null) !== (existing.ownerAgentId ?? null);
    const mayWriteGuarded = statusChange || ownerChange
      ? await canWriteGuardedGoalFields(req, existing.ownerAgentId)
      : true;
    if (!mayWriteGuarded) {
      const actor = getActorInfo(req);
      const denial = {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        entityType: "goal",
        entityId: existing.id,
      } as const;
      if (statusChange) {
        await logActivity(db, {
          ...denial,
          action: "goal.status_update_denied",
          details: {
            requestedStatus: req.body.status,
            currentStatus: existing.status,
            ownerAgentId: existing.ownerAgentId,
          },
        });
      }
      if (ownerChange) {
        await logActivity(db, {
          ...denial,
          action: "goal.owner_update_denied",
          details: {
            requestedOwnerAgentId: req.body.ownerAgentId ?? null,
            currentOwnerAgentId: existing.ownerAgentId,
          },
        });
      }
      throw denyGoalWrite(
        existing,
        statusChange && ownerChange ? "change this goal's status and owner"
          : statusChange ? "change this goal's status" : "change this goal's owner",
      );
    }
    const goal = await svc.update(id, req.body);
    if (!goal) {
      res.status(404).json({ error: "Goal not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: goal.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.updated",
      entityType: "goal",
      entityId: goal.id,
      details: req.body,
    });

    res.json(goal);
  });

  router.delete("/goals/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Goal not found");
    if (!existing) return;
    if (!(await canWriteGuardedGoalFields(req, existing.ownerAgentId))) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        action: "goal.delete_denied",
        entityType: "goal",
        entityId: existing.id,
        details: { title: existing.title, ownerAgentId: existing.ownerAgentId },
      });
      throw denyGoalWrite(existing, "delete this goal");
    }
    const goal = await svc.remove(id);
    if (!goal) {
      res.status(404).json({ error: "Goal not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: goal.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.deleted",
      entityType: "goal",
      entityId: goal.id,
    });

    res.json(goal);
  });

  return router;
}
