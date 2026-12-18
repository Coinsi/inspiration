import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { File } from 'node:buffer';

const root = fileURLToPath(new URL('..', import.meta.url));
const cache = new URL('../node_modules/.cache/reference-selection/', import.meta.url);
await mkdir(cache, { recursive: true });
const output = new URL('components.mjs', cache);
await build({
  stdin: { contents: `export * from './src/components/workbench/referenceProblem'; export * from './src/components/workbench/attachmentSelection'; export * from './src/components/workbench/ConversationAttachments'; export * from './src/components/workbench/mediaParameters'; export * from './src/components/workbench/modelCapabilityFacts'; export * from './src/lib/i18n';`, resolveDir: root, loader: 'ts' },
  outfile: fileURLToPath(output), bundle: true, packages: 'external', platform: 'node', format: 'esm', jsx: 'automatic',
  alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) }, loader: { '.css': 'empty' },
  // Component tests exercise content and callbacks; real portals are covered by the browser suite.
  plugins: [{ name: 'inline-dialog', setup(builder) { builder.onLoad({ filter: /[\\/]ui[\\/]modal\.tsx$/ }, () => ({ contents: 'export function Modal({open, children}) { return open ? <div role="dialog">{children}</div> : null; }', loader: 'tsx' })); } }],
});
const { referenceProblem, referencePickState, referenceSelectionHint, preflightAttachmentFiles, ConversationAttachmentPicker, MessageAttachments, composerParameters, modelCapabilityFacts, I18nProvider } = await import(output.href);
globalThis.window = globalThis;
globalThis.document = { documentElement: {} };
globalThis.localStorage = { getItem: () => null, setItem: () => {} };

const image = { id: 'image', source_type: 'media_version', title: '人物图', kind: 'image', blob_hash: 'image-hash', role: 'reference' };
const video = { id: 'video', source_type: 'generation', title: '动作视频', kind: 'video', blob_hash: 'video-hash', role: 'reference' };
const audio = { id: 'audio', source_type: 'media_version', title: '对白音频', kind: 'audio', blob_hash: 'audio-hash', role: 'reference' };
const caps = { features: ['reference', 'video_reference'], max_reference_images: 2, max_reference_videos: 1 };

test('creator model hints respect frame roles, transport limits and selectable durations', () => {
  const model = { config: { model: 'doubao-seedance-2-5-260628', max_reference_images: 30 } };
  const facts = capabilities => Object.fromEntries(
    modelCapabilityFacts(model, 'video', capabilities).map(({ label, value }) => [label, value]),
  );
  const mixed = { ...caps, features: [...caps.features, 'first_frame', 'last_frame'],
    max_reference_images: 30, exclusive_frame_references: true, aspect_ratio_from_first_frame: true,
    param_schema: { duration: { enum: [12, 4, 8] }, resolution: { enum: ['720p'] } } };
  const info = facts(mixed);
  assert.equal(info['时长'], '4、8、12 秒');
  assert.match(info['关键帧'], /首尾帧各 1 张/);
  assert.match(info['素材参考'], /参考图最多 16 张.*参考视频最多 1 段.*合计最多 16 项/);
  assert.match(info['比例'], /沿用首帧比例/);
  assert.match(info['用法'], /分开使用/);
  assert.equal(info['输出'], '视频 · 720p');
  const frames = facts({ features: ['first_frame', 'last_frame', 'reference'], max_reference_images: 1,
    max_reference_only_images: 0,
    param_schema: { duration: { enum: [4, 5, 6] } } });
  assert.equal(frames['关键帧'], '仅首帧 1 张');
  assert.match(frames['素材参考'], /普通参考图未开放/);
  assert.equal(frames['时长'], '4–6 秒');
  assert.equal(facts({ ...mixed, max_reference_only_images: 1 })['素材参考'], '参考图最多 1 张 · 参考视频最多 1 段');
  assert.equal(facts({ ...mixed, supports_frame_pair: false, standalone_last_frame: true })['关键帧'], '首帧 1 张 · 单独尾帧 1 张');
  assert.equal(facts({ ...caps, modalities: ['image'] })['输出'], '当前渠道未开放视频生成');
  assert.equal(facts({ ...caps, features: ['reference'] })['关键帧'], '未开放首帧或尾帧');
  assert.deepEqual(facts(undefined), {});
  assert.equal(facts({ ...caps, param_schema: {}, max_video_seconds: 12 })['时长'], '渠道默认，最长 12 秒');
});
const saved = (item, id = item.id) => ({ ...item, id, filename: `${id}.file`, status: 'ready', size_bytes: 100, uploaded_bytes: 100, chunk_size: 100, saved_at: '2026-10-30T00:00:00Z' });
const draft = item => ({ client_id: item.id, filename: item.filename, kind: item.kind, role: item.role, state: 'ready', attachment: item });

