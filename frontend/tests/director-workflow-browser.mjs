// Run after the frontend build with Playwright on PATH or PLAYWRIGHT_MODULE set.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { assistantDefaults, signedInUser, startChatFixture } from "./chat-fixture.mjs";

const { browser, out, url, close } = await startChatFixture("../test-results/director-workflow");
const now = new Date().toISOString();
const tools = ["story.create_novel","story.create_script","project.create_asset",
  "media.target_plan","story.append_shots","media.target_plan","media.plan",
  "project.create_timeline","media.export_timeline"];
const shots = ["小舟靠岸","灯火映入水面"];
try {
  for (const width of [1280, 360, 320]) {
    const page = await browser.newPage({viewport:{width,height:880}});
    page.setDefaultTimeout(9000);
    const errors = [], writes = [];
    page.on("pageerror", e => errors.push(e.message));
    const run = {
      run_id:"main",engine:"cloud_llm",model_provider:"text",is_current:true,
      status:"needs_plan_approval",revision:12,event_sequence:58,
      limits:{budget_points:50,actions:24,max_total_actions:600},
      workflow:{tools,completed:6,draining:false,in_flight:0,can_revise:true},
      outline:{tools,completed:6},
      plan:{summary:"两支镜头",tasks:shots.map((goal,i)=>({key:"m"+i,goal,tool:"media.generate",
        arguments:{request_type:"video",provider:"MiniMax-H3",prompt:goal,provider_params:{duration:5}}}))},
      plan_estimate:{status:"estimated",count:2,points:"20",minimum_budget:20,existing_points:"0",
        shot_names:shots,shot_seconds:[5,5],items:shots.map((name,i)=>({
          key:"m"+i,points:"10",media_inputs:[{kind:"image",role:"first_frame",blob_hash:"frame"+i}],
          continuity:{id:"s"+i,name,subjects:["渡口","船夫"],inputs:[{name,role:"first_frame"}]},
        }))},
    };
    if(width === 320) {
      run.workflow.window = {start:17,end:18,total:18};
      run.plan_estimate.window = run.workflow.window;
    }
    const answer = {
      id:"a2",created_at:now,ordinal:2,role:"assistant",status:"completed",content:"两支镜头已准备好，确认后开始生成。",
      task_id:"main",execution_kind:"production",context:{production:run},
      progress:[{id:"root",role:"coordinator",message:"分镜制作",status:"waiting_plan"}],
    };
    const chat = {id:"chat",title:"渡口",archived:false,updated_at:now,has_older:false,
      messages:[{id:"u1",ordinal:1,role:"user",status:"completed",created_at:now,progress:[],context:{},
        content:"写一篇短篇《渡口》，做成一段有两个镜头的短片。"},answer]};
    const inspector=()=>({...run,id:"main",goal:"制作短片",policy:{budget_points:50},
      tasks:[{...answer.progress[0],key:"root",goal:"分镜制作"}]});
    await page.route("**/api/v1/**", async route=>{
      const request=route.request(), path=new URL(request.url()).pathname.replace("/api/v1/projects/fixture","");
      const ok=json=>route.fulfill({json});
      if(path==="/api/v1/me") return ok(signedInUser);
      if(path==="/assistant-settings") return ok(assistantDefaults);
      if(path==="/providers") return ok([{provider_name:"text",kind:"llm",enabled:true,config:{is_default:true,model:"text"}}]);
      if(path==="/works") return ok([]);
      if(path==="/attachments"||path==="/workbench/references")return ok({items:[],has_more:false});
      if(path==="/conversations")return ok([chat]);
      if(path==="/conversations/chat")return ok(chat);
      if(path==="/conversations/chat/events")return route.fulfill({contentType:"text/event-stream",body:": keepalive\n\n"});
      if(path.includes("/blobs/frame"))return route.fulfill({contentType:"image/svg+xml",
        body:'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#3a6973"/><circle cx="'+(path.endsWith("0")?52:100)+'" cy="34" r="16" fill="#ffe2ac"/><path d="M0 56L35 38L160 70V90H0Z" fill="#173342"/></svg>'});
      if(path==="/production/runs/main") return ok(inspector());
      if(path==="/production/runs/main/control" && request.method()==="POST"){
        const body = request.postDataJSON();
        writes.push(body);
        if(body.expected_revision!==run.revision) errors.push("stale revision");
        run.revision++; run.event_sequence++;
        if(body.action==="pause_after_stage")run.workflow.scheduled=body.stage;
        if(body.action==="clear_stage_pause")run.workflow.scheduled=null;
        if(body.action==="pause")run.status="paused";
        if(body.action==="revise_stage"){
          delete run.plan; delete run.plan_estimate; answer.progress[0].status="queued";
          answer.content="调整已保存。";
        }
        if(body.action==="resume"){
          run.status="running";run.workflow.can_revise=false;run.workflow.batch_total=2;
          run.workflow.batch_done=1;answer.progress[0].status="waiting_children";
        }
        return ok(inspector());
      }
      errors.push(path);
      return route.abort();
    });
    const panel=page.locator(".workflow-progress");
    const save=async name=>{
      await panel.scrollIntoViewIfNeeded();
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      for(const selector of [".workflow-progress",".plan-shot",".workflow-revision"]){
        const fit=await page.locator(selector).evaluateAll(nodes=>nodes.every(el=>{
          const r=el.getBoundingClientRect();
          return el.scrollWidth<=el.clientWidth+2 && r.left>=-1 && r.right<=innerWidth+1;
        }));
        assert.ok(fit,selector+" overflows at "+width);
      }
      await page.screenshot({path:resolve(out,name+"-"+width+".png")});
    };
    try {
      await page.goto(url);
      if(width===360)await page.evaluate(()=>{document.documentElement.className="dark"});
      await panel.getByText("生成镜头视频").waitFor();
      await page.locator(".plan-shot img").last().waitFor();
      assert.equal(await page.locator(".plan-shot img").count(),2);
      assert.match(await page.locator(".plan-shot").first().innerText(),/渡口 · 船夫/);
      if(width === 320){
        await panel.getByText("本批 17–18 / 共 18 项").waitFor();
        assert.match(await page.locator(".plan-shot").last().innerText(),/分镜 18/);
      }
      await save("inputs");
      await panel.getByRole("button",{name:"完成哪一步后暂停"}).click();
      await page.getByRole("menuitem",{name:/创建剪辑/}).click();
      await panel.locator(".workflow-scheduled").waitFor();
      assert.equal(writes[0].stage,8);
      await save("schedule");
      await panel.getByRole("button",{name:"取消预定暂停"}).click();
      await panel.locator(".workflow-scheduled").waitFor({state:"detached"});
      await panel.getByRole("button",{name:"暂停",exact:true}).click();
      await panel.getByRole("button",{name:"继续",exact:true}).waitFor();
      await panel.getByRole("button",{name:"调整本步"}).click();
      const note = "保留关键帧，运镜放慢。";
      await panel.locator("textarea").fill(note);
      await save("paused");
      await panel.getByRole("button",{name:"保存调整"}).click();
      await panel.locator("textarea").waitFor({state:"detached"});
      assert.equal(writes.at(-1).stage,7);
      assert.equal(writes.at(-1).message,note);
      await panel.getByRole("button",{name:"继续",exact:true}).click();
      await panel.getByText(width === 320 ? "已核验 17/18" : "已核验 1/2").waitFor();
      await save("resumed");
      assert.deepEqual(writes.map(w=>w.action),["pause_after_stage","clear_stage_pause","pause","revise_stage","resume"]);
      assert.equal(new Set(writes.map(w=>w.request_key)).size,5);
      assert.deepEqual(errors,[]);
    }catch(err){
      await page.screenshot({path:resolve(out,"failure-"+width+".png")});
      console.error({errors,writes});throw err;
    }finally{await page.close();}
  }
  console.log("PASS storyboard inputs, safe pause, reschedule, stage changes, resume, desktop and mobile");
}finally{await close();}
