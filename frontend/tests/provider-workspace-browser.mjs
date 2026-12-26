// The same provider workspace in platform, project and personal scopes.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const out = resolve(process.env.PROVIDER_TEST_OUTPUT || "../test-results/provider-workspace");
await mkdir(out, { recursive: true });
const css = (await readdir(resolve("dist/assets"))).find(
  (n) => n.startsWith("index-") && n.endsWith(".css"),
);
await writeFile(
  resolve(out, "production.css"),
  await readFile(resolve("dist/assets", css)),
);
await build({
  stdin: {
    contents: `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'; import {BrowserRouter,Route,Routes} from 'react-router-dom';
import {AuthProvider} from './src/lib/auth'; import {I18nProvider} from './src/lib/i18n'; import {ConfirmProvider} from './src/components/ui/confirm';
import ModelAdmin from './src/pages/ModelAdmin';
import Settings from './src/pages/Settings';
const q=new QueryClient({defaultOptions:{queries:{retry:false}}});
createRoot(document.getElementById('root')).render(
  <I18nProvider><QueryClientProvider client={q}><AuthProvider><BrowserRouter><ConfirmProvider>
    <Routes>
      <Route path="/admin/models" element={<ModelAdmin/>}/>
      <Route path="/projects/:projectId/settings" element={<Settings/>}/>
    </Routes>
  </ConfirmProvider></BrowserRouter></AuthProvider></QueryClientProvider></I18nProvider>
);
`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  loader: { ".svg": "dataurl", ".png": "dataurl" },
  outfile: resolve(out, "fixture.js"),
  format: "esm",
  jsx: "automatic",
  alias: { "@": resolve("src") },
  define: { "process.env.NODE_ENV": '"development"' },
});
await writeFile(
  resolve(out, "index.html"),
  '<!doctype html><html class="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/production.css"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>',
);
const server = createServer(async (req, res) => {
  const name =
    {
      "/fixture.js": "fixture.js",
      "/fixture.css": "fixture.css",
      "/production.css": "production.css",
    }[req.url] || "index.html";
  res.setHeader(
    "Content-Type",
    name.endsWith(".js")
      ? "text/javascript"
      : name.endsWith(".css")
        ? "text/css"
        : "text/html",
  );
  res.end(await readFile(resolve(out, name)));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const browser = await chromium.launch({ headless: true, channel: "chrome" });

const errors = [];
let templates = [
  {
    id: "openai",
    name: "OpenAI",
    icon: "openai",
    endpoint: "https://api.openai.com/v1",
    key_url: "https://platform.openai.com/api-keys",
    note: "使用供应商 API Key。",
    enabled: true,
    revision: 0,
    routes: [
      { modality: "text", protocol: "cloud_llm", sdk_provider: "openai" },
      { modality: "image", protocol: "gpt_image", sdk_provider: "openai" },
      { modality: "video", protocol: "openai_video", sdk_provider: "openai" },
    ],
  },
  {
    id: "minimax",
    name: "MiniMax",
    icon: "minimax",
    endpoint: "https://api.minimax.cn/v1",
    enabled: true,
    revision: 0,
    routes: [
      { modality: "image", protocol: "minimax_image", sdk_provider: "openai" },
      { modality: "video", protocol: "minimax_video", sdk_provider: "openai" },
    ],
  },
];
if (process.env.PROVIDER_FIXTURE_CATALOG) {
  templates = JSON.parse(
    await readFile(process.env.PROVIDER_FIXTURE_CATALOG, "utf8"),
  );
}
const picture = await readFile(
  resolve("public/media/home-reference-updream.jpg"),
);
let attachment;
let generations = 0;
const seedance = "doubao-seedance-2-5-260628";
const seedanceParameters = {
  duration: Array.from({ length: 27 }, (_, n) => n + 4),
  resolution: ["720p", "480p", "1080p", "4k"],
  aspect_ratio: ["adaptive", "16:9", "9:16"],
};
let savedSeedanceParameters;
let savedSeedanceLimit;
let testMedia = "image";
let personal = false;
let personalChannels = [];
let channels = [],
  models = [
    {
      id: "default",
      name: "文字模型",
      modality: "text",
      enabled: true,
      is_default: true,
      available_routes: 1,
      routes: [],
    },
  ];
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() =>
    localStorage.setItem("inspiration_token", "fixture-only"),
  );
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", ""),
      method = route.request().method();
    const ok = (json) => route.fulfill({ json });
    if (path === "/projects/qa/attachments/uploads") {
      const input = route.request().postDataJSON();
      attachment = {
        id: "reference",
        filename: input.filename,
        size_bytes: input.size_bytes,
        kind: "image",
        status: "uploading",
        blob_hash: null,
        chunk_size: 1024 * 1024,
        uploaded_bytes: 0,
        fingerprint: input.fingerprint,
      };
      return ok(attachment);
    }
    if (path === "/projects/qa/attachments/reference/chunk") {
      attachment.uploaded_bytes = attachment.size_bytes;
      return ok(attachment);
    }
    if (path === "/projects/qa/attachments/reference/complete") {
      attachment.status = "ready";
      attachment.blob_hash = "reference";
      return ok(attachment);
    }
    if (path === "/projects/qa/attachments/reference") return ok(attachment);
    if (path === "/projects") return ok([{ id: "qa", name: "测试项目 A" }]);
    if (path === "/projects/qa") return ok({ id: "qa", name: "测试项目 A" });
    const testJob = {
      id: "test-" + testMedia,
      target_id: "creation-" + testMedia,
      status: "running",
    };
    if (path === "/projects/qa/workbench/generate") {
      const payload = route.request().postDataJSON();
      assert.equal(
        payload.provider,
        (personal ? "personal_fixture_" : "fixture-") + testMedia,
      );
      assert.equal(payload.request_type, testMedia);
      assert.equal(payload.prompt_override, "窗边的绿植");
      generations++;
      if (testMedia === "image" && !personal)
        assert.deepEqual(payload.references, [
          { attachment_id: "reference", role: "reference" },
        ]);
      return ok(testJob);
    }
    if (path === "/projects/qa/jobs/" + testJob.id)
      return ok({ ...testJob, status: "succeeded" });
    if (path === "/projects/qa/generations")
      return ok([
        {
          id: "output",
          job_id: testJob.id,
          output_type: testMedia,
          output_blob_hash: "fixture",
        },
      ]);
    if (path === "/projects/qa/blobs/fixture" && testMedia === "video" &&
      new URL(route.request().url()).searchParams.get("view") === "playback")
      return route.fulfill({
        path: resolve("public/media/home-reference-updream.mp4"),
        contentType: "video/mp4",
      });
    if (
      path === "/projects/qa/blobs/fixture" ||
      path === "/projects/qa/blobs/reference"
    )
      return route.fulfill({ body: picture, contentType: "image/jpeg" });
    if (path === "/me")
      return ok({
        user: {
          id: personal ? "artist" : "admin",
          is_platform_admin: !personal,
        },
        memberships: [
          { project_id: "qa", role: personal ? "artist" : "admin" },
        ],
        projects: [],
      });
    if (path === "/admin/models/creative-models/management") {
      if (method === "GET") return ok({
        items: models.map(model => ({
          ...model, source: "model", provider: "creative_" + model.id,
          available: true, revision: 1, audience: {mode: "all", users: []},
          price_policy: "inherit", price: {mode: "unconfigured", amount: "0"},
        })), users: [],
      });
      const action = route.request().postDataJSON();
      assert.equal(action.id, models[0].id);
      models[0].is_default = action.action === "default";
      return ok({ id: action.id, revision: 2 });
    }
    if (path === "/admin/models/creative-models") return ok(models);
    if (
      path === "/admin/model-provider-templates" ||
      path === "/model-provider-templates"
    )
      return ok(templates);
    if (
      path.startsWith("/admin/model-provider-templates/") &&
      method === "PUT"
    ) {
      const b = route.request().postDataJSON();
      const id = path.split("/").at(-1);
      const current = templates.find((template) => template.id === id);
      const saved = { ...b, id, revision: (current?.revision ?? 0) + 1 };
      templates = [
        ...templates.filter((template) => template.id !== id),
        saved,
      ];
      return ok(saved);
    }
    if (path === "/admin/models/model-channels/check")
      return ok({ message: "连接通过；尚未验证生成。" });
    if (path === "/admin/models/model-channels" && method === "POST") {
      const b = route.request().postDataJSON();
      channels.push({
        ...b,
        token: undefined,
        id: "connection",
        enabled: true,
        revision: 1,
        has_token: true,
        models: [],
      });
      return ok({ id: "connection" });
    }
    if (
      [
        "/admin/models/model-channels",
        "/projects/qa/model-channels",
        "/me/model-channels",
      ].includes(path)
    )
      return ok({
        channels: path === "/me/model-channels" ? personalChannels : channels,
        suggestions: { "bailian-media": [
          { name: "万相 2.6 文生视频", model: "wan2.6-t2v", modality: "video", protocol: "bailian_video" },
        ] },
        protocols: {
          cloud_llm: {
            name: "文字模型 · LiteLLM（含 OpenAI 兼容）",
            types: ["text"],
            sdk_providers: { text: ["openai", "anthropic", "gemini", "deepseek", "mistral", "groq", "xai", "openrouter"] },
          },
          gpt_image: { name: "OpenAI Images", types: ["image"] },
          openai_video: { name: "OpenAI Videos", types: ["video"] },
          ark_video: { name: "火山方舟", types: ["video"] },
          minimax_image: { name: "MiniMax Image", types: ["image"] },
          minimax_video: { name: "MiniMax Video", types: ["video"] },
        },
      });
    if (path === "/me/model-channels/personal-connection/reset" && method === "POST") {
      const data = route.request().postDataJSON();
      const row = personalChannels.find(channel => channel.id === "personal-connection");
      assert.equal(data.revision, row.revision);
      assert.equal(data.target, "connection");
      if (data.remove_model_ids) {
        assert.deepEqual(data.remove_model_ids, row.models.map(model => model.id));
        row.models = [];
      }
      row.has_token = false;
      row.revision++;
      row.endpoint = templates.find(t => t.id === row.provider_template_id)?.endpoint ?? "";
      return ok({ endpoint: row.endpoint, has_token: false });
    }
    if (path.endsWith("/model-capabilities")) {
      const params = new URL(route.request().url()).searchParams;
      const model = params.get("model");
      const output = model.startsWith("MiniMax-M3") ? "text" : params.get("modality");
      const images = output === "text" ? 0 : 1;
      return ok({
        inputs: images ? ["text", "image"] : ["text"], outputs: [output],
        inputs_source: "directory", outputs_source: "directory",
        model_images: images, limit_images: images, suggested_images: images,
        model_videos: 0, limit_videos: 0, suggested_videos: 0, combined_limit: 16,
        image_use: output === "video" ? "first_frame" : "reference",
        documentation_url: null, parameters: {}, max_output_seconds: null,
        ...(model === seedance && { inherits_output_parameters: true,
          aspect_ratio_from_first_frame: true, parameters: seedanceParameters, max_output_seconds: 30 }),
      });
    }
    if (path.endsWith("/minimax-fixture/discover")) {
      const purpose = new URL(route.request().url()).searchParams.get("purpose");
      const documented = purpose === "image"
        ? [{ id: "image-01" }, { id: "MiniMax-H3-Image" }]
        : [{ id: "MiniMax-Hailuo-2.3" }, { id: "MiniMax-H3", note: "H3 使用新版视频接口" }];
      return ok({
        models: [], details: [], truncated: false,
        documented_models: documented.map((item) => ({ ...item, outputs: [purpose] })),
        documentation_url: "https://platform.minimax.cn/docs/guides/models-intro",
      });
    }
    if (path.endsWith("/discover"))
      return ok({
        models: ["my-text-model", "studio/artist", "studio/vision"],
        details: [
          { id: "my-text-model", name: "My Text Model" },
          { id: "studio/artist", name: "Studio Artist" },
          { id: "studio/vision", name: "Studio Vision" },
        ],
        message: "已读取模型列表",
      });
    if (path.endsWith("/models") && method === "POST") {
      const b = route.request().postDataJSON();
      channels[0].models.push({ ...b, id: "profile", revision: 1 });
      return ok(channels[0].models[0]);
    }
    if (path.endsWith("/ark-fixture/models/seedance") && method === "PUT") {
      savedSeedanceParameters = route.request().postDataJSON().parameters;
      savedSeedanceLimit = route.request().postDataJSON().max_video_seconds;
      return ok({});
    }
    return route.fulfill({
      status: 404,
      json: { error: { message: "Unexpected fixture " + path } },
    });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/admin/models`);
  await page.getByRole("button", { name: /取消.*默认/ }).click();
  await page.getByRole("button", { name: "将 文字模型 设为默认" }).waitFor();
  assert.equal(models[0].is_default, false);
  await page.getByRole("button", { name: "渠道管理", exact: true }).click();
  await page.getByRole("button", { name: "OpenAI", exact: true }).click();
  await page.getByLabel("API 密钥", { exact: true }).fill("fixture-secret");
  await page
    .getByRole("button", { name: "接入自己的服务", exact: true })
    .click();
  await page.getByRole("button", { name: "继续编辑", exact: true }).click();
  assert.equal(
    await page.getByLabel("API 密钥", { exact: true }).inputValue(),
    "fixture-secret",
  );
  await page.getByRole("button", { name: "保存连接", exact: true }).click();
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "模型 ID", exact: true });
  await page.getByRole("listbox", { name: "可选模型" }).waitFor();
  await page.screenshot({ path: resolve(out, "model-menu.png") });
  await picker.fill("my-text");
  await page.getByRole("option", { name: "my-text-model" }).waitFor();
  await picker.press("ArrowDown");
  await picker.press("Enter");
  assert.equal(await picker.inputValue(), "my-text-model");
  await picker.fill("custom-model");
  await page.getByText("没有匹配项，可使用输入的模型 ID。").waitFor();
  await picker.fill("my-text-model");
  const previousOverflow = await page.evaluate(() => document.body.style.overflow);
  await page
    .getByRole("button", { name: "添加到文字与理解", exact: true })
    .click();
  const newModel = page.getByRole("dialog");
  await newModel.waitFor();
  await newModel.getByRole("button", { name: /高级连接设置/ }).click();
  await newModel.getByText("文字模型 · LiteLLM（含 OpenAI 兼容）", { exact: true }).waitFor();
  const service = newModel.getByRole("button", { name: /^服务接口类型/ });
  await service.click();
  const providerSearch = newModel.getByRole("combobox", { name: "搜索服务接口类型" });
  await providerSearch.fill("anthropic");
  await providerSearch.press("Enter");
  await newModel.getByRole("button", { name: /^服务接口类型 · Anthropic/ }).waitFor();
  await service.click();
  await newModel.getByRole("option", { name: /^OpenAI \/ OpenAI/ }).click();
  await newModel.getByRole("button", { name: /输入理解能力/ }).click();
  await newModel.getByRole("switch", { name: "理解图片与视频关键帧", disabled: true }).waitFor();
  await page.screenshot({
    path: resolve(out, "model-editor.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "保存模型", exact: true }).click();
  const configuredRow = page.getByRole("button", {
    name: "编辑 my-text-model",
    exact: true,
  });
  await configuredRow.waitFor();
  assert.equal(await page.evaluate(() => document.body.style.overflow), previousOverflow,
    "Saving a model must restore scrolling on the parent page");
  assert.equal(
    (await configuredRow.innerText()).match(/my-text-model/g)?.length,
    1,
  );
  assert.equal(channels[0].models[0].model, "my-text-model");
  await picker.fill("my-text-model");
  await page
    .getByRole("button", { name: "编辑已配置模型", exact: true })
    .click();
  await page.getByRole("dialog", { name: "编辑模型" }).waitFor();
  assert.equal(channels[0].models.length, 1);
  await page.getByRole("button", { name: "关闭编辑" }).click();
  const directory = page.locator(".provider-directory");
  channels.push({
    ...channels[0],
    id: "minimax-fixture",
    name: "MiniMax",
    provider_template_id: "minimax",
    endpoint: "https://api.minimax.cn/v1",
    known_outputs: {
      "MiniMax-M3": "text",
      "MiniMax-M3.1-Flash": "text",
      "MiniMax-H3": "video",
    },
    models: ["MiniMax-H3", "MiniMax-M3"].map((id) => ({
      ...channels[0].models[0],
      id,
      name: id,
      model: id,
      modality: "video",
      protocol: "minimax_video",
    })),
  });
  await page.getByRole("button", { name: "视频生成", exact: true }).click();
  channels.push({
    ...channels[0], id: "ark-fixture", name: "方舟测试连接", provider_template_id: "ark",
    endpoint: "https://ark.cn-beijing.volces.com/api/v3",
    models: [{
      ...channels[0].models[0], id: "seedance", name: seedance, model: seedance,
      protocol: "ark_video", modality: "video", max_video_seconds: 12,
      parameters: { ...seedanceParameters, resolution: ["720p"] },
      configured_parameters: { resolution: ["720p"] },
    }],
  });
  assert.equal(new URL(page.url()).searchParams.get("purpose"), "video");
  await page.reload();
  await page.getByRole("button", { name: "视频生成", pressed: true }).waitFor();
  await directory.getByRole("button", { name: "方舟测试连接", exact: true }).click();
  await page.getByRole("button", { name: `编辑 ${seedance}`, exact: true }).click();
  const arkEditor = page.getByRole("dialog", { name: "编辑模型" });
  await arkEditor.getByText("使用首帧时，画面比例跟随首帧。").waitFor();
  await arkEditor.getByText("高级选项 · 参考图、生成参数与费用", { exact: true }).click();
  await arkEditor.getByRole("button", { name: "720p", pressed: true }).waitFor();
  const low = arkEditor.getByRole("slider", { name: "最短时长" });
  const high = arkEditor.getByRole("slider", { name: "最长时长" });
  assert.equal(await low.getAttribute("aria-valuetext"), "4 秒");
  assert.equal(await high.getAttribute("aria-valuetext"), "12 秒");
  const duration = arkEditor.getByRole("textbox", { name: "时长（秒）", exact: true });
  assert.equal(await duration.count(), 0);
  await low.press("ArrowRight");
  await high.press("ArrowLeft");
  await arkEditor.getByText("5–11 秒", { exact: true }).waitFor();
  await arkEditor.getByRole("button", { name: "单独指定" }).click();
  await duration.fill("5秒，31秒");
  assert.equal(await arkEditor.getByRole("button", { name: "保存模型" }).isEnabled(), false);
  await arkEditor.getByText("高级选项 · 参考图、生成参数与费用", { exact: true }).click();
  await arkEditor.getByRole("button", { name: /请检查「时长/ }).click();
  await duration.waitFor();
  await duration.fill("5秒，10秒");
  assert.equal(await arkEditor.getByRole("button", { name: "保存模型" }).isEnabled(), true);
  await arkEditor.getByText("指定 5、10 秒", { exact: true }).waitFor();
  await arkEditor.getByRole("button", { name: "清空时长（秒）", exact: true }).click();
  assert.equal(await high.getAttribute("aria-valuetext"), "30 秒");
  for (let i = 0; i < 22; ++i) await high.press("ArrowLeft");
  await arkEditor.getByText("4–8 秒", { exact: true }).waitFor();
  await arkEditor.getByRole("button", { name: "保存模型" }).click();
  await arkEditor.waitFor({ state: "hidden" });
  assert.deepEqual(savedSeedanceParameters, { resolution: ["720p"] });
  assert.equal(savedSeedanceLimit, 8);
  await directory.getByRole("button", { name: "MiniMax", exact: true }).click();
  await page
    .getByRole("button", { name: "编辑 MiniMax-M3", exact: true })
    .getByText("属于「文字与理解」，请更正用途")
    .waitFor();
  await page.getByRole("button", { name: "读取模型列表" }).click();
  await page.getByRole("status").filter({ hasText: "接口返回 0 个视频生成模型" }).waitFor();
  const h3 = page.getByRole("option", { name: "MiniMax-H3", exact: true });
  await h3.getByText("官方文档").waitFor();
  assert.equal(await page.getByRole("option", { name: "MiniMax-M3", exact: true }).count(), 0);
  await h3.click();
  await page.getByText("H3 使用新版视频接口", { exact: true }).waitFor();

  await page.getByRole("button", { name: "图片生成", exact: true }).click();
  await directory.getByRole("button", { name: "MiniMax", exact: true }).click();
  await page.getByRole("button", { name: "读取模型列表" }).click();
  await page.getByRole("status").filter({ hasText: "接口返回 0 个图片生成模型" }).waitFor();
  await page.getByRole("option", { name: "image-01", exact: true }).getByText("官方文档").waitFor();
  assert.equal(await page.getByRole("option", { name: "MiniMax-H3", exact: true }).count(), 0);
  await picker.press("Escape");
  assert.equal(generations, 0);
  await page.getByRole("button", { name: "视频生成", exact: true }).click();
  await directory.getByRole("button", { name: "MiniMax", exact: true }).click();
  await picker.fill("MiniMax-M3.1-Flash");
  assert.equal(
    await page
      .getByRole("button", { name: "添加到视频生成", exact: true })
      .isDisabled(),
    true,
  );
  await picker.fill("");
  await page
    .locator(".provider-model-list")
    .screenshot({ path: resolve(out, "configured-minimax.png") });
  assert.equal(
    await directory.getByText("Anthropic", { exact: true }).count(),
    0,
  );
  if (process.env.PROVIDER_FIXTURE_CATALOG) {
    for (const name of [
      "OpenRouter",
      "可灵 / Kling",
      "Vidu / 生数",
      "HeyGen",
      "OpenAI 兼容视频",
    ])
      await directory.getByRole("button", { name, exact: true }).waitFor();
    await directory.getByRole("button", { name: "阿里云百炼", exact: true }).click();
    await page.getByRole("heading", { name: "已配置模型" }).waitFor();
    await page.getByRole("button", { name: "浏览型号" }).click();
    await page.getByRole("option", { name: "wan2.6-t2v", exact: true }).click();
    assert.equal(await picker.inputValue(), "wan2.6-t2v");
    await page.getByRole("button", { name: "图片生成", exact: true }).click();
    await directory.getByRole("button", { name: "阿里云百炼", pressed: true }).waitFor();
    await page.getByRole("button", { name: "视频生成", exact: true }).click();
    await directory.getByRole("button", { name: "阿里云百炼", pressed: true }).waitFor();
    await directory
      .getByRole("button", { name: "Vidu / 生数", exact: true })
      .click();
    await page.getByRole("heading", { name: "测试视频生成" }).waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: "测试生成", exact: true })
        .isDisabled(),
      true,
    );
    await page.screenshot({ path: resolve(out, "video-directory.png") });
  }
  await page.getByRole("button", { name: "图片生成", exact: true }).click();
  assert.equal(
    await directory.getByText("Vidu / 生数", { exact: true }).count(),
    0,
  );
  if (process.env.PROVIDER_FIXTURE_CATALOG) {
    await directory
      .getByRole("button", { name: "WaveSpeed", exact: true })
      .waitFor();
    await directory
      .getByRole("button", { name: "OpenRouter", exact: true })
      .click();
    await page.screenshot({ path: resolve(out, "image-directory.png") });
  }
  await page.getByRole("button", { name: "文字与理解", exact: true }).click();
  await directory.getByRole("button", { name: "OpenAI", exact: true }).click();
  await page.screenshot({
    path: resolve(out, "providers-light.png"),
    fullPage: true,
  });
  await page.evaluate(() => (document.documentElement.className = "dark"));
  await page.locator(".dark .provider-choice[aria-pressed=true]").waitFor();
  await page.screenshot({
    path: resolve(out, "providers-dark.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "新增供应商模板", exact: true })
    .click();
  await page.getByLabel("模板标识", { exact: true }).fill("gateway");
  await page.getByLabel("显示名称", { exact: true }).fill("团队网关");
  const template = page.getByRole("dialog", { name: "新增供应商模板" });
  const icon = template.getByRole("button", {
    name: /^供应商图标(?: · |$)/,
  });
  await icon.click();
  const search = template.getByRole("combobox", { name: "搜索供应商图标" });
  await search.fill("no-such-provider");
  await template.getByText("没有匹配项", { exact: true }).waitFor();
  await search.fill("minimax");
  await search.press("Enter");
  assert.match(await icon.innerText(), /MiniMax/);
  const directoryMethod = template.getByRole("button", {
    name: /^模型列表读取方式(?: · |$)/,
  });
  await directoryMethod.click();
  await template
    .getByRole("option", { name: "手动填写模型 ID", exact: true })
    .click();
  await directoryMethod.press("ArrowDown");
  await template
    .getByRole("listbox", { name: "模型列表读取方式" })
    .press("Escape");
  assert.equal(await directoryMethod.getAttribute("aria-expanded"), "false");
  const capability = template.getByRole("radiogroup", { name: "配置用途" });
  await capability.getByRole("radio", { name: /视频生成/ }).click();
  await template.getByRole("switch", { name: "启用视频生成", exact: true }).click();
  await template
    .getByRole("button", { name: /^视频生成接入协议(?: · |$)/ })
    .click();
  await template
    .getByRole("option", { name: "OpenAI Videos", exact: true })
    .click();
  await template.screenshot({
    path: resolve(out, "template-dark.png"),
    animations: "disabled",
  });
  await page.evaluate(() => (document.documentElement.className = "light"));
  await template.screenshot({
    path: resolve(out, "template-after.png"),
    animations: "disabled",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await icon.click();
  const iconMenu = template.getByRole("listbox", { name: "供应商图标" });
  const iconBounds = await iconMenu.boundingBox();
  assert.ok(
    iconBounds && iconBounds.x >= 0 && iconBounds.x + iconBounds.width <= 390,
  );
  await page.screenshot({ path: resolve(out, "template-menu-mobile.png") });
  await search.press("Tab");
  assert.equal(await icon.getAttribute("aria-expanded"), "false");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .getByLabel("默认 Base URL", { exact: true })
    .fill("https://gateway.example/v1");
  await page.getByRole("button", { name: "保存模板", exact: true }).click();
  await page.getByRole("button", { name: "团队网关", exact: true }).waitFor();
  const savedTemplate = templates.find((t) => t.id === "gateway");
  assert.equal(savedTemplate.icon, "minimax");
  assert.equal(savedTemplate.discovery_protocol, "manual");
  assert.deepEqual(savedTemplate.routes.map((r) => r.modality).sort(), [
    "text",
    "video",
  ]);
  await page.reload();
  await page.getByRole("button", { name: "渠道管理", exact: true }).click();
  await page.getByRole("button", { name: "团队网关", exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "团队网关", exact: true }).click();
  await page.getByRole("button", { name: "编辑模板", exact: true }).click();
  const existingTemplate = page.getByRole("dialog", { name: "编辑供应商模板" });
  assert.equal(
    await existingTemplate.getByLabel("模板标识", { exact: true }).isEditable(),
    false,
  );
  await existingTemplate
    .getByRole("button", { name: /^模型列表读取方式(?: · |$)/ })
    .click();
  await existingTemplate
    .getByRole("option", { name: "OpenAI 兼容", exact: true })
    .click();
  await existingTemplate
    .getByText("密钥链接与接入说明", { exact: true })
    .click();
  await existingTemplate
    .getByLabel("接入说明", { exact: true })
    .fill("使用供应商密钥");
  await existingTemplate
    .getByRole("button", { name: "保存模板", exact: true })
    .click();
  await existingTemplate.waitFor({ state: "hidden" });
  assert.equal(
    templates.find((t) => t.id === "gateway").discovery_protocol,
    "openai",
  );
  await page.getByRole("button", { name: "编辑模板", exact: true }).click();
  await existingTemplate
    .getByText("密钥链接与接入说明", { exact: true })
    .click();
  assert.equal(
    await existingTemplate.getByLabel("接入说明", { exact: true }).inputValue(),
    "使用供应商密钥",
  );
  await existingTemplate
    .getByRole("button", { name: "关闭编辑", exact: true })
    .click();
  await page.screenshot({
    path: resolve(out, "providers-mobile.png"),
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  channels[0].models.push({
    id: "image",
    name: "图片测试模型",
    model: "demo",
    provider_name: "fixture-image",
    protocol: "gpt_image",
    modality: "image",
    enabled: true,
    parameters: { size: ["1024x1024", "1536x1024"] },
    max_reference_images: 1,
  });
  await page.reload();
  await page.getByRole("button", { name: "渠道管理", exact: true }).click();
  await page.getByRole("button", { name: "图片生成", exact: true }).click();
  await page.getByRole("button", { name: "OpenAI", exact: true }).click();
  await page.getByRole("button", { name: /^测试项目(?: · |$)/ }).click();
  await page.getByRole("option", { name: "测试项目 A" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  const input = page.getByLabel("参考图（可选）", { exact: true });
  await input.setInputFiles({
    name: "景观参考.jpg",
    mimeType: "image/jpeg",
    buffer: picture,
  });
  await page.getByText("已就绪", { exact: true }).waitFor();
  await page.getByRole("button", { name: "预览 景观参考.jpg" }).click();
  await page.getByRole("dialog", { name: "景观参考.jpg" }).waitFor();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  const chooseReplacement = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "替换 景观参考.jpg" }).click();
  await (
    await chooseReplacement
  ).setFiles({ name: "替换参考.jpg", mimeType: "image/jpeg", buffer: picture });
  await page.getByText("已就绪", { exact: true }).waitFor();
  await page.getByRole("button", { name: "移除 替换参考.jpg" }).click();
  await input.setInputFiles({
    name: "海岸晨光.jpg",
    mimeType: "image/jpeg",
    buffer: picture,
  });
  await page.getByText("已就绪", { exact: true }).waitFor();
  await page.screenshot({ path: resolve(out, "reference-selected.png") });
  await page.getByLabel("描述想生成的内容").fill("窗边的绿植");
  await page.getByRole("button", { name: "测试生成", exact: true }).click();
  await page.getByAltText("测试生成结果").waitFor();
  await page.getByRole("button", { name: "放大测试图片" }).click();
  await page.getByAltText("放大的测试生成结果").waitFor();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.screenshot({ path: resolve(out, "result-image.png") });
  testMedia = "video";
  channels[0].models.push({
    id: "video",
    name: "视频测试模型",
    model: "demo-video",
    provider_name: "fixture-video",
    protocol: "openai_video",
    modality: "video",
    enabled: true,
    parameters: { duration: [5, 10] },
    max_reference_images: 1,
  });
  await page.reload();
  await page.getByRole("button", { name: "渠道管理", exact: true }).click();
  await page.getByRole("button", { name: "视频生成", exact: true }).click();
  await page.getByRole("button", { name: "OpenAI", exact: true }).click();
  await page.getByRole("button", { name: /^测试项目(?: · |$)/ }).click();
  await page.getByRole("option", { name: "测试项目 A" }).click();
  await page.getByRole("button", { name: /添加参考图/ }).waitFor();
  await page.getByRole("button", { name: /^时长（秒）(?: · |$)/ }).waitFor();
  await page.getByLabel("描述想生成的内容").fill("窗边的绿植");
  await page.getByRole("button", { name: "测试生成", exact: true }).click();
  await page.getByRole("button", { name: "播放视频", exact: true }).click();
  await page.locator(".provider-result video").evaluate(
    (video) =>
      video.readyState >= 2 ||
      new Promise((resolve, reject) => {
        video.addEventListener("loadeddata", resolve, { once: true });
        video.addEventListener("error", reject, { once: true });
      }),
  );
  await page.screenshot({ path: resolve(out, "result-video.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: resolve(out, "media-mobile.png"),
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  assert.equal(generations, 2);
  const settingsUrl = new URL(
    "/projects/qa/settings?section=project&tab=services&purpose=image",
    page.url(),
  );
  await page.goto(settingsUrl.href);
  const settingsNav = page.getByRole("navigation", { name: "设置分类" });
  const navPlacement = () =>
    settingsNav.evaluate((nav) => {
      const [first, second] = [...nav.querySelectorAll("button")].map((item) =>
        item.getBoundingClientRect(),
      );
      return {
        vertical: second.top >= first.bottom,
        left: nav.getBoundingClientRect().left,
        width: nav.clientWidth,
      };
    });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const desktop = width === 1440;
    const picker = page.getByRole("button", { name: /^设置分类 · / });
    const choose = async label => {
      if (desktop) {
        await settingsNav.getByRole("button", { name: label }).click();
      } else {
        await picker.click();
        await page.getByRole("listbox", { name: "设置分类" }).getByRole("option", { name: label }).click();
      }
    };
    await choose(/项目资料/);
    await page.waitForURL(url => url.searchParams.get("section") === "project");
    const original = desktop ? await navPlacement() : null;
    if (desktop) assert.ok(original.vertical);
    else assert.equal(await settingsNav.count(), 0);
    await choose(/模型服务/);
    await page.waitForURL(url => url.searchParams.get("section") === "channels");
    const checkSection = async () => {
      await page.getByRole("navigation", { name: "模型用途" }).waitFor();
      if (desktop) {
        assert.deepEqual(await navPlacement(), original);
      } else {
        await page.getByRole("button", { name: "设置分类 · 模型服务", exact: true }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      }
    };
    await checkSection();
    await page.reload();
    await checkSection();
  }
  // A project artist gets their account connections without requiring project management rights.
  personal = true;
  testMedia = "image";
  personalChannels = [
    {
      ...channels[0],
      name: "私人图片服务",
      id: "personal-connection",
      models: [
        {
          ...channels[0].models.find((m) => m.modality === "image"),
          provider_name: "personal_fixture_image",
        },
      ],
    },
  ];
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    new URL(
      "/projects/qa/settings?section=channels&tab=personal&purpose=image",
      page.url(),
    ).href,
  );
  const mine = page.getByRole("region", { name: "我的模型", exact: true });
  await mine.getByRole("button", {name: "个人服务", exact: true}).click();
  await mine.getByRole("button", { name: "私人图片服务", exact: true }).click();
  assert.equal(
    await page
      .getByRole("button", { name: "全局默认模型", exact: true })
      .count(),
    0,
  );
  await mine.getByText("本次生成使用你的个人密钥和供应商额度。").waitFor();
  await mine.getByLabel("描述想生成的内容").fill("窗边的绿植");
  await mine.getByRole("button", { name: "测试生成", exact: true }).click();
  await mine.getByAltText("测试生成结果").waitFor();
  assert.equal(generations, 3);
  await page.screenshot({ path: resolve(out, "personal-image.png") });
  const resetConnection = mine.getByRole("button", { name: "重置连接配置", exact: true });
  await resetConnection.click();
  const confirmation = page.getByRole("alertdialog");
  const clearModels = confirmation.getByRole("checkbox", { name: /同时清空已配置模型/ });
  assert.equal(await clearModels.isChecked(), false);
  await confirmation.getByRole("button", { name: "取消" }).click();
  assert.equal(personalChannels[0].has_token, true);
  await resetConnection.click();
  await confirmation.getByRole("button", { name: "重置连接配置", exact: true }).click();
  await mine.getByText("连接配置已重置", { exact: true }).waitFor();
  assert.equal(personalChannels[0].has_token, false);
  assert.equal(personalChannels[0].models.length, 1);
  await resetConnection.click();
  await clearModels.check();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/personal-connection/reset") && response.ok()),
    confirmation.getByRole("button", { name: "重置连接配置", exact: true }).click(),
  ]);
  assert.equal(personalChannels[0].models.length, 0);
  await mine.getByRole("button", { name: "视频生成", exact: true }).click();
  if (process.env.PROVIDER_FIXTURE_CATALOG) {
    for (const name of ["腾讯混元", "阿里云百炼", "Muse Video（兼容渠道）"]) {
      await mine.getByRole("button", { name, exact: true }).click();
      const address = await mine.getByLabel("基础 URL", { exact: true }).inputValue();
      assert.equal(address, name === "腾讯混元" ? "https://tokenhub.tencentmaas.com/v1" : name === "阿里云百炼" ? "https://dashscope.aliyuncs.com/api/v1" : "");
    }
  }
  if (process.env.PROVIDER_FIXTURE_CATALOG) {
    assert.equal(await mine.getByRole("button", { name: "HappyWan · 阿里云百炼", exact: true }).count(), 0);
    await mine.getByRole("button", { name: "音频生成", exact: true }).click();
    for (const name of ["Google Gemini", "MiniMax", "ElevenLabs", "Mureka", "Atlas Cloud", "Sonilo", "阶跃星辰 / StepFun"]) {
      const provider = mine.getByRole("button", { name, exact: true });
      const logo = provider.locator(".model-brand-logo");
      await logo.waitFor({ state: "visible" });
      assert.ok(await logo.evaluate(async element => {
        if (element instanceof HTMLImageElement) {
          await element.decode();
          return element.naturalWidth > 0;
        }
        return getComputedStyle(element).maskImage !== "none";
      }), name);
      await provider.click();
      await mine.getByRole("heading", { name: "测试音频生成" }).waitFor();
    }
    await mine.locator(".provider-directory").screenshot({ path: resolve(out, "audio-provider-icons.png") });
  }
  assert.deepEqual(errors, []);
  console.log("Provider workspace browser checks passed");
} finally {
  await browser.close();
  server.close();
}
