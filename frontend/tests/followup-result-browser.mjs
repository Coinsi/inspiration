// A progress answer can be dozens of messages newer than the changing video.
// Exercise the actual SSE patch path with local data, without submitting work.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { assistantDefaults, signedInUser, startChatFixture } from "./chat-fixture.mjs";

const { browser, out, url, close } = await startChatFixture("../test-results/followup-result");
const now = new Date().toISOString();
const user = (ordinal,content) => ({id:"u"+ordinal, ordinal, role:"user", content, status:"completed",
  created_at:now, context:{}, progress:[]});
const answer = (ordinal,content) => ({...user(ordinal,content), role:"assistant", id:"a"+ordinal,
  execution_kind:"production",task_id:"side"+ordinal,
  context:{production:{run_id:"side"+ordinal, side_for:"main", is_current:true, status:"succeeded", revision:1}}});
const tail = Array.from({length:12}, (_,i)=>[
  user(i*2+3,"你生成的时候不查询进度吗？"),
  answer(i*2+4,"查询时还在等待审批，尚未提交给视频模型。"),
]).flat();
const output = {type:"video", id:"clip", job_id:"job", blob_hash:"video", width:1344, height:768, duration_ms:12250};
function original(status,revision,counts) {
  const failed = status === "failed";
  const hasFile = failed || status === "succeeded";
  const progress = [{id:"step",tool:"media.generate",message:"生成视频",
    status:hasFile ? status : "waiting_job", job_id:"job",
    error:failed ? {code:"TECHNICAL_VALIDATION_FAILED",retryable:false} : null}];
  return {...answer(2,""), task_id:"main", status:status==="succeeded"?"completed":status,
    error:failed ? "实际时长 12.25 秒，超过要求的最长 12 秒。已保留原结果。" : null,
    context:{production:{run_id:"main",status,revision,event_sequence:revision,is_current:true,engine:"cloud_llm",
      model_provider:"text", auto_memory:true,use_history:false,use_memory:true},
      media_progress:{kind:"video",phase:hasFile? (failed?"failed":"completed"):"generating",
        title:hasFile?"已返回":"正在生成视频",message:"",started_at:now,updated_at:now,
        completed_outputs:hasFile?1:0,job_id:"job",task_id:"step",input_counts:counts},
      outputs:hasFile?[{...output,input_counts:counts}]:[]},progress};
}
try {
  for (const [width,height,terminal,counts,label,refs] of [
    [1300,800,"failed",{},"纯文字生成",[]],
    [390,844,"failed",{},"纯文字生成",[]],
    [360,780,"succeeded",{first_frame:1},"首帧",[{kind:"image",role:"first_frame",blob_hash:"drawing"}]],
    [375,812,"succeeded",undefined,"未记录参考素材，无法核实",undefined],
  ]) {
    const page = await browser.newPage({viewport:{width,height}});
    page.setDefaultTimeout(10000);
    const errors = [], writes = [], jobReads = [];
    page.on("pageerror", e=>errors.push(e.message));
    const chat = {id:"chat",title:"制作视频",archived:false,updated_at:now,has_older:false,
      messages:[user(1,"按刚才的要求生成视频"),original("running",2,counts),...tail]};
    let finish;
    const delta = new Promise(resolve=>{ finish=resolve; });
    await page.route("**/api/v1/**",async route=>{
      const path=new URL(route.request().url()).pathname.replace("/api/v1/projects/fixture","");
      const ok=json=>route.fulfill({json});
      if (route.request().method()!=="GET") { writes.push(path); return route.abort(); }
      if (path==="/api/v1/me") return ok(signedInUser);
      if (path==="/assistant-settings") return ok(assistantDefaults);
      if (path==="/providers") return ok([{provider_name:"text",kind:"llm",enabled:true,config:{is_default:true,model:"text",label:"文字模型"}}]);
      if (path==="/works") return ok([]);
      if (path==="/workbench/references" || path==="/attachments") return ok({items:[],has_more:false});
      if (path==="/conversations") return ok([chat]);
      if (path==="/conversations/chat") return ok(chat);
      if (path==="/conversations/chat/events") {
        const message = await delta;
        const patch = {id:chat.id,tail_id:tail.at(-1).id,messages:[message]};
        return route.fulfill({contentType:"text/event-stream",body:"event: changes\ndata: "+JSON.stringify(patch)+"\n\n"});
      }
      if (path==="/production/runs/main") return ok({
        id:"main",status:terminal,revision:3,event_sequence:3,engine:"cloud_llm",goal:"生成视频",
        policy:{budget_points:20},tasks:[{...original(terminal,3).progress[0],key:"generate",
          role:"creator",state:{},result:{},goal:"生成视频"}],
      });
      if (path==="/jobs/job") {
        jobReads.push(path);
        return ok({id:"job",status:"succeeded",request_type:"video",created_at:now,
        input_snapshot:{provider_params:{duration:12},references:refs},routing_state:{model_name:"MiniMax-H3"},
          credit_reservation:{status:"settled",points:"10"}});
      }
      if (path.includes("/blobs/")) return route.fulfill({contentType:"image/svg+xml",
        body:'<svg xmlns="http://www.w3.org/2000/svg" width="1344" height="768"><rect width="100%" height="100%" fill="#66887c"/></svg>'});
      errors.push(path);
      return route.abort();
    });
    await page.goto(url);
    const status=page.locator(".continuity-result");
    await status.getByText("正在生成视频",{exact:false}).waitFor();
    if (counts) assert.ok((await status.innerText()).includes(label));
    else assert.doesNotMatch(await status.innerText(), /纯文字生成/);
    const composer = page.locator(".conversation-compose textarea").last();
    await composer.fill("现在好了吗");
    if (width<400) await page.evaluate(()=>{document.documentElement.className="dark";});
    await page.screenshot({path:resolve(out,"active-"+width+".png")});
    finish(original(terminal,3,counts));
    await status.getByText("视频已生成",{exact:false}).waitFor();
    assert.equal((await status.innerText()).includes("未通过检查"), terminal==="failed");
    assert.equal(await page.locator(".continuity-bar").count(),0);
    assert.equal(await composer.inputValue(),"现在好了吗");
    assert.equal(await page.getByRole("button",{name:"停止后续步骤",exact:true}).count(),0);
    const button=status.getByRole("button",{name:"查看视频"});
    assert.ok(await button.evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector(".conversation-compose").getBoundingClientRect().top+1));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.screenshot({path:resolve(out,"delivered-"+width+".png")});
    assert.equal(jobReads.length,0);
    await status.getByRole("button",{name:"生成详情"}).click();
    const details = page.getByRole("dialog");
    await details.getByText(/已结算\s*10\s*积分/).waitFor();
    await details.locator("dd").filter({hasText:label}).waitFor();
    if (refs?.length) await details.locator("figcaption").filter({hasText:"首帧"}).waitFor();
    assert.equal(jobReads.length,1);
    assert.equal(await details.getByRole("button",{name:"停止",exact:true}).count(),0);
    await page.keyboard.press("Escape");
    await details.waitFor({state:"hidden"});
    await button.click();
    const player=page.locator("#conversation-message-a2 .conversation-media-results");
    await player.waitFor();
    if (counts) assert.ok((await player.innerText()).includes(label));
    else assert.doesNotMatch(await player.innerText(), /纯文字生成/);
    assert.equal(await page.locator(".conversation-media-results").count(),1);
    assert.ok(await player.evaluate(el=>{const rect=el.getBoundingClientRect(), list=document.querySelector(".conversation-messages").getBoundingClientRect();return rect.top>=list.top-1 && rect.top<list.bottom-50;}));
    assert.equal(await composer.inputValue(),"现在好了吗");
    await page.screenshot({path:resolve(out,"located-"+width+".png")});
    assert.deepEqual(errors,[]);
    assert.deepEqual(writes,[]);
    await page.close();
  }
  console.log("PASS live side-answer outcome, retained video, successful video, original player, unchanged draft and zero writes");
} finally { await close(); }
