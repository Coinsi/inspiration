// Actual workbench with deterministic catalog pages. Every route is loopback or intercepted.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/conversation-objects");
const prefix = "/projects/" + projectId;
const url = (process.env.APP_URL || "http://127.0.0.1:5173") + prefix + "/workbench";
const tide = "归潮 · 夜航前的最后一盏灯";
const group = {
  script: Array.from({ length: 25 }, (_, i) => ({
    id: "script-" + i, name: i === 24 ? tide : "剧本第 " + (i + 1) + " 集", blocks: i + 30, scenes: 6,
  })),
  scene: [{ id: "scene", name: "灯塔内景", script: tide, description: "守塔人的来信" }],
  shot: Array.from({ length: 25 }, (_, i) => ({
    id: "shot-" + i, name: "海港薄雾 " + (i + 1), image: "fixture-image", script: tide,
    scene: "第 " + (i + 1) + " 场", description: "长焦镜头从雾里的灯塔缓缓摇向防波堤。".repeat(4),
  })),
  asset: [{ id: "asset", name: "沈船长", category: "character" }],
  setting: [{ id: "setting", name: "旧港口", category: "地理", novel: "海雾", description: "潮水退去后的黑色礁石" }],
  novel: [{ id: "novel", name: "海雾" }],
};
const counts = Object.fromEntries(Object.entries(group).map(([key, rows]) => [key, rows.length]));
async function run(width, height, theme) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 768,
    hasTouch: width < 768, reducedMotion: "reduce" });
  const fixture = await installMobileFixture(context, { theme });
  const pages = [], batches = [], errors = [];
  await context.route("**" + prefix + "/conversations/objects**", async route => {
    const req = route.request(), uri = new URL(req.url()), params = uri.searchParams;
    assert.equal(req.method(), "GET");
    if (uri.pathname.endsWith("/labels")) {
      const ids = params.getAll("ids");
      assert.ok(ids.length > 0 && ids.length <= 12);
      batches.push(ids);
      return route.fulfill({ json: Object.entries(group).flatMap(([kind, rows]) =>
        rows.filter(row => ids.includes(row.id)).map(({ id, name }) => ({ kind, id, name }))) });
    }
    const { kind, q = "", after, source_id, totals } = Object.fromEntries(params);
    pages.push({ kind, q, after, source_id, totals });
    const all = group[kind].filter(row => row.name.includes(q));
    const start = after ? all.findIndex(row => row.id === after) + 1 : 0;
    const items = all.slice(start, start + 24);
    return route.fulfill({ json: {
      items, next_after: start + 24 < all.length ? items.at(-1).id : null, counts: totals ? counts : undefined,
    } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", err => errors.push(err.message));
  try {
    await page.goto(url);
    const add = page.getByRole("button", { name: "添加内容", exact: true });
    await add.waitFor();
    const initial = fixture.requests.length;
    assert.deepEqual(pages, []);
    await add.click();
    await page.getByRole("menuitem").filter({ hasText: "剧本" }).click();
    const dialog = page.getByRole("dialog");
    const rows = dialog.locator(".conversation-object-row");
    const tab = title => dialog.getByRole("tab", { name: new RegExp(title) }).click();
    const button = title => dialog.getByRole("button", { name: title, exact: true }).click();
    const select = title => rows.filter({ hasText: title }).first().click();
    const checkSize = async () => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    };
    await rows.nth(23).waitFor();
    assert.equal(pages.length, 1);
    assert.equal(pages[0].totals, "true");
    await button("下一页");
    await select(tide);
    assert.equal(pages.at(-1).after, "script-23");
    await tab("场次");
    await select("灯塔内景");
    await tab("分镜");
    await rows.nth(23).waitFor();
    await button("剧本或故事来源");
    await tab("小说");
    await select("海雾");
    await rows.nth(23).waitFor();
    assert.equal(pages.at(-1).source_id, "novel");
    const input = dialog.getByRole("searchbox", { name: "搜索创作内容" });
    await input.fill("海");
    await input.fill("海港");
    await input.fill("海港薄雾 23");
    await rows.nth(1).waitFor({ state: "detached" });
    await select("海港薄雾 23");
    assert.deepEqual(pages.filter(p => p.q).map(p => p.q), ["海港薄雾 23"]);
    await checkSize();
    await page.screenshot({ path: resolve(out, "picker-" + width + ".png") });
    await input.fill("");
    await tab("资产");
    await select("沈船长");
    await tab("设定");
    await select("旧港口");
    await button("确认选择");
    const chips = page.locator(".conversation-attachment");
    await chips.filter({ hasText: "海港薄雾 23" }).first().waitFor();
    assert.deepEqual(batches, [["asset", "scene", "script-24", "setting", "shot-22"]]);
    const legacy = fixture.requests.slice(initial).filter(request =>
      /\/(scripts|scenes|shots|assets|generations)(\b|\/)/.test(request));
    assert.deepEqual(legacy, []);
    const before = pages.length;
    await page.reload();
    await chips.filter({ hasText: "旧港口" }).first().waitFor();
    assert.equal(pages.length, before);
    assert.deepEqual(batches[1], batches[0]);
    assert.deepEqual(fixture.blockedWrites, []);
    assert.deepEqual(errors, []);
    console.log("PASS", width, "one page per action, filtered sources, 5 kinds, 1 label read after reload");
  } catch (error) {
    await page.screenshot({ path: resolve(out, "error-" + width + ".png") });
    console.error("Last pages", pages.slice(-3), errors.slice(-2));
    throw error;
  } finally { await context.close(); }
}

try {
  await mkdir(out, { recursive: true });
  await run(1440, 900, "light");
  await run(390, 844, "dark");
  await run(320, 700, "light");
} finally { await browser.close(); }
