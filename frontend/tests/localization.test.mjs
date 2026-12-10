import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import React from "react";
import { act, create } from "react-test-renderer";

const registry = JSON.parse(await readFile(new URL("../src/locales/languages.json", import.meta.url), "utf8"));
const output = new URL("../node_modules/.cache/localization-tests/app.mjs", import.meta.url);
await mkdir(new URL(".", output), { recursive: true });
await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../src", import.meta.url)), loader: "tsx",
    contents: 'export * from "./lib/localization"; export * from "./lib/i18n"; export { JOB_LABEL } from "./lib/task-center"; export { timelineIssue } from "./lib/timeline-interaction"; export { modelCapabilityFacts } from "./components/workbench/modelCapabilityFacts";',
  },
  outfile: fileURLToPath(output), bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic",
  plugins: [{
    name: "test-only-arabic-catalog",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]locales[\\/]languages\.json$/ }, () => ({
        loader: "json", contents: JSON.stringify({ ...registry, ar: { name: "العربية", short: "ع", tag: "ar", dir: "rtl", sentenceSeparator: " " } }),
      }));
      builder.onLoad({ filter: /[\\/]locales[\\/]loaders\.ts$/ }, async ({ path }) => ({
        loader: "ts",
        contents: (await readFile(path, "utf8")).replace("export const loaders = {", 'export const loaders = { ar: async () => { await new Promise(r => setTimeout(r, 15)); return { default: { core: { contentLanguage: "لغة المحتوى", unit_zero: "صفر", unit_one: "واحد", unit_two: "اثنان", unit_few: "قليل", unit_many: "كثير", unit_other: "آخر" } } }; },'),
      }));
    },
  }],
});
const { i18n, selectLanguage, storedLanguage, formatLocale, resolveLanguage, currentLanguage, message, I18nProvider, useI18n,
  JOB_LABEL, timelineIssue, modelCapabilityFacts } = await import(output.href);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

test("regional and invalid preferences resolve before rendering", () => {
  assert.equal(resolveLanguage("en_US"), "en");
  assert.equal(resolveLanguage("ar-EG"), "ar");
  assert.equal(resolveLanguage("invalid!"), "zh");
  assert.equal(resolveLanguage("__proto__"), "zh");
});

test("article, shot and timeline counts use each locale’s plural rules", () => {
  for (const [key, noun, unit] of [
    ["website:articleCount", "article", "篇文章"],
    ["common:shotCount", "shot", "个镜头"],
    ["editing:timelineCount", "timeline", "条时间线"],
  ]) {
    for (const count of [0, 1, 2]) {
      assert.equal(message(key, { lng: "en", count }), count + " " + noun + (count === 1 ? "" : "s"));
      assert.equal(message(key, { lng: "zh", count }), count + " " + unit);
    }
  }
});

test("switching a registered third locale updates live labels, direction and plurals without losing input", async () => {
  const prefs = new Map(), attributes = {};
  globalThis.localStorage = { getItem: k => prefs.get(k) ?? null, setItem: (k, v) => prefs.set(k, v) };
  globalThis.document = { documentElement: { setAttribute: (k, v) => { attributes[k] = v; } } };
  function Editor() {
    const { t } = useI18n();
    const [draft, setDraft] = React.useState("");
    return React.createElement("input", { title: t("contentLanguage"), value: draft, onChange: setDraft, "data-job": JOB_LABEL.succeeded });
  }
  let view;
  try {
    await act(async () => { view = create(React.createElement(I18nProvider, null, React.createElement(Editor))); });
    await act(async () => { view.root.findByType("input").props.onChange("Unsent draft"); });
    await act(async () => { await Promise.all([selectLanguage("ar-EG"), selectLanguage("en-GB")]); });
    assert.equal(currentLanguage(), "en");
    assert.equal(view.root.findByType("input").props.title, "Content language");
    assert.match(JOB_LABEL.succeeded, /[A-Za-z]/);
    await act(async () => { await selectLanguage("ar"); });
    assert.equal(view.root.findByType("input").props.title, "لغة المحتوى");
    assert.equal(view.root.findByType("input").props.value, "Unsent draft");
    assert.equal(storedLanguage(), "ar");
    assert.equal(document.documentElement.dir, "rtl");
    assert.equal(attributes["data-app-language"], "ar");
    assert.equal(formatLocale(), "ar");
    assert.equal(message("unit", { count: 2 }), "اثنان");
    assert.equal(message("unit", { count: 5 }), "قليل");
    assert.equal(message("unit", { count: 12 }), "كثير");
    assert.equal(message("core:coverPreview"), i18n.t("core:coverPreview", { lng: "zh" }));
  } finally {
    await act(async () => { view?.unmount(); await selectLanguage("zh"); });
    delete globalThis.localStorage;
    delete globalThis.document;
  }
});

