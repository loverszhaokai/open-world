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
 * Root ids to ask hierarchy context about, as chunks that change as little as
 * possible, so a growing window refetches only the chunk its new roots land
 * in. Window roots no chunk holds yet join a small trailing chunk (under
 * `smallChunk` roots) or start a new one; chunks whose roots all left the list
 * are dropped. The chunk count stays within `ceil(window / maxPerChunk) + 1`:
 * past that, the neighbouring pair with the fewest roots is merged, and if no
 * pair fits the window is cut afresh. Returns `chunks` itself when nothing
 * changes.
 */
export function planIssueHierarchyChunks(
  chunks: string[][],
  windowIds: string[],
  presentIds: ReadonlySet<string>,
  maxPerChunk: number,
  smallChunk = 150,
): string[][] {
  const windowUnique = [...new Set(windowIds)];
  const kept = chunks.filter((chunk) => chunk.some((id) => presentIds.has(id)));
  const known = new Set(kept.flat());
  const missing = windowUnique.filter((id) => !known.has(id));
  if (missing.length === 0 && kept.length === chunks.length) return chunks;

  const next = [...kept];
  let start = 0;
  const last = next.at(-1);
  if (missing.length > 0 && last && last.length < smallChunk) {
    const room = Math.max(0, Math.min(smallChunk, maxPerChunk) - last.length);
    next[next.length - 1] = [...last, ...missing.slice(0, room)].sort();
    start = room;
  }
  for (; start < missing.length; start += maxPerChunk) {
    next.push(missing.slice(start, start + maxPerChunk).sort());
  }

  const limit = Math.ceil(windowUnique.length / maxPerChunk) + 1;
  while (next.length > limit) {
    let best = -1;
    for (let index = 0; index + 1 < next.length; index += 1) {
      const size = next[index]!.length + next[index + 1]!.length;
      if (size <= maxPerChunk && (best < 0 || size < next[best]!.length + next[best + 1]!.length)) best = index;
    }
    if (best < 0) {
      const fresh: string[][] = [];
      for (let from = 0; from < windowUnique.length; from += maxPerChunk) {
        fresh.push(windowUnique.slice(from, from + maxPerChunk).sort());
      }
      return fresh;
    }
    next.splice(best, 2, [...next[best]!, ...next[best + 1]!].sort());
  }
  return next;
}
