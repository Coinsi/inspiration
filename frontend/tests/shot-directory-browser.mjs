// Display 48 adopted shots while intercepting every business read on loopback.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/shot-directory");
const project = "/projects/" + projectId;
const base = (process.env.APP_URL || "http://127.0.0.1:5173") + project;
const script = { id: "pilot", title: "逆流而上" };
const shots = Array.from({ length: 48 }, (_, i) => ({
  id: "s" + i, scene_id: "scene-1", ordinal: i + 1, code: "SH" + (i + 1),
  script_id: script.id, script_title: script.title, scene_title: "抵达港口", title: "渡口 · " + (i + 1),
  description: "沿着码头慢慢摇向海面。", production_status: "approved", prompt_override: null,
  selected_generation_id: "g" + i, storyboard: { duration_sec: 3 },
  selected_preview: { generation_id: "g" + i, type: "image", blob_hash: "fixture-image" },
}));

async function run(width, height) {
  const context = await browser.newContext({ viewport: { width, height },
    isMobile: width < 768, hasTouch: width < 768, reducedMotion: "reduce" });
  const fixture = await installMobileFixture(context);
  const calls = [], errors = [];
  await context.route("**" + project + "/shots**", route => {
    const req = route.request(), uri = new URL(req.url());
    if (req.isNavigationRequest()) return route.fallback();
    const params = Object.fromEntries(uri.searchParams);
    const path = uri.pathname.split(project).at(-1);
    assert.equal(req.method(), "GET");
    if (path === "/shots/s0/compose-prompt") return route.fulfill({ json: {
      final_prompt: "镜头沿着长堤，缓缓移向海面。", overridden: false, parts: [],
    } });
    if (path === "/shots") return route.fulfill({ json: shots });
    if (path === "/shots/sources") return route.fulfill({ json: [script] });
    if (path !== "/shots/choices") return route.fallback();
    calls.push(params);
    if (params.shot_id) {
      const current = shots.find(row => row.id === params.shot_id);
      return route.fulfill({ json: {
        items: current ? [{ ...current, scene_summary: "接船的少年在长堤等候。" }] : [], next_after: null,
      } });
    }
    const matching = shots.filter(row => row.title.includes(params.q || ""));
    const start = params.after ? matching.findIndex(row => row.id === params.after) + 1 : 0;
    const items = matching.slice(start, start + 30);
    return route.fulfill({ json: { items, total: matching.length,
      next_after: matching.length > start + 30 ? items.at(-1).id : null } });
  });
  await context.route("**" + project + "/scenes", route => route.fulfill({ json: [
    { id: "scene-1", code: "C1", title: "抵达港口", script_id: script.id, script_title: script.title,
      ordinal: 1, shot_count: 48, timed_shot_count: 48, planned_seconds: 144 },
    { id: "scene-2", code: "C2", title: "旧港", removed_from_script: true,
      ordinal: 2, shot_count: 1, timed_shot_count: 0, planned_seconds: 0 },
  ] }));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", err => errors.push(err.message));
  try {
    await page.goto(base + "/library?media=media-1&shot=s0");
    const trigger = page.locator(".material-shot-trigger");
    await trigger.getByText("渡口 · 1", { exact: true }).waitFor();
    assert.deepEqual(calls, [{ shot_id: "s0" }]);
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "把素材用到哪个镜头？" });
    const options = dialog.locator(".material-shot-option");
    await options.nth(29).waitFor();
    await dialog.getByRole("button", { name: "加载更多镜头" }).click();
    await options.nth(47).waitFor();
    assert.equal(calls.at(-1).after, "s29");
    await options.nth(47).click();
    await dialog.locator(".material-shot-inspect").getByText("渡口 · 48", { exact: true }).waitFor();
    await dialog.getByText("接船的少年在长堤等候。").waitFor();
    assert.equal(calls.at(-1).shot_id, "s47");
    const input = dialog.getByRole("searchbox", { name: "搜索镜头内容" });
    await input.fill("渡口 · 48");
    await options.nth(1).waitFor({ state: "detached" });
    await options.first().waitFor();
    assert.equal(calls.at(-1).q, "渡口 · 48");
    await page.screenshot({ path: resolve(out, "shot-choice-" + width + ".png") });
    await dialog.getByRole("button", { name: "使用这个镜头" }).click();
    await trigger.getByText("渡口 · 48", { exact: true }).waitFor();
    assert.equal(calls.filter(item => item.shot_id === "s47").length, 1);
    assert.equal(calls.length, 5);
    await page.goto(base + "/shots?shot=s0&tab=overview");
    await page.getByText("镜头沿着长堤，缓缓移向海面。", { exact: true }).waitFor();
    if (width >= 768) await page.locator(".shot-rail-thumb img").first().waitFor();
    else await page.locator("main img[src*='fixture-image']").first().waitFor();
    await page.locator(".shot-scope-heading").getByText(script.title, { exact: false }).first().waitFor({ state: "attached" });
    await page.screenshot({ path: resolve(out, "shot-list-" + width + ".png") });
    await page.goto(base + "/storyboard?scene=scene-1");
    await page.locator(".storyboard-scene-origin").first().waitFor({ state: "attached" });
    assert.ok((await page.locator(".storyboard-scene-origin").allTextContents()).some(text => text.includes(script.title)));
    const fanout = fixture.requests.filter(req => /\/scripts(\/[^/]+\/scenes)?(?:\?|$)|\/generations\?target_type=shot/.test(req));
    assert.deepEqual(fanout, []);
    assert.deepEqual(fixture.blockedWrites, []);
    assert.deepEqual(errors, []);
    console.log("PASS", width, "2 directory pages, detail reused, 48 chosen previews without history fan-out");
  } catch (error) {
    console.error(calls, errors.slice(-3), fixture.requests.slice(-8));
    await page.screenshot({ path: resolve(out, "error-" + width + ".png") });
    throw error;
  } finally { await context.close(); }
}
try {
  await mkdir(out, { recursive: true });
  await run(1440, 900);
  await run(390, 844);
} finally { await browser.close(); }
