import { useEffect, useRef, useState } from "react";
import { EyeOff, GripVertical, Plus, Trash2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HomeField, MediaField, Reorder, Thumbnail, type EditProps } from "./HomeFields";
import { move, word } from "./siteEditing";
import type { SiteBanner } from "./types";

export function BannerEditor(props: EditProps) {
  const {content:c, edit, selection, select, issue, assets}=props;
  const banners=c.banners??[];
  const index=Math.max(0,banners.findIndex(b=>b.id===selection.key));
  const banner=banners[index];
  const [removed,setRemoved]=useState<{item:SiteBanner;index:number}>();
  const [target,setTarget]=useState<number>();
  const list=useRef<HTMLDivElement>(null);
  const drag=useRef<string>("");
  const choose=(key?:string)=>select({group:"banners",key});
  const position=(i:number)=>word("bannerIndex",{index:i+1});
  const art=(i:number)=><span className={"home-default-art portal-scene-"+(i%3)}/>;
  function update(change:Partial<SiteBanner>){
    edit({banners:banners.map(b=>b===banner?{...b,...change}:b)});
  }
  function reorder(id:string,to:number) {
    const from=banners.findIndex(b=>b.id===id);
    if (from<0) return;
    edit({banners:move(banners,from,to)});choose(id);
  }
  function add(){
    const id=crypto.randomUUID();
    edit({banners:[...banners,{id,title:word("newSlide",{lng:props.lang}),description:"",media_id:null,href:"",enabled:true}]});
    choose(id);
    requestAnimationFrame(()=>{const el=document.getElementById("home-field-banner-title") as HTMLInputElement; el?.focus(); el?.select();});
  }
  function remove(){
    setRemoved({item:banner,index});
    const next=banners.filter(b=>b!==banner);
    edit({banners:next}); choose(next[Math.min(index,next.length-1)]?.id);
  }
  function undo(){
    if(!removed || banners.length>=12) return;
    const next=[...banners];
    next.splice(removed.index,0,removed.item);
    edit({banners:next});choose(removed.item.id);
    setRemoved(undefined);
  }
  useEffect(()=>{
    const el=list.current;
    const active=el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if(!el || !active) return;
    if(active.offsetTop<el.scrollTop) el.scrollTop=active.offsetTop;
    else if(active.offsetTop+active.offsetHeight>el.scrollTop+el.clientHeight)
      el.scrollTop=active.offsetTop+active.offsetHeight-el.clientHeight;
  },[banner?.id,index]);
  const auto=c.banner_autoplay??true;
  return <>
    <div className="home-row">
      <span className="home-quiet">16:9 · {banners.length} / 12</span>
      <Button variant="outline" size="sm" onClick={add} disabled={banners.length>=12}><Plus size={15}/>{word("addSlide")}</Button>
    </div>
    {removed && banners.length<12 && <div className="home-row home-undo" role="status">
      <span>{word("removed",{title:removed.item.title||position(removed.index)})}</span>
      <Button size="sm" variant="ghost" onClick={undo}><Undo2 size={15}/>{word("undo")}</Button>
    </div>}
    {!!banners.length && <div className="home-slide-list" ref={list}>
      {banners.map((b,i)=><button type="button" key={b.id} aria-pressed={index===i} data-target={target===i||undefined}
        title={b.title} aria-label={position(i)+" · "+b.title} onClick={()=>choose(b.id)} draggable
        onDragStart={e=>{drag.current=b.id;e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("text/plain",b.id);}}
        onDragOver={e=>{if(drag.current){e.preventDefault();setTarget(i);}}}
        onDrop={e=>{e.preventDefault();reorder(drag.current,i);drag.current="";setTarget(undefined);}}
        onDragEnd={()=>{drag.current="";setTarget(undefined);}}>
        <GripVertical size={14}/>
        <Thumbnail asset={b.media_id?assets[b.media_id]:undefined} fallback={art(i)}/>
        <span className="truncate">{i+1} · {b.title||position(i)}</span>
        {!b.enabled ? <EyeOff size={14}/> : i===banners.findIndex(x=>x.enabled) && <small>{word("first")}</small>}
      </button>)}
    </div>}
    {banner && <div className="home-form-group">
      <div className="home-row">
        <label className="home-check"><input type="checkbox" checked={banner.enabled} onChange={e=>update({enabled:e.target.checked})}/>{word("visible")}</label>
        <Reorder index={index} count={banners.length} move={to=>reorder(banner.id,to)} title={position(index)}/>
        <Button className="home-delete" size="icon" variant="ghost" aria-label={word("deleteSlide",{index:index+1})} title={word("deleteSlide",{index:index+1})} onClick={remove}><Trash2 size={15}/></Button>
      </div>
      <HomeField title={word("title")} field="banner-title" issue={issue} value={banner.title} update={title=>update({title})} max={100} required/>
      <HomeField title={word("description")} field="banner-description" issue={issue} value={banner.description} update={description=>update({description})} max={200} rows={2}/>
      <HomeField title={word("link")} field="banner-href" issue={issue} value={banner.href} update={href=>update({href})} max={1000} placeholder={word("linkExample")}/>
      <MediaField id={banner.media_id} update={media_id=>update({media_id})} picker={props} fallback={art(index)} title={word("visual")}/>
    </div>}
    {banners.length>1 && <div className="home-form-group">
      <label className="home-check"><input type="checkbox" checked={auto} onChange={e=>edit({banner_autoplay:e.target.checked})}/>{word("autoplay")}</label>
      {auto && <label className="home-range">{word("interval")}
        <input type="range" id="home-field-interval" min={3} max={30} step={1} value={c.banner_interval??6} onChange={e=>edit({banner_interval:Number(e.target.value)})}/>
        <output>{word("seconds",{count:c.banner_interval??6})}</output>
      </label>}
    </div>}
  </>;
}
