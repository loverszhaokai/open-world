/** Keep the API's existing four priorities; P0–P3 are their display labels. */
export const taskPriorityLabels: Record<string, string> = {
  critical: "P0", high: "P1", medium: "P2", low: "P3",
};
export function taskPriorityRank(priority: string): number {
  return { critical: 0, high: 1, medium: 2, low: 3 }[priority] ?? 2;
}
