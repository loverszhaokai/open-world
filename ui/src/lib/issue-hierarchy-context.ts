import type { Issue } from "@paperclipai/shared";

/** Context never promotes an unrelated or orphaned automated task to a result. */
/**
 * `descendants: false` keeps only ancestors, for lists that already hold every
 * child and must not re-add sub-tasks hidden by a client-side filter.
 */
export function includeIssueHierarchyContext(
  matches: Issue[],
  context: Issue[],
  { descendants = true }: { descendants?: boolean } = {},
): Issue[] {
  const byId = new Map([...context, ...matches].map((issue) => [issue.id, issue]));
  const result = new Map(matches.map((issue) => [issue.id, issue]));
  for (const match of matches) {
    const visited = new Set([match.id]);
    let parentId = match.parentId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      result.set(parent.id, parent);
      parentId = parent.parentId;
    }
  }
  if (!descendants) return [...result.values()];
  // Descendants are rooted at matches, not at contextual ancestors.
  const descendantIds = new Set(matches.map((issue) => issue.id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const issue of context) {
      if (!descendantIds.has(issue.id) && issue.parentId && descendantIds.has(issue.parentId)) {
        descendantIds.add(issue.id);
        result.set(issue.id, issue);
        changed = true;
      }
    }
  }
  return [...result.values()];
}

/**
 * Until the hierarchy context covers a row, a sub-task whose parent is not in
 * the list would render as a root and then jump under its parent. Hold back
 * each such subtree (its topmost loaded node has a parent that is missing and
 * is not covered); rows already placed under a loaded parent stay.
 */
export function withholdUnplacedSubtasks(items: Issue[], coveredRootIds: ReadonlySet<string>): Issue[] {
  const byId = new Map(items.map((issue) => [issue.id, issue]));
  const withheldByTop = new Map<string, boolean>();
  const isWithheld = (issue: Issue) => {
    const visited = new Set<string>();
    let top = issue;
    while (top.parentId && byId.has(top.parentId) && !visited.has(top.id)) {
      visited.add(top.id);
      top = byId.get(top.parentId)!;
    }
    let withheld = withheldByTop.get(top.id);
    if (withheld === undefined) {
      withheld = Boolean(top.parentId) && !byId.has(top.parentId!) && !coveredRootIds.has(top.id);
      withheldByTop.set(top.id, withheld);
    }
    return withheld;
  };
  return items.filter((issue) => !isWithheld(issue));
}

/**
 * Root ids to ask hierarchy context about, as stable chunks. Chunks are only
 * appended (with the window roots no chunk holds yet, at most `maxPerChunk`
 * each) or dropped once none of their roots is in the list any more, so a
 * growing window fetches only its new roots. Returns `chunks` itself when
 * nothing changes.
 */
export function planIssueHierarchyChunks(
  chunks: string[][],
  windowIds: string[],
  presentIds: ReadonlySet<string>,
  maxPerChunk: number,
): string[][] {
  const kept = chunks.filter((chunk) => chunk.some((id) => presentIds.has(id)));
  const known = new Set(kept.flat());
  const missing = [...new Set(windowIds)].filter((id) => !known.has(id));
  if (missing.length === 0 && kept.length === chunks.length) return chunks;
  const added: string[][] = [];
  for (let start = 0; start < missing.length; start += maxPerChunk) {
    added.push(missing.slice(start, start + maxPerChunk).sort());
  }
  return [...kept, ...added];
}
