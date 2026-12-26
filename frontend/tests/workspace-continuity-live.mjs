import { toggleAccountTheme } from "./helpers/account.mjs";
// Writes only to a new QA project. Agent uses its explicit local mock engine.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const base = process.env.APP_URL,
  out = process.env.ARTIFACT_DIR;
assert.ok(base && out);
await mkdir(out, { recursive: true });
const { chromium } = await import(
  pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
);
const browser = await chromium.launch({ headless: true, channel: "chrome" }),
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  }),
  page = await context.newPage();
const errors = [],
  checks = [];
page.on("pageerror", (e) => errors.push(e.message));
const check = (s) => {
  checks.push(s);
  console.log(s);
};
const shot = async (name) =>
  page.screenshot({ path: out + "/" + name + ".png", animations: "disabled" });
try {
  const login = await context.request.post(base + "/api/v1/auth/login", {
    data: { username: "demo", password: "demo1234" },
  });
  assert.ok(login.ok());
  const token = (await login.json()).access_token,
    headers = { Authorization: `Bearer ${token}` };
  const call = async (method, path, data) => {
    const r = await context.request[method](base + "/api/v1" + path, {
      headers,
      data,
    });
    assert.ok(r.ok(), await r.text());
    return r.status() === 204 ? null : r.json();
  };
  await context.addInitScript((t) => {
    localStorage.setItem("inspiration_token", t);
    localStorage.setItem("inspiration_lang", "zh");
    localStorage.setItem("inspiration_theme", "dark");
  }, token);
  const project = await call("post", "/projects", {
      code: "CONTINUITY-" + Date.now(),
      name: "界面连续体验验收",
    }),
    root = "/projects/" + project.id;
  await writeFile(
    out + "/fixture.json",
    JSON.stringify({ project: project.id }),
  );
  const script = await call("post", root + "/scripts", { title: "长场景验收" });
  await call("post", `${root}/scripts/${script.id}/apply-scenes`, {
    scenes: [
      {
        title: "雨夜街道",
        shots: Array.from({ length: 90 }, (_, i) => ({
          title: "镜头" + (i + 1),
          description: "霓虹照在雨水中，旅人走过街头。",
        })),
      },
    ],
  });
  const shots = await call("get", root + "/shots");
  for (let i = 0; i < 55; i++)
    await call("post", root + "/assets", {
      type: i % 2 ? "character" : "location",
      name: "素材" + String(i + 1).padStart(3, "0"),
      summary: "为雨夜的场景和人物保留创作描述。",
    });
  await page.goto(base + root + "/assets");
  const assetRows = page.getByRole("row").filter({ has: page.getByRole("link", { name: /^打开 / }) });
  await assetRows.first().waitFor();
  assert.equal(await assetRows.count(), 48);
  assert.equal(await page.getByText("暂无代表图", { exact: true }).count(), 0);
  assert.ok(
    (await assetRows.first().boundingBox()).height < 110,
  );
  assert.equal(await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "图览", exact: true }).click();
  await page.getByRole("heading", { name: /暂无参考图/ }).waitFor();
  assert.equal(await assetRows.count(), 48);
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await shot("assets-dark");
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  assert.equal(await assetRows.count(), 7);
  await page
    .getByRole("link", { name: /^打开 / })
    .first()
    .click();
  await page.getByRole("link", { name: "返回角色与场景" }).click();
  await page.reload();
  await assetRows.first().waitFor();
  assert.equal(await assetRows.count(), 7);
  check(
    "List and gallery have compact no-artwork rows; bounded pages, detail and reload preserve page",
  );
  await page.getByRole("button", { name: /^素材排序 · / }).click();
  await page.getByRole("option", { name: "名称 A → Z", exact: true }).click();
  await assetRows.filter({ hasText: "素材001" }).waitFor();
  assert.equal(await assetRows.count(), 48);
  await page.reload();
  await assetRows.first().waitFor();
  assert.equal(
    await page.getByRole("button", { name: /^素材排序 · / }).innerText(),
    "名称 A → Z",
  );
  const nav = page.getByRole("navigation", { name: "工作区功能", exact: true });
  assert.ok((await nav.getByRole("link").count()) <= 12);
  await nav
    .getByRole("button", { name: "展开工具", exact: true })
    .click();
  await nav.getByRole("link", { name: "技能库", exact: true }).waitFor();
  await page.goto(base + root + "/library");
  await page.getByRole("heading", { name: "导入第一份创作素材" }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "选择本页", exact: true }).count(),
    0,
  );
  await page.getByRole("heading", { name: "文件与版本管理" }).waitFor();
  await page.getByRole("button", { name: "素材工具与更多操作" }).click();
  await page.getByRole("menuitem", { name: "目录与批量管理", exact: true }).click();
  await page.getByRole("button", { name: "新建目录", exact: true }).click();
  await page.getByLabel("目录名称", { exact: true }).fill("镜头参考");
  await page.getByRole("button", { name: "保存目录", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal((await call("get", root + "/library/folders")).length, 1);
  await page.getByRole("button", { name: "素材工具与更多操作" }).click();
  await page.getByRole("menuitem", { name: "收起目录与批量管理", exact: true }).click();
  await shot("library-empty-dark");
  await page.goto(base + root + "/transcriptions");
  await page.getByRole("heading", { name: "请先导入音频或带声音的视频" }).waitFor();
  assert.equal(await page.getByLabel("转写语言").count(), 0);
  await shot("transcriptions-empty");
  await page.goto(base + root + "/cuts");
  await page.getByText("还没有时间线", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("时间线名称", { exact: true }).count(), 0);
  assert.equal(
    await page.getByText("交付与版本对比", { exact: true }).count(),
    0,
  );
  await shot("cuts-empty");
  await page.getByRole("button", { name: "新建时间线", exact: true }).click();
  await page.getByLabel("时间线名称", { exact: true }).fill("第一版");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("heading", { name: "还没有时间线" }).waitFor();
  await page.getByRole("button", { name: "新建时间线", exact: true }).click();
  assert.equal(
    await page.getByLabel("时间线名称", { exact: true }).inputValue(),
    "第一版",
  );
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByLabel("工作时间线 · 第一版", { exact: true }).waitFor();
  assert.equal((await call("get", root + "/timelines")).length, 1);
  check(
    "Stage navigation retains tools; empty libraries hide unavailable controls; directory and timeline creation work",
  );
  await page.goto(base + root + "/storyboard");
  await page
    .getByRole("link", { name: /^制作画面(?: ·|$)/ })
    .nth(30)
    .scrollIntoViewIfNeeded();
  const scroll = await page.locator("main").evaluate((e) => e.scrollTop);
  assert.ok(scroll > 300);
  await page
    .getByRole("link", { name: /^制作画面(?: ·|$)/ })
    .nth(30)
    .click();
  await page.getByLabel("本次生成指令", { exact: true }).waitFor();
  await page.getByRole("button", { name: "返回分镜", exact: true }).click();
  await page
    .getByRole("link", { name: /^制作画面(?: ·|$)/ })
    .nth(30)
    .waitFor();
  await page.waitForFunction(
    (n) => Math.abs(document.querySelector("main").scrollTop - n) < 5,
    scroll,
  );
  await page.goto(base + root + "/shots?view=status");
  await page.waitForURL(url => url.pathname === root + "/storyboard");
  await page.getByRole("region", { name: "分镜序列" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "制作进度" }).count(), 0);
  check("Returning to storyboard restores scroll; old production-board bookmarks open the storyboard");
  const fragment = await call("post", root + "/prompt-fragments", {
    name: "晨光",
    text: "柔和晨光",
    category: "lighting",
  });
  await page.goto(base + root + "/prompts");
  await page.getByRole("button", { name: "查看提示词 晨光" }).click();
  await page.getByRole("button", { name: "编辑片段", exact: true }).click();
  await page.getByLabel("提示词内容").fill("暖色侧光");
  await page.getByRole("button", { name: "保存提示词", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  let updated = (await call("get", root + "/prompt-fragments"))[0];
  assert.equal(updated.text, "暖色侧光");
  await page.getByRole("button", { name: "编辑片段", exact: true }).click();
  await page.getByLabel("提示词内容").fill("我的未保存修改");
  await call("patch", root + "/prompt-fragments/" + fragment.id, {
    name: "晨光",
    text: "另一处修改",
    category: "lighting",
    expected_updated_at: updated.updated_at,
  });
  await page.getByRole("button", { name: "保存提示词", exact: true }).click();
  await page.getByRole("dialog").getByRole("alert").waitFor();
  assert.equal(
    await page.getByLabel("提示词内容").inputValue(),
    "我的未保存修改",
  );
  await page
    .getByRole("button", { name: "重新读取最新片段", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "取消", exact: true })
    .click();
  assert.equal(
    await page.getByLabel("提示词内容").inputValue(),
    "我的未保存修改",
  );
  await page
    .getByRole("button", { name: "重新读取最新片段", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "确定", exact: true })
    .click();
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="提示词内容"]')?.value ===
      "另一处修改",
  );
  await page.getByRole("dialog").getByTitle("关闭", { exact: true }).click();
  await page.getByRole("button", { name: "删除片段", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "取消", exact: true })
    .click();
  assert.equal((await call("get", root + "/prompt-fragments")).length, 1);
  await page.getByRole("button", { name: "删除片段", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "确定", exact: true })
    .click();
  await page.getByRole("button", { name: "查看提示词 晨光" }).waitFor({ state: "hidden" });
  assert.equal((await call("get", root + "/prompt-fragments")).length, 0);
  check(
    "Fragment edit/delete persist; concurrent edits preserve local input; canceled deletion is harmless",
  );
  await page.goto(base + root + "/workbench?view=chat");
  const draft = page.getByLabel("对话消息", { exact: true });
  const goal = "检查雨夜街道的镜头描述";
  await draft.fill(goal);
  await page.getByRole("button", { name: "添加内容", exact: true }).click();
  await page.getByText("剧本、镜头与设定", { exact: true }).click();
  const picker = page.locator(".conversation-picker");
  await picker.getByRole("tab", { name: /^分镜/ }).click();
  const options = picker.locator(".conversation-object-row");
  await options.first().waitFor();
  assert.ok(await options.count() < shots.length, "results should be paged");
  const started = performance.now();
  await picker.locator("[data-search-input]").fill(shots[89].code);
  const last = options.filter({ hasText: shots[89].title });
  await last.waitFor();
  const searchMs = performance.now() - started;
  await last.click();
  await picker.getByRole("button", { name: "确认选择" }).click();
  await picker.waitFor({ state: "hidden" });
  await page.reload();
  await draft.waitFor();
  assert.equal(await draft.inputValue(), goal);
  await page.getByText(shots[89].title, { exact: true }).first().waitFor();
  await shot("conversation-context");
  const openHistory = async () => {
    await page.keyboard.press("Control+k");
    await page.locator('[data-destination][href*="operation=agent"]').click();
    await page.waitForURL(url => url.pathname === root + "/tasks" && url.searchParams.get("operation") === "agent");
  };
  await openHistory();
  await page.getByRole("heading", { name: "任务中心", exact: true }).waitFor();
  assert.equal((await call("get", root + "/agent/runs")).length, 0);
  await page.locator('main a[href*="/workbench?"]').first().click();
  await draft.waitFor();
  assert.equal(await draft.inputValue(), goal);
  // Seed one isolated record. Opening the task, refreshing it and returning must not start another run.
  const run = await call("post", root + "/agent/runs", {
    goal, engine: "mock", request_key: randomUUID(),
    scope: [{target_type: "shot", target_id: shots[89].id}],
  });
  assert.ok(run.id, "Expected a task id from /agent/runs");
  await page.goto(base + root + "/agent?run=" + run.id);
  await page.getByRole("heading", { name: goal, exact: true }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: goal, exact: true }).waitFor();
  await page.locator('main a[href*="/tasks?operation=agent"]').click();
  await page.getByRole("heading", { name: "任务中心" }).waitFor();
  assert.equal((await call("get", root + "/agent/runs")).length, 1);
  check("Conversation scope, draft, filtered task history and restored run links remain independent");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator("main").evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
  await shot("tasks-mobile");
  await page.goto(base + root + "/assets");
  await assetRows.first().waitFor();
  assert.ok(
    await page.locator("main").evaluate((e) => e.scrollWidth <= e.clientWidth),
  );
  await shot("assets-mobile");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await toggleAccountTheme(page);
  await shot("assets-light");
  assert.deepEqual(errors, []);
  await writeFile(
    out + "/report.json",
    JSON.stringify(
      { passed: true, project: project.id, checks, searchMs, errors },
      null,
      2,
    ),
  );
} catch (e) {
  await shot("failure");
  await writeFile(
    out + "/failure.json",
    JSON.stringify({ error: String(e), checks, errors }, null, 2),
  );
  throw e;
} finally {
  await browser.close();
}
