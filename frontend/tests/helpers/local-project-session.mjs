// Only use with the disposable schema in backend/tests/admin_console_server.py.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
export const base = process.env.ADMIN_TEST_URL;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base), "Local test server only");
assert(process.env.ADMIN_TEST_PASSWORD);
export const out = resolve("../test-results/model-editor-live");
await mkdir(out, { recursive: true });
export const launch = () => chromium.launch({ channel: "chrome", headless: true });

export async function projectFixture(browser) {
  const errors = [];
  const loginContext = await browser.newContext();
  const { request } = loginContext;
  const login = await request.post(base + "/api/v1/auth/login", {
    data: { email: "creator-review@example.com", password: process.env.ADMIN_TEST_PASSWORD },
  });
  assert.equal(login.status(), 200);
  const token = (await login.json()).access_token;
  const headers = { Authorization: "Bearer " + token };
  const url = base + "/api/v1/projects";
  const projects = await (await request.get(url, { headers })).json();
  const original = projects.find(p => p.code === "ADMIN-TEST");
  assert.equal(original?.name, "暮色来信", "Expected the isolated test schema");
  async function session(width = 1440, lang = "zh", theme = "light") {
    const context = await browser.newContext({
      viewport: { width, height: width < 500 ? 844 : 900 },
      timezoneId: "Asia/Shanghai",
      hasTouch: width < 500,
    });
    await context.addInitScript(({ token, lang, theme }) => {
      localStorage.setItem("inspiration_token", token);
      localStorage.setItem("inspiration_lang", lang);
      localStorage.setItem("inspiration_theme", theme);
    }, { token, lang, theme });
    await context.route("**/*", route => {
      const target = new URL(route.request().url());
      return target.origin === base || ["blob:", "data:"].includes(target.protocol)
        ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    page.on("pageerror", e => errors.push(e.message));
    page.on("response", res => {
      const path = new URL(res.url()).pathname;
      if (path.startsWith("/api/") && res.status() >= 400)
        errors.push(path + " " + res.status());
    });
    return page;
  }
  async function shot(page, name) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: resolve(out, name + ".png"), animations: "disabled" });
  }
  return { request, headers, projects, original, errors, shot, session };
}
