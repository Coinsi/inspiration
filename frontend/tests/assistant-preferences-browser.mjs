// Exercise the real app shell, account preferences, assistant and result inspector
// with isolated fixtures. All mutations are intercepted and inspected in memory.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/assistant-settings");
await mkdir(out, { recursive: true });
const project = "/projects/" + projectId;
const base = (process.env.APP_URL || "http://127.0.0.1:5173") + project + "/workbench?conversation=chat-fixture";
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport:{width:1440,height:920}, reducedMotion:"reduce" });
const fixture = await installMobileFixture(context, { theme: process.env.PREVIEW_THEME || "dark" });
const notes = [{
  title:"片尾配器", content:"每集片尾的乐器固定为大提琴。", id:"note-1", pinned:false, automatic:true,
  aliases:["配乐","BGM","soundtrack"], source_message_id:"message-1",
  source:{conversation_id:"chat-fixture", ordinal:1}, revision:1,
}];
const errors = [], writes = [], saves = [], reads = [];
const approvals = [];
const defaults = { profile:"standard", use_memory:true, use_history:true,
  allow_web:false, auto_memory:false, allow_sandbox:false };
const personal = { revision:0, options:{} }, overrides = { revision:0, options:{} };
const stamp = new Date().toISOString();
const prompt = "雨停了，年轻的摆渡人穿着湿漉漉的深灰雨衣，背对镜头，望向微微泛白的天际。河面上的薄雾向桥洞散开，远处只有一盏橘色的小灯。".repeat(6);
let run;
let unavailable = false;
const getChat = () => ({
  id:"chat-fixture", title:"黎明之前 · 清晨的渡口", work_id:null, archived:false, updated_at:stamp, has_older:false,
  messages:[
    ...(run.questions ? [
      { id:"initial",ordinal:1,role:"user",content:"帮我试试竖版和横版。",created_at:stamp,
        status:"completed",context:{},progress:[] },
      { id:"drawings",ordinal:2,role:"assistant",content:"两版都在这里。",created_at:stamp,
        status:"completed",progress:[],context:{outputs:[
          {id:"portrait",type:"image",blob_hash:"fixture-portrait",width:941,height:1672},
          {id:"landscape",type:"image",blob_hash:"fixture-landscape",width:1672,height:941},
        ]}},
    ] : []),
    { id:"message-1", ordinal:run.questions ? 3 : 1, role:"user", content:"为这个故事生成一段清晨的渡口，片尾继续用我定下来的乐器。",
      status:"completed", created_at:stamp, context:{ memory_refs:{"note-1":1} }, progress:[] },
    { id:"message-2", ordinal:run.questions ? 4 : 2, role:"assistant", task_id:"run", execution_kind:"production", created_at:stamp,
      content:run.status === "succeeded" ? "清晨的雾还没散，远处的渡灯亮着。" : run.questions?.[0].message || "",
      status:run.status === "succeeded" ? "completed" : run.status, error:run.error?.message,
      context:{ production:{...run,run_id:run.id,is_current:true},
        ...(run.status === "succeeded" ? { generation_brief:{prompt,references:[]}, outputs:[
          { id:"video-1", job_id:"job-1",type:"video",blob_hash:"fixture-video",thumbnail_hash:"fixture-image",duration_ms:6200, width:960, height:640 },
        ]} : {}) },
      progress:run.tasks.map(item => ({id:item.id,status:item.status,tool:"media.generate",message:item.goal,error:item.error})),
    },
  ],
});
function scenario(status, error, automation) {
  run = {
    id:"run", engine:"cloud_llm", status, event_sequence:25, revision:5, model_provider:"writer",
    policy:{budget_points:300}, goal:"制作清晨的渡口", automation,
    tasks:[{ id:"make", key:"make", status, role:"worker", goal:"生成渡口视频", error }],
    limits:{actions:5, max_total_actions:600, budget_points:300}, error,
  };
}
scenario("succeeded");
await context.route("**/api/v1/**", route => {
  const req = route.request(), verb = req.method(), path = new URL(req.url()).pathname.replace("/api/v1","").replace(project,"");
  if (path.includes("/blobs/fixture-portrait") || path.includes("/blobs/fixture-landscape")) {
    const portrait = path.includes("portrait");
    const [w,h,sky] = portrait ? [90,160,"#525c82"] : [160,90,"#356a6e"];
    return route.fulfill({contentType:"image/svg+xml",body:
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${sky}"/><circle cx="64%" cy="35%" r="15" fill="#ffe4a6"/><path d="M0,${h*.72} L${w*.36},${h*.5} L${w},${h*.85} V${h} H0Z" fill="#1a303c"/></svg>`});
  }
  const ok = (json,status=200) => route.fulfill({json,status});
  if (path.endsWith("/assistant-settings")) {
    if (unavailable) return ok({error:{message:"离线"}},503);
    const local = !path.startsWith("/me/");
    const pref = local ? overrides : personal;
    if (verb === "PUT") {
      const body = req.postDataJSON();
      if (body.revision !== pref.revision) return ok({error:{code:"VERSION_CONFLICT",message:"设置已更新"}},409);
      saves.push(body);
      pref.options = body.options;
      pref.revision++;
    }
    const info = local ? overrides : {revision:0,options:{}};
    return ok({personal, project:info, effective:{...defaults,...personal.options,...info.options}});
  }
  if (path === "/providers") return ok([{ provider_name:"writer",display_name:"创作模型",kind:"llm",enabled:true,
    config:{model:"writer",label:"创作模型",is_default:true} }]);
  if (path === "/production/runtime") return ok({orchestrator:"temporal",temporal_seen_at:stamp,sandbox:{available:false}});
  if (path === "/conversations") return ok([getChat()]);
  if (path === "/conversations/chat-fixture") return ok(getChat());
  if (path === "/conversations/chat-fixture/runs/run/automation" && verb === "PUT") {
    const body = req.postDataJSON();
    approvals.push(body);
    assert.equal(body.expected_version,run.automation_version ?? 0);
    assert.equal(body.expected_revision,run.revision);
    assert.ok(body.request_key);
    assert.ok(!body.automation?.used && !body.automation?.providers);
    run.automation_version = body.expected_version + 1;
    run.automation_revoked = !body.automation;
    if (body.automation) run.automation = { ...body.automation, used:2 };
    run.event_sequence++;
    return ok({run_id:run.id, status:run.status, revision:run.revision, event_sequence:run.event_sequence,
      automation_version:run.automation_version, automation:run.automation, automation_revoked:run.automation_revoked});
  }
  if (path === "/conversations/chat-fixture/messages" && verb === "POST") {
    const body = req.postDataJSON();
    writes.push(body);
    return ok(getChat());
  }
  if (path === "/production/memories") {
    if (verb === "POST") {
      const body = req.postDataJSON();
      assert.equal(body.expected_revision,notes[0].revision);
      notes[0].revision++;
      if (body.action === "save") notes[0].aliases = body.aliases;
      else notes[0].paused = body.action === "pause";
      return ok({id:notes[0].id, revision:notes[0].revision, action:body.action});
    }
    reads.push("notes");
    return ok(notes);
  }
  if (path === "/production/runs/run") return ok(run);
  if (path === "/jobs/job-1") return ok({
    id:"job-1", status:"succeeded", provider:"provider", request_type:"video", created_at:stamp,
    routing_state:{model_name:"MiniMax-H3"}, credit_reservation:{status:"settled",points:"9"},
    input_snapshot:{prompt,provider_params:{resolution:"768P",duration:6, aspect_ratio:"3:2"},
      references:[{kind:"image", role:"first_frame", blob_hash:"fixture-image"}]},
  });
  if (path === "/announcements/unread") return ok({count:0});
  return route.fallback();
});
const page = await context.newPage();
page.setDefaultTimeout(10000);
page.on("pageerror",e => errors.push(e.message));
const save = name => page.screenshot({path:resolve(out,name+".png"), animations:"disabled"});
const button = name => page.getByRole("button",{name,exact:true});
const dialog = page.getByRole("dialog");
const plus = page.locator(".conversation-add-menu > button");
const shield = page.locator(".approval-trigger");
const text = page.locator(".conversation-compose textarea").last();
const openTurn = async () => {
  await plus.click();
  await page.locator(".conversation-agent-trigger").click();
};
const send = async content => {
  await text.fill(content);
  await text.press("Enter");
  await page.waitForFunction(() => document.querySelector(".conversation-compose textarea")?.value === "");
};
const fit = async () => {
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const overflow = await page.evaluate(() => [...document.querySelectorAll(
    ".studio-modal-panel,.conversation-compose,.assistant-preferences,.generation-record,.production-inspector,.conversation-media-actions"
  )].filter(el => el.clientWidth && (el.scrollWidth > el.clientWidth + 2 || el.getBoundingClientRect().right > innerWidth + 1))
    .map(el => [el.className,el.clientWidth,el.scrollWidth]));
  if (overflow.length) console.error(await page.locator(".conversation-compose").first().evaluate(el => {
    const trace=[];
    for (let n=el; n; n=n.parentElement) trace.push([n.className,n.clientWidth,getComputedStyle(n).display]);
    return trace;
  }));
  assert.deepEqual(overflow, []);
};
try {
  await page.goto(base);
  await shield.waitFor();
  await text.fill("保留这条未发出的要求");
  assert.equal(await page.locator(".conversation-compose [data-command-trigger]").count(),0);
  assert.equal(await page.locator(".conversation-compose .conversation-agent-trigger").count(),0);
  assert.equal(reads.length,0);
  await page.locator(".memory-references summary").click();
  await page.locator(".memory-references").getByText(notes[0].content).waitFor();
  await button("查看和管理").click();
  await page.getByRole("searchbox",{name:"搜索记忆"}).fill("soundtrack");
  await page.locator(".memory-note").waitFor();
  await save("memory");
  await page.locator(".memory-pause").click();
  await page.locator(".memory-entry[data-paused=true]").waitFor();
  await page.locator(".memory-pause").click();
  await page.locator(".memory-entry[data-paused=false]").waitFor();
  await page.locator(".memory-note").click();
  assert.match(await page.locator(".memory-original").getAttribute("href"),/message=message-1&ordinal=1/);
  await page.locator(".memory-keywords summary").click();
  await page.getByLabel("关联词").fill("音乐，配乐，BGM");
  await save("terms");
  await button("保存记忆").click();
  await page.locator(".memory-editor").waitFor({state:"hidden"});
  assert.deepEqual(notes[0].aliases, ["音乐","配乐","BGM"]);
  await button("收起项目文件").click();
  await page.locator(".memory-references summary").click();
  await save("composer");
  await button("消息操作").click();
  await page.getByRole("menuitem",{name:"生成详情",exact:true}).click();
  await dialog.getByText("MiniMax-H3",{exact:true}).waitFor();
  assert.equal(await dialog.getByText("补充指导").count(),0);
  await dialog.locator(".generation-thumbs a").waitFor();
  await fit();
  await save("inspector");
  await dialog.locator(".media-prompt button[aria-expanded=false]").click();
  await dialog.locator(".media-prompt[data-expanded=true]").waitFor();
  await page.setViewportSize({width:390,height:840});
  await fit(); await save("inspector-phone");
  await page.keyboard.press("Escape");
  await plus.click();
  await page.locator("[data-command-trigger]").waitFor();
  await save("plus-phone");
  await page.locator(".conversation-agent-trigger").click();
  await button("个人助手设置").click();
  await page.locator(".assistant-preferences .preference-line").first().waitFor();
  await fit(); await save("personal-phone");
  assert.ok((await page.locator(".account-settings-nav").boundingBox()).height < 68);
  await page.evaluate(() => document.documentElement.classList.replace("dark","light"));
  await fit(); await save("personal-phone-light");
  await page.evaluate(() => document.documentElement.classList.replace("light","dark"));
  await page.setViewportSize({width:1440,height:920});
  await page.getByRole("switch",{name:"自动记住明确的长期偏好"}).check();
  await dialog.getByText("关闭",{exact:true}).click();
  await page.getByRole("option",{name:"按需联网"}).click();
  await save("personal");
  await button("保存设置").click();
  await dialog.getByText("已保存",{exact:true}).waitFor();
  assert.deepEqual(personal.options,{auto_memory:true,allow_web:true});
  await button("当前项目").click();
  await dialog.getByText("按需联网",{exact:true}).click();
  await page.getByRole("option",{name:"关闭",exact:true}).click();
  await button("保存设置").click();
  await dialog.getByText("已保存",{exact:true}).waitFor();
  assert.deepEqual(overrides.options,{allow_web:false});
  await save("project");
  await page.keyboard.press("Escape");
  assert.equal(await text.inputValue(),"保留这条未发出的要求");
  await openTurn();
  await page.getByRole("switch",{name:"使用创作记忆"}).uncheck();
  await button("完成").click();
  const menu = page.locator(".generation-approval");
  const option = name => menu.getByRole("radio",{name:new RegExp(name)});
  await shield.click();
  await menu.waitFor();
  assert.equal(await menu.getByRole("radio").count(),3);
  assert.equal(await menu.getByRole("button",{name:"应用授权"}).count(),0);
  await save("approval-menu");
  await option("持续生成").click();
  await menu.getByText(/填写积分上限/).waitFor();
  // Tapping out while entering a cap must never create an authorization.
  await menu.getByRole("spinbutton").first().fill("800");
  await page.mouse.click(6,6);
  await menu.waitFor({state:"hidden"});
  assert.equal(await shield.getAttribute("data-mode"), "manual");
  await shield.click();
  await option("持续生成").click();
  await menu.getByRole("spinbutton").first().fill("80");
  await menu.getByRole("checkbox",{name:"视频"}).check();
  await save("approval");
  await menu.getByRole("spinbutton").first().press("Enter");
  await menu.waitFor({state:"hidden"});
  await shield.locator("span").waitFor();
  await send("按本次授权继续。");
  assert.deepEqual(writes[0].automation,{mode:"continuous",media:["image","video"],budget_points:80,max_outputs:4});
  assert.deepEqual(writes[0].assistant_revision,[1,1]);
  assert.equal(writes[0].agent_options.use_memory,false);
  assert.equal(writes[0].agent_options.auto_memory,false);
  assert.equal(writes[0].agent_options.allow_web,false);
  await page.locator(".approval-trigger[data-mode=manual]").waitFor();
  await send("再写一段。");
  assert.ok(!writes[1].automation);
  assert.equal(writes[1].agent_options.auto_memory,true);
  assert.equal(writes[1].agent_options.allow_web,false);
  // A remembered project default must survive temporary changes to a live task.
  await shield.click();
  await menu.getByText("范围与限额").click();
  await menu.getByRole("spinbutton").first().fill("55");
  await menu.getByRole("checkbox",{name:/记住这个项目/}).check();
  await option("首批确认").click();
  await page.locator(".approval-trigger[data-mode=smart]").waitFor();
  scenario("running",null,{...writes[0].automation,used:2});
  await page.reload();
  await page.locator(".approval-trigger[data-mode=continuous]").click();
  await menu.waitFor();
  assert.equal(await menu.getByText(/600 步/).count(),0);
  await save("revoke");
  await page.evaluate(() => document.documentElement.classList.replace("dark","light"));
  await fit(); await save("approval-light");
  await page.evaluate(() => document.documentElement.classList.replace("light","dark"));
  await option("每批确认").click();
  await page.locator(".approval-trigger[data-mode=manual]:enabled").waitFor();
  assert.equal(approvals[0].automation,null);
  assert.equal(writes.length,2);
  scenario("needs_attention",null,run.automation);
  run.automation_revoked = true;
  run.questions = [{task_id:"make",message:"哪张图？"}];
  await page.reload();
  await page.locator(".approval-trigger[data-mode=manual]").click();
  await option("持续生成").click();
  await page.locator(".approval-trigger[data-mode=continuous]:enabled").waitFor();
  assert.deepEqual(approvals.at(-1).automation, writes[0].automation);
  await shield.click();
  await menu.getByText("范围与限额").click();
  await menu.getByRole("checkbox",{name:"图片"}).uncheck();
  await menu.getByRole("spinbutton").first().fill("999");
  await page.mouse.click(6,6);
  await menu.waitFor({state:"hidden"});
  await shield.click();
  await menu.getByText("范围与限额").click();
  assert.equal(await menu.getByRole("spinbutton").first().inputValue(), "80");
  assert.equal(approvals.length,2);
  await menu.getByRole("checkbox",{name:"图片"}).uncheck();
  await menu.getByRole("spinbutton").last().fill("7");
  await menu.getByRole("spinbutton").first().fill("200");
  await menu.getByRole("button",{name:"应用限额"}).click();
  await page.locator(".approval-trigger[data-mode=continuous]:enabled").waitFor();
  assert.deepEqual(approvals.at(-1).automation, {mode:"continuous",budget_points:200,max_outputs:7,media:["video"]});
  await page.setViewportSize({width:360,height:740});
  await shield.click();
  await menu.getByText("范围与限额").click();
  await menu.getByRole("spinbutton").first().fill("999");
  await save("approval-phone");
  const bounds = await menu.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 360 && bounds.y >= 0);
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
  assert.equal(approvals.length,3);
  assert.equal(writes.length,2);
  const earlier = page.locator(".question-image-fallback");
  await earlier.locator("summary").click();
  await earlier.getByText("1672 × 941").waitFor();
  const loadedImages = () => page.waitForFunction(() => {
    const images = [...document.querySelectorAll(".question-images img")];
    return images.length === 2 && images.every(img => img.naturalWidth && +getComputedStyle(img).opacity > 0);
  });
  await loadedImages();
  const oldBox = await earlier.boundingBox();
  assert.ok(oldBox.y + oldBox.height <= (await page.locator(".conversation-compose").boundingBox()).y);
  await fit();
  await save("older-choice-phone");
  await page.setViewportSize({width:1440,height:920});
  run.questions[0].image_choices = ["landscape", "portrait"];
  await page.reload();
  const choices = page.locator(".question-images button");
  await choices.last().waitFor();
  assert.equal(await choices.count(), 2);
  assert.match(await choices.first().innerText(), /941 × 1672/);
  await loadedImages();
  await text.fill("用我选的这张图生成视频。");
  await choices.first().click();
  await choices.last().click();
  assert.equal(await text.inputValue(),"用我选的这张图生成视频。");
  await page.locator(".conversation-attachment-tray .attachment-number").filter({hasText:"横版"}).waitFor();
  assert.equal(await page.locator(".question-images [aria-pressed=true]").count(),1);
  assert.equal(writes.length,2);
  await fit();
  await save("choose-image");
  await text.press("Enter");
  await page.waitForFunction(() => document.querySelector(".conversation-compose textarea")?.value === "");
  assert.equal(writes.at(-1).production.action,"respond");
  assert.deepEqual(writes.at(-1).references.map(r => r.generation_id),["landscape"]);
  assert.equal(writes.at(-1).attachments.length,0);
  assert.ok(!writes.at(-1).automation);
  // Applying a limit never approves an existing quote silently. Selecting
  // continuous generation explicitly must release only the visible quote.
  scenario("needs_plan_approval",null,{...writes[0].automation,used:0});
  run.automation_revoked = true;
  run.plan = {summary:"渡口",tasks:[
    {key:"make",goal:"清晨的渡口",tool:"media.generate",arguments:{request_type:"video",provider:"writer",prompt:"渡船"}},
  ]};
  run.plan_estimate={status:"estimated",count:1,minimum_budget:20,points:"20",existing_points:"0",
    items:[{key:"make",points:"20"}]};
  await page.reload();
  await page.locator(".approval-trigger[data-mode=manual]").click();
  await option("首批确认").click();
  await page.locator(".approval-trigger[data-mode=smart]:enabled").waitFor();
  assert.equal(approvals.at(-1).pending_event_sequence,undefined);
  const amount = page.locator(".conversation-plan-decision input[type=number]").first();
  await amount.fill("65");
  await shield.click();
  await menu.getByText("范围与限额").click();
  await menu.getByRole("spinbutton").first().fill("90");
  await menu.getByRole("spinbutton").first().press("Enter");
  await page.locator(".approval-trigger[data-mode=smart]:enabled").waitFor();
  assert.equal(await amount.inputValue(),"65");
  assert.equal(approvals.at(-1).pending_event_sequence,undefined);
  const sequence = run.event_sequence;
  await shield.click();
  await option("持续生成").click();
  await page.locator(".approval-trigger[data-mode=continuous]:enabled").waitFor();
  assert.equal(approvals.at(-1).pending_event_sequence,sequence);
  assert.equal(writes.length,3);
  scenario("failed",{code:"PROVIDER_ERROR",model_service:true,message:"服务暂时不可用，请稍后再试。"});
  await page.reload();
  await page.locator(".production-brief").getByText("模型调用失败").waitFor();
  await page.locator(".approval-trigger[data-mode=smart]").waitFor();
  await save("issue");
  await page.setViewportSize({width:320,height:760});
  await fit(); await save("issue-phone");
  await shield.click();
  await option("持续生成").click();
  await page.locator(".approval-trigger[data-mode=continuous]").waitFor();
  // The quicker option must not upgrade a project-wide default.
  await page.reload();
  await page.locator(".approval-trigger[data-mode=smart]").waitFor();
  unavailable = true;
  await page.reload();
  await page.getByText(/未能读取偏好/).waitFor();
  await send("设置同步失败时也不能自动开启权限。");
  assert.equal(writes.at(-1).agent_options.use_memory,false);
  assert.equal(writes.at(-1).agent_options.use_history,false);
  assert.ok(!writes.at(-1).agent_options.allow_web);
  assert.deepEqual(errors,[]);
  assert.deepEqual(fixture.blockedWrites,[]);
  console.log("PASS memory source, multilingual search, pause, resume, aliases, approval menu, image replies, quote scope, one-time overrides, personal/project defaults, revocation, unavailable settings, generation details, mobile widths.");
} catch (error) {
  await save("failure");
  console.error({errors, unmatched:[...new Set(fixture.unmatched)].slice(-5), saves, writes:writes.length});
  throw error;
} finally {
  await browser.close();
}
