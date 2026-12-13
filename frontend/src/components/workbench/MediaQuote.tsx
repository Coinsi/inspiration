import { Coins } from "lucide-react";
import { z } from "zod";
import type { ProviderConfig } from "@/lib/api";
import { message as t } from "@/lib/localization";
import { modelDisplayName } from "@/lib/model-presentation";

const money = z.string().max(48).regex(/^\d+(?:\.\d+)?$/);
const positive = z.int().positive();
const quote = z.object({
  submitted: z.literal(false), requires_execution_authorization: z.literal(true),
  points: money, count: positive.max(512), requests: positive.max(64),
  items: z.array(z.object({
    index: positive, provider: z.string().min(1), points: money, count: positive.max(512),
    request_type: z.enum(["image", "audio", "video"]), requests: positive.max(64),
    duration_sec: positive.optional(), reference_count: z.int().nonnegative(), label: z.string().max(96).optional(),
  })).min(1).max(64),
}).refine(data => {
  // Check the exact decimal total. Do not round credits for display.
  const precision = Math.max(...[data, ...data.items].map(item => item.points.split(".")[1]?.length || 0));
  const units = (value: string) => {
    const [whole, decimal = ""] = value.split(".");
    return BigInt(whole + decimal.padEnd(precision, "0"));
  };
  return data.items.every((item, i) => item.index === i + 1 &&
    item.count % item.requests === 0 && item.count / item.requests <= 8) &&
    data.items.reduce((n, item) => n + item.count, 0) === data.count &&
    data.items.reduce((n, item) => n + item.requests, 0) === data.requests &&
    data.items.reduce((n, item) => n + units(item.points), 0n) === units(data.points);
});

export function MediaQuote({ value, providers }: { value: unknown; providers?: ProviderConfig[] }) {
  const parsed = quote.safeParse(value);
  if (!parsed.success) return <p role="alert">{t("workbench:quoteIncomplete")}</p>;
  const data = parsed.data;
  const models = new Map(providers?.map(p => [p.provider_name, modelDisplayName(p)]));
  return <section className="conversation-decision media-quote" aria-label={t("workbench:quoteTitle")}>
    <h4><Coins size={17} />{t("workbench:quoteTitle")}
      <small>{t("workbench:quoteRequests", { n: data.requests })}</small>
    </h4>
    <ol tabIndex={data.items.length > 4 ? 0 : undefined}>
      {data.items.map(item => <li key={item.index}>
        <span>
          {item.label && <bdi className="media-quote-label">{item.label}</bdi>}
          <bdi>{models.get(item.provider) || item.provider}</bdi>
          {" · "}{t("workbench:quoteType." + item.request_type)} × {item.count}
          {item.request_type === "video" && <small>{item.duration_sec
            ? t("workbench:valueS", { value: item.duration_sec }) : t("workbench:planDefaultDuration")}</small>}
          {item.count > 1 && <small>{t("workbench:quoteRequests", { n: item.requests })}</small>}
          {!!item.reference_count && <small>{t("workbench:quoteSources", { n: item.reference_count })}</small>}
        </span>
        <span>{t("workbench:estimatedPointsPoints", { points: item.points })}</span>
      </li>)}
    </ol>
    <strong>{t("workbench:quoteTotal", { points: data.points })}</strong>
    <small>{t("workbench:quoteReadOnly")}</small>
  </section>;
}
