// Run against a disposable API, database, worker and deterministic text provider.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
const { base, project, token } = JSON.parse(
  await readFile(process.env.WRITING_TEST_SESSION, "utf8"),
);
assert.ok(["127.0.0.1", "localhost"].includes(new URL(base).hostname));
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const browser = await chromium.launch({ channel: "chrome" });
const out = process.env.ARTIFACT_DIR;
if (out) await mkdir(out, { recursive: true });
const path = "/projects/" + project;
const apiRoot = base + "/api/v1" + path;
try {
  for (const width of process.env.TEST_WIDTH
    ? [Number(process.env.TEST_WIDTH)]
    : [1440, 390]) {
    const mobile = width < 500;
    const context = await browser.newContext({
      viewport: { width, height: mobile ? 844 : 940 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
    });
    await context.addInitScript(
      ({ token, mobile }) => {
        localStorage.setItem("inspiration_token", token);
        localStorage.setItem("inspiration_theme", mobile ? "dark" : "light");
        localStorage.setItem("inspiration_lang", "zh");
      },
      { token, mobile },
    );
    const page = await context.newPage();
    const errors = [];
    const writes = [];
    page.on("response", (r) => {
      if (r.request().method() !== "GET")
        writes.push([new URL(r.url()).pathname, r.status()]);
    });
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(25000);
    const button = (label) =>
      page.getByRole("button", { name: label, exact: true });
    const snap = async (name) => {
      if (out)
        await page.screenshot({
          path: join(out, name + "-" + width + ".png"),
          animations: "disabled",
        });
    };
    const closeAssistant = async () => {
      if (mobile)
        await page
          .getByRole("dialog", { name: "写作助手" })
          .getByRole("button", { name: "关闭", exact: true })
          .click();
      else await button("收起助手").click();
    };
    const waitContent = async (content) =>
      page.waitForFunction(
        (text) =>
          document.querySelector('[aria-label="章节正文"]')?.value === text,
        content,
      );
    const headers = { Authorization: "Bearer " + token };
    try {
      await page.goto(base + path + "/narrative");
      await button("新建小说").first().click();
      await page
        .getByRole("dialog")
        .getByRole("textbox")
        .fill("海雾来信 " + width);
      await button("用 AI 起稿").click();
      await button("写第一章").click();
      await page
        .getByRole("textbox", { name: "写作要求" })
        .fill("雾里的守塔人收到了第一封信。");
      await button("发送").click();
      await button("插入到光标处").waitFor();
      assert.equal(
        await page
          .getByRole("textbox", { name: "章节正文", includeHidden: true })
          .inputValue(),
        "",
      );
      await snap("first-proposal");
      await button("插入到光标处").click();
      const opening = "灯塔熄灭后的第三秒，海面传来一声汽笛。";
      await waitContent(opening);
      await button("撤销").click();
      await waitContent("");
      await closeAssistant();
      const prose = page.getByRole("textbox", { name: "章节正文" });
      await prose.fill("🌙风声轻。她归来。");
      await button("保存正文").click();
      await page.getByText(/已保存 ·/).waitFor();
      await prose.focus();
      await prose.press("Home");
      await prose.press("ArrowRight");
      for (let i = 0; i < 4; i++) await prose.press("Shift+ArrowRight");
      assert.equal(
        await prose.evaluate((el) =>
          el.value.slice(el.selectionStart, el.selectionEnd),
        ),
        "风声轻。",
      );
      await button("写作助手").click();
      await button("润色选段").click();
      await button("替换选段").waitFor();
      if (!mobile) {
        await button("还原浮窗").click();
        await button("展开到右侧").click();
      }
      await page.getByText("查看前后文", {exact:true}).last().click();
      const marked=page.locator(".assist-context[open] mark");
      assert.equal(await marked.textContent(), "风声轻。");
      assert.ok((await page.locator(".assist-context[open] p").innerText()).includes("她归来。"));
      await snap("selection");
      if (!mobile) {
        const field = await page.locator('.assist-compose textarea').boundingBox();
        const reader = await page.locator('.story-reader-scroll').boundingBox();
        assert.ok(field.y + field.height <= reader.y + reader.height);
      }
      await button("替换选段").click();
      await waitContent("🌙薄雾掠过码头。她归来。");
      await button("对话记录").click();
      await page.getByRole("menuitem", { name: "新对话" }).click();
      await page
        .getByRole("textbox", { name: "写作要求" })
        .fill("回头继续讨论这一章");
      await closeAssistant();
      await button("写作助手").click();
      assert.equal(
        await page.getByRole("textbox", { name: "写作要求" }).inputValue(),
        "回头继续讨论这一章",
      );
      await closeAssistant();
      await button("返回阅读").click();
      assert.ok(await page.locator(".story-prose").textContent());
      if (!(await button("新建章节").isVisible()))
        await page.getByRole("button", { name: /展开目录/ }).click();
      await button("新建章节").click();
      await page.getByRole("dialog").getByRole("textbox").fill("第二章 返航");
      await button("开始写作").click();
      await page.getByRole("textbox", { name: "章节标题" }).waitFor();
      assert.equal(
        await page.getByRole("textbox", { name: "章节标题" }).inputValue(),
        "第二章 返航",
      );

      await page.goto(base + path + "/narrative");
      await page
        .locator('input[type="file"][accept*=".epub"]')
        .setInputFiles({
          name: "海风.md",
          mimeType: "text/markdown",
          buffer: Buffer.from("# 海风\n## 序章\n清晨。\n## 返航\n天亮了。"),
        });
      const preview = page.getByRole("dialog", { name: "海风" });
      await preview.locator(".story-prose").getByText("清晨。").waitFor();
      await preview.getByText("/ 2", { exact: true }).waitFor();
      await snap("import");
      await button("打开小说").click();
      await page.waitForURL(url => url.searchParams.has("novel"));
      await page.locator(".story-prose").getByText("清晨。").waitFor();
      const newScript = await context.request.post(apiRoot + "/scripts", {
        headers,
        data: { title: "港口的两场戏 " + width },
      });
      assert.ok(newScript.ok());
      const script = await newScript.json();
      const blocks = [
        { block_type: "scene_heading", text: "内景 仓库 夜" },
        { block_type: "action", text: "搬货人推开门。" },
        { block_type: "scene_heading", text: "外景 海港 黎明" },
        { block_type: "action", text: "雾影环绕。汽笛鸣响。" },
      ];
      const save = await context.request.put(
        apiRoot + "/scripts/" + script.id + "/blocks",
        { headers, data: { blocks } },
      );
      assert.ok(save.ok());
      await page.goto(base + path + "/scripts/" + script.id);
      const last = page.locator(".writing-block textarea").last();
      await last.focus();
      await last.press("Home");
      for (let i = 0; i < 5; i++) await last.press("Shift+ArrowRight");
      await button("写作助手").click();
      await button("润色选段").click();
      await button("替换选段").waitFor();
      await snap("script");
      await button("替换选段").click();
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll(".writing-block textarea")).at(
            -1,
          )?.value === "薄雾掠过码头。汽笛鸣响。",
      );
      await button("撤销").click();
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll(".writing-block textarea")).at(
            -1,
          )?.value === "雾影环绕。汽笛鸣响。",
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      );
      assert.deepEqual(errors, []);
      console.log(
        "PASS",
        width,
        "novel creation, AI draft, selection, adoption, undo, draft recovery, chapter addition, import preview, script scene selection",
      );
    } catch (error) {
      await snap("failed");
      console.log(
        "Page",
        new URL(page.url()).pathname,
        "visible buttons",
        await page
          .getByRole("button")
          .allTextContents()
          .then((a) => a.filter((t) => t.trim()).slice(-24)),
        errors,
        writes.slice(-6),
      );
      throw error;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
