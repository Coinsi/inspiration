import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { BarChart3, RefreshCw, Wallet } from "lucide-react";
import { api } from "@/lib/api";
import { billingCurrencies, currencyDecimals, decimalAmount, money, parseMinor } from "@/lib/billing";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { Input } from "@/components/ui/input";
import { useConfirm } from "@/components/ui/confirm";
import { useAdminAccess } from "./access";
import { ratio, useRequestKey } from "./OperationalUI";
import { amount, date, ErrorNotice, Heading, Loading, Notice, Stats, useFilters } from "./shared";

type Metric = "registered" | "runs" | "jobs" | "success" | "failed";
type Day = { date: string } & Record<Metric, number>;
type Expense = { currency: string; category: string; amount: number; days: number };
type Total = {
  currency: string;
  orders: number;
  payers: number;
  gross: number;
  refunds: number;
  net: number;
};
type Report = {
  since: string;
  until: string;
  daily: Day[];
  cohort: {
    new_users: number;
    creators: number;
    retained_1: number;
    retained_7: number;
    eligible_1: number;
    eligible_7: number;
    paying_new?: number;
  };
  payments?: Total[];
  expenses?: Expense[];
};

export default function Trends() {
  const { t } = useI18n();
  const { params, set } = useFilters();
  const days = params.get("days") || "7";
  const q = useQuery({
    queryKey: ["admin", "trends", days],
    queryFn: ({ signal }) =>
      api.get<Report>("/admin/operations/trends?days=" + encodeURIComponent(days), { signal }),
    staleTime: 60_000,
  });
  const report = q.data;
  return (
    <>
      <Heading title={t("administration:ops.business")} description={t("administration:ops.trendsInfo")}>
        <Button variant="outline" onClick={() => void q.refetch()} disabled={q.isFetching}>
          <RefreshCw size={14} />
          {t("common:refresh")}
        </Button>
      </Heading>
      <div className="admin-filters">
        <StudioSelect
          aria-label={t("administration:ops.window")}
          value={days}
          onValueChange={(v) => set("days", v)}
        >
          {[7, 30, 90].map((n) => (
            <option key={n} value={String(n)}>
              {t("administration:ops.daySpan", { days: n })}
            </option>
          ))}
        </StudioSelect>
        <small>
          {t("administration:ops.reportZone")}{" "}
          {report && t("administration:ops.snapshot", { date: date(report.until) })}
        </small>
      </div>
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !report ? (
        <Loading />
      ) : (
        <div className="ops-reports">
          <Daily data={report.daily} key={days} />
          <Cohort cohort={report.cohort} />
          {report.payments && <Cash report={report} />}
        </div>
      )}
    </>
  );
}

function DayLink({ day, metric }: { day: Day; metric: Metric }) {
  const { t } = useI18n();
  const start = Date.parse(day.date + "T00:00:00+08:00");
  const query = new URLSearchParams({
    since: new Date(start).toISOString(),
    until: new Date(start + 86400000).toISOString(),
  });
  if (["success", "failed"].includes(metric))
    query.set("state", metric === "success" ? "succeeded" : "failed");
  if (metric !== "runs") query.set("kind", "generation");
  return metric === "registered" ? null : (
    <Link
      className="admin-text-link"
      to={(metric === "runs" ? "/admin/agents?" : "/admin/tasks?") + query}
    >
      {t("administration:ops.openDay")} ↗
    </Link>
  );
}

