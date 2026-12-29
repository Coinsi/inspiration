// Browser-only API fixtures. Set MOBILE_WEBKIT=1 to exercise touch focus in WebKit.
// APP_URL, ARTIFACT_DIR and PLAYWRIGHT_MODULE follow the existing test convention.
// MOBILE_STRICT=1 fails on page errors / document overflow after saving evidence.
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : "playwright");
const base = process.env.APP_URL || "http://127.0.0.1:24199";
const out = resolve(process.env.ARTIFACT_DIR || `test-results/mobile-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`);
await mkdir(out, { recursive: true });
const browser = process.env.MOBILE_WEBKIT === "1"
  ? await webkit.launch({ headless: true })
  : await chromium.launch({ headless: true, channel: "chrome", args: ["--enable-unsafe-swiftshader"] });
const routes = [
  ["projects", "/projects"], ["chat", "/workbench"],
  ["chat-history", "/workbench?conversation=chat-fixture"], ["video-toolbar", "/workbench?conversation=chat-fixture"],
  ["assets", "/assets"], ["materials", "/materials"], ["library", "/library"], ["tasks", "/tasks"],
  ["canvas", "/canvas?canvas=canvas-1"], ["director", "/director"], ["cuts", "/cuts?timeline=timeline-1"],
  ["skills", "/skills"], ["prompts", "/prompts"], ["settings", "/settings"], ["storyboard", "/storyboard"],
];
const variants = [
  { name: "phone-390-dark", viewport: { width: 390, height: 844 }, theme: "dark", isMobile: true, hasTouch: true },
  { name: "phone-360-light", viewport: { width: 360, height: 800 }, theme: "light", isMobile: true, hasTouch: true },
  { name: "desktop-1440-dark", viewport: { width: 1440, height: 1000 }, theme: "dark" },
].filter(v => !process.env.MOBILE_VARIANTS || process.env.MOBILE_VARIANTS.split(",").includes(v.name));
const cases = [];
const interactions = [];
const fixtureAudits = [];
async function saveReport() {
  await writeFile(resolve(out, "report.json"), JSON.stringify({ base, fixtureOnly: true, generatedAt: new Date().toISOString(), cases, interactions, fixtureAudits }, null, 2));
}
const videoModel = "doubao-seedance-2-5-260628";
const frameModel = "Seedance 首帧测试线路";
async function installVideoModel(page) {
  const candidate = {
    modalities: ["video"], features: ["first_frame", "reference"], max_reference_images: 1,
    max_reference_only_images: 0,
    param_schema: { duration: { enum: [5] }, resolution: { enum: ["480p"] } },
  };
  const providers = `**/api/v1/projects/${projectId}/providers`;
  await page.route(providers, route => route.fulfill({ json: [{
    provider_name: videoModel, display_name: videoModel, kind: "generation", enabled: true,
    config: { model: videoModel, label: videoModel, modality: "video", is_default: true },
  }, {
    provider_name: "frame-only", display_name: frameModel, kind: "generation", enabled: true,
    config: { modality: "video" }, catalog_capabilities: candidate,
  }] }));
  await page.route(`${providers}/${videoModel}/capabilities`, route => route.fulfill({ json: {
    modalities: ["video"], features: ["reference", "first_frame", "last_frame", "video_reference"],
    max_reference_images: 3, max_reference_videos: 1, exclusive_frame_references: true,
    aspect_ratio_from_first_frame: true, param_schema: {
      resolution: { enum: ["720p", "1080p"] }, aspect_ratio: { enum: ["adaptive", "16:9"] },
      duration: { enum: [4, 8] },
    },
  } }));
  await page.route(`${providers}/frame-only/capabilities`, route => route.fulfill({ json: candidate }));
}

