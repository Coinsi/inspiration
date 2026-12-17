import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, Eye, EyeOff, History, Images, LayoutGrid, Loader2, Monitor, Newspaper,
  PanelBottom, PanelsTopLeft, Rows3, Save, Send, Smartphone, UserRound, X, Zap,
} from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { defaultLanguage, languages, formatLocale, type Lang } from "@/lib/localization";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { Button } from "@/components/ui/button";
import { ActionMenu, ActionMenuItem } from "@/components/ui/header-menu";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { Textarea } from "@/components/ui/textarea";
import { portalBlocks } from "@/components/website/PortalHome";
import { HomeInspector } from "@/components/website/HomeInspector";
import { MediaPicker, Pager, type MediaChoice } from "@/components/website/HomeFields";
import { HomePreview, type Device } from "@/components/website/HomePreview";
import {
  changeEdition, changedSections, edition, editions, move, problemFor, word, type Problem, type Selection
} from "@/components/website/siteEditing";
import type { SiteAsset, SiteBlock, SiteContent, SiteDocument, SiteSection, SiteState } from "@/components/website/types";
import { useAdminUnsaved } from "./admin/navigation";
import "./home-editor.css";

const icons = {hero:PanelsTopLeft,shortcuts:Zap,banners:Rows3,features:LayoutGrid,journal:Newspaper,footer:PanelBottom};
const base="/admin/website";
const isVisible = (group:SiteSection,c:SiteContent)=> {
  if(group==="features") return c.sections.some(s=>s.key==="features" && s.enabled);
  if(group==="banners") return c.show_banners!==false;
  if(group==="journal") return c.show_journal!==false;
  return true;
};

export default function WebsiteAdmin() {
  useI18n();
  const site=useQuery({
    queryKey:["website-admin"], queryFn:({signal})=>api.get<SiteState>(base,{signal}),refetchOnWindowFocus:false,
    gcTime:0,retry:false,
  });
  if(site.data) return <Editor initial={site.data}/>;
  if(site.error) return <div className="home-editor-error" role="alert">{site.error.message}
    <Button variant="outline" onClick={()=>void site.refetch()}>{word("retry")}</Button></div>;
  return <p role="status">{word("loading")}</p>;
}

