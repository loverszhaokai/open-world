import type { GoalLevel, GoalStatus } from "../constants.js";

export interface Goal {
  id: string;
  companyId: string;
  title: string;
  description: string | null;
  level: GoalLevel;
  status: GoalStatus;
  parentId: string | null;
  ownerAgentId: string | null;
  progressPct: number | null;
  statusNote: string | null;
  confidence: number | null;
  blockers: string | null;
  blocked: boolean;
  createdAt: Date;
  updatedAt: Date;
}
