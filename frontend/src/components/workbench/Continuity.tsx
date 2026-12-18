import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { ArrowUpRight, BookOpenCheck, CircleGauge, Globe2, ListChecks, Plus, Search, Shield, ShieldAlert, ShieldCheck, Sparkles, X } from "lucide-react";
import { message, formatLocale } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { Input } from "@/components/ui/input";
import type { ChatRun, GenerationConsent } from "./ConversationRun";
import "./continuity.css";

export type Followup = "interact"|"ask"|"guidance"|"append"|"respond";
const copy = (id:string, values?:Record<string,unknown>) => message("workbench:continuity." + id,values);
export const hint = (action:Followup) => copy(({interact:"interactHint",ask:"askHint",guidance:"adjustHint",append:"appendHint",respond:"replyHint"})[action]);
export const allowance = (consent:GenerationConsent) => copy("summary",{name:copy(consent.mode),budget:consent.budget_points,count:consent.max_outputs});
type Mode = GenerationConsent["mode"] | "manual";
const media = ["image", "video", "audio"] as const;
export function validConsent(value:GenerationConsent|null): value is GenerationConsent {
  return !!value && ["smart","continuous"].includes(value.mode) && Array.isArray(value.media)
    && !!value.media.length && value.media.every(m=>media.includes(m))
    && Number.isInteger(value.budget_points) && value.budget_points>0 && value.budget_points<=1000000
    && Number.isInteger(value.max_outputs) && value.max_outputs>0 && value.max_outputs<=256;
}
export function ConsentSettings({ value, saved, onChange, close }: {
  value:GenerationConsent|null; saved:boolean; onChange:(value:GenerationConsent|null,keep:boolean)=>void;close:()=>void;
}) {
  useI18n();
  const [mode,setMode]=useState<Mode>(value?.mode || "manual");
  const [allowed,setAllowed]=useState<GenerationConsent["media"]>(value?.media || ["image"]);
  const [budget,setBudget]=useState(value ? String(value.budget_points) : "");
  const [limit,setLimit]=useState(String(value?.max_outputs ?? 4));
  const [keep,setKeep]=useState(saved);
  const candidate:GenerationConsent|null=mode==="manual"?null:{mode,media:allowed,budget_points:Number(budget),max_outputs:Number(limit)};
  return <Modal open title={copy("settings")} onClose={close} width={500}>
    <div className="continuity-settings">
      {(["manual","smart","continuous"] as const).map(m=><label key={m} data-selected={m===mode}>
        <input type="radio" checked={mode===m} onChange={()=>setMode(m)} name="generation-consent"/>
        <span><b>{copy(m)}</b><small>{copy(m+"Hint")}</small></span>
      </label>)}
      {mode!=="manual" && <>
        <div className="flex gap-5 flex-wrap">
          {media.map(m=><label key={m} className="library-toggle">
            <input type="checkbox" checked={allowed.includes(m)}
              onChange={e=>setAllowed(e.target.checked?[...allowed,m]:allowed.filter(x=>x!==m))}/>{copy(m)}</label>)}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>{copy("budget")}<Input type="number" min={1} max={1000000} step={1} inputMode="numeric" value={budget} onChange={e=>setBudget(e.target.value)}/></label>
          <label>{copy("count")}<Input type="number" min={1} max={256} step={1} inputMode="numeric" value={limit} onChange={e=>setLimit(e.target.value)}/></label>
        </div>
        <small>{copy("limitsHint")}</small>
        <label className="library-toggle"><input type="checkbox" checked={keep} onChange={e=>setKeep(e.target.checked)}/>{copy("remember")}</label>
        {budget && !validConsent(candidate) && <p role="alert" className="text-danger">{copy("invalid")}</p>}
      </>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={close}>{message("workbench:creative.cancel")}</Button>
        <Button disabled={!!candidate && !validConsent(candidate)}
          onClick={()=>{onChange(candidate,keep && !!candidate);close();}}>{copy("apply")}</Button>
      </div>
    </div>
  </Modal>;
}

export function ApprovalTrigger({ run, consent, disabled, open, onClick }: {
  run: ChatRun | null; consent: GenerationConsent | null; disabled: boolean; open: boolean; onClick: () => void;
}) {
  const { t } = useI18n();
  const current = run ? run.automation_revoked ? null : run.automation : consent;
  const name = t("workbench:assistant.approvals");
  const label = current ? t("workbench:assistant.grant", {
    name: copy(current.mode), types: current.media.map(item => copy(item)).join(" / "), budget: current.budget_points,
  }) : copy("manual");
  const Icon = current?.mode === "continuous" ? ShieldAlert : current ? ShieldCheck : Shield;
  return <button type="button" className="conversation-tool approval-trigger" data-mode={current?.mode || "manual"}
    aria-label={name + " · " + label} title={name + " · " + label}
    aria-haspopup="dialog" aria-expanded={open} disabled={disabled} onClick={onClick}>
    <Icon size={18} aria-hidden="true"/>
    {current && <span>{copy("shortLimit", {n: current.budget_points})}</span>}
  </button>;
}

export function ActiveApproval({ run, disabled, close, revoke }: {
  run: ChatRun; disabled: boolean; close: () => void; revoke: () => void;
}) {
  const { t } = useI18n();
  const current = !run.automation_revoked && run.automation;
  return <Modal open width={444} onClose={close} title={t("workbench:assistant.permissionStatus")}>
    <div className="continuity-settings">
      <strong>{current ? allowance(current) : copy("manual")}</strong>
      {current && <>
        <div className="approval-scope">
          <span>{current.media.map(item => copy(item)).join(" · ")}</span>
          <span>{t("workbench:assistant.used", { n: current.used ?? 0, max: current.max_outputs })}</span>
        </div>
        <small>{copy("revokeHint")}</small>
      </>}
      {run.limits && <small>{t("workbench:settingsUsed", { n: run.limits.actions, max: run.limits.max_total_actions })}</small>}
      <div className="flex items-center gap-2 justify-end">
        {current && <Button variant="outline" disabled={disabled} onClick={revoke}>{copy("revoke")}</Button>}
        <Button onClick={close}>{t("workbench:settingsBack")}</Button>
      </div>
    </div>
  </Modal>;
}

export function LiveProgress({ run, path, close }: { run: ChatRun; path: string; close: () => void }) {
  const { lang, t } = useI18n();
  const active = ["running", "queued"].includes(run.status);
  // Only an open disclosure reads the ledger. Token updates never change the key.
  const info = useQuery({
    queryKey: ["run-progress", path, run.run_id, run.status, lang],
    queryFn: ({signal}) => api.get<{ text: string; status: string }>(
      path + "/runs/" + run.run_id + "/progress", {signal}),
    refetchInterval: active ? 15000 : false, gcTime: 0, retry: 1,
  });
  return <div className="continuity-progress" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); close(); }
  }}>
    <div role="status">
      {info.isError ? <><span>{t("workbench:productionProgressReadingFailed")}</span>{" "}
        <button type="button" className="underline" onClick={() => void info.refetch()}>{t("common:retry")}</button></>
        : info.data?.text.replace(/\n\n/g, "\n") || t("workbench:readingProductionProgress")}
    </div>
    <button type="button" aria-label={t("workbench:closePrompt")} onClick={close}><X size={15}/></button>
  </div>;
}

