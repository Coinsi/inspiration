import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { QueryClient } from "@tanstack/react-query";

const output = new URL("../node_modules/.cache/conversation-stream/watch.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/conversation/useConversationStream.ts", import.meta.url))],
  outfile: fileURLToPath(output),
  bundle: true,
  external: ["react", "@tanstack/react-query"],
  platform: "node",
  format: "esm",
  plugins: [{
    name: "fake-session",
    setup(build) {
      build.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: "api", namespace: "mock" }));
      build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: "export const fetchApi = (...args) => fetch(...args); export const getToken = () => 'test';",
      }));
    }
  }],
});
const { watchConversation, watchVisibleConversation, shareConversation } = await import(output.href);
const tick = () => new Promise(resolve => setImmediate(resolve));

test("a live turn only updates its localized cache and restores polling on interrupted SSE", async (t) => {
  const client = new QueryClient();
  const states = [];
  const key = ["conversation", "project", "chat", "en"];
  let controller;
  t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response(new ReadableStream({
    start(value) { controller = value; },
  }))));
  const close = watchConversation(client, "project", "chat", "en", state => states.push(state));
  t.after(() => { close(); client.clear(); });
  const send = value => controller.enqueue(new TextEncoder().encode(value));
  const frame = ordinal => "event: snapshot\ndata: " +
    JSON.stringify({ id: "chat", messages: [{ ordinal }] }) + "\n\n";

  send(frame(6).slice(0, 12));
  await tick();
  assert.deepEqual(states, []);
  send(frame(6).slice(12));
  await tick();
  assert.deepEqual(states, ["connected"]);
  assert.equal(client.getQueryData(key).messages[0].ordinal, 6);
  assert.equal(client.getQueryData(key.slice(0, 3)), undefined);
  assert.equal(client.getQueryData(["conversation", "project", "chat", "zh"]), undefined);

  send(frame(4));
  send("event: unavailable\ndata: {}\n\n");
  await tick();
  assert.equal(client.getQueryData(key).messages[0].ordinal, 6);
  assert.deepEqual(states, ["connected", "idle"]);
});


test("incremental snapshots retain history, ignore stale turns and reconnect on missing rows", async (t) => {
  const client = new QueryClient();
  const states = [];
  const key = ["conversation", "project", "chat", "zh"];
  let stream, url;
  t.mock.method(globalThis, "fetch", path => {
    url = path;
    return Promise.resolve(new Response(new ReadableStream({
      start(controller) { stream = controller; },
    })));
  });
  const close = watchConversation(client, "project", "chat", "zh", value => states.push(value));
  t.after(() => { close(); client.clear(); });
  const emit = async (event, data) => {
    const frame = "event: " + event + "\ndata: " + JSON.stringify({id: "chat", ...data}) + "\n\n";
    const bytes = new TextEncoder().encode(frame);
    stream.enqueue(bytes.slice(0, bytes.length - 4));
    await tick();
    stream.enqueue(bytes.slice(bytes.length - 4));
    await tick();
  };
  await tick();
  assert.ok(url.endsWith("/events?updates=1"));
  const turn = (value, sequence, second = 0) => ({
    id: "t2", ordinal: 2, content: value,
    context: {production: {run_id: "w", event_sequence: sequence}},
    updated_at: "2026-12-12T10:00:0" + second + "Z",
  });
  const page = { title: "project name", has_older: true, messages: [
    {id: "t1", ordinal: 1, content: "first"}, turn("半", 2),
    {id: "t3", ordinal: 3, content: "next"},
  ] };
  await emit("snapshot", page);
  const first = client.getQueryData(key).messages[0];
  await emit("changes", {tail_id: "t3", messages: [turn("完成", 4, 3)]});
  const value = client.getQueryData(key);
  assert.equal(value.title, page.title);
  assert.ok(value.has_older && value.messages[0] === first);
  assert.deepEqual(value.messages.map(item => item.content), ["first", "完成", "next"]);
  await emit("changes", {tail_id: "t3", messages: [turn("older", 3, 4)]});
  await emit("changes", {tail_id: "t3", messages: [turn("older", 4, 1)]});
  await emit("snapshot", page);
  assert.equal(client.getQueryData(key).messages[1].content, "完成");
  assert.equal(states.at(-1), "connected");
  await emit("changes", {tail_id: "t3", messages: [{id: "t4", ordinal: 4, content: "wrong page"}]});
  assert.equal(states.at(-1), "idle");
  assert.equal(client.getQueryData(key).messages.length, 3);
});

