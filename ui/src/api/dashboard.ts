import type {
  DashboardSummary,
  OkrProgressReport,
  ReleaseTrainReport,
  TeamUtilizationReport,
} from "@paperclipai/shared";
import { api } from "./client";

export const dashboardApi = {
  summary: (companyId: string) => api.get<DashboardSummary>(`/companies/${companyId}/dashboard`),
  teamUtilization: (companyId: string) =>
    api.get<TeamUtilizationReport>(`/companies/${companyId}/dashboard/team-utilization`),
  okrProgress: (companyId: string) =>
    api.get<OkrProgressReport>(`/companies/${companyId}/dashboard/okr-progress`),
  releaseTrain: (companyId: string) =>
    api.get<ReleaseTrainReport>(`/companies/${companyId}/dashboard/release-train`),
};
