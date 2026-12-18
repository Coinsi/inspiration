import { MediaAudio } from "@/components/MediaAudio";
import { useI18n } from "@/lib/i18n";
import { type Lang } from "@/lib/localization";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Film, Image as ImageIcon, Music } from "lucide-react";
import { api, blobUrl, type Generation } from "@/lib/api";
import type { Item, Scene } from "@/pages/ScriptOverview";
import { MediaImage } from "./MediaImage";
import { MediaVideo } from "./MediaVideo";
import { Button } from "./ui/button";

function aspectRatio(width: number, height: number) {
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return (width / a) + ":" + (height / a);
}

export function ClipDetails({ project, clip, scene, locale }: { project: string; clip: Item; scene?: Scene; locale: Lang }) {
  const { t: uiText } = useI18n();
  const [activeRef, setActiveRef] = useState<number | null>(null);
  const [media, setMedia] = useState<{ width: number; height: number; duration: number }>();
  const referenceSection = useRef<HTMLElement>(null);
  const id = clip.key.slice("output:".length);
  const detail = useQuery({
    queryKey: ["generation", project, id],
    queryFn: () => api.get<Generation>("/projects/" + project + "/generations/" + id),
  });
  const shot = scene?.shots.find(s => clip.shot_ids.includes(s.id));
  const current = scene?.items.filter(i => !i.output && shot && i.shot_ids.includes(shot.id)) ?? [];
  const g = detail.data, inputs = g?.input_refs;
  const refs = (inputs?.references ?? []).map(ref => {
    const names = inputs?.shot_dependencies?.filter(d => d.reference_hashes?.includes(ref.blob_hash)).map(d => d.name);
    const role = ref.role === "first_frame" ? (uiText("interface:firstFrame", { lng: locale })) : ref.role === "last_frame" ? (uiText("interface:lastFrame", { lng: locale })) :
      ref.kind === "video" ? (uiText("interface:referenceVideo", { lng: locale })) : ref.kind === "audio" ? (uiText("interface:referenceAudio", { lng: locale })) : (uiText("interface:referenceImage", { lng: locale }));
    return { ...ref, names, role, label: names?.length ? [...new Set(names)].join(" / ") : role };
  });
  const ref = activeRef == null ? undefined : refs[activeRef];
  const width = clip.width || media?.width, height = clip.height || media?.height;
  const duration = clip.duration_ms || inputs?.actual_media?.duration_ms ||
    (media && Number.isFinite(media.duration) ? media.duration * 1000 : null);
  const facts = [
    [uiText("interface:clipDuration", { lng: locale }), duration ? Number((duration / 1000).toFixed(2)) + " s" : null],
    [uiText("interface:aspectRatio", { lng: locale }), width && height ? aspectRatio(width, height) : inputs?.provider_params?.aspect_ratio],
    [uiText("interface:resolution", { lng: locale }), width && height ? width + " × " + height : inputs?.provider_params?.resolution],
    [uiText("interface:model", { lng: locale }), inputs?.routing?.model_name || g?.model],
  ].filter(([, value]) => value);
  const prompt = g?.prompt_snapshot;
  // Match only names recorded against a reference in this generation.
  const names = [...new Set(refs.flatMap(r => r.names ?? []).filter(Boolean))].sort((a, b) => b.length - a.length);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = prompt && names.length ? prompt.split(new RegExp("(" + names.map(escape).join("|") + ")", "g")) : [prompt];
  return <div className="space-y-4">
    <div className="h-[min(43dvh,380px)] overflow-hidden rounded-lg">
      <MediaVideo src={blobUrl(project, clip.blob!, "playback")} label={clip.name} onMetadata={setMedia} />
    </div>
    {scene && <p className="text-sm text-muted-foreground">{scene.title} · {uiText("interface:sceneTotal", { lng: locale }) + scene.shots.length + uiText("interface:shots", { lng: locale })}</p>}
    {facts.length > 0 && <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">{facts.map(([label, value]) =>
      <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd>{value}</dd></div>)}</dl>}
    {detail.isPending ? <p role="status">{uiText("interface:loadingGenerationRecord", { lng: locale })}</p> :
      detail.isError ? <div role="alert">{uiText("interface:couldNotLoadGenerationRecord", { lng: locale })}
        <Button size="sm" variant="outline" onClick={() => detail.refetch()}>{uiText("common:retryClipdetails", { lng: locale })}</Button></div> :
      <>
        <section ref={referenceSection}><h3 className="mb-2 font-medium">{uiText("interface:generationReferences", { lng: locale })}</h3>
          {refs.length ? <div className="flex gap-2 overflow-x-auto pb-1">{refs.map((r, i) =>
            <button key={i} type="button" aria-expanded={activeRef === i} title={r.label + " · " + r.role}
              onClick={() => setActiveRef(activeRef === i ? null : i)} className="w-20 shrink-0 rounded-md text-start text-xs aria-expanded:outline aria-expanded:outline-1">
              <span className="relative grid h-14 place-items-center overflow-hidden rounded-md border">
                {r.kind === "audio" ? <Music size={19} /> : r.kind === "video" ? <Film size={19} /> :
                  <MediaImage src={blobUrl(project, r.blob_hash, "thumbnail")} alt="" className="bg-transparent [&_img]:object-contain" />}
                <span className="absolute left-0.5 top-0.5 rounded bg-black/70 px-1 text-white">{i + 1}</span>
              </span><span className="block truncate">{r.label}</span></button>)}</div> :
            <p className="text-sm text-muted-foreground">{inputs?.references ? (uiText("interface:noReferencesWereUsed", { lng: locale })) :
              (uiText("interface:referenceInformationWasNotRecorded", { lng: locale }))}</p>}
          {ref && <div className="mt-2" role="region" aria-label={ref.label}>
            <p className="mb-1 text-xs text-muted-foreground">{(activeRef ?? 0) + 1} · {ref.label}{ref.role !== ref.label && " · " + ref.role}</p>
            {ref.kind === "audio" ? <MediaAudio src={blobUrl(project, ref.blob_hash)} label={ref.label} /> :
              ref.kind === "video" ? <div className="h-56"><MediaVideo label={ref.label} src={blobUrl(project, ref.blob_hash, "playback")} /></div> :
              <MediaImage alt={ref.label} src={blobUrl(project, ref.blob_hash, "display")} className="h-56 bg-transparent [&_img]:object-contain" />}
          </div>}
        </section>
        <section><h3 className="mb-2 font-medium">{uiText("interface:generationPrompt", { lng: locale })}</h3>
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{prompt ? parts.map((part, i) => {
            const index = refs.findIndex(r => r.names?.includes(part!));
            return index < 0 ? part : <button key={i} className="font-medium underline underline-offset-2"
              onClick={() => { setActiveRef(index); referenceSection.current?.scrollIntoView({ block: "nearest" }); }}>{part}</button>;
          }) : uiText("interface:noGenerationPromptWasRecorded", { lng: locale })}</p>
        </section>
      </>}
    {shot && <section className="border-t pt-3"><div className="flex items-center justify-between gap-2">
      <h3 className="font-medium">{uiText("interface:currentShotMaterials", { lng: locale })}</h3>
      <Link className="text-sm underline" to={"/projects/" + project + "/shots?shot=" + shot.id + "&tab=refs&return=" + encodeURIComponent(location.pathname + location.search)}>{uiText("interface:viewLinks", { lng: locale })}</Link>
    </div><div className="mt-2 flex flex-wrap gap-3">{current.length ? current.map(i => {
      const use = i.uses?.find(u => u.shot_id === shot.id);
      const image = use ? use.image : i.image;
      return <span key={i.key} className="inline-flex items-center gap-1.5 text-sm">{image ?
        <MediaImage src={blobUrl(project, image, "thumbnail")} alt="" className="h-8 w-9 bg-transparent [&_img]:object-contain" /> : <ImageIcon size={15} />}{i.name}</span>;
    }) : <span className="text-sm text-muted-foreground">{uiText("interface:noLinkedMaterials", { lng: locale })}</span>}</div></section>}
  </div>;
}
