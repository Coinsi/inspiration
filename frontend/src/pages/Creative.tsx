import { FilmReel } from "@/components/film/FilmReel";
import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, BadgeCheck, BookMarked, Bookmark, ChevronRight, Clapperboard,
  Compass, Feather, FileText, Focus, Image, Library, Lightbulb, Music, PencilLine, Plus, Quote,
  Sparkles, Star, Video, WandSparkles, X } from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AccountHeaderActions } from "@/components/AccountMenu";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { StudioSelect } from "@/components/ui/studio-select";
import { useToast } from "@/components/ui/toast";
import { CreativeEditor, ImportSkill } from "@/components/CreativeEditor";
import { CreativeDetail } from "@/components/CreativeDetail";
import { PreviewLoop, usePreviewSlots } from "@/components/CreativeVideo";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { authorName, creativeScene, kinds, topics, label, pin, type Draft, type Edition, type Listing, type Page } from "@/lib/creative";
import "./creative.css";

const market = ["market", "official", "featured"];
const personal = ["library", "mine", "favorites", "recent", "enabled", "drafts", "published", "archived"];
const reviews = ["official", "pending", "published"];
const logos = { skill: WandSparkles, prompt: Feather, fragment: Quote };
const illustrations: Record<string,typeof Feather> = {
  image: Image, video: Video, audio: Music, story: FileText, lighting: Lightbulb,
  edit: Clapperboard, shot: Focus, camera: Video, character: PencilLine, style: Sparkles,
};

// Keep bearer links out of request logs, redirect query strings and OAuth state.
export function CreativeLink() {
  const navigate = useNavigate(), location = useLocation();
  const [key] = useState(() => crypto.randomUUID());
  useEffect(() => {
    const token = new URLSearchParams(location.hash.slice(1)).get("share");
    if (token && /^[a-zA-Z0-9_-]{43}$/.test(token)) {
      try { sessionStorage.setItem("creative-share-" + key, token); } catch { /* report unavailable */ }
    }
    navigate("/creative?shared=" + key, {replace: true});
  }, [location.hash, key, navigate]);
  return null;
}

function CreativeCard({ item, open, admin, motion }: { item: Listing; open: () => void; admin: boolean; motion: boolean }) {
  const Icon = logos[item.kind], Motif = illustrations[item.category] || Icon;
  const qc = useQueryClient(), toast = useToast();
  const favorite = useMutation({
    mutationFn: () => pin(item, item.favorite ? "unfavorite" : "favorite"),
    onSuccess: () => {
      void qc.invalidateQueries({queryKey:["creative"]});
      void qc.invalidateQueries({queryKey:["composer-commands"]});
    },
    onError: e => toast.push(e.message, "error"),
  });
  const by = authorName(item);
  const still = creativeScene(item);
  const restore = useMutation({
    mutationFn: () => api.post("/creative/"+item.id+"/manage", {
      action:"restore", revision:item.revision, request_key:crypto.randomUUID(),
    }),
    onSuccess: () => {
      toast.push(label("savedNew"), "success");
      void qc.invalidateQueries({queryKey:["creative"]});
      void qc.invalidateQueries({queryKey:["composer-commands"]});
    },
    onError: e=>toast.push(e.message,"error"),
  });
  if (admin) return <button type="button" className="creative-admin-entry" onClick={open} aria-label={item.title}>
    <span className="creative-admin-image" data-kind={item.kind}>
      {item.thumbnail ? <img src={item.thumbnail} alt=""/> : <Icon size={22}/>}
    </span>
    <span className="creative-admin-caption">
      <strong>{item.title}</strong>
      <span>{label(item.kind)} · {label("topic." + item.category)} · {by}</span>
    </span>
    <span className="creative-admin-version">
      {item.featured && item.published===item.revision && <span><Star size={13}/>{label("featured")}</span>}
      {item.pending===item.revision ? <span>{label("waitReview",{v:item.revision})}</span> :
        item.revision!==item.published && <span>{label("draftVersion",{version:item.revision})}</span>}
      {item.published && <span className="is-live">{label("live",{v:item.published})}</span>}
    </span>
    <ChevronRight size={16} aria-hidden/>
  </button>;
  return <article className="creative-card" data-kind={item.kind}>
    <button type="button" className="creative-card-open" data-motion={item.has_video ? item.id : undefined} onClick={item.archived ? ()=>restore.mutate() : open}
      disabled={restore.isPending} aria-label={item.archived ? label("unarchive")+" · "+item.title : item.title}>
      <div className="creative-sample" data-scene={still ? item.category : undefined}>
        {item.thumbnail ? <img src={item.thumbnail} alt="" loading="lazy"/> : still ? null :
          <><Motif className="creative-motif" strokeWidth={1} aria-hidden="true"/>
            <div className="creative-kind"><Icon size={15}/>{label(item.kind)}<span>·</span>{label("topic." + item.category)}</div>
            {item.sample && <p>{item.sample}</p>}</>}
        {item.has_video && motion && <PreviewLoop item={item}/>}
        {(item.thumbnail || still || item.has_video) && <div className="creative-kind creative-photo-label"><Icon size={15}/>{label(item.kind)}<span>·</span>{label("topic." + item.category)}</div>}
      </div>
      <div className="creative-card-info">
        <h2>{item.title}</h2>
        <p>{item.description || label("topic." + item.category)}</p>
        <div className="creative-info-line">
          {item.archived ? <span className="text-accent">{label("unarchive")}<ArrowUpRight size={15}/></span> :
            <>{item.official && <BadgeCheck size={15}/>}<span className="truncate">{by}</span></>}
          {item.pending && <span>{label("waitReview",{v:item.pending})}</span>}
          {!item.pending && item.owned && item.published && <span>{label("live",{v:item.published})}</span>}
          {item.enabled && <span><Sparkles size={12}/>{label("enabledVersion", {version:item.enabled})}</span>}
          {!item.pending && !item.enabled && !item.owned && item.used_by>0 && <span>{label("used",{count:item.used_by})}</span>}
        </div>
      </div>
    </button>
    {!item.archived && <Button type="button" variant="ghost" size="icon" className="creative-favorite"
      aria-label={label(item.favorite ? "unfavorite" : "favorite")} title={label(item.favorite ? "unfavorite" : "favorite")}
      aria-pressed={item.favorite} disabled={favorite.isPending} onClick={() => favorite.mutate()}>
      <Bookmark size={17} fill={item.favorite ? "currentColor" : "none"}/>
    </Button>}
  </article>;
}

