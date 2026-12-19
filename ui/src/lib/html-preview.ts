/** HTML previews are documents, never nodes in the Paperclip DOM. */
export function isHtmlPreview(contentType: string | null | undefined, filename: string | null | undefined) {
  const type = contentType?.toLowerCase().split(";")[0].trim();
  return type === "text/html" || type === "application/xhtml+xml" || /\.html?$/i.test(filename ?? "");
}

// Inline scripts support self-contained reports/charts. No origin privileges,
// external scripts, API calls, forms, embeds, or remote subresources are granted.
// Multiple CSPs intersect; artifact markup cannot loosen this first policy.
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Hosts the trusted page opens in a new tab when an artifact link is clicked (PEN-1601).
 * Keep in sync with LINK_HOSTS in skills/paperclip/scripts/deliver-report.mjs (authoring lint). */
export const HTML_PREVIEW_LINK_HOSTS: readonly string[] = ["growth.nb-internal.com", "static.particlenews.com"];
export const HTML_PREVIEW_ESCAPE = "paperclip:html-preview-escape";
export const HTML_PREVIEW_OPEN_LINK = "paperclip:html-preview-open-link";

/** Exact HTTPS allowlist check for a link an artifact asked the host to open.
 * Returns the normalized URL, or null for anything else (other schemes, ports,
 * credentials, look-alike or trailing-dot hosts, relative or oversized input). */
export function htmlPreviewLinkTarget(href: unknown): string | null {
  if (typeof href !== "string" || href.length > 4096) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  return HTML_PREVIEW_LINK_HOSTS.includes(url.hostname) ? url.href : null;
}

/** In-app paths an artifact may ask the host to open (PEN-2413). Relative, no query, one optional
 * #fragment. Keep in sync with IN_APP_PATH in skills/paperclip/scripts/deliver-report.mjs and
 * in_app_path() in the report-generator skill's scripts/render.py. */
const IN_APP_PATH = /^\/PEN\/(?:issues|projects|skills)\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*(?:#[A-Za-z0-9._~-]+)?$/;

/** Returns the same-origin URL for an in-app path, or null. Rejects `.`/`..` segments, query,
 * encoded slashes (`%` is outside the charset), `//`, `/\\`, and oversized input. */
export function htmlPreviewInAppTarget(href: unknown, origin: string = window.location.origin): string | null {
  if (typeof href !== "string" || href.length > 4096 || !IN_APP_PATH.test(href)) return null;
  if (href.split("#")[0].split("/").some((segment) => segment === "." || segment === "..")) return null;
  return origin + href;
}

// Runs in the artifact frame before its markup. The sandbox has no popup or
// navigation rights, so clicked absolute https links and in-app /PEN/… paths are handed to the trusted
// host, which re-validates them (artifact scripts can post anything).
const LINK_BROKER = `<script>addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.defaultPrevented&&!e.isComposing)parent.parent.postMessage({type:"${HTML_PREVIEW_ESCAPE}"},"*")});addEventListener("click",function(e){var t=e.target,a=t&&t.closest&&t.closest("a[href]");if(!a)return;var h=a.getAttribute("href"),u;try{u=new URL(h)}catch(_){if(!/^\\/[^\\/\\\\]/.test(h))return;u=0}if(u&&u.protocol!=="https:")return;e.preventDefault();parent.parent.postMessage({type:"${HTML_PREVIEW_OPEN_LINK}",href:h},"*")},true)</script>`;

export function htmlPreviewDocument(html: string) {
  // Install the policy before ANY untrusted markup is parsed. Do not parse the
  // artifact in the host document (even detached DOMs can load resources).
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"><meta name="referrer" content="no-referrer">${LINK_BROKER}</head><body>${html}</body></html>`;
}

/** A trusted outer document constrains navigation of the untrusted inner frame.
 * CSP on the artifact alone does not block location.replace() on its own frame.
 * srcdoc is permitted with frame-src 'none', but remote frame navigations are not.
 * Both frames have opaque origins, so the artifact cannot change the wrapper.
 */
export function htmlPreviewSandboxDocument(html: string) {
  const inner = htmlPreviewDocument(html)
    .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"><meta name="referrer" content="no-referrer"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe title="Interactive HTML content" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${inner}"></iframe></body></html>`;
}
