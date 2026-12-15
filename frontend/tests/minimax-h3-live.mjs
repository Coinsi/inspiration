// Disposable admin_console_server only. Never call a provider or start a generation.
import assert from "node:assert/strict";
import { base, launch, projectFixture } from "./helpers/local-project-session.mjs";

const browser = await launch();
let page;
try {
  const { request, headers, original, errors, shot, session } = await projectFixture(browser);
  const root = "/projects/" + original.id;
  const catalog = base + "/api/v1" + root + "/model-channels";
  const service = "MiniMax 验收";
  const model = "MiniMax-H3";
  async function read() {
    const response = await request.get(catalog, { headers });
    assert.equal(response.status(), 200);
    return (await response.json()).channels.find(c => c.name === service);
  }
  async function post(url, data) {
    const response = await request.post(url, { headers, data });
    assert(response.ok(), "Local fixture error " + response.status() +
      (response.ok() ? "" : (await response.text()).slice(0, 250)));
    return response.json();
  }
  const channel = await read() ?? await post(catalog, {
    name: service, endpoint: "https://api.minimax.cn/v1", enabled: true,
  });
  if (!channel.models?.length) {
    await post(catalog + "/" + channel.id + "/models", {
      protocol: "minimax_h3_video", name: model, model, modality: "video", max_video_seconds: 15,
    });
  }
  const current = async () => (await read()).models.find(m => m.model === model);
  const profile = await current();
  assert.deepEqual([profile.max_reference_images, profile.max_reference_videos, profile.max_reference_audios], [9, 3, 3]);
  const open = async (width, theme) => {
    page = await session(width, "zh", theme);
    page.setDefaultTimeout(8000);
    await page.route(/\/(discover|check|generate|jobs|verify|test)(\?|$)/, route => {
      errors.push("Unexpected provider request");
      return route.abort();
    });
    await page.goto(base + root + "/settings?section=channels&tab=services&purpose=video");
    await page.getByRole("button", { name: service, exact: true }).click();
    await page.getByRole("button", { name: "编辑 " + model, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "编辑模型" });
    await dialog.locator(".model-capability-summary dl").waitFor();
    await dialog.getByText("全能参考", { exact: true }).first().waitFor();
    assert.match(await dialog.locator(".model-matched-protocol").innerText(), /MiniMax H3/);
    assert.equal(await dialog.getByRole("button", { name: /高级连接设置/ }).count(), 0);
    await shot(page, "h3-capabilities-" + width);
    await dialog.getByRole("button", { name: /高级选项/ }).click();
    const range = dialog.locator(".model-duration-field");
    await range.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await dialog.locator(".model-duration-track").waitFor();
    assert.equal(await range.getByRole("slider").count(), 2);
    assert.equal(await range.getByRole("textbox").count(), 0);
    return dialog;
  };
  async function save(dialog) {
    const saved = page.waitForResponse(r => r.url().includes("/models/" + profile.id) && r.request().method() === "PUT");
    await dialog.getByRole("button", { name: "保存模型", exact: true }).click();
    assert.equal((await saved).status(), 200);
    await dialog.waitFor({ state: "hidden" });
  }
  let dialog = await open(1440, "light");
  const reset = dialog.getByRole("button", { name: "清空时长（秒）" });
  if (await reset.isVisible()) await reset.click();
  const low = dialog.getByRole("slider", { name: "最短时长" });
  const high = dialog.getByRole("slider", { name: "最长时长" });
  assert.equal(await low.getAttribute("aria-valuetext"), "4 秒");
  assert.equal(await high.getAttribute("aria-valuetext"), "15 秒");
  const adaptive = dialog.getByRole("button", { name: "自动比例", exact: true });
  await adaptive.click();
  assert(await dialog.getByRole("button", { name: "保存模型" }).isDisabled());
  await adaptive.click();
  const track = await dialog.locator(".model-duration-track").boundingBox();
  const thumb = await low.boundingBox();
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width * 2 / 11, track.y + track.height / 2, { steps: 10 });
  await page.mouse.up();
  assert.equal(await low.getAttribute("aria-valuetext"), "6 秒");
  for (let i = 0; i < 3; ++i) await high.press("ArrowLeft");
  await dialog.getByText("6–12 秒", { exact: true }).waitFor();
  await shot(page, "h3-range-desktop");
  await save(dialog);
  assert.deepEqual((await current()).parameters.duration, [6, 7, 8, 9, 10, 11, 12]);
  assert.equal((await current()).max_video_seconds, 12);
  await page.context().close();
  dialog = await open(390, "dark");
  await dialog.getByText("6–12 秒", { exact: true }).waitFor();
  const range = dialog.locator(".model-duration-field");
  assert(await range.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot(page, "h3-range-mobile");
  await dialog.getByRole("button", { name: "单独指定" }).click();
  await dialog.getByRole("textbox", { name: "时长（秒）" }).fill("5, 9, 15");
  await save(dialog);
  assert.deepEqual((await current()).parameters.duration, [5, 9, 15]);
  await page.context().close();
  dialog = await open(1440, "light");
  await dialog.getByText("指定 5、9、15 秒", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "清空时长（秒）" }).click();
  await save(dialog);
  assert.deepEqual((await current()).parameters.duration, Array.from({ length: 12 }, (_, i) => 4 + i));
  assert.deepEqual(errors, []);
  console.log("H3 official routing, desktop drag, mobile reload, sparse override and reset passed.");
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator("body").innerText()).slice(-900));
  throw error;
} finally {
  await browser.close();
}
