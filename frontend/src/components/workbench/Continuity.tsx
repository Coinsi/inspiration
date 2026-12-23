import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { driveNames, type CloudDocument } from "../CloudDrives";
import { ArrowUp, ArrowUpRight, BookOpenCheck, CheckCircle2, CircleAlert, CircleGauge, Globe2, ListChecks, Plus, Search, Sparkles, X } from "lucide-react";
import { message, formatLocale } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { SelectField } from "@/components/ui/select-field";
import { snapshot, type ChatRun, type ChatStep } from "./ConversationRun";
import type { MediaProgress } from "./ConversationGenerationProgress";
import type { MediaOutput } from "./ConversationMedia";
import { productionBriefStatus } from "./ProductionTask";
import { inputCounts, inputSummary } from "./input-summary";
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

type Producer = {
  id: string;
  context: { production?: ChatRun; media_progress?: MediaProgress | null; outputs?: MediaOutput[] };
  progress: ChatStep[];
};

/** The answer to a side question is a snapshot. The original run, including
 * its persisted media receipts, is the source of truth for the live label. */
function taskLabel(source: Producer) {
  const { production: run, media_progress: media, outputs = [] } = source.context;
  if (!run) return "";
  const active = run.status === "running" || run.status === "queued";
  if (active && media && ["queued", "generating", "materializing"].includes(media.phase))
    return media.title;
  if (run.status === "needs_plan_approval") {
    return copy(run.plan_estimate?.status === "estimated" && run.plan_estimate.input_review
      ? "reviewImages" : "plan");
  }
  if (run.status === "needs_attention" && run.questions?.some(q=>q.connection)) return message("account:drive.waiting");
  if (run.status === "needs_attention" && run.questions?.length) return message("workbench:awaitingYourReply");
  const projection = snapshot(run, source.progress, undefined, outputs);
  const brief = projection && productionBriefStatus(projection);
  const ready = outputs.length === 1
    ? copy("generated", { kind: copy(outputs[0].type) })
    : message("workbench:thereAreCompletedOutputsResultsAvailableForViewing", {completed_outputs: outputs.length});
  if (run.status === "succeeded") return outputs.length ? ready : message("workbench:completed");
  if (run.status === "canceled") return message("workbench:stopped");
  if (run.status === "failed" && outputs.length) {
    if (brief?.retained) return brief.label;
    const validation = source.progress.some(step =>
      step.status === "failed" && step.error?.code === "TECHNICAL_VALIDATION_FAILED");
    return ready + " · " + (validation ? copy("checkFailed") : message("workbench:taskIssue.failure"));
  }
  if (brief && source.progress.length) return brief.label;
  return message("workbench:" + ({failed:"taskIssue.failure", paused:"paused", queued:"submittedWaitingToStart",
    needs_attention:"awaitingConfirmation"}[run.status] || "inProgress"));
}

function videoInputs(source: Producer) {
  const {production: run, media_progress: media, outputs = []} = source.context;
  if (run?.status === "needs_plan_approval") {
    const estimate = run.plan_estimate;
    if (estimate?.status === "estimated" && estimate.items.length === 1 &&
        run.plan?.tasks?.find(task => task.key === estimate.items[0].key)?.arguments?.request_type === "video")
      return inputSummary(inputCounts(estimate.items[0].media_inputs));
    return "";
  }
  if (media?.kind === "video" && !media.batch && media.input_counts) return inputSummary(media.input_counts);
  return outputs.length === 1 && outputs[0].type === "video" ? inputSummary(outputs[0].input_counts) : "";
}

export function FollowupStatus({ source, locate, inspect, readOnly, forward, disabled }: {
  source: Producer; locate: () => void; inspect: () => void;
  readOnly?: boolean; forward?: () => void; disabled?: boolean;
}) {
  const { t } = useI18n();
  const { production: run, outputs = [] } = source.context;
  if (!run || run.status === "superseded") return null;
  const Icon = run.status === "failed" ? CircleAlert : run.status === "succeeded" ? CheckCircle2 : CircleGauge;
  const target = run.status === "needs_plan_approval" ? "locatePlan"
    : run.status === "needs_attention" && run.questions?.length ? "locateQuestion"
    : outputs.length === 1 && outputs[0].type === "video" ? "locateVideo"
    : outputs.length ? "locateResult" : "locate";
  const inputs = videoInputs(source);
  return <>
    {readOnly && <div className="continuity-answer">
      {copy("answerOnly")}
      {forward && <button type="button" disabled={disabled} onClick={forward}>
        {copy("forward")}<ArrowUpRight size={14} aria-hidden/>
      </button>}
    </div>}
    <div className="continuity-result" data-status={run.status}>
    <Icon aria-hidden size={16}/>
    <div role="status" aria-atomic="true"><span>{t("workbench:continuity.current")}</span>{taskLabel(source)}
      {inputs && <small> · {inputs}</small>}
    </div>
    {!!outputs.length && ["failed", "succeeded", "canceled"].includes(run.status) &&
      <button type="button" className="continuity-inspect" onClick={inspect}
        aria-label={t("workbench:generateDetails")} title={t("workbench:generateDetails")}>
        <CircleGauge size={16} aria-hidden/>
      </button>}
    <button type="button" onClick={locate}>{copy(target)}<ArrowUp size={14} aria-hidden/></button>
  </div></>;
}

