// Run against the frontend with APP_URL. All API traffic is served by browser fixtures.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const url = (process.env.APP_URL || "http://127.0.0.1:5173") + "/projects/" + projectId + "/workbench";
const screenshots = resolve("../test-results/conversation-tabs");
const now = "2026-12-01T00:00:00Z";
const message = (id, ordinal, content, role) => ({
  id, ordinal, content, role, status: "completed", context: {}, progress: [], created_at: now,
});
const conversation = (id, title, messages = []) => ({ id, title, messages, has_older: false, archived: false, work_id: null, updated_at: now });

async function run(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 768, hasTouch: width < 768, reducedMotion: "reduce" });
  try {
    const fixture = await installMobileFixture(context);
    const story = conversation("story", "第一章 · 雨夜的相遇", Array.from({ length: 38 }, (_, i) =>
      message("story-" + i, i + 1, "远处传来雨声，镜头缓缓移向街角。".repeat(12), i % 2 ? "assistant" : "user")));
    const film = conversation("film", "夜景分镜 · 镜头节奏与人物动作", [message("film-1", 1, "黄昏的空镜", "user")]);
    film.activity = "paused";
    const records = new Map([[story.id, story], [film.id, film]]);
    const creates = [], sends = [], pending = new Map(), received = new EventEmitter();
    const generating = new Set(), detailReads = [], activityPages = [];
    await context.route("**/projects/" + projectId + "/providers", route => route.fulfill({ json: [{
      provider_name: "text-fixture", kind: "llm", enabled: true, config: { model: "text", label: "测试模型", is_default: true },
    }] }));
    await context.route("**/projects/" + projectId + "/conversations**", async route => {
      const req = route.request();
      const [, id, action] = new URL(req.url()).pathname.split("/conversations").at(-1).split("/");
      if (req.method() === "GET") {
        if (id === "activity") {
          const ids = new URL(req.url()).searchParams.getAll("ids");
          assert.ok(ids.length > 0 && ids.length <= 32 && new Set(ids).size === ids.length);
          activityPages.push(ids);
          return route.fulfill({ json: ids.flatMap(key => {
            const messages = records.get(key)?.messages ?? [];
            const status = messages.find(item => item.status !== "completed")?.status;
            return status ? [{ id: key, status: status === "running" ? "busy" : status }] : [];
          }) });
        }
        if (id && !action) detailReads.push(id);
        if (action === "events") return route.fulfill({ contentType: "text/event-stream", body: "event: unavailable\ndata: {}\n\n" });
        return route.fulfill({ json: id ? records.get(id) : [...records.values()] });
      }
      const data = req.postDataJSON();
      if (!id && req.method() === "POST") {
        creates.push(data.id);
        if (!records.has(data.id)) records.set(data.id, conversation(data.id, "新的对话"));
      } else if (action === "messages" && req.method() === "POST") {
        sends.push({ id, ...data });
        const status = await new Promise(done => { pending.set(id, done); received.emit("send", id); });
        pending.delete(id);
        if (status !== 200) return route.fulfill({ status, json: { error: { code: "UPSTREAM_ERROR", message: "暂时无法发送" } } });
        const row = records.get(id);
        row.title = data.content;
        row.messages = [message(id + "-1", 1, data.content, "user"), message(id + "-2", 2, "回复已保存：" + data.content, "assistant")];
        if (generating.has(id)) { row.messages[1].status = "running"; row.messages[1].content = ""; }
      } else if (req.method() === "PATCH" && id && data.title) {
        records.get(id).title = data.title;
      } else throw new Error("Unexpected mutation " + req.method() + " " + req.url());
      await route.fulfill({ json: records.get(id || data.id) });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    const list = page.getByRole("tablist", { name: "已打开的对话" });
    const active = list.getByRole("tab", { selected: true });
    const input = page.getByRole("textbox", { name: "对话消息" });
    const plus = page.getByRole("button", { name: "新建对话页签" });
    const all = page.locator(".conversation-heading").getByRole("button", { name: "全部对话" });
    const dialog = page.getByRole("dialog", { name: "全部对话" });
    const choose = async title => { await all.click(); await dialog.getByRole("button", { name: title, exact: true }).click(); };
    const close = async title => {
      const button = list.getByRole("button", { name: "关闭页签 · " + title, exact: true });
      if (!await button.isVisible()) await list.getByRole("tab", { name: title, exact: true }).click();
      await button.click();
    };
    const expectActive = title => list.getByRole("tab", { name: title, selected: true, exact: true }).waitFor();
    const draftId = () => new URL(page.url()).searchParams.get("draft");
    const expectInput = value => page.waitForFunction(text => document.querySelector(".conversation-compose textarea")?.value === text, value);
    const send = async () => {
      const sent = once(received, "send");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await sent;
    };
    const reply = async (id, status = 200) => {
      assert.ok(pending.has(id));
      const received = page.waitForResponse(res => res.url().endsWith("/" + id + "/messages"));
      pending.get(id)(status);
      await received;
    };
    const expectPosition = async () => {
      try {
        await page.waitForFunction(() => {
          const log = document.querySelector('[role="log"]'), row = log?.querySelector('[data-ordinal="15"]');
          return row && Math.abs(row.getBoundingClientRect().top - log.getBoundingClientRect().top + 12) < 2;
        });
      } catch (error) {
        const position = await log.evaluate(el => ({
          location: location.search, scroll: el.scrollTop, height: el.clientHeight, total: el.scrollHeight,
          offset: el.querySelector('[data-ordinal="15"]')?.getBoundingClientRect().top - el.getBoundingClientRect().top,
          saved: sessionStorage.getItem("conversation.mobile-user.mobile-fixture.story.position"),
        }));
        throw new Error("Reading position " + JSON.stringify(position), { cause: error });
      }
    };
    await page.goto(url + "?conversation=story");
    await expectActive(story.title);
    // Only this conversation is open, but a previous session left work paused.
    // The recent list seeds the indicator without fetching any other transcript.
    const badge = all.locator(".conversation-activity-count");
    await badge.filter({ hasText: /^1$/ }).waitFor();
    assert.equal(await list.getByRole("tab").count(), 1);
    assert.equal(detailReads.includes(film.id), false);
    assert.deepEqual(activityPages, []);
    await all.click();
    await dialog.getByRole("button", { name: film.title, exact: true }).getByText("已暂停").waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    delete film.activity;
    const log = page.getByRole("log", { name: "对话内容" });
    await log.locator('[data-ordinal="38"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => {
      const el = document.querySelector('[role="log"]');
      return el && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    });
    await log.evaluate(el => { el.scrollTop += el.querySelector('[data-ordinal="15"]').getBoundingClientRect().top - el.getBoundingClientRect().top + 12; });
    await expectPosition();
    // A late media size above the viewport must not move the message the
    // reader just selected, even with native scroll anchoring disabled.
    await log.evaluate(async el => {
      el.style.overflowAnchor = "none";
      await new Promise(done => requestAnimationFrame(done));
      el.querySelector('[data-ordinal="3"]').style.paddingBottom = "91px";
      await new Promise(done => requestAnimationFrame(done));
    });
    await expectPosition();
    await choose(film.title);
    await expectActive(film.title);
    await choose(story.title);
    await expectPosition();
    assert.equal(await list.getByRole("tab").count(), 2);
    await page.goBack();
    await expectActive(film.title);
    await page.goForward();
    await expectActive(story.title);

    await plus.click();
    const a = draftId(), first = "给第一章设计一组镜头";
    assert.ok(a);
    assert.ok(await input.evaluate(el => el === document.activeElement));
    await input.fill(first);
    await expectActive(first);
    await plus.click();
    const b = draftId(), second = "为第二章设计街道场景";
    assert.ok(b && b !== a);
    await expectInput("");
    await input.fill(second);
    await expectActive(second);
    await page.reload();
    await expectActive(second);
    await expectInput(second);
    assert.equal(await list.getByRole("tab").count(), 4);
    assert.deepEqual(creates, []);
    await list.getByRole("tab", { name: first }).click();
    await expectInput(first);
    await active.press("ArrowRight");
    await expectActive(second);
    assert.ok(await active.evaluate(el => el === document.activeElement));
    await close(first);
    await expectActive(second);
    await choose(first);
    await expectInput(first);
    assert.deepEqual(creates, []);
    await page.screenshot({ path: resolve(screenshots, "tabs-" + width + ".png") });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const strip = await list.boundingBox(), current = await active.boundingBox();
    assert.ok(current.x >= strip.x - 1 && current.x + current.width <= strip.x + strip.width + 1, "active tab is visible");

    await send(); // A stays pending while B sends and receives its own reply.
    await list.getByRole("tab", { name: second }).click();
    await expectInput(second);
    await send();
    await reply(b);
    await page.waitForURL(loc => loc.searchParams.get("conversation") === b);
    await log.getByText("回复已保存：" + second, { exact: true }).waitFor();
    await input.fill("在第二个会话继续写");
    generating.add(a);
    story.messages.at(-1).status = "needs_review";
    film.messages.push({ ...message("film-2", 2, "", "assistant"), status: "paused" });
    const openedActivity = page.waitForResponse(res => {
      const url = new URL(res.url());
      return url.pathname.endsWith("/conversations/activity") && url.searchParams.getAll("ids").includes(a);
    });
    await reply(a);
    await openedActivity;
    const progress = list.getByRole("tab", { name: new RegExp(first) }).getByRole("img", { name: "正在处理" });
    await list.getByRole("img", { name: "等待你审阅" }).waitFor();
    await list.getByRole("img", { name: "已暂停" }).waitFor();
    await progress.waitFor();
    assert.equal(await badge.innerText(), "3");
    assert.match(await all.getAttribute("aria-description"), /3 个对话/);
    assert.deepEqual(activityPages.at(-1).sort(), [a, story.id, film.id].sort());
    const countBefore = detailReads.filter(key => key === a).length;
    const activityBefore = activityPages.length;
    await page.screenshot({ path: resolve(screenshots, "background-" + width + ".png") });
    story.messages.at(-1).status = "completed";
    film.messages.pop();
    const background = records.get(a).messages[1];
    background.status = "completed";
    background.content = "回复已保存：" + first;
    await progress.waitFor({ state: "detached", timeout: 12000 });
    assert.ok(activityPages.length > activityBefore);
    await badge.waitFor({ state: "detached" });
    assert.equal(detailReads.filter(key => key === a).length, countBefore, "no background transcript polls");
    assert.equal(await list.getByRole("img", { name: /已暂停|等待你审阅|正在处理/ }).count(), 0);
    await expectActive(second);
    await expectInput("在第二个会话继续写");
    await list.getByRole("tab", { name: first }).click();
    await log.getByText("回复已保存：" + first, { exact: true }).waitFor();
    assert.equal(await log.getByText("回复已保存：" + second).count(), 0);
    assert.ok(detailReads.filter(key => key === a).length > countBefore, "refresh the foreground transcript");
    assert.deepEqual(creates, [a, b]);
    assert.deepEqual(sends.map(({ id, content }) => [id, content]), [[a, first], [b, second]]);
    assert.notEqual(sends[0].request_key, sends[1].request_key);

    // Let B fail while its editor is hidden. Retry with the same request key,
    // close it in flight, and check that its eventual success stays in history.
    await list.getByRole("tab", { name: second, exact: true }).click();
    const retry = "在第二个会话继续写";
    await expectInput(retry);
    await send();
    await list.getByRole("tab", { name: first, exact: true }).click();
    const views = page.getByRole("tablist", { name: "工作台视图" });
    await views.getByRole("tab", { name: "项目概览" }).click();
    await reply(b, 503);
    await views.getByRole("tab", { name: "创作对话" }).click();
    await expectActive(first);
    await list.getByRole("tab", { name: new RegExp(second) }).getByRole("img", { name: "操作失败" }).waitFor();
    await list.getByRole("tab", { name: new RegExp(second) }).click();
    await expectInput(retry);
    await send();
    await close(second);
    await reply(b);
    await list.getByRole("tab", { name: retry, exact: true }).waitFor({ state: "detached" });
    await choose(retry);
    await log.getByText("回复已保存：" + retry, { exact: true }).waitFor();
    assert.deepEqual(sends.slice(2).map(request => request.content), [retry, retry]);
    assert.equal(sends[2].request_key, sends[3].request_key);

    // Closing a saved tab and opening it from history must keep its server record.
    await close(first);
    await choose(first);
    await log.getByText("回复已保存：" + first, { exact: true }).waitFor();
    await active.press("Delete");
    const tabsBefore = await list.getByRole("tab").count();
    for (let i = 0; i < tabsBefore; i++) await active.press("Delete");
    await expectActive("新对话");
    assert.equal(await list.getByRole("tab").count(), 1);
    assert.equal(await input.inputValue(), "");
    assert.deepEqual(creates, [a, b]);
    // The old single-draft experience also allowed returning after the browser was closed.
    await input.fill("下次继续的草稿");
    await expectActive("下次继续的草稿");
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(url);
    await expectInput("下次继续的草稿");
    if (width >= 768) {
      for (let i = 0; i < 7; i++) {
        const title = "第" + (i + 1) + "场 · 角色走位与长镜头的讨论";
        await plus.click();
        await input.fill(title);
        await expectActive(title);
      }
      const end = await list.evaluate(el => el.scrollLeft);
      assert.ok(end > 0, "long tab strip overflows horizontally");
      await list.hover();
      await page.mouse.wheel(0, -250);
      await page.waitForFunction(offset => document.querySelector(".conversation-tab-list").scrollLeft < offset, end);
      assert.equal(await page.evaluate(() => window.scrollY), 0);
    }
    assert.deepEqual(fixture.blockedWrites, []);
    assert.deepEqual(errors, []);
    console.log("PASS " + width + "×" + height + " history, keyboard, draft recovery, scroll, simultaneous replies, background progress and retry after failure");
  } finally { await context.close(); }
}

try {
  await mkdir(screenshots, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]]) await run(width, height);
} finally { await browser.close(); }
