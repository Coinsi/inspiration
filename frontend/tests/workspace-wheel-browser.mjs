// Set APP_URL to a running frontend. All API responses are browser fixtures.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = process.env.MOBILE_WEBKIT === "1" ? await webkit.launch() : await chromium.launch({ channel: "chrome" });
const base = process.env.APP_URL || "http://127.0.0.1:5173";
const context = await browser.newContext({ viewport: { width: 1280, height: 480 }, reducedMotion: "reduce" });
try {
  const fixture = await installMobileFixture(context, { theme: "light" });
  let blockCount = 1;
  await context.route("**/api/v1/projects/*/scripts/wheel-test", route => route.fulfill({ json: {
    id: "wheel-test", title: "滚轮验收", code: "TEST", status: "draft", content_revision: "v1",
    updated_at: "2026-11-01T00:00:00Z",
    content_blocks: Array.from({ length: blockCount }, (_, i) => ({ block_type: "action", text: "人物走到窗前。" + i })),
  } }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const visit = route => page.goto(base + "/projects/" + projectId + "/" + route);
  const scroll = locator => locator.evaluate(el => ({ top: el.scrollTop, range: el.scrollHeight - el.clientHeight }));
  // Read asynchronously until the wheel event moves the intended element on the compositor.
  const wheelOver = async (target, owner) => {
    await target.hover();
    const before = await scroll(owner);
    assert.ok(before.range - before.top > 8, "The expected scroll owner must have room to move");
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(([node, top]) => node.scrollTop > top + 2, [await owner.elementHandle(), before.top], { timeout: 2500 });
    return { before: before.top, after: (await scroll(owner)).top };
  };
  const shell = page.locator(".app-main");
  const chatBody = page.locator(".conversation-main");
  await visit("workbench");
  const draft = page.getByRole("textbox", { name: "对话消息", exact: true });
  await draft.waitFor();
  assert.ok((await scroll(draft)).range <= 1);
  console.log("PASS empty composer scrolls below the workbench tabs", await wheelOver(draft, chatBody));
  assert.equal((await scroll(shell)).range, 0);

  await draft.fill(Array.from({ length: 90 }, (_, i) => "描写清晨的画面 " + i).join("\n"));
  await draft.evaluate(el => { el.scrollTop = 0; });
  await draft.hover();
  const outerBefore = (await scroll(chatBody)).top;
  console.log("PASS long draft scrolls inside the editor", await wheelOver(draft, draft));
  assert.equal((await scroll(chatBody)).top, outerBefore);

  await visit("workbench?conversation=chat-fixture");
  const history = page.getByRole("log", { name: "对话内容", exact: true });
  await page.locator("#conversation-message-message-2").waitFor();
  await history.evaluate(el => { el.scrollTop = el.scrollHeight; });
  console.log("PASS history at the bottom can reveal the composer", await wheelOver(history, chatBody));
  const sendBox = await page.locator(".conversation-send").boundingBox();
  const bodyBox = await chatBody.boundingBox();
  assert.ok(sendBox.y + sendBox.height <= bodyBox.y + bodyBox.height + 1);
  assert.equal((await scroll(shell)).range, 0);

  await visit("scripts/wheel-test");
  const paper = page.locator(".writing-paper-scroll");
  await paper.waitFor();
  assert.ok((await scroll(paper)).range <= 1);
  console.log("PASS short manuscript scrolls the shell", await wheelOver(paper, shell));
  blockCount = 90;
  await page.reload();
  await paper.locator(".writing-block-input").nth(89).waitFor({ state: "attached" });
  await paper.hover();
  const prior = (await scroll(shell)).top;
  console.log("PASS long manuscript scrolls inside the editor", await wheelOver(paper, paper));
  assert.equal((await scroll(shell)).top, prior);
  assert.deepEqual(fixture.blockedWrites, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