export function RunBar({ run, disabled, action, setAction, progress, expanded, asking }: {
  expanded: boolean; run: ChatRun | null; disabled: boolean; action: Followup;
  setAction: (mode: Followup) => void; progress: () => void; asking: boolean;
}) {
  const options:Followup[] = ["interact","ask","guidance","append"];
  if (run?.questions?.length === 1) options.push("respond");
  if (!run) return null;
  return <div className="continuity-bar">
    {run && <>
      <button type="button" onClick={progress} aria-expanded={expanded} disabled={disabled} title={copy("progress")} aria-label={copy("progress")}>
        <CircleGauge size={15}/>{copy("shortProgress")}</button>
      {!run.direct_request && <SelectField label={copy("steering")} disabled={disabled} value={action}
        onChange={v=>setAction(v as Followup)} options={options.map(value=>({value,label:copy(value)}))}/>}
      {asking && <small role="status">{copy("busy")}</small>}
    </>}
  </div>;
}

export function RunEvidence({run}:{run:ChatRun}) {
  const sources=run.web_sources||[], goals=run.goals||[], pending=run.queued_goals||[], matches=run.matched_skills||[];
  if (!sources.length && !matches.length && !pending.length && goals.length<2) return null;
  return <div className="continuity-proof">
    {goals.length>1 && <details>
      <summary><ListChecks size={14}/>{copy("goals")} · {goals.length}</summary>
      <ol>{goals.map((g,i)=><li key={i} className={g.deferred?"opacity-70":undefined}>
        {g.outcome} {g.deferred && <small>{copy("deferred")}</small>}</li>)}</ol>
    </details>}
    {!!pending.length && <details><summary><Plus size={14}/>{copy("queue",{count:pending.length})}</summary>
      <ol>{pending.map((task,i)=><li key={i}>{task}</li>)}</ol></details>}
    {!!matches.length && <details><summary><Sparkles size={14}/>{copy("matched")} · {matches.length}</summary>
      <ul>{matches.map((s,i)=><li key={i}>{s.name} · v{s.revision}</li>)}</ul></details>}
    {!!sources.length && <details>
      <summary><Globe2 size={14}/>{copy("source",{count:sources.length})}</summary>
      <div className="continuity-links">
        {sources.map((s,index)=>{
          let host:string;
          try {const u=new URL(s.url); if(u.protocol!=="https:")return null; host=u.hostname;} catch {return null;}
          const at=s.retrieved_at && new Date(s.retrieved_at);
          const published=s.published && /^\d{4}-\d\d-\d\dT/.test(s.published) && new Date(s.published);
          return <div className="continuity-source" key={s.url}>
          <a href={s.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
            {s.read?<BookOpenCheck size={16}/>:<Search size={16}/>}
            <span><b>{index+1}. {s.title || host}</b>
              <small>{host} · {copy(s.read?"read":s.image_url?"visual":"snippet")}
                {s.published && " · "+(published && Number.isFinite(published.valueOf())
                  ? published.toLocaleDateString(formatLocale()) : s.published)}
                {at && Number.isFinite(at.valueOf()) && " · "+copy("time",{time:at.toLocaleString(formatLocale())})}</small></span>
            <ArrowUpRight size={14}/>
          </a>
          {s.image_url?.startsWith("https://") &&
            <a className="continuity-original" href={s.image_url} target="_blank"
              rel="noopener noreferrer" referrerPolicy="no-referrer">{copy("imageLink")}<ArrowUpRight size={13}/></a>}
          </div>;
        })}
      </div>
    </details>}
  </div>;
}
