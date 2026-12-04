import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { assertCompanyAccess } from "./authz.js";
import { inboxReadItemService } from "../services/index.js";

// Only non-issue rows; issue read state lives on the issue itself.
const ITEM_KEY_RE = /^(approval|join|run):.+$/;
export const MAX_READ_ITEMS_PER_REQUEST = 500;

const markReadSchema = z.object({
  itemKeys: z
    .array(z.string().trim().min(1).max(200).regex(ITEM_KEY_RE, "Unsupported inbox item key"))
    .min(1)
    .max(MAX_READ_ITEMS_PER_REQUEST),
});

function requireBoardUser(req: Request, res: Response) {
  if (req.actor.type !== "board") {
    res.status(403).json({ error: "Board authentication required" });
    return null;
  }
  if (!req.actor.userId) {
    res.status(403).json({ error: "Board user context required" });
    return null;
  }
  return req.actor.userId;
}

export function inboxReadItemRoutes(db: Db) {
  const router = Router();
  const svc = inboxReadItemService(db);

  router.get("/companies/:companyId/inbox-read-items", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req, res);
    if (!userId) return;

    res.json(await svc.list(companyId, userId));
  });

  router.post(
    "/companies/:companyId/inbox-read-items",
    validate(markReadSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const userId = requireBoardUser(req, res);
      if (!userId) return;

      const inserted = await svc.markRead(companyId, userId, req.body.itemKeys);
      res.status(201).json(inserted);
    },
  );

  router.delete("/companies/:companyId/inbox-read-items/:itemKey", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req, res);
    if (!userId) return;

    const itemKey = req.params.itemKey as string;
    if (!ITEM_KEY_RE.test(itemKey)) {
      res.status(400).json({ error: "Unsupported inbox item key" });
      return;
    }

    await svc.markUnread(companyId, userId, itemKey);
    res.status(204).send();
  });

  return router;
}
