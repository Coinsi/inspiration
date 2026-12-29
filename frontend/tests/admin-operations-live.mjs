// Run only against tests/admin_console_server.py. No access to any external service.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const base = process.env.ADMIN_TEST_URL;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base), "Only an isolated loopback server is permitted");
const password = process.env.ADMIN_TEST_PASSWORD;
assert(password);
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/admin-console");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const errors = [];
const screenshots = [];
let page;
async function login(name, lang = "zh", theme = "light", width = 1440, entry = null) {
  if (page) await page.context().close();
  const context = await browser.newContext({ viewport: { width, height: width < 450 ? 844 : 985 } });
  const email = name + "-review@example.com";
  let token;
  if (!entry) {
    const response = await context.request.post(base + "/api/v1/auth/login", { data: { email, password } });
    assert.equal(response.status(), 200, "Fixture login failed");
    token = (await response.json()).access_token;
  }
  await context.addInitScript(
    ({ token, lang, theme }) => {
      if (token) localStorage.setItem("inspiration_token", token);
      localStorage.setItem("inspiration_lang", lang);
      localStorage.setItem("inspiration_theme", theme);
    },
    { token, lang, theme },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === base || ["data:", "blob:"].includes(url.protocol)
      ? route.continue()
      : route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/") && r.status() >= 400) errors.push(path + " " + r.status());
  });
  if (entry) {
    await page.goto(base + entry);
    await page.getByRole("heading", { name: "登录平台管理", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("next"), entry);
    await page.locator("input[type=email]").fill(email);
    await page.locator("input[type=password]").fill(password);
    await page.locator("form button[type=submit]").click();
    await page.waitForURL(base + entry);
    token = await page.evaluate(() => localStorage.getItem("inspiration_token"));
    assert(token);
  }
  return token;
}
const go = async (path) => page.goto(base + "/admin" + path);
const button = (name, root = page) => root.getByRole("button", { name, exact: true });
const dialog = () => page.getByRole("dialog").last();
const detail = () => button("查看详情").first().click();
const rows = () => page.locator(".ops-trace > .ops-timeline > li");
const assertCount = async (locator, count) => {
  if (count) await locator.nth(count - 1).waitFor();
  assert.equal(await locator.count(), count);
};
async function capture(name, fullPage = false) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations === 1)
        .map((a) => a.finished.catch(() => {})),
    ),
  );
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    "Body overflow " + name,
  );
  const text = await page.locator("body").innerText();
  assert(
    !/PRIVATE-|administration:|\bops\.[a-zA-Z]+/.test(text),
    "Sensitive fixture payload or missing label in " + name,
  );
  await page.screenshot({ path: resolve(out, name + ".png"), fullPage });
  screenshots.push(name);
  console.log(name);
}
async function testCaseEditing(id, staffToken, superToken) {
  const request = page.context().request;
  async function write(token, path, body) {
    const res = await request.post(base + "/api/v1/admin/cases" + path, {
      headers: { Authorization: "Bearer " + token },
      data: { ...body, request_key: crypto.randomUUID() },
    });
    assert.equal(res.status(), 200, "Expected a successful local case action");
    return res.json();
  }
  const item = await write(staffToken, "", {
    target_id: id,
    target_type: "generation",
    category: "support",
    note: "等待处理的反馈",
  });
  const path = "/" + item.id + "/actions";
  let current = await write(staffToken, path, {
    revision: item.revision,
    action: "claim",
    note: "客服接手",
  });
  for (let n = 1; n <= 29; n++) {
    current = await write(staffToken, path, {
      revision: current.revision,
      action: "note",
      note: "跟进反馈 " + n,
    });
  }
  await go("/cases?detail=" + item.id);
  const note = "暂存的客服跟进记录，不能覆盖其他人的操作";
  const details = dialog();
  const text = details.locator("textarea");
  await text.fill(note);
  await details.locator(".ops-pages button").last().click();
  await details.getByText("等待处理的反馈", { exact: true }).waitFor();
  await details.locator(".ops-pages button").first().click();
  await text.waitFor();
  assert.equal(await text.inputValue(), note);
  const owner = await write(superToken, path, {
    revision: current.revision,
    action: "claim",
    note: "超级管理员接手",
  });
  await button("添加记录", details).click();
  await details
    .getByRole("alert")
    .filter({ hasText: /工单已更新/ })
    .waitFor();
  assert.equal(errors.pop(), "/api/v1/admin/cases" + path + " 409");
  await details.getByRole("alert").getByRole("button").click();
  await details.getByText("超级管理员接手", { exact: true }).waitFor();
  await details.locator("textarea[readonly]").waitFor();
  assert.equal(await text.inputValue(), note);
  assert.equal(await details.getByText(note, { exact: true }).locator("xpath=ancestor::li").count(), 0);
  assert.equal(await details.locator("a[href*='audit']").count(), 0);
  await capture("case-conflict-mobile");
  await write(superToken, path, { revision: owner.revision, action: "resolve", note: "测试工单结案" });
}
try {
  await login("creator", "zh", "light", 390, "/admin/tasks");
  await page.locator(".admin-denied a[href='/projects']").waitFor();
  assert.equal(await page.locator(".admin-sidebar").count(), 0);
  await login("admin", "zh", "dark", 390, "/admin/tasks?kind=generation&state=uncertain#detail");
  await assertCount(button("查看详情"), 1);
  const superToken = await login("admin", "zh", "light", 1440, "/admin");
  await assertCount(page.locator(".desk-day"), 7);
  await button("14 天").click();
  await assertCount(page.locator(".desk-day"), 14);
  await page.locator("[data-card='success']").click();
  await page.locator(".desk-day").first().focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  const dayLink = page.locator(".desk-chart-key a");
  await dayLink.waitFor();
  const filters = new URL(await dayLink.getAttribute("href"), base).searchParams;
  assert.equal(filters.get("state"), "succeeded");
  assert.equal(filters.get("kind"), "generation");
  assert.equal(Date.parse(filters.get("until")) - Date.parse(filters.get("since")), 86400000);
  await page.locator(".desk-triage a[href*='kind=generation'][href*='state=uncertain']").click();
  await assertCount(button("查看详情"), 1);
  await detail();
  const revealCost = async () => {
    const disclosure = dialog().locator(".ops-cost");
    await disclosure.waitFor();
    if (!(await disclosure.evaluate(el => el.open))) await disclosure.locator(":scope > summary").click();
  };
  await revealCost();
  const hold = dialog().locator("a[href*='tab=reservations']");
  await hold.waitFor();
  const heldId = new URL(page.url()).searchParams.get("detail").split(":")[1];
  await capture("job-uncertain");
  await hold.click();
  await page
    .locator("table a[href*='" + heldId + "']")
    .first()
    .waitFor();
  await capture("billing-lookup");
  await go("/system");
  const issue = page.locator(".ops-signals a").first();
  await issue.waitFor();
  await capture("scheduler-queue");
  await issue.click();
  await button("查询 Temporal 状态").click();
  await page
    .locator(".ops-inspection")
    .getByText(/历史事件 51 条/)
    .waitFor();
  await page.locator(".ops-inspection").scrollIntoViewIfNeeded();
  await capture("scheduler-trace");
  await go("/tasks?kind=production&state=uncertain");
  await detail();
  const runPath = page.url().split("/admin")[1];
  await assertCount(rows(), 20);
  await page.locator(".ops-trace").scrollIntoViewIfNeeded();
  await page.locator(".ops-step a[href*='generation:']").first().waitFor();
  await capture("run-steps");
  await page.locator(".ops-trace .ops-pages button").last().click();
  await page.locator(".ops-trace .ops-pages").getByText("2", { exact: true }).first().waitFor();
  await assertCount(rows(), 12);
  await page.locator(".ops-step button").first().click();
  await page.locator(".ops-attempts .ops-activity").first().waitFor();
  await page.locator(".ops-attempts").getByText(/已加载「查找项目文件」/).waitFor();
  await page.locator(".ops-attempts").getByText(/个人技能 1.*v7.*搜索网页.*不可用/).waitFor();
  await capture("run-tool-routing");
  await page.locator(".ops-trace .ops-tabs button").last().click();
  await rows().first().getByText(/#32\b/).waitFor();
  await page.locator(".ops-trace .ops-pages button").last().click();
  await rows().first().getByText(/#12\b/).waitFor();
  await assertCount(rows(), 12);
  await page.locator(".ops-trace .ops-tabs button").nth(1).click();
  await page.locator(".ops-trace a[href*='" + heldId + "']").waitFor();
  await capture("run-jobs");
  const note = "渠道尚未确认受理，请同事先核实回执。";
  const caseUrl = await dialog().locator("a[href*='new=production']").getAttribute("href");
  const target = new URL(caseUrl, base).searchParams.get("target_id");
  await go("/cases?target_id=" + target);
  await page
    .getByText(/查看工单|当前没有匹配的工单/)
    .first()
    .waitFor();
  if (await button("查看工单").count()) {
    await button("查看工单").first().click();
  } else {
    await page.goto(base + caseUrl);
    await dialog()
      .locator(".ops-subject")
      .filter({ hasText: /暮色来信.*林间工作室/ })
      .waitFor();
    await dialog().locator("textarea").fill(note);
    await page.keyboard.press("Escape");
    await button("取消", page.getByRole("alertdialog")).click();
    assert.equal(await dialog().locator("textarea").inputValue(), note);
    await button("创建工单", dialog()).click();
  }
  await dialog().locator(".ops-timeline").getByText(note, { exact: true }).waitFor();
  if (await button("认领工单", dialog()).count()) {
    await dialog().locator("textarea").fill("已接手，待渠道反馈。");
    await button("认领工单", dialog()).click();
  }
  await dialog().locator(".ops-timeline").getByText("已接手，待渠道反馈。", { exact: true }).waitFor();
  await dialog().locator("a[href*='/admin/audit?target_id=']").waitFor();
  await capture("case-detail");
  await page.goto(base + caseUrl);
  await dialog()
    .getByText(/已有未结工单/)
    .waitFor();
  assert.equal(await dialog().locator("textarea").count(), 0);
  await dialog()
    .getByRole("link", { name: /查看工单/ })
    .click();
  await dialog().locator(".ops-timeline").getByText(note, { exact: true }).waitFor();
  await go("/channels");
  await page.locator("a.ops-warning").first().waitFor();
  await capture("channels", true);
  await page.locator("a.ops-warning").first().click();
  await assertCount(button("查看详情"), 1);
  await detail();
  assert.equal(new URL(page.url()).searchParams.get("detail"), "generation:" + heldId);
  await go("/tasks?kind=production");
  await detail();
  await page
    .locator(".admin-failed-step")
    .filter({ hasText: /4\.46|验收/ })
    .locator("a[href*='generation:']")
    .first()
    .click();
  await revealCost();
  await page
    .locator(".ops-evidence")
    .getByText(/验收未通过/)
    .first()
    .waitFor();
  assert.match(await dialog().innerText(), /4\.46/);
  await capture("validation-failure");
  await go("/users?search=creator-review");
  await detail();
  await dialog().locator(".ops-person-tabs button").nth(1).click();
  await dialog().locator(".ops-history .ops-activity").first().waitFor();
  await dialog().locator(".ops-tabs button").nth(1).click();
  await dialog().locator(".ops-history a[href*='generation:']").first().waitFor();
  await capture("user-finance");
  await button("账号操作", dialog()).click();
  const roleSelects = dialog().locator('.admin-account-actions button[aria-haspopup="listbox"]');
  await roleSelects.first().click();
  await page.getByRole("option", { name: "调整角色", exact: true }).click();
  await roleSelects.nth(1).click();
  await page.getByRole("option", { name: "超级管理员", exact: true }).click();
  await dialog()
    .getByText(/请确认授权对象/)
    .waitFor();
  await page.getByPlaceholder("简要说明原因，记录到操作日志").fill("权限预览，取消变更");
  await button("执行操作", dialog()).click();
  const confirmation = page.getByRole("alertdialog");
  await confirmation.getByText(/普通用户.*超级管理员/).waitFor();
  await capture("account-role-confirm");
  await button("取消", confirmation).click();
  await go("/trends");
  await button("登记支出").click();
  await dialog().locator("input[inputmode='decimal']").fill("23.45");
  await dialog().locator("input:not([type='date'])").last().fill("验收用虚拟账单");
  await button("保存当日总额", dialog()).click();
  await button("保存当日总额", page.getByRole("alertdialog")).click();
  await dialog().locator(".admin-success").waitFor();
  await dialog().locator("a[href*='audit']").click();
  await page.locator("tbody tr").first().waitFor();
  assert.match(await page.locator("tbody tr").first().innerText(), /23\.45/);
  await capture("expense-audit");
  await go("/trends");
  await page.locator(".ops-cash-row").first().waitFor();
  await capture("business", true);
  await login("operator", "en", "dark", 1210);
  await go(runPath);
  await assertCount(rows(), 20);
  assert.equal(await page.locator(".ops-credit, .ops-recover").count(), 0);
  assert.match((await page.locator("html").getAttribute("class")) || "", /dark/);
  await capture("run-english-dark");
  await login("editor");
  await go("/users");
  await page.waitForURL("**/admin/website");
  await page.getByRole("heading", { name: "官网首页", exact: true }).waitFor();
  assert.equal(await page.locator("nav a[href='/admin/tasks']").count(), 0);
  await login("finance");
  await go("");
  await page.locator(".desk-kpi[data-card=projects]").waitFor();
  assert.equal(await page.locator("a.desk-kpi[data-card=projects]").count(), 0);
  assert.equal(await page.locator(".desk-summary a[href^='/admin/channels']").count(), 0);
  await go("/trends");
  await page.locator(".ops-cash-row").first().waitFor();
  assert.equal(await button("登记支出").count(), 0);
  assert.equal(await page.locator("nav a[href='/admin/models']").count(), 0);
  const staffToken = await login("support", "zh", "dark", 390);
  await go("/billing");
  await page.waitForURL("**/admin");
  await page.locator(".ops-counters a").first().waitFor();
  assert.equal(await page.locator(".ops-counters a[href*='billing']").count(), 0);
  await capture("support-mobile", true);
  await go(runPath);
  await assertCount(rows(), 20);
  assert.equal(await page.locator(".ops-inspection").count(), 0);
  await page.locator(".ops-step button").first().click();
  await page.locator(".ops-attempts").getByText(/个人技能 1.*v7.*搜索网页.*不可用/).waitFor();
  await capture("support-trace-mobile");
  await testCaseEditing(heldId, staffToken, superToken);
  await login("admin", "zh", "light", 390);
  await go("/channels");
  await page.locator(".ops-warning").first().waitFor();
  await capture("channels-mobile", true);
  await go("/trends");
  await page.locator(".ops-cash-row").first().waitFor();
  await capture("trends-mobile", true);
  assert.deepEqual(errors, []);
  await writeFile(
    resolve(out, "operations-result.json"),
    JSON.stringify({ screenshots, errors, isolated: true }, null, 2),
  );
  console.log("Operations browser acceptance passed");
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: resolve(out, "operations-error.png") });
    console.error("Failure on", new URL(page.url()).pathname, errors);
  }
  throw error;
} finally {
  await browser.close();
}
