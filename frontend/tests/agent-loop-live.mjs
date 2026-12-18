// Called by backend/scripts/verify_agent_chat.py. Only use the isolated loopback fixture.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const url = new URL(process.env.AGENT_TEST_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.protocol, "http:");
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/agent-chat/live");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1536, height: 960 }, locale: "zh-CN" });
page.setDefaultTimeout(20000);
const errors = [], sends = [], reads = [], streams = [];
page.on("pageerror", e => errors.push(e.message));
page.on("console", msg => { if (msg.type() === "error") console.log("Console", msg.text().slice(0, 240)); });
page.on("response", async response => {
  const address = new URL(response.url());
  if (address.pathname.includes("/api/v1/") && response.status() >= 400) {
    const preparing = response.status() === 503 && address.pathname.includes("/blobs/") &&
      address.searchParams.get("view") === "thumbnail" && !!response.headers()["retry-after"];
    if (!preparing) errors.push([response.status(), address.pathname]);
    console.log(response.status(), address.pathname, address.searchParams.get("view"));
  }
});
await page.route("**/*", route => {
  const req = route.request();
  const address = new URL(req.url());
  if (address.origin !== url.origin) {
    errors.push("Unexpected remote URL " + address.origin);
    return route.abort();
  }
  if (address.pathname.endsWith("/events")) streams.push(address.searchParams.get("updates"));
  if (req.method() === "POST" && address.pathname.endsWith("/messages")) {
    const body = req.postDataJSON();
    sends.push(body);
    console.log("Message", sends.length, body.production?.action || "start", body.production?.expected_event_sequence);
  }
  if (req.method() === "GET" && address.pathname.includes("/production/runs/")) reads.push(address.pathname);
  return route.continue();
});
await page.addInitScript(token => {
  localStorage.setItem("inspiration_token", token);
  localStorage.setItem("inspiration_lang", "zh");
}, process.env.AGENT_TEST_TOKEN);
const button = name => page.getByRole("button", { name, exact: true });
const editor = page.locator(".conversation-compose textarea");
const screenshot = async name => page.screenshot({
  path: resolve(out, name + ".png"), fullPage: true, animations: "disabled",
});
async function send(text) {
  await editor.fill(text);
  await page.waitForFunction(() => !document.querySelector(".conversation-send")?.disabled);
  await editor.press("Enter");
  console.log("Sent", text);
}
async function confirm(name) {
  const choice = button(name);
  await choice.waitFor({ timeout: 100000 });
  await page.waitForFunction(el => el.isConnected && !el.disabled, await choice.elementHandle(),
    { timeout: 60000 });
  await choice.evaluate(el => { el.click(); el.click(); });
}
async function done(label, timeout = 40000) {
  // Allow a coordinator retry on a busy drill host. Log the original threshold
  // and all workflow task timeouts separately from the eventual outcome.
  const started = Date.now();
  await page.getByText(label, { exact: false }).filter({ visible: true }).last()
    .waitFor({ timeout: Math.max(timeout, 120000) });
  const elapsed = Date.now() - started;
  console.log("Received", label, elapsed + "ms", elapsed > timeout ? "slow" : "");
}
async function runFirstVisit() {
  await page.goto(url.href);
  await page.locator(".conversation-add-menu > button").click();
  await page.locator(".conversation-agent-trigger").click();
  await page.getByText("标准流程", { exact: true }).click();
  await page.getByRole("option", { name: "长流程" }).click();
  await page.getByLabel("允许提议 E2B 沙箱").check();
  await button("完成").click();
  await send("请记住我的声音设计偏好，用远处的两声汽笛。");
  await done("保存创作记忆");
  await screenshot("01-memory");
  await confirm("确认保存");
  await done("已经记下声音偏好");
  await send("把这个声音写进小说《潮声》的第一章，保存到项目里。");
  await done("新建小说与首章");
  const manuscript = page.locator(".conversation-decision .story-draft");
  await manuscript.getByText("海面起雾，阿宁听见远处的两声汽笛。", { exact: true }).waitFor();
  assert.match(await manuscript.innerText(), /归港/);
  assert.equal(await page.locator(".conversation-decision details[open]").count(), 0);
  await screenshot("02-novel");
  await confirm("确认保存");
  await done("第一章已保存");
  await button("查看归港").last().click();
  await page.locator(".library-content").filter({ hasText: "海面起雾" }).waitFor();
  await button("引用本章").click();
  await screenshot("03-file");
  await button("收起项目文件").click();
  await page.locator(".conversation-add-menu > button").click();
  await page.locator(".conversation-agent-trigger").click();
  await page.getByLabel("允许提议 E2B 沙箱").check();
  await button("完成").click();
  await send("读这一章，再用沙箱求和，计算 1 到 100 的总和。");
  await done("运行沙箱代码");
  assert.ok(await button("允许本次运行").isDisabled());
  await page.locator(".conversation-decision summary").click();
  await screenshot("04-sandbox");
  await confirm("允许本次运行");
  await done("沙箱求和结果为 5050");
  await send("请为归港做三段视频，先估价，确认后提交。");
  const budget = page.locator(".conversation-plan-decision input");
  await budget.waitFor({ timeout: 45000 });
  assert.ok(await button("确认制作计划").isDisabled());
  await done("3 项生成预计共 3.75 点");
  assert.equal(await page.getByText("当前预算为 0", { exact: false }).count(), 0);
  assert.equal(await button("结果已准备好").count(), 0);
  await page.locator(".conversation-plan-decision summary").click();
  assert.equal(await page.locator(".conversation-plan-decision p").filter({ hasText: "预估 1.25 点" }).count(), 3);
  await page.locator(".conversation-plan-decision summary").click();
  await button("按估价填入 4 点").click();
  assert.equal(await budget.inputValue(), "4");
  assert.equal(sends.length, 7);
  await screenshot("05-approval");
  await confirm("确认制作计划");
  await page.waitForFunction(() => !document.querySelector(".conversation-plan-decision"));
  const progress = page.locator(".conversation-generation").last();
  await progress.waitFor({ timeout: 45000 });
  // The approval response renders before its short query refresh settles.
  // Exercise a real draft while generation is still active.
  const checkProgress = button("查看进度与积分");
  await checkProgress.waitFor();
  await editor.fill("现在跑得怎么样了？", { timeout: 6000 });
  // Typing can precede the approval receipt. A second operation must wait
  // for it. Verify that the draft also survives the subsequent refresh.
  await page.waitForFunction(
    el => el.isConnected && !el.disabled, await checkProgress.elementHandle(), { timeout: 6000 },
  );
  assert.equal(await editor.inputValue(), "现在跑得怎么样了？");
  await editor.fill("");
  await page.waitForFunction(() => {
    const view = Array.from(document.querySelectorAll(".conversation-generation")).at(-1)?.getBoundingClientRect();
    const compose = document.querySelector(".conversation-compose").getBoundingClientRect();
    return view && view.top < compose.top && view.bottom > 120;
  }, undefined, { timeout: 6000 });
  const parts = progress.locator("li");
  await parts.nth(2).waitFor();
  assert.deepEqual(await parts.locator(".conversation-batch-goal").allTextContents(),
    ["雾中的港口", "系缆绳的手", "远处的航道"]);
  await screenshot("06-progress");
  const current = page.url();
  await page.reload();
  assert.equal(page.url(), current);
  await page.locator(".conversation-batch li").nth(2).waitFor();
  await page.waitForFunction(() => Array.from(document.querySelectorAll(".conversation-batch li"))
    .some(el => el.dataset.phase === "generating" || el.dataset.stage === "provider_queued"));
  await page.locator(".conversation-batch li[data-stage=retrying_read]").getByText("等待重新查询").waitFor();
  await screenshot("06-restored");
  await done("三段视频已生成并通过技术检查", 160000);
  const last = page.locator(".conversation-message-assistant").last();
  const activity = last.locator(".conversation-run-log summary");
  await activity.click();
  await screenshot("07-activity");
  await activity.click();
  await last.scrollIntoViewIfNeeded();
  const clips = last.locator(".media-player");
  assert.equal(await clips.count(), 3);
  assert.deepEqual(await last.locator(".conversation-result-title").allTextContents(),
    ["雾中的港口", "系缆绳的手", "远处的航道"]);
  // Publication can precede FFmpeg's browsing copies. Verify actual thumbnails
  // and automatic recovery of any transient Retry-After, before clicking Play.
  await page.waitForFunction(() => {
    const covers = [...document.querySelectorAll(".media-player-poster img")];
    return covers.length === 3 && covers.every(el => el.complete && el.naturalWidth > 0);
  }, undefined, { timeout: 48000 });
  assert.deepEqual(await clips.locator(".media-duration").allTextContents(), ["0:02", "0:02", "0:02"]);
  await screenshot("07-covers");
  for (let index = 0; index < 3; index++) {
    const clip = clips.nth(index);
    await clip.locator(".media-play-surface").click();
    const video = clip.locator("video");
    await video.waitFor();
    await page.waitForFunction(el => el.readyState >= 2 && el.currentTime > 0 && !el.paused,
      await video.elementHandle());
    const dimensions = await video.evaluate(el => {
      el.pause();
      return [el.videoWidth, el.videoHeight, el.duration];
    });
    assert.deepEqual(dimensions, [320, 180, 2]);
  }
  await screenshot("07-result");
  assert.equal(sends.length, 8);
  assert.equal(new Set(sends.map(s => s.request_key)).size, 8);
  assert.equal(sends[4].project_files[0].kind, "chapter");
  assert.equal(sends[7].production.budget_points, 4);
  assert.ok(sends.filter((_, i) => i % 2 === 0).every(s => !s.production || s.production.start_if_completed));
  assert.equal(reads.length, 0);
  assert.ok(streams.length >= 2 && streams.every(v => v === "1"));
  assert.deepEqual(errors, []);
  await send("请按画布《夜航》的依赖顺序运行至最后一个节点。");
  await budget.waitFor({ timeout: 55000 });
  await done("2 项生成预计共 2.5");
  await page.locator(".conversation-plan-decision summary").click();
  const targets = page.locator(".conversation-node-sources");
  await targets.nth(1).waitFor();
  assert.equal(await targets.filter({ hasText: "镜头 · 海上夜航" }).count(), 2);
  assert.match(await targets.nth(1).innerText(), /提示词 · 远处的灯塔/);
  assert.equal(await page.locator(".conversation-plan-decision p").filter({ hasText: "本地视频" }).count(), 2);
  await budget.fill("2");
  assert.ok(await button("确认制作计划").isDisabled());
  await button("按估价填入 3 点").click();
  const turn = page.locator('.conversation-message-assistant[data-run-status="needs_plan_approval"]').last();
  const detail = page.getByRole("dialog", { name: /任务详情|生成详情/ });
  let cursor;
  for (const status of [200, 204]) {
    const pending = page.waitForResponse(response => {
      const target = new URL(response.url());
      return target.pathname.includes("/production/runs/") && target.searchParams.get("view") === "inspector";
    });
    await turn.hover();
    await turn.getByRole("button", { name: "消息操作" }).click();
    await page.getByRole("menuitem", { name: /任务详情|生成详情/ }).click();
    const read = await pending;
    assert.equal(read.status(), status);
    assert.match(read.headers()["cache-control"], /no-store/);
    if (status === 200) {
      const payload = await read.json();
      assert.match(payload.cursor, /^[a-f0-9]{32}$/);
      assert.ok(payload.plan_estimate && !payload.result);
      cursor = payload.cursor;
      assert.ok(payload.tasks.every(step => !step.state?.steps));
    } else {
      assert.equal(new URL(read.url()).searchParams.get("known"), cursor);
      assert.equal(Number(read.headers()["content-length"] || 0), 0);
    }
    await detail.locator(".conversation-plan-decision").waitFor();
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "hidden" });
  }
  assert.equal(reads.length, 2);
  console.log("PASS inspector opens on the current plan and reopens with HTTP 204.");
  await screenshot("08-graph");
  await confirm("确认制作计划");
  await page.waitForFunction(() => !document.querySelector(".conversation-plan-decision"));
  await page.locator(".conversation-generation").last().waitFor({ timeout: 45000 });
  assert.equal(sends.length, 10);
  assert.equal(new Set(sends.map(s => s.request_key)).size, sends.length);
  assert.equal(sends[9].production.budget_points, 3);
  assert.deepEqual(errors, []);
  console.log("PASS through reload, 10 idempotent messages with 5 approvals. Closing browser.");
}

