import type {
  DashboardSummary,
  ReleaseTrainIssueStatus,
  ReleaseTrainReport,
} from "@paperclipai/shared";
import { api } from "./client";

export const dashboardApi = {
  summary: (companyId: string) => api.get<DashboardSummary>(`/companies/${companyId}/dashboard`),
  releaseTrain: (companyId: string) =>
    api.get<ReleaseTrainReport>(`/companies/${companyId}/dashboard/release-train`),
  releaseTrainIssue: (companyId: string, identifier: string) =>
    api.get<ReleaseTrainIssueStatus>(
      `/companies/${companyId}/dashboard/release-train/issues/${encodeURIComponent(identifier)}`,
    ),
};
