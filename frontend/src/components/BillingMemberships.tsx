import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import { currentLanguage, type Lang } from "@/lib/localization";
import {
  billingDate,
  membershipLabel,
  points,
  type MembershipTerm,
} from "@/lib/billing";

export function BillingMemberships({
  terms,
  locale = currentLanguage(),
  admin = false,
  onViewOrder,
}: {
  terms: MembershipTerm[];
  locale?: Lang;
  admin?: boolean;
  onViewOrder?: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  return (
    <div className="billing-memberships">
      {terms.map((term) => (
        <article className="billing-membership" key={term.order_id}>
          <div className="billing-row">
            <h3>{term.plan_name}</h3>
            <span className={`billing-status is-${term.status}`}>
              {membershipLabel(term.status, locale)}
            </span>
          </div>
          {admin && (
            <p className="billing-muted">
              {term.user_name || term.user_id}
              {term.user_email && <> · {term.user_email}</>}
            </p>
          )}
          <p className="billing-membership-dates">
            <span>
              {uiText("billing:starts", { lng: locale })} {billingDate(term.starts_at, locale)}
            </span>
            <span>
              {uiText("billing:expires", { lng: locale })} {billingDate(term.expires_at, locale)}
            </span>
          </p>
          <dl className="billing-membership-balances">
            <div>
              <dt>{uiText("billing:termAllowance", { lng: locale })}</dt>
              <dd>{points(term.credits, locale)}</dd>
            </div>
            <div>
              <dt>{uiText("billing:availableNow", { lng: locale })}</dt>
              <dd>{points(term.available, locale)}</dd>
            </div>
            <div>
              <dt>{uiText("billing:reserved", { lng: locale })}</dt>
              <dd>{points(term.reserved, locale)}</dd>
            </div>
          </dl>
          {term.status === "active" && <progress className="billing-term-progress"
            aria-label={uiText("billing:availableNow", { lng: locale })} max={term.credits} value={term.available} />}
          {onViewOrder && (
            <div className="billing-row billing-term-links">
              <span>{term.status === "active" && uiText("billing:termSpent", {
                value: points(term.credits - term.available - term.reserved, locale), lng: locale,
              })}</span>
              <Button size="sm" variant="ghost" onClick={() => onViewOrder(term.order_id)}>
                {uiText("billing:orderDetails", { lng: locale })}<ArrowRight size={14} />
              </Button>
            </div>
          )}
          {admin && <p className="billing-muted billing-id">{term.order_id}</p>}
        </article>
      ))}
    </div>
  );
}
