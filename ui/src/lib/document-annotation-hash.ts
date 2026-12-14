export interface DocumentAnnotationHashTarget {
  documentKey: string;
  threadId: string | null;
  commentId: string | null;
  /**
   * Pane size request for the document tab.
   *
   * - `full` (LOOA-2181): explicitly ask for the maximized (full-size)
   *   properties pane. Since PEN-2181 this is also the default for every
   *   document link, so plain `#document-<key>` behaves the same way.
   * - `panel` (PEN-2181): opt out — open the document in the docked side
   *   pane at its current size. Reserved for links rendered inside the pane
   *   that must not resize it; no product link emits it yet. Note the classic
   *   `IssueDocumentsSection` resolves `#document-<key>` with a plain prefix
   *   slice, so links rendered there must stay query-free.
   */
  viewer: "full" | "panel" | null;
}

const DOCUMENT_HASH_PREFIX = "#document-";

function parseViewer(value: string | null): DocumentAnnotationHashTarget["viewer"] {
  return value === "full" || value === "panel" ? value : null;
}

export function parseDocumentAnnotationHash(hash: string): DocumentAnnotationHashTarget | null {
  if (!hash.startsWith(DOCUMENT_HASH_PREFIX)) return null;
  const stripped = hash.slice(DOCUMENT_HASH_PREFIX.length);
  const [rawKey, ...rest] = stripped.split("&");
  if (!rawKey) return null;
  let documentKey: string;
  try {
    documentKey = decodeURIComponent(rawKey);
  } catch {
    return null;
  }
  if (!documentKey) return null;
  const params = new URLSearchParams(rest.join("&"));
  const threadId = params.get("thread");
  const commentId = params.get("comment");
  return {
    documentKey,
    threadId: threadId && threadId.length > 0 ? threadId : null,
    commentId: commentId && commentId.length > 0 ? commentId : null,
    viewer: parseViewer(params.get("viewer")),
  };
}

export function buildDocumentAnnotationHash(
  target: Omit<DocumentAnnotationHashTarget, "viewer"> & { viewer?: DocumentAnnotationHashTarget["viewer"] },
): string {
  const params = new URLSearchParams();
  if (target.threadId) params.set("thread", target.threadId);
  if (target.commentId) params.set("comment", target.commentId);
  if (target.viewer) params.set("viewer", target.viewer);
  const qs = params.toString();
  const encodedKey = encodeURIComponent(target.documentKey);
  return qs ? `${DOCUMENT_HASH_PREFIX}${encodedKey}&${qs}` : `${DOCUMENT_HASH_PREFIX}${encodedKey}`;
}
