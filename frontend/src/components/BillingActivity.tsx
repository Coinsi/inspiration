import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Clock3, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { billingDate, membershipLabel, points, type MembershipTerm, type PaymentRefund } from "@/lib/billing";
import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";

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

type Usage = {
  source: "job";
  media: string;
  status: "settled" | "reserved" | "released";
  reserved: number;
  charged: number;
  member: number;
  permanent: number;
  gift: number;
};
type Entry = {
  source: "entry";
  kind: string;
  order_id?: string | null;
  name?: string | null;
  status?: PaymentRefund["status"] | null;
  available_delta: number;
  reserved_delta: number;
};
type Item = { id: string; created_at: string } & (Usage | Entry | ({ source: "term" } & MembershipTerm));
type Page = { items: Item[]; next: string | null };

function summarize(row: Item) {
  if (row.source === "job") {
    const title = row.media === "image" ? uiText("billing:useImage")
      : row.media === "video" ? uiText("billing:useVideo")
      : row.media === "audio" ? uiText("billing:useAudio") : uiText("billing:useGeneration");
    const held = row.status === "reserved";
    const released = row.status === "released";
    const parts = [
      row.member > 0 && uiText("billing:fromMember", { value: points(row.member) }),
      row.gift > 0 && uiText("billing:fromGifts", { value: points(row.gift) }),
      row.permanent > 0 && uiText("billing:fromPermanent", { value: points(row.permanent) }),
    ].filter(Boolean);
    if (!held && row.reserved > row.charged) {
      parts.push(uiText("billing:unusedReleased", { value: points(row.reserved - row.charged) }));
    }
    return {
      title, caption: parts.join(" · "),
      icon: held ? Clock3 : released ? Undo2 : ArrowUpRight,
      amount: held ? uiText("billing:holdAmount", { value: points(row.reserved) })
        : !row.charged ? uiText("billing:notCharged") : "−" + points(row.charged),
      positive: false,
    };
  }
  if (row.source === "term") {
    return {
      title: row.plan_name + " · " + membershipLabel(row.status),
      caption: billingDate(row.starts_at) + " – " + billingDate(row.expires_at),
      icon: row.status === "refunded" ? Undo2 : row.status === "scheduled" ? Clock3 : ArrowDownLeft,
      amount: uiText("billing:termAmount", { value: points(row.credits) }),
      positive: row.status === "active",
    };
  }
  if (row.kind === "refund_reserve") {
    const failure = row.status === "failed";
    const refunded = row.status === "succeeded";
    return {
      title: failure ? entryNames.refund_release : refunded ? entryNames.refund_settle : entryNames.refund_reserve,
      caption: row.name, icon: failure ? Undo2 : refunded ? ArrowUpRight : Clock3,
      amount: failure ? uiText("billing:notCharged") : refunded ? "−" + points(row.reserved_delta)
        : uiText("billing:holdAmount", { value: points(row.reserved_delta) }),
      positive: false,
    };
  }
  return {
    title: entryNames[row.kind] ?? uiText("billing:pointsUpdate"), caption: row.name,
    icon: row.available_delta >= 0 ? ArrowDownLeft : ArrowUpRight,
    amount: (row.available_delta > 0 ? "+" : "") + points(row.available_delta),
    positive: row.available_delta > 0,
  };
}

export function BillingActivity({ userId, onViewOrder }: {
  userId?: string;
  onViewOrder: (order: string) => void;
}) {
  const { t } = useI18n();
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors[cursors.length - 1];
  const page = useQuery({
    queryKey: ["billing", userId, "activity", before],
    queryFn: ({ signal }) => api.get<Page>("/billing/activity" +
      (before ? "?before=" + encodeURIComponent(before) : ""), { signal }),
    enabled: !!userId,
    refetchInterval: query => query.state.data?.items.some(item =>
      item.status === "reserved" || item.status === "refund_pending" || item.status === "pending"
    ) ? 60_000 : false,
  });
  const next = page.data?.next;
  return (
    <section className="billing-section" aria-label={t("billing:creditActivity")}>
      {page.isLoading && <p className="billing-empty" role="status">{t("billing:loadingPointsActivity")}</p>}
      {page.error && <div className="billing-error" role="alert">
        <span>{page.error.message}</span>
        <Button variant="outline" onClick={() => void page.refetch()}>{t("common:retry")}</Button>
      </div>}
      {page.data?.items.length === 0 && <p className="billing-empty">{t("billing:noPointsActivityYet")}</p>}
      <div className="billing-ledger">
        {page.data?.items.map((row) => {
          const { title, caption, icon: Icon, amount, positive } = summarize(row);
          const orderId = row.source !== "job" && row.order_id;
          return (
            <div key={row.id} className="billing-activity-row" data-positive={positive}>
              <Icon aria-hidden="true" size={19} />
              <div>
                <strong>{title}</strong>
                <small>{billingDate(row.created_at)}</small>
                {caption && <small>{caption}</small>}
              </div>
              <div>
                <strong>{amount}</strong>
                {orderId && <button type="button" onClick={() => onViewOrder(orderId)}>
                  {t("billing:orderDetails")}<ChevronRight size={14} />
                </button>}
              </div>
            </div>
          );
        })}
      </div>
      {(before || next) && (
        <div className="billing-pagination">
          <Button variant="outline" disabled={!before || page.isFetching} onClick={() => setCursors(c => c.slice(0, -1))}>
            {t("common:previous")}
          </Button>
          <span>{t("billing:pageValue", { value: cursors.length + 1 })}</span>
          <Button variant="outline" disabled={!next || page.isFetching} onClick={() => next && setCursors(c => [...c, next])}>
            {t("common:next")}
          </Button>
        </div>
      )}
    </section>
  );
}
