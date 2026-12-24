import { useState, type ReactNode } from "react";
import * as Switch from "@radix-ui/react-switch";
import { AudioLines, ChevronDown, ChevronLeft, ChevronRight, Film, Image, MessageSquare, Star } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { message } from "@/lib/localization";
import type { ProviderConfig } from "@/lib/api";
import { modelDisplayName, modelFamily, modelFamilyLabel, modelRate } from "@/lib/model-presentation";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { SearchField } from "./ui/search-field";
import type { Audience } from "./ModelAudience";
import "./model-list.css";

export type Mode = "text" | "image" | "video" | "audio";
export type Row = {
  id: string; provider: string; name: string; modality: Mode; source: "model" | "profile" | "account";
  enabled: boolean; available: boolean; is_default: boolean; revision: number;
  audience?: Audience; channel?: string; brand?: string; model?: string; price?: unknown;
  routes?: Row[]; route_count?: number; channel_enabled?: boolean; channel_id?: string;
  channel_revision?: number; route_enabled?: boolean; reason?: string; data?: ProviderConfig;
};
export type Action = "disable" | "enable" | "clear" | "default";
export type Run = (item: Row, action: Action) => void;
const modes = { text: MessageSquare, image: Image, video: Film, audio: AudioLines };
const pageSize = 24;

export function purpose(mode: Mode) {
  return { text: message("models:capability.text"), image: message("models:capability.image"),
    video: message("models:capability.video"), audio: message("models:typeSound") }[mode];
}

function presentation(item: Row): ProviderConfig {
  return item.data ?? {
    id: item.id, display_name: item.name, provider_name: item.provider, kind: item.modality,
    endpoint: null, enabled: item.enabled, capabilities: {},
    config: { model: item.model || item.routes?.[0]?.model, price: item.price, brand: item.brand },
  };
}

export function titleFor(item: Row) {
  return modelDisplayName(presentation(item));
}

function sources(item: Row) {
  return [...new Set([item.channel, ...(item.routes || []).map(route => route.channel)].filter(
    (s): s is string => !!s,
  ))];
}

function status(item: Row) {
  if (!item.enabled) return message(item.source === "account" ? "models:useOff" : "models:catalogOff");
  if (item.channel_enabled === false) return message("models:channelOff");
  if (!item.available) return message("models:catalogIssue");
  return "";
}

export function EnableSwitch({ item, busy, run, name }: { item: Row; busy: boolean; run: Run; name?: string }) {
  const { t } = useI18n();
  const label = t(item.enabled ? "models:turnOffName" : "models:turnOnName", { name: name ?? titleFor(item) });
  return <span className="model-switch model-list-switch">
    <Switch.Root type="button" aria-label={label} title={label} checked={item.enabled} disabled={busy}
      onCheckedChange={enabled => run(item, enabled ? "enable" : "disable")}>
      <Switch.Thumb />
    </Switch.Root>
  </span>;
}

