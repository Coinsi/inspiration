// Local app with a real WAV and video streams. No external services or project writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/studio-tracks");
await mkdir(out, { recursive: true });
const project = "/projects/" + projectId;
const base = (process.env.APP_URL || "http://127.0.0.1:5173") + project + "/materials";
const film = await readFile(resolve("public/media/home-reference-updream.mp4"));
const portrait = execFileSync(process.env.FFMPEG || "ffmpeg", [
  "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=270x480:rate=15:duration=5",
  "-an", "-vcodec", "libx264", "-preset", "veryfast", "-movflags", "frag_keyframe+empty_moov",
  "-f", "mp4", "pipe:1",
], { windowsHide: true, maxBuffer: 5000000 });

const posters = new Map();
for (const [name, input] of [
  ["portrait", ["-f", "lavfi", "-i", "testsrc2=size=270x480:rate=15:duration=5"]],
  ["landscape", ["-i", resolve("public/media/home-reference-updream.mp4")]],
]) {
  posters.set(name, execFileSync(process.env.FFMPEG || "ffmpeg", [
    "-v", "error", ...input, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ], { windowsHide:true, maxBuffer:5000000 }));
}

function sample() {
  const count = 8000 * 15;
  const wav = Buffer.alloc(44 + 2 * count);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(count * 2, 40);
  const peaks = Array(640).fill(0);
  for (let i = 0; i < count; i++) {
    const value = Math.round(16000 * Math.sin(i * .17) * Math.sin(i * .0002) * Math.cos(i * .0013));
    wav.writeInt16LE(value, 44 + i * 2);
    const bin = Math.floor(i * peaks.length / count);
    peaks[bin] = Math.max(peaks[bin], Math.round(Math.abs(value) / 128));
  }
  return { wav, peaks };
}
const { wav, peaks } = sample();
const created_at = "2026-12-18T10:00:00Z";
const items = ["潮声 · 渡口的钢琴", "空镜 · 冬日清晨", "雨落在空荡的码头上，远处的渡船传来了汽笛声"].map((name, n) => ({
  id: "audio-" + n, source: n === 0 ? "upload" : "generated", kind: "audio", name, created_at,
  status:"ready", duration_ms:15000, blob_hash:"stem-" + n, size_bytes:wav.length, peaks: n === 1 ? undefined : peaks,
}));
const prompt = "以参考图锁定人物、服饰、场景与回眸结束时的构图。清晨薄雾中的渡口，一束浅黄色的光穿过河面，镜头从背后缓慢靠近，保持自然的风声和环境声。".repeat(4);
const browser = await chromium.launch({ channel: "chrome" });
const ctx = await browser.newContext({ viewport: { width:1440, height:900 }, reducedMotion:"reduce" });
const fixture = await installMobileFixture(ctx);
const errors = [], playback = [], waves = [];
await ctx.route("**/api/v1/projects/" + projectId + "/**", async route => {
  const req = route.request(), uri = new URL(req.url());
  if (req.method() !== "GET") return route.fallback();
  const path = uri.pathname.split(project)[1], id = path.split("/").pop();
  const json = value => route.fulfill({ json:value });
  if (path === "/library/materials") return json({items, total:items.length});
  if (path === "/library/items/audio-0") return json({
    ...items[0], usage_count:0, versions:[{...items[0], id:"v1", ordinal:1, filename:"piano.wav",
      media_id:items[0].id, media_type:"audio", original_hash:items[0].blob_hash}],
  });
  if (path.startsWith("/library/generated/")) return json({
    id, job_id:"job-1", prompt, title:prompt.slice(0,120), provider:"fixture", model_name:"MiniMax-H3",
    output_type:"video", width:id === "portrait" ? 270 : 1344, height:id === "portrait" ? 480 : 756,
    blob_hash:id, size_bytes:film.length, duration_ms:5000, created_at, reference_available:true,
  });
  if (path.endsWith("/waveform")) {
    waves.push(path);
    return json({status:"ready", duration_ms:15000, peaks});
  }
  if (path.startsWith("/blobs/") && uri.searchParams.get("view") === "thumbnail" && posters.has(id))
    return route.fulfill({ contentType:"image/jpeg", body:posters.get(id) });
  if (path.startsWith("/blobs/") && uri.searchParams.get("view") !== "thumbnail") {
    playback.push(id);
    const body = id === "portrait" ? portrait : id === "landscape" ? film : wav;
    const type = body === wav ? "audio/wav" : "video/mp4";
    const start = Number(req.headers().range?.match(/^bytes=(\d+)-/)?.[1]);
    const headers = { "Accept-Ranges":"bytes" };
    if (!Number.isNaN(start)) headers["Content-Range"] = "bytes " + start + "-" + (body.length-1) + "/" + body.length;
    return route.fulfill({ body:body.subarray(start || 0), contentType:type, headers, status:Number.isNaN(start) ? 200 : 206 });
  }
  return route.fallback();
});
const page = await ctx.newPage();
page.setDefaultTimeout(12000);
page.on("pageerror",e => errors.push(e.message));
const save = name => page.screenshot({ path:resolve(out,name + ".png"), animations:"disabled" });
const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
async function fit(selector) {
  await settle();
  const overflow = await page.locator(selector).evaluateAll(elements => elements.filter(e => {
    const box = e.getBoundingClientRect();
    return box.left < -1 || box.right > innerWidth + 1 || e.scrollWidth > e.clientWidth + 1;
  }).map(e => [e.className,e.scrollWidth,e.clientWidth]));
  assert.deepEqual(overflow, []);
}
try {
  await page.goto(base + "?kind=audio");
  const rows = page.locator(".material-tile .media-audio");
  await rows.nth(2).waitFor();
  await save("list");
  assert.equal(await rows.locator("svg.audio-wave").count(),2);
  assert.ok(await rows.locator("svg.audio-wave").evaluateAll(nodes => nodes.every(item => {
    const track = item.parentElement.getBoundingClientRect(), wave = item.getBoundingClientRect();
    return wave.height >= 24 && wave.top >= track.top - 1 && wave.bottom <= track.bottom + 1;
  })));
  assert.deepEqual([playback, waves], [[],[]]);
  const first = rows.first();
  await first.locator(".audio-toggle").click();
  await page.waitForFunction(() => document.querySelector("audio").currentTime > .05);
  await first.locator(".audio-track input").press("ArrowRight");
  assert.ok(await first.locator("audio").evaluate(el => el.currentTime > 1));
  await first.locator(".audio-speed").click();
  assert.equal(await first.locator("audio").evaluate(el => el.playbackRate),1.25);
  await first.locator(".audio-options button").last().click();
  assert.ok(await first.locator("audio").evaluate(el => el.muted));
  await rows.nth(1).locator(".audio-toggle").click();
  await rows.nth(1).locator(".audio-wave").waitFor();
  assert.ok(await first.locator("audio").evaluate(el => el.paused));
  assert.deepEqual(waves,["/blobs/stem-1/waveform"]);
  await save("playing");
  await page.evaluate(() => document.documentElement.classList.replace("dark","light"));
  await save("playing-light");
  await page.evaluate(() => document.documentElement.classList.replace("light","dark"));
  await first.locator(".audio-info button").click();
  await page.locator(".library-viewer .media-audio .audio-wave").waitFor();
  assert.ok(await rows.nth(1).locator("audio").evaluate(el => el.paused));
  await save("audio-detail");
  await page.keyboard.press("Escape");
  for (const width of [390,320]) {
    await page.setViewportSize({ width, height:850 });
    await fit(".materials-grid,.media-audio,.material-tile");
    await save("tracks-" + width);
  }
  for (const kind of ["landscape","portrait"]) {
    await page.setViewportSize({width:1440,height:900});
    await page.goto(base + "?generation=" + kind + "&return=" + encodeURIComponent(project + "/workbench?conversation=chat-fixture"));
    const panel = page.locator(".material-result-detail");
    const stage = panel.locator(".media-player");
    await stage.locator("video").waitFor();
    const check = async () => {
      await fit(".material-result-detail,.media-fit-stage,.material-result-info,.media-player");
      const [w,h,maxW,maxH] = await stage.evaluate(el => [el.clientWidth,el.clientHeight,el.parentElement.clientWidth,el.parentElement.clientHeight]);
      assert.ok(w>80 && h>80 && w<=maxW+1 && h<=maxH+1, [w,h,maxW,maxH].join(" "));
      assert.ok(Math.abs(w/h - (kind==="portrait" ? 9/16 : 16/9)) < .02, [w,h].join("/"));
    };
    await panel.locator(".media-prompt").waitFor();
    await check();
    await save(kind);
    await stage.getByRole("button",{ name:"播放视频",exact:true }).click();
    await page.waitForFunction(() => document.querySelector(".material-result-preview video")?.currentTime > .1);
    await stage.getByRole("button",{ name:"暂停视频",exact:true }).click();
    await check();
    await page.locator(".studio-modal-heading button").first().click();
    await check();
    await save(kind + "-large");
    await page.evaluate(() => document.documentElement.classList.replace("dark","light"));
    await check();
    await save(kind + "-light");
    await page.evaluate(() => document.documentElement.classList.replace("light","dark"));
    for (const width of [390,320]) {
      await page.setViewportSize({width,height:844});
      await check();
      await save(kind + width);
    }
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(fixture.blockedWrites,[]);
  console.log("PASS audio list lazy traffic, live waveform, pause coordination, keyboard seek, mute, rate, upload details, portrait and landscape fitting at 320, 390 and 1440.");
} catch(e) {
  await save("failure");
  console.error({errors,unmatched:[...new Set(fixture.unmatched)].slice(-6)});
  throw e;
} finally {
  await browser.close();
}
