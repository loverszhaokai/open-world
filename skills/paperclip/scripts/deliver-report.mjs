import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";

/** Link hosts the Paperclip UI opens in a new tab (ui/src/lib/html-preview.ts HTML_PREVIEW_LINK_HOSTS). */
export const LINK_HOSTS = ["growth.nb-internal.com", "static.particlenews.com"];
/** In-app paths the host opens on an artifact's behalf (ui/src/lib/html-preview.ts htmlPreviewInAppTarget, PEN-2413).
 * Relative only, no query, one optional #fragment, no `.`/`..` segments. */
const IN_APP_PATH = /^\/PEN\/(?:issues|projects|skills)\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*(?:#[A-Za-z0-9._~-]+)?$/;
export const isInAppPath = (href) => IN_APP_PATH.test(href) && !href.split("#")[0].split("/").some((s) => s === "." || s === "..");
const ANCHOR_TAG = /<a(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function checkLink(href, attributes) {
  // In-app paths are brokered by the host (no target/rel needed); anything else relative is rejected below.
  if (isInAppPath(href)) return;
  // Character references could hide a different URL from this regex lint; only &amp; is decoded.
  if (/&(?!amp;)/i.test(href)) throw new Error(`Link href must not use character references other than &amp;: ${href}`);
  let url;
  try { url = new URL(href.replaceAll("&amp;", "&")); } catch { url = null; }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || !LINK_HOSTS.includes(url.hostname)) {
    throw new Error(`Visual links must be https://${LINK_HOSTS.join(" or https://")} (no credentials or port); put other links in Markdown: ${href}`);
  }
  const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/);
  if ((attributes.get("target") ?? "").trim().toLowerCase() !== "_blank" || !rel.includes("noopener") || !rel.includes("noreferrer")) {
    throw new Error(`Visual links require target="_blank" rel="noopener noreferrer": ${href}`);
  }
}

/** Page skeleton emitted by the report-generator skill's templates/report.html (toc + reading-mode switcher). */
export const RENDERER_MARKERS = ['id="toc"', 'id="view"'];

export function isRenderedByReportGenerator(html) {
  return RENDERER_MARKERS.every((marker) => html.includes(marker));
}

