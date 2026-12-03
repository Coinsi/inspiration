// Real scene links, reference images and selected versions in a disposable local project.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { toggleAccountTheme } from "./helpers/account.mjs";

const { TEST_ISOLATED_PREVIEW, APP_URL, ARTIFACT_DIR, PLAYWRIGHT_MODULE, TEST_STILL, TEST_ALTERNATE } = process.env;
assert.equal(TEST_ISOLATED_PREVIEW, "1");
assert.ok(APP_URL && ARTIFACT_DIR && TEST_STILL && TEST_ALTERNATE);
await mkdir(ARTIFACT_DIR, { recursive: true });
const { chromium } = await import(PLAYWRIGHT_MODULE ? pathToFileURL(PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", error => errors.push(error.message));
const shotScreen = name => page.screenshot({ path: ARTIFACT_DIR + "/" + name + ".png", animations: "disabled" });
try {
  const auth = await context.request.post(APP_URL + "/api/v1/auth/login", { data: { username: "demo", password: "demo1234" } });
  assert.ok(auth.ok());
  const token = (await auth.json()).access_token;
  const headers = { Authorization: "Bearer " + token };
  await context.addInitScript(token => {
    localStorage.setItem("inspiration_token", token);
    localStorage.setItem("inspiration_lang", "zh");
  }, token);
  async function request(method, path, data, file) {
    const response = await context.request[method](APP_URL + "/api/v1" + path, {
      headers, ...(file ? { multipart: { file: { name: "雨街.jpg", mimeType: "image/jpeg", buffer: await readFile(file) } } } : { data }),
    });
    assert.ok(response.ok(), path + " " + (response.ok() ? "" : await response.text()));
    return response.status() === 204 ? null : response.json();
  }
  const project = await request("post", "/projects", { code: "FRAME-" + Date.now(), name: "雨巷 · 镜头制作" });
  const root = "/projects/" + project.id;
  const actor = await request("post", root + "/assets", { type: "character", name: "林舟", summary: "夜班结束后步行回家的青年。" });
  await request("post", root + "/assets", { type: "location", name: "旧街", summary: "雨后的旧城区，湿漉漉的路面映出暖光。" });
  const script = await request("post", root + "/scripts", { title: "夜归人" });
  const scriptPath = root + "/scripts/" + script.id;
  const action = "林舟收起雨伞，沿着旧街向前走。";
  await request("put", scriptPath + "/blocks", { blocks: [
    { id: "street", block_type: "scene_heading", text: "EXT. 旧街 - 夜" },
    { id: "cast", block_type: "character", text: "林舟" },
    { id: "walk", block_type: "action", text: action },
  ] });
  const proposal = await request("post", scriptPath + "/decompose?strategy=mock");
  const scene = proposal.scenes[0];
  const still = "夜雨初停，林舟立在街灯的侧光里。近处水面映着灯影，远处的路口藏在薄雾中。";
  const suggestions = [
    { title: "雨夜归人", description: action, still_prompt: still, motion_prompt: "缓慢跟拍",
      subjects: [{ name: "林舟", type: "character", evidence: action }, { name: "旧街", type: "location", evidence: action }], source_quotes: [action] },
    { title: "巷口的灯", description: "空镜。水面还留着细雨的涟漪。", still_prompt: "同一条旧街，路面落着细雨。" },
  ];
  await request("post", scriptPath + "/apply-scenes", { scenes: [{ ...scene, shots: suggestions }] });
  const [first, second] = await request("get", root + "/scenes/" + scene.scene_id + "/shots");
  const memberPath = root + "/scenes/" + scene.scene_id + "/elements";
  const actorUse = (await request("get", memberPath)).find(e => e.asset_id === actor.id);
  assert.ok(actorUse);
  const image = await request("post", root + "/assets/" + actor.id + "/reference-images", null, TEST_STILL);
  await request("patch", memberPath + "/" + actorUse.id, { expected_asset_id: actor.id, reference_hash: image.blob_hash, direction: "深色外套，雨水沿着肩线滑落。" });
  const shotPath = root + "/shots/" + first.id;
  const actualRefs = await request("get", shotPath + "/production-references");
  assert.equal(actualRefs.find(r => r.asset_id === actor.id)?.reference_hash, image.blob_hash);
  const route = root + "/shots?shot=" + first.id + "&tab=gen";
  await page.goto(APP_URL + route);
  const stage = page.getByRole("region", { name: "镜头画面" });
  const refPanel = page.getByRole("region", { name: "本镜头参考" });
  await stage.getByText("这个镜头还没有画面").waitFor();
  await refPanel.getByRole("button", { name: /林舟/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("本场画面描述").fill("深色防雨风衣，衣领微微竖起。");
  await dialog.getByRole("button", { name: "保存本场设置" }).click();
  await refPanel.getByText("深色防雨风衣，衣领微微竖起。").waitFor();
  await page.getByRole("button", { name: "编辑这段提示词" }).click();
  const prompt = page.getByRole("textbox", { name: "本次生成指令" });
  assert.ok((await prompt.inputValue()).includes(still));
  assert.ok((await prompt.inputValue()).includes("防雨风衣"));
  await stage.getByRole("button", { name: "选用素材" }).click();
  assert.equal(await dialog.getByRole("tab", { name: "素材库" }).getAttribute("aria-selected"), "true");
  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await shotScreen("frame-empty");
  const chooser = page.waitForEvent("filechooser");
  await stage.getByRole("button", { name: "上传画面" }).click();
  await (await chooser).setFiles(TEST_STILL);
  await stage.getByText(/候选预览/).waitFor();
  await stage.getByRole("button", { name: "采用此版本" }).click();
  await stage.getByText(/已采用 ·/).waitFor();
  const addVersion = page.waitForEvent("filechooser");
  await stage.getByRole("button", { name: "上传画面" }).click();
  await (await addVersion).setFiles(TEST_ALTERNATE);
  const strip = stage.getByRole("group", { name: "预览镜头版本" });
  await strip.getByRole("button", { name: "方案 2", exact: true }).click();
  await stage.getByText(/候选预览/).waitFor();
  const adopted = (await request("get", shotPath)).selected_generation_id;
  assert.ok(adopted);
  await stage.getByRole("button", { name: "回到已采用画面" }).click();
  await stage.getByText(/已采用 ·/).waitFor();
  await page.getByRole("button", { name: /版本与编辑工具/ }).click();
  await page.getByRole("region", { name: "创作结果" }).getByText("下载素材").first().waitFor();
  await page.getByRole("button", { name: /版本与编辑工具/ }).click();
  assert.equal((await request("get", shotPath)).selected_generation_id, adopted);
  await prompt.fill("");
  await page.reload();
  await stage.getByText(/已采用 ·/).waitFor();
  await page.waitForFunction(() => document.querySelector(".shot-stage-screen img")?.naturalWidth > 0);
  await shotScreen("frame-desktop-dark");
  await toggleAccountTheme(page);
  await shotScreen("frame-desktop-light");
  await page.setViewportSize({ width: 390, height: 844 });
  async function fits() {
    return page.locator("main").evaluate(e => e.scrollWidth <= e.clientWidth + 1);
  }
  assert.ok(await fits());
  const primary = page.getByRole("button", { name: "选择生成模型", exact: true });
  const primaryBounds = await primary.boundingBox();
  assert.ok(primaryBounds && primaryBounds.y >= 0 && primaryBounds.y + primaryBounds.height <= 844, "Primary action is visible on entry");
  await shotScreen("frame-mobile");
  await primary.click();
  await page.getByRole("option", { name: /Mock.*离线测试/i }).click();
  const start = page.getByRole("button", { name: "生成图片", exact: true });
  const submitted = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(shotPath + "/generate"));
  await start.click();
  const job = await (await submitted).json();
  assert.ok(job.id);
  await page.waitForFunction(() => document.querySelectorAll(".shot-frame-strip button").length > 2);
  assert.equal((await request("get", shotPath)).selected_generation_id, adopted);
  await page.getByRole("button", { name: "下一个镜头" }).click();
  await stage.getByText("这个镜头还没有画面").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("shot"), second.id);
  assert.equal(await prompt.inputValue(), "");
  assert.deepEqual(errors, []);
  await writeFile(ARTIFACT_DIR + "/frame-report.json", JSON.stringify({ project: project.id, script: script.id, shot: first.id, route, passed: true }, null, 2));
  console.log("PASS scene appearance edit, prompt inheritance, reference picker, upload, adoption, candidate preview, history, reload, dark/light and phone generation with local mock.");
} catch (error) {
  await shotScreen("frame-failure");
  throw error;
} finally {
  await browser.close();
}
