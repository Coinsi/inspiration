import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronRight, Cloud, CloudDownload, FileAudio, FileText, Film,
  Folder, FolderOpen, HardDrive, Image, Link2, Loader2, Unlink, X } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { Button } from "./ui/button";
import { useConfirm } from "./ui/confirm";
import { Modal } from "./ui/modal";
import { SearchField } from "./ui/search-field";
import { SelectField } from "./ui/select-field";
import type { ConversationAttachment } from "./workbench/attachmentUpload";
import "./cloud-drives.css";

export type Provider = "baidu" | "feishu" | "google";
type Account = {
  provider: Provider; connected: boolean; configured: boolean; assistant: boolean; transport?: "mcp" | "api";
};
export type ConnectionRequest = { provider: Provider; request_id: string; reconnect: boolean; query?: string };
type Continuation = { run_id: string; task_id: string; request_id: string };
export type ConnectedSource = { id: string; provider: Provider; name: string; kind: string; modified_at?: string };
export type CloudDocument = { id: string; name: string; provider: Provider; length: number };
type Transfer = { document?: CloudDocument; attachment?: ConversationAttachment };
type Entry = {
  name: string; kind: "folder" | "image" | "video" | "audio" | "text" | "unsupported" | "oversize";
  ticket: string; size_bytes?: number;
};
type Listing = { items: Entry[]; cursor?: string };
export const driveNames = { baidu: "account:drive.baidu", feishu: "account:drive.feishu", google: "account:drive.google" };
const icons = { baidu: Cloud, feishu: FolderOpen, google: HardDrive };
const fileIcons = { image: Image, video: Film, audio: FileAudio, text: FileText,
  folder: Folder, unsupported: FileText, oversize: FileText };

function useDrives() {
  const { me } = useAuth();
  return useQuery({
    queryKey:["personal-drives",me?.user.id], enabled:!!me,
    queryFn:({signal})=>api.get<Account[]>("/me/drives",{signal}),
    retry:false, staleTime:0,
  });
}

export function DriveIcon({provider}: {provider:Provider}) {
  const Icon = icons[provider];
  return <span className="drive-icon" data-kind={provider}><Icon size={20}/></span>;
}

// One popup and completion channel per attempt. OAuth credentials stay with the server.
// A blocked popup falls back to same-tab authorization and the server restores the chat.
function useDriveAccess(onUpdated?: () => void) {
  const { t } = useI18n();
  const query = useDrives();
  const [busy, setBusy] = useState<Provider>();
  const [failure, setFailure] = useState("");
  const waiting = useRef<(() => void) | null>(null);
  useEffect(() => () => waiting.current?.(), []);

  async function change(provider: Provider, action: "connect"|"allow"|"disconnect",
    assistant: boolean, continuation?: Continuation, onLinked?: () => void) {
    if (busy || waiting.current) return;
    setBusy(provider);
    setFailure("");
    const path = "/me/drives/" + provider;
    const popup = action === "connect" && "BroadcastChannel" in window
      ? window.open("about:blank", "_blank", "popup,width=620,height=780") : null;
    if (popup) popup.opener = null;
    const id = crypto.randomUUID();
    const channel = popup ? new BroadcastChannel("inspiration-drive-" + id) : null;
    let timer = 0;
    let active = true;
    function dispose() {
      active = false;
      window.clearInterval(timer);
      channel?.close();
      waiting.current = null;
    }
    waiting.current = dispose;
    async function done(ok: boolean, message?: string) {
      if (!active) return;
      dispose();
      if (!ok) setFailure(message || t("account:drive.failed"));
      onUpdated?.();
      const items = await query.refetch();
      if (ok && items.data?.some(item=>item.provider===provider && item.connected)) onLinked?.();
      setBusy(undefined);
    }
    try {
      if (action === "connect") {
        if (channel) channel.onmessage = event => {
          if (event.data === "linked" || event.data === "failed") void done(event.data === "linked");
        };
        const {url} = await api.post<{url:string}>(path + "/authorize", {
          assistant, continuation, channel:id,
        });
        if (!active) { popup?.close(); return; }
        if (!popup) { window.location.assign(url); return; }
        if (popup.closed) { await done(false); return; }
        popup.location.replace(url);
        // Only the server can resume an action. Closing this window refreshes
        // the projection, never sends the original prompt or grants access.
        const deadline = Date.now() + 600_000;
        timer = window.setInterval(() => {
          if (Date.now() > deadline || (popup.closed && document.hasFocus())) void done(false);
        }, 1000);
      } else {
        if (action === "disconnect") await api.del(path);
        else await api.put(path + "/assistant", {assistant, continuation});
        await done(true);
      }
    } catch (error) {
      popup?.close();
      await done(false, (error as Error).message);
    }
  }
  return { ...query, change, busy, failure };
}

