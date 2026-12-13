import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { storyDrafts } from "./story-draft-fixture.mjs";

const cache = new URL("../node_modules/.cache/decision/", import.meta.url);
await mkdir(cache, { recursive: true });
const output = new URL("story-draft.mjs", cache);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/story-draft.ts", import.meta.url))],
  outfile: fileURLToPath(output), platform: "node", format: "esm",
});
const { readStoryDraft, isStoryDraft } = await import(output.href);

test("all four creation tools require actual content and a complete preview", () => {
  for (const draft of Object.values(storyDrafts())) {
    assert.ok(isStoryDraft(draft.tool));
    assert.deepEqual(readStoryDraft(draft).arguments, draft.arguments);
    assert.equal(readStoryDraft({ ...draft, proposal: { ...draft.proposal, summary: "另一个提案" } }), null);
    assert.equal(readStoryDraft({ ...draft, proposal: { ...draft.proposal, fingerprint: "" } }), null);
    assert.equal(readStoryDraft({ ...draft, arguments: { summary: draft.arguments.summary } }), null);
  }
  assert.ok(!isStoryDraft("story.edit_chapter"));
  assert.ok(!isStoryDraft("story.update_shots"));
});

test("a chapter can only be added to the novel previewed", () => {
  const { chapter, novel } = storyDrafts();
  chapter.arguments.novel_id = randomUUID();
  assert.equal(readStoryDraft(chapter), null);
  novel.arguments.opening_text = "　\n";
  assert.equal(readStoryDraft(novel), null);
});

test("script previews preserve full blocks and distinguish untitled sources, links and omissions", () => {
  const { screenplay: draft } = storyDrafts();
  draft.proposal.source.name = null;
  assert.equal(readStoryDraft(draft).proposal.source.ordinal, 1);
  draft.arguments.link_to_current_work = true;
  assert.equal(readStoryDraft(draft), null);
  draft.proposal.work = { kind: "work", name: "新作品", id: randomUUID() };
  assert.ok(readStoryDraft(draft));
  draft.arguments.source_chapter_id = randomUUID();
  assert.equal(readStoryDraft(draft), null);
  draft.arguments.source_chapter_id = draft.proposal.source.id;
  draft.proposal.scene_count += 1;
  assert.equal(readStoryDraft(draft), null);
  draft.proposal.scene_count -= 1;
  draft.arguments.scenes[0].blocks[0].text = " ";
  assert.equal(readStoryDraft(draft), null);
  draft.arguments.scenes[0].blocks.length = 0;
  assert.equal(readStoryDraft(draft), null);
});

test("new shots retain scene identity, append position, per-shot timing and full dialogue", () => {
  const { storyboard: draft } = storyDrafts();
  draft.proposal.parent.name = null;
  assert.equal(readStoryDraft(draft).arguments.shots[1].duration_sec, 4);
  for (const corrupt of [
    d => d.arguments.shots.pop(),
    d => d.proposal.parent.parent_id = randomUUID(),
    d => d.arguments.scene_id = randomUUID(),
    d => d.proposal.last_ordinal = -1,
    d => delete d.arguments.shots[0].dialogue,
    d => delete d.arguments.shots[1].duration_sec,
    d => d.arguments.shots[1].duration_sec = 0,
    d => d.arguments.shots[1].duration_sec = Infinity,
  ]) {
    const bad = structuredClone(draft);
    corrupt(bad);
    assert.equal(readStoryDraft(bad), null);
  }
});
