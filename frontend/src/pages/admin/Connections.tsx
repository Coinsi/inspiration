import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { DriveIcon, driveNames, type Provider } from "@/components/CloudDrives";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { Tabs } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { useAdminUnsaved } from "./navigation";
import { ErrorNotice, Heading, Loading } from "./shared";
import "./connections.css";

type Transport = "api" | "mcp";
type Integration = {
  provider: Provider;
  transport: Transport;
  enabled: boolean;
  configured: boolean;
  revision: number;
  client_id: string;
  has_secret: boolean;
  callback: string | null;
  ready: boolean;
  connected: number;
  assistant: number;
  api_scope: string;
  mcp_scope?: string;
};

const root = "/admin/connections";
const consoles = {
  feishu: "https://open.feishu.cn/app",
  baidu: "https://pan.baidu.com/union/console/applist",
  google: "https://console.cloud.google.com/auth/clients",
};

export default function Connections() {
  const { t } = useI18n();
  const cache = useQueryClient();
  const [editing, setEditing] = useState<Integration>();
  const [saved, setSaved] = useState<Provider>();
  const list = useQuery({
    queryKey: ["admin","connections"],
    queryFn: ({signal}) => api.get<Integration[]>(root,{signal}),
    retry: false,
  });
  return <>
    <Heading title={t("account:drive.title")}>
      <Button size="sm" variant="outline" disabled={list.isFetching} onClick={()=>void list.refetch()}>
        <RefreshCw size={14}/>{t("common:refresh")}
      </Button>
    </Heading>
    {list.isPending && <Loading/>}
    {list.error && <ErrorNotice error={list.error} retry={()=>void list.refetch()}/>}
    {saved && <p role="status" className="connection-saved"><Check size={15}/>{t("administration:apps.saved",{name:t(driveNames[saved])})}</p>}
    {list.data && <section className="admin-panel connection-services">
      {list.data.map(item=>{
        const name = t(driveNames[item.provider]);
        return <article key={item.provider}>
          <DriveIcon provider={item.provider}/>
          <div className="connection-service">
            <h2>{name}</h2>
            <p>{t(item.transport==="mcp" ? "administration:apps.mcp" : "administration:apps.api")}</p>
          </div>
          <span className="connection-count">{t("administration:apps.usage", {total:item.connected,auto:item.assistant})}</span>
          <span className="connection-state" data-enabled={item.configured}>
            {t(item.configured ? "administration:apps.active" : item.enabled ? "administration:apps.incomplete" :
              item.client_id ? "administration:apps.off" : "account:drive.notConfigured")}
          </span>
          <Button size="sm" variant="outline" onClick={()=>{setSaved(undefined); setEditing(item);}}
            aria-label={t("administration:apps.editName",{name})}>{t("administration:apps.edit")}</Button>
        </article>;
      })}
    </section>}
    {editing && <ConnectionEditor item={editing} onClose={()=>setEditing(undefined)} onSaved={()=>{
      setSaved(editing.provider);
      setEditing(undefined);
      void list.refetch();
      void cache.invalidateQueries({queryKey:["personal-drives"]});
    }}/>}
  </>;
}