test("validation identifies the audio clip even when its name contains the word for subtitles", async () => {
  const edit = { items: [{ duration_ms: 1000, in_point_ms: 0 }], visuals: [], subtitles: [],
    audio: [{ name: "字幕版配乐", start_ms: 0, duration_ms: 2000, in_point_ms: 0, fade_in_ms: 0, fade_out_ms: 0, gain_db: 0 }] };
  for (const locale of ["zh", "en"]) {
    await selectLanguage(locale);
    const issue = timelineIssue(edit);
    assert.equal(issue.track, "audio");
    assert.equal(issue.index, 0);
    assert.ok(issue.message.includes(edit.audio[0].name));
  }
  await selectLanguage("zh");
});

test("the new-locale command scaffolds all clients and CLDR forms without exposing unfinished copy", async () => {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const temporary = path.resolve(tmpdir());
  const mirror = await mkdtemp(path.join(temporary, "inspiration-locale-test-"));
  const fixtures = [
    "frontend/scripts/new-locale.mjs", "frontend/src/locales/languages.json", "frontend/src/locales/zh",
    "backend/app/locales/zh", "desktop/src/locales/zh.json", "cli/locales/zh.json",
  ];
  const read = async name => JSON.parse(await readFile(path.join(mirror, name), "utf8"));
  try {
    for (const file of fixtures) {
      const target = path.join(mirror, file);
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(repo, file), target, { recursive: true });
    }
    const command = () => execFileSync(process.execPath, [path.join(mirror, fixtures[0]), "ar"], { stdio: "pipe" });
    command();
    const billing = await read("frontend/src/locales/ar/billing.json");
    for (const form of new Intl.PluralRules("ar").resolvedOptions().pluralCategories) {
      assert.equal(billing["durationWeeks_" + form], "");
    }
    assert.deepEqual(Object.keys(await read("backend/app/locales/ar/errors.json")), Object.keys(await read("backend/app/locales/zh/errors.json")));
    assert.deepEqual(Object.keys(await read("backend/app/locales/ar/labels.json")), Object.keys(await read("backend/app/locales/zh/labels.json")));
    assert.deepEqual((await read("backend/app/locales/ar/commands.json")).pause, []);
    assert.equal((await read("desktop/src/locales/ar.json")).reconnect, "");
    assert.equal((await read("cli/locales/ar.json")).usage, "");
    assert.equal(Object.hasOwn(await read("frontend/src/locales/languages.json"), "ar"), false);
    assert.throws(command, /already exist/);
  } finally {
    if (path.dirname(mirror) === temporary) await rm(mirror, { recursive: true, force: true });
  }
});

test("model capabilities keep their IDs while descriptions, limits and units change language", async () => {
  const model = { config: { route_count: 2 } };
  const caps = { modalities: ["video"], features: ["reference", "video_reference"], max_reference_images: 2,
    max_reference_videos: 1, param_schema: { duration: { enum: [4, 8, 12] } } };
  try {
    await selectLanguage("en");
    const english = modelCapabilityFacts(model, "video", caps);
    assert.equal(english.find(f => f.id === "duration").value, "4, 8, 12 s");
    assert.equal(english.find(f => f.id === "references").value, "Up to 2 reference images · Up to 1 reference video");
    await selectLanguage("zh");
    const chinese = modelCapabilityFacts(model, "video", caps);
    assert.deepEqual(chinese.map(f => f.id), english.map(f => f.id));
    assert.equal(chinese.find(f => f.id === "duration").value, "4、8、12 秒");
  } finally { await selectLanguage("zh"); }
});