export function CloudAccounts() {
  const { t } = useI18n();
  const confirm = useConfirm();
  const { data, isPending, error, refetch, change, busy, failure } = useDriveAccess();
  const [pending, setPending] = useState<Partial<Record<Provider,boolean>>>({});
  async function remove(item: Account) {
    const title = t("account:drive.disconnectTitle",{name:t(driveNames[item.provider])});
    if (!await confirm({title, message:t("account:drive.revokeInfo"), confirmText:t("account:drive.disconnect")})) return;
    setPending(old=>({...old,[item.provider]:false}));
    await change(item.provider, "disconnect", false);
  }
  return <section className="drive-accounts">
    <h3>{t("account:drive.title")}</h3>
    <p>{t("account:drive.access")}</p>
    {isPending && <Loader2 className="animate-spin" size={18}/>}
    {error && <Button variant="outline" size="sm" onClick={()=>void refetch()}>{t("common:retry")}</Button>}
    {failure && <p role="alert">{failure}</p>}
    {data?.map(item=>{
      const name = t(driveNames[item.provider]);
      const assistant = item.connected ? !!item.assistant : pending[item.provider] ?? true;
      return <div key={item.provider} className="drive-account-row drive-account-setting">
        <DriveIcon provider={item.provider}/>
        <div className="drive-info">
          <strong>{name}</strong>
          <small>{!item.configured ? t("account:drive.notConfigured") :
            item.connected ? <><Check size={12}/>{t("account:drive.connected")}</> : t("account:drive.disconnected")}
            {item.transport==="mcp" && <> · {t("account:drive.docsOnly")}</>}</small>
        </div>
        {item.configured && <div className="drive-permission">
          <SelectField label={t("account:drive.permission",{name})} value={assistant?"assistant":"manual"}
            disabled={!!busy} options={[
              {value:"assistant",label:t("account:drive.assistant"),description:t("account:drive.assistantHelp")},
              {value:"manual",label:t("account:drive.manual"),description:t("account:drive.manualHelp")},
            ]} onChange={v=>item.connected ? void change(item.provider,"allow",v==="assistant") :
              setPending(old=>({...old,[item.provider]:v==="assistant"}))}/>
        </div>}
        <div className="drive-account-actions">
          {item.configured && <Button size="sm" variant="outline" disabled={!!busy}
            onClick={()=>void change(item.provider,"connect",assistant)}>
            {busy===item.provider ? <Loader2 className="animate-spin" size={14}/> : <Link2 size={14}/>}
            {t(item.connected ? "account:drive.reconnect" : "account:drive.connect")}
          </Button>}
          {item.connected && <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void remove(item)}
            aria-label={t("account:drive.disconnectTitle",{name})} title={t("account:drive.disconnect")}>
            <Unlink size={15}/>
          </Button>}
        </div>
      </div>;
    })}
  </section>;
}

export function ConnectApp({ runId, taskId, request, disabled, refresh, inspect }: {
  runId:string; taskId:string; request:ConnectionRequest; disabled:boolean; refresh:()=>void; inspect:()=>void;
}) {
  const { t } = useI18n();
  const { data, isPending, error, refetch, change, busy, failure } = useDriveAccess(refresh);
  const { provider, request_id, reconnect } = request;
  const account = data?.find(row=>row.provider===provider);
  const target = {run_id:runId, task_id:taskId, request_id};
  const allow = account?.connected && !reconnect;
  const name = t(driveNames[provider]);
  return <section className="drive-request production-question" aria-busy={!!busy} aria-label={name}>
    <DriveIcon provider={provider}/>
    <div className="drive-request-content">
      <strong>{t(reconnect ? "account:drive.relinkTitle" :
        account?.transport==="mcp" ? "account:drive.requestDocs" : "account:drive.requestTitle",{name})}</strong>
      {request.query && <span className="drive-request-query">{t("account:drive.lookup",{query:request.query})}</span>}
      <p>{data && !account?.configured ? t("account:drive.disabled") :
        busy ? t("account:drive.authorizing") : t("account:drive.requestInfo")}</p>
      {failure && <p className="drive-failure" role="alert">{failure}</p>}
      <div className="drive-request-actions">
        {isPending ? <Loader2 className="animate-spin" size={16}/> :
          error ? <Button size="sm" variant="outline" onClick={()=>void refetch()}>{t("common:retry")}</Button> :
          account?.configured && <Button size="sm" disabled={disabled || !!busy}
            onClick={()=>void change(provider,allow?"allow":"connect",true,target)}>
            {busy ? <Loader2 size={14} className="animate-spin"/> : <Link2 size={14}/>}
            {t(allow ? "account:drive.allowContinue" : reconnect ? "account:drive.retryContinue" : "account:drive.connectContinue")}
          </Button>}
        <Button size="sm" variant="ghost" disabled={disabled || !!busy}
          onClick={()=>void change(provider,"allow",false,target)}>{t("account:drive.skip")}</Button>
        <button type="button" className="drive-request-details" onClick={inspect}>{t("account:drive.details")}</button>
      </div>
    </div>
  </section>;
}

