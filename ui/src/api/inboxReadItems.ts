import { api } from "./client";

export interface InboxReadItem {
  id: string;
  companyId: string;
  userId: string;
  itemKey: string;
  readAt: string | Date;
  createdAt: string | Date;
}

export const inboxReadItemsApi = {
  list: (companyId: string) => api.get<InboxReadItem[]>(`/companies/${companyId}/inbox-read-items`),
  markRead: (companyId: string, itemKeys: string[]) =>
    api.post<InboxReadItem[]>(`/companies/${companyId}/inbox-read-items`, { itemKeys }),
  markUnread: (companyId: string, itemKey: string) =>
    api.delete<void>(`/companies/${companyId}/inbox-read-items/${encodeURIComponent(itemKey)}`),
};
