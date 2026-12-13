// Self-contained local UI fixture. No account, external service or model calls.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { startChatFixture } from "./chat-fixture.mjs";

const { browser, out, url, close } = await startChatFixture("../test-results/book-reading");
const updated_at = "2026-12-12T08:30:00.000112Z";
const novel = { kind: "novel", name: "潮声", id: "book", entries: 4223, updated_at };
const chapters = ["第一章 归港", "第二章 那封来自北方的信", "终章 旧码头的灯火"].map((name, index) => ({
  kind: "chapter", id: String(index + 1), parent_name: novel.name, parent_id: novel.id,
  ordinal: index + 5, characters: 3709, updated_at, expected_updated_at: updated_at, name,
}));
const production = {
  run_id: "run", status: "succeeded", is_current: true, revision: 7, engine: "mock", event_sequence: 22,
  book_reading: [{ ...novel, indexed: novel.entries, mode: "excerpts", characters: 15233221, sources: 3,
    samples: chapters.map(c => ({ ...c, volume: c.id === "3" ? "第二卷" : "第一卷" })) }],
  saved_resources: [...chapters, { ...chapters[0] }],
};
const conversation = {
  id: "chat", title: "潮声 · 归港", work_id: null, archived: false, updated_at, has_older: false,
  messages: [
    { id: "user", role: "user", ordinal: 1, content: "你看这本小说讲了什么", status: "completed",
      context: { project_files: [{ ...novel, expected_updated_at: updated_at }] }, created_at: updated_at, progress: [] },
    { id: "reply", role: "assistant", ordinal: 2, content: "阿宁追随父亲的航海日志回到旧港，在一次次出海中找到了失踪船员留下的线索。",
      context: { production }, status: "completed", task_id: "run", execution_kind: "production",
      created_at: updated_at, progress: [] },
    { id: "user2", role: "user", ordinal: 3, content: "这两章之间的转折自然吗？", status: "completed",
      context: { project_files: chapters.slice(0, 2) }, created_at: updated_at, progress: [] },
  ],
};
const errors = [];
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width > 980 ? 960 : 830 } });
    page.setDefaultTimeout(8000);
    page.on("pageerror", e => errors.push(e.message));
    const save = async name => {
      await page.screenshot({ path: resolve(out, name + "-" + width + ".png"), animations: "disabled" });
      const overflow = await page.evaluate(() => [...document.querySelectorAll("body,.conversation-message,.conversation-library,.library-preview,.conversation-user-content,.conversation-markdown,.conversation-compose")]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2).map(el => [el.className, el.scrollWidth, el.clientWidth]));
      assert.deepEqual(overflow, [], name + width + JSON.stringify(overflow));
    };
    await page.route("**/api/v1/**", route => {
      const address = new URL(route.request().url());
      const path = address.pathname.replace("/api/v1/projects/fixture", "");
      const ok = json => route.fulfill({ json });
      if (path === "/providers") return ok([{ provider_name: "writer", kind: "llm", enabled: true, config: { is_default: true, model: "writer", label: "创作模型" } }]);
      if (path === "/works") return ok([]);
      if (path === "/workbench/references" || path === "/attachments") return ok({ items: [], has_more: false });
      if (path === "/conversations") return ok([conversation]);
      if (path.startsWith("/conversations/chat")) return ok(conversation);
      if (path === "/production/runtime") return ok({ orchestrator: "temporal", memory: { available: true } });
      if (path === "/production/resources/novel/book") return ok({ item: novel });
      if (path === "/production/resources") return ok({ kind: "chapter", items: chapters, next_after: null });
      if (path.startsWith("/production/resources/chapter/")) {
        const index = Number(path.split("/").at(-1)) - 1;
        assert.equal(address.searchParams.get("expected_updated_at"), updated_at);
        return ok({ item: { ...chapters[index], previous: chapters[index - 1], next: chapters[index + 1],
          content: "两声汽笛，水面还笼着薄雾。\n\n阿宁从甲板上站起来。远处，旧码头的探照灯扫过堆放整齐的集装箱。\n\n“回来了。”他轻声说。" } });
      }
      errors.push(path);
      return route.fulfill({ status: 404 });
    });
    await page.goto(url);
    await page.locator(".conversation-file-outputs").waitFor({ timeout: 30000 });
    const outputs = page.locator(".conversation-file-outputs button");
    assert.equal(await outputs.count(), 3);
    assert.equal((await outputs.first().boundingBox()).width, 66);
    assert.equal(await page.locator(".conversation-user-content p .conversation-file-chips").count(), 2);
    assert.match(await page.locator(".library-reading summary").innerText(), /4,223/);
    await save("chat");
    await page.locator(".library-reading summary").click();
    await page.locator(".library-reading ol button").last().click();
    await page.locator(".library-manuscript").waitFor();
    assert.match(await page.locator(".library-preview").innerText(), /终章/);
    await page.getByRole("button", { name: "上一章", exact: true }).click();
    await page.getByText("第二章 那封来自北方的信", { exact: true }).and(page.locator(".library-preview h4")).waitFor();
    await save("preview");
    await page.getByRole("button", { name: "引用本章", exact: true }).click();
    if (width > 980) {
      await page.locator(".conversation-library header button").first().click();
    } else if (!await page.locator(".conversation-library").isVisible()) {
      await page.locator(".conversation-library-toggle").click();
    } else {
      await page.locator(".conversation-library header button").first().click();
    }
    const icons = page.locator(".library-folder-index .library-type-icon");
    await icons.first().waitFor();
    assert.equal(await icons.count(), 21);
    assert.equal(new Set(await icons.evaluateAll(els => els.map(el => getComputedStyle(el).color))).size, 4);
    await save("directory");
    await page.evaluate(() => document.documentElement.classList.remove("light"));
    await save("dark");
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log("PASS inline book and chapter pins, coverage, versioned sources, saved tiles, navigation, colored directory, 320/390/1440");
} finally { await close(); }
