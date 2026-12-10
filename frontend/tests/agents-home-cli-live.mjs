// Use an isolated running instance. The test downloads the same CLI a visitor receives.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { gunzipSync } from "node:zlib";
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
const hostOS = { win32: "Windows", linux: "Linux", darwin: "macOS" }[process.platform];
const hostArch = process.arch === "arm64" ? "arm64" : "amd64";
const binary = path.join(cliDir, process.platform === "win32" ? "inspiration.exe" : "inspiration");
const argsFile = path.join(cliDir, "changes.json");
const execute = promisify(execFile);
// The downloaded executable must work with no language runtime or tools on PATH.
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(path$|inspiration_|TEST_EMAIL$|TEST_PASSWORD$)/i.test(key),
    ),
  ),
  PATH: cliDir,
  INSPIRATION_CONFIG_DIR: path.join(cliDir, "config"),
};
const opts = { cwd: cliDir, env, windowsHide: true, encoding: "utf8", timeout: 35000 };
const cli = async (args) => (await execute(binary, args, opts)).stdout;
const logins = new Set();
async function startLogin(project) {
  const args = [
    "--site",
    base,
    "login",
    "--no-browser",
    ...(project ? ["--project", project] : []),
  ];
  const child = spawn(binary, args, {
    ...opts,
    timeout: 115000,
    stdio: ["ignore", "ignore", "pipe"],
  });
  logins.add(child);
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      logins.delete(child);
      resolve(code);
    });
  });
  const lines = createInterface({ input: child.stderr });
  for await (const line of lines) {
    if (line.startsWith(base + "/projects")) return { url: line, exited };
  }
  throw Error("CLI did not provide a browser authorization URL");
}
async function navigationGeometry() {
  for (const width of [320, 390, 768, 1440, 2336]) {
    await page.setViewportSize({ width, height: 850 });
    let baseline;
    for (const label of ["创作灵感", "MCP 接入", "CLI 命令行", "创作灵感"]) {
      await nav.getByRole("link", { name: label }).click();
      await page.waitForFunction(
        (current) =>
          document
            .querySelector(".method-section-nav [aria-current=page]")
            ?.textContent.includes(current),
        label,
      );
      const rects = await nav.evaluate((el) =>
        [el, ...el.children].map((node) => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return [x, y, width, height];
        }),
      );
      const [x, , w] = rects[0];
      assert.ok(Math.abs(x + w / 2 - width / 2) <= 1, JSON.stringify({ label, width, rects }));
      if (baseline)
        assert.deepEqual(rects, baseline, "navigation moved on " + label + " at width " + width);
      baseline = rects;
    }
  }
  await page.setViewportSize({ width: 1280, height: 850 });
}
function verifyBinary(bytes, system, arch) {
  if (system === "Windows") {
    assert.equal(bytes.toString("ascii", 0, 2), "MZ");
    const pe = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt32LE(pe), 0x4550);
    assert.equal(bytes.readUInt16LE(pe + 4), arch === "amd64" ? 0x8664 : 0xaa64);
    return;
  }
  const tar = gunzipSync(bytes);
  assert.equal(tar.toString("ascii", 0, 100).replace(/\0.*$/s, ""), "inspiration");
  assert.ok(parseInt(tar.toString("ascii", 100, 108), 8) & 0o100);
  const exe = tar.subarray(512);
  if (system === "macOS") {
    assert.equal(exe.readUInt32LE(0), 0xfeedfacf);
    assert.equal(exe.readUInt32LE(4), arch === "amd64" ? 0x01000007 : 0x0100000c);
  } else {
    assert.equal(exe.toString("hex", 0, 4), "7f454c46");
    assert.equal(exe.readUInt16LE(18), arch === "amd64" ? 62 : 183);
  }
}
const clipboard = () =>
  page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n"));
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
  await navigationGeometry();
  await nav.getByRole("link", { name: "CLI 命令行" }).click();
  const manifest = await (await context.request.get(base + "/cli/downloads/sha256sums.txt")).text();
  for (const system of ["Windows", "macOS", "Linux"]) {
    await page.getByRole("button", { name: system, exact: true }).click();
    for (const arch of ["amd64", "arm64"]) {
      await page.getByLabel("处理器架构").selectOption(arch);
      const link = page.getByRole("link", { name: "下载 " + system + " 版" });
      const href = await link.getAttribute("href");
      const bytes = await (await context.request.get(base + href)).body();
      const hash = createHash("sha256").update(bytes).digest("hex");
      assert.ok(
        manifest.includes(hash + "  " + href.replace("/cli/downloads/", "")),
        "download hash mismatch: " + href,
      );
      verifyBinary(bytes, system, arch);
      await page.getByRole("button", { name: "复制快速开始命令" }).click();
      const text = await clipboard();
      assert.ok(
        text.includes(
          system === "Windows"
            ? ".\\inspiration.exe methods"
            : "tar -xzf inspiration-" +
                system.toLowerCase() +
                "-" +
                arch +
                ".tgz\n./inspiration methods",
        ),
        JSON.stringify({ system, arch, text }),
      );
    }
  }
  await page.getByRole("button", { name: hostOS, exact: true }).click();
  await page.getByLabel("处理器架构").selectOption(hostArch);
  await page.getByRole("button", { name: "查找素材", exact: true }).click();
  await page.getByRole("button", { name: "复制项目命令" }).click();
  assert.ok((await clipboard()).endsWith('search "雨夜街景" --mode annotated'));
  await page.getByRole("button", { name: "复制登录命令" }).click();
  assert.ok((await clipboard()).includes(base) && (await clipboard()).endsWith(" login"));
  await page.getByRole("button", { name: "复制 CLI 启动提示词" }).click();
  const link = page.getByRole("link", { name: "下载 " + hostOS + " 版" });
  assert.ok((await clipboard()).includes(base + (await link.getAttribute("href"))));
  const downloadEvent = page.waitForEvent("download");
  await link.click();
  const download = await downloadEvent;
  const local = path.join(cliDir, download.suggestedFilename());
  await download.saveAs(local);
  if (process.platform !== "win32") await execute("tar", ["-xzf", local], { cwd: cliDir });
  assert.ok((await cli(["--help"])).includes("overview"));
  assert.match(await cli(["--version"]), /Inspiration CLI \d+\.\d+\.\d+/);
  assert.ok((await cli(["methods"])).includes("镜头连续性检查"));
  const catalogue = JSON.parse(await cli(["--site", base, "methods", "--json"]));
  assert.deepEqual(JSON.parse(await cli(["methods", "--json"])), catalogue);
  assert.equal(JSON.parse(await cli(["methods", "character-brief"])).id, "character-brief");
  await assert.rejects(cli(["check"]), (error) => error.stderr.includes("login"));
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
  const firstLogin = await startLogin();
  await page.goto(firstLogin.url);
  await page.waitForURL("**/login?next=*");
  await page.getByText("登录后选择要在本机终端中使用的项目。").waitFor();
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
  await page.getByRole("heading", { name: "允许 Inspiration CLI 连接这个项目？" }).waitFor();
  await page.getByRole("button", { name: "允许连接" }).click();
  await page.getByText(/已连接 Inspiration 项目/).waitFor();
  assert.equal(await firstLogin.exited, 0);
  assert.equal(JSON.parse(await cli(["check"])).project_id, projectId);
  assert.ok(JSON.parse(await cli(["overview"])));
  assert.ok(JSON.parse(await cli(["search", "雨夜", "--mode", "annotated"])));
  assert.ok((await cli(["tools"])).includes("object.propose_edit"));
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
  const first = JSON.parse(await cli(args));
  const repeated = JSON.parse(await cli(args));
  assert.equal(first.run.id, repeated.run.id);
  assert.equal(first.review_path, "/projects/" + projectId + "/agent?run=" + first.run.id);
  const decision = await context.request.post(
    projectApi + "/agent/runs/" + first.run.id + "/steps/" + first.run.steps[0].id + "/decision",
    { headers, data: { action: "approve" } },
  );
  assert.ok(decision.ok());
  assert.equal(JSON.parse(await cli(["run", first.run.id])).status, "succeeded");
  const settings =
    base + "/projects/" + projectId + "/settings?section=connections&client=cli&os=windows";
  await page.goto(settings);
  await page.getByRole("button", { name: "复制登录命令" }).click();
  assert.ok((await clipboard()).endsWith(" login --project " + projectId));
  await page.getByRole("button", { name: "撤销 Inspiration CLI 授权" }).waitFor();
  assert.equal(
    (
      await (
        await context.request.get(projectApi + "/agent/connection/chatgpt", { headers })
      ).json()
    ).active,
    false,
  );
  const denied = await startLogin(projectId);
  await page.goto(denied.url);
  await page.getByRole("button", { name: "拒绝授权" }).click();
  assert.equal(await denied.exited, 1);
  assert.equal(JSON.parse(await cli(["check"])).project_id, projectId);
  await cli(["logout"]);
  assert.equal(
    (await (await context.request.get(projectApi + "/agent/connection/cli", { headers })).json())
      .active,
    false,
  );
  await assert.rejects(cli(["check"]), (error) => error.stderr.includes("login"));
  const again = await startLogin(projectId);
  await page.goto(again.url);
  await page.getByRole("button", { name: "允许连接" }).click();
  assert.equal(await again.exited, 0);
  assert.ok((await context.request.delete(projectApi + "/agent/connection/cli", { headers })).ok());
  await assert.rejects(cli(["check"]), (error) => error.stderr.includes("401"));
  console.log(
    "Navigation centered without movement at widths 320, 390, 768, 1440, 2336. Six native archives and hashes verified. Downloaded host CLI ran with empty tool PATH. Offline methods, browser consent, project tools, review, logout and remote revocation passed.",
  );
} finally {
  try {
    if (projectId && headers)
      assert.ok(
        (await context.request.delete(base + "/api/v1/projects/" + projectId, { headers })).ok(),
      );
  } finally {
    await browser.close();
    for (const child of logins) child.kill();
    await rm(cliDir, { recursive: true, force: true });
  }
}
