import { createContext, useContext, useState, type ReactNode, type CSSProperties } from "react";
import {
  AlignVerticalJustifyStart,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  Repeat2,
  RotateCcw,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { SubtitleCue } from "@/lib/timeline-edit";

type Position = "top" | "middle" | "bottom";
type Look = { face: "simple" | "song" | "band"; size: number; position: Position };
const original: Look = { face: "simple", size: 42, position: "bottom" };
type Proof = {
  looks: Record<string, Look>;
  change: (id: string, look: Look) => void;
  replay: (start: number, end: number) => void;
  disabled: boolean;
};
const ProofContext = createContext<Proof | null>(null);
const key = (timeline: string) => "caption-preview:" + timeline;
function restore(timeline: string) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key(timeline)) || "{}");
    return Object.fromEntries(
      Object.entries(parsed ?? {}).filter(([, value]) => {
        if (!value || typeof value !== "object") return false;
        const look = value as Look;
        return (
          ["simple", "song", "band"].includes(look.face) &&
          ["top", "middle", "bottom"].includes(look.position) &&
          Number.isFinite(look.size) &&
          look.size >= 26 &&
          look.size <= 72
        );
      }),
    ) as Proof["looks"];
  } catch {
    return {};
  }
}
// The editor accepts caption text and timing only. Do not add presentation
// fields to the server document or silently change saved/exported media.
export function CaptionScope({
  timeline,
  children,
  replay,
  disabled,
}: {
  timeline: string;
  children: ReactNode;
  replay: Proof["replay"];
  disabled: boolean;
}) {
  const [looks, setLooks] = useState<Proof["looks"]>(() => restore(timeline));
  function change(id: string, look: Look) {
    const next = { ...looks, [id]: look };
    setLooks(next);
    try {
      localStorage.setItem(key(timeline), JSON.stringify(next));
    } catch {
      /* ephemeral */
    }
  }
  return (
    <ProofContext.Provider value={{ looks, change, replay, disabled }}>{children}</ProofContext.Provider>
  );
}
export function CueProof({ cue, inspect }: { cue: SubtitleCue; inspect: (a: number, b: number) => void }) {
  const { t } = useI18n();
  const state = useContext(ProofContext);
  if (!state || !cue.id) return null;
  const id = cue.id,
    look = state.looks[id] ?? original;
  function apply(next: Partial<Look>) {
    state!.change(id, { ...look, ...next });
  }
  const duration = cue.end_ms - cue.start_ms;
  return (
    <div className="cut-caption-look">
      <header>
        <button
          type="button"
          disabled={state.disabled || duration < 100}
          onClick={() => state.replay(cue.start_ms, cue.end_ms)}
        >
          <Repeat2 size={16} />
          {t("editing:replayThisLine")}
        </button>
        <span>{t("editing:cueSeconds", { duration: (duration / 1000).toFixed(2) })}</span>
      </header>
      <div
        className="cut-caption-looks"
        onPointerDown={() => inspect(cue.start_ms, cue.end_ms)}
        onFocus={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) inspect(cue.start_ms, cue.end_ms);
        }}
      >
        <h3>
          {t("editing:subtitleLook")}
          <button
            type="button"
            aria-label={t("editing:subtitleReset")}
            title={t("editing:subtitleReset")}
            onClick={() => apply(original)}
          >
            <RotateCcw size={14} />
          </button>
        </h3>
        <div className="cut-caption-faces">
          {(
            [
              ["simple", "editing:subtitlePlain"],
              ["song", "editing:subtitleSong"],
              ["band", "editing:subtitleBand"],
            ] as const
          ).map(([face, label]) => (
            <button
              key={face}
              type="button"
              data-face={face}
              aria-pressed={look.face === face}
              onClick={() => apply({ face })}
            >
              <span>
                <b aria-hidden>{t("editing:subtitleGlyph")}</b>
              </span>
              {t(label)}
            </button>
          ))}
        </div>
        <label>
          {t("editing:subtitleFontSize")}
          <input
            min="26"
            max="72"
            value={look.size}
            type="range"
            onChange={(e) => apply({ size: +e.target.value })}
          />
          <output>{look.size}</output>
        </label>
        <div className="cut-caption-position">
          {t("editing:subtitleAlign")}
          <div>
            {(
              [
                ["top", "editing:alignTop", AlignVerticalJustifyStart],
                ["middle", "editing:alignMiddle", AlignVerticalJustifyCenter],
                ["bottom", "editing:alignBottom", AlignVerticalJustifyEnd],
              ] as const
            ).map(([position, label, Icon]) => (
              <button
                type="button"
                key={position}
                aria-label={t(label)}
                title={t(label)}
                aria-pressed={look.position === position}
                onClick={() => apply({ position })}
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        </div>
        <p>{t("editing:previewOnly")}</p>
      </div>
    </div>
  );
}
export function LiveCaptions({ cues, now, width }: { cues: SubtitleCue[]; now: number; width: number }) {
  const state = useContext(ProofContext);
  const active = cues
    .filter((cue) => now >= cue.start_ms && now < cue.end_ms)
    .map((cue) => ({ cue, look: state?.looks[cue.id ?? ""] ?? original }));
  const layers = (["top", "middle", "bottom"] as const).filter((pos) =>
    active.some((item) => item.look.position === pos),
  );
  return (
    <>
      {layers.map((pos) => (
        <div key={pos} className="timeline-live-captions cut-live-lines" data-placement={pos}>
          {active
            .filter((a) => a.look.position === pos)
            .map(({ cue, look }, i) => (
              <div
                key={cue.id ?? i}
                style={{ fontSize: Math.max(11, (look.size * width) / 1920) } as CSSProperties}
              >
                <span data-face={look.face}>{cue.text}</span>
              </div>
            ))}
        </div>
      ))}
    </>
  );
}
