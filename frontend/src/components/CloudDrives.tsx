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
import type { ConversationAttachment } from "./workbench/attachmentUpload";
import "./cloud-drives.css";

type Provider = "baidu" | "feishu" | "google";
type Account = { provider: Provider; connected: boolean; configured: boolean };
export type CloudDocument = { id: string; name: string; provider: Provider; length: number };
type Transfer = { document?: CloudDocument; attachment?: ConversationAttachment };
type Entry = {
  name: string; kind: "folder" | "image" | "video" | "audio" | "text" | "unsupported" | "oversize";
  ticket: string; size_bytes?: number;
};
type Listing = { items: Entry[]; cursor?: string };
const names = { baidu: "account:drive.baidu", feishu: "account:drive.feishu", google: "account:drive.google" };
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

function DriveIcon({provider}: {provider:Provider}) {
  const Icon = icons[provider];
  return <span className="drive-icon" data-kind={provider}><Icon size={20}/></span>;
}

export function CloudAccounts() {
  const { t } = useI18n();
  const confirm = useConfirm();
  const { data, isPending, error, refetch } = useDrives();
  const [busy, setBusy] = useState<Provider>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!("BroadcastChannel" in window)) return;
    const channel = new BroadcastChannel("inspiration-drive");
    channel.onmessage = event => {
      if (event.data === "failed") setFailure(t("account:drive.failed"));
      if (event.data === "linked") { setFailure(""); void refetch(); }
    };
    return () => channel.close();
  }, [refetch, t]);
  async function change(item: Account, remove: boolean) {
    if (remove && !await confirm({title:t("account:drive.disconnectTitle",{name:t(names[item.provider])}),
      message:t("account:drive.revokeInfo"),confirmText:t("account:drive.disconnect")})) return;
    setBusy(item.provider);
    setFailure("");
    const path = "/me/drives/" + item.provider;
    // Create a window during the user gesture, and remove its opener before navigation.
    const popup = remove ? null : window.open("about:blank", "_blank", "popup,width=620,height=780");
    if (popup) popup.opener = null;
    try {
      if (remove) {
        await api.del(path);
        await refetch();
      } else {
        const { url } = await api.post<{url:string}>(path + "/authorize");
        if (popup && !popup.closed) popup.location.replace(url);
        else window.location.assign(url);
      }
    } catch (err) {
      popup?.close();
      setFailure((err as Error).message);
    } finally { setBusy(undefined); }
  }
  return <section className="drive-accounts">
    <h3>{t("account:drive.title")}</h3>
    <p>{t("account:drive.access")}</p>
    {isPending && <Loader2 className="animate-spin" size={18}/>}
    {error && <Button variant="outline" size="sm" onClick={()=>void refetch()}>{t("common:retry")}</Button>}
    {failure && <p role="alert">{failure}</p>}
    {data?.map(item=><div key={item.provider} className="drive-account-row">
      <DriveIcon provider={item.provider}/>
      <div className="drive-info">
        <strong>{t(names[item.provider])}</strong>
        <small>{!item.configured ? t("account:drive.notConfigured") :
          item.connected ? <><Check size={12}/>{t("account:drive.connected")}</> : t("account:drive.disconnected")}</small>
      </div>
      {item.configured && <Button size="sm" variant="outline" disabled={!!busy} onClick={()=>void change(item, false)}>
        {busy===item.provider ? <Loader2 className="animate-spin" size={14}/> : <Link2 size={14}/>}
        {t(item.connected ? "account:drive.reconnect" : "account:drive.connect")}
      </Button>}
      {item.connected && <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void change(item, true)}
        aria-label={t("account:drive.disconnectTitle",{name:t(names[item.provider])})} title={t("account:drive.disconnect")}>
        <Unlink size={15}/>
      </Button>}
    </div>)}
  </section>;
}

function bytes(size?: number) {
  if (!size) return "";
  return size > 1024*1024 ? (size/1024/1024).toFixed(1) + " MB" : Math.ceil(size/1024) + " KB";
}

function FileBrowser({ provider, back, project, accept, busy, setBusy, canAttach, canRead }: {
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
  const loading = !error && !result;
  useEffect(()=>{
    const control = new AbortController();
    setResult(undefined); choose(undefined); setError("");
    void api.post<Listing>("/me/drives/"+provider+"/files",{
      query, cursor, folder:current?.ticket,
    },{signal:control.signal}).then(data=>{
      if(!control.signal.aborted) setResult(data);
    }).catch(err=>{if(!control.signal.aborted) setError(err.message);});
    return ()=>control.abort();
  },[current, cursor, provider, query, retry]);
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
      <b title={current?.name || t(names[provider])}>{current?.name || t(names[provider])}</b>
    </div>
    {searchAllowed && <form className="drive-query" onSubmit={event=>{
      event.preventDefault(); setPages([]); setQuery(input.trim()); refresh(i=>i+1);
    }}>
      <SearchField label={t("account:drive.search")} placeholder={t("account:drive.search")} value={input} disabled={busy}
        onValueChange={setInput} maxLength={provider==="baidu"?30:100}
        onClear={()=>{setPages([]);setQuery("");}}/>
      <Button type="submit" variant="outline" disabled={loading || busy}>{t("account:drive.find")}</Button>
    </form>}
    {error && <p className="drive-failure" role="alert">{error}
      {!result && <Button variant="ghost" onClick={()=>refresh(i=>i+1)}>{t("common:retry")}</Button>}
    </p>}
    <div className="drive-list" aria-busy={loading} key={cursor || current?.ticket || query}>
      {loading && <Loader2 size={18} className="animate-spin mx-auto"/>}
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
  const {data, isPending, error,refetch} = useDrives();
  const [provider,setProvider] = useState<Provider>();
  const [busy,setBusy] = useState(false);
  const connected = data?.filter(item=>item.configured && item.connected);
  const manage = ()=>{
    close();
    const next = new URLSearchParams(params);
    next.set("account","drives");
    setParams(next,{replace:true});
  };
  return <Modal open onClose={close} closeDisabled={busy} title={t("workbench:search.cloud")} width={600}>
    {provider ? <FileBrowser provider={provider} project={project} accept={add} back={()=>setProvider(undefined)}
      busy={busy} setBusy={setBusy} canAttach={canAttach} canRead={canRead}/> :
      <div className="drive-accounts">
        {isPending && <Loader2 size={18} className="animate-spin"/>}
        {error && <Button variant="outline" onClick={()=>void refetch()}>{t("common:retry")}</Button>}
        {connected?.map(item=><button type="button" key={item.provider} className="drive-account-row" onClick={()=>setProvider(item.provider)}>
          <DriveIcon provider={item.provider}/><strong className="flex-1 text-left">{t(names[item.provider])}</strong><ChevronRight size={16}/>
        </button>)}
        {data && !connected?.length && <p>{t(data.some(item=>item.configured)?"account:drive.pleaseLink":"account:drive.offline")}</p>}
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
    const info=t(names[doc.provider])+" · "+t("account:drive.length",{count:doc.length});
    if (select) return <button type="button" key={doc.id} title={info}
      aria-label={t("workbench:search.use",{title:doc.name})} onClick={()=>select(doc)}>{label}</button>;
    return remove ? <button type="button" key={doc.id} title={info} onClick={()=>remove(doc.id)}
      aria-label={t("workbench:search.remove",{title:doc.name})}>{label}<X size={13}/></button>
      : <span key={doc.id} title={info}>{label}</span>;
  })}</span>;
}
