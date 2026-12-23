// Exercise the production build with an isolated account, simulated provider and local OAuth callback.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { preview } from "vite";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/connected-apps");
await mkdir(out,{recursive:true});
const site = await preview({preview:{port:0,host:"127.0.0.1",open:false},logLevel:"error"});
const base = "http://127.0.0.1:" + site.httpServer.address().port;
const chat = base + "/projects/" + projectId + "/workbench?conversation=chat-fixture";
const browser = await chromium.launch({channel:"chrome"});
const context = await browser.newContext({viewport:{width:1360,height:860},reducedMotion:"reduce"});
const fixture = await installMobileFixture(context);
const errors=[], writes=[];
const stamp=new Date().toISOString();
let status="needs_attention", callbackStatus="linked", role="super", sequence=1;
const message="连接后我会继续查找文件。";
const target={run_id:"run",task_id:"task",request_id:"request"};
const file={id:"doc",name:"灯塔 · 第三稿",kind:"text",provider:"feishu",modified_at:"2026-12-05T12:40:00Z",read_chars:1000,length:1300};
const apps=[
  {provider:"baidu",connected:false,configured:false,assistant:false,transport:"api"},
  {provider:"feishu",connected:false,configured:true,assistant:false,transport:"mcp"},
  {provider:"google",connected:true,configured:true,assistant:false,transport:"api"},
];
const managed=apps.map((row,i)=>({
  provider:row.provider, revision:0, enabled:i===2,configured:i===2,transport:"api",ready:true,
  client_id:i===2?"client123":"",has_secret:i===2,
  callback:"https://studio.example/api/v1/cloud/oauth/"+row.provider+"/callback",
  connected:i===2?17:0, assistant:i===2?9:0, api_scope:"drive:readonly",
  mcp_scope:i===1?"mcp-tool:docs:search-doc mcp-tool:docs:fetch-doc offline_access":null,
}));
const getChat=()=>{
  const done=status==="succeeded";
  return {id:"chat-fixture",title:"灯塔 · 第三稿",work_id:null,archived:false,updated_at:stamp,has_older:false,messages:[
    {id:"ask",role:"user",ordinal:1,content:"去飞书找一下《灯塔》最新的剧本，告诉我结尾发生了什么。",status:"completed",created_at:stamp,context:{},progress:[]},
    {id:"answer",role:"assistant",ordinal:2,task_id:"run",execution_kind:"production",created_at:stamp,
      content:done?"剧本最后一幕，守塔人找到了被雨淋湿的信。":message,status:done?"completed":"needs_review",
      context:{production:{run_id:"run",engine:"cloud_llm",is_current:true,revision:sequence,event_sequence:sequence,status,
        model_provider:"writer",limits:{actions:1,max_total_actions:600,budget_points:300},
        questions:done?[]:[{task_id:"task",message,connection:{request_id:"request",provider:"feishu",reconnect:false,query:"灯塔"}}],
        document_reads:done?[file]:[],connected_sources:done?[file]:[]}},
      progress:[{id:"task",status:done?"succeeded":"waiting_input",tool:"coordinator",message:"阅读剧本"}]},
  ]};
};
const page = await context.newPage();
page.setDefaultTimeout(7000);
page.on("pageerror",err=>errors.push(err.message));
const snap=async(name,locator)=>{
  const path=resolve(out,name+".png");
  if (locator) await locator.screenshot({path,animations:"disabled"});
  else await page.screenshot({path,animations:"disabled"});
};
const fit=async selector=>{
  const fits=await page.locator(selector).evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=window.innerWidth+1);
  assert.ok(fits,selector);
};
const resume=()=>{sequence++; status="succeeded";};
await context.route(/^https:\/\//, route=>{errors.push("unexpected external request");return route.abort();});
await context.route("**/simulated-consent?*", route=>{
  const url=new URL(route.request().url());
  if(callbackStatus==="linked") {apps[1].connected=true; apps[1].assistant=true; resume();}
  const channel=JSON.stringify("inspiration-drive-"+url.searchParams.get("id"));
  return route.fulfill({contentType:"text/html",body:
    '<script>const c=new BroadcastChannel('+channel+');c.postMessage("'+callbackStatus+'");c.close();window.close()</script>'});
});
await context.route("**/api/v1/**",async route=>{
  const request=route.request(), method=request.method();
  const path=new URL(request.url()).pathname.replace("/api/v1","").replace("/projects/"+projectId,"");
  const ok=json=>route.fulfill({json});
  const body=request.postData()?request.postDataJSON():null;
  if(method!=="GET")writes.push({path,body});
  if(path==="/me")return ok({user:{id:"mobile-user",is_active:true,display_name:"创作者",is_platform_admin:true,platform_role:role},memberships:[{project_id:projectId,role:"admin"}]});
  if(path==="/me/drives")return ok(apps);
  if(path==="/me/drives/feishu/authorize")return ok({url:base+"/simulated-consent?id="+body.channel});
  if(path==="/me/drives/feishu/assistant"){
    if(body.continuation) resume();
    apps[1].assistant=body.assistant;
    return route.fulfill({status:204});
  }
  if(path==="/me/drives/feishu" && method==="DELETE"){
    apps[1].connected=apps[1].assistant=false;
    return route.fulfill({status:204});
  }
  if(path==="/admin/connections")return ok(managed);
  if(path==="/admin/connections/feishu/check")return ok({ready:true,checked_discovery:true});
  if(path==="/admin/connections/feishu" && method==="PUT"){
    Object.assign(managed[1],{revision:1,transport:"mcp",client_id:"quick",enabled:true,configured:true});
    return ok({revision:1});
  }
  if(path==="/providers")return ok([{provider_name:"writer",kind:"llm",enabled:true,config:{model:"writer",label:"创作模型",is_default:true}}]);
  if(path==="/production/runtime")return ok({orchestrator:"temporal",temporal_seen_at:stamp,sandbox:{available:false}});
  if(path==="/conversations")return ok([getChat()]);
  if(path==="/conversations/chat-fixture" && method==="GET")return ok(getChat());
  return route.fallback();
});
const button=name=>page.getByRole("button",{name,exact:true});
const dialog=page.getByRole("dialog");
try {
  await page.goto(chat);
  const card=page.locator(".drive-request");
  await card.waitFor();
  await snap("chat-dark");
  await fit(".drive-request");
  assert.equal(await page.locator(".production-brief").count(),0);
  assert.equal(await page.getByText(message,{exact:true}).count(),0);
  callbackStatus="failed";
  await button("连接并继续").click();
  await card.getByRole("alert").waitFor();
  assert.equal(status,"needs_attention");
  callbackStatus="linked";
  await button("连接并继续").click();
  await card.waitFor({state:"hidden"});
  await page.getByText(/守塔人找到了/).waitFor();
  await page.locator(".continuity-proof summary").first().click();
  await page.getByText(/飞书云盘 · 灯塔/).waitFor();
  assert.deepEqual(writes.at(-1).body.continuation,target);
  assert.equal(writes.at(-1).body.assistant,true);
  assert.equal(writes.length,2);
  await snap("resumed");
  await page.locator(".drive-cite").click();
  await page.locator(".search-turn").getByText("灯塔 · 第三稿").waitFor();
  await page.locator(".search-turn button").first().click();
  assert.equal(writes.length,2);
  status="needs_attention"; sequence++; apps[1].assistant=false;
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await button("允许并继续").waitFor();
  await fit(".drive-request");
  await snap("chat-mobile");
  await button("本次跳过").click();
  await card.waitFor({state:"hidden"});
  assert.deepEqual(writes.at(-1).body,{assistant:false,continuation:target});
  status="needs_attention"; sequence++;
  await page.reload();
  await button("允许并继续").click();
  await card.waitFor({state:"hidden"});
  assert.deepEqual(writes.at(-1).body,{assistant:true,continuation:target});
  await page.goto(chat+"&account=drives");
  await page.locator(".drive-account-setting").nth(2).waitFor();
  await fit(".drive-accounts");
  await snap("account-mobile");
  await page.setViewportSize({width:1360,height:860});
  await snap("account",dialog);
  const row=page.locator('.drive-account-setting').filter({hasText:"飞书云盘"});
  await row.locator(".studio-select-trigger").click();
  await page.getByRole("option",{name:/仅手动选择/}).click();
  await row.getByText("仅手动选择").waitFor();
  assert.deepEqual(writes.at(-1).body,{assistant:false});
  await button("断开 飞书云盘").click();
  await button("断开连接").click();
  await row.getByText("未连接",{exact:false}).waitFor();
  assert.equal(apps[1].connected,false);
  await page.goto(base+"/admin/connections");
  await button("配置飞书云盘").waitFor();
  await snap("admin");
  await button("配置飞书云盘").click();
  await button("检查配置").click();
  await dialog.getByText(/已核对飞书/).waitFor();
  await snap("quick",dialog);
  assert.ok(!writes.some(r=>r.path==="/admin/connections/feishu"));
  await button("登记并启用").click();
  await dialog.waitFor({state:"hidden"});
  assert.equal(writes.at(-1).body.register,true);
  assert.equal(writes.at(-1).body.transport,"mcp");
  await page.setViewportSize({width:375,height:825});
  await button("配置Google 云端硬盘").click();
  await fit(".connection-editor");
  assert.equal(await dialog.locator('input[type=password]').inputValue(),"");
  await snap("edit-mobile");
  await page.keyboard.press("Escape");
  role="admin";
  await page.reload();
  await page.waitForURL(url=>url.pathname!=="/admin/connections");
  assert.deepEqual(fixture.blockedWrites,[]);
  assert.deepEqual(errors,[]);
  console.log("PASS: popup denial, retry, resume, skip, source details, manual permissions, revoke, responsive admin, role guard");
} catch (error) {
  await snap("failure").catch(()=>{});
  console.error({errors,writes:writes.map(w=>w.path),unmatched:fixture.unmatched,blocked:fixture.blockedWrites});
  throw error;
} finally {
  await browser.close();
  await new Promise(resolve=>site.httpServer.close(resolve));
}
