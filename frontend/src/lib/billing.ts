import { message as uiText, formatLocale, currentLanguage, type Lang } from "./localization";
export interface CreditPack {
  id: string;
  name: string;
  description: string;
  currency: string;
  amount_minor: number;
  credits: number;
  active: boolean;
}

export interface MembershipPlan extends CreditPack {
  features: string[];
  original_amount_minor: number | null;
  monthly_plan_id?: string | null;
  payment_amounts?: Partial<Record<string, number>>;
  duration: number;
  duration_unit: "day" | "week" | "month";
  sort_order: number;
}

export interface MembershipTerm {
  order_id: string;
  plan_id: string;
  plan_name: string;
  starts_at: string;
  expires_at: string;
  status: "active" | "scheduled" | "expired" | "refund_pending" | "refunded";
  credits: number;
  available: number;
  reserved: number;
  user_id?: string;
  user_name?: string;
  user_email?: string;
}

export interface PaymentProvider {
  id: string;
  name: string;
  kind: string;
  currency: string;
  active: boolean;
  allow_refunds?: boolean;
}

export interface PurchaseAccount {
  balance: number;
  member_balance: number;
  next_expiry: string | null;
  renew_after: Record<string, string>;
  open_orders: Array<Pick<PaymentOrder,
    "id" | "pack_name" | "plan_id" | "membership_days" | "currency" | "amount_minor" | "credits" | "expires_at"
  > & { pack_id: string | null; provider_id: string; status: "pending" | "paid" }>;
}

export interface BillingCatalog {
  account?: PurchaseAccount;
  enabled: boolean;
  packs: CreditPack[];
  plans?: MembershipPlan[];
  providers: PaymentProvider[];
}

export interface CreditWallet {
  purchase_enabled?: boolean;
  member_balance?: number;
  member_reserved?: number;
  next_expiry?: string | null;
  available: number;
  reserved: number;
  grant_available?: number;
  grant_reserved?: number;
  entries: {
    id: string;
    kind: string;
    available_delta: number;
    reserved_delta: number;
    created_at: string;
  }[];
}

export interface PaymentRefund {
  id: string;
  status: "requested" | "pending" | "succeeded" | "failed" | "rejected";
  amount_minor: number;
  credits: number;
  reason: string;
  created_at: string;
  manual_resolution_allowed?: boolean;
  provider_refund_id?: string | null;
  check_issue?: string | null;
  submitted_at?: string | null;
  resolved_at?: string | null;
}

export interface PaymentOrder {
  id: string;
  type?: "credits" | "membership";
  plan_id?: string | null;
  membership_days?: number | null;
  membership?: MembershipTerm | null;
  status: "pending" | "paid" | "completed" | "expired" | "cancelled" | "failed";
  pack_name: string;
  provider_name: string;
  provider_id?: string;
  provider_order_id?: string | null;
  payment_id?: string | null;
  check_issue?: string | null;
  last_check_at?: string | null;
  currency: string;
  amount_minor: number;
  credits: number;
  conversion?: {
    original_amount_minor: number;
    original_currency: "usd";
    rate: string;
  } | null;
  checkout_url?: string | null;
  qr_payload?: string | null;
  qr_image_url?: string | null;
  created_at: string;
  expires_at: string;
  paid_at?: string | null;
  refunded_minor: number;
  refund_allowed?: boolean;
  cancel_allowed?: boolean;
  cancel_mode?: "local" | "provider";
  refunds: PaymentRefund[];
  user_id?: string;
  user_email?: string;
}

export interface BillingSettings {
  enabled: boolean;
  payment_required: boolean;
  public_origin: string;
  checkout_minutes: number;
  subscription_usd_to_cny_rate?: string | null;
}

export function billingPaymentQuote(
  product: CreditPack | MembershipPlan | undefined,
  provider: PaymentProvider | undefined,
  membership = false,
): { amount_minor: number; currency: string; converted: boolean } | null {
  if (!product || !provider) return null;
  const converted = product.currency !== provider.currency;
  let amount: number | undefined = product.amount_minor;
  if (converted) {
    if (
      !membership ||
      product.currency !== "usd" ||
      provider.currency !== "cny" ||
      !("payment_amounts" in product)
    )
      return null;
    amount = product.payment_amounts?.cny;
  }
  if (amount == null || !Number.isSafeInteger(amount) || amount <= 0) return null;
  return { amount_minor: amount, currency: provider.currency, converted };
}

export interface PaymentProviderType {
  kind: string;
  name: string;
  fields: {
    key: string;
    label: string;
    secret: boolean;
    required: boolean;
    options?: { value: string; label: string }[];
    default?: string | number;
  }[];
}

export function providerConfigDefaults(
  provider?: PaymentProviderType,
): Record<string, string> {
  return Object.fromEntries(
    (provider?.fields ?? []).flatMap((field) => {
      const value =
        field.default ??
        (field.required ? field.options?.[0]?.value : undefined);
      return value == null ? [] : [[field.key, String(value)]];
    }),
  );
}

export const billingCurrencies = [
  "cny",
  "usd",
  "eur",
  "gbp",
  "hkd",
  "sgd",
  "jpy",
];
export const currencyDecimals = (currency: string) =>
  currency.toLowerCase() === "jpy" ? 0 : 2;
export const points = (hundredths: number, locale: Lang = currentLanguage()) =>
  (hundredths / 100).toLocaleString(formatLocale(locale), {
    maximumFractionDigits: 2,
  });
