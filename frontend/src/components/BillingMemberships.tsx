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
}: {
  terms: MembershipTerm[];
  locale?: Lang;
  admin?: boolean;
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
          {term.status !== "active" && (
            <p className="billing-muted">
              {uiText("billing:onlyAnActiveMembershipAllowanceCanBeUsed", { lng: locale })}
            </p>
          )}
          {admin && <p className="billing-muted billing-id">{term.order_id}</p>}
        </article>
      ))}
    </div>
  );
}
