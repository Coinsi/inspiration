// Run against a frontend build. The API fixtures never contact a real project or provider.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preview } from "vite";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = process.env.PLAYWRIGHT_MODULE
  ? await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href)
  : createRequire(new URL("../../desktop/package.json", import.meta.url))("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const site = JSON.parse(await readFile(new URL("../../backend/app/modules/website/defaults.json", import.meta.url), "utf8"));
const methodCatalogues = Object.fromEntries(await Promise.all([["zh", "catalogue.json"], ["en", "catalogue.en.json"]].map(async ([locale, file]) =>
  [locale, JSON.parse(await readFile(new URL("../../cli/" + file, import.meta.url), "utf8"))])));
const server = await preview({ root, logLevel: "error", preview: { host: "127.0.0.1", port: 0 } });
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];

async function fixture(width, signedIn) {
  const context = await browser.newContext({ viewport: { width, height: 780 }, hasTouch: width <= 768, reducedMotion: "reduce" });
  await context.route("**/*", route => new URL(route.request().url()).origin === base
    ? route.fallback() : route.fulfill({ status: 404, body: "" }));
  if (signedIn) await installMobileFixture(context);
  else await context.route("**/api/**", route => route.fulfill({ status: 404, json: {} }));
  await context.route("**/api/v1/creative-methods", route => {
    const locale = route.request().headers()["accept-language"]?.startsWith("en") ? "en" : "zh";
    return route.fulfill({ json: methodCatalogues[locale] });
  });
  const reply = json => route => route.fulfill({ json });
  await context.route("**/api/v1/auth/providers", reply({ providers: [], registration_enabled: true }));
  await context.route("**/api/v1/website", reply({ revision: 1, content: site, media_types: {} }));
  await context.route("**/api/v1/blog?**", reply({ items: [], total: 0 }));
  await context.route("**/api/v1/admin/users?**", reply({ items: [], total: 0 }));
  await context.route("**/api/v1/agent-oauth/client?**", reply({ name: "Inspiration CLI" }));
  await context.route("**/api/v1/agent-oauth/connections", reply([]));
  if (signedIn) await context.route("**/api/v1/me", reply({
    user: { id: "fixture-user", username: "fixture", display_name: "管理员", is_active: true, is_platform_admin: true, platform_role: "super" },
    memberships: [{ project_id: projectId, role: "admin" }],
  }));
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7000);
  return { context, page };
}

async function visibleActions(page, surface) {
  const group = page.locator(surface).locator(".appearance-controls");
  await group.waitFor();
  assert.equal(await page.locator(".appearance-controls:visible").count(), 1);
  const theme = group.getByRole("button").first();
  const language = group.getByRole("button").last();
  for (const button of [theme, language]) {
    await button.waitFor({ state: "visible" });
    const box = await button.boundingBox();
    const width = page.viewportSize().width;
    assert.ok(box && box.x > width / 2 - 44 && box.x + box.width <= width && box.y >= 0 && box.y < 145,
      `Header action outside the top-right area at ${page.url()} (${width}px): ${JSON.stringify(box)}`);
    if (width <= 768) assert.ok(box.width >= 44 && box.height >= 44);
    await button.click({ trial: true });
  }
  return { theme, language };
}

async function selectEnglishWithKeyboard(page, trigger) {
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await page.getByRole("option", { name: "English", exact: true }).waitFor();
  await page.keyboard.type("e");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.documentElement.lang === "en-US");
}

