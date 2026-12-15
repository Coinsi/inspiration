// Opt-in. Use the isolated server in backend/tests/admin_console_server.py.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const base = process.env.ADMIN_TEST_URL;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base), "Local test server only");
const password = process.env.ADMIN_TEST_PASSWORD;
assert(password);
const folder = resolve("../test-results/admin-console");
await mkdir(folder, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [],
  shots = [];
let last;
async function session(name, width = 1440, lang = "zh", theme = "light") {
  const context = await browser.newContext({
    viewport: { width, height: width < 500 ? 844 : 960 },
    timezoneId: "Asia/Shanghai",
  });
  const login = await context.request.post(base + "/api/v1/auth/login", {
    data: { email: name + "-review@example.com", password },
  });
  assert.equal(login.status(), 200);
  const token = (await login.json()).access_token;
  await context.addInitScript(
    ({ token, theme, lang }) => {
      localStorage.setItem("inspiration_token", token);
      localStorage.setItem("inspiration_theme", theme);
      localStorage.setItem("inspiration_lang", lang);
    },
    { token, theme, lang },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === base || ["data:", "blob:"].includes(url.protocol)
      ? route.continue()
      : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") && response.status() >= 400)
      errors.push(path + " " + response.status());
  });
  return page;
}
const press = (p, name) => p.getByRole("button", { name, exact: true }).click();
const dialog = (page) => page.getByRole("dialog").last();
const confirm = (p) => p.getByRole("alertdialog");
async function go(page, path) {
  last = page;
  await page.goto(base + path);
  await page.locator(".notice-bell").waitFor();
}
async function shot(page, name) {
  last = page;
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations === 1)
        .map((a) => a.finished.catch(() => {})),
    );
  });
  const dims = await page.evaluate(() => {
    const inbox = document.querySelector(".notice-inbox")?.getBoundingClientRect();
    const bell = document.querySelector(".notice-bell").getBoundingClientRect();
    return {
      width: window.innerWidth,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      bellFits: bell.left > 0 && bell.right <= window.innerWidth + 1,
      menuFits:
        !inbox ||
        (inbox.left >= 0 &&
          inbox.right <= innerWidth + 1 &&
          inbox.bottom <= innerHeight + 1 &&
          inbox.top > bell.bottom - 1),
    };
  });
  assert(dims.bellFits && dims.menuFits && !dims.overflow, name + JSON.stringify(dims));
  assert(
    !/account:notice|administration:ann\.|PRIVATE-/.test(await page.locator("body").innerText()),
    name,
  );
  await page.screenshot({ path: resolve(folder, name + ".png") });
  shots.push(name);
  console.log(name);
}
const title = "创作工作台更新 · 长任务进度可以追踪了";
const message =
  "今天起，打开任务中心就能看到视频生成进度。\n\n离开页面后，正在处理的任务仍会继续。完成后可回到原对话查看结果。";
