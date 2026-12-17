import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const output = new URL('../node_modules/.cache/skill-links/refs.mjs', import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/skillReferences.ts', import.meta.url))],
  outfile: fileURLToPath(output), bundle: true, platform: 'node', format: 'esm'
});
const { skillReferences, referenceLabel } = await import(output.href);
const paths = ['SKILL.md', 'refs/media-generation.md', 'refs/灯光 参考.md', 'refs/names.txt',
  'refs/light.md', 'also/light.md', 'refs/路由.md', 'refs/notes.md'];

test('skills resolve only real documents, relative to the reading location', () => {
  const {resolve} = skillReferences(paths, 'refs/notes.md');
  assert.equal(resolve('../SKILL.md#tools'), 'SKILL.md');
  assert.equal(resolve('./light.md'), 'refs/light.md');
  assert.equal(resolve('../also/light.md'), 'also/light.md');
  assert.equal(resolve(encodeURIComponent('灯光 参考.md')), 'refs/灯光 参考.md');
  assert.equal(resolve('media-generation'), 'refs/media-generation.md');
  assert.equal(referenceLabel('refs/media-generation.md', 'media-generation.md'), 'media-generation');
  assert.equal(referenceLabel('refs/media-generation.md', '制作规范'), '制作规范');
  for (const bad of ['https://example.org/names.txt', '//elsewhere/names.txt', 'file:///names.txt',
      '../../refs/notes.md', '%2e%2e/%2e%2e/refs/notes.md', 'bad%.md', 'missing.md', '#anchor']) {
    assert.equal(resolve(bad), undefined);
  }
  const root = skillReferences(paths, 'SKILL.md');
  assert.equal(root.resolve('light.md'), undefined);
  assert.equal(root.resolve('light'), undefined);
  assert.equal(root.resolve('/refs/light.md'), 'refs/light.md');
});

test('prose, file mentions and wiki references are links, code and URLs are not rewritten', () => {
  const references = skillReferences(paths, 'SKILL.md');
  const doc = [
    '- 读《media-generation》和 [[refs/names.txt|人名表]]。然后见 refs/路由.md。',
    '- `refs/notes.md`、[官方说明](https://example.org/refs/notes.md)、[《media-generation》](refs/notes.md)。',
    '- 《不存在》、[[light]]、`do not edit refs/notes.md`',
    '', '```md', '《media-generation》', '```',
  ].join('\n');
  const html = renderToStaticMarkup(React.createElement(Markdown, {remarkPlugins:[remarkGfm,references.plugin]}, doc));
  assert.match(html, /href="\/refs\/media-generation.md">media-generation<\/a>/);
  assert.match(html, /href="\/refs\/names.txt">人名表<\/a>/);
  assert.match(html, /href="\/refs\/%E8%B7%AF%E7%94%B1.md"/i);
  assert.ok(html.includes('<a href="refs/notes.md">《media-generation》</a>'));
  assert.ok(html.includes('<a href="https://example.org/refs/notes.md">官方说明</a>'));
  assert.ok(html.includes('《不存在》、[[light]]'));
  assert.ok(html.includes('<code>do not edit refs/notes.md</code>'));
  assert.ok(html.includes('language-md">《media-generation》'));
  assert.equal((html.match(/<a /g) || []).length, 6);
});