test('image-driven video ratios follow the current references while preserving the text-only preference', () => {
  const model = {
    aspect_ratio_from_image: true,
    param_schema: { aspect_ratio: { enum: ['16:9', '9:16'] }, duration: { enum: [4, 6] } },
  };
  const preferences = Object.freeze({ aspect_ratio: '9:16', duration: 6 });
  for (const ref of [image, { ...image, role: 'first_frame' }, { role: 'last_frame' }, draft(saved(image))]) {
    const { ratioFromImage, controls } = composerParameters(model, preferences, [ref]);
    assert.equal(ratioFromImage, true);
    assert.deepEqual(controls, { duration: 6 });
  }
  assert.deepEqual(composerParameters(model, preferences, []).controls, preferences);
  assert.deepEqual(composerParameters(model, preferences, [video]).controls, preferences);
  const mixed = { ...model, aspect_ratio_from_image: false };
  assert.deepEqual(composerParameters(mixed, preferences, [image]).controls, preferences);
});

test('Seedance frame inputs inherit the ratio; text and ordinary multimodal references keep the selection', () => {
  const model = {
    aspect_ratio_from_first_frame: true,
    param_schema: {
      aspect_ratio: { enum: ['adaptive', '9:16'] },
      duration: { enum: [5, 30] },
      resolution: { enum: ['720p', '1080p'] },
    },
  };
  const saved = Object.freeze({ aspect_ratio: '9:16', duration: 30, resolution: '1080p' });
  for (const refs of [[], [image], [{ kind: 'image' }], [image, video]]) {
    assert.deepEqual(composerParameters(model, saved, refs).controls, saved);
  }
  for (const refs of [[{ role: 'first_frame' }], [{ ...image, role: 'first_frame' }, { ...image, role: 'last_frame' }]]) {
    const { ratioFromImage, controls } = composerParameters(model, saved, refs);
    assert.equal(ratioFromImage, true);
    assert.deepEqual(controls, { duration: 30, resolution: '1080p' });
  }
});

test('ordinary img2img and frame-only inputs follow the backend capability contract', () => {
  assert.equal(referenceProblem({ features: ['img2img'], max_reference_images: 1 }, [image]), '');
  const frames = { features: ['first_frame', 'last_frame'], max_reference_images: 2 };
  assert.equal(referenceProblem(frames, [{ ...image, role: 'first_frame' }, { ...image, role: 'last_frame' }]), '');
  assert.match(referenceProblem(frames, [image]), /未启用普通参考图/);
  assert.match(referenceProblem(caps, [{ ...video, role: 'first_frame' }]), /视频不能作为首帧/);
});

test('selection limits count local files, saved attachments and references together by kind', () => {
  const selection = { mode: 'video', capabilities: caps, references: [image, draft(saved(image, 'local'))] };
  assert.match(referencePickState(selection, image).problem, /最多支持 2 张/);
  assert.equal(referencePickState(selection, video).problem, '');
  assert.match(referencePickState({ ...selection, references: [...selection.references, draft(saved(video))] }, video).problem, /最多支持 1 个/);
  assert.match(referencePickState(selection, audio).problem, /不支持音频/);
});

