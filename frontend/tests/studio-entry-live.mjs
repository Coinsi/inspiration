// Run only against a disposable workspace with an existing project. Never send a prompt.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const { APP_URL: base, TEST_PROJECT_ID: project, TEST_EMAIL: email, TEST_PASSWORD: password,
  ARTIFACT_DIR: out, PLAYWRIGHT_MODULE } = process.env;
assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
assert.ok(base && project && out && PLAYWRIGHT_MODULE && email && password);
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({
  locale: "zh-CN", viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce",
});
page.setDefaultTimeout(16000);
const root = "/projects/" + project;
const errors = [], starts = [];
page.on("pageerror", e => errors.push(e.message));
page.on("request", r => {
  if (r.method() === "POST" && /\/(agent\/runs|generate|messages|turns)(\?|$)/.test(r.url())) starts.push(r.url());
});
const shot = name => page.screenshot({ path: out + "/" + name + ".png", animations: "disabled" });
const fit = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
const button = name => page.getByRole("button", { name, exact: true });
const field = name => page.getByLabel(name, { exact: true });
const dialog = page.getByRole("dialog");
const entry = field("对话消息");
const draft = "检查这个项目里有哪些素材，规划一个雨夜开场。";
try {
  await page.goto(base + "/login");
  await field("邮箱").fill(email);
  await shot("login-dark");
  await button("显示密码").click();
  assert.equal(await field("密码").getAttribute("type"), "text");
  await button("隐藏密码").click();
  await field("密码").fill("wrong-password-ui-check");
  await button("进入工作台").click();
  await page.getByRole("alert").waitFor();
  assert.equal(new URL(page.url()).pathname, "/login");
  await field("密码").fill(password);
  await button("进入工作台").click();
  await page.waitForURL("**/projects");
  const card = page.locator('.project-card-link[href="' + root + '/workbench"]');
  await card.waitFor();
  await fit();
  await shot("home-dark");
  await card.click();
  await entry.fill(draft);
  await page.waitForURL(u => u.searchParams.has("draft"));
  await page.reload();
  await entry.waitFor();
  assert.equal(await entry.inputValue(), draft);
  const here = page.url();
  await shot("workbench-dark");
  await page.keyboard.press("Control+k");
  const files = dialog.locator('[data-destination][href*="/library?"]');
  await files.click();
  await page.getByRole("heading", { name: "文件与版本管理" }).waitFor();
  await fit();
  await shot("library-shell");
  await page.locator(".materials-heading a").click();
  await entry.waitFor();
  assert.equal(page.url(), here);
  assert.equal(await entry.inputValue(), draft);
  await page.setViewportSize({ width: 390, height: 844 });
  await fit();
  await button("打开导航").click();
  await button("查找功能").click();
  await dialog.locator("[data-destination]").first().waitFor();
  await shot("navigation-mobile");
  await page.keyboard.press("Escape");
  await dialog.locator("[data-destination]").first().waitFor({ state: "hidden" });
  await page.locator('button[aria-controls="workspace-sidebar"][aria-label="关闭导航"]').click();
  await dialog.waitFor({ state: "hidden" });
  await page.goto(base + "/projects");
  await card.waitFor();
  await fit();
  await shot("home-mobile");
  await field("搜索项目").fill("THIS_PROJECT_DOES_NOT_EXIST_UI");
  await page.getByText("没有匹配的项目", { exact: true }).waitFor();
  await button("清除搜索").last().click();
  await card.waitFor();
  await page.evaluate(() => {
    localStorage.removeItem("inspiration_token");
    localStorage.setItem("inspiration_theme", "light");
  });
  await page.goto(base + "/login");
  await field("邮箱").waitFor();
  await fit();
  await shot("login-mobile-light");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await shot("login-light");
  assert.deepEqual(errors, []);
  assert.deepEqual(starts, []);
  await writeFile(out + "/entry.json", JSON.stringify({ passed: true, project, starts, errors }, null, 2));
  console.log("Login, project entry, draft reload, file navigation, return, mobile menu and search passed.");
} catch (e) {
  await shot("entry-failure");
  throw e;
} finally {
  await browser.close();
}
