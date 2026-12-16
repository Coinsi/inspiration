import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const cache = new URL('../node_modules/.cache/conversation-request/', import.meta.url);
await mkdir(cache, { recursive: true });
const output = new URL('request.mjs', cache);
await build({ entryPoints: [fileURLToPath(new URL('../src/components/workbench/conversationRequest.ts', import.meta.url))], outfile: fileURLToPath(output), platform: 'node', format: 'esm' });
const { createConversationControls, prepareConversationRequest } = await import(output.href);

test('automation is replayed exactly across an acknowledgement race, never added to a side turn', () => {
  const base = { content: '继续下一批', media: null, production: null };
  const automation = { mode: 'continuous', media: ['image'], budget_points: 100, max_outputs: 2 };
  const fresh = { ...base, automation };
  const active = { ...base, production: { run_id: 'main', action: 'interact', expected_revision: 7 } };
  const first = prepareConversationRequest(fresh, null);
  assert.deepEqual(prepareConversationRequest(active, first.request), first);
  const side = prepareConversationRequest(active, null);
  assert.deepEqual(prepareConversationRequest(fresh, side.request), side);
  const adjusted = { ...fresh, automation: { ...automation, budget_points: 10 } };
  assert.notEqual(prepareConversationRequest(adjusted, first.request).request.key, first.request.key);
});

test('asking, adjusting and appending the same text are different actions', () => {
  const send = action => ({ content: '换成夜景', production: { run_id: 'main', action, expected_revision: 7 } });
  const first = prepareConversationRequest(send('ask'), null);
  for (const action of ['interact', 'append', 'guidance', 'respond']) {
    assert.notEqual(prepareConversationRequest(send(action), first.request).request.key, first.request.key);
  }
  assert.deepEqual(prepareConversationRequest(send('ask'), first.request), first);
});

test('lost-response retry keeps its original body and key across live run revision changes', () => {
  const body = { content: '悬疑一些', media: null, production: { run_id: 'run', action: 'respond', expected_revision: 4 } };
  const sent = prepareConversationRequest(body, null);
  for (const production of [{ ...body.production, expected_revision: 7 }, null]) {
    const retry = prepareConversationRequest({ ...body, production }, sent.request);
    assert.deepEqual(retry, sent);
  }
});

test('changing the prompt, model or references creates a distinct request', () => {
  const body = { content: '雨夜', media: { provider: 'image', references: ['a'] }, production: null };
  const sent = prepareConversationRequest(body, null);
  for (const changed of [{ ...body, content: '白天' }, { ...body, media: { ...body.media, provider: 'other' } }, { ...body, media: { ...body.media, references: ['b'] } }]) {
    const next = prepareConversationRequest(changed, sent.request);
    assert.notEqual(next.request.key, sent.request.key);
    assert.deepEqual(next.body, changed);
  }
});

test('lost control responses preserve keys by user, conversation and message until acknowledged', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const entries = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: key => entries.delete(key),
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const send = createConversationControls();
  const first = send('alice.project.chat', 'm1', 'pause');
  const duplicate = send('alice.project.chat', 'm1', 'pause');
  assert.deepEqual(duplicate.body, first.body);
  for (const [scope, message] of [
    ['bob.project.chat', 'm1'], ['alice.project.other', 'm1'], ['alice.project.chat', 'm2'],
  ]) {
    assert.notEqual(send(scope, message, 'pause').body.request_key, first.body.request_key);
  }
  const recovered = createConversationControls();
  assert.deepEqual(recovered('alice.project.chat', 'm1', 'pause').body, first.body);
  const resume = recovered('alice.project.chat', 'm1', 'resume');
  assert.notEqual(resume.body.request_key, first.body.request_key);
  first.acknowledge();
  assert.deepEqual(createConversationControls()('alice.project.chat', 'm1', 'resume').body, resume.body);
  resume.acknowledge();
  assert.notEqual(recovered('alice.project.chat', 'm1', 'resume').body.request_key, resume.body.request_key);
});

test('control retry does not require browser storage', () => {
  const send = createConversationControls();
  const first = send('offline-tab', 'm2', 'cancel');
  assert.deepEqual(send('offline-tab', 'm2', 'cancel').body, first.body);
  first.acknowledge();
  assert.notEqual(send('offline-tab', 'm2', 'cancel').body.request_key, first.body.request_key);
});

test('an SSE update before an acknowledgement cannot turn a launch into new guidance', () => {
  const options = { profile: 'extended', allow_sandbox: true, use_memory: false };
  const data = { content: '开场', project_files: [{ kind: 'scene', id: 'scene', expected_updated_at: 'v1' }] };
  const start = { ...data, production: null, agent_options: options };
  const follow = { ...data, production: { run_id: 'run', expected_revision: 3, action: 'respond' } };
  const launch = prepareConversationRequest(start, null);
  assert.deepEqual(prepareConversationRequest(follow, launch.request), launch);
  const reply = prepareConversationRequest(follow, null);
  assert.deepEqual(prepareConversationRequest(start, reply.request), reply);
  for (const fresh of [
    { ...start, agent_options: { ...options, use_memory: true } },
    { ...follow, project_files: [{ ...data.project_files[0], expected_updated_at: 'v2' }] },
  ]) {
    assert.notEqual(prepareConversationRequest(fresh, launch.request).request.key, launch.request.key);
  }
});


test('a lost reply keeps its exact key through active, review and completed settings', () => {
  const input = { content: '把这一镜改成雨天', attachments: [{ attachment_id: 'file' }] };
  const start = { ...input, model_provider: 'cloud', scope: [{ target_id: 'shot' }],
    skills: [{ id: 'skill', revision: 3 }], production: null };
  const waiting = { ...input, model_provider: null, scope: [], skills: [], production: {
    run_id: 'run', action: 'respond', expected_revision: 4, expected_event_sequence: 87,
  } };
  const running = { ...start, production: { ...waiting.production, start_if_completed: true,
    expected_event_sequence: 88 }, agent_options: { profile: 'extended', use_memory: false } };
  for (const original of [start, waiting, running]) {
    const sent = prepareConversationRequest(original, null);
    for (const next of [start, waiting, running]) {
      assert.deepEqual(prepareConversationRequest(next, sent.request), sent);
      const changed = { ...next, attachments: [{ attachment_id: 'other' }] };
      assert.notEqual(prepareConversationRequest(changed, sent.request).request.key, sent.request.key);
    }
  }
  const sent = prepareConversationRequest(start, null);
  assert.notEqual(prepareConversationRequest({ ...start, model_provider: 'other' }, sent.request).request.key, sent.request.key);
});

test('a second live run must not inherit the key from an earlier follow-up', () => {
  const body = { content: '继续', production: { run_id: 'first', expected_revision: 1, action: 'respond' } };
  const sent = prepareConversationRequest(body, null);
  for (const change of [{ run_id: 'second' }, { action: 'approve_plan' }]) {
    const next = { ...body, production: { ...body.production, ...change } };
    assert.notEqual(prepareConversationRequest(next, sent.request).request.key, sent.request.key);
  }
});
