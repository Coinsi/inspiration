import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const base = (process.env.APP_URL || "http://127.0.0.1:5173") + "/projects/" + projectId;
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const fixture = await installMobileFixture(context, { theme: width === 390 ? "dark" : "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const canvases = Array.from({ length: 52 }, (_, i) => ({
      id: i === 51 ? "canvas-1" : "board-" + i, name: i === 51 ? "开场创意画布" : "分镜设计 " + (i + 1),
      node_count: i + 2, edge_count: i + 1, excerpt: "街灯下，两个人在末班车前告别。",
      revision: i, updated_at: "2026-11-01T09:00:00Z",
    }));
    const timelines = [{ id: "timeline-1", name: "黎明之前", clip_count: 4, poster_hash: "fixture-image", updated_at: "2026-11-02T11:00:00Z", created_at: "2026-11-01T09:00:00Z" }];
    await context.route("**/canvases?*", route => {
      const params = new URL(route.request().url()).searchParams;
      const start = Number(params.get("offset"));
      return route.fulfill({ json: canvases.filter(c => c.name.includes(params.get("q") || "")).slice(start, start + 51) });
    });
    await context.route("**/canvases", route => {
      const created = { ...route.request().postDataJSON(), id: "created-canvas", revision: 0 };
      canvases.unshift(created);
      return route.fulfill({ json: created });
    });
    await context.route("**/canvases/created-canvas", route => route.fulfill({ json: {
      ...canvases[0], document: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    } }));
    await context.route("**/timelines", route => {
      if (route.request().method() === "GET") return route.fulfill({ json: timelines });
      const created = { ...route.request().postDataJSON(), id: "created-timeline", clip_count: 0, updated_at: "2026-11-03T11:00:00Z" };
      timelines.unshift(created);
      return route.fulfill({ json: created });
    });
    await context.route("**/timelines/created-timeline/document", route => route.fulfill({ json: {
      revision: 0, items: [], subtitles: [], visuals: [], audio: [],
    } }));
    await page.goto(base + "/canvas");
    await page.getByRole("link", { name: /分镜设计 1 / }).waitFor();
    assert.ok(!fixture.requests.some(r => r.includes("/canvases/canvas-1")));
    if (process.env.ARTIFACT_DIR) {
      await mkdir(process.env.ARTIFACT_DIR, { recursive: true });
      await page.screenshot({ path: `${process.env.ARTIFACT_DIR}/canvas-${width}.png` });
    }
    await page.getByRole("button", { name: "列表视图" }).click();
    await page.reload();
    await page.getByRole("button", { name: "列表视图", pressed: true }).waitFor();
    await page.getByRole("button", { name: "下一页" }).click();
    await page.getByRole("link", { name: /开场创意画布/ }).waitFor();
    await page.getByLabel("搜索画布").fill("开场");
    await page.getByRole("link", { name: /开场创意画布/ }).click();
    await page.getByLabel("画布名称", { exact: true }).waitFor();
    await page.getByRole("button", { name: "画布列表", exact: true }).click();
    await page.getByRole("button", { name: "新建画布", exact: true }).click();
    await page.waitForURL("**/canvas?canvas=created-canvas");
    await page.getByLabel("画布名称", { exact: true }).waitFor();

    await page.goto(base + "/cuts");
    await page.getByRole("link", { name: /黎明之前/ }).waitFor();
    assert.ok(!fixture.requests.some(r => r.includes("/timelines/timeline-1/document")));
    await page.getByText("4 个画面片段").waitFor();
    await page.locator('main img[src*="fixture-image"]').waitFor();
    await page.getByRole("searchbox", { name: "搜索时间线" }).fill("不存在");
    await page.getByText("没有找到匹配的时间线").waitFor();
    await page.getByRole("searchbox", { name: "搜索时间线" }).fill("");
    await page.getByRole("link", { name: /黎明之前/ }).click();
    await page.getByLabel("工作时间线").waitFor();
    await page.getByRole("button", { name: "时间线列表", exact: true }).click();
    await page.getByRole("button", { name: "新建时间线", exact: true }).click();
    await page.getByLabel("时间线名称", { exact: true }).fill("预告片");
    await page.getByLabel("时间线名称", { exact: true }).press("Enter");
    await page.waitForURL("**/cuts?timeline=created-timeline");
    await page.goto(base + "/cuts?timeline=timeline-1&work=work-1");
    await page.getByLabel("工作时间线").waitFor();
    assert.ok(page.url().endsWith("timeline=timeline-1&work=work-1"));
    await page.getByRole("button", { name: "时间线列表", exact: true }).click();
    await page.getByRole("link", { name: /预告片/ }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.ARTIFACT_DIR)
      await page.screenshot({ path: `${process.env.ARTIFACT_DIR}/cuts-${width}.png` });
    assert.deepEqual(errors, []);
    console.log("Passed list, search, pagination, create, open, return and deep link at " + width + "px");
    await context.close();
  }
} finally {
  await browser.close();
}
