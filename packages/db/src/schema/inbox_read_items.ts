import { pgTable, uuid, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Per-user "read" marks for non-issue inbox rows (`approval:<id>`, `run:<id>`, `join:<id>`).
 * Kept apart from inbox_dismissals: a read row stays visible, a dismissed one is hidden.
 */
export const inboxReadItems = pgTable(
  "inbox_read_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    userId: text("user_id").notNull(),
    itemKey: text("item_key").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUserItemUnique: uniqueIndex("inbox_read_items_company_user_item_idx").on(
      table.companyId,
      table.userId,
      table.itemKey,
    ),
  }),
);
