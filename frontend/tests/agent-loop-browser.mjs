// Real chat UI with deterministic project data. No remote requests or provider calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { storyDrafts } from "./story-draft-fixture.mjs";
import { shotReview } from "./shot-decision-fixture.mjs";
import { assemblyReview, timelineReview } from "./timeline-decision-fixture.mjs";
import { assistantDefaults, signedInUser, startChatFixture } from "./chat-fixture.mjs";

const { browser, out, url, close } = await startChatFixture("../test-results/agent-chat/browser");
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(7000);
const errors = [], sends = [], reads = [], notes = [], changes = [];
page.on("pageerror", e => errors.push(e.message));
const updated_at = "2026-12-12T08:30:00.000112Z";
const script = { id: "script", name: "潮声 · 第一场", updated_at, code: "S-01" };
const scene = { id: "scene", name: "外景 · 港口 · 黄昏", updated_at, ordinal: 1 };
const chapter = { id: "chapter", name: "第一章 归港", updated_at, ordinal: 1 };
const production = {
  run_id: "run", status: "succeeded", is_current: true, revision: 7, engine: "mock",
  event_sequence: 22, profile: "extended", use_memory: true, allow_sandbox: true,
  activity: { count: 3, recent: ["project.read", "story.create_script", "story.append_shots"]
    .map((tool, i) => ({ id: "a" + i, tool, outcome: i === 0 ? "succeeded" : "review_required" })) },
  saved_resources: [{ ...script, kind: "script" }, { ...scene, kind: "scene" }],
  limits: { budget_points: 0, actions: 5, max_total_actions: 1500 },
};
const first = {
  id: "user", role: "user", ordinal: 1, content: "想把归港这段改成一场戏。先写剧本，保留远处的汽笛声。",
  context: { project_files: [{ ...chapter, kind: "chapter", expected_updated_at: updated_at }] },
  created_at: updated_at, status: "completed", progress: [],
};
const reply = {
  id: "answer", role: "assistant", ordinal: 2, content: "第一场已经写进剧本《潮声》。\n\n我把视线留在码头上，让声音先到。远处传来两声汽笛，阿宁停下系缆绳的手，转头望向雾里的航道。",
  context: { production }, status: "completed", task_id: "run", execution_kind: "production",
  updated_at: "2026-12-13T08:36:00Z",
  created_at: updated_at, progress: [{ id: "task", tool: "writer", message: "改编第一章", status: "succeeded" }],
};
const conversation = {
  id: "chat", title: "潮声 · 归港", work_id: null, archived: false,
  updated_at, has_older: false, messages: [first, reply],
};
const sandbox = {
  task_id: "tool", review_id: "approval-1", tool: "sandbox.run",
  arguments: { summary: "整理镜头节奏表", code: "durations = [3, 4, 5]\nwith open('result.txt', 'w') as f:\n    f.write(str(sum(durations)))" },
  sandbox: { template: "code-interpreter-v1", timeout_seconds: 180, internet_access: false,
    code_sha256: "a".repeat(64), output: "text", inputs: [] },
};
const action = (text, root = page) => root.getByRole("button", { name: text, exact: true });
const composer = page.getByRole("textbox", { name: "对话消息" });
const save = async name => {
  await page.screenshot({ path: resolve(out, name + ".png"), animations: "disabled", fullPage: true });
  const overflow = await page.evaluate(() => [...document.querySelectorAll("body,.conversation-main,.conversation-library,.conversation-decision,.conversation-compose,.conversation-compose-tools,.conversation-message")]
    .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 2).map(node => [node.className, node.scrollWidth - node.clientWidth]));
  assert.deepEqual(overflow, [], name + " horizontal overflow " + JSON.stringify(overflow));
};
const load = async () => {
  await page.goto(url);
  await page.locator(".conversation-message-assistant").last().waitFor({ timeout: 30_000 });
};
// With metadata-only preload a browser is allowed to defer the first
// frame until playback. Exercise the player before checking the gate.
const checkFrame = async selector => {
  const video = page.locator(selector);
  await video.waitFor({ state: "visible" });
  await video.evaluate(async el => {
    el.muted = true;
    await el.play();
    el.pause();
  });
  await page.waitForFunction(s => {
    const v = document.querySelector(s);
    return v?.videoWidth && v.videoHeight && v.readyState >= 2;
  }, selector, { timeout: 30_000 });
};
const controls = [];
const cap = {
  id: "capped", goal: "整理镜头节奏", engine: "mock", status: "paused", event_sequence: 80, revision: 9,
  error: { code: "TOTAL_ACTION_LIMIT", message: "制作任务已达到累计执行上限，成果已保留" },
  policy: {
    max_total_actions: 1500, max_active_seconds: 604801, max_actions: 120, max_model_tokens: 15000000,
    max_tasks: 192, max_parallel: 4, max_output_storage_bytes: 8326331, max_media_transfer_bytes: 12884901888,
    max_preview_jobs: 20, budget_points: 160,
  },
  execution: { actions: 1500, active_ms: 90002324, peak_attempts: 108, preview_jobs: 11, tasks: 62 },
  tasks: [{ id: "todo", goal: "整理镜头节奏", role: "worker", status: "queued" }],
};
let refuse = false, mask = null, previews = 0;
await page.route("**/api/v1/**", async route => {
  const address = new URL(route.request().url());
  const path = address.pathname.replace("/api/v1/projects/fixture", "");
  const ok = json => route.fulfill({ json });
  const post = route.request().method() === "POST";
  if (path === "/blobs/" + "b".repeat(64)) {
    return route.fulfill({ contentType: "image/jpeg", body: Buffer.from(mask.image, "base64") });
  }
  if (path === "/blobs/" + "c".repeat(64)) {
    return route.fulfill({ contentType: "video/mp4", body: await readFile(resolve("public/media/home-reference-updream.mp4")) });
  }
  if (path === "/api/v1/me") return ok(signedInUser);
  if (path === "/assistant-settings") return ok(assistantDefaults);
  if (path === "/providers") return ok([{ provider_name: "writer", kind: "llm", enabled: true, config: { is_default: true, model: "writer", label: "创作模型" } }]);
  if (path === "/works") return ok([]);
  if (path === "/workbench/references" || path === "/attachments") return ok({ items: [], has_more: false });
  if (path === "/conversations") return ok([conversation]);
  if (path === "/conversations/chat/messages" && post) {
    sends.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: 503, json: { error: { code: "PROVIDER_ERROR", message: "回执暂未送达" } } });
    return ok(conversation);
  }
  if (path.startsWith("/conversations/chat")) return ok(conversation);
  if (path === "/production/runs/review/mask-preview") {
    assert.equal(address.searchParams.get("preview_key"), "f".repeat(64));
    if (!previews++) return route.fulfill({ status: 503, json: { error: { message: "unavailable" } } });
    return ok(mask);
  }
  if (path === "/production/runs/capped/control") {
    const request = route.request().postDataJSON();
    controls.push(request);
    if (request.action === "update_limits") {
      cap.policy = { ...cap.policy, ...request.limits };
      if (cap.policy.max_total_actions > 1500) cap.error = {};
    } else if (request.action === "resume") cap.status = "running";
    cap.revision++;
    cap.event_sequence++;
    return ok(cap);
  }
  if (path === "/production/runs/capped") return ok(cap);
  if (path === "/production/runs/review") {
    const proposal = conversation.messages.at(-1).context.production;
    return ok({ id: "review", goal: "检查选区", policy: proposal.limits, tasks: [], ...proposal });
  }
  if (path.startsWith("/production/runs/")) {
    reads.push(path);
    return ok({ id: "run", goal: "改编第一章", engine: "mock", status: "succeeded", revision: 7, event_sequence: 22, policy: {}, tasks: [] });
  }
  if (path === "/production/runtime") return ok({ orchestrator: "temporal", temporal_seen_at: new Date().toISOString(),
    sandbox: { available: true, remaining: 4 }, memory: { available: true } });
  if (path === "/production/resources") {
    const kind = address.searchParams.get("kind");
    if (kind === "scene") assert.equal(address.searchParams.get("parent_id"), "script");
    return ok({ kind, items: [kind === "scene" ? scene : script], next_after: null });
  }
  if (path.startsWith("/production/resources/")) {
    const entry = path.endsWith("/script") ? script : scene;
    return ok({ item: { ...entry, content: entry === scene ? "两声汽笛。阿宁回头望向航道。" : "港口，海面笼着一层薄雾。阿宁在码头边打了个绳结。", next_offset: null } });
  }
  if (path === "/production/memories") {
    if (!post) return ok(notes);
    const body = route.request().postDataJSON();
    changes.push(body);
    notes.length = 0;
    if (body.action === "save") notes.push({ id: "note", ...body, revision: (body.expected_revision || 0) + 1 });
    return ok({ id: "note" });
  }
  errors.push(path);
  return route.fulfill({ status: 404 });
});
try {
  await load();
  const createdStamp = page.locator("#conversation-message-answer .conversation-message-label time");
  assert.equal(await createdStamp.getAttribute("datetime"), reply.updated_at);
  assert.match(await createdStamp.innerText(), /最近更新/);
  assert.match(await createdStamp.getAttribute("title"), /创建.*最近更新/);
  await page.locator(".conversation-run-log summary").click();
  await action("查看潮声 · 第一场").click();
  await page.getByText("港口，海面", { exact: false }).waitFor();
  await save("script");
  await action("浏览场次").click();
  await page.locator(".library-file-list button").click();
  await action("引用到对话").click();
  await page.locator(".conversation-compose .conversation-file-chips").waitFor();
  await action("创作记忆").click();
  await action("添加记忆").click();
  await page.getByLabel("记忆标题").fill("归港的声音");
  await page.getByLabel("记忆内容").fill("出场先闻其声，用低沉的远处汽笛，不用背景音乐。");
  await page.getByLabel("优先使用").check();
  await save("memory");
  await action("保存记忆").click();
  await page.locator(".memory-note").click();
  await page.getByLabel("记忆内容").fill("保留远处的两声汽笛。");
  await action("保存记忆").click();
  await page.locator(".memory-note").click();
  await action("忘记").click();
  assert.equal(changes.length, 2);
  await action("忘记").click();
  await page.getByText("已忘记", { exact: true }).waitFor();
  assert.deepEqual(changes.map(x => [x.action, x.expected_revision]), [["save", undefined], ["save", 1], ["forget", 2]]);
  assert.equal(new Set(changes.map(x => x.request_key)).size, 3);
  await action("收起项目文件").click();
  await page.locator(".conversation-add-menu > button").click();
  await page.locator(".conversation-agent-trigger").click();
  await page.getByText("标准流程", { exact: true }).click();
  await page.getByRole("option", { name: "长流程" }).click();
  await page.getByLabel("使用创作记忆").uncheck();
  await page.getByLabel("允许提议 E2B 沙箱").check();
  await save("settings");
  await action("完成").click();
  await composer.fill("继续整理镜头节奏。");
  await composer.press("Enter");
  await page.waitForFunction(() => document.querySelector(".conversation-compose textarea")?.value === "");
  assert.deepEqual(sends[0].assistant_revision, [0, 0]);
  assert.deepEqual(sends[0].agent_options, { ...assistantDefaults.effective, profile: "extended", use_memory: false, allow_sandbox: true });
  assert.deepEqual(sends[0].project_files, [{ kind: "scene", id: "scene", expected_updated_at: updated_at }]);
  const pending = { ...production, run_id: "review", status: "needs_attention", reviews: [sandbox], saved_resources: [],
    skills: [{ id: "timing", name: "镜头节奏", revision: 3 }], scope: [], model_provider: "writer",
    activity: { count: 1, recent: [{ id: "b", tool: "sandbox.run", outcome: "review_required" }] } };
  conversation.messages.push({ ...first, ordinal: 3, id: "next", content: sends[0].content, context: { project_files: [{ ...scene, kind: "scene" }] } },
    { ...reply, ordinal: 4, id: "pending", task_id: "review", content: "我会把三个镜头的时长相加，生成一份文本节奏表。", status: "needs_review",
      context: { production: pending }, progress: [{ id: "tool", status: "waiting_review", message: "整理镜头节奏", tool: "sandbox.run" }] });
  await load();
  const pendingStamp = page.locator("#conversation-message-pending .conversation-message-label time");
  assert.equal(await pendingStamp.getAttribute("datetime"), reply.created_at);
  assert.doesNotMatch(await pendingStamp.innerText(), /最近更新/);
  await page.locator(".conversation-compose .conversation-attachment").filter({ hasText: "镜头节奏" }).waitFor();
  assert.equal(await page.locator(".composer-model-trigger").isDisabled(), true);
  assert.equal(await page.locator(".conversation-compose .conversation-attachment button").count(), 0);
  await composer.fill("保留尚未发送的补充说明");
  const confirm = action("允许本次运行");
  assert.ok(await confirm.isDisabled());
  await page.locator(".conversation-decision summary").click();
  await save("sandbox");
  refuse = true;
  await confirm.evaluate(el => { el.click(); el.click(); });
  await page.getByText("回执暂未送达", { exact: false }).waitFor();
  assert.equal(sends.length, 2);
  refuse = false;
  await confirm.click();
  await page.waitForFunction(() => !document.querySelector(".conversation-decision footer button")?.disabled);
  assert.equal(sends.length, 3);
  assert.deepEqual(sends[1], sends[2]);
  assert.deepEqual(sends[1].production, { run_id: "review", expected_revision: 7, action: "approve_tool", task_ids: ["tool"], review_id: "approval-1" });
  assert.equal(await composer.inputValue(), "保留尚未发送的补充说明");
  assert.equal(reads.length, 0);
  await page.evaluate(() => document.documentElement.className = "dark");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await save("mobile-" + width);
    await action("项目文件").click();
    await page.locator(".library-folder-index").waitFor();
    await save("files-" + width);
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await composer.fill("");
  await composer.press("@");
  await page.locator(".library-folder-index").waitFor();
  await action("收起项目文件").click();
  await composer.fill("改成每段 3 秒，再请我确认。");
  await composer.press("Enter");
  await page.waitForFunction(() => document.querySelector(".conversation-compose textarea")?.value === "");
  assert.deepEqual(sends[3].production, { run_id: "review", expected_revision: 7, expected_event_sequence: 22, action: "interact" });
  assert.equal(sends[3].model_provider, null);
  assert.deepEqual(sends[3].scope, []);
  assert.deepEqual(sends[3].skills, []);
  const current = conversation.messages.at(-1);
  const request = { task_id: "tool", review_id: "approval-2", tool: "object.propose_edit",
    arguments: { summary: "修改场次名", target_type: "scene", target_id: "scene" },
    edit: { before: { fields: { title: "港口" } }, after: { fields: { title: "归港" } }, expected: "a1" } };
  const proposal = async (review, outline = null) => {
    current.content = review.arguments.summary;
    current.context.production = { ...pending, reviews: [review], revision: 8, outline,
      activity: { count: 1, recent: [{ id: "a", tool: review.tool, outcome: "review_required" }] } };
    current.progress[0].tool = review.tool;
    current.progress[0].message = review.arguments.summary;
    await load();
    await page.locator(".conversation-decision").waitFor();
  };
  await proposal(request);
  assert.equal(await page.locator(".production-diff del").innerText(), "港口");
  assert.equal(await page.locator(".production-diff ins").innerText(), "归港");
  await save("object-change");
  await action("拒绝").click();
  await page.waitForFunction(() => !document.querySelector(".conversation-decision footer button")?.disabled);
  assert.deepEqual(sends[4].production, { run_id: "review", expected_revision: 8, action: "reject_tool", task_ids: ["tool"], review_id: "approval-2" });
  const canvasUpdate = {
    ...request, review_id: "approval-3", edit: null, tool: "project.update_canvas",
    arguments: { summary: "调整画布上的提示词，保留生成参数。", canvas_id: "canvas", revision: 2, nodes: { change: [] } },
    proposal: { fingerprint: "a2", starts_jobs: false, parent: { name: "归港" }, change_count: 14, differences: [] },
  };
  await proposal(canvasUpdate);
  assert.ok(await action("确认保存").isDisabled(), "preview missing");
  canvasUpdate.proposal.differences = Array.from({ length: 12 }, (_, i) => ({
    field: "node", subject: "灯塔 " + (i + 1), before: "海上夜航", after: "黎明" + "海".repeat(100),
  }));
  await page.evaluate(() => localStorage.setItem("inspiration_lang", "en"));
  await page.setViewportSize({ width: 320, height: 800 });
  await proposal(canvasUpdate);
  assert.equal(await page.locator(".production-diff").count(), 6);
  await page.getByText("Showing 6 of 14 changes", { exact: false }).waitFor();
  await page.locator(".conversation-decision .production-text-button").click();
  assert.equal(await page.locator(".production-diff").count(), 12);
  await page.getByText("Running it requires separate approval.", { exact: false }).waitFor();
  await save("edit-english-small");
  await page.evaluate(() => localStorage.setItem("inspiration_lang", "zh"));
  await page.setViewportSize({ width: 1280, height: 860 });
  mask = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext("2d");
    function paint(background, foreground, format) {
      ctx.fillStyle = background; ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = foreground; ctx.fillRect(170, 80, 120, 250);
      return canvas.toDataURL(format).split(",")[1];
    }
    return { image: paint("#536778", "#edb948", "image/jpeg"),
      selection: paint("#000", "#fff", "image/png"), review_id: "preview-id" };
  });
  current.context.production = {
    ...pending, revision: 9, status: "needs_plan_approval", reviews: [],
    plan: { summary: "重绘", tasks: [{ key: "masked", goal: "更改灯塔颜色", tool: "media.generate",
      arguments: { provider: "local", prompt: "将左侧灯塔改为红色，保留周围海面。" } }] },
    plan_estimate: { status: "estimated", points: "1.25", minimum_budget: 2, existing_points: "0", count: 1,
      items: [{ key: "masked", points: "1.25", inpaint: { title: "左侧灯塔", size: [640, 360], target_type: "shot", preview_key: "f".repeat(64) } }] },
  };
  current.content = "核对重绘区域和价格。";
  current.progress[0].status = "waiting_plan";
  await load();
  await action("重新加载").waitFor();
  await action("按估价填入 2 点").click();
  assert.ok(await action("确认制作计划").isDisabled(), "missing preview");
  await action("重新加载").click();
  await page.locator(".conversation-mask img").waitFor();
  await action("高对比选区").click();
  await page.getByText("白色区域将重绘。").waitFor();
  await page.locator(".conversation-run-log summary").last().click();
  await action("查看完整任务").click();
  const inspector = page.getByRole("dialog", { name: "任务详情" });
  await inspector.locator(".conversation-mask img").waitFor();
  await action("按估价填入 2 点", inspector).click();
  await page.waitForFunction(() => document.querySelector("[role=dialog] .conversation-plan-decision button:last-of-type:not(:disabled)"));
  assert.ok(await action("确认制作计划", inspector).isEnabled());
  assert.equal(previews, 2, "share the preview with the inspector");
  await page.keyboard.press("Escape");
  await inspector.waitFor({ state: "hidden" });
  await action("确认制作计划").evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => !document.querySelector(".conversation-plan-decision button:last-of-type")?.disabled);
  assert.equal(sends.length, 6);
  assert.deepEqual(sends.at(-1).production, { run_id: "review", expected_revision: 9, action: "approve_plan", budget_points: 2, review_id: "preview-id" });

  current.context.production = {
    ...pending, revision: 10, status: "needs_plan_approval", reviews: [],
    plan: { summary: "更新后的报价", tasks: [{ key: "clip1", goal: "海面远景", tool: "media.generate",
      arguments: { provider: "local", prompt: "让晚归的渡轮缓缓驶入镜头。" } }] },
    plan_estimate: {
      status: "estimated", points: "4.50", minimum_budget: 5, existing_points: "0", count: 1,
      changes: ["price", "model", "inputs"], previous_points: "1.25",
      items: [{ key: "clip1", points: "4.50" }],
    },
  };
  current.content = "制作条件有变化，尚未提交。";
  await page.setViewportSize({ width: 390, height: 844 });
  await load();
  const notice = page.locator(".plan-quote-notice");
  await notice.waitFor();
  assert.match(await notice.innerText(), /1\.25.*4\.50/);
  assert.match(await notice.innerText(), /模型/);
  assert.match(await notice.innerText(), /输入/);
  assert.ok(await action("按新报价确认制作").isDisabled());
  await action("按估价填入 5 点").click();
  assert.ok(await action("按新报价确认制作").isEnabled());
  assert.equal(sends.length, 6);
  await save("updated-quote-mobile");
  await page.setViewportSize({ width: 1280, height: 860 });

  const shot = { kind: "shot", id: randomUUID(), name: "灯塔全景", code: "SH-006" };
  const fingerprint = "a".repeat(64);
  const candidate = { media_type: "video", generation_id: randomUUID(), blob_hash: "c".repeat(64) };
  const adopt = {
    task_id: "tool", review_id: randomUUID(), tool: "project.adopt_media",
    arguments: { summary: "将这条视频用作灯塔全景，已有剪辑保持不变。", target: shot, generation_id: candidate.generation_id },
    proposal: { fingerprint, parent: shot, candidate, previous_id: null, previous: { media_type: "image", blob_hash: "b".repeat(64) } },
  };
  current.progress[0].status = "waiting_review";
  await proposal({ ...adopt, proposal: { ...adopt.proposal, candidate: null } });
  await page.getByRole("alert").filter({ hasText: "预览不完整" }).waitFor();
  assert.equal(await action("采用这一版").count(), 0);
  assert.ok(await action("放弃这次提议").isEnabled());
  await proposal(adopt);
  await checkFrame(".decision-footage video");
  await page.waitForFunction(() => !!document.querySelector(".decision-footage video")?.videoWidth &&
    !!document.querySelector(".decision-footage img")?.naturalWidth);
  await page.waitForFunction(() => document.querySelector(".decision-footage video")?.readyState >= 2 &&
    document.querySelector(".project-decision footer button:enabled"));
  assert.ok(await action("采用这一版").isEnabled());
  await save("decision-adopt");
  const round = { kind: "review", name: "shot", status: "pending", id: randomUUID(),
    generation_id: candidate.generation_id, target_id: shot.id, round_no: 2 };
  const feedback = { decision: "request_changes", note: "入点提前半秒，保留汽笛声。" };
  const decide = {
    task_id: "tool", review_id: randomUUID(), tool: "project.decide_review",
    arguments: { ...feedback, summary: "提交本轮的退改意见。", review_id: round.id, expected_round_no: 2 },
    proposal: { fingerprint, ...feedback, parent: shot, candidate, current_selection: false, review: round,
      annotation_count: 4, annotations: [{ text: "汽笛声被切断了", timecode_ms: 3510 }] },
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await proposal(decide);
  await page.getByText("这次意见只针对原来送审的版本。", { exact: false }).waitFor();
  await page.waitForFunction(() => !document.querySelector(".project-decision footer button")?.disabled);
  await save("decision-feedback-mobile");
  await action("提交退改意见").evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => !document.querySelector(".project-decision footer button")?.disabled);
  assert.equal(sends.length, 7);
  assert.equal(sends.at(-1).production.review_id, decide.review_id);
  const cut = { kind: "cut", name: "潮声 · 黄昏", code: "C-003", id: randomUUID() };
  const line = { kind: "timeline", name: "潮声", revision: 7, id: randomUUID() };
  await proposal({
    task_id: "tool", review_id: randomUUID(), tool: "project.finalize_cut",
    arguments: { summary: "锁定当前成片。", cut_id: cut.id, expected_timeline_revision: 7 },
    proposal: { fingerprint, parent: cut, timeline: line, cut_kind: "fine", shots: 4,
      locks_baseline: true, content_digest: "d".repeat(64), duration_ms: 9700, missing_media: 1,
      tracks: { items: 5, visuals: 1, audio: 1, subtitles: 3 } },
  });
  assert.ok(await action("锁定成片并定剪").isDisabled());
  await page.getByText("有 1 个片段还没有可用画面", { exact: false }).waitFor();
  assert.ok((await page.locator(".project-decision a").getAttribute("href")).endsWith("?timeline=" + line.id));
  await page.locator(".project-decision input").check();
  assert.ok(await action("锁定成片并定剪").isEnabled());
  await save("decision-cut-mobile");

  const newLine = assemblyReview();
  const stages = { completed: 1, tools: ["media.plan", "project.create_timeline", "media.export_timeline"] };
  const assembly = page.locator(".assembly-decision");
  await proposal({ ...newLine, proposal: { ...newLine.proposal, duration_ms: 1000 } }, stages);
  await assembly.getByRole("alert").waitFor();
  assert.equal(await action("保存并导出 MP4").count(), 0);
  assert.ok(await action("放弃这次提议").isEnabled());
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 844 });
    await proposal(newLine, stages);
    assert.ok(await action("保存并导出 MP4").isEnabled());
    assert.match(await assembly.innerText(), /0:06[.]000/);
    assert.match(await assembly.innerText(), /MP4 · 9:16 · 720p/);
    assert.equal(await assembly.locator("video").count(), 0);
    assert.equal(await assembly.locator("li").count(), 2);
    assert.match(await assembly.locator("li").last().innerText(), /时间线\s*0:02 – 0:06/);
    const spans = await assembly.locator(".assembly-interval").evaluateAll(tracks =>
      tracks.map(track => {
        const box = track.getBoundingClientRect(), span = track.firstElementChild.getBoundingClientRect();
        return [Math.round((span.left - box.left) / box.width * 100), Math.round(span.width / box.width * 100)];
      }));
    assert.deepEqual(spans, [[0, 33], [33, 67]]);
    assert.ok(await assembly.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    // The fixture reloads the same conversation, which retains the prior
    // reading position. Bring the new review into view as a reader would.
    await assembly.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.waitForFunction(() => {
      const log = document.querySelector(".conversation-message-assistant")?.closest('[role="log"]');
      const footer = document.querySelector(".assembly-decision footer")?.getBoundingClientRect();
      return footer && (!log || footer.bottom <= log.getBoundingClientRect().bottom + 2);
    });
    await save("assembly-" + width);
  }
  await action("原片 2 · 查看源素材").click();
  await page.waitForFunction(() => !!document.querySelector(".tl-media-view video")?.videoWidth);
  const clipView = page.getByRole("dialog", { name: "查看源素材" });
  assert.equal(await clipView.locator("video").count(), 1);
  assert.ok(await action("查看下一段", clipView).isDisabled());
  assert.match(await clipView.innerText(), /这里播放原片，导出时会静音/);
  await action("查看上一段", clipView).click();
  await clipView.getByLabel("原片 1", { exact: true }).waitFor();
  assert.ok(await action("查看上一段", clipView).isDisabled());
  assert.match(await clipView.innerText(), /时间线\s*0:00 – 0:02/);
  await action("查看下一段", clipView).click();
  await clipView.getByLabel("原片 2", { exact: true }).waitFor();
  await checkFrame(".tl-media-view video");
  assert.match(await clipView.locator("figcaption").innerText(), /原片 2 · 0:00 – 0:04/);
  assert.equal(await page.locator(".tl-media-view video").count(), 1);
  await page.setViewportSize({ width: 320, height: 720 });
  assert.ok(await clipView.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await save("assembly-pager-320");
  await page.keyboard.press("Escape");
  await clipView.waitFor({ state: "hidden" });
  newLine.proposal.assembly.render = null;
  await page.setViewportSize({ width: 390, height: 844 });
  await proposal(newLine);
  assert.ok(await action("确认并保存剪辑").isEnabled());
  assert.equal(await action("保存并导出 MP4").count(), 0);
  assert.equal(sends.length, 7);

  const editTimeline = timelineReview();
  await proposal({ ...editTimeline, proposal: { ...editTimeline.proposal, changes: [] } });
  await page.getByRole("alert").filter({ hasText: "预览不完整" }).waitFor();
  assert.equal(await action("确认并保存剪辑").count(), 0);
  assert.ok(await action("放弃这次提议").isEnabled());
  await proposal(editTimeline);
  const timeline = page.locator(".timeline-decision");
  assert.equal(await timeline.locator(".production-diff").count(), 4);
  assert.match(await timeline.innerText(), /0:09\.100 → 0:09\.700/);
  assert.match(await timeline.innerText(), /音量 · -6 dB/);
  assert.match(await timeline.innerText(), /潮声、归港预告/);
  assert.equal(await timeline.locator("video, img, audio").count(), 0);
  assert.ok(await action("确认并保存剪辑").isEnabled());
  await save("timeline-mobile");
  await page.setViewportSize({ width: 1280, height: 860 });
  await load();
  await save("timeline-desktop");
  await action("查看源素材", timeline).last().click();
  const sourceDialog = page.getByRole("dialog", { name: "查看源素材" });
  await sourceDialog.waitFor();
  await page.waitForFunction(() => !!document.querySelector(".tl-media-view video")?.videoWidth);
  assert.equal(await sourceDialog.locator("video, img, audio").count(), 1);
  const sourceVideo = sourceDialog.locator("video");
  await sourceVideo.evaluate(v => { v.muted = true; return v.play(); });
  await page.waitForFunction(() => document.querySelector(".tl-media-view video")?.currentTime > 0.65);
  await sourceVideo.evaluate(v => v.pause());
  await save("timeline-source");
  await page.keyboard.press("Escape");
  await sourceDialog.waitFor({ state: "hidden" });
  await action("确认并保存剪辑").evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => !!document.querySelector(".timeline-decision footer button:enabled"));
  assert.equal(sends.length, 8);
  assert.deepEqual(sends.at(-1).production, { action: "approve_tool", task_ids: ["tool"], review_id: editTimeline.review_id,
    run_id: "review", expected_revision: 8 });

  const editShots = shotReview();
  const incomplete = structuredClone(editShots);
  incomplete.proposal.changes[1].references.length = 0;
  await proposal(incomplete);
  await page.getByRole("alert").filter({ hasText: "预览不完整" }).waitFor();
  assert.equal(await action("确认保存 3 镜").count(), 0);
  assert.ok(await action("放弃这次提议").isEnabled());
  await proposal(shotReview(24));
  const batch = page.locator(".shot-decision");
  await action("确认保存 24 镜").waitFor();
  assert.ok(await action("上一个待审镜头").isDisabled());
  await action("下一个待审镜头").click();
  await batch.getByText("2.5 秒", { exact: true }).waitFor();
  assert.equal(await batch.getByRole("list", { name: "实际改动的镜头" }).count(), 0);
  await proposal(editShots);
  await action("确认保存 3 镜").waitFor();
  assert.match(await batch.innerText(), /阿宁/);
  await action("查看全部 12 处改动").waitFor();
  assert.match(await batch.innerText(), /固定版本 v3/);
  assert.equal(await batch.locator(".production-diff").count(), 4);
  assert.equal(await action("下一个待审镜头").count(), 0);
  const scope = batch.getByRole("list", { name: "实际改动的镜头" });
  assert.equal(await scope.getByRole("button").count(), 3);
  await scope.getByRole("button", { name: /汽笛声里的告别/ }).click();
  await batch.getByText("3 秒", { exact: true }).waitFor();
  await scope.getByRole("button", { name: /灯塔初亮/ }).click();
  assert.ok(!(await batch.innerText()).includes(editShots.arguments.summary));
  await save("shots-desktop");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    await load();
    await scope.getByRole("button", { name: /雾中的码头/ }).click();
    await batch.getByText("2.5 秒", { exact: true }).waitFor();
    assert.match(await batch.innerText(), /雾中的码头/);
    assert.match(await batch.innerText(), /听，船来了。/);
    assert.ok((await batch.locator("a").getAttribute("href")).includes(editShots.arguments.edits[1].shot_id));
    await save("shots-mobile-" + width);
    await action("查看全部 12 处改动").click();
    const full = page.getByRole("dialog", { name: "全部分镜改动" });
    await full.waitFor();
    assert.equal(await full.locator(".production-diff").count(), 12);
    assert.ok(!(await full.innerText()).includes(editShots.arguments.summary));
    await full.getByText("SH-3 · 汽笛声里的告别", { exact: true }).scrollIntoViewIfNeeded();
    assert.ok(await full.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await save("shots-all-" + width);
    await page.keyboard.press("Escape");
    await full.waitFor({ state: "hidden" });
  }
  await scope.getByRole("button", { name: /汽笛声里的告别/ }).click();
  assert.match(await batch.locator('[aria-current="step"]').innerText(), /汽笛声里的告别/);
  await action("确认保存 3 镜").evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => !!document.querySelector(".shot-decision footer button:enabled"));
  assert.equal(sends.length, 9);
  assert.deepEqual(sends.at(-1).production, { action: "approve_tool", task_ids: ["tool"], review_id: editShots.review_id,
    run_id: "review", expected_revision: 8 });

  const drafts = storyDrafts();
  await page.setViewportSize({ width: 1280, height: 860 });
  const manuscript = page.locator(".story-draft");
  await proposal(drafts.novel);
  assert.equal(await manuscript.locator("p").textContent(), drafts.novel.arguments.opening_text);
  assert.match(await manuscript.innerText(), /归港/);
  await proposal(drafts.chapter);
  assert.match(await manuscript.innerText(), /离岸/);
  const missing = structuredClone(drafts.screenplay);
  missing.arguments.scenes[0].blocks = [];
  await proposal(missing);
  assert.ok(await action("确认保存").isDisabled());
  assert.ok(await action("拒绝").isEnabled());
  const tools = ["story.create_novel", "story.create_script", "story.append_shots", "media.plan"];
  await proposal(drafts.screenplay, { tools, completed: 1 });
  const sequence = page.locator(".conversation-outline");
  const sequenceToggle = page.locator("summary:has(.conversation-outline-title)");
  await sequenceToggle.click();
  await sequence.locator('[aria-current="step"]').getByText("新建分场剧本", { exact: true }).waitFor();
  assert.equal(await sequence.locator('[data-done="true"]').count(), 1);
  assert.match(await sequence.innerText(), /生成媒体/);
  await sequenceToggle.click();
  await manuscript.getByText("听，船回来了。", { exact: true }).waitFor();
  assert.match(await manuscript.innerText(), /两声汽笛/);
  assert.ok(await action("确认保存").isEnabled());
  await save("draft-script");
  await page.setViewportSize({ width: 320, height: 820 });
  await proposal(drafts.storyboard, { tools, completed: 2 });
  await sequenceToggle.click();
  await sequence.locator('[aria-current="step"]').getByText("添加分镜", { exact: true }).waitFor();
  assert.equal(await sequence.locator('[data-done="true"]').count(), 2);
  assert.ok(await sequence.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await sequence.scrollIntoViewIfNeeded();
  await save("outline-shots-320");
  await sequenceToggle.click();
  assert.equal(await manuscript.locator("li").count(), 2);
  assert.match(await manuscript.innerText(), /海蓝色雨衣/);
  await manuscript.getByText("2 秒", { exact: true }).waitFor();
  await manuscript.getByText("4 秒", { exact: true }).waitFor();
  assert.match(await manuscript.locator("h5").first().innerText(), /镜头 5/);
  assert.ok(await manuscript.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await save("draft-shots-320");
  await action("确认保存").evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => !!document.querySelector(".conversation-decision footer button:enabled"));
  assert.equal(sends.length, 10);
  assert.deepEqual(sends.at(-1).production, { action: "approve_tool", task_ids: ["tool"],
    review_id: drafts.storyboard.review_id, run_id: "review", expected_revision: 8 });

  current.progress[0] = { id: "tool", status: "waiting_plan", message: "按分镜制作视频", tool: "media.plan" };
  current.content = "两段视频合计约 7.5 积分。";
  const timed = {
    ...pending, status: "needs_plan_approval", revision: 11, outline: { tools, completed: 3 },
    reviews: [], activity: { count: 1, recent: [{ id: "a", tool: "media.models", outcome: "succeeded" }] },
    plan: { summary: "制作两段视频", tasks: ["灯塔亮起", "渡轮入港"].map((title, i) => ({
      key: "take" + i, goal: title, tool: "media.generate", arguments: { provider: "潮声视频", request_type: "video",
        prompt: title, provider_params: { duration: 2 + i * 2, aspect_ratio: "16:9", private: "not-for-display" } },
    })) },
    plan_estimate: { status: "estimated", points: "7.50", minimum_budget: 8, existing_points: "0", count: 2,
      shot_names: ["暮色中的灯塔", "最后一班客轮"],
      shot_seconds: [2, 4], items: [{ key: "take0", points: "2.50" }, { key: "take1", points: "5.00" }] },
  };
  current.context.production = timed;
  await load();
  const plan = page.locator(".conversation-plan-decision");
  const rows = plan.locator("details p");
  await rows.nth(1).waitFor();
  assert.match(await rows.first().innerText(), /分镜 1 · 暮色中的灯塔/);
  assert.match(await rows.last().innerText(), /分镜 2 · 最后一班客轮/);
  assert.match(await rows.first().innerText(), /灯塔亮起.*2 秒.*16:9.*2\.50 点/);
  assert.match(await rows.last().innerText(), /渡轮入港.*4 秒.*16:9.*5\.00 点/);
  assert.doesNotMatch(await plan.innerText(), /not-for-display/);
  assert.equal(await plan.getByRole("checkbox").count(), 0);
  assert.ok(await action("确认制作计划").isDisabled());
  await action("按估价填入 8 点").click();
  assert.ok(await action("确认制作计划").isEnabled());
  assert.ok(await plan.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await plan.scrollIntoViewIfNeeded();
  await save("timed-approval-320");
  timed.revision++;
  timed.plan_estimate.shot_seconds = [3, 4];
  delete timed.plan.tasks[1].arguments.provider_params.duration;
  await page.setViewportSize({ width: 390, height: 844 });
  await load();
  const checked = plan.getByRole("checkbox", { name: "我已核对时长，同意按本次提案生成" });
  await checked.waitFor();
  assert.match(await plan.getByRole("alert").innerText(), /2 项时长与分镜不同或未指定/);
  assert.match(await rows.first().innerText(), /2 秒.*分镜 3 秒/);
  assert.match(await rows.last().innerText(), /时长由模型决定.*分镜 4 秒/);
  await action("按估价填入 8 点").click();
  assert.ok(await action("确认制作计划").isDisabled());
  await plan.scrollIntoViewIfNeeded();
  await save("timed-changes-390");
  await checked.check();
  assert.ok(await action("确认制作计划").isEnabled());
  assert.equal(sends.length, 10);

  timed.revision++;
  delete timed.plan_estimate.shot_names;
  timed.plan_estimate.shot_seconds = [2, 4];
  timed.plan.tasks[1].arguments.provider_params.duration = 4;
  timed.outline.tools = [...tools, "project.create_timeline", "media.export_timeline"];
  timed.plan_estimate.assembly = { name: "码头", render: { aspect_ratio: "16:9", height: 720, mute: false } };
  await page.setViewportSize({ width: 320, height: 772 });
  await load();
  const recipe = plan.locator(".plan-edit-settings");
  await recipe.waitFor();
  await action("按估价填入 8 点").click();
  const recipeTitle = recipe.getByRole("textbox", { name: "时间线名称" });
  await recipeTitle.fill(" ");
  assert.ok(await action("确认制作计划").isDisabled());
  await recipeTitle.fill("渡口初剪");
  await action("导出画幅 · 16:9").click();
  await page.getByRole("option", { name: "9:16", exact: true }).click();
  await action("导出分辨率 · 720p").click();
  await page.getByRole("option", { name: "1080p", exact: true }).click();
  await recipe.getByRole("checkbox", { name: "静音" }).check();
  assert.ok(await action("确认制作计划").isEnabled());
  assert.ok(await plan.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await plan.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await save("assembly-quote-320");
  await page.setViewportSize({ width: 1120, height: 900 });
  await plan.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await save("assembly-quote-desktop");
  await action("确认制作计划").evaluate(el => { el.click(); el.click(); });
  await page.waitForFunction(() => !document.querySelector(".conversation-plan-decision button:last-of-type")?.disabled);
  assert.equal(sends.length, 11);
  assert.deepEqual(sends.at(-1).production, {
    action: "approve_plan", run_id: "review", budget_points: 8, expected_revision: timed.revision,
    assembly: { name: "渡口初剪", render: { aspect_ratio: "9:16", height: 1080, mute: true } },
  });
  assert.ok(await page.evaluate(() => Object.keys(localStorage).every(k => !k.includes("渡口初剪"))));

  // The clip editor changes only the next proposal. No draft can approve a save.
  const revision = assemblyReview();
  current.progress[0].status = "waiting_review";
  await page.setViewportSize({ width: 320, height: 720 });
  await proposal(revision, stages);
  await action("调整片段").click();
  const adjust = page.getByRole("dialog", { name: "调整片段" });
  const refreshCut = action("更新提案", adjust);
  await adjust.getByLabel("原片 1", { exact: true }).waitFor();
  await checkFrame(".cut-revision-preview video");
  assert.ok(await refreshCut.isDisabled());
  assert.ok(await action("前移", adjust).isDisabled());
  await action("后移", adjust).click();
  assert.ok(await action("后移", adjust).isDisabled());
  assert.ok(await refreshCut.isEnabled());
  const startSeconds = adjust.getByLabel("入点（秒）");
  const stopSeconds = adjust.getByLabel("出点（秒）");
  await startSeconds.fill("1.95");
  await adjust.getByRole("alert").waitFor();
  assert.ok(await refreshCut.isDisabled());
  assert.ok(await action("前移", adjust).isDisabled());
  await startSeconds.fill("0.5");
  await stopSeconds.fill("2.001");
  assert.ok(await refreshCut.isDisabled());
  await action("恢复整段原片", adjust).click();
  assert.equal(await startSeconds.inputValue(), "0");
  assert.equal(await stopSeconds.inputValue(), "2");
  await startSeconds.fill("1");
  assert.match(await adjust.innerText(), /总时长 5 秒/);
  assert.equal(await adjust.locator("video").count(), 1);
  assert.equal(await adjust.locator(".cut-revision-strip button").last().getAttribute("aria-pressed"), "true");
  assert.ok(await adjust.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await save("adjust-clips-320");
  await adjust.locator(".cut-revision-strip button").first().click();
  assert.equal(await stopSeconds.inputValue(), "4");
  await startSeconds.fill("0.5");
  await stopSeconds.fill("3.5");
  assert.match(await adjust.innerText(), /总时长 4 秒/);
  await page.setViewportSize({ width: 1280, height: 880 });
  await checkFrame(".cut-revision-preview video");
  await save("adjust-clips-1280");
  refuse = true;
  await refreshCut.evaluate(el => { el.click(); el.click(); });
  await adjust.getByRole("alert").filter({ hasText: "回执暂未送达" }).waitFor();
  assert.equal(sends.length, 12);
  const [a, b] = revision.proposal.assembly.sources;
  assert.deepEqual(sends.at(-1).production, {
    run_id: "review", expected_revision: 8, action: "revise_cut",
    task_ids: ["tool"], review_id: revision.review_id, cut: [
      { generation_id: b.id, in_point_ms: 500, duration_ms: 3000 },
      { generation_id: a.id, in_point_ms: 1000, duration_ms: 1000 },
    ],
  });
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/chat/messages") && r.request().method() === "POST"),
    refreshCut.click(),
  ]);
  await page.waitForFunction(() => document.querySelector(".cut-revision-actions button:last-child")?.disabled === false);
  assert.equal(sends.length, 13);
  assert.deepEqual(sends[11], sends[12]);
  refuse = false;
  await startSeconds.fill("0.25");
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/chat/messages") && r.request().method() === "POST"),
    refreshCut.click(),
  ]);
  await page.waitForFunction(() => document.querySelector(".cut-revision-actions button:last-child")?.disabled === false);
  assert.equal(sends.length, 14);
  assert.notEqual(sends[13].request_key, sends[12].request_key);
  await page.keyboard.press("Escape");
  await adjust.waitFor({ state: "hidden" });
  assert.equal(await assembly.locator("video").count(), 0);

  const quote = {
    points: "3.75", count: 3, requests: 3, submitted: false, requires_execution_authorization: true,
    items: [
      { index: 1, duration_sec: 4, label: "灯塔亮起，海面渐亮", provider: "潮声视频", request_type: "video", points: "2.50", count: 2, requests: 2, reference_count: 1 },
      { index: 2, provider: "灯塔图片", request_type: "image", points: "1.25", count: 1, requests: 1, reference_count: 0 },
    ],
  };
  conversation.messages = [
    { ...first, content: "做两段视频和一张海报大概要多少积分？只问价。" },
    { ...reply, content: "按你选的模型估算，下面是各项费用。", context: {
      production: { ...production, activity: { count: 1, recent: [
        { id: "quote", tool: "media.quote", outcome: "succeeded" },
      ] }, saved_resources: [], media_quote: quote },
    } },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await load();
  await page.getByText("合计约 3.75 积分", { exact: true }).waitFor();
  assert.equal(await page.locator(".media-quote li").count(), 2);
  assert.match(await page.locator(".media-quote li").first().innerText(), /4 秒/);
  await page.locator(".media-quote-label").filter({ hasText: "灯塔亮起，海面渐亮" }).waitFor();
  assert.equal(await page.locator(".media-quote button, .conversation-plan-decision").count(), 0);
  await save("quote-mobile");
  quote.points = "0";
  await load();
  await page.getByRole("alert").filter({ hasText: "估价明细不完整" }).waitFor();
  assert.equal(await page.locator(".media-quote").count(), 0);
  await page.setViewportSize({ width: 1280, height: 860 });

  conversation.messages = [first, {
    ...reply, status: "paused", task_id: cap.id, content: "制作已暂停。",
    context: { production: { ...production, run_id: cap.id, status: cap.status, pause_code: cap.error.code,
      revision: cap.revision, event_sequence: cap.event_sequence, saved_resources: [], limits: cap.policy } },
    progress: [{ id: "todo", tool: "writer", status: "queued", message: "整理镜头节奏" }],
  }];
  await page.setViewportSize({ width: 320, height: 808 });
  await load();
  await action("调整上限").click();
  const detail = page.getByRole("dialog", { name: "任务详情" });
  await detail.waitFor();
  await detail.getByText("1500 / 1500", { exact: true }).waitFor();
  await detail.getByText(/25 小时 0 分/).waitFor();
  const resume = detail.getByRole("button", { name: "继续", exact: true });
  const apply = detail.getByRole("button", { name: "保存资源上限", exact: true });
  assert.ok(await resume.isDisabled() && await apply.isDisabled());
  const input = detail.getByLabel("总执行步数上限");
  await input.fill("2001");
  assert.ok(await apply.isDisabled());
  await input.fill("1600");
  assert.ok(await apply.isEnabled());
  assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await save("resource-stop-320");
  await page.setViewportSize({ width: 1280, height: 860 });
  await save("resource-stop-desktop");
  await apply.evaluate(el => { el.click(); el.click(); });
  await detail.getByText(/已保存，任务仍然暂停/).waitFor();
  assert.deepEqual(controls.map(c => c.limits), [{ max_total_actions: 1600 }]);
  assert.equal(controls[0].expected_revision, 9);
  assert.ok(await resume.isEnabled());
  await resume.click();
  await resume.waitFor({ state: "hidden" });
  assert.deepEqual(controls.map(c => c.action), ["update_limits", "resume"]);
  assert.equal(controls[1].expected_revision, 10);
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });

  cap.status = "failed";
  cap.error = {};
  cap.tasks = [{
    id: "paid", goal: "生成下一段视频", role: "worker", status: "failed",
    error: { code: "QUOTA_EXCEEDED", message: "本次制作的资源预算不足", retryable: false,
      detail: { run_limits: { max_output_storage_bytes: 2 ** 28 + 1, max_media_transfer_bytes: 13 * 2 ** 30 } } },
  }];
  cap.revision++;
  cap.event_sequence++;
  conversation.messages = [first, {
    ...reply, status: "failed", task_id: cap.id, content: "已有成果已保留。",
    context: { production: { ...production, run_id: cap.id, status: cap.status,
      revision: cap.revision, event_sequence: cap.event_sequence, saved_resources: [], limits: cap.policy } },
    progress: [{ id: "paid", tool: "media.generate", status: "failed", message: "生成下一段视频",
      error: { code: "QUOTA_EXCEEDED" } }],
  }];
  await page.setViewportSize({ width: 320, height: 808 });
  await load();
  await page.locator(".production-brief-toggle").click();
  await detail.getByText(/建议填 0.251 /).waitFor();
  await detail.getByText(/建议填 13 /).waitFor();
  assert.equal(await detail.locator(".production-resource-stop").count(), 2);
  assert.equal(await detail.locator('a[href*="/billing"]').count(), 0);
  assert.equal(await action("重试", detail).count(), 0);
  assert.ok(await apply.isDisabled());
  assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const outputLimit = detail.getByLabel("生成文件存储上限（GiB）");
  assert.equal(await outputLimit.getAttribute("placeholder"), "当前 8,326,331 B");
  await outputLimit.scrollIntoViewIfNeeded();
  await save("quota-stop-320");
  await page.setViewportSize({ width: 1280, height: 860 });
  await save("quota-stop-desktop");
  await outputLimit.fill("0.251");
  await apply.click();
  await detail.getByText(/仍有执行上限未解除/).waitFor();
  assert.equal(await detail.locator(".production-resource-stop").count(), 1);
  assert.deepEqual(controls.at(-1).limits, { max_output_storage_bytes: Math.floor(0.251 * 2 ** 30) });
  assert.equal(controls.length, 3);
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });

  conversation.messages = Array.from({ length: 24 }, (_, i) => ({
    ...reply, ordinal: i + 1, id: "past-" + i, task_id: "task-" + i, context: {
      production: { ...production, run_id: "task-" + i },
    },
  }));
  await load();
  assert.equal(await page.locator(".conversation-run-log").count(), 24);
  assert.equal(reads.length, 0);
  await page.locator(".conversation-run-log summary").last().click();
  await action("查看完整任务").click();
  await page.getByRole("dialog", { name: "任务详情" }).waitFor();
  assert.equal(reads.length, 1);
  assert.deepEqual(errors, []);
  console.log("PASS 24 messages, 0 full reads until inspector, one query on open, pinned file, memory CRUD, settings, E2B preview, guarded replay, mask retry and inspector, review diff, incomplete review, rejection, adoption, feedback, cut guards, uncharged estimates, timeline edits and source playback, storyboard approvals, limit recovery, EN, frozen settings, 320/390 and desktop.");
} catch (error) {
  await page.screenshot({ path: resolve(out, "failure.png"), fullPage: true });
  console.error(errors);
  throw error;
} finally {
  await close();
}
