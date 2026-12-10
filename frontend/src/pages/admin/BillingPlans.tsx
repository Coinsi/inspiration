import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import {
  billingCurrencies,
  currencyDecimals,
  decimalAmount,
  membershipDuration,
  membershipTermDays,
  money,
  parseMinor,
  points,
  type MembershipPlan,
  type MembershipTerm,
} from "@/lib/billing";
import { BillingMemberships } from "@/components/BillingMemberships";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { Empty, ErrorNotice, Loading } from "./shared";

export function BillingPlans() {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [edit, setEdit] = useState<MembershipPlan | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0);
  const plans = useQuery({
    queryKey: ["admin", "billing", "plans"],
    queryFn: ({ signal }) =>
      api.get<MembershipPlan[]>("/admin/billing/plans", { signal }),
  });
  const members = useQuery({
    queryKey: ["admin", "billing", "memberships", offset],
    queryFn: ({ signal }) =>
      api.get<MembershipTerm[]>(
        `/admin/billing/memberships?limit=50&offset=${offset}`,
        { signal },
      ),
    placeholderData: (previous) => previous,
  });
  async function saved() {
    await qc.invalidateQueries({ queryKey: ["admin", "billing"] });
    await qc.invalidateQueries({ queryKey: ["billing"] });
    setEdit(null);
  }
  return (
    <>
      <section className="admin-panel">
        <div className="billing-toolbar">
          <p>{uiText("administration:purchaseOnAPerOccurrenceBasisNoAutoRenewal")}</p>
          <div className="billing-actions">
            <Link
              to="/billing?preview=1"
              className="studio-button inline-flex h-9 items-center justify-center rounded-md border border-border bg-card px-4 py-2 text-sm font-medium hover:bg-elevated"
            >{uiText("administration:previewPurchasePage")}</Link>
            <Button onClick={() => setEdit("new")}>
              <Plus size={16} />{uiText("administration:createMembershipPackage")}</Button>
          </div>
        </div>
        {plans.isLoading && <Loading />}
        {plans.error && (
          <ErrorNotice error={plans.error} retry={() => void plans.refetch()} />
        )}
        {plans.data?.length === 0 && <Empty>{uiText("administration:noMembershipsYet")}</Empty>}
        {!!plans.data?.length && (
          <div className="admin-table-scroll">
            <table className="admin-resource-table" role="table" aria-label={uiText("administration:membershipPlan")}>
              <thead>
                <tr>
                  <th>{uiText("administration:membershipPlan")}</th>
                  <th>{uiText("administration:priceDuration")}</th>
                  <th>{uiText("administration:termAllowance")}</th>
                  <th>{uiText("administration:statusSorting")}</th>
                  <th>
                    <span className="sr-only">{uiText("common:actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {[...plans.data]
                  .sort((a, b) => a.sort_order - b.sort_order)
                  .map((plan) => (
                    <tr key={plan.id}>
                      <td>
                        {plan.name}
                        <small className="billing-table-note">
                          {plan.description}
                        </small>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:priceDuration")}</span>
                        {money(plan.amount_minor, plan.currency)}
                        <small className="billing-table-note">
                          {membershipDuration(plan)}
                        </small>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:termAllowance")}</span>
                        {points(plan.credits)}{uiText("administration:credits")}</td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:statusSorting")}</span>
                        {plan.active ? uiText("administration:forSale") : uiText("administration:discontinued")}
                        <small className="billing-table-note">{uiText("administration:sortSortOrder", { sort_order: plan.sort_order })}</small>
                      </td>
                      <td className="admin-resource-actions">
                        <Button
                          variant="ghost"
                          onClick={() => setEdit(plan)}
                          aria-label={uiText("administration:editMembershipPackageName", { name: plan.name })}
                        >{uiText("assets.edit")}</Button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="billing-section">
        <div className="billing-section-heading">
          <h2>{uiText("administration:userMembers")}</h2>
        </div>
        {members.isLoading && <Loading />}
        {members.error && (
          <ErrorNotice
            error={members.error}
            retry={() => void members.refetch()}
          />
        )}
        {members.data?.length === 0 && <Empty>{uiText("administration:noMembershipRecordsAvailable")}</Empty>}
        {members.data && <BillingMemberships terms={members.data} admin />}
        {members.data && (offset > 0 || members.data.length >= 50) && (
          <div className="billing-pagination">
            <Button
              variant="outline"
              disabled={offset === 0 || members.isFetching}
              onClick={() => setOffset(Math.max(0, offset - 50))}
            >{uiText("common:previous")}</Button>
            <span>{uiText("administration:pageValue", { value: Math.floor(offset / 50) + 1 })}</span>
            <Button
              variant="outline"
              disabled={members.data.length < 50 || members.isFetching}
              onClick={() => setOffset(offset + 50)}
            >{uiText("common:next")}</Button>
          </div>
        )}
      </section>
      <Modal
        open={!!edit}
        onClose={() => {
          if (!busy) setEdit(null);
        }}
        title={edit === "new" ? uiText("administration:createMembershipPackage") : uiText("administration:editMembershipPackage")}
        width={600}
      >
        {edit && (
          <PlanForm
            initial={edit === "new" ? null : edit}
            plans={plans.data ?? []}
            onSaved={saved}
            onBusy={setBusy}
          />
        )}
      </Modal>
    </>
  );
}

function PlanForm({
  initial,
  plans,
  onSaved,
  onBusy,
}: {
  initial: MembershipPlan | null;
  plans: MembershipPlan[];
  onSaved: () => Promise<void>;
  onBusy: (busy: boolean) => void;
}) {
  const { t: uiText } = useI18n();
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [features, setFeatures] = useState(initial?.features.join("\n") ?? "");
  const [currency, setCurrency] = useState(initial?.currency ?? "usd");
  const [amount, setAmount] = useState(
    initial
      ? decimalAmount(initial.amount_minor, currencyDecimals(initial.currency))
      : "",
  );
  const [original, setOriginal] = useState(
    initial?.original_amount_minor != null
      ? decimalAmount(
          initial.original_amount_minor,
          currencyDecimals(initial.currency),
        )
      : "",
  );
  const [credits, setCredits] = useState(
    initial ? decimalAmount(initial.credits) : "",
  );
  const [duration, setDuration] = useState(String(initial?.duration ?? 1));
  const [unit, setUnit] = useState<MembershipPlan["duration_unit"]>(
    initial?.duration_unit ?? "month",
  );
  const [sort, setSort] = useState(String(initial?.sort_order ?? 0));
  const [active, setActive] = useState(initial?.active ?? false);
  const [monthlyPlanId, setMonthlyPlanId] = useState(initial?.monthly_plan_id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const currentPrice = parseMinor(amount, currencyDecimals(currency));
  const currentAllowance = parseMinor(credits);
  const isAnnual =
    /^\d+$/.test(duration) &&
    membershipTermDays({ duration: Number(duration), duration_unit: unit }) === 360;
  const monthlyPlans = plans.filter(
    (plan) =>
      plan.id !== initial?.id &&
      isAnnual &&
      plan.currency === currency &&
      membershipTermDays(plan) === 30 &&
      currentAllowance != null &&
      currentAllowance >= plan.credits * 12,
  );
  const monthlyPlan = monthlyPlans.find((plan) => plan.id === monthlyPlanId);
  const monthlyTotal = monthlyPlan ? monthlyPlan.amount_minor * 12 : null;

  async function save() {
    if (busy) return;
    const price = parseMinor(amount, currencyDecimals(currency));
    const originalPrice = !monthlyPlanId && original.trim()
      ? parseMinor(original, currencyDecimals(currency))
      : null;
    const allowance = parseMinor(credits);
    const length = Number(duration);
    const days = length * { day: 1, week: 7, month: 30 }[unit];
    const rank = Number(sort);
    const benefits = features
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean);
    let validation = "";
    if (!price || price > 1e9 || !allowance || allowance > 1e10)
      validation =
        uiText("administration:pleaseEnterAValidSellingPriceAndQuotaWithin");
    else if (
      !monthlyPlanId &&
      original.trim() &&
      (!originalPrice || originalPrice < price || originalPrice > 1e9)
    )
      validation = uiText("administration:theOriginalPriceMustBeAtLeastTheSale");
    else if (
      !/^\d+$/.test(duration) ||
      !Number.isSafeInteger(length) ||
      days < 1 ||
      days > 3650
    )
      validation = uiText("administration:thePeriodMustBeAPositiveIntegerAndTheTotal");
    else if (
      !/^-?\d+$/.test(sort) ||
      !Number.isSafeInteger(rank) ||
      Math.abs(rank) > 10000
    )
      validation = uiText("administration:theSortingValueShouldBeAnIntegerBetween10000");
    else if (benefits.length > 12 || benefits.some((item) => item.length > 120))
      validation = uiText("administration:maximumOf12RightsWithEachRightNotExceeding");
    else if (monthlyPlanId && !monthlyPlan)
      validation = uiText("administration:theMonthlyPlanDoesNotMatchTheRequirementsPlease");
    if (validation) {
      setError(new Error(validation));
      return;
    }
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      const body = {
        name: name.trim(),
        description: description.trim(),
        features: benefits,
        currency,
        amount_minor: price,
        original_amount_minor: originalPrice,
        monthly_plan_id: monthlyPlanId || null,
        credits: allowance,
        duration: length,
        duration_unit: unit,
        sort_order: rank,
        active,
      };
      if (initial) await api.patch(`/admin/billing/plans/${initial.id}`, body);
      else await api.post("/admin/billing/plans", body);
      await onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      onBusy(false);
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
      <label>{uiText("administration:packageName")}<Input
          required
          maxLength={100}
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>{uiText("common:description")}<textarea
          maxLength={500}
          value={description}
          disabled={busy}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <label>{uiText("administration:rightsList")}<textarea
          value={features}
          disabled={busy}
          onChange={(e) => setFeatures(e.target.value)}
        />
        <small>{uiText("administration:eachLineContainsUpTo12ItemsWithEach")}</small>
      </label>
      <div className="billing-form-grid">
        <label>{uiText("administration:currency")}<StudioSelect
            value={currency}
            disabled={busy}
            onValueChange={setCurrency}
          >
            {billingCurrencies.map((value) => (
              <option key={value} value={value}>
                {value.toUpperCase()}
              </option>
            ))}
          </StudioSelect>
        </label>
        <label>{uiText("administration:priceOfSale")}<Input
            required
            inputMode="decimal"
            value={amount}
            disabled={busy}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      </div>
      <div className="billing-form-grid">
        <label>{uiText("administration:deadline")}<Input
            required
            inputMode="numeric"
            value={duration}
            disabled={busy}
            onChange={(e) => setDuration(e.target.value)}
          />
        </label>
        <label>{uiText("administration:unitOfTime")}<StudioSelect
            value={unit}
            disabled={busy}
            onValueChange={(value) =>
              setUnit(value as MembershipPlan["duration_unit"])
            }
          >
            <option value="day">{uiText("administration:days")}</option>
            <option value="week">{uiText("administration:week")}</option>
            <option value="month">{uiText("administration:moon30Days")}</option>
          </StudioSelect>
        </label>
      </div>
      <label>{uiText("administration:termAllowanceBillingplans")}<Input
          required
          inputMode="decimal"
          value={credits}
          disabled={busy}
          onChange={(e) => setCredits(e.target.value)}
        />
        <small>{uiText("administration:thisIsForUseOnlyWithinThisPeriodIt")}</small>
      </label>
      {(isAnnual || monthlyPlanId) && (
        <>
          <label>{uiText("administration:compareMonthlyPlans")}<StudioSelect
              aria-label={uiText("administration:compareMonthlyPlans")}
              value={monthlyPlanId}
              disabled={busy}
              onValueChange={setMonthlyPlanId}
            >
              <option value="">{uiText("administration:independentlySetReferencePrice")}</option>
              {monthlyPlanId && !monthlyPlan && (
                <option value={monthlyPlanId} disabled>{uiText("administration:theOriginalComparisonNoLongerMatchesPleaseSelectAgain")}</option>
              )}
              {monthlyPlans.map((plan) => (
                <option key={plan.id} value={plan.id}>
                  {plan.name} · {money(plan.amount_minor, plan.currency)}{uiText("administration:label30DayTrial")}{plan.active ? "" : uiText("administration:draftDiscontinued")}
                </option>
              ))}
            </StudioSelect>
            <small>{uiText("administration:forTheAnnualPaymentPackageOfOnly360Days")}</small>
          </label>
          {monthlyPlanId && !monthlyPlan ? (
            <p className="billing-notice" role="status">{uiText("administration:theOriginalComparisonNoLongerMatchesTheCurrencyTerm")}</p>
          ) : monthlyPlan && monthlyTotal != null ? (
            <div className="billing-notice" role="status">
              <p>{uiText("administration:monthlyPaymentFor12Installments")}{money(monthlyTotal, currency)}
                {currentPrice != null &&
                  uiText("administration:annualPaymentPriceValue", { value: money(currentPrice, currency) })}
              </p>
              {currentPrice != null && (
                <p>
                  {currentPrice < monthlyTotal
                    ? uiText("administration:comparedToMonthly12MonthPaymentYouSaveValue", { value: money(monthlyTotal - currentPrice, currency) })
                    : currentPrice === monthlyTotal
                      ? uiText("administration:samePriceAsMonthlyPaymentOf12Installments")
                      : uiText("administration:paymentOf12MonthsCostsIsValueMoreThan", { value: money(currentPrice - monthlyTotal, currency) })}
                </p>
              )}
            </div>
          ) : (
            monthlyPlans.length === 0 && (
              <p className="billing-muted">{uiText("administration:noMatchingMonthlyPlanAvailablePleaseCheckTheCurrency")}</p>
            )
          )}
        </>
      )}
      {!monthlyPlanId && (
        <label>{uiText("administration:originalPriceOptional")}<Input
            inputMode="decimal"
            value={original}
            disabled={busy}
            onChange={(e) => setOriginal(e.target.value)}
          />
          <small>{uiText("administration:independentReferencePriceWhenFillingInItMustBe")}</small>
        </label>
      )}
      <label>{uiText("administration:sorting")}<Input
          required
          inputMode="numeric"
          value={sort}
          disabled={busy}
          onChange={(e) => setSort(e.target.value)}
        />
        <small>{uiText("administration:theSmallerTheNumberTheEarlierItAppears")}</small>
      </label>
      <label className="billing-toggle">
        <input
          type="checkbox"
          checked={active}
          disabled={busy}
          onChange={(e) => setActive(e.target.checked)}
        />
        <span>{uiText("administration:listForSale")}</span>
      </label>
      {error != null && <ErrorNotice error={error} />}
      <div className="billing-actions">
        <Button disabled={busy || !name.trim()}>
          {busy ? uiText("common:saving") : uiText("administration:saveMembershipPackage")}
        </Button>
      </div>
    </form>
  );
}
