// Real chat layout with deterministic server receipts and prerecorded local covers.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assistantDefaults, signedInUser, startChatFixture } from './chat-fixture.mjs';

const { browser, out, url, close } = await startChatFixture('../test-results/search-gallery');
const sources = [
  { id: 'w1111111111', kind: 'image', title: '暮色与旷野', url: 'https://example.org/shot', image_url: 'https://example.org/shot.jpg', viewed: true },
  { id: 'w2222222222', kind: 'video', title: '海港之夜', url: 'https://www.bilibili.com/video/BV17x411w7KC/', thumbnail_url: 'https://example.org/cover.jpg', duration: '2:41', author: '摄影手记' },
  { id: 'w3333333333', kind: 'video', title: '外部片段', url: 'https://youtube.com.example.org/watch?v=abcdefghijk', thumbnail_url: 'https://example.org/error.jpg' },
].map(row => ({...row, cited:true}));
const now = new Date().toISOString();
const answer = '先用远景建立空间，再切入近处的灯光。\n\n**案例 · 暮色中的转场**\n![镜头 A · 天光渐暗](#ref-w1111111111) ![镜头 B · 港口亮灯](#ref-w2222222222)\n\n两组画面可以用同一个方向的运动衔接。';
const conversation = {
  id: 'chat', title: '暮色转场', work_id: null, archived: false, updated_at: now, has_older: false, messages: [
    { id: 'user', role: 'user', ordinal: 1, content: '找一组暮色转场参考，有片段更好。', status: 'completed', created_at: now, context: {}, progress: [] },
    { id: 'answer', role: 'assistant', ordinal: 2, content: answer, status: 'completed', task_id: 'run', execution_kind: 'production', created_at: now,
      context: { production: { run_id: 'run', status:'succeeded', revision: 7, is_current: true, web_sources:sources } }, progress: [] },
  ],
};
const errors=[], sends=[], frames=[];
try {
  const page = await browser.newPage({viewport:{width:1360,height:990}});
  page.setDefaultTimeout(7000);
  page.on('pageerror', e=>errors.push(e.message));
  await page.route(/^https:\/\//, route=>{
    if (route.request().url().startsWith('https://player.bilibili.com/player.html?')) {
      frames.push(route.request().url());
      return route.fulfill({contentType:'text/html',body:'Player fixture'});
    }
    errors.push('Unexpected external request');
    return route.abort();
  });
  await page.route('**/api/v1/**', async route=>{
    const path = new URL(route.request().url()).pathname.replace('/api/v1/projects/fixture','');
    const ok=json=>route.fulfill({json});
    if(path === '/api/v1/me') return ok(signedInUser);
    if(path === '/assistant-settings') return ok(assistantDefaults);
    if(path === '/providers') return ok([{provider_name:'text',kind:'llm',enabled:true,config:{is_default:true,model:'text',label:'文字模型'}}]);
    if(path === '/works') return ok([]);
    if(path === '/workbench/references' || path === '/attachments') return ok({items:[],has_more:false});
    if(path === '/conversations') return ok([conversation]);
    if(path === '/production/runs/run') return ok({
      id:'run', goal:conversation.messages[0].content, engine:'mock', status:'running',
      revision:7, event_sequence:1, policy:{budget_points:0}, tasks:[],
    });
    if(path === '/conversations/chat/messages' && route.request().method()==='POST'){
      sends.push(route.request().postDataJSON());
      return ok(conversation);
    }
    if (path.includes('/previews/')) {
      assert.ok(route.request().headers().authorization);
      if (path.endsWith('333')) return route.fulfill({status:404});
      const body = await readFile(resolve('public/images/project-covers',path.endsWith('111')?'sunset.webp':'harbor.webp'));
      return route.fulfill({contentType:'image/jpeg',body});
    }
    if (path.startsWith('/conversations/chat')) return ok(conversation);
    errors.push(path);
    return ok({});
  });
  await page.goto(url);
  const group = page.locator('.search-gallery');
  await group.locator('img').nth(1).waitFor();
  assert.equal(await group.count(),1);
  assert.equal(await group.locator('figure').count(),2);
  assert.match(await group.textContent(),/暮色中的转场/);
  assert.doesNotMatch(await page.locator('.response-prose').textContent(),/#ref-w/);
  const positions = async()=> group.locator('figure').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().top));
  const tops = await positions();
  assert.equal(tops[0],tops[1]);
  assert.equal(await page.locator('iframe').count(),0);
  assert.equal(frames.length,0);
  await page.screenshot({path:resolve(out,'desktop.png')});
  await page.getByRole('button',{name:/更多参考/}).click();
  assert.equal(await group.locator('figure').count(),3);
  await group.locator('a.search-picture').waitFor();
  assert.equal(await page.locator('iframe').count(),0);
  await page.getByRole('button',{name:/收起参考/}).click();
  assert.equal(await group.count(),1);
  await group.getByRole('button',{name:/放大查看/}).click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await group.getByRole('button',{name:/播放/}).click();
  await page.locator('iframe').waitFor();
  await page.waitForFunction(()=> document.querySelector('iframe')?.src?.includes('bvid=BV17x411w7KC'));
  await group.getByRole('button',{name:'关闭播放器'}).click();
  assert.equal(await page.locator('iframe').count(),0);
  await group.getByRole('button',{name:/引用到下条消息/}).last().click();
  await page.locator('.search-turn').getByRole('button',{name:/海港之夜/}).waitFor();
  await page.locator('.conversation-add-menu button').click();
  await page.getByRole('menuitem',{name:/联网搜索/}).click();
  await page.getByRole('menuitem',{name:'搜索视频'}).click();
  await page.locator('.search-turn').getByRole('button',{name:/搜索视频/}).waitFor();
  const input=page.getByRole('textbox',{name:'对话消息'});
  await input.fill('找类似的运镜');
  await input.press('Enter');
  await page.locator('.search-turn').waitFor({state:'hidden'});
  assert.equal(sends[0].search_focus,'video');
  assert.deepEqual(sends[0].web_references,[{message_id:'answer',source_id:sources[1].id}]);
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await group.locator('img').nth(1).waitFor();
  await group.scrollIntoViewIfNeeded();
  await page.evaluate(()=>document.documentElement.className='dark');
  const mobile=await positions();
  assert.ok(mobile[1]>mobile[0]);
  assert.ok(await group.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.screenshot({path:resolve(out,'mobile.png')});
  await page.locator('.conversation-add-menu button').click();
  await page.getByRole('menuitem',{name:/联网搜索/}).click();
  await page.getByRole('menuitem',{name:'搜索视频'}).waitFor();
  await page.screenshot({animations:'disabled',path:resolve(out,'mobile-menu.png')});
  const menu = await page.getByRole('menuitem',{name:'搜索视频'}).boundingBox();
  assert.ok(menu.x>=0 && menu.x+menu.width<=390 && menu.y+menu.height<=844,JSON.stringify(menu));
  await page.keyboard.press('Escape');
  await page.getByRole('menuitem',{name:/联网搜索/}).click();
  await page.getByRole('menuitem',{name:'搜索图片'}).click();
  await page.locator('.search-turn').getByRole('button',{name:/移除 搜索图片/}).click();
  conversation.messages[1].content='正文里的引用 ![暮色](#ref-w1111111111) 仍然应有预览。';
  conversation.messages[1].context.production.web_sources=[sources[0]];
  await page.reload();
  await group.locator('img').waitFor();
  assert.equal(await group.locator('figure').count(),1);
  conversation.messages[1].content='补充参考。';
  conversation.messages[1].context.production.web_sources=[sources[2]];
  await page.reload();
  await group.locator('a.search-picture').waitFor();
  assert.equal(await group.locator('iframe').count(),0);
  assert.equal(await group.locator('a.search-picture').getAttribute('href'),sources[2].url);
  const result = conversation.messages[1];
  result.content = '没有找到可核实的视频。';
  result.context.production.web_sources = [{...sources[0], cited:false, searched:true}];
  result.context.production.web_progress = { video:{target:1,found:0} };
  await page.reload();
  await page.getByText(result.content).first().waitFor();
  assert.equal(await page.locator('.search-gallery').count(),0);
  result.status = 'running';
  result.content = '';
  result.progress = [{id:'coordinator', role:'coordinator', status:'running'}];
  result.context.production.status = 'running';
  result.context.production.activity = {count:2, recent:[
    {id:'r1',tool:'web.search',outcome:'succeeded',started_at:now},
    {id:'r2',tool:'web.image_search',outcome:'succeeded',started_at:now},
  ]};
  result.context.production.web_progress = {web:{target:1,found:3},image:{target:2,found:1},video:{target:1,found:0}};
  await page.reload();
  const proof = page.locator('.continuity-proof summary').filter({hasText:'视频 0/1'});
  await proof.waitFor();
  assert.match(await proof.innerText(), /已读网页 1\/1 · 图片 1\/2 · 视频 0\/1/);
  assert.ok(await proof.evaluate(el=>el.scrollWidth <= el.parentElement.clientWidth + 1));
  assert.equal(await page.getByText('已提交，等待开始').count(),0);
  await page.screenshot({path:resolve(out,'mobile-progress.png')});
  assert.deepEqual(errors,[]);
  console.log('PASS: search galleries, responsive layout, verified previews, opt-in playback, citation reuse and one-turn search');
} finally { await close(); }
