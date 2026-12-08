import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const base = process.env.APP_URL;
const out = process.env.ARTIFACT_DIR;
assert.ok(base && out && process.env.PLAYWRIGHT_MODULE);
await mkdir(out, { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", error => errors.push(error.message));

try {
  const login = await context.request.post(`${base}/api/v1/auth/login`, { data: { username: "demo", password: "demo1234" } });
  assert.ok(login.ok(), `Demo sign-in returned ${login.status()}`);
  const token = (await login.json()).access_token;
  await context.addInitScript(value => {
    if (!localStorage.getItem("inspiration_token")) localStorage.setItem("inspiration_token", value);
    localStorage.setItem("inspiration_lang", "zh");
  }, token);
  async function call(method, path, options = {}) {
    const response = await context.request.fetch(`${base}/api/v1${path}`, {
      method, headers: { Authorization: `Bearer ${token}` }, ...options,
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()}`);
    return response.status() === 204 ? null : response.json();
  }

  const project = await call("POST", "/projects", { data: { name: "海港来信 · 创作导航验收", code: `READ-${Date.now()}` } });
  const root = `/projects/${project.id}`;
  const overview = `${base}${root}/workbench?view=overview`;
  const focus = page.getByRole("region", { name: "继续创作" });
  const resume = focus.getByRole("link", { name: "继续上次编辑" });
  const suggestions = focus.getByText("建议下一步", { exact: true });
  const reader = page.locator(".story-reader-scroll");
  const checkPosition = value => page.waitForFunction(expected => document.querySelector(".story-reader-scroll")?.scrollTop === expected, value);
  async function setPosition(value) {
    await reader.evaluate((el, top) => { el.scrollTop = top; }, value);
    await checkPosition(value);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }

  await page.goto(overview);
  await suggestions.waitFor();
  assert.equal(await resume.count(), 0);
  const source = ["第一章 海港来信", "第二章 灯塔的回声"].map((heading, n) => `${heading}\n` +
    Array.from({ length: 80 }, (_, i) => `第${i + 1}段，${n ? "林舟站在灯塔的窗前，岸边的船已经启航。" : "晨雾笼罩港口，林舟展开那封带着潮气的来信。"}`).join("\n\n")).join("\n");
  const novel = await call("POST", `${root}/novels/import`, { multipart: {
    file: { name: "海港来信.txt", mimeType: "text/plain", buffer: Buffer.from(source) },
  } });
  const book = await call("GET", `${root}/novels/${novel.id}/directory`);
  assert.equal(book.chapters.length, 2);
  const [first, second] = book.chapters;
  // Seed the durable task using the project's offline adapter. The browser reads the real receipt.
  await call("POST", `${root}/script-tasks`, { data: { chapter_id: second.id, strategy: "mock", title: "灯塔夜航" } });
  await page.goto(`${base}${root}/narrative?novel=${novel.id}`);
  await page.getByRole("heading", { name: first.title, exact: true }).waitFor();
  await setPosition(312);
  await page.getByRole("button", { name: "下一章", exact: true }).click();
  await page.getByRole("heading", { name: second.title, exact: true }).waitFor();
  await checkPosition(0);
  await setPosition(684);
  const openScript = page.getByRole("button", { name: "查看剧本", exact: true });
  await openScript.waitFor({ timeout: 45_000 });
  await openScript.click();
  const back = page.getByRole("button", { name: "返回第 2 章", exact: true });
  await back.waitFor();
  const scriptPath = new URL(page.url()).pathname;
  const receipt = await call("GET", `${root}/chapters/${second.id}/script-task`);
  assert.equal(receipt.status, "succeeded");
  assert.equal(scriptPath, `${root}/scripts/${receipt.script_id}`);
  await page.reload();
  await back.click();
  await page.getByRole("heading", { name: second.title, exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("chapter"), second.id);
  await checkPosition(684);
  await page.reload();
  await checkPosition(684);
  await page.getByRole("button", { name: "上一章", exact: true }).click();
  await checkPosition(312);
  await page.goBack();
  await checkPosition(684);

  await page.goto(overview);
  await resume.waitFor();
  await suggestions.waitFor();
  await focus.getByRole("heading", { name: second.title, exact: true }).waitFor();
  assert.equal(new URL(await resume.getAttribute("href"), base).searchParams.get("chapter"), second.id);
  await page.screenshot({path: join(out, "overview-reader-desktop.png")});
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({path: join(out, "overview-reader-mobile.png")});
  assert.ok(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await resume.click();
  await checkPosition(684);
  await openScript.click();
  await back.click();
  await checkPosition(684);
  await page.setViewportSize({ width: 1440, height: 900 });

  // Browsing the timeline list preserves the deliberately opened chapter.
  const timeline = await call("POST", `${root}/timelines`, { data: { name: "灯塔初剪", kind: "main" } });
  await page.goto(`${base}${root}/cuts`);
  await page.getByRole("link", { name: /灯塔初剪/ }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has("timeline"), false);
  await page.goto(overview);
  await focus.getByRole("heading", { name: second.title, exact: true }).waitFor();
  await page.goto(`${base}${root}/cuts?timeline=${timeline.id}`);
  await page.waitForFunction(id => Object.values(localStorage).some(raw => raw.includes(`"kind":"timeline"`) && raw.includes(id)), timeline.id);
  await page.goto(overview);
  await focus.getByRole("heading", { name: timeline.name, exact: true }).waitFor();
  assert.equal(await resume.getAttribute("href"), `${root}/cuts?timeline=${timeline.id}`);

  await page.goto(`${base}${scriptPath}?${new URLSearchParams({ returnTo: "/projects/another/narrative?novel=x&chapter=y" })}`);
  await page.getByRole("button", { name: "返回剧本库", exact: true }).waitFor();
  await page.goto(overview);
  await resume.waitFor();
  assert.equal(await resume.getAttribute("href"), scriptPath);

  // Two members use the same project and the same browser storage.
  const username = `reader-${Date.now()}`;
  const password = crypto.randomUUID();
  const member = await call("POST", "/auth/register", { data: { username, email: `${username}@example.com`, password } });
  await call("POST", `${root}/members`, { data: { user_id: member.id, role: "viewer" } });
  const memberLogin = await call("POST", "/auth/login", { data: { username, password } });
  await page.evaluate(value => localStorage.setItem("inspiration_token", value), memberLogin.access_token);
  await page.goto(overview);
  await suggestions.waitFor();
  assert.equal(await resume.count(), 0);
  await page.goto(`${base}${root}/narrative?novel=${novel.id}`);
  await page.getByRole("heading", { name: first.title, exact: true }).waitFor();
  await checkPosition(0);
  await page.goto(overview);
  await focus.getByRole("heading", { name: first.title, exact: true }).waitFor();
  await page.evaluate(value => localStorage.setItem("inspiration_token", value), token);
  await page.goto(overview);
  await resume.waitFor();
  assert.equal(await resume.getAttribute("href"), scriptPath);

  const other = await call("POST", "/projects", { data: { name: "另一本故事 · 导航隔离验收", code: `OTHER-${Date.now()}` } });
  const otherRoot = `/projects/${other.id}`;
  const otherAsset = await call("POST", `${otherRoot}/assets`, { data: { name: "木船", type: "prop", tags: [], metadata: {} } });
  await page.goto(`${base}${otherRoot}/workbench?view=overview`);
  await suggestions.waitFor();
  assert.equal(await resume.count(), 0);
  await page.goto(`${base}${otherRoot}/assets/${otherAsset.id}?tab=info`);
  await page.waitForFunction(id => Object.values(localStorage).some(raw => raw.includes(`"kind":"asset"`) && raw.includes(id)), otherAsset.id);
  await page.goto(`${base}${otherRoot}/workbench?view=overview`);
  await resume.waitFor();
  assert.equal(await resume.getAttribute("href"), `${otherRoot}/assets/${otherAsset.id}?tab=info`);
  await page.goto(`${base}${root}/narrative?novel=${novel.id}&chapter=missing`);
  await page.getByText(/这本小说里找不到该章/).waitFor();
  await page.goto(overview);
  await resume.waitFor();
  assert.equal(await resume.getAttribute("href"), scriptPath);

  await page.goto(`${base}${root}/narrative?novel=${novel.id}&chapter=${second.id}`);
  await checkPosition(684);
  await call("DELETE", `${root}/novels/${novel.id}`);
  await page.goto(overview);
  await suggestions.waitFor();
  assert.equal(await resume.count(), 0);
  assert.deepEqual(errors, []);
  console.log(`Verified reading position, safe return, two members, separate projects, recommendations, deleted source, and desktop/mobile. Project ${project.id}`);
} finally {
  await browser.close();
}
