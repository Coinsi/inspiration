import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const src = path.join(repo, "frontend/src");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const locales = path.join(src, "locales");
const registry = read(path.join(locales, "languages.json"));
const domains = Object.fromEntries(fs.readdirSync(path.join(locales, "zh")).filter(f => f.endsWith(".json"))
  .map(f => [f.slice(0, -5), read(path.join(locales, "zh", f))]));
const problems = [];
const invariant = new Set(["CLI", "MCP", "Inspiration MCP", "PowerShell", "JPG / PNG / WebP ·", "Inspiration", "1 USD =", "CNY", "px · PNG",
  "https://api.example.com/v1", "skills/ai-director", "SKILL.md", "Ctrl / ⌘ + S", "UTF-8",
  "GB18030", "GitHub", "Google", "WISE", "MediaCMS", "AI", "Ctrl K", "Esc", "https://example.com", "/blog/", "MB", "INSPIRATION", "Inspiration ·", "· SHA256"]);
const categoryIds = new Set(["创作指南", "产品更新", "灵感笔记"]);
const attributes = new Set(["alt", "aria-label", "aria-description", "aria-placeholder", "aria-valuetext", "aria-roledescription", "placeholder", "title", "label", "description"]);
const words = /\p{Script=Han}|[A-Za-z]{2}/u;
const slots = value => [...new Set([...value.matchAll(/{{\s*(\w+)\s*}}/g)].map(m => m[1]))].sort().join(",");
const fail = description => problems.push(description);

function isDisplayedJsx(node) {
  let expression = node;
  let parent = expression.parent;
  while (parent && (ts.isParenthesizedExpression(parent) ||
    ts.isConditionalExpression(parent) && parent.condition !== expression ||
    ts.isBinaryExpression(parent) && parent.right === expression && [
      ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken,
    ].includes(parent.operatorToken.kind))) {
    expression = parent;
    parent = expression.parent;
  }
  if (parent && ts.isJsxExpression(parent)) parent = parent.parent;
  return parent && (ts.isJsxElement(parent) || ts.isJsxFragment(parent) ||
    ts.isJsxAttribute(parent) && attributes.has(parent.name.getText()));
}