export function validateVisual(html, { allowHandwritten = null } = {}) {
  if (typeof html !== "string" || !html.trim()) throw new Error("Report requires a nonempty HTML visual layer");
  if (!isRenderedByReportGenerator(html) && !(typeof allowHandwritten === "string" && allowHandwritten.trim())) {
    throw new Error("Visual layer is not report-generator output; render it with that skill (report.json → validate.py → render.py), or pass --allow-handwritten=<reason> only when the renderer is absent or cannot run");
  }
  if (Buffer.byteLength(html) > 2 * 1024 * 1024) throw new Error("Visual exceeds 2 MiB");
  // Authoring lint only. The opaque-origin sandbox/CSP and the UI's link
  // allowlist own security; this lint cannot control what scripts do at runtime.
  // <a href> may point at an allowlisted HTTPS host; that href is then removed
  // from the resource scan below. Everything else stays data:/# only.
  html = html.replace(ANCHOR_TAG, (tag, attrs) => {
    const hrefs = [...attrs.matchAll(ATTRIBUTE)].filter((m) => m[1].toLowerCase() === "href");
    if (hrefs.length > 1) throw new Error("Link has more than one href");
    const href = hrefs[0] && (hrefs[0][2] ?? hrefs[0][3] ?? hrefs[0][4] ?? "");
    if (href === undefined || href.trim().startsWith("#")) return tag;
    checkLink(href.trim(), new Map([...attrs.matchAll(ATTRIBUTE)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? ""])));
    return `<a${attrs.slice(0, hrefs[0].index)}${attrs.slice(hrefs[0].index + hrefs[0][0].length)}>`;
  });
  const resourceUrls = [...html.matchAll(/\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
  const cssUrls = [...html.matchAll(/url\(\s*["']?\s*([^)'"\s]+)["']?\s*\)/gi)].map((match) => match[1]);
  if (/\b(?:srcset|poster)\s*=|@import\b/i.test(html) ||
      [...resourceUrls, ...cssUrls].some((url) => !/^(?:data:|#)/i.test(url.trim()))) {
    throw new Error("Bundle resources inline or as data URIs; put external source links in Markdown (srcset/poster unsupported)");
  }
}

function verifyDocument(doc, spec) {
  if (doc.key !== spec.key) throw new Error("Document key changed or locked write redirected; refusing to bind");
  if (!doc.latestRevisionId || !doc.companyId || !doc.issueId || doc.format !== "markdown" || !doc.body?.trim()) {
    throw new Error("Incomplete Markdown document receipt");
  }
  if (spec.markdown !== undefined && doc.body !== spec.markdown) throw new Error("Saved Markdown differs from requested report");
  if (spec.title !== undefined && doc.title !== spec.title) throw new Error("Saved title differs from requested report");
}

export function verifyReport(doc, { revisionId, hash, attachmentId, version }) {
  const p = doc.presentation;
  if (doc.latestRevisionId !== revisionId || doc.presentationStale || !p || p.kind !== "html" ||
      p.documentRevisionId !== revisionId || p.attachmentSha256 !== hash || !p.attachmentId || !p.version ||
      (attachmentId !== undefined && p.attachmentId !== attachmentId) ||
      (version !== undefined && p.version !== version)) {
    throw new Error("Report delivery incomplete: missing, stale or changed revision/hash/version binding; reconcile before retrying");
  }
}

/** Report-only completion gate. Ordinary draft document saves remain unchanged.
 * expectedRevisionId must be explicit: null creates, a revision updates/migrates.
 * No mutation is retried automatically, including ambiguous network outcomes.
 */
export async function deliverReport(spec, { apply = false, request = fetch, env = process.env } = {}) {
  if (!spec.issueId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(spec.key ?? "") ||
      !(spec.expectedRevisionId === null || (typeof spec.expectedRevisionId === "string" && spec.expectedRevisionId.trim()))) {
    throw new Error("Explicit issueId, key and expectedRevisionId required (null for creation)");
  }
  validateVisual(spec.html, { allowHandwritten: spec.allowHandwritten ?? null });
  if (spec.markdown !== undefined && (typeof spec.markdown !== "string" || !spec.markdown.trim())) throw new Error("Complete Markdown required");
  if (spec.expectedRevisionId === null && (!spec.markdown || !spec.title?.trim())) throw new Error("New reports require complete Markdown and title");
  const hash = createHash("sha256").update(spec.html).digest("hex");
  if (!apply) return { dryRun: true, issueId: spec.issueId, key: spec.key, revisionId: spec.expectedRevisionId, sha256: hash };
  const base = env.PAPERCLIP_API_URL?.replace(/\/$/, "").replace(/\/api$/, "");
  if (!base || !env.PAPERCLIP_API_KEY || !env.PAPERCLIP_RUN_ID) throw new Error("Paperclip API URL, key and run ID required");
  async function api(path, body, method = "GET", allowMissing = false) {
    const multipart = body instanceof FormData;
    const response = await request(`${base}/api${path}`, { method, headers: {
      Authorization: `Bearer ${env.PAPERCLIP_API_KEY}`, "X-Paperclip-Run-Id": env.PAPERCLIP_RUN_ID,
      ...(!multipart && body ? { "Content-Type": "application/json" } : {}),
    }, ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}) });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(`Paperclip ${method} ${path}: ${response.status}; stop and reconcile, no automatic retry`);
    return response.json();
  }
  const path = `/issues/${encodeURIComponent(spec.issueId)}/documents/${encodeURIComponent(spec.key)}`;
  let doc = await api(path, undefined, "GET", spec.expectedRevisionId === null);
  if ((doc?.latestRevisionId ?? null) !== spec.expectedRevisionId) throw new Error("Document revision changed; refresh the explicit manifest before continuing");
  if (doc?.lockedAt) throw new Error("Document is locked; report delivery does not unlock or redirect it");
  if (!doc || (spec.markdown !== undefined && doc.body !== spec.markdown) || (spec.title !== undefined && doc.title !== spec.title)) {
    doc = await api(path, { title: spec.title ?? doc?.title, body: spec.markdown ?? doc?.body,
      format: "markdown", baseRevisionId: spec.expectedRevisionId }, "PUT");
  }
  verifyDocument(doc, spec);
  const revisionId = doc.latestRevisionId;
  const body = doc.body;
  const title = doc.title;
  let presentation = doc.presentation;
  const unchanged = !doc.presentationStale && presentation?.attachmentSha256 === hash &&
    presentation?.documentRevisionId === revisionId && presentation?.attachmentId && presentation?.version;
  if (!unchanged) {
    const attachments = await api(`/issues/${encodeURIComponent(spec.issueId)}/attachments`);
    let attachment = attachments.find((a) => a.sha256 === hash && a.contentType?.split(";")[0] === "text/html");
    if (!attachment) {
      const data = new FormData();
      data.append("file", new Blob([spec.html], { type: "text/html" }), spec.filename ?? `${spec.key}-visual.html`);
      attachment = await api(`/companies/${encodeURIComponent(doc.companyId)}/issues/${encodeURIComponent(doc.issueId)}/attachments`, data, "POST");
    }
    if (!attachment.id || attachment.sha256 !== hash) throw new Error("Attachment receipt hash mismatch");
    presentation = await api(`${path}/presentation`, { documentRevisionId: revisionId,
      attachmentId: attachment.id, attachmentSha256: hash, baseVersion: doc.presentation?.version ?? null }, "PUT");
    if (presentation?.attachmentId !== attachment.id) throw new Error("Binding receipt attachment mismatch");
  }
  verifyReport({ ...doc, presentation, presentationStale: false }, { revisionId, hash });
  const confirmed = await api(path);
  verifyDocument(confirmed, { ...spec, markdown: body, title });
  verifyReport(confirmed, { revisionId, hash, attachmentId: presentation.attachmentId, version: presentation.version });
  // A valid metadata binding must also point to retrievable, exact bytes.
  const content = await request(`${base}/api/attachments/${encodeURIComponent(presentation.attachmentId)}/content?expectedSha256=${hash}`, {
    headers: { Authorization: `Bearer ${env.PAPERCLIP_API_KEY}`, "X-Paperclip-Run-Id": env.PAPERCLIP_RUN_ID },
  });
  if (!content.ok || createHash("sha256").update(Buffer.from(await content.arrayBuffer())).digest("hex") !== hash) {
    throw new Error("Report delivery incomplete: visual bytes unavailable or hash mismatch");
  }
  return { verified: true, unchanged: Boolean(unchanged), documentRevisionId: revisionId, presentation: confirmed.presentation };
}

export async function runCli(args = process.argv.slice(2)) {
  const [manifest, ...flags] = args;
  const handwritten = flags.find((flag) => flag.startsWith("--allow-handwritten="));
  const allowHandwritten = handwritten ? handwritten.slice("--allow-handwritten=".length) : null;
  if (!manifest || flags.some((flag) => flag !== "--apply" && !flag.startsWith("--allow-handwritten="))) {
    throw new Error("Usage: node deliver-report.mjs manifest.json [--apply] [--allow-handwritten=<reason>]");
  }
  if (handwritten && !allowHandwritten.trim()) throw new Error("--allow-handwritten needs a non-empty reason");
  const specs = JSON.parse(await readFile(manifest, "utf8"));
  if (!Array.isArray(specs) || !specs.length) throw new Error("Manifest must contain at least one report");
  for (const spec of specs) {
    const html = await readFile(resolve(dirname(manifest), spec.htmlPath), "utf8");
    const markdown = spec.markdownPath ? await readFile(resolve(dirname(manifest), spec.markdownPath), "utf8") : undefined;
    console.log(JSON.stringify(await deliverReport({ ...spec, html, markdown, allowHandwritten }, { apply: flags.includes("--apply") })));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runCli();
