import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  membershipLabel,
  money,
  orderLabel,
  points,
  type MembershipTerm,
  type PaymentOrder,
} from "@/lib/billing";
import { Badge, date, Empty, ErrorNotice, Loading, Notice, short } from "./shared";
import { MorePager } from "./OperationalUI";
import { useAdminAccess } from "./access";

type HistoryEntry = {
  id: string;
  created_at: string;
  updated_at: string;
  uncertain?: boolean;
  kind: string;
  title: string;
  status: string;
  project_name: string;
  reference_id: string;
  available_delta: number;
  reserved_delta: number;
  currency: string;
  order_id: string;
  plan_name: string;
  starts_at: string;
  expires_at: string;
  available: number;
  reserved: number;
  pack_name: string;
  amount_minor: number;
  refunded_minor: number;
};
type History = {
  items: HistoryEntry[];
  more: boolean;
  balance?: { available: number; reserved: number; grant_available: number };
};
const labels: Record<string, string> = {
  purchase: "pointsPurchase",
  recharge: "pointsCreditedBilling",
  credit: "pointsCreditedBilling",
  welcome_grant: "welcomePoints",
  admin_grant: "pointsGrantedByAdministrator",
  admin_revoke: "giftPointsReclaimedByAdministrator",
  refund_reserve: "pointsHeldForRefund",
  refund_settle: "refundPointsSettled",
  refund_release: "refundHoldReleased",
  generation_reserve: "pointsReserved",
  generation_settle: "pointsUsed",
  generation_release: "reservationReleased",
  reserve: "pointsReserved",
  release: "reservationReleased",
  consume: "pointsUsed",
  capture: "pointsUsed",
};

export function UserHistory({ id }: { id: string }) {
  const { t, lang } = useI18n();
  const access = useAdminAccess();
  const [view, setView] = useState("recentTasks");
  const [offset, setOffset] = useState(0);
  const activity = view === "recentTasks";
  const q = useQuery({
    queryKey: ["admin", "activity", id, view, offset, lang],
    queryFn: async ({ signal }) => {
      if (!activity)
        return api.get<History>(`/admin/users/${id}/finance?view=${view}&limit=10&offset=${offset}`, {
          signal,
        });
      return api.get<History>(
        `/admin/tasks?user_id=${id}&limit=10&offset=${offset}&order=updated&include_total=false`,
        { signal },
      );
    },
    retry: 1,
    gcTime: 0,
  });
  const balance = q.data?.balance;
  return (
    <section className="ops-history">
      <div className="ops-tabs" role="group" aria-label={t("administration:ops.activity")}>
        {(access.finance ? ["recentTasks", "ledger", "orders", "memberships"] : ["recentTasks"]).map(
          (tab) => (
            <button
              type="button"
              aria-pressed={view === tab}
              key={tab}
              onClick={() => {
                setView(tab);
                setOffset(0);
              }}
            >
              {t("administration:ops." + tab)}
            </button>
          ),
        )}
      </div>
      {balance && (
        <div className="ops-trace-summary">
          <span>
            {t("administration:ops.balance")} {points(balance.available)}
          </span>
          <span>
            {t("administration:ops.availableGrant")} {points(balance.grant_available)}
          </span>
          <span>
            {t("administration:ops.held")} {points(balance.reserved)}
          </span>
        </div>
      )}
      {view === "ledger" && <Notice>{t("administration:ops.billingHelp")}</Notice>}
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <>
          {!q.data.items.length && <Empty />}
          {q.data.items.map((item) => (
            <div className="ops-activity" key={item.id ?? item.order_id}>
              {activity ? (
                <>
                  <div>
                    <Link
                      className="admin-text-link"
                      to={`/admin/tasks?user_id=${id}&detail=${item.kind}:${item.id}`}
                    >
                      {item.title} ↗
                    </Link>
                    <small>
                      {item.project_name} · {date(item.updated_at)}
                    </small>
                  </div>
                  <Badge value={item.uncertain ? "uncertain" : item.status} />
                </>
              ) : view === "memberships" ? (
                <>
                  <div>
                    <strong>{item.plan_name}</strong> ·{" "}
                    {membershipLabel(item.status as MembershipTerm["status"])}
                    <small>
                      {date(item.starts_at)} — {date(item.expires_at)}
                    </small>
                    {access.superAdmin && (
                      <Link className="admin-text-link" to={"/admin/billing?order=" + item.order_id}>
                        {t("administration:ops.orderInfo")} ↗
                      </Link>
                    )}
                  </div>
                  <span>
                    {t("administration:ops.available")} {points(item.available)}
                    <small>
                      {t("administration:ops.held")} {points(item.reserved)}
                    </small>
                  </span>
                </>
              ) : view === "orders" ? (
                <>
                  <div>
                    <strong>{item.pack_name}</strong> ·{" "}
                    {orderLabel(item.status as PaymentOrder["status"])}
                    <small>
                      {date(item.created_at)} · #{short(item.id)}
                    </small>
                    {access.superAdmin && (
                      <Link className="admin-text-link" to={"/admin/billing?order=" + item.id}>
                        {t("administration:ops.orderInfo")} ↗
                      </Link>
                    )}
                  </div>
                  <div>
                    {money(item.amount_minor, item.currency)}
                    {!!item.refunded_minor && (
                      <small>
                        {t("administration:ops.refunded")} {money(item.refunded_minor, item.currency)}
                      </small>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <strong>
                      {labels[item.kind]
                        ? t("billing:" + labels[item.kind])
                        : t("administration:ops.ledgerItem")}
                    </strong>
                    <small>{date(item.created_at)}</small>
                    {item.kind.startsWith("generation_") && (
                      <Link
                        className="admin-text-link"
                        to={"/admin/tasks?detail=generation:" + item.reference_id}
                      >
                        {t("administration:ops.source")} #{short(item.reference_id)} ↗
                      </Link>
                    )}
                  </div>
                  <span>
                    {item.kind === "generation_settle" && (
                      <strong>
                        {t("administration:ops.debited")}{" "}
                        {points(-(item.available_delta + item.reserved_delta))}
                        <br />
                      </strong>
                    )}
                    {t("administration:ops.delta")} {points(item.available_delta)}
                    <small>
                      {t("administration:ops.accounted")} {points(item.reserved_delta)}
                    </small>
                  </span>
                </>
              )}
            </div>
          ))}
          <MorePager offset={offset} size={10} more={q.data.more} onPage={setOffset} />
        </>
      )}
    </section>
  );
}
