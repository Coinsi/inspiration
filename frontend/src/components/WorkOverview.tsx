import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight, Check, ChevronLeft, ChevronRight, Clapperboard, Expand, Film,
  Image as ImageIcon, Loader2, Music2, Play, Scissors, ScrollText,
} from "lucide-react";
import { api, blobUrl, type Timeline } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { editableContent, type TimelineDocument } from "@/lib/timeline-edit";
import type { Work } from "./WorkPicker";
import { WorkEditing } from "./WorkEditing";
import { MediaAudio } from "./MediaAudio";
import { MediaImage } from "./MediaImage";
import { MediaVideo } from "./MediaVideo";
import { TimelinePlayback } from "./TimelinePlayback";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import "./work-overview.css";

type Frame = {
  id: string; title: string | null; scene_id: string; scene: string | null;
  code: string; seconds: string | null; description: string; poster: string | null;
};
type Take = {
  id: string; title: string; selected: boolean; kind: "shot" | "creation"; target_id: string;
  output_type: "image" | "video" | "audio"; output_blob_hash: string; thumbnail_hash: string | null;
};
export type WorkSummary = Work & {
  first_scene_id: string | null; script_title: string | null; scenes: number; shots: number;
  selected: number; images: number; videos: number; audios: number; cover: string | null;
  timelines: Timeline[]; frames: Frame[]; media: Take[];
};
export type OverviewPage = { items: WorkSummary[]; has_more: boolean };

function WorkState({ work }: { work: WorkSummary }) {
  const { t } = useI18n();
  const stage = work.timelines.some(item => item.clip_count) ? t("works:editingNow")
    : work.images + work.videos + work.audios ? t("works:inProduction")
    : work.shots ? t("works:boarding") : work.script_id ? t("works:writing") : t("works:preparing");
  return <span className="work-state">
    {stage}
    {work.engineering_revision > 0
      ? <span>{t("works:usedVersionEngineeringRevision", { engineering_revision: work.engineering_revision })}</span>
      : <span>{t("works:notFinal")}</span>}
  </span>;
}

function Metrics({ work }: { work: WorkSummary }) {
  const { t } = useI18n();
  const clips = work.timelines[0]?.clip_count;
  return <div className="work-metrics">
    {!!work.scenes && <span><ScrollText/>{t("works:sceneCount", { n: work.scenes })}</span>}
    {!!work.shots && <span><Clapperboard/>{t("works:shotCount", { n: work.shots })}</span>}
    {!!clips && <span><Scissors/>{t("works:clipCount", { n: clips })}</span>}
    {!work.shots && !!work.images && <span><ImageIcon/>{t("works:imageCount", { n: work.images })}</span>}
    {!work.shots && !!work.videos && <span><Film/>{t("works:videoCount", { n: work.videos })}</span>}
    {!work.shots && !!work.audios && <span><Music2/>{t("works:audioCount", { n: work.audios })}</span>}
  </div>;
}

export function WorkCard({ projectId, work }: { projectId: string; work: WorkSummary }) {
  return <Link to={`/projects/${projectId}/works/${work.id}`} className="work-card">
    <div className="work-cover">
      {work.cover
        ? <MediaImage src={blobUrl(projectId, work.cover, "thumbnail")} alt="" deferUntilVisible className="h-full w-full"/>
        : <CoverMark work={work} />}
    </div>
    <div className="flex items-center justify-between gap-2 pt-3">
      <h2 title={work.title} className="truncate text-xl font-semibold">{work.title}</h2>
      <ArrowUpRight size={17} className="shrink-0 text-muted-foreground"/>
    </div>
    <WorkState work={work} />
    <Metrics work={work} />
  </Link>;
}

function CoverMark({ work }: { work: WorkSummary }) {
  const Icon = work.audios ? Music2 : work.shots ? Clapperboard : work.script_id ? ScrollText : Film;
  return <div className="work-placeholder" aria-hidden="true"><Icon size={45} strokeWidth={1.2}/></div>;
}

function CutPreview({ projectId, work, timeline }: {
  projectId: string; work: WorkSummary; timeline: Timeline;
}) {
  const { t } = useI18n();
  const [time, setTime] = useState(0);
  const doc = useQuery({
    queryKey: ["work-preview", projectId, work.id, timeline.id, timeline.updated_at],
    queryFn: ({signal}) => api.get<TimelineDocument>(
      `/projects/${projectId}/works/${work.id}/timelines/${timeline.id}/preview`, {signal}),
    select: editableContent,
    refetchOnWindowFocus: false, gcTime: 0, retry: 1,
  });
  if (doc.isError) return <p role="alert">{doc.error.message} <Button onClick={() => void doc.refetch()}>{t("common:retry")}</Button></p>;
  if (!doc.data) return <Loader2 aria-label={t("works:readingTheWork")} className="mx-auto my-12 animate-spin"/>;
  if (!doc.data.items.length) return <p>{t("works:emptyCut")}</p>;
  return <TimelinePlayback projectId={projectId} shots={[]} content={doc.data} aspect="16:9"
    time={time} onTime={setTime} selected=""/>;
}

