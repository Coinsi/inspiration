import { useState, type ReactNode } from "react";
import { ArrowRight, CalendarDays, Check, Coins, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import type { Lang } from "@/lib/localization";
import {
  billingDate, membershipPurchaseDuration, membershipTermDays,
  membershipPeriod, membershipAnnualPricing, money, points, type MembershipPlan,
} from "@/lib/billing";
import { unitPrice } from "@/lib/billingCheckout";

const periods = ["monthly", "yearly", "other"] as const;
const periodLabels = {
  monthly: "billing:monthly", yearly: "billing:yearly", other: "billing:otherTerms",
};

export function BillingPlanCards({
  plans, selected, busy, locale, preview = false, onSelect, tabs, renewals,
}: {
  plans: MembershipPlan[];
  selected?: string;
  busy: boolean;
  locale: Lang;
  preview?: boolean;
  onSelect: (id: string) => void;
  tabs?: ReactNode;
  renewals?: Record<string, string>;
}) {
  const { t } = useI18n();
  const [period, setPeriod] = useState<(typeof periods)[number]>("monthly");
  const available = periods.filter((item) => plans.some((plan) => membershipPeriod(plan) === item));
  const shown = available.includes(period) ? period : available[0];
  const offers = plans.filter((plan) => membershipPeriod(plan) === shown);
  const monthly = new Map(plans.filter((p) => membershipPeriod(p) === "monthly")
    .map((p, position) => [p.id, { plan: p, position }]));
  const action = preview ? t("billing:viewPlan") : t("billing:choosePlan");

  return (
    <div className="billing-plan-catalog">
      <div className="billing-store-controls">
        {tabs}
        {available.length > 1 && (
          <div className="billing-period-switch" role="group" aria-label={t("billing:paymentTerm")}>
            {available.map((item) => (
              <button key={item} type="button" aria-pressed={shown === item} disabled={busy}
                onClick={() => setPeriod(item)}>
                {t(periodLabels[item])}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="billing-plan-grid" data-count={Math.min(4, offers.length)}
        role="group" aria-label={t("billing:chooseAMembershipPlan")}>
        {offers.map((plan, index) => {
          const yearly = membershipPeriod(plan) === "yearly";
          const linked = plan.monthly_plan_id ? monthly.get(plan.monthly_plan_id) : undefined;
          const annual = membershipAnnualPricing(plan, linked ? [linked.plan] : [], preview);
          const perHundred = unitPrice(plan, locale);
          const renewAfter = renewals?.[plan.id];
          return (
            <article key={plan.id} data-tone={(linked?.position ?? index) % 4}
              className={"billing-plan-card" + (selected === plan.id ? " is-selected" : "")}>
              <div className="billing-pass">
                <span aria-hidden="true" className="billing-pass-light" />
                <header className="billing-plan-title">
                  <h3>{plan.name}</h3>
                  {preview && !plan.active && <span>{t("billing:notOnSale")}</span>}
                </header>
                {plan.description && <p className="billing-plan-description">{plan.description}</p>}
                <div className="billing-plan-price">
                  <strong>{money(plan.amount_minor, plan.currency, locale)}</strong>
                  <span>/ {membershipPurchaseDuration(plan, locale)}</span>
                  {plan.original_amount_minor != null && plan.original_amount_minor > plan.amount_minor && (
                    <del aria-label={t("billing:referencePrice")}>
                      {money(plan.original_amount_minor, plan.currency, locale)}
                    </del>
                  )}
                </div>
                <p className="billing-plan-pricing-note">
                  {annual?.monthlyEquivalentMinor != null && (
                    <span>{t("billing:equivalentToValueMonth", { value: money(annual.monthlyEquivalentMinor, plan.currency, locale) })}</span>
                  )}
                  <span>{yearly ? t("billing:payTheFullAnnualAmountOnce") : t("billing:payForThisTermOnce")}</span>
                  {annual?.savingsPercent != null && (
                    <span className="billing-plan-saving">
                      {t("billing:saveSavingspercentVsMonthly", { savingsPercent: annual.savingsPercent })}
                    </span>
                  )}
                </p>
                <div className="billing-plan-action">
                  <Button type="button" aria-label={action + " " + plan.name}
                    disabled={busy} onClick={() => onSelect(plan.id)}>
                    {action}<ArrowRight size={16} aria-hidden="true" />
                  </Button>
                </div>
              </div>
              <div className="billing-plan-benefits">
                <div className="billing-plan-allowance">
                  <span><Sparkles size={16} />{t("billing:generationPointsPerTerm")}</span>
                  <strong>{points(plan.credits, locale)}</strong>
                </div>
                <ul className="billing-plan-features">
                  <li><CalendarDays size={16} /><span>{t("billing:termGrant", { days: membershipTermDays(plan) })}</span></li>
                  {perHundred && <li><Coins size={16} /><span>{t("billing:rateForHundred", { value: perHundred })}</span></li>}
                  {renewAfter && <li><Check size={16} /><span>{t("billing:startingAt", { date: billingDate(renewAfter, locale) })}</span></li>}
                  {plan.features.map((feature, i) => (
                    <li key={i}><Check size={16} aria-hidden="true" /><span>{feature}</span></li>
                  ))}
                </ul>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
