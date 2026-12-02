// Complete Workspace with deterministic API responses. No provider calls or project writes.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const out = resolve('../test-results/conversation-ux');
await mkdir(out, {recursive:true});
const css = (await readdir(resolve('dist/assets'))).find(name=>name.startsWith('index-')&&name.endsWith('.css'));
await writeFile(resolve(out,'production.css'),await readFile(resolve('dist/assets',css)));
await build({stdin:{contents:`
import React from 'react'; import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'; import {BrowserRouter} from 'react-router-dom';
import {AuthProvider} from './src/lib/auth'; import {I18nProvider} from './src/lib/i18n';
import {ConversationWorkspace} from './src/components/workbench/ConversationWorkspace';
const q=new QueryClient({defaultOptions:{queries:{retry:false}}});
window.fixtureQueryClient=q;
createRoot(document.getElementById('root')).render(<I18nProvider><QueryClientProvider client={q}><AuthProvider><BrowserRouter><ConversationWorkspace projectId="fixture"/></BrowserRouter></AuthProvider></QueryClientProvider></I18nProvider>);
`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,loader:{'.svg':'dataurl','.png':'dataurl'},outfile:resolve(out,'fixture.js'),format:'esm',jsx:'automatic',alias:{'@':resolve('src')},define:{'process.env.NODE_ENV':'"development"'}});
await writeFile(resolve(out,'index.html'),'<!doctype html><html class="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/production.css"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0}.conversation-workspace{height:100vh!important;min-height:0!important}#root{height:100vh}</style><div id="root"></div><script type="module" src="/fixture.js"></script></html>');
const server=createServer(async(req,res)=>{const name=({'/fixture.js':'fixture.js','/fixture.css':'fixture.css','/production.css':'production.css'})[new URL(req.url,'http://fixture.local').pathname]||'index.html';res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html');res.end(await readFile(resolve(out,name)));});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,channel:'chrome'});
const image=await readFile(resolve('public/images/studio-scenes.webp'));
const timestamp='2026-10-30T02:00:00Z';
const attachment=(id,title)=>({id,title,filename:title,kind:'image',status:'ready',uploaded_bytes:image.length,size_bytes:image.length,chunk_size:8388608,blob_hash:'image',saved_at:timestamp,role:'reference'});
const history=attachment('history-file','角色参考.webp'),originalFile=attachment('original-file','原始构图.webp');
const originalReference={id:'original-reference',title:'原始生成图',source_type:'generation',kind:'image',blob_hash:'image',role:'reference'};
const message=(id,role,content,context={},extra={})=>({id,role,content,context,ordinal:role==='user'?1:2,status:'completed',created_at:timestamp,progress:[],...extra});
const completedAnswer=message('answer','assistant','这是雨夜开场的画面。',{generation_brief:{prompt:'沿用黑衣女主和水彩风格，雨夜开场，16:9构图，无文字。',summary:'沿用已讨论的人物和画风。',references:[{kind:'attachment',id:'history-file'}]},media:{request_type:'image'},outputs:[{id:'result-image',type:'image',blob_hash:'image'}]},{execution_kind:'generation',task_id:'job-image'});
let conversation={id:'chat',title:'雨夜开场',work_id:null,archived:false,updated_at:timestamp,has_older:false,messages:[message('user','user','请按角色参考生成雨夜开场。',{attachments:[history]}),completedAnswer]};
let run={id:'run',goal:'生成雨夜镜头',engine:'mock',status:'running',revision:1,event_sequence:1,policy:{budget_points:0},tasks:[{id:'task',key:'shot',role:'generator',goal:'生成雨夜镜头',status:'waiting_job',state:{},result:{}}]};
const retryInput={content:'按原始构图重新安排人物位置。',model_provider:null,scope:[],skills:[],attachments:[{attachment_id:originalFile.id,role:'reference'}],references:[],media:{provider:'image-model',request_type:'image',provider_params:{aspect_ratio:'16:9'},references:[{generation_id:originalReference.id,role:'reference'}]}};
const sends=[],writes=[],errors=[],unexpected=[];
let deferSend=false,releaseSend,failNextSend=false;
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 page.on('pageerror',error=>errors.push(error.message));
 const serveApi=async route=>{
  const url=new URL(route.request().url()),path=url.pathname.replace('/api/v1/projects/fixture',''),method=route.request().method();
  const ok=json=>route.fulfill({json});
  if(method!=='GET')writes.push(`${method} ${path}`);
  if(path==='/providers')return ok([{provider_name:'text-model',kind:'llm',enabled:true,config:{is_default:true,label:'文字模型',model:'text'}},{provider_name:'image-model',kind:'generation',enabled:true,config:{is_default:true,modality:'image',label:'图片模型',model:'image'}},{provider_name:'video-model',kind:'generation',enabled:true,config:{is_default:true,modality:'video',label:'视频模型',model:'video'}}]);
  if(path.endsWith('/capabilities'))return ok({modalities:[path.includes('video-model')?'video':'image'],features:['reference','first_frame','last_frame','video_reference'],max_reference_images:8,max_reference_videos:2,param_schema:{aspect_ratio:{enum:['16:9','1:1']}}});
  if(path==='/works')return ok([]);
  if(path==='/workbench/references')return ok({items:[originalReference],has_more:false});
  if(path==='/workbench/references/original-reference')return ok(originalReference);
  if(path==='/attachments')return ok({items:[history,originalFile],has_more:false});
  if(path==='/attachments/history-file')return ok(history);
  if(path==='/attachments/original-file')return ok(originalFile);
  if(path.startsWith('/blobs/'))return route.fulfill({body:image,contentType:'image/webp'});
  if(path==='/conversations')return ok([conversation]);
  if(path==='/conversations/chat/messages/answer/retry-input')return ok(retryInput);
  if(path==='/conversations/chat/messages'&&method==='POST'){
   const data=route.request().postDataJSON();sends.push(data);
   if(failNextSend){
    failNextSend=false;
    run={...run,revision:run.revision+1};
    conversation={...conversation,messages:conversation.messages.map(item=>item.context.production?{...item,context:{...item.context,production:{...item.context.production,revision:run.revision}}}:item)};
    return route.fulfill({status:503,json:{error:{message:'连接中断，请重试；输入已保留。'}}});
   }
   if(deferSend){deferSend=false;await new Promise(resolve=>releaseSend=resolve);releaseSend=undefined;}
   const n=conversation.messages.length;
   conversation={...conversation,messages:[...conversation.messages,message(`sent-${sends.length}`,'user',data.content,{attachments:data.attachments.map(item=>item.attachment_id===history.id?history:originalFile)},{ordinal:n+1}),message(`reply-${sends.length}`,'assistant','已收到这次要求。',{}, {ordinal:n+2})]};
   return ok(conversation);
  }
  if(path==='/conversations/chat')return ok(conversation);
  if(path==='/production/runs/run')return ok(run);
  unexpected.push(`${method} ${path}`);return route.fulfill({status:500,json:{error:{message:'Unexpected fixture endpoint'}}});
 };
 await page.route('**/api/v1/**', serveApi);
 const url=`http://127.0.0.1:${server.address().port}/projects/fixture/workbench?conversation=chat`;
 const phone = await browser.newPage({viewport:{width:390,height:844}, isMobile:true, hasTouch:true});
 try {
   await phone.route('**/api/v1/**', serveApi);
   await checkMobileModelSelection(phone, url);
 } finally { await phone.close(); }
 await page.goto(url);
 const composer=page.getByRole('textbox',{name:'对话消息',exact:true});
 const tray=page.locator('.conversation-compose .conversation-attachment-tray');
 const answer=page.locator('#conversation-message-answer');
 await answer.getByRole('button',{name:'讨论这张',exact:true}).waitFor();
 const basis=answer.locator('.conversation-generation-brief');
 assert.equal(await basis.getAttribute('open'),null);
 await basis.locator('summary').click();
 assert.equal(await basis.locator('.conversation-generation-prompt').innerText(),completedAnswer.context.generation_brief.prompt);
 await basis.locator('.conversation-generation-prompt').scrollIntoViewIfNeeded();
 await page.screenshot({path:resolve(out,'generation-context-expanded.png'),fullPage:true});
 await basis.locator('summary').click();
 await composer.fill('这段草稿先保留。');
 await answer.getByRole('button',{name:'讨论这张',exact:true}).click();
 assert.equal(await composer.inputValue(),'这段草稿先保留。');
 assert.equal(await tray.locator('.conversation-attachment-card').count(),1);
 await page.getByRole('button',{name:'撤销',exact:true}).click();
 assert.equal(await tray.count(),0);
 assert.equal(await composer.inputValue(),'这段草稿先保留。');
 await page.getByRole('button',{name:'再次引用 图片',exact:true}).click();
 await tray.getByRole('button',{name:'预览 角色参考.webp',exact:true}).waitFor();
 await page.getByRole('button',{name:'撤销',exact:true}).click();
 assert.equal(await tray.count(),0);
 await page.getByRole('button',{name:'再次引用 图片',exact:true}).click();
 await answer.getByRole('button',{name:'讨论这张',exact:true}).click();
 assert.equal(await tray.locator('.conversation-attachment-card').count(),2);
 await answer.locator('.conversation-result-more > summary').click();
 await answer.getByRole('button',{name:'调整原要求',exact:true}).click();
 await page.waitForFunction(text=>document.querySelector('textarea')?.value===text,retryInput.content);
 await tray.getByRole('button',{name:'预览 原始构图.webp',exact:true}).waitFor();
 await tray.getByRole('button',{name:'预览 原始生成图',exact:true}).waitFor();
 assert.match(await page.getByRole('button',{name:/^本轮创作方式/}).innerText(),/图片/);
 await page.getByRole('button',{name:'撤销',exact:true}).click();
 assert.equal(await composer.inputValue(),'这段草稿先保留。');
 assert.equal(await tray.locator('.conversation-attachment-card').count(),2);
 await tray.getByRole('button',{name:'预览 角色参考.webp',exact:true}).waitFor();
 assert.equal(await tray.getByRole('button',{name:'预览 原始构图.webp',exact:true}).count(),0);
 assert.match(await page.getByRole('button',{name:/^本轮创作方式/}).innerText(),/对话/);
 assert.equal(writes.length,0);
 await page.screenshot({path:resolve(out,'restored-undo-desktop.png'),fullPage:true});
 await answer.locator('.conversation-result-more > summary').click();
 await page.getByRole('button',{name:/^本轮创作方式/}).click();
 await page.getByRole('option',{name:'图片',exact:true}).click();
 const longDraft=Array.from({length:30},(_,index)=>`第${index+1}段：镜头缓慢推进人物，保留雨夜氛围与背景层次。`).join('\n');
 await composer.fill(longDraft);
 for(const viewport of [{width:1440,height:900},{width:390,height:844}]) {
  await page.setViewportSize(viewport);
  const composerPanel=page.locator('.conversation-compose');
  const expandedHeight=(await composerPanel.boundingBox()).height;
  const textSize=await composer.evaluate(input=>({client:input.clientHeight,scroll:input.scrollHeight,overflow:getComputedStyle(input).overflowY}));
  assert.ok(textSize.client<=160&&textSize.scroll>textSize.client,'long drafts scroll inside a bounded input');
  assert.equal(textSize.overflow,'auto');
  await page.getByRole('button',{name:'收起输入框',exact:true}).click();
  const expand=page.getByRole('button',{name:'展开输入框',exact:true});
  assert.equal(await expand.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('textarea[aria-label="对话消息"]').isVisible(),false);
  const collapsedHeight=(await composerPanel.boundingBox()).height;
  assert.ok(collapsedHeight<=64&&expandedHeight-collapsedHeight>100,'collapsed composer frees message space');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:resolve(out,`composer-collapsed-${viewport.width}.png`),fullPage:true});
  await expand.focus();
  await page.keyboard.press('Enter');
  await composer.waitFor({state:'visible'});
  assert.equal(await composer.inputValue(),longDraft);
  assert.equal(await tray.locator('.conversation-attachment-card').count(),2);
  assert.match(await page.getByRole('button',{name:/^本轮创作方式/}).innerText(),/图片/);
  await page.getByRole('button',{name:'收起输入框',exact:true}).click();
  await page.getByRole('button',{name:'再次引用 图片',exact:true}).click();
  await composer.waitFor({state:'visible'});
  assert.equal(await composer.inputValue(),longDraft,'reusing a historical attachment reopens the retained draft');
  assert.equal(await tray.locator('.conversation-attachment-card').count(),2,'existing references stay deduplicated');
 }
 await page.setViewportSize({width:1440,height:900});
 assert.equal(writes.length,0,'collapse and reopen do not send a request');
 await composer.fill('让雨再大一些。');
 deferSend=true;
 await page.getByRole('button',{name:'发送消息',exact:true}).click();
 await page.getByRole('article',{name:'正在发送的消息',exact:true}).waitFor();
 await page.getByText('正在发送图片创作要求…',{exact:true}).waitFor();
 assert.equal(await page.getByRole('button',{name:'发送消息',exact:true}).isDisabled(),true);
 assert.equal(sends.length,1);assert.equal(sends[0].media.request_type,'image');
 assert.equal(sends[0].model_provider,'text-model','media preparation retains the selected discussion model');
 await page.screenshot({path:resolve(out,'sending-desktop.png'),fullPage:true});
 releaseSend();
 await page.getByRole('article',{name:'正在发送的消息',exact:true}).waitFor({state:'detached'});
 assert.equal(await composer.inputValue(),'');
 assert.equal(await tray.count(),0);
 assert.match(await page.getByRole('button',{name:/^本轮创作方式/}).innerText(),/对话/);
 await composer.fill('接下来先讨论音乐。');
 await page.getByRole('button',{name:'发送消息',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('textarea')?.value==='');
 assert.equal(sends.length,2);assert.equal(sends[1].media,null);
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.getByRole('button',{name:'技能',exact:true}).isVisible(),false);
 await page.getByRole('button',{name:'创作设置',exact:true}).click();
 await page.getByRole('button',{name:'技能',exact:true}).waitFor();
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 const settings=await page.locator('.conversation-extra-controls').boundingBox();
 assert.ok(settings.x>=0&&settings.x+settings.width<=390);
 await page.screenshot({path:resolve(out,'mobile-settings-light.png'),fullPage:true});
 await page.keyboard.press('Escape');
 assert.equal(await page.getByRole('button',{name:'技能',exact:true}).isVisible(),false);
 await page.evaluate(()=>document.documentElement.className='dark');
 const discussion=answer.getByRole('button',{name:'讨论这张',exact:true});
 const initialDiscussionStyle=await discussion.evaluate(button=>({color:getComputedStyle(button).color,foreground:getComputedStyle(button).getPropertyValue('--fg'),disabled:button.disabled,opacity:getComputedStyle(button).opacity}));
 // Theme colors transition for 150ms. Capture the rendered settled state, not an intermediate frame.
 await discussion.evaluate(button=>Promise.all(button.getAnimations().map(animation=>animation.finished.catch(()=>undefined))));
 const settledDiscussionStyle=await discussion.evaluate(button=>{
  const probe=document.createElement('span');probe.style.color='hsl(var(--fg))';probe.style.backgroundColor='hsl(var(--bg))';button.append(probe);
  const result={color:getComputedStyle(button).color,expectedColor:getComputedStyle(probe).color,background:getComputedStyle(probe).backgroundColor,foreground:getComputedStyle(button).getPropertyValue('--fg'),disabled:button.disabled,opacity:getComputedStyle(button).opacity};probe.remove();return result;
 });
 const luminance=rgb=>rgb.match(/[\d.]+/g).slice(0,3).map(value=>{const normalized=Number(value)/255;return normalized<=0.04045?normalized/12.92:((normalized+0.055)/1.055)**2.4;}).reduce((sum,value,index)=>sum+value*[0.2126,0.7152,0.0722][index],0);
 const foregroundLuminance=luminance(settledDiscussionStyle.color),backgroundLuminance=luminance(settledDiscussionStyle.background);
 const discussionContrast=(Math.max(foregroundLuminance,backgroundLuminance)+0.05)/(Math.min(foregroundLuminance,backgroundLuminance)+0.05);
 assert.equal(settledDiscussionStyle.disabled,false);
 assert.equal(settledDiscussionStyle.opacity,'1');
 assert.equal(settledDiscussionStyle.color,settledDiscussionStyle.expectedColor);
 assert.ok(discussionContrast>=4.5,`discussion action contrast ${discussionContrast} must remain readable in dark mode`);
 await writeFile(resolve(out,'mobile-discussion-contrast.json'),JSON.stringify({initial:initialDiscussionStyle,settled:settledDiscussionStyle,contrast:discussionContrast},null,2));
 await page.screenshot({path:resolve(out,'mobile-chat-dark.png'),fullPage:true});
 // Real projection in the full chat, then a refresh with completed output.
 conversation={...conversation,messages:[message('waiting-user','user','按角色参考生成一个雨夜回头镜头。'),message('waiting-answer','assistant','',{production:{run_id:'run',status:'running',revision:1,is_current:true},media_progress:{kind:'video',phase:'generating',title:'正在生成雨夜镜头',message:'正在按参考图生成，完成后会显示在这里。',started_at:timestamp,updated_at:timestamp,completed_outputs:0}},{status:'running',execution_kind:'production',task_id:'run'})]};
 await page.reload();
 await page.getByText('正在生成雨夜镜头',{exact:true}).waitFor();
  await page.getByRole('button',{name:'执行详情',exact:true}).waitFor();
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.screenshot({path:resolve(out,'waiting-mobile-light.png'),fullPage:true});
 await page.evaluate(()=>document.documentElement.className='dark');
 await page.screenshot({path:resolve(out,'waiting-mobile-dark.png'),fullPage:true});
 await page.setViewportSize({width:1440,height:1000});
 await page.screenshot({path:resolve(out,'waiting-desktop-dark.png'),fullPage:true});
 await page.evaluate(()=>document.documentElement.className='light');
 await page.screenshot({path:resolve(out,'waiting-desktop-light.png'),fullPage:true});
 conversation={...conversation,messages:[conversation.messages[0],{...conversation.messages[1],status:'completed',context:{production:{run_id:'run',status:'succeeded',revision:2,is_current:true},outputs:[{id:'done-image',type:'image',blob_hash:'image'}]}}]};
 run={...run,status:'succeeded',revision:2,tasks:run.tasks.map(task=>({...task,status:'succeeded'}))};
 await page.reload();
 await page.getByText('结果已准备好',{exact:true}).waitFor();
 assert.equal(await page.locator('.conversation-generation').count(),0);
 await page.getByRole('button',{name:'讨论这张',exact:true}).waitFor();
  // Old production records must not revive a media placeholder or a completion hint.
  conversation={...conversation,messages:[conversation.messages[0],{...conversation.messages[1],status:'running',context:{production:{run_id:'run',status:'running',revision:3,is_current:true},media_progress:{kind:'video',phase:'generating',title:'正在生成雨夜镜头',message:'正在生成。',started_at:timestamp,updated_at:timestamp,completed_outputs:0}}}]};
  run={...run,status:'running',revision:3,tasks:run.tasks.map(task=>({...task,status:'waiting_job'}))};
  await page.reload();await page.locator('.conversation-generation').waitFor();
  conversation={...conversation,messages:[conversation.messages[0],{...conversation.messages[1],status:'completed',context:{...conversation.messages[1].context,production:{run_id:'run',status:'succeeded',revision:4,is_current:false},outputs:[{id:'archived-output',type:'image',blob_hash:'image'}]}}]};
  await page.reload();await page.getByRole('button',{name:'讨论这张',exact:true}).waitFor();
  assert.equal(await page.locator('.conversation-generation').count(),0);
  assert.equal(await page.locator('.production-task').count(),0);
  assert.equal(await page.getByText('结果已准备好',{exact:true}).count(),0);
  // Partial media outputs are discussable, but cannot restore/recreate an unfinished request.
  conversation={...conversation,messages:[message('partial-user','user','生成两张构图。'),message('partial-answer','assistant','',{media:{request_type:'image'},outputs:[{id:'partial-image',type:'image',blob_hash:'image'}],media_progress:{kind:'image',phase:'generating',title:'正在生成图片',message:'正在处理生成请求。',started_at:timestamp,updated_at:timestamp,completed_outputs:1}},{status:'running',execution_kind:'generation',task_id:'partial-job'})]};
  await page.reload();await page.getByText('已有 1 项结果可查看',{exact:true}).waitFor();
  await page.locator('.conversation-result-more > summary').click();
  assert.equal(await page.getByRole('button',{name:'调整原要求',exact:true}).count(),0);
  // A lost response plus an independently advanced run revision must reuse the original request.
  run={...run,status:'running',revision:10,tasks:run.tasks.map(task=>({...task,status:'waiting_job'}))};
  conversation={...conversation,messages:[message('retry-user','user','继续完成雨夜镜头。'),message('retry-answer','assistant','镜头正在生成。',{production:{run_id:'run',status:'running',revision:10,is_current:true}},{status:'running',execution_kind:'production',task_id:'run'})]};
  await page.reload();await page.getByText('镜头正在生成。',{exact:true}).waitFor();
  await composer.fill('配乐轻一些。');failNextSend=true;
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await page.getByText('连接中断，请重试；输入已保留。',{exact:true}).waitFor();
  assert.equal(await composer.inputValue(),'配乐轻一些。');
  const originalRequest=sends.at(-1);
  assert.equal(originalRequest.production.expected_revision,10);
  await page.waitForFunction(()=>window.fixtureQueryClient.getQueryData(['conversation','fixture','chat'])?.messages.at(-1)?.context.production?.revision===11);
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('textarea')?.value==='');
  assert.deepEqual(sends.at(-1),originalRequest,'same semantic retry must preserve request key AND the original expected revision');
 assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
  assert.deepEqual(writes,Array(4).fill('POST /conversations/chat/messages'));
  console.log('PASS Workspace immediate send acknowledgment, media mode reset, original request/refs restoration and undo, result reference append/undo, history attachment reuse, mobile settings and no overflow, current-only waiting/completion, partial-result recreate guard, stable retry after response failure and revision advance. Deterministic API fixtures; no provider calls.');
}finally{releaseSend?.();await browser.close();await new Promise(resolve=>server.close(resolve));}