try {
  for (const width of [1280, 768, 360, 320]) {
    const { context, page } = await fixture(width, true);
    try {
      await page.goto(base + `/projects/${projectId}/workbench`);
      const draft = page.getByRole("textbox", { name: "对话消息" });
      await draft.fill("保留这份草稿");
      const { theme, language } = await visibleActions(page, ".workspace-header");
      if (width <= 420) {
        const title = page.locator(".workspace-project-menu button > span > span").first();
        assert.ok(await title.evaluate(el => el.clientWidth >= 60), "The current project needs room in the mobile header");
      }
      if (process.env.ARTIFACT_DIR) {
        await mkdir(process.env.ARTIFACT_DIR, { recursive: true });
        await page.mouse.move(0, 240);
        const header = page.locator(".workspace-header");
        const path = resolve(process.env.ARTIFACT_DIR, `header-${width}.png`);
        if (width < 768) await header.screenshot({ path });
        else {
          const { x, y, width: barWidth, height } = await header.boundingBox();
          await page.screenshot({ path, clip: { x: x + barWidth - 286, y, width: 286, height } });
        }
      }
      await theme.click();
      await page.waitForFunction(() => document.documentElement.classList.contains("light"));
      await selectEnglishWithKeyboard(page, language);
      assert.equal(await page.getByRole("textbox", { name: "Chat message" }).inputValue(), "保留这份草稿");
      assert.equal(await theme.getAttribute("aria-label"), "Switch to dark theme");
      if (width < 768) {
        await page.locator('.workspace-header [aria-controls="workspace-sidebar"]').click();
        const drawer = await visibleActions(page, '#workspace-sidebar[role="dialog"]');
        await drawer.theme.click();
        await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
        await drawer.language.click();
        await page.getByRole("option", { name: "简体中文", exact: true }).click();
        await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
        await selectEnglishWithKeyboard(page, drawer.language);
        await page.keyboard.press("Escape");
        await visibleActions(page, ".workspace-header");
      }
      if (width < 360) {
        await page.locator(".workspace-project-menu button").click();
        await page.getByRole("menu").locator('a[href*="/tasks"]').click();
      } else {
        await page.locator('.workspace-header a[href*="/tasks"]').click();
      }
      await page.waitForURL(url => url.pathname.endsWith("/tasks"));
      await visibleActions(page, ".workspace-header");
      assert.equal(await page.locator("html").getAttribute("lang"), "en-US");

      if (width < 768) {
        for (const [route, selector] of [["skills", ".knowledge-tabs"], ["materials", ".materials-heading"]]) {
          await page.goto(base + `/projects/${projectId}/${route}`);
          await selectEnglishWithKeyboard(page, (await visibleActions(page, ".workspace-header")).language);
          const fits = await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1);
          assert.ok(fits, `English ${route} controls overflow at ${width}px`);
        }
      }

      for (const [path, surface] of [
        [`/projects/${projectId}/canvas?canvas=canvas-1`, ".workspace-header"],
        [`/projects/${projectId}/agent-consent?client_id=inspiration-cli`, "main .standalone-header-actions"],
        ["/oauth/consent?client_id=inspiration-cli", "main .standalone-header-actions"],
        ["/account/connections", "main .standalone-header-actions"],
        ["/projects", ".home-header"], ["/admin/users", ".admin-topbar"], ["/billing", ".billing-topbar"],
      ]) {
        await page.goto(base + path);
        await visibleActions(page, surface);
        if (width < 768 && path === "/projects") {
          await page.locator('.home-header [aria-controls="home-sidebar"]').click();
          await visibleActions(page, '#home-sidebar[role="dialog"]');
          await page.keyboard.press("Escape");
        }
        if (width < 700 && path === "/admin/users") {
          await page.locator(".admin-nav-toggle").click();
          await visibleActions(page, surface);
        }
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await visibleActions(page, surface);
      }
      if (width === 360) {
        await context.route("**/api/v1/me", route => route.fulfill({ json: {
          user: { id: "fixture-user", username: "fixture", is_active: true, is_platform_admin: false },
          memberships: [],
        } }));
        await page.goto(base + "/admin");
        await visibleActions(page, ".admin-denied");
      }
    } finally { await context.close(); }

    const guest = await fixture(width, false);
    try {
      const { page } = guest;
      await page.goto(base + "/login");
      await page.locator("#login-email").fill("draft@example.test");
      const { theme, language } = await visibleActions(page, ".standalone-header-actions");
      await theme.click();
      await selectEnglishWithKeyboard(page, language);
      assert.equal(await page.locator("#login-email").inputValue(), "draft@example.test");
      if (width < 768) {
        const [brand, actions, title] = await Promise.all(
          [".login-brand", ".standalone-header-actions", ".login-story h1"].map(selector => page.locator(selector).boundingBox()),
        );
        assert.ok(title.y >= Math.max(brand.y + brand.height, actions.y + actions.height),
          `English login title overlaps the header at ${width}px`);
        assert.ok(brand.x + brand.width <= actions.x, `English brand overlaps the login controls at ${width}px`);
      }
      await page.reload();
      await page.getByRole("button", { name: "Switch to dark theme" }).waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), "en-US");
      for (const [path, surface] of [
        ["/", ".portal-nav"], ["/blog", ".portal-nav"], ["/blog/missing-article", ".portal-nav"], ["/download", ".portal-nav"],
        ["/for-agents", ".portal-nav"], ["/for-agents/connect", ".portal-nav"], ["/for-agents/cli?os=windows", ".portal-nav"],
        ["/register", ".standalone-header-actions"], ["/auth/google/complete?error=google_cancelled", ".standalone-header-actions"],
      ]) {
        await page.goto(base + path);
        await visibleActions(page, surface);
        if (path.startsWith("/for-agents/cli")) {
          await page.getByRole("heading", { name: "Run your first command" }).waitFor();
          assert.match(await page.locator(".cli-shell-line code").textContent(), /--lang en methods$/);
        }
        if (path === "/for-agents/connect") {
          assert.equal(await page.locator(".connect-hero-copy h1 em").innerText(), "agent");
          assert.equal(await page.locator('a[href="/agent-connection.en.md"]').count(), 1);
        }
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await visibleActions(page, surface);
      }
      await page.goto(base + "/for-agents/shot-continuity");
      await page.getByRole("heading", { name: methodCatalogues.en[0].name, exact: true }).waitFor();
      const methodActions = await visibleActions(page, ".portal-nav");
      await methodActions.language.click();
      await page.getByRole("option", { name: "简体中文", exact: true }).click();
      await page.getByRole("heading", { name: methodCatalogues.zh[0].name, exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, "/for-agents/shot-continuity");
      await selectEnglishWithKeyboard(page, methodActions.language);
      await page.getByRole("heading", { name: methodCatalogues.en[0].name, exact: true }).waitFor();
      if (width === 360) {
        await guest.context.route("**/api/v1/website", route => route.fulfill({ status: 503, json: {} }));
        await page.goto(base + "/");
        await visibleActions(page, ".portal-status");
        // The public query retries with backoff before rendering the error state.
        await page.locator(".portal-status [role=alert]").waitFor({ timeout: 20000 });
        await visibleActions(page, ".portal-status");
      }
    } finally { await guest.context.close(); }
    console.log(`Header controls verified at ${width}px`);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
