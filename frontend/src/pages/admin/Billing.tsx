import { Stamp } from "./DeskUI";
import { useI18n } from "@/lib/i18n";
import { message as uiText, localizedData, currentLanguage } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Plus, RefreshCw, ShieldCheck } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { financePath, isOrderQueue, issueLabel, queueLabel, type Operations } from "@/lib/billingFinance";
import {
  billingCurrencies,
  currencyDecimals,
  decimalAmount,
  money,
  orderLabel,
  paymentOrderLabel,
  parseMinor,
  points,
  providerConfigDefaults,
  refundLabel,
  type BillingSettings,
  type CreditPack,
  type PaymentOrder,
  type PaymentProvider,
  type PaymentProviderType,
  type PaymentRefund,
} from "@/lib/billing";
import { BillingOrderDetail } from "@/components/BillingOrderDetail";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { useConfirm } from "@/components/ui/confirm";
import { Empty, ErrorNotice, Heading, Loading } from "./shared";
import { useAdminUnsaved } from "./navigation";
import { Reservations } from "./BillingReservations";
import { BillingPlans } from "./BillingPlans";
import { BillingFinance, OperationsNotice } from "./BillingFinance";
import "../billing.css";

type Tab =
  | "orders"
  | "finance"
  | "plans"
  | "packs"
  | "providers"
  | "settings"
  | "reservations";
const getTabs = localizedData((): [Tab, string][] => ([
  ["orders", uiText("administration:orderAndRefunds")],
  ["finance", uiText("billing:financeTab")],
  ["plans", uiText("administration:membershipPlan")],
  ["packs", uiText("administration:pointsPack")],
  ["providers", uiText("administration:paymentChannels")],
  ["settings", uiText("administration:paymentSettings")],
  ["reservations", uiText("administration:pointsReservation")],
]));

export default function AdminBilling() {
  const { t: uiText } = useI18n();
  const { me } = useAuth();
  const allowed =
    me?.user.is_platform_admin &&
    (me.user.platform_role == null || me.user.platform_role === "super");
  if (!allowed)
    return (
      <div className="admin-denied">
        <ShieldCheck size={32} />
        <h1>{uiText("administration:paymentManagementIsAvailableOnlyToSuperAdministrators")}</h1>
        <Link to="/admin">{uiText("administration:returnToManagementOverview")}</Link>
      </div>
    );
  return <BillingManager viewerId={me.user.id} />;
}