test('multimodal generation accepts nine images and three videos while keeping frames separate', () => {
  const capabilities = {
    features: ['first_frame', 'last_frame', 'reference', 'video_reference'],
    max_reference_images: 9, max_reference_videos: 3, exclusive_frame_references: true,
  };
  const state = { mode: 'video', capabilities, references: Array(8).fill(image) };
  assert.equal(referencePickState(state, image).problem, '');
  state.references.push(image);
  assert.match(referencePickState(state, image).problem, /最多支持 9 张/);
  state.references.push(video, video);
  assert.equal(referencePickState(state, video).problem, '');
  state.references.push(video);
  assert.match(referencePickState(state, video).problem, /最多支持 3 个/);
  const first = { ...image, role: 'first_frame' };
  assert.match(referenceProblem(capabilities, [first, video]), /分开使用/);
});

test('H3 uses all three media types and a distinct frame mode without mutating the user settings', () => {
  const capabilities = {
    features: ['omni_reference', 'reference', 'audio_reference', 'video_reference', 'first_frame', 'last_frame'],
    max_reference_images: 9, max_reference_videos: 3, max_reference_audios: 3, max_reference_files: 12,
    exclusive_frame_references: true, aspect_ratio_from_first_frame: true, adaptive_reference_only: true,
    param_schema: { aspect_ratio: { enum: ['16:9', 'adaptive', '9:16'] }, generate_audio: { enum: [true, false] } },
  };
  const state = { mode: 'video', capabilities, references: [] };
  assert.equal(referencePickState(state, image).role, 'reference');
  const inputs = [image, video, audio];
  assert.equal(referenceProblem(capabilities, inputs), '');
  const valid = [...Array(9).fill(image), video, audio, audio];
  assert.equal(referenceProblem(capabilities, valid), '');
  assert.match(referenceProblem(capabilities, [...valid, video]), /12/);
  assert.match(referenceProblem(capabilities, Array(4).fill(audio)), /3/);
  assert.match(referenceProblem(capabilities, [{ ...video, duration_ms: 1999 }]), /15/);
  assert.match(referenceProblem(capabilities, Array(2).fill({ ...audio, duration_ms: 8000 })), /15/);
  assert.equal(referenceProblem(capabilities, [{ ...video, duration_ms: 15000 }, { ...audio, duration_ms: 15000 }]), '');
  assert.match(referencePickState(state, { ...audio, filename: 'song.flac' }).problem, /MP3/);
  assert.match(referencePickState(state, { ...video, size_bytes: 51 * 1024 ** 2 }).problem, /50 MB/);
  assert.match(referencePickState(state, { ...image, width: 960, height: 200 }).problem, /256/);
  const preferences = { aspect_ratio: 'adaptive', generate_audio: false };
  assert.deepEqual(composerParameters(capabilities, preferences, inputs).controls, preferences);
  const noMedia = composerParameters(capabilities, preferences, []);
  assert.deepEqual(noMedia.schema.aspect_ratio.enum, ['16:9', '9:16']);
  assert.equal(noMedia.controls.aspect_ratio, '16:9');
  assert.equal(preferences.aspect_ratio, 'adaptive');
  const frames = { ...state, references: [], preferFrames: true };
  assert.match(referencePickState(frames, audio).problem, /全能参考/);
  assert.equal(referencePickState(frames, image).role, 'first_frame');
  frames.references.push({ ...image, role: 'first_frame' });
  assert.equal(referencePickState(frames, image).role, 'last_frame');
  assert.deepEqual(composerParameters(capabilities, preferences, frames.references).controls, { generate_audio: false });
  assert.match(referenceProblem(capabilities, [...frames.references, audio]), /分开使用/);
  assert.deepEqual(preflightAttachmentFiles([
    new File(['a'], 'voice.wav', { type: 'audio/wav' }),
    new File(['b'], 'clip.mp4', { type: 'video/mp4' }),
    new File(['c'], 'start.png', { type: 'image/png' }),
  ], state).accepted.map(item => item.kind), ['audio', 'video', 'image']);
});