export function RunBar({ run, source, disabled, action, setAction, progress, expanded, asking }: {
  source?: Producer;
  expanded: boolean; run: ChatRun | null; disabled: boolean; action: Followup;
  setAction: (mode: Followup) => void; progress: () => void; asking: boolean;
}) {
  if (!run) return null;
  const options:Followup[] = run.direct_request ? ["interact","ask"] : ["interact","ask","guidance","append"];
  const canReply = run.questions?.length === 1 && !run.questions[0].requires_confirmation && !run.questions[0].connection;
  if (canReply) options.push("respond");
  return <div className="continuity-bar">
    {run && <>
      <button type="button" onClick={progress} aria-expanded={expanded} disabled={disabled} title={copy("progress")} aria-label={copy("progress")}>
        <CircleGauge size={15}/>{source ? taskLabel(source) : copy("shortProgress")}</button>
      {(!run.direct_request || canReply) && <SelectField label={copy("steering")} disabled={disabled} value={action}
        onChange={v=>setAction(v as Followup)} options={options.map(value=>({value,label:copy(value)}))}/>}
      {asking && <small role="status">{copy("busy")}</small>}
    </>}
  </div>;
}

export function RunEvidence({run, cite}:{run:ChatRun; cite?:(document:CloudDocument)=>void}) {
  const sources=[...(run.web_sources||[])].sort((a,b) =>
    Number(!!b.cited)-Number(!!a.cited) || Number(!!b.read)-Number(!!a.read));
  const goals=run.goals||[], pending=run.queued_goals||[], matches=run.matched_skills||[];
  const documents = run.document_reads ?? [];
  const files = run.connected_sources || [];
  const media = files.filter(file=>file.kind!=="text");
  const cited = sources.filter(s => s.cited).length;
  const searching = run.web_progress && ["running", "queued"].includes(run.status)
    ? (["web", "image", "video"] as const).flatMap(kind => {
      const item = run.web_progress?.[kind];
      if (!item) return [];
      const { target, found } = item;
      return [copy("search." + kind, { count: Math.min(found, target), target })];
    }).join(" · ") : "";
  if (!searching && !media.length && !documents.length && !sources.length && !matches.length && !pending.length && goals.length<2) return null;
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
    {!!documents.length && <details>
      <summary><BookOpenCheck size={14}/>{copy("documents", {count:documents.length})}</summary>
      <ul>{documents.map(doc => {
        const source = files.find(file=>file.id===doc.id);
        const modified = source?.modified_at && new Date(source.modified_at);
        return <li key={doc.id}>
          {source && message(driveNames[source.provider])+" · "}{doc.name} · {doc.read_chars
            ? copy("readChars", {
                read:doc.read_chars.toLocaleString(formatLocale()),
                length:doc.length.toLocaleString(formatLocale()),
              })
            : copy("unread")}
          {modified && Number.isFinite(modified.valueOf()) && <> · {modified.toLocaleString(formatLocale(),{
            dateStyle:"medium",timeStyle:"short",
          })}</>}
          {source && cite && <button type="button" className="drive-cite"
            aria-label={message("workbench:search.use",{title:doc.name})}
            onClick={()=>cite({id:doc.id,name:doc.name,provider:source.provider,length:doc.length})}>
            <Plus size={13}/>{message("account:drive.cite")}
          </button>}
        </li>;
      })}</ul>
    </details>}
    {!!media.length && <details>
      <summary><BookOpenCheck size={14}/>{message("account:drive.imported",{count:media.length})}</summary>
      <ul>{media.map(file=><li key={file.id}>{message(driveNames[file.provider])} · {file.name}</li>)}</ul>
    </details>}
    {searching && !sources.length && <div role="status" className="flex items-center gap-1.5 py-1">
      <Globe2 size={14}/>{searching}
    </div>}
    {!!sources.length && <details>
      <summary><Globe2 size={14}/>{searching || (cited && cited < sources.length
        ? copy("sourceStats",{count:sources.length,cited})
        : copy("source",{count:sources.length}))}</summary>
      <div className="continuity-links">
        {sources.map((s,index)=>{
          let host:string;
          try {const u=new URL(s.url); if(u.protocol!=="https:")return null; host=u.hostname;} catch {return null;}
          const at=s.retrieved_at && new Date(s.retrieved_at);
          const published=s.published && /^\d{4}-\d\d-\d\dT/.test(s.published) && new Date(s.published);
          return <div className="continuity-source" key={s.id || s.url}>
          <a href={s.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
            {s.read?<BookOpenCheck size={16}/>:<Search size={16}/>}
            <span><b>{index+1}. {s.title || host}</b>
              <small>{host} · {copy(s.read?"read":s.viewed ? s.kind==="video"?"coverSeen":"seen"
                :s.kind==="video"?"videoSource":s.image_url?"visual":"snippet")}
                {s.cited && " · "+copy("cited")}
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
