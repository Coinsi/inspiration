import { defaultLanguage, languages, message, type Lang } from "@/lib/localization";
import { initialShortcuts, portalBlocks, safeHref } from "./PortalHome";
import type { SiteContent, SiteDocument, SiteSection } from "./types";

export const word = (key:string, values?:Record<string,unknown>) => message("website:editor." + key, values);
export const editions = Object.keys(languages) as Lang[];
export type Selection = { group: SiteSection; key?: string };
export type Problem = Selection & { lang: Lang; field: string; message: string };
export const emptyAction = {label:"",href:""};

export function edition(doc:SiteDocument, lang:Lang): SiteContent {
  const {translations,...base} = doc;
  return translations?.[lang] || base;
}
export function changeEdition(doc:SiteDocument, lang:Lang, content:SiteContent) {
  return lang === defaultLanguage ? {...content, translations: doc.translations} :
    {...doc, translations:{...doc.translations,[lang]:content}};
}
export function move<T>(values:T[],from:number,to:number) {
  if (from === to || from < 0 || to < 0 || from >= values.length || to >= values.length) return values;
  const next = [...values];
  next.splice(to,0,...next.splice(from,1));
  return next;
}
export function changedSections(draft: SiteDocument, live: SiteDocument) {
  return editions.flatMap(lang=>{
    const c=edition(draft,lang), old=edition(live,lang);
    const compare = (keys:(keyof SiteContent)[])=>keys.some(k=>JSON.stringify(c[k])!==JSON.stringify(old[k]));
    const groups = [
      compare(["brand","announcement","title","subtitle","hero_media_id","primary","secondary"]) && "hero",
      compare(["shortcuts"]) && "shortcuts",
      compare(["banners","banner_interval","banner_autoplay","show_banners"]) && "banners",
      compare(["features_title","features","sections"]) && "features",
      compare(["show_journal"]) && "journal",
      compare(["footer"]) && "footer",
      compare(["blocks"]) && "order",
    ].filter(Boolean) as string[];
    if (lang!==defaultLanguage && !draft.translations?.[lang] && !live.translations?.[lang]) return [];
    if (!groups.length && JSON.stringify(c)===JSON.stringify(old)) return [];
    return [{lang,groups:groups.length ? groups : ["content"]}];
  });
}
export function problemFor(doc:SiteDocument): Problem | undefined {
  for(const lang of editions){
    if(lang!==defaultLanguage && !doc.translations?.[lang]) continue;
    const c=edition(doc,lang);
    const empty = (group:SiteSection,field:string,key?:string):Problem =>
      ({lang,group,field,key,message:word("required")});
    const link = (group:SiteSection,field:string,key?:string):Problem =>
      ({lang,group,field,key,message:word("linkError")});
    for(const field of ["brand","title","subtitle"] as const) {
      if (!c[field].trim()) return empty("hero",field);
    }
    for(const key of ["primary","secondary"] as const) {
      const href=c[key]?.href.trim();
      if(href && !safeHref(href)) return link("hero",key+"-href");
    }
    for(const entry of c.shortcuts ?? initialShortcuts) {
      if (entry.href.trim() && !safeHref(entry.href.trim())) return link("shortcuts","shortcut-href",entry.key);
    }
    for(const group of c.blocks ?? portalBlocks) {
      if(group==="banners"){
        if(!Number.isInteger(c.banner_interval??6) || (c.banner_interval??6)<3 || (c.banner_interval??6)>30)
          return {lang,group,field:"interval",message:word("intervalError")};
        for(const [index, item] of (c.banners??[]).entries()){
          if(!item.title.trim()) return {...empty(group,"banner-title",item.id),message:word("bannerRequired",{index:index+1})};
          if(item.href.trim() && !safeHref(item.href.trim())) return {...link(group,"banner-href",item.id),message:word("bannerLink",{index:index+1})};
        }
      }
      if(group==="features"){
        if(!c.features_title.trim()) return empty(group,"features_title");
        for(const f of c.features) {
          if(!f.title.trim()) return empty(group,"feature-title",f.key);
          if(!f.description.trim()) return empty(group,"feature-description",f.key);
          if(f.href?.trim() && !safeHref(f.href.trim())) return link(group,"feature-href",f.key);
        }
      }
    }
  }
}
