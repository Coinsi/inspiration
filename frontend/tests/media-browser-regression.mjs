// All API calls are fixtures. Destructive/model actions cannot reach a real project.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const base = process.env.APP_URL || "http://127.0.0.1:5187";
const out = process.env.ARTIFACT_DIR || "./test-results/media-browser";
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const results = [];
const asset = (id, name, status = "draft", shots = 0) => ({
  id,
  name,
  status,
  type: "character",
  code: id,
  tags: [],
  summary: "角色与场景的视觉参考",
  shot_count: shots,
  ref_count: 1,
  gen_count: 2,
  representative_blob_hash: null,
});
const assets = [
  { ...asset("a", "Alpha"), representative_blob_hash: "hash4" },
  asset("b", "Beta", "draft", 1),
  asset("c", "Locked", "locked"),
];
const gens = [1, 2, 3].map((n) => ({
  id: `g${n}`,
  provider: "mock",
  output_type: "image",
  output_blob_hash: `hash${n}`,
  prompt_snapshot: `Version ${n}`,
  is_selected: n === 1,
  is_favorite: false,
  input_refs: {},
}));
const scene = { id: "s", title: "窗边的告别", code: "SC1", shot_count: 2 };
const shots = [1, 2].map((n) => ({
  id: `s${n}`,
  code: `SHOT${n}`,
  title: `镜头 ${n}`,
  scene_id: "s",
  description: "人物站在窗边，光线渐暗。",
  ordinal: n,
  production_status: n === 1 ? "approved" : "draft",
  selected_generation_id: null,
  selected_media: null,
  cast: n === 1 ? [{ asset_id: "a", name: "温岚", removed: false }] : [],
  storyboard: { duration_sec: 3, shot_size: "medium", dialogue: "再见" },
}));
async function scenario(name, run, { role = "admin", catalog = assets, allowCreate = false } = {}) {
  const items = catalog.map(item => ({ ...item }));
  const cast = { id: "member", kind: "character", asset_id: "actor", name: "秦禹", evidence: "秦禹拉紧外衣，快步走入街口。",
    prompt: "深色防寒服，衣襟上留着薄霜。", direction: "", reference_hash: null };
  const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    }),
    page = await context.newPage(),
    requests = [],
    writes = [],
    errors = [];
  let broken = "",
    selected = "g1";
  page.on("pageerror", (e) => errors.push(e.stack || e.message));
  await context.addInitScript(() => {
    localStorage.setItem("inspiration_token", "fixture");
    localStorage.setItem("inspiration_lang", "zh");
    localStorage.setItem("sb.scene.p", '"deleted-scene"');
    localStorage.setItem("sb.novel.p", '"removed-novel"');
    localStorage.setItem("sb.chapter.p", '"removed-chapter"');
  });
  await context.route("**/api/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.replace("/api/v1", "");
    requests.push(path + url.search);
    const respond = (body, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    if (req.method() !== "GET") {
      const body = req.postDataJSON();
      writes.push({ path, body });
      if (path === "/projects/p/assets/actor/impact-preview" && role === "admin") {
        return respond({ shots: [], outputs: [], clips: [], untracked_outputs: 0 });
      }
      if (path === "/projects/p/assets/actor" && req.method() === "PATCH" && role === "admin") {
        const actor = items.find(item => item.id === "actor");
        Object.assign(actor, body);
        return respond(actor);
      }
      if (path === "/projects/p/scenes/night/elements/member" && req.method() === "PATCH" && role === "admin") {
        Object.assign(cast, body);
        return respond(cast);
      }
      if (allowCreate && req.method() === "POST" && path === "/projects/p/assets") {
        const created = { ...asset("created-prop", body.name), ...body };
        items.push(created);
        return respond(created);
      }
      if (path.endsWith("/assets/batch-delete/preview")) {
        return respond({
          eligible_ids: items.filter(a => body.ids.includes(a.id) && a.status !== "locked").map(a => a.id),
          shot_count: 0, floating_shots: 0, pinned_shots: 0,
        });
      }
      if (path.endsWith("/prompts/optimize"))
        return respond({
          prompt: "优化后的画面",
          avoid: "",
          explanation: "整合参考",
          assumptions: [],
          optimizer_model: "vision-fixture",
          reference_sources: [
            { kind: "generation", id: "g1", title: "Current image" },
          ],
        });
      if (path.endsWith("/select")) {
        selected = path.split("/").at(-2);
        return respond({});
      }
      return respond({ error: { message: "Blocked fixture write" } }, 403);
    }
    if (broken && path.endsWith(broken))
      return respond({ error: { message: "Fixture unavailable" } }, 503);
    if (path === "/me")
      return respond({
        user: { id: "u", username: "test", display_name: "Test" },
        memberships: [{ project_id: "p", role }],
      });
    if (path === "/projects")
      return respond([{ id: "p", name: "创作样片", code: "P", settings: {} }]);
    if (path === "/projects/p")
      return respond({ id: "p", name: "创作样片", code: "P", settings: {} });
    if (path.endsWith("/assets"))
      return respond(
        items.filter(
          (a) =>
            (!url.searchParams.get("type") ||
              a.type === url.searchParams.get("type")) &&
            a.name
              .toLowerCase()
              .includes((url.searchParams.get("q") || "").toLowerCase()),
        ),
      );
    if (path.endsWith("/reference-images"))
      return respond([
        {
          id: "r1",
          blob_hash: "hash4",
          role: "ref",
          note: "原始参考",
          ordinal: 0,
        },
      ]);
    if (path.endsWith("/assets/b/appearances")) return respond([
      { scene_id: scene.id, title: "INT. " + scene.title, ordinal: 1, script_id: "script", script_title: "告别",
        novel_title: "冬夜", chapter_id: "chapter", chapter_title: "第一章", members: [],
        shots: [{ id: "s1", title: "关窗", ordinal: 1, pinned_versions: [2] }] },
    ]);
    if (path.endsWith("/assets/actor/appearances")) {
      const source = { script_id: "script", script_title: "雨夜归途", novel_title: "北城往事", chapter_id: "c1",
        chapter_title: "第一章 · 初到北城", locked: false, removed_from_script: false };
      return respond([
        { ...source, scene_id: "night", ordinal: 1, title: "EXT. 无名街道 - 夜",
          members: [{ id: cast.id, name: cast.name, direction_excerpt: cast.direction, reference_hash: cast.reference_hash }],
          shots: [{ id: "s1", ordinal: 1, title: "低头赶路", pinned_versions: [] }, { id: "s2", ordinal: 2, title: "回望街口", pinned_versions: [] }] },
        { ...source, scene_id: "room", ordinal: 2, title: "INT. 值班室 - 夜",
          members: [{ id: "member2", name: cast.name, direction_excerpt: "", reference_hash: null }], shots: [] },
      ]);
    }
    if (path.endsWith("/scenes/night/elements")) return respond([cast]);
    if (path.endsWith("/scenes/room/elements")) return respond([{ ...cast, id: "member2", direction: "", reference_hash: null }]);
    const entity = items.find(a => path === "/projects/p/assets/" + a.id);
    if (entity) return respond(entity);
    if (path.endsWith("/generations"))
      return respond(
        gens.map((g) => ({ ...g, is_selected: g.id === selected })),
      );
    if (path.includes("/blobs/"))
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#6f8093"/><circle cx="200" cy="130" r="70" fill="#d9b697"/></svg>',
      });
    if (path.endsWith("/providers")) return respond([]);
    if (path.endsWith("/capabilities"))
      return respond({
        modalities: ["image"],
        features: ["img2img", "inpaint"],
        param_schema: {},
      });
    if (path.endsWith("/quota"))
      return respond({ used_cost: 0, limit_cost: 100 });
    if (path.endsWith("/novels")) return respond([{ id: "n", title: "原著" }]);
    if (path.endsWith("/scenes")) return respond([scene]);
    if (path.endsWith("/shots")) return respond(shots);
    return respond([]);
  });
  try {
    await run({ page, requests, writes, setBroken: (v) => (broken = v) });
    assert.deepEqual(errors, []);
    results.push({ name, passed: true });
  } finally {
    await context.close();
  }
}
try {
  await scenario("shot reference matching uses names and evidence and preserves saved references on retry", async ({ page }) => {
    const project = "/projects/p";
    const path = project + "/shots/s1";
    const source = { type: "location", name: "部队营区", evidence: "待规划区左侧的部队营区内" };
    const prop = { type: "prop", name: "旱烟", evidence: "老炮拿起旱烟。" };
    const pinned = {
      id: "old-location", asset_id: "west", role: "location", ref_mode: "pinned",
      pinned_version_id: "v1", usage: { aspects: ["layout"], look: "", evidence: "" }, ordinal: 0,
    };
    const actor = { id: "old-actor", asset_id: "actor", role: "character", ref_mode: "floating", ordinal: 1 };
    let refs = [pinned, actor];
    let pending = [source, prop];
    let rejectNext = true;
    const attempts = [];
    await page.route("**/api/v1" + path, (route) => route.fulfill({
      json: { ...shots[0], storyboard: { unresolved_subjects: pending } },
    }));
    await page.route("**/api/v1" + path + "/asset-refs", (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: refs });
      const requested = route.request().postDataJSON().refs;
      attempts.push(requested);
      if (rejectNext) {
        rejectNext = false;
        return route.fulfill({ status: 409, json: { error: { message: "引用保存失败，请重试" } } });
      }
      refs = requested.map((r, i) => ({ ...r, id: refs[i].id, ordinal: i }));
      pending = [prop];
      return route.fulfill({ json: refs });
    });
    await page.goto(base + project + "/shots?shot=s1&tab=refs");
    const dialog = page.getByRole("dialog");
    const choose = dialog.getByRole("button", { name: "为部队营区选择场景" });
    const search = dialog.getByRole("combobox", { name: "搜索场景名称或描述" });
    await choose.click();
    const menu = dialog.getByRole("listbox");
    assert.deepEqual(await menu.getByRole("option").allTextContents(), ["营房西坡驻地", "营房沿河驻地"]);
    assert.equal(await menu.locator('[aria-selected="true"]').count(), 0);
    await search.fill("LOC-0012");
    assert.equal(await menu.getByRole("option").count(), 1);
    await search.fill("沿河");
    await menu.getByRole("option", { name: /沿河驻地/ }).waitFor();
    await page.screenshot({ path: out + "/shot-references-desktop.png" });
    await search.press("Escape");
    assert.equal(await search.inputValue(), "");
    await search.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.equal(attempts.length, 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await choose.click();
    await search.fill("西坡");
    await page.screenshot({ path: out + "/shot-references-mobile.png" });
    const bounds = await menu.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
    await search.press("Enter");
    await dialog.getByRole("alert").waitFor();
    await choose.click();
    await dialog.getByRole("option", { name: /营房.*西坡驻地/ }).click();
    await choose.waitFor({ state: "detached" });
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.deepEqual(attempts[1].map((r) => r.asset_id), ["west", "actor"]);
    assert.equal(attempts[1][0].resolves_subject, source.name);
    assert.equal(attempts[1][0].pinned_version_id, "v1");
    assert.deepEqual(attempts[1][0].usage, pinned.usage);
    assert.equal(await dialog.getByRole("alert").count(), 0);
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("tab", { name: "参考素材", exact: true }).click();
    await dialog.getByRole("button", { name: "移除引用 营房 · 西坡驻地" }).waitFor();
    await dialog.getByText("项目中暂无可选的道具").waitFor();
    assert.equal(await choose.count(), 0);
    assert.doesNotMatch(await dialog.innerText(), /LOC-00|CH-00/);
    assert.doesNotMatch((await dialog.locator("[aria-label]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("aria-label")))).join(" "), /LOC-00|CH-00/);
  }, { catalog: [
    { ...asset("west", "营房"), type: "location", code: "LOC-0012", summary: "西坡驻地", current_version_id: "v1" },
    { ...asset("east", "营房"), type: "location", code: "LOC-0013", summary: "沿河驻地" },
    { ...asset("actor", "老炮"), code: "CH-0012" },
  ] });

  await scenario(
    "asset sorting, profile navigation, scoped page selection and empty search",
    async ({ page, writes }) => {
      await page.goto(`${base}/projects/p/assets`);
      await page
        .getByRole("link", { name: "打开 Beta", exact: true })
        .waitFor();
      const rows = page.getByRole("row").filter({ has: page.getByRole("link", { name: /^打开 / }) });
      assert.match(await rows.first().innerText(), /Beta/);
      assert.equal(await rows.count(), 3);
      const heights = await rows.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
      assert.ok(Math.max(...heights) < 110, "All entries remain compact, including unillustrated characters");
      await page.getByRole("button", { name: "素材排序" }).click();
      await page.getByRole("option", { name: "名称 A → Z", exact: true }).click();
      assert.match(await rows.first().innerText(), /Alpha/);
      await page
        .getByRole("link", { name: "打开 Alpha", exact: true })
        .click();
      await page.getByRole("tab", { name: "出场与镜头" }).waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
      await page.getByRole("tab", { name: "参考图", exact: true }).click();
      await page.getByText("原始参考", { exact: true }).waitFor();
      const previewActions = page.getByRole("button", { name: "Alpha的更多操作" });
      await previewActions.click();
      await page.getByRole("menuitem", { name: "版本历史" }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Alpha的更多操作");
      await page.getByRole("link", { name: "返回角色与场景" }).click();
      await page.getByRole("button", { name: "图谱", exact: true }).click();
      await page.getByRole("button", { name: "选择", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed"), "true");
      await page.getByRole("button", { name: "选择本页", exact: true }).click();
      await page.getByText("已选 2", { exact: true }).waitFor();
      assert.ok(await page.getByRole("button", { name: "选择 Locked", exact: true }).isDisabled());
      await page.getByRole("button", { name: "场景", exact: true }).click();
      await page.getByText("没有符合筛选的素材", { exact: true }).waitFor();
      await page.getByText("已选 0", { exact: true }).waitFor();
      await page.getByRole("button", { name: "清除筛选", exact: true }).click();
      await page.getByRole("button", { name: "退出选择", exact: true }).click();
      await page.getByRole("button", { name: "图览", exact: true }).click();
      await page.getByRole("heading", { name: /暂无参考图 2/ }).waitFor();
      await page.getByRole("heading", { name: "Alpha", exact: true }).waitFor();
      assert.equal(await rows.count(), 2, "Only unillustrated assets stay in the compact list");
      await page
        .getByRole("link", { name: "打开 Alpha", exact: true })
        .waitFor();
      const cover = page.getByRole("link", { name: "打开 Alpha", exact: true }).locator("img");
      await cover.waitFor();
      const bounds = await cover.boundingBox();
      assert.ok(Math.abs(bounds.width / bounds.height - 1.5) < 0.03);
      assert.equal(await cover.evaluate(img => getComputedStyle(img).objectFit), "contain");
      await page.screenshot({ path: `${out}/assets-fixture.png` });
      await page.setViewportSize({ width: 390, height: 844 });
      const filters = page.getByRole("button", { name: /^筛选/ });
      assert.equal(await filters.getAttribute("aria-expanded"), "false");
      assert.equal(await page.getByRole("button", { name: "素材排序" }).count(), 0);
      await filters.click();
      await page.getByRole("button", { name: "素材排序" }).waitFor();
      await page.getByRole("button", { name: /^类型(?: · |$)/ }).click();
      await page.getByRole("option", { name: "角色", exact: true }).click();
      await filters.click();
      assert.equal(await filters.innerText(), "筛选 · 1");
      await page.getByRole("button", { name: "角色图册" }).waitFor();
      assert.deepEqual(writes, []);
    },
  );
  await scenario("asset menus and references are usable for read-only members", async ({ page, writes }) => {
    await page.goto(base + "/projects/p/assets");
    const more = page.getByRole("button", { name: "Beta的更多操作", exact: true });
    await more.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menu").waitFor();
    assert.equal(await page.getByRole("menuitem", { name: "移入回收站" }).getAttribute("aria-disabled"), "true");
    await page.getByRole("menuitem", { name: "查看资料" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "查看Beta的 1 个引用镜头" }).click();
    await page.getByRole("tab", { name: "出场与镜头" }).waitFor();
    await page.getByRole("heading", { name: "第 1 场 · 内景 · " + scene.title }).waitFor();
    await page.getByText("1 个引用镜头", { exact: true }).click();
    const shot = page.getByRole("link", { name: /关窗/ });
    const href = new URL(await shot.getAttribute("href"), base);
    assert.equal(href.pathname, "/projects/p/shots");
    assert.equal(href.searchParams.get("shot"), "s1");
    assert.equal(href.searchParams.get("tab"), "refs");
    const back = new URL(page.url());
    back.searchParams.set("scene", scene.id);
    assert.equal(href.searchParams.get("return"), back.pathname + back.search);
    assert.match(await shot.innerText(), /镜头 1/);
    assert.match(await shot.innerText(), /使用第 2 版/);
    assert.doesNotMatch(await page.locator("main").innerText(), /SHOT1|浮动引用/);
    await page.goto(base + "/projects/p/assets?preview=b");
    await page.getByRole("heading", { name: "Beta", exact: true }).waitFor();
    await page.getByRole("link", { name: "返回角色与场景" }).click();
    await page.getByRole("link", { name: "打开 Beta" }).waitFor();
    assert.deepEqual(writes, []);
  }, { role: "viewer" });
  await scenario("one character profile covers scenes before and after shot creation", async ({ page, writes }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(base + "/projects/p/assets");
    await page.getByRole("link", { name: "打开 秦禹" }).click();
    const appearance = page.getByRole("button", { name: "本场形象", exact: true });
    await appearance.first().waitFor();
    assert.equal(await appearance.count(), 2);
    await page.getByText("2 个引用镜头", { exact: true }).click();
    await page.getByRole("link", { name: /低头赶路/ }).waitFor();
    await page.screenshot({ path: out + "/character-desktop.png" });
    await appearance.first().click();
    const dialog = page.getByRole("dialog", { name: "秦禹的本场形象" });
    await dialog.getByText("雨夜归途 · 第 1 场 · 外景 · 无名街道 - 夜", { exact: true }).waitFor();
    await dialog.getByLabel("本场画面描述").fill("围巾上沾着新雪。");
    assert.equal(await dialog.getByText("关联的项目素材", { exact: true }).count(), 0);
    await dialog.getByRole("button", { name: "保存本场设置" }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    await page.getByText("围巾上沾着新雪。", { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: out + "/character-mobile.png" });
    await appearance.first().click();
    assert.equal(await dialog.getByLabel("本场画面描述").inputValue(), "围巾上沾着新雪。");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: out + "/character-scene-mobile.png" });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(el => document.activeElement === el, await appearance.first().elementHandle());
    await appearance.nth(1).click();
    assert.notEqual(await dialog.getByLabel("本场画面描述").inputValue(), "围巾上沾着新雪。");
    assert.deepEqual(writes.map(w => w.path), ["/projects/p/scenes/night/elements/member"]);
  }, { catalog: [{ ...asset("actor", "秦禹"), representative_blob_hash: "hash4",
    summary: "二十三岁，身材壮硕，头发略显凌乱。常穿一件深色防寒服，习惯把围巾拉到下巴。" }] });
  await scenario("editing character details saves the name, description and tags together", async ({ page, writes }) => {
    await page.goto(base + "/projects/p/assets/actor?tab=info");
    await page.locator("#asset-name").fill("阿岚");
    await page.locator("#asset-summary").fill("站台的夜班值守员。");
    const tag = page.locator("#asset-tag");
    await tag.fill("雨夜");
    await tag.press("Enter");
    await page.getByRole("button", { name: "移除标签 雨夜" }).waitFor();
    await tag.fill("值守");
    assert.deepEqual(writes, []);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("tab", { name: "出场与镜头" }).waitFor();
    await page.reload();
    await page.getByRole("heading", { name: "阿岚", exact: true }).waitFor();
    await page.getByText("站台的夜班值守员。", { exact: true }).waitFor();
    await page.getByText("雨夜 · 值守", { exact: true }).waitFor();
    assert.deepEqual(writes.map(write => write.path), ["/projects/p/assets/actor/impact-preview", "/projects/p/assets/actor"]);
    assert.deepEqual(writes[1].body.tags, ["雨夜", "值守"]);
  }, { catalog: [asset("actor", "秦禹")] });
  await scenario("character pages show live task outcomes without replaying old failures", async ({ page }) => {
    const receipt = (id, status, error) => ({
      id, target_id: id, operation: "scene_breakdown", status, error, result: null,
    });
    let running = true;
    await page.route("**/creative-tool-tasks/recent", route => route.fulfill({ json: [
      receipt("recent", running ? "running" : "failed", running ? null : "刚才的任务失败"),
      receipt("older", "failed", "昨天的任务失败"),
    ] }));
    await page.goto(base + "/projects/p/assets/actor");
    await page.getByRole("link", { name: "查看进度" }).waitFor();
    assert.equal(await page.getByText("昨天的任务失败").count(), 0);
    running = false;
    await page.getByText("刚才的任务失败").waitFor();
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/creative-tool-tasks/recent")),
      page.reload(),
    ]);
    await page.getByRole("tab", { name: "出场与镜头" }).waitFor();
    assert.equal(await page.getByText(/昨天的任务失败|刚才的任务失败/).count(), 0);
  }, { catalog: [asset("actor", "秦禹")] });
  await scenario("gallery prioritizes artwork across pages and keeps the selected order within each group", async ({ page }) => {
    await page.goto(base + "/projects/p/assets");
    const button = name => page.getByRole("button", { name, exact: true });
    const open = name => page.getByRole("link", { name: "打开 " + name, exact: true });
    await open("角色01").waitFor();
    assert.equal(await open("角色49").count(), 0);
    await button("下一页").click();
    await open("角色49").waitFor();
    await button("图览").click();
    await page.getByRole("heading", { name: "角色49", exact: true }).waitFor();
    await page.getByRole("heading", { name: "暂无参考图 47", exact: true }).waitFor();
    await open("角色01").waitFor();
    assert.equal(await open("角色48").count(), 0);
    await page.getByRole("button", { name: /^素材排序 · / }).click();
    await page.getByRole("option", { name: "名称 Z → A", exact: true }).click();
    assert.equal(await page.getByRole("row").filter({ has: open("角色48") }).count(), 1);
    assert.equal(await open("角色01").count(), 0);
    await button("下一页").click();
    await open("角色01").waitFor();
    assert.equal(await open("角色49").count(), 0);
    await button("列表").click();
    await open("角色49").waitFor();
  }, {
    catalog: Array.from({ length: 49 }, (_, i) => ({
      ...asset("actor" + i, "角色" + String(i + 1).padStart(2, "0"), "draft", 49 - i),
      representative_blob_hash: i === 48 ? "hash4" : null,
    })),
  });
  await scenario("page selection preserves other pages and skips locked items", async ({ page, writes }) => {
    await page.goto(base + "/projects/p/assets");
    await page.getByRole("button", { name: "选择", exact: true }).click();
    const button = name => page.getByRole("button", { name, exact: true });
    await button("选择本页").click();
    await page.getByText("已选 48", { exact: true }).waitFor();
    await button("下一页").click();
    await button("选择本页").click();
    await page.getByText("已选 50", { exact: true }).waitFor();
    await button("取消本页选择").click();
    await page.getByText("已选 48", { exact: true }).waitFor();
    await button("选择全部匹配（50）").click();
    await page.getByText("已选 50", { exact: true }).waitFor();
    await button("移入回收站").click();
    const confirmation = page.getByRole("alertdialog", { name: "将 50 项移入回收站？" });
    await confirmation.getByText("可在「素材 → 回收站」恢复。", { exact: true }).waitFor();
    await confirmation.getByRole("button", { name: "取消" }).click();
    await page.getByText("已选 50", { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, "/projects/p/assets/batch-delete/preview");
    assert.equal(new Set(writes[0].body.ids).size, 50);
    assert.ok(!writes[0].body.ids.includes("entity51"));
  }, {
    catalog: Array.from({ length: 51 }, (_, i) => asset("entity" + (i + 1), "旅人 " + (i + 1), i === 50 ? "locked" : "draft")),
  });
  await scenario("creating a prop outside the filter opens its details and preserves the list", async ({ page, writes }) => {
    await page.goto(base + "/projects/p/assets");
    const button = (name) => page.getByRole("button", { name, exact: true });
    await button("角色").click();
    const search = page.getByRole("searchbox", { name: "搜索名称" });
    await search.fill("Alpha");
    await page.getByRole("status").filter({ hasText: /^共 1 项$/ }).waitFor();
    await button("新建").click();
    const dialog = page.getByRole("dialog", { name: "新建" });
    await dialog.getByRole("button", { name: /^类型(?: · |$)/ }).click();
    await page.getByRole("option", { name: "道具", exact: true }).click();
    await dialog.getByRole("textbox", { name: "名称", exact: true }).fill("铜铃");
    await Promise.all([
      page.getByRole("status").filter({ hasText: "已创建「铜铃」" }).waitFor(),
      dialog.getByRole("button", { name: "创建", exact: true }).click(),
    ]);
    await page.getByRole("heading", { name: "铜铃", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/projects/p/assets/created-prop");
    const editableName = page.getByRole("textbox", { name: "名称", exact: true });
    assert.equal(await editableName.inputValue(), "铜铃");
    assert.ok(await editableName.isEditable());
    await page.getByRole("link", { name: "返回角色与场景", exact: true }).click();
    await page.getByRole("status").filter({ hasText: /^共 1 项$/ }).waitFor();
    assert.equal(await search.inputValue(), "Alpha");
    assert.equal(await button("角色").getAttribute("aria-pressed"), "true");
    const rows = page.getByRole("row").filter({ has: page.getByRole("link", { name: /^打开 / }) });
    assert.equal(await rows.count(), 1);
    assert.match(await rows.innerText(), /Alpha/);
    assert.deepEqual(writes, [{ path: "/projects/p/assets", body: { name: "铜铃", type: "prop", tags: [], metadata: {} } }]);
  }, { allowCreate: true });
  await scenario("asset errors and retry", async ({ page, setBroken }) => {
    setBroken("/assets");
    await page.goto(`${base}/projects/p/assets`);
    await page.getByRole("alert").waitFor();
    assert.equal(
      await page.getByRole("status").filter({ hasText: "素材数量暂不可用" }).count(),
      1,
    );
    setBroken("");
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page
      .getByRole("link", { name: "打开 Beta", exact: true })
      .waitFor();
  });
  await scenario(
    "storyboard reading, arriving frames, picture board, editor and mobile",
    async ({ page, requests, writes }) => {
      await page.goto(`${base}/projects/p/storyboard`);
      const list = page.getByRole("list", { name: "镜头清单" });
      await list.waitFor();
      await list.getByText("温岚", { exact: false }).waitFor();
      await page.route("**/projects/p/scenes/s/shots", route => route.fulfill({ json: [
        { ...shots[0], selected_generation_id: "g1", selected_media: { type: "image", blob_hash: "h1" } },
        shots[1],
      ] }));
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await list.locator("img").waitFor();
      assert.equal(await page.getByRole("tab", { name: "清单", exact: true }).getAttribute("aria-selected"), "true");
      assert.ok(!requests.some(path => path.includes("generations?target_type=shot")));
      assert.ok(
        !requests.some(
          (p) =>
            p.includes("deleted-scene") ||
            p.includes("removed-novel") ||
            p.includes("removed-chapter"),
        ),
      );
      await page.getByRole("tab", { name: "画板", exact: true }).click();
      await page
        .getByRole("button", { name: "快速预览 镜头 1", exact: true })
        .first()
        .click();
      await page.getByRole("dialog").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "编辑", exact: true }).click();
      await page.getByLabel("镜头标题").first().waitFor();
      await page.getByRole("tab", { name: "清单", exact: true }).click();
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.screenshot({
        path: `${out}/storyboard-mobile.png`,
        fullPage: true,
      });
      assert.deepEqual(writes, []);
    },
  );
  await scenario("storyboard prompt editing, shot references and video handoff", async ({ page, writes }) => {
    const shot = { ...shots[0], title: "风雨街口", selected_generation_id: "g1",
      selected_media: { type: "video", blob_hash: "street-film" },
      references: [{ name: "温岚", kind: "character", source: "asset" },
        { name: "雨夜街景", kind: "video", source: "media" }], storyboard: { duration_sec: 5 } };
    const edits = [];
    let rejected = false;
    await page.route("**/api/v1/projects/p/scenes/s/shots", route => route.fulfill({ json: [shot] }));
    await page.route("**/api/v1/projects/p/shots", route => route.fulfill({ json: [shot] }));
    await page.route("**/api/v1/projects/p/shots/s1", route => {
      if (route.request().method() === "PATCH") {
        if (rejected) return route.fulfill({ status: 503, json: { error: { message: "保存失败" } } });
        const edit = route.request().postDataJSON();
        edits.push(edit);
        Object.assign(shot.storyboard, edit.storyboard);
      }
      return route.fulfill({ json: shot });
    });
    await page.route("**/api/**/blobs/street-film*", async route => {
      const flavor = new URL(route.request().url()).searchParams.toString();
      return route.fulfill({ response: await page.request.get(base + "/media/home-reference-updream." +
        (flavor.includes("thumbnail") ? "jpg" : "mp4")) });
    });
    await page.route("**/shots/s1/compose-prompt*", route => route.fulfill({ json: {
      final_prompt: shot.storyboard.motion_prompt || "", parts: [], overridden: false,
    } }));
    await page.goto(base + "/projects/p/storyboard");
    await page.getByRole("tab", { name: "编辑", exact: true }).click();
    const row = page.locator(".storyboard-shot-editor").first();
    const duration = row.getByLabel("镜头预计时长");
    await duration.fill("-1");
    await duration.press("Enter");
    await row.getByRole("alert").waitFor();
    assert.equal(edits.length, 0);
    await duration.fill("6.5");
    await duration.press("Enter");
    await page.waitForFunction(() => !document.querySelector(".storyboard-duration input").disabled);
    assert.equal(edits.length, 1);
    assert.equal(edits[0].storyboard.duration_sec, 6.5);
    const video = row.locator("video");
    await video.waitFor();
    const playback = await video.evaluate(async el => {
      el.muted = true;
      await el.play();
      const result = !el.paused;
      el.pause();
      return result;
    });
    assert.equal(playback, true);
    assert.match(await row.getByRole("link", { name: /雨夜街景/ }).getAttribute("href"), /ref=media/);
    await row.getByRole("button", { name: "生成提示词", exact: true }).click();
    const prompt = row.getByRole("textbox", { name: "视频提示词" });
    await page.waitForFunction(el => el.value === "优化后的画面", await prompt.elementHandle());
    assert.equal(writes.at(-1).body.target_id, shot.id);
    assert.equal(writes.at(-1).body.media_type, "video");
    const oversized = "景".repeat(40000) + "最后一帧";
    await prompt.fill(oversized);
    assert.equal(await prompt.inputValue(), oversized);
    assert.ok(await row.getByRole("button", { name: "保存提示词" }).isDisabled());
    assert.ok(await row.getByRole("button", { name: "生成视频", exact: true }).isDisabled());
    await prompt.fill("温岚沿雨夜街口前行，侧前方中景跟拍。");
    await row.getByRole("tab", { name: "图片提示词" }).click();
    assert.equal(await row.getByRole("textbox", { name: "图片提示词" }).inputValue(), "");
    await row.getByRole("tab", { name: "视频提示词" }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: out + "/storyboard-editor-desktop.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await row.scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: out + "/storyboard-editor-mobile.png" });
    rejected = true;
    await row.getByRole("button", { name: "生成视频", exact: true }).click();
    await page.getByText(/保存失败/).last().waitFor();
    assert.equal(await prompt.inputValue(), "温岚沿雨夜街口前行，侧前方中景跟拍。");
    rejected = false;
    await row.getByRole("button", { name: "生成视频", exact: true }).click();
    await page.waitForURL("**/shots?**media=video**");
    assert.equal(edits.at(-1).storyboard.motion_prompt, "温岚沿雨夜街口前行，侧前方中景跟拍。");
    await page.getByPlaceholder("温岚沿雨夜街口前行，侧前方中景跟拍。").waitFor();
    assert.ok(!writes.some(w => w.path.endsWith("/generate")));
  });
  await scenario("draft the scene brief, inspect source passages, and reconcile another editor before saving", async ({ page }) => {
    const result = { brief: "", shots, outputs: [], clips: [], untracked_outputs: 0 };
    const expected = "路口从黄昏过渡到暮蓝，冷光来自窗外，落在人物右侧。";
    const citation = "她关窗时，日光只剩窗框末端的一线。";
    let saves = 0;
    await page.route("**/projects/p/scenes/s/visuals", async route => {
      if (route.request().method() === "PUT") {
        saves++;
        const data = route.request().postDataJSON();
        if (data.previous !== result.brief) return route.fulfill({ status: 409,
          json: { error: { code: "VERSION_CONFLICT", message: "其他人已更新场景设定" } } });
        result.brief = data.brief;
      }
      return route.fulfill({ json: result });
    });
    let finishRequest;
    await page.route("**/projects/p/prompts/optimize", async route => {
      const data = route.request().postDataJSON();
      assert.equal(data.target_type, "scene");
      assert.equal(data.target_id, scene.id);
      assert.equal(data.prompt, "");
      await new Promise(resolve => { finishRequest = resolve; });
      return route.fulfill({ json: { prompt: expected, assumptions: ["暮蓝色作为本场的美术选择。"],
        source_evidence: [{ kind: "novel", title: "窗边的告别", locator: "第一章 · 第 3 段", excerpt: citation }] } });
    });
    await page.goto(base + "/projects/p/storyboard");
    await page.getByRole("button", { name: "场次操作" }).click();
    await page.getByRole("menuitem", { name: "本场设定" }).click();
    const dialog = page.getByRole("dialog", { name: "本场光线与环境" });
    const draft = dialog.getByRole("textbox", { name: "本场光线与环境" });
    const oversized = "光".repeat(4000) + "🌙最后一束光";
    await draft.fill(oversized);
    assert.equal(await draft.inputValue(), oversized);
    await dialog.getByText("共 4006 字，最多 4000 字。请缩短 6 字后继续。").waitFor();
    assert.ok(await dialog.getByRole("button", { name: "优化本场设定" }).isDisabled());
    assert.ok(await dialog.getByRole("button", { name: "保存本场设定" }).isDisabled());
    await draft.fill("");
    const pending = page.waitForRequest("**/projects/p/prompts/optimize");
    await dialog.getByRole("button", { name: "根据剧情起草" }).click();
    await pending;
    await draft.fill("记住窗户的位置。");
    finishRequest();
    const conflict = page.getByRole("dialog", { name: "草稿已更新" });
    await conflict.getByRole("button", { name: "采用建议" }).click();
    assert.equal(await draft.inputValue(), expected);
    assert.equal(saves, 0);
    await dialog.getByRole("button", { name: "本次创作依据" }).click();
    const sources = page.getByRole("dialog", { name: "本次创作依据" });
    await sources.getByText(citation).waitFor();
    await sources.getByText("第一章 · 第 3 段").waitFor();
    await sources.getByText("暮蓝色作为本场的美术选择。").waitFor();
    await sources.getByRole("button", { name: "关闭" }).click();
    await dialog.getByText("沿用此设定的镜头 · 2").click();
    await dialog.getByText(shots[0].title).waitFor();
    result.brief = "同事保存的环境设定。";
    await dialog.getByRole("button", { name: "保存本场设定" }).click();
    await dialog.getByText(result.brief).waitFor();
    assert.equal(await draft.inputValue(), expected);
    await dialog.getByRole("button", { name: "已核对最新版本" }).click();
    await dialog.getByRole("button", { name: "保存本场设定" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(result.brief, expected);
    assert.equal(saves, 2);
  });
  await scenario("the prompt writer follows the chosen clip duration, frame roles and long draft", async ({ page, writes }) => {
    await page.route("**/projects/p/providers", route => route.fulfill({ json: [{
      id: "vid", provider_name: "video-test", display_name: "Video", kind: "generation", enabled: true,
      config: { modality: "video", is_default: true }, capabilities: { modalities: ["video"] },
    }] }));
    await page.route("**/providers/video-test/capabilities", route => route.fulfill({ json: {
      modalities: ["video"], features: ["first_frame", "last_frame"], max_reference_images: 2,
      param_schema: { duration: { enum: [5, 12] }, resolution: { enum: ["720P"] } },
    } }));
    await page.goto(base + "/tests/fixtures/generation-panel.html?shot=1&target=s1");
    async function select(label, option) {
      await page.getByRole("button", { name: new RegExp("^" + label + " ·") }).click();
      await page.getByRole("option", { name: option, exact: true }).click();
    }
    const editor = page.getByRole("textbox", { name: "本次生成指令" });
    const long = "月光落在窗台。".repeat(2200) + "最后一帧保留门廊的倒影。";
    const oversized = "景".repeat(40000) + "🌙末帧";
    await editor.fill(oversized);
    await page.getByText("共 40003 字，最多 40000 字。请缩短 3 字后继续。").waitFor();
    assert.ok(await page.getByRole("button", { name: "优化提示词", exact: true }).isDisabled());
    await page.reload();
    assert.equal(await editor.inputValue(), oversized);
    await editor.fill(long);
    await page.getByRole("button", { name: "本次调整" }).click();
    await select("时长（秒）", "12");
    await select("清晰度", "720P");
    await select("首帧图片", "方案 3");
    await select("尾帧图片", "方案 3");
    await page.getByRole("button", { name: "优化提示词", exact: true }).click();
    await page.getByRole("button", { name: "本次创作依据" }).waitFor();
    const request = writes.find(w => w.path.endsWith("/prompts/optimize")).body;
    assert.equal(request.prompt, long);
    assert.equal(request.duration_seconds, 12);
    assert.equal(request.resolution, "720P");
    assert.deepEqual(request.references, [{ kind: "generation", id: "g1", role: "first_last_frame" }]);
  });
  await scenario("a legacy shared shot prompt remains explicit and editable", async ({ page }) => {
    const shot = { ...shots[0], prompt_override: "已确认的共用提示词" };
    const edits = [];
    await page.route("**/projects/p/scenes/s/shots", route => route.fulfill({ json: [shot] }));
    await page.route("**/projects/p/shots/s1", route => {
      const edit = route.request().postDataJSON();
      edits.push(edit);
      Object.assign(shot, edit);
      return route.fulfill({ json: shot });
    });
    await page.goto(base + "/projects/p/storyboard");
    await page.getByRole("tab", { name: "编辑", exact: true }).click();
    const row = page.locator(".storyboard-shot-editor").first();
    await row.getByText(/修改会同时用于图片和视频/).waitFor();
    const video = row.getByRole("textbox", { name: "视频提示词" });
    assert.equal(await video.inputValue(), shot.prompt_override);
    await video.fill("使用微弱的侧光。");
    await row.getByRole("button", { name: "保存提示词" }).click();
    await row.getByRole("button", { name: "保存提示词" }).waitFor({ state: "hidden" });
    await row.getByRole("tab", { name: "图片提示词" }).click();
    assert.equal(await row.getByRole("textbox", { name: "图片提示词" }).inputValue(), "使用微弱的侧光。");
    assert.deepEqual(edits, [{ prompt_override: "使用微弱的侧光。" }]);
  });
  await scenario("read-only storyboard members can use both reading views", async ({ page, writes }) => {
    await page.goto(`${base}/projects/p/storyboard`);
    await page.getByRole("list", { name: "镜头清单" }).waitFor();
    await page.getByRole("tab", { name: "画板" }).click();
    await page.getByRole("button", { name: "快速预览 镜头 1" }).click();
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("tab", { name: "编辑", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "新建镜头", exact: true }).count(), 0);
    assert.deepEqual(writes, []);
  }, { role: "viewer" });
  await scenario(
    "visual optimizer, explicit adoption and version comparison",
    async ({ page, writes }) => {
      await page.goto(`${base}/tests/fixtures/generation-panel.html`);
      await page.getByRole("button", { name: "提示词工具", exact: true }).click();
      await page
        .getByRole("button", { name: "高级优化", exact: true })
        .click();
      const oversized = "窗".repeat(40000) + "屋外落雪";
      const original = page.getByLabel("原始想法");
      await original.fill(oversized);
      assert.equal(await original.inputValue(), oversized);
      assert.ok(await page.getByRole("button", { name: "生成优化建议", exact: true }).isDisabled());
      await original.fill("一个人物站在窗边");
      await page.getByRole("button", { name: "结合参考", exact: true }).click();
      assert.ok(
        await page
          .getByRole("button", { name: "生成优化建议", exact: true })
          .isDisabled(),
      );
      await page
        .getByRole("button", { name: "方案 3 · 已采用", exact: true })
        .click();
      await page
        .getByRole("button", { name: "生成优化建议", exact: true })
        .click();
      await page.getByLabel("优化结果", { exact: true }).waitFor();
      const edited = page.getByLabel("优化结果", { exact: true });
      const result = await edited.inputValue();
      await edited.fill(oversized);
      assert.equal(await edited.inputValue(), oversized);
      assert.ok(await page.getByRole("button", { name: "采用到生成指令", exact: true }).isDisabled());
      await edited.fill(result);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].body.references, [
        { kind: "generation", id: "g1" },
      ]);
      await page
        .getByRole("button", { name: "采用到生成指令", exact: true })
        .click();
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.ok(!writes.some((w) => w.path.endsWith("/generate")));
      await page.getByLabel("加入比较 · 方案 3", { exact: true }).check();
      await page.getByLabel("加入比较 · 方案 2", { exact: true }).check();
      assert.ok(
        await page.getByLabel("加入比较 · 方案 1", { exact: true }).isDisabled(),
      );
      await page
        .getByRole("button", { name: "比较版本 (2/2)", exact: true })
        .click();
      await page.getByRole("dialog", { name: "图片版本比较" }).waitFor();
      await page.screenshot({ path: `${out}/version-compare.png` });
      const choose = page
        .getByRole("dialog", { name: "图片版本比较" })
        .getByRole("button", { name: "用作通用参考图", exact: true });
      await choose.click();
      const confirmation = page.getByRole("alertdialog", { name: "更换当前采用版本？" });
      const adopted = page.waitForResponse(response =>
        new URL(response.url()).pathname === "/api/v1/projects/p/generations/g2/select" && response.ok());
      await confirmation.getByRole("button", { name: "确定", exact: true }).click();
      await adopted;
      await page
        .getByRole("dialog")
        .getByText("Version 2", { exact: true })
        .waitFor();
      assert.ok(
        writes.some((w) => w.path === "/projects/p/generations/g2/select"),
      );
    },
  );
  await writeFile(
    `${out}/regression.json`,
    JSON.stringify({ passed: true, results }, null, 2),
  );
  console.log(JSON.stringify({ passed: true, results }));
} finally {
  await browser.close();
}