function bytes(size?: number) {
  if (!size) return "";
  return size > 1024*1024 ? (size/1024/1024).toFixed(1) + " MB" : Math.ceil(size/1024) + " KB";
}

function FileBrowser({ provider, back, project, accept, busy, setBusy, canAttach, canRead, searchOnly }: {
  searchOnly: boolean;
  provider: Provider; back:()=>void; project:string; accept:(v:Transfer)=>void;
  busy:boolean; setBusy:(v:boolean)=>void; canAttach:boolean; canRead:boolean;
}) {
  const { t } = useI18n();
  const [folders,setFolders] = useState<Entry[]>([]);
  const [input,setInput] = useState("");
  const [query,setQuery] = useState("");
  const [pages,setPages] = useState<string[]>([]);
  const [result,setResult] = useState<Listing>();
  const [error,setError] = useState("");
  const [retry,refresh] = useState(0);
  const [chosen,choose] = useState<Entry>();
  const request = useRef({ticket:"",key:""});
  const current = folders[folders.length-1];
  const cursor = pages[pages.length-1];
  const searchAllowed = provider!=="feishu" || !current;
  const promptSearch = searchOnly && !query;
  const loading = !promptSearch && !error && !result;
  useEffect(()=>{
    const control = new AbortController();
    setResult(undefined); choose(undefined); setError("");
    if (promptSearch) return;
    void api.post<Listing>("/me/drives/"+provider+"/files",{
      query, cursor, folder:current?.ticket,
    },{signal:control.signal}).then(data=>{
      if(!control.signal.aborted) setResult(data);
    }).catch(err=>{if(!control.signal.aborted) setError(err.message);});
    return ()=>control.abort();
  },[current, cursor, provider, query, retry, promptSearch]);
  const walk = (next:Entry[]) => {setFolders(next); setPages([]); setInput(""); setQuery("");};
  async function bring() {
    if (!chosen || busy) return;
    setBusy(true); setError("");
    if (request.current.ticket !== chosen.ticket) {
      request.current={ticket:chosen.ticket,key:crypto.randomUUID()};
    }
    try {
      const imported = await api.post<Transfer>("/projects/"+project+"/drives/"+provider+"/import",{
        ticket:chosen.ticket, request_key:request.current.key,
      });
      accept(imported);
    } catch(err) {setError((err as Error).message);}
    finally {setBusy(false);}
  }
  return <>
    <div className="drive-navigation">
      <Button variant="ghost" size="sm" onClick={()=>current ? walk(folders.slice(0,-1)) : back()} disabled={busy}
        aria-label={t("account:drive.back")}><ArrowLeft size={16}/></Button>
      <b title={current?.name || t(driveNames[provider])}>{current?.name || t(driveNames[provider])}</b>
    </div>
    {searchAllowed && <form className="drive-query" onSubmit={event=>{
      event.preventDefault(); setPages([]); setQuery(input.trim()); refresh(i=>i+1);
    }}>
      <SearchField label={t("account:drive.search")} placeholder={t("account:drive.search")} value={input} disabled={busy}
        onValueChange={setInput} maxLength={provider==="baidu"?30:100}
        onClear={()=>{setPages([]);setQuery("");}}/>
      <Button type="submit" variant="outline" disabled={loading || busy || (searchOnly && !input.trim())}>{t("account:drive.find")}</Button>
    </form>}
    {error && <p className="drive-failure" role="alert">{error}
      {!result && <Button variant="ghost" onClick={()=>refresh(i=>i+1)}>{t("common:retry")}</Button>}
    </p>}
    <div className="drive-list" aria-busy={loading} key={cursor || current?.ticket || query}>
      {loading && <Loader2 size={18} className="animate-spin mx-auto"/>}
      {promptSearch && <p>{t("account:drive.searchDocs")}</p>}
      {result && !result.items.length && <p>{t("account:drive.empty")}</p>}
      {result?.items.map(item=>{
        const Icon = fileIcons[item.kind], directory = item.kind==="folder";
        const selected = item.ticket===chosen?.ticket;
        const unsupported = item.kind==="unsupported" || item.kind==="oversize";
        const full = !directory && (item.kind==="text" ? !canRead : !canAttach);
        const note = unsupported ? t("account:drive."+item.kind) : full ? t("account:drive.limit") : bytes(item.size_bytes);
        return <button key={item.ticket} type="button" disabled={busy || unsupported || full}
          aria-pressed={directory?undefined:selected} onClick={()=>directory?walk([...folders,item]):choose(item)}>
          <span className="drive-icon" data-kind={item.kind}><Icon size={17}/></span>
          <span className="drive-item-title" title={item.name}>{item.name}</span>
          <small>{note}</small>
          {directory?<ChevronRight size={15}/>:selected?<Check size={15}/>:<span className="w-4"/>}
        </button>;
      })}
    </div>
    <div className="drive-actions">
      <div>
        {(cursor || result?.cursor) && <>
          <Button size="sm" variant="ghost" disabled={!cursor || busy}
            onClick={()=>setPages(p=>p.slice(0,-1))}>{t("account:drive.prev")}</Button>
          <Button size="sm" variant="ghost" disabled={!result?.cursor || busy}
            onClick={()=>setPages(p=>[...p,result!.cursor!])}>{t("account:drive.next")}</Button>
        </>}
      </div>
      <Button disabled={!chosen || busy} onClick={()=>void bring()}>
        {busy?<Loader2 size={15} className="animate-spin"/>:<CloudDownload size={15}/>}
        {t(busy?"account:drive.importing":"account:drive.add")}
      </Button>
    </div>
  </>;
}

