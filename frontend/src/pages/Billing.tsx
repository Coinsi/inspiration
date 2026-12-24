import { message as uiText, formatLocale, currentLanguage, type Lang } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Coins, CreditCard, Clock3,
  RefreshCw, ShieldCheck, Sparkles, WalletCards,
} from "lucide-react";
import { AccountHeaderActions } from "@/components/AccountMenu";
import { BillingActivity } from "@/components/BillingActivity";
import { BillingOrderDetail } from "@/components/BillingOrderDetail";
import { BillingMemberships } from "@/components/BillingMemberships";
import { BillingPlanCards } from "@/components/BillingPlanCards";
import { Button, buttonVariants } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { useConfirm } from "@/components/ui/confirm";
import { api, ApiError, type Project, type Quota } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { loadPlanPreview } from "@/lib/billingPlanPreview";
import {
  billingDate,
  billingPaymentQuote,
  money,
  membershipPurchaseDuration,
  membershipTermDays,
  paymentOrderLabel,
  points,
  refundLabel,
  type BillingCatalog,
  type CreditWallet,
  type PaymentOrder,
  type MembershipTerm,
} from "@/lib/billing";
import { checkoutAttempt, finishAttempt, isOpen, receiptInterval, unitPrice } from "@/lib/billingCheckout";
import "./billing.css";
import "./billing-store.css";

type Section = "purchase" | "memberships" | "activity" | "orders";
const sections: Section[] = ["purchase", "memberships", "activity", "orders"];

function sectionTitle(section: Section) {
  if (section === "purchase") return uiText("billing:buyPlans");
  if (section === "memberships") return uiText("billing:myMemberships");
  if (section === "activity") return uiText("billing:creditActivity");
  return uiText("billing:orderHistory");
}

