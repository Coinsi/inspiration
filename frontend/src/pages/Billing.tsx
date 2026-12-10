import { message as uiText, formatLocale, currentLanguage, type Lang } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Check, Coins, RefreshCw } from "lucide-react";
import { AccountHeaderActions } from "@/components/AccountMenu";
import { BillingOrderDetail } from "@/components/BillingOrderDetail";
import { BillingMemberships } from "@/components/BillingMemberships";
import { BillingPlanCards } from "@/components/BillingPlanCards";
import { Button } from "@/components/ui/button";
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
  paymentOrderLabel,
  points,
  refundLabel,
  type BillingCatalog,
  type CreditWallet,
  type PaymentOrder,
  type MembershipTerm,
} from "@/lib/billing";
import "./billing.css";

const entryNames: Record<string, string> = {
  get purchase() { return uiText("billing:pointsPurchase"); },
  get recharge() { return uiText("billing:pointsCreditedBilling"); },
  get credit() { return uiText("billing:pointsCreditedBilling"); },
  get reserve() { return uiText("billing:pointsReserved"); },
  get release() { return uiText("billing:reservationReleased"); },
  get consume() { return uiText("billing:pointsUsed"); },
  get capture() { return uiText("billing:pointsUsed"); },
  get refund() { return uiText("billing:refundAdjustment"); },
  get refund_reserve() { return uiText("billing:pointsHeldForRefund"); },
  get refund_settle() { return uiText("billing:refundPointsSettled"); },
  get refund_release() { return uiText("billing:refundHoldReleased"); },
  get adjustment() { return uiText("billing:pointsAdjustment"); },
  get welcome_grant() { return uiText("billing:welcomePoints"); },
  get admin_grant() { return uiText("billing:pointsGrantedByAdministrator"); },
  get admin_revoke() { return uiText("billing:giftPointsReclaimedByAdministrator"); },
};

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
    (requestedSection === "memberships" || requestedSection === "orders")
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
  const catalog = useQuery({
    queryKey: [...scope, "catalog"],
    queryFn: ({ signal }) =>
      api.get<BillingCatalog>("/billing/catalog", { signal }),
    enabled: !preview,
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
    refetchInterval: (query) =>
      query.state.data?.some(
        (o) => o.status === "pending" || o.status === "paid",
      )
        ? 5000
        : false,
  });
  const order = useQuery({
    queryKey: [...scope, "order", orderId],
    queryFn: ({ signal }) =>
      api.get<PaymentOrder>(`/billing/orders/${encodeURIComponent(orderId!)}`, {
        signal,
      }),
    enabled: !!orderId && !preview,
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "pending" || status === "paid" ? 3000 : false;
    },
  });
  const wallet = useQuery({
    queryKey: [...scope, "wallet"],
    queryFn: ({ signal }) =>
      api.get<CreditWallet>("/billing/wallet", { signal }),
    enabled: !preview && section !== "purchase",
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
  useEffect(() => {
    if (preview) return;
    void qc.invalidateQueries({ queryKey: ["billing", me?.user.id, "wallet"] });
    void qc.invalidateQueries({
      queryKey: ["billing", me?.user.id, "memberships"],
    });
  }, [qc, me?.user.id, orders.dataUpdatedAt, order.data?.status, preview]);
  const packs = catalog.data?.packs.filter((p) => p.active) ?? [];
  const plans = (
    preview ? (planPreview.data?.plans ?? []) : (catalog.data?.plans ?? [])
  )
    .filter((p) => preview || p.active)
    .sort((a, b) => a.sort_order - b.sort_order);
  const kind = preview ? "membership" : purchaseKind;
  const pack = packs.find((p) => p.id === packId) ?? packs[0];
  const plan = plans.find((p) => p.id === planId);
  const product = kind === "membership" ? plan : pack;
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
  const selectedOrder = order.data;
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
  }

  async function refresh() {
    if (preview) {
      if (previewAllowed) await planPreview.refetch();
      return;
    }
    await qc.invalidateQueries({ queryKey: scope });
    if (projectId) await qc.invalidateQueries({ queryKey: ["quota", projectId] });
  }

  function sectionUrl(value: "purchase" | "memberships" | "orders") {
    const next = new URLSearchParams(params);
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
    inflight.current = true;
    setBusy(true);
    setError("");
    const selection = `${kind}:${product.id}:${provider.id}`;
    if (attempt.current?.selection !== selection) {
      attempt.current = { selection, key: crypto.randomUUID() };
    }
    try {
      const created = await api.post<PaymentOrder>("/billing/orders", {
        ...(kind === "membership"
          ? { plan_id: product.id }
          : { pack_id: product.id }),
        provider_id: provider.id,
        idempotency_key: attempt.current.key,
        ...(paymentQuote.converted
          ? { expected_amount_minor: paymentQuote.amount_minor }
          : {}),
      });
      qc.setQueryData([...scope, "order", created.id], created);
      attempt.current = null;
      setCheckoutOpen(false);
      setOffset(0);
      selectOrder(created.id);
      await refresh();
    } catch (e) {
      if (
        paymentQuote.converted &&
        e instanceof ApiError &&
        e.code === "PAYMENT_QUOTE_CHANGED"
      ) {
        // Keep the rejected channel selected so a disappearing quote cannot
        // silently switch the next payment to a different currency.
        setProvider(provider.id);
        setQuoteNeedsRefresh(true);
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
      await api.post(`/billing/orders/${selectedOrder.id}/refund-request`, {
        reason: reason.trim(),
      });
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

  const paymentControls = (
    <div className="billing-purchase-bar">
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
              aria-describedby={quote && kind === "membership" ? priceId : undefined}
              aria-pressed={provider?.id === item.id}
              className={provider?.id === item.id ? "is-selected" : ""}
              onClick={() => {
                setProvider(item.id);
                setError("");
              }}
            >
              {item.name}
              {quote && kind === "membership" && (
                <span id={priceId} className="billing-method-price">
                  {quote.currency.toUpperCase()}{" "}
                  {money(quote.amount_minor, quote.currency, locale)}
                </span>
              )}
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
          {busy
            ? uiText("billing:creating")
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
                ? uiText("billing:chooseYourCreativePlan")
                : section === "memberships"
                  ? uiText("billing:myMemberships")
                  : uiText("billing:orderHistory")}
            </h1>
            <p>
              {section === "purchase"
                ? uiText("billing:chooseWhatYouNeedPayForEachTermSeparately")
                : section === "memberships"
                  ? uiText("billing:viewMembershipTermsAllowancesAndPermanentPoints")
                  : uiText("billing:trackPaymentsRefundsAndPointsActivity")}
            </p>
          </div>
          <Button variant="outline" onClick={() => void refresh()}>
            <RefreshCw size={15} />
            {uiText("common:refresh")}
          </Button>
        </header>
        {preview ? (
          <div className="billing-notice billing-preview-notice" role="status">
            <strong>{uiText("billing:adminPreview")}</strong>
            <p>
              {planPreview.data?.sample
                ? uiText("billing:samplePlansForPreviewOnlyPurchasesAreUnavailable")
                : uiText("billing:previewPlanPresentationWithoutCreatingPaymentOrders")}
            </p>
            <Link to="/admin/billing">
              {uiText("billing:backToPaymentManagement")}
            </Link>
          </div>
        ) : (
          <nav
            className="billing-section-nav"
            aria-label={uiText("billing:billingSections")}
          >
            {(["purchase", "memberships", "orders"] as const).map((value) => (
              <Link
                key={value}
                to={sectionUrl(value)}
                aria-current={section === value ? "page" : undefined}
                onClick={() => {
                  setCheckoutOpen(false);
                  setError("");
                }}
              >
                {value === "purchase"
                  ? uiText("billing:buyPlans")
                  : value === "memberships"
                    ? uiText("billing:myMemberships")
                    : uiText("billing:orderHistory")}
              </Link>
            ))}
          </nav>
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
                  {wallet.data ? points(wallet.data.available, locale) : "—"}
                </strong>
                {wallet.data?.grant_available != null && (
                  <small>
                    {uiText("billing:valueGiftPointsIncluded", { value: points(wallet.data.grant_available, locale) })}
                  </small>
                )}
              </div>
              <div>
                <span>{uiText("billing:reservedPoints")}</span>
                <strong>
                  {wallet.data ? points(wallet.data.reserved, locale) : "—"}
                </strong>
                <small>
                  {uiText("billing:heldForPendingTasksOrRefunds")}
                </small>
              </div>
            </section>
            {wallet.error && (
              <BillingError
                error={wallet.error}
                retry={() => void wallet.refetch()}
                locale={locale}
              />
            )}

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

            <section
              className="billing-section"
              aria-label={uiText("billing:myMemberships")}
            >
              <div className="billing-section-heading">
                <h2>{uiText("billing:membershipBenefits")}</h2>
              </div>
              <p className="billing-muted billing-membership-note">
                {uiText("billing:membershipPointsApplyOnlyDuringTheirTermAndRemainSeparate")}
              </p>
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
                <BillingMemberships terms={memberships.data} locale={locale} />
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
            {!preview && catalog.data && !catalog.data.enabled && (
              <p className="billing-notice">
                {uiText("billing:purchasesAreCurrentlyUnavailableYourPointsAndOrderHistoryRemain")}
              </p>
            )}
            {(preview
              ? previewAllowed && !!planPreview.data
              : catalog.data?.enabled) && (
              <section className="billing-section billing-purchase-section">
                {!preview && (
                  <nav
                    className="billing-tabs"
                    aria-label={uiText("billing:purchaseType")}
                  >
                    {(["membership", "credits"] as const).map((value) => (
                      <button
                        key={value}
                        disabled={busy}
                        aria-current={kind === value ? "page" : undefined}
                        onClick={() => {
                          setPurchaseKind(value);
                          setProvider("");
                          setError("");
                        }}
                      >
                        {value === "membership"
                          ? uiText("billing:memberships")
                          : uiText("billing:pointsPacks")}
                      </button>
                    ))}
                  </nav>
                )}
                {kind === "membership" && (
                  <p className="billing-muted billing-membership-note">
                    {uiText("billing:useMembershipPointsForPlatformImageAndVideoGenerationBefore")}
                  </p>
                )}
                {(kind === "membership" ? plans.length : packs.length) ? (
                  <>
                    {kind === "membership" ? (
                      <BillingPlanCards
                        plans={plans}
                        preview={preview}
                        selected={planId || undefined}
                        busy={busy}
                        locale={locale}
                        onSelect={(id) => {
                          setPlan(id);
                          setProvider("");
                          setError("");
                          setCheckoutOpen(true);
                        }}
                      />
                    ) : (
                      <div
                        className="billing-packs"
                        role="group"
                        aria-label={uiText("billing:chooseAPointsPack")}
                      >
                        {packs.map((item) => (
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
                            {item.description && <p>{item.description}</p>}
                            <span className="billing-pack-price">
                              {money(item.amount_minor, item.currency, locale)}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    {kind === "credits" && paymentControls}
                  </>
                ) : (
                  <p className="billing-empty">
                    {kind === "membership"
                      ? uiText("billing:noMembershipPlansAreAvailableYet")
                      : uiText("billing:noPointsPacksAreAvailableYet")}
                  </p>
                )}
              </section>
            )}
            {error && !orderId && !checkoutOpen && (
              <BillingError error={error} locale={locale} />
            )}
          </>
        )}
        {!preview && section === "orders" && (
          <>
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
                      {item.refunds.length > 0 && (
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
            <section className="billing-section">
              <div className="billing-section-heading">
                <h2>{uiText("billing:pointsActivity")}</h2>
                <span>{uiText("billing:latest50Entries")}</span>
              </div>
              {wallet.isLoading && (
                <p className="billing-empty" role="status">
                  {uiText("billing:loadingPointsActivity")}
                </p>
              )}
              {wallet.error && (
                <BillingError error={wallet.error} retry={() => void wallet.refetch()} locale={locale} />
              )}
              {wallet.data?.entries.length === 0 && (
                <p className="billing-empty">
                  {uiText("billing:noPointsActivityYet")}
                </p>
              )}
              <div className="billing-ledger">
                {wallet.data?.entries.map((entry) => (
                  <div key={entry.id}>
                    <div>
                      <strong>
                        {entryNames[entry.kind] ??
                          (uiText("billing:pointsUpdate"))}
                      </strong>
                      <small>{billingDate(entry.created_at, locale)}</small>
                    </div>
                    <div>
                      <strong>
                        {entry.available_delta > 0 ? "+" : ""}
                        {points(entry.available_delta, locale)}
                      </strong>
                      {entry.reserved_delta !== 0 && (
                        <small>
                          {uiText("billing:reservedBilling")}
                          {entry.reserved_delta > 0 ? "+" : ""}
                          {points(entry.reserved_delta, locale)}
                        </small>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </>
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
            <h2>{product.name}</h2>
            <dl className="billing-details">
              {plan && (
                <div>
                  <dt>{uiText("billing:purchasedTerm")}</dt>
                  <dd>{membershipPurchaseDuration(plan, locale)}</dd>
                </div>
              )}
              <div>
                <dt>{uiText("billing:termAllowanceBillingorderdetail")}</dt>
                <dd>{points(product.credits, locale)}</dd>
              </div>
              {preview && (
                <div>
                  <dt>{uiText("billing:planPrice")}</dt>
                  <dd>{money(product.amount_minor, product.currency, locale)}</dd>
                </div>
              )}
            </dl>
            <p className="billing-muted">
              {uiText("billing:payForTheFullTermOnceAllTermPointsAre")}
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
            {canRefund && (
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
      {!projectId && !projects.isPending && !projects.error && <p className="billing-muted">
        {projects.data?.length ? (uiText("billing:selectAProjectToSeeItsLimitAndYours", { lng: locale }))
          : (uiText("billing:projectUsageAppearsHereAfterYouJoinAProject", { lng: locale }))}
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
