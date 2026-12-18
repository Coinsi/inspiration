// Self-contained local UI fixture. No account, external service or model calls.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { assistantDefaults, signedInUser, startChatFixture } from "./chat-fixture.mjs";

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
  reading: { status: "complete", reviewed: true, verified_versions: true, passages: 6, searches: 3,
    sources: [{ ...chapters[1], number: 4, offset: 8130, start: 7810 }] },
  saved_resources: [...chapters, { ...chapters[0] }],
};
const conversation = {
  id: "chat", title: "潮声 · 归港", work_id: null, archived: false, updated_at, has_older: false,
  messages: [
    { id: "user", role: "user", ordinal: 1, content: "你看这本小说讲了什么", status: "completed",
      context: { project_files: [{ ...novel, expected_updated_at: updated_at }] }, created_at: updated_at, progress: [] },
    { id: "reply", role: "assistant", ordinal: 2, content: "阿宁追随父亲的航海日志回到旧港，在一次次出海中找到了失踪船员留下的线索【4】。",
      context: { production }, status: "completed", task_id: "run", execution_kind: "production",
      created_at: updated_at, progress: [] },
    { id: "user2", role: "user", ordinal: 3, content: "这两章之间的转折自然吗？", status: "completed",
      context: { project_files: chapters.slice(0, 2) }, created_at: updated_at, progress: [] },
  ],
};
const story = {
  ...conversation, messages: [
    { ...conversation.messages[0], content: "阿宁是怎么找到回港船只的线索的？" },
    { ...conversation.messages[1],
      content: "阿宁回港后，先在甲板上看见探照灯扫过集装箱【1】。直到收到北方寄来的信，他才回到父亲停船的泊位。\n\n守夜人指向雾中的海面。**真正让他认出方向的，是旧码头重新亮起的灯火**【2】。",
      context: { production: { ...production,
        book_reading: [{ ...novel, indexed: novel.entries, mode: "indexed", characters: 15233221 }],
        saved_resources: [],
        reading: { ...production.reading, sources: [
          { ...chapters[0], number: 1, start: 0, offset: 18 },
          { ...production.reading.sources[0], number: 2 },
        ] },
      } },
    },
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
    let fixture = conversation;
    let revised = false;
    await page.route("**/api/v1/**", route => {
      const address = new URL(route.request().url());
      const path = address.pathname.replace("/api/v1/projects/fixture", "");
      const ok = json => route.fulfill({ json });
      if (path === "/api/v1/me") return ok(signedInUser);
      if (path === "/assistant-settings") return ok(assistantDefaults);
      if (path === "/providers") return ok([{ provider_name: "writer", kind: "llm", enabled: true, config: { is_default: true, model: "writer", label: "创作模型" } }]);
      if (path === "/works") return ok([]);
      if (path === "/workbench/references" || path === "/attachments") return ok({ items: [], has_more: false });
      if (path === "/conversations") return ok([fixture]);
      if (path.startsWith("/conversations/chat")) return ok(fixture);
      if (path === "/production/runtime") return ok({ orchestrator: "temporal", memory: { available: true } });
      if (path === "/production/resources/novel/book") return ok({ item: novel });
      if (path === "/production/resources") return ok({ kind: "chapter", items: chapters, next_after: null });
      if (path.startsWith("/production/resources/chapter/")) {
        const index = Number(path.split("/").at(-1)) - 1;
        if (revised && index === 0) {
          if (address.searchParams.has("expected_updated_at")) return route.fulfill({
            status: 409, json: { error: { code: "VERSION_CONFLICT", message: "章节内容已更新" } },
          });
          assert.equal(address.searchParams.get("offset"), "0");
          return ok({ item: { ...chapters[0], updated_at: "2026-12-13T00:00:00Z", content: "新版开篇" } });
        }
        assert.equal(address.searchParams.get("expected_updated_at"), updated_at);
        return ok({ item: { ...chapters[index], previous: chapters[index - 1], next: chapters[index + 1],
          content: address.searchParams.get("offset") === "8000" && index === 1
            ? ("远处的汽笛声渐渐淡去了。潮水漫上岸边的石阶，阿宁把那封被海水浸湿的信收进外套。\n\n"
              + "他沿着栈桥往前走，经过父亲停过船的泊位。守夜人正忙着解缆绳，见他回来，向远处指了指。\n\n"
              + "阿宁循着那个方向望去，水面上只剩一层淡淡的雾气。这时，天边有一束微弱的光忽然穿透了夜色。").slice(0, 129) + "🛶旧码头的灯火再次亮了起来，甲板上有人认出了那艘回港的小船。"
            : "两声汽笛，水面还笼着薄雾。\n\n阿宁从甲板上站起来。远处，旧码头的探照灯扫过堆放整齐的集装箱。\n\n“回来了。”他轻声说。" } });
      }
      errors.push(path);
      return route.fulfill({ status: 404 });
    });
    if (width === 320) conversation.messages[1].content += " 引用示例 `【4】` 和【98】。";
    await page.goto(url);
    await page.locator(".conversation-file-outputs").waitFor({ timeout: 30000 });
    const outputs = page.locator(".conversation-file-outputs button");
    assert.equal(await outputs.count(), 3);
    assert.equal(await page.locator(".conversation-file-outputs .library-series").count(), 1);
    assert.equal(await page.locator(".conversation-user-content .library-series").count(), 1);
    assert.ok((await outputs.first().boundingBox()).width >= 160, "Chapter results need room for a readable title");
    assert.equal(await outputs.nth(1).locator("bdi").innerText(), chapters[1].name);
    assert.match(await outputs.nth(1).locator("small").innerText(), /章节/);
    assert.equal(await page.locator(".conversation-user-content p .conversation-file-chips").count(), 2);
    const coverage = page.locator(".library-reading:not(.library-investigation)");
    assert.equal(await coverage.isVisible(), false, "Hide the reading log until sources are expanded");
    const citations = page.locator(".conversation-citation");
    await citations.first().waitFor();
    assert.equal(await citations.count(), 1);
    assert.match(await citations.first().getAttribute("aria-label"), /4 · 第二章/);
    const evidence = page.locator(".library-investigation");
    const disclosure = evidence.locator(":scope > summary");
    assert.match(await disclosure.innerText(), /6.*1/);
    await disclosure.click();
    assert.match(await coverage.locator("summary").innerText(), /4,223/);
    assert.equal(await evidence.locator(":scope > ol > li").getAttribute("value"), "4");
    await citations.first().click();
    const mark = page.locator(".library-manuscript mark");
    assert.match(await mark.innerText(), /^旧码头的灯火/);
    await save("citation");
    await page.getByRole("button", { name: "从头阅读", exact: true }).click();
    await mark.waitFor({ state: "detached" });
    assert.match(await page.locator(".library-manuscript").innerText(), /^两声汽笛/);
    if (width <= 980) await page.keyboard.press("Escape");
    await disclosure.click();
    await save("chat");
    await disclosure.click();
    await coverage.locator("summary").click();
    await coverage.locator("ol button").last().click();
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
    fixture = story;
    await page.reload();
    await citations.last().waitFor({ timeout: 30000 });
    assert.equal(await citations.count(), 2);
    assert.deepEqual(await page.locator(".conversation-citation-run").allTextContents(), ["1。", "2。"]);
    assert.equal(await citations.evaluateAll(nodes => nodes.every(node =>
      node.parentElement.getClientRects().length === 1)), true, "do not wrap punctuation separately");
    await disclosure.click();
    assert.deepEqual(await evidence.locator(".library-source-number").allTextContents(), ["1", "2"]);
    await save("answer");
    await evidence.locator(":scope > ol button").last().click();
    assert.match(await mark.innerText(), /^旧码头的灯火/);
    assert.equal(await mark.evaluate(node => {
      const container = node.parentElement.getBoundingClientRect();
      const marked = node.getBoundingClientRect();
      return marked.top >= container.top && marked.bottom <= container.bottom + 1;
    }), true, "highlight must be visible");
    await save("reading");
    if (width <= 980) await page.keyboard.press("Escape");
    revised = true;
    await citations.first().click();
    const reopen = page.getByRole("button", { name: "刷新到最新版本" });
    await reopen.waitFor();
    assert.equal(await mark.count(), 0);
    await reopen.click();
    assert.equal(await page.locator(".library-manuscript").innerText(), "新版开篇");
    assert.equal(await mark.count(), 0);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log("PASS inline book and chapter pins, coverage, inline Unicode citations, version conflict and explicit reopen, saved tiles, navigation, colored directory, 320/390/1440");
} finally { await close(); }
