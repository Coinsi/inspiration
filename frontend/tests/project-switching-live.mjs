// Opt-in against backend/tests/admin_console_server.py and a local production build.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { base, launch, out, projectFixture } from "./helpers/local-project-session.mjs";

const browser = await launch();
let last;
try {
  const { request, headers, projects, original, errors, shot, session } = await projectFixture(browser);
  const url = base + "/api/v1/projects";
  async function ensureProject(name, code) {
    const found = projects.find(p => p.code === code);
    if (found) return found;
    const response = await request.post(url, { headers, data: { name, code } });
    assert(response.ok(), "Test project creation failed: " + response.status());
    return response.json();
  }
  const next = await ensureProject("远山回响", "STUDIO-A");
  const third = await ensureProject("城市短片", "STUDIO-B");
  const workbench = p => "/projects/" + p.id + "/workbench";
  const menu = page => page.getByRole("menu").last();
  const trigger = page => page.getByRole("button", { name: /^(项目菜单|Project menu) · (暮色来信|远山回响|城市短片)/ });
  const item = (page, name) => menu(page).getByRole("menuitem", { name });
  async function open(page) {
    await trigger(page).click();
    await menu(page).waitFor();
    const bounds = await menu(page).boundingBox();
    const { width, height } = page.viewportSize();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width &&
      bounds.y >= 0 && bounds.y + bounds.height <= height, JSON.stringify(bounds));
    assert.equal(await menu(page).evaluate(el => el.scrollWidth - el.clientWidth), 0);
  }
  const page = last = await session();
  // Always exercise the small-list layout, even when rerunning in the same schema.
  const small = new Set([original.id, next.id, third.id]);
  await page.route(url, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: (await response.json()).filter(p => small.has(p.id)) });
  });
  const documents = [], history = [];
  let lists = 0;
  page.on("request", req => {
    if (req.url() === url) ++lists;
    if (req.isNavigationRequest()) documents.push(new URL(req.url()).pathname);
  });
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) history.push(new URL(frame.url()).pathname);
  });
  await page.goto(base + workbench(original) + "?view=chat&ordinal=3");
  const draft = page.getByLabel("对话消息", { exact: true });
  await draft.fill("给暮色来信的未发送草稿");
  const initial = lists;
  await open(page);
  assert.equal(await menu(page).locator("input").count(), 0);
  assert.equal(await menu(page).getByRole("menuitem").first().getAttribute("aria-current"), "page");
  assert.equal(await item(page, /暮色来信/).getAttribute("aria-disabled"), "true");
  await shot(page, "project-switcher");
  await item(page, /远山回响/).click();
  await page.waitForURL(u => u.pathname === workbench(next) && !u.searchParams.has("ordinal"));
  await draft.waitFor();
  assert.equal(await draft.inputValue(), "");
  await draft.fill("另一份草稿");
  await open(page);
  await item(page, /暮色来信/).click();
  await page.waitForURL(u => u.pathname === workbench(original));
  await draft.waitFor();
  assert.equal(await draft.inputValue(), "给暮色来信的未发送草稿");
  assert.deepEqual(documents, [workbench(original)]);
  assert(!history.includes("/projects"));
  assert.equal(lists, initial);
  // A full navigation on editing screens must honor the existing unsaved-change guard.
  await open(page);
  await item(page, "更多项目设置").click();
  await page.waitForURL(u => u.searchParams.get("section") === "quota");
  const quota = page.locator("#project-quota");
  await quota.fill("1234");
  await page.getByText("有未保存修改", { exact: true }).waitFor();
  await open(page);
  let guarded = false;
  page.once("dialog", async dialog => {
    guarded = dialog.type() === "beforeunload";
    await dialog.dismiss();
  });
  await item(page, /城市短片/).click({ noWaitAfter: true });
  await menu(page).waitFor({ state: "hidden" });
  assert.equal(guarded, true);
  assert.equal(await quota.inputValue(), "1234");
  await open(page);
  page.once("dialog", dialog => dialog.accept());
  await item(page, /城市短片/).click();
  await page.waitForURL(u => u.pathname === workbench(third));
  assert(!history.includes("/projects"));
  await page.context().close();

  await ensureProject("远山回响", "STUDIO-C");
  for (const [index, label] of [
    "海边的风", "木棉花开", "澄江纪事", "零点钟声", "白日星河", "长街旧事",
    "山海之间 · 一段沿着海岸线向北旅行的纪录片拍摄计划",
  ].entries()) await ensureProject(label, "SCENE-" + index);
  const many = last = await session();
  await many.goto(base + workbench(original));
  await open(many);
  await shot(many, "project-list");
  const box = menu(many).getByLabel("搜索项目", { exact: true });
  await box.fill("远山回响");
  assert.equal(await item(many, /远山回响/).count(), 2);
  await item(many, /STUDIO-A/).waitFor();
  await item(many, /STUDIO-C/).waitFor();
  await shot(many, "project-search");
  await box.fill("无匹配");
  await menu(many).getByText("没有匹配的项目").waitFor();
  await box.press("Escape");
  await box.waitFor();
  assert.equal(await box.inputValue(), "");
  await box.fill("studio-a");
  assert.equal(await item(many, /远山回响/).count(), 1);
  await box.press("ArrowDown");
  await many.keyboard.press("Enter");
  await many.waitForURL(u => u.pathname === workbench(next));
  await open(many);
  assert.equal(await box.inputValue(), "");
  await box.focus();
  await box.press("Escape");
  await menu(many).waitFor({ state: "hidden" });
  await many.context().close();

  const phone = last = await session(390, "en", "dark");
  await phone.goto(base + workbench(original));
  await open(phone);
  await shot(phone, "switch-mobile");
  await menu(phone).getByLabel("Search projects", { exact: true }).fill("STUDIO-B");
  await item(phone, /城市短片/).tap();
  await phone.waitForURL(u => u.pathname === workbench(third));
  await trigger(phone).filter({ hasText: third.name }).waitFor();
  await phone.context().close();
  const compact = last = await session(320);
  await compact.goto(base + workbench(original));
  await trigger(compact).waitFor();
  assert((await trigger(compact).boundingBox()).width >= 60);
  await open(compact);
  await item(compact, "任务中心").tap();
  await compact.waitForURL(u => u.pathname === "/projects/" + original.id + "/tasks" &&
    u.searchParams.get("return")?.startsWith(workbench(original)));
  await compact.setViewportSize({ width: 390, height: 844 });
  await compact.locator(".workspace-header").getByRole("link", { name: "任务中心" }).waitFor();
  assert.deepEqual(errors, []);
  console.log("Project menu: direct navigation, draft isolation, list reuse, duplicate names, keyboard, touch and mobile passed");
} catch (error) {
  if (last && !last.isClosed()) {
    await last.screenshot({ path: resolve(out, "switch-failure.png") });
    console.error(last.url());
  }
  throw error;
} finally {
  await browser.close();
}