async function checkMobileModelSelection(page, url) {
  const imageName = 'Seedream · 创作团队的高清图像模型';
  const catalog = [
    { provider_name: 'text-model', kind: 'llm', display_name: '对话模型', config: {} },
    { provider_name: 'image-model', kind: 'generation', display_name: imageName, config: { modality: 'image' } },
    { provider_name: 'image-alternative', kind: 'generation', display_name: 'Imagen · 创作团队的概念图模型', config: { modality: 'image' } },
    { provider_name: 'video-model', kind: 'generation', display_name: '视频模型', config: { modality: 'video' } },
  ].map(model => ({ ...model, enabled: true, capabilities: {} }));
  const draft = '保留草稿，用横构图画海边的灯塔。';
  const prefix = 'conversation.undefined.fixture.chat';
  const emptyChat = { ...conversation, messages: [] };
  let submitted, releaseCatalog, catalogState = 'available', failCapabilities = false;
  const firstCatalog = new Promise(resolve => { releaseCatalog = resolve; });
  const requestedCapabilities = [];
  await page.addInitScript(({ prefix, draft }) => {
    if (localStorage.getItem(prefix + '.mediaModels') !== null) return;
    localStorage.setItem(prefix + '.mediaModels', JSON.stringify({ image: 'retired-image' }));
    localStorage.setItem(prefix + '.mode', JSON.stringify('image'));
    localStorage.setItem(prefix + '.draft', JSON.stringify(draft));
  }, { prefix, draft });
  await page.route('**/projects/fixture/conversations/chat', route => route.fulfill({ json: emptyChat }));
  await page.route('**/projects/fixture/conversations/chat/messages', route => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: emptyChat });
  });
  await page.route('**/projects/fixture/providers', async route => {
    await firstCatalog;
    if (catalogState === 'error') return route.fulfill({ status: 503, json: { error: { message: '暂时无法连接' } } });
    return route.fulfill({ json: catalogState === 'empty' ? [] : catalog });
  });
  await page.route('**/providers/**/capabilities', route => {
    requestedCapabilities.push(new URL(route.request().url()).pathname.split('/').at(-2));
    if (failCapabilities) return route.fulfill({ status: 503, json: { error: { message: '暂时无法读取模型能力' } } });
    return route.fallback();
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const picker = page.getByRole('button', { name: /^选择创作模型/ });
  const changeModel = page.getByRole('button', { name: '重新选择模型', exact: true });
  const mode = page.getByRole('button', { name: '本轮创作方式' });
  const send = page.getByRole('button', { name: '发送消息' });
  const input = page.getByRole('textbox', { name: '对话消息' });
  try {
    await mode.waitFor();
    assert.ok(await picker.isVisible(), 'the model selector must be visible with more settings closed');
    assert.equal(await page.locator('.conversation-compose [role=alert]').count(), 0, 'a pending catalog is not a retired model');
  } finally { releaseCatalog(); }
  await changeModel.waitFor();
  assert.ok(await send.isDisabled());
  assert.deepEqual(requestedCapabilities, []);
  await changeModel.tap();
  const dialog = page.getByRole('dialog', { name: '选择创作模型' });
  const choice = dialog.getByRole('option').filter({ hasText: imageName });
  await choice.waitFor();
  assert.ok(await dialog.evaluate(el => el.contains(document.activeElement) && document.activeElement.tagName !== 'INPUT'));
  assert.equal(await dialog.getByRole('option').count(), 1);
  const search = dialog.getByRole('searchbox', { name: '搜索模型' });
  await search.fill('创作团队');
  assert.equal(await dialog.getByRole('option').count(), 2, 'search exposes matching models from every family');
  await search.fill('没有这个模型');
  await dialog.getByText('没有匹配的模型，试试其他名称。').waitFor();
  await search.fill('Seedream');
  await choice.tap();
  await page.waitForFunction(() => !document.querySelector('.conversation-send')?.disabled);
  assert.equal(await input.inputValue(), draft);
  assert.equal(await changeModel.count(), 0);
  for (const width of [320, 360, 390, 430, 767]) {
    await page.setViewportSize({ width, height: 844 });
    const controls = [mode, picker, page.getByRole('button', { name: '添加内容' }), page.getByRole('button', { name: '创作设置' }), send];
    const bounds = await Promise.all(controls.map(control => control.boundingBox()));
    assert.ok(bounds.every(box => box && box.x >= 0 && box.x + box.width <= width + 1));
    assert.ok(bounds[1].width >= 88, 'model name and dropdown arrow remain readable');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({width:390, height:844});
  await page.screenshot({path:resolve(out, 'mobile-model-selection.png')});
  await page.reload();
  await picker.filter({ hasText: imageName }).waitFor();
  await send.tap();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  assert.equal(submitted.media.provider, 'image-model');
  assert.equal(submitted.content, draft);
  await picker.filter({ hasText: '对话模型' }).waitFor();
  failCapabilities = true;
  await mode.tap();
  await page.getByRole('option', { name: '视频', exact: true }).tap();
  await picker.filter({ hasText: '视频模型' }).waitFor();
  await input.fill(draft);
  const retryCaps = page.getByRole('button', { name: '重新读取模型能力' });
  await retryCaps.waitFor();
  failCapabilities = false;
  await retryCaps.tap();
  await page.waitForFunction(() => !document.querySelector('.conversation-send')?.disabled);
  assert.deepEqual(new Set(requestedCapabilities), new Set(['image-model', 'video-model']));
  catalogState = 'error';
  await page.reload();
  const retryList = page.getByRole('button', { name: '重新读取模型列表' });
  await retryList.waitFor();
  assert.equal(await page.getByRole('link', { name: '配置模型' }).count(), 0);
  catalogState = 'empty';
  await retryList.tap();
  await page.getByRole('link', { name: '配置模型' }).waitFor();
  assert.equal(await changeModel.count(), 0);
  assert.equal(await retryCaps.count(), 0);
  assert.equal(await input.inputValue(), draft);
}