async function checkVideoToolbar(page, variant) {
  await page.getByRole("button", { name: /本轮创作方式/ }).click();
  await page.getByRole("option", { name: "视频", exact: true }).click();
  const model = page.getByRole("button", { name: new RegExp(`选择创作模型.*${videoModel}`) });
  const hint = page.getByRole("tooltip");
  if (!variant.isMobile) {
    await model.hover();
    await hint.filter({ hasText: /首尾帧各 1 张.*参考图最多 3 张.*参考视频最多 1 段.*4、8 秒/ }).waitFor();
    await page.screenshot({ path: resolve(out, `${variant.name}-model-hint-${page.viewportSize().width}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await hint.waitFor({ state: "hidden" });
    const modeButton = page.getByRole("button", { name: /本轮创作方式/ });
    await modeButton.focus();
    await page.keyboard.press("Tab");
    await hint.filter({ hasText: "720p / 1080p" }).waitFor();
    assert.equal(await model.evaluate(el => el === document.activeElement), true);
  }
  await model.click();
  const fullName = page.getByRole("option", { name: new RegExp(videoModel) });
  const candidate = page.getByRole("option", { name: new RegExp(frameModel) });
  if (variant.isMobile) {
    await fullName.locator(".composer-option-full").getByText("首帧 1 张 · 首尾帧各 1 张").waitFor();
    await fullName.locator(".composer-option-full").getByText("4、8 秒", { exact: true }).waitFor();
    await page.screenshot({ path: resolve(out, `${variant.name}-model-capabilities.png`), animations: "disabled" });
    await candidate.scrollIntoViewIfNeeded();
    await candidate.locator(".composer-option-full").getByText("5 秒", { exact: true }).waitFor();
  } else {
    await candidate.hover();
    await hint.filter({ hasText: /首帧 1 张.*普通参考图未开放.*480p.*5 秒/ }).waitFor();
  }
  assert.equal(await fullName.getAttribute("aria-selected"), "true", "Inspecting a candidate preserves the selected model");
  await fullName.click();
  const settings = page.getByRole("button", { name: "创作设置", exact: true });
  const compact = await settings.isVisible();
  if (compact) await settings.click();
  const picture = page.getByRole("button", { name: /画面参数.*720p.*自动比例/ });
  const duration = page.getByRole("button", { name: "视频时长 · 4 秒" });
  await picture.click();
  const pictureOptions = page.getByRole("dialog", { name: "画面参数", exact: true });
  await pictureOptions.getByRole("button", { name: "1080p", exact: true }).click();
  await pictureOptions.getByRole("button", { name: "720p", exact: true }).click();
  await page.keyboard.press("Escape");
  await duration.click();
  await page.getByRole("button", { name: "8 秒", exact: true }).click();
  await page.getByRole("button", { name: "4 秒", exact: true }).click();
  await page.keyboard.press("Escape");
  if (compact && await settings.getAttribute("aria-expanded") === "true") await settings.click();
  const toolbar = page.locator(".conversation-compose-tools");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  const draft = page.getByRole("textbox", { name: "对话消息" });
  await draft.fill("雨夜街头的一个长镜头");
  assert.equal(await send.isEnabled(), true, "The video draft can be sent");
  await draft.fill("");
  const [modelBox, sendBox, toolBox] = await Promise.all([model.boundingBox(), send.boundingBox(), toolbar.boundingBox()]);
  assert.ok(modelBox && sendBox && toolBox);
  for (const rect of [modelBox, sendBox]) {
    assert.ok(rect.x >= toolBox.x - 1 && rect.x + rect.width <= toolBox.x + toolBox.width + 1, "Video controls fit inside the composer");
  }
  if (!compact) {
    for (const label of [model.getByText(videoModel, { exact: true }), picture.getByText("720p · 自动比例", { exact: true })]) {
      const size = await label.evaluate(el => ({ visible: el.clientWidth, full: el.scrollWidth }));
      assert.ok(size.visible > 0 && size.full <= size.visible + 1,
        `Wide composers display the complete model and video parameters (visible ${size.visible}px of ${size.full}px)`);
    }
  }
  if (!variant.isMobile) {
    assert.ok(sendBox.y < modelBox.y + modelBox.height && modelBox.y < sendBox.y + sendBox.height,
      `Video model and Send should share a row (model y=${modelBox.y}, Send y=${sendBox.y}, toolbar width=${toolBox.width})`);
  }
  return { width: toolBox.width, modelY: modelBox.y, sendY: sendBox.y, compact };
}
async function phoneInteractions(context, variant, repeat) {
  const page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(12000);
  const shot = async name => page.screenshot({ path: resolve(out, `${variant.name}-${name}${repeat > 1 ? `-${repeat}` : ""}.png`), fullPage: true, animations: "disabled" });
  const visit = path => page.goto(`${base}${path === "/projects" ? path : `/projects/${projectId}${path}`}`, { waitUntil: "networkidle" });
  const bounded = async locator => {
    await page.waitForFunction(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.x >= -1 && r.right <= innerWidth + 1;
    }, await locator.elementHandle());
    const bounds = await locator.boundingBox();
    assert.ok(bounds && bounds.x >= -1 && bounds.x + bounds.width <= variant.viewport.width + 1, "interactive surface fits mobile width");
  };
  const result = { variant: variant.name, repeat, checks: [], errors };
  try {
    await visit("/workbench");
    const header = page.locator(".workspace-header");
    const projectMenu = await header.locator(".workspace-project-menu button").boundingBox();
    const navigation = await header.getByRole("button", { name: "打开导航", exact: true }).boundingBox();
    assert.ok(projectMenu && navigation && Math.abs(projectMenu.y - navigation.y) < 4, "project and navigation share one header row");
    await page.getByRole("button", { name: "打开导航", exact: true }).click();
    const nav = page.getByRole("dialog", { name: "项目导航", exact: true });
    await nav.waitFor({ state: "visible" });
    await bounded(nav);
    await shot("navigation-open");
    await page.keyboard.press("Escape");
    await nav.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "打开导航", undefined, { timeout: 3000 });
    assert.equal(await page.getByRole("button", { name: "打开导航", exact: true }).evaluate(el => el === document.activeElement), true);
    result.checks.push("navigation opens, fits, closes with Escape and restores focus");
    await page.getByRole("button", { name: "打开导航", exact: true }).click();
    await nav.getByRole("button", { name: "查找功能", exact: true }).click();
    const searchTools = page.getByRole("searchbox", { name: "查找功能", exact: true });
    await searchTools.fill("画布");
    await searchTools.press("Enter");
    await page.waitForURL(`**/projects/${projectId}/canvas`);
    await page.goBack();
    await page.getByLabel("对话消息", { exact: true }).waitFor();
    result.checks.push("quick navigation opens the filtered tool with Enter and Back returns to chat");
    const composer = page.getByLabel("对话消息", { exact: true });
    await composer.fill("");
    const starter = page.getByRole("button", { name: "梳理一个想法", exact: true });
    await starter.focus();
    await starter.press("Enter");
    await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
    assert.match(await composer.inputValue(), /故事方向/);
    assert.equal(await starter.count(), 0);
    result.checks.push("selecting a still places an editable prompt in the focused composer");
    const draft = `手机草稿 ${repeat}：从雨夜重逢开始，安排三个开场镜头。`;
    await page.getByLabel("对话消息", { exact: true }).fill(draft);
    await page.reload({ waitUntil: "networkidle" });
    await page.getByLabel("对话消息", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("对话消息", { exact: true }).inputValue(), draft);
    await composer.fill(draft.repeat(12));
    await composer.focus();
    await page.setViewportSize({ width: variant.viewport.width, height: 320 });
    await page.waitForFunction(() => {
      const rect = document.querySelector(".conversation-send")?.getBoundingClientRect();
      return rect && rect.top >= 0 && rect.bottom <= (window.visualViewport?.height ?? innerHeight) + 1;
    }, undefined, { timeout: 3000 });
    assert.equal(await composer.evaluate(el => el === document.activeElement), true);
    assert.equal(await composer.inputValue(), draft.repeat(12));
    result.checks.push("after the keyboard reduces the viewport, a long draft stays focused and Send stays visible");
    await shot("chat-short-viewport");
    await page.setViewportSize(variant.viewport);
    await visit("/projects");
    await page.getByRole("button", { name: "新建项目", exact: true }).last().click();
    const modal = page.getByRole("dialog", { name: "新建项目", exact: true });
    await modal.waitFor();
    await page.getByLabel("项目名称", { exact: true }).fill("手机创作草稿");
    await bounded(modal);
    await shot("new-project-dialog");
    const originalBox = await modal.boundingBox();
    await modal.getByRole("button", { name: "最大化", exact: true }).tap();
    const maximized = await modal.boundingBox();
    assert.ok(maximized.height >= originalBox.height && maximized.width >= originalBox.width);
    assert.equal(Math.round(maximized.height), variant.viewport.height);
    await modal.getByRole("button", { name: "还原", exact: true }).tap();
    assert.equal(await page.getByLabel("项目名称", { exact: true }).inputValue(), "手机创作草稿");
    await modal.getByRole("button", { name: "关闭", exact: true }).click();
    await modal.waitFor({ state: "hidden" });
    result.checks.push("new-project modal fits and can be dismissed without writing");
    await visit("/assets");
    await page.getByRole("button", { name: "列表", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed"), "true");
    await shot("assets-list");
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("button", { name: /^按标签筛选(?: · |$)/ }).tap();
    const filter = page.getByRole("listbox", { name: "按标签筛选", exact: true });
    await filter.waitFor();
    await bounded(filter);
    assert.ok(await filter.evaluate(el => el === document.activeElement));
    const tagSearch = page.locator("[data-select-popup]").getByRole("combobox");
    await tagSearch.fill("没有这个标签");
    await tagSearch.press("Escape");
    assert.equal(await tagSearch.inputValue(), "");
    await filter.waitFor({ state: "visible" });
    const selected = await filter.getByRole("option", { selected: true }).innerText();
    await page.keyboard.press("ArrowDown");
    assert.equal(await filter.getByRole("option", { selected: true }).innerText(), selected);
    assert.equal(await filter.locator("[data-active]").count(), 1);
    assert.equal(await filter.evaluate(el => getComputedStyle(el).outlineStyle), "none");
    await shot("assets-filter");
    await filter.getByRole("option", { name: "开场", exact: true }).click();
    await page.getByRole("button", { name: "林间旅人的更多操作", exact: true }).click();
    await bounded(page.getByRole("menu", { name: "林间旅人的更多操作", exact: true }));
    await page.getByRole("menuitem", { name: "查看参考图", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    result.checks.push("asset list, tag choices and item actions fit the mobile viewport");
    await visit("/skills");
    const filters = page.getByRole("button", { name: /^筛选(?: ·|$)/ });
    assert.equal(await filters.getAttribute("aria-expanded"), "false");
    await filters.tap();
    const category = page.getByRole("button", { name: "镜头与画面", exact: true });
    await category.tap();
    await filters.tap();
    assert.equal(await category.isVisible(), false);
    assert.equal(await filters.innerText(), "镜头与画面");
    await filters.tap();
    assert.equal(await category.getAttribute("aria-pressed"), "true");
    await page.getByRole("button", { name: "清除筛选", exact: true }).tap();
    await filters.tap();
    const install = page.getByRole("button", { name: "安装技能", exact: true }).first();
    await install.tap();
    const installer = page.getByRole("dialog", { name: "安装技能", exact: true });
    await installer.waitFor();
    await installer.getByRole("button", { name: "关闭", exact: true }).click();
    await installer.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "查看技能 电影镜头设计", exact: true }).click();
    const reader = page.getByRole("dialog", { name: "电影镜头设计", exact: true });
    await reader.waitFor();
    await bounded(reader);
    await shot("skill-reader");
    await page.getByRole("button", { name: "切换文件目录", exact: true }).click();
    await page.getByRole("button", { name: "references/shot-guide.md", exact: true }).waitFor({ state: "visible" });
    await shot("skill-files");
    await page.getByRole("button", { name: "references/shot-guide.md", exact: true }).click();
    await page.getByRole("heading", { name: "镜头参考", exact: true }).waitFor();
    await shot("skill-reference");
    await reader.getByRole("button", { name: "关闭", exact: true }).click();
    await reader.waitFor({ state: "hidden" });
    result.checks.push("skill reader opens, file drawer switches reference, closes");
    await visit("/settings?section=channels");
    const settingCategory = page.getByRole("button", { name: /^设置分类 · / });
    await settingCategory.tap();
    await page.getByRole("option", { name: /项目资料/ }).tap();
    await page.getByRole("heading", { name: "项目资料", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("section"), "project");
    await page.goBack();
    await page.getByRole("button", { name: "设置分类 · 模型服务", exact: true }).waitFor();
    result.checks.push("skill filters remain visible in the collapsed summary; settings navigation supports Back");
    await visit("/canvas?canvas=canvas-1");
    const documentMenu = page.getByRole("button", { name: "画布记录与设置", exact: true });
    await documentMenu.tap();
    const reuse = page.getByRole("menuitemcheckbox", { name: "复用未变化的结果" });
    await reuse.click();
    await documentMenu.press("ArrowDown");
    assert.equal(await reuse.getAttribute("aria-checked"), "true");
    await page.getByRole("menuitem", { name: "查看保存历史" }).click();
    await page.getByRole("button", { name: "关闭画布面板" }).click();
    result.checks.push("compact canvas menu retains reuse choice and opens history; skill installation opens from the toolbar");
    const addContent = page.getByRole("button", { name: "添加内容", exact: true });
    const addMenu = page.getByRole("menu", { name: "添加内容", exact: true });
    await addContent.click();
    await addMenu.waitFor();
    await bounded(addMenu);
    await shot("canvas-add-menu");
    await addContent.click();
    await addMenu.waitFor({ state: "hidden" });
    await addContent.press("ArrowDown");
    const commands = addMenu.getByRole("menuitem");
    await commands.first().waitFor();
    await page.keyboard.press("End");
    // Radix schedules roving focus after the key event completes.
    await page.waitForFunction(el => el === document.activeElement, await commands.last().elementHandle(), { timeout: 1000 });
    await page.keyboard.press("Escape");
    await addMenu.waitFor({ state: "hidden" });
    await page.waitForFunction(el => el === document.activeElement, await addContent.elementHandle(), { timeout: 1000 });
    await page.getByRole("button", { name: "展开属性面板", exact: true }).click();
    const canvasPanel = page.getByLabel("画布属性与记录", { exact: true });
    await canvasPanel.waitFor();
    await bounded(canvasPanel);
    await shot("canvas-inspector");
    await page.getByRole("button", { name: "关闭画布面板", exact: true }).click();
    await canvasPanel.waitFor({ state: "hidden" });
    const canvasName = `手机画布草稿 ${repeat}`;
    const rename = page.getByRole("button", { name: "重命名画布", exact: true });
    await rename.tap();
    const nameField = page.getByLabel("画布名称", { exact: true });
    await nameField.fill(canvasName);
    await page.locator(".board-rename button").tap();
    await page.locator(".canvas-switcher").getByText(canvasName, { exact: true }).waitFor();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByText("Browser fixture blocks server mutations", { exact: false }).first().waitFor();
    await rename.tap();
    assert.equal(await nameField.inputValue(), canvasName);
    await nameField.fill("撤销这次改名");
    await nameField.press("Escape");
    await page.locator(".canvas-switcher").getByText(canvasName, { exact: true }).waitFor();
    result.checks.push("canvas add menu and inspector open/close; failed save preserves name draft");
    await visit("/director");
    await page.getByRole("button", { name: /^预演场景(?: · |$)/ }).click();
    await page.getByRole("option", { name: /窗边对话预演/ }).click();
    await page.getByRole("button", { name: "场景与布景", exact: true }).click();
    await page.getByRole("button", { name: "旅人", exact: true }).click();
    await shot("director-scene-panel");
    await page.getByRole("button", { name: "对象与机位", exact: true }).click();
    const objectName = `手机对象 ${repeat}`;
    await page.getByLabel("对象名称", { exact: true }).fill(objectName);
    await bounded(page.getByLabel("对象名称", { exact: true }));
    await shot("director-object-panel");
    await page.getByRole("button", { name: "画面与输出", exact: true }).click();
    await page.locator(".director-viewport canvas").first().waitFor({ state: "visible" });
    await page.getByRole("button", { name: "专注画面", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "专注画面", exact: true }).waitFor();
    await page.getByRole("button", { name: "对象与机位", exact: true }).click();
    assert.equal(await page.getByLabel("对象名称", { exact: true }).inputValue(), objectName);
    await page.getByRole("button", { name: "保存场景", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Browser fixture blocks server mutations" }).waitFor();
    assert.equal(await page.getByLabel("对象名称", { exact: true }).inputValue(), objectName);
    result.checks.push("director switches all 3 mobile panels; object edit survives switches and failed save");
    await visit("/cuts?timeline=timeline-1");
    await page.getByRole("button", { name: "联动修剪", exact: true }).click();
    await page.getByRole("button", { name: "预览片段 1", exact: true }).click();
    const properties = page.getByLabel("剪辑属性", { exact: true });
    await properties.waitFor();
    await bounded(properties);
    await properties.evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
    await page.getByLabel("时长 1", { exact: true }).waitFor({ state: "visible" });
    await shot("cuts-clip-properties");
    await page.getByLabel("时长 1", { exact: true }).fill("4");
    await page.getByLabel("时长 1", { exact: true }).press("Enter");
    await page.getByRole("button", { name: "收起属性", exact: true }).click();
    await properties.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "预览片段 1", exact: true }).click();
    await properties.waitFor();
    assert.equal(await page.getByLabel("时长 1", { exact: true }).inputValue(), "4");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByText("Browser fixture blocks server mutations", { exact: false }).first().waitFor();
    assert.equal(await page.getByLabel("时长 1", { exact: true }).inputValue(), "4");
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "预览片段 1", exact: true }).click();
    await page.getByLabel("时长 1", { exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.getByLabel("时长 1", { exact: true }).inputValue(), "4");
    result.checks.push("timeline clip inspector opens/closes; duration edit survives close, failed save and refresh from local draft");
    assert.deepEqual(errors, []);
    result.passed = true;
  } catch (e) { result.passed = false; result.failure = e.message; await shot("interaction-failure").catch(() => {}); }
  interactions.push(result);
  await saveReport();
  console.log(`${result.passed ? "PASS" : "FAIL"} interactions ${variant.name} #${repeat}: ${result.failure || result.checks.join("; ")}`);
  await page.close();
}
try {
  for (const variant of variants) {
    const context = await browser.newContext({ viewport: variant.viewport, isMobile: variant.isMobile, hasTouch: variant.hasTouch, deviceScaleFactor: 1 });
    const fixture = await installMobileFixture(context, variant);
    for (const [name, path] of (process.env.MOBILE_INTERACTIONS_ONLY === "1" ? [] : routes).filter(([name]) => !process.env.MOBILE_PAGES || process.env.MOBILE_PAGES.split(",").includes(name))) {
      const page = await context.newPage(), errors = [];
      page.on("pageerror", e => errors.push(e.message));
      const item = { variant: variant.name, name, errors };
      try {
        if (name === "video-toolbar") await installVideoModel(page);
        await page.goto(`${base}${name === "projects" ? path : `/projects/${projectId}${path}`}`, { waitUntil: "networkidle" });
        await page.locator(name === "projects" ? ".home-content" : "#main-content > :not(.workspace-loading)").first().waitFor();
        if (name === "video-toolbar") {
          item.toolbar = await checkVideoToolbar(page, variant);
          if (!variant.isMobile) {
            assert.equal(item.toolbar.compact, false, "Wide composers show video parameters inline");
            await page.setViewportSize({ width: 1024, height: 768 });
            item.narrowToolbar = await checkVideoToolbar(page, variant);
            assert.equal(item.narrowToolbar.compact, true, "Narrow desktop composers expose extra settings on demand");
            await page.screenshot({ path: resolve(out, "desktop-1024-video-toolbar.png"), animations: "disabled" });
            await page.setViewportSize(variant.viewport);
          }
        }
        if (name === "materials") await page.getByText("晨光参考图", { exact: true }).first().waitFor();
        if (name === "library" && variant.isMobile) {
          const title = page.getByRole("heading", { name: "晨光参考图", exact: true });
          await title.waitFor();
          const bounds = await title.boundingBox();
          item.firstTitleBottom = bounds && Math.round(bounds.y + bounds.height);
          assert.ok(bounds && bounds.y >= 0 && item.firstTitleBottom <= variant.viewport.height, "First file name fits in the initial mobile viewport");
          const trash = page.getByRole("navigation", { name: "素材导航" }).getByRole("link", { name: "回收站" });
          assert.equal(await trash.getAttribute("href"), `/projects/${projectId}/materials?tab=trash`);
          assert.equal(await page.getByRole("button", { name: "回收站", exact: true }).count(), 0);
        }
        if (name === "director") {
          await page.getByRole("button", { name: /^预演场景(?: · |$)/ }).click();
          await page.getByRole("option", { name: /窗边对话预演/ }).click();
        }
        await page.waitForTimeout(name === "director" ? 700 : 250);
        item.metrics = await page.evaluate(() => {
          const width = document.documentElement.clientWidth;
          const overflows = [...document.querySelectorAll("body *")].flatMap(el => {
            const r = el.getBoundingClientRect(), style = getComputedStyle(el);
            if (r.width <= 0 || r.height <= 0 || style.visibility === "hidden" || style.display === "none" || r.right <= width + 1 && r.left >= -1) return [];
            if (r.bottom < 0 || r.top > innerHeight) return [];
            return [{ tag: el.tagName, className: String(el.className).slice(0, 150), label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 65), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) }];
          }).slice(0, 35);
          return { viewport: width, document: document.documentElement.scrollWidth, body: document.body.scrollWidth, textLength: document.body.innerText.length, overflows };
        });
        item.screenshot = `${variant.name}-${name}.png`;
        await page.screenshot({ path: resolve(out, item.screenshot), fullPage: true });
        if (variant.name === "phone-390-dark" && (name === "skills" || name === "settings")) {
          await page.setViewportSize({ width: 320, height: 700 });
          await page.getByRole("button", { name: /^语言(?: ·|$)/ }).click();
          await page.getByRole("option", { name: "English", exact: true }).click();
          if (name === "skills") {
            const nav = page.locator(".knowledge-tabs");
            await nav.getByText("Templates", { exact: true }).waitFor();
            assert.equal(await nav.getByRole("tab").count(), 4);
            assert.ok(await nav.evaluate(el => el.scrollWidth <= el.clientWidth + 1),
              "All four English navigation labels fit at 320px");
          } else {
            const picker = page.locator(".settings-section-picker button");
            await picker.getByText("Project details", { exact: true }).waitFor();
            await picker.click();
            await page.getByRole("option", {name: "Model services", exact: true}).waitFor();
            assert.equal(await page.getByRole("option").count(), 4);
            assert.ok(await page.getByRole("listbox").evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
              el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth),
              "All four English settings categories fit at 320px");
          }
          await page.screenshot({ path: resolve(out, `phone-320-en-${name}.png`) });
        }
        item.passed = !errors.length && item.metrics.document <= variant.viewport.width + 1 && item.metrics.body <= variant.viewport.width + 1 && item.metrics.textLength > 0;
      } catch (e) { item.failure = e.message; item.passed = false; await page.screenshot({ path: resolve(out, `${variant.name}-${name}-failure.png`), fullPage: true }).catch(() => {}); }
      cases.push(item);
      await saveReport();
      console.log(`${item.passed ? "PASS" : "FAIL"} ${variant.name} ${name}: ${JSON.stringify(item.metrics ? { width: item.metrics.document, body: item.metrics.body, text: item.metrics.textLength, errors } : { failure: item.failure })}`);
      await page.close();
    }
    if (variant.isMobile && process.env.MOBILE_INTERACTIONS !== "0") {
      for (let repeat = 1; repeat <= Number(process.env.MOBILE_REPEATS || 1); repeat++) await phoneInteractions(context, variant, repeat);
    }
    await writeFile(resolve(out, `${variant.name}-requests.json`), JSON.stringify(fixture, null, 2));
    fixtureAudits.push({ variant: variant.name, unmatched: [...new Set(fixture.unmatched)], blockedWrites: fixture.blockedWrites });
    await saveReport();
    await context.close();
  }
} finally { await browser.close(); }
console.log(`Evidence: ${out}`);
if (process.env.MOBILE_STRICT === "1" && ([...cases, ...interactions].some(item => !item.passed) || fixtureAudits.some(item => item.unmatched.length))) process.exitCode = 1;
