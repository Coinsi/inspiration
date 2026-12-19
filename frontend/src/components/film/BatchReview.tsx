import { ArrowLeft, ArrowRight, Check, Clapperboard, RefreshCw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { blobUrl } from "@/lib/api";
import { MediaImage } from "@/components/MediaImage";
import { Button } from "@/components/ui/button";
import "./batch.css";

interface Reference { blob_hash: string; role: string; names: string[] }
const reasons = {
  missing: "cinema:omittedMissing",
  unsupported: "cinema:omittedUnsupported",
  exclusive: "cinema:omittedExclusive",
  limit: "cinema:omittedLimit",
};
interface QuoteRow {
  shot_id: string;
  ordinal: number;
  title: string;
  error?: string;
  estimated_points: string;
  reserved_points: string;
  reused: boolean;
  status?: string;
  references: Reference[];
  skipped: { name: string; reason: keyof typeof reasons }[];
  prompt: string;
}
export interface Quote {
  quote_key: string | null;
  items: QuoteRow[];
  estimated_points: string | null;
  reserved_points: string | null;
}

export function BatchReview({ project, quote, video, status, back, approve, busy, retry, error }: {
  project: string; quote: Quote; video: boolean; status: Record<string, string>;
  back: () => void; approve: (key: string) => void; busy: boolean; retry: () => void; error?: string;
}) {
  const { t } = useI18n();
  const credits = (value: string | null) => t("cinema:quoteCredits", { value });
  const count = quote.items.length;
  const used = quote.items.filter(i => i.reused).length;
  const fresh = count - used;
  const key = quote.quote_key;
  return <div className="batch-review">
    {key ? <>
      <header>
        <div><small>{t("cinema:batchTotal")}</small><strong>{credits(quote.estimated_points)}</strong></div>
        <div><small>{t("cinema:hold")}</small><strong>{credits(quote.reserved_points)}</strong></div>
      </header>
      <p>{t("cinema:overview", { count, fresh, used })}</p>
      {fresh > 0 && <small>{Number(quote.reserved_points) > 0 ? t("cinema:holdNote") : t("cinema:externalCost")}</small>}
      {used > 0 && <small>{t("cinema:reuseHelp")}</small>}
    </> : <p className="batch-blocked" role="alert">{t("cinema:missingQuote")}</p>}
    <ol>
      {quote.items.map(row => <li key={row.shot_id}>
        <div className="batch-heading">
          <span>{String(row.ordinal).padStart(2, "0")}</span><strong>{row.title}</strong>
          {!row.error && <b>{row.reused ? t("cinema:existing") + " · " + (status[row.status || ""] || "") :
            credits(row.estimated_points)}</b>}
        </div>
        {row.error ? <p className="batch-blocked">{row.error}</p> : <>
          {!!row.references.length ? <div className="batch-images" role="group" aria-label={t("cinema:requestReferences")}>
            {row.references.map((ref, i) => <figure key={i}>
              <MediaImage src={blobUrl(project, ref.blob_hash, "thumbnail")} alt={ref.names.join(" / ")} deferUntilVisible />
              <figcaption>{ref.role === "first_frame" ? t("cinema:firstFrame") :
                ref.role === "last_frame" ? t("cinema:lastFrame") : t("cinema:ref")}
                {ref.names.length > 0 && " · " + ref.names.join(" / ")}
              </figcaption>
            </figure>)}
          </div> : <small><Clapperboard size={14} />{t("cinema:promptOnly")}</small>}
          {video && !row.references.some(r => r.role === "first_frame") && <small>{t("cinema:bareFrame")}</small>}
          {!!row.skipped.length && <div className="batch-omitted">
            <strong>{t("cinema:omitted")}</strong>
            {row.skipped.map((item, i) => <small key={i}>{item.name} · {t(reasons[item.reason])}</small>)}
          </div>}
          <details>
            <summary>{t("cinema:promptDetails")}</summary>
            <p>{row.prompt}</p>
          </details>
        </>}
      </li>)}
    </ol>
    <footer>
      {error && <p role="alert" className="batch-blocked">{error}</p>}
      <div>
        <Button type="button" variant="ghost" disabled={busy} onClick={back}>
          <ArrowLeft size={14}/>{t("cinema:changeSelection")}
        </Button>
        {(!key || error) && <Button variant="outline" disabled={busy} onClick={retry}>
          <RefreshCw size={14} />{t("cinema:newQuote")}
        </Button>}
        {key && <Button type="button" onClick={() => approve(key)} disabled={busy}>
          {busy ? t("production:submitting") : fresh ? t("cinema:confirmBatch", { count: fresh }) : t("cinema:linkBatch")}
          {fresh ? <ArrowRight size={15}/> : <Check size={15}/>}
        </Button>}
      </div>
    </footer>
  </div>;
}
