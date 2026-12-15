import { expect, test } from "@playwright/test";

// PEN-2413: /PEN/... links inside a report visual are opened by the trusted host as a new
// same-origin tab; the sandboxed frames keep allow-scripts only and never navigate.
const ORIGIN = "http://127.0.0.1:6189";

test("clicked in-app link opens a host tab; hostile relative links stay inert", async ({ page, context }) => {
  const hits: string[] = [];
  context.on("request", (request) => { if (/^http:\/\/127\.0\.0\.1:6189\/PEN\/|evil\.invalid|\/api\/agents\/me/.test(request.url())) hits.push(request.url()); });
  await page.goto("/iframe.html?id=html-artifacts-01-preview--in-app-links&viewMode=story");
  const outer = page.frameLocator('iframe[title$="rendered HTML"]');
  const visual = outer.frameLocator("iframe");
  await expect(visual.getByRole("heading", { name: "In-app links" })).toBeVisible();
  await expect(page.locator('iframe[title$="rendered HTML"]')).toHaveAttribute("sandbox", "allow-scripts");
  await expect(outer.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
  const host = page.url();

  const [tab] = await Promise.all([context.waitForEvent("page"), visual.getByRole("link", { name: "PEN-14" }).click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe(`${ORIGIN}/PEN/issues/PEN-14#document-revenue-analysis`);
  expect(await tab.evaluate(() => ({ opener: window.opener, referrer: document.referrer }))).toEqual({ opener: null, referrer: "" });
  await tab.close();
  await page.waitForTimeout(1100); // host allows one open per second

  // Hostile relative links are not brokered. A click may make the frame attempt its own navigation, which the
  // wrapper's frame-src 'none' blocks, so reload the story per link instead of reusing a possibly blanked frame.
  for (const name of ["Protocol relative", "Backslash", "Traversal", "Query", "Other path"]) {
    await page.reload();
    await expect(visual.getByRole("heading", { name: "In-app links" })).toBeVisible();
    await visual.getByRole("link", { name, exact: true }).click();
    await page.waitForTimeout(500);
    expect(context.pages().map((p) => p.url()), name).toEqual([host]);
    expect(hits, name).toEqual([`${ORIGIN}/PEN/issues/PEN-14`]); // request URLs carry no fragment
  }
});
