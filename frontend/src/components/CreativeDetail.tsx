import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, BadgeCheck, Bookmark, BookOpen, Check, Copy, ExternalLink, FilePlus2,
  FolderPlus, Heart, Link2, PencilLine, Send, Sparkles, ThumbsUp } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { api, type Project } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { authorName, creativeDetail, editionPath, label, pin, type Listing, type Edition, type Detail } from "@/lib/creative";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { CreativeEditor } from "@/components/CreativeEditor";
import { EffectCover } from "@/components/EffectCover";

type Options = {
  item: Edition | null; shared: string | null; admin: boolean; projectId: string;
  close: () => void; select: (value: Edition) => void; creator: (entry: Listing) => void;
};
type Action = { group: "pin" | "manage" | "review" | "restore"; action: string };
type Installation = { revision: number | null; local_id: string | null };

export function CreativeDetail(options: Options) {
  const {item, shared, admin, close} = options;
  const {me} = useAuth();
  const resource = useQuery({
    queryKey:["creative","details",me?.user.id,admin,shared,item?.id,item?.revision],
    retry:false, staleTime:0, gcTime:0,
    queryFn: ({signal}) => shared
      ? api.post<Detail>("/creative/shared",{token:sessionStorage.getItem("creative-share-"+shared) || ""},{signal})
      : creativeDetail(item!,admin,signal),
  });
  const r = resource.data;
  return <Modal open width={820} title={admin ? label("reviewOpen") : shared ? label("fromLink") : label("info")}
    onClose={close} bodyClassName="min-h-0 overflow-y-auto">
    {resource.isError ? <div className="creative-empty" role="alert"><p>{resource.error.message}</p>
      <Button size="sm" variant="outline" onClick={() => void resource.refetch()}>{label("retry")}</Button></div> :
      !r ? <p role="status" className="p-6">{label("loading")}</p> :
        <EditionBody key={r.id + r.revision} {...options} r={r}/>}
  </Modal>;
}

