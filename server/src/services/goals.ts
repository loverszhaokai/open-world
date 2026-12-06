import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, goals } from "@paperclipai/db";
import { unprocessable } from "../errors.js";

type GoalReader = Pick<Db, "select">;

export async function getDefaultCompanyGoal(db: GoalReader, companyId: string) {
  const activeRootGoal = await db
    .select()
    .from(goals)
    .where(
      and(
        eq(goals.companyId, companyId),
        eq(goals.level, "company"),
        eq(goals.status, "active"),
        isNull(goals.parentId),
      ),
    )
    .orderBy(asc(goals.createdAt))
    .then((rows) => rows[0] ?? null);
  if (activeRootGoal) return activeRootGoal;

  const anyRootGoal = await db
    .select()
    .from(goals)
    .where(
      and(
        eq(goals.companyId, companyId),
        eq(goals.level, "company"),
        isNull(goals.parentId),
      ),
    )
    .orderBy(asc(goals.createdAt))
    .then((rows) => rows[0] ?? null);
  if (anyRootGoal) return anyRootGoal;

  return db
    .select()
    .from(goals)
    .where(and(eq(goals.companyId, companyId), eq(goals.level, "company")))
    .orderBy(asc(goals.createdAt))
    .then((rows) => rows[0] ?? null);
}

export function goalService(db: Db) {
  return {
    list: (companyId: string) => db.select().from(goals).where(eq(goals.companyId, companyId)),

    getById: (id: string) =>
      db
        .select()
        .from(goals)
        .where(eq(goals.id, id))
        .then((rows) => rows[0] ?? null),

    getDefaultCompanyGoal: (companyId: string) => getDefaultCompanyGoal(db, companyId),

    /**
     * A goal's parent and owner must live in the goal's own company. The
     * foreign keys only prove the rows exist somewhere.
     */
    assertLinksBelongToCompany: async (
      companyId: string,
      links: { parentId?: string | null; ownerAgentId?: string | null },
    ) => {
      if (links.parentId) {
        const parent = await db
          .select({ id: goals.id })
          .from(goals)
          .where(and(eq(goals.id, links.parentId), eq(goals.companyId, companyId)))
          .then((rows) => rows[0] ?? null);
        if (!parent) {
          throw unprocessable("Parent goal not found in this company", { parentId: links.parentId });
        }
      }
      if (links.ownerAgentId) {
        const owner = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, links.ownerAgentId), eq(agents.companyId, companyId)))
          .then((rows) => rows[0] ?? null);
        if (!owner) {
          throw unprocessable("Owner agent not found in this company", { ownerAgentId: links.ownerAgentId });
        }
      }
    },

    create: (companyId: string, data: Omit<typeof goals.$inferInsert, "companyId">) =>
      db
        .insert(goals)
        .values({ ...data, companyId })
        .returning()
        .then((rows) => rows[0]),

    update: (id: string, data: Partial<typeof goals.$inferInsert>) =>
      db
        .update(goals)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(goals.id, id))
        .returning()
        .then((rows) => rows[0] ?? null),

    remove: (id: string) =>
      db
        .delete(goals)
        .where(eq(goals.id, id))
        .returning()
        .then((rows) => rows[0] ?? null),
  };
}
