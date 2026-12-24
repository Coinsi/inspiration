import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, ChevronDown, Plus } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/api";
import { modelConfigRoot, modelConfigQueryKey } from "@/lib/model-config-scope";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { useConfirm } from "./ui/confirm";
import { audienceLabel, ModelAudience, type Account, type Audience } from "./ModelAudience";
import { ModelList, EnableSwitch, titleFor, type Action, type Row } from "./ModelList";

type Edit = { row: Row; action: Action | "audience"; audience?: Audience; channel?: boolean };
type Catalog = { items: Row[]; users: Account[] };

export function DefaultModels({ projectId, services }: { projectId: string; services: () => void }) {
  const { t, lang } = useI18n();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [access, setAccess] = useState<{ row: Row; value: Audience } | null>(null);
  const [notice, setNotice] = useState("");
  const platform = projectId === "platform";
  const endpoint = modelConfigRoot(projectId) + "/creative-models/management";
  const data = useQuery({
    queryKey: ["model-management", projectId, lang],
    queryFn: () => api.get<Catalog>(endpoint),
  });
  const update = useMutation({
    mutationFn: ({ row, action, audience, channel }: Edit) => api.post(endpoint, {
      action, audience, source: channel ? "channel" : row.source,
      id: channel ? row.channel_id : row.id, revision: channel ? row.channel_revision : row.revision,
    }),
    onMutate: () => setNotice(""),
    onSuccess: async (_, { row, action, channel }) => {
      setAccess(null);
      await Promise.all(["model-management", "model-channels", "creative-models", "providers",
        "capabilities", "model-preferences"].map(key => qc.invalidateQueries({
          queryKey: modelConfigQueryKey(key, projectId),
        })));
      const name = channel ? row.channel : titleFor(row);
      setNotice(t({
        enable: "models:enabledName", disable: "models:disabledName", default: "models:newDefault",
        clear: "models:clearedDefault", audience: "models:accessSaved",
      }[action], { name }));
    },
    onError: () => { setAccess(null); void data.refetch(); },
  });
  const busy = update.isPending;
  const run = (row: Row, action: Action) => update.mutate({ row, action });
  function scope(row: Row) {
    if (!row.audience) return null;
    const value = row.audience;
    const limited = row.routes?.some(route => route.audience && route.audience.mode !== "all");
    const label = limited && value.mode === "all" ? t("models:limitedByRoute") : audienceLabel(value);
    return <button type="button" className="model-scope" disabled={busy}
      aria-label={t("models:accessName", { name: row.name, scope: label })}
      onClick={() => setAccess({ row, value })}>
      {label}<ChevronDown size={13} />
    </button>;
  }
  function profile(row: Row, child: boolean) {
    const label = child ? t("models:routeName", { name: row.channel }) : row.channel;
    return <div key={row.id} className="model-profile-line">
      <div>
        <strong>{label}</strong>
        <span>{[row.model, row.reason, row.channel_enabled === false && t("models:channelOff"),
          !row.enabled && t("models:catalogOff")].filter(Boolean).join(" · ")}</span>
      </div>
      {row.channel_enabled === false && <Button size="sm" variant="outline" disabled={busy}
        onClick={async () => {
          if (await confirm({ title: t("models:restoreChannel", { name: row.channel }),
            message: t("models:restoreChannelInfo"), confirmText: t("models:enableChannelAction") }))
            update.mutate({ row, action: "enable", channel: true });
        }}>{t("models:enableChannelAction")}</Button>}
      {child && platform && row.audience?.mode !== "all" && scope(row)}
      {child && <EnableSwitch item={row} busy={busy} run={run} name={label} />}
    </div>;
  }
  if (data.isError) return <div className="model-settings-notice" role="alert">{data.error.message}
    <Button variant="ghost" onClick={() => void data.refetch()}>{t("models:refresh")}</Button>
  </div>;
  if (!data.data) return <p role="status">{t("models:loadingDirectory")}</p>;
  return <>
    <ModelList items={data.data.items} busy={busy} run={run} extra={platform ? scope : undefined}
      action={<Button onClick={services} size="sm"><Plus size={15} />{t("models:addModel")}</Button>}
      feedback={update.error ? <p className="model-feedback" role="alert">{update.error.message}</p> :
        <span className="sr-only" role="status">{notice}</span>}
      details={item => <>
        {item.routes ? <>
          {item.routes.map(route => profile(route, true))}
          {item.routes.length < (item.route_count || 0) && <p>{t("models:missingRoutes")}</p>}
        </> : profile(item, false)}
        <Button size="sm" variant="ghost" onClick={services}>{t("models:channelManagement")}<ArrowUpRight size={14} /></Button>
      </>}
    />
    {access && <Modal open onClose={() => setAccess(null)} width={460}
      title={titleFor(access.row)} closeDisabled={busy}>
      {access.row.routes?.some(route => route.audience && route.audience.mode !== "all") &&
        <p className="model-settings-notice">{t("models:routeAccessNotice")}</p>}
      <ModelAudience value={access.value} users={data.data.users} onChange={value => setAccess({ ...access, value })}/>
      <div className="model-access-actions">
        <Button variant="ghost" disabled={busy} onClick={() => setAccess(null)}>{t("models:accessCancel")}</Button>
        <Button disabled={busy || access.value.mode === "selected" && !access.value.users.length}
          onClick={() => update.mutate({ row: access.row, action: "audience", audience: access.value })}>
          {t(busy ? "common:saving" : "models:saveAccess")}
        </Button>
      </div>
    </Modal>}
  </>;
}