test('frame-only models choose supported available roles without treating frames as ordinary references', () => {
  const selection = { mode: 'video', capabilities: { features: ['first_frame', 'last_frame'], max_reference_images: 2 }, references: [] };
  assert.deepEqual(referencePickState(selection, image), { role: 'first_frame', problem: '' });
  assert.deepEqual(referencePickState({ ...selection, references: [{ ...image, role: 'first_frame' }] }, image), { role: 'last_frame', problem: '' });
  assert.match(referencePickState({ ...selection, mode: 'image' }, image).problem, /未启用普通参考图/);
  assert.match(referencePickState({ ...selection, references: [image, image] }, image).problem, /最多支持 2 张/);
});

test('frame slots cannot be duplicated even below the model image-count limit', () => {
  const capabilities = { features: ['first_frame', 'last_frame'], max_reference_images: 4 };
  const first = { ...image, role: 'first_frame' }, last = { ...image, role: 'last_frame' };
  assert.equal(referencePickState({ mode: 'video', capabilities, references: [first] }, first).role, 'last_frame');
  assert.match(referencePickState({ mode: 'video', capabilities, references: [first, last] }, image).problem, /各只能选一张/);
  assert.match(referenceProblem(capabilities, [first, first]), /各只能选一张/);
  assert.equal(referenceProblem(capabilities, [first, last]), '');
  const ordinary = { ...capabilities, features: [...capabilities.features, 'reference'] };
  assert.equal(referencePickState({ mode: 'video', capabilities: ordinary, references: [first] }, first).role, 'reference');
  assert.equal(referenceProblem(ordinary, [first, image]), '');
});

test('local upload preflight keeps supported files and reports each rejected filename', () => {
  const files = ['voice.mp3', 'one.png', 'two.png', 'clip.mp4', 'notes.txt'].map(name => new File(['content'], name));
  const result = preflightAttachmentFiles(files, { mode: 'video', capabilities: caps, references: [image] });
  assert.deepEqual(result.accepted.map(item => item.file.name), ['one.png', 'clip.mp4']);
  assert.equal(result.errors.length, 3);
  assert.match(result.errors[0], /^voice.mp3：.*不支持音频/);
  assert.match(result.errors[1], /^two.png：.*最多支持 2 张/);
  assert.match(result.errors[2], /^notes.txt：.*有效的图片、视频或音频/);
});

test('a single local batch reserves frame slots and discussion accepts all valid media kinds', () => {
  const images = ['one.png', 'two.png', 'three.png'].map(name => new File(['content'], name));
  const frames = preflightAttachmentFiles(images, { mode: 'video', capabilities: { features: ['first_frame', 'last_frame'], max_reference_images: 4 }, references: [] });
  assert.deepEqual(frames.accepted.map(item => item.role), ['first_frame', 'last_frame']);
  assert.match(frames.errors[0], /^three.png：.*各只能选一张/);
  const files = ['image.png', 'movie.mp4', 'voice.mp3'].map(name => new File(['content'], name));
  const discussion = preflightAttachmentFiles(files, { mode: 'text', capabilitiesError: 'offline', references: [] });
  assert.deepEqual(discussion.accepted.map(item => item.kind), ['image', 'video', 'audio']);
  assert.deepEqual(discussion.errors, []);
  assert.equal(preflightAttachmentFiles(files, { mode: 'text', references: Array(7).fill(image) }).accepted.length, 1);
});

test('old incompatible selections do not block a supported new kind, and discussion stays permissive', () => {
  assert.equal(referencePickState({ mode: 'video', capabilities: caps, references: [audio] }, image).problem, '');
  assert.equal(referencePickState({ mode: 'text', references: [image], capabilitiesError: 'offline' }, audio).problem, '');
  assert.match(referencePickState({ mode: 'text', references: Array(8).fill(image) }, audio).problem, /最多添加 8 项/);
});

