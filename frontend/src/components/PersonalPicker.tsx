import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, Check, FileText, Sparkles } from "lucide-react";
import { api } from "@/lib/api";
import { creativeDetail, creativeText, label, recordEditionUse, type Listing, type Page } from "@/lib/creative";
import { useI18n } from "@/lib/i18n";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";

export function PersonalPicker({projectId,skills=false,checked=[],onPick,disabled}:{
  projectId:string;skills?:boolean;checked?:string[];onPick:(row:Listing,content:string)=>void;disabled?:boolean;
}) {
  const {t}=useI18n(), toast=useToast();
  const [search,setSearch]=useState(""),[offset,setOffset]=useState(0);
  const [fragment,setFragment]=useState(false),[busy,setBusy]=useState(false);
  const kind=skills?"skill":fragment?"fragment":"prompt";
  const list=useQuery({
    queryKey:["creative","pick",projectId,kind,search,offset],retry:1,
    queryFn:({signal})=>api.get<Page>("/creative?"+new URLSearchParams({
      kind,shelf:"library",q:search,offset:String(offset),covers:"false",
    }),{signal}),
  });
  async function choose(row:Listing) {
    if(busy || disabled)return;
    setBusy(true);
    try {
      if(skills)onPick(row,"");
      else onPick(row,creativeText(await creativeDetail(row)));
      if(!checked.includes(row.id))recordEditionUse(row);
    } catch(e){toast.push(e instanceof Error?e.message:label("wrong"),"error");}
    finally {setBusy(false);}
  }
  return <div className="min-w-0 space-y-3">
    <div className="flex flex-wrap gap-2 items-center">
      {!skills && ["prompt","fragment"].map(k=><Button key={k} type="button" size="sm" variant={kind===k?"outline":"ghost"}
        onClick={()=>{setFragment(k==="fragment");setOffset(0);}}>{label(k)}</Button>)}
      <Link to={"/creative?shelf=library&project="+projectId} className="ml-auto text-sm text-muted-foreground flex items-center gap-1">{label("open")}<ArrowUpRight size={14}/></Link>
    </div>
    <SearchField value={search} label={label("search")} placeholder={label("search")} maxLength={120}
      onValueChange={s=>{setSearch(s);setOffset(0);}}/>
    <div className="max-h-72 overflow-auto">
      {list.isPending && <p>{label("loading")}</p>}
      {list.isError && <button type="button" onClick={()=>void list.refetch()}>{label("failed")}</button>}
      {!list.data?.items.length && list.isSuccess && <p className="text-muted-foreground text-sm py-3">{label(search?"emptySearch":"emptyLibrary")}</p>}
      {list.data?.items.map(row=><button key={row.id} type="button" disabled={busy || disabled}
        className="flex w-full items-center gap-3 hover:bg-elevated text-left rounded-lg px-2 py-2.5"
        onClick={()=>void choose(row)}>
        {skills?<Sparkles size={15}/>:<FileText size={15}/>}
        <span className="flex-1 min-w-0">
          <span className="text-sm block truncate">{row.title} · v{row.revision}</span>
          <span className="text-xs block truncate text-muted-foreground">{row.description}</span>
        </span>
        {checked.includes(row.id)&&<Check size={15}/>}
      </button>)}
    </div>
    {(!!offset || list.data?.more) && <div className="flex gap-2">
      <Button type="button" variant="ghost" size="sm" disabled={!offset} onClick={()=>setOffset(offset-24)}>{t("common:previous")}</Button>
      <Button type="button" variant="ghost" size="sm" disabled={!list.data?.more} onClick={()=>setOffset(offset+24)}>{t("common:next")}</Button>
    </div>}
  </div>;
}