function Editor({initial}:{initial:SiteState}){
  const confirm=useConfirm(),toast=useToast(),qc=useQueryClient();
  const [state,setState]=useState(initial);
  const [draft,setDraft]=useState(initial.draft);
  const [lang,setLang]=useState<Lang>(defaultLanguage);
  const [selection,setSelection]=useState<Selection>(()=>({group:location.hash==="#banners"?"banners":"hero"}));
  const [issue,setIssue]=useState<Problem>();
  const [extras,setExtras]=useState<Record<string,SiteAsset>>({});
  const [picker,setPicker]=useState<MediaChoice>();
  const [history,setHistory]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [conflict,setConflict]=useState(false);
  const [publishing,setPublishing]=useState(false);
  const [note,setNote]=useState("");
  const [preview,setPreview]=useState(false);
  const [device,setDevice]=useState<Device>(()=>window.innerWidth<720?"mobile":"desktop");
  const [member,setMember]=useState(false);
  const inspector=useRef<HTMLDivElement>(null);
  const toolbar=useRef<HTMLDivElement>(null);
  const frame=useDialogFocus(preview,()=>setPreview(false));
  const dirty=JSON.stringify(draft)!==JSON.stringify(state.draft);
  const changes=changedSections(draft,state.published);
  const c=edition(draft,lang);
  const {group}=selection;
  const blocks=c.blocks??portalBlocks;
  const order=blocks.indexOf(group as SiteBlock);
  const assets={...Object.fromEntries((state.assets??[]).map(a=>[a.id,a])),...extras};
  const types={...state.media_types,...Object.fromEntries(Object.values(extras).map(a=>[a.id,a.mime]))};
  const status=dirty?"unsaved":changes.length?"saved":"published";
  useAdminUnsaved(dirty || busy);
  useEffect(()=>{
    if(!dirty && !busy) return;
    const guard=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=true;};
    window.addEventListener("beforeunload",guard);
    return ()=>window.removeEventListener("beforeunload",guard);
  },[dirty,busy]);
  useEffect(()=>{
    inspector.current?.scrollTo({top:0});
    const active=toolbar.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if(active && toolbar.current && toolbar.current.scrollWidth>toolbar.current.clientWidth){
      toolbar.current.scrollLeft=active.offsetLeft-12;
    }
  },[lang,group]);
  useEffect(()=>{
    if(!issue || issue.group!==group || issue.lang!==lang) return;
    const handle=requestAnimationFrame(()=>{
      const target=document.getElementById("home-field-"+issue.field);
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:"center",behavior:"instant"});
    });
    return ()=>cancelAnimationFrame(handle);
  },[issue,group,lang]);
  function edit(change:Partial<SiteContent>){
    if(busy) return;
    setDraft(prev=>changeEdition(prev,lang,{...edition(prev,lang),...change}));
    if(!conflict) setError("");
    setIssue(undefined);
  }
  function select(value:Selection){
    if(busy) return;
    setSelection(value);
    setIssue(undefined);
  }
  function adopt(value:SiteState){
    setState(value);setDraft(value.draft);
    setNote("");setError("");setConflict(false);setIssue(undefined);
    qc.setQueryData(["website-admin"],value);
  }
  async function apply(operation:()=>Promise<SiteState>,success:string){
    if(busy) return;
    setError("");setBusy(true);
    try{
      const result=await operation();
      adopt(result);setPublishing(false);setHistory(false);
      toast.push(word(success),"success");
      return true;
    }catch(e){
      setError((e as Error).message);
      if(e instanceof ApiError && e.status===409){
        setConflict(true);
        setPublishing(false);
        setHistory(false);
      }
    }finally{setBusy(false);}
    return false;
  }
  function setVisibility(enabled:boolean){
    if(group==="banners") edit({show_banners:enabled});
    if(group==="journal") edit({show_journal:enabled});
    if(group==="features") edit({sections:c.sections.map(s=>s.key==="features"?{...s,enabled}:s)});
  }
  function save(){
    const problem=problemFor(draft);
    if(problem){
      setLang(problem.lang); setSelection({group:problem.group,key:problem.key});
      setIssue({...problem});
      return;
    }
    void apply(()=>api.put<SiteState>(base+"/draft",{content:draft,version:state.version}),"saved");
  }
  async function release(){
    if(dirty || conflict || !changes.length) return;
    if(await apply(()=>api.post<SiteState>(base+"/publish",{
      version:state.version,note:note.trim()||changes.map(ch=>languages[ch.lang].short+" · "+ch.groups.map(g=>word(g)).join(" / ")).join(" · ").slice(0,300),
    }),"published")){
      void qc.invalidateQueries({queryKey:["website-history"]});
      void qc.invalidateQueries({queryKey:["public-website"]});
    }
  }
  async function restore(revision:number){
    if(!await confirm({title:word("restoreTitle",{revision}),message:word(dirty?"restoreDirty":"restoreHint"),confirmText:word("restore")})) return;
    await apply(()=>api.post<SiteState>(base+"/history/"+revision+"/restore",{version:state.version}),"restored");
  }
  async function reload(){
    if(dirty && !await confirm({message:word("reloadAsk"),danger:true,confirmText:word("reload")})) return;
    void apply(()=>api.get<SiteState>(base),"reloaded");
  }
  const feedback=error && <div role="alert" className="home-editor-error"><span>{error}</span>
    {conflict && <Button size="sm" variant="outline" disabled={busy} onClick={()=>void reload()}>{word("reload")}</Button>}
    {!conflict && <Button size="icon" variant="ghost" aria-label={word("close")} onClick={()=>setError("")}><X size={15}/></Button>}
  </div>;
  const language=<StudioSelect value={lang} aria-label={word("language")} disabled={busy} onValueChange={value=>{
      setLang(value as Lang);setIssue(undefined);setSelection({group});
    }}>{editions.map(l=><option key={l} value={l}>{languages[l].name}</option>)}</StudioSelect>;
  return <div className="home-editor">
    <header className="home-controls">
      <div className="home-page-title"><h1>{word("pageTitle")}</h1>
        <span className="home-status" role="status" data-dirty={dirty||undefined}>{word(status)}</span>
        {state.published_revision>0 && <span className="home-live-version">v{state.published_revision}</span>}
      </div>
      <div className="home-head-actions">
        {!preview && language}
        <Button variant="ghost" size="sm" disabled={busy} onClick={()=>setPreview(true)}><Eye size={16}/>{word("preview")}</Button>
        <Button variant="outline" size="sm" disabled={!dirty||busy||conflict} onClick={save}><Save size={15}/>{word("save")}</Button>
        <Button size="sm" disabled={dirty||busy||conflict||!changes.length} title={dirty?word("saveFirst"):undefined}
          onClick={()=>{setError("");setPublishing(true);}}>{busy?<Loader2 className="animate-spin" size={15}/>:<Send size={15}/>}{word("publish")}</Button>
      </div>
    </header>
    {!publishing&&!history&&feedback}
    <div className="home-studio">
      <nav className="home-rail" aria-label={word("sections")} ref={toolbar}>
        {(["hero","shortcuts",...blocks,"footer"] as SiteSection[]).map(g=>{
          const Icon=icons[g];
          return <button type="button" disabled={busy} key={g} aria-current={group===g?"page":undefined}
            onClick={()=>select({group:g})}><Icon size={16}/><span>{word(g)}</span>
            {!isVisible(g,c) && <EyeOff aria-label={word("hidden")} size={13}/>}
          </button>;
        })}
        <hr/>
        <button disabled={busy} onClick={()=>setPicker({})}><Images size={16}/>{word("media")}</button>
        <button disabled={busy} onClick={()=>setHistory(true)}><History size={16}/>{word("history")}</button>
      </nav>
      <div className={"home-stage"+(preview?" is-full":"")} ref={frame} role={preview?"dialog":undefined} aria-modal={preview||undefined}
        aria-label={word("preview")} tabIndex={preview?-1:undefined}
        onKeyDown={event=>{if(preview && event.key==="Escape" && !event.defaultPrevented) setPreview(false);}}>
        <div className="home-stage-nav">
          {preview && <Button variant="ghost" size="sm" onClick={()=>setPreview(false)}><ChevronLeft size={16}/>{word("back")}</Button>}
          {preview && <span className="home-status" data-dirty={dirty||undefined}>{word(status)}</span>}
          <div className="home-segment">{(["desktop","mobile"] as const).map(mode=>
            <button type="button" key={mode} title={word(mode)} aria-pressed={device===mode} aria-label={word(mode)} onClick={()=>setDevice(mode)}>
              {mode==="desktop"?<Monitor size={16}/>:<Smartphone size={16}/>}</button>)}</div>
          <button type="button" className="home-visitor" aria-pressed={member} onClick={()=>setMember(!member)} title={word("switchVisitor")}>
            <UserRound size={15}/>{word(member?"member":"guest")}</button>
          {preview && language}
        </div>
        <HomePreview content={c} mediaTypes={types} lang={lang} device={device} authenticated={member}
          focus={preview?undefined:selection} onInspect={preview?undefined:select}/>
      </div>
      <div className="home-inspector" ref={inspector}>
        <div className="home-inspector-head"><h2>{word(group)}</h2>
          {order!==-1 && <>
            <ActionMenu label={word("moveSection")} trigger={<ArrowUpDown size={16}/>}>
              <ActionMenuItem disabled={busy || order===0} onSelect={()=>edit({blocks:move(blocks,order,order-1)})}>
                <ArrowUp/>{word("up",{title:word(group)})}
              </ActionMenuItem>
              <ActionMenuItem disabled={busy || order===blocks.length-1} onSelect={()=>edit({blocks:move(blocks,order,order+1)})}>
                <ArrowDown/>{word("down",{title:word(group)})}
              </ActionMenuItem>
            </ActionMenu>
            <Button size="icon" variant="ghost" disabled={busy} aria-pressed={isVisible(group,c)} aria-label={word(isVisible(group,c)?"hideBlock":"showBlock")}
              title={word(isVisible(group,c)?"hideBlock":"showBlock")} onClick={()=>setVisibility(!isVisible(group,c))}>
              {isVisible(group,c)?<Eye size={16}/>:<EyeOff size={16}/>}
            </Button>
          </>}
        </div>
        <fieldset className="home-fields" disabled={busy} key={lang+group+state.version}>
          {!isVisible(group,c)&&<span className="home-quiet">{word("hidden")}</span>}
          {lang!==defaultLanguage && !draft.translations?.[lang] && <span className="home-quiet">{word("translation")}</span>}
          <HomeInspector content={c} edit={edit} selection={selection} select={select} issue={issue} lang={lang} assets={assets} choose={setPicker}/>
        </fieldset>
      </div>
    </div>
    {picker && <MediaPicker choice={picker} close={()=>setPicker(undefined)} remember={a=>setExtras(prev=>({...prev,[a.id]:a}))}/>}
    {history && <HistoryBrowser live={state.published_revision} close={()=>setHistory(false)} restore={restore} busy={busy}
      initialLang={lang} error={feedback} device={device}/>}
    {publishing && <Modal open title={word("publishTitle")} width={500} onClose={()=>{setPublishing(false);setError("");}} closeDisabled={busy}>
      <div className="home-publish">
        {changes.map(ch=><div key={ch.lang} className="home-changes"><strong>{languages[ch.lang].name}</strong>
          <span>{ch.groups.map(g=>word(g)).join(" · ")}</span></div>)}
        <label className="home-field">{word("note")}<Textarea rows={3} maxLength={300} value={note} onChange={e=>setNote(e.target.value)}/></label>
        <p>{word("scope",{revision:state.published_revision+1})}</p>
        {feedback}
        <div className="home-modal-actions">
          <Button disabled={busy} variant="ghost" onClick={()=>{setPublishing(false);setError("");}}>{word("cancel")}</Button>
          <Button disabled={busy} onClick={()=>void release()}>{word("confirmRelease")}</Button>
        </div>
      </div>
    </Modal>}
  </div>;
}