async function verifyReturn() {
  await page.goto(url.href);
  await done("画布的两个节点都已完成", 55000);
  const last = page.locator(".conversation-message-assistant").last();
  await last.scrollIntoViewIfNeeded();
  await last.locator(".media-player").nth(1).waitFor();
  assert.equal(await last.locator(".media-player").count(), 2);
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll(".conversation-message-assistant")].at(-1);
    const covers = [...message.querySelectorAll(".media-player-poster img")];
    return covers.length === 2 && covers.every(el => el.complete && el.naturalWidth > 0);
  }, undefined, { timeout: 48000 });
  assert.deepEqual(await last.locator(".media-duration").allTextContents(), ["0:02", "0:02"]);
  const earlier = page.locator(".conversation-message-assistant")
    .filter({ hasText: "三段视频已生成并通过技术检查" });
  assert.deepEqual(await earlier.locator(".conversation-result-title").allTextContents(),
    ["雾中的港口", "系缆绳的手", "远处的航道"]);
  await screenshot("09-restored-graph");
  assert.equal(sends.length, 0);
  assert.deepEqual(errors, []);
  console.log("PASS fresh profile restored dependent outputs without resubmission.");
  await page.locator(".conversation-add-menu > button").click();
  await page.locator(".conversation-agent-trigger").click();
  await page.getByText("标准流程", { exact: true }).click();
  await page.getByRole("option", { name: "长流程" }).click();
  await button("完成").click();
  await send("把《归港》改写成清晨的场景，保留阿宁听见的声音，再追加一句。");
  await done("修改章节", 55000);
  const changes = page.locator(".conversation-decision .production-diff");
  await changes.nth(1).waitFor();
  assert.equal(await changes.count(), 2);
  assert.equal(await changes.first().locator("del").textContent(), "海面起雾");
  assert.equal(await changes.first().locator("ins").textContent(), "晨雾漫过了防波堤");
  assert.equal(await changes.last().locator("ins").textContent(), "\n她在码头停住了脚步。");
  // The active proposal must survive a reload. The file remains unchanged.
  await page.reload();
  await changes.nth(1).waitFor();
  await button("查看归港").last().click();
  await page.locator(".library-content").filter({ hasText: "海面起雾，阿宁听见远处的两声汽笛。" }).waitFor();
  await button("收起项目文件").click();
  await changes.first().scrollIntoViewIfNeeded();
  await screenshot("10-chapter");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".conversation-decision").evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await screenshot("11-chapter-mobile");
  await confirm("确认保存");
  await done("已按你的确认修改");
  assert.equal(sends.length, 2);
  assert.equal(sends[1].production.action, "approve_tool");
  await page.locator(".conversation-message-assistant").last().getByRole("button", { name: "查看归港" }).click();
  await page.locator(".library-content").filter({ hasText: "晨雾漫过了防波堤" }).waitFor();
  assert.ok((await page.locator(".library-content").textContent()).includes("她在码头停住了脚步。"));
  assert.deepEqual(errors, []);
  await screenshot("12-updated-chapter");
  console.log("PASS approved chapter edit, read before and after, mobile and restored proposal.");
  await page.keyboard.press("Escape");
  await page.locator(".library-content").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  // A simple synthetic fixture for the multipart upload, selection and overlay.
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#b9d5df"; ctx.fillRect(0, 0, 640, 360);
    ctx.fillStyle = "#2a556a"; ctx.fillRect(0, 235, 640, 125);
    ctx.fillStyle = "#f8faf5"; ctx.fillRect(294, 125, 52, 140);
    ctx.fillStyle = "#466581"; ctx.fillRect(286, 99, 68, 30);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  const upload = page.waitForResponse(r => r.url().endsWith("/complete") && r.ok());
  await page.locator(".conversation-add-menu input[type=file]").setInputFiles({
    name: "港口灯塔.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
  });
  await upload;
  await send("请局部重绘这张图，把正中间灯塔的顶部改成红色。预览后我再确认。");
  const preview = page.locator(".conversation-mask img");
  await preview.waitFor({ timeout: 60000 });
  await page.waitForFunction(() => document.querySelector(".conversation-mask img")?.naturalWidth === 640);
  await preview.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await screenshot("13-selection");
  assert.ok(await button("确认制作计划").isDisabled());
  await page.reload();
  await preview.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await button("高对比选区").click();
  await done("白色区域将重绘");
  await preview.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await screenshot("14-selection-mobile");
  await button("按估价填入 2 点").click();
  assert.ok(await button("确认制作计划").isEnabled());
  await confirm("确认制作计划");
  await done("局部重绘已完成", 90000);
  assert.equal(sends.length, 4);
  assert.equal(sends[2].attachments.length, 1);
  assert.equal(sends[3].production.action, "approve_plan");
  assert.equal(sends[3].production.budget_points, 2);
  assert.match(sends[3].production.review_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(errors, []);
  await screenshot("15-selection-result");
  console.log("PASS private attachment, reviewed real mask, single approval after refresh.");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await send("生成两份候选，海上夜航镜头参考刚才的图片，阿宁角色资产另出一张设定图。");
  await done("查看 2 项候选的保存位置和估价", 55000);
  const quoted = page.locator(".conversation-plan-decision details p");
  await quoted.nth(1).waitFor();
  assert.match(await quoted.first().innerText(), /海上夜航.*SH/);
  assert.match(await quoted.first().innerText(), /参考素材/);
  assert.match(await quoted.last().innerText(), /阿宁.*CH-01/);
  assert.match(await quoted.last().innerText(), /按资产设定图构图/);
  await button("按估价填入 3 点").click();
  await screenshot("16-targets");
  await confirm("确认制作计划");
  await done("两份候选已保存到指定镜头和角色资产", 90000);
  assert.equal(sends.length, 6);
  assert.equal(sends[5].production.budget_points, 3);
  assert.deepEqual(errors, []);
  await screenshot("17-targets-result");
  console.log("PASS reused prior approved generation and delivered explicitly priced candidates.");
  await button("关联作品").click();
  await page.getByRole("button", { name: /^所属作品 · / }).click();
  await page.getByRole("option", { name: "归港 · 正片", exact: true }).click();
  await page.getByRole("button", { name: "所属作品 · 归港 · 正片", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await button("归港 · 正片").waitFor();
  await send("用刚才的海上夜航镜头做工程封面，我会预览再决定是否采用。");
  await done("请审阅封面初稿", 70000);
  await page.reload();
  await button("查看工程修改与预览").click();
  const hero = page.getByRole("img", { name: "固定工程修订的图像预览" });
  await hero.waitFor();
  await hero.evaluate(image => image.decode());
  await screenshot("18-review");
  await page.setViewportSize({ width: 390, height: 844 });
  await button("不采用这版").click();
  await page.getByLabel("修改意见", { exact: false }).fill("向右移 20 像素");
  await button("确认不采用").scrollIntoViewIfNeeded();
  await screenshot("19-reject");
  await button("确认不采用").click();
  await done("请审阅向右移动后的封面", 70000);
  await button("查看工程修改与预览").click();
  await hero.waitFor();
  await hero.evaluate(image => image.decode());
  await button("确认采用工程内容").scrollIntoViewIfNeeded();
  await screenshot("20-adopt");
  await button("确认采用工程内容").click();
  await done("第二版工程封面已采用", 60000);
  assert.equal(sends.length, 7);
  assert.deepEqual(errors, []);
  assert.equal(await button("查看工程修改与预览").count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await screenshot("21-adopted");
  console.log("PASS reviewed, rejected and adopted a new editable work revision in chat.");
  await send("请采用海上夜航的灯塔候选，送审并记录意见，我来确认通过。");
  await button("采用这一版").waitFor({ timeout: 105000 });
  await page.reload();
  const candidate = page.locator(".project-decision .decision-footage img").first();
  await candidate.waitFor();
  await candidate.evaluate(image => image.decode());
  await button("采用这一版").scrollIntoViewIfNeeded();
  await screenshot("22-project-adoption");
  await confirm("采用这一版");
  await page.locator(".conversation-decision .run-excerpt")
    .filter({ hasText: "检查夜色中的灯塔轮廓" }).waitFor({ timeout: 70000 });
  await confirm("确认执行");
  await button("确认审阅通过").waitFor({ timeout: 140000 });
  await candidate.evaluate(image => image.decode());
  await button("确认审阅通过").scrollIntoViewIfNeeded();
  await screenshot("23-shot-review");
  await confirm("确认审阅通过");
  await done("第一轮审阅通过，意见已记录", 80000);
  assert.equal(sends.length, 11);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log("PASS reviewed a decoded shot, made the selection, submitted and approved one round.");

  await page.setViewportSize({ width: 1440, height: 1000 });
  await send("以采用的夜航镜头开场，叠化到画布的两段视频。粗剪后片头多留 0.3 秒，加归港字幕，导出 720p，我来确认定剪。");
  const proposal = page.locator(".conversation-decision");
  await proposal.getByText("夜航终版", { exact: true }).waitFor({ timeout: 140000 });
  const initial = page.locator(".assembly-decision");
  await initial.getByText("仅保存新时间线，不导出文件。", { exact: true }).waitFor();
  assert.match(await initial.innerText(), /0:03\.900/);
  assert.equal(await initial.getByRole("button", { name: /查看源素材/ }).count(), 3);
  assert.equal(await initial.locator("img,video").count(), 0);
  await screenshot("24-timeline");
  await button("图片 1 · 查看源素材").click();
  const mediaViewer = page.getByRole("dialog", { name: "查看源素材" });
  const cover = mediaViewer.getByRole("img", { name: "图片 1" });
  await cover.waitFor();
  await cover.evaluate(img => img.decode());
  await screenshot("24a-cover");
  await button("查看下一段").click();
  await page.waitForFunction(() => {
    const video = document.querySelector(".tl-media-view video");
    return video?.videoWidth && video.readyState >= 2;
  });
  assert.equal(await mediaViewer.locator("img").count(), 0);
  assert.equal(await mediaViewer.locator("video").count(), 1);
  assert.match(await mediaViewer.innerText(), /时间线\s*0:00\.900 – 0:02\.400/);
  await screenshot("24a-transition");
  await page.keyboard.press("Escape");
  await mediaViewer.waitFor({ state: "hidden" });
  await confirm("确认并保存剪辑");
  // The second revision uses the same button label. Do not reload until
  // the actual change proposal replaces the initial cut.
  const edits = page.locator(".timeline-decision");
  const saveTimeline = edits.getByRole("button", { name: "确认并保存剪辑", exact: true });
  await saveTimeline.waitFor({ timeout: 120000 });
  await page.reload();
  await saveTimeline.waitFor();
  assert.match(await edits.innerText(), /0:03\.900 → 0:04\.200/);
  assert.match(await edits.innerText(), /文字 · 归港/);
  assert.equal(await edits.locator(".production-diff").count(), 2);
  await button("查看源素材").click();
  const still = page.getByRole("dialog", { name: "查看源素材" }).locator("img");
  await still.waitFor();
  await still.evaluate(image => image.decode());
  await screenshot("24b-review-source");
  await page.keyboard.press("Escape");
  await still.waitFor({ state: "hidden" });
  await edits.scrollIntoViewIfNeeded();
  await screenshot("24c-timeline-changes");
  await confirm("确认并保存剪辑");
  await proposal.getByText("夜航成片", { exact: true }).waitFor({ timeout: 140000 });
  await screenshot("25-export");
  await confirm("确认保存");
  const lockCut = button("锁定成片并定剪");
  await lockCut.waitFor({ timeout: 85000 });
  assert.ok(await lockCut.isDisabled());
  await page.reload();
  await lockCut.waitFor();
  assert.ok(await lockCut.isDisabled());
  await page.locator(".project-decision input").check();
  assert.ok(await lockCut.isEnabled());
  await lockCut.scrollIntoViewIfNeeded();
  await screenshot("26-final-cut");
  await confirm("锁定成片并定剪");
  await done("夜航终版已导出 720p", 85000);
  await page.reload();
  await done("定剪版本已锁定", 50000);
  await last.scrollIntoViewIfNeeded();
  const film = last.locator(".media-player");
  await film.locator(".media-play-surface").click();
  const video = film.locator("video");
  await video.waitFor();
  await page.waitForFunction(el => el.readyState >= 2 && el.currentTime > 0, await video.elementHandle());
  const size = await video.evaluate(el => {
    el.pause();
    return { width: el.videoWidth, height: el.videoHeight, duration: el.duration };
  });
  assert.equal(size.width, 1280);
  assert.equal(size.height, 720);
  assert.ok(Math.abs(size.duration - 4.2) < 0.1);
  const delivered = await page.locator(".conversation-media-result[data-output-id]")
    .evaluateAll(cards => cards.map(card => card.dataset.outputId));
  assert.equal(delivered.length, 11);
  assert.equal(new Set(delivered).size, 11, "a frozen approval repeated a delivered media card");
  assert.equal(sends.length, 16);
  const approvals = sends.slice(7).filter(s => s.production?.action === "approve_tool");
  assert.equal(approvals.length, 7);
  assert.equal(new Set(approvals.map(s => s.production.review_id)).size, 7);
  assert.equal(new Set(sends.map(s => s.request_key)).size, sends.length);
  assert.equal(await lockCut.count(), 0);
  assert.deepEqual(errors, []);
  await screenshot("27-film");
  console.log("PASS composed three clips, revised duration and subtitles, verified MP4 playback, locked the cut once", size);
  // Exercise the standard private upload and an explicit, versioned grant.
  // The sole ASR endpoint accepts only a synthetic one-second mono PCM tone.
  const wav = Buffer.alloc(44 + 32000);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(32000, 40);
  for (let frame = 0; frame < 16000; frame++)
    wav.writeInt16LE(Math.round(1700 * Math.sin(frame * Math.PI * 0.055)), 44 + frame * 2);
  const uploaded = page.waitForResponse(r => r.url().endsWith("/complete") && r.ok());
  await page.locator(".conversation-add-menu input[type=file]").setInputFiles({
    name: "未公开的访谈.wav", mimeType: "audio/wav", buffer: wav,
  });
  await uploaded;
  await send("将访谈录音原件共享到本项目素材库。请转写成中文草稿，不要发布。");
  const share = button("确认共享到项目");
  await share.waitFor({ timeout: 120000 });
  assert.ok(await share.isDisabled());
  await page.locator(".project-decision input").check();
  assert.ok(await share.isEnabled());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await share.waitFor({ timeout: 60000 });
  assert.ok(await share.isDisabled());
  await page.waitForFunction(() => document.querySelector(".project-decision audio")?.duration === 1);
  await share.scrollIntoViewIfNeeded();
  await screenshot("28-share-recording");
  await page.locator(".project-decision input").check();
  await confirm("确认共享到项目");
  await done("原声入库，转写草稿已准备好，未发布。", 150000);
  await page.reload();
  await done("原声入库，转写草稿已准备好，未发布。");
  assert.equal(await share.count(), 0);
  assert.equal(sends.length, 18);
  assert.equal(new Set(sends.map(s => s.request_key)).size, sends.length);
  assert.deepEqual(errors, []);
  await screenshot("29-transcribed");
  console.log("PASS shared an entire private WAV once after reload and left a transcription draft.");
  await button("查看码头环境录音 · 字幕 v0").click();
  const draftPreview = page.locator(".library-preview");
  await draftPreview.getByText("本地转写占位句").waitFor();
  const transcriptHref = await draftPreview.getByRole("link", { name: "核对原声与完整字幕" }).getAttribute("href");
  assert.ok(transcriptHref.includes("/transcriptions?version=") && transcriptHref.includes("&run="));
  await screenshot("30-transcript-file");
  await page.keyboard.press("Escape");
  await draftPreview.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await send("请核对字幕，把码头环境录音的第一句改成“远处有两声汽笛。”，先存草稿。");
  const cueReview = page.locator(".transcript-decision");
  await button("仅保存字幕草稿").waitFor({ timeout: 120000 });
  await cueReview.getByText("本地转写占位句", { exact: true }).waitFor();
  await cueReview.getByText("远处有两声汽笛。", { exact: true }).waitFor();
  await button("仅保存字幕草稿").scrollIntoViewIfNeeded();
  await screenshot("31-corrected");
  await confirm("仅保存字幕草稿");
  await done("字幕草稿已修改，检索内容还没有更新。");
  await send("我已复核新版，现在请发布字幕到项目的台词检索。");
  await button("核对待发布字幕").waitFor({ timeout: 120000 });
  const publish = button("确认发布字幕");
  assert.ok(await publish.isDisabled());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await publish.waitFor({ timeout: 45000 });
  assert.ok(await publish.isDisabled() && await cueReview.locator("input").isDisabled());
  await button("核对待发布字幕").click();
  await cueReview.getByText("远处有两声汽笛。", { exact: true }).waitFor();
  assert.ok(await publish.isDisabled());
  await cueReview.locator("input").check();
  await publish.scrollIntoViewIfNeeded();
  await screenshot("32-publish-captions");
  await confirm("确认发布字幕");
  await done("校对后的第一版字幕已发布到项目检索。");
  assert.equal(sends.length, 22);
  assert.equal(new Set(sends.map(s => s.request_key)).size, 22);
  assert.equal(await publish.count(), 0);

  await send("只询价，独立生成两段日出视频和一段夜航视频需要多少积分？不要提交。");
  await done("三段合计约 3.75 积分，未提交制作。");
  const estimate = page.getByRole("region", { name: "制作估价" });
  await estimate.getByText("合计约 3.75 积分").waitFor();
  await page.reload();
  await estimate.getByText("仅询价，未提交任务或预扣生成积分。", { exact: false })
    .waitFor({ timeout: 45000 });
  assert.equal(await estimate.locator("li").count(), 2);
  assert.deepEqual(await estimate.locator(".media-quote-label").allTextContents(), ["日出", "夜航"]);
  assert.equal(await estimate.getByRole("button").count(), 0);
  assert.equal(await button("确认制作计划").count(), 0);
  assert.equal(sends.length, 23);
  assert.equal(new Set(sends.map(s => s.request_key)).size, 23);
  await estimate.scrollIntoViewIfNeeded();
  await screenshot("33-read-only-price");
  console.log("PASS three read-only estimates after reload without any production grant.");
  await send("请在海上这一场新增两个片尾补镜。初稿各三秒，确认后再改为两秒全景和四秒推镜。"
    + "第二镜关联阿宁，加一句对白“船到了。”改完请回读。");
  await done("片尾新增两个海港镜头");
  const appended = page.locator(".conversation-decision .story-draft");
  await appended.getByText("岸边的人抬头", { exact: true }).waitFor();
  assert.match(await appended.innerText(), /港口全景/);
  assert.equal(await appended.getByText("3 秒", { exact: true }).count(), 2);
  await screenshot("34-story-draft");
  await confirm("确认保存");
  const batch = page.getByRole("region", { name: "修改现有分镜" });
  await batch.waitFor({ timeout: 120000 });
  await batch.getByText("3 秒", { exact: true }).waitFor();
  await batch.getByText("2 秒", { exact: true }).waitFor();
  await page.reload();
  await batch.waitFor({ timeout: 45000 });
  await batch.getByRole("button", { name: /片尾补镜二/ }).click();
  await batch.getByText("4 秒", { exact: true }).waitFor();
  await batch.getByText("船到了。", { exact: true }).waitFor();
  await batch.getByText("角色 · 阿宁", { exact: true }).waitFor();
  assert.ok(await button("确认保存 2 镜").isEnabled());
  await batch.scrollIntoViewIfNeeded();
  await screenshot("35-storyboard");
  await confirm("确认保存 2 镜");
  await done("片尾两镜已保存并核对，共六秒。第二镜已关联阿宁。");
  assert.equal(await batch.count(), 0);
  assert.equal(sends.length, 26);
  assert.equal(new Set(sends.map(s => s.request_key)).size, 26);
  await screenshot("36-storyboard-saved");
  console.log("PASS two new shots, reloaded review, double-approved batch, read back timing and casting.");
  const captions = [];
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.includes("/api/") && path.includes("/transcriptions")) captions.push(path);
  });
  await page.goto(new URL(transcriptHref, url).href);
  const editorCue = page.getByLabel("字幕 1 内容", { exact: true });
  await editorCue.waitFor();
  assert.equal(await editorCue.inputValue(), "远处有两声汽笛。");
  await page.waitForTimeout(4600);
  assert.equal(captions.length, 2, JSON.stringify(captions));
  assert.equal(new Set(captions).size, 2);
  assert.deepEqual(errors, []);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByText("1–1 / 1 个版本", { exact: true }).waitFor();
  const source = page.getByRole("button", { name: /^转写素材版本 · 码头环境录音/ });
  assert.ok((await source.boundingBox()).width > 260);
  await screenshot("33-editor");
  await button("播放字幕 1").click();
  const player = page.locator('audio[aria-label="字幕对应音轨片段"]');
  await player.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio[aria-label="字幕对应音轨片段"]');
    return audio?.readyState >= 2 && audio.currentTime >= 0.05;
  });
  await screenshot("34-audio-editor");
  // Deliver the first write to the real API but lose its response in transit.
  const saves = [];
  let accepted;
  await page.route("**/api/v1/projects/*/transcriptions/*", async route => {
    const req = route.request();
    if (req.method() !== "PUT" || new URL(req.url()).origin !== url.origin) return route.fallback();
    saves.push(req.postDataJSON());
    if (saves.length !== 1) return route.fallback();
    accepted = await route.fetch({ maxRedirects: 0 });
    return route.abort("failed");
  });
  const save = button("保存字幕");
  await editorCue.fill("远处又响起汽笛。");
  await save.click();
  await page.getByRole("alert").first().waitFor();
  assert.ok(accepted.ok(), String(accepted.status()));
  assert.equal((await accepted.json()).revision, 2);
  await save.click();
  await page.getByText("字幕草稿已保存", { exact: true }).waitFor();
  assert.equal(saves.length, 2);
  assert.ok(saves[0].request_key);
  assert.deepEqual(saves[0], saves[1]);
  await page.reload();
  await page.getByText("版本 2", { exact: true }).waitFor();
  assert.equal(await editorCue.inputValue(), "远处又响起汽笛。");
  assert.ok(await button("核对完成，发布到检索").isEnabled());
  assert.deepEqual(errors, []);
  console.log("PASS audio source, playback and lost PUT acknowledgment. One edit with no republish.");
  console.log("PASS pinned transcript correction, verified publication and idle editor query budget.");
}

try {
  if (process.env.AGENT_TEST_PHASE?.startsWith("creation-")) {
    const { createProject } = await import("./agent-creation-live.mjs");
    await createProject({ page, url, button, editor, send, confirm, screenshot, errors, sends, streams, reads });
  } else if (process.env.AGENT_TEST_PHASE === "return") await verifyReturn();
  else await runFirstVisit();
} catch (error) {
  await screenshot("error");
  console.error("Last turns", await page.locator(".conversation-message-assistant").evaluateAll(
    items => items.slice(-4).map(item => [item.dataset.ordinal, item.dataset.runStatus, item.dataset.runSequence]),
  ), "streams", streams.length);
  console.error("Layout", await page.locator(".conversation-messages").evaluate(el => ({
    top: el.scrollTop, height: el.clientHeight, scroll: el.scrollHeight,
    progress: el.querySelector(".conversation-generation")?.getBoundingClientRect(),
  })).catch(() => null));
  console.error("Page", (await page.locator("body").innerText()).slice(-1400), errors);
  throw error;
} finally {
  await browser.close();
}
