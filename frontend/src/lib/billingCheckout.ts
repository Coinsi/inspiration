import type { PaymentOrder, CreditPack } from "./billing";
import { money, ongoingRefund } from "./billing";
import type { Lang } from "./localization";

export function unitPrice(product: CreditPack, locale: Lang) {
  const amount = Math.round(product.amount_minor * 10_000 / product.credits);
  return Number.isSafeInteger(amount) && amount > 0 ? money(amount, product.currency, locale) : null;
}

export function isOpen(order: Pick<PaymentOrder, "status" | "expires_at">, now = Date.now()) {
  return order.status === "paid" ||
    (order.status === "pending" && Date.parse(order.expires_at) > now);
}

/** Only the visible receipt needs fast updates. Stop on expiry or after a slow fulfillment. */
export function receiptInterval(order: PaymentOrder | undefined, now = Date.now()) {
  if (!order) return false;
  const refund = ongoingRefund(order);
  if (refund) {
    // Only read the receipt. The client must never re-issue a refund or poll the processor.
    const age = now - Date.parse(refund.submitted_at || refund.created_at);
    if (age < 90_000) return 5000;
    if (age >= 24 * 60 * 60_000) return false;
    return refund.status === "pending" && age < 30 * 60_000 ? 20_000 : 60_000;
  }
  if (!isOpen(order, now)) return false;
  const since = Date.parse(order.paid_at || order.created_at);
  const elapsed = now - since;
  if (order.status === "paid" && elapsed > 30 * 60_000) return false;
  const delay = elapsed < 90_000 ? 3000 : elapsed < 5 * 60_000 ? 8000 : 20_000;
  // One read just after the deadline hides stale actions and catches last-second payments.
  return order.status === "pending" ? Math.min(delay, Date.parse(order.expires_at) - now + 250) : delay;
}

/** Retry the exact quote after navigation or a lost response. Never store payment URLs. */
export function checkoutAttempt(selection: string, previous?: {selection: string; key: string} | null) {
  if (previous?.selection === selection) return previous;
  const storageKey = "billing:checkout:" + selection;
  try {
    const existing = sessionStorage.getItem(storageKey);
    if (existing && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(existing)) {
      return { selection, key: existing };
    }
  } catch { /* Storage may be disabled in private windows. */ }
  const key = crypto.randomUUID();
  try { sessionStorage.setItem(storageKey, key); } catch { /* use the in-memory key */ }
  return { selection, key };
}

export function finishAttempt(selection: string) {
  try { sessionStorage.removeItem("billing:checkout:" + selection); } catch { /* no storage */ }
}
