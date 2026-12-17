import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight, Film, ImagePlus, Upload, X } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { api, apiUpload } from "@/lib/api";
import { useToast } from "@/components/ui/toast";
import type { Lang } from "@/lib/localization";
import { useInViewport } from "@/lib/use-in-viewport";
import { SiteMedia } from "./SiteMedia";
import type { SiteAsset, SiteContent } from "./types";
import { word, type Problem, type Selection } from "./siteEditing";

export type MediaChoice = { selected?:string | null; apply?:(id:string | null)=>void };
export type EditProps = {
  content: SiteContent;
  lang:Lang;
  edit: (next: Partial<SiteContent>) => void;
  selection:Selection;
  select:(value:Selection)=>void;
  issue?:Problem;
  assets: Record<string,SiteAsset>;
  choose: (choice: MediaChoice)=>void;
};
export function HomeField({field, title, value, update, max, rows, placeholder, issue, required=false}:{
  field:string; title:string; value:string; update:(value:string)=>void; max:number;
  rows?:number; placeholder?:string; issue?:Problem; required?:boolean;
}){
  const error=issue?.field===field?issue.message:"";
  const id="home-field-"+field;
  const attributes={value, maxLength:max, id, placeholder, required,
    "aria-invalid":!!error, "aria-describedby":error?id+"-error":undefined};
  return <label htmlFor={id} className="home-field">
    <span>{title}{required && <i aria-hidden> *</i>}</span>
    {rows ? <Textarea {...attributes} rows={rows} onChange={e=>update(e.target.value)}/> :
      <Input {...attributes} onChange={e=>update(e.target.value)}/>}
    {error && <span id={id+"-error"} role="alert">{error}</span>}
  </label>;
}
export function Reorder({move, index, count, title}: {
  move:(to:number)=>void; index:number; count:number; title:string
}){
  return <div className="home-order">{[-1,1].map(step=>{
    const name=word(step===-1?"up":"down",{title});
    return <Button variant="ghost" size="icon" key={step} title={name} aria-label={name}
      disabled={index+step<0 || index+step>=count} onClick={()=>move(index+step)}>
      {step<0?<ArrowUp size={15}/>:<ArrowDown size={15}/>}
    </Button>;
  })}</div>;
}
export function Thumbnail({asset, fallback}: {asset?:SiteAsset; fallback?:ReactNode}) {
  const el=useRef<HTMLSpanElement>(null);
  const visible=useInViewport(el);
  return <span className="home-thumbnail" ref={el}>
    {asset?.thumbnail ? <img src={asset.thumbnail} alt=""/> :
      asset ? visible && <SiteMedia id={asset.id} mime={asset.mime} preview background alt={asset.name}/> :
      fallback ?? <ImagePlus size={21}/>}
    {asset?.mime.startsWith("video/") && <Film size={15} className="home-film"/>}
  </span>;
}
export function MediaField({id, update, picker, fallback, title}:{
  id:string|null; update:(id:string|null)=>void; picker:Pick<EditProps,"assets"|"choose">; fallback?:ReactNode; title:string
}) {
  const asset=id ? picker.assets[id]:undefined;
  return <div className="home-field"><span>{title}</span><div className="home-media-field">
    <button type="button" className="home-media-choose" onClick={()=>picker.choose({selected:id,apply:update})}>
      <Thumbnail asset={asset} fallback={fallback}/>
      <span><span>{asset?.name || word("defaultImage")}</span><strong>{word(id?"replace":"selectImage")}</strong></span>
    </button>
    {id && <Button size="icon" variant="ghost" aria-label={word("remove")} title={word("remove")} onClick={()=>update(null)}><X size={17}/></Button>}
  </div></div>;
}

export function MediaPicker({choice, close, remember}: {
  choice:MediaChoice; close:()=>void; remember:(asset:SiteAsset)=>void
}){
  const [offset,setOffset]=useState(0);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  const qc=useQueryClient(), toast=useToast();
  const assets=useQuery({queryKey:["website-media",offset],queryFn:({signal})=>
    api.get<SiteAsset[]>("/admin/website/media?offset="+offset,{signal})});
  function select(asset:SiteAsset) {
    if(!choice.apply) return;
    remember(asset);
    choice.apply(asset.id);
    close();
  }
  async function upload(file:File) {
    if(busy) return;
    if(file.size>80*1024*1024){setError(word("tooLarge"));return;}
    setBusy(true);setError("");
    try {
      const data=new FormData();data.append("file",file);
      const asset=await apiUpload<SiteAsset>("/admin/website/media",data);
      setOffset(0);
      void qc.invalidateQueries({queryKey:["website-media"]});
      void qc.invalidateQueries({queryKey:["blog-cover-media"]});
      toast.push(word("uploaded"),"success");
      select(asset);
    } catch(err){setError((err as Error).message);}
    finally {setBusy(false);}
  }
  const [selected,setSelected]=useState<SiteAsset>();
  useEffect(()=>{ setSelected(undefined); },[offset]);
  return <Modal open width={880} title={word("media")} closeDisabled={busy} onClose={close} bodyClassName="flex flex-col min-h-0">
    <div className="home-asset-header">
      <input type="file" hidden ref={input} accept="image/jpeg,image/png,image/webp,video/mp4"
        onChange={e=>{const file=e.target.files?.[0];e.target.value="";if(file) void upload(file);}}/>
      <Button size="sm" disabled={busy} onClick={()=>input.current?.click()}><Upload size={15}/>{word(busy?"uploading":"upload")}</Button>
      <span>{word("formats")}</span>
      {error && <p role="alert">{error}</p>}
    </div>
    <div className="home-asset-body">
      {assets.isError ? <div role="alert">{assets.error.message}<Button onClick={()=>void assets.refetch()}>{word("retry")}</Button></div> :
        assets.isPending ? <span role="status">{word("loading")}</span> :
        selected ? <div className="home-full-asset">
          <Button variant="ghost" size="sm" onClick={()=>setSelected(undefined)}><ChevronLeft size={15}/>{selected.name}</Button>
          <SiteMedia id={selected.id} mime={selected.mime} alt={selected.name} preview/>
        </div> : !assets.data.length ? <p>{word("emptyMedia")}</p> :
        <div className="home-asset-grid">{assets.data.map(asset=>
          <button type="button" key={asset.id} aria-pressed={choice.selected===asset.id} disabled={busy}
            onClick={()=>choice.apply ? select(asset) : setSelected(asset)} title={asset.name}>
            <Thumbnail asset={asset}/>
            <strong>{asset.name}</strong>
            <span>{asset.mime.split("/")[1].toUpperCase()} · {asset.bytes>=1048576 ? (asset.bytes/1048576).toFixed(1)+" MB":Math.ceil(asset.bytes/1024)+" KB"}</span>
            {choice.selected===asset.id && <Check size={17}/>}
          </button>)}</div>}
    </div>
    {(offset>0 || assets.data?.length===30) && !selected && <Pager offset={offset} size={30} next={assets.data?.length===30} change={setOffset} busy={busy}/>}
  </Modal>;
}
export function Pager({offset,size,next,change,busy}:{
  offset:number;size:number;next:boolean;change:(n:number)=>void;busy:boolean
}){
  return <div className="home-pages">
    <Button variant="ghost" size="icon" aria-label={word("prev")} onClick={()=>change(offset-size)} disabled={!offset||busy}><ChevronLeft size={16}/></Button>
    <span>{offset/size+1}</span>
    <Button variant="ghost" size="icon" aria-label={word("next")} onClick={()=>change(offset+size)} disabled={!next||busy}><ChevronRight size={16}/></Button>
  </div>;
}
