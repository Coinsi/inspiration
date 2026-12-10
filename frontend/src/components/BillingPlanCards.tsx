import { useI18n } from "@/lib/i18n";
import { message as uiText, type Lang } from "@/lib/localization";
import { ArrowRight, Check } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  membershipPurchaseDuration,
  membershipPeriod,
  membershipAnnualPricing,
  money,
  points,
  type MembershipPlan,
} from "@/lib/billing";

const periods = ["monthly", "yearly", "other"] as const;
const periodLabels = {
  get monthly() { return uiText("billing:monthly"); },
  get yearly() { return uiText("billing:yearly"); },
  get other() { return uiText("billing:otherTerms"); },
};

export function BillingPlanCards({
  plans,
  selected,
  busy,
  locale,
  preview = false,
  onSelect,
}: {
  plans: MembershipPlan[];
  selected?: string;
  busy: boolean;
  locale: Lang;
  preview?: boolean;
  onSelect: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const [period, setPeriod] = useState<(typeof periods)[number]>("monthly");
  const available = periods.filter((item) =>
    plans.some((plan) => membershipPeriod(plan) === item),
  );
  const shown = available.includes(period) ? period : available[0];
  const action = preview
    ? uiText("billing:viewPlan", { lng: locale })
    : uiText("billing:choosePlan", { lng: locale });

  return (
    <div className="billing-plan-catalog">
      {available.length > 1 && (
        <div
          className="billing-period-switch"
          role="group"
          aria-label={uiText("billing:paymentTerm", { lng: locale })}
        >
          {available.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={shown === item}
              disabled={busy}
              onClick={() => setPeriod(item)}
            >
              {periodLabels[item]}
            </button>
          ))}
        </div>
      )}
      <div
        className="billing-plan-grid"
        role="group"
        aria-label={uiText("billing:chooseAMembershipPlan", { lng: locale })}
      >
        {plans
          .filter((plan) => membershipPeriod(plan) === shown)
          .map((plan) => {
            const chosen = selected === plan.id;
            const yearly = membershipPeriod(plan) === "yearly";
            const annualPricing = membershipAnnualPricing(plan, plans, preview);
            const referencePrice = plan.original_amount_minor;
            return (
              <article
                key={plan.id}
                className={`billing-plan-card${chosen ? " is-selected" : ""}`}
              >
                <header className="billing-plan-title">
                  <h3>{plan.name}</h3>
                  {preview && !plan.active && (
                    <span>{uiText("billing:notOnSale", { lng: locale })}</span>
                  )}
                </header>
                <div className="billing-plan-price">
                  <strong>{money(plan.amount_minor, plan.currency, locale)}</strong>
                  <span>/ {membershipPurchaseDuration(plan, locale)}</span>
                  {referencePrice != null &&
                    referencePrice > plan.amount_minor && (
                      <del aria-label={uiText("billing:referencePrice", { lng: locale })}>
                        {money(referencePrice, plan.currency, locale)}
                      </del>
                    )}
                  {annualPricing?.savingsPercent != null && (
                    <span className="billing-plan-saving">
                      {uiText("billing:saveSavingspercentVsMonthly", { savingsPercent: annualPricing.savingsPercent, lng: locale })}
                    </span>
                  )}
                </div>
                <p className="billing-plan-pricing-note">
                  {annualPricing?.monthlyEquivalentMinor != null && (
                    <span>
                      {uiText("billing:equivalentToValueMonth", { value: money(annualPricing.monthlyEquivalentMinor, plan.currency, locale), lng: locale })}
                    </span>
                  )}
                  <span>
                    {yearly
                      ? uiText("billing:payTheFullAnnualAmountOnce", { lng: locale })
                      : uiText("billing:payForThisTermOnce", { lng: locale })}
                  </span>
                </p>
                <div className="billing-plan-allowance">
                  <span>
                    {uiText("billing:generationPointsPerTerm", { lng: locale })}
                  </span>
                  <strong>{points(plan.credits, locale)}</strong>
                </div>
                <p className="billing-plan-grant-note">
                  {uiText("billing:termPointsAreGrantedOnceAndExpireAtTheEnd", { lng: locale })}
                </p>
                {plan.description && (
                  <p className="billing-plan-description">{plan.description}</p>
                )}
                {plan.features.length > 0 && (
                  <ul className="billing-plan-features">
                    {plan.features.map((feature, index) => (
                      <li key={index}>
                        <Check size={15} aria-hidden="true" />
                        <span>{feature}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="billing-plan-action">
                  <Button
                    type="button"
                    aria-label={
                      `${action} ${plan.name}`
                    }
                    disabled={busy}
                    onClick={() => onSelect(plan.id)}
                  >
                    {action}
                    <ArrowRight size={16} aria-hidden="true" />
                  </Button>
                </div>
              </article>
            );
          })}
      </div>
    </div>
  );
}
