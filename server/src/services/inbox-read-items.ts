import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { inboxReadItems } from "@paperclipai/db";

export function inboxReadItemService(db: Db) {
  return {
    list: async (companyId: string, userId: string) =>
      db
        .select()
        .from(inboxReadItems)
        .where(and(eq(inboxReadItems.companyId, companyId), eq(inboxReadItems.userId, userId)))
        .orderBy(desc(inboxReadItems.readAt)),

    /** Idempotent: re-marking an already-read item keeps its original readAt. */
    markRead: async (companyId: string, userId: string, itemKeys: string[], readAt: Date = new Date()) => {
      const unique = [...new Set(itemKeys)];
      if (unique.length === 0) return [];
      return db
        .insert(inboxReadItems)
        .values(unique.map((itemKey) => ({ companyId, userId, itemKey, readAt })))
        .onConflictDoNothing({
          target: [inboxReadItems.companyId, inboxReadItems.userId, inboxReadItems.itemKey],
        })
        .returning();
    },

    markUnread: async (companyId: string, userId: string, itemKey: string) => {
      const [row] = await db
        .delete(inboxReadItems)
        .where(and(
          eq(inboxReadItems.companyId, companyId),
          eq(inboxReadItems.userId, userId),
          eq(inboxReadItems.itemKey, itemKey),
        ))
        .returning();
      return row ?? null;
    },
  };
}
