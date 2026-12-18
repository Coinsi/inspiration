// Shared strict loopback route, synthetic identity and in-process double-click helper.
import assert from "node:assert/strict";

export async function createProject({ page, url, button, send, confirm, screenshot, errors, sends, streams, reads }) {
  const phase = process.env.AGENT_TEST_PHASE;
  const {
    book, colour, sentence, goal, assemble, adjust_cut: adjustCut, outage_seconds: outage,
  } = JSON.parse(process.env.AGENT_TEST_STORY);
  const last = page.locator(".conversation-message-assistant").last();
  const progress = last.locator(".conversation-outline-title");
  const draft = page.locator(".conversation-decision .story-draft");
  const verify = async (completed, stage) => {
    const total = assemble ? 6 : 4;
    if (completed === 0) {
      await progress.waitFor({ timeout: 120000 });
      assert.ok((await progress.innerText()).includes("/" + total), await progress.innerText());
    }
    const all = page.locator(".conversation-outline-title").filter({ hasText: completed + "/" + total });
    await all.waitFor({ timeout: 720000 });
    assert.equal(await progress.count(), 1);
    if (stage) assert.ok((await progress.innerText()).includes(stage));
    assert.ok(await progress.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const summary = last.locator("summary:has(.conversation-outline-title)");
    await summary.click();
    assert.equal(await last.locator('.conversation-outline li[data-done="true"]').count(), completed);
    assert.equal(await last.locator('.conversation-outline li[aria-current="step"]').count(), completed === total ? 0 : 1);
    await summary.click();
  };
  const inspectScript = async () => {
    await draft.filter({ hasText: "归港" }).locator(".story-draft-line").first().waitFor({ timeout: 720000 });
    assert.equal(await draft.locator("li").count(), 1);
    const actions = await draft.innerText();
    assert.ok(actions.includes(colour[0]) && actions.includes("灯塔") && actions.includes("渡轮"));
    await verify(1, "新建分场剧本");
    assert.match(await page.locator(".conversation-decision").innerText(), /码头夜色/);
    await draft.scrollIntoViewIfNeeded();
  };

  const checkFrame = async (video, second, color) => {
    await video.evaluate((el, target) => {
      el.pause();
      el.currentTime = target;
    }, second);
    await page.waitForFunction(({ el, target }) =>
      !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - target) < .1,
      { el: await video.elementHandle(), target: second });
    const center = await video.evaluate(el => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(el, el.videoWidth / 2, el.videoHeight / 2, 1, 1, 0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    });
    const [red, , blue] = center;
    assert.ok(color === "red" ? red > 200 && blue < 40 : blue > 200 && red < 40, String(center));
    console.log("Decoded in Chrome", second, "s", center);
  };

  const inspectCut = async (revised = false) => {
    const edit = last.locator(".assembly-decision");
    await edit.waitFor({ timeout: 240000 });
    await verify(4, "创建剪辑");
    await edit.scrollIntoViewIfNeeded();
    assert.ok(await button("保存并导出 MP4").isEnabled());
    assert.match(await edit.innerText(), /归港初剪/);
    assert.match(await edit.innerText(), /MP4 · 9:16 · 720p[\s\S]*静音/);
    assert.match(await edit.innerText(), revised ? /0:04[.]000/ : /0:06[.]000/);
    const rows = edit.locator("li");
    assert.equal(await rows.count(), 2);
    if (revised) {
      assert.match(await rows.first().innerText(), /原片 2[\s\S]*0:03[.]000[\s\S]*0:00[.]500.+0:03[.]500/);
      assert.match(await rows.last().innerText(), /原片 1[\s\S]*0:01[.]000[\s\S]*0:01 – 0:02/);
    } else {
      assert.match(await rows.first().innerText(), /原片 1[\s\S]*0:02[.]000/);
      assert.match(await rows.last().innerText(), /原片 2[\s\S]*0:04[.]000/);
    }
    assert.ok(await edit.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  };

  if (phase === "creation-plan" || phase === "creation-cut") await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url.href);
  const first = phase === (outage ? "creation-outage" : "creation-story");
  if (first) {
    await page.locator(".conversation-add-menu > button").click();
    await page.locator(".conversation-agent-trigger").click();
    await page.getByText("标准流程", { exact: true }).click();
    await page.getByRole("option", { name: "长流程" }).click();
    await button("完成").click();
    await send(goal);
  }
  if (phase === "creation-outage") {
    await last.getByText("等待模型重试", { exact: true }).waitFor({ timeout: 120000 });
    const notice = last.locator(".production-brief-note time");
    assert.match(await notice.innerText(), /自动重试（1\/6）/);
    assert.ok(Date.parse(await notice.getAttribute("datetime")) > Date.now());
    assert.equal(await button("重试").count(), 0);
    await notice.scrollIntoViewIfNeeded();
    await screenshot("00-model-limit");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].agent_options.profile, "extended");
  } else if (phase === "creation-story") {
    await draft.getByText(sentence, { exact: true }).waitFor({ timeout: 720000 });
    await verify(0, "新建小说");
    assert.ok((await page.locator(".conversation-decision").innerText()).includes(book));
    await draft.scrollIntoViewIfNeeded();
    await screenshot("01-novel");
    await confirm("确认保存");
    await inspectScript();
    await screenshot("02-script");
    assert.equal(sends.length, first ? 2 : 1);
    if (first) assert.equal(sends[0].agent_options.profile, "extended");
    assert.equal(sends.at(-1).production.action, "approve_tool");
    assert.ok(streams.length && streams.every(v => v === "1"));
  } else if (phase === "creation-plan") {
    await inspectScript();
    await screenshot("03-restored-mobile");
    await confirm("确认保存");
    await draft.getByText("4 秒", { exact: true }).waitFor({ timeout: 720000 });
    await verify(2, "添加分镜");
    const shots = draft.locator("li");
    assert.equal(await shots.count(), 2);
    assert.match(await shots.first().innerText(), /灯塔亮起[\s\S]*2 秒/);
    assert.match(await shots.last().innerText(), /渡轮入港[\s\S]*4 秒/);
    assert.ok((await shots.first().innerText()).includes(colour[0]));
    await draft.scrollIntoViewIfNeeded();
    await screenshot("04-shots-mobile");
    await confirm("确认保存");
    const quote = page.locator(".conversation-plan-decision");
    await quote.locator("details p").nth(1).waitFor({ timeout: 720000 });
    await verify(3, "报价与生成媒体");
    const [first, second] = await quote.locator("details p").allInnerTexts();
    assert.match(first, /灯塔[\s\S]*潮声视频[\s\S]*2 秒[\s\S]*2\.5/);
    assert.match(second, /渡轮[\s\S]*潮声视频[\s\S]*4 秒[\s\S]*5/);
    assert.ok(first.includes(colour[0]));
    assert.ok(await button("确认制作计划").isDisabled());
    if (assemble) {
      const options = quote.locator(".plan-edit-settings");
      assert.equal(await options.getByRole("textbox", { name: "时间线名称" }).inputValue(), "归港初剪");
      assert.ok(await options.getByRole("checkbox", { name: "静音" }).isChecked());
      assert.ok(await button("导出画幅 · 9:16").isEnabled());
      assert.ok(await button("导出分辨率 · 720p").isEnabled());
    } else assert.equal(await quote.getByRole("checkbox").count(), 0);
    await button("按估价填入 8 点").click();
    assert.ok(await button("确认制作计划").isEnabled());
    assert.ok(await quote.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await quote.scrollIntoViewIfNeeded();
    await screenshot("05-quote-mobile");
    await confirm("确认制作计划");
    const jobs = page.locator(".conversation-batch li");
    await jobs.nth(1).waitFor({ timeout: 180000 });
    assert.equal(await jobs.count(), 2);
    await screenshot("06-accepted-mobile");
    assert.deepEqual(sends.map(k => k.production?.action), ["approve_tool", "approve_tool", "approve_plan"]);
    assert.equal(sends.at(-1).production.budget_points, 8);
    if (assemble) assert.deepEqual(sends.at(-1).production.assembly, {
      name: "归港初剪", render: { height: 720, aspect_ratio: "9:16", mute: true },
    });
    assert.equal(new Set(sends.map(item => item.production.run_id)).size, 1);
  } else if (assemble && phase === "creation-cut") {
    await inspectCut();
    await screenshot("07-cut-mobile");
    await button("原片 2 · 查看源素材").click();
    const source = page.getByRole("dialog", { name: "查看源素材" });
    await source.waitFor();
    await page.waitForFunction(() => !!document.querySelector(".tl-media-view video")?.videoWidth);
    assert.equal(await source.locator("video").evaluate(v => v.duration), 4);
    await checkFrame(source.locator("video"), 1, "blue");
    await screenshot("08-source-mobile");
    await page.keyboard.press("Escape");
    await source.waitFor({ state: "hidden" });
    assert.equal(sends.length, 0);
    if (adjustCut) {
      await button("调整片段").click();
      const dialog = page.getByRole("dialog", { name: "调整片段" });
      const start = dialog.getByLabel("入点（秒）");
      const end = dialog.getByLabel("出点（秒）");
      await dialog.getByRole("button", { name: "后移" }).click();
      assert.equal(await end.inputValue(), "2");
      await start.fill("1");
      await dialog.locator(".cut-revision-strip button").first().click();
      assert.equal(await end.inputValue(), "4");
      await start.fill("0.5");
      await end.fill("3.5");
      assert.match(await dialog.innerText(), /总时长 4 秒/);
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await screenshot("08a-adjust-mobile");
      await confirm("更新提案");
      await dialog.waitFor({ state: "hidden", timeout: 60000 });
      await last.locator(".assembly-clip").first().filter({ hasText: "0:00.500" })
        .waitFor({ timeout: 90000 });
      await inspectCut(true);
      await screenshot("08b-revised-mobile");
      assert.deepEqual(sends.map(k => k.production?.action), ["revise_cut"]);
      assert.deepEqual(sends[0].production.cut.map(c => [c.in_point_ms, c.duration_ms]), [[500, 3000], [1000, 1000]]);
    }
  } else if (assemble && phase === "creation-result") {
    await inspectCut(adjustCut);
    await screenshot("09-restored-cut");
    await confirm("保存并导出 MP4");
    await verify(6);
    const movie = last.locator(".media-player");
    await movie.first().waitFor({ timeout: 75000 });
    assert.equal(await movie.count(), 1);
    await page.waitForFunction(el => {
      const poster = el.querySelector(".media-player-poster img");
      return poster?.complete && poster.naturalWidth > 0;
    }, await movie.elementHandle(), { timeout: 65000 });
    await movie.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    const box = await movie.evaluate(el => {
      const list = el.closest(".conversation-messages").getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return [rect.top - list.top, list.bottom - rect.bottom];
    });
    assert.ok(box.every(gap => gap >= -1), String(box));
    await screenshot("10-film");
    await movie.locator(".media-play-surface").click();
    const video = movie.locator("video");
    await video.waitFor();
    await page.waitForFunction(el => el.readyState >= 2 && el.currentTime > .5 && !el.paused, await video.elementHandle());
    const playback = await video.evaluate(el => {
      el.pause();
      return [el.videoWidth, el.videoHeight, el.duration];
    });
    assert.deepEqual(playback.slice(0, 2), [720, 1280]);
    assert.ok(Math.abs(playback[2] - (adjustCut ? 4 : 6)) <= .125, String(playback));
    await checkFrame(video, 1, adjustCut ? "blue" : "red");
    await checkFrame(video, adjustCut ? 3.5 : 4, adjustCut ? "red" : "blue");
    await screenshot("11-film-playback");
    assert.deepEqual(sends.map(k => k.production?.action), ["approve_tool"]);
  } else {
    assert.equal(phase, "creation-result");
    await verify(4);
    const movies = last.locator(".media-player");
    await movies.nth(1).waitFor({ timeout: 75000 });
    assert.equal(await movies.count(), 2);
    await page.waitForFunction(() => {
      const turn = [...document.querySelectorAll(".conversation-message-assistant")].at(-1);
      const images = [...turn.querySelectorAll(".media-player-poster img")];
      return images.length === 2 && images.every(el => el.complete && el.naturalWidth > 0);
    }, null, { timeout: 65000 });
    assert.deepEqual(await movies.locator(".media-duration").allTextContents(), ["0:02", "0:04"]);
    await last.scrollIntoViewIfNeeded();
    await screenshot("07-results");
    for (const i of [0, 1]) {
      const movie = movies.nth(i);
      await movie.locator(".media-play-surface").click();
      const video = movie.locator("video");
      await video.waitFor();
      await page.waitForFunction(el => el.readyState >= 2 && el.currentTime > 0 && !el.paused, await video.elementHandle());
      assert.deepEqual(await video.evaluate(el => {
        el.pause();
        return [el.videoWidth, el.videoHeight, el.duration];
      }), [480, 270, 2 + 2 * i]);
    }
    await screenshot("08-playback");
    assert.equal(sends.length, 0);
  }
  assert.equal(new Set(sends.map(s => s.request_key)).size, sends.length);
  assert.equal(reads.length, 0);
  assert.deepEqual(errors, []);
  console.log("PASS Chrome", phase, "mutations", sends.length, "streams", streams.length, "details", reads.length);
}
