import { useMemo, useState } from "react";
import type { Agent } from "@paperclipai/shared";
import { Check, User } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { formatAssigneeUserLabel, formatUserLabel } from "../../lib/assignees";
import { buildCompanyUserInlineOptions, buildCompanyUserLabelMap, isAgentTaskTarget } from "../../lib/company-members";
import { describeReassignInterrupt } from "../../lib/interrupt-handoff";
import {
  getRecentAssigneeIds,
  sortAgentsByRecency,
  trackRecentAssignee,
  trackRecentAssigneeUser,
} from "../../lib/recent-assignees";
import { cn } from "../../lib/utils";
import {
  AssigneeRunningBanner,
  InterruptAssignConfirm,
  type HandoffChipResolvers,
} from "../interrupt-handoff/InterruptHandoffViews";

export type AssigneeSelection = { assigneeAgentId: string | null; assigneeUserId: string | null };

type CompanyUsers = Parameters<typeof buildCompanyUserLabelMap>[0];

/**
 * Searchable assignee list shared by the properties-panel Assignee picker and
 * the assignee avatar under the task title, so both offer the same options:
 * No assignee, agents (recently used first), then board users. While a run is
 * live a selection is staged behind the interrupt confirmation instead of
 * applying immediately. Mounted only while its popover is open, so search,
 * the staged selection and recents all reset per open.
 */
