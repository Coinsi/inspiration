// Approval and interruption controls with a local API fixture, never a real provider.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { assistantDefaults, signedInUser, startChatFixture } from "./chat-fixture.mjs";

const { browser, out, url, close } = await startChatFixture("../test-results/chat-input-review");
const now = new Date().toISOString();
const text = "就用刚才生成的横版图啊，为什么还让我上传？";
const user = (ordinal, content) => ({id:"u"+ordinal, ordinal, role:"user", content, status:"completed",
  created_at:now, context:{}, progress:[]});
const answer = (ordinal,content,production) => ({...user(ordinal,content), role:"assistant", id:"a"+ordinal,
  execution_kind:"production",task_id:production.run_id, context:{production}});

try {
  for (const [width,height] of [[1280,840],[360,800],[320,700]]) {
    const page = await browser.newPage({viewport:{width,height}});
    page.setDefaultTimeout(10000);
    const errors = [], writes = [];
    page.on("pageerror", e=>errors.push(e.message));
    const main = {run_id:"main",engine:"cloud_llm",is_current:true,status:"needs_attention",revision:3,
      questions:[{message:"用哪张图？",task_id:"question"}],event_sequence:9,model_provider:"text",
      limits:{budget_points:50,actions:8,max_total_actions:600},use_memory:true,use_history:true};
    const side = {run_id:"side",side_for:"main",is_current:true,status:"succeeded",revision:1,
      followup_route:"answer",main_event:9,main_revision:3};
    const chat = {id:"chat",title:"视频方案",archived:false,updated_at:now,has_older:false,
      messages:[user(1,"按刚才的方案生成视频"),answer(2,"用哪张图？",main),
        user(3,text),answer(4,"刚才的横版图还在。",side)]};
    const quote = {key:"clip",points:"10",media_inputs:[]};
    const estimate = {status:"estimated",count:1,points:"10",existing_points:"0",minimum_budget:10,items:[quote],
      input_review:{count:1,omitted:["clip"],text_only:true,restore:{blob_hash:"fixture",role:"reference",video:true}}};
    await page.route("**/api/v1/**",async route=>{
      const request=route.request(), path=new URL(request.url()).pathname.replace("/api/v1/projects/fixture","");
      const ok=json=>route.fulfill({json});
      if (path==="/api/v1/me") return ok(signedInUser);
      if (path==="/assistant-settings") return ok(assistantDefaults);
      if (path==="/providers") return ok([{provider_name:"text",kind:"llm",enabled:true,config:{is_default:true,model:"text",label:"文字模型"}}]);
      if (path==="/works") return ok([]);
      if (path==="/workbench/references" || path==="/attachments") return ok({items:[],has_more:false});
      if (path==="/conversations") return ok([chat]);
      if (path==="/conversations/chat") return ok(chat);
      if (path==="/conversations/chat/events") return route.fulfill({contentType:"text/event-stream",body:": keepalive\n\n"});
      if (path==="/conversations/chat/messages" && request.method()==="POST") {
        const body=request.postDataJSON();
        writes.push(body);
        if (body.production.action==="reply") {
          chat.messages[1].context.production={...main,is_current:false};
          main.status="needs_plan_approval";
          main.event_sequence++;
          main.revision++;
          delete main.questions;
          main.plan={summary:"晨雾渡口", tasks:[{key:"clip",goal:"沿河推进，晨雾渐散",tool:"media.generate",
            arguments:{request_type:"video",prompt:"沿河推进，晨雾渐散",provider:"MiniMax-H3",provider_params:{duration:12}}}]};
          main.plan_estimate=estimate;
          chat.messages.push(user(5,body.content),answer(6,"沿河推进，晨雾渐散。预计 10 积分。",main));
        } else if (body.production.action==="restore_image") {
          chat.messages.at(-1).context.production=structuredClone({...main,is_current:false});
          main.event_sequence++;
          main.revision++;
          delete estimate.input_review;
          estimate.changes=["inputs"];
          estimate.image_restored=true;
          quote.media_inputs=[{kind:"image",role:body.production.restore_role,blob_hash:"fixture"}];
          chat.messages.push(user(7,body.content),answer(8,"已更新报价。预计 10 积分。",main));
        }
        return ok(chat);
      }
      if (path.includes("/blobs/fixture")) return route.fulfill({contentType:"image/svg+xml",
        body:'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="100%" height="100%" fill="#508084"/><circle cx="100" cy="34" r="15" fill="#ffe4a6"/><path d="M0,68 L55,40 L160,78 V90 H0Z" fill="#20343e"/></svg>'});
      errors.push(path); return route.abort();
    });
    try {
      await page.goto(url);
      const composer = page.locator(".conversation-compose textarea").last();
      await composer.fill("这个草稿不要发送");
      if (width<400) await page.evaluate(()=>{document.documentElement.className="dark";});
      await page.locator(".continuity-answer button").click();
      const plan=page.locator(".conversation-plan-decision");
      await plan.getByText(/这版计划没用原图/).waitFor();
      assert.equal(writes.length,1);
      assert.equal(writes[0].content,text);
      assert.deepEqual(writes[0].production,{run_id:"main",expected_revision:3,action:"reply",task_ids:["question"]});
      assert.equal(await composer.inputValue(),"这个草稿不要发送");
      const save=async name=>{
        await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
        assert.ok(await plan.evaluate(el=>el.scrollWidth <= el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth+1));
        await page.screenshot({path:resolve(out,name+"-"+width+".png")});
      };
      await save("omitted");
      if (width===320) {
        await plan.getByRole("button",{name:"仅用文字生成"}).click();
        await page.waitForFunction(()=>!document.querySelector(".conversation-plan-decision button:disabled"));
        assert.equal(writes[1].production.accept_input_change,true);
        assert.equal(writes[1].production.action,"approve_plan");
      } else {
        await plan.getByRole("button",{name:"用作首帧"}).click();
        await plan.locator(".plan-sources").getByText("首帧").waitFor();
        assert.equal(writes.length,2);
        assert.deepEqual(writes[1].production,{run_id:"main",expected_revision:4,action:"restore_image",restore_role:"first_frame"});
        assert.equal(await plan.locator(".plan-source-review").count(),0);
        await save("restored");
      }
      assert.deepEqual(errors,[]);
    } catch (e) {
      await page.screenshot({path:resolve(out,"failure-"+width+".png")});
      console.error({errors,writes});
      throw e;
    } finally { await page.close(); }
  }
  console.log("PASS reply handoff, original draft, re-quote only, explicit text only, desktop and mobile");
} finally { await close(); }