export function CloudPicker({ project, close, add, canAttach, canRead }: {
  project:string; close:()=>void; add:(v:Transfer)=>void; canAttach:boolean; canRead:boolean;
}) {
  const { t } = useI18n();
  const [params,setParams] = useSearchParams();
  const {data, isPending, error,refetch, change, busy:linking, failure} = useDriveAccess();
  const [provider,setProvider] = useState<Provider>();
  const [busy,setBusy] = useState(false);
  const available = data?.filter(item=>item.configured);
  const manage = ()=>{
    close();
    const next = new URLSearchParams(params);
    next.set("account","drives");
    setParams(next,{replace:true});
  };
  return <Modal open onClose={close} closeDisabled={busy} title={t("workbench:search.cloud")} width={600}>
    {provider ? <FileBrowser provider={provider} project={project} accept={add} back={()=>setProvider(undefined)}
      searchOnly={available?.find(item=>item.provider===provider)?.transport==="mcp"}
      busy={busy} setBusy={setBusy} canAttach={canAttach} canRead={canRead}/> :
      <div className="drive-accounts">
        {isPending && <Loader2 size={18} className="animate-spin"/>}
        {error && <Button variant="outline" onClick={()=>void refetch()}>{t("common:retry")}</Button>}
        {failure && <p role="alert">{failure}</p>}
        {available?.map(item=><button type="button" key={item.provider} className="drive-account-row" disabled={!!linking}
          onClick={()=>item.connected ? setProvider(item.provider) : void change(item.provider,"connect",false,undefined,()=>setProvider(item.provider))}>
          <DriveIcon provider={item.provider}/><strong className="flex-1 text-left">{t(driveNames[item.provider])}</strong>
          {linking===item.provider ? <Loader2 size={16} className="animate-spin"/> : item.connected
            ? <ChevronRight size={16}/> : <span className="drive-picker-link"><Link2 size={14}/>{t("account:drive.connect")}</span>}
        </button>)}
        {data && !available?.length && <p>{t("account:drive.offline")}</p>}
        {available?.some(item=>!item.connected) && <p>{t("account:drive.manualHelp")}</p>}
        <Button variant="outline" size="sm" onClick={manage}>{t("account:drive.manage")}</Button>
      </div>}
  </Modal>;
}

export function CloudChips({documents, remove, select}: {
  documents?:CloudDocument[]; remove?:(id:string)=>void; select?:(doc:CloudDocument)=>void;
}) {
  const { t }=useI18n();
  if (!documents?.length) return null;
  return <span className="search-turn">{documents.map(doc=>{
    const label=<><FileText size={14}/><span>{doc.name}</span></>;
    const info=t(driveNames[doc.provider])+" · "+t("account:drive.length",{count:doc.length});
    if (select) return <button type="button" key={doc.id} title={info}
      aria-label={t("workbench:search.use",{title:doc.name})} onClick={()=>select(doc)}>{label}</button>;
    return remove ? <button type="button" key={doc.id} title={info} onClick={()=>remove(doc.id)}
      aria-label={t("workbench:search.remove",{title:doc.name})}>{label}<X size={13}/></button>
      : <span key={doc.id} title={info}>{label}</span>;
  })}</span>;
}