function BillingManager({ viewerId }: { viewerId: string }) {
  const { t: uiText } = useI18n();
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => getTabs().find(([key]) => params.get("tab") === key)?.[0] ?? "orders");
  const [editPack, setEditPack] = useState<CreditPack | "new" | null>(null);
  const [editProvider, setEditProvider] = useState<
    PaymentProvider | "new" | null
  >(null);
  const [selected, select] = useState<string | null>(null);
  const [filter, setFilter] = useState(() => {
    const queue = params.get("attention") ?? "";
    return isOrderQueue(queue) ? queue : "";
  });
  const [search, setSearch] = useState(params.get("order") ?? "");
  const [searchTerm, setSearchTerm] = useState(params.get("order") ?? "");
  const [offset, setOffset] = useState(0);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const qc = useQueryClient();
  const confirm = useConfirm();
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchTerm(search.trim());
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const orderParams = new URLSearchParams({
    limit: "50",
    offset: String(offset),
  });
  if (searchTerm) orderParams.set("search", searchTerm);
  if (isOrderQueue(filter)) orderParams.set("attention", filter);
  else if (filter && filter !== "refund") orderParams.set("status", filter);
  if (filter === "refund") orderParams.set("refund_attention", "true");
  const ops = useQuery({
    queryKey: ["admin", "billing", "attention"],
    queryFn: ({ signal }) => api.get<Operations>(`${financePath}/attention`, { signal }),
    enabled: tab === "orders",
    refetchInterval: 60_000,
  });
  const orders = useQuery({
    queryKey: ["admin", "billing", "orders", orderParams.toString()],
    queryFn: ({ signal }) =>
      api.get<PaymentOrder[]>(`/admin/billing/orders?${orderParams}`, {
        signal,
      }),
    enabled: tab === "orders",
    placeholderData: (previous) => previous,
  });
  const packs = useQuery({
    queryKey: ["admin", "billing", "packs"],
    queryFn: ({ signal }) =>
      api.get<CreditPack[]>("/admin/billing/packs", { signal }),
    enabled: tab === "packs",
  });
  const providers = useQuery({
    queryKey: ["admin", "billing", "providers"],
    queryFn: ({ signal }) =>
      api.get<PaymentProvider[]>("/admin/billing/providers", { signal }),
    enabled: tab === "providers",
  });
  const types = useQuery({
    queryKey: ["admin", "billing", "types", currentLanguage()],
    queryFn: ({ signal }) =>
      api.get<PaymentProviderType[]>("/admin/billing/provider-types", {
        signal,
      }),
    select: (catalog) =>
      catalog.map((type) =>
        type.kind === "easypay" ? { ...type, name: uiText("administration:easyPay") } : type,
      ),
    enabled: tab === "providers",
  });
  const settings = useQuery({
    queryKey: ["admin", "billing", "settings"],
    queryFn: ({ signal }) =>
      api.get<BillingSettings>("/admin/billing/settings", { signal }),
    enabled: tab === "settings" || tab === "providers",
  });
  // A successful action can remove the order from a filtered list while its receipt is open.
  const inList = tab === "orders" && !orders.isPlaceholderData
    ? orders.data?.find((row) => row.id === selected) : undefined;
  const detail = useQuery({
    queryKey: ["admin", "billing", "detail", selected],
    enabled: !!selected && !inList,
    queryFn: async ({ signal }) => {
      const rows = await api.get<PaymentOrder[]>(
        `/admin/billing/orders?order_id=${encodeURIComponent(selected!)}&limit=1`, { signal },
      );
      return rows.find((row) => row.id === selected) ?? null;
    },
    staleTime: 15_000,
  });
  const order = inList ?? detail.data;
  const filtered = orders.data ?? [];

  async function refresh() {
    await qc.invalidateQueries({ queryKey: ["admin", "billing"] });
    await qc.invalidateQueries({ queryKey: ["billing"] });
  }
  async function action(
    path: string,
    confirmation?: string,
    body: unknown = {},
    message?: string,
  ) {
    if (busy) return false;
    if (
      confirmation &&
      !(await confirm({
        title: confirmation,
        message:
          message ??
          (path.endsWith("/reject")
            ? uiText("administration:ifYouRefuseNoRefundWillBeInitiatedTo")
            : order?.type === "membership"
              ? uiText("administration:uponApprovalAFullRefundWillBeSubmittedTo")
              : uiText("administration:afterApprovalARefundWillBeSubmittedToThePayment")),
        confirmText: uiText("administration:confirmExecution"),
        danger: true,
      }))
    )
      return false;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.post<PaymentOrder>(path, body);
      if (updated?.id) {
        qc.setQueryData(["admin", "billing", "detail", updated.id], updated);
        qc.setQueriesData<PaymentOrder[]>(
          { queryKey: ["admin", "billing", "orders"] },
          (current) =>
            current?.map((order) =>
              order.id === updated.id ? updated : order,
            ),
        );
      }
      await refresh();
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const currentQuery =
    tab === "orders"
      ? orders
      : tab === "packs"
        ? packs
        : tab === "providers"
          ? providers
          : settings;
  async function changeTab(next: Tab) {
    if (next === tab) return;
    if (
      settingsDirty &&
      !(await confirm({
        title: uiText("administration:areYouSureYouWantToAbandonTheUnsaved"),
        message: uiText("administration:theCurrentPaymentSettingsHaveNotBeenSaved"),
        confirmText: uiText("administration:discard"),
        danger: true,
      }))
    )
      return;
    setSettingsDirty(false);
    setTab(next);
    setParams(next === "orders" ? {} : { tab: next }, { replace: true });
    setError(null);
  }
  return (
    <div className="billing-admin">
      <Heading
        title={uiText("administration:paymentAndCredits")}
      >
        <Button variant="outline" onClick={() => void refresh()}>
          <RefreshCw size={15} />{uiText("common:refresh")}</Button>
      </Heading>
      <nav className="billing-tabs" aria-label={uiText("administration:paymentManagementCategory")}>
        {getTabs().map(([key, label]) => (
          <button
            key={key}
            aria-current={tab === key ? "page" : undefined}
            onClick={() => void changeTab(key)}
          >
            {label}
          </button>
        ))}
      </nav>
      {error != null && !selected && <ErrorNotice error={error} />}
      {tab !== "reservations" && tab !== "plans" && tab !== "finance" && currentQuery.error && (
        <ErrorNotice
          error={currentQuery.error}
          retry={() => void currentQuery.refetch()}
        />
      )}
      {tab !== "reservations" && tab !== "plans" && tab !== "finance" && currentQuery.isLoading && (
        <Loading />
      )}
      {tab === "reservations" && <Reservations />}
      {tab === "plans" && <BillingPlans />}
      {tab === "finance" && <BillingFinance
        onInspect={(queue, id) => {
          if (id) {
            setError(null);
            select(id);
            return;
          }
          setFilter(queue ?? "");
          setSearch("");
          setSearchTerm("");
          setOffset(0);
          setError(null);
          setTab("orders");
          setParams(queue ? { attention: queue } : {}, { replace: true });
        }}
      />}
      {tab === "orders" && ops.data && (
        <OperationsNotice data={ops.data} onOpen={() => void changeTab("finance")} />
      )}
      {tab === "orders" && orders.data && (
        <section className="admin-panel">
          <div className="billing-toolbar">
            <Input
              aria-label={uiText("administration:searchForOrderNumberOrUser")}
              placeholder={uiText("billing:orderSearch")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <StudioSelect
              aria-label={uiText("administration:orderStatus")}
              value={filter}
              onValueChange={(value) => {
                setFilter(value);
                setParams(isOrderQueue(value) ? { attention: value } : {}, { replace: true });
                setOffset(0);
              }}
            >
              <option value="">{uiText("administration:allStates")}</option>
              <option value="refund">{uiText("administration:refundProcessingRequired")}</option>
              {(["requests", "overdue", "orders"] as const).map((key) => (
                <option key={key} value={key}>{queueLabel(key)}</option>
              ))}
              {(
                [
                  "pending",
                  "paid",
                  "completed",
                  "failed",
                  "expired",
                  "cancelled",
                ] as const
              ).map((status) => (
                <option key={status} value={status}>
                  {status === "completed"
                    ? uiText("administration:completed")
                    : status === "paid"
                      ? uiText("administration:paidProcessing")
                      : orderLabel(status)}
                </option>
              ))}
            </StudioSelect>
          </div>
          {!!filtered.length && <OrderSummary rows={filtered} />}
          {filtered.length ? (
            <div className="admin-table-scroll">
              <table className="admin-resource-table" role="table" aria-label={uiText("administration:paymentOrders")}>
                <thead>
                  <tr>
                    <th>{uiText("administration:orderUser")}</th>
                    <th>{uiText("administration:plan")}</th>
                    <th>{uiText("administration:payment")}</th>
                    <th>{uiText("common:status")}</th>
                    <th>{uiText("administration:created")}</th>
                    <th>
                      <span className="sr-only">{uiText("common:actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <span className="ops-order-id" title={item.id}>#{item.id.slice(-8)}</span>
                        <small className="billing-table-note">
                          {item.user_email || item.user_id}
                        </small>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:plan")}</span>
                        {item.pack_name}
                        <small className="billing-table-note">
                          {item.type === "membership"
                            ? uiText("administration:memberDuringThePeriod")
                            : uiText("administration:permanent")}
                          {points(item.credits)}{uiText("administration:credits")}</small>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:payment")}</span>
                        <strong className="ops-price">{money(item.amount_minor, item.currency)}</strong>
                        <small className="billing-table-note">
                          {item.provider_name}
                        </small>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("common:status")}</span>
                        <span className={`billing-status is-${item.status}`}>
                          {paymentOrderLabel(item)}
                        </span>
                        {item.check_issue && <small className="billing-table-note">{issueLabel(item.check_issue)}</small>}
                        {item.refunds.length > 0 && ["failed", "rejected"].includes(item.refunds[0].status) && (
                          <small className="billing-table-note">
                            {refundLabel(item.refunds[0].status)}
                          </small>
                        )}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:created")}</span>
                        <Stamp value={item.created_at} />
                      </td>
                      <td className="admin-resource-actions">
                        <Button
                          variant="ghost"
                          onClick={() => {
                            select(item.id);
                            setError(null);
                          }}
                        >{uiText("administration:viewOrder")}</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>{uiText("administration:noPaymentOrdersMatchingTheCriteriaFound")}</Empty>
          )}
          <div className="billing-pagination">
            <Button
              variant="outline"
              disabled={offset === 0 || orders.isFetching}
              onClick={() => setOffset(Math.max(0, offset - 50))}
            >{uiText("common:previous")}</Button>
            <span>{uiText("administration:pageValue", { value: Math.floor(offset / 50) + 1 })}</span>
            <Button
              variant="outline"
              disabled={filtered.length < 50 || orders.isFetching}
              onClick={() => setOffset(offset + 50)}
            >{uiText("common:next")}</Button>
          </div>
        </section>
      )}
      {tab === "packs" && packs.data && (
        <section className="admin-panel">
          <div className="billing-toolbar">
            <p>{uiText("administration:thePriceOfThePointsPackageAsWellAs")}</p>
            <Button onClick={() => setEditPack("new")}>
              <Plus size={16} />{uiText("administration:createANewCreditsPackage")}</Button>
          </div>
          {packs.data.length ? (
            <div className="admin-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{uiText("administration:pointsPack")}</th>
                    <th>{uiText("administration:creditsBilling")}</th>
                    <th>{uiText("administration:priceOfSale")}</th>
                    <th>{uiText("common:status")}</th>
                    <th>
                      <span className="sr-only">{uiText("common:actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {packs.data.map((item) => (
                    <tr key={item.id}>
                      <td>
                        {item.name}
                        <small className="billing-table-note">
                          {item.description}
                        </small>
                      </td>
                      <td>{points(item.credits)}</td>
                      <td>{money(item.amount_minor, item.currency)}</td>
                      <td>{item.active ? uiText("administration:forSale") : uiText("administration:discontinued")}</td>
                      <td>
                        <Button
                          variant="ghost"
                          onClick={() => setEditPack(item)}
                        >{uiText("assets.edit")}</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>{uiText("administration:onlyAfterCreatingANewCreditsPackageCanUsers")}</Empty>
          )}
        </section>
      )}
      {tab === "providers" && providers.data && (
        <section className="admin-panel">
          <div className="billing-toolbar">
            <p>{uiText("administration:enterTheKeyWhenCreatingTheChannelItIs")}</p>
            <Button
              disabled={!types.data?.length || !settings.data?.public_origin}
              onClick={() => setEditProvider("new")}
            >
              <Plus size={16} />{uiText("administration:addPaymentChannels")}</Button>
          </div>
          {types.error && (
            <ErrorNotice
              error={types.error}
              retry={() => void types.refetch()}
            />
          )}
          {settings.error && (
            <ErrorNotice
              error={settings.error}
              retry={() => void settings.refetch()}
            />
          )}
          {settings.data && !settings.data.public_origin && (
            <div className="billing-notice flex flex-wrap items-center gap-x-4 gap-y-2">
              <p>{uiText("administration:pleaseSaveTheWebsitePublicAddressFirstChannelsCan")}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void changeTab("settings")}
              >{uiText("administration:goToPaymentSettings")}</Button>
            </div>
          )}
          {providers.data.length ? (
            <div className="admin-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{uiText("administration:channel")}</th>
                    <th>{uiText("administration:provider")}</th>
                    <th>{uiText("administration:currency")}</th>
                    <th>{uiText("common:status")}</th>
                    <th>{uiText("administration:refund")}</th>
                    <th>
                      <span className="sr-only">{uiText("common:actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {providers.data.map((item) => (
                    <tr key={item.id}>
                      <td>{item.name}</td>
                      <td>
                        {types.data?.find((t) => t.kind === item.kind)?.name ??
                          item.kind}
                      </td>
                      <td>{item.currency.toUpperCase()}</td>
                      <td>{item.active ? uiText("administration:enabled") : uiText("administration:discontinuedBilling")}</td>
                      <td>
                        {item.allow_refunds === false ? uiText("administration:closed") : uiText("administration:permittedApplications")}
                      </td>
                      <td>
                        <Button
                          variant="ghost"
                          onClick={() => setEditProvider(item)}
                        >{uiText("nav.admin")}</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>{uiText("administration:noPaymentChannelsAvailableYet")}</Empty>
          )}
        </section>
      )}
      {tab === "settings" && settings.data && (
        <SettingsForm
          initial={settings.data}
          onSaved={refresh}
          onDirty={setSettingsDirty}
        />
      )}
      <Modal
        open={!!editPack}
        onClose={() => setEditPack(null)}
        title={editPack === "new" ? uiText("administration:createANewCreditsPackage") : uiText("administration:editTheCreditsPackage")}
        width={560}
      >
        {editPack && (
          <PackForm
            initial={editPack === "new" ? null : editPack}
            onSaved={async () => {
              await refresh();
              setEditPack(null);
            }}
          />
        )}
      </Modal>
      <Modal
        open={!!editProvider}
        onClose={() => setEditProvider(null)}
        title={editProvider === "new" ? uiText("administration:addPaymentChannels") : uiText("administration:managePaymentChannels")}
        width={600}
      >
        {editProvider && (
          <ProviderForm
            initial={editProvider === "new" ? null : editProvider}
            types={types.data ?? []}
            publicOrigin={settings.data?.public_origin ?? ""}
            onSaved={async () => {
              await refresh();
              setEditProvider(null);
            }}
          />
        )}
      </Modal>
      <Modal
        open={!!selected}
        closeDisabled={busy}
        onClose={() => select(null)}
        title={uiText("administration:paymentOrders")}
        width={680}
      >
        {error != null && <ErrorNotice error={error} />}
        {!order && detail.isLoading && <Loading />}
        {!order && detail.error && <ErrorNotice error={detail.error} retry={detail.refetch} />}
        {!order && detail.isSuccess && <Empty>{uiText("administration:noPaymentOrdersMatchingTheCriteriaFound")}</Empty>}
        {order && (
          <>
            <p className="billing-muted billing-order-user">{uiText("administration:user")}{order.user_email || order.user_id}
            </p>
            {order.status === "pending" &&
              Date.parse(order.expires_at) > Date.now() && (
                <div className="billing-notice mb-4 flex flex-wrap items-center justify-between gap-3">
                  {order.user_id === viewerId ? (
                    <>
                      <p>{uiText("administration:pleaseCompleteThePaymentOnThePersonalOrderPage")}</p>
                      <Link
                        className="billing-checkout-link"
                        to={`/billing?section=orders&order=${encodeURIComponent(order.id)}`}
                      >{uiText("administration:goToPay")}</Link>
                    </>
                  ) : (
                    <p>{uiText("administration:pleaseHaveTheOrderingUserOpenThisOrderIn")}</p>
                  )}
                </div>
              )}
            <BillingOrderDetail
              order={order}
              busy={busy}
              onCheck={() =>
                void action(`/admin/billing/orders/${order.id}/check`)
              }
            />
            {order.refunds
              .filter(
                (r) => r.status === "requested" || r.status === "pending",
              )
              .map((refund) => (
                <div className="billing-refund-operation" key={refund.id}>
                  <p>
                    <strong>{refundLabel(refund.status)}</strong> ·{" "}
                    {money(refund.amount_minor, order.currency)}
                  </p>
                  <div className="billing-actions">
                    {refund.status === "requested" && (
                      <>
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void action(
                              `/admin/billing/refunds/${refund.id}/approve`,
                              uiText("administration:approveThisRefund"),
                            )
                          }
                        >{uiText("administration:approvalForRefund")}</Button>
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void action(
                              `/admin/billing/refunds/${refund.id}/reject`,
                              uiText("administration:rejectThisRefundRequest"),
                            )
                          }
                        >{uiText("administration:rejectionOfApplication")}</Button>
                      </>
                    )}
                    {refund.status === "pending" && (
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void action(
                            `/admin/billing/refunds/${refund.id}/check`,
                          )
                        }
                      >{uiText("administration:pleaseCheckTheRefundDetails")}</Button>
                    )}
                  </div>
                  {refund.status === "pending" &&
                    refund.manual_resolution_allowed && (
                      <ManualRefundResolution
                        refund={refund}
                        currency={order.currency}
                        membership={order.type === "membership"}
                        busy={busy}
                        error={error}
                        onResolve={(outcome, reason) =>
                          action(
                            `/admin/billing/refunds/${refund.id}/resolve`,
                            outcome === "succeeded"
                              ? uiText("administration:confirmThatTheMerchantHasSuccessfullyRefundedThePayment")
                              : uiText("administration:confirmThatThereAreNoRefundsForTheMerchant"),
                            { outcome, reason },
                            outcome === "succeeded"
                              ? order.type === "membership"
                                ? uiText("administration:theMemberBenefitsRelatedToTheWithdrawalOfThis")
                                : uiText("administration:pleaseSettleTheCreditsThatHaveBeenRefundedAnd")
                              : order.type === "membership"
                                ? uiText("administration:theRefundFreezeForRefundsThatResultInRefund")
                                : uiText("administration:ifARefundFailureIsConfirmedAndTheRefund"),
                          )
                        }
                      />
                    )}
                </div>
              ))}
            {order.status === "completed" &&
              order.refund_allowed &&
              order.refunded_minor < order.amount_minor &&
              !order.refunds.some(
                (r) => r.status === "pending" || r.status === "requested",
              ) && <AdminRefundForm order={order} onSaved={refresh} />}
          </>
        )}
      </Modal>
    </div>
  );
}

function ManualRefundResolution({
  refund,
  currency,
  membership,
  busy,
  error,
  onResolve,
}: {
  refund: PaymentRefund;
  currency: string;
  membership: boolean;
  busy: boolean;
  error: unknown;
  onResolve: (
    outcome: "succeeded" | "failed",
    reason: string,
  ) => Promise<boolean>;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<"" | "succeeded" | "failed">("");
  const [reason, setReason] = useState("");
  if (!open)
    return (
      <div className="billing-refund-operation">
        <p>{uiText("administration:theChannelHasNotYetConfirmedTheFinalOutcome")}</p>
        <Button variant="outline" disabled={busy} onClick={() => setOpen(true)}>{uiText("administration:verifyMerchantRefundResults")}</Button>
      </div>
    );
  return (
    <form
      className="billing-refund-form billing-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!outcome || !reason.trim() || busy) return;
        if (await onResolve(outcome, reason.trim())) setOpen(false);
      }}
    >
      <h3>{uiText("administration:recordTheVerifiedRefundResults")}</h3>
      <p>{uiText("administration:checkMerchantRefund")}{money(refund.amount_minor, currency)}{uiText("administration:theActualResultOfTheProcess")}{membership
          ? uiText("administration:thisOperationOnlyUpdatesTheRefundRecordsAndMembership")
          : uiText("administration:thisOperationOnlyUpdatesTheRefundRecordsAndReserved")}
      </p>
      <label>{uiText("administration:actualMerchantRefundResult")}<StudioSelect
          aria-label={uiText("administration:actualMerchantRefundResult")}
          value={outcome}
          disabled={busy}
          onValueChange={(value) =>
            setOutcome(value as "" | "succeeded" | "failed")
          }
        >
          <option value="" disabled>{uiText("administration:selectTheVerifiedResult")}</option>
          <option value="succeeded">{uiText("administration:verifiedRefundSuccessful")}</option>
          <option value="failed">{uiText("administration:noRefundsWillBeGiven")}</option>
        </StudioSelect>
      </label>
      <label>{uiText("administration:verificationBasis")}<textarea
          aria-label={uiText("administration:verificationBasis")}
          value={reason}
          required
          maxLength={500}
          disabled={busy}
          placeholder={uiText("administration:fillInTheMerchantSRefundRecordsRefundVouchers")}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      {error != null && (
        <div className="billing-error">
          {error instanceof Error ? error.message : uiText("administration:verificationResultNotSavedPleaseTryAgain")}
        </div>
      )}
      <div className="billing-actions">
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => setOpen(false)}
        >{uiText("administration:defer")}</Button>
        <Button disabled={busy || !outcome || !reason.trim()}>
          {busy ? uiText("administration:recordingInProgress") : uiText("administration:pleaseConfirmAndVerifyTheResults")}
        </Button>
      </div>
    </form>
  );
}