function EditionBody({r, admin, projectId, close, select, creator}: Options & {r: Detail}) {
  useI18n();
  const [editing,setEditing] = useState<"new"|"edit">();
  const [choose, setChoose] = useState<"use"|"install">();
  const [reason,setReason] = useState(""), [link,setLink] = useState("");
  const [versions,setVersions] = useState(false);
  const [play,setPlay] = useState(false);
  const qc = useQueryClient(), toast = useToast(), confirm = useConfirm(), navigate = useNavigate();
  const path = "/creative/" + r.id;
  const current = r.latest === r.revision;
  const pinned = r.enabled === r.revision;
  const history = useQuery({
    queryKey: ["creative","history",r.id], enabled:versions,
    queryFn: () => api.get<{revision:number; title:string}[]>(path+"/history"),
  });
  const change = useMutation({
    mutationFn: async ({group,action}: Action) => {
      const version = {revision:r.revision,action};
      if (group === "pin") await pin(r,action);
      if (group === "review") await api.post("/admin"+path,{
        ...version, reason, request_key:crypto.randomUUID(),
        expected_at:action==="approve" || action==="reject" ? r.submitted_at : r.published_at,
      });
      if (group === "manage") {
        const value = await api.post<{token?:string}>(path+"/manage",{...version,request_key:crypto.randomUUID()});
        if (value.token) setLink(window.location.origin+"/creative/link#share="+value.token);
        if (action === "revoke") setLink("");
      }
    },
    onSuccess: (_,cmd) => {
      if (cmd.group==="review" || cmd.action==="archive") close();
      toast.push(label("processed"),"success");
      void qc.invalidateQueries({queryKey:["creative"]});
      void qc.invalidateQueries({queryKey:["composer-commands"]});
    },
    onError: e=>toast.push(e.message,"error"),
  });
  const busy = change.isPending;
  const act = async (group:Action["group"], action:string, check?:string) => {
    if (busy || (check && !await confirm({title:label(action==="remove" ? "unlist" : action),
      message:label(check),danger:action==="archive" || action==="unlist" || action==="remove"}))) return;
    change.mutate({group,action});
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(link); toast.push(label("copied"),"success"); }
    catch { toast.push(label("linkFail"),"error"); }
  };
  const start = (op:"install"|"use") => {
    if (projectId && op === "use") navigate(editionPath(projectId,r));
    else setChoose(op);
  };
  const newer = !r.owned && r.published && r.published > r.revision ? r.published : null;
  return <div className="creative-detail" data-kind={r.kind}>
    <div className="creative-detail-top">
      <div className="creative-info-line"><span>{label(r.kind)}</span><span>{label("topic."+r.category)}</span>
        <span>{label("version",{version:r.revision})}</span>
        {r.official ? <span><BadgeCheck size={15}/>{label("official")}</span> :
          <button type="button" title={label("creator")} disabled={admin || r.from_link || !r.published} onClick={()=>creator(r)}>
            {authorName(r)} {!!r.published && !admin && !r.from_link && <ArrowUpRight size={13}/>}
          </button>}
      </div>
      <h2>{r.title}</h2>
      {r.description && <p>{r.description}</p>}
      {!!r.tags.length && <div className="creative-info-line">{r.tags.map((tag,i)=><span key={i}>#{tag}</span>)}</div>}
    </div>
    {r.cover_image && <EffectCover src={r.cover_image} name={r.title} layout="original" zoomable/>}
    {r.sample_video && <div>
      {!play ? <Button variant="outline" onClick={() => setPlay(true)}><ExternalLink size={15}/>{label("play")}</Button>
        : <video className="creative-video" src={r.sample_video} controls preload="metadata"/>}
      <a className="text-xs text-muted-foreground ml-2 hover:underline" target="_blank" rel="noopener noreferrer"
        href={r.sample_video}>{new URL(r.sample_video).hostname}</a>
    </div>}
    {r.example && <section className="creative-example"><h3>{label("example")}</h3><p>{r.example}</p></section>}
    <section><h3>{label(r.kind==="skill"?"instructions":"body")}</h3><p>{r.body}</p></section>
    {r.negative && <section><h3>{label("negative")}</h3><p>{r.negative}</p></section>}
    {!!r.required_tools.length && <section><h3>{label("tools")}</h3>
      <p>{r.required_tools.join(" · ")}</p><small>{label("toolsHint")}</small></section>}
    {!!r.files.length && <section><h3>{label("files")}</h3>{r.files.map(file =>
      <details key={file.path}><summary>{file.path}</summary>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap">{file.encoding==="utf-8" ? file.content : file.encoding}</pre>
      </details>)}</section>}
    {r.review && <section><h3>{label("review")}</h3><p>{r.review}</p></section>}
    {admin ? <section>
      <Textarea aria-label={label("review")} value={reason} placeholder={label("reason")} maxLength={500} onChange={e=>setReason(e.target.value)}/>
      <div className="creative-actions mt-3">
        {r.pending===r.revision ? <>
          <Button disabled={busy || r.owned} onClick={()=>void act("review","approve")}><Check size={14}/>{label("approve")}</Button>
          <Button variant="outline" disabled={busy || r.owned || !reason.trim()} onClick={()=>void act("review","reject")}>{label("reject")}</Button>
        </> : <>
          <Button disabled={busy || r.owned} onClick={()=>void act("review",r.featured?"unfeature":"feature")}>{label(r.featured?"unfeature":"feature")}</Button>
          <Button variant="outline" disabled={busy || r.owned || !reason.trim()} onClick={()=>void act("review","remove","unlistAsk")}>{label("unlist")}</Button>
        </>}
      </div>
    </section> : r.from_link ? <section><p>{label("shareOnly")}</p>
      <Button className="mt-3" onClick={()=>setEditing("new")}><Copy size={15}/>{label("copy")}</Button></section> :
      <>
        <div className="creative-actions">
          <Button variant="outline" size="sm" disabled={busy} aria-pressed={r.favorite}
            onClick={()=>void act("pin",r.favorite?"unfavorite":"favorite")}>
            <Heart size={14} fill={r.favorite?"currentColor":"none"}/>{label(r.favorite?"unfavorite":"favorite")} {r.favorites||""}</Button>
          {!r.owned && <Button variant="outline" size="sm" aria-pressed={r.voted} disabled={busy}
            onClick={()=>void act("pin",r.voted?"unhelpful":"helpful")}>
            <ThumbsUp size={14} fill={r.voted?"currentColor":"none"}/>{label("helpful")} {r.helpful||""}</Button>}
          <Button variant="outline" size="sm" onClick={()=>setEditing("new")}><Copy size={14}/>{label("copy")}</Button>
          {r.kind==="skill" && <Button size="sm" disabled={busy} variant={pinned?"default":"outline"}
            onClick={()=>void act("pin",pinned?"disable":"enable",pinned?undefined:"enableHint")}>
            <Sparkles size={14}/>{label(pinned?"disable":r.enabled?"enableNew":"enable")}</Button>}
          {newer && <Button size="sm" variant="ghost" onClick={()=>select({id:r.id,revision:newer})}>{label("findNew",{version:newer})}</Button>}
        </div>
        {r.owned && <div className="creative-ownership">
          <h3>{label("activity")}</h3>
          <div className="creative-actions">
            <Button size="sm" variant="outline" onClick={()=>setEditing("edit")}><PencilLine size={14}/>{label(current?"edit":"restore")}</Button>
            <Button size="sm" variant="outline" onClick={()=>setVersions(v=>!v)}><BookOpen size={14}/>{label("history")}</Button>
            {current && <>
              {r.published!==r.revision && r.pending!==r.revision && <Button variant="outline" size="sm" disabled={busy}
                onClick={()=>void act("manage","submit","submitAsk")}><Send size={14}/>{label("submit")}</Button>}
              {r.pending && <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act("manage","withdraw")}>{label("withdraw")} v{r.pending}</Button>}
              {r.published && <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act("manage","unlist","unlistAsk")}>{label("unlist")} v{r.published}</Button>}
              <Button variant="outline" size="sm" disabled={busy} onClick={()=>void act("manage","share","shareAsk")}><Link2 size={14}/>{label(r.linked?"shareNew":"share")}</Button>
              {r.linked && <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act("manage","revoke")}>{label("revoke")} v{r.linked}</Button>}
              <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act("manage","archive","archiveAsk")}>{label("archive")}</Button>
            </>}
          </div>
          {versions && <div className="mt-3">
            {history.isError ? <p role="alert">{history.error.message}</p> :
              <StudioSelect aria-label={label("history")} value={r.revision} onValueChange={v=>select({id:r.id,revision:Number(v)})}>
                {(history.data || [r]).map(v=><option key={v.revision} value={v.revision}>v{v.revision} · {v.title}</option>)}
              </StudioSelect>}
          </div>}
          {link && <div className="mt-4 space-y-2"><p>{label("linkReady")}</p><div className="flex gap-2">
            <Input readOnly aria-label={label("share")} value={link} onClick={e=>e.currentTarget.select()}/>
            <Button variant="outline" onClick={()=>void copy()}>{label("copyLink")}</Button>
          </div></div>}
        </div>}
        <div className="creative-actions creative-sticky">
          {!r.owned && <Button variant="ghost" disabled={busy} onClick={()=>void act("pin",r.saved===r.revision?"remove":"save")}>
            <Bookmark size={15}/>{r.saved && r.saved!==r.revision ? label("updatePin",{version:r.revision}) : label(r.saved?"remove":"add")}</Button>}
          <Button variant="outline" onClick={()=>start("install")}><FolderPlus size={15}/>{label("install")}</Button>
          <Button onClick={()=>start("use")}><ArrowUpRight size={15}/>{label("use")}</Button>
        </div>
      </>}
    {editing && <CreativeEditor initial={r} edit={editing==="edit"?{id:r.id,revision:r.latest!}:undefined}
      close={()=>setEditing(undefined)} done={select}/>}
    {choose && <ChooseProject item={r} projectId={projectId} op={choose} close={()=>setChoose(undefined)} done={close}/>}
  </div>;
}

