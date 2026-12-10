// Run against an isolated development instance. This creates and then archives a test project.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const { APP_URL, PLAYWRIGHT_MODULE, TEST_EMAIL, TEST_PASSWORD } = process.env;
assert.ok(
  APP_URL && PLAYWRIGHT_MODULE && TEST_EMAIL && TEST_PASSWORD,
  "Set the test server, Playwright module and test account",
);
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  reducedMotion: "reduce",
});
const page = await context.newPage();
let projectId;
try {
  await page.goto(APP_URL);
  await page.getByRole("link", { name: "让 Agent 帮我创作" }).click();
  await page.getByRole("link", { name: "查看分镜检查案例" }).click();
  await page.getByRole("button", { name: "预览采用效果" }).click();
  await page.locator(".method-lines").getByText("她的左手把同一封信递进门内。").waitFor();
  await page.getByRole("link", { name: "交给外部 Agent" }).click();
  await page.getByText("登录后选择项目，继续「镜头连续性检查」。").waitFor();
  await page.locator("#login-email").fill(TEST_EMAIL);
  await page.locator("#login-password").fill(TEST_PASSWORD);
  await page.locator("form button[type=submit]").click();
  await page.getByRole("heading", { name: "选择项目，继续「镜头连续性检查」" }).waitFor();
  await page.locator("main").getByRole("button", { name: "新建项目" }).first().click();
  const dialog = page.getByRole("dialog");
  const name = "创作方法验收 " + randomUUID().slice(0, 8);
  await dialog.getByLabel("项目名称", { exact: true }).fill(name);
  const created = page.waitForResponse(
    (r) => r.url().endsWith("/api/v1/projects/with-cover") && r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
  const response = await created;
  assert.ok(response.ok());
  projectId = (await response.json()).id;
  await page.waitForURL(`**/projects/${projectId}/methods/shot-continuity?via=external`);
  await page.getByRole("button", { name: "添加案例中的两个镜头" }).click();
  const selection = page.locator(".method-objects input:checked");
  await selection.nth(1).waitFor();
  await page.getByRole("textbox", { name: "补充要求（可选）" }).fill("只核对持信手");
  await page.reload();
  await selection.nth(1).waitFor();
  const prompt = await page.getByRole("textbox", { name: "发给助手的任务说明" }).inputValue();
  assert.ok(prompt.includes(projectId) && prompt.includes("只核对持信手"));
  assert.ok(prompt.includes("revision=1") && !prompt.includes("insp_mcp_"));
  assert.equal((prompt.match(/^- shot [\da-f-]{36} /gm) || []).length, 2);
  await page.getByRole("link", { name: "连接外部助手", exact: true }).click();
  const endpoint = await page.getByLabel("服务器地址").inputValue();
  assert.equal(endpoint, new URL(`/api/v1/projects/${projectId}/mcp`, APP_URL).href);
  await page.getByRole("link", { name: "返回任务说明" }).click();
  await selection.nth(1).waitFor();
  await page.getByRole("link", { name: "网页创作助理" }).click();
  assert.ok(await page.getByRole("button", { name: "开始任务" }).isEnabled());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log("Public case, login, new project, sample import, scoped handoff and return passed.");
} finally {
  try {
    if (projectId) {
      const token = await page.evaluate(() => localStorage.getItem("inspiration_token"));
      const response = await context.request.delete(
        new URL(`/api/v1/projects/${projectId}`, APP_URL).href,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      assert.ok(response.ok(), "Could not archive the test project");
    }
  } finally {
    await browser.close();
  }
}
