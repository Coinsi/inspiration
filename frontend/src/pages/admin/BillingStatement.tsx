import { useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { api, downloadApiFile } from "@/lib/api";
import { money } from "@/lib/billing";
import { financePath, issueLabel, type Channel, type Preview } from "@/lib/billingFinance";
import { useI18n } from "@/lib/i18n";
import { ErrorNotice } from "./shared";

export function DifferenceAmounts({ row }: { row: Preview["issues"][number] }) {
  const { t } = useI18n();
  if (!row.currency || (row.expected_minor == null && row.actual_minor == null)) return null;
  return <p>{t("billing:amountsCompared", {
    expected: row.expected_minor == null ? "—" : money(row.expected_minor, row.currency),
    actual: row.actual_minor == null ? "—" : money(row.actual_minor, row.currency),
  })}</p>;
}

export function StatementImport({ day, channel, onClose, onDone }: {
  day: string; channel: Channel; onClose: () => void; onDone: (count: number) => void;
}) {
  const { t } = useI18n();
  const [file, setFile] = useState<File | null>(null);
  const [review, setReview] = useState<{ content: string; report: Preview } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function run(template = false) {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      if (template) {
        await downloadApiFile(`${financePath}/export?day=${day}&provider_id=${channel.id}&template=true`, "billing-template.csv");
        return;
      }
      if (!file || !file.size || file.size > 3_000_000) throw new Error(t("billing:fileSize"));
      const content = review?.content ?? new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      const report = await api.post<Preview>(`${financePath}/statements`, {
        day, provider_id: channel.id, content, confirm: review?.report.preview,
      });
      if (review) onDone(report.issue_count);
      else setReview({ content, report });
    } catch (e) {
      if (!template) setReview(null);
      setError(e);
    } finally { setBusy(false); }
  }
  const report = review?.report;
  return (
    <Modal open title={t("billing:importStatement")} onClose={onClose} width={560} closeDisabled={busy}>
      <div className="finance-dialog">
        <strong>{channel.name} · {day} {t("billing:timeBasis")} · {channel.currency.toUpperCase()}</strong>
        <p>{t("billing:statementGuide")}</p>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(true)}>
          <Download size={14} />{t("billing:downloadTemplate")}
        </Button>
        <Input type="file" accept=".csv,text/csv" aria-label={t("billing:statementFile")} disabled={busy}
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setReview(null);
            setError(null);
          }} />
        {report && (
          <>
            <dl className="finance-totals">
              <div><dt>{t("billing:statementPaid")}</dt><dd>{money(report.paid_minor, report.currency)}</dd></div>
              <div><dt>{t("billing:statementRefund")}</dt><dd>{money(report.refunded_minor, report.currency)}</dd></div>
              <div><dt>{t("billing:fee")}</dt><dd>{report.fee_minor == null ? "—" : money(report.fee_minor, report.currency)}</dd></div>
              <div><dt>{t("billing:queue_findings")}</dt><dd>{report.issue_count}</dd></div>
            </dl>
            <strong role="status">{t("billing:previewCount", { rows: report.row_count, value: report.issue_count })}</strong>
            {!!report.issues.length && <ul className="finance-preview">
              {report.issues.map((row, i) => <li key={i}>
                {issueLabel(row.code)} · {row.reference}
                <DifferenceAmounts row={row} />
              </li>)}
            </ul>}
            {report.issue_count > report.issues.length && <p>{t("billing:sampleOnly")}</p>}
            <p>{t(report.replacement ? "billing:replaceBody" : "billing:recordBody")}</p>
          </>
        )}
        {error != null && <ErrorNotice error={error} />}
        <Button disabled={!file || busy} onClick={() => void run()}>
          {t(!report ? "billing:previewReport" : report.replacement ? "billing:replaceReport" : "billing:recordReport")}
        </Button>
      </div>
    </Modal>
  );
}
