import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { ArrowUpRight, BookOpenCheck, CircleGauge, Globe2, ListChecks, Plus, Search, Sparkles, X } from "lucide-react";
import { message, formatLocale } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { SelectField } from "@/components/ui/select-field";
import type { ChatRun } from "./ConversationRun";
import "./continuity.css";

export type Followup = "interact"|"ask"|"guidance"|"append"|"respond";
const copy = (id:string, values?:Record<string,unknown>) => message("workbench:continuity." + id,values);
export const hint = (action:Followup) => copy(({interact:"interactHint",ask:"askHint",guidance:"adjustHint",append:"appendHint",respond:"replyHint"})[action]);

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