type Release={revision:number;note:string;author:string;created_at:string};
function HistoryBrowser({live,initialLang,device,close,busy,restore,error}:{
  live:number;initialLang:Lang;device:Device;close:()=>void;busy:boolean;restore:(rev:number)=>void;error:React.ReactNode
}){
  const [offset,setOffset]=useState(0);
  const [rev,setRev]=useState<number>();
  const [lang,setLang]=useState(initialLang);
  const [view,setView]=useState(device);
  const history=useQuery({queryKey:["website-history",offset],queryFn:({signal})=>
    api.get<Release[]>(base+"/history?offset="+offset,{signal})});
  const preview=useQuery({queryKey:["website-history","preview",rev],enabled:!!rev,gcTime:0,queryFn:({signal})=>
    api.get<{content:SiteDocument;media_types:Record<string,string>}>(base+"/history/"+rev,{signal})});
  return <Modal open title={word("history")+(rev?" · v"+rev:"")} width={rev?1500:700} onClose={close} closeDisabled={busy}
    bodyClassName="home-history min-h-0 flex flex-col">
    {error}
    {rev ? <>
      <div className="home-row home-history-nav">
        <Button variant="ghost" size="sm" disabled={busy} onClick={()=>setRev(undefined)}><ChevronLeft size={15}/>{word("backList")}</Button>
        <StudioSelect aria-label={word("language")} value={lang} onValueChange={v=>setLang(v as Lang)}>
          {editions.map(l=><option key={l} value={l}>{languages[l].name}</option>)}
        </StudioSelect>
        <Button variant="ghost" size="icon" onClick={()=>setView(view==="mobile"?"desktop":"mobile")} aria-label={word(view==="mobile"?"desktop":"mobile")}>
          {view==="mobile"?<Monitor size={16}/>:<Smartphone size={16}/>}
        </Button>
        <Button disabled={busy||!preview.data} size="sm" onClick={()=>restore(rev)}>{word("restore")}</Button>
      </div>
      {preview.data ? <HomePreview content={edition(preview.data.content,lang)} mediaTypes={preview.data.media_types} device={view} lang={lang} authenticated={false}/> :
        preview.error ? <p role="alert">{preview.error.message}</p> : <p>{word("loading")}</p>}
    </> : <>
      <div className="home-history-list">
        {history.data?.map(row=><div className="home-release" key={row.revision}>
          <div><strong>v{row.revision} {row.revision===live && word("current")}</strong>
            <p>{row.note}</p><span>{row.author} · {new Date(row.created_at).toLocaleString(formatLocale())}</span></div>
          <Button disabled={busy} variant="outline" size="sm" onClick={()=>setRev(row.revision)}>{word("preview")}</Button>
          <Button disabled={busy} variant="ghost" size="sm" onClick={()=>restore(row.revision)}>{word("restore")}</Button>
        </div>)}
        {history.error ? <p role="alert">{history.error.message}</p> : !history.data?.length && <p>{word(history.isPending?"loading":"emptyHistory")}</p>}
      </div>
      {(offset>0||history.data?.length===20) && <Pager offset={offset} size={20} next={history.data?.length===20} change={setOffset} busy={busy}/>}
    </>}
  </Modal>;
}
