// Run against a built frontend with APP_URL. The API fixture stays in the browser.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const base = process.env.APP_URL || "http://127.0.0.1:5173";
const url = base + "/projects/" + projectId + "/workbench?conversation=chat-fixture";

async function checkTabs(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 768, hasTouch: width < 768, reducedMotion: "reduce" });
  try {
    const fixture = await installMobileFixture(context);
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: "msg-" + (index + 1), ordinal: index + 1, role: index % 2 ? "assistant" : "user",
      content: "镜头停在清晨的长街，远处传来雨声。".repeat(12),
      status: "completed", context: {}, progress: [], created_at: "2026-12-01T00:00:00Z",
    }));
    await context.route("**/conversations/chat-fixture", route => route.fulfill({ json: {
      id: "chat-fixture", title: "长对话", work_id: null, archived: false, has_older: false, messages,
    } }));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const log = page.getByRole("log", { name: "对话内容" });
    const checkShell = async () => {
      assert.deepEqual(await page.locator(".app-main").evaluate(el => [window.scrollY, el.scrollTop, el.scrollHeight - el.clientHeight]), [0, 0, 0]);
    };
    const waitForOffset = (ordinal, offset) => page.waitForFunction(([ordinal, offset]) => {
      const log = document.querySelector('[role="log"]');
      const row = log?.querySelector('[data-ordinal="' + ordinal + '"]');
      return row && Math.abs(row.getBoundingClientRect().top - log.getBoundingClientRect().top - offset) < 2;
    }, [ordinal, offset], { timeout: 5000 });

    await page.goto(url + "&message=msg-8&ordinal=8");
    await waitForOffset(8, 16);
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.getByRole("tablist", { name: "工作台视图" }).count(), 0);
    await checkShell();
    await log.evaluate(el => {
      el.scrollTop += el.querySelector('[data-ordinal="20"]').getBoundingClientRect().top - el.getBoundingClientRect().top + 18;
    });
    await waitForOffset(20, -18);
    await checkShell();
    await page.getByRole("button", { name: "回到最新消息" }).click();
    const atEnd = () => page.waitForFunction(() => {
      const el = document.querySelector('[role="log"]');
      return el && el.scrollHeight - el.clientHeight - el.scrollTop < 2;
    }, undefined, { timeout: 5000 });
    await atEnd();
    await page.goto(url + "&view=overview&message=msg-8&ordinal=8");
    await waitForOffset(8, 16);
    assert.equal(await page.getByText("项目概览", { exact: true }).count(), 0);
    await checkShell();
    assert.deepEqual(fixture.blockedWrites, []);
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}×${height} direct chat entry, message links and following latest`);
  } finally {
    await context.close();
  }
}

try {
  for (const [width, height] of [[2120, 960], [1280, 570], [390, 844]]) await checkTabs(width, height);
} finally {
  await browser.close();
}
