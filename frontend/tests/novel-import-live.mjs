// Isolated browser/API/worker acceptance. IMPORT_BOOK may point at a local EPUB.
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const { base, project, token } = JSON.parse(
  await readFile(process.env.WRITING_TEST_SESSION, "utf8"),
);
assert.ok(["localhost", "127.0.0.1"].includes(new URL(base).hostname));
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const count = Number(process.env.IMPORT_CHAPTERS || 4223);
const book = process.env.IMPORT_BOOK || {
  name: "长篇导入验收.txt",
  mimeType: "text/plain",
  buffer: Buffer.from(
    Array.from(
      { length: count },
      (_, i) => `第${i + 1}章\n一位旅人走进第${i + 1}个村子。\n`,
    ).join("\n"),
  ),
};
const size =
  typeof book === "string" ? (await stat(book)).size : book.buffer.length;
const browser = await chromium.launch({ channel: "chrome" });
const url = base + "/projects/" + project + "/narrative";
let imported;
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 940 },
      isMobile: width === 390,
      hasTouch: width === 390,
    });
    await context.addInitScript((t) => {
      localStorage.setItem("inspiration_token", t);
      localStorage.setItem("inspiration_lang", "zh");
    }, token);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(90000);
      const errors = [],
        uploads = [],
        phases = new Map();
      let confirmBytes;
      const t = performance.now();
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("request", (r) => {
        if (r.method() === "POST" && /\/novel-imports\/.+\/file$/.test(r.url()))
          uploads.push(r.url());
        if (r.method() === "POST" && r.url().endsWith("/confirm"))
          confirmBytes = r.postDataBuffer()?.length || 0;
        if (r.url().endsWith("/novels/import"))
          errors.push("legacy full upload used for confirmation");
      });
      page.on("response", async (r) => {
        if (r.ok() && /\/novel-imports\//.test(r.url())) {
          try {
            const j = await r.json();
            if (j.phase)
              phases.set(j.phase, {
                at: Math.round(performance.now() - t),
                n: j.completed,
                total: j.total,
              });
          } catch {
            /* reload can abandon a status response */
          }
        }
      });
      await page.goto(url);
      const btn = (name) => page.getByRole("button", { name, exact: true });
      const received =
        width === 1440
          ? page.waitForResponse(
              (r) =>
                r.request().method() === "POST" &&
                /\/novel-imports\/.+\/file$/.test(r.url()),
            )
          : null;
      await page
        .locator('input[type="file"][accept*=".epub"]')
        .setInputFiles(book);
      if (width === 1440) {
        assert.equal((await received).status(), 202);
        // Close and refresh after the upload. The original File is no longer available to the page.
        if (await btn("收起").isVisible()) await btn("收起").click();
        await page.reload();
        await btn("查看导入进度").click();
        await page
          .getByText("识别到 " + count + " 章", { exact: true })
          .waitFor();
        assert.equal(
          await page.getByRole("dialog").locator("ol li").count(),
          40,
        );
        const confirm = page.waitForResponse(
          (r) =>
            r.request().method() === "POST" && r.url().endsWith("/confirm"),
        );
        await btn("确认导入").click();
        assert.equal((await confirm).status(), 202);
        await page.waitForURL((u) => u.searchParams.has("novel"));
        imported = new URL(page.url()).searchParams.get("novel");
        assert.equal(confirmBytes, 0);
      } else {
        await btn("打开小说").click();
        await page.waitForURL((u) => u.searchParams.get("novel") === imported);
      }
      const directory = await context.request.get(
        base +
          "/api/v1/projects/" +
          project +
          "/novels/" +
          imported +
          "/directory",
        { headers: { Authorization: "Bearer " + token } },
      );
      const entries = (await directory.json()).chapters;
      assert.equal(entries.length, count);
      await page.locator(".story-prose").waitFor();
      if (width === 390)
        await page.getByRole("button", { name: /展开目录/ }).click();
      await page.getByRole("button", { name: /^章节范围/ }).click();
      await page
        .getByRole("option", {
          name: `第 ${Math.floor((count - 1) / 100) * 100 + 1}–${count} 章`,
          exact: true,
        })
        .click();
      assert.ok(
        (await page.locator(".story-chapter-list button").count()) <= 100,
      );
      await page.locator(".story-chapter-list button").last().click();
      await page.waitForURL(
        (u) => u.searchParams.get("chapter") === entries.at(-1).id,
      );
      await page.locator(".story-prose").waitFor();
      assert.equal(uploads.length, width === 1440 ? 1 : 0);
      assert.deepEqual(errors, []);
      console.log(
        "PASS",
        width,
        "px;",
        size,
        "bytes;",
        count,
        "chapters; uploads:",
        uploads.length,
        "; final chapter readable;",
        JSON.stringify(Object.fromEntries(phases)),
      );
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
