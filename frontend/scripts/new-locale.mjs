import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const [input, ...rest] = process.argv.slice(2);
if (!input || rest.length) throw new Error("Usage: npm run locales:new -- <BCP-47 language tag>");
const [locale] = Intl.getCanonicalLocales(input.replaceAll("_", "-"));
const read = async file => JSON.parse(await readFile(file, "utf8"));
const web = path.join(repo, "frontend/src/locales");
const api = path.join(repo, "backend/app/locales");
const desktop = path.join(repo, "desktop/src/locales");
if (Object.hasOwn(await read(path.join(web, "languages.json")), locale)) throw new Error(locale + " is already registered");

const cli = path.join(repo, "cli/locales");
const targets = [path.join(web, locale), path.join(api, locale), path.join(desktop, locale + ".json"), path.join(cli, locale + ".json")];
for (const target of targets) {
  const exists = await access(target).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  if (exists) throw new Error("Language resources already exist: " + target);
}
const plurals = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
function emptyMessages(source, pluralize = false) {
  const entries = Object.keys(source).flatMap(key => pluralize && key.endsWith("_other")
    ? plurals.map(form => [key.slice(0, -6) + "_" + form, ""]) : [[key, ""]]);
  return Object.fromEntries(entries);
}
const files = new Map();
for (const name of (await readdir(path.join(web, "zh"))).filter(f => f.endsWith(".json"))) {
  files.set(path.join(targets[0], name), emptyMessages(await read(path.join(web, "zh", name)), true));
}
for (const name of ["errors.json", "labels.json"]) {
  files.set(path.join(targets[1], name), emptyMessages(await read(path.join(api, "zh", name))));
}
files.set(path.join(targets[1], "commands.json"), Object.fromEntries(Object.keys(await read(path.join(api, "zh/commands.json"))).map(key => [key, []])));
files.set(targets[3], emptyMessages(await read(path.join(cli, "zh.json"))));
files.set(targets[2], emptyMessages(await read(path.join(desktop, "zh.json"))));
for (const [file, messages] of files) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(messages, null, 2) + "\n", { flag: "wx" });
}
console.log("Created resources for " + locale + ". Translate them, register the language in src/locales/languages.json, then run locales:sync and locales:check.");
