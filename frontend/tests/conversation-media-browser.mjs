// Actual components with deterministic local media. No provider calls or project writes.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const out = resolve('../test-results/conversation-media');
await mkdir(out, { recursive: true });
const css = (await readdir(resolve('dist/assets'))).find(name => name.startsWith('index-') && name.endsWith('.css'));
await writeFile(resolve(out, 'production.css'), await readFile(resolve('dist/assets', css)));
await build({ stdin: { contents: `
import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
import {BrowserRouter} from 'react-router-dom'; import {I18nProvider} from './src/lib/i18n';
import {ConversationGenerationProgress} from './src/components/workbench/ConversationGenerationProgress';
import {ConversationMediaResults} from './src/components/workbench/ConversationMedia';
import {productionBriefStatus} from './src/components/workbench/ProductionTask';
import './src/components/workbench/conversations.css';
window.calls=[]; window.summary=productionBriefStatus;
function Fixture(){
 const [phase,setPhase]=useState('queued'),[kind,setKind]=useState('video');
 const [batch,setBatch]=useState(undefined);
 const [time,setTime]=useState({});
 window.changeTime=setTime;
 window.changePhase=setPhase; window.changeKind=setKind; window.changeBatch=setBatch;
 const outputs=[1,2].map(i=>({id:kind+i,type:kind,blob_hash:kind+i,
   ...(kind==='video' && i===1 ? {width:1280,height:720,clip_timing:{target_ms:4000,actual_ms:4460}} : {})}));
 const title=phase==='queued'?'等待生成雨夜镜头':phase==='materializing'?'正在接收雨夜镜头':'正在生成雨夜镜头';
 return <main><p className="fixture-assistant">创作助理</p>
 <ConversationGenerationProgress onDetails={()=>window.details=true}
 steps={(batch?.items||[]).map((item,i)=>({id:item.task_id,validation:item.validation,message:['雾中的港口','系缆绳的手','远处的航道','汽笛','船尾灯','堤岸的灯光和潮水一同消失在远方的雾里，镜头缓缓拉远'][i]}))}
 progress={{kind,phase,title,batch,message:phase==='queued'?'生成请求已提交，正在等待开始。':phase==='materializing'?'生成服务已返回，正在保存并检查媒体文件。':'正在按参考图生成，完成后会显示在这里。',started_at:null,updated_at:null,...time,completed_outputs:0}}/>
 {phase==='completed'&&<ConversationMediaResults projectId="fixture" outputs={outputs} disabled={false}
 reuse={(output,mode)=>window.calls.push({action:'reuse',id:output.id,mode})}
 onRecreate={output=>window.calls.push({action:'recreate',id:output.id})}
 onReference={(output,selection)=>{window.calls.push({action:'reference',id:output.id,...selection});document.getElementById('target-composer')?.focus();}}/>}</main>;
}
createRoot(document.getElementById('root')).render(<I18nProvider><BrowserRouter><Fixture/></BrowserRouter></I18nProvider>);
`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, loader: { '.svg': 'dataurl', '.png': 'dataurl' }, outfile: resolve(out, 'fixture.js'), format: 'esm', jsx: 'automatic', alias: { '@': resolve('src') }, define: { 'process.env.NODE_ENV': '"development"' } });
await writeFile(resolve(out, 'index.html'), '<!doctype html><html class="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/production.css"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0;background:hsl(var(--bg));color:hsl(var(--fg))}main{max-width:880px;margin:48px auto;padding:0 20px}.fixture-assistant{font-size:13px;color:hsl(var(--muted));margin-bottom:24px}</style><div id="root"></div><script type="module" src="/fixture.js"></script></html>');
const film = await readFile(resolve('public/media/home-reference-updream.mp4'));
const svg = index => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450"><rect width="800" height="450" fill="${index === '1' ? '#263640' : '#3e393b'}"/><path d="M140 450 L290 170 L510 170 L660 450" fill="#6f7f85"/><rect x="350" y="90" width="100" height="250" rx="50" fill="#202529"/></svg>`;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.local');
  if (url.searchParams.get('view') === 'thumbnail' || url.pathname.includes('/blobs/image')) {
    const poster = svg(url.pathname.at(-1));
    // A thumbnail can have a different ratio than the underlying film.
    res.setHeader('Content-Type', 'image/svg+xml');
    res.end(url.pathname.includes('/blobs/video') ? poster.replace('height="450"', 'height="600"') : poster);
    return;
  }
  if (url.pathname.includes('/blobs/video')) { res.setHeader('Content-Type', 'video/mp4'); res.end(film); return; }
  if (url.pathname.startsWith('/api/')) { res.statusCode = 500; res.end('Unexpected API request'); return; }
  const name = ({'/fixture.js':'fixture.js','/fixture.css':'fixture.css','/production.css':'production.css'})[url.pathname] || 'index.html';
  res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(await readFile(resolve(out, name)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [], writes = [], videoRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.includes('/blobs/video') && url.searchParams.get('view') !== 'thumbnail') videoRequests.push(url.pathname);
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('.conversation-generation[data-phase=queued]').getByText('已提交，等待开始', {exact:true}).waitFor();
  const labels = await page.evaluate(() => ['queued','waiting_job','validating_job','running'].map(status => window.summary({status:status==='queued'?'queued':'running',tasks:[{status,role:'generator'}]}).label));
  assert.deepEqual(labels, ['已提交，等待开始','正在等待生成结果','正在检查生成结果','正在创作']);
  assert.equal(await page.evaluate(() => window.summary({status:'running',tasks:[{role:'impact',status:'running'}]}).label), '正在处理你的补充');
  await page.screenshot({ path: resolve(out, 'waiting-light.png'), fullPage: true });
  await page.evaluate(() => window.changePhase('generating'));
  await page.locator('.conversation-generation[data-phase=generating]').getByText('正在生成视频', {exact:true}).waitFor();
  const elapsed = page.locator('.conversation-request-time');
  assert.equal(await elapsed.count(), 0);
  await page.evaluate(() => window.changeTime({
    started_at: new Date(Date.now()-27*3600000).toISOString(),
    updated_at: new Date(Date.now()-3*60000).toISOString(),
  }));
  await elapsed.getByText(/本轮已过 1\s*天 3\s*小时/).waitFor();
  await elapsed.getByText(/最近更新/).waitFor();
  await page.evaluate(() => document.documentElement.className='dark');
  await page.screenshot({ path: resolve(out, 'waiting-dark.png'), fullPage: true });
  await page.setViewportSize({ width:390,height:844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: resolve(out, 'waiting-mobile.png'), fullPage: true });
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await page.locator('.conversation-generation-spin').evaluate(el => getComputedStyle(el).animationName), 'none');
  await page.evaluate(() => window.changeBatch({
    total: 36, retrying_reads: 2, counts: { completed: 29, generating: 1, failed: 1, queued: 4, materializing: 1 },
    items: [
      ['completed', 'completed', '结果已就绪'], ['generating', 'generating', '正在生成视频'],
      ['materializing', 'validating', '正在校验'], ['failed', 'uncertain', '待核对'],
      ['queued', 'provider_queued', '服务商排队中'], ['queued', 'pending_dispatch', '等待提交'],
    ].map(([phase,stage,title],i) => ({position: i+28, task_id: 's'+i, validation: stage === 'validating' ? {done:3,total:8} : undefined, phase, stage, title, kind:'video'})),
  }));
  const batch = page.locator('.conversation-batch');
  await batch.getByText('已完成 29 / 36 项').waitFor();
  await batch.getByText('1 项需处理').waitFor();
  await batch.getByText('校验 3/8', {exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.summary({
    status: 'running', tasks:[{status:'running',role:'coordinator',validation:{done:24,total:48}}],
  }).label), '已校验 24 / 48 个文件');
  await batch.getByText(/有 2 项暂时无法读取结果/).waitFor();
  await batch.getByText(/本轮已过 1\s*天 3\s*小时/).waitFor();
  assert.equal(await batch.locator('li[data-stage=uncertain]').innerText().then(t=>t.includes('待核对')),true);
  for (const width of [320,390,1080]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await batch.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
    await page.screenshot({ path: resolve(out, 'batch-' + width + '.png'), fullPage: true });
  }
  await batch.getByRole('button', { name: '查看全部 36 项' }).click();
  assert.ok(await page.evaluate(() => window.details));
  await page.setViewportSize({ width:390,height:844 });
  await page.evaluate(() => { window.changeBatch(undefined); window.changePhase('materializing'); });
  await page.locator('.conversation-generation[data-phase=materializing]').getByText('正在读取生成结果', {exact:true}).waitFor();
  await page.evaluate(() => window.changeTime({
    started_at: new Date(Date.now()-5*60000).toISOString(), updated_at: "bad-date",
  }));
  await elapsed.getByText(/本轮已过 5\s*分钟/).waitFor();
  assert.equal(await elapsed.getByText(/最近更新/).count(), 0);
  await page.evaluate(() => window.changeTime({ started_at: new Date(Date.now()+3600000).toISOString() }));
  await elapsed.waitFor({ state: 'detached' });
  await page.evaluate(() => {window.changeKind('image');window.changePhase('completed');});
  await page.getByRole('button',{name:'讨论这张',exact:true}).first().waitFor();
  assert.equal(await page.locator('.conversation-generation').count(),0);
  await page.getByRole('button',{name:'讨论这张',exact:true}).first().click();
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)),{action:'reference',id:'image1',index:0});
  await page.locator('.conversation-result-more button').first().click();
  await page.getByRole('menuitem',{name:'调整原要求',exact:true}).first().click();
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)),{action:'recreate',id:'image1'});
  await page.locator('.conversation-result-more button').first().click();
  await page.getByRole('menuitem',{name:'生成视频',exact:true}).first().click();
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)),{action:'reuse',id:'image1',mode:'video'});
  await page.locator('.conversation-result-more button').first().click();
  await page.screenshot({ path: resolve(out, 'results-mobile.png'), fullPage: true });
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1440,height:1000});
  await page.evaluate(() => document.documentElement.className='light');
  await page.getByRole('button',{name:'对比这两个结果',exact:true}).click();
  await page.getByRole('dialog',{name:'对比本轮结果',exact:true}).waitFor();
  await page.screenshot({ path: resolve(out, 'compare-light.png'), fullPage: true });
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(),0);
  await page.evaluate(() => { const input=document.createElement('input');input.id='target-composer';input.style.position='fixed';input.style.left='-10000px';document.body.append(input); });
  await page.getByRole('button',{name:'对比这两个结果',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'讨论这张',exact:true}).first().click();
  assert.equal(await page.getByRole('dialog').count(),0);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'target-composer');
  await page.evaluate(() => window.changeKind('video'));
  await page.waitForFunction(() => document.querySelectorAll('.media-player-poster img').length === 2 &&
    [...document.querySelectorAll('.media-player-poster img')].every(img => img.complete && img.naturalWidth));
  const players = page.locator('.conversation-media-result .media-player');
  const notice = page.locator('.conversation-clip-timing');
  assert.equal(await notice.count(), 1);
  assert.match(await notice.textContent(), /原片 4\.46 秒.*预设 4 秒/);
  assert.equal(await page.locator('.conversation-media-result').nth(1).locator('.conversation-clip-timing').count(), 0);
  const settleLayout = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  async function assertFitted(index, ratio) {
    await settleLayout();
    const box = await players.nth(index).evaluate(el => {
      const screen = el.querySelector('.media-player-screen').getBoundingClientRect();
      return { width: screen.width, height: screen.height, player: el.getBoundingClientRect().width };
    });
    assert.ok(box.height > 0 && Math.abs(box.width - box.height * ratio) < 1, JSON.stringify(box));
    assert.ok(Math.abs(box.width - box.player) < 1, 'the player must not add empty side panels');
    return box;
  }
  // Simulate a short message pane even on a wide desktop. Recorded dimensions
  // win over a cropped thumbnail. Without dimensions, use the poster until play.
  await page.evaluate(() => document.querySelector('main').style.setProperty('--message-pane-height', '234px'));
  const compact = await assertFitted(0, 16 / 9);
  await assertFitted(1, 4 / 3);
  await page.evaluate(() => document.querySelector('main').style.removeProperty('--message-pane-height'));
  assert.ok((await assertFitted(0, 16 / 9)).width > compact.width);
  assert.deepEqual(videoRequests, [], 'Opening the conversation should only fetch posters.');
  await page.locator('.conversation-result-more button').first().click();
  await page.getByRole('menuitem',{name:'选择片段讨论',exact:true}).first().click();
  await page.waitForFunction(() => document.querySelector('video').duration > 0);
  assert.ok(videoRequests.length && videoRequests.every(path => path.endsWith('/video1')));
  await page.getByRole('spinbutton',{name:'视频 1 / 2讨论开始秒数',exact:true}).fill('0.1');
  await page.getByRole('spinbutton',{name:'视频 1 / 2讨论结束秒数',exact:true}).fill('0.5');
  await page.getByRole('button',{name:'带入对话',exact:true}).click();
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)),{action:'reference',id:'video1',index:0,startSeconds:0.1,endSeconds:0.5});
  await page.locator('.conversation-result-more button').first().click();
  await page.getByRole('menuitem',{name:'选择片段讨论',exact:true}).first().click();
  await page.getByRole('spinbutton',{name:'视频 1 / 2讨论开始秒数',exact:true}).fill('2');
  await page.getByRole('spinbutton',{name:'视频 1 / 2讨论结束秒数',exact:true}).fill('1');
  assert.equal(await page.getByRole('button',{name:'带入对话',exact:true}).isDisabled(),true);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'播放视频',exact:true}).nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('video')[1].currentTime > 0);
  await assertFitted(1, 16 / 9);
  await page.getByRole('button',{name:'暂停视频',exact:true}).click();
  await players.nth(1).locator('button[aria-pressed]').click();
  assert.ok(await players.nth(1).locator('video').evaluate(video => video.muted));
  await players.nth(1).locator('.media-player-controls button').last().click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await settleLayout();
  assert.ok(await players.nth(1).locator('video').evaluate(video => {
    const ratio = video.videoWidth / video.videoHeight;
    return Math.abs(video.clientWidth - Math.min(innerWidth, innerHeight * ratio)) < 1 &&
      Math.abs(video.clientHeight - Math.min(innerHeight, innerWidth / ratio)) < 1 &&
      getComputedStyle(video).objectFit === 'contain';
  }));
  await page.evaluate(() => document.exitFullscreen());
  await assertFitted(1, 16 / 9);
  await page.getByRole('button',{name:'对比这两个结果',exact:true}).click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await page.getByRole('dialog').locator('video').count(),2);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.changePhase('failed'));
  assert.equal(await page.locator('.conversation-generation').count(),0);
  assert.deepEqual(writes,[]); assert.deepEqual(errors,[]);
  console.log('PASS truthful stages, terminal replacement, light/dark/mobile, reduced motion, result discussion/recreate callbacks, image/video comparison, validated video discussion range, no writes.');
} finally { await browser.close(); await new Promise(resolve=>server.close(resolve)); }
