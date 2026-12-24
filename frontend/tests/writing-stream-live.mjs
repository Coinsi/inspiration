// Runs only with the isolated, streaming test provider. Never exercise a real project.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const { base, project, token } = JSON.parse(await readFile(process.env.WRITING_TEST_SESSION, "utf8"));
assert.ok(["127.0.0.1", "localhost"].includes(new URL(base).hostname));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const root = base + "/projects/" + project;
const api = base + "/api/v1/projects/" + project;
const out = process.env.ARTIFACT_DIR;
if (out) await mkdir(out, { recursive: true });
const headers = { Authorization: "Bearer " + token };

try {
  for (const width of process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [1440, 390]) {
    const mobile = width <= 500;
    const ctx = await browser.newContext({
      viewport: { width, height: mobile ? 844 : 900 }, hasTouch: mobile, isMobile: mobile,
    });
    await ctx.addInitScript(({ token, mobile }) => {
      localStorage.setItem("inspiration_token", token);
      localStorage.setItem("inspiration_lang", "zh");
      localStorage.setItem("inspiration_theme", mobile ? "dark" : "light");
    }, { token, mobile });
    async function create(path, data) {
      const response = await ctx.request.post(api + path, { headers, data });
      assert.ok(response.ok(), await response.text());
      return response.json();
    }
    const script = await create("/scripts", { title: "港口的最后一班船 " + width });
    const blocks = [
      { block_type: "scene_heading", text: "外景 海港 黎明" },
      { block_type: "action", text: "雾影环绕。汽笛鸣响。" },
    ];
    assert.ok((await ctx.request.put(api + "/scripts/" + script.id + "/blocks", { headers, data: { blocks } })).ok());
    const skill = await create("/skills", {
      name: "镜头节奏 " + width, description: "观察节奏", instructions: "保留转场的留白。",
    });
    await create("/prompt-fragments", { name: "开篇建议 " + width, text: "请把开场的冲突提前。" });
    const page = await ctx.newPage();
    const errors = [], posts = [], streams = [];
    page.setDefaultTimeout(11000);
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", req => {
      if (req.method() === "POST" && req.url() === api + "/creative-tool-tasks") posts.push(req.postDataJSON());
    });
    page.on("response", res => {
      if (/\/assist\/chats\/.*\/events/.test(res.url())) streams.push(res.status());
    });
    const panel = page.locator(".assist-panel");
    const button = name => page.getByRole("button", { name, exact: true });
    const field = panel.getByRole("textbox", { name: "写作要求" });
    const snap = name => out && page.screenshot({ path: join(out, name + "-" + width + ".png"), animations: "disabled" });
    const close = () => mobile
      ? page.getByRole("dialog", { name: "写作助手" }).getByRole("button", { name: "关闭", exact: true }).click()
      : button("收起助手").click();
    try {
      await page.goto(root + "/scripts/" + script.id);
      await button("写作助手").click();
      await field.waitFor();
      await field.fill("/开篇建议 " + width);
      const list = page.locator(".composer-commands");
      await list.getByRole("option", { name: new RegExp("开篇建议 " + width) }).waitFor();
      await field.press("Enter");
      await page.waitForFunction(() => document.querySelector(".assist-compose textarea")?.value.includes("冲突提前"));
      assert.equal(posts.length, 0);
      await button("技能与提示词").click();
      await list.getByRole("option", { name: new RegExp("镜头节奏 " + width) }).waitFor();
      await snap("commands");
      await list.getByRole("option", { name: new RegExp("镜头节奏 " + width) }).click();
      await panel.locator(".assist-skill-list button").waitFor();
      await panel.locator(".composer-model-trigger").click();
      await page.getByRole("option", { name: /创意编辑/ }).click();
      await field.fill("停止这条，先检查气氛。");
      await field.press("Shift+Enter");
      assert.ok((await field.inputValue()).includes("\n"));
      assert.equal(posts.length, 0);
      await field.press("Enter");
      const running = panel.locator('.assist-answer[data-status="running"]');
      await button("停止任务").waitFor();
      await running.locator('.thinking[data-exit="false"]').waitFor();
      await panel.locator(".assist-user").getByText(skill.name, { exact: true }).waitFor();
      await snap("pending");
      await running.locator(".response-prose").waitFor();
      assert.deepEqual(posts[0].skills, [{ id: skill.id, revision: skill.revision }]);
      assert.ok(posts[0].model_provider);
      assert.equal(await panel.locator(".assist-compose .assist-skill-list").count(), 0);
      assert.equal(streams[0], 200);
      assert.equal(await panel.locator(".assist-proposal").count(), 0);
      await field.fill("保留这句草稿");
      await snap("streaming");
      await button("停止任务").click();
      await panel.getByText("已停止", { exact: true }).waitFor();
      assert.equal(await field.inputValue(), "保留这句草稿");
      await close();
      await button("写作助手").click();
      await panel.getByText("已停止", { exact: true }).waitFor();
      assert.equal(await field.inputValue(), "保留这句草稿");
      await panel.locator(".assist-user").getByText(skill.name, { exact: true }).waitFor();
      const chatPath = api + "/assist/chats/" + posts[0].target_id;
      assert.equal((await (await ctx.request.get(chatPath, { headers })).json()).messages.length, 0);

      await field.fill("长回复，写一点更具体的建议。");
      await button("发送").click();
      await running.locator(".response-prose").waitFor();
      await close();
      await button("写作助手").click();
      await running.locator(".response-prose").waitFor();
      await page.waitForFunction(() => {
        const el = document.querySelector(".assist-thread");
        return el && el.scrollHeight > el.clientHeight + 155;
      });
      await panel.locator(".assist-thread").evaluate(el => { el.scrollTop = 0; });
      await panel.locator(".conversation-jump").waitFor();
      await panel.locator('.assist-answer[data-status="succeeded"]').getByText("最后一段已经核对。").waitFor();
      assert.ok((await panel.locator(".assist-thread").evaluate(el => el.scrollTop)) < 20);
      await panel.locator(".conversation-jump").click();
      await page.waitForFunction(() => {
        const el = document.querySelector(".assist-thread");
        return el && el.scrollHeight - el.clientHeight - el.scrollTop < 15;
      });
      assert.equal(await panel.locator(".assist-answer").count(), 1);
      assert.equal(await panel.locator(".assist-user").count(), 1);
      assert.equal(await panel.locator(".response-prose strong").first().textContent(), "第一版建议");
      assert.equal(posts.length, 2);
      assert.deepEqual(posts[1].skills, []);
      assert.ok(!((await panel.innerText()).includes('"ops"')));
      await snap("finished");
      await button("编辑后重新提问").click();
      assert.equal(await field.inputValue(), "长回复，写一点更具体的建议。");
      assert.equal(posts.length, 2);
      // Simulate a proxy without an event stream. Only receipt GETs may repeat.
      await page.route("**/assist/chats/*/tasks/*/events", r => r.fulfill({ status: 503, body: "" }));
      await field.fill("断线之后也要保留回复。");
      await field.press("Enter");
      await running.locator(".response-prose").waitFor();
      await panel.locator('.assist-answer[data-status="succeeded"]').nth(1).waitFor();
      assert.equal(posts.length, 3);
      assert.equal((await (await ctx.request.get(chatPath, { headers })).json()).messages.length, 4);
      await field.fill("不要发结果");
      await field.press("Enter");
      await panel.locator('.assist-answer[data-status="failed"]').waitFor();
      await button("重试").click();
      await page.waitForFunction(() => !document.querySelector(".assist-answer[aria-busy=true]"));
      assert.equal(posts.length, 5);
      assert.notEqual(posts[3].request_key, posts[4].request_key);
      await page.unroute("**/assist/chats/*/tasks/*/events");
      const asset = await create("/assets", { type: "character", name: "守塔人 " + width, summary: "沉默的守塔人。" });
      await page.goto(root + "/assets/" + asset.id + "?tab=ai");
      // Commit on the server but drop the first receipt before it reaches the client.
      // The new thread must recover the exact accepted task, with no second POST.
      let lost = 0;
      await page.route(api + "/creative-tool-tasks", async route => {
        if (route.request().method() !== "POST" || lost) return route.continue();
        const accepted = await route.fetch();
        assert.equal(accepted.status(), 202);
        lost++;
        return route.abort("failed");
      });
      await field.fill("补充人物背景");
      await field.press("Enter");
      await panel.locator(".assist-proposal").waitFor();
      assert.equal(lost, 1);
      assert.equal(posts.length, 6);
      assert.equal(await panel.locator(".assist-user").count(), 1);
      assert.equal(await field.inputValue(), "");
      assert.equal(await panel.locator('[role="alert"]').count(), 0);
      await snap("asset");
      assert.ok((await panel.innerText()).includes("修理"));
      assert.equal((await (await ctx.request.get(api + "/assets/" + asset.id, { headers })).json()).summary, "沉默的守塔人。");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const box = await panel.locator(".assist-compose").boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= page.viewportSize().height, "composer fits in the asset view");
      await panel.locator(".assist-back").click();
      await panel.waitFor({ state: "detached" });
      assert.equal(new URL(page.url()).searchParams.get("tab"), null);
      assert.deepEqual(errors, []);
      console.log("PASS", width, "commands, model, stream, stop, recovery, scroll, offline fallback, retry, lost receipt, asset preview");
    } catch (e) {
      await snap("issue");
      console.log("Browser errors", errors, "turns", posts.length, "event statuses", streams);
      throw e;
    } finally { await ctx.close(); }
  }
} finally { await browser.close(); }
