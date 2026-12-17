import { useState } from "react";
import { ChevronRight, File, Music2 } from "lucide-react";
import { blobUrl } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { MediaImage } from "./MediaImage";
import { WorkMedia } from "./WorkOverview";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { SelectField } from "./ui/select-field";

export type PinnedMedia = {
  blob_hash: string; media_type: string;
  width?: number | null; height?: number | null; duration_ms?: number | null;
};

type Pin = {
  id: string; title: string; media?: PinnedMedia;
  revisions?: { revision: number; created_at: string; media?: PinnedMedia }[];
  selected?: number;
};

function size(media?: PinnedMedia) {
  if (media?.duration_ms) {
    const seconds = Math.round(media.duration_ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }
  return media?.width && media.height ? `${media.width} × ${media.height}` : "";
}

function version(item?: Pin, revision?: number) {
  return item?.revisions?.find(r => r.revision === (revision ?? item.selected)) ?? item?.revisions?.[0];
}

const limit = 8;

export function WorkResources({ projectId, items }: { projectId: string; items: Pin[] }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<{ id: string; revision?: number }>();
  const item = items.find(pin => pin.id === open?.id);
  const current = version(item, open?.revision);
  const media = current?.media ?? item?.media;
  const kind = (m?: PinnedMedia) => m?.media_type === "video" ? t("common:videos")
    : m?.media_type === "image" ? t("common:image") : m?.media_type === "audio" ? t("common:audio") : "";
  if (!items.length) return null;
  return <section className="work-resources">
    <h2>{t("works:quotedMaterialsLength", { length: items.length })}</h2>
    {(expanded ? items : items.slice(0, limit)).map(pin => {
      const source = version(pin)?.media ?? pin.media;
      return <button key={pin.id} className="work-pin" type="button"
        disabled={!source?.blob_hash || !kind(source)} onClick={() => setOpen({ id: pin.id })}>
        <span className="work-thumb">
          {source?.media_type === "audio" ? <Music2 size={20}/> :
            source?.blob_hash && kind(source)
              ? <MediaImage src={blobUrl(projectId, source.blob_hash, "thumbnail")} alt=""
                  deferUntilVisible showLoadingLabel={false} className="h-full w-full"/>
              : <File size={17}/>}
        </span>
        <span className="min-w-0 truncate" title={pin.title}>{pin.title}</span>
        <span className="work-pin-info">{[kind(source), size(source)].filter(Boolean).join(" · ")}</span>
        {source?.blob_hash && kind(source) && <ChevronRight size={16}/>}
      </button>;
    })}
    {items.length > limit && <Button onClick={() => setExpanded(!expanded)} variant="ghost" aria-expanded={expanded}>
      {expanded ? t("common:collapse") : t("works:allPins", { n: items.length })}
    </Button>}
    {item && <Modal open title={item.title} width={900} onClose={() => setOpen(undefined)}>
      <div className="work-lightbox">
        {media && kind(media) && <WorkMedia key={media.blob_hash} projectId={projectId} title={item.title}
          type={media.media_type} hash={media.blob_hash}/>}
        {current && item.revisions && <div className="flex flex-wrap items-center justify-center gap-2 pt-4 text-sm">
          <SelectField label={t("works:documentRevision")} value={String(current.revision)}
            options={item.revisions.map(r => ({ value: String(r.revision), label: t("works:pinRevision", {
              n: r.revision, date: new Date(r.created_at).toLocaleString(formatLocale()),
            }) }))}
            onChange={value => setOpen({ id: item.id, revision: Number(value) })}/>
        </div>}
      </div>
    </Modal>}
  </section>;
}
