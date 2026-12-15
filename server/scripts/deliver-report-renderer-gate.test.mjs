// PEN-1988: the two-layer report helper refuses hand-written visual layers.
// The visual layer must be report-generator output (templates/report.html emits
// both `id="toc"` and `id="view"`); `--allow-handwritten=<reason>` is the only
// bypass and needs a non-empty reason.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RENDERER_MARKERS,
  deliverReport,
  isRenderedByReportGenerator,
  runCli,
  isInAppPath,
  validateVisual,
} from "../../skills/paperclip/scripts/deliver-report.mjs";

// Skeleton as emitted by report-generator templates/report.html (toolbar view switcher + toc nav).
const rendered = '<!doctype html><html lang="zh-CN"><body data-view="analysis"><div class="toolbar js-only">'
  + '<label>阅读模式 <select id="view"><option value="analysis">完整分析</option></select></label></div>'
  + '<main id="content"><h1>报告</h1></main><nav id="toc" aria-label="报告目录"><ol><li><a href="#s1">1</a></li></ol></nav></body></html>';
// Shape of the PEN-1972 page: a complete, self-contained document authored by hand, no renderer skeleton.
const handwritten = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本周投放复盘</title>'
  + '<style>body{margin:0}</style><main><h1>本周投放复盘</h1><section><p>手写图解</p></section></main></html>';
const spec = { issueId: "issue", key: "report", expectedRevisionId: "rev" };
const offline = () => { throw new Error("network must not be touched"); };

const cleanup = new Set();
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of cleanup) await rm(dir, { recursive: true, force: true });
  cleanup.clear();
});

async function manifestDir(html) {
  const dir = await mkdtemp(join(tmpdir(), "deliver-report-gate-"));
  cleanup.add(dir);
  await writeFile(join(dir, "report.html"), html);
  await writeFile(join(dir, "report.md"), "Complete markdown body");
  await writeFile(join(dir, "manifest.json"), JSON.stringify([
    { ...spec, expectedRevisionId: null, title: "Report", htmlPath: "report.html", markdownPath: "report.md" },
  ]));
  return join(dir, "manifest.json");
}

describe("deliver-report renderer gate", () => {
  it("recognises the report-generator skeleton by both markers", () => {
    expect(RENDERER_MARKERS).toEqual(['id="toc"', 'id="view"']);
    expect(isRenderedByReportGenerator(rendered)).toBe(true);
    expect(isRenderedByReportGenerator(handwritten)).toBe(false);
    // One marker alone is not the renderer skeleton.
    expect(isRenderedByReportGenerator('<nav id="toc"></nav>')).toBe(false);
    expect(isRenderedByReportGenerator('<select id="view"></select>')).toBe(false);
  });

  it("rejects a hand-written visual layer", async () => {
    expect(() => validateVisual(handwritten)).toThrow(/not report-generator output/);
    await expect(deliverReport({ ...spec, html: handwritten }, { request: offline })).rejects.toThrow(/not report-generator output/);
  });

  it("accepts a hand-written visual layer only with a non-empty reason", async () => {
    expect(() => validateVisual(handwritten, { allowHandwritten: "python3 missing in sandbox" })).not.toThrow();
    const result = await deliverReport({ ...spec, html: handwritten, allowHandwritten: "python3 missing in sandbox" }, { request: offline });
    expect(result.dryRun).toBe(true);
    for (const empty of ["", "   ", null, undefined, 0, true]) {
      expect(() => validateVisual(handwritten, { allowHandwritten: empty }), String(empty)).toThrow(/not report-generator output/);
    }
  });

  it("accepts report-generator output without any flag and still lints it", async () => {
    expect(() => validateVisual(rendered)).not.toThrow();
    expect((await deliverReport({ ...spec, html: rendered }, { request: offline })).dryRun).toBe(true);
    // The renderer skeleton does not switch off the resource lint.
    expect(() => validateVisual(rendered.replace("<main", '<script src="https://cdn.invalid/x.js"></script><main'))).toThrow(/Bundle/);
    // The bypass does not switch it off either.
    expect(() => validateVisual('<img src="https://cdn.invalid/x.png">', { allowHandwritten: "renderer absent" })).toThrow(/Bundle/);
  });

  it("CLI: hand-written manifest is refused, passes with a reason, refused with an empty reason", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const manifest = await manifestDir(handwritten);
    await expect(runCli([manifest])).rejects.toThrow(/not report-generator output/);
    await expect(runCli([manifest, "--allow-handwritten="])).rejects.toThrow(/non-empty reason/);
    await expect(runCli([manifest, "--allow-handwritten=   "])).rejects.toThrow(/non-empty reason/);
    expect(log).not.toHaveBeenCalled();
    await runCli([manifest, "--allow-handwritten=python3 missing in sandbox"]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ dryRun: true, issueId: "issue", key: "report" });
  });

  it("CLI: rendered manifest passes without the flag; unknown flags are still rejected", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const manifest = await manifestDir(rendered);
    await runCli([manifest]);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ dryRun: true });
    await expect(runCli([manifest, "--allow-handwritten"])).rejects.toThrow(/Usage/);
    await expect(runCli([manifest, "--force"])).rejects.toThrow(/Usage/);
  });

  // PEN-2413: in-app /PEN paths are brokered by the host; every other href keeps the old https allowlist.
  it("lints in-app links: /PEN paths pass, everything else still rejected", () => {
    const withLink = (href, extra = "") => rendered.replace("<h1>", `<h1><a href="${href}"${extra}>x</a>`);
    for (const ok of ["/PEN/issues/PEN-14", "/PEN/issues/PEN-14#document-revenue-analysis", "/PEN/projects/p1"]) {
      expect(isInAppPath(ok), ok).toBe(true);
      expect(() => validateVisual(withLink(ok)), ok).not.toThrow();
    }
    for (const bad of ["//evil.com/PEN/issues/PEN-1", "/\\evil.com", "/PEN/issues/../../x", "/PEN/issues/PEN-1?x=1", "/PEN/issues/a%2Fb", "/x", "javascript:alert(1)",
      "http://growth.nb-internal.com/x", "https://growth.nb-internal.com:8443/x", "https://u:p@growth.nb-internal.com/x", "https://evil.com/PEN/issues/PEN-1"]) {
      expect(() => validateVisual(withLink(bad, ' target="_blank" rel="noopener noreferrer"')), bad).toThrow();
    }
    // Allowlisted https links still need target/rel.
    expect(() => validateVisual(withLink("https://growth.nb-internal.com/x"))).toThrow(/target="_blank"/);
  });
});