export function WorkHeader({ projectId, work, overview }: {
  projectId: string; work: WorkSummary; overview: boolean;
}) {
  const { t } = useI18n();
  const [playing, setPlaying] = useState<Timeline>();
  const [media, setMedia] = useState<Take>();
  const first = work.timelines[0];
  const base = `/projects/${projectId}`;
  const board = work.first_scene_id ? `${base}/storyboard?scene=${work.first_scene_id}` : null;
  const title = <h1 className="break-words text-3xl font-semibold [font-family:var(--font-editorial)]">{work.title}</h1>;
  if (!overview) return <header className="flex flex-wrap items-center justify-between gap-3">{title}<WorkState work={work}/></header>;
  const cover = first?.poster_hash || work.cover;
  // Video originals support the thumbnail view only. For an image, request
  // its larger display rendition instead of enlarging the card thumbnail.
  const source = work.media.find(take => take.thumbnail_hash === cover || take.output_blob_hash === cover);
  const poster = source?.output_type === "image" ? source.output_blob_hash : cover;
  const posterView = source?.output_type === "video" && poster === source.output_blob_hash
    ? "thumbnail" : "display";
  return <header className="work-lead">
    <div className="work-title">
      <WorkState work={work} />
      {title}
      <Metrics work={work}/>
      {!!work.shots && <div className="work-selection">
        <div>{t("works:selectedCount", { n: work.selected, total: work.shots })}</div>
        <progress value={work.selected} max={work.shots} aria-label={t("works:selectedCount", { n: work.selected, total: work.shots })}/>
      </div>}
      <div className="work-tools">
        {first && <Link className="work-primary" to={`${base}/cuts?timeline=${first.id}&work=${work.id}`}>
          <Scissors size={16}/>{t("editing:continueEditing")}</Link>}
        {board && <Link className={first ? "work-link" : "work-primary"} to={board}>{t("works:openBoard")}<ArrowUpRight size={15}/></Link>}
        {work.script_id && <Link className="work-link" to={`${base}/scripts/${work.script_id}`}>{t("works:openScript")}<ArrowUpRight size={15}/></Link>}
      </div>
      <WorkEditing projectId={projectId} workId={work.id} timelines={work.timelines} onPreview={setPlaying}/>
    </div>
    {(poster || !!first?.clip_count) && <div className="work-stage">
      {poster ? <MediaImage src={blobUrl(projectId, poster, posterView)} alt={work.title} priority className="h-full w-full"/>
        : <CoverMark work={work} />}
      {!!first?.clip_count
        ? <button type="button" className="work-play" onClick={() => setPlaying(first)}>
            <span><Play size={16} fill="currentColor"/>{t("works:previewCut")}</span></button>
        : source && <button type="button" className="work-play" onClick={() => setMedia(source)}>
            <span>{source.output_type === "video"
              ? <><Play size={16} fill="currentColor"/>{t("works:playVideo")}</>
              : <><Expand size={16}/>{t("works:viewImage")}</>}</span>
          </button>}
    </div>}
    {media && <TakePreview projectId={projectId} current={media} onClose={() => setMedia(undefined)}/>}
    {playing && <Modal open title={playing.name} onClose={() => setPlaying(undefined)} width={960}>
      <CutPreview projectId={projectId} work={work} timeline={playing}/>
    </Modal>}
  </header>;
}