export function money(minor: number, currency: string, locale: Lang = currentLanguage()) {
  return new Intl.NumberFormat(formatLocale(locale), {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: currencyDecimals(currency),
    maximumFractionDigits: currencyDecimals(currency),
  }).format(minor / 10 ** currencyDecimals(currency));
}
export const decimalAmount = (minor: number, decimals = 2) =>
  (minor / 10 ** decimals).toFixed(decimals);

/** Parse decimal input without rounding away an extra digit or accepting exponent notation. */
export function parseMinor(input: string, decimals = 2): number | null {
  const value = input.trim();
  const pattern = decimals
    ? new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`)
    : /^\d+$/;
  if (!pattern.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const result =
    Number(whole) * 10 ** decimals + Number(fraction.padEnd(decimals, "0"));
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}

export function checkoutLink(value?: string | null): string | null {
  try {
    const url = new URL(value || "");
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function qrImage(value?: string | null): string | null {
  return value && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value)
    ? value
    : null;
}

export const billingDate = (value: string, locale: Lang = currentLanguage()) =>
  new Date(value).toLocaleString(formatLocale(locale), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

export const orderLabel = (status: PaymentOrder["status"], locale: Lang = currentLanguage()) =>
  ({
    pending: uiText("billing:awaitingPayment", { lng: locale }),
    paid: uiText("billing:paidCreditingPoints", { lng: locale }),
    completed: uiText("billing:pointsCredited", { lng: locale }),
    expired: uiText("billing:expired", { lng: locale }),
    cancelled: uiText("billing:cancelled", { lng: locale }),
    failed: uiText("billing:failed", { lng: locale }),
  })[status] || status;

export const refundLabel = (status: PaymentRefund["status"], locale: Lang = currentLanguage()) =>
  ({
    requested: uiText("billing:refundAwaitingReview", { lng: locale }),
    pending: uiText("billing:refundProcessing", { lng: locale }),
    succeeded: uiText("billing:refunded", { lng: locale }),
    failed: uiText("billing:refundFailed", { lng: locale }),
    rejected: uiText("billing:refundRequestDeclined", { lng: locale }),
  })[status] || status;

export const membershipLabel = (status: MembershipTerm["status"], locale: Lang = currentLanguage()) =>
  ({
    active: uiText("billing:active", { lng: locale }),
    scheduled: uiText("billing:scheduled", { lng: locale }),
    expired: uiText("billing:expiredBilling", { lng: locale }),
    refund_pending: uiText("billing:refundProcessing", { lng: locale }),
    refunded: uiText("billing:refunded", { lng: locale }),
  })[status] || status;

export function membershipDuration(
  plan: Pick<MembershipPlan, "duration" | "duration_unit">,
  locale: Lang = currentLanguage(),
) {
  const { duration, duration_unit: unit } = plan;
  const keys = { day: "billing:durationDays", week: "billing:durationWeeks", month: "billing:durationMonths" };
  return uiText(keys[unit], { lng: locale, count: duration });
}

export function membershipTermDays(plan: Pick<MembershipPlan, "duration" | "duration_unit">) {
  return plan.duration * { day: 1, week: 7, month: 30 }[plan.duration_unit];
}

export function membershipPeriod(plan: Pick<MembershipPlan, "duration" | "duration_unit">) {
  const days = membershipTermDays(plan);
  if (days === 30) return "monthly";
  if (days === 360 || days === 365 || days === 366) return "yearly";
  return "other";
}

export function membershipPurchaseDuration(
  plan: Pick<MembershipPlan, "duration" | "duration_unit">,
  locale: Lang = currentLanguage(),
) {
  if (membershipPeriod(plan) === "monthly") return uiText("billing:label30Days", { lng: locale });
  return membershipDuration(plan, locale);
}

export function membershipAnnualPricing(
  annual: MembershipPlan,
  plans: readonly MembershipPlan[],
  includeInactive = false,
): { monthlyEquivalentMinor: number | null; savingsPercent: number | null; monthlyYearMinor: number | null } | null {
  if (membershipTermDays(annual) !== 30 * 12) return null;
  const monthly = plans.find((plan) => plan.id === annual.monthly_plan_id);
  const monthlyYearMinor =
    monthly && (monthly.active || includeInactive) &&
    membershipTermDays(monthly) === 30 && monthly.currency === annual.currency &&
    annual.credits >= monthly.credits * 12
      ? monthly.amount_minor * 12
      : null;
  const savingsPercent = monthlyYearMinor && monthlyYearMinor > annual.amount_minor
    ? Math.floor(((monthlyYearMinor - annual.amount_minor) * 100) / monthlyYearMinor)
    : null;
  return {
    monthlyEquivalentMinor: Math.round(annual.amount_minor / 12) || null,
    savingsPercent: savingsPercent || null,
    monthlyYearMinor,
  };
}

export function ongoingRefund(order: PaymentOrder) {
  return order.refunds?.find(r => r.status === "pending" || r.status === "requested");
}

export function paymentOrderLabel(order: PaymentOrder, locale: Lang = currentLanguage()) {
  if (order.refunded_minor >= order.amount_minor) return uiText("billing:fullyRefunded", { lng: locale });
  const refund = ongoingRefund(order);
  if (refund) return refundLabel(refund.status, locale);
  if (order.refunded_minor > 0) return uiText("billing:partialRefund", { lng: locale });
  if (order.type !== "membership") return orderLabel(order.status, locale);
  if (order.status === "paid")
    return uiText("billing:paidActivatingMembership", { lng: locale });
  if (order.status === "completed") {
    if (order.membership?.status === "active")
      return uiText("billing:membershipActive", { lng: locale });
    return order.membership
      ? membershipLabel(order.membership.status, locale)
      : uiText("billing:membershipPurchased", { lng: locale });
  }
  return orderLabel(order.status, locale);
}
