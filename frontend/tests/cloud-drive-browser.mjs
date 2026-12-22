// The full settings and chat surfaces use a local, read-only API fixture.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { assistantDefaults, signedInUser, startChatFixture } from './chat-fixture.mjs';

const {browser,url,out,close}=await startChatFixture('../test-results/cloud-drive',{account:true});
const conversation={id:'chat',title:'云盘素材',work_id:null,archived:false,updated_at:new Date().toISOString(),has_older:false,messages:[]};
conversation.messages = [
  {id:'intro',role:'user',ordinal:1,content:'我想调整灯塔这一幕。',status:'completed',created_at:conversation.updated_at,context:{},progress:[]},
  {id:'answer',role:'assistant',ordinal:2,content:'可以先对照这一章的原文，看看灯塔出现时人物看到了什么。',status:'completed',created_at:conversation.updated_at,context:{},progress:[]},
];
let linked=false;
const errors=[],sends=[],reads=[],imports=[];
const settings=[
  {provider:'baidu',configured:false,connected:false},
  {provider:'feishu',configured:false,connected:false},
  {provider:'google',configured:false,connected:false},
];
try {
  const page=await browser.newPage({viewport:{width:1400,height:920}});
  page.setDefaultTimeout(7000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route(/^https:\/\//,route=>{errors.push('External request');return route.abort();});
  await page.route('**/api/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname.replace('/api/v1/projects/fixture','');
    const ok=json=>route.fulfill({json});
    if(path==='/api/v1/me')return ok(signedInUser);
    if(path==='/api/v1/me/drives')return ok(settings.map(entry=>entry.provider==='google'&&linked?
      {...entry,configured:true,connected:true}:entry));
    if(path==='/api/v1/me/drives/google/files'){
      const body=route.request().postDataJSON();reads.push(body);
      return ok({items:body.query?[{name:'山河 · 第三章.txt',kind:'text',size_bytes:66230,ticket:'file-ticket'}]:
        [{name:'角色小传',kind:'folder',ticket:'folder-ticket'},
        {name:'山河 · 第三章.txt',kind:'text',size_bytes:66230,ticket:'file-ticket'},
        {name:'雨幕下的车站.mp4',kind:'video',size_bytes:9847520,ticket:'video-ticket'},
        {name:'配乐选段.wav',kind:'audio',size_bytes:1260000,ticket:'audio-ticket'},
        {name:'远景构图.jpg',kind:'image',size_bytes:450230,ticket:'image-ticket'},
        {name:'不支持的格式.zip',kind:'unsupported',ticket:'disabled-ticket'}]});
    }
    if(path==='/drives/google/import'){
      const req=route.request().postDataJSON();imports.push(req);
      assert.equal(req.ticket,'file-ticket');
      return ok({document:{id:'document-id',name:'山河 · 第三章.txt',length:23000,provider:'google'}});
    }
    if(path==='/assistant-settings')return ok(assistantDefaults);
    if(path==='/providers')return ok([{provider_name:'text',kind:'llm',enabled:true,config:{is_default:true,model:'text',label:'文字模型'}}]);
    if(path==='/works')return ok([]);
    if(path==='/workbench/references'||path==='/attachments')return ok({items:[],has_more:false});
    if(path==='/conversations')return ok([conversation]);
    if(path==='/conversations/chat/messages'&&route.request().method()==='POST'){
      sends.push(route.request().postDataJSON());return ok(conversation);
    }
    if(path.startsWith('/conversations/chat'))return ok(conversation);
    errors.push(path);return ok({});
  });
  const picker=async()=>{
    await page.locator('.conversation-add-menu button').click();
    await page.getByRole('menuitem',{name:'从云盘添加'}).click();
  };
  await page.goto(url);
  await picker();
  await page.getByText('本站还没有配置云盘服务。').waitFor();
  await page.getByText('管理连接',{exact:true}).click();
  await page.getByRole('heading',{name:'应用与连接'}).waitFor();
  await page.getByText('未配置',{exact:true}).nth(2).waitFor();
  assert.equal(await page.locator('.drive-account-row button').count(),0);
  assert.equal(reads.length,0);
  await page.screenshot({animations:"disabled",path:resolve(out,'unconfigured.png')});
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state:'hidden'});
  linked=true;
  await page.reload();
  await picker();
  await page.getByRole('button',{name:'Google 云端硬盘'}).click();
  await page.getByText('配乐选段.wav').waitFor();
  assert.ok(await page.getByRole('button',{name:/不支持的格式/}).isDisabled());
  await page.screenshot({animations:"disabled",path:resolve(out,'picker.png')});
  await page.getByRole('button',{name:/角色小传/}).click();
  await page.waitForFunction(()=>document.querySelector('.drive-navigation b')?.textContent==='角色小传');
  await page.getByRole('button',{name:'返回上一层'}).click();
  await page.setViewportSize({width:390,height:844});
  await page.locator('.drive-list button').first().waitFor();
  await page.screenshot({animations:"disabled",path:resolve(out,'mobile.png')});
  assert.ok(await page.getByRole('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  const search=page.locator('.drive-query input');
  await search.fill('山河');await search.press('Enter');
  await page.waitForFunction(()=>document.querySelectorAll('.drive-list button').length===1);
  await page.getByRole('button',{name:/山河 · 第三章/}).click();
  await page.getByRole('button',{name:'添加到对话'}).click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.locator('.search-turn').getByText('山河 · 第三章.txt').waitFor();
  assert.equal(imports.length,1);
  assert.ok(reads.some(row=>row.folder==='folder-ticket'));
  assert.ok(reads.some(row=>row.query==='山河'));
  const input=page.getByRole('textbox',{name:'对话消息'});
  await input.fill('解释灯塔第一次出场的情节');
  await input.press('Enter');
  await page.locator('.search-turn').waitFor({state:'hidden'});
  assert.deepEqual(sends[0]?.cloud_documents,['document-id']);
  assert.doesNotMatch(JSON.stringify(sends[0]),/file-ticket|folder-ticket/);
  const doc={id:'document-id',name:'山河 · 第三章.txt',length:23000,provider:'google'};
  conversation.messages[0].context={cloud_documents:[doc]};
  Object.assign(conversation.messages[1], {
    execution_kind:'production', task_id:'run',
    context:{production:{run_id:'run',revision:4,status:'succeeded',is_current:true,document_reads:[{...doc,read_chars:685}]}},
  });
  await page.reload();
  await page.locator('.continuity-proof summary').filter({hasText:'云盘文档'}).click();
  await page.getByText(/已提取 685/).waitFor();
  await page.getByRole('button',{name:/引用到下条消息/}).click();
  await page.getByRole('button',{name:/移除 山河/}).waitFor();
  assert.equal(imports.length,1);
  assert.deepEqual(errors,[]);
  console.log('PASS: disabled accounts, cloud search, folders, selection, responsive picker and safe send');
} finally {await close();}
