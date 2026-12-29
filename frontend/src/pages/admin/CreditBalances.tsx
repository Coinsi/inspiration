import { Person } from "./DeskUI";
import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { parseMinor, points } from "@/lib/billing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { date, Empty, ErrorNotice, Loading, Notice } from "./shared";

type Operation = "grant" | "revoke";
type Balance = {
  user_id: string;
  username: string;
  email: string | null;
  display_name: string;
  is_active: boolean;
  available: number;
  reserved: number;
  grant_available: number;
};
type Adjustment = {
  id: string;
  operation: Operation;
  units: number;
  reason: string;
  created_at: string;
};
type CreditSettings = { welcome_points: string };
const pageSize = 25;
const actions = { get grant() { return uiText("administration:grantCredits"); }, get revoke() { return uiText("administration:recoverPoints"); } };

export function AdminCredits() {
  const { t: uiText } = useI18n();
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Balance>();
  const users = useQuery({
    queryKey: ["admin", "credits", "list", search, offset],
    queryFn: ({ signal }) => {
      const filter = new URLSearchParams({ search, offset: String(offset), limit: String(pageSize) });
      return api.get<Balance[]>(`/admin/billing/credits?${filter}`, { signal });
    },
  });
  const settings = useQuery({
    queryKey: ["admin", "credit-settings"],
    queryFn: ({ signal }) => api.get<CreditSettings>("/admin/billing/credit-settings", { signal }),
  });
  return (
    <div className="ops-credits">
      {settings.isPending && <Loading />}
      {settings.error && <ErrorNotice error={settings.error} retry={() => void settings.refetch()} />}
      {settings.data && <WelcomeCredits initial={settings.data.welcome_points} />}
      <section className="admin-panel">
        <form className="billing-toolbar" onSubmit={(e) => {
          e.preventDefault(); setOffset(0); setSearch(input.trim());
        }}>
          <Input aria-label={uiText("administration:searchForCreditsAccount")} placeholder={uiText("administration:fullEmailAddressOrUsername")} value={input} maxLength={254} onChange={(e) => setInput(e.target.value)} />
          <Button variant="outline">{uiText("administration:findUser")}</Button>
        </form>
        {users.isPending && <Loading />}
        {users.error && <ErrorNotice error={users.error} retry={() => void users.refetch()} />}
        {users.data && (users.data.length ? (
          <div className="admin-table-scroll">
            <table className="admin-resource-table" role="table" aria-label={uiText("administration:personalCreditScoreBalance")}>
              <thead><tr><th>{uiText("administration:userCreditbalances")}</th><th>{uiText("administration:availablePoints")}</th><th>{uiText("administration:reserved")}</th><th>{uiText("administration:returnableGiftPoints")}</th><th><span className="sr-only">{uiText("common:actions")}</span></th></tr></thead>
              <tbody>{users.data.map((user) => (
                <tr key={user.user_id}>
                  <td><Person name={user.display_name || user.username}><strong>{user.display_name || user.username}</strong><small>{user.email || user.username}</small></Person></td>
                  <td><span className="admin-resource-label">{uiText("administration:availablePoints")}</span><strong className="ops-price">{points(user.available)}</strong></td>
                  <td><span className="admin-resource-label">{uiText("administration:reserved")}</span>{points(user.reserved)}</td>
                  <td><span className="admin-resource-label">{uiText("administration:returnableGiftPoints")}</span>{points(user.grant_available)}</td>
                  <td className="admin-resource-actions"><Button variant="outline" onClick={() => setSelected(user)}>{uiText("administration:manageCredits")}</Button></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <Empty>{uiText("administration:noMatchingAccountFound")}</Empty>)}
        {users.data && (offset > 0 || users.data.length === pageSize) && (
          <div className="billing-pagination">
            <Button variant="outline" disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>{uiText("common:previous")}</Button>
            <Button variant="outline" disabled={users.data.length < pageSize} onClick={() => setOffset(offset + pageSize)}>{uiText("common:next")}</Button>
          </div>
        )}
      </section>
      <Modal open={!!selected} onClose={() => setSelected(undefined)} title={uiText("administration:managePersonalPoints")} width={580}>
        {selected && <AccountCredits account={selected} />}
      </Modal>
    </div>
  );
}

function WelcomeCredits({ initial }: { initial: string }) {
  const { t: uiText } = useI18n();
  const [value, setValue] = useState(initial);
  const [baseline, setBaseline] = useState(initial);
  const [saved, setSaved] = useState(false);
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (welcome_points: string) => api.patch<CreditSettings>("/admin/billing/credit-settings", { welcome_points }),
    onSuccess: (settings) => {
      setValue(settings.welcome_points);
      setBaseline(settings.welcome_points);
      setSaved(true);
      qc.setQueryData(["admin", "credit-settings"], settings);
    },
  });
  const units = parseMinor(value);
  const canSave = units != null && units >= 0 && value !== baseline && !save.isPending;
  return (
    <section className="admin-panel ops-allowance">
      <form className="admin-detail" onSubmit={(e) => { e.preventDefault(); if (canSave) save.mutate(value); }}>
        <h2 className="font-medium">{uiText("administration:welcomePoints")}</h2>
        <Notice>{uiText("administration:newAccountRegistrationWillAutomaticallyReceiveOneCopyFill")}</Notice>
        <label className="admin-field">{uiText("administration:pointsAwardedToEachNewAccount")}<Input className="max-w-48" disabled={save.isPending} type="number" min={0} step="0.01" value={value} required onChange={(e) => { setValue(e.target.value); setSaved(false); }} />
        </label>
        {save.error && <ErrorNotice error={save.error} />}
        <div className="admin-inline-actions">
          {saved && <span role="status">{uiText("administration:trialCreditsSaved")}</span>}
          <Button disabled={!canSave}>{save.isPending ? uiText("common:saving") : uiText("administration:saveTrialCredits")}</Button>
        </div>
      </form>
    </section>
  );
}

function AccountCredits({ account }: { account: Balance }) {
  const { t: uiText } = useI18n();
  const [operation, setOperation] = useState<Operation>(account.is_active ? "grant" : "revoke");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [saved, setSaved] = useState("");
  const qc = useQueryClient();
  const path = `/admin/billing/credits/${encodeURIComponent(account.user_id)}`;
  const detailKey = ["admin", "credits", "account", account.user_id];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => api.get<Balance & { adjustments: Adjustment[] }>(path, { signal }),
  });
  const balance = detail.data ?? account;
  const save = useMutation({
    mutationFn: () => api.post<Balance & { adjustment: Adjustment }>(`${path}/adjustments`, {
      idempotency_key: requestKey, operation, points: value, reason: reason.trim(),
    }),
    onSuccess: async ({ adjustment, ...updated }) => {
      qc.setQueryData(detailKey, (previous?: typeof detail.data) => ({ ...updated, adjustments: [
        adjustment, ...(previous?.adjustments ?? []).filter((row) => row.id !== adjustment.id),
      ] }));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin", "credits", "list"] }),
        qc.invalidateQueries({ queryKey: ["billing", account.user_id, "wallet"] }),
      ]);
      setSaved(uiText("administration:valueValue2CurrentlyAvailableWithValue3", { value: actions[adjustment.operation], value2: points(adjustment.units), value3: points(updated.available) }));
      setValue(""); setReason(""); setRequestKey(crypto.randomUUID());
    },
  });
  const units = parseMinor(value);
  const canSave = !save.isPending && !!reason.trim() && units != null && units > 0 && (
    operation === "grant" ? balance.is_active : units <= balance.grant_available
  );
  return (
    <div className="admin-detail">
      <p>{balance.display_name || balance.username} · {balance.email || balance.username}</p>
      <Notice>{uiText("administration:available")}{points(balance.available)}{uiText("administration:creditsRecoverable")}{points(balance.grant_available)}{uiText("administration:giftPoints")}</Notice>
      <form className="admin-detail" onSubmit={(e) => { e.preventDefault(); if (canSave) save.mutate(); }}>
        <fieldset className="flex gap-4">
          <legend className="sr-only">{uiText("administration:operationMethod")}</legend>
          {(["grant", "revoke"] as const).map((kind) => (
            <label key={kind} className="flex items-center gap-2">
              <input type="radio" name="credit-operation" checked={kind === operation}
                disabled={save.isPending || (kind === "grant" && !balance.is_active)}
                onChange={() => { setOperation(kind); setSaved(""); }} />{actions[kind]}
            </label>
          ))}
        </fieldset>
        {operation === "revoke" && <Notice>{uiText("administration:theRecoverableRangeIsTheFreeCreditsThatAre")}</Notice>}
        <label className="admin-field">{uiText("administration:numberOfCredits")}<Input required type="number" min="0.01" step="0.01" value={value} disabled={save.isPending}
          onChange={(e) => { setValue(e.target.value); setSaved(""); }} /></label>
        <label className="admin-field">{uiText("administration:reasonCreditbalances")}<Input required maxLength={500} value={reason} disabled={save.isPending}
          onChange={(e) => { setReason(e.target.value); setSaved(""); }} /></label>
        {save.error && <ErrorNotice error={save.error} />}
        {saved && <p role="status">{saved}</p>}
        <div className="admin-inline-actions"><Button disabled={!canSave}>{save.isPending ? uiText("administration:processing") : actions[operation]}</Button></div>
      </form>
      <h3 className="admin-section-title">{uiText("administration:recentAdjustments")}</h3>
      {detail.error && <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />}
      {detail.isPending && <Loading />}
      {detail.data?.adjustments.length === 0 && <Empty>{uiText("administration:noScoreAdjustmentRecordsYet")}</Empty>}
      {detail.data?.adjustments.map((row) => (
        <div key={row.id} className="border-t py-2 text-sm [overflow-wrap:anywhere]">
          <strong>{actions[row.operation]} {points(row.units)}</strong> · {date(row.created_at)}
          <p className="text-muted-foreground">{row.reason}</p>
        </div>
      ))}
    </div>
  );
}
