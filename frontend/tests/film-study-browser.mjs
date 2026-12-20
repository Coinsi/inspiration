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
  const hero = page.locator(".portal-hero .portal-backdrop video");
  await page.waitForFunction(() => document.querySelector(".portal-hero video")?.currentTime > 0);
  await page.locator(".portal-motion-control").click();
  await page.waitForFunction(() => document.querySelector(".portal-hero video").paused);
  await hero.evaluate(video => { video.currentTime = 7.46; });
  await page.waitForFunction(() => {
    const video = document.querySelector(".portal-hero video");
    return video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 7.46) < 0.002;
  });
  await page.locator(".premiere-detail").click();
  await page.locator(".study-capture:not(:disabled)").waitFor();
  const openedAt = await page.locator(".study-picture video").evaluate(video => video.currentTime);
  assert.ok(Math.abs(openedAt - 7.46) < 0.002);
  // Simulate an initial decoder seek completing at the start of the movie.
  await page.locator(".study-picture video").evaluate(video => {
    window.originalPlayer = video;
    video.currentTime = .01;
  });
  const atRequestedFrame = () => page.waitForFunction(() => {
    const video = document.querySelector(".study-picture video");
    return video === window.originalPlayer && !video.seeking &&
      Math.abs(video.currentTime - 7.46) < .002 && document.querySelector(".study-capture:not(:disabled)");
  });
  await atRequestedFrame();
  await button("对照").click();
  await page.locator(".study-divider").waitFor();
  await button("原片").click();
  await atRequestedFrame();
  await page.locator(".study-capture").click();
  await page.locator(".study-revert").waitFor();
  // Continuous playback should use the video decoder, even with a small
  // start-up delay. Repeated seeks can look correct at the final timestamp.
  await page.waitForFunction(() => {
    const video = document.querySelector(".study-picture video");
    return video?.readyState >= 3 && !video.seeking;
  });
  const reference = page.locator(".study-picture video");
  await reference.evaluate(video => {
    window.seekCount = 0;
    video.addEventListener("seeking", () => window.seekCount++);
  });
  const transport = page.locator(".study-monitor .film-transport button").nth(1);
  await transport.click();
  await page.waitForFunction(() => document.querySelector(".study-picture video").currentTime > 8.6);
  assert.ok(await page.evaluate(() => window.seekCount < 6), "reference keeps re-seeking");
  await transport.click();
  await page.waitForFunction(() => {
    const video = document.querySelector(".study-picture video");
    const at = Number(document.querySelector(".study-monitor .film-scrub").value);
    const cut = 5.208334;
    const expected = cut + (at - 5.2) * (video.duration - cut) / 5.2;
    return video.paused && !video.seeking && Math.abs(expected - video.currentTime) < .01;
  });
  await button("台词 / 旁白").click();
  await page.locator(".study-side textarea").fill("只留在本地的台词。");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async link => { window.sampleLink = link; } },
  }));
  await page.locator(".study-source button").click();
  await page.waitForFunction(() => window.sampleLink);
  const link = await page.evaluate(() => window.sampleLink);
  assert.equal(link, new URL("/?study=changan&shot=2&view=compare", APP_URL).href);
  await page.goto(link);
  await page.locator(".study-stage[data-layout=wipe]").waitFor();
  assert.equal(await page.locator(".study-revert").count(), 0);
  await button("台词 / 旁白").click();
  assert.equal(await page.locator(".study-side textarea").inputValue(), "");
  await page.keyboard.press("Escape");
  await page.waitForURL(new URL("/", APP_URL).href);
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
  await button("台词 / 旁白").click();
  await page.locator(".study-side textarea").fill("听。\n有风。");
  await page.locator(".study-phrases button").last().click();
  assert.equal(await page.locator(".study-subtitle span").innerText(), "有风。");
  await button("对照").click();
  await page.locator(".study-divider").focus();
  await page.keyboard.press("Shift+ArrowRight");
  assert.equal(await page.locator(".study-divider").getAttribute("aria-valuenow"), "60");
  // Rotate while scrolled into the editor. Both stages must stay usable as
  // their controls scroll to the bottom, without losing per-shot edits.
  const assertInView = async selector => {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box && box.height > 50 && box.y >= 0 && box.y + box.height <= 390, selector);
  };
  await page.locator(".study-side textarea").scrollIntoViewIfNeeded();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator(".study-actions button").first().scrollIntoViewIfNeeded();
  await assertInView(".study-monitor");
  await button("设计运镜").click();
  await view.locator("img").evaluate(img => img.decode());
  await button("应用运镜").scrollIntoViewIfNeeded();
  await assertInView(".motion-gate");
  await checkScreen("landscape");
  await page.keyboard.press("Escape");
  await page.locator(".motion-workbench").waitFor({ state: "detached" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator(".study-side textarea").inputValue(), "听。\n有风。");
  await button("我的分镜").click();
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
  assert.equal(await page.locator(".assembly-motion:not(.assembly-dialogue) input").isChecked(), true);
  const captions = page.locator(".assembly-dialogue input");
  assert.equal(await captions.isChecked(), false);
  await captions.check();
  assert.deepEqual(await page.locator(".assembly-preview span").allTextContents(), ["听。", "有风。"]);
  await checkScreen("assembly");
  const handoff = page.waitForResponse(r => r.url().endsWith("/timelines/storyboard"));
  await button("创建并打开剪辑").click();
  const created = await handoff;
  assert.equal(created.status(), 200, await created.text());
  const result = await created.json();
  assert.equal(result.revision, 1);
  const request = created.request().postDataJSON();
  assert.equal(request.include_motion, true);
  assert.equal(request.include_dialogue, true);
  assert.deepEqual(request.shots[0].caption_parts, ["听。\n", "有风。"]);
  assert.equal(request.shots[0].still_motion.preset, "custom");
  assert.ok(request.shots[0].still_motion.end.x > 0);
  await page.waitForURL("**/cuts?timeline=" + result.id);
  await page.locator("[data-preview-base] img").first().waitFor();
  assert.equal(await page.locator(".editing-media-list button").count(), 2);
  await page.locator(".cut-motion-trigger").waitFor();
  await page.locator(".timeline-live-captions").getByText("听。").first().waitFor();
  await checkScreen("first-cut");
  assert.deepEqual(writes.map(url => url.split("/").pop()), ["login", "studies", "storyboard"]);
  assert.deepEqual(errors, []);
  console.log("Film timing, local stills, login, project copy, screening, proposal and first cut passed");
} finally {
  await browser.close();
}
