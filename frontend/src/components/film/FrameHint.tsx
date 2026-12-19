import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { MediaImage } from "@/components/MediaImage";
import { api, blobUrl, type Generation, type Shot } from "@/lib/api";
import { checkCutFrame, cutTime } from "@/lib/cut-frame";
import { useI18n } from "@/lib/i18n";
import type { TimelineDocument } from "@/lib/timeline-edit";
import "./cut-frame.css";

// Query only the saved frame being considered here. Other shots and
// counter-shots do not depend on this edit.
export default function FrameHint({ project, frame, supported, selected, use, remove }: {
  project: string; frame: Generation; supported: boolean; selected: boolean; use: () => void; remove: () => void;
}) {
  const { t } = useI18n();
  const base = "/projects/" + project;
  const options = frame.input_refs?.options;
  const timeline = options?.timeline_id;
  const stamp = frame.input_refs?.actual_media?.source_time_ms;
  const { data, isError } = useQuery({
    queryKey: ["cut-source-check", project, frame.id, timeline],
    enabled: !!timeline,
    retry: false,
    queryFn: async () => {
      const doc = await api.get<TimelineDocument>(base + "/timelines/" + timeline + "/document");
      const clip = doc.items.find(item => item.id === options?.item_id);
      const shot = clip && !clip.generation_id && clip.shot_id ?
        await api.get<Shot>(base + "/shots/" + clip.shot_id) : undefined;
      return checkCutFrame(frame, doc, shot?.selected_generation_id);
    },
  });
  if (!frame.output_blob_hash || !timeline || options?.end_ms == null || stamp == null) return null;
  return <div className="cut-hint">
    <MediaImage src={blobUrl(project, frame.output_blob_hash, "display")} alt={t("cinema:frameTitle")} priority />
    <div>
      <strong>{t("cinema:frameTitle")} · v{options.timeline_revision}</strong>
      <p>{t("cinema:frameNote", { end: cutTime(options.end_ms), at: cutTime(stamp) })}</p>
      {(isError || data === false) && <p role="status">{t(isError ? "cinema:frameNoVerify" : "cinema:frameNewer")}</p>}
      {!supported && <p>{t("cinema:frameNeedsModel")}</p>}
    </div>
    {selected ? <footer>
      <span role="status">{t(supported ? "cinema:frameInUse" : "cinema:framePaused")}</span>
      <button aria-label={t("models:removeThisReference")} type="button" onClick={remove}>{t("models:remove")}</button>
    </footer> : supported && <Button type="button" variant="outline" size="sm" onClick={use}>
      {t("cinema:frameUse")}
    </Button>}
  </div>;
}
