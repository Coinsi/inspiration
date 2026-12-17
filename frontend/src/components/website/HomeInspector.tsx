import { Link } from "react-router-dom";
import { ArrowUpRight, Check, EyeOff } from "lucide-react";
import { message } from "@/lib/localization";
import { Button } from "@/components/ui/button";
import { HomeField, MediaField, Reorder, type EditProps } from "./HomeFields";
import { emptyAction, move, word } from "./siteEditing";
import { initialShortcuts, shortcutInfo } from "./PortalHome";
import { BannerEditor } from "./BannerEditor";

export function HomeInspector(props:EditProps) {
  const {content:c, edit, selection:{group,key}, select, issue, lang} = props;
  const translate = (id:string)=>message(id,{lng:lang});
  switch(group) {
    case "hero":
      return <>
        <HomeField title={word("brand")} field="brand" value={c.brand} update={brand=>edit({brand})} max={40} required issue={issue}/>
        <HomeField title={word("announcement")} field="announcement" value={c.announcement} update={announcement=>edit({announcement})} max={120}/>
        <HomeField title={word("title")} field="title" value={c.title} update={title=>edit({title})} max={140} required rows={2} issue={issue}/>
        <HomeField title={word("subtitle")} field="subtitle" value={c.subtitle} update={subtitle=>edit({subtitle})} max={350} required rows={3} issue={issue}/>
        <MediaField id={c.hero_media_id} update={hero_media_id=>edit({hero_media_id})} picker={props} title={word("heroBackground")}
          fallback={<img src="/media/home-reference-updream.jpg" alt=""/>}/>
        {(["primary","secondary"] as const).map(type=>{
          const value=c[type]??emptyAction;
          const main=type==="primary";
          return <div className="home-form-group" key={type}>
            <HomeField field={type+"-label"} title={word(type)} value={value.label} update={label=>edit({[type]:{...value,label}})} max={30}
              placeholder={translate(main?"canvas:newCanvas":"website:createWithAnAgent")}/>
            <HomeField field={type+"-href"} title={word("link")} value={value.href} issue={issue} update={href=>edit({[type]:{...value,href}})} max={1000}
              placeholder={main?word("defaultCanvas"):word("defaultAgents")}/>
          </div>;
        })}
        <p className="home-quiet">{word("navigation")}</p>
      </>;
    case "banners": return <BannerEditor {...props}/>;
    case "shortcuts": {
      const links=c.shortcuts??initialShortcuts;
      const index=Math.max(0,links.findIndex(s=>s.key===key));
      const active=links[index];
      const update=(fields:Partial<typeof active>)=>edit({shortcuts:links.map(x=>x===active?{...active,...fields}:x)});
      const name=(item:typeof active)=>item.label||translate(shortcutInfo[item.key].title);
      return <>
        <div className="home-item-list">
          {links.map(item=>{
            const Icon=shortcutInfo[item.key].icon;
            return <button key={item.key} aria-pressed={active===item} onClick={()=>select({group,key:item.key})}>
              <Icon size={17}/><span className="truncate">{name(item)}</span>{!item.enabled?<EyeOff size={15}/>:active===item&&<Check size={15}/>}
            </button>;
          })}
        </div>
        <div className="home-row">
          <label className="home-check"><input type="checkbox" checked={active.enabled} onChange={e=>update({enabled:e.target.checked})}/>{word("visible")}</label>
          <Reorder index={index} count={links.length} title={name(active)} move={to=>{edit({shortcuts:move(links,index,to)});select({group,key:active.key});}}/>
        </div>
        <HomeField field="shortcut-label" title={word("buttonLabel")} value={active.label} update={label=>update({label})} max={30} placeholder={translate(shortcutInfo[active.key].title)}/>
        <HomeField field="shortcut-href" title={word("link")} value={active.href} issue={issue} update={href=>update({href})} max={1000} placeholder={word("destination",{name:translate(shortcutInfo[active.key].title)})}/>
      </>;
    }
    case "features": {
      const index=Math.max(0,c.features.findIndex(f=>f.key===key));
      const active=c.features[index];
      const update=(fields:Partial<typeof active>)=> edit({features:c.features.map(f=>f===active?{...active,...fields}:f)});
      return <>
        <HomeField title={word("blockTitle")} field="features_title" value={c.features_title} update={features_title=>edit({features_title})} max={100} required issue={issue}/>
        <div className="home-item-list">
          {c.features.map((f,i)=><button key={f.key} aria-pressed={active===f} onClick={()=>select({group,key:f.key})}>
            <span>{i+1}</span><span className="truncate">{f.title||word("title")}</span>{active===f&&<Check size={15}/>}
          </button>)}
        </div>
        <div className="home-row"><strong>{word("card")}</strong>
          <Reorder index={index} count={c.features.length} title={active.title}
            move={to=>{edit({features:move(c.features,index,to)});select({group,key:active.key});}}/>
        </div>
        <HomeField title={word("title")} field="feature-title" value={active.title} update={title=>update({title})} max={80} required issue={issue}/>
        <HomeField title={word("description")} field="feature-description" value={active.description} update={description=>update({description})} max={350} required issue={issue} rows={4}/>
        <HomeField title={word("link")} field="feature-href" value={active.href||""} update={href=>update({href})} max={1000} issue={issue} placeholder={word("defaultDestination")}/>
        <MediaField id={active.media_id} update={media_id=>update({media_id})} picker={props} title={word("visual")}/>
      </>;
    }
    case "journal": return <Link className="home-blog-link" to="/admin/blog">{word("articles")}<ArrowUpRight size={16}/></Link>;
    case "footer": return <>
      <HomeField field="footer" title={word("footerText")} value={c.footer} update={footer=>edit({footer})} rows={4} max={200}/>
      <Button size="sm" variant="outline" onClick={()=>select({group:"hero"})}>{word("brand")}</Button>
      <p className="home-quiet">{word("navigation")}</p>
    </>;
  }
}
