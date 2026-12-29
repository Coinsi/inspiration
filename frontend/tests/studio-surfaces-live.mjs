import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const base = process.env.APP_URL;
const out = process.env.ARTIFACT_DIR;
assert.ok(base && out && process.env.PLAYWRIGHT_MODULE);
assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(base));
await mkdir(out, { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));

try {
  const login = await context.request.post(`${base}/api/v1/auth/login`, {
    data: { username: "demo", password: "demo1234" },
  });
  assert.ok(login.ok(), `Demo sign-in returned ${login.status()}`);
  const token = (await login.json()).access_token;
  await context.addInitScript((value) => {
    if (!localStorage.getItem("inspiration_token")) localStorage.setItem("inspiration_token", value);
    localStorage.setItem("inspiration_lang", "zh");
  }, token);
  async function call(method, path, options = {}) {
    const response = await context.request.fetch(`${base}/api/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...options,
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()}`);
    return response.status() === 204 ? null : response.json();
  }

  const project = await call("POST", "/projects", {
    data: { name: "渡口 · 编辑验收", code: `EDIT-${Date.now()}` },
  });
  const root = `/projects/${project.id}`;
  page.setDefaultTimeout(8500);
  const $ = (selector) => page.locator(selector);
  const button = (name, within = page) => within.getByRole("button", { name, exact: true });
  const editor = $(".editor-space");
  const go = (suffix) => page.goto(base + root + suffix);
  const closed = () => editor.waitFor({ state: "hidden" });
  const keep = async () => {
    await page.keyboard.press("Escape");
    const alert = page.getByRole("alertdialog");
    await alert.getByRole("button", { name: /^(取消|继续编辑)$/ }).click();
    await alert.waitFor({ state: "hidden" });
    assert.ok(await editor.isVisible());
  };
  const original = "薄雾里，船尾的灯一明一灭。";
  const revised = "天刚亮，邮船停在岸边。";
  const preview = async () => {
    await button("对照原文", editor).click();
    assert.equal(await editor.locator(".desk-stage-copy p").textContent(), original);
  };

  await go("/prompts");
  await button("新建提示词").click();
  await editor.getByLabel("提示词名称", { exact: true }).fill("渡口");
  const prompt = $("#project-prompt-content");
  await prompt.fill(original);
  await button("保存提示词", editor).click();
  await closed();
  await $(".prompt-cover-card").first().click();
  await button("编辑提示词").first().click();
  assert.equal(await prompt.inputValue(), original);
  await prompt.fill(revised);
  await preview();
  await keep();
  assert.equal(await prompt.inputValue(), revised);
  await button("保存提示词", editor).click();
  await closed();
  await page.reload();
  await $(".prompt-cover-card").first().click();
  await button("编辑提示词").first().click();
  assert.equal(await prompt.inputValue(), revised);
  await button("返回", editor).click();
  await closed();
  console.log("Prompt creation, comparison, draft guard and persistence passed.");

  await go("/skills");
  await button("新建技能").click();
  await $("#skill-field-name").fill("渡口摄影指导");
  await $("#skill-field-description").fill("为渡口清晨选择机位。");
  await $("#skill-field-instructions").fill(original);
  await button("保存技能", editor).click();
  await editor
    .getByText(/已保存.*版本/)
    .first()
    .waitFor();
  await button("返回", editor).click();
  await closed();
  await page.reload();
  const skill = $("[data-skill-id]").filter({ hasText: "渡口摄影指导" });
  await skill.first().getByRole("button", { name: /编辑/ }).first().click();
  assert.equal(await $("#skill-field-instructions").inputValue(), original);
  await button("返回", editor).click();
  console.log("Project skill save, reload and reopen passed.");

  await page.setViewportSize({ width: 390, height: 844 });
  await go("/bible");
  await button("手动添加").click();
  await editor.locator(".setting-name input").fill("望潮");
  await editor.locator("textarea").first().fill(original);
  await button("保存设定").click();
  await closed();
  await page.reload();
  await button("编辑设定：望潮").click();
  assert.equal(await editor.locator("textarea").first().inputValue(), original);
  await editor.locator("textarea").first().fill(revised);
  await preview();
  await button("保存设定").click();
  await closed();
  await page.reload();
  await button("编辑设定：望潮").click();
  assert.equal(await editor.locator("textarea").first().inputValue(), revised);
  await button("返回", editor).click();
  console.log("Mobile story setting create, revise and reopen passed.");

  const asset = await call("POST", root + "/assets", {
    data: { name: "林舟", type: "character", tags: [], summary: original, metadata: {} },
  });
  await go("/assets/" + asset.id + "?tab=ref");
  await button("编辑资料").first().click();
  assert.equal(await $("#asset-summary").inputValue(), original);
  await $("#asset-summary").fill(revised);
  await preview();
  await keep();
  await button("保存", editor).click();
  await closed();
  assert.equal(new URL(page.url()).searchParams.get("tab"), "ref");
  const saved = await call("GET", root + "/assets/" + asset.id);
  assert.equal(saved.summary, revised);
  console.log("Mobile asset save, tab restoration and persisted content passed.");

  const board = await call("POST", root + "/canvases", { data: { name: "山海之间" } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await go("/canvas?canvas=" + board.id);
  const rename = button("重命名画布");
  const title = page.getByLabel("画布名称", { exact: true });
  const save = $(".canvas-save-action");
  await rename.waitFor();
  assert.ok(await save.isDisabled(), "Opening the canvas should not make it dirty");
  const newName = "灯塔 · 第一次场景试排";
  await rename.click();
  await title.fill(newName);
  await title.press("Enter");
  await $(".canvas-switcher").getByText(newName, { exact: true }).waitFor();
  const updated = page.waitForResponse(
    (r) => r.url().endsWith("/canvases/" + board.id) && r.request().method() === "PUT",
  );
  await save.click();
  assert.ok((await updated).ok());
  await button("画布列表").click();
  await $(".frame-shelf").getByText(newName, { exact: true }).click();
  await rename.click();
  assert.equal(await title.inputValue(), newName);
  await title.press("Escape");
  assert.ok(await save.isDisabled());
  console.log("Canvas rename, save and immediate reopen passed.");
  assert.deepEqual(errors, []);
} catch (error) {
  console.log(page.url(), (await page.locator("body").innerText()).slice(-520), errors);
  await page.screenshot({ path: join(out, "studio-error.png") });
  throw error;
} finally {
  await browser.close();
}
