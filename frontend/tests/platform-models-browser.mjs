// Actual administrator UI + deterministic API fixtures. No live model calls or stored keys.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const out = resolve(process.env.MODEL_TEST_OUTPUT || '../test-results/platform-models');
await mkdir(out, { recursive: true });
const css = (await readdir(resolve('dist/assets'))).find(n => n.startsWith('index-') && n.endsWith('.css'));
await writeFile(resolve(out, 'production.css'), await readFile(resolve('dist/assets', css)));
await build({ stdin: { contents: `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'; import {BrowserRouter} from 'react-router-dom';
import {AuthProvider} from './src/lib/auth'; import {I18nProvider} from './src/lib/i18n'; import {ConfirmProvider} from './src/components/ui/confirm';
import ModelAdmin from './src/pages/ModelAdmin';
const q=new QueryClient({defaultOptions:{queries:{retry:false}}});
createRoot(document.getElementById('root')).render(<I18nProvider><QueryClientProvider client={q}><AuthProvider><BrowserRouter><ConfirmProvider><ModelAdmin/></ConfirmProvider></BrowserRouter></AuthProvider></QueryClientProvider></I18nProvider>);
`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, loader: { '.svg': 'dataurl', '.png': 'dataurl' }, outfile: resolve(out, 'fixture.js'), format: 'esm', jsx: 'automatic', alias: { '@': resolve('src') }, define: { 'process.env.NODE_ENV': '"development"' } });
await writeFile(resolve(out, 'index.html'), '<!doctype html><html class="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/production.css"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>');
const server = createServer(async (req, res) => { const name = ({ '/fixture.js': 'fixture.js', '/fixture.css': 'fixture.css', '/production.css': 'production.css' })[req.url] || 'index.html'; res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html'); res.end(await readFile(resolve(out, name))); });
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const requests = [], mutations = [], errors = [];
let isAdmin = true;
const models = ['text', 'image', 'video'].map((modality, i) => ({
  id: `model-${i}`, name: ['创作助手', '画面创作', '视频创作'][i], modality,
  description: '', enabled: true, is_default: false, revision: 1,
  available_routes: 1, route_count: 1, price_policy: 'inherit',
  price: { mode: 'unconfigured', amount: '0' },
  routes: [{ channel_name: '平台模型服务', profile_id: `profile-${i}`, enabled: true, available: true, priority: 0, weight: 1 }],
}));
const channel = { id: 'channel', name: '平台模型服务', endpoint: 'https://fixture.example/v1', enabled: true, has_token: true, revision: 1, models: [] };
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(6500);
  await page.addInitScript(() => {
    localStorage.setItem('inspiration_token', 'fixture-only');
    localStorage.setItem('inspiration_lang', 'zh');
  });
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', ''), method = route.request().method();
    requests.push(path);
    if (method !== 'GET') mutations.push({ path, data: route.request().postDataJSON() });
    const ok = json => route.fulfill({ json });
    if (path === '/me') return ok({ user: { id: 'admin', username: 'admin', display_name: '管理员', is_platform_admin: isAdmin }, projects: [] });
    if (path === '/admin/models/creative-models/management') {
      if (method === 'GET') return ok({
        items: models.map(m => ({
          ...m, provider: 'creative_' + m.id, source: 'model', available: m.enabled,
          audience: m.audience || {mode: 'all', users: []},
          routes: m.routes.map(route => ({
            ...route, id: route.profile_id, channel: route.channel_name, source: 'profile',
            name: m.name, model: m.name, audience: {mode: 'all', users: []},
          })),
        })), users: [],
      });
      const {id, revision, action, source, audience} = mutations.at(-1).data;
      const model = models.find(m => m.id === id);
      assert.equal(source, 'model');
      assert.equal(revision, model.revision);
      if (action === 'audience') model.audience = audience;
      if (action === 'enable' || action === 'disable') model.enabled = action === 'enable';
      if (action !== 'audience') model.is_default = action === 'default';
      return ok({ id, revision: ++model.revision });
    }
    if (path === '/admin/models/creative-models') return ok(models);
    if (path === '/admin/model-provider-templates') return ok([]);
    if (path === '/admin/models/model-channels/check') return ok({message: '地址与鉴权通过，模型目录可读取；尚未验证实际生成能力', model_count: 2});
    if (path === '/admin/models/model-channels/channel/discover') return ok({
      models: ['gpt-text-test', 'seedream-test'], truncated: false,
    });
    if (path === '/admin/models/model-channels/channel' && method === 'PUT') {
      channel.name = mutations.at(-1).data.name;
      channel.revision++;
      return ok({id: channel.id});
    }
    if (path === '/admin/models/model-channels') return ok({
      channels: [channel],
      protocols: {
        cloud_llm: {name: '文字兼容', types: ['text']}, gpt_image: {name: 'OpenAI Images 兼容', types: ['image']},
        ark_image: {name: '火山方舟图片', types: ['image']}, minimax_image: {name: 'MiniMax 图片', types: ['image']},
        minimax_video: {name: 'MiniMax 视频', types: ['video']},
      },
    });
    if (path === '/admin/models/model-channels/presets') return ok([]);
    console.warn('Unmatched fixture', method, path);
    return route.fulfill({ status: 404, json: { error: { message: `Unexpected fixture request: ${path}` } } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/admin/models`);
  await page.getByRole('heading', { name: '模型管理', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '我的模型', exact: true }).count(), 0);
  await page.getByRole('button', {name: '将 创作助手 设为默认'}).click();
  await page.locator('.model-star[aria-pressed=true]').waitFor();
  assert.equal(mutations[0].path, '/admin/models/creative-models/management');
  assert.equal(mutations[0].data.action, 'default');
  await page.getByRole('switch', {name: '停用 画面创作'}).click();
  await page.getByText('画面创作', {exact: true}).waitFor({state: 'hidden'});
  await page.locator('.model-list-counts button').filter({hasText: '已停用'}).click();
  await page.getByRole('switch', {name: '启用 画面创作'}).click();
  await page.getByText('画面创作', {exact: true}).waitFor({state: 'hidden'});
  await page.locator('.model-list-counts button').filter({hasText: '已启用'}).click();
  await page.getByText('画面创作', {exact: true}).waitFor();
  assert.deepEqual(mutations.map(m => m.data.action), ['default','disable','enable']);
  assert.ok(!requests.some(p => p.includes('model-channels')), 'List controls should not load connection details');
  await page.screenshot({ path: resolve(out, 'defaults-light.png'), fullPage: true });
  await page.evaluate(() => document.documentElement.className = 'dark');
  await page.screenshot({ path: resolve(out, 'defaults-dark.png'), fullPage: true });
  // Default models and advanced routing share the same channel editor.
  await page.getByRole('button', { name: '高级路由', exact: true }).click();
  await page.getByRole('button', { name: '连接模型服务', exact: true }).click();
  const channels = page.getByRole('button', { name: '渠道管理', exact: true });
  assert.equal(await channels.getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: '平台模型服务', exact: true }).click();
  await page.getByLabel('服务名称', {exact: true}).fill('网关测试');
  await page.getByLabel('API 密钥', {exact: true}).fill('test-only');
  await page.getByRole('button', { name: /测试连接|检测连接/ }).click();
  await page.getByText('地址与鉴权通过，模型目录可读取；尚未验证实际生成能力', {exact: true}).waitFor();
  await page.getByRole('button', { name: '保存连接', exact: true }).click();
  await page.getByRole('button', { name: '读取模型列表', exact: true }).click();
  await page.getByRole('option', {name: 'gpt-text-test'}).waitFor();
  assert.equal(channel.name, '网关测试');
  assert.equal(await page.getByText(/旧配置/).count(), 0);
  assert.ok(!requests.some(p => p.includes('import-legacy') || p.endsWith('/providers/test')));
  await page.screenshot({path: resolve(out, 'channel-models.png'), fullPage: true});
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '模型列表', exact: true }).click();
  await page.locator('.model-line').first().waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile overflow');
  await page.screenshot({ path: resolve(out, 'mobile.png'), fullPage: true });
  assert.ok(requests.every(p => !p.startsWith('/projects/')), 'Administrator UI used project endpoints');
  isAdmin = false; requests.length = 0;
  await page.reload();
  await page.getByRole('heading', { name: '仅平台管理员可管理全局模型' }).waitFor();
  assert.ok(requests.every(p => !p.startsWith('/admin/models')), 'Non-admin queried model secrets');
  assert.deepEqual(errors, []);
  console.log('PASS: platform defaults, shared channel editor, isolated endpoints, light/dark/mobile and non-admin guard');
} finally { await browser.close(); await new Promise(done => server.close(done)); }
