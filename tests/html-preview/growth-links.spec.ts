import { devices, expect, test, type BrowserContext, type Page } from "@playwright/test";

// PEN-1601: Growth links inside a report visual open as a normal new tab from the
// trusted host, while both iframes keep sandbox="allow-scripts" only.
const GROWTH = "https://growth.nb-internal.com/labs/adjust?days=7&appid=newsbreak";
const STATIC = "https://static.particlenews.com/nova/assets/1/abc.mp4";
const NEGATIVE = ["HTTP Growth", "Static look-alike suffix", "Static look-alike prefix", "HTTP Static", "JavaScript link", "Data link", "Look-alike suffix", "Look-alike query", "Credential trick", "Embedded credentials", "Other port", "Forged message"];

async function watch(context: BrowserContext) {
  await context.addCookies([
    { name: "growth_session", value: "signed-in", domain: "growth.nb-internal.com", path: "/", secure: true, sameSite: "Lax" },
    { name: "html-preview-cookie", value: "host-secret", url: "http://127.0.0.1:6189" },
  ]);
  const growth: { url: string; cookie: string; referer: string }[] = [];
  const blocked: string[] = [];
  await context.route(/^https?:\/\/(growth\.nb-internal\.com|static\.particlenews\.com|xstatic\.particlenews\.com|[^/]*html-preview-attacker\.invalid)[:/]/, async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    if (!["https://growth.nb-internal.com", "https://static.particlenews.com"].includes(new URL(request.url()).origin)) {
      blocked.push(request.url());
      return route.abort();
    }
    growth.push({ url: request.url(), cookie: headers.cookie ?? "", referer: headers.referer ?? "" });
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Growth stub</title><h1>Growth</h1>" });
  });
  return { growth, blocked };
}

async function openStory(page: Page, story: string) {
  await page.goto(`/iframe.html?id=${story}&viewMode=story`);
  const visual = page.frameLocator('iframe[title$="rendered HTML"]').frameLocator("iframe");
  await expect(visual.getByRole("heading", { name: "Growth links" })).toBeVisible();
  return visual;
}

async function expectGrowthTab(context: BrowserContext, click: () => Promise<void>, seen: { growth: { url: string; cookie: string; referer: string }[] }) {
  const [tab] = await Promise.all([context.waitForEvent("page"), click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe(GROWTH);
  await expect(tab.getByRole("heading", { name: "Growth" })).toBeVisible();
  // Separate top-level tab: no handle back to Paperclip, no referrer, browser cookies sent.
  expect(await tab.evaluate(() => ({ opener: window.opener, referrer: document.referrer }))).toEqual({ opener: null, referrer: "" });
  const hit = seen.growth.find((entry) => entry.url === GROWTH)!;
  expect(hit.cookie).toContain("growth_session=signed-in");
  expect(hit.referer).toBe("");
  return tab;
}

// Playwright locator/evaluate calls carry a synthetic user gesture, so this check
// does nothing but load and wait: the only activation would be the artifact's own.
// The host recorder reports through an exposed binding (page -> Node, no gesture), so
// waiting for the messages never touches either page or frame.
test("script-posted open requests without a click never open a tab", async ({ page, context }) => {
  const seen = await watch(context);
  const received: string[] = [];
  await page.exposeFunction("recordOpenLink", (href: string) => { received.push(href); });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const host = window as unknown as { recordOpenLink: (href: string) => void };
    addEventListener("message", (event) => { if (event.data?.type === "paperclip:html-preview-open-link") host.recordOpenLink(event.data.href); });
  });
  await page.goto("/iframe.html?id=html-artifacts-01-preview--growth-links-unclicked&viewMode=story");
  // Cold Storybook can take well over the fixture's 1.5s delay to run the visual's scripts.
  await expect.poll(() => received.length, { timeout: 30_000 }).toBe(2);
  await page.waitForTimeout(1000); // observation window for a tab opened by the last message
  expect(received).toEqual(["https://growth.nb-internal.com/no-click", "https://growth.nb-internal.com/no-click-late"]);
  expect(context.pages().map((p) => p.url())).toEqual([page.url()]);
  expect(seen.growth).toEqual([]);
});