export default function Billing() {
  const { lang } = useI18n();
  const locale = lang;
  const { me } = useAuth();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const scope = ["billing", me?.user.id];
  const [params, setParams] = useSearchParams();
  const projectId = params.get("project") ?? "";
  const orderId = params.get("order");
  const preview = params.get("preview") === "1";
  const previewAllowed =
    !!me?.user.is_platform_admin &&
    (me.user.platform_role == null || me.user.platform_role === "super");
  const requestedSection = params.get("section");
  const section =
    !preview &&
    (requestedSection === "memberships" || requestedSection === "activity" || requestedSection === "orders")
      ? requestedSection
      : "purchase";
  const [packId, setPack] = useState("");
  const [planId, setPlan] = useState("");
  const [purchaseKind, setPurchaseKind] = useState<"credits" | "membership">(
    "membership",
  );
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [providerId, setProvider] = useState("");
  const [offset, setOffset] = useState(0);
  const [membershipOffset, setMembershipOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [quoteNeedsRefresh, setQuoteNeedsRefresh] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [refundOpen, setRefundOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [refundError, setRefundError] = useState("");
  const [refundBusy, setRefundBusy] = useState(false);
  const inflight = useRef(false);
  const attempt = useRef<{ selection: string; key: string } | null>(null);
  const refundAttempt = useRef<{ selection: string; key: string } | null>(null);
  const catalog = useQuery({
    queryKey: [...scope, "catalog"],
    queryFn: ({ signal }) =>
      api.get<BillingCatalog>("/billing/catalog?include_account=true", { signal }),
    // Keep the reviewed quote stable on focus/reconnect. The server validates it at checkout.
    enabled: !preview && section === "purchase" && !checkoutOpen,
    staleTime: 15_000,
    refetchInterval: (query) =>
      !orderId && !checkoutOpen && query.state.data?.account?.open_orders.some(item => isOpen(item))
        ? 30_000 : false,
  });
  const planPreview = useQuery({
    queryKey: [...scope, "plan-preview"],
    queryFn: ({ signal }) => loadPlanPreview(signal),
    enabled: preview && previewAllowed,
    retry: false,
  });
  const orders = useQuery({
    queryKey: [...scope, "orders", offset],
    queryFn: ({ signal }) =>
      api.get<PaymentOrder[]>(`/billing/orders?limit=50&offset=${offset}`, {
        signal,
      }),
    placeholderData: (previous) => previous,
    enabled: !preview && section === "orders",
    refetchInterval: (query) => {
      if (orderId) return false;
      const intervals = query.state.data?.map(o => receiptInterval(o)).filter(v => v !== false);
      return intervals?.length ? Math.max(20_000, Math.min(...intervals)) : false;
    },
  });
  const order = useQuery({
    queryKey: [...scope, "order", orderId],
    queryFn: ({ signal }) =>
      api.get<PaymentOrder>(`/billing/orders/${encodeURIComponent(orderId!)}`, {
        signal,
      }),
    enabled: !!orderId && !preview,
    retry: false,
    refetchInterval: (query) => receiptInterval(query.state.data),
  });
  const wallet = useQuery({
    queryKey: [...scope, "wallet"],
    queryFn: ({ signal }) =>
      api.get<CreditWallet>("/billing/wallet?include_membership=true&include_entries=false", { signal }),
    enabled: !preview && section === "memberships",
    refetchInterval: 60_000,
  });
  const memberships = useQuery({
    queryKey: [...scope, "memberships", membershipOffset],
    queryFn: ({ signal }) =>
      api.get<MembershipTerm[]>(
        `/billing/memberships?limit=100&offset=${membershipOffset}`,
        { signal },
      ),
    placeholderData: (previous) => previous,
    enabled: !preview && section === "memberships",
    refetchInterval: (query) =>
      query.state.data?.some(
        (term) => term.status === "active" || term.status === "scheduled",
      )
        ? 60000
        : false,
  });
  // The list and receipt can show the same order. Invalidate balances only on a
  // transition of a known order, not when opening a receipt or paging the list.
  const observed = useRef(new Map<string, string>());
  useEffect(() => {
    if (preview) return;
    const next = new Map<string, string>();
    for (const item of [...(orders.data ?? []), order.data]) {
      if (!item) continue;
      next.set(item.id, [item.status, item.refunded_minor, item.refunds[0]?.status].join(":"));
    }
    const transitioned = (id: string) =>
      observed.current.has(id) && observed.current.get(id) !== next.get(id);
    const receipt = order.data;
    const changedReceipt = receipt && transitioned(receipt.id);
    // A newly opened receipt can be ahead of the cached storefront. Reconcile
    // once, without writing an older receipt over newer order list data.
    const openedAhead = receipt && !observed.current.has(receipt.id) &&
      catalog.data?.account?.open_orders.some(item => item.id === receipt.id &&
        (item.status === "pending" ? receipt.status !== "pending" : receipt.status === "completed"));
    const changed = openedAhead || [...next.keys()].some(transitioned);
    observed.current = next;
    if (!changed) return;
    const prefix = ["billing", me?.user.id];
    for (const key of ["wallet", "memberships", "catalog", "activity"]) {
      void qc.invalidateQueries({ queryKey: [...prefix, key] });
    }
    if (openedAhead || changedReceipt) {
      void qc.invalidateQueries({ queryKey: [...prefix, "orders"] });
    }
  }, [qc, me?.user.id, orders.data, order.data, preview, catalog.data]);
  const account = !preview ? catalog.data?.account : undefined;
  const recoverable = account?.open_orders.filter((item) => isOpen(item)) ?? [];
  const packs = catalog.data?.packs.filter((p) => p.active) ?? [];
  const plans = (
    preview ? (planPreview.data?.plans ?? []) : (catalog.data?.plans ?? [])
  )
    .filter((p) => preview || p.active)
    .sort((a, b) => a.sort_order - b.sort_order);
  const kind = preview ? "membership"
    : !plans.length && packs.length ? "credits"
    : !packs.length && plans.length ? "membership" : purchaseKind;
  const pack = packId ? packs.find((p) => p.id === packId) : packs[0];
  const plan = plans.find((p) => p.id === planId);
  const product = checkoutOpen || kind === "membership" ? plan : pack;
  const providers =
    catalog.data?.providers.filter(
      (p) => p.active && billingPaymentQuote(product, p, kind === "membership"),
    ) ?? [];
  const provider = providerId
    ? providers.find((p) => p.id === providerId)
    : providers[0];
  const paymentQuote = billingPaymentQuote(
    product,
    provider,
    kind === "membership",
  );
  const sameOrder = recoverable.find((item) =>
    (item.plan_id ?? item.pack_id) === product?.id &&
    item.credits === product?.credits &&
    item.amount_minor === paymentQuote?.amount_minor &&
    item.currency === paymentQuote?.currency &&
    item.provider_id === provider?.id &&
    (!item.plan_id || (plan && item.membership_days === membershipTermDays(plan))),
  );
  const selectedOrder = order.data;
  const walletTotal = wallet.data
    ? wallet.data.available + (wallet.data.member_balance ?? 0) : null;
  const canRefund =
    selectedOrder?.status === "completed" &&
    selectedOrder.refund_allowed &&
    selectedOrder.refunded_minor < selectedOrder.amount_minor &&
    !selectedOrder.refunds.some(
      (r) => r.status === "requested" || r.status === "pending",
    );

  function selectOrder(id: string | null) {
    if (preview) return;
    const next = new URLSearchParams(params);
    if (id) next.set("order", id);
    else next.delete("order");
    setParams(next);
    setError("");
    setRefundOpen(false);
    setReason("");
    setRefundError("");
    refundAttempt.current = null;
  }

  async function refresh() {
    if (preview) {
      if (previewAllowed) await planPreview.refetch();
      return;
    }
    await qc.invalidateQueries({ queryKey: scope });
    if (projectId) await qc.invalidateQueries({ queryKey: ["quota", projectId] });
  }

  function sectionUrl(value: Section) {
    const next = new URLSearchParams(params);
    next.delete("order");
    if (value === "purchase") next.delete("section");
    else next.set("section", value);
    return { pathname: "/billing", search: next.toString() };
  }

  async function refreshPaymentQuote() {
    const updated = await catalog.refetch();
    if (updated.isError) {
      setQuoteNeedsRefresh(true);
      setError(
        uiText("billing:thePaymentAmountCouldNotBeUpdatedRefreshItBefore"),
      );
      return;
    }
    setQuoteNeedsRefresh(false);
    if (checkoutOpen && (!updated.data?.enabled || !updated.data.plans?.some((p) => p.active && p.id === planId))) {
      setCheckoutOpen(false);
    }
    setError(
      uiText("billing:thePaymentAmountOrMethodHasChangedReviewItBefore"),
    );
  }

  async function createOrder() {
    if (
      preview ||
      !product ||
      !provider ||
      !paymentQuote ||
      quoteNeedsRefresh ||
      catalog.isFetching ||
      inflight.current ||
      !catalog.data?.enabled ||
      (kind === "membership" && !checkoutOpen)
    )
      return;
    if (sameOrder && isOpen(sameOrder)) {
      setCheckoutOpen(false);
      selectOrder(sameOrder.id);
      return;
    }
    inflight.current = true;
    setBusy(true);
    setError("");
    const days = kind === "membership" && plan ? membershipTermDays(plan) : undefined;
    const selection = [me?.user.id, kind, product.id, provider.id, paymentQuote.currency,
      paymentQuote.amount_minor, product.credits, days].join(":");
    try {
      attempt.current = checkoutAttempt(selection, attempt.current);
      const created = await api.post<PaymentOrder>("/billing/orders", {
        ...(kind === "membership"
          ? { plan_id: product.id }
          : { pack_id: product.id }),
        provider_id: provider.id,
        idempotency_key: attempt.current.key,
        expected_amount_minor: paymentQuote.amount_minor,
        expected_currency: paymentQuote.currency,
        expected_credits: product.credits,
        expected_membership_days: days,
      });
      finishAttempt(selection);
      qc.setQueryData([...scope, "order", created.id], created);
      attempt.current = null;
      setCheckoutOpen(false);
      setOffset(0);
      selectOrder(created.id);
      void qc.invalidateQueries({ queryKey: [...scope, "orders"] });
      void qc.invalidateQueries({ queryKey: [...scope, "catalog"] });
    } catch (e) {
      if (
        e instanceof ApiError &&
        e.code === "PAYMENT_QUOTE_CHANGED"
      ) {
        // Keep the rejected channel selected so a disappearing quote cannot
        // silently switch the next payment to a different currency.
        setProvider(provider.id);
        setQuoteNeedsRefresh(true);
        finishAttempt(selection);
        attempt.current = null;
        await refreshPaymentQuote();
        return;
      }
      setError(
        e instanceof Error
          ? e.message
          : uiText("billing:couldNotCreateTheOrderTryAgain"),
      );
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }

  async function checkOrder() {
    if (preview || !selectedOrder || checking) return;
    setChecking(true);
    setError("");
    try {
      const updated = await api.post<PaymentOrder>(
        `/billing/orders/${selectedOrder.id}/check`,
        {},
      );
      qc.setQueryData([...scope, "order", selectedOrder.id], updated);
      await refresh();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : uiText("billing:couldNotCheckPaymentTryAgain"),
      );
    } finally {
      setChecking(false);
    }
  }

  async function requestRefund() {
    if (preview || !selectedOrder || !reason.trim() || refundBusy) return;
    setRefundBusy(true);
    setRefundError("");
    try {
      const selection = selectedOrder.id + ":" + reason.trim();
      if (refundAttempt.current?.selection !== selection)
        refundAttempt.current = { selection, key: crypto.randomUUID() };
      const updated = await api.post<PaymentOrder>(`/billing/orders/${selectedOrder.id}/refund-request`, {
        reason: reason.trim(),
        idempotency_key: refundAttempt.current.key,
      });
      refundAttempt.current = null;
      qc.setQueryData([...scope, "order", selectedOrder.id], updated);
      await refresh();
      setRefundOpen(false);
      setReason("");
    } catch (e) {
      setRefundError(
        e instanceof Error
          ? e.message
          : uiText("billing:couldNotRequestARefundTryAgain"),
      );
    } finally {
      setRefundBusy(false);
    }
  }

  async function cancelOrder() {
    if (
      preview ||
      !selectedOrder ||
      checking ||
      !selectedOrder.cancel_allowed ||
      selectedOrder.status !== "pending"
    )
      return;
    const cancellationMessage = selectedOrder.cancel_mode === "local"
      ? uiText("billing:stopPayingForThisOrderOnThisSiteExistingPayment")
      : uiText("billing:thePaymentProviderWillConfirmCancellationIfPaidItsPayment");
    if (
      !(await confirm({
        title: uiText("billing:cancelThisPaymentOrder"),
        message: cancellationMessage,
        confirmText: uiText("billing:confirmCancellation"),
      }))
    )
      return;
    setChecking(true);
    setError("");
    try {
      const updated = await api.post<PaymentOrder>(
        `/billing/orders/${selectedOrder.id}/cancel`,
        {},
      );
      qc.setQueryData([...scope, "order", selectedOrder.id], updated);
      await refresh();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : uiText("billing:cancellationCouldNotBeConfirmedCheckPaymentStatus"),
      );
    } finally {
      setChecking(false);
    }
  }

  const typeTabs = !preview && plans.length > 0 && packs.length > 0 && (
    <nav className="billing-type-tabs" aria-label={uiText("billing:purchaseType")}>
      {(["membership", "credits"] as const).map((value) => {
        return (
          <button key={value} type="button" disabled={busy}
            aria-pressed={kind === value}
            onClick={() => {
              setPurchaseKind(value);
              setProvider("");
              setError("");
            }}>
            {value === "membership" ? <Sparkles size={16} /> : <Coins size={16} />}
            {value === "membership" ? uiText("billing:memberships") : uiText("billing:pointsPacks")}
          </button>
        );
      })}
    </nav>
  );
  const paymentControls = (
    <div className="billing-purchase-bar">
      <h3>{uiText("billing:chooseAPaymentMethod")}</h3>
      <div
        className="billing-methods"
        role="group"
        aria-label={uiText("billing:chooseAPaymentMethod")}
      >
        {providers.map((item) => {
          const quote = billingPaymentQuote(product, item, kind === "membership");
          const priceId = `billing-method-price-${item.id}`;
          return (
            <button
              key={item.id}
              disabled={busy || catalog.isFetching}
              aria-label={item.name}
              aria-describedby={quote ? priceId : undefined}
              aria-pressed={provider?.id === item.id}
              className={provider?.id === item.id ? "is-selected" : ""}
              onClick={() => {
                setProvider(item.id);
                setError("");
              }}
            >
              {item.kind === "stripe" ? <CreditCard size={18} /> : <WalletCards size={18} />}
              <strong>{item.name}</strong>
              {quote && (
                <span id={priceId} className="billing-method-price">
                  {providers.some(other => other.currency !== item.currency) && quote.currency.toUpperCase() + " "}
                  {money(quote.amount_minor, quote.currency, locale)}
                </span>
              )}
              <span className="billing-provider-check" aria-hidden="true">
                {provider?.id === item.id && <Check size={12} strokeWidth={3} />}
              </span>
            </button>
          );
        })}
        {!providers.length && (
          <p className="billing-muted">
            {uiText("billing:noPaymentMethodIsAvailableForThisCurrencyChooseAnother")}
          </p>
        )}
      </div>
      <div className="billing-purchase-total">
        <div>
          <span>{uiText("billing:total")}</span>
          <strong>
            {paymentQuote
              ? money(paymentQuote.amount_minor, paymentQuote.currency, locale)
              : "—"}
          </strong>
          {paymentQuote?.converted && product && (
            <small className="billing-muted">
              {uiText("billing:planListPriceBilling")}
              {money(product.amount_minor, product.currency, locale)}
              {uiText("billing:paidInCny")}
            </small>
          )}
        </div>
        <Button
          disabled={
            busy ||
            catalog.isFetching ||
            quoteNeedsRefresh ||
            !paymentQuote ||
            !provider ||
            !product ||
            !catalog.data?.enabled ||
            preview
          }
          onClick={() => void createOrder()}
        >
          {busy ? uiText("billing:creating")
            : sameOrder?.status === "paid" ? uiText("billing:seeReceipt")
            : sameOrder ? uiText("billing:continueOrder")
            : uiText("billing:createPaymentOrder")}
          <ArrowRight size={16} />
        </Button>
      </div>
      {quoteNeedsRefresh && (
        <Button
          variant="outline"
          disabled={busy || catalog.isFetching}
          onClick={() => void refreshPaymentQuote()}
        >
          {uiText("billing:refreshPaymentAmount")}
        </Button>
      )}
    </div>
  );

  return (
    <div className="billing-shell">
      <header className="billing-topbar sticky-page-header">
        <Link to="/projects">
          <ArrowLeft size={17} />
          {uiText("billing:workspace")}
        </Link>
        {!preview && (
          <nav
            className="billing-section-nav"
            aria-label={uiText("billing:billingSections")}
          >
            {sections.map((value) => (
              <Link
                key={value}
                to={sectionUrl(value)}
                aria-current={section === value ? "page" : undefined}
                onClick={() => {
                  setCheckoutOpen(false);
                  setError("");
                }}
              >
                {sectionTitle(value)}
              </Link>
            ))}
          </nav>
        )}
        <AccountHeaderActions />
      </header>
      <main
        className="billing-page billing-consumer-page"
        data-section={section}
      >
        <header
          className={`billing-heading ${section === "purchase" ? "billing-purchase-hero" : ""}`}
        >
          <div>
            <h1>
              {section === "purchase"
                ? uiText(kind === "credits" ? "billing:topUpTitle" : "billing:chooseYourCreativePlan")
                : sectionTitle(section)}
            </h1>
            {section === "purchase" && (
              <p><ShieldCheck size={15} />{uiText(kind === "credits" ? "billing:fixedGrant" : "billing:noAutoRenew")}</p>
            )}
          </div>
          {account && section === "purchase" ? (
            <Link className="billing-account-link" to={sectionUrl("memberships")}>
              <span><Coins size={17} />{uiText("billing:creditBalance")}
                <strong>{points(account.balance + account.member_balance, locale)}</strong>
                <ChevronRight size={15} />
              </span>
              {account.next_expiry && <small>
                {uiText("billing:currentAsOf", { date: billingDate(account.next_expiry, locale) })}
              </small>}
            </Link>
          ) : section !== "purchase" && (
            <Button variant="outline" onClick={() => void refresh()}>
              <RefreshCw size={15} />{uiText("common:refresh")}
            </Button>
          )}
        </header>
        {preview && (
          <div className="billing-notice billing-preview-notice" role="status">
            <strong>{uiText("billing:adminPreview")}</strong>
            <p>
              {planPreview.data?.sample
                ? uiText("billing:samplePlansForPreviewOnlyPurchasesAreUnavailable")
                : uiText("billing:previewPlanPresentationWithoutCreatingPaymentOrders")}
            </p>
            <Link to="/admin/billing?tab=plans">{uiText("billing:backToPaymentManagement")}</Link>
          </div>
        )}
        {preview && !previewAllowed && (
          <BillingError
            error={
              uiText("billing:planPreviewIsAvailableToSuperAdministratorsOnly")
            }
            locale={locale}
          />
        )}
        {preview && planPreview.error && (
          <BillingError
            error={planPreview.error}
            retry={() => void planPreview.refetch()}
            locale={locale}
          />
        )}
        {!preview && section === "memberships" && (
          <>
            <section
              className="billing-wallet"
              aria-busy={wallet.isLoading}
              aria-label={uiText("billing:yourPoints")}
            >
              <div>
                <span>
                  <Coins size={18} />
                  {uiText("billing:availablePoints")}
                </span>
                <strong>
                  {walletTotal == null ? "—" : points(walletTotal, locale)}
                </strong>
                {wallet.data?.next_expiry && <small>
                  {uiText("billing:currentAsOf", { date: billingDate(wallet.data.next_expiry, locale) })}
                </small>}
              </div>
              <dl className="billing-wallet-breakdown">
                <div>
                  <dt>{uiText("billing:membershipCredits")}</dt>
                  <dd>{wallet.data ? points(wallet.data.member_balance ?? 0, locale) : "—"}</dd>
                </div>
                <div>
                  <dt>{uiText("billing:fixedCredits")}</dt>
                  <dd>{wallet.data ? points(wallet.data.available - (wallet.data.grant_available ?? 0), locale) : "—"}</dd>
                </div>
                <div>
                  <dt>{uiText("billing:giftBalance")}</dt>
                  <dd>{wallet.data ? points(wallet.data.grant_available ?? 0, locale) : "—"}</dd>
                </div>
                <div>
                  <dt>{uiText("billing:heldBalance")}</dt>
                  <dd>{wallet.data ? points(wallet.data.reserved + (wallet.data.member_reserved ?? 0), locale) : "—"}</dd>
                </div>
              </dl>
            </section>
            {wallet.error && (
              <BillingError
                error={wallet.error}
                retry={() => void wallet.refetch()}
                locale={locale}
              />
            )}


            <section
              className="billing-section"
              aria-label={uiText("billing:myMemberships")}
            >
              <div className="billing-section-heading">
                <h2>{uiText("billing:membershipBenefits")}</h2>
                {wallet.data?.purchase_enabled && (
                  <Link className={buttonVariants({ variant: "outline", size: "sm" })} to={sectionUrl("purchase")}>
                    {uiText("billing:compareOffers")}<ArrowRight size={14} />
                  </Link>
                )}
              </div>
              {memberships.isLoading && (
                <p className="billing-empty" role="status">
                  {uiText("billing:loadingMemberships")}
                </p>
              )}
              {memberships.error && (
                <BillingError
                  error={memberships.error}
                  retry={() => void memberships.refetch()}
                  locale={locale}
                />
              )}
              {memberships.data?.length === 0 && (
                <p className="billing-empty">
                  {uiText("billing:noMembershipsYet")}
                </p>
              )}
              {memberships.data && (
                <BillingMemberships terms={memberships.data} locale={locale} onViewOrder={selectOrder} />
              )}
              {memberships.data &&
                (membershipOffset > 0 || memberships.data.length >= 100) && (
                  <div className="billing-pagination">
                    <Button
                      variant="outline"
                      disabled={
                        membershipOffset === 0 || memberships.isFetching
                      }
                      onClick={() =>
                        setMembershipOffset(Math.max(0, membershipOffset - 100))
                      }
                    >
                      {uiText("common:previous")}
                    </Button>
                    <span>
                      {uiText("billing:pageValue", { value: Math.floor(membershipOffset / 100) + 1 })}
                    </span>
                    <Button
                      variant="outline"
                      disabled={
                        memberships.data.length < 100 || memberships.isFetching
                      }
                      onClick={() =>
                        setMembershipOffset(membershipOffset + 100)
                      }
                    >
                      {uiText("common:next")}
                    </Button>
                  </div>
                )}
            </section>
            <ProjectUsage
              projectId={projectId}
              userId={me?.user.id}
              locale={locale}
              onSelect={(value) => {
                const next = new URLSearchParams(params);
                if (value) next.set("project", value);
                else next.delete("project");
                setParams(next, { replace: true });
              }}
            />
          </>
        )}
        {section === "purchase" && (
          <>
            {!preview && catalog.error && (
              <BillingError
                error={!preview && catalog.error}
                retry={() => void catalog.refetch()}
                locale={locale}
              />
            )}
            {(preview ? planPreview.isLoading : catalog.isLoading) && (
              <p className="billing-empty" role="status">
                {uiText("billing:loadingPlans")}
              </p>
            )}
            {!!recoverable.length && !orderId && (
              <div className="billing-recover" aria-label={uiText("billing:recentCheckout")}>
                {recoverable.map((item) => (
                  <button type="button" key={item.id} onClick={() => selectOrder(item.id)}>
                    <Clock3 size={16} />
                    <span>{item.pack_name} · {money(item.amount_minor, item.currency, locale)}</span>
                    <strong>{item.status === "pending" ? uiText("billing:continueOrder") : uiText("billing:seeReceipt")}</strong>
                    <ChevronRight size={16} />
                  </button>
                ))}
              </div>
            )}
            {!preview && catalog.data && !catalog.data.enabled && (
              <section className="billing-paused">
                <WalletCards size={30} />
                <h2>{uiText("billing:checkoutClosed")}</h2>
                <p>{uiText("billing:purchasesAreCurrentlyUnavailableYourPointsAndOrderHistoryRemain")}</p>
                <div>
                  {previewAllowed && <Link to="/billing?preview=1">
                    {uiText("billing:administrativePreview")}<ArrowRight size={15} />
                  </Link>}
                  <Button variant="outline" onClick={() => void refresh()}>
                    <RefreshCw size={15} />{uiText("common:refresh")}
                  </Button>
                </div>
              </section>
            )}
            {(preview ? previewAllowed && !!planPreview.data : catalog.data?.enabled) && (
              <section className="billing-purchase-section">
                {kind === "membership" && plans.length ? (
                  <BillingPlanCards
                    plans={plans} preview={preview} tabs={typeTabs}
                    selected={checkoutOpen ? planId : undefined}
                    busy={busy || catalog.isFetching} locale={locale} renewals={account?.renew_after}
                    onSelect={(id) => {
                      setPlan(id);
                      setProvider("");
                      setError("");
                      setCheckoutOpen(true);
                    }}
                  />
                ) : kind === "credits" && packs.length ? (
                  <>
                    <div className="billing-store-controls">{typeTabs}</div>
                    <div className="billing-pack-store">
                      <div
                        className="billing-packs"
                        role="group"
                        aria-label={uiText("billing:chooseAPointsPack")}
                      >
                        {packs.map((item) => {
                          const perHundred = unitPrice(item, locale);
                          return (
                          <button
                            key={item.id}
                            className={`billing-pack ${pack?.id === item.id ? "is-selected" : ""}`}
                            aria-pressed={pack?.id === item.id}
                            disabled={busy}
                            onClick={() => {
                              setPack(item.id);
                              setProvider("");
                              setError("");
                            }}
                          >
                            <div className="billing-row">
                              <span>{item.name}</span>
                              {pack?.id === item.id && <Check size={17} />}
                            </div>
                            <strong>
                              {points(item.credits, locale)}{" "}
                              <small>{uiText("billing:credits")}</small>
                            </strong>
                            {perHundred && <span className="billing-unit-price">
                              {uiText("billing:rateForHundred", { value: perHundred })}
                            </span>}
                            {item.description && <p>{item.description}</p>}
                            <span className="billing-pack-price">
                              {money(item.amount_minor, item.currency, locale)}
                            </span>
                          </button>
                          );
                        })}
                      </div>

                      <section className="billing-pack-payment">
                        <div className="billing-pack-summary">
                          <span><Coins size={17} />{uiText("billing:fixedCredits")}</span>
                          {pack ? <h2>{points(pack.credits, locale)} {uiText("billing:credits")}</h2>
                            : <p role="alert">{uiText("billing:chooseAPointsPack")}</p>}
                        </div>
                        {paymentControls}
                      </section>
                    </div>
                  </>
                ) : (
                  <p className="billing-empty">{uiText("billing:noMembershipPlansAreAvailableYet")}</p>
                )}
                {(plans.length > 0 || packs.length > 0) && (
                  <section className="billing-questions">
                    <h2>{uiText("billing:creditsGuide")}</h2>
                    {([
                      ["billing:pointsHowMuch", "billing:pointsHowMuchBody"],
                      ["billing:termQuestion", "billing:termAnswer"],
                      ["billing:helpRefund", "billing:helpRefundBody"],
                    ] as const).filter(([key]) => plans.length || key !== "billing:termQuestion")
                      .map(([title, copy], index) => (
                      <details key={title}>
                        <summary>{uiText(title)}<ChevronDown size={17} /></summary>
                        <p>{uiText(copy)}{index === 0 && <> {uiText("billing:spendPriority")}</>}</p>
                      </details>
                    ))}
                  </section>
                )}
              </section>
            )}
            {error && !orderId && !checkoutOpen && (
              <BillingError error={error} locale={locale} />
            )}
          </>
        )}
        {!preview && section === "activity" && (
          <BillingActivity key={me?.user.id} userId={me?.user.id} onViewOrder={selectOrder} />
        )}
        {!preview && section === "orders" && (
            <section className="billing-section">
              <div className="billing-section-heading">
                <h2>{uiText("billing:paymentOrders")}</h2>
                <span>{orders.data?.length ?? "—"}</span>
              </div>
              {orders.error && (
                <BillingError
                  error={orders.error}
                  retry={() => void orders.refetch()}
                  locale={locale}
                />
              )}
              {orders.isLoading && (
                <p className="billing-empty" role="status">
                  {uiText("billing:loadingOrders")}
                </p>
              )}
              {orders.data?.length === 0 && (
                <p className="billing-empty">
                  {uiText("billing:noPaymentOrdersYet")}
                </p>
              )}
              <div className="billing-orders">
                {orders.data?.map((item) => (
                  <button
                    className="billing-order-row"
                    key={item.id}
                    onClick={() => selectOrder(item.id)}
                  >
                    <div>
                      <strong>{item.pack_name}</strong>
                      <small>
                        {item.type === "membership"
                          ? uiText("billing:membership")
                          : uiText("billing:credits")}{" "}
                        · {billingDate(item.created_at, locale)} ·{" "}
                        {item.provider_name}
                      </small>
                    </div>
                    <div>
                      <strong>
                        {money(item.amount_minor, item.currency, locale)}
                      </strong>
                      <span className={`billing-status is-${item.status}`}>
                        {paymentOrderLabel(item, locale)}
                      </span>
                      {item.refunds.length > 0 && ["failed", "rejected"].includes(item.refunds[0].status) && (
                        <small>{refundLabel(item.refunds[0].status, locale)}</small>
                      )}
                    </div>
                    <ArrowRight size={16} />
                  </button>
                ))}
              </div>
              {orders.data && (offset > 0 || orders.data.length >= 50) && (
                <div className="billing-pagination">
                  <Button
                    variant="outline"
                    disabled={offset === 0 || orders.isFetching}
                    onClick={() => setOffset(Math.max(0, offset - 50))}
                  >
                    {uiText("common:previous")}
                  </Button>
                  <span>
                    {uiText("billing:pageValue", { value: Math.floor(offset / 50) + 1 })}
                  </span>
                  <Button
                    variant="outline"
                    disabled={orders.data.length < 50 || orders.isFetching}
                    onClick={() => setOffset(offset + 50)}
                  >
                    {uiText("common:next")}
                  </Button>
                </div>
              )}
            </section>
        )}
      </main>
      <Modal
        open={checkoutOpen && (preview || !orderId) && !!product}
        onClose={() => {
          if (!busy) setCheckoutOpen(false);
        }}
        title={
          preview
            ? uiText("billing:planPreview")
            : uiText("billing:confirmPayment")
        }
        width={560}
      >
        {product && (
          <div className="billing-confirm-order">
            <section className="billing-confirm-summary">
              <h2><Sparkles size={19} />{product.name}</h2>
              <dl className="billing-details">
                {plan && (
                  <div>
                    <dt>{uiText("billing:purchasedTerm")}</dt>
                    <dd>{membershipPurchaseDuration(plan, locale)}
                      {plan.duration_unit === "month" && plan.duration > 1 &&
                        <> · {membershipTermDays(plan)} {uiText("billing:days")}</>}
                    </dd>
                  </div>
                )}
                <div>
                  <dt>{uiText("billing:termAllowanceBillingorderdetail")}</dt>
                  <dd>{points(product.credits, locale)} {uiText("billing:credits")}</dd>
                </div>
                {preview && (
                  <div>
                    <dt>{uiText("billing:planPrice")}</dt>
                    <dd>{money(product.amount_minor, product.currency, locale)}</dd>
                  </div>
                )}
              </dl>
            </section>
            <p className="billing-muted">
              {account?.renew_after[product.id]
                ? uiText("billing:startingAt", { date: billingDate(account.renew_after[product.id], locale) })
                : uiText("billing:payForTheFullTermOnceAllTermPointsAre")}
            </p>
            {preview ? (
              <div className="billing-actions">
                <Button
                  variant="outline"
                  onClick={() => setCheckoutOpen(false)}
                >
                  {uiText("shots.close")}
                </Button>
              </div>
            ) : (
              <>
                {error && <BillingError error={error} locale={locale} />}
                {paymentControls}
              </>
            )}
          </div>
        )}
      </Modal>
      <Modal
        open={!!orderId && !preview}
        onClose={() => selectOrder(null)}
        title={uiText("billing:orderDetails")}
        width={560}
      >
        {order.isLoading && (
          <p role="status">{uiText("billing:loadingOrder")}</p>
        )}
        {order.error && (
          <BillingError
            error={order.error}
            retry={() => void order.refetch()}
            locale={locale}
          />
        )}
        {error && <BillingError error={error} locale={locale} />}
        {selectedOrder && (
          <BillingOrderDetail
            order={selectedOrder}
            locale={locale}
            busy={checking}
            onCheck={() => void checkOrder()}
            checkout
          >
            {selectedOrder.status === "pending" &&
              selectedOrder.cancel_allowed && (
                <Button
                  variant="ghost"
                  disabled={checking}
                  onClick={() => void cancelOrder()}
                >
                  {uiText("billing:cancelOrder")}
                </Button>
              )}
            {canRefund && !refundOpen && (
              <Button
                variant="ghost"
                onClick={() => {
                  setRefundOpen(true);
                  setRefundError("");
                }}
              >
                {uiText("billing:requestRefund")}
              </Button>
            )}
            {!refundOpen && selectedOrder.status === "completed" && (
              <Link
                className={buttonVariants()}
                to={sectionUrl("memberships")}
                onClick={() => setError("")}
              >
                {uiText("billing:viewBalance")}<ArrowRight size={15} />
              </Link>
            )}
          </BillingOrderDetail>
        )}
        {refundOpen && selectedOrder && (
          <form
            className="billing-refund-form"
            onSubmit={(e) => {
              e.preventDefault();
              void requestRefund();
            }}
          >
            <h3>{uiText("billing:requestRefund")}</h3>
            <p>
              {selectedOrder.type === "membership"
                ? uiText("billing:onlyAnUnusedMembershipIsEligibleForAFullRefund")
                : uiText("billing:anAdministratorWillReviewYourRequestTheCorrespondingPointsWill")}
            </p>
            <label>
              {uiText("billing:reason")}
              <textarea
                autoFocus
                required
                maxLength={500}
                value={reason}
                disabled={refundBusy}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            {refundError && <BillingError error={refundError} locale={locale} />}
            <div className="billing-actions">
              <Button
                type="button"
                variant="ghost"
                disabled={refundBusy}
                onClick={() => setRefundOpen(false)}
              >
                {uiText("common.cancel")}
              </Button>
              <Button disabled={refundBusy || !reason.trim()}>
                {refundBusy
                  ? uiText("billing:submitting")
                  : uiText("billing:submitRefundRequest")}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}

function ProjectUsage({ projectId, userId, locale, onSelect }: {
  projectId: string;
  userId?: string;
  locale: Lang;
  onSelect: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const projects = useQuery({
    queryKey: ["projects", "billing", userId],
    queryFn: ({ signal }) => api.get<Project[]>("/projects", { signal }),
    enabled: !!userId,
  });
  const overview = useQuery({
    queryKey: ["quota", projectId, userId, "overview"],
    queryFn: ({ signal }) => api.get<{
      project_name: string;
      project: Quota | null;
      member: Quota | null;
    }>(`/projects/${encodeURIComponent(projectId)}/quota/overview`, { signal }),
    enabled: !!projectId && !!userId,
  });
  const format = new Intl.NumberFormat(formatLocale(locale), { maximumFractionDigits: 2 });
  return (
    <section className="billing-section" aria-label={uiText("billing:projectUsage", { lng: locale })}>
      <div className="billing-section-heading flex-wrap gap-3">
        <h2>{uiText("billing:projectUsage", { lng: locale })}</h2>
        <StudioSelect aria-label={uiText("shell.selectProject", { lng: locale })} className="max-w-full sm:max-w-72" value={projectId} onValueChange={onSelect}>
          <option value="">{uiText("shell.selectProject", { lng: locale })}</option>
          {projectId && !projects.data?.some((project) => project.id === projectId) && (
            <option value={projectId}>{overview.data?.project_name ?? (uiText("shell.currentProject", { lng: locale }))}</option>
          )}
          {projects.data?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </StudioSelect>
      </div>
      {projects.error && <BillingError error={projects.error} retry={() => void projects.refetch()} locale={locale} />}
      {overview.error && <BillingError error={overview.error} retry={() => void overview.refetch()} locale={locale} />}
      {projectId && overview.isLoading && <p role="status">{uiText("billing:loadingProjectUsage", { lng: locale })}</p>}
      {!projectId && projects.data?.length === 0 && <p className="billing-muted">
        {uiText("billing:projectUsageAppearsHereAfterYouJoinAProject", { lng: locale })}
      </p>}
      {overview.data && (
        <>
          <dl className="billing-details">
            {([
              [uiText("billing:projectLimit", { lng: locale }), overview.data.project],
              [uiText("billing:myProjectLimit", { lng: locale }), overview.data.member],
            ] as const).map(([label, quota]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{quota?.blocked ? (uiText("billing:paused", { lng: locale })) : quota?.limit_cost ? format.format(quota.limit_cost) : (uiText("billing:unlimited", { lng: locale }))}</dd>
                {quota && <small className="billing-muted">{uiText("billing:used", { lng: locale })}{format.format(quota.used_cost)}</small>}
              </div>
            ))}
          </dl>
          <p className="billing-muted">{uiText("billing:usageLimitsApplyToThisProjectPlatformGenerationUsesPoints", { lng: locale })}</p>
        </>
      )}
    </section>
  );
}

export function BillingError({
  error,
  retry,
  locale = currentLanguage(),
}: {
  error: unknown;
  retry?: () => void;
  locale?: Lang;
}) {
  const { t: uiText } = useI18n();
  const text = error instanceof Error ? error.message : String(error);
  return (
    <div role="alert" className="billing-error">
      <span>{text}</span>
      {retry && (
        <Button variant="outline" onClick={retry}>
          {uiText("common:retry", { lng: locale })}
        </Button>
      )}
    </div>
  );
}