function ConnectionEditor({item,onClose,onSaved}: {item:Integration; onClose:()=>void; onSaved:()=>void}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const name = t(driveNames[item.provider]);
  const path = root+"/"+item.provider;
  const startMode = item.mcp_scope && !item.client_id ? "mcp" : item.transport;
  const [mode, setMode] = useState<Transport>(startMode);
  const [id, setId] = useState(item.transport==="api" ? item.client_id : "");
  const [secret, setSecret] = useState("");
  const [enabled, setEnabled] = useState(!item.client_id || item.enabled);
  const [loading, setLoading] = useState<"check"|"save">();
  const [checked, setChecked] = useState("");
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState("");
  const registering = mode==="mcp" && item.transport!=="mcp";
  const clientId = mode==="api" ? id.trim() : registering ? "" : item.client_id;
  const replacing = item.transport!==mode || clientId!==item.client_id;
  const retained = !replacing && item.has_secret;
  const switching = item.connected > 0 && replacing;
  const dirty = !!secret || mode!==startMode || id!==(item.transport==="api"?item.client_id:"") ||
    enabled!==(!item.client_id || item.enabled);
  const ready = item.ready && (mode==="mcp" ? !registering || enabled : !!clientId && (retained || !!secret.trim()));
  useAdminUnsaved(dirty);
  function reset() { setChecked(""); setFailure(""); }
  async function close() {
    if (!dirty || await confirm({
      title:t("administration:leaveTheCurrentEditing"),
      message:t("administration:theChangesAreNotSavedYetIfYouLeave"),
      confirmText:t("administration:abandonModificationAndLeave"), danger:true,
    })) onClose();
  }
  async function submit(action: "check" | "save") {
    if (loading || !ready) return;
    if (action==="save" && switching && !await confirm({
      title:t("administration:apps.replace",{name}),message:t("administration:apps.reset",{count:item.connected}),
      confirmText:t("administration:apps.replaceAction"),danger:true,
    })) return;
    const data = {
      revision:item.revision, enabled, transport:mode, client_id:clientId,
      client_secret:mode==="api" && secret.trim() || undefined, register:registering,
    };
    setLoading(action);
    reset();
    try {
      if (action==="check") {
        const result = await api.post<{checked_discovery:boolean}>(path+"/check",data);
        setChecked(t(result.checked_discovery?"administration:apps.discovery":"administration:apps.local"));
      } else {
        // Do not store any secrets in mutation history or the query cache.
        await api.put(path,data);
        setSecret("");
        onSaved();
      }
    } catch(error) {setFailure((error as Error).message);}
    finally {setLoading(undefined);}
  }
  async function copy() {
    if (!item.callback) return;
    try {await navigator.clipboard.writeText(item.callback); setCopied(true);}
    catch { setFailure(t("administration:apps.copyFailed")); }
  }
  return <Modal open width={560} title={name} closeDisabled={!!loading} onClose={()=>void close()}>
    <div className="connection-editor" aria-busy={!!loading}>
      {item.mcp_scope && <Tabs label={t("administration:apps.method")} value={mode} tabs={[
        {key:"mcp",label:t("administration:apps.quick")}, {key:"api",label:t("administration:apps.existing")},
      ]} onChange={key=>{
        if (loading || key===mode) return;
        setMode(key as Transport); setSecret(""); setEnabled(key===item.transport && !!item.client_id ? item.enabled : true); reset();
      }}/>}
      {!item.ready && <p role="alert">{t("administration:apps.notReady")}</p>}
      {mode==="mcp" ? <div className="connection-grant">
        <ShieldCheck size={20}/>
        <div><strong>{t("administration:apps.docs")}</strong>
          <p>{t(registering?"administration:apps.registerInfo":"administration:apps.registered")}</p></div>
      </div> : <>
        <div className="connection-field">
          <div className="connection-field-title">
            <span>{t("administration:apps.callback")}</span>
            <a href={consoles[item.provider]} target="_blank" rel="noopener noreferrer">
              {t("administration:apps.console")}<ExternalLink size={13}/>
            </a>
          </div>
          <div className="connection-field-title">
            <Input value={item.callback || ""} readOnly aria-label={t("administration:apps.callback")}
              onFocus={e=>e.currentTarget.select()}/>
            <Button variant="outline" size="icon" disabled={!item.callback} aria-label={t("administration:apps.copy")} onClick={()=>void copy()}>
              {copied ? <Check size={16}/> : <Copy size={16}/>}
            </Button>
          </div>
        </div>
        <label className="connection-field">{t(item.provider==="baidu"?"administration:apps.baiduId":item.provider==="feishu"?"administration:apps.feishuId":"administration:apps.id")}
          <Input value={id} autoComplete="off" maxLength={512} spellCheck={false} disabled={!!loading}
            onChange={event=>{setId(event.target.value); reset();}}/>
        </label>
        <label className="connection-field">{t(item.provider==="baidu"?"administration:apps.baiduKey":item.provider==="feishu"?"administration:apps.feishuKey":"administration:apps.secret")}
          <Input type="password" autoComplete="new-password" maxLength={4096} value={secret}
            placeholder={retained?t("administration:apps.keep"):""} disabled={!!loading}
            onChange={event=>{setSecret(event.target.value); reset();}}/>
        </label>
      </>}
      <details>
        <summary>{t("administration:apps.scope")}</summary>
        <code>{mode==="api"?item.api_scope:item.mcp_scope}</code>
      </details>
      {!registering && <div className="connection-field-title">
        {t("administration:apps.availability")}
        <SelectField value={enabled?"on":"off"} label={t("administration:apps.availability")}
          options={[{value:"on",label:t("administration:apps.active")},{value:"off",label:t("administration:apps.off")}]}
          disabled={!!loading} onChange={v=>{setEnabled(v==="on"); reset();}}/>
      </div>}
      {switching && <p role="alert">{t("administration:apps.reset",{count:item.connected})}</p>}
      {failure && <p role="alert">{failure}</p>}
      {checked && <p role="status">{checked}</p>}
      <div className="connection-footer">
        <Button size="sm" variant="outline" disabled={!!loading || !ready} onClick={()=>void submit("check")}>
          {loading==="check" && <Loader2 size={14} className="animate-spin"/>}{t("administration:apps.check")}
        </Button>
        <Button size="sm" variant="ghost" disabled={!!loading} onClick={()=>void close()}>{t("common.cancel")}</Button>
        <Button size="sm" disabled={!!loading || !ready} onClick={()=>void submit("save")}>
          {loading==="save" && <Loader2 size={14} className="animate-spin"/>}
          {t(registering?"administration:apps.register":"common.save")}
        </Button>
      </div>
    </div>
  </Modal>;
}
