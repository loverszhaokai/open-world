import { INBOX_MINE_ISSUE_STATUSES } from "@paperclipai/shared";

export type InboxInlineStatusScope = "inbox" | "blocked";

const INBOX_LIST_STATUSES: ReadonlySet<string> = new Set(INBOX_MINE_ISSUE_STATUSES);
// Mirrors BLOCKED_INBOX_TERMINAL_STATUSES on the server: the Blocked tab never lists these.
const BLOCKED_TAB_EXCLUDED_STATUSES: ReadonlySet<string> = new Set(["done", "cancelled"]);

/**
 * Whether a row whose status was just changed inline will still be listed by the
 * current inbox tab. The inbox queries only fetch INBOX_MINE_ISSUE_STATUSES, the
 * Blocked tab drops terminal statuses, and both apply the user's status filter.
 */
export function inboxRowStaysVisibleAfterStatusChange(
  status: string,
  scope: InboxInlineStatusScope,
  filterStatuses: readonly string[],
): boolean {
  const listedByServer = scope === "blocked"
    ? !BLOCKED_TAB_EXCLUDED_STATUSES.has(status)
    : INBOX_LIST_STATUSES.has(status);
  if (!listedByServer) return false;
  return filterStatuses.length === 0 || filterStatuses.includes(status);
}
