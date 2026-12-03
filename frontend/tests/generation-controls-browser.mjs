import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const playwright = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = process.env.MOBILE_WEBKIT === "1"
  ? await playwright.webkit.launch()
  : await playwright.chromium.launch({ channel: "chrome" });
const base = process.env.APP_URL || "http://127.0.0.1:5173";

try {
  for (const [width, theme] of [[1440, "light"], [390, "dark"], [320, "light"]]) {
    const touch = width < 500;
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: touch, reducedMotion: "reduce" });
    const fixture = await installMobileFixture(context, { theme });
    await context.route("**/api/v1/projects/*/assets/asset-0", route => route.fulfill({ json: {
      id: "asset-0", type: "character", name: "街角摄影师", code: "CH01", status: "draft",
      tags: [], metadata: {}, summary: "", representative_blob_hash: null,
    } }));
    await context.route("**/creative-preferences", route => route.fulfill({ json: {
      revision: 1, image_count: 4, shot_count: 1, use_references: true, generation_guidance: "", assistant_guidance: "",
    } }));
    const model = "gpt-image-2.5-sunburst";
    const names = [model, ...Array.from({ length: 11 }, (_, i) => `摄影室图像模型 ${i + 1}`)];
    await context.route("**/providers", route => route.fulfill({
      json: names.map((name, i) => ({
        id: `image-${i}`, kind: "generation", enabled: true, display_name: name, provider_name: name,
        config: { modality: "image", is_default: i === 0 },
      })),
    }));
    await context.route("**/providers/*/capabilities", route => route.fulfill({ json: {
      modalities: ["image"], features: ["reference"], param_schema: {},
    } }));

    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${base}/projects/${projectId}/assets/asset-0?tab=gen`);
    const count = page.getByRole("group", { name: "图像数量", exact: true });
    const radios = count.getByRole("radio");
    await count.waitFor();
    assert.equal(await radios.count(), 4);
    assert.equal(await radios.nth(3).isChecked(), true);
    assert.equal(await page.getByRole("button", { name: /^生成类型/ }).count(), 0);
    const labels = count.locator("label");
    const rects = await labels.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().toJSON()));
    assert.ok(rects.every(rect => Math.abs(rect.top - rects[0].top) < 1));
    if (touch) {
      assert.ok(rects.every(rect => rect.width >= 44 && rect.height >= 44));
      await labels.first().tap();
    } else {
      await labels.first().click();
    }
    assert.equal(await radios.first().isChecked(), true);
    await radios.first().focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await radios.nth(1).isChecked(), true);
    const provider = page.getByRole("button", { name: /生成供应商/ });
    await provider.focus();
    await provider.press("ArrowDown");
    const list = page.getByRole("listbox");
    await list.waitFor();
    const search = page.getByRole("combobox");
    await search.fill("sunburst");
    assert.equal(await list.getByRole("option").count(), 1);
    // IME confirmation commits the composing text without activating an option.
    await search.dispatchEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true });
    assert.equal(await list.isVisible(), true);
    const bounds = await list.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    await page.getByRole("option", { name: model, exact: true }).click();
    assert.equal(await provider.evaluate(el => el === document.activeElement), true);
    assert.deepEqual(fixture.blockedWrites, []);
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px generation quantity, model selection and focus`);
    await context.close();
  }
} finally {
  await browser.close();
}
