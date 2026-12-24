import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { AlertCircle, ArrowRight, CheckCircle2, ChevronRight, Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { api, downloadApiFile } from "@/lib/api";
import { billingDate, money, points } from "@/lib/billing";
import {
  financePath, issueLabel, queueLabel, utcDay, type Channel, type Finding,
  type Operations, type OrderQueue, type Overview,
} from "@/lib/billingFinance";
import { useI18n } from "@/lib/i18n";
import { Empty, ErrorNotice, Loading } from "./shared";
import { StatementImport, DifferenceAmounts } from "./BillingStatement";
import "./billing-finance.css";

type Inspect = (queue: OrderQueue | null, id?: string) => void;
const queues = ["requests", "overdue", "orders", "findings"] as const;
const pageSize = 20;

export function OperationsNotice({ data, onOpen }: { data: Operations; onOpen: () => void }) {
  const { t } = useI18n();
  const active = queues.filter((key) => data.attention[key] > 0);
  if (!active.length && data.recovery.healthy && !data.recovery.errors) return null;
  return (
    <button type="button" className="finance-notice" onClick={onOpen}>
      <AlertCircle size={16} />
      {!data.recovery.healthy && <span>{t("billing:recoveryOffline")}</span>}
      {!!data.recovery.errors && <span>{t("billing:recoveryErrors", { value: data.recovery.errors })}</span>}
      {active.map((key) => <span key={key}>{queueLabel(key)} <b>{data.attention[key]}</b></span>)}
      <ChevronRight size={16} className="ml-auto" />
    </button>
  );
}

export function BillingFinance({ onInspect }: { onInspect: Inspect }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const [day, setDay] = useState(() => utcDay(1));
  const [resolved, setResolved] = useState(false);
  const [offset, setOffset] = useState(0);
  const [selected, select] = useState<Finding | null>(null);
  const [importing, setImporting] = useState<Channel | null>(null);
  const [imported, setImported] = useState<string>("");
  const overview = useQuery({
    queryKey: ["admin", "billing", "finance", day],
    queryFn: ({ signal }) => api.get<Overview>(`${financePath}?day=${day}`, { signal }),
    staleTime: 20_000,
  });
  const findings = useQuery({
    queryKey: ["admin", "billing", "findings", resolved, offset],
    queryFn: ({ signal }) => api.get<Finding[]>(
      `${financePath}/findings?resolved=${resolved}&offset=${offset}&limit=${pageSize + 1}`, { signal },
    ),
    staleTime: 20_000,
  });
  function refresh() {
    void qc.invalidateQueries({ queryKey: ["admin", "billing"] });
  }
  function viewResults(history: boolean) {
    setResolved(history);
    setOffset(0);
  }
  const data = overview.data;
  const recovery = data?.recovery;
  const rows = findings.data ?? [];
  return (
    <div className="finance">
      {overview.error && <ErrorNotice error={overview.error} retry={overview.refetch} />}
      {overview.isLoading && <Loading />}
      {data && recovery && (
        <section aria-label={t("billing:financeTab")} className="admin-panel">
          <div className="finance-queues">
            {queues.map((key) => (
              <button key={key} data-attention={data.attention[key] > 0} onClick={() => {
                if (key !== "findings") return onInspect(key);
                viewResults(false);
                document.getElementById("finance-findings")?.focus();
              }}>
                <span>{queueLabel(key)}</span>
                <strong>{data.attention[key]}<ChevronRight size={16} /></strong>
              </button>
            ))}
          </div>
          <div className="finance-health">
            <span data-attention={!recovery.healthy}>
              {recovery.healthy ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
              {t(recovery.healthy ? "billing:recoveryActive" : "billing:recoveryOffline")}
              {recovery.heartbeat_at && " · " + billingDate(recovery.heartbeat_at)}
            </span>
            {recovery.audited_through && <span>{t("billing:ledgerThrough", { date: recovery.audited_through })}</span>}
            {!!recovery.errors && <span data-attention>{t("billing:recoveryErrors", { value: recovery.errors })}</span>}
          </div>
        </section>
      )}
      <section className="admin-panel">
        <div className="finance-head">
          <h2>{t("billing:dailyLedger")}</h2>
          <label>
            {t("billing:timeBasis")}
            <Input type="date" aria-label={t("billing:financeDate")} max={utcDay()} value={day}
              onChange={(e) => {
                const value = e.currentTarget.value;
                if (value && value <= utcDay() && e.currentTarget.validity.valid) {
                  setDay(value);
                  setImported("");
                }
              }} />
          </label>
        </div>
        {!!imported && <p role="status" className="finance-confirmed">{imported}</p>}
        {data && !data.channels.length && <Empty>{t("billing:noChannels")}</Empty>}
        {data?.channels.map((channel) => (
          <ChannelLedger key={channel.id} channel={channel} day={day} refresh={refresh}
            onImport={() => setImporting(channel)} />
        ))}
      </section>
      <section id="finance-findings" className="admin-panel" tabIndex={-1}>
        <div className="finance-head">
          <h2>{t("billing:differences")}</h2>
          <StudioSelect value={resolved ? "closed" : "open"} aria-label={t("billing:caseState")}
            onValueChange={(value) => viewResults(value === "closed")}>
            <option value="open">{t("billing:caseOpen")}</option>
            <option value="closed">{t("billing:caseClosed")}</option>
          </StudioSelect>
        </div>
        {findings.error && <ErrorNotice error={findings.error} retry={findings.refetch} />}
        {findings.isLoading && <Loading />}
        {findings.data && !rows.length && <Empty>{t(resolved ? "billing:noHistory" : "billing:noDifferences")}</Empty>}
        {rows.slice(0, pageSize).map((row) => (
          <article key={row.id} className="finance-case">
            <div>
              <strong>{issueLabel(row.code)}</strong>
              <p>{[row.day, data?.channels.find((c) => c.id === row.provider_id)?.name,
                row.reference ?? row.order_id ?? row.user_id].filter(Boolean).join(" · ")}</p>
              <DifferenceAmounts row={row} />
              {row.resolved_at && <p>{billingDate(row.resolved_at)} · {
                row.source === "statement" && row.resolution === "statement_replaced" ? t("billing:archivedStatement")
                  : row.source === "sync" && row.resolution === "statement_available" ? t("billing:syncedAfterRetry")
                  : row.resolution
              }</p>}
            </div>
            <div className="finance-tools">
              {row.order_id && <Button variant="ghost" size="sm" onClick={() => onInspect(null, row.order_id!)}>
                {t("administration:viewOrder")}<ArrowRight size={14} />
              </Button>}
              {!row.order_id && row.user_id && <Link to={`/admin/users?user=${row.user_id}`}>{t("billing:viewAccount")}</Link>}
              {!row.resolved_at && <Button variant="outline" size="sm" onClick={() => select(row)}>
                {t("billing:closeCase")}
              </Button>}
            </div>
          </article>
        ))}
        {(offset > 0 || rows.length > pageSize) && (
          <div className="billing-pagination">
            <Button variant="outline" disabled={!offset || findings.isFetching}
              onClick={() => setOffset(offset - pageSize)}>{t("common:previous")}</Button>
            <span>{1 + offset / pageSize}</span>
            <Button variant="outline" disabled={rows.length <= pageSize || findings.isFetching}
              onClick={() => setOffset(offset + pageSize)}>{t("common:next")}</Button>
          </div>
        )}
      </section>
      {data && <section className="admin-panel">
        <div className="finance-head"><h2>{t("billing:currentCredits")}</h2></div>
        <dl className="finance-totals">
          {(["permanent", "membership", "gift", "held"] as const).map((key) =>
            <div key={key}><dt>{t(`billing:balance_${key}`)}</dt><dd>{points(data.credits[key])}</dd></div>,
          )}
        </dl>
      </section>}
      {selected && <ResolveFinding row={selected} onClose={() => select(null)} onDone={() => {
        select(null);
        if (offset && rows.length === 1) setOffset(offset - pageSize);
        refresh();
      }} />}
      {importing && <StatementImport day={day} channel={importing} onClose={() => setImporting(null)}
        onDone={(count) => {
          setImported(t("billing:statementSaved", { name: importing.name, value: count }));
          setImporting(null);
          viewResults(false);
          refresh();
        }} />}
    </div>
  );
}

function ChannelLedger({ channel, day, onImport, refresh }: {
  channel: Channel; day: string; onImport: () => void; refresh: () => void;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const { statement, currency } = channel;
  const toggleLabel = t(channel.statement_from ? "billing:syncOff" : "billing:syncOn");
  async function action(sync: boolean) {
    if (busy) return;
    if (sync && !(await confirm({
      title: toggleLabel,
      message: t(channel.statement_from ? "billing:syncOffBody" : "billing:syncOnBody", { name: channel.name }),
      confirmText: toggleLabel,
    }))) return;
    setBusy(true);
    setError(null);
    try {
      if (sync) {
        await api.patch(`${financePath}/providers/${channel.id}/sync`, { enabled: !channel.statement_from });
        refresh();
      } else {
        await downloadApiFile(`${financePath}/export?day=${day}&provider_id=${channel.id}`,
          `ledger-${day}-${channel.id}.csv`);
      }
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  }
  return (
    <article className="finance-channel">
      <div className="finance-channel-name">
        <h3>{channel.name}<small>{currency.toUpperCase()}</small></h3>
        <p>{statement ? t(statement.source === "stripe" ? "billing:syncDone" : "billing:importDone",
          { value: statement.row_count }) : t(day === utcDay() ? "billing:dayInProgress" : "billing:notReconciled")}</p>
        {channel.statement_from && <p>{t("billing:syncFrom", { date: channel.statement_from })}</p>}
      </div>
      <dl className="finance-totals">
        <div><dt>{t("billing:paidCount", { value: channel.payment_count })}</dt>
          <dd>{money(channel.paid_minor, currency)}</dd>
          {statement && <dd className="finance-comparison" data-attention={channel.paid_minor !== statement.paid_minor}>
            {t("billing:statementPaid")} {money(statement.paid_minor, currency)}
          </dd>}
        </div>
        <div><dt>{t("billing:refundedCount", { value: channel.refund_count })}</dt>
          <dd>{money(channel.refunded_minor, currency)}</dd>
          {statement && <dd className="finance-comparison" data-attention={channel.refunded_minor !== statement.refunded_minor}>
            {t("billing:statementRefund")} {money(statement.refunded_minor, currency)}
          </dd>}
        </div>
        <div><dt>{t("billing:netBeforeFees")}</dt><dd>{money(channel.paid_minor - channel.refunded_minor, currency)}</dd></div>
        <div><dt>{t("billing:fee")}</dt>
          <dd>{statement?.fee_minor == null ? "—" : money(statement.fee_minor, currency)}</dd></div>
      </dl>
      <div className="finance-tools">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void action(false)}>
          <Download size={14} />{t("billing:exportLedger")}
        </Button>
        {day < utcDay() && <Button variant="outline" size="sm" disabled={busy} onClick={onImport}>
          <Upload size={14} />{t("billing:importStatement")}
        </Button>}
        {channel.kind === "stripe" && <Button variant="ghost" size="sm" disabled={busy}
          onClick={() => void action(true)}>{toggleLabel}</Button>}
      </div>
      {error != null && <ErrorNotice error={error} />}
    </article>
  );
}

function ResolveFinding({ row, onClose, onDone }: { row: Finding; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function resolve() {
    if (!reason.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`${financePath}/findings/${row.id}/resolve`, { reason: reason.trim() });
      onDone();
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  }
  return (
    <Modal open title={t("billing:closeCase")} width={460} onClose={onClose} closeDisabled={busy}>
      <div className="finance-dialog">
        <strong>{issueLabel(row.code)}</strong>
        <p>{t("billing:closeCaseBody")}</p>
        <Input aria-label={t("billing:caseReason")} placeholder={t("billing:caseReason")} maxLength={500}
          value={reason} onChange={(e) => setReason(e.target.value)} />
        {error != null && <ErrorNotice error={error} />}
        <Button disabled={!reason.trim() || busy} onClick={() => void resolve()}>{t("billing:closeCase")}</Button>
      </div>
    </Modal>
  );
}
