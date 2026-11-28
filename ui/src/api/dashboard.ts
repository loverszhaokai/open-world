import type { DashboardSummary, TeamUtilizationReport } from "@paperclipai/shared";
import { api } from "./client";

export const dashboardApi = {
  summary: (companyId: string) => api.get<DashboardSummary>(`/companies/${companyId}/dashboard`),
  teamUtilization: (companyId: string) =>
    api.get<TeamUtilizationReport>(`/companies/${companyId}/dashboard/team-utilization`),
};
