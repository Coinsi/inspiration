import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  stdin: {
    contents: 'export * from "./billingCheckout"; export * from "./billingFinance"; export {money} from "./billing";',
    resolveDir: fileURLToPath(new URL("../src/lib/", import.meta.url)),
  },
  bundle: true, format: "esm", write: false,
});
const { checkoutAttempt, finishAttempt, isOpen, receiptInterval, unitPrice, money, utcDay } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

function storage(t, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else delete globalThis.sessionStorage;
  });
}

test("a lost order response is retried for the exact account, product, channel and quote", t => {
  const saved = new Map();
  storage(t, {
    getItem: key => saved.get(key),
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  });
  const a = "user:membership:plan:stripe:cny:4900:65000:30";
  const initial = checkoutAttempt(a);
  assert.equal(checkoutAttempt(a).key, initial.key);
  assert.equal(checkoutAttempt(a, initial), initial);
  assert.deepEqual([...saved.values()], [initial.key]);
  for (const [i, b] of ["other", "credits", "plan2", "alipay", "usd", "4901", "64000", "31"].entries()) {
    const parts = a.split(":");
    parts[i] = b;
    assert.notEqual(checkoutAttempt(parts.join(":"), initial).key, initial.key);
  }
  finishAttempt(a);
  assert.notEqual(checkoutAttempt(a).key, initial.key);
  saved.set("billing:checkout:" + a, "invalid");
  assert.match(checkoutAttempt(a).key, /^[a-f0-9-]{36}$/);
});

test("private browsing without session storage keeps an in-memory retry", t => {
  const deny = () => { throw new Error("No storage"); };
  storage(t, { getItem: deny, setItem: deny, removeItem: deny });
  const start = checkoutAttempt("A");
  assert.equal(checkoutAttempt("A", start), start);
  assert.notEqual(checkoutAttempt("B", start).key, start.key);
  finishAttempt("A");
});

test("payment receipt polling slows down, continues during fulfillment and stops on expiry", () => {
  const created = Date.parse("2026-12-24T00:00:00Z");
  const order = { status: "pending", created_at: new Date(created).toISOString(),
    expires_at: new Date(created + 600_000).toISOString() };
  assert.equal(receiptInterval(undefined, created), false);
  assert.equal(receiptInterval(order, created + 89_999), 3000);
  assert.equal(receiptInterval(order, created + 90_000), 8000);
  assert.equal(receiptInterval(order, created + 300_000), 20000);
  assert.equal(receiptInterval(order, created + 599_900), 350);
  assert.equal(receiptInterval(order, created + 600_000), false);
  const paid = { ...order, status: "paid", paid_at: order.expires_at };
  assert.ok(isOpen(paid, created + 600_000));
  assert.equal(receiptInterval(paid, created + 600_000), 3000);
  assert.equal(receiptInterval(paid, created + 2_400_001), false);
  for (const status of ["cancelled", "failed", "completed", "expired"]) {
    assert.equal(receiptInterval({ ...order, status }, created), false);
  }
});

test("only unresolved refunds keep a completed receipt live", () => {
  const now = Date.parse("2026-12-24T10:00:00Z");
  const refund = { status: "requested", created_at: new Date(now).toISOString() };
  const order = { status: "completed", refunds: [refund] };
  assert.equal(receiptInterval(order, now), 5000);
  assert.equal(receiptInterval(order, now + 100_000), 60_000);
  refund.status = "pending";
  assert.equal(receiptInterval(order, now + 100_000), 20_000);
  assert.equal(receiptInterval(order, now + 86_400_000), false);
  for (refund.status of ["succeeded", "failed", "rejected"]) assert.equal(receiptInterval(order, now), false);
});

test("unit prices use hundredths of a point and the currency precision", () => {
  for (const currency of ["cny", "jpy", "usd"]) {
    assert.equal(unitPrice({ amount_minor: 4900, credits: 65000, currency }, "zh"), money(754, currency, "zh"));
    assert.equal(unitPrice({ amount_minor: 1, credits: 990000, currency }, "en"), null);
    assert.equal(unitPrice({ amount_minor: 100, credits: 0, currency }, "en"), null);
  }
});

test("reconciliation follows UTC midnight, including the year boundary", () => {
  const instant = Date.parse("2027-01-01T00:30:00+08:00");
  assert.equal(utcDay(0, instant), "2026-12-31");
  assert.equal(utcDay(1, instant), "2026-12-30");
  assert.equal(utcDay(1, instant + 8 * 3600_000), "2026-12-31");
});
