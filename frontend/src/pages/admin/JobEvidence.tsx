import { Link } from "react-router-dom";
import { ReceiptText } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { points } from "@/lib/billing";
import { amount, date, Notice } from "./shared";
import { useAdminAccess } from "./access";

export type Credits = {
  authorized?: number;
  reserved: number;
  released: number | null;
  settled: number | null;
  count?: number;
  extra?: number | null;
  incomplete?: boolean | number;
  job_id?: string;
  status?: string;
  updated_at?: string;
};
export type JobData = {
  id: string;
  status: string;
  cost?: { estimated: number | null; actual: number | null };
  output_count?: number;
  credits?: Credits | null;
  credit_record_missing?: boolean;
  route_history?: { at?: string; phase?: string; provider?: string; channel?: string }[];
  route_history_truncated?: boolean;
  delivery?: { state: string; updated_at: string; attempts: number; next_at?: string };
  validation?: { status: string; message?: string };
};

export function CreditSummary({ credits }: { credits: Credits }) {
  const { t } = useI18n();
  return (
    <>
      {!!credits.incomplete && (
        <p className="ops-signal" data-alert="true">
          {t("administration:ops.partialCredit")}
        </p>
      )}
      <dl className="ops-credit">
        {(
          [
            ["authorized", credits.authorized],
            ["held", credits.reserved],
            ["debited", credits.settled],
            ["released", credits.released],
            ["extra", credits.extra || undefined],
          ] as const
        ).map(
          ([key, value]) =>
            value !== undefined && (
              <div key={key}>
                <dt>{t("administration:ops." + key)}</dt>
                <dd>
                  {value === null ? "—" : t("administration:ops.credits", { value: points(value) })}
                </dd>
              </div>
            ),
        )}
      </dl>
    </>
  );
}

export function JobEvidence({ task }: { task: JobData }) {
  const { t } = useI18n();
  const access = useAdminAccess();
  const { delivery, credits, cost, validation } = task;
  const route = task.route_history ?? [];
  return (
    <div className="ops-evidence">
      <div className="ops-head">
        <h3>
          <ReceiptText size={16} />
          {t("administration:ops.usage")}
        </h3>
        {task.output_count != null && (
          <span>{t("administration:ops.outputs", { value: task.output_count })}</span>
        )}
      </div>
      {validation && (
        <p className="ops-signal" data-alert={validation.status === "failed"}>
          {t(
            validation.status === "failed"
              ? "administration:ops.validationFailed"
              : "administration:ops.validationOkay",
          )}
          {validation.message && <span>{validation.message}</span>}
        </p>
      )}
      {cost && (
        <dl className="ops-credit">
          <div>
            <dt>{t("administration:ops.estimated")}</dt>
            <dd>{cost.estimated == null ? "—" : amount(cost.estimated)}</dd>
          </div>
          <div>
            <dt>{t("administration:ops.actual")}</dt>
            <dd>{cost.actual == null ? "—" : amount(cost.actual)}</dd>
          </div>
        </dl>
      )}
      {access.finance && (
        <>
          <h4>{t("administration:ops.charge")}</h4>
          {credits ? (
            <>
              <CreditSummary credits={credits} />
              {credits.job_id !== task.id && (
                <Link
                  className="admin-text-link"
                  to={"/admin/tasks?detail=generation:" + credits.job_id}
                >
                  {t("administration:ops.originalHold")} ↗
                </Link>
              )}
              {access.superAdmin &&
                credits.status === "reserved" &&
                (["failed", "canceled"].includes(task.status) || credits.job_id !== task.id) && (
                  <Link
                    className="admin-text-link"
                    to={"/admin/billing?tab=reservations&job=" + credits.job_id}
                  >
                    {t("administration:ops.reviewHold")} ↗
                  </Link>
                )}
            </>
          ) : (
            <Notice>
              {t(
                task.credit_record_missing
                  ? "administration:ops.holdMissing"
                  : "administration:ops.noHold",
              )}
            </Notice>
          )}
        </>
      )}
      <Notice>{t("administration:ops.notCash")}</Notice>
      {delivery && (
        <dl className="admin-facts ops-delivery">
          <dt>{t("administration:ops.delivery")}</dt>
          <dd>
            {t("administration:ops.dispatch." + delivery.state, { defaultValue: delivery.state })} ·{" "}
            {date(delivery.updated_at)}
          </dd>
          <dt>{t("administration:ops.dispatchCount")}</dt>
          <dd>{delivery.attempts}</dd>
          {delivery.next_at && (
            <>
              <dt>{t("administration:ops.nextPoll")}</dt>
              <dd>{date(delivery.next_at)}</dd>
            </>
          )}
        </dl>
      )}
      {route.length > 0 && (
        <details className="ops-routes" open={route.length <= 6}>
          <summary>
            {t("administration:ops.route")} · {route.length}
            {task.route_history_truncated && "+"}
          </summary>
          {task.route_history_truncated && <Notice>{t("administration:ops.routeLimited")}</Notice>}
          <ol className="ops-timeline">
            {route.map((event, index) => (
              <li key={index}>
                <div>
                  <strong>
                    {t("administration:phase." + event.phase, {
                      defaultValue: event.phase ?? t("administration:ops.route"),
                    })}
                  </strong>
                  <small>{[event.channel, event.provider].filter(Boolean).join(" · ")}</small>
                </div>
                <small>{date(event.at)}</small>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