test("late GET and POST responses cannot hide a review, drop a new reply or revive obsolete controls", async () => {
  const client = new QueryClient();
  const key = ["conversation", "p", "chat", "zh"];
  const turn = (ordinal, seq, status, is_current = true) => ({
    id: "turn" + ordinal, ordinal, status,
    context: { production: { run_id: "r", event_sequence: seq, is_current } },
  });
  const page = (...messages) => ({ id: "chat", messages });
  const queued = page(turn(1, 4, "queued"));
  const waiting = page(turn(1, 6, "needs_review"));
  client.setQueryDefaults(key, { structuralSharing: shareConversation });
  client.setQueryData(key, queued);
  let finish;
  const pending = client.fetchQuery({
    queryKey: key, queryFn: () => new Promise(resolve => { finish = resolve; }),
  });
  client.setQueryData(key, waiting);
  finish(queued);
  await pending;
  assert.deepEqual(client.getQueryData(key), waiting);
  client.setQueryData(key, queued);
  assert.deepEqual(client.getQueryData(key), waiting);
  const answer = page(turn(1, 5, "completed", false), turn(2, 7, "running"));
  client.setQueryData(key, answer);
  client.setQueryData(key, waiting);
  assert.deepEqual(client.getQueryData(key), answer);
  const latest = turn(2, 9, "completed");
  client.setQueryData(key, page(turn(1, 8, "running"), latest));
  assert.deepEqual(client.getQueryData(key), page(answer.messages[0], latest));
  client.clear();
});

test("a denied stream requests only the matching detail, never one closed by its user", async t => {
  const client = new QueryClient();
  const key = ["conversation", "project", "chat", "zh"];
  const reads = t.mock.method(client, "invalidateQueries");
  const states = [];
  let respond;
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => { respond = resolve; }));
  const open = () => watchConversation(client, "project", "chat", "zh", value => states.push(value));
  const previous = open();
  previous();
  respond(new Response(null, { status: 404 }));
  await tick();
  assert.equal(reads.mock.callCount(), 0);
  const close = open();
  t.after(() => { close(); client.clear(); });
  respond(new Response(null, { status: 403 }));
  await tick();
  assert.deepEqual(states, ["idle"]);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(reads.mock.calls[0].arguments, [{ queryKey: key, exact: true }]);
});

test("hidden windows release the reader, suppress retries and open a fresh snapshot on return", async t => {
  const page = new EventTarget();
  const visibility = value => {
    page.visibilityState = value;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  visibility("hidden");
  const client = new QueryClient();
  const states = [];
  const key = ["conversation", "project", "chat", "en"];
  const calls = [];
  t.mock.method(globalThis, "fetch", (_, { signal }) => {
    const turn = calls.push(signal);
    return Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: snapshot\ndata: " +
          JSON.stringify({ id: "chat", messages: [{ id: String(turn), ordinal: turn }] }) + "\n\n"));
        signal.addEventListener("abort", () => controller.close());
      },
    })));
  });
  const report = value => states.push(value);
  const stop = watchVisibleConversation(page, () =>
    watchConversation(client, "project", "chat", "en", report), report);
  t.after(() => { stop(); client.clear(); });
  await tick();
  assert.equal(calls.length, 0);
  visibility("visible");
  visibility("visible");
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(client.getQueryData(key).messages[0].id, "1");
  visibility("hidden");
  await tick();
  assert.ok(calls[0].aborted);
  assert.equal(states.at(-1), "idle");
  visibility("visible");
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(client.getQueryData(key).messages[0].id, "2");
  stop();
  visibility("visible");
  await tick();
  assert.ok(calls[1].aborted);
  assert.equal(calls.length, 2);
});
