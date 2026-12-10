// Run against an isolated instance. The ChatGPT callback stays inside this browser test.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const { APP_URL, PLAYWRIGHT_MODULE, TEST_EMAIL, TEST_PASSWORD, GUIDE_SCREENSHOTS } = process.env;
assert.ok(
  APP_URL && PLAYWRIGHT_MODULE && TEST_EMAIL && TEST_PASSWORD,
  "Set the isolated instance, test account and Playwright path",
);
const base = new URL(APP_URL).origin;
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  permissions: ["clipboard-read", "clipboard-write"],
  reducedMotion: "reduce",
});
const page = await context.newPage();
page.setDefaultTimeout(12000);
const gui = page.getByRole("region", { name: "MCP 接入指南" });
let projectId, userHeaders;
try {
  await page.goto(base + "/for-agents");
  await page
    .getByRole("navigation", { name: "For Agents 导航" })
    .getByRole("link", { name: "MCP 接入" })
    .click();
  await page.getByRole("heading", { name: "把创作项目接入你的 Agent", level: 1 }).waitFor();
  const tabs = [
    ["Qoder", "qoder"],
    ["ChatGPT", "chatgpt"],
    ["Claude Code", "claude"],
    ["WorkBuddy", "workbuddy"],
    ["Codex", "codex"],
  ];
  for (const [name, id] of tabs) {
    await gui.getByRole("tab", { name, exact: true }).click();
    assert.equal(
      await gui.getByRole("tab", { name, exact: true }).getAttribute("aria-selected"),
      "true",
    );
    const picker = gui.getByRole("link", { name: "选择项目并连接" });
    assert.equal(await picker.getAttribute("href"), "/projects?launch=connections&client=" + id);
    await gui.getByRole("button", { name: "复制启动提示词" }).click();
    const startup = (await page.evaluate(() => navigator.clipboard.readText())).replace(
      /\r\n/g,
      "\n",
    );
    assert.ok(
      startup.includes(name) &&
        startup.includes(base + (await picker.getAttribute("href"))) &&
        startup.includes("check_connection"),
    );
    assert.ok(!startup.includes("insp_mcp_"));
    const expand = gui.getByRole("button", { name: "查看完整提示词" });
    const promptBody = page.locator(`[id="${await expand.getAttribute("aria-controls")}"]`);
    assert.equal(await promptBody.innerText(), startup.split("\n\n")[0]);
    await expand.click();
    assert.equal(await promptBody.innerText(), startup);
    await gui.getByRole("button", { name: "收起提示词" }).click();
  }
  await gui.getByRole("tab", { name: "Codex", exact: true }).press("Home");
  assert.equal(
    await gui.getByRole("tab", { name: "Qoder", exact: true }).getAttribute("aria-selected"),
    "true",
  );
  await gui.getByRole("tab", { name: "Qoder", exact: true }).press("ArrowRight");
  await page.reload();
  await gui.getByRole("heading", { name: "连接 ChatGPT" }).waitFor();
  for (const [id, end] of [
    ["trailer", "待补素材清单"],
    ["continuity", "实际改动"],
    ["footage", "需要我回看"],
  ]) {
    await gui.getByLabel("选择创作示例").selectOption(id);
    await gui.getByRole("button", { name: "复制创作示例" }).click();
    assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(end));
    await gui.getByRole("button", { name: "展开完整示例" }).click();
    await gui.getByText(new RegExp(end)).waitFor();
    await gui.getByRole("button", { name: "收起示例" }).click();
  }
  await page.evaluate(() =>
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async () => {
        throw new DOMException("Denied", "NotAllowedError");
      },
    }),
  );
  await gui.getByRole("button", { name: "复制启动提示词" }).click();
  assert.ok(
    (await gui.getByRole("textbox", { name: "请选择并手动复制" }).inputValue()).includes(
      "check_connection",
    ),
  );
  await page.reload();
  await gui.getByLabel("选择创作示例").selectOption("trailer");
  await gui.getByRole("tab", { name: "Qoder", exact: true }).click();
  await page.mouse.move(1, 1);
  await page.evaluate(() => window.scrollTo(0, 0));
  if (GUIDE_SCREENSHOTS)
    await page.screenshot({ path: GUIDE_SCREENSHOTS + "/connect-desktop.png" });
  for (const width of [1024, 768, 721, 320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `Page overflows at ${width}px`,
    );
  }
  if (GUIDE_SCREENSHOTS) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: GUIDE_SCREENSHOTS + "/connect-mobile.png", fullPage: true });
    await page.getByRole("button", { name: "切换浅色" }).click();
    await page.waitForFunction(() => document.documentElement.classList.contains("light"));
    await page.screenshot({
      path: GUIDE_SCREENSHOTS + "/connect-mobile-light.png",
      fullPage: true,
    });
  }
  await gui.getByRole("tab", { name: "ChatGPT", exact: true }).click();
  await gui.getByRole("link", { name: "选择项目并连接" }).click();
  await page.waitForURL("**/login?next=*");
  assert.ok(new URL(page.url()).searchParams.get("next").includes("client=chatgpt"));
  await page.locator("#login-email").fill(TEST_EMAIL);
  await page.locator("#login-password").fill(TEST_PASSWORD);
  await page.locator("form button[type=submit]").click();
  await page.getByRole("heading", { name: "选择要连接外部助手的项目" }).waitFor();
  userHeaders = {
    Authorization:
      "Bearer " + (await page.evaluate(() => localStorage.getItem("inspiration_token"))),
  };
  const name = "MCP 接入验收 " + randomUUID().slice(0, 8);
  const created = await context.request.post(base + "/api/v1/projects/with-cover", {
    headers: userHeaders,
    multipart: { name, request_key: randomUUID() },
  });
  assert.ok(created.ok());
  projectId = (await created.json()).id;
  await page.reload();
  await page.getByRole("main").getByText(name, { exact: true }).click();
  await page.getByRole("heading", { name: "ChatGPT 项目授权" }).waitFor();
  assert.equal(await page.getByLabel("使用的助手").inputValue(), "chatgpt");
  const resource = await page.getByLabel("服务器地址").inputValue();
  assert.equal(resource, base + "/api/v1/projects/" + projectId + "/mcp");

  // Use the same published client metadata as ChatGPT, but intercept the callback locally.
  const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
  await page.route(callback + "**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "Callback received" }),
  );
  const discovery = await context.request.get(base + "/.well-known/oauth-authorization-server");
  const meta = await discovery.json();
  assert.equal(meta.issuer, base);
  const verifier = randomBytes(40).toString("base64url");
  const auth = new URLSearchParams({
    client_id: "https://chatgpt.com/oauth/client.json",
    redirect_uri: callback,
    resource,
    response_type: "code",
    scope: "project:creative",
    state: randomUUID(),
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  await page.goto(meta.authorization_endpoint + "?" + auth);
  await page.getByRole("heading", { name: "允许 ChatGPT 连接这个项目？" }).waitFor();
  await page.getByText(name, { exact: true }).waitFor();
  await page.getByRole("button", { name: "允许连接" }).click();
  await page.waitForURL(callback + "?**");
  const received = new URL(page.url()).searchParams;
  assert.equal(received.get("state"), auth.get("state"));
  const exchange = await context.request.post(meta.token_endpoint, {
    form: {
      grant_type: "authorization_code",
      client_id: auth.get("client_id"),
      redirect_uri: callback,
      resource,
      code: received.get("code"),
      code_verifier: verifier,
    },
  });
  assert.equal(exchange.status(), 200);
  const authHeaders = {
    Authorization: "Bearer " + (await exchange.json()).access_token,
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-11-25",
  };
  const call = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "check_connection", arguments: {} },
  };
  const result = await context.request.post(resource, { headers: authHeaders, data: call });
  assert.equal(result.status(), 200);
  assert.ok((await result.text()).includes(projectId));
  await page.goto(base + "/projects/" + projectId + "/settings?section=connections&client=chatgpt");
  await page.getByText("ChatGPT 已获当前项目授权。").waitFor();
  await page.getByRole("button", { name: "撤销 ChatGPT 授权" }).click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: "撤销授权", exact: true })
    .click();
  await page.getByText("ChatGPT 授权已撤销。").waitFor();
  assert.equal(
    (await context.request.post(resource, { headers: authHeaders, data: call })).status(),
    401,
  );
  await page.goto(base + "/for-agents/connect?client=workbuddy");
  await gui.getByLabel("选择创作示例").selectOption("continuity");
  await gui.getByRole("link", { name: "生成我的项目任务说明" }).click();
  await page.getByRole("main").getByRole("link", { name, exact: true }).click();
  await page.getByRole("link", { name: "连接外部助手", exact: true }).click();
  const picker = page.getByLabel("使用的助手");
  assert.equal(await picker.inputValue(), "workbuddy");
  for (const [id, type] of [
    ["workbuddy", "streamableHttp"],
    ["claude", "http"],
    ["qoder", "streamable-http"],
  ]) {
    await picker.selectOption(id);
    const config = JSON.parse(
      await page.locator("details.settings-config[open] pre").first().innerText(),
    ).mcpServers.inspiration;
    assert.equal(config.type, type);
    assert.equal(config.url, resource);
    assert.ok(config.headers.Authorization.startsWith("Bearer "));
  }
  await picker.selectOption("codex");
  assert.ok(
    (await page.locator("details.settings-config[open] pre").first().innerText()).includes(
      "bearer_token_env_var",
    ),
  );
  console.log(
    "Five client guides, clipboard and manual copying, three starters, responsive layout, project configuration, CIMD OAuth consent, MCP read and revocation passed.",
  );
} finally {
  try {
    if (projectId && userHeaders)
      assert.ok(
        (
          await context.request.delete(base + "/api/v1/projects/" + projectId, {
            headers: userHeaders,
          })
        ).ok(),
      );
  } finally {
    await browser.close();
  }
}
