import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = process.env.MOBILE_WEBKIT === "1" ? await pw.webkit.launch() : await pw.chromium.launch({ channel: "chrome" });
const base = (process.env.APP_URL || "http://127.0.0.1:5173") + "/projects/" + projectId;
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const fixture = await installMobileFixture(context);
  const models = ["still-default", "still-alt", "video-default", "video-alt"].map((name, i) => ({
    id: name, provider_name: name, display_name: i === 2 ? "MiniMax-H3" : name,
    channel_name: i > 1 ? "MiniMax" : "", kind: "generation", enabled: true,
    config: { modality: i > 1 ? "video" : "image", is_default: i % 2 === 0 },
  }));
  await context.route("**/providers", r => r.fulfill({ json: models }));
  await context.route("**/creative-preferences", r => r.fulfill({ json: { image_count: 4, shot_count: 1, use_references: true } }));
  const shot = { id: "shot-0", ordinal: 1, scene_id: "scene-1", title: "街角", description: "摄影师穿过雨幕。",
    production_status: "draft", selected_generation_id: null, storyboard: { duration_sec: 3 }, references: [], cast: [] };
  await context.route("**/scenes/scene-1/shots", r => r.fulfill({ json: [shot] }));
  await context.route("**/shots/shot-0/compose-prompt*", r => r.fulfill({ json: { final_prompt: shot.description, parts: [] } }));
  const jobs = [];
  await context.route("**/shots/shot-0/generate", r => {
    jobs.push(r.request().postDataJSON());
    return r.fulfill({ json: { id: "job-1", status: "succeeded" } });
  });
  const batches = [];
  await context.route("**/scenes/scene-1/generation-batches", r => {
    if (r.request().method() === "GET") return r.fulfill({ json: [] });
    batches.push(r.request().postDataJSON());
    return r.fulfill({ json: { id: "batch", items: [] } });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(base + "/storyboard");
  await page.getByRole("tab", { name: "编辑", exact: true }).click();
  const shotModel = page.getByRole("button", { name: /^本镜头生成模型/ });
  assert.equal(await shotModel.innerText(), "");
  assert.ok(await shotModel.locator(".studio-select-chevron").isVisible());
  assert.equal(await shotModel.locator(":scope > :not(.studio-select-chevron)").count(), 0);
  await shotModel.tap();
  const current = page.getByRole("option", { selected: true });
  assert.match(await current.innerText(), /MiniMax-H3 · MiniMax/);
  assert.ok(await current.locator(".studio-select-check svg").isVisible());
  assert.equal(await page.getByRole("option", { name: "still-alt" }).count(), 0);
  await page.getByRole("option", { name: "video-alt" }).click();
  assert.match(await shotModel.getAttribute("aria-label"), /video-alt/);
  await page.getByRole("button", { name: "生成视频", exact: true }).click();
  await page.waitForURL("**/shots?**model=video-alt**");
  const model = page.getByRole("button", { name: /^本次使用的模型/ });
  assert.match(await model.getAttribute("aria-label"), /video-alt/);
  assert.equal(jobs.length, 0, "Storyboard navigation must not submit generation");
  const submit = page.getByRole("button", { name: "生成视频", exact: true });
  const first = page.waitForResponse(r => r.url().endsWith("/shot-0/generate"));
  await submit.tap(); await first;
  assert.equal(jobs[0].provider, "video-alt");
  assert.equal(jobs[0].request_type, "video");
  await model.tap();
  await page.getByRole("option", { name: /^使用默认模型/ }).tap();
  await page.getByRole("tab", { name: "审阅镜头" }).tap();
  await page.getByRole("tab", { name: "制作画面" }).tap();
  assert.equal(new URL(page.url()).searchParams.has("model"), false, "Resetting a storyboard handoff removes its stale override");
  const second = page.waitForResponse(r => r.url().endsWith("/shot-0/generate"));
  await submit.tap(); await second;
  assert.equal(jobs[1].provider, "video-default");

  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: "场次操作" }).click();
  await page.getByRole("menuitem", { name: "批量生成" }).click();
  const batch = page.getByRole("dialog", { name: "批量生成镜头" });
  await batch.getByRole("button", { name: /^批量生成模型/ }).click();
  assert.equal(await page.getByRole("option", { name: "video-alt" }).count(), 0);
  await page.getByRole("option", { name: "still-alt" }).click();
  const response = page.waitForResponse(r => r.url().endsWith("/generation-batches") && r.request().method() === "POST");
  await batch.getByRole("button", { name: "生成选中的 1 个镜头" }).click(); await response;
  assert.equal(batches[0].provider, "still-alt");
  assert.deepEqual(batches[0].shot_ids, ["shot-0"]);
  assert.deepEqual(fixture.blockedWrites, []);
  assert.deepEqual(errors, []);
  console.log("PASS storyboard video handoff, override and default payload, filtered batch image model");
} finally {
  await browser.close();
}