export function AssigneePickerOptions({
  agents,
  users,
  currentUserId,
  companyId,
  requesterUserId,
  selectedAgentId,
  selectedUserId,
  hasActiveRun = false,
  onApply,
  onDismiss,
  autoFocus = true,
}: {
  agents: Agent[] | undefined;
  users: CompanyUsers;
  currentUserId: string | null | undefined;
  companyId: string | null | undefined;
  /** The task's creator, offered as "Assign to <name>" after "Assign to me". */
  requesterUserId: string | null | undefined;
  selectedAgentId: string | null | undefined;
  selectedUserId: string | null | undefined;
  hasActiveRun?: boolean;
  /** Called with a changed selection; recents are already tracked. */
  onApply: (next: AssigneeSelection) => void;
  /** Called when the current assignee is picked again (nothing to save). */
  onDismiss: () => void;
  autoFocus?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<(AssigneeSelection & { track?: () => void }) | null>(null);
  const recentAssigneeIds = useMemo(() => getRecentAssigneeIds(), []);
  const sortedAgents = useMemo(
    () => sortAgentsByRecency((agents ?? []).filter(isAgentTaskTarget), recentAssigneeIds),
    [agents, recentAssigneeIds],
  );
  const userLabelMap = useMemo(() => buildCompanyUserLabelMap(users), [users]);
  const otherUserOptions = useMemo(
    () => buildCompanyUserInlineOptions(users, { excludeUserIds: [currentUserId, requesterUserId] }),
    [users, currentUserId, requesterUserId],
  );
  const userLabel = (userId: string | null | undefined) => formatAssigneeUserLabel(userId, currentUserId, userLabelMap);
  const requesterLabel = formatUserLabel(requesterUserId, userLabelMap);
  const runningAgent = selectedAgentId ? agents?.find((agent) => agent.id === selectedAgentId) : undefined;

  const handoffResolvers: HandoffChipResolvers = useMemo(
    () => ({
      agentMap: new Map((agents ?? []).map((agent) => [agent.id, agent])),
      resolveUserLabel: (id) => userLabel(id),
    }),
    // userLabel closes over userLabelMap + currentUserId, both reflected here.
    [agents, userLabelMap, currentUserId],
  );
  const reassignInterruptCopy = useMemo(
    () => describeReassignInterrupt({ runningAgentName: runningAgent?.name ?? null }),
    [runningAgent?.name],
  );

  const selectedValue = selectedAgentId
    ? `agent:${selectedAgentId}`
    : selectedUserId
      ? `user:${selectedUserId}`
      : "";
  const apply = (next: AssigneeSelection, track?: () => void) => {
    track?.();
    onApply(next);
  };
  /** Apply a selection immediately, or stage it for confirmation while a run is live. */
  const select = (next: AssigneeSelection, track?: () => void) => {
    const nextValue = next.assigneeAgentId
      ? `agent:${next.assigneeAgentId}`
      : next.assigneeUserId
        ? `user:${next.assigneeUserId}`
        : "";
    if (nextValue === selectedValue) {
      onDismiss();
      return;
    }
    if (hasActiveRun) {
      setPending({ ...next, track });
      return;
    }
    apply(next, track);
  };

  if (pending) {
    return (
      <div className="space-y-2 p-1">
        <InterruptAssignConfirm
          copy={reassignInterruptCopy}
          to={{ agentId: pending.assigneeAgentId, userId: pending.assigneeUserId }}
          resolvers={handoffResolvers}
          onConfirm={() =>
            apply({ assigneeAgentId: pending.assigneeAgentId, assigneeUserId: pending.assigneeUserId }, pending.track)
          }
          onCancel={() => setPending(null)}
        />
      </div>
    );
  }

  // Grouped options (design surface 2): a board-users section and an agents
  // section, plus the "No assignee" reset. Agents stay recency-sorted within
  // their group via `sortedAgents`.
  const userOptions = [
    ...(currentUserId
      ? [{
          kind: "user" as const,
          value: `user:${currentUserId}`,
          userId: currentUserId,
          label: "Assign to me",
          searchText: userLabel(currentUserId) ?? "",
        }]
      : []),
    ...(requesterUserId && requesterUserId !== currentUserId
      ? [{
          kind: "user" as const,
          value: `user:${requesterUserId}`,
          userId: requesterUserId,
          label: requesterLabel ? `Assign to ${requesterLabel}` : "Assign to requester",
          searchText: requesterLabel ?? "requester",
        }]
      : []),
    ...otherUserOptions.map((option) => ({
      kind: "user" as const,
      value: option.id,
      userId: option.id.slice("user:".length),
      label: option.label,
      searchText: option.searchText ?? "",
    })),
  ];
  const agentOptions = sortedAgents.map((agent) => ({
    kind: "agent" as const,
    value: `agent:${agent.id}`,
    agent,
    label: agent.name,
    searchText: `${agent.name} ${agent.role} ${agent.title ?? ""}`,
  }));

  const matchesSearch = (label: string, searchText: string) => {
    if (!search.trim()) return true;
    return `${label} ${searchText}`.toLowerCase().includes(search.toLowerCase());
  };

  type OptionLike =
    | { kind: "none"; value: string; label: string; searchText: string }
    | (typeof userOptions)[number]
    | (typeof agentOptions)[number];

  const renderOption = (option: OptionLike) => (
    <button
      type="button"
      key={option.value || "__none__"}
      className={cn(
        "flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 text-left",
        option.value === selectedValue && "bg-accent",
      )}
      onClick={() => {
        if (option.kind === "agent") {
          select({ assigneeAgentId: option.agent.id, assigneeUserId: null }, () =>
            trackRecentAssignee(option.agent.id, companyId ?? undefined),
          );
        } else if (option.kind === "user") {
          select({ assigneeAgentId: null, assigneeUserId: option.userId }, () =>
            trackRecentAssigneeUser(option.userId, companyId ?? undefined),
          );
        } else {
          select({ assigneeAgentId: null, assigneeUserId: null });
        }
      }}
    >
      {option.kind === "agent" ? (
        <AgentAvatar agent={option.agent} size={16} className="shrink-0 h-3 w-3 text-muted-foreground"/>
      ) : option.kind === "user" ? (
        <User className="h-3 w-3 shrink-0 text-muted-foreground" />
      ) : null}
      <span className="min-w-0 flex-1 truncate">{option.label}</span>
      {option.value === selectedValue ? (
        <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-foreground" aria-hidden="true" />
      ) : null}
    </button>
  );

  const visibleUserOptions = userOptions.filter((option) => matchesSearch(option.label, option.searchText));
  const visibleAgentOptions = agentOptions.filter((option) => matchesSearch(option.label, option.searchText));
  const showNoAssigneeOption = matchesSearch("No assignee", "");
  const sectionHeader = (text: string) => (
    <div className="px-2 pb-0.5 pt-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      {text}
    </div>
  );

  return (
    <>
      {hasActiveRun ? (
        <div className="px-1 pt-1">
          <AssigneeRunningBanner copy={reassignInterruptCopy} />
        </div>
      ) : null}
      <input
        className="w-full px-2 py-1.5 text-xs bg-transparent outline-none border-b border-border mb-1 placeholder:text-muted-foreground/50"
        placeholder="Search assignees..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoFocus={autoFocus}
      />
      <div className="max-h-56 overflow-y-auto overscroll-contain">
        {showNoAssigneeOption
          ? renderOption({ kind: "none", value: "", label: "No assignee", searchText: "" })
          : null}
        {visibleAgentOptions.length > 0 ? (
          <>
            {sectionHeader("Agents")}
            {visibleAgentOptions.map((option) => renderOption(option))}
          </>
        ) : null}
        {visibleUserOptions.length > 0 ? (
          <>
            {sectionHeader("Board users")}
            {visibleUserOptions.map((option) => renderOption(option))}
          </>
        ) : null}
        {!showNoAssigneeOption && visibleAgentOptions.length === 0 && visibleUserOptions.length === 0 ? (
          <div className="px-2 py-2 text-xs text-muted-foreground">No matches.</div>
        ) : null}
      </div>
    </>
  );
}