for (const story of ["html-artifacts-04-document--growth-links", "html-artifacts-01-preview--growth-links"]) {
  test(`clicked Growth link opens a new tab; look-alikes, other schemes and scripts stay inert (${story})`, async ({ page, context }, testInfo) => {
    const seen = await watch(context);
    const visual = await openStory(page, story);
    const host = page.url();
    await expect(page.locator('iframe[title$="rendered HTML"]')).toHaveAttribute("sandbox", "allow-scripts");
    await expect(page.frameLocator('iframe[title$="rendered HTML"]').locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");

    const tab = await expectGrowthTab(context, () => visual.getByRole("link", { name: "Open Growth" }).click(), seen);
    await page.screenshot({ path: testInfo.outputPath("desktop-visual.png"), fullPage: true });
    await tab.screenshot({ path: testInfo.outputPath("desktop-growth-tab.png") });
    await tab.close();
    await page.waitForTimeout(1100); // host allows one open per second

    const [staticTab] = await Promise.all([context.waitForEvent("page"), visual.getByRole("link", { name: "Open Static CDN" }).click()]);
    await staticTab.waitForLoadState();
    expect(staticTab.url()).toBe(STATIC);
    expect(await staticTab.evaluate(() => ({ opener: window.opener, referrer: document.referrer }))).toEqual({ opener: null, referrer: "" });
    await staticTab.close();
    await page.waitForTimeout(1100); // host allows one open per second

    for (const name of NEGATIVE) {
      await visual.getByRole(name === "Forged message" ? "button" : "link", { name, exact: true }).click();
      await page.waitForTimeout(300);
      expect(context.pages().map((p) => p.url()), name).toEqual([host]);
    }
    await visual.getByRole("button", { name: "Script popup" }).click();
    await expect(visual.getByText("Status: script popup blocked")).toBeVisible();
    // Original script/chart behavior and in-page anchors still work; the host page never navigated.
    await visual.getByRole("button", { name: "Chart clicks: 0" }).click();
    await expect(visual.getByRole("button", { name: "Chart clicks: 1" })).toBeVisible();
    await visual.getByRole("link", { name: "Jump to chart" }).click();
    expect(await visual.locator("body").evaluate(() => document.title)).not.toBe("javascript ran");
    expect(page.url()).toBe(host);
    expect(context.pages().map((p) => p.url())).toEqual([host]);
    expect(seen.growth.map((entry) => entry.url)).toEqual([GROWTH, STATIC]);
    expect(seen.blocked).toEqual([]);
    // Artifact still has no access to host DOM/cookies.
    expect(await visual.locator("body").evaluate(() => { try { return String(parent.parent.document.cookie); } catch { return "blocked"; } })).toBe("blocked");
    expect(await visual.locator("body").evaluate(() => { try { return String(document.cookie); } catch { return "blocked"; } })).toBe("blocked");
  });
}

// Known, accepted residual: any click inside the visual lets its scripts open one
// allowlisted Growth URL. Chromium does not consume activation for noopener opens
// (checked with the popup blocker on too), so the host throttles to one open per second.
test("one click opens at most one allowlisted tab, even when the script asks twice", async ({ page, context }) => {
  const seen = await watch(context);
  const visual = await openStory(page, "html-artifacts-04-document--growth-links");
  await page.waitForTimeout(5500); // let the synthetic activation from Playwright's locator polling expire
  const [tab] = await Promise.all([context.waitForEvent("page"), visual.getByRole("button", { name: "Double message" }).click()]);
  await page.waitForTimeout(1000);
  expect(tab.url()).toBe("https://growth.nb-internal.com/double-1");
  expect(context.pages().map((p) => p.url())).toEqual([page.url(), "https://growth.nb-internal.com/double-1"]);
  expect(seen.growth.map((entry) => entry.url)).toEqual(["https://growth.nb-internal.com/double-1"]);
  expect(await tab.evaluate(() => window.opener)).toBeNull();
});

// PEN-1604: typing elsewhere on the host grants activation too, so it must not let a
// visual's scripts open tabs; only activation while focus is in the preview counts.
test("typing on the host page while the visual keeps posting opens no tabs", async ({ page, context }) => {
  const seen = await watch(context);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const received: string[] = [];
    (window as unknown as { received: string[] }).received = received;
    addEventListener("message", (event) => { if (event.data?.type === "paperclip:html-preview-open-link") received.push(event.data.href); });
  });
  await openStory(page, "html-artifacts-01-preview--growth-links-spam");
  await page.evaluate(() => document.body.prepend(Object.assign(document.createElement("textarea"), { ariaLabel: "Comment" })));
  const comment = page.getByRole("textbox", { name: "Comment" });
  await comment.click();
  const text = "typing a comment on the host page ".repeat(9);
  await comment.pressSequentially(text, { delay: 30 }); // ~10s of real key presses
  await expect(comment).toHaveValue(text);
  expect(context.pages().map((p) => p.url())).toEqual([page.url()]);
  expect(seen.growth).toEqual([]);
  expect((await page.evaluate(() => (window as unknown as { received: string[] }).received)).length).toBeGreaterThan(30);
});

for (const [label, device] of [["Pixel 7", devices["Pixel 7"]], ["iPhone 13 viewport", devices["iPhone 13"]]] as const) {
  test(`tap opens Growth in a new tab on a phone (${label}, Chromium mobile emulation)`, async ({ browser, baseURL }, testInfo) => {
    const { defaultBrowserType: _ignored, ...options } = device;
    const context = await browser.newContext({ ...options, baseURL });
    const page = await context.newPage();
    const seen = await watch(context);
    const visual = await openStory(page, "html-artifacts-04-document--growth-links");
    const tab = await expectGrowthTab(context, () => visual.getByRole("link", { name: "Open Growth" }).tap(), seen);
    await page.screenshot({ path: testInfo.outputPath("phone-visual.png"), fullPage: true });
    await tab.screenshot({ path: testInfo.outputPath("phone-growth-tab.png") });
    await tab.close();
    await visual.getByRole("link", { name: "Look-alike suffix", exact: true }).tap();
    await visual.getByRole("link", { name: "HTTP Growth" }).tap();
    await visual.getByRole("button", { name: "Chart clicks: 0" }).tap();
    await expect(visual.getByRole("button", { name: "Chart clicks: 1" })).toBeVisible();
    expect(context.pages().map((p) => p.url())).toEqual([page.url()]);
    expect(seen.blocked).toEqual([]);
    await context.close();
  });
}
