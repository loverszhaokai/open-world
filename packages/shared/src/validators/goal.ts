import { z } from "zod";
import { GOAL_LEVELS, GOAL_STATUSES } from "../constants.js";
import { objectWithoutDefaults } from "./partial.js";

export const GOAL_STATUS_NOTE_MAX_LENGTH = 40;

// Key-result fields are cleared by sending null or an empty/blank string, so an
// emptied form input and an explicit null both mean "not filled in".
function blankToNull(value: unknown) {
  return typeof value === "string" && value.trim() === "" ? null : value;
}

const optionalIntInRange = (min: number, max: number) =>
  z.preprocess(blankToNull, z.number().int().min(min).max(max).nullable()).optional();

const optionalText = (max?: number) =>
  z
    .preprocess(
      blankToNull,
      (max === undefined ? z.string() : z.string().max(max)).nullable(),
    )
    .optional();

export const createGoalSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional().nullable(),
  level: z.enum(GOAL_LEVELS).optional().default("task"),
  status: z.enum(GOAL_STATUSES).optional().default("planned"),
  parentId: z.string().guid().optional().nullable(),
  ownerAgentId: z.string().guid().optional().nullable(),
  progressPct: optionalIntInRange(0, 100),
  statusNote: optionalText(GOAL_STATUS_NOTE_MAX_LENGTH),
  confidence: optionalIntInRange(1, 10),
  blockers: optionalText(),
  blocked: z.boolean().optional(),
});

export type CreateGoal = z.infer<typeof createGoalSchema>;

export const updateGoalSchema = objectWithoutDefaults(createGoalSchema).partial();

export type UpdateGoal = z.infer<typeof updateGoalSchema>;
