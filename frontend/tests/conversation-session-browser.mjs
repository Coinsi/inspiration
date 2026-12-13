// Production bundle with local browser fixtures. No account or provider calls.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const base = process.env.APP_URL || "http://127.0.0.1:5173";
assert.ok(["127.0.0.1", "localhost"].includes(new URL(base).hostname));
const browser = await chromium.launch({ channel: "chrome" });
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/conversation-session");
await mkdir(out, { recursive: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
const fixture = await installMobileFixture(context);
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors = [];
page.on("pageerror", e => errors.push(e.message));

const key = "inspiration_token";
const original = "mobile-fixture-token";
const path = "/projects/" + projectId + "/workbench?conversation=chat-fixture";
const now = new Date().toISOString();
const chat = {
  id: "chat-fixture", title: "归港剪辑", work_id: null, archived: false, updated_at: now, has_older: false,
  messages: [
    { id: "1", ordinal: 1, role: "user", content: "把这两段视频剪起来。", status: "completed", created_at: now, context: {}, progress: [] },
    { id: "2", ordinal: 2, role: "assistant", content: "正在核对两段原片", status: "running", created_at: now, context: {}, progress: [] },
  ],
};
let expire, connected, reads = 0, streams = 0, logins = 0, offline = false;
let revoke, pendingStream, denied = 0;
const interrupted = new Promise(r => { pendingStream = r; });
const changed = new Promise(r => { revoke = r; });
const resume = new Promise(r => { expire = r; });
const started = new Promise(r => { connected = r; });
await context.route("**/api/v1/**", async route => {
  const req = route.request();
  const endpoint = new URL(req.url()).pathname;
  const json = (body, status = 200) => route.fulfill({ json: body, status });
  if (endpoint === "/api/v1/me" && offline) return json({ error: { code: "UNAVAILABLE" } }, 503);
  if (endpoint === "/api/v1/me" && req.headers()["authorization"] === "Bearer session-of-peer") {
    return json({
      user: { id: "peer", username: "other", display_name: "另一位创作者", is_active: true },
      memberships: [{ project_id: projectId, role: "admin" }],
    });
  }
  if (endpoint.endsWith("/auth/providers")) return json({ registration_enabled: false, providers: [] });
  if (endpoint.endsWith("/auth/login")) {
    logins++;
    assert.equal(req.method(), "POST");
    return json({ access_token: "resumed" });
  }
  if (req.method() === "GET" && endpoint.endsWith("/conversations/chat-fixture/events")) {
    streams++;
    assert.equal(req.headers()["authorization"], "Bearer " + original);
    if (streams > 1) {
      pendingStream();
      await changed;
      return json({}, 403);
    }
    connected();
    await resume;
    return json({ error: { code: "UNAUTHORIZED" } }, 401);
  }
  if (req.method() === "GET" && endpoint.endsWith("/conversations/chat-fixture")) {
    reads++;
    if (denied === 404) return route.fulfill({ body: "", status: 404 });
    if (denied) return json({ error: { code: "FORBIDDEN", message: "对话权限已变更" } }, 403);
    return json(chat);
  }
  return route.fallback();
});

try {
  await page.goto(base + path);
  const draft = "剪辑结束后请先展示，不要再次提交。";
  const input = page.getByRole("textbox", { name: "对话消息" });
  await input.waitFor();
  await Promise.race([started, new Promise((_, reject) => {
    setTimeout(() => reject(new Error("The active conversation never connected")), 12_000).unref();
  })]);
  await input.fill(draft);
  await page.waitForFunction(value => Object.keys(localStorage).some(k =>
    k.endsWith(".chat-fixture.draft") && localStorage.getItem(k) === JSON.stringify(value)), draft);
  const returnPath = new URL(page.url()).pathname + new URL(page.url()).search;
  expire();
  await page.waitForURL(url => url.pathname === "/login");
  const login = new URL(page.url());
  assert.equal(login.searchParams.get("next"), returnPath);
  assert.equal(await page.evaluate(k => localStorage.getItem(k), key), null);
  const before = reads;
  chat.messages[1].status = "completed";
  chat.messages[1].content = "时间线已保存。";
  await page.locator("#login-email").fill("author@example.test");
  await page.locator('input[type="password"]').fill("local-fixture");
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL(url => url.pathname + url.search === returnPath);
  await page.getByText("时间线已保存。", { exact: true }).last().waitFor();
  assert.equal(await input.inputValue(), draft);
  assert.equal(logins, 1);
  assert.equal(streams, 1);
  assert.ok(reads > before && reads - before <= 2);
  assert.deepEqual(fixture.blockedWrites, []);
  await page.screenshot({ path: resolve(out, "resumed.png") });

  // A failed account read during a cold open must not discard a valid session.
  offline = true;
  await page.reload();
  await page.getByRole("button", { name: "重试", exact: true }).waitFor();
  assert.equal(await page.evaluate(k => localStorage.getItem(k), key), original);
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, returnPath);
  await page.screenshot({ path: resolve(out, "retry.png") });
  offline = false;
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await page.getByText("时间线已保存。", { exact: true }).last().waitFor();
  assert.equal(await input.inputValue(), draft);
  assert.equal(logins, 1);

  // A background stream loses access while a previous result is on screen.
  // No cached turn or send/approval control may remain actionable after denial.
  chat.messages[1].status = "running";
  await page.reload();
  await input.waitFor();
  await Promise.race([interrupted, new Promise((_, reject) => {
    setTimeout(() => reject(new Error("No stream for the running turn")), 12_000).unref();
  })]);
  await page.getByText(chat.messages[0].content, { exact: true }).last().waitFor();
  denied = 403;
  const initial = reads;
  revoke();
  const retry = page.getByRole("button", { name: "重新加载", exact: true });
  await retry.waitFor();
  await page.getByText("对话权限已变更").first().waitFor();
  assert.equal(reads, initial + 1);
  assert.equal(await page.getByText(chat.messages[0].content).count(), 0);
  assert.equal(await input.count(), 0);
  assert.equal(await page.locator(".conversation-connection").count(), 0);
  await page.screenshot({ path: resolve(out, "unavailable.png") });
  denied = 404;
  await retry.click();
  await page.locator('[role="alert"]').filter({ hasText: "404" }).first().waitFor();
  await new Promise(resolve => setTimeout(resolve, 4_300));
  assert.equal(reads, initial + 2, "A lost conversation must stop polling and retrying");
  assert.equal(streams, 2);
  assert.equal(await input.count(), 0);
  assert.equal(await page.evaluate(k => localStorage.getItem(k), key), original);
  denied = 0;
  chat.messages[1].status = "completed";
  await retry.click();
  await page.getByText("时间线已保存。", { exact: true }).last().waitFor();
  assert.equal(await input.inputValue(), draft);

  // Headless Chrome keeps every page visible. Drive its standard visibility
  // event explicitly and observe the real fetch signal on the production bundle.
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    window.fetch = (url, init) => {
      if (String(url).includes("/chat-fixture/events?")) window.progressSignal = init.signal;
      return originalFetch(url, init);
    };
  });
  const eventRoute = "**/conversations/chat-fixture/events?**";
  // Leave the live request pending until the app aborts it. Fulfilling an
  // already canceled route would mask the behavior under test.
  await page.route(eventRoute, () => {});
  chat.messages[1].status = "running";
  await page.reload();
  await page.waitForFunction(() => window.progressSignal && !window.progressSignal.aborted);
  const setVisibility = state => page.evaluate(value => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await setVisibility("hidden");
  await page.waitForFunction(() => window.progressSignal.aborted);
  const pausedReads = reads;
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(reads, pausedReads);
  chat.messages[1].status = "completed";
  chat.messages[1].content = "后台剪辑已完成。";
  await setVisibility("visible");
  await page.getByText("后台剪辑已完成。", { exact: true }).last().waitFor();
  await page.unroute(eventRoute);
  assert.equal(await input.inputValue(), draft);
  assert.ok(reads > pausedReads);
  assert.equal(logins, 1);

  // Another tab signs in as a different member of the same project. Fixtures
  // expose the same chat ID to both users, but their local drafts must be private.
  const peer = await context.newPage();
  await peer.route(base + "/peer", route => route.fulfill({ contentType: "text/html", body: "<p>Peer</p>" }));
  await peer.goto(base + "/peer");
  const profile = page.waitForResponse(res =>
    res.url().endsWith("/api/v1/me") && res.request().headers()["authorization"] === "Bearer session-of-peer");
  await peer.evaluate(k => localStorage.setItem(k, "session-of-peer"), key);
  await profile;
  await page.waitForFunction(() => localStorage.getItem("conversation.peer.mobile-fixture.chat-fixture.draft") !== null);
  assert.equal(await input.inputValue(), "");
  await peer.evaluate(k => localStorage.removeItem(k), key);
  await page.waitForURL(url => url.pathname === "/login");
  assert.equal(new URL(page.url()).searchParams.get("next"), returnPath);
  assert.equal(await input.count(), 0);
  assert.deepEqual(fixture.blockedWrites, []);
  assert.deepEqual(errors, []);
  console.log("PASS SSE 401, same conversation, draft retained, no duplicate action, temporary 503, lost access and recovery, hidden tab resync, tab switch");
} catch (error) {
  await page.screenshot({ path: resolve(out, "failure.png") });
  console.error({ streams, reads, logins, errors });
  throw error;
} finally {
  expire();
  revoke();
  await browser.close();
}