function checkSource(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  function visit(node) {
    const report = reason => fail(path.relative(repo, file) + ":" +
      (source.getLineAndCharacterOfPosition(node.getStart()).line + 1) + " " + reason);
    const raw = ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
    if (raw) {
      const text = node.text.trim().replace(/\s+/g, " ");
      const apiCategory = file.endsWith("BlogShared.tsx") && categoryIds.has(text);
      if (text && !apiCategory && !invariant.has(text) &&
          (/\p{Script=Han}/u.test(text) || isDisplayedJsx(node) && words.test(text))) {
        report("Move user-facing copy to a locale resource: " + text.slice(0, 70));
      }
    }
    if (ts.isConditionalExpression(node) && /^(?:!?zh|!?isZh|(?:[\w.]+\.)?(?:lang|locale)\s*[!=]==?\s*["'][\w-]+["'])$/.test(node.condition.getText())) {
      report("Use a message key for language-specific copy");
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["t", "tr", "uiText", "message"].includes(node.expression.text)) {
      const options = node.arguments[1];
      let provided;
      if (!options) provided = new Set();
      else if (ts.isObjectLiteralExpression(options) && options.properties.every(p =>
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name))) {
        provided = new Set(options.properties.map(p => p.name.text));
      }
      function checkKey(key) {
        if (ts.isConditionalExpression(key)) {
          checkKey(key.whenTrue);
          checkKey(key.whenFalse);
        } else if (ts.isStringLiteralLike(key)) {
          const [group, id] = key.text.includes(":") ? key.text.split(":", 2) : ["core", key.text];
          const template = domains[group]?.[id] ?? domains[group]?.[id + "_other"];
          if (typeof template !== "string") return report("Unknown message " + key.text);
          if (provided) {
            for (const name of slots(template).split(",").filter(Boolean)) {
              if (!provided.has(name)) report(key.text + " needs interpolation parameter " + name);
            }
          }
        }
      }
      if (node.arguments[0]) checkKey(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function walk(dir, fn) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["dev", "locales", "__pycache__"].includes(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, fn);
    else fn(file);
  }
}
walk(src, file => { if (/\.tsx?$/.test(file) && !file.endsWith(".d.ts")) checkSource(file); });

const backend = path.join(repo, "backend/app/locales");
const desktop = path.join(repo, "desktop/src/locales");
function sameKeys(source, target, location) {
  for (const key of new Set([...Object.keys(source), ...Object.keys(target)])) {
    if (!Object.hasOwn(source, key) || !Object.hasOwn(target, key)) fail(location + " translation key mismatch: " + key);
    else if (typeof target[key] !== "string" || !target[key].trim() || slots(source[key]) !== slots(target[key])) fail(location + " invalid translation: " + key);
  }
}
const errors = read(path.join(backend, "zh/errors.json"));
const labels = read(path.join(backend, "zh/labels.json"));
const cli = path.join(repo, "cli/locales");
const terminal = read(path.join(cli, "zh.json"));
const native = read(path.join(desktop, "zh.json"));
const intents = new Map();
for (const dir of [desktop, backend, cli]) {
  if (JSON.stringify(read(path.join(dir, "languages.json"))) !== JSON.stringify(registry)) fail("Outdated registry at " + path.relative(repo, dir));
}
for (const language of Object.keys(registry)) {
  sameKeys(errors, read(path.join(backend, language, "errors.json")), language + " API");
  sameKeys(labels, read(path.join(backend, language, "labels.json")), language + " system labels");
  const commandMessages = read(path.join(cli, language + ".json"));
  sameKeys(terminal, commandMessages, language + " CLI");
  for (const [key, value] of Object.entries(terminal)) {
    const format = text => text?.match(/%[sdqw]/g)?.join(",") ?? "";
    if (format(commandMessages[key]) !== format(value)) fail(language + " CLI format arguments: " + key);
  }
  sameKeys(native, read(path.join(desktop, language + ".json")), language + " desktop");
  const commands = read(path.join(backend, language, "commands.json"));
  for (const intent of ["pause", "cancel", "resume", "confirm", "reject"]) {
    if (!Array.isArray(commands[intent]) || !commands[intent].length) fail(language + " missing " + intent + " command");
    for (const term of commands[intent] || []) {
      const normalized = term.replace(/[\s，。！？,.!?]/g, "").toLowerCase();
      if (!normalized || intents.has(normalized) && intents.get(normalized) !== intent) fail("Conflicting command: " + term);
      intents.set(normalized, intent);
    }
  }
}
walk(path.join(repo, "backend/app"), file => {
  if (!file.endsWith(".py")) return;
  const code = fs.readFileSync(file, "utf8");
  for (const m of code.matchAll(/\bmsg\(\s*["']([\w.]+)["']/g)) if (!Object.hasOwn(errors, m[1])) fail(path.relative(repo, file) + " unknown API message " + m[1]);
  for (const m of code.matchAll(/\b(?:display|label_ref)\(\s*["']([\w.]+)["']/g)) if (!Object.hasOwn(labels, m[1])) fail(path.relative(repo, file) + " unknown display message " + m[1]);
  if (/"(?:code|pricing)"\s*:\s*"[^"]+"\s*,\s*"message"\s*:\s*f?"[^"\n]*\p{Script=Han}/u.test(code)) {
    fail(path.relative(repo, file) + " contains an untranslated error or pricing message");
  }
  if (/\b(?:Unauthorized|Forbidden|NotFound|Conflict|CapabilityUnsupported|QuotaExceeded|ProviderError|Locked|TooManyAttempts)\(\s*f?["'][^"'\n]*\p{Script=Han}/u.test(code)) fail(path.relative(repo, file) + " contains an untranslated API error");
});
for (const file of fs.readdirSync(path.dirname(cli)).filter(name => name.endsWith(".go"))) {
  const code = fs.readFileSync(path.join(path.dirname(cli), file), "utf8");
  for (const [, key] of code.matchAll(/\btr\("([^"]+)"\)/g)) if (!Object.hasOwn(terminal, key)) fail(file + " unknown CLI message " + key);
}
const desktopSrc = path.dirname(desktop);
for (const name of ["main.cjs", "google-sign-in.cjs", "updates.cjs", "window-chrome.cjs"]) {
  const source = ts.createSourceFile(name, fs.readFileSync(path.join(desktopSrc, name), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function checkKey(node) {
    if (ts.isConditionalExpression(node)) {
      checkKey(node.whenTrue);
      checkKey(node.whenFalse);
    } else if (ts.isStringLiteralLike(node) && !Object.hasOwn(native, node.text)) {
      fail(name + " unknown native message " + node.text);
    }
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const index = { t: 0, nativeText: 1 }[node.expression.text];
      if (index !== undefined && node.arguments[index]) checkKey(node.arguments[index]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
const offline = fs.readFileSync(path.join(desktopSrc, "offline.html"), "utf8");
for (const [, key, source] of offline.matchAll(/data-message="(\w+)">([^<]*)</g)) {
  if (native[key] !== source) fail("Desktop offline fallback is out of sync: " + key);
}
if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
else console.log("Application message references, desktop and API catalogs verified.");