test('loading, error and absent capability data never claim an unsupported model', () => {
  const base = { mode: 'video', references: [] };
  for (const [extra, expected] of [[{ capabilitiesLoading: true }, /正在读取/], [{ capabilitiesError: 'offline' }, /读取失败/], [{}, /尚未取得/]]) {
    assert.match(referencePickState({ ...base, ...extra }, video).problem, expected);
    assert.match(referenceSelectionHint({ ...base, ...extra }), expected);
    assert.doesNotMatch(referenceSelectionHint({ ...base, ...extra }), /不支持/);
  }
});

async function picker(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, gcTime: Infinity } } });
  client.setQueryData(['workbench-references', 'p', '', 0, true, true], { items: [image, video, audio], has_more: false });
  client.setQueryData(['saved-conversation-attachments', 'p', '', 0], { items: [saved(image), saved(video), saved(audio)], has_more: false });
  const removed = [], picked = [], added = [];
  const uploads = { items: [], remove: item => removed.push(item), addSaved: (...args) => added.push(args), ...props.uploads };
  let tree;
  const element = React.createElement(I18nProvider, null, React.createElement(QueryClientProvider, { client }, React.createElement(ConversationAttachmentPicker, { projectId: 'p', open: true, onClose() {}, mode: 'video', capabilities: caps, references: [], pickReference: item => picked.push(item), ...props, uploads })));
  await act(async () => { tree = create(element); });
  return { tree, removed, picked, added, async cleanup() { await act(async () => tree.unmount()); client.clear(); } };
}

test('library shows disabled unsupported types and aggregate limits while selected items remain removable', async () => {
  const p = await picker({ references: [image, audio], uploads: { items: [draft(saved(image, 'local'))] } });
  try {
    const imageButton = p.tree.root.findByProps({ 'aria-label': '引用 人物图' });
    assert.equal(imageButton.props.disabled, false);
    assert.equal(p.tree.root.findByProps({ 'aria-label': '引用 动作视频' }).props.disabled, false);
    const audioButton = p.tree.root.findByProps({ 'aria-label': '引用 对白音频' });
    assert.equal(audioButton.props.disabled, false);
    await act(async () => audioButton.props.onClick());
    assert.equal(p.picked[0].id, 'audio');
  } finally { await p.cleanup(); }
  const unavailable = await picker({ references: [{ ...image, id: 'existing' }], uploads: { items: [draft(saved(image, 'local'))] } });
  try {
    assert.equal(unavailable.tree.root.findByProps({ 'aria-label': '引用 人物图' }).props.disabled, true);
    assert.equal(unavailable.tree.root.findByProps({ 'aria-label': '引用 对白音频' }).props.disabled, true);
  } finally { await unavailable.cleanup(); }
});

test('saved picker shares limits and allows deselection after changing to an unsupported model', async () => {
  const p = await picker({ capabilities: { features: [], max_reference_images: 0 }, uploads: { items: [draft(saved(video))] } });
  try {
    await act(async () => p.tree.root.findAllByType('button').find(button => button.children.includes('对话附件')).props.onClick());
    assert.equal(p.tree.root.findByProps({ 'aria-label': '人物图' }).props.disabled, true);
    const selected = p.tree.root.findByProps({ 'aria-label': '动作视频' });
    assert.equal(selected.props.disabled, false);
    await act(async () => selected.props.onClick());
    assert.equal(p.removed[0].attachment.id, 'video');
  } finally { await p.cleanup(); }
});

test('saved frame-only additions use the same supported role as the library', async () => {
  const p = await picker({ capabilities: { features: ['first_frame'], max_reference_images: 1 } });
  try {
    await act(async () => p.tree.root.findByProps({ 'aria-label': '引用 人物图' }).props.onClick());
    assert.equal(p.picked[0].role, 'first_frame');
    await act(async () => p.tree.root.findAllByType('button').find(button => button.children.includes('对话附件')).props.onClick());
    await act(async () => p.tree.root.findByProps({ 'aria-label': '人物图' }).props.onClick());
    assert.equal(p.added[0][0].role, 'first_frame');
  } finally { await p.cleanup(); }
});

