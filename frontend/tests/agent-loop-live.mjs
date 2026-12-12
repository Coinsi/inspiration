// Called by backend/scripts/verify_agent_chat.py. Only use the isolated loopback fixture.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const url = new URL(process.env.AGENT_TEST_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.protocol, "http:");
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/agent-chat/live");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1536, height: 960 }, locale: "zh-CN" });
page.setDefaultTimeout(20000);
const errors = [], sends = [], reads = [];
page.on("pageerror", e => errors.push(e.message));
page.on("console", msg => { if (msg.type() === "error") console.log("Console", msg.text().slice(0, 240)); });
page.on("response", async response => {
  if (response.url().includes("/api/v1/") && response.status() >= 400)
    console.log(response.status(), new URL(response.url()).pathname, (await response.text().catch(() => "")).slice(0, 320));
});
await page.route("**/*", route => {
  const req = route.request();
  const address = new URL(req.url());
  if (address.origin !== url.origin) {
    errors.push("Unexpected remote URL " + address.origin);
    return route.abort();
  }
  if (req.method() === "POST" && address.pathname.endsWith("/messages")) sends.push(req.postDataJSON());
  if (req.method() === "GET" && address.pathname.includes("/production/runs/")) reads.push(address.pathname);
  return route.continue();
});
await page.addInitScript(token => {
  localStorage.setItem("inspiration_token", token);
  localStorage.setItem("inspiration_lang", "zh");
}, process.env.AGENT_TEST_TOKEN);
const button = name => page.getByRole("button", { name, exact: true });
const editor = page.locator(".conversation-compose textarea");
const screenshot = async name => page.screenshot({
  path: resolve(out, name + ".png"), fullPage: true, animations: "disabled",
});
async function send(text) {
  await editor.fill(text);
  await page.waitForFunction(() => !document.querySelector(".conversation-send")?.disabled);
  await editor.press("Enter");
  console.log("Sent", text);
}
async function confirm(name) {
  const choice = button(name);
  await choice.waitFor({ timeout: 42000 });
  await choice.evaluate(el => { el.click(); el.click(); });
}
async function done(label, timeout = 40000) {
  await page.getByText(label, { exact: false }).last().waitFor({ timeout });
  console.log("Received", label);
}
try {
  await page.goto(url.href);
  await button("助手设置").click();
  await page.getByText("标准流程", { exact: true }).click();
  await page.getByRole("option", { name: "长流程" }).click();
  await page.getByLabel("允许提议 E2B 沙箱").check();
  await button("完成").click();
  await send("请记住我的声音设计偏好，用远处的两声汽笛。");
  await done("保存创作记忆");
  await screenshot("01-memory");
  await confirm("确认保存");
  await done("已经记下声音偏好");
  await send("把这个声音写进小说《潮声》的第一章，保存到项目里。");
  await done("新建小说与首章");
  await page.locator(".conversation-decision summary").click();
  await screenshot("02-novel");
  await confirm("确认保存");
  await done("第一章已保存");
  await button("查看归港").last().click();
  await page.locator(".library-content").filter({ hasText: "海面起雾" }).waitFor();
  await button("引用到对话").click();
  await screenshot("03-file");
  await button("收起项目文件").click();
  await send("读这一章，再用沙箱求和，计算 1 到 100 的总和。");
  await done("运行沙箱代码");
  assert.ok(await button("允许本次运行").isDisabled());
  await page.locator(".conversation-decision summary").click();
  await screenshot("04-sandbox");
  await confirm("允许本次运行");
  await done("沙箱求和结果为 5050");
  await send("请为归港做三段视频，先估价，确认后提交。");
  const budget = page.locator(".conversation-plan-decision input");
  await budget.waitFor({ timeout: 45000 });
  assert.ok(await button("确认制作计划").isDisabled());
  await budget.fill("1000");
  await screenshot("05-approval");
  await confirm("确认制作计划");
  await page.waitForFunction(() => !document.querySelector(".conversation-plan-decision"));
  await screenshot("06-progress");
  const current = page.url();
  await page.reload();
  assert.equal(page.url(), current);
  await done("三段视频已生成并通过技术检查", 160000);
  const last = page.locator(".conversation-message-assistant").last();
  const activity = last.locator(".conversation-run-log summary");
  await activity.click();
  await screenshot("07-activity");
  await activity.click();
  await last.scrollIntoViewIfNeeded();
  const clips = last.locator(".media-player");
  assert.equal(await clips.count(), 3);
  for (let index = 0; index < 3; index++) {
    const clip = clips.nth(index);
    await clip.locator(".media-play-surface").click();
    const video = clip.locator("video");
    await video.waitFor();
    await page.waitForFunction(el => el.readyState >= 2 && el.currentTime > 0 && !el.paused,
      await video.elementHandle());
    const dimensions = await video.evaluate(el => {
      el.pause();
      return [el.videoWidth, el.videoHeight, el.duration];
    });
    assert.deepEqual(dimensions, [320, 180, 2]);
  }
  await screenshot("07-result");
  assert.equal(sends.length, 8);
  assert.equal(new Set(sends.map(s => s.request_key)).size, 8);
  assert.equal(sends[4].project_files[0].kind, "chapter");
  assert.equal(sends[7].production.budget_points, 1000);
  assert.equal(reads.length, 0);
  assert.deepEqual(errors, []);
  console.log("PASS browser through reload, 8 idempotent chat requests including 4 approvals.");
} catch (error) {
  await screenshot("error");
  console.error("Page", (await page.locator("body").innerText()).slice(-1400), errors);
  throw error;
} finally {
  await browser.close();
}
