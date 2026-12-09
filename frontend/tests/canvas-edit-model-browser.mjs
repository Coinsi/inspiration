// Real asset and canvas pages with browser-local providers and generation requests.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const url = process.env.APP_URL || "http://127.0.0.1:5173";
const project = "/projects/" + projectId;
const options = [
  ["gpt-a", "GPT Image", true], ["flux-b", "FLUX Studio", false], ["image-basic", "基础生图", false],
].map(([provider_name, display_name, is_default]) => ({
  id: provider_name, provider_name, display_name, enabled: true, kind: "generation",
  config: { modality: "image", is_default }, capabilities: {},
}));
const source = { id: "gen-source", provider: "gpt-a", target_type: "asset", target_id: "asset-0",
  output_type: "image", output_blob_hash: "fixture-image", is_selected: true, created_at: "2026-10-23T08:00:00Z", input_refs: {} };
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, reducedMotion: "reduce" });
  const theme = process.env.UI_THEME || "light";
  const fixture = await installMobileFixture(context, { theme });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  const out = process.env.ARTIFACT_DIR;
  if (out) await mkdir(out, { recursive: true });
  page.on("pageerror", e => errors.push(e.message));
  const writes = [];
  const route = (path, fn) => context.route("**/api/v1" + project + path, async r => {
    const req = r.request();
    if (req.method() !== "GET") writes.push({ path: new URL(req.url()).pathname, body: req.postDataJSON() });
    return r.fulfill({ json: fn(req) });
  });
  let availableModels = options;
  await route("/providers", () => availableModels);
  await route("/creative-preferences", () => ({ revision: 1, image_count: 1, shot_count: 1, use_references: true, generation_guidance: "", assistant_guidance: "" }));
  await route("/providers/*/capabilities", req => ({ modalities: ["image"], param_schema: {}, max_reference_images: 2,
    features: req.url().includes("image-basic") ? [] : ["reference", "img2img", "inpaint"] }));
  await route("/assets/asset-0", () => ({ id: "asset-0", type: "character", name: "旅行者", code: "CH01", tags: [], metadata: {}, status: "draft" }));
  await route("/generations?*", () => [source]);
  await route("/character-presets", () => ({ groups: { view: [{ id: "three_quarter", label: "侧面", label_en: "Profile" }], expression: [], sheet: [] } }));
  await route("/generations/gen-source/character-preview", () => ({ points: 5, prompt: "保持角色发型", source_generation_id: source.id, count: 1 }));
  await route("/generations/gen-source/character", () => ({ id: "edit-job", status: "succeeded" }));
  await route("/assets/asset-0/estimate", () => ({ points: 8 }));
  await route("/generations/gen-source/inpaint", () => ({ id: "edit-job", status: "succeeded" }));
  await route("/jobs/edit-job", () => ({ id: "edit-job", status: "succeeded" }));
  const choose = async (parent, name) => {
    await parent.locator(".generation-model-trigger").click();
    await page.getByRole("option", { name }).click();
  };
  const submitted = suffix => writes.findLast(call => call.path.endsWith(suffix))?.body;
  await page.goto(url + project + "/assets/asset-0?tab=gen");
  const tools = page.locator(".generation-edit-tools");
  await tools.locator("summary").click();
  await tools.getByRole("button", { name: "角色工具" }).click();
  const character = page.getByRole("dialog", { name: "角色工具" });
  const preview = character.getByRole("button", { name: "预览要求与点数", exact: true });
  await preview.click();
  await character.getByText("预计 5 点", { exact: false }).waitFor();
  assert.equal(submitted("/character-preview").provider, "gpt-a");
  await choose(character, /FLUX Studio/);
  assert.equal(await character.getByRole("button", { name: "生成角色素材" }).count(), 0);
  await preview.click();
  await character.getByRole("button", { name: "生成角色素材" }).click();
  await character.waitFor({ state: "detached" });
  assert.equal(submitted("/character-preview").provider, "flux-b");
  assert.equal(submitted("/character").provider, "flux-b");

  await tools.getByRole("button", { name: "局部重绘" }).click();
  const edit = page.getByRole("dialog", { name: "局部重绘" });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const trigger = edit.locator(".generation-model-trigger");
    const hitArea = await trigger.boundingBox();
    assert.ok(hitArea && hitArea.width >= 44 && hitArea.height >= 44);
    assert.equal(await trigger.innerText(), "");
    assert.equal(await trigger.locator(":scope > :not(.studio-select-chevron)").count(), 0);
    await trigger.click();
    const popup = page.getByRole("listbox");
    const bounds = await popup.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    assert.ok(await popup.getByRole("option", { selected: true }).locator(".studio-select-check svg").isVisible());
    assert.ok(await popup.getByRole("option", { selected: true }).locator(".model-brand-mono").isVisible());
    const colors = await trigger.evaluate(button => {
      const css = getComputedStyle(button);
      const chevron = getComputedStyle(button.querySelector(".studio-select-chevron"));
      return { bg: css.backgroundColor, fg: css.color, arrow: chevron.color };
    });
    assert.equal(colors.arrow, colors.fg);
    assert.notEqual(colors.bg, colors.fg);
    const split = await edit.locator(".generation-model-split").boundingBox();
    assert.ok(split && split.x >= 0 && split.x + split.width <= width + 1);
    if (out) await page.screenshot({ path: resolve(out, `masked-edit-${theme}-${width}.png`) });
    await page.keyboard.press("Escape");
  }
  await choose(edit, /基础生图/);
  await edit.getByText(/当前模型不支持蒙版/).waitFor();
  assert.ok(await edit.getByRole("button", { name: "提交局部重绘" }).isDisabled());
  await choose(edit, /FLUX Studio/);
  await edit.getByRole("img", { name: "涂选修改区域" }).click({ position: { x: 35, y: 35 } });
  await edit.getByRole("textbox", { name: "修改要求" }).fill("替换手中的花朵");
  await edit.getByRole("button", { name: "提交局部重绘" }).click();
  await edit.waitFor({ state: "detached" });
  assert.equal(submitted("/estimate").provider, "flux-b");
  assert.equal(submitted("/inpaint").provider, "flux-b");
  assert.ok(submitted("/inpaint").strokes.length);

  availableModels = options.map(model => ({ ...model, config: { ...model.config, is_default: false } }));
  await page.reload();
  await tools.locator("summary").click();
  await tools.getByRole("button", { name: "局部重绘" }).click();
  await edit.locator(".generation-model-trigger").click();
  const missing = page.getByRole("option", { name: /尚未设置默认模型/ });
  assert.ok(await missing.isDisabled());
  await page.getByRole("option", { name: /FLUX Studio/ }).click();
  assert.match(await edit.locator(".generation-model-trigger").getAttribute("title"), /FLUX Studio/);
  availableModels = options;

  let canvas = { id: "canvas-1", name: "模型选择验收", revision: 1, document: {
    nodes: [{ id: "node-1", position: { x: 110, y: 85 }, width: 300, height: 200,
      data: { kind: "generate", label: "雨夜街道", text: "生成雨夜街道", target_type: "shot", target_id: "shot-0",
        generation_id: null, generate: { provider: "", request_type: "image", count: 1, params: {}, provider_params: {}, use_references: false } } }],
    edges: [], viewport: { x: 0, y: 0, zoom: 0.85 },
  } };
  await route("/canvases/canvas-1", req => {
    if (req.method() === "PUT") canvas = { ...canvas, ...req.postDataJSON(), revision: canvas.revision + 1 };
    return canvas;
  });
  await route("/canvases/canvas-1/runs*", req => req.method() === "POST"
    ? { id: "run-1", status: "succeeded", steps: {}, revision: canvas.revision } : []);
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.goto(url + project + "/canvas?canvas=canvas-1");
  await page.getByText("雨夜街道", { exact: true }).first().click();
  const node = page.locator(".canvas-node-composer");
  const run = node.getByRole("button", { name: "生成这一节点" });
  assert.match(await node.locator(".generation-model-trigger").getAttribute("title"), /GPT Image/);
  if (out) {
    await node.locator(".generation-model-trigger").click();
    await page.getByRole("listbox").waitFor();
    await page.screenshot({ path: resolve(out, "canvas-node-menu.png") });
    await page.keyboard.press("Escape");
  }
  const runWith = async expected => {
    const request = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/canvas-1/runs"));
    await run.click(); const submittedRun = (await request).postDataJSON();
    assert.equal(submittedRun.target_node_id, "node-1");
    assert.equal(submittedRun.revision, canvas.revision);
    assert.equal(canvas.document.nodes[0].data.generate.provider, expected);
    await node.getByRole("button", { name: "生成这一节点", disabled: false }).waitFor();
  };
  await choose(node, /FLUX Studio/);
  await page.getByRole("button", { name: "展开属性面板" }).click();
  const field = page.getByRole("complementary", { name: "画布属性与记录" })
    .getByRole("button", { name: /^创作模型/ });
  assert.equal(await field.innerText(), "FLUX Studio");
  assert.equal(await field.locator(".model-brand-logo, .model-brand-initials").count(), 0);
  await field.click();
  assert.match(await page.getByRole("option", { selected: true }).innerText(), /Black Forest Labs/);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "关闭画布面板" }).click();
  await runWith("flux-b");
  await choose(node, /使用默认模型/);
  await runWith("");
  assert.deepEqual(errors, []);
  assert.deepEqual(fixture.blockedWrites, []);
  console.log("PASS canvas node default/override/save/run, character preview/generation, mask capability/estimate/generation");
} finally {
  await browser.close();
}
