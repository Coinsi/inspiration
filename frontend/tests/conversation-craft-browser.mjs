// Local browser acceptance of keyboard, touch and drag paths. No model calls.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { assistantDefaults, signedInUser, startChatFixture } from "./chat-fixture.mjs";

const { browser, out, url, close } = await startChatFixture("../test-results/conversation-craft");
const stamp = "2026-12-14T01:12:00Z";
const commands = [
  { kind: "skill", id: "style", name: "场景润色", revision: 3, description: "保留叙述视角，用环境细节烘托气氛" },
  { kind: "prompt", id: "night", name: "蓝调时刻", description: "薄雾环绕的港口，灯塔投下暖光" },
  { kind: "fragment", id: "water", name: "水彩笔触", description: "水彩晕染，纸张肌理清晰" },
].map(item => ({ ...item, updated_at: stamp }));
const novel = { kind: "novel", id: "book", name: "潮声", entries: 230, characters: 751233 };
const chapter = { kind: "chapter", id: "page", name: "第十七章 灯塔守夜人", parent_name: "潮声", parent_id: "book", characters: 5210, ordinal: 17 };
const shot = { kind: "shot", id: "shot", name: "远景 · 渡轮进港", parent_name: "场景三", ordinal: 3 };
const scene = { kind: "scene", id: "scene", name: "雾里的微光".repeat(15), parent_name: "归港" };
const files = [novel, chapter, shot, scene].map(item => ({ ...item, updated_at: stamp, expected_updated_at: stamp }));
const hint = { title: "画面风格", content: "以后这个项目都用低饱和的水彩画风。", work_id: null };
const message = (role, content, context, ordinal) => ({
  id: "m" + ordinal, ordinal, role, content, context, status: "completed", created_at: stamp, progress: [],
});
const models = ["text", "image", "video"].map((type, i) => ({
  provider_name: type, display_name: ["对话模型", "图片模型", "视频模型"][i], enabled: true,
  kind: i ? "generation" : "llm", config: { model: type, is_default: true, modality: type },
  capabilities: {}, ...(i && { catalog_capabilities: { modalities: [type], features: [], max_reference_images: 0, param_schema: {} } }),
}));
const issues = [];
async function check(width) {
  const mobile = width < 768;
  const page = await browser.newPage({ viewport: { width, height: mobile ? 840 : 960 }, hasTouch: mobile });
  page.setDefaultTimeout(7500);
  page.on("pageerror", e => issues.push(e.message));
  const requests = [], notes = [];
  let reject = true, pending, release;
  const chat = { id: "chat", title: "潮声 · 归港", updated_at: stamp, work_id: null, archived: false, has_older: false,
    messages: [
      message("user", hint.content, { memory_hint: hint, project_files: files.slice(0, 3) }, 1),
      message("assistant", "好，后面就用低饱和水彩。雾里那盏灯可以留一小点暖黄，刚好把守夜人的身影衬出来。", {}, 2),
    ] };
  await page.route("**/api/v1/**", async route => {
    const req = route.request(), address = new URL(req.url()), q = address.searchParams;
    const path = address.pathname.replace("/api/v1/projects/fixture", "");
    const ok = json => route.fulfill({ json });
    if (path === "/api/v1/me") return ok(signedInUser);
    if (path === "/api/v1/creative") return ok({items:[],more:false});
    if (path === "/assistant-settings") return ok(assistantDefaults);
    if (path === "/providers") return ok(models);
    if (path.endsWith("/capabilities")) {
      return ok(models.find(item => item.provider_name === path.split("/")[2]).catalog_capabilities);
    }
    if (path === "/works") return ok([]);
    if (path === "/workbench/references" || path === "/attachments") return ok({ items: [], has_more: false });
    if (path === "/conversations") return ok([chat]);
    if (path === "/conversations/chat") return ok(chat);
    if (path === "/conversations/chat/messages") {
      const body = req.postDataJSON();
      requests.push(body);
      if (reject) {
        reject = false;
        return route.fulfill({ status: 503, json: { error: { code: "PROVIDER_ERROR", message: "暂时未发送" } } });
      }
      const refs = files.filter(x => body.project_files?.some(y => y.id === x.id));
      chat.messages.push(message("user", body.content, {
        project_files: refs, applied_skills: body.skills,
      }, chat.messages.length + 1));
      chat.messages.push(message("assistant", "好。", {}, chat.messages.length + 1));
      return ok(chat);
    }
    if (path === "/production/runtime") return ok({ orchestrator: "temporal", memory: { available: true } });
    if (path === "/production/memories/capture/m1") return ok({ saved: !!notes.length, duplicate: false });
    if (path === "/production/memories") {
      if (req.method() === "POST") {
        notes.push({ ...req.postDataJSON(), revision: 1, id: "note" });
        return ok(notes[0]);
      }
      return ok(notes);
    }
    if (path === "/production/commands") return ok({ items: commands.filter(x =>
      (!q.get("kind") || q.get("kind") === x.kind) && x.name.includes(q.get("search") || "")), more: false });
    if (path === "/production/resources") {
      return ok({ items: files.filter(f => f.kind === q.get("kind")), next_after: null });
    }
    if (path.startsWith("/production/resources/")) {
      const id = path.split("/").at(-1);
      const item = [...commands, ...files].find(f => f.id === id);
      if (item) {
        if (commands.includes(item)) {
          assert.equal(q.get("expected_updated_at"), stamp);
          if (pending) await pending;
        }
        const content = item.kind === "prompt" ? JSON.stringify({ positive: item.description, negative: "文字" }) : item.description || "";
        return ok({ item: { ...item, content } });
      }
    }
    issues.push(path);
    return route.fulfill({ status: 404 });
  });
  const box = page.locator(".conversation-compose textarea");
  const send = page.locator(".conversation-send");
  const options = page.locator(".commands-list [role=option]");
  const chooser = page.locator(".composer-commands");
  const pins = page.locator(".conversation-compose .library-reference");
  const skill = page.locator(".conversation-compose .conversation-attachment").filter({ hasText: "场景润色" });
  const save = async name => {
    await page.screenshot({ animations: "disabled", path: resolve(out, name + "-" + width + ".png") });
    const overflow = await page.evaluate(() => [...document.querySelectorAll(
      "body,.conversation-compose,.conversation-message,.composer-commands,.conversation-file-chips,.library-reference",
    )].filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.x < -1 || rect.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 2;
    }).map(el => el.className));
    assert.deepEqual(overflow, []);
  };
  try {
    await page.goto(url);
    await box.waitFor({ timeout: 25000 });
    await page.locator(".craft-memory").waitFor();
    if (!mobile) await page.evaluate(() => { document.documentElement.className = "dark"; });
    await save("references");
    assert.equal(notes.length, 0);
    await page.locator(".craft-memory button").first().click();
    await page.locator(".craft-memory").getByText(/已记住/).waitFor();
    assert.equal(notes[0].source_message_id, "m1");
    if (!mobile) {
      await page.locator(".conversation-add-menu > button").click();
      await page.locator(".conversation-agent-trigger").click();
      const automatic = page.getByRole("switch", { name: "自动记住明确的长期偏好" });
      assert.equal(await automatic.isChecked(), false);
      await automatic.check();
      await page.getByRole("button", { name: "完成", exact: true }).click();
    }
    await box.fill("https://example.com/path");
    assert.equal(await chooser.count(), 0);
    await box.fill("构图/保留左边的渡轮");
    await box.evaluate(el => el.setSelectionRange(3, 3));
    await box.press("Backspace");
    await box.press("/");
    await options.last().waitFor();
    assert.equal(await options.count(), 3);
    await save("commands");
    await box.press("ArrowDown");
    await box.press("Enter");
    await chooser.waitFor({ state: "hidden" });
    const inserted = "构图薄雾环绕的港口，灯塔投下暖光\n避免出现：文字保留左边的渡轮";
    assert.equal(await box.inputValue(), inserted);
    assert.equal(requests.length, 0);
    await box.fill("沿用之前的构图，/水彩");
    await options.filter({ hasText: "水彩笔触" }).waitFor();
    await options.first().click();
    await page.waitForFunction(() => document.querySelector(".conversation-compose textarea").value.endsWith("清晰"));
    await box.fill("沿用之前的构图，/场景");
    await options.filter({ hasText: "场景润色" }).waitFor();
    await box.press("Tab");
    await skill.waitFor();
    assert.equal(await box.inputValue(), "沿用之前的构图，");
    await box.press("/");
    await chooser.waitFor();
    await box.press("Escape");
    await chooser.waitFor({ state: "detached" });
    assert.equal(await box.inputValue(), "沿用之前的构图，/");
    await box.press("Backspace");
    await box.press("@");
    const rail = page.locator(".conversation-library");
    await rail.locator(".library-folder-index").waitFor();
    await rail.getByRole("button", { name: "章节", exact: true }).click();
    const source = rail.locator(".library-file-list button").first();
    await source.waitFor();
    if (mobile) {
      await source.click();
      await rail.getByRole("button", { name: "引用本章" }).click();
    } else {
      await source.dragTo(box);
      await pins.first().waitFor();
      await source.dragTo(box);
      assert.equal(await pins.count(), 1);
      await source.click();
      await rail.locator(".library-preview h4").waitFor();
      await pins.first().locator("button").last().click();
      await rail.locator(".library-preview h4").dragTo(box);
    }
    await pins.first().waitFor();
    await box.fill("给守夜人画一张图");
    await save("draft");
    await send.click();
    await page.getByText("暂时未发送", { exact: true }).first().waitFor();
    assert.equal(await box.inputValue(), "给守夜人画一张图");
    assert.equal(await pins.count(), 1);
    assert.equal(await skill.count(), 1);
    await send.click();
    await skill.waitFor({ state: "hidden" });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].request_key, requests[1].request_key);
    assert.deepEqual(requests[1].project_files, [{ kind: "chapter", id: "page", expected_updated_at: stamp }]);
    assert.equal(requests[1].skills[0].revision, 3);
    assert.match(await page.locator(".library-skill-used").innerText(), /v3/);
    assert.equal(requests[1].media, null);
    if (!mobile) assert.equal(requests[1].agent_options.auto_memory, true);
    assert.equal(await pins.count(), 0);
    await box.fill("灯塔");
    await box.press("End");
    await page.locator(".conversation-add-menu > button").click();
    await page.locator("[data-command-trigger]").click();
    const filter = chooser.locator("input");
    await filter.fill("蓝调");
    await options.first().waitFor();
    await save("toolbar");
    await filter.press("Enter");
    await chooser.waitFor({ state: "hidden" });
    assert.ok((await box.inputValue()).startsWith("灯塔薄雾"));
    await box.fill("不要覆盖，/水彩");
    await options.first().waitFor();
    pending = new Promise(r => { release = r; });
    await options.first().click();
    await box.fill("已经换了描述");
    release();
    await chooser.waitFor({ state: "hidden" });
    assert.equal(await box.inputValue(), "已经换了描述");
    if (!mobile) {
      await box.fill("");
      await box.press("@");
      await rail.locator("header button").first().click();
      await rail.getByRole("button", { name: "小说", exact: true }).click();
      await source.dragTo(box);
      await pins.first().waitFor();
      for (const [label, kind] of [["图片", "image"], ["视频", "video"]]) {
        await page.locator(".composer-mode-select").click();
        await page.getByRole("option", { name: label, exact: true }).click();
        assert.equal(await pins.count(), 1);
        await box.fill("/水彩");
        await options.first().waitFor();
        await box.press("Enter");
        await chooser.waitFor({ state: "hidden" });
        assert.match(await box.inputValue(), /纸张肌理/);
        if (kind === "video") {
          await save("video");
          await send.click();
          await pins.first().waitFor({ state: "hidden" });
          assert.equal(requests[2].media.request_type, "video");
          assert.equal(requests[2].project_files[0].kind, "novel");
          assert.deepEqual(requests[2].skills, []);
        }
      }
    }
  } catch (error) {
    await page.screenshot({ path: resolve(out, "failure-" + width + ".png") });
    console.error(width, (await page.locator("body").innerText()).slice(-450), issues);
    throw error;
  } finally {
    release?.();
    await page.close();
  }
}

try {
  for (const width of [1440, 390, 320]) await check(width);
  assert.deepEqual(issues, []);
  console.log("PASS keyboard and touch commands, pinned prompts, stale reads, drag/click, memory consent, failure recovery, one-turn skills, direct modes and narrow screens");
} finally {
  await close();
}
