// Run against the isolated demo database only. This test creates one independent
// script, exercises the real multipart endpoint and never requests generation.
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";

const { TEST_ISOLATED_PREVIEW, PLAYWRIGHT_MODULE, APP_URL, ARTIFACT_DIR } = process.env;
assert.equal(TEST_ISOLATED_PREVIEW, "1");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(APP_URL).hostname));
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const button = name => page.getByRole("button", { name, exact: true }).first();
  const errors = [], writes = [], parts = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", req => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method())) writes.push(new URL(req.url()).pathname);
  });
  const checkScreen = async name => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (ARTIFACT_DIR) {
      await mkdir(ARTIFACT_DIR, { recursive: true });
      await page.screenshot({ path: ARTIFACT_DIR + "/" + name + ".png", animations: "disabled" });
    }
  };

  await page.goto(APP_URL);
  await page.locator("[data-film=dawn]").first().click();
  await button("我的分镜").click();
  const still = page.locator(".study-print img");
  await still.waitFor();
  await button("构图辅助线").click();
  assert.equal(await page.locator(".study-gate[data-guides]").count(), 1);
  const directionBox = page.locator(".study-side textarea");
  const originalText = await directionBox.inputValue();
  await button("写入说明").click();
  assert.match(await directionBox.inputValue(), /#[A-Z0-9]{6}/);
  await button("移除色板").click();
  assert.equal(await directionBox.inputValue(), originalText);
  const slider = page.locator(".study-boundaries input").first();
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  assert.deepEqual(await page.locator(".study-segments i").allTextContents(), ["3.2", "3.8", "5"]);
  await checkScreen("timing");
  await page.keyboard.press("Escape");
  await button("放弃修改").click();
  await page.setViewportSize({ width: 390, height: 844 });
  const source = fileURLToPath(new URL("../public/films/changan.mp4", import.meta.url));
  await page.locator(".film-reel input[type=file]").first().setInputFiles(source);
  await page.locator(".ref-shots button").first().waitFor();
  await button("查找切点").click();
  await button("查找切点").waitFor({ timeout: 120000 });
  const cuts = page.locator(".ref-shots>div");
  assert.equal(await cuts.count(), 2);
  await checkScreen("reference");
  await page.locator(".reference-room .study-actions button").click();
  await page.locator(".study-frames img").first().waitFor();
  const direction = "她把手心的铜雀放飞。";
  await page.locator(".study-side textarea").fill(direction);
  await button("设计运镜").click();
  const view = page.locator(".motion-gate");
  await view.locator("img").evaluate(img => img.decode());
  const box = await view.boundingBox();
  assert.ok(box.width > 160 && box.height > 50);
  await page.locator('.motion-presets [data-move="push_in"]').click();
  await page.locator(".motion-zoom input").focus();
  await page.keyboard.press("PageUp");
  await view.focus();
  await page.keyboard.press("ArrowRight");
  await button("查看轨迹").click();
  assert.equal(await page.locator(".motion-outline").count(), 2);
  await checkScreen("framing");
  await button("应用运镜").click();
  await page.locator(".motion-workbench").waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
  await button("登录并带入项目").click();
  await page.locator("input[type=email]").fill("demo@example.com");
  await page.locator("input[type=password]").fill("demo1234");
  await page.locator("button[type=submit]").click();
  await page.locator(".study-copy").waitFor();
  assert.ok(!page.url().includes("changan"));
  assert.ok(!page.url().includes(encodeURIComponent(direction)));
  await checkScreen("copy");
  await page.exposeFunction("recordFilePart", part => parts.push(part));
  await page.evaluate(() => {
    const append = FormData.prototype.append;
    FormData.prototype.append = function (field, value, name) {
      if (value instanceof Blob) void window.recordFilePart([field, name, value.type]);
      return append.apply(this, arguments);
    };
  });
  await page.locator(".study-copy .study-field button").click();
  await page.getByRole("option").first().click();
  await page.locator(".study-copy input").fill("放映室 · 浏览器回归");
  const received = page.waitForResponse(r => r.url().endsWith("/storyboard/studies"));
  await button("创建分镜副本").click();
  const response = await received;
  assert.equal(response.status(), 200, await response.text());
  await button("整场预演").click();
  const shots = page.locator(".screening-strip button");
  await shots.first().waitFor();
  assert.equal(await shots.count(), 2);
  assert.deepEqual(parts, [["frames", "1.jpg", "image/jpeg"], ["frames", "2.jpg", "image/jpeg"]]);
  await page.locator(".screening .film-scrub").focus();
  await page.keyboard.press("End");
  await page.locator('.screening-strip button:nth-child(2)[aria-current="true"]').waitFor();
  await checkScreen("previs");
  assert.deepEqual(writes.map(url => url.split("/").pop()), ["login", "studies"]);
  await button("分镜提案").click();
  await page.locator(".proof-sheet").waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".proof-picture img").length === 2 &&
    !document.querySelector(".proof-blank"));
  assert.ok(!(await page.locator(".proof-pages").innerText()).includes(direction));
  assert.equal(await page.locator(".proof-ink:has(span)").count(), 2);
  await checkScreen("proposal");
  const pdf = await page.pdf({
    preferCSSPageSize: true, printBackground: true,
    ...(ARTIFACT_DIR ? { path: ARTIFACT_DIR + "/proposal.pdf" } : {}),
  });
  assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
  await button("返回预演").click();
  await button("送入剪辑").click();
  await page.locator(".assembly li").first().waitFor();
  assert.equal(await page.locator(".assembly li").count(), 2);
  assert.equal(await page.locator(".assembly-motion input").isChecked(), true);
  await checkScreen("assembly");
  const handoff = page.waitForResponse(r => r.url().endsWith("/timelines/storyboard"));
  await button("创建并打开剪辑").click();
  const created = await handoff;
  assert.equal(created.status(), 200, await created.text());
  const result = await created.json();
  assert.equal(result.revision, 1);
  const request = created.request().postDataJSON();
  assert.equal(request.include_motion, true);
  assert.equal(request.shots[0].still_motion.preset, "custom");
  assert.ok(request.shots[0].still_motion.end.x > 0);
  await page.waitForURL("**/cuts?timeline=" + result.id);
  await page.locator("[data-preview-base] img").first().waitFor();
  assert.equal(await page.locator(".editing-media-list button").count(), 2);
  await page.locator(".cut-motion-trigger").waitFor();
  await checkScreen("first-cut");
  assert.deepEqual(writes.map(url => url.split("/").pop()), ["login", "studies", "storyboard"]);
  assert.deepEqual(errors, []);
  console.log("Film timing, local stills, login, project copy, screening, proposal and first cut passed");
} finally {
  await browser.close();
}
