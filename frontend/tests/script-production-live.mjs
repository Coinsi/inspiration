// Run against an isolated preview with the built-in demo user and offline model.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const base = process.env.APP_URL;
const out = process.env.ARTIFACT_DIR;
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const login = await context.request.post(base + "/api/v1/auth/login", {
    data: { username: "demo", password: "demo1234" },
  });
  assert.ok(login.ok());
  const { access_token: token } = await login.json();
  const headers = { Authorization: "Bearer " + token };
  async function call(method, path, data) {
    const response = await context.request[method](base + "/api/v1" + path, { headers, data });
    assert.ok(response.ok(), `${method} ${path} returned ${response.status()}`);
    return response.status() === 204 ? null : response.json();
  }
  const project = await call("post", "/projects", { name: "剧本制作验收", code: "SCRIPT-" + Date.now() });
  const root = `/projects/${project.id}`;
  const script = await call("post", root + "/scripts", { title: "潮汐来信" });
  const path = root + "/scripts/" + script.id;
  await call("put", path + "/blocks", { blocks: [
    { block_type: "scene_heading", text: "外景 灯塔 - 夜" },
    { block_type: "action", text: "林舟向远处的渔船挥手。" },
    { block_type: "character", text: "林舟" },
    { block_type: "dialogue", text: "是那艘船。" },
    { block_type: "scene_heading", text: "内景 驾驶室 - 黎明" },
    { block_type: "character", text: "林舟" },
    { block_type: "dialogue", text: "我们到了。" },
  ] });
  const scenes = await call("get", path + "/scenes");
  for (const scene of scenes) {
    const elements = await call("get", `${root}/scenes/${scene.id}/elements`);
    const character = elements.find(e => e.name === "林舟");
    await call("post", `${root}/scenes/${scene.id}/elements/${character.id}/asset`);
  }
  await call("post", root + "/assets", { type: "character", name: "未出场的渔夫" });
  const shotList = scene => `${root}/scenes/${scene.id}/shots`;
  const manual = await call("post", shotList(scenes[1]), { title: "手绘的入港镜头" });
  await context.addInitScript((t) => {
    localStorage.setItem("inspiration_token", t);
    localStorage.setItem("inspiration_lang", "zh");
    localStorage.setItem("inspiration_theme", "light");
  }, token);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base + path);
  await page.getByRole("button", { name: /制作概览.*1 个镜头 · 1 项素材/ }).click();
  let dialog = page.getByRole("dialog", { name: "制作概览" });
  await dialog.getByRole("tab", { name: "角色 1" }).click();
  await dialog.getByRole("link", { name: "林舟" }).waitFor();
  for (const s of scenes) assert.ok(await dialog.getByRole("link", { name: s.title }).isVisible());
  assert.equal(await dialog.getByText("未出场的渔夫").count(), 0);
  await page.screenshot({ path: out + "/script-assets-desktop.png", animations: "disabled" });
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  const tools = page.getByRole("menu", { name: "制作工具" });
  const openTools = async () => {
    await page.getByRole("button", { name: "制作工具", exact: true }).click();
  };
  await openTools();
  await tools.getByRole("menuitem", { name: "制作分镜", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "确认分镜建议" });
  const save = dialog.getByRole("button", { name: /^补入 (\d+) 个镜头$/ });
  await save.waitFor({ timeout: 45000 });
  const added = Number((await save.innerText()).match(/\d+/)[0]);
  assert.ok(added > 0);
  const suggestedRows = dialog.getByRole("listitem");
  await suggestedRows.filter({ hasText: scenes[0].title }).getByText(`将补入 ${added} 个镜头`).waitFor();
  await suggestedRows.filter({ hasText: scenes[1].title }).getByText("本场跳过，保留已有的 1 个镜头").waitFor();
  await dialog.getByText(/跳过已有分镜的 1 场，保留 1 个镜头/).waitFor();
  await page.screenshot({ path: out + "/script-save-desktop.png", animations: "disabled" });

  // A collaborator fills the scene after the displayed plan. The stale confirmation must not write.
  const later = await call("post", shotList(scenes[0]), { title: "稍后手绘的构图" });
  await save.click();
  await dialog.getByText("没有待保存的改动", { exact: true }).waitFor();
  assert.equal((await call("get", shotList(scenes[0])))[0].id, later.id);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await call("post", shotList(scenes[0]) + "/remove", { shot_ids: [later.id] });
  await openTools();
  await tools.getByRole("menuitem", { name: /查看 2 场分镜建议/ }).click();
  await save.waitFor();
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await call("get", shotList(scenes[0]))).length, added);
  assert.deepEqual((await call("get", shotList(scenes[1]))).map(s => s.id), [manual.id]);
  await openTools();
  await tools.getByRole("menuitem", { name: /查看 2 场分镜建议/ }).click();
  await dialog.getByText("没有待保存的改动", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: /制作概览.*项素材/ }).click();
  dialog = page.getByRole("dialog", { name: "制作概览" });
  await dialog.getByRole("tab", { name: "角色 1" }).click();
  await page.screenshot({ path: out + "/script-assets-mobile.png", animations: "disabled" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await openTools();
  await tools.getByRole("menuitem", { name: "整理角色与素材" }).click();
  const suggestions = page.getByRole("dialog", { name: /确认素材建议/ });
  await suggestions.waitFor({ timeout: 45000 });
  const picks = suggestions.getByRole("checkbox");
  const count = await picks.count();
  assert.ok(count > 0);
  await picks.first().uncheck();
  await suggestions.getByRole("button", { name: `保存选中的 ${count - 1} 项素材建议` }).waitFor();
  await suggestions.getByRole("button", { name: "关闭", exact: true }).click();
  await page.reload();
  await page.getByRole("heading", { name: "潮汐来信" }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await openTools();
  await tools.getByRole("menuitem", { name: `查看 ${count} 项素材建议` }).click();
  await suggestions.waitFor();
  assert.deepEqual(errors, []);
  console.log("Verified shared cast, scene links, manual-shot conflict, confirmed save, repeat, mobile overview and selective asset review.");
} finally {
  await browser.close();
}