function SettingsForm({
  initial,
  onSaved,
  onDirty,
}: {
  initial: BillingSettings;
  onSaved: () => Promise<void>;
  onDirty: (value: boolean) => void;
}) {
  const { t: uiText } = useI18n();
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  useAdminUnsaved(dirty);
  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);
  async function save() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const updated = await api.patch<BillingSettings>(
        "/admin/billing/settings",
        form,
      );
      await onSaved();
      setForm((draft) => (draft === form ? updated : draft));
      setSaved(true);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="admin-panel billing-form billing-settings"
      aria-label={uiText("administration:paymentSettings")}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label>{uiText("administration:publicWebsiteAddress")}<Input
          type="url"
          required={form.enabled}
          value={form.public_origin}
          placeholder="https://example.com"
          onChange={(e) => {
            setForm({ ...form, public_origin: e.target.value });
            setSaved(false);
          }}
        />
        <small>{form.public_origin.trim()
          ? uiText("administration:requiresHttps")
          : uiText("administration:thisIsForPaymentRefundAndNotificationPurposesWhen")}</small>
      </label>
      <label>{uiText("administration:subscribeToTheUsDollarToChineseYuanExchange")}<Input
          type="text"
          inputMode="decimal"
          pattern="[0-9]{1,6}([.][0-9]{1,6})?"
          value={form.subscription_usd_to_cny_rate ?? ""}
          placeholder={uiText("administration:forExample720")}
          onChange={(e) => {
            setForm({ ...form, subscription_usd_to_cny_rate: e.target.value || null });
            setSaved(false);
          }}
        />
        <small>{uiText("administration:pleaseFillInTheAmountOfRmbEquivalentTo")}</small>
      </label>
      <label className="billing-toggle">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(e) => {
            setForm({ ...form, enabled: e.target.checked });
            setSaved(false);
          }}
        />
        <span>
          <strong>{uiText("administration:openPackagePurchase")}</strong>
          <small>{!initial.enabled && form.enabled
            ? uiText("administration:enableThePaymentChannelAndLaunchMembershipPackagesOr")
            : uiText("administration:stopPurchases")}</small>
        </span>
      </label>
      <label className="billing-toggle">
        <input
          type="checkbox"
          checked={form.payment_required}
          onChange={(e) => {
            setForm({ ...form, payment_required: e.target.checked });
            setSaved(false);
          }}
        />
        <span>
          <strong>{uiText("administration:enablePointBasedPaymentChecking")}</strong>
          <small>{uiText("administration:afterActivationTheTaskIsApplicableOnlyIfThe")}</small>
        </span>
      </label>
      <label>{uiText("administration:paymentValidityPeriodMinutes")}<Input
          type="number"
          min={35}
          max={120}
          required
          value={form.checkout_minutes}
          onChange={(e) =>
            setForm({ ...form, checkout_minutes: Number(e.target.value) })
          }
        />
      </label>
      {error != null && <ErrorNotice error={error} />}
      {saved && !dirty && (
        <p role="status" className="billing-notice">{uiText("administration:paymentSettingsSaved")}</p>
      )}
      <div className="billing-actions">
        <Button disabled={busy || !dirty}>
          {busy ? uiText("common:saving") : uiText("administration:saveSettings")}
        </Button>
      </div>
    </form>
  );
}

