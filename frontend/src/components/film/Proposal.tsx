import { type ReactNode, useState } from "react";
import { ArrowLeft, Clapperboard, Printer } from "lucide-react";
import { MediaImage } from "@/components/MediaImage";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { blobUrl } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { shotChoices } from "./studyDraft";
import type { PackageProps } from "./SceneScreening";
import { sampleStill } from "./palette";
import "./proposal.css";

function SwatchPrint({ children }: { children: ReactNode }) {
  const [colors, setColors] = useState<string[]>([]);
  return <div className="proof-art" onLoadCapture={e => {
    if (e.target instanceof HTMLImageElement) setColors(sampleStill(e.target));
  }}>
    <div className="proof-still">{children}</div>
    <div className="proof-ink" aria-hidden="true">
      {colors.map(code => <span key={code} style={{ backgroundColor: code }} />)}
    </div>
  </div>;
}

function stamp(value: number) {
  const ms = Math.round(value * 1000);
  return [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
    .map(v => String(v).padStart(2, "0")).join(":") +
    (ms % 1000 ? "." + String(ms % 1000).padStart(3, "0").replace(/0+$/, "") : "");
}

export default function Proposal({ project, title, cues, back }: PackageProps) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  const [accept, setAccept] = useState(false);
  const pending = cues.filter(({ shot }) => shot.selected_media && !loaded.has(shot.id)).length;
  const total = Math.round(cues.reduce((sum, item) => sum + item.seconds, 0) * 1000) / 1000;
  const pages = Array.from({ length: Math.ceil(cues.length / 4) }, (_, i) => cues.slice(4 * i, 4 * i + 4));
  const sizes = shotChoices("shot_size"), moves = shotChoices("camera_move");
  async function print() {
    await document.fonts.ready;
    const previous = document.title;
    document.title = [title, t("cinema:paperTitle")].join(" · ");
    try { window.print(); } finally { document.title = previous; }
  }
  return <Modal open onClose={back} title={t("cinema:paperTitle")} width={1130} bodyClassName="proof-body">
    <div className="proof-layout">
      <aside>
        <button type="button" onClick={back}><ArrowLeft size={15} />{t("cinema:packBack")}</button>
        <strong>{title}</strong>
        <p>{t("cinema:paperSequence", { n: cues.length })} · {t("cinema:paperTime", { seconds: total })}</p>
        <p>{t("cinema:paperHint")}</p>
        {!!pending && <div className="proof-waiting">
          <p role="status">{t("cinema:paperUnready", { n: pending })}</p>
          <label><input type="checkbox" checked={accept} onChange={e => setAccept(e.target.checked)} />
            {t("cinema:paperKeep")}</label>
        </div>}
        <Button disabled={!!pending && !accept} onClick={() => void print()}>
          <Printer size={16} />{t("cinema:paperPrint")}
        </Button>
        <small>{t("cinema:paperPrinting")}</small>
      </aside>
      <div className="proof-pages">
        {pages.map((group, i) => <article className="proof-sheet" key={i}>
          <div className="proof-head">
            <span>Inspiration <i /> {t("cinema:paperBrand")}</span><span>{t("cinema:paperPage", { page: i + 1, total: pages.length })}</span>
          </div>
          <header><h2>{title}</h2>
            <p>{t("cinema:paperSequence", { n: cues.length })}<i />{t("cinema:paperTime", { seconds: total })}</p>
          </header>
          <div className="proof-rows">
            {group.map(({ shot, seconds, start }, j) => {
              const media = shot.selected_media;
              const cast = [...new Set((shot.cast ?? []).filter(actor => !actor.removed).map(actor => actor.name))];
              const size = sizes.find(o => o.value === shot.storyboard?.shot_size)?.label;
              const move = moves.find(o => o.value === shot.storyboard?.camera_move)?.label;
              const shotTitle = shot.title?.trim() || t("cinema:localShot", { n: shot.ordinal });
              // Intentionally omit descriptions (they can double as prompts),
              // internal prompts, review notes, project identifiers and costs.
              return <section key={shot.id}>
                <SwatchPrint key={media?.blob_hash}>
                  {media && <MediaImage className="proof-picture" priority
                    src={blobUrl(project, media.blob_hash, media.type === "video" ? "thumbnail" : "display")}
                    alt={shotTitle} onDimensions={() => setLoaded(current => new Set(current).add(shot.id))} />}
                  {(!media || !loaded.has(shot.id)) && <div className="proof-blank">
                    <Clapperboard size={18} />{t("cinema:paperEmpty")}</div>}
                </SwatchPrint>
                <div className="proof-copy">
                  <div><b>{String(i * 4 + j + 1).padStart(2, "0")}</b>
                    <span>{stamp(start)} – {stamp(start + seconds)}</span>
                    <strong>{t("cinema:second", { seconds })}</strong></div>
                  <h3>{shotTitle}</h3>
                  <p>{[size, move].filter(Boolean).join(" · ") || t("cinema:paperUnknown")}</p>
                  {cast.length > 0 && <p>{t("cinema:paperActor")}　{cast.join(" / ")}</p>}
                  <small>{media && shot.selected_generation_id ? t("cinema:paperVersion", { id: shot.selected_generation_id.slice(0, 8) }) :
                    t("cinema:paperEmpty")}{!(Number(shot.storyboard?.duration_sec) > 0) && " · " + t("cinema:paperDefault")}</small>
                </div>
              </section>;
            })}
          </div>
          <footer><span>Inspiration</span><i /><span>{String(i + 1).padStart(2, "0")}</span></footer>
        </article>)}
      </div>
    </div>
  </Modal>;
}