function ChooseProject({item,projectId,op,close,done}: {item:Detail; projectId:string;op:"use"|"install";close:()=>void;done:()=>void}) {
  const [selected,setSelected] = useState(projectId);
  const navigate=useNavigate(),qc=useQueryClient(),toast=useToast(),confirm=useConfirm();
  const projects=useQuery({queryKey:["projects"],queryFn:()=>api.get<Project[]>("/projects")});
  const id=projects.data?.find(p=>p.id===selected)?.id || projects.data?.[0]?.id || "";
  const path="/projects/"+id+"/creative/"+item.id;
  const installed=useQuery({queryKey:["creative","installed",id,item.id,item.revision],enabled:!!id && op==="install",
    queryFn:()=>api.get<Installation>(path+"?revision="+item.revision)});
  const prev=installed.data?.revision || 0;
  const action=useMutation({
    mutationFn:async()=>{
      if (op==="use") { navigate(editionPath(id,item)); return; }
      if (prev && !await confirm({title:label("upgrade"),message:label("upgradeAsk",{from:prev,to:item.revision})})) return;
      await api.post(path,{revision:item.revision,upgrade_from:prev||null});
      for (const name of ["creative","prompts","fragments","skills","composer-commands","creative-skills"])
        void qc.invalidateQueries({queryKey:[name]});
      toast.push(label("installed"),"success"); done();
    },
  });
  const error=projects.error || installed.error || action.error;
  return <Modal open onClose={close} closeDisabled={action.isPending} title={label("chooseProject")} width={480}>
    <div className="space-y-4">
      {op === "install" && <p className="text-sm text-muted-foreground">{label("installHint")}</p>}
      {projects.isSuccess && !id ? <Link to="/projects" className="underline">{label("noProject")}</Link> :
        <StudioSelect value={id} onValueChange={v=>{setSelected(v);action.reset();}} disabled={action.isPending}
          aria-label={label("chooseProject")}>{(projects.data||[]).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</StudioSelect>}
      {!!prev && <p className="text-sm">{label("installedVersion",{version:prev})}</p>}
      {error && <p role="alert" className="text-danger text-sm">{error.message}</p>}
      <div className="flex gap-2 justify-end"><Button variant="ghost" onClick={close}>{label("cancel")}</Button>
        <Button disabled={!id || action.isPending || (op==="install" && (!installed.isSuccess || prev>=item.revision))}
          onClick={()=>action.mutate()}><FilePlus2 size={15}/>{label(prev>=item.revision?"same":prev?"upgrade":op)}</Button></div>
    </div>
  </Modal>;
}
