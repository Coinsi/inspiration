// Opt-in live integration test. It publishes a unique Skill in a disposable local DB.
// APP_URL must point to a local build with a local API, with two fixture accounts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const env = process.env;
assert.equal(env.TEST_ISOLATED_PREVIEW, "1", "Use an isolated local fixture only");
const { origin, hostname } = new URL(env.APP_URL);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(hostname));
assert.ok(env.TEST_EDITOR_EMAIL && env.TEST_CREATOR_EMAIL && env.TEST_FIXTURE_PASSWORD);
assert.notEqual(env.TEST_EDITOR_EMAIL, env.TEST_CREATOR_EMAIL);
const { chromium } = await import(
  env.PLAYWRIGHT_MODULE ? pathToFileURL(env.PLAYWRIGHT_MODULE).href : "playwright"
);
const browser = await chromium.launch({ channel: env.BROWSER_CHANNEL || "chrome" });
const title = "光影笔记 " + randomUUID().slice(0, 12);
const button = (page, name) => page.getByRole("button", { name, exact: true });
const errors = [];

async function signIn(email, width) {
  const context = await browser.newContext({
    baseURL: origin,
    locale: "zh-CN",
    viewport: { width, height: 900 },
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const response = await context.request.post("/api/v1/auth/login", {
    data: { email, password: env.TEST_FIXTURE_PASSWORD },
    maxRedirects: 0,
  });
  assert.ok(response.ok(), "Fixture login failed");
  const { access_token, me } = await response.json();
  assert.equal(!!me.user.is_platform_admin, email === env.TEST_EDITOR_EMAIL);
  await context.addInitScript((token) => {
    localStorage.setItem("inspiration_token", token);
    localStorage.setItem("inspiration_lang", "zh");
  }, access_token);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
}

async function findOfficial(page, published) {
  await page.goto("/creative?shelf=official");
  const result = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/creative" && url.searchParams.get("q") === title;
  });
  await page.locator(".creative-filters input").fill(title);
  assert.ok((await result).ok());
  if (!published) {
    await page.locator(".creative-empty:not([role=alert])").waitFor();
    assert.equal(await page.getByText(title, { exact: true }).count(), 0);
    return;
  }
  await page.getByText(title, { exact: true }).first().click();
  await page.locator(".knowledge-markdown").getByText("摄影笔记").waitFor();
}

async function verifySkill(editor, creator) {
  await editor.goto("/admin/creative");
  await editor.locator("input[type=file][accept*=zip]").first().setInputFiles({
    name: "SKILL.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("---\nname: light-study\ndescription: 练习布光与构图\n---\n# 摄影笔记\n\n记录光源方向。"),
  });
  const dialog = editor.getByRole("dialog").last();
  await dialog.locator(".knowledge-markdown").getByText("摄影笔记").waitFor();
  await button(dialog, "编辑").click();
  await dialog.locator("#creative-field-title").fill(title);
  await button(dialog, "保存草稿").click();
  await dialog.locator(".creative-summary").waitFor();
  await findOfficial(creator, false);
  await button(editor, "发布此版本").click();
  await editor.locator("[role=alertdialog] button").last().click();
  await editor.locator(".creative-review").waitFor();
  await findOfficial(creator, true);
  await button(editor, "编辑").click();
  await dialog.locator("#creative-field-body").fill("# 第二版草稿\n\n新的光源。");
  await button(dialog, "保存草稿").click();
  await dialog.locator(".creative-summary").waitFor();
  await findOfficial(creator, true);
  assert.equal(await creator.getByText("第二版草稿", { exact: true }).count(), 0);
}

async function verifyHome(page) {
  await page.goto("/admin/website");
  await button(page, "轮播图").click();
  const list = page.locator(".home-slide-list button");
  for (let index = await list.count(); index < 12; index++) {
    await button(page, "添加轮播图").click();
  }
  await list.last().click();
  await page.locator("#home-field-banner-title").fill(title);
  await page.locator("#home-field-banner-href").fill("无效链接");
  await button(page, "首屏").click();
  await button(page, "保存草稿").click();
  await page.locator("#home-field-banner-href:focus").waitFor();
  await page.locator("#home-field-banner-href").fill("/blog");
  await button(page, "删除轮播图 12").click();
  assert.equal(await list.count(), 11);
  await button(page, "撤销").click();
  assert.equal(await list.count(), 12);
  assert.equal(await page.locator("#home-field-banner-title").inputValue(), title);
  await button(page, "上移轮播图 12").click();
  assert.ok((await list.nth(10).innerText()).includes(title));
  if (page.viewportSize().width < 500) await button(page, "预览").click();
  const preview = page.frameLocator(".home-stage iframe");
  await preview.locator(".portal-hero-frame").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

try {
  const editor = await signIn(env.TEST_EDITOR_EMAIL, 1440);
  const creator = await signIn(env.TEST_CREATOR_EMAIL, 390);
  await verifySkill(editor, creator);
  await creator.goto("/creative?shelf=archived");
  const shelf = creator.locator(".creative-intro .creative-shelf");
  assert.equal((await shelf.innerText()).trim(), "归档");
  assert.ok(await shelf.locator("span").evaluate((el) => el.scrollWidth <= el.clientWidth));
  await shelf.click();
  await creator.getByRole("option", { name: "未发布", exact: true }).click();
  await creator.waitForURL("**/creative?shelf=drafts");
  assert.equal((await shelf.innerText()).trim(), "未发布");
  await verifyHome(editor);
  await verifyHome(await signIn(env.TEST_EDITOR_EMAIL, 390));
  assert.deepEqual(errors, []);
  console.log("PASS official Skill drafts and releases, desktop and mobile homepage editing");
} finally {
  await browser.close();
}