function Daily({ data }: { data: Day[] }) {
  const { t } = useI18n();
  const [metric, change] = useState<Metric>("jobs");
  const [active, setActive] = useState(data.length - 1);
  const labels: Metric[] = ["registered", "runs", "jobs", "success", "failed"];
  const name = (key: Metric) => t("administration:ops." + key + "Metric");
  const max = Math.max(1, ...data.map((day) => day[metric]));
  const selected = data[active];
  return (
    <section className="admin-panel ops-daily">
      <header className="ops-head">
        <h2>
          <BarChart3 size={18} />
          {t("administration:ops.dailyActivity")}
        </h2>
        <small>
          {t("administration:ops.rangeTotal", {
            value: amount(data.reduce((sum, day) => sum + day[metric], 0)),
          })}
        </small>
      </header>
      <div className="ops-tabs">
        {labels.map((k) => (
          <button key={k} type="button" aria-pressed={k === metric} onClick={() => change(k)}>
            {name(k)}
          </button>
        ))}
      </div>
      <div className="ops-plot-scroll">
        <div className="ops-plot" style={{ minWidth: data.length * 14 }}>
          {data.map((day, i) => (
            <button
              key={day.date}
              type="button"
              data-danger={metric === "failed"}
              title={day.date + " · " + name(metric) + " " + amount(day[metric])}
              aria-label={day.date + " · " + name(metric) + " " + amount(day[metric])}
              aria-pressed={active === i}
              onFocus={() => setActive(i)}
              onClick={() => setActive(i)}
            >
              <span style={{ height: (day[metric] / max) * 100 + "%" }} data-zero={!day[metric]} />
              {(data.length <= 7 || i % Math.ceil(data.length / 7) === 0) && (
                <small>{day.date.slice(5)}</small>
              )}
            </button>
          ))}
        </div>
      </div>
      {selected && (
        <footer className="ops-trace-summary" aria-live="polite">
          <span>{selected.date}</span>
          <strong>
            {name(metric)} · {amount(selected[metric])}
          </strong>
          <DayLink day={selected} metric={metric} />
        </footer>
      )}
      <details className="ops-routes">
        <summary>{t("administration:ops.allDays")}</summary>
        <div className="ops-table">
          <table>
            <thead>
              <tr>
                <th>{t("administration:time")}</th>
                {labels.map((k) => (
                  <th key={k}>{name(k)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data
                .slice()
                .reverse()
                .map((day) => (
                  <tr key={day.date}>
                    <td>{day.date}</td>
                    {labels.map((k) => (
                      <td key={k}>{amount(day[k])}</td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

function Cohort({ cohort: c }: { cohort: Report["cohort"] }) {
  const { t } = useI18n();
  const stat = (name: string, n: number, base: number) => ({
    label: t("administration:ops." + name),
    value: ratio(n, base),
    note: base ? amount(n) + " / " + amount(base) : t("administration:ops.noEligible"),
  });
  return (
    <section>
      <h2 className="admin-overview-subheading">{t("administration:ops.cohort")}</h2>
      <Stats
        items={[
          { label: t("administration:ops.registered"), value: amount(c.new_users) },
          stat("creatorRatio", c.creators, c.new_users),
          stat("dayOne", c.retained_1, c.eligible_1),
          stat("daySeven", c.retained_7, c.eligible_7),
          ...(c.paying_new == null ? [] : [stat("payRatio", c.paying_new, c.new_users)]),
        ]}
      />
      <p className="mt-3 text-sm text-muted-foreground">{t("administration:ops.completeDays")}</p>
      <details className="mt-2 text-sm text-muted-foreground">
        <summary className="w-fit cursor-pointer">{t("administration:ops.formula")}</summary>
        <p className="mt-2">{t("administration:ops.retentionNote")}</p>
      </details>
    </section>
  );
}

function Cash({ report }: { report: Report }) {
  const { t } = useI18n();
  const [open, show] = useState(false);
  const { superAdmin } = useAdminAccess();
  const payments = report.payments ?? [];
  const expenses = report.expenses ?? [];
  const currencies = Array.from(new Set([...payments, ...expenses].map((row) => row.currency)));
  const today = report.daily[report.daily.length - 1].date;
  return (
    <section className="admin-panel ops-cash">
      <div className="ops-head">
        <h2>
          <Wallet size={17} />
          {t("administration:ops.cash")}
        </h2>
        <Button variant="outline" onClick={() => show(true)}>
          {t(superAdmin ? "administration:ops.expense" : "administration:ops.spending")}
        </Button>
      </div>
      {!currencies.length && <Notice>{t("administration:ops.noRevenue")}</Notice>}
      {currencies.map((currency) => {
        const line = payments.find((row) => row.currency === currency);
        const paid = line?.net ?? 0;
        const costs = expenses.filter((row) => row.currency === currency);
        const spent = costs.reduce((sum, row) => sum + row.amount, 0);
        const figure = (name: string, value: number | null) => ({
          label: t("administration:ops." + name),
          value: value == null ? "—" : money(value, currency),
        });
        return (
          <div key={currency} className="ops-cash-row">
            <h3>
              {currency.toUpperCase()} ·{" "}
              {t("administration:ops.invoiceCount", {
                orders: line?.orders ?? 0,
                payers: line?.payers ?? 0,
              })}
            </h3>
            <Stats
              items={[
                figure("gross", line?.gross ?? 0),
                figure("orderRefunds", line?.refunds ?? 0),
                figure("net", paid),
                figure("outlays", costs.length ? spent : null),
                figure("contribution", costs.length ? paid - spent : null),
              ]}
            />
            <div className="ops-trace-summary">
              {costs.map((row) => (
                <span key={row.category}>
                  {t("administration:ops.cost." + row.category)} {money(row.amount, currency)} ·{" "}
                  {t("administration:ops.expensesDays", { days: row.days })}
                </span>
              ))}
            </div>
          </div>
        );
      })}
      <Notice>{t("administration:ops.netScope")}</Notice>
      <details className="mt-2 text-sm text-muted-foreground">
        <summary className="w-fit cursor-pointer">{t("administration:ops.formula")}</summary>
        <p className="mt-2">{t("administration:ops.spendNote")}</p>
      </details>
      <Modal
        open={open}
        onClose={() => show(false)}
        title={t("administration:ops.spending")}
        width={620}
      >
        {open && <ExpenseEditor today={today} />}
      </Modal>
    </section>
  );
}

type Recorded = {
  id: string;
  category: string;
  currency: string;
  revision: number;
  amount_minor: number;
};
function ExpenseEditor({ today }: { today: string }) {
  const { t } = useI18n();
  const [day, setDay] = useState(today);
  const [currency, setCurrency] = useState("cny");
  const [category, setCategory] = useState("channels");
  const [saved, setSaved] = useState(false);
  const access = useAdminAccess();
  const q = useQuery({
    queryKey: ["admin", "expenses", day],
    queryFn: ({ signal }) =>
      api.get<Recorded[]>("/admin/operations/expenses?day=" + encodeURIComponent(day), { signal }),
    enabled: !!day,
    retry: false,
  });
  const item = q.data?.find((row) => row.currency === currency && row.category === category);
  return (
    <div className="admin-detail">
      <div className="admin-form-grid" onChange={() => setSaved(false)}>
        <label>
          {t("administration:ops.billDay")}
          <Input type="date" value={day} max={today} onChange={(e) => setDay(e.target.value)} />
        </label>
        <label>
          {t("administration:ops.billCurrency")}
          <StudioSelect
            aria-label={t("administration:ops.billCurrency")}
            value={currency}
            onValueChange={(v) => {
              setCurrency(v);
              setSaved(false);
            }}
          >
            {billingCurrencies.map((v) => (
              <option key={v} value={v}>
                {v.toUpperCase()}
              </option>
            ))}
          </StudioSelect>
        </label>
        <label>
          {t("administration:ops.billCategory")}
          <StudioSelect
            aria-label={t("administration:ops.billCategory")}
            value={category}
            onValueChange={(v) => {
              setCategory(v);
              setSaved(false);
            }}
          >
            {["channels", "hosting", "fees", "other"].map((v) => (
              <option key={v} value={v}>
                {t("administration:ops.cost." + v)}
              </option>
            ))}
          </StudioSelect>
        </label>
      </div>
      {saved && (
        <p role="status" className="admin-success">
          {t("administration:ops.costSaved")}
        </p>
      )}
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !day ? null : !q.data ? (
        <Loading />
      ) : (
        <>
          <div className="ops-activity">
            <strong>
              {item
                ? t("administration:ops.costCurrent", { value: money(item.amount_minor, currency) })
                : t("administration:ops.missingExpense")}
            </strong>
            {item && access.superAdmin && (
              <Link className="admin-text-link" to={"/admin/audit?target_id=" + item.id}>
                {t("administration:ops.auditTarget")}
              </Link>
            )}
          </div>
          {access.superAdmin && (
            <ExpenseForm
              key={[day, currency, category, item?.revision].join("/")}
              day={day}
              currency={currency}
              category={category}
              item={item}
              saved={() => setSaved(true)}
            />
          )}
        </>
      )}
    </div>
  );
}

function ExpenseForm({
  day,
  currency,
  category,
  item,
  saved,
}: {
  day: string;
  currency: string;
  category: string;
  item?: Recorded;
  saved: () => void;
}) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const decimals = currencyDecimals(currency);
  const [text, setText] = useState(item ? decimalAmount(item.amount_minor, decimals) : "");
  const [reason, setReason] = useState("");
  const amount = parseMinor(text, decimals);
  const key = useRequestKey();
  const mutation = useMutation({
    mutationFn: (body: object) => api.post("/admin/operations/expenses", body),
    retry: false,
    onSuccess: async () => {
      await Promise.all(
        ["expenses", "trends", "audit"].map((name) =>
          qc.invalidateQueries({ queryKey: ["admin", name] }),
        ),
      );
      saved();
    },
  });
  const valid = amount != null && amount >= 0 && amount <= 1e12;
  async function submit() {
    if (
      !valid ||
      !reason.trim() ||
      !(await confirm({
        title: t("administration:ops.setAmount"),
        message: t("administration:ops.confirmCost", {
          day,
          category: t("administration:ops.cost." + category),
          before: item ? money(item.amount_minor, currency) : "—",
          after: money(amount, currency),
        }),
        confirmText: t("administration:ops.setAmount"),
      }))
    )
      return;
    const body = {
      day,
      currency,
      category,
      amount_minor: amount,
      reason: reason.trim(),
      revision: item?.revision ?? 0,
    };
    mutation.mutate({ ...body, request_key: key(body) });
  }
  return (
    <form
      className="ops-case-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label>
        {t("administration:ops.billAmount")}
        <Input inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {!valid && !!text && <p className="admin-error">{t("administration:ops.costInvalid")}</p>}
      <label>
        {t("administration:reasonForTheOperation")}
        <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
      </label>
      <Notice>{t("administration:ops.costHelp")}</Notice>
      {mutation.error && (
        <ErrorNotice
          error={mutation.error}
          retry={() => void qc.invalidateQueries({ queryKey: ["admin", "expenses"] })}
        />
      )}
      <Button type="submit" disabled={!valid || !reason.trim() || mutation.isPending}>
        {t("administration:ops.setAmount")}
      </Button>
    </form>
  );
}
