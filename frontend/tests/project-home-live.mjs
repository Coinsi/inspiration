// Run on an isolated, seeded app. No project, media or study writes are needed.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const { TEST_ISOLATED_PREVIEW, PLAYWRIGHT_MODULE, APP_URL } = process.env;
assert.equal(TEST_ISOLATED_PREVIEW, "1");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(APP_URL).hostname));
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  const context = await browser.newContext({ viewport: { width: 1516, height: 960 }, locale: "zh-CN" });
  const auth = await context.request.post(APP_URL + "/api/v1/auth/login", {
    data: { username: "demo", password: "demo1234" },
  });
  assert.ok(auth.ok());
  await context.addInitScript(token => {
    localStorage.setItem("inspiration_token", token);
    localStorage.setItem("inspiration_lang", "zh");
    localStorage.setItem("inspiration_theme", "light");
  }, (await auth.json()).access_token);

  const page = await context.newPage();
  const errors = [], writes = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(r.method())) writes.push(new URL(r.url()).pathname);
  });
  const banner = page.locator(".home-hero");
  const choices = banner.locator(".scene-panel");
  const selected = banner.locator(".scene-panel[aria-pressed=true]");
  const edit = banner.locator(".scene-open-study");
  const fold = banner.locator(".scene-fold");
  const card = page.locator(".project-card").first();
  const noOverflow = async () => assert.ok(await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth &&
    [".home-hero", ".home-project-toolbar", ".project-grid"].every(selector => {
      const el = document.querySelector(selector);
      return el.scrollWidth <= el.clientWidth + 1;
    })
  ), "Project controls and content should fit at " + page.viewportSize().width);
  const checkEditor = async index => {
    await edit.click();
    const active = page.locator(".study-frames button[aria-pressed=true]");
    assert.equal(await active.locator("span").innerText(), String(index + 1).padStart(2, "0"));
    assert.equal(await banner.getAttribute("data-rotating"), null);
    await page.keyboard.press("Escape");
    await active.waitFor({ state: "hidden" });
  };

  await page.goto(APP_URL + "/projects");
  await card.waitFor();
  await noOverflow();
  await banner.locator(".scene-playback").click();
  const expanded = await card.boundingBox();
  const position = await edit.boundingBox();
  for (const i of [0, 2, 1]) {
    await choices.nth(i).click();
    assert.equal(await choices.nth(i).getAttribute("aria-pressed"), "true");
    assert.deepEqual(await edit.boundingBox(), position);
    await checkEditor(i);
  }
  await selected.press("End");
  await selected.press("ArrowRight");
  assert.equal(await choices.first().getAttribute("aria-pressed"), "true");
  await selected.press("ArrowLeft");
  assert.equal(await choices.last().getAttribute("aria-pressed"), "true");
  await fold.click();
  assert.equal(await choices.count(), 0);
  assert.ok((await card.boundingBox()).y < expanded.y - 100);
  await checkEditor(2);
  await page.reload();
  await page.locator(".home-hero[data-compact]").waitFor();
  await card.waitFor();
  assert.equal(await banner.getAttribute("data-rotating"), null);

  const search = page.locator("#project-search");
  const title = await card.getByRole("link").innerText();
  await search.fill("unmatched-" + Date.now());
  await page.getByText("没有匹配的项目", { exact: true }).waitFor();
  await search.press("Escape");
  assert.equal(await card.getByRole("link").innerText(), title);
  await page.locator(".home-project-sort").click();
  await page.getByRole("option", { name: "按名称" }).first().click();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await fold.click();
  assert.equal(await banner.locator(".scene-playback").count(), 0);
  assert.equal(await banner.getAttribute("data-rotating"), null);
  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await noOverflow();
    await fold.click();
    await noOverflow();
    await fold.click();
  }
  const frame = await banner.boundingBox();
  await page.mouse.move(frame.x + 230, frame.y + 72);
  await page.mouse.down();
  await page.mouse.move(frame.x + 88, frame.y + 74, { steps: 4 });
  await page.mouse.up();
  assert.equal(await choices.last().getAttribute("aria-pressed"), "true");
  await checkEditor(2);
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  console.log("Project home: all shot handoffs, keyboard, fold persistence, search, sort, reduced motion and narrow layouts passed.");
} finally {
  await browser.close();
}
