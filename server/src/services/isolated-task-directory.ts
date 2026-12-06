import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { parseObject } from "../adapters/utils.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

/** A repository-free sandbox task needs isolation, but has no Git base. */
export function shouldUseIsolatedTaskDirectory(input: {
  trustPreset: string;
  environmentDriver: string | null;
  mode: string;
  hasProjectWorkspace: boolean;
  projectWorkspaceId: string | null;
  workspaceStrategies: unknown[];
}): boolean {
  return input.trustPreset === "low_trust_review"
    && input.environmentDriver === "sandbox"
    && input.mode === "isolated_workspace"
    && !input.hasProjectWorkspace
    && !input.projectWorkspaceId
    // Never discard an explicit repository/branch requirement or setup hook.
    && input.workspaceStrategies.every((value) => Object.keys(parseObject(value)).length === 0);
}

/**
 * A later turn reusing a task directory that Paperclip created for this task
 * (for example by a fresh attempt), or that a subtask inherited from one of its
 * ancestors. It has no Git base, so an implicit isolated-mode default must not
 * turn it into a git_worktree request.
 */
export async function isRetainedIsolatedTaskDirectory(input: {
  workspace: {
    companyId: string; sourceIssueId: string | null; mode: string; strategyType: string; providerType: string;
    repoUrl: string | null; branchName: string | null; projectWorkspaceId: string | null; cwd: string | null;
  } | null;
  companyId: string;
  issueId: string;
  /** Same-company parent chain of issueId; a subtask may reuse an ancestor's directory. */
  ancestorIssueIds?: readonly string[];
}): Promise<boolean> {
  const workspace = input.workspace;
  const ownerIssueId = workspace?.sourceIssueId ?? null;
  if (!workspace?.cwd || workspace.companyId !== input.companyId || !ownerIssueId
    || (ownerIssueId !== input.issueId && !(input.ancestorIssueIds ?? []).includes(ownerIssueId))
    || workspace.mode !== "isolated_workspace" || workspace.strategyType !== "project_primary"
    || workspace.providerType !== "local_fs" || workspace.repoUrl || workspace.branchName || workspace.projectWorkspaceId) {
    return false;
  }
  const root = await realpath(resolvePaperclipInstanceRoot()).catch(() => null);
  if (!root) return false;
  const cwd = path.resolve(workspace.cwd);
  if (cwd === path.join(root, "isolated-workspaces", input.companyId, ownerIssueId)) return true;
  return path.dirname(cwd) === path.join(root, "isolated-workspace-attempts", input.companyId, ownerIssueId)
    && /^[a-zA-Z0-9_-]+$/.test(path.basename(cwd));
}

/** Stable across turns, separate from project roots and shared agent homes. */
export async function materializeIsolatedTaskDirectory(input: {
  companyId: string;
  issueId: string;
  attemptId?: string;
}): Promise<string> {
  // Files belong to the task, so reassignment preserves the same workspace.
  const identities = [input.companyId, input.issueId, ...(input.attemptId ? [input.attemptId] : [])];
  if (identities.some((value) => !/^[a-zA-Z0-9_-]+$/.test(value))) {
    throw new Error("Invalid isolated task workspace identity");
  }
  const root = resolvePaperclipInstanceRoot();
  await mkdir(root, { recursive: true });
  let cwd = await realpath(root);
  // A retry is a sibling namespace, never a descendant of the retained root.
  // An old copyback operation must not be able to overwrite its replacement.
  for (const segment of [input.attemptId ? "isolated-workspace-attempts" : "isolated-workspaces", ...identities]) {
    cwd = path.join(cwd, segment);
    await mkdir(cwd, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(cwd);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(cwd) !== cwd) {
      throw new Error("Isolated task workspace path is not a private directory");
    }
  }
  return cwd;
}