function CurrencyInput({
  value,
  change,
  disabled,
}: {
  value: string;
  change: (v: string) => void;
  disabled?: boolean;
}) {
  const { t: uiText } = useI18n();
  return (
    <StudioSelect
      aria-label={uiText("administration:currency")}
      value={value}
      disabled={disabled}
      onValueChange={change}
    >
      {billingCurrencies.map((c) => (
        <option value={c} key={c}>
          {c.toUpperCase()}
        </option>
      ))}
    </StudioSelect>
  );
}

function PackForm({
  initial,
  onSaved,
}: {
  initial: CreditPack | null;
  onSaved: () => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [currency, setCurrency] = useState(initial?.currency ?? "cny");
  const [amount, setAmount] = useState(
    initial
      ? decimalAmount(initial.amount_minor, currencyDecimals(initial.currency))
      : "",
  );
  const [credits, setCredits] = useState(
    initial ? decimalAmount(initial.credits) : "",
  );
  const [active, setActive] = useState(initial?.active ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function save() {
    const amountMinor = parseMinor(amount, currencyDecimals(currency));
    const creditsMinor = parseMinor(credits);
    if (!amountMinor || !creditsMinor) {
      setError(
        new Error(
          uiText("administration:pleaseEnterAValidPositiveNumberTheJapaneseSystem"),
        ),
      );
      return;
    }
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = {
        name: name.trim(),
        description: description.trim(),
        currency,
        amount_minor: amountMinor,
        credits: creditsMinor,
        active,
      };
      if (initial) await api.patch(`/admin/billing/packs/${initial.id}`, body);
      else await api.post("/admin/billing/packs", body);
      await onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="billing-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label>{uiText("administration:pointsPackageName")}<Input
          value={name}
          required
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>{uiText("common:description")}<textarea
          value={description}
          maxLength={500}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <div className="billing-form-grid">
        <label>{uiText("administration:currency")}<CurrencyInput value={currency} change={setCurrency} />
        </label>
        <label>{uiText("administration:priceOfSale")}<Input
            inputMode="decimal"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      </div>
      <label>{uiText("administration:receivedPoints")}<Input
          inputMode="decimal"
          required
          value={credits}
          onChange={(e) => setCredits(e.target.value)}
        />
      </label>
      <label className="billing-toggle">
        <input
          type="checkbox"
          checked={active}
          onChange={(e) => setActive(e.target.checked)}
        />
        <span>{uiText("administration:listForSale")}</span>
      </label>
      {error != null && <ErrorNotice error={error} />}
      <div className="billing-actions">
        <Button disabled={busy || !name.trim()}>
          {busy ? uiText("common:saving") : uiText("administration:saveTheCreditsPackage")}
        </Button>
      </div>
    </form>
  );
}

function ProviderForm({
  initial,
  types,
  onSaved,
  publicOrigin,
}: {
  initial: PaymentProvider | null;
  types: PaymentProviderType[];
  onSaved: () => Promise<void>;
  publicOrigin: string;
}) {
  const { t: uiText } = useI18n();
  const [providerId] = useState(() => initial?.id ?? crypto.randomUUID());
  const [copyNotice, setCopyNotice] = useState("");
  const callbackUrl = publicOrigin
    ? `${publicOrigin.replace(/\/$/, "")}/api/v1/billing/webhook/${providerId}`
    : "";
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState(initial?.kind ?? types[0]?.kind ?? "");
  const [currency, setCurrency] = useState(initial?.currency ?? "cny");
  const [active, setActive] = useState(initial?.active ?? false);
  const [allowRefunds, setAllowRefunds] = useState(
    initial?.allow_refunds ?? true,
  );
  const [config, setConfig] = useState<Record<string, string>>(() =>
    initial
      ? {}
      : providerConfigDefaults(types.find((type) => type.kind === kind)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const providerType = types.find((t) => t.kind === kind);
  const cnyOnly =
    kind === "wechatpay" || kind === "alipay" || kind === "easypay";
  async function save() {
    if (busy) return;
    if (!initial) {
      const missing = providerType?.fields.find(
        (field) => field.required && !config[field.key]?.trim(),
      );
      if (missing) {
        setError(new Error(uiText("administration:enterLabel", { label: missing.label })));
        return;
      }
      const invalid = providerType?.fields.find(
        (field) =>
          field.options?.length &&
          config[field.key] &&
          !field.options.some((option) => option.value === config[field.key]),
      );
      if (invalid) {
        setError(new Error(uiText("administration:selectAValidLabel", { label: invalid.label })));
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      if (initial)
        await api.patch(`/admin/billing/providers/${initial.id}`, {
          name: name.trim(),
          active,
          allow_refunds: allowRefunds,
        });
      else
        await api.post("/admin/billing/providers", {
          id: providerId,
          name: name.trim(),
          kind,
          currency: cnyOnly ? "cny" : currency,
          active,
          allow_refunds: allowRefunds,
          config,
        });
      setConfig({});
      await onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="billing-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label>{uiText("administration:channelName")}<Input
          required
          value={name}
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {!initial && (
        <>
          <label>{uiText("administration:paymentServiceProvider")}<StudioSelect
              aria-label={uiText("administration:paymentServiceProvider")}
              value={kind}
              onValueChange={(v) => {
                setKind(v);
                setConfig(
                  providerConfigDefaults(types.find((type) => type.kind === v)),
                );
                setCurrency("cny");
                setError(null);
              }}
            >
              {types.map((t) => (
                <option key={t.kind} value={t.kind}>
                  {t.name}
                </option>
              ))}
            </StudioSelect>
          </label>
          {kind === "easypay" && (
            <p className="billing-muted">{uiText("administration:chooseAPaymentMethodForTheChannelIfYou")}</p>
          )}
          <label>{uiText("administration:paymentCurrency")}<CurrencyInput
              value={cnyOnly ? "cny" : currency}
              change={setCurrency}
              disabled={cnyOnly}
            />
          </label>
          <div className="billing-callback">
            <label>{uiText("administration:paymentNotificationAddress")}<Input
                readOnly
                value={callbackUrl}
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
            <p className="billing-muted">
              {kind === "stripe"
                ? uiText("administration:firstUseThisUrlInTheStripeBackendTo")
                : uiText("administration:thisAddressIsUsedToReceivePaymentNotificationFrom")}
            </p>
            <Button
              type="button"
              variant="outline"
              disabled={!callbackUrl}
              onClick={() =>
                void navigator.clipboard.writeText(callbackUrl).then(
                  () => setCopyNotice(uiText("administration:notificationAddressHasBeenCopied")),
                  () => setCopyNotice(uiText("administration:pleaseSelectTheAddressAboveAndCopyItManually")),
                )
              }
            >{uiText("administration:copyNotificationLink")}</Button>
            {copyNotice && (
              <p role="status" className="billing-muted">
                {copyNotice}
              </p>
            )}
          </div>
          {providerType?.fields.map((field) => (
            <label key={field.key}>
              {field.label}
              {field.required ? " *" : ""}
              {field.options?.length ? (
                <StudioSelect
                  aria-label={field.label}
                  value={config[field.key] ?? ""}
                  disabled={busy}
                  onValueChange={(value) =>
                    setConfig({ ...config, [field.key]: value })
                  }
                >
                  {!field.required && field.default == null && (
                    <option value="">{uiText("administration:noSpecificationProvided")}</option>
                  )}
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </StudioSelect>
              ) : field.key.includes("private_key") ||
                field.key.endsWith("public_key") ? (
                <textarea
                  className={field.secret ? "billing-secret" : undefined}
                  required={field.required}
                  value={config[field.key] ?? ""}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) =>
                    setConfig({ ...config, [field.key]: e.target.value })
                  }
                />
              ) : (
                <Input
                  type={field.secret ? "password" : "text"}
                  autoComplete={field.secret ? "new-password" : "off"}
                  required={field.required}
                  value={config[field.key] ?? ""}
                  spellCheck={false}
                  onChange={(e) =>
                    setConfig({ ...config, [field.key]: e.target.value })
                  }
                />
              )}
            </label>
          ))}
        </>
      )}
      {initial && (
        <>
          <p className="billing-muted">
            {providerType?.name ?? initial.kind} ·{" "}
            {initial.currency.toUpperCase()}{uiText("administration:existingKeysWillNotBeReturnedToChangeTheConfiguration")}</p>
          <label>{uiText("administration:paymentNotificationAddress")}<Input
              readOnly
              value={callbackUrl}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
        </>
      )}
      <label className="billing-toggle">
        <input
          type="checkbox"
          checked={active}
          onChange={(e) => setActive(e.target.checked)}
        />
        <span>{uiText("administration:enableThisChannel")}</span>
      </label>
      <label className="billing-toggle">
        <input
          type="checkbox"
          checked={allowRefunds}
          onChange={(e) => setAllowRefunds(e.target.checked)}
        />
        <span>{uiText("administration:allowUsersToRequestRefunds")}</span>
      </label>
      {error != null && <ErrorNotice error={error} />}
      <div className="billing-actions">
        <Button disabled={busy || !name.trim() || !kind}>
          {busy ? uiText("common:saving") : uiText("administration:savePaymentChannel")}
        </Button>
      </div>
    </form>
  );
}

function AdminRefundForm({
  order,
  onSaved,
}: {
  order: PaymentOrder;
  onSaved: () => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const attempt = useRef<{ content: string; key: string } | null>(null);
  const confirm = useConfirm();
  const remaining = order.amount_minor - order.refunded_minor;
  const membership = order.type === "membership";
  async function refund() {
    const minor = membership
      ? order.amount_minor
      : parseMinor(amount, currencyDecimals(order.currency));
    if (!minor || minor > remaining) {
      setError(new Error(uiText("administration:theRefundAmountMustBeGreaterThanZeroAndCannot")));
      return;
    }
    if (busy || !reason.trim()) return;
    if (
      !(await confirm({
        title: uiText("administration:areYouSureYouWantToInitiateARefund"),
        message: membership
          ? uiText("administration:aFullRefundOfValueWillBeProvidedAnd", { value: money(minor, order.currency) })
          : uiText("administration:refundValueWillBeAppliedAndTheCorrespondingCredits", { value: money(minor, order.currency) }),
        confirmText: uiText("administration:confirmRefund"),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(null);
    const content = `${minor}:${reason.trim()}`;
    if (attempt.current?.content !== content)
      attempt.current = { content, key: crypto.randomUUID() };
    try {
      await api.post(`/admin/billing/orders/${order.id}/refunds`, {
        amount_minor: minor,
        reason: reason.trim(),
        idempotency_key: attempt.current.key,
      });
      await onSaved();
      attempt.current = null;
      setOpen(false);
      setAmount("");
      setReason("");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  if (!open)
    return (
      <div className="billing-refund-operation">
        <Button
          variant="outline"
          onClick={() => {
            setOpen(true);
            setAmount(
              decimalAmount(remaining, currencyDecimals(order.currency)),
            );
          }}
        >{uiText("administration:initiatingARefund")}</Button>
      </div>
    );
  return (
    <form
      className="billing-refund-form billing-form"
      onSubmit={(e) => {
        e.preventDefault();
        void refund();
      }}
    >
      <h3>{uiText("administration:initiatingARefund")}</h3>
      <p>
        {membership
          ? uiText("administration:membersOnlySupportFullRefundOfValueIfNot", { value: money(order.amount_minor, order.currency) })
          : uiText("administration:youCanGetAMaximumRefundOfValueThe", { value: money(remaining, order.currency) })}
      </p>
      {!membership && (
        <label>{uiText("administration:refundAmount")}{order.currency.toUpperCase()}）
          <Input
            inputMode="decimal"
            required
            disabled={busy}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      )}
      <label>{uiText("administration:reasonBilling")}<textarea
          required
          disabled={busy}
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      {error != null && <ErrorNotice error={error} />}
      <div className="billing-actions">
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => setOpen(false)}
        >{uiText("common.cancel")}</Button>
        <Button disabled={busy || !reason.trim()}>
          {busy ? uiText("administration:submitting") : uiText("administration:verifyAndRefund")}
        </Button>
      </div>
    </form>
  );
}

function OrderSummary({ rows }: { rows: PaymentOrder[] }) {
  const { t } = useI18n();
  const paid = rows.filter(row => row.status === "paid" || row.status === "completed");
  const net = new Map<string, number>();
  for (const row of paid) {
    net.set(row.currency, (net.get(row.currency) ?? 0) + row.amount_minor - row.refunded_minor);
  }
  return (
    <div className="ops-ledger">
      <div>
        <span>{t("administration:deskNet")}</span>
        {net.size ? Array.from(net, ([currency, total]) => (
          <strong key={currency}>{money(total, currency)}</strong>
        )) : <strong>—</strong>}
      </div>
      <div><span>{t("administration:deskPaid")}</span><strong>{paid.length}</strong></div>
      <div><span>{t("administration:deskPending")}</span><strong>{rows.filter(row => row.status === "pending").length}</strong></div>
      <div><span>{t("administration:deskPageCount")}</span><strong>{rows.length}</strong></div>
    </div>
  );
}
