import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, cp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { deliverReport, validateVisual } from "./deliver.mjs";

const env = { PAPERCLIP_API_URL: "http://localhost/api/", PAPERCLIP_API_KEY: "test", PAPERCLIP_RUN_ID: "run" };
// Visual layers must carry the report-generator page skeleton (PEN-1988): toolbar `id="view"` + `id="toc"` nav.
const rendered = (body) => `<body><div class="toolbar"><select id="view"><option value="analysis">完整分析</option></select></div><main id="content">${body}</main><nav id="toc" aria-label="报告目录"></nav></body>`;
const spec = { issueId: "issue", key: "report", expectedRevisionId: "rev", html: rendered("<h1>Diagram</h1>") };
const hash = createHash("sha256").update(spec.html).digest("hex");
// Resource/link lint fixtures are fragments, not renderer output; exercise the lint alone.
const lint = (html) => validateVisual(html, { allowHandwritten: "lint fixture" });
const binding = { documentRevisionId: "rev", attachmentId: "attachment", attachmentSha256: hash, version: "v1", kind: "html" };
const doc = { key: "report", companyId: "company", issueId: "issue", latestRevisionId: "rev", format: "markdown", body: "Complete evidence", title: "Report", presentation: null, presentationStale: false };
function harness(initial = doc, options = {}) {
  let current = initial && structuredClone(initial);
  const calls = [];
  const request = async (url, init) => {
    calls.push([init.method ?? "GET", url, init.body]);
    assert.equal(init.headers["X-Paperclip-Run-Id"], "run");
    if (url.includes("/content?")) return new Response(options.badBytes ? "tampered" : spec.html, { status: options.missingBytes ? 404 : 200 });
    if (url.endsWith("/presentation")) {
      if (options.bindStatus) return new Response(null, { status: options.bindStatus });
      const payload = JSON.parse(init.body);
      assert.equal(payload.baseVersion, current.presentation?.version ?? null);
      current.presentation = { ...binding, documentRevisionId: payload.documentRevisionId };
      current.presentationStale = false;
      const receipt = structuredClone(current.presentation);
      options.afterBind?.(current);
      return Response.json(receipt);
    }
    if (url.endsWith("/attachments")) {
      if (init.method === "GET") return Response.json(options.existingAttachment ? [{ id: "attachment", sha256: hash, contentType: "text/html" }] : []);
      assert.ok(init.body instanceof FormData);
      return Response.json({ id: "attachment", sha256: options.badUpload ? "wrong" : hash });
    }
    if (init.method === "PUT") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.baseRevisionId, current?.latestRevisionId ?? null);
      current = { ...doc, ...payload, latestRevisionId: "new-rev", key: options.redirect ? "report-2" : "report" };
      return Response.json(current);
    }
    return current ? Response.json(current) : new Response(null, { status: 404 });
  };
  return { request, calls };
}

