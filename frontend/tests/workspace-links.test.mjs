import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";

const source = await readFile(new URL("../src/lib/workspace-links.ts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const { projectReturnPath, workspacePath, workspaceLink, workspaceStagePath } =
  await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));

const root = "/projects/film";
const url = (path) => new URL(root + "/" + path, "https://studio.invalid");
const link = (target, from) => new URL(workspaceLink("film", target, from), from);
const back = (place) => place.searchParams.get("return");

test("both workspace entry points preserve the exact timeline, rehearsal, scene and conversation", () => {
  for (const location of [
    "cuts?timeline=first&clip=voice", "director?rehearsal=last", "storyboard?scene=bookshop",
    "workbench?view=chat&draft=letter", "workbench?conversation=one&message=two&ordinal=5",
  ]) {
    const origin = url(location);
    for (const target of ["materials", "library", "assets", "evidence", "materials?source=generated", "materials?tab=trash"]) {
      const place = link(target, origin);
      assert.equal(back(place), origin.pathname + origin.search);
      for (const next of ["library", "materials", "assets", "materials?tab=trash"]) {
        assert.equal(back(link(next, place)), back(place));
      }
    }
    const task = link("tasks?operation=agent", origin);
    assert.equal(task.searchParams.get("operation"), "agent");
    assert.equal(back(task), (origin.pathname + origin.search).split("&message")[0]);
  }
});

test("generated, trash and upload stay distinct from file management and directory import", () => {
  for (const [path, current] of [
    ["materials?source=generated", "materials?source=generated"],
    ["materials?source=generated&tab=trash", "materials?tab=trash"],
    ["materials?source=generated&tab=processing", "materials"],
    ["assets/import", "assets/import"], ["assets/cast-member", "assets"],
    ["library?folder=footage", "library"], ["shots?shot=one", "storyboard"],
    ["agent?run=review", "tasks?operation=agent"], ["tasks?operation=agent", "tasks?operation=agent"],
    ["settings", "settings?section=project"], ["settings?section=quota", "settings?section=quota"],
    ["settings?section=channels&tab=services", "settings?section=channels"],
    ["settings?section=creative", "settings?section=creative"],
  ]) assert.equal(workspacePath("film", url(path)), current, path);
  assert.equal(workspaceStagePath("assets/import"), "materials");
  assert.equal(workspaceStagePath("methods/shot-continuity"), "skills");
  assert.equal(workspaceStagePath("library"), "materials");
  const upload = link("materials?import=1", url("cuts?timeline=a"));
  assert.equal(upload.searchParams.get("import"), "1");
  const directory = link("assets/import", upload);
  assert.equal(directory.searchParams.has("import"), false);
  assert.equal(back(directory), root + "/cuts?timeline=a");
  const catalog = link("assets?kind=character&q=night", upload);
  const importer = link("assets/import", catalog);
  assert.equal(back(importer), catalog.pathname + catalog.search);
  assert.equal(back(link("assets/import", importer)), back(importer));
  assert.equal(link("assets", importer).href, catalog.href);
  assert.equal(back(link("library", importer)), root + "/cuts?timeline=a");
  assert.equal(back(link("assets/import", url("workbench?draft=first"))), root + "/workbench?draft=first");
  assert.equal(back(link("materials", upload)), root + "/cuts?timeline=a");
});

test("reject foreign project and normalized traversal paths without accumulating nested return URLs", () => {
  for (const path of [null, "/projects/film2/cuts", "//bad.invalid", "https://bad.invalid", "javascript:alert(1)",
    root + "/../other/shots", root + "/%2e%2e/other", root + "/%2Fother", root + "/%5Cother", root + "/\\other",
  ]) assert.equal(projectReturnPath(path, root), null);
  assert.equal(back(link("materials", url("tasks?return=%2Fprojects%2Ffilm%2Fworks&status=active"))),
    root + "/tasks?status=active");
  assert.equal(back(link("library", url("materials?return=https://bad.invalid"))), null);
  assert.equal(back(link("tasks", new URL("https://studio.invalid/projects/other/cuts"))), null);
});
