import { useI18n } from "@/lib/i18n";

import { Input } from "@/components/ui/input";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import type { SiteBanner, SiteContent } from "./types";

export function BannerEditor({ content, edit, busy, mediaField }: {
  content: SiteContent; edit: (next: SiteContent) => void; busy: boolean;
  mediaField: (id: string | null, change: (id: string | null) => void, label: string) => ReactNode;
}) {
  const { t: uiText } = useI18n();
  const banners = content.banners ?? [];
  function update(id: string, change: Partial<SiteBanner>) {
    edit({ ...content, banners: banners.map(b => b.id === id ? { ...b, ...change } : b) });
  }
  return <section className="website-editor-card">
    <h2>{uiText("website:homeActivitySlider")}</h2>
    <p className="website-editor-hint">{uiText("website:upTo12ImagesAreAllowedItIsRecommended")}</p>
    <label className="website-field"><span><input type="checkbox" checked={content.banner_autoplay ?? true} disabled={busy}
      onChange={e => edit({ ...content, banner_autoplay: e.target.checked })} />{uiText("website:automaticSlidingRoll")}</span></label>
    <label className="website-field">{uiText("website:switchIntervalSeconds")}<Input unstyled type="number" min={3} max={30} value={content.banner_interval ?? 6} disabled={busy}
      onChange={e => edit({ ...content, banner_interval: Math.min(30, Math.max(3, Number(e.target.value) || 6)) })} /></label>
    {banners.map((b, i) => <div key={b.id} className="website-feature-editor">
      <div className="website-order-row"><strong>{uiText("website:slideshowValue", { value: i + 1 })}</strong>
        <label><input type="checkbox" checked={b.enabled} disabled={busy} onChange={e => update(b.id, { enabled: e.target.checked })} />{uiText("website:display")}</label>
        {[-1, 1].map(d => <button key={d} disabled={busy || i + d < 0 || i + d >= banners.length} aria-label={uiText("website:valueBannerValue2", { value: d < 0 ? uiText("website:up") : uiText("website:moveDown"), value2: i + 1 })} onClick={() => {
          const next = [...banners]; [next[i], next[i + d]] = [next[i + d], next[i]]; edit({ ...content, banners: next });
        }}>{d < 0 ? <ArrowUp size={16} /> : <ArrowDown size={16} />}</button>)}
        <button disabled={busy} aria-label={uiText("website:deleteCarouselImageValue", { value: i + 1 })} onClick={() => edit({ ...content, banners: banners.filter(x => x.id !== b.id) })}><Trash2 size={16} /></button>
      </div>
      <label className="website-field">{uiText("common:title")}<input maxLength={100} value={b.title} disabled={busy} onChange={e => update(b.id, { title: e.target.value })} /></label>
      <label className="website-field">{uiText("common:description")}<input maxLength={200} value={b.description} disabled={busy} onChange={e => update(b.id, { description: e.target.value })} /></label>
      <label className="website-field">{uiText("website:jumpLink")}<input maxLength={1000} placeholder={uiText("website:blogOrHttps")} value={b.href} disabled={busy} onChange={e => update(b.id, { href: e.target.value })} /></label>
      {mediaField(b.media_id, id => update(b.id, { media_id: id }), uiText("website:slideshowImageVideoValue", { value: i + 1 }))}
    </div>)}
    {!banners.length && <p className="website-editor-hint">{uiText("website:ifThereAreNoSlidesThisAreaWillBe")}</p>}
    <button className="website-order-row" disabled={busy || banners.length >= 12} onClick={() => edit({ ...content, banners: [...banners, {
      id: crypto.randomUUID(), title: uiText("website:theNewCreativeInitiative"), description: "", media_id: null, href: "", enabled: true,
    }] })}><Plus size={17} />{uiText("website:addCarouselImagesLength12", { length: banners.length })}</button>
  </section>;
}
