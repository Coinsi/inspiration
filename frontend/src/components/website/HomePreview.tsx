import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PreviewLanguage } from "@/lib/i18n";
import { loadLanguage, languages, type Lang } from "@/lib/localization";
import { useTheme } from "@/lib/theme";
import { PortalHome } from "./PortalHome";
import type { SiteContent } from "./types";
import { word, type Selection } from "./siteEditing";

export type Device = "desktop" | "mobile";

// The browser uses the real viewport for vw, sticky navigation, responsive images
// and breakpoints. Scale the result to the available area only after layout.
function Viewport({lang, device, children, focus, watch}: {
  lang:Lang; device:Device; children:ReactNode; focus?:Selection; watch:string;
}) {
  const frame = useRef<HTMLIFrameElement>(null), stage=useRef<HTMLDivElement>(null);
  const {theme}=useTheme();
  const [doc,setDoc]=useState<Document>();
  const [ready,setReady]=useState<Lang>();
  const [failed,setFailed]=useState(false);
  const [size,setSize]=useState({width:0,height:0,scale:1});
  useLayoutEffect(()=>{
    const host = stage.current!;
    const measure=()=>{
      const width = device==="mobile"?390:Math.max(1280,window.innerWidth);
      if (!host.clientWidth || !host.clientHeight) {
        setSize({width:0,height:0,scale:1});
        return;
      }
      const scale=Math.min(1,host.clientWidth/width);
      const height=Math.max(300,Math.floor(host.clientHeight/scale));
      setSize({width,height,scale});
    };
    const observer=new ResizeObserver(measure);
    observer.observe(host); measure();
    window.addEventListener("resize",measure);
    return ()=>{observer.disconnect();window.removeEventListener("resize",measure);};
  },[device]);
  useLayoutEffect(()=>{
    const target=frame.current?.contentDocument;
    if(!target) return;
    const sheets=[...document.head.querySelectorAll('link[rel="stylesheet"], style')].map(node=>node.cloneNode(true));
    target.head.append(...sheets);
    const style=target.createElement("style");
    style.textContent="html,body{height:auto;overflow:auto;scrollbar-width:thin;overscroll-behavior:contain}body{margin:0}html{scroll-padding-top:72px}.portal-backdrop video::-webkit-media-controls{display:none!important}";
    target.head.append(style);
    setDoc(target);
    return ()=>{ for(const sheet of sheets) sheet.parentNode?.removeChild(sheet);style.remove(); };
  },[]);
  useEffect(()=>{
    let active=true;
    setFailed(false);
    void loadLanguage(lang).then(()=>{if(active) setReady(lang);},()=>{if(active)setFailed(true);});
    return ()=>{active=false;};
  },[lang]);
  useLayoutEffect(()=>{
    if(!doc) return;
    doc.documentElement.className=theme;
    doc.documentElement.lang=languages[lang].tag;
    doc.documentElement.dir=languages[lang].dir;
    doc.documentElement.dataset.appLanguage=lang;
  },[doc,theme,lang]);
  useEffect(()=>{
    if(!doc || !focus || ready!==lang) return;
    const reveal=()=>{
      if(focus.group==="hero"){doc.defaultView?.scrollTo(0,0);return;}
      const block=doc.querySelector<HTMLElement>('[data-site-section="'+focus.group+'"]');
      if(!block) return;
      const target=[...block.querySelectorAll<HTMLElement>("[data-site-key]")].find(el=>el.dataset.siteKey===focus.key);
      (target||block).scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
    };
    const timer=window.setTimeout(reveal,100);
    return ()=>window.clearTimeout(timer);
  },[focus?.group,focus?.key,ready,lang,doc,watch,size.width]);
  return <div className="home-viewport" ref={stage}>
    {failed && <p role="alert">{word("unavailable")}</p>}
    <div style={{width:size.width*size.scale,height:size.height*size.scale}}>
      <iframe ref={frame} title={word("preview")} sandbox="allow-same-origin"
        style={{width:size.width,height:size.height,transform:"scale("+size.scale+")"}}/>
    </div>
    {size.width>0 && doc && ready===lang && createPortal(<PreviewLanguage.Provider value={lang}>{children}</PreviewLanguage.Provider>,doc.body)}
  </div>;
}
export function HomePreview({content, mediaTypes, lang, authenticated, device, focus, onInspect}: {
  content:SiteContent; mediaTypes:Record<string,string>; lang:Lang; authenticated:boolean;
  device:Device; focus?:Selection; onInspect?:(selection:Selection)=>void;
}) {
  const order = [content.blocks?.join(),content.show_banners,content.show_journal,
    content.banners?.filter(b=>b.enabled).map(b=>b.id).join(),content.features.map(f=>f.key).join()].join(":");
  return <Viewport lang={lang} device={device} focus={focus} watch={order}>
    <PortalHome content={content} mediaTypes={mediaTypes} preview authenticated={authenticated}
      onInspect={(group,key)=>onInspect?.({group,key})}/>
  </Viewport>;
}
