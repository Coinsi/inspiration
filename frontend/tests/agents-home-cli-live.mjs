// Use an isolated running instance. The test downloads the same CLI a visitor receives.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const { APP_URL, PLAYWRIGHT_MODULE, TEST_EMAIL, TEST_PASSWORD } = process.env;
assert.ok(APP_URL && PLAYWRIGHT_MODULE && TEST_EMAIL && TEST_PASSWORD);
const base = new URL(APP_URL).origin;
const { chromium } = await import(pathToFileURL(PLAYWRIGHT_MODULE).href);
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({
  viewport: { width: 1280, height: 850 },
  reducedMotion: "no-preference",
  permissions: ["clipboard-read", "clipboard-write"],
});
const page = await context.newPage();
const cliDir = await mkdtemp(path.join(tmpdir(), "inspiration-agent-cli-"));
const script = path.join(cliDir, "inspiration.py");
const argsFile = path.join(cliDir, "changes.json");
const execute = promisify(execFile);
const cli = async (args, env = {}) => {
  const result = await execute(
    process.env.PYTHON || (process.platform === "win32" ? "python" : "python3"),
    [script, ...args],
    {
      cwd: cliDir,
      env: { ...process.env, INSPIRATION_MCP_URL: "", INSPIRATION_MCP_TOKEN: "", ...env },
      timeout: 35000,
      windowsHide: true,
      encoding: "utf8",
    },
  );
  return result.stdout;
};
const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
const nav = page.getByRole("navigation", { name: "For Agents 导航" });
let projectId, headers;
try {
  await page.goto(base + "/for-agents");
  const stage = page.getByRole("region", { name: "创作场景" });
  await stage.getByRole("heading", { name: /检查分镜穿帮/ }).waitFor();
  // Watch one genuine timed advance, then take over manually.
  await stage.getByRole("heading", { name: /寻找素材片段/ }).waitFor({ timeout: 12000 });
  await stage.getByRole("button", { name: "打磨角色设定" }).click();
  await stage.getByRole("tab", { name: "Codex", exact: true }).click();
  await stage.getByRole("heading", { name: /Codex.*打磨角色设定/ }).waitFor();
  const start = stage.getByRole("link", { name: "用 Codex 开始创作" });
  assert.equal(
    await start.getAttribute("href"),
    "/projects?method=character-brief&via=external&client=codex",
  );
  await start.click();
  await page.waitForURL("**/login?next=*");
  assert.ok(new URL(page.url()).searchParams.get("next").includes("client=codex"));
  await page.goBack();
  await nav.getByRole("link", { name: "MCP 接入" }).click();
  assert.equal(
    await page.getByRole("tab", { name: "Codex", exact: true }).getAttribute("aria-selected"),
    "true",
  );
  await nav.getByRole("link", { name: "CLI 命令行" }).click();
  await page.getByRole("heading", { name: /在终端里\s*打开创作项目/ }).waitFor();
  for (const [system, expected] of [
    ["Windows", "Invoke-WebRequest"],
    ["macOS / Linux", "curl -fsSL"],
  ]) {
    await page.getByRole("button", { name: system, exact: true }).click();
    await page.getByRole("button", { name: "复制快速开始命令" }).click();
    const text = await clipboard();
    assert.ok(
      text.includes(expected) &&
        text.includes(base + "/cli/inspiration.py") &&
        text.includes(" methods"),
    );
  }
  await page.getByRole("button", { name: "查找素材", exact: true }).click();
  await page.getByRole("button", { name: "复制项目命令" }).click();
  assert.ok((await clipboard()).endsWith('search "雨夜街景" --mode annotated'));
  await page.getByRole("button", { name: "复制 CLI 启动提示词" }).click();
  assert.ok((await clipboard()).includes(base + "/cli/inspiration.py"));
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("link", { name: "下载 CLI 脚本" }).click();
  await (await downloadEvent).saveAs(script);
  assert.ok((await cli(["--help"])).includes("overview"));
  const catalog = JSON.parse(await cli(["--site", base, "--json", "methods"]));
  assert.ok(catalog.some((item) => item.id === "shot-continuity"));
  assert.equal(
    JSON.parse(await cli(["--site", base, "methods", "character-brief"])).id,
    "character-brief",
  );
  await page.getByLabel("选择助手", { exact: true }).selectOption("chatgpt");
  await page.getByRole("link", { name: "打开 ChatGPT 接入指南" }).click();
  await page.getByRole("heading", { name: "连接 ChatGPT" }).waitFor();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await nav.getByRole("link", { name: "创作灵感" }).click();
  assert.equal(await stage.getByRole("button", { name: "暂停场景轮播" }).count(), 0);
  await stage.getByRole("heading", { name: /ChatGPT.*检查分镜穿帮/ }).waitFor();
  await stage.getByRole("button", { name: "寻找素材片段" }).click();
  assert.equal(await stage.locator("h1 strong").evaluate((el) => el.getAnimations().length), 0);
  await nav.getByRole("link", { name: "CLI 命令行" }).click();
  await page.getByRole("button", { name: "macOS / Linux", exact: true }).click();
  await page.getByRole("button", { name: "查找素材", exact: true }).click();
  await page.getByRole("link", { name: "获取项目连接信息" }).click();
  await page.waitForURL("**/login?next=*");
  await page.getByText("登录后选择项目，获取 CLI 所需的服务器地址和项目令牌。").waitFor();
  await page.goBack();
  assert.equal(
    await page
      .getByRole("button", { name: "macOS / Linux", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(
    await page.getByRole("button", { name: "查找素材", exact: true }).getAttribute("aria-pressed"),
    "true",
  );
  await page.getByRole("link", { name: "获取项目连接信息" }).click();
  await page.waitForURL("**/login?next=*");
  assert.ok(new URL(page.url()).searchParams.get("next").includes("client=cli"));
  await page.locator("#login-email").fill(TEST_EMAIL);
  await page.locator("#login-password").fill(TEST_PASSWORD);
  await page.locator("form button[type=submit]").click();
  await page.getByRole("heading", { name: "选择 CLI 要连接的项目" }).waitFor();
  headers = {
    Authorization:
      "Bearer " + (await page.evaluate(() => localStorage.getItem("inspiration_token"))),
  };
  const name = "CLI 验收 " + randomUUID().slice(0, 8);
  const created = await context.request.post(base + "/api/v1/projects/with-cover", {
    headers,
    multipart: { name, request_key: randomUUID() },
  });
  assert.ok(created.ok());
  projectId = (await created.json()).id;
  await page.reload();
  await page.getByRole("main").getByRole("link", { name, exact: true }).click();
  assert.equal(await page.getByLabel("使用的助手").inputValue(), "cli");
  const endpoint = await page.getByLabel("服务器地址").inputValue();
  const sampleCommand = await page
    .locator("details.settings-config[open]")
    .filter({ hasText: "Inspiration CLI 配置示例" })
    .locator("pre")
    .innerText();
  assert.ok(sampleCommand.startsWith("python3 ") && sampleCommand.includes(endpoint));
  await page.getByRole("button", { name: "生成项目令牌", exact: true }).click();
  const token = await page.getByLabel("本次生成的项目令牌").inputValue();
  const env = { INSPIRATION_MCP_URL: endpoint, INSPIRATION_MCP_TOKEN: token };
  assert.equal(JSON.parse(await cli(["check"], env)).project_id, projectId);
  assert.ok(JSON.parse(await cli(["overview"], env)));
  assert.ok(JSON.parse(await cli(["search", "雨夜", "--mode", "annotated"], env)));
  assert.ok((await cli(["tools"], env)).includes("object.propose_edit"));
  const projectApi = base + "/api/v1/projects/" + projectId;
  const sample = await context.request.post(
    projectApi + "/creative-methods/shot-continuity/example",
    { headers, data: {} },
  );
  assert.ok(sample.ok());
  const [shot] = (await sample.json()).shot_ids;
  await writeFile(
    argsFile,
    JSON.stringify({
      target_type: "shot",
      target_id: shot,
      summary: "CLI 验收",
      ops: [{ op: "set_field", field: "title", value: "雨巷特写" }],
    }),
  );
  const args = [
    "call",
    "object.propose_edit",
    "--args-file",
    argsFile,
    "--request-key",
    randomUUID(),
  ];
  const first = JSON.parse(await cli(args, env));
  const repeated = JSON.parse(await cli(args, env));
  assert.equal(first.run.id, repeated.run.id);
  assert.equal(first.review_path, "/projects/" + projectId + "/agent?run=" + first.run.id);
  const decision = await context.request.post(
    projectApi + "/agent/runs/" + first.run.id + "/steps/" + first.run.steps[0].id + "/decision",
    { headers, data: { action: "approve" } },
  );
  assert.ok(decision.ok());
  assert.equal(JSON.parse(await cli(["run", first.run.id], env)).status, "succeeded");
  assert.ok((await context.request.delete(projectApi + "/agent/connection", { headers })).ok());
  await assert.rejects(
    cli(["check"], env),
    (error) => error.code !== 0 && error.stderr.includes("401"),
  );
  console.log(
    "Home agent and scene selection, motion preferences, three routes, clipboard, downloaded CLI, project credentials, search, review and revocation passed.",
  );
} finally {
  try {
    if (projectId && headers)
      assert.ok(
        (await context.request.delete(base + "/api/v1/projects/" + projectId, { headers })).ok(),
      );
  } finally {
    await browser.close();
    await rm(script, { force: true });
    await rm(argsFile, { force: true });
    await rmdir(cliDir);
  }
}
