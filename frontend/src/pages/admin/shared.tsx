import { useI18n } from "@/lib/i18n";
import { message as uiText, formatLocale } from "@/lib/localization";
import { useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { SearchField } from "@/components/ui/search-field";
import { Button } from "@/components/ui/button";

export const kinds: Record<string, string> = {
  get generation() { return uiText("administration:mediaGenerationRendering"); },
  get production() { return uiText("administration:agentProduction"); },
  get upload() { return uiText("administration:upload"); },
  get attachment() { return uiText("administration:chatAttachment"); },
  get index() { return uiText("administration:materialIndex"); },
  get processing() { return uiText("administration:mediaProcessing"); },
  get transcription() { return uiText("administration:audioAndVideoTranscription"); },
  get archive() { return uiText("administration:projectImportExport"); },
};
export const roles: Record<string, string> = {
  get user() { return uiText("administration:standardUsers"); },
  get admin() { return uiText("administration:platformAdministrator"); },
  get support() { return uiText("administration:ops.support"); },
  get finance() { return uiText("administration:ops.finance"); },
  get editor() { return uiText("administration:ops.editor"); },
  get super() { return uiText("administration:superAdministrator"); },
};
export const date = (v?: string | null) =>
  v ? new Date(v).toLocaleString(formatLocale(), { hour12: false }) : uiText("administration:noRecordsYet");
export const bytes = (n: number) =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(1)} GB`
    : n >= 1024 ** 2
      ? `${(n / 1024 ** 2).toFixed(1)} MB`
      : `${(n / 1024).toFixed(1)} KB`;
export const amount = (v: number | string) =>
  Number(v).toLocaleString(formatLocale(), { maximumFractionDigits: 2 });
export const short = (s?: string | null) => (s ? s.slice(0, 8) : uiText("administration:notRecorded"));
export function Heading({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  useI18n();
  return (
    <header className="admin-heading">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {children}
    </header>
  );
}
export function Notice({ children }: { children: ReactNode }) {
  useI18n();
  return <p className="admin-note">{children}</p>;
}
export function ErrorNotice({
  error,
  retry,
}: {
  error: unknown;
  retry?: () => void;
}) {
  const { t: uiText } = useI18n();
  return (
    <div role="alert" className="admin-error">
      <span>{error instanceof Error ? error.message : uiText("administration:loadingFailedPleaseTryAgain")}</span>
      {retry && (
        <Button type="button" variant="outline" onClick={retry}>
          <RefreshCw size={15} />{uiText("common:retry")}</Button>
      )}
    </div>
  );
}
export function Loading() {
  const { t: uiText } = useI18n();
  return (
    <div className="admin-skeleton" role="status" aria-label={uiText("administration:loadingManagementInformation")}>
      <i />
      <i />
      <i />
    </div>
  );
}
export function Empty({
  children = uiText("administration:noRecordsMatchingTheCriteriaFound"),
  resetTo,
}: {
  children?: ReactNode;
  resetTo?: string;
}) {
  const { t: uiText } = useI18n();
  return (
    <div className="admin-empty">
      {children}
      {resetTo && <Link className="admin-empty-reset" to={resetTo}>{uiText("shots.clearFilter")}</Link>}
    </div>
  );
}
export function Badge({ value }: { value: string }) {
  const { t: uiText } = useI18n();
  const labels: Record<string, string> = {
    active: uiText("administration:normal"),
    disabled: uiText("administration:disabledShared"),
    pending: uiText("administration:queued"),
    queued: uiText("administration:inQueue"),
    running: uiText("administration:inProgress"),
    submitted: uiText("administration:submitted"),
    processing: uiText("administration:processing2"),
    uploading: uiText("administration:uploading"),
    probing: uiText("administration:parsing"),
    waiting: uiText("administration:waitingForService"),
    failed: uiText("administration:failed"),
    needs_attention: uiText("administration:needsAttention"),
    needs_review: uiText("administration:awaitingConfirmation"),
    needs_plan_approval: uiText("administration:waitForThePlanToBeConfirmed"),
    succeeded: uiText("common:done"),
    completed: uiText("common:done"),
    ready: uiText("administration:ready"),
    canceled: uiText("administration:cancelled"),
    cancelled: uiText("administration:cancelled"),
    paused: uiText("administration:paused"),
    ok: uiText("administration:normal"),
    unavailable: uiText("administration:notAvailable"),
    not_configured: uiText("administration:unconfigured"),
    uncertain: uiText("administration:unclearAcceptanceStatus"),
    submission_unknown: uiText("administration:unclearAcceptanceStatus"),
    waiting_review: uiText("administration:awaitingConfirmation"),
    waiting_input: uiText("administration:waitingInput"),
    waiting_job: uiText("administration:waitingGeneration"),
    waiting_children: uiText("administration:waitingSteps"),
    waiting_candidate: uiText("administration:waitingCandidate"),
    waiting_transcription: uiText("administration:audioAndVideoTranscription"),
    waiting_import: uiText("administration:waitingImport"),
    blocked: uiText("administration:blockedStep"),
    superseded: uiText("administration:superseded"),
    validating_job: uiText("administration:ops.validating"),
    validating_finish: uiText("administration:ops.validating"),
    interrupted: uiText("administration:ops.interrupted"),
    started: uiText("administration:ops.initiated"),
    passed: uiText("administration:ops.passed"),
    waiting_plan: uiText("administration:ops.waitPlan"),
  };
  const tone = ["failed", "unavailable"].includes(value)
    ? "danger"
    : ["needs_attention", "needs_review", "needs_plan_approval", "uncertain", "submission_unknown"].includes(value)
      ? "warn"
      : ["ok", "ready", "succeeded", "completed", "active"].includes(value)
        ? "good"
        : "neutral";
  return (
    <span data-status={value} className={`admin-badge ${tone}`}>{labels[value] || value}</span>
  );
}
export function SearchBox({
  initial,
  placeholder,
  onSearch,
}: {
  initial: string;
  placeholder: string;
  onSearch: (v: string) => void;
}) {
  const { t: uiText } = useI18n();
  const [text, setText] = useState(initial);
  useEffect(() => setText(initial), [initial]);
  return (
    <form
      className="admin-search"
      onSubmit={(e) => {
        e.preventDefault();
        onSearch(text.trim());
      }}
    >
      <SearchField
        label={placeholder}
        value={text}
        onValueChange={setText}
        onClear={() => { if (initial) onSearch(""); }}
        placeholder={placeholder}
      />
      <Button variant="outline" type="submit">{uiText("common:search")}</Button>
    </form>
  );
}
export function useFilters() {
  useI18n();
  const [params, setParams] = useSearchParams();
  const parsed = Number(params.get("offset") || 0);
  const offset = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    // Opening a record leaves the list and its current page in place.
    if (!["offset", "user", "detail"].includes(key)) next.delete("offset");
    setParams(next);
  };
  return { params, set, setParams, offset };
}
export function Pager({
  total,
  offset,
  onPage,
}: {
  total: number;
  offset: number;
  onPage: (n: number) => void;
}) {
  const { t: uiText } = useI18n();
  return (
    <footer className="admin-pager">
      <span>{uiText("administration:total", { total })}{offset < total && ` · ${offset + 1}–${Math.min(offset + 25, total)}`}
      </span>
      <div>
        <Button
          variant="outline"
          disabled={offset === 0}
          onClick={() => onPage(Math.max(0, Math.min(offset - 25, Math.floor((total - 1) / 25) * 25)))}
        >{uiText("common:previous")}</Button>
        <Button
          variant="outline"
          disabled={offset + 25 >= total}
          onClick={() => onPage(offset + 25)}
        >{uiText("common:next")}</Button>
      </div>
    </footer>
  );
}
export function Stats({
  items,
}: {
  items: { label: string; value: ReactNode; note?: string }[];
}) {
  useI18n();
  return (
    <div className="admin-stats">
      {items.map((i) => (
        <div key={i.label}>
          <span>{i.label}</span>
          <strong>{i.value}</strong>
          {i.note && <small>{i.note}</small>}
        </div>
      ))}
    </div>
  );
}