export function WorkGallery({ projectId, work }: { projectId: string; work: WorkSummary }) {
  const { t } = useI18n();
  const [index, setIndex] = useState<number | null>(null);
  const [page, setPage] = useState<number | null>(null);
  const base = `/projects/${projectId}`;
  const expanded = page !== null;
  const gallery = useQuery({
    queryKey: ["work-overview", projectId, work.id, "media", page],
    queryFn: ({signal}) => api.get<{items: Take[]; has_more: boolean}>(
      `${base}/works/${work.id}/media?offset=${(page ?? 0) * 24}`, {signal}),
    enabled: expanded, staleTime: 30_000, refetchOnWindowFocus: false, retry: 1,
  });
  const items = expanded ? gallery.data?.items ?? [] : work.media;
  const current = index == null ? null : items[index];
  const count = items.length;
  const move = (step: number) => setIndex(i => ((i ?? 0) + step + count) % count);
  const totals = [
    work.images && t("works:imageCount", {n: work.images}),
    work.videos && t("works:videoCount", {n: work.videos}),
    work.audios && t("works:audioCount", {n: work.audios}),
  ].filter(Boolean).join(" · ");
  return <div className="work-gallery">
    {(!!work.media.length || expanded) && <section>
      <div className="work-heading"><h2>{t("works:outputs")}</h2><span>{totals}</span>
        {(expanded || work.media.length < work.images + work.videos + work.audios) &&
          <button type="button" className="work-link ml-auto" aria-expanded={expanded}
            onClick={() => setPage(expanded ? null : 0)}>
            {expanded ? t("common:collapse") : t("works:allMedia")}
          </button>}
        {expanded && (page > 0 || gallery.data?.has_more) && <div className="flex items-center gap-1">
          <Button variant="ghost" aria-label={t("common:previous")} disabled={!page} onClick={() => setPage(page-1)}>
            <ChevronLeft size={15}/>
          </Button>
          <span aria-live="polite">{t("works:pageValue", {value:page+1})}</span>
          <Button variant="ghost" aria-label={t("common:next")} disabled={!gallery.data?.has_more} onClick={() => setPage(page+1)}>
            <ChevronRight size={15}/>
          </Button>
        </div>}
      </div>
      {expanded && gallery.isPending && <Loader2 className="mx-auto my-6 animate-spin" aria-label={t("works:readingTheWork")}/>}
      {expanded && gallery.isError && <p role="alert">{gallery.error.message} <Button onClick={() => void gallery.refetch()}>{t("common:retry")}</Button></p>}
      {expanded && gallery.isSuccess && !count && <p role="status">{t("works:noMoreMedia")}</p>}
      <div className="work-takes">
        {items.map((take, i) => {
          const Icon = take.output_type === "audio" ? Music2 : take.output_type === "video" ? Play : ImageIcon;
          return <button key={take.id} type="button" onClick={() => setIndex(i)}
            aria-label={t("works:viewTake", {name: take.title, n:i+1})}>
            <div className="work-thumb">
              {take.output_type !== "audio"
                ? <MediaImage src={blobUrl(projectId, take.thumbnail_hash || take.output_blob_hash, "thumbnail")}
                    alt="" deferUntilVisible className="h-full w-full"/>
                : <div className="work-placeholder"><Music2 size={28}/></div>}
              <span><Icon size={14}/>{take.selected && <><Check size={13}/>{t("works:chosen")}</>}</span>
            </div>
            <span className="block truncate pt-2 text-sm" title={take.title}>{take.title}</span>
          </button>;
        })}
      </div>
    </section>}
    {!!work.frames.length && <section>
      <div className="work-heading">
        <h2>{t("works:board")}</h2><span>{t("works:shotCount", {n: work.shots})}</span>
        {work.first_scene_id && <Link className="work-link ml-auto" to={`${base}/storyboard?scene=${work.first_scene_id}`}>
          {t("works:openBoard")}<ArrowUpRight size={14}/></Link>}
      </div>
      <div className="work-frames">
        {work.frames.map((frame, i) => <Link key={frame.id} to={`${base}/shots?shot=${frame.id}`}>
          <div className="work-thumb">
            {frame.poster && <MediaImage src={blobUrl(projectId, frame.poster, "thumbnail")} alt="" deferUntilVisible className="h-full w-full"/>}
            {!frame.poster && <p>{frame.description || frame.title || frame.scene || frame.code}</p>}
            <span>{String(i+1).padStart(2, "0")}</span>
            {Number(frame.seconds)>0 && <time>{t("works:seconds", {n:frame.seconds})}</time>}
          </div>
          <span className="block truncate pt-2 text-sm" title={frame.title || frame.code}>{frame.title || frame.code}</span>
          <small className="block truncate text-muted-foreground">{frame.scene}</small>
        </Link>)}
      </div>
    </section>}
    {!work.media.length && !work.shots && !work.timelines.length && <p className="text-sm text-muted-foreground">
      {work.script_id ? t("works:beginBoard") : t("works:beginWork")}</p>}
    {current && <TakePreview projectId={projectId} current={current} onClose={() => setIndex(null)}
      count={count} index={index ?? 0} move={move}/>}
  </div>;
}

function TakePreview({ projectId, current, onClose, count = 1, index = 0, move }: {
  projectId: string; current: Take; onClose: () => void;
  count?: number; index?: number; move?: (step: number) => void;
}) {
  const { t } = useI18n();
  const base = `/projects/${projectId}`;
  return <Modal open width={960} title={current.title} onClose={onClose}>
    <div className="work-lightbox">
      {current.output_type === "image"
        ? <MediaImage src={blobUrl(projectId,current.output_blob_hash,"display")} alt={current.title} priority className="work-full-image"/>
        : current.output_type === "video"
          ? <MediaVideo src={blobUrl(projectId,current.output_blob_hash,"playback")} label={current.title}
              presentation="conversation" poster={blobUrl(projectId,current.thumbnail_hash || current.output_blob_hash,"thumbnail")}/>
          : <MediaAudio src={blobUrl(projectId,current.output_blob_hash)} label={current.title}/>}
      <div className="flex flex-wrap items-center justify-center gap-3 pt-3">
        {move && count > 1 && <>
          <Button variant="ghost" aria-label={t("works:previousResult")} onClick={() => move(-1)}><ChevronLeft size={16}/></Button>
          <span className="text-sm tabular-nums">{index+1} / {count}</span>
          <Button variant="ghost" aria-label={t("works:nextResult")} onClick={() => move(1)}><ChevronRight size={16}/></Button>
        </>}
        {current.kind === "shot" && <Link to={`${base}/shots?shot=${current.target_id}`} className="work-link ml-auto">{t("works:toShot")}<ArrowUpRight size={15}/></Link>}
      </div>
    </div>
  </Modal>;
}