try {
  const admin = await session("operator");
  const reader = await session("creator");
  await go(reader, "/projects");
  const project = await reader.locator(".project-card").first().getAttribute("data-project-id");
  assert(project);
  await reader.locator(".notice-bell").click();
  await reader.getByText("暂时没有公告").waitFor();
  await reader.keyboard.press("Escape");
  await go(admin, "/admin/announcements");
  await press(admin, "新建公告");
  const edit = dialog(admin);
  await edit.getByPlaceholder("用一句话说明变化").fill(title);
  await edit.locator("textarea").fill(message);
  await edit.locator('button[aria-haspopup="listbox"]').click();
  await admin.getByRole("option", { name: "功能更新", exact: true }).click();
  assert.equal(await edit.locator(".notice-copy").textContent(), message);
  await shot(admin, "announcement-editor");
  await press(edit, "保存草稿");
  await admin.getByText("已保存草稿，仅管理端可见。").waitFor();
  await go(reader, "/projects");
  await reader.locator(".notice-bell").click();
  await reader.getByText("暂时没有公告").waitFor();
  await reader.keyboard.press("Escape");
  last = admin;
  await press(admin, "编辑草稿");
  await press(edit, "发布公告");
  await confirm(admin).getByText("确认向所有登录用户发布？").waitFor();
  await press(confirm(admin), "发布公告");
  await admin.getByText("已发布。登录用户可以从右上角查看。").waitFor();
  await admin.getByText("展示中", { exact: true }).first().waitFor();
  await go(reader, "/projects/" + project + "/workbench");
  const bell = reader.locator(".notice-bell");
  await bell.getByText("1", { exact: true }).waitFor();
  await bell.click();
  await reader.locator(".notice-entry").first().waitFor();
  assert.equal(await bell.innerText(), "1");
  await shot(reader, "announcement-inbox");
  await reader.locator(".notice-entry").click();
  await reader.locator(".notice-article h3").getByText(title).waitFor();
  await bell.locator("span").waitFor({ state: "hidden" });
  assert.equal(await reader.locator(".notice-copy").textContent(), message);
  await shot(reader, "announcement-detail");
  await press(reader, "返回公告列表");
  await reader.locator(".notice-entry[data-unread=false]").waitFor();
  await reader.keyboard.press("Escape");
  await go(reader, "/billing");
  await reader.locator(".notice-bell").click();
  await reader.locator(".notice-entry[data-unread=false]").waitFor();
  last = admin;
  await press(admin, "刷新");
  await admin.locator("tbody tr").first().locator("td").nth(3).filter({ hasText: /1$/ }).waitFor();
  await press(admin, "查看详情");
  await press(edit, "复制新建");
  await edit.getByPlaceholder("用一句话说明变化").fill("计划维护测试");
  await edit.locator('input[type="datetime-local"]').first().fill("2099-08-07T11:25");
  await press(edit, "定时发布");
  await press(confirm(admin), "定时发布");
  await admin.getByText("已安排定时发布，将在指定时间生效。").waitFor();
  await admin.locator("tbody").getByText("待发布").waitFor();
  await shot(admin, "announcement-management");
  const guest = await session("support", 390, "en", "dark");
  await go(guest, "/admin/announcements");
  await guest.waitForURL("**/admin");
  assert.equal(await guest.locator("a[href='/admin/announcements']").count(), 0);
  await guest.locator(".notice-bell span").waitFor();
  await guest.locator(".notice-bell").click();
  await guest.locator(".notice-entry").waitFor();
  assert.equal(await guest.locator(".notice-entry").count(), 1);
  await shot(guest, "announcement-inbox-mobile");
  await press(guest, "Mark all read");
  await guest.locator(".notice-entry[data-unread=false]").waitFor();
  await guest.locator(".notice-bell span").waitFor({ state: "hidden" });
  await guest.keyboard.press("Escape");
  await reader.setViewportSize({ width: 360, height: 800 });
  await go(reader, "/projects/" + project + "/workbench");
  await reader.locator(".notice-bell").click();
  await reader.locator(".notice-entry").click();
  await reader.locator(".notice-article").waitFor();
  await shot(reader, "announcement-workspace-mobile");
  last = admin;
  await press(admin, "刷新");
  await admin
    .locator("tbody tr")
    .filter({ hasText: title })
    .locator("td")
    .nth(3)
    .filter({ hasText: /2$/ })
    .waitFor();
  await press(admin.locator("tbody tr").filter({ hasText: title }), "查看详情");
  await press(edit, "撤回公告");
  await edit.locator("input").fill("本机验收撤回");
  await press(edit, "撤回公告");
  await admin.getByText("公告已撤回，用户不能再打开。").waitFor();
  await go(reader, "/projects");
  await bell.click();
  await reader.getByText("暂时没有公告").waitFor();
  assert.deepEqual(errors, []);
  await writeFile(
    resolve(folder, "announcements-result.json"),
    JSON.stringify({ errors, shots }, null, 2),
  );
  console.log("Announcement browser acceptance passed");
} catch (e) {
  if (last) await last.screenshot({ path: resolve(folder, "announcement-error.png") });
  console.error(errors);
  throw e;
} finally {
  await browser.close();
}
