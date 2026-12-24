import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const output = new URL("../node_modules/.cache/writing-conversation/test.mjs", import.meta.url);
await build({
  stdin: {
    contents: [
      'export { mergeWritingTask, submitWritingTask } from "./writing/useWritingTask";',
      'export { writingMessages } from "./writing/writingMessages";',
      'export { api, ApiError } from "@/lib/api";',
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("../src/components", import.meta.url)),
  },
  outfile: fileURLToPath(output),
  bundle: true,
  external: ["react", "@tanstack/react-query"],
  format: "esm",
  platform: "node",
  plugins: [{
    name: "writing-session",
    setup(build) {
      build.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: "api", namespace: "mock" }));
      build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: [
          "export const api = { post() {}, get() {} };",
          "export class ApiError extends Error {}",
          "export const fetchApi = fetch, getToken = () => 'test', isAccessError = () => false;",
        ].join("\n"),
      }));
    },
  }],
});
const { mergeWritingTask, writingMessages, submitWritingTask, api, ApiError } = await import(output.href);

const task = {
  id: "aa-bb", target_id: "chat", request_key: "key", payload: { content: "修改开头" },
  created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:04Z",
  status: "running", result: { live: { phase: "writing", text: "灯塔" } },
};
const done = { ...task, status: "succeeded", result: { message_id: "aabb" } };

test("stale polls, other threads and reconnects cannot rewind progress or reopen a stopped turn", () => {
  for (const patch of [
    { status: "queued" }, { updated_at: "2026-01-02T08:00:03+08:00" },
    { id: "older", created_at: "2026-01-01T23:59:59Z" }, { target_id: "another" },
  ]) assert.equal(mergeWritingTask(task, { ...task, ...patch }), task);
  const stopped = mergeWritingTask(task, { ...task, status: "cancelled", result: null });
  assert.equal(stopped.result.live.text, "灯塔");
  assert.equal(mergeWritingTask(stopped, task), stopped);
  assert.equal(mergeWritingTask(stopped, done), stopped);
  const retry = { ...task, id: "retry", created_at: "2026-01-02T00:00:06Z" };
  assert.equal(mergeWritingTask(stopped, retry), retry);
});

test("committed answers replace a partial in place without exposing unverified changes", () => {
  const finishing = mergeWritingTask(task, done);
  const [, pending] = writingMessages([], finishing);
  assert.equal(pending.pending, "saving");
  assert.equal(pending.content, "灯塔");
  assert.equal(pending.proposal, null);
  const history = [
    { id: "question", role: "user", content: "修改开头" },
    { id: "aabb", role: "assistant", content: "灯塔亮了", proposal: { changes: [{}] } },
  ];
  for (const last of [task, done, finishing, { ...done, result: { output: { message: history[1] } } }]) {
    const messages = writingMessages(history, last);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].id, pending.id);
    assert.equal(messages[1].content, "灯塔亮了");
    assert.ok(messages[1].proposal);
  }
});

test("only the new question appears while retrying, never the preceding preview", () => {
  const stopped = { ...task, status: "cancelled" };
  assert.equal(writingMessages([], stopped)[1].pending, "interrupted");
  const [question, answer] = writingMessages([], stopped, "再试一次");
  assert.equal(question.content, "再试一次");
  assert.equal(answer.content, "");
  assert.equal(answer.pending, "sending");
});

test("skills remain attached to the submitted turn even while editing a new draft", () => {
  const selectedSkills = [{ id: "skill", name: "节奏", revision: 2 }];
  const active = { ...task, selectedSkills };
  assert.deepEqual(writingMessages([], active)[0].skills, selectedSkills);
  assert.deepEqual(writingMessages([], active, "新问题", [])[0].skills, []);
  const confirmed = { ...task, result: { live: { ...task.result.live, skills: selectedSkills } } };
  assert.deepEqual(writingMessages([], confirmed)[0].skills, selectedSkills);
});

test("a lost receipt never triggers a second POST or adopts another request", async t => {
  const failure = Object.assign(new ApiError("lost"), { status: 502 });
  const post = t.mock.method(api, "post", async () => { throw failure; });
  const get = t.mock.method(api, "get", async () => task);
  const send = key => submitWritingTask("project", "chat", key, task.payload);
  assert.equal(await send("key"), task);
  assert.equal(post.mock.callCount(), 1);
  await assert.rejects(send("different"), failure);
  assert.equal(post.mock.callCount(), 2);
  failure.status = 403;
  await assert.rejects(send("key"), failure);
  assert.equal(get.mock.callCount(), 2);
});
