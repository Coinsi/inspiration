// Real frontend + local API. No API keys, model discovery, probes or generation.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { base, launch, out, projectFixture } from "./helpers/local-project-session.mjs";

const browser = await launch();
let page;
try {
  const { request, headers, original, errors, shot, session } = await projectFixture(browser);
  const root = "/projects/" + original.id;
  const catalog = base + "/api/v1" + root + "/model-channels";
  const label = "本地验收服务";
  const read = async () => {
    const res = await request.get(catalog, { headers });
    assert.equal(res.status(), 200);
    return (await res.json()).channels.find(c => c.name === label);
  };
  const post = async (url, data) => {
    const response = await request.post(url, { headers, data });
    assert(response.ok(), "Fixture creation failed: " + response.status() + " " +
      (response.ok() ? "" : (await response.text()).slice(0, 280)));
    return response.json();
  };
  const channel = await read() ?? await post(catalog, {
    name: label, endpoint: "https://studio.example.invalid/v1", enabled: true,
  });
  const examples = [
    ["text", "cloud_llm", "叙事助手", "studio-text"],
    ["image", "gpt_image", "美术设定", "studio-image"],
    ["video", "openai_video", "动态分镜", "studio-video"],
    ["audio", "minimax_music", "配乐", "studio-music"],
  ];
  for (const [modality, protocol, name, model] of examples) {
    if (!channel.models?.some(m => m.name === name)) {
      await post(catalog + "/" + channel.id + "/models", {
        modality, protocol, name, model, max_video_seconds: 12,
      });
    }
  }
  page = await session();
  await page.route(/\/(discover|check|generate|jobs|verify|test)(\?|$)/, route => {
    errors.push("Unexpected probe or generation request");
    return route.abort();
  });
  page.setDefaultTimeout(9000);
  const current = async kind => (await read()).models.find(m => m.modality === kind);
  const dialog = page.getByRole("dialog", { name: "编辑模型" });
  const saveButton = dialog.getByRole("button", { name: "保存模型", exact: true });
  const open = async kind => {
    const name = examples.find(example => example[0] === kind)[2];
    await page.goto(base + root + "/settings?section=channels&tab=services&purpose=" + kind);
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.getByRole("button", { name: "编辑 " + name, exact: true }).click();
    await dialog.locator(".model-capability-summary dl").waitFor();
    assert.equal(await dialog.getByRole("radio", { checked: true }).count(), 1);
  };
  async function save() {
    const submit = page.waitForResponse(res => res.url().startsWith(catalog + "/" + channel.id + "/models/") &&
      res.request().method() === "PUT");
    await saveButton.click();
    const response = await submit;
    assert(response.ok(), "Save failed " + response.status() + " " +
      (response.ok() ? "" : (await response.text()).slice(0, 300)));
    await dialog.waitFor({ state: "hidden" });
  }
  async function toggle(name, checked) {
    const field = dialog.getByRole("switch", { name });
    if (await field.isChecked() !== checked) await field.click();
    assert.equal(await field.isChecked(), checked);
  }
  await open("text");
  await toggle("启用模型", true);
  await toggle(/设为默认文字模型/, true);
  await dialog.getByRole("button", { name: /高级连接设置/ }).click();
  await dialog.getByRole("button", { name: /^服务接口类型/ }).click();
  await dialog.getByRole("option", { name: "Anthropic", exact: true }).click();
  await dialog.locator(".model-capability-summary dl").waitFor();
  await dialog.getByRole("button", { name: /输入理解能力/ }).click();
  await toggle(/理解图片/, true);
  const count = dialog.getByLabel("每次最多图片数");
  await count.fill("30");
  assert(await saveButton.isDisabled());
  await dialog.getByRole("button", { name: /输入理解能力/ }).click();
  await dialog.getByRole("button", { name: "请检查输入能力和素材上限" }).click();
  await count.waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-invalid") === "true");
  await count.fill("4");
  await toggle(/理解音频片段/, true);
  await dialog.getByLabel("每段音频最多秒数").fill("25");
  await shot(page, "database-text");
  await save();
  const textModel = await current("text");
  assert.equal(textModel.sdk_provider, "anthropic");
  assert.equal(textModel.is_default, true);
  assert.equal(textModel.input_capabilities.max_images, 4);
  assert.equal(textModel.input_capabilities.max_audio_seconds, 25);

  await open("text");
  await toggle("启用模型", false);
  assert(await dialog.getByRole("switch", { name: /设为默认文字模型/ }).isDisabled());
  await save();
  const inactive = await current("text");
  assert.equal(inactive.enabled, false);
  assert.equal(inactive.is_default, false);

  await open("video");
  await dialog.getByRole("button", { name: /高级选项/ }).click();
  const durations = dialog.getByLabel("时长（秒）", { exact: true });
  await durations.fill("5秒，18秒");
  assert(await saveButton.isDisabled());
  await durations.fill("5秒，10秒，5s");
  await shot(page, "database-video");
  await save();
  assert.deepEqual((await current("video")).parameters.duration, [5, 10]);
  await open("video");
  await dialog.getByRole("button", { name: /高级选项/ }).click();
  assert.equal(await durations.inputValue(), "5, 10");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  for (const kind of ["audio", "image"]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(kind);
    await dialog.getByRole("button", { name: /高级选项|生成参数与费用/ }).click();
    assert.equal(await durations.count(), 0);
    assert.equal(await dialog.evaluate(el => el.scrollWidth - el.clientWidth), 0);
    await dialog.locator(".model-editor-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await shot(page, "database-" + kind);
    const before = await current(kind);
    if (kind === "audio") {
      const music = dialog.getByRole("button", { name: "纯音乐", exact: true });
      if ((await music.getAttribute("aria-pressed")) !== "true") await music.click();
    }
    await save();
    const after = await current(kind);
    if (kind === "audio") assert.deepEqual(after.parameters.instrumental, ["纯音乐"]);
    else assert.deepEqual(after.parameters, before.parameters);
    assert.equal(after.protocol, before.protocol);
  }
  await page.context().close();
  page = await session(360, "en", "dark");
  await page.goto(base + root + "/settings?section=channels&tab=services&purpose=text");
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.getByRole("button", { name: /叙事助手/ }).click();
  const narrow = page.getByRole("dialog");
  await narrow.locator(".model-capability-summary dl").waitFor();
  await narrow.getByRole("button", { name: /Advanced connection settings/ }).click();
  await narrow.locator(".model-sections h3 button").nth(1).click();
  await narrow.locator(".model-sections").evaluate(el => el.scrollIntoView({ block: "start" }));
  const service = narrow.getByRole("button", { name: /Service interface type/ });
  await service.tap();
  const menu = narrow.getByRole("listbox");
  await menu.waitFor();
  await menu.getByRole("option", { name: "Anthropic" }).waitFor();
  await shot(page, "model-menu-mobile-en");
  const bounds = await menu.boundingBox();
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 360);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 320, height: 568 });
  await shot(page, "model-compact-en");
  for (const selector of [".model-editor-scroll", ".model-editor-actions"]) {
    assert.equal(await narrow.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth), 0);
  }
  const saveBounds = await narrow.getByRole("button", { name: "Save model" }).boundingBox();
  assert(saveBounds && saveBounds.y > 0 && saveBounds.y + saveBounds.height <= 568);
  assert.deepEqual(errors, []);
  console.log("Local API and database: saved four modalities, read back real options, default reset and numeric durations passed.");
} catch (error) {
  if (page) {
    await page.screenshot({ path: resolve(out, "model-failure.png") });
    console.error((await page.locator('[role="alert"]').allTextContents()).join(" ").slice(0, 300));
  }
  throw error;
} finally {
  await browser.close();
}