function Line({ item, busy, run, extra, details }: {
  item: Row; busy: boolean; run: Run; extra?: (row: Row) => ReactNode; details: (row: Row) => ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const info = presentation(item), name = modelDisplayName(info), family = modelFamily(info);
  const Icon = modes[item.modality];
  const channels = sources(item);
  const detail = item.routes && item.routes.length > 1
    ? t("models:routeTotal", { total: item.routes.length }) : channels.join(" / ");
  const note = status(item);
  const action = t(item.is_default ? "models:removeDefaultName" : "models:chooseDefaultName", { name });
  const price = modelRate(info);
  return <li className="model-line" data-off={!item.enabled} data-expanded={open}>
    <div className="model-line-head">
      <button className="model-line-name" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="model-line-brand">{["other", "project"].includes(family)
          ? <Icon size={18} /> : <ModelBrandIcon brand={family} size={23} />}</span>
        <span className="model-line-label">
          <strong title={name}>{name}</strong>
          <small title={channels.join(" / ")}>
            {detail || modelFamilyLabel(info)}
            {note && <span className={item.enabled ? "model-line-issue" : ""}>{note}</span>}
          </small>
        </span>
        <ChevronDown size={14} className="model-line-arrow" />
      </button>
      <span className="model-line-type"><Icon size={15} />{purpose(item.modality)}</span>
      {extra && <div className="model-line-access">{extra(item)}</div>}
      {item.source === "account" && price && <small className="model-line-price">{price}</small>}
      <div className="model-line-actions">
        <button type="button" className="model-star" aria-label={action} title={action}
          disabled={busy || (!item.available && !item.is_default)}
          aria-pressed={item.is_default} onClick={() => run(item, item.is_default ? "clear" : "default")}>
          <Star size={16} fill={item.is_default ? "currentColor" : "none"} />
          <span>{item.is_default ? t("models:default") : t("models:chooseDefault")}</span>
        </button>
        <EnableSwitch item={item} busy={busy} run={run} />
      </div>
    </div>
    {open && <div className="model-line-detail">{details(item)}</div>}
  </li>;
}

export function ModelList({ items, busy, run, extra, details, account = false, action, feedback }: {
  items: Row[]; busy: boolean; run: Run; extra?: (row: Row) => ReactNode;
  details: (row: Row) => ReactNode; account?: boolean; action?: ReactNode; feedback?: ReactNode;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState("");
  const [channel, setChannel] = useState("");
  const [filter, setFilter] = useState("on");
  const [page, setPage] = useState(0);
  const channels = [...new Set(items.flatMap(sources))].sort((a, b) => a.localeCompare(b));
  const selectedChannel = channels.includes(channel) ? channel : "";
  const text = query.toLowerCase().trim();
  const matches = items.filter(item => {
    if (mode && item.modality !== mode) return false;
    if (selectedChannel && !sources(item).includes(selectedChannel)) return false;
    if (!text) return true;
    return [titleFor(item), item.name, item.model, ...sources(item), modelFamilyLabel(presentation(item)),
      ...(item.routes ?? []).flatMap(route => [route.model, route.name])].join(" ").toLowerCase().includes(text);
  }).sort((a, b) => Object.keys(modes).indexOf(a.modality) - Object.keys(modes).indexOf(b.modality)
    || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const counts = {
    on: matches.filter(m => m.enabled && m.available),
    defaults: matches.filter(m => m.is_default),
    all: matches,
    off: matches.filter(m => !m.enabled),
    issue: matches.filter(m => m.enabled && !m.available),
  };
  const filters = [
    { key: "on", label: account ? t("models:useOn") : t("models:catalogOn") },
    { key: "all", label: t("models:catalogAll") },
    { key: "defaults", label: t(account ? "models:myDefaults" : "models:default") },
    { key: "off", label: account ? t("models:useOff") : t("models:catalogOff") },
    ...(!account && counts.issue.length ? [{ key: "issue", label: t("models:catalogIssue") }] : []),
  ];
  const active = filters.some(f => f.key === filter) ? filter : "on";
  const rows = counts[active as keyof typeof counts];
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const current = Math.min(page, lastPage);
  return <section className="model-list" data-personal={account} aria-busy={busy}>
    <div className="model-list-filters">
      <SearchField label={t("models:catalogSearch")} placeholder={t("models:catalogSearch")} value={query}
        onValueChange={q => { if (!query.trim() && q.trim()) setFilter("all"); setQuery(q); setPage(0); }} />
      <SelectField label={t("models:allModes")} value={mode}
        options={[{ value: "", label: t("models:allModes") },
          ...Object.keys(modes).map(value => ({ value, label: purpose(value as Mode) }))]}
        onChange={value => { setMode(value); setPage(0); }} />
      {!account && channels.length > 1 && <SelectField label={t("models:allChannels")} value={selectedChannel}
        options={[{ value: "", label: t("models:allChannels") }, ...channels.map(value => ({ value, label: value }))]}
        onChange={value => { setChannel(value); setPage(0); }} />}
      {action}
    </div>
    <div className="model-list-counts">
      {filters.map(f => <button type="button" key={f.key} aria-pressed={active === f.key}
        onClick={() => { setPage(0); setFilter(f.key); }}>
        {f.label}<span>{counts[f.key as keyof typeof counts].length}</span>
      </button>)}
    </div>
    {feedback}
    {rows.length ? <ul>{rows.slice(current * pageSize, (current + 1) * pageSize).map(item =>
      <Line key={item.source + item.id} {...{item, busy, run, extra, details}} />)}</ul>
      : <div className="model-list-empty">
        {t(items.length ? "models:noMatchingModels" : "models:noUsableModels")}
        {!!items.length && <Button variant="ghost" size="sm" onClick={() => {
          setFilter("all"); setChannel(""); setMode(""); setQuery(""); setPage(0);
        }}>{t("models:seeAll")}</Button>}
      </div>}
    {!!lastPage && <div className="model-list-pages">
      <Button variant="ghost" size="icon" aria-label={t("models:previousModels")} disabled={!current}
        onClick={() => setPage(current - 1)}><ChevronLeft size={16}/></Button>
      <span>{current + 1} / {lastPage + 1}</span>
      <Button variant="ghost" size="icon" aria-label={t("models:nextModels")} disabled={current === lastPage}
        onClick={() => setPage(current + 1)}><ChevronRight size={16}/></Button>
    </div>}
  </section>;
}
