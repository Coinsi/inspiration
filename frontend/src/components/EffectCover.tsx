import { useI18n } from "@/lib/i18n";

import { useRef, useState } from "react";
import { ImagePlus, ImageOff, Maximize2, Upload, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Lightbox } from "@/components/ImageViewer";
import "./effect-cover.css";

type CoverLayout = "tile" | "detail" | "original";

export function EffectCover({ src, name, layout = "tile", zoomable = false }: {
  src?: string;
  name: string;
  layout?: CoverLayout;
  zoomable?: boolean;
}) {
  const { t: uiText } = useI18n();
  const [failed, setFailed] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [proportions, setProportions] = useState<{ src: string; ratio: number }>();
  const className = `effect-cover effect-cover-${layout}`;
  if (!src || failed === src || !(/^https?:\/\//i.test(src) || src.startsWith("data:image/jpeg;base64,"))) {
    return (
      <div className={className}>
        <div className="effect-cover-empty">
          {src ? <ImageOff size={28} /> : <ImagePlus size={28} />}
          <span>{src ? uiText("interface:theRenderImageCannotBeDisplayedForTheTime") : uiText("interface:noRenderingsAddedYet")}</span>
        </div>
      </div>
    );
  }
  const alt = uiText("interface:theScreenshotShowsTheEffectsOfName", { name });
  const ratio = proportions?.src === src ? proportions.ratio : 1;
  const picture = (
    <img
      src={src}
      alt={alt}
      loading={zoomable ? "eager" : "lazy"}
      referrerPolicy="no-referrer"
      onError={() => setFailed(src)}
      onLoad={layout === "original" ? ({ currentTarget: image }) => {
        setProportions({ src, ratio: image.naturalWidth / image.naturalHeight });
      } : undefined}
    />
  );
  return (
    <div className={className} data-wide={ratio >= 1.5 || undefined} data-narrow={ratio < .5 || undefined}>
      {zoomable ? (
        <button type="button" className="effect-cover-zoom" aria-label={uiText("interface:zoomInToViewAlt", { alt })} onClick={() => setExpanded(true)}>
          {picture}
          <span aria-hidden="true"><Maximize2 size={15} /></span>
        </button>
      ) : picture}
      {expanded && <Lightbox src={src} filename={name} alt={alt} referrerPolicy="no-referrer" onClose={() => setExpanded(false)} />}
    </div>
  );
}

export function EffectCoverEditor({ value, onChange, onBusyChange, previewLayout = "detail" }: {
  value: string;
  onChange: (value: string) => void;
  onBusyChange?: (busy: boolean) => void;
  previewLayout?: "original" | "detail";
}) {
  const { t: uiText } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [processing, setProcessing] = useState(false);
  async function select(file?: File) {
    if (!file) return;
    setError("");
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
      setError(uiText("interface:selectJpgPngOrWebpImagesWithin10Mb")); return;
    }
    setProcessing(true); onBusyChange?.(true);
    const url = URL.createObjectURL(file);
    try {
      const image = new Image(); image.src = url; await image.decode();
      const scale = Math.min(1, 1200 / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      let data = canvas.toDataURL("image/jpeg", 0.82);
      if (data.length > 700000) data = canvas.toDataURL("image/jpeg", 0.55);
      if (data.length > 700000) throw new Error(uiText("interface:dueToTheExcessiveDetailsInTheImagePlease"));
      onChange(data);
    } catch (e) { setError(e instanceof Error ? e.message : uiText("interface:imageReadingFailedPleaseSelectAgain")); }
    finally { URL.revokeObjectURL(url); setProcessing(false); onBusyChange?.(false); }
  }
  return <div className="effect-cover-editor">
    <div className="text-sm font-medium">{uiText("interface:effectCover")}</div>
    <p className="text-xs text-muted-foreground">
      {previewLayout === "original" ? uiText("interface:uploadARenderImageOrSampleScreenshotThePreviewWill") : uiText("interface:uploadActualOutputOrSampleScreenshotsToAllowViewers")}
    </p>
    {value && <EffectCover src={value} name={uiText("core:coverPreview")} layout={previewLayout} zoomable={previewLayout === "original"} />}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" size="sm" disabled={processing} onClick={() => input.current?.click()}><Upload size={14} />{processing ? uiText("interface:processingTheImage") : value ? uiText("interface:replaceTheImage") : uiText("interface:uploadTheRenderings")}</Button>
      {value && <Button type="button" variant="ghost" size="sm" disabled={processing} onClick={() => onChange("")}><X size={14} />{uiText("interface:removeCover")}</Button>}
    </div>
    <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { void select(e.target.files?.[0]); e.target.value = ""; }} />
    <Input aria-label={uiText("interface:renderingUrl")} type="url" placeholder={uiText("interface:orPasteTheImageUrlHttpsImageUrl")} disabled={processing} value={value.startsWith("data:") ? "" : value} onChange={(e) => { setError(""); onChange(e.target.value); }} />
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </div>;
}
