import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, BadgeCheck, Bookmark, History, Check, Copy, ExternalLink, FilePlus2,
  FolderPlus, Play, Star, Link2, PencilLine, Send, Sparkles, ThumbsUp } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, type Project } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { authorName, creativeDetail, creativeScene, creativeText, editionPath, editionUrl, label, pin, type Listing, type Edition, type Detail } from "@/lib/creative";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { CreativeEditor } from "@/components/CreativeEditor";
import { ShowcaseVideo } from "@/components/CreativeVideo";
import { SkillContents } from "@/components/SkillPackage";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { formatLocale } from "@/lib/localization";
import { EffectCover } from "@/components/EffectCover";

type Options = {
  item: Edition | null; shared: string | null; admin: boolean; projectId: string;
  close: () => void; select: (value: Edition) => void; creator: (entry: Listing) => void;
};
type Action = { group: "pin" | "manage" | "review" | "publish"; action: string; key: string };
type Installation = { revision: number | null; local_id: string | null };

export function CreativeDetail(options: Options) {
  const {item, shared, admin, close} = options;
  const {me} = useAuth();
  let token = "";
  if (shared) {
    try { token = sessionStorage.getItem("creative-share-"+shared) || ""; } catch { /* unavailable */ }
  }
  const invalid = !!shared && !/^[a-zA-Z0-9_-]{43}$/.test(token);
  const resource = useQuery({
    enabled:!invalid,
    queryKey:["creative","details",me?.user.id,admin,shared,item?.id,item?.revision],
    retry:false, staleTime:0, gcTime:0,
    queryFn: ({signal}) => shared
      ? api.post<Detail>("/creative/shared",{token},{signal})
      : creativeDetail(item!,admin,signal),
  });
  const r = resource.data;
  const expired = !!shared && resource.error instanceof ApiError && [403,404,422].includes(resource.error.status || 0);
  return <Modal open width={r ? (r.kind==="fragment" && !r.has_video && !r.sample_video && !r.cover_image ? 740 : 1200) : 560}
    title={r?.title || label(shared?"fromLink":"info")} onClose={close} bodyClassName="creative-modal min-h-0 flex flex-col">
    {invalid || expired ? <div className="creative-empty" role="alert"><h2>{label(invalid?"invalidShare":"expiredShare")}</h2>
      <p>{label("requestLink")}</p><Button variant="outline" onClick={close}>{label("backMarket")}</Button></div> :
    resource.isError ? <div className="creative-empty" role="alert"><p>{resource.error.message}</p>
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
  const [reading,setReading] = useState(false);
  const qc = useQueryClient(), toast = useToast(), confirm = useConfirm(), navigate = useNavigate();
  const path = "/creative/" + r.id;
  const official = admin && r.official;
  const assigned = admin && !r.official && r.pending === r.revision;
  const listed = r.published === r.revision;
  const current = r.latest === r.revision;
  const pinned = r.enabled === r.revision;
  const canUse = !admin && !r.from_link;
  const manageOwn = canUse && r.owned;
  const isSkill = r.kind === "skill";
  const scene = !r.cover_image && !r.sample_video && creativeScene(r);
  const visual = Boolean(scene || r.cover_image || r.sample_video || r.has_video);
  const showExample = !!r.example && (isSkill || !visual);
  const history = useQuery({
    queryKey: ["creative","history",official,r.id], enabled:versions && (official || manageOwn),
    queryFn: () => api.get<{revision:number; title:string}[]>((official?"/admin/creative/official/"+r.id:path)+"/history"),
  });
  const change = useMutation({
    mutationFn: async ({group,action,key}: Action) => {
      const version = {revision:r.revision,action};
      if (group === "pin") await pin(r,action);
      if (group === "publish") await api.post("/admin/creative/official/"+r.id+"/publish",{
        revision:r.revision, request_key:key, expected_at:r.published_at,
      });
      if (group === "review") await api.post("/admin"+path,{
        ...version, reason, request_key:key,
        expected_at:action==="approve" || action==="reject" ? r.submitted_at : r.published_at,
      });
      if (group === "manage") {
        const value = await api.post<{token?:string}>(path+"/manage",{...version,request_key:key});
        if (value.token) setLink(window.location.origin+"/creative/link#share="+value.token);
        if (action === "revoke") setLink("");
      }
    },
    onSuccess: (_,cmd) => {
      if (cmd.group==="review" || cmd.action==="archive") close();
      toast.push(label(cmd.group==="publish"?"publishedOfficial":"processed"),"success");
      void qc.invalidateQueries({queryKey:["creative"]});
      void qc.invalidateQueries({queryKey:["composer-commands"]});
    },
    onError: e=>toast.push(e.message,"error"),
  });
  const busy = change.isPending;
  const act = async (group:Action["group"], action:string, check?:string) => {
    if (busy || (check && !await confirm({title:label(action==="remove" ? "unlist" : action),
      message:label(check,{version:r.revision}),danger:action==="archive" || action==="unlist" || action==="remove"}))) return;
    change.mutate({group,action,key:crypto.randomUUID()});
  };
  const copy = async (text:string) => {
    try { await navigator.clipboard.writeText(text); toast.push(label("copied"),"success"); }
    catch { toast.push(label("copyFail"),"error"); }
  };
  const start = (op:"install"|"use") => {
    if (projectId && op === "use") navigate(editionPath(projectId,r));
    else setChoose(op);
  };
  const newer = !r.owned && r.published && r.published > r.revision ? r.published : null;
  const versionMenu = <Button type="button" variant="ghost" size="sm" aria-expanded={versions}
    onClick={()=>setVersions(v=>!v)}><History size={15}/>{label("history")}</Button>;
  const edit = <Button variant="outline" size="sm" disabled={busy} onClick={()=>setEditing("edit")}><PencilLine size={15}/>{label(current?"edit":"restore")}</Button>;
  const textBody = <div className="creative-text">
    <div className="creative-info-line"><strong>{label(r.kind)}</strong>
      <Button type="button" size="sm" variant="ghost" onClick={()=>void copy(creativeText(r))}><Copy size={14}/>{label("copyText")}</Button>
    </div>
    <p>{r.body}</p>
    {!!r.negative && <><h3>{label("negative")}</h3><p>{r.negative}</p></>}
  </div>;
  return <div className={"creative-detail" + (reading?" reading":"")} data-kind={r.kind}>
    <div className="creative-scroll">
      {!reading && <>
        <div className="creative-feature" data-pair={visual || (isSkill && showExample) || undefined}>
          {r.has_video ? <ShowcaseVideo item={r} admin={admin}/> : visual ? <EffectSample item={r} scene={scene || undefined}/> :
            isSkill && showExample && <div className="creative-quote"><span>{label("example")}</span><p>{r.example}</p></div>}
          <div className="creative-summary">
            <div className="creative-info-line">
              {r.official ? <span><BadgeCheck size={15}/>Inspiration · {label("official")}</span> :
                <button type="button" title={label("creator")} disabled={admin || r.from_link || !r.published} onClick={()=>creator(r)}>
                  {authorName(r)} {!!r.published && canUse && <ArrowUpRight size={13}/>}
                </button>}
              {!!r.used_by && <span>{label("used",{count:r.used_by})}</span>}
              {r.featured && listed && <span><Star size={13}/>{label("featured")}</span>}
              {(admin || manageOwn) && <span>{label(r.pending===r.revision?"waitReview":listed?"live":"draftVersion",{v:r.revision,version:r.revision})}</span>}
            </div>
            <h2>{r.title}</h2>
            {r.description && <p>{r.description}</p>}
            <div className="creative-info-line creative-categories"><span>{label("topic."+r.category)}</span>
              {r.tags.filter(tag => tag !== r.category && tag !== label("topic."+r.category)).map((tag,i)=><span key={i}>#{tag}</span>)}
            </div>
            {visual && !isSkill && textBody}
            <div className="creative-actions creative-primary">
              {canUse && <>
                <Button title={label("useHint")} onClick={()=>start("use")}>{label("use."+r.kind)}<ArrowUpRight size={16}/></Button>
                <Button variant="outline" onClick={()=>start("install")}><FolderPlus size={15}/>{label("install")}</Button>
              </>}
              {r.from_link && <Button onClick={()=>setEditing("new")}><Copy size={15}/>{label("copy")}</Button>}
              {official && current && !listed && <Button disabled={busy} onClick={()=>void act("publish","publish","publishAsk")}>
                <Send size={14}/>{label("publish")}</Button>}
              {(official || manageOwn) && edit}
              {manageOwn && current && !listed && r.pending!==r.revision && <Button variant="outline" disabled={busy}
                onClick={()=>void act("manage","submit","submitAsk")}><Send size={14}/>{label("submit")}</Button>}
              {newer && canUse && <Button size="sm" variant="ghost" onClick={()=>select({id:r.id,revision:newer})}>{label("findNew",{version:newer})}</Button>}
            </div>
            {r.from_link && <p className="mt-2 text-xs">{label("shareOnly")}</p>}
          </div>
        </div>
        {!visual && !isSkill && textBody}
        {r.example && (!isSkill || visual) && <div className="creative-caption"><h3>{label("example")}</h3><p>{r.example}</p></div>}
        {!!r.required_tools.length && <div className="creative-caption"><h3>{label("tools")}</h3>
          <p>{r.required_tools.join(" · ")}<small>{label("toolAccess")}</small></p></div>}
      </>}
      {isSkill && <SkillContents skill={{instructions:r.body, files:r.files, required_tools:r.required_tools}}
        onExpand={()=>setReading(v=>!v)} expanded={reading}/>}
      {!reading && <>
        {r.review && <div className="creative-caption"><h3>{label("review")}</h3><p>{r.review}</p></div>}
        {admin && (assigned || listed) && <div className="creative-review">
          {r.owned ? <p>{label("independent")}</p> :
            <Textarea rows={2} aria-label={label("review")} value={reason} placeholder={label("reason")} maxLength={500} onChange={e=>setReason(e.target.value)}/>}
          {!r.owned && <div className="creative-actions">
            {assigned ? <>
              <Button disabled={busy} onClick={()=>void act("review","approve")}><Check size={14}/>{label("approve")}</Button>
              <Button variant="outline" disabled={busy || !reason.trim()} onClick={()=>void act("review","reject")}>{label("reject")}</Button>
            </> : <>
              <Button variant="outline" disabled={busy} onClick={()=>void act("review",r.featured?"unfeature":"feature")}><Star size={14}/>{label(r.featured?"unfeature":"feature")}</Button>
              <Button variant="ghost" disabled={busy || !reason.trim()} onClick={()=>void act("review","remove","unlistAsk")}>{label("unlist")}</Button>
            </>}
          </div>}
        </div>}
      </>}
    </div>
    {!reading && (official || manageOwn) && versions && <div className="creative-panel">
      {history.isError ? <p role="alert">{history.error.message}</p> :
        <StudioSelect aria-label={label("history")} value={r.revision} onValueChange={v=>select({id:r.id,revision:Number(v)})}>
          {(history.data || [r]).map(v=><option key={v.revision} value={v.revision}>v{v.revision} · {v.title}{v.revision===r.published?" · "+label("published"):""}</option>)}
        </StudioSelect>}
    </div>}
    {manageOwn && link && <div className="creative-panel space-y-2"><p>{label("linkReady")}</p><div className="flex gap-2">
      <Input readOnly aria-label={label("share")} value={link} onClick={e=>e.currentTarget.select()}/>
      <Button variant="outline" onClick={()=>void copy(link)}>{label("copyLink")}</Button>
    </div></div>}
    <footer className="creative-footer">
      <div className="creative-info-line">
        <span>{label(r.kind)} · v{r.revision}</span>
        <time dateTime={r.updated_at}>{new Date(r.updated_at).toLocaleDateString(formatLocale())}</time>
      </div>
      <div className="creative-actions">
        {reading ? <Button size="sm" variant="ghost" onClick={()=>setReading(false)}>{label("backDetail")}</Button> :
        <>
          {(official || manageOwn) && versionMenu}
          {official && !current && <Button variant="outline" size="sm" onClick={()=>select({id:r.id,revision:r.latest!})}>
            {label("findNew",{version:r.latest})}</Button>}
          {canUse && <>
            {!r.owned && <Button variant="ghost" size="sm" aria-pressed={r.voted} disabled={busy} title={label("helpful")} aria-label={label("helpful")}
              onClick={()=>void act("pin",r.voted?"unhelpful":"helpful")}>
              <ThumbsUp size={16} fill={r.voted?"currentColor":"none"}/>{r.helpful||""}</Button>}
            <Button variant="ghost" size="sm" disabled={busy} aria-pressed={r.favorite}
              title={label(r.favorite?"unfavorite":"favorite")} aria-label={label(r.favorite?"unfavorite":"favorite")}
              onClick={()=>void act("pin",r.favorite?"unfavorite":"favorite")}>
              <Bookmark size={16} fill={r.favorite?"currentColor":"none"}/>{r.favorites||""}</Button>
            <ActionMenu label={label("more")}>
              {!r.owned && (!r.saved || r.saved<=r.revision) && <ActionMenuItem disabled={busy} onSelect={()=>void act("pin",r.saved===r.revision?"remove":"save")}>
                <Bookmark/>{r.saved && r.saved!==r.revision ? label("updatePin",{version:r.revision}) : label(r.saved?"remove":"add")}</ActionMenuItem>}
              {isSkill && <ActionMenuItem disabled={busy} onSelect={()=>void act("pin",pinned?"disable":"enable",pinned?undefined:"enableHint")}>
                <Sparkles/>{label(pinned?"disable":r.enabled?"enableNew":"enable")}</ActionMenuItem>}
              <ActionMenuItem onSelect={()=>setEditing("new")}><Copy/>{label("copy")}</ActionMenuItem>
              {listed && <ActionMenuItem onSelect={()=>void copy(window.location.origin+editionUrl(r))}><Link2/>{label("copyLink")}</ActionMenuItem>}
              {manageOwn && current && <>
                <ActionMenuSeparator/>
                {!!r.pending && <ActionMenuItem disabled={busy} onSelect={()=>void act("manage","withdraw")}>{label("withdraw")} v{r.pending}</ActionMenuItem>}
                <ActionMenuItem disabled={busy} onSelect={()=>void act("manage","share","shareAsk")}><Link2/>{label(r.linked?"shareNew":"share")}</ActionMenuItem>
                {!!r.linked && <ActionMenuItem disabled={busy} onSelect={()=>void act("manage","revoke")}>{label("revoke")} v{r.linked}</ActionMenuItem>}
                {!!r.published && <ActionMenuItem danger disabled={busy} onSelect={()=>void act("manage","unlist","unlistAsk")}>{label("unlist")} v{r.published}</ActionMenuItem>}
                <ActionMenuItem danger disabled={busy} onSelect={()=>void act("manage","archive","archiveAsk")}>{label("archive")}</ActionMenuItem>
              </>}
            </ActionMenu>
          </>}
        </>}
      </div>
    </footer>
    {editing && <CreativeEditor initial={r} official={official} edit={editing==="edit"?{id:r.id,revision:r.latest!}:undefined}
      close={()=>setEditing(undefined)} done={select}/>}
    {choose && <ChooseProject item={r} projectId={projectId} op={choose} close={()=>setChoose(undefined)} done={close}/>}
  </div>;
}

function EffectSample({item,scene}: {item:Detail; scene?:string}) {
  const [play,setPlay] = useState(false);
  const [failed,setFailed] = useState(false);
  return <div className="creative-visual">
    {play && !failed ? <video className="creative-video" src={item.sample_video} controls autoPlay playsInline
      preload="metadata" onError={()=>setFailed(true)}/> :
      item.cover_image ? <EffectCover src={item.cover_image} name={item.title} layout="original" zoomable/> :
      <div className="creative-sample" data-scene={scene}/>}
    {item.sample_video && <>
      {!play && <Button className="creative-play" variant="outline" onClick={() => setPlay(true)}><Play size={16}/>{label("play")}</Button>}
      <a className="creative-host" target="_blank" rel="noopener noreferrer" href={item.sample_video}>
        {failed && label("videoError")+" · "}{new URL(item.sample_video).hostname}<ExternalLink size={12}/></a>
    </>}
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
