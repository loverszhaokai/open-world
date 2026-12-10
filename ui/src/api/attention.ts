import type {
  AttentionFeed,
  AttentionFeedQuery,
  AttentionRecentDeliveriesPage,
  AttentionRecentDeliveriesQuery,
} from "@paperclipai/shared";
import { api } from "./client";

export const attentionApi = {
  /**
   * Fetch the ranked Decisions attention feed for a company. The server
   * unions every attention source (approvals, interactions, recovery, reviews,
   * failures, budget…) into one ranked queue with the §0 contract.
   */
  list: (companyId: string, options: AttentionFeedQuery = {}) => {
    const params = new URLSearchParams();
    if (options.includeDismissed) params.set("includeDismissed", "true");
    if (options.archived) params.set("archived", "true");
    if (options.all) params.set("all", "true");
    if (options.activitySince) params.set("activitySince", options.activitySince);
    if (options.activityUntil) params.set("activityUntil", options.activityUntil);
    if (options.queue) params.set("queue", options.queue);
    if (options.sort) params.set("sort", options.sort);
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return api.get<AttentionFeed>(`/companies/${companyId}/attention${query ? `?${query}` : ""}`);
  },
  /**
   * "最近交付" lookup (PEN-1297): done issues with a deliverable document,
   * newest first. Read-only history, kept out of the feed and its badge.
   */
  recentDeliveries: (companyId: string, options: AttentionRecentDeliveriesQuery = {}) => {
    const params = new URLSearchParams();
    if (options.q?.trim()) params.set("q", options.q.trim());
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return api.get<AttentionRecentDeliveriesPage>(
      `/companies/${companyId}/attention/deliveries${query ? `?${query}` : ""}`,
    );
  },
};