test('unknown capabilities disable new picks while errors offer a retry', async () => {
  let retries = 0;
  const p = await picker({ capabilities: undefined, capabilitiesError: 'offline', onRetryCapabilities: () => retries++ });
  try {
    assert.equal(p.tree.root.findByProps({ 'aria-label': '引用 人物图' }).props.disabled, true);
    await act(async () => p.tree.root.findAllByType('button').find(button => button.children.includes('重新读取')).props.onClick());
    assert.equal(retries, 1);
  } finally { await p.cleanup(); }
});

test('historical attachment previews and reuse preserve attachment and reference identities', async () => {
  const reused = [], attachment = saved(audio);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  client.setQueryData(["audio-preview", "/projects/p/blobs/audio-hash"], { status:"ready", peaks:[20,120,230,12], duration_ms:4300 });
  let tree;
  await act(async () => {
    tree = create(React.createElement(I18nProvider, null, React.createElement(QueryClientProvider, { client },
      React.createElement(MessageAttachments, {
      projectId: 'p', attachments: [attachment], references: [image], onReuse: item => reused.push(item),
    }))));
  });
  try {
    await act(async () => tree.root.findByProps({ 'aria-label': '预览 音频 1' }).props.onClick());
    const player = tree.root.findByProps({'data-density':'stage'});
    assert.match(player.findByType('audio').props.src, /\/blobs\/audio-hash\?/);
    assert.equal(player.findByProps({className:'audio-track'}).findByType('input').props.max, 4.3);
    assert.equal(player.findAllByProps({className:'audio-toggle'}).length, 1);
    await act(async () => tree.root.findByProps({ 'aria-label': '再次引用 音频 1' }).props.onClick());
    await act(async () => tree.root.findByProps({ 'aria-label': '再次引用 图片 1' }).props.onClick());
    assert.equal(reused[0].id, attachment.id);
    assert.equal(reused[0].filename, attachment.filename);
    assert.equal(reused[0].source_type, 'attachment');
    assert.equal(reused[1], image);
  } finally { await act(async () => tree.unmount()); }
});

test('historical image previews use media labels without exposing filenames or changing reuse data', async () => {
  const attachment={...saved(image),title:'image',filename:'人物服装参考.webp'};
  const unnamed={...image,id:'unnamed',title:'image',blob_hash:null};
  const reused=[];
  let tree;
  await act(async () => {
    tree=create(React.createElement(I18nProvider,null,React.createElement(MessageAttachments,{
      projectId:'p',attachments:[attachment],references:[unnamed],onReuse:item=>reused.push(item),
    })));
  });
  try {
    // Older requests bind library references first and uploads second.
    assert.equal(tree.root.findByProps({'aria-label':'预览 图片 2'}).props.disabled,false);
    assert.doesNotMatch(JSON.stringify(tree.toJSON()), /人物服装参考\.webp/);
    assert.equal(tree.root.findByProps({'aria-label':'预览 图片 1'}).props.disabled,true);
    assert.equal(tree.root.findAllByProps({className:'message-attachment-fallback'}).length,1);
    await act(async()=>tree.root.findByProps({'aria-label':'再次引用 图片 1'}).props.onClick());
    assert.equal(reused[0],unnamed,'display names must not replace the original reference object');
  } finally { await act(async()=>tree.unmount()); }
});

test('HappyWan can use a single last frame while keeping frames and reference images separate', () => {
  const caps = {features: ['reference', 'first_frame', 'last_frame'], max_reference_images: 16,
    exclusive_frame_references: true, standalone_last_frame: true};
  const last = {kind: 'image', role: 'last_frame'};
  assert.equal(referenceProblem(caps, [last]), '');
  assert.match(referenceProblem(caps, [last, {kind: 'image', role: 'reference'}]), /分开/);
  assert.match(referenceProblem({...caps, standalone_last_frame: false}, [last]), /首帧/);
});
