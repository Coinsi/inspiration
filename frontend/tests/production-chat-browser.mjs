// Actual chat components, deterministic API fixtures. No paid provider calls.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { assistantDefaults, signedInUser, startChatFixture } from './chat-fixture.mjs';
const { browser, out, url, close } = await startChatFixture('../test-results/production-chat');
let run, conversation, rejectSend = false, rejectControl = false;
let controlGate, controlArrived;
const sends = [], controls = [], changes = [], errors = [], progressReads = [];
function scenario(status, taskStatus, error = {}) {
  run = { id: 'run', goal: '内部评估用户指导，只提出有证据的影响范围', engine: 'mock', status, revision: 7, event_sequence: 1, policy: { budget_points: 0 }, tasks: [{ id: 'task', key: 'story', role: 'writer', goal: '整理雨夜开场', status: taskStatus, state: { question: '配乐偏悬疑还是舒缓？' }, error, result: {} }] };
  conversation = { id: 'chat', title: '雨夜开场', work_id: null, archived: false, updated_at: new Date().toISOString(), has_older: false, messages: [
    { id: 'user', role: 'user', ordinal: 1, content: '帮我设计一个雨夜的悬疑开场。', status: 'completed', created_at: new Date().toISOString(), context: {}, progress: [] },
    { id: 'answer', role: 'assistant', ordinal: 2, content: '我会先用雨声和远处的脚步声建立气氛。配乐偏悬疑还是舒缓？', status: status === 'running' ? 'running' : 'needs_review', task_id: 'run', execution_kind: 'production', created_at: new Date().toISOString(), context: { production: { run_id: 'run', status, revision: 7, is_current: true } }, progress: [], error: error.message },
  ] };
}
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1/projects/fixture', '');
    const method = route.request().method(), ok = json => route.fulfill({ json });
    if (path === "/api/v1/me") return ok(signedInUser);
    if (path === "/assistant-settings") return ok(assistantDefaults);
    if (path === '/providers') return ok([{ provider_name: 'text', kind: 'llm', enabled: true, config: { is_default: true, model: 'text', label: '文字模型' } }]);
    if (path === '/works') return ok([]);
    if (path === '/jobs/portrait') return ok({
      id: 'portrait', status: 'succeeded', request_type: 'image', created_at: new Date().toISOString(),
      input_snapshot: {prompt: '武侠人像', references: []}, routing_state: {model_name: 'Image'},
      credit_reservation: {status: 'settled', points: '1'},
    });
    if (path.includes('/blobs/portrait-file')) return route.fulfill({contentType:'image/svg+xml',
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640"><rect width="100%" height="100%" fill="#66887c"/></svg>'});
    if (path === '/workbench/references' || path === '/attachments') return ok({ items: [], has_more: false });
    if (path === '/conversations') return ok([conversation]);
    if (path === '/conversations/chat/messages' && method === 'POST') {
      sends.push(route.request().postDataJSON());
      if (rejectSend) return route.fulfill({ status: 409, json: { error: { code: 'VERSION_CONFLICT', message: '制作进展已更新，请查看最新消息后再发送；你的输入已保留' } } });
      return ok(conversation);
    }
    if (path === '/production/runs/run/kernel' && method === 'POST') {
      const body = route.request().postDataJSON();
      changes.push(body);
      run = {...run, model_provider: body.provider, error: {}, revision: run.revision+1, event_sequence: run.event_sequence+1};
      if (run.status !== 'failed') run.tasks[0].error = {};
      const message = conversation.messages[1];
      Object.assign(message.context.production, {
        revision:run.revision, event_sequence:run.event_sequence, model_provider:body.provider, pause_code:null,
      });
      if (run.status !== 'failed') message.error = null;
      return ok(run);
    }
    if (path.endsWith('/control') && method === 'POST') { controls.push(route.request().postDataJSON()); controlArrived?.(); if (controlGate) await controlGate; if (rejectControl) { rejectControl = false; return route.fulfill({ status: 503, json: { error: { code: 'PROVIDER_ERROR', message: '测试连接中断，原步骤未变' } } }); } return ok(path.startsWith('/production') ? run : conversation); }
    if (path === '/conversations/chat/runs/run/progress') {
      progressReads.push(method);
      return ok({status:run.status, text:'已用 3 积分', event_sequence:run.event_sequence});
    }
    if (path.startsWith('/conversations/chat')) return ok(conversation);
    if (path === '/production/runs/run') return ok(run);
    throw new Error(`Unexpected API ${method} ${path}`);
  });
  const load = async () => {
    await page.goto(url);
    // Completed runs are read from the transcript. Only the inspector mounts the full task.
    if (run.status === 'succeeded') await page.locator('.conversation-message-assistant').waitFor();
    else await page.locator('.production-task[data-status]').waitFor({ state: 'attached' });
  };
  scenario('needs_attention', 'failed');
  run.tasks = [];
  conversation.messages[1].content = '';
  await load();
  await page.getByText('这条记录没有保留具体原因，可查看任务步骤。').waitFor();
  await page.getByRole('button', {name:'任务未完成'}).click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  scenario('needs_attention', 'waiting_input');
  conversation.messages[1].context.production.questions = [
    { task_id: 'task', message: run.tasks[0].state.question },
  ];
  await load();
  assert.equal(await page.getByRole('textbox').count(), 1);
  assert.equal(await page.getByText('用量与资源设置', { exact: true }).isVisible(), false);
  assert.equal(await page.getByText(run.goal, { exact: true }).count(), 0);
  assert.ok((await page.locator('.production-task').boundingBox()).height < 60);
  await page.screenshot({ path: resolve(out, 'waiting-light.png'), fullPage: true });
  await page.locator('.production-brief-toggle').click();
  await page.getByRole('button', { name: '回复', exact: true }).click();
  assert.equal(await page.getByRole('textbox').count(), 1);
  assert.ok(await page.getByRole('textbox', { name: '对话消息' }).evaluate(el => document.activeElement === el));
  rejectSend = true;
  await page.getByRole('textbox', { name: '对话消息' }).fill('先慢一些');
  await page.getByRole('textbox', { name: '对话消息' }).press('Shift+Enter');
  assert.equal(sends.length, 0);
  assert.ok((await page.getByRole('textbox', { name: '对话消息' }).inputValue()).includes('\n'));
  await page.getByRole('textbox', { name: '对话消息' }).fill('悬疑一些');
  await page.waitForFunction(() => !document.querySelector('[aria-label="发送消息"]').disabled);
  await page.getByRole('textbox', { name: '对话消息' }).press('Enter');
  await page.getByText('制作进展已更新，请查看最新消息后再发送；你的输入已保留', { exact: false }).waitFor();
  assert.deepEqual(sends[0].production, { run_id: 'run', action: 'respond', expected_revision: 7 });
  assert.equal(await page.getByRole('textbox', { name: '对话消息' }).inputValue(), '悬疑一些');
  rejectSend = false;
  scenario('needs_attention', 'failed', { message: '讨论或澄清不能包含修改范围', retryable: true }); await load();
  await page.getByText('讨论或澄清不能包含修改范围', { exact: true }).waitFor();
  await page.locator('.production-brief').getByRole('button', { name: '重试', exact: true }).click();
  assert.equal(controls.at(-1).action, 'retry');
  assert.deepEqual(controls.at(-1).task_ids, ['task']);
  scenario('failed', 'failed', {
    code: 'TECHNICAL_VALIDATION_FAILED', retryable: false, recovery: 'recheck_media',
    message: '预设 4 秒，实测 4.46 秒。上次允许偏差 0.25 秒，现在可按 0.5 秒复查。',
  });
  const clip = conversation.messages[1];
  clip.content = '';
  clip.status = 'failed';
  clip.context.production.event_sequence = run.event_sequence;
  clip.progress = [{id:'task',status:'failed',tool:'media.generate',message:'生成一段转头回眸的视频',error:{code:'TECHNICAL_VALIDATION_FAILED',retryable:false}}];
  clip.error = '成果未通过技术验收，请查看检查记录。';
  run.tasks[0].goal = clip.progress[0].message;
  const beforeRecheck = controls.length;
  await load();
  await page.getByRole('button', { name: '查看验收详情', exact: true }).click();
  const recheck = page.getByRole('button', {name:'复查原视频',exact:true});
  await recheck.waitFor();
  await page.getByText(run.tasks[0].error.message, {exact:true}).waitFor();
  await page.getByText('只检查已保存的视频，不会重新生成或扣费。', {exact:true}).waitFor();
  assert.equal(await page.getByRole('button', {name:'重试',exact:true}).count(), 0);
  assert.equal(await page.getByRole('button', {name:'停止',exact:true}).count(), 0);
  assert.equal(controls.length, beforeRecheck);
  await page.screenshot({path:resolve(out, 'recheck-clip.png'), animations:'disabled'});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await recheck.scrollIntoViewIfNeeded();
  assert.ok((await recheck.boundingBox()).height >= 44);
  await page.screenshot({path:resolve(out, 'recheck-clip-mobile.png')});
  await recheck.evaluate(button => { button.click(); button.click(); });
  await page.waitForLoadState('networkidle');
  assert.equal(controls.length, beforeRecheck + 1);
  assert.equal(controls.at(-1).action, 'recheck_media');
  assert.deepEqual(controls.at(-1).task_ids, ['task']);
  assert.equal(controls.at(-1).expected_revision, 7);
  await page.setViewportSize({width:1440,height:1000});
  scenario('needs_attention', 'failed', { code: 'QUOTA_EXCEEDED', message: '当前个人积分不足，请补充积分后重试', retryable: true, detail: { reason: 'insufficient_personal_credits', required_units: 125, available_units: 100, shortfall_units: 25 } }); await load();
  const beforeRetry = controls.length;
  await page.locator('.production-brief-toggle').click();
  const actions = page.locator('.production-step-actions');
  await actions.getByRole('button', { name: '重试', exact: true }).waitFor();
  assert.equal(await actions.getByRole('button', { name: '调整：整理雨夜开场', exact: true }).count(), 1);
  assert.equal(await actions.getByRole('link', { name: '补充积分', exact: true }).getAttribute('href'), '/billing?section=memberships&project=fixture');
  assert.equal(controls.length, beforeRetry, 'opening a failed task must not submit anything');
  await actions.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(out, 'credit-retry-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok((await actions.getByRole('link', { name: '补充积分', exact: true }).boundingBox()).height >= 44);
  await actions.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(out, 'credit-retry-mobile.png'), fullPage: true });
  let releaseControl;
  controlGate = new Promise(resolve => { releaseControl = resolve; });
  const arrived = new Promise(resolve => { controlArrived = resolve; });
  await actions.getByRole('button', { name: '重试', exact: true }).evaluate(button => { button.click(); button.click(); });
  await arrived;
  assert.equal(controls.length, beforeRetry + 1, 'synchronous repeated clicks submit once');
  assert.equal(controls.at(-1).action, 'retry');
  assert.deepEqual(controls.at(-1).task_ids, ['task']);
  assert.equal(controls.at(-1).expected_revision, 7);
  releaseControl(); controlGate = undefined; controlArrived = undefined;
  await page.waitForFunction(() => document.querySelector('.production-task').getAttribute('aria-busy') === 'false');
  rejectControl = true;
  await actions.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('button', { name: '重试操作', exact: true }).waitFor();
  const failedRequest = controls.at(-1);
  await page.getByRole('button', { name: '重试操作', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.production-task').getAttribute('aria-busy') === 'false');
  assert.deepEqual(controls.at(-1), failedRequest, 'a connection-error retry must reuse the original idempotency key');
  scenario('needs_attention', 'failed', { message: '上游已完成，重新接收原结果', retryable: false, recovery: 'resume_receipt' }); await load();
  await page.locator('.production-brief').getByRole('button', { name: '重新接收结果', exact: true }).click();
  assert.equal(controls.at(-1).action, 'resume_receipt');
  assert.equal(await page.getByRole('button', { name: '重试', exact: true }).count(), 0);
  scenario('needs_attention','failed',{retryable:true,message:'生成超时'});
  run.tasks.push({...run.tasks[0],id:'task-2'}, {...run.tasks[0],id:'done',status:'succeeded'}, {...run.tasks[0],id:'receipt',error:{recovery:'resume_receipt'}});
  await load();
  await page.getByRole('button',{name:'重试失败的 2 项'}).click();
  assert.deepEqual(controls.at(-1).task_ids,['task','task-2']);
  scenario('canceled', 'failed', { message: '之前失败的步骤', retryable: true }); await load();
  assert.equal(await page.getByRole('button', { name: '重试', exact: true }).count(), 0);
  await page.locator('.production-brief-toggle').click();
  assert.equal(await page.getByRole('button', { name: '重试', exact: true }).count(), 0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  scenario('needs_attention', 'uncertain', { message: '未知提交结果', retryable: false }); await load();
  assert.equal(await page.getByRole('button', { name: '重试', exact: true }).count(), 0);
  for (const [kind, text] of [
    ['receipt','原结果已达到重新接收次数上限，请核对原任务。'],
    ['step','这一步已用完手动重试次数。'],
  ]) {
    scenario('failed', 'failed', {message:'请求未完成', retryable:false, retry_limit:kind});
    await load();
    await page.getByText(text, {exact:true}).waitFor();
    assert.equal(await page.getByRole('button', {name:/^(重试|重新接收结果)$/}).count(),0);
    await page.locator('.production-brief-toggle').click();
    await page.getByRole('dialog').getByText(text, {exact:true}).waitFor();
    assert.equal(await page.getByRole('dialog').getByRole('button', {name:/^(重试|重新接收结果)$/}).count(),0);
    await page.keyboard.press('Escape');
  }
  const beforeConfirmation = controls.length;
  scenario('paused', 'queued');
  const paused = conversation.messages[1];
  const unavailable = '文字模型的配置已变更或不可用。制作已暂停，请在模型设置里确认可用的文字模型，再继续。';
  run.engine = 'cloud_llm';
  run.model_provider = 'removed';
  run.error = {code:'MODEL_CONFIGURATION_REQUIRED',message:unavailable};
  run.tasks[0].error = run.error;
  Object.assign(paused.context.production, {
    event_sequence:1, engine:run.engine, model_provider:run.model_provider, pause_code:run.error.code,
  });
  paused.error = unavailable;
  paused.content = '';
  paused.progress = [{...run.tasks[0],message:run.tasks[0].goal,tool:'writer'}];
  await page.setViewportSize({width:320,height:660});
  await load();
  await page.locator('.production-brief-toggle').getByText('请确认文字模型').waitFor();
  await page.locator('.production-brief-action').filter({hasText:'选择模型'}).click();
  const settings = page.getByRole('dialog');
  const resume = settings.getByRole('button',{name:'继续',exact:true});
  const confirmModel = settings.getByRole('button',{name:'确认使用此模型',exact:true});
  await settings.locator('.production-model-settings').getByText(unavailable).waitFor();
  assert.ok(await resume.isDisabled());
  assert.ok(await confirmModel.isDisabled());
  await settings.locator('.production-model-settings .generation-model-trigger').click();
  await page.getByRole('option').getByText('text',{exact:true}).last().click();
  await page.screenshot({path:resolve(out,'confirm-model-320.png')});
  assert.ok(await confirmModel.evaluate(node => node.getBoundingClientRect().right <= window.innerWidth));
  await confirmModel.evaluate(node => { node.click(); node.click(); });
  await settings.getByText(/模型配置已更新/).waitFor();
  assert.equal(changes.length,1);
  assert.deepEqual(changes[0],{
    engine:'cloud_llm',expected_revision:7,provider:'text',request_key:changes[0].request_key,
  });
  assert.match(changes[0].request_key,/^[0-9a-f-]{36}$/);
  assert.equal(controls.length,beforeConfirmation);
  assert.ok(await resume.isEnabled());
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/production/runs/run/control')),
    resume.click(),
  ]);
  assert.equal(controls.length,beforeConfirmation+1);
  assert.equal(controls.at(-1).action,'resume');
  assert.equal(controls.at(-1).expected_revision,8);
  await page.keyboard.press('Escape');
  scenario('failed','failed',{
    code:'PROVIDER_ERROR',message:'文字服务暂不可用',model_service:true,retryable:true,
  });
  run.engine = 'cloud_llm';
  run.model_provider = 'removed';
  const interrupted = conversation.messages[1];
  interrupted.status = 'failed';
  interrupted.content = '';
  Object.assign(interrupted.context.production, {
    event_sequence:1, engine:run.engine, model_provider:run.model_provider,
  });
  interrupted.progress = [{...run.tasks[0],message:run.tasks[0].goal,tool:'writer'}];
  await load();
  const chooseAnother = page.locator('.production-brief-action').filter({hasText:'选择模型'});
  await chooseAnother.waitFor();
  await page.screenshot({path:resolve(out,'switch-failed-320.png')});
  await chooseAnother.click();
  await settings.getByText('重试前更换文字模型').waitFor();
  await settings.locator('.production-model-settings .generation-model-trigger').click();
  await page.getByRole('option').getByText('text',{exact:true}).last().click();
  await confirmModel.click();
  await settings.getByText(/已更新文字模型/).waitFor();
  assert.equal(changes.length,2);
  assert.equal(changes[1].provider,'text');
  assert.equal(controls.length,beforeConfirmation+1);
  assert.equal(await resume.count(),0);
  await page.screenshot({path:resolve(out,'model-ready-320.png')});
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/production/runs/run/control')),
    settings.getByRole('button',{name:'重试',exact:true}).click(),
  ]);
  assert.equal(controls.at(-1).action,'retry');
  assert.equal(controls.at(-1).expected_revision,8);
  assert.deepEqual(controls.at(-1).task_ids,['task']);
  await page.keyboard.press('Escape');
  const nextTry = new Date(Date.now()+317000).toISOString();
  scenario('running', 'queued', {
    code: 'PROVIDER_ERROR', retryable: true, model_retry: {at: nextTry, number: 2, limit: 6},
  });
  const reply = conversation.messages[1];
  reply.context.production.event_sequence = 1;
  reply.content = '';
  reply.progress = [{...run.tasks[0], message: run.tasks[0].goal, tool:'writer'}];
  await page.setViewportSize({ width: 320, height: 660 });
  await load();
  await page.locator('.production-brief-toggle').getByText('等待模型重试').waitFor();
  const notice = page.locator('.production-brief-note time');
  assert.equal(await notice.getAttribute('datetime'), nextTry);
  assert.match(await notice.innerText(), /自动重试（2\/6）/);
  assert.equal(await page.getByRole('button', {name:'重试',exact:true}).count(), 0);
  assert.ok(await notice.evaluate(node => node.getBoundingClientRect().right <= window.innerWidth));
  await page.screenshot({path: resolve(out, 'model-retry-320.png')});
  await page.locator('.production-brief-toggle').click();
  const detail = page.getByRole('dialog');
  await detail.getByRole('button', { name:/^查看步骤/ }).click();
  await detail.getByText('等待模型重试', {exact:true}).first().waitFor();
  assert.equal(await detail.locator('time').last().getAttribute('datetime'), nextTry);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 1000 });
  scenario('running', 'running'); await load();
  assert.equal(await page.locator('.production-brief-note time').count(),0);
  const beforeProgress = [sends.length, controls.length];
  const progress = page.getByRole('button', { name: '查看进度与积分', exact: true });
  const composer = page.locator('.conversation-compose textarea').last();
  await composer.fill('保留我的下一条草稿');
  await progress.click();
  await page.locator('.conversation-message-assistant .continuity-progress').getByText('已用 3 积分').waitFor();
  assert.equal(await composer.inputValue(), '保留我的下一条草稿');
  assert.deepEqual(progressReads, ['GET']);
  assert.deepEqual([sends.length, controls.length], beforeProgress);
  await progress.click();
  await composer.fill('');
  await page.getByRole('button', { name: '停止后续步骤', exact: true }).click();
  assert.equal(controls.at(-1).action, 'cancel');
  assert.equal(controls.at(-1).origin, 'composer_stop');
  await page.evaluate(() => document.documentElement.className = 'dark');
  await page.screenshot({ path: resolve(out, 'running-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: resolve(out, 'mobile-dark.png'), fullPage: true });
  scenario('succeeded', 'succeeded'); await load();
  assert.equal(await page.getByRole('button', { name: '执行记录', exact: true }).count(), 0);
  await page.getByRole('button', { name: '消息操作' }).click();
  await page.getByRole('menuitem', { name: '任务详情' }).click();
  await page.getByRole('dialog', { name: '任务详情' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.production-brief').count(),0);
  assert.equal(await page.getByRole('button', { name: '停止后续步骤', exact: true }).count(), 0);
  // A previously delivered portrait must not be mistaken for a failed generation.
  const failure = {code: 'PROVIDER_ERROR', message: '模型请求失败（HTTP 400）', retryable: false};
  scenario('failed', 'failed', failure);
  run.error = failure;
  run.tasks[0].role = 'coordinator';
  run.tasks.push({id:'child', parent_id:'task', status:'succeeded', role:'worker', key:'child',
    goal:'生成图片', state:{}, result:{}});
  const answer = conversation.messages[1];
  conversation.messages[0].content = '帮我生成一张武侠人像';
  Object.assign(answer, {content:'', status:'failed', progress:[
    {id:'task', role:'coordinator', tool:'coordinator', status:'failed', error:failure},
    {id:'child', parent_id:'task', role:'worker', tool:'media.generate', status:'succeeded', job_id:'portrait'},
  ]});
  answer.context.production.event_sequence = 1;
  answer.context.outputs = [{type:'image', id:'result', job_id:'portrait', blob_hash:'portrait-file', width:480, height:640}];
  const beforeDetails = [sends.length, controls.length];
  for (const width of [1366, 360]) {
    await page.setViewportSize({width, height: 880});
    await load();
    const status = page.getByRole('button', {name:'图片已生成 · 后续处理未完成', exact:true});
    await status.waitFor({timeout:10000});
    assert.equal(await page.getByText(/HTTP 400/).count(), 0);
    assert.equal(await page.locator('.production-brief-action').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({path: resolve(out, 'retained-image-' + width + '.png')});
    await status.click();
    const inspector = page.getByRole('dialog');
    await inspector.getByText(/已结算\s*1\s*积分/).waitFor({timeout:8000});
    await inspector.getByText(/HTTP 400/).first().waitFor({timeout:8000});
    await page.keyboard.press('Escape');
    await status.waitFor();
  }
  assert.deepEqual([sends.length, controls.length], beforeDetails);
  assert.deepEqual(errors, []);
  console.log('PASS compact task UI, single composer reply, version-bound request, preserved draft on conflict, original-step credit retry and membership link, synchronous double-click guard, receipt-only recovery, canceled/uncertain no resend, stop, light/dark/mobile.');
} finally { await close(); }
