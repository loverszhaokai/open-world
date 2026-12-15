import { describe, expect, it } from "vitest";
import { HTML_PREVIEW_CSP, HTML_PREVIEW_OPEN_LINK, htmlPreviewDocument, htmlPreviewInAppTarget, htmlPreviewLinkTarget, htmlPreviewSandboxDocument, isHtmlPreview } from "./html-preview";
import { isTextAttachment } from "./issue-attachments";

describe("HTML artifact previews", () => {
  it("recognizes HTML MIME types and filenames including generic uploaded files", () => {
    for (const [type, name] of [["text/html; charset=utf-8", "report"], ["TEXT/HTML", "report"], ["application/xhtml+xml", "report"], ["application/octet-stream", "report.HTML"], ["text/plain", "report.htm"]]) {
      expect(isHtmlPreview(type, name)).toBe(true);
      expect(isTextAttachment({ contentType: type, originalFilename: name })).toBe(true);
    }
    expect(isHtmlPreview("text/plain", "notes.txt")).toBe(false);
    expect(isHtmlPreview("text/markdown", "report.md")).toBe(false);
  });
  it("puts the trusted policy before adversarial complete documents without parsing in the host DOM", () => {
    const html = '</head><meta http-equiv="Content-Security-Policy" content="default-src *"><script>parent.document.cookie</script>';
    const doc = htmlPreviewDocument(html);
    expect(doc.indexOf(`content="${HTML_PREVIEW_CSP}"`)).toBeLessThan(doc.indexOf(html));
    expect(doc).toContain("connect-src 'none'");
    expect(doc).toContain("form-action 'none'");
    expect(doc).toContain("base-uri 'none'");
    expect(doc).toContain("frame-src 'none'");
    expect(doc).not.toContain("script-src 'self'");
    expect(doc).not.toContain("unsafe-eval");
  });
  it("keeps document diagrams self-contained even with hostile base and embed markup", () => {
    const rendered = htmlPreviewDocument('<base href="https://attacker.invalid"><iframe src="https://attacker.invalid"></iframe>');
    expect(rendered).toContain("default-src 'none'");
    expect(rendered).toContain("object-src 'none'");
    expect(rendered).toContain("img-src data:");
    expect(rendered).not.toContain("allow-same-origin");
  });

  it("keeps untrusted markup inside an escaped inner frame", () => {
    const wrapper = htmlPreviewSandboxDocument('"></iframe><script>parent.document.cookie</script>');
    expect(wrapper.match(/<iframe /g)).toHaveLength(1);
    expect(wrapper).not.toContain("<script>");
    expect(wrapper).toContain('sandbox="allow-scripts"');
    expect(wrapper).toContain("frame-src 'none'");
    expect(wrapper).toContain("&lt;script>");
  });

  it("opens only exact HTTPS Growth links and keeps both frames without popup rights (PEN-1601)", () => {
    expect(htmlPreviewLinkTarget("https://growth.nb-internal.com/labs/adjust?days=7")).toBe("https://growth.nb-internal.com/labs/adjust?days=7");
    expect(htmlPreviewLinkTarget("https://GROWTH.nb-internal.com:443/x")).toBe("https://growth.nb-internal.com/x");
    expect(htmlPreviewLinkTarget("https://static.particlenews.com/nova/assets/1/abc.mp4?x=1")).toBe("https://static.particlenews.com/nova/assets/1/abc.mp4?x=1");
    expect(htmlPreviewLinkTarget("https://STATIC.particlenews.com:443/a.png")).toBe("https://static.particlenews.com/a.png");
    for (const href of [
      "http://static.particlenews.com/a.mp4", "https://static.particlenews.com.evil/", "https://xstatic.particlenews.com/", "https://x.static.particlenews.com/",
      "https://static.particlenews.com./", "https://static.particlenews.com@evil.invalid/", "https://u:p@static.particlenews.com/", "https://static.particlenews.com:8443/",
      "https://particlenews.com/", "https://www.particlenews.com/",
      "http://growth.nb-internal.com/", "javascript:alert(1)", "data:text/html,x", "//growth.nb-internal.com/", "/x",
      "https://growth.nb-internal.com.evil.invalid/", "https://evilgrowth.nb-internal.com/", "https://x.growth.nb-internal.com/",
      "https://growth.nb-internal.com./", "https://growth.nb-internal.com@evil.invalid/", "https://u:p@growth.nb-internal.com/",
      "https://growth.nb-internal.com:8443/", "http://172.31.26.17:5101/", `https://growth.nb-internal.com/${"x".repeat(5000)}`, null, 1, {},
    ]) expect(htmlPreviewLinkTarget(href)).toBeNull();
    const doc = htmlPreviewDocument("<a href='https://growth.nb-internal.com/'>Growth</a>");
    expect(doc.indexOf(HTML_PREVIEW_OPEN_LINK)).toBeGreaterThan(doc.indexOf(HTML_PREVIEW_CSP));
    expect(doc.indexOf(HTML_PREVIEW_OPEN_LINK)).toBeLessThan(doc.indexOf("<body>"));
    const wrapper = htmlPreviewSandboxDocument("<p>x</p>");
    expect(wrapper).toContain('sandbox="allow-scripts"');
    expect(wrapper).not.toMatch(/allow-popups|allow-top-navigation|allow-same-origin|allow-forms/);
  });


  it("hands only in-app /PEN paths to the host, never query, traversal or other origins (PEN-2413)", () => {
    const o = "http://172.31.26.17:3201";
    expect(htmlPreviewInAppTarget("/PEN/issues/PEN-14", o)).toBe(`${o}/PEN/issues/PEN-14`);
    expect(htmlPreviewInAppTarget("/PEN/issues/PEN-14#document-revenue-analysis", o)).toBe(`${o}/PEN/issues/PEN-14#document-revenue-analysis`);
    expect(htmlPreviewInAppTarget("/PEN/projects/abc/def", o)).toBe(`${o}/PEN/projects/abc/def`);
    for (const href of [
      "//evil.com/PEN/issues/PEN-1", "/\\evil.com", "/PEN/issues/../../admin", "/PEN/issues/./x", "/PEN/issues/PEN-1?x=1", "/PEN/issues/a%2Fb",
      "/PEN/issues/PEN-1#a#b", "/PEN/other/x", "/PEN/issues/", "/api/issues", "PEN/issues/PEN-1", "javascript:alert(1)",
      "https://evil.com/PEN/issues/PEN-1", `/PEN/issues/${"x".repeat(5000)}`, null, 1, {},
    ]) expect(htmlPreviewInAppTarget(href, o), String(href)).toBeNull();
    expect(htmlPreviewLinkTarget("/PEN/issues/PEN-14")).toBeNull();
    const broker = htmlPreviewDocument("<a href='/PEN/issues/PEN-14'>x</a>");
    expect(broker).toContain(String.raw`/^\/[^\/\\]/`);
    expect(htmlPreviewSandboxDocument("x")).toContain('sandbox="allow-scripts"');
  });
});
