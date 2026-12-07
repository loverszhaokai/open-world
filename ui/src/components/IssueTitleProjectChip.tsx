import { issueFacetPath } from "../lib/issue-facet-filters";
import { useState } from "react";
import type { Project } from "@paperclipai/shared";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { Link } from "@/lib/router";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ProjectPickerOptions } from "./issue-properties/project-picker-options";
import { ProjectTile } from "./ProjectTile";
import { cn, projectUrl } from "../lib/utils";

/**
 * Project name filters Tasks; the chevron edits the assignment, and the trailing
 * arrow opens the project page.
 *
 * Project reads as a tile plus a name, matching the project rows in the sidebar
 * and the Projects list. The tile stays neutral here on purpose: the eyebrow
 * already carries the status glyph's colour, and a second tinted swatch beside
 * it competes with the one signal that means something.
 */
export function IssueTitleProjectChip({
  projectId,
  project,
  projects,
  onChange,
  hasSubtasks = false,
}: {
  projectId: string | null;
  /** Display fields for the current project; falls back to a generic label. */
  project: Pick<Project, "id" | "name" | "icon" | "urlKey"> | null;
  projects: Project[];
  onChange: (projectId: string | null, includeSubtasks?: boolean) => void;
  hasSubtasks?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const name = projectId ? (project?.name ?? "Project") : "No project";

  return (
    <span className="inline-flex items-center gap-0.5 min-w-0">
      {projectId ? <Link
        to={issueFacetPath("projectId", projectId)}
        aria-label={`Filter tasks by project ${name}`}
        className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      ><ProjectTile size="xs" icon={project?.icon} /><span className="truncate">{name}</span></Link> : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={projectId ? `Change project (${name})` : "Set project"}
            aria-expanded={open}
            className={cn(
              "inline-flex items-center gap-1 text-xs text-muted-foreground rounded px-1 -mx-1 py-0.5 min-w-0 cursor-pointer",
              "hover:bg-accent/50 hover:text-foreground transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            {projectId ? <ChevronDown className="h-3 w-3" /> : <><ProjectTile size="xs" /><span className="truncate">{name}</span></>}
          </button>
        </PopoverTrigger>
        <PopoverContent className="p-1 w-fit min-w-(--sz-11rem)" align="start" collisionPadding={16}>
          <ProjectPickerOptions
            hasSubtasks={hasSubtasks}
            projects={projects}
            selectedProjectId={projectId}
            onSelect={(nextProjectId, includeSubtasks) => {
              setOpen(false);
              if (includeSubtasks) onChange(nextProjectId, true);
              else if (nextProjectId !== projectId) onChange(nextProjectId);
            }}
          />
        </PopoverContent>
      </Popover>
      {projectId ? (
        <Link
          to={project ? projectUrl(project) : `/projects/${projectId}`}
          aria-label={`Open project ${name}`}
          className="inline-flex items-center justify-center h-4 w-4 shrink-0 rounded hover:bg-accent/50 transition-colors text-muted-foreground hover:text-foreground"
        >
          <ArrowUpRight className="h-3 w-3" />
        </Link>
      ) : null}
    </span>
  );
}
