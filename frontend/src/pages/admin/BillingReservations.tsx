import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { api } from "@/lib/api";
import { billingDate, decimalAmount, parseMinor, points } from "@/lib/billing";
import { Empty, ErrorNotice, Loading } from "./shared";

interface Reservation {
  job_id: string;
  user_id: string;
  units: number;
  job_status: string;
  updated_at: string;
}

export function Reservations() {
  const { t: uiText } = useI18n();
  const [selected, select] = useState<Reservation | null>(null);
  const query = useQuery({
    queryKey: ["admin", "billing", "reservations"],
    queryFn: ({ signal }) =>
      api.get<Reservation[]>("/admin/billing/reservations", { signal }),
  });
  return (
    <section className="admin-panel">
      <div className="billing-toolbar">
        <p>{uiText("administration:afterVerifyingTheCostsAssociatedWithCompletedTasksThe")}</p>
        <Button variant="outline" onClick={() => void query.refetch()}>{uiText("administration:refreshReserved")}</Button>
      </div>
      {query.error && (
        <ErrorNotice error={query.error} retry={() => void query.refetch()} />
      )}
      {query.isLoading && <Loading />}
      {query.data?.length === 0 && <Empty>{uiText("administration:noCreditsRequireManualProcessing")}</Empty>}
      {!!query.data?.length && (
        <div className="admin-table-scroll">
          <table className="admin-resource-table" role="table" aria-label={uiText("administration:pointsReservation")}>
            <thead>
              <tr>
                <th>{uiText("administration:taskUser")}</th>
                <th>{uiText("administration:pointsReserved")}</th>
                <th>{uiText("administration:taskStatus")}</th>
                <th>{uiText("administration:updateTime")}</th>
                <th>
                  <span className="sr-only">{uiText("common:actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {query.data.map((item) => (
                <tr key={item.job_id}>
                  <td>
                    <span className="billing-id">{item.job_id}</span>
                    <small className="billing-table-note">{uiText("administration:userUserId", { user_id: item.user_id })}</small>
                  </td>
                  <td>
                    <span className="admin-resource-label" aria-hidden="true">{uiText("administration:pointsReserved")}</span>
                    {points(item.units)}
                  </td>
                  <td>
                    <span className="admin-resource-label" aria-hidden="true">{uiText("administration:taskStatus")}</span>
                    {(
                      {
                        succeeded: uiText("administration:completed"),
                        failed: uiText("administration:failed"),
                        cancelled: uiText("administration:cancelled"),
                        canceled: uiText("administration:cancelled"),
                      } as Record<string, string>
                    )[item.job_status] ?? item.job_status}
                  </td>
                  <td>
                    <span className="admin-resource-label" aria-hidden="true">{uiText("administration:updateTime")}</span>
                    {billingDate(item.updated_at)}
                  </td>
                  <td className="admin-resource-actions">
                    <Button variant="ghost" onClick={() => select(item)}>{uiText("administration:processingReserved")}</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Modal
        open={!!selected}
        onClose={() => select(null)}
        title={uiText("administration:processingIntegralReservation")}
        width={560}
      >
        {selected && (
          <ResolveReservation
            reservation={selected}
            close={() => select(null)}
          />
        )}
      </Modal>
    </section>
  );
}

function ResolveReservation({
  reservation,
  close,
}: {
  reservation: Reservation;
  close: () => void;
}) {
  const { t: uiText } = useI18n();
  const [action, setAction] = useState<"release" | "settle">("settle");
  const [amount, setAmount] = useState(decimalAmount(reservation.units));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const confirm = useConfirm();
  const qc = useQueryClient();
  async function submit() {
    if (busy || !reason.trim()) return;
    const units = parseMinor(amount);
    if (action === "settle" && (!units || units > reservation.units)) {
      setError(
        new Error(
          uiText("administration:theActualDeductionOfCreditsMustBeGreaterThan"),
        ),
      );
      return;
    }
    if (
      !(await confirm({
        title: action === "settle" ? uiText("administration:confirmSettlementPoints") : uiText("administration:confirmReleasingTheReservation"),
        message:
          action === "settle"
            ? uiText("administration:deductValueCreditsAndReleaseTheRemainingReservationConfirm", { value: points(units!) })
            : uiText("administration:allReservedCreditsWillBeMadeAvailableAgainPlease"),
        confirmText: uiText("administration:confirmProcessing"),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await api.post(
        `/admin/billing/reservations/${reservation.job_id}/resolve`,
        {
          action,
          reason: reason.trim(),
          ...(action === "settle" ? { units } : {}),
        },
      );
      await qc.invalidateQueries({ queryKey: ["admin", "billing"] });
      await qc.invalidateQueries({ queryKey: ["billing"] });
      close();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="billing-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p className="billing-muted">{uiText("administration:currentlyReserved")}{points(reservation.units)}{uiText("administration:creditsTask")}{" "}
        <span className="billing-id">{reservation.job_id}</span>
      </p>
      <div className="billing-methods" role="group" aria-label={uiText("administration:reserveProcessingMethod")}>
        <button
          type="button"
          disabled={busy}
          aria-pressed={action === "settle"}
          className={action === "settle" ? "is-selected" : ""}
          onClick={() => setAction("settle")}
        >{uiText("administration:calculateActualCosts")}</button>
        <button
          type="button"
          disabled={busy}
          aria-pressed={action === "release"}
          className={action === "release" ? "is-selected" : ""}
          onClick={() => setAction("release")}
        >{uiText("administration:unlockAllReserved")}</button>
      </div>
      {action === "settle" && (
        <label>{uiText("administration:actualPointsDeducted")}<Input
            inputMode="decimal"
            value={amount}
            required
            disabled={busy}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      )}
      <label>{uiText("administration:processingBasisAndReasons")}<textarea
          required
          maxLength={500}
          disabled={busy}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      {error != null && <ErrorNotice error={error} />}
      <div className="billing-actions">
        <Button disabled={busy || !reason.trim()}>
          {busy ? uiText("administration:processing") : uiText("administration:reviewAndResolve")}
        </Button>
      </div>
    </form>
  );
}
