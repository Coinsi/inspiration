// Run against a disposable local preview with a 3 s TEST_AUDIO wav. No paid model calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const { APP_URL: base, ARTIFACT_DIR: out, PLAYWRIGHT_MODULE, TEST_AUDIO } = process.env;
assert.equal(process.env.TEST_ISOLATED_PREVIEW, "1");
assert.ok(base && out && TEST_AUDIO && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(base).hostname));
await mkdir(out, { recursive: true });
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 930 }, locale: "zh-CN" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", e => errors.push(e.message));
page.setDefaultTimeout(12000);
const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
const snap = async name => {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: out + "/" + name + ".png", animations: "disabled" });
};
try {
  const auth = await ctx.request.post(base + "/api/v1/auth/login", { data: { username: "demo", password: "demo1234" } });
  assert.ok(auth.ok());
  const token = (await auth.json()).access_token;
  await ctx.addInitScript(t => {
    localStorage.setItem("inspiration_token", t);
    localStorage.setItem("inspiration_lang", "zh");
    localStorage.setItem("inspiration_theme", "dark");
  }, token);
  async function api(method, path, data, file) {
    const res = await ctx.request.fetch(base + "/api/v1" + path, {
      headers: { Authorization: "Bearer " + token }, method, data,
      multipart: file ? { file } : undefined,
    });
    assert.ok(res.ok(), path + " " + await res.text());
    return res.status() === 204 ? null : res.json();
  }
  const project = await api("POST", "/projects", { name: "无缝衔接 · 雨夜来信", code: "FLOW-" + Date.now() });
  const newer = await api("POST", "/projects", { name: "新建 · 尚未打开", code: "NEW-" + Date.now() });
  const root = "/projects/" + project.id;
  const script = await api("POST", root + "/scripts", { title: "雨夜来信" });
  await api("POST", root + "/scripts/" + script.id + "/apply-scenes", { scenes: [
    { title: "候车", shots: [{ title: "雨", description: "雨落在檐下" }] },
    { title: "夜车", shots: [{ title: "灯", description: "灯光映入车窗" }, { title: "信", description: "她拆开信" }] },
  ] });
  const scenes = await api("GET", root + "/scenes");
  const shots = await api("GET", root + "/shots");
  const ordered = scenes.flatMap(sc => shots.filter(s => s.scene_id === sc.id).sort((a,b) => a.ordinal - b.ordinal));
  assert.equal(ordered.length, 3);
  const film = i => new URL("../public/films/train" + i + ".webp", import.meta.url);
  const takes = [];
  for (const [i, shot] of ordered.entries()) {
    const take = await api("POST", root + "/media/shot/" + shot.id + "/upload", undefined, {
      name: "rain.webp", mimeType: "image/webp", buffer: await readFile(film(i + 1)),
    });
    await api("POST", root + "/generations/" + take.id + "/select", { expected_generation_id: null });
    takes.push(take.id);
  }

  await page.goto(base + root + "/shots?shot=" + ordered[0].id + "&tab=gen");
  const choose = page.waitForEvent("filechooser");
  await button("上传画面").first().click();
  await (await choose).setFiles({ name: "train.webp", mimeType: "image/webp", buffer: await readFile(film(2)) });
  const next = button("采用并进入下一场");
  const confirm = page.getByRole("alertdialog");
  const original = takes[0];
  await next.click();
  await button("取消", confirm).click();
  const select = "**/generations/*/select";
  await page.route(select, route => route.fulfill({ status: 409, json: { detail: "稍后重试" } }));
  await next.click();
  const rejected = page.waitForResponse(r => r.status() === 409 && r.url().endsWith("/select"));
  await button("确定", confirm).click();
  await rejected;
  await page.unroute(select);
  assert.equal(new URL(page.url()).searchParams.get("shot"), ordered[0].id);
  assert.equal((await api("GET", root + "/shots")).find(s => s.id === ordered[0].id).selected_generation_id, takes[0]);
  await next.click();
  await button("确定", confirm).click();
  await page.waitForURL(url => url.searchParams.get("shot") === ordered[1].id);
  takes[0] = (await api("GET", root + "/shots")).find(s => s.id === ordered[0].id).selected_generation_id;
  assert.notEqual(takes[0], original);
  console.log("PASS cancel, failed replacement, retry and advance to the next scene");

  await button("预演 2 场").click();
  await button("送入剪辑").click();
  await button("创建并打开剪辑").click();
  await button("添加镜头").waitFor();
  const timeline = new URL(page.url()).searchParams.get("timeline");
  const path = root + "/timelines/" + timeline;
  const doc = await api("GET", path + "/document");
  assert.deepEqual(doc.items.map(i => i.shot_id), ordered.map(s => s.id));
  assert.deepEqual(doc.items.map(i => i.generation_id), takes);
  const put = data => api("PUT", path + "/document", data);
  const other = await api("POST", root + "/scripts", { title: "另一部剧本" });
  await api("POST", root + "/scripts/" + other.id + "/apply-scenes", { scenes: [
    { title: "清晨", shots: [{ title: "晨光", description: "和夜车无关的镜头" }] },
  ] });
  const unrelated = (await api("GET", root + "/shots")).find(s => s.script_id === other.id);
  const otherTake = await api("POST", root + "/media/shot/" + unrelated.id + "/upload", undefined, {
    name: "another.webp", mimeType: "image/webp", buffer: await readFile(film(1)),
  });
  await api("POST", root + "/generations/" + otherTake.id + "/select", { expected_generation_id: null });
  await put({ ...doc, items: doc.items.slice(0, 1) });
  await page.reload();
  await button("添加镜头").click();
  await button("选本剧本剩余 2 镜").click();
  const saved = page.waitForResponse(r => r.url().endsWith(path + "/document") && r.request().method() === "PUT");
  await button("加入 2 镜").click();
  assert.ok((await saved).ok());
  const appended = await api("GET", path + "/document");
  assert.deepEqual(appended.items.map(i => i.shot_id), ordered.map(s => s.id));
  assert.deepEqual(appended.items.map(i => i.generation_id), takes);
  console.log("PASS quick add excludes an unrelated script in the same project");
  const audio = await api("POST", path + "/audio", undefined, {
    name: "voice.wav", mimeType: "audio/wav", buffer: await readFile(TEST_AUDIO),
  });
  await put({ ...appended,
    audio: [{ generation_id: audio.id, name: "车笛", start_ms: 1100, duration_ms: 1200 }],
    visuals: [{ id: randomUUID(), generation_id: takes[1], start_ms: 6500, duration_ms: 1400 }],
    subtitles: [{ text: "渡口见。", start_ms: 4100, end_ms: 5500 }],
  });
  await page.reload();
  const time = page.locator(".timeline-composition-scrub input");
  for (const [kind, expected] of [["visual", "6500"], ["audio", "1100"], ["picture", "6000"], ["caption", "4100"]]) {
    const block = page.locator(".timeline-" + kind + "-block").last();
    await block.click();
    assert.equal(await time.inputValue(), expected, kind);
    assert.equal(await block.getAttribute("aria-pressed"), "true", kind);
  }
  await page.getByText("渡口见。", { exact: true }).first().waitFor();
  await snap("tracks");
  console.log("PASS script ordering, selected takes, and picture, overlay, sound and subtitle playhead");

  const home = page.locator('a[href="/projects"]:visible').first();
  await home.click();
  const resume = page.getByRole("link", { name: /^继续剪辑/ });
  await resume.waitFor();
  const cards = page.locator(".project-card");
  const chooseSort = async name => {
    await page.locator(".home-project-sort").click();
    await page.getByRole("option", { name, exact: true }).first().click();
  };
  assert.equal(await cards.first().getAttribute("data-project-id"), project.id);
  assert.ok((await page.locator(".home-recent").first().getAttribute("href")).includes(project.id));
  await chooseSort("最新创建");
  await page.reload();
  await resume.waitFor();
  const byDate = await cards.evaluateAll(els => els.map(el => el.dataset.projectId));
  assert.ok(byDate.includes(newer.id) && byDate.indexOf(newer.id) < byDate.indexOf(project.id));
  await chooseSort("最近使用");
  assert.equal(await cards.first().getAttribute("data-project-id"), project.id);
  console.log("PASS resume on first card, explicit creation order survives reload");
  await page.setViewportSize({ width: 390, height: 844 });
  await resume.click();
  const subtitle = page.getByLabel("字幕文字 1", { exact: true });
  await subtitle.waitFor();
  assert.equal(await time.inputValue(), "4100");
  await page.waitForFunction(() => {
    const box = document.querySelector(".cut-focused-properties textarea")?.getBoundingClientRect();
    return box && box.top >= 0 && box.bottom <= innerHeight;
  });
  await snap("resume-mobile");
  await page.setViewportSize({ width: 1440, height: 930 });
  const documentPath = path + "/document";
  const isWrite = r => r.url().endsWith(documentPath) && r.request().method() === "PUT";
  for (const [mode, text] of [
    ["immediate", "明早，渡口见。"], ["lost-receipt", "天亮后，渡口见。"], ["retry", "明天，渡口见。"],
  ]) {
    const before = await api("GET", documentPath);
    if (mode !== "immediate") await page.route("**" + documentPath, async route => {
      assert.equal(route.request().method(), "PUT");
      if (mode === "lost-receipt") assert.ok((await route.fetch()).ok());
      await route.abort("failed");
    }, { times: 1 });
    const written = mode === "lost-receipt"
      ? page.waitForEvent("requestfailed", r => r.url().endsWith(documentPath) && r.method() === "PUT")
      : page.waitForResponse(isWrite);
    await subtitle.fill(text);
    await home.click();
    await resume.waitFor();
    if (mode === "immediate") assert.ok((await written).ok());
    if (mode === "lost-receipt") await written;
    await resume.click();
    await subtitle.waitFor();
    assert.equal(await subtitle.inputValue(), text);
    assert.equal(await time.inputValue(), "4100");
    if (mode === "retry") assert.ok((await written).ok());
    await page.getByText("已保存 · v" + (before.revision + 1), { exact: true }).waitFor();
    const after = await api("GET", documentPath);
    assert.equal(after.subtitles[0].text, text);
    assert.equal(after.revision, before.revision + 1);
  }
  console.log("PASS immediate departure, lost receipt and failed write preserve cue, inspector and text across resume");
  await page.goto(base + "/projects");
  await resume.waitFor();
  const latest = await api("GET", path + "/document");
  await put({ ...latest, subtitles: [{ ...latest.subtitles[0], start_ms: 4500 }] });
  let releaseRead;
  const waitForRead = new Promise(resolve => { releaseRead = resolve; });
  await page.route("**" + documentPath, async route => {
    await waitForRead;
    await route.continue();
  }, { times: 1 });
  try {
    await resume.click();
    await page.getByText("正在恢复上次剪辑位置…", { exact: true }).waitFor();
    assert.equal(await time.isVisible(), false);
    assert.equal(await subtitle.isVisible(), false);
  } finally {
    releaseRead();
  }
  await time.waitFor();
  assert.equal(await time.inputValue(), "0");
  await page.locator(".timeline-caption-block").click();
  assert.equal(await time.inputValue(), "4500");
  assert.deepEqual(errors, []);
  console.log("PASS desktop-to-phone resume, delayed read, changed revision and fresh cue time");
} catch (error) {
  await page.screenshot({ path: out + "/failure.png" });
  throw error;
} finally {
  await browser.close();
}
