import { useMemo, useState } from "react";
import type { Project } from "@paperclipai/shared";
import { getRecentProjectIds } from "../../lib/recent-projects";
import { orderItemsBySelectedAndRecent } from "../../lib/recent-selections";
import { cn } from "../../lib/utils";
import { ProjectTile } from "../ProjectTile";

/**
 * Searchable project list shared by the properties-panel Project picker and the
 * project chip under the task title, so both offer the same options in the same
 * order: No project, the selected project, recently used projects, then the rest.
 * Mounted only while its popover is open, so recents are read fresh per open.
 */
export function ProjectPickerOptions({
  projects,
  selectedProjectId,
  onSelect,
  autoFocus = true,
  hasSubtasks = false,
}: {
  projects: Project[];
  selectedProjectId: string | null;
  onSelect: (projectId: string | null, includeSubtasks?: boolean) => void;
  autoFocus?: boolean;
  hasSubtasks?: boolean;
}) {
  const [includeSubtasks, setIncludeSubtasks] = useState(false);
  const [search, setSearch] = useState("");
  const recentProjectIds = useMemo(() => getRecentProjectIds(), []);
  const options = orderItemsBySelectedAndRecent(
    [
      { id: "", kind: "none" as const, name: "No project" },
      ...projects.map((project) => ({
        id: project.id,
        kind: "project" as const,
        project,
        name: project.name,
      })),
    ],
    selectedProjectId ?? "",
    recentProjectIds,
  );
  const query = search.trim().toLowerCase();

  return (
    <>
      {hasSubtasks && (
        <label className="flex items-center gap-2 px-2 py-1.5 text-xs">
          <input type="checkbox" checked={includeSubtasks} onChange={(event) => setIncludeSubtasks(event.target.checked)} />
          Also update subtasks you can access (including nested tasks)
        </label>
      )}
      <input
        className="w-full px-2 py-1.5 text-xs bg-transparent outline-none border-b border-border mb-1 placeholder:text-muted-foreground/50"
        placeholder="Search projects..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoFocus={autoFocus}
      />
      <div className="max-h-48 overflow-y-auto overscroll-contain">
        {options
          .filter((option) => !query || option.name.toLowerCase().includes(query))
          .map((option) => (
            <button
              type="button"
              key={option.id || "__none__"}
              className={cn(
                "flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 whitespace-nowrap",
                option.id === (selectedProjectId ?? "") && "bg-accent",
              )}
              onClick={() => {
                const projectId = option.kind === "project" ? option.project.id : null;
                if (hasSubtasks && includeSubtasks) onSelect(projectId, true);
                else onSelect(projectId);
              }}
            >
              {option.kind === "project" ? (
                <ProjectTile
                  color={option.project.color ?? null}
                  icon={option.project.icon ?? null}
                  size="xs"
                />
              ) : null}
              {option.name}
            </button>
          ))}
      </div>
    </>
  );
}
