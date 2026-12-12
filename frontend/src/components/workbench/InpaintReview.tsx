import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Contrast, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { message as t } from "@/lib/localization";

export type InpaintQuote = {
  title: string;
  size: [number, number];
  target_type: "shot" | "asset" | "creation";
  preview_key: string;
};

type Preview = { image: string; selection: string; review_id: string };
type Seen = { key: string; reviewId: string };

// Keep image bytes out of the conversation stream, transcript and persistent state.
// A separate, authenticated read is shared by chat and the open task inspector.
export function useMaskReview(projectId: string, runId: string, quote?: InpaintQuote) {
  const [seen, setSeen] = useState<Seen>();
  const key = quote?.preview_key;
  const query = useQuery({
    queryKey: ["mask-preview", projectId, runId, key],
    enabled: !!key,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => api.get<Preview>(
      "/projects/" + projectId + "/production/runs/" + runId + "/mask-preview?preview_key=" + encodeURIComponent(key!),
      { signal },
    ),
  });
  const id = seen && key === seen.key && query.isSuccess && !query.isFetching &&
    seen.reviewId === query.data.review_id ? seen.reviewId : undefined;
  return {
    reviewId: id,
    ready: !quote || !!id,
    preview: quote && <InpaintPreview key={key} quote={quote} data={query.data}
      failed={query.isError} loading={query.isFetching} retry={() => void query.refetch()}
      onLoad={reviewId => setSeen(reviewId ? { key: quote.preview_key, reviewId } : undefined)} />,
  };
}

function InpaintPreview({ quote, data, failed, loading, retry, onLoad }: {
  quote: InpaintQuote; data?: Preview; failed: boolean; loading: boolean;
  retry: () => void; onLoad: (reviewId?: string) => void;
}) {
  const [broken, setBroken] = useState(false);
  const [contrast, setContrast] = useState(false);
  const error = failed || broken || (!loading && !data?.image);
  const label = t("workbench:maskPreviewTitle", { title: quote.title });
  return <figure className="conversation-mask">
    <figcaption><strong>{label}</strong><span>{quote.size.join(" × ")}</span></figcaption>
    {loading ? <span role="status">{t("workbench:maskLoading")}</span>
      : error || !data ? <div role="alert">
        <span>{t("workbench:maskUnavailable")}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => {
          setBroken(false);
          setContrast(false);
          retry();
        }}><RotateCcw size={14} />{t("workbench:maskRetry")}</Button>
      </div> : <>
        <img alt={contrast ? t("workbench:maskWhite") : t("workbench:maskAmber")}
          src={contrast ? "data:image/png;base64," + data.selection : "data:image/jpeg;base64," + data.image}
          width={quote.size[0]} height={quote.size[1]}
          onLoad={() => onLoad(data.review_id)} onError={() => { onLoad(); setBroken(true); }} />
        <div>
          <span aria-live="polite">{contrast ? t("workbench:maskWhite") : t("workbench:maskAmber")}</span>
          <Button type="button" size="sm" variant="outline" aria-pressed={contrast}
            onClick={() => setContrast(!contrast)}><Contrast size={14} />{t("workbench:maskContrast")}</Button>
        </div>
      </>}
    <span>{quote.target_type === "creation" ? t("workbench:maskSeparate") : t("workbench:maskCandidate")}</span>
  </figure>;
}
