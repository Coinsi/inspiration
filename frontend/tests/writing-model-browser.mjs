import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = process.env.MOBILE_WEBKIT === "1" ? await webkit.launch() : await chromium.launch({ channel: "chrome" });
const base = process.env.APP_URL || "http://127.0.0.1:5173";
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 820 }, reducedMotion: "reduce" });
    const fixture = await installMobileFixture(context, { theme: width === 390 ? "dark" : "light" });
    const models = [
      ["main-text", "GPT Text", "llm"], ["creative-editor", "Claude Editor", "llm"],
      ["image-channel", "Image Only", "generation"],
    ].map(([provider_name, display_name, kind], index) => ({
      id: provider_name, provider_name, display_name, kind, enabled: true, capabilities: {},
      config: { is_default: index === 0, modality: kind === "llm" ? "text" : "image" },
    }));
    const novel = { id: "test-novel", title: "第一部作品", chapter_count: 1, created_at: new Date().toISOString() };
    const chapter = { id: "09119a73-8141-4b8d-9447-790cd1debb35", title: "第一章", ordinal: 1, content: "清晨的窗户映出一缕阳光。", word_count: 13 };
    const api = "**/api/v1/projects/" + projectId;
    await context.route(api + "/providers", r => r.fulfill({ json: models }));
    await context.route(api + "/novels", r => r.fulfill({ json: [novel] }));
    await context.route(api + "/novels/test-novel/directory-page?**", r => r.fulfill({ json: { ...novel, chapters: [chapter], total: 1, matched: 1, page: 0, focus_id: chapter.id, previous_id: null, next_id: null } }));
    await context.route(api + "/chapters/" + chapter.id, r => r.fulfill({ json: chapter }));
    await context.route(api + "/chapters/" + chapter.id + "/script-task", r => r.fulfill({ body: "null", contentType: "application/json" }));
    const submissions = [];
    await context.route(api + "/script-tasks*", r => {
      submissions.push(r.request().postDataJSON());
      return r.fulfill({ status: 202, json: { id: "queued-task", chapter_id: chapter.id, status: "queued" } });
    });
    const errors = [];
    for (const selection of ["default", "explicit", "restore"]) {
      // Let the previous submission finish rendering the queued task in its own tab.
      const page = await context.newPage();
      page.on("pageerror", err => errors.push(err.message));
      await page.goto(base + "/projects/" + projectId + "/narrative?novel=test-novel&chapter=" + chapter.id);
      const button = page.getByRole("button", { name: /生成剧本/ }).first();
      const selector = page.getByRole("button", { name: /^选择生成模型/ });
      if (selection !== "default") {
        await selector.click();
        assert.equal(await page.getByRole("option", { name: /Image Only/ }).count(), 0);
        if (process.env.ARTIFACT_DIR) {
          await mkdir(process.env.ARTIFACT_DIR, { recursive: true });
          await page.screenshot({ path: join(process.env.ARTIFACT_DIR, "writing-model-" + width + ".png") });
        }
        await page.getByRole("option", { name: /Claude Editor/ }).click();
        if (selection === "restore") {
          await selector.click();
          await page.getByRole("option", { name: /使用默认模型/ }).click();
        }
      }
      const received = page.waitForResponse(r => r.url().includes("/script-tasks") && r.request().method() === "POST");
      await button.click();
      await received;
      await page.waitForLoadState("networkidle");
      assert.equal(submissions.at(-1).chapter_id, chapter.id);
      assert.equal(submissions.at(-1).model_provider, selection === "explicit" ? "creative-editor" : undefined);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(fixture.blockedWrites, []);
    console.log("PASS", width, "chapter adaptation default / explicit / restore");
    await context.close();
  }
} finally {
  await browser.close();
}
