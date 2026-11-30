/**
 * True when the agent a continuation would wake both created and resolved the
 * interaction. The native interaction bridge refuses to hand such a response
 * back to that agent (`native_interaction_self_approval`, keyed on the same two
 * agent fields), so the continuation run could only fail. The run that resolved
 * the interaction already has the answer, so there is nothing to resume.
 */
export function isSelfResolvedByWakeTarget(
  interaction: {
    createdByAgentId?: string | null;
    resolvedByAgentId?: string | null;
  },
  wakeAgentId: string | null | undefined,
): boolean {
  return (
    Boolean(wakeAgentId) &&
    interaction.resolvedByAgentId === wakeAgentId &&
    interaction.createdByAgentId === wakeAgentId
  );
}
