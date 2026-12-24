// Invoked only by backend/tests/test_billing_browser.py with a disposable local database.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.env.TEST_BILLING_BROWSER, "1");
const { base, buyer, admin, provider } = JSON.parse(await readFile(process.env.BILLING_TEST_SESSION, "utf8"));
assert.match(base, /^http:\/\/127\.0\.0\.1:42[0-9]{3}$/);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const output = resolve(process.env.ARTIFACT_DIR || "../test-results/billing-release");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const errors = [], checks = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function open(token, theme, width, height, url = "/billing", lang = "zh") {
  const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
  await ctx.route("**/*", route => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    return route.abort();
  });
  await ctx.addInitScript(({ token, lang, theme }) => {
    localStorage.setItem("inspiration_token", token);
    localStorage.setItem("inspiration_lang", lang);
    localStorage.setItem("inspiration_theme", theme);
  }, { token, lang, theme });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("response", r => {
    if (r.status() >= 400) errors.push(r.status() + " " + new URL(r.url()).pathname);
  });
  await page.goto(base + url);
  return page;
}
async function capture(page, name, fullPage = false) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  const overflow = await page.evaluate(() => {
    // The decorative layer extends past its clipping mask. Check every visible text block.
    const selectors = "html, [role=dialog], .billing-plan-card, .billing-pass > :not([aria-hidden]), .billing-purchase-bar, .finance, .billing-pack-store, .billing-account-link";
    return Array.from(document.querySelectorAll(selectors))
      .filter(el => el.scrollWidth > el.clientWidth + 2).map(el => [el.className, el.scrollWidth, el.clientWidth]);
  });
  await page.screenshot({ path: resolve(output, name + ".png"), animations: "disabled", fullPage });
  assert.deepEqual(overflow, [], name);
}
async function summary(token) {
  const response = await fetch(base + "/api/v1/billing/catalog?include_account=true", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(response.status, 200);
  return (await response.json()).account;
}

try {
  const customer = await open(buyer, "dark", 1512, 982);
  await customer.locator(".billing-plan-card").last().waitFor();
  assert.equal(await customer.locator(".billing-plan-card").count(), 4);
  await capture(customer, "plans-dark");
  const starts = await customer.locator(".billing-plan-card").evaluateAll(
    cards => cards.map(card => Math.round(card.getBoundingClientRect().top)));
  assert.equal(new Set(starts).size, 1, "all four tiers align in the production bundle");
  await button(customer, "年付").click();
  await customer.locator(".billing-plan-saving").first().waitFor();
  await capture(customer, "annual-dark");
  await button(customer, "积分包").click();
  await customer.locator(".billing-pack").nth(1).click();
  await capture(customer, "packs-dark");
  await button(customer, "会员套餐").click();
  await button(customer, "月付").click();
  await button(customer, "选择套餐 创作").click();
  const modal = customer.getByRole("dialog");
  await modal.waitFor();
  await capture(customer, "confirm-dark");
  const created = customer.waitForResponse(res => res.url().endsWith("/billing/orders") && res.request().method() === "POST");
  await button(modal, "创建付款订单").click();
  const response = await created;
  assert.equal(response.status(), 200);
  const order = await response.json();
  assert.equal(order.amount_minor, 4900);
  assert.equal(order.credits, 65000);
  await modal.locator(".billing-checkout").waitFor();
  await button(modal, "关闭").click();
  await customer.reload();
  await customer.locator(".billing-recover button").click();
  await customer.waitForURL(url => url.searchParams.get("order") === order.id);
  await modal.locator(".billing-checkout").waitFor();
  assert.equal((await summary(buyer)).open_orders.length, 1);
  checks.push("One order after closing and reopening checkout");
  await capture(customer, "receipt-pending");
  for (let i = 0; i < 2; i++) {
    const result = await fetch(base + "/api/v1/billing/webhook/" + provider, {
      method: "POST", headers: { "Content-Type": "application/json", "x-fixture-signature": "verified" },
      body: JSON.stringify({ order_id: order.id, state: "paid", provider_order_id: "session-" + order.id,
        payment_id: "test-payment", amount_minor: order.amount_minor, currency: order.currency }),
    });
    assert.equal(result.status, 204);
  }
  await button(modal, "申请退款").waitFor();
  assert.equal((await summary(buyer)).member_balance, 65000);
  await capture(customer, "receipt-active");
  checks.push("Two identical notifications, one membership and one receipt");
  await customer.locator(".billing-account-link strong", { hasText: /^650$/ }).waitFor({ state: "attached" });
  await modal.getByRole("link", { name: "查看余额" }).click();
  await customer.getByRole("link", { name: "查看套餐" }).waitFor();
  await customer.locator(".billing-wallet strong", { hasText: /^650$/ }).waitFor();
  assert.equal(await customer.locator(".billing-wallet-breakdown dd").first().innerText(), "650");
  await customer.locator(".billing-term-links button").waitFor();
  await capture(customer, "membership-wallet");
  await customer.setViewportSize({ width: 390, height: 844 });
  await capture(customer, "membership-390");
  await customer.setViewportSize({ width: 1512, height: 982 });
  await customer.locator(".billing-term-links button").click();
  await customer.waitForURL(url => url.searchParams.get("order") === order.id);
  await button(modal, "关闭").click();
  await customer.getByRole("link", { name: "积分明细", exact: true }).click();
  await customer.locator(".billing-ledger").getByText("额度 650", { exact: true }).waitFor();
  await customer.locator(".billing-ledger").getByRole("button", { name: "订单详情" }).click();
  await customer.waitForURL(url => url.searchParams.get("order") === order.id);
  await modal.getByRole("link", { name: "查看余额" }).click();
  await customer.locator(".billing-term-links button").click();
  checks.push("Store and wallet agree on all 650 credits and a term links to its receipt");
  await button(modal, "申请退款").click();
  await modal.locator("textarea").fill("选错套餐，尚未使用");
  await button(modal, "提交退款申请").click();
  await modal.locator(".billing-refund-history").waitFor();
  const manager = await open(admin, "light", 1440, 940, "/admin/billing");
  await manager.locator(".finance-notice").click();
  await manager.locator(".finance-queues button").first().click();
  await button(manager, "查看订单").click();
  await button(manager, "批准退款").click();
  await button(manager, "确认执行").click();
  await manager.getByText("已全额退款", { exact: true }).first().waitFor();
  await customer.getByText("已全额退款", { exact: true }).first().waitFor({ timeout: 20000 });
  assert.equal((await summary(buyer)).member_balance, 0);
  await customer.locator(".billing-wallet strong", { hasText: /^0$/ }).waitFor();
  await capture(customer, "receipt-refunded");
  checks.push("Refund approval and credit reversal reach the open buyer receipt without reloading");

  await button(modal, "关闭").click();
  await customer.getByRole("link", { name: "积分明细", exact: true }).click();
  await customer.locator(".billing-ledger").getByText("创作 · 已退款", { exact: true }).waitFor();
  checks.push("Credit activity shows the refunded term and opens its own order");
  await manager.goto(base + "/admin/billing?tab=finance");
  await button(manager, "导入账单").click();
  const download = manager.waitForEvent("download");
  await button(manager, "下载 CSV 模板").click();
  const header = (await readFile(await (await download).path(), "utf8")).trim();
  assert.match(header, /^type,transaction_id,order_id,refund_id,currency,amount_minor,fee_minor$/);
  await manager.locator('input[type="file"]').setInputFiles({
    name: "provider.csv", mimeType: "text/csv",
    buffer: Buffer.from(header + "\r\npayment,test-payment,,,cny,4800,8\r\n"),
  });
  await button(manager, "预览核对结果").click();
  await button(manager, "保存核对结果").waitFor();
  await capture(manager, "finance-preview");
  await button(manager, "保存核对结果").click();
  await manager.locator(".finance-case").waitFor();
  assert.match(await manager.locator(".finance-case").innerText(), /交易金额或币种不符/);
  await capture(manager, "finance-light");
  const ledger = manager.waitForEvent("download");
  await button(manager, "导出流水").click();
  assert.match(await readFile(await (await ledger).path(), "utf8"), /transaction_id/);
  await button(manager, "查看订单").click();
  await manager.locator(".billing-order-detail").getByText("test-payment", { exact: true }).waitFor();
  await manager.keyboard.press("Escape");
  await button(manager, "记录处理结果").click();
  await manager.getByRole("dialog").locator("input").fill("测试商户账单已核查");
  await button(manager.getByRole("dialog"), "记录处理结果").click();
  await manager.getByText("暂无待核查的差异").waitFor();
  assert.equal((await summary(buyer)).member_balance, 0);
  checks.push("CSV download, preview, difference saved, drill down and record resolution");
  for (const [width, lang] of [[1440, "zh"], [390, "zh"], [320, "en"], [768, "zh"]]) {
    const page = await open(buyer, width === 320 ? "dark" : "light", width, width === 1440 ? 940 : 844, "/billing", lang);
    await page.locator(".billing-plan-card").first().waitFor();
    await capture(page, "plans-" + width);
    await page.locator(".billing-period-switch button").nth(1).click();
    await capture(page, "annual-" + width);
    await page.locator(".billing-plan-action button").nth(1).click();
    await page.getByRole("dialog").waitFor();
    await capture(page, "confirm-" + width);
    const confirm = page.locator("[role=dialog] .billing-purchase-total button");
    await confirm.scrollIntoViewIfNeeded();
    await confirm.click({ trial: true });
    await page.keyboard.press("Escape");
    await page.locator(".billing-type-tabs button").nth(1).click();
    await page.locator(".billing-pack").nth(2).click();
    await capture(page, "packs-" + width);
    await page.locator(".billing-pack-payment .billing-purchase-total button").click({ trial: true });
    await page.context().close();
  }
  await manager.setViewportSize({ width: 390, height: 844 });
  await capture(manager, "finance-phone", true);
  checks.push("Monthly, annual, checkout and top-ups in four viewports and two locales");
  assert.deepEqual(errors, []);
  await writeFile(resolve(output, "verified.json"), JSON.stringify({ checks, gateway: "test double" }, null, 2));
  console.log(checks);
} catch (error) {
  console.error({ errors, checks });
  for (const [i, ctx] of browser.contexts().entries()) {
    for (const page of ctx.pages()) {
      await page.screenshot({ path: resolve(output, "debug-" + i + ".png"), animations: "disabled" }).catch(() => {});
    }
  }
  throw error;
} finally { await browser.close(); }