export default function Creative({admin=false}: {admin?: boolean}) {
  useI18n();
  const {me} = useAuth();
  const [params, setParams] = useSearchParams();
  const store = params.get("shelf") || "";
  const isPersonal = !admin && personal.includes(store);
  const shelves = admin ? reviews : isPersonal ? personal : market;
  const shelf = shelves.includes(store) ? store : shelves[0];
  const [search, setSearch] = useState(""), [term,setTerm] = useState("");
  const [kind, setKind] = useState(""), [topic, setTopic] = useState(""), [sort, setSort] = useState("recommended");
  const [adding, setAdding] = useState<Partial<Draft> | null>(null);
  const newItem = () => setAdding(admin ? {kind:"skill"} : {});
  const [author, setAuthor] = useState<Listing>();
  const [selected, setSelected] = useState<Edition | null>(() => {
    const id = params.get("item"), revision = Number(params.get("version"));
    return id && /^[0-9a-f-]{36}$/.test(id) && revision > 0 ? {id,revision} : null;
  });
  const [shared, setShared] = useState(admin ? null : params.get("shared"));
  const first = useRef(true);
  const project = params.get("project") || "";
  const projectId = /^[0-9a-f-]{36}$/.test(project) ? project : "";
  const reset = () => {setKind(""); setSearch(""); setTerm(""); setTopic(""); setAuthor(undefined);};
  const changeShelf = (name: string) => {
    const next = new URLSearchParams({shelf:name});
    if (projectId) next.set("project", projectId);
    setParams(next, {replace:true});
    setAuthor(undefined);
  };
  useEffect(() => {
    const handle = window.setTimeout(() => setTerm(search.trim()), 180);
    return () => clearTimeout(handle);
  }, [search]);
  useEffect(() => {
    if (first.current) {first.current = false; return;}
    if (isPersonal) setAuthor(undefined);
  }, [isPersonal]);
  const filters = new URLSearchParams(admin ? {queue:shelf,q:term} : {shelf,sort,q:term});
  if (kind) filters.set("kind",kind);
  if (topic) filters.set("category", topic);
  if (author?.creator && !admin) filters.set("creator",author.creator);
  const feed = useInfiniteQuery({
    queryKey: ["creative","list",me?.user.id,admin,filters.toString()],
    initialPageParam: 0, retry:1,
    queryFn: ({pageParam,signal}) => api.get<Page>((admin ? "/admin" : "") + "/creative?" + filters + "&offset=" + pageParam, {signal}),
    getNextPageParam: last => last.more ? last.offset + last.items.length : undefined,
  });
  const items = feed.data?.pages.flatMap(p=>p.items) || [];
  const previews = usePreviewSlots(Boolean(admin || selected || adding || shared),
    items.filter(item => item.has_video).map(item => item.id + ":" + item.revision).join(","));
  const close = () => {
    setSelected(null); setShared(null);
    if (params.has("item") || params.has("shared")) {
      if (shared) try {sessionStorage.removeItem("creative-share-"+shared);} catch { /* optional storage */ }
      const bare = new URLSearchParams(params);
      for (const k of ["item","version","shared"]) bare.delete(k);
      setParams(bare, {replace:true});
    }
  };
  const title = admin ? "admin" : isPersonal ? (shelf === "library" ? "allResources" : shelf) : "market";
  const filtered = !!(search || kind || topic || author);
  return <div className={"creative-page" + (admin ? " is-review" : "")}>
    {!admin && <header className="creative-header">
      <Link to={projectId ? "/projects/"+projectId+"/workbench" : "/projects"} className="creative-back">
        <ArrowLeft size={17}/><span>{label(projectId ? "backStudio" : "back")}</span>
      </Link>
      <nav className="creative-switch">
        <button aria-pressed={!isPersonal} onClick={() => {reset();changeShelf("market");}}><Compass size={16}/>{label("discover")}</button>
        <button aria-pressed={isPersonal} onClick={() => {reset();changeShelf("library");}}><BookMarked size={16}/>{label("library")}</button>
      </nav>
      <AccountHeaderActions/>
    </header>}
    <main className={"creative-main" + (isPersonal ? " is-library" : "")}>
      <div className="creative-intro">
        <h1>
          <span>{label(title)}</span>
          {isPersonal && <StudioSelect className="creative-shelf" value={shelf}
            aria-label={label("library")} onValueChange={changeShelf}>
            {personal.map(key => <option key={key} value={key}>
              {label(key === "library" ? "allResources" : key)}
            </option>)}
          </StudioSelect>}
        </h1>
        <div className="creative-actions">
          {admin && <ImportSkill onImport={setAdding}/>}
          <Button onClick={newItem}><Plus size={16}/>{label(admin ? "createOfficial" : "new")}</Button>
        </div>
      </div>
      <div className="creative-filters">
        <div className="creative-pills">
          {shelves.map(s => <button key={s} aria-pressed={shelf===s} onClick={() => changeShelf(s)}>
            {s === "featured" && <Star size={14}/>}{label(admin && s==="official"?"officialShelf":admin && s==="pending"?"submissions":s === "market" || s === "library" ? "all" : s)}</button>)}
        </div>
        <SearchField label={label("search")} placeholder={label("search")} maxLength={120} value={search} onValueChange={setSearch}/>
      </div>
      <div className="creative-options">
        <div className="creative-types">
          {kinds.map(k => {
            const Icon = logos[k];
            return <button key={k} aria-pressed={kind===k} onClick={() => setKind(kind===k ? "" : k)}><Icon size={15}/>{label(k)}</button>;
          })}
        </div>
        <div className="creative-dropdowns">
          <StudioSelect value={topic} aria-label={label("category")} onValueChange={setTopic}>
            <option value="">{label("allTopics")}</option>
            {topics.map(k=><option key={k} value={k}>{label("topic."+k)}</option>)}
          </StudioSelect>
          {!admin && !isPersonal && <StudioSelect value={sort} aria-label={label("sort")} onValueChange={setSort}>
            {["recommended","popular","latest"].map(k=><option key={k} value={k}>{label(k)}</option>)}
          </StudioSelect>}
        </div>
      </div>
      {!admin && !isPersonal && !filtered && shelf === "market" && sort === "recommended" &&
        <FilmReel placement="market" projectId={projectId || undefined} />}
      {author && <Button size="sm" className="mb-4" variant="outline" onClick={() => setAuthor(undefined)}>{authorName(author)} <X size={14}/></Button>}
      {feed.isPending ? <div className="creative-grid" aria-label={label("loading")}>
        {Array.from({length:6},(_,i)=><div key={i} className="h-64 rounded-2xl bg-elevated/50 animate-pulse"/>)}
      </div> : items.length ? <div ref={previews.grid} className={admin?"creative-admin-list":"creative-grid"}>
        {items.map(row => <CreativeCard key={row.id} motion={previews.slots.includes(row.id)} item={row} open={() => setSelected(row)} admin={admin}/>)}
      </div> : !feed.isError && <div className="creative-empty">
        <Library size={32}/><h2>{label(filtered?"emptySearch":isPersonal?"empty."+shelf:admin?"empty."+shelf+"Admin":"empty")}</h2>
        {filtered ? <Button variant="outline" size="sm" onClick={reset}>{label("reset")}</Button> :
          isPersonal && (shelf==="mine" || shelf==="drafts" ? <Button size="sm" variant="outline" onClick={newItem}><Plus size={14}/>{label("new")}</Button> :
            shelf!=="archived" && <Button size="sm" variant="outline" onClick={() => changeShelf(shelf==="published"?"mine":"market")}>{label(shelf==="published"?"mine":"market")}<ArrowUpRight size={14}/></Button>)}
      </div>}
      {feed.isError && <div className="creative-empty" role="alert"><p>{feed.error.message}</p>
        <Button variant="outline" onClick={() => void feed.refetch()}>{label("retry")}</Button></div>}
      {feed.hasNextPage && <div className="flex justify-center mt-8"><Button variant="outline" disabled={feed.isFetching}
        onClick={() => void feed.fetchNextPage()}>{label(feed.isFetchingNextPage ? "loading" : "load")}</Button></div>}
    </main>
    {adding && <CreativeEditor initial={adding} official={admin} close={() => setAdding(null)}
      done={item => {reset();changeShelf(admin?"official":"mine");setSelected(item);}}/>}
    {(selected || shared) && <CreativeDetail item={selected} shared={shared} admin={admin} projectId={projectId} close={close}
      select={v => {setShared(null);setSelected(v);}}
      creator={row => {close(); reset();changeShelf("market");setAuthor(row);}}/>}
  </div>;
}