test("dry run is offline, requires explicit revision and both layers for new reports", async () => {
  const request = () => { throw new Error("network"); };
  assert.equal((await deliverReport(spec, { request })).dryRun, true);
  for (const bad of [{ ...spec, expectedRevisionId: undefined }, { ...spec, html: "" }, { ...spec, expectedRevisionId: null }, { ...spec, markdown: "" }]) {
    await assert.rejects(deliverReport(bad, { request }));
  }
  assert.equal((await deliverReport({ ...spec, expectedRevisionId: null, title: "New", markdown: "Full body" }, { request })).dryRun, true);
});
test("visual layer must be report-generator output unless --allow-handwritten=<reason> (PEN-1988)", () => {
  assert.throws(() => validateVisual("<h1>Diagram</h1>"), /not report-generator output/);
  assert.throws(() => validateVisual('<nav id="toc"></nav>'), /not report-generator output/);
  for (const empty of ["", "  ", null, undefined]) assert.throws(() => validateVisual("<h1>Diagram</h1>", { allowHandwritten: empty }), /not report-generator output/);
  assert.doesNotThrow(() => validateVisual("<h1>Diagram</h1>", { allowHandwritten: "python3 missing in sandbox" }));
  assert.doesNotThrow(() => validateVisual(spec.html));
});
test("visual lint rejects external dependencies", () => {
  assert.throws(() => lint('<script src="https://cdn.invalid/chart.js"></script>'), /Bundle/);
  assert.throws(() => lint("x".repeat(2 * 1024 * 1024 + 1)), /2 MiB/);
  assert.doesNotThrow(() => lint('<button onclick="this.textContent=2">1</button>'));
  for (const html of ['<img src="chart.png">', '<img src=/chart.png>', '<style>p{background:url(./chart.png)}</style>', '<img srcset="chart.png 2x">']) {
    assert.throws(() => lint(html), /Bundle/);
  }
  assert.doesNotThrow(() => lint('<a href="#details">Details</a><img src="data:image/png;base64,AA=="><style>p{background:url(data:image/png;base64,AA==)}</style>'));
  // The lint also applies to rendered pages.
  assert.throws(() => validateVisual(rendered('<script src="https://cdn.invalid/chart.js"></script>')), /Bundle/);
});
test("visual lint allows only explicit HTTPS Growth links on <a href> (PEN-1601)", () => {
  const rel = 'target="_blank" rel="noopener noreferrer"';
  for (const html of [
    `<a href="https://growth.nb-internal.com/labs/adjust?days=7&amp;appid=newsbreak" ${rel}>Growth</a>`,
    `<A HREF='https://GROWTH.nb-internal.com/entity/campaign/facebook/1' TARGET=_BLANK REL="noreferrer noopener">x</A>`,
    `<a ${rel} href=https://growth.nb-internal.com:443/>x</a>`,
    `<svg><a href="https://growth.nb-internal.com/" ${rel}><text>x</text></a></svg>`,
    `<a href="https://growth.nb-internal.com/" ${rel} title="a > b">x</a><a href="#top">top</a>`,
    `<a href="https://static.particlenews.com/nova/assets/1/abc.mp4" ${rel}>video</a>`,
    `<a href='https://STATIC.particlenews.com/a.png?x=1&amp;y=2' TARGET=_blank REL="noopener noreferrer">img</a>`,
  ]) assert.doesNotThrow(() => lint(html), html);
  for (const href of [
    "http://growth.nb-internal.com/", "javascript:alert(1)", "data:text/html,<b>x</b>", "//growth.nb-internal.com/", "/labs/adjust",
    "https://growth.nb-internal.com.evil.invalid/", "https://evilgrowth.nb-internal.com/", "https://x.growth.nb-internal.com/",
    "https://growth.nb-internal.com./", "https://evil.invalid/?u=https://growth.nb-internal.com/", "https://growth.nb-internal.com@evil.invalid/",
    "https://user:pw@growth.nb-internal.com/", "https://growth.nb-internal.com:8443/", "https://growth.nb-internal.com&#64;evil.invalid/",
    "https://static.particlenews.com.evil/", "https://xstatic.particlenews.com/", "https://x.static.particlenews.com/", "http://static.particlenews.com/a.mp4",
    "https://static.particlenews.com./", "https://static.particlenews.com@evil.invalid/", "https://user:pw@static.particlenews.com/", "https://static.particlenews.com:8443/",
    "https://particlenews.com/", "https://evil.invalid/?u=https://static.particlenews.com/",
    "https&#58;//growth.nb-internal.com/", "http://172.31.26.17:5101/", "https://172.31.26.17/", "",
  ]) assert.throws(() => lint(`<a href="${href}" ${rel}>x</a>`), /Visual links|character references/, href);
  for (const html of [
    '<a href="https://growth.nb-internal.com/">x</a>', '<a href="https://growth.nb-internal.com/" target="_blank">x</a>',
    '<a href="https://growth.nb-internal.com/" target="_blank" rel="noopener">x</a>', '<a href="https://growth.nb-internal.com/" target="_self" rel="noopener noreferrer">x</a>',
  ]) assert.throws(() => lint(html), /target="_blank" rel="noopener noreferrer"/, html);
  assert.throws(() => lint(`<a href="#a" href="https://evil.invalid/" ${rel}>x</a>`), /more than one href/);
  // Only <a href> is widened: resources, CSS and other link-bearing tags stay data:/# only.
  for (const html of [
    '<img src="https://static.particlenews.com/x.png">', '<video src="https://static.particlenews.com/x.mp4"></video>', '<img src="https://growth.nb-internal.com/x.png">', '<script src="https://growth.nb-internal.com/x.js"></script>',
    '<link rel="stylesheet" href="https://growth.nb-internal.com/x.css">', '<style>p{background:url(https://growth.nb-internal.com/x.png)}</style>',
    '<style>@import "https://growth.nb-internal.com/x.css";</style>', '<img srcset="https://growth.nb-internal.com/x.png 2x">',
    '<video poster="https://growth.nb-internal.com/x.png"></video>', '<area href="https://growth.nb-internal.com/">',
    '<a-link href="https://growth.nb-internal.com/">x</a-link>', '<script>img.src = "https://growth.nb-internal.com/x.png"</script>',
    `<a href="https://growth.nb-internal.com/" ${rel} style="background:url(https://evil.invalid/x.png)">x</a>`,
  ]) assert.throws(() => lint(html), /Bundle/, html);
});
test("new report saves full Markdown then uploads, binds saved revision and reads back bytes", async () => {
  const h = harness(null);
  const result = await deliverReport({ ...spec, expectedRevisionId: null, title: "New", markdown: "Full evidence and sources" }, { ...h, env, apply: true });
  assert.equal(result.verified, true);
  assert.equal(result.documentRevisionId, "new-rev");
  assert.deepEqual(h.calls.map(c => c[0]), ["GET", "PUT", "GET", "POST", "PUT", "GET", "GET"]);
});
test("body update binds new revision and reuses identical uploaded visual", async () => {
  const h = harness(doc, { existingAttachment: true });
  const result = await deliverReport({ ...spec, markdown: "Updated full evidence" }, { ...h, env, apply: true });
  assert.equal(result.documentRevisionId, "new-rev");
  assert.equal(h.calls.some(c => c[0] === "POST"), false);
});
test("matching binding is still read back and byte-verified without mutation", async () => {
  const h = harness({ ...doc, presentation: binding });
  const result = await deliverReport(spec, { ...h, env, apply: true });
  assert.equal(result.unchanged, true);
  assert.deepEqual(h.calls.map(c => c[0]), ["GET", "GET", "GET"]);
});
test("explicit unbind version is retained in binding CAS", async () => {
  const h = harness({ ...doc, presentation: { ...binding, attachmentId: null, attachmentSha256: null, version: "unbind-v2" } });
  assert.equal((await deliverReport(spec, { ...h, env, apply: true })).verified, true);
});
for (const [name, change] of Object.entries({
  missing: d => { d.presentation = null; },
  stale: d => { d.presentationStale = true; },
  revision: d => { d.latestRevisionId = "raced"; },
  hash: d => { d.presentation.attachmentSha256 = "wrong"; },
  version: d => { d.presentation.version = "raced"; },
  attachment: d => { d.presentation.attachmentId = "other"; },
  body: d => { d.body = "truncated"; },
})) test(`read-back rejects ${name} mismatch`, async () => {
  const h = harness(doc, { afterBind: change });
  await assert.rejects(deliverReport(spec, { ...h, env, apply: true }), /incomplete|differs/);
});
for (const failure of ["badBytes", "missingBytes", "badUpload"]) test(`rejects ${failure}`, async () => {
  const h = harness(doc, { [failure]: true });
  await assert.rejects(deliverReport(spec, { ...h, env, apply: true }), /incomplete|mismatch/);
});
for (const status of [403, 409, 500]) test(`binding ${status} stops without retry or success`, async () => {
  const h = harness(doc, { bindStatus: status });
  await assert.rejects(deliverReport(spec, { ...h, env, apply: true }), new RegExp(String(status)));
  assert.equal(h.calls.filter(c => c[1].endsWith("/presentation")).length, 1);
});
test("stale manifest and locked document fail before writes; creation cannot overwrite", async () => {
  for (const [initial, input] of [[{ ...doc, latestRevisionId: "other" }, spec], [{ ...doc, lockedAt: "now" }, spec], [doc, { ...spec, expectedRevisionId: null, title: "New", markdown: "Full" }]]) {
    const h = harness(initial);
    await assert.rejects(deliverReport(input, { ...h, env, apply: true }));
    assert.deepEqual(h.calls.map(c => c[0]), ["GET"]);
  }
});
test("locked write redirection cannot bind a different report", async () => {
  const h = harness(doc, { redirect: true });
  await assert.rejects(deliverReport({ ...spec, markdown: "Changed" }, { ...h, env, apply: true }), /redirected/);
  assert.equal(h.calls.length, 2);
});
test("copied runtime skill runs from an unrelated cwd with no repository dependencies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "report-skill-"));
  try {
    await cp(new URL("../../skills/paperclip", import.meta.url), join(dir, "skill"), { recursive: true });
    await writeFile(join(dir, "report.html"), spec.html);
    await writeFile(join(dir, "report.md"), "Full report");
    await writeFile(join(dir, "manifest.json"), JSON.stringify([{ ...spec, expectedRevisionId: null, title: "New", htmlPath: "report.html", markdownPath: "report.md" }]));
    const output = execFileSync(process.execPath, [join(dir, "skill/scripts/deliver-report.mjs"), join(dir, "manifest.json")], { cwd: tmpdir(), encoding: "utf8" });
    assert.equal(JSON.parse(output).sha256, hash);
    const guide = await readFile(join(dir, "skill/references/issue-documents.md"), "utf8");
    assert.doesNotMatch(guide, /Optional revision-bound|\.\.\/\.\.\/\.\.\//);
    assert.match(await readFile(join(dir, "skill/SKILL.md"), "utf8"), /Report artifacts default to two layers/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
