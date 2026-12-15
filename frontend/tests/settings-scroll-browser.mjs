// Exercises native wheel scrolling against the real account dialog. API data stays in the browser.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture } from "./helpers/mobile-fixture.mjs";

const pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = process.env.MOBILE_WEBKIT === "1" ? await pw.webkit.launch() : await pw.chromium.launch({ channel: "chrome" });
const base = process.env.APP_URL || "http://127.0.0.1:5173";
const out = resolve(process.env.ARTIFACT_DIR || "test-results/settings-scroll");
await mkdir(out, { recursive: true });
const cases = [];
const providers = Array.from({ length: 22 }, (_, i) => ({
  id: "studio-" + i, name: i === 0 ? "OpenAI" : "Studio " + i, icon: "openai",
  endpoint: "https://studio-" + i + ".example.test", enabled: true, revision: 1,
  routes: [{ modality: "image", protocol: "gpt_image", sdk_provider: "openai" }],
}));

function readScroll() {
  const body = document.querySelector(".studio-modal-panel > :last-child");
  const list = document.querySelector(".provider-directory-list");
  return { modal: body.scrollTop, modalMax: body.scrollHeight - body.clientHeight,
    list: list.scrollTop, listMax: list.scrollHeight - list.clientHeight, page: window.scrollY };
}

try {
  for (const [mode, width, height] of [["desktop", 1440, 700], ["compact", 390, 600], ["maximized", 1440, 560]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    const fixture = await installMobileFixture(context, { theme: "light" });
    await context.route("**/api/v1/model-provider-templates", route => route.fulfill({ json: providers }));
    // Give the underlying page real wheel travel so that background leakage is observable.
    await context.route("**/api/v1/projects", route => route.fulfill({ json: Array.from({ length: 16 }, (_, i) => ({
      id: "project-" + i, name: "测试项目 " + i, code: "P" + i, created_at: "2026-01-01T00:00:00Z",
    })) }));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(base + "/projects");
    await page.waitForFunction(() => document.scrollingElement.scrollHeight > innerHeight + 200);
    await page.getByRole("button", { name: "用户菜单", exact: true }).click();
    await page.getByRole("menuitem", { name: "个人设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "个人设置" });
    await dialog.getByRole("button", { name: "模型服务" }).click();
    if (mode === "maximized") await dialog.getByRole("button", { name: "最大化" }).click();
    const purpose = dialog.getByRole("button", { name: "图片生成", exact: true });
    await purpose.click();
    const search = dialog.getByRole("searchbox", { name: "搜索服务商" });
    const list = dialog.locator(".provider-directory-list");
    await list.getByRole("button", { name: "OpenAI" }).waitFor();
    const body = dialog.locator(":scope > :last-child");

    // Aim at a visible pixel without locator.hover() scrolling anything into view.
    async function wheel(name, target, dy, owner, { outerTop = 0, listAtEnd = false } = {}) {
      await body.evaluate((el, top) => { el.scrollTop = top; }, outerTop);
      await list.evaluate((el, atEnd) => { el.scrollTop = atEnd ? el.scrollHeight : 0; }, listAtEnd);
      const point = await target.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const viewport = el.closest(".studio-modal-panel").lastElementChild.getBoundingClientRect();
        const x = (rect.left + rect.right) / 2;
        const y = (Math.max(rect.top, viewport.top) + Math.min(rect.bottom, viewport.bottom)) / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, hitsTarget: el.contains(hit), row: hit?.closest(".provider-choice")?.textContent };
      });
      assert.ok(point.hitsTarget, mode + " / " + name + " target is outside the visible dialog");
      if (target === list) assert.ok(point.row, "Pointer should be over a provider choice");
      await page.mouse.move(point.x, point.y);
      const before = await page.evaluate(readScroll);
      await page.mouse.wheel(0, dy);
      if (owner !== "boundary") {
        await page.waitForFunction(({ owner, value, dy }) => {
          const el = document.querySelector(owner === "modal" ? ".studio-modal-panel > :last-child" : ".provider-directory-list");
          return (el.scrollTop - value) * Math.sign(dy) > 0;
        }, { owner, value: before[owner], dy }, { timeout: 1200 }).catch(err => {
          if (err.name !== "TimeoutError") throw err;
        });
      }
      // Wheel is delivered asynchronously, including gestures against a hard boundary.
      await page.waitForTimeout(180);
      const after = await page.evaluate(readScroll);
      const passed = after.page === before.page && (owner === "boundary"
        ? after.modal === before.modal && after.list === before.list
        : (after[owner] - before[owner]) * Math.sign(dy) > 0);
      cases.push({ mode, name, owner, row: point.row, before, after, passed });
      console.log(passed ? "PASS" : "FAIL", mode, name, [before.list, before.modal], "->", [after.list, after.modal]);
    }

    await wheel("purpose tab", purpose, 120, "modal");
    await wheel("search", search, 120, "modal");
    const { listMax } = await page.evaluate(readScroll);
    await wheel("provider rows", list, 140, listMax > 1 ? "list" : "modal");
    if (listMax > 1) {
      await wheel("rows at list bottom", list, 120, "modal", { listAtEnd: true });
      await wheel("rows at list top", list, -120, "modal", { outerTop: 70 });
      await search.fill("OpenAI");
      assert.equal(await list.getByRole("button").count(), 1);
      assert.equal((await page.evaluate(readScroll)).listMax, 0);
      await wheel("single matching row", list, 120, "modal");
      await search.fill("");
    }
    await wheel("modal upper boundary", purpose, -160, "boundary");
    await wheel("modal lower boundary", body, 160, "boundary", {
      outerTop: (await page.evaluate(readScroll)).modalMax, listAtEnd: true,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(fixture.blockedWrites, []);
    await context.close();
  }
} finally {
  await browser.close();
  await writeFile(resolve(out, "report.json"), JSON.stringify({ base, cases }, null, 2));
}
assert.deepEqual(cases.filter(test => !test.passed).map(test => test.mode + " / " + test.name), []);
