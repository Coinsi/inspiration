import { useState } from "react";
import { Check, ChevronDown, ChevronRight, CirclePause, Pause, Pencil, Play, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/lib/i18n";
import { message as t } from "@/lib/localization";
import "./workflow-progress.css";

export type Workflow = {
  tools?: string[];
  completed?: number;
  scheduled?: number | null;
  can_revise?: boolean;
  draining: boolean;
  in_flight: number;
  batch_done?: number;
  batch_total?: number;
  scene?: number;
  scene_count?: number;
  parts?: number;
  drafted?: number;
  draft_total?: number;
  window?: { start: number; end: number; total: number };
  asset_count?: number;
};

export type StageChange = "pause" | "resume" | "pause_after_stage" | "clear_stage_pause" | "revise_stage";

export function stageName(tools: string[], index: number) {
  const tool = tools[index];
  if (tool === "media.target_plan") {
    const frames = !index || tools.slice(0, index).includes("story.append_shots");
    return t(frames ? "workbench:stage.frames" : "workbench:stage.designs");
  }
  if (tool === "media.plan" && tools.includes("project.create_timeline"))
    return t("workbench:stage.videos");
  return tool ? t("workbench:run." + tool, { defaultValue: t("workbench:runUnknown") })
    : t("workbench:stage.verify");
}

function detail(flow: Workflow) {
  if (flow.batch_total) return t("workbench:stage.batch", {
    done: (flow.window?.start || 1) - 1 + (flow.batch_done || 0), total: flow.window?.total || flow.batch_total,
  });
  if (flow.window) return t("workbench:stage.range", flow.window);
  if (flow.scene && flow.scene_count) return t("workbench:stage.scene", { n: flow.scene, total: flow.scene_count });
  if (flow.draft_total) return t("workbench:stage.written", { n: flow.drafted ?? 0, total: flow.draft_total });
  if (flow.parts) return t("workbench:stage.parts", { n: flow.parts });
  if (flow.asset_count) return t("workbench:stage.assets", { n: flow.asset_count });
}

export function WorkflowProgress({ flow, status, busy, onChange, onOpen, revision, canResume, onResolve }: {
  flow: Workflow;
  status: string;
  busy: boolean;
  revision: number;
  canResume: boolean;
  onChange: (action: StageChange, stage?: number, text?: string) => void;
  onOpen?: () => void;
  onResolve: () => void;
}) {
  const { t } = useI18n();
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const tools = flow.tools || [];
  const index = flow.completed ?? 0;
  const paused = status === "paused";
  const input = status === "waiting_input";
  const review = input || status === "needs_plan_approval" || status === "waiting_review";
  const current = stageName(tools, index);
  const info = detail(flow);
  const editable = flow.can_revise && !flow.draining;
  const pending = flow.scheduled;
  const canSchedule = index + 1 < tools.length && !flow.draining;
  const caption = flow.draining ? t("workbench:stage.draining") : paused ? t("workbench:paused")
    : input ? t("workbench:outlineInput") : review ? t("workbench:outlineReview") : t("workbench:outlineNow");
  const title = <>
    {paused && !flow.draining ? <CirclePause size={16} /> :
      review ? <CirclePause size={16} className="text-warning" /> : <span className="craft-pulse" aria-hidden />}
    <strong aria-live="polite">{current}</strong>
    <span>{caption}</span>
    {info && <span>{info}</span>}
    {onOpen && <ChevronRight size={14} aria-hidden />}
  </>;

  return <div className="workflow-progress" data-paused={paused || undefined}>
    <div className="workflow-main">
      {onOpen ? <button type="button" className="workflow-title" onClick={onOpen}
        aria-haspopup="dialog" title={t("workbench:taskDetails")}>{title}</button>
        : <div className="workflow-title">{title}</div>}
      <span className="workflow-fraction" aria-label={t("workbench:outlineDone", { done: index, total: tools.length })}>
        {Math.min(index + 1, tools.length)} / {tools.length}
      </span>
      <div className="workflow-actions">
        {editable && <Button variant="ghost" type="button" size="sm" disabled={busy}
          aria-expanded={editing === revision}
          onClick={() => setEditing(editing === revision ? null : revision)}>
          <Pencil size={14} />{t("workbench:stage.revise")}
        </Button>}
        {!flow.draining && <div className="workflow-pause">
          <Button type="button" variant="ghost" size="sm" disabled={busy}
            onClick={() => paused && !canResume ? onResolve() : onChange(paused ? "resume" : "pause")}>
            {paused ? <Play size={14} /> : <Pause size={14} />}
            {paused ? canResume ? t("workbench:continue") : t("workbench:taskDetails") : t("workbench:pause")}
          </Button>
          {canSchedule && <ActionMenu label={t("workbench:stage.schedule")} trigger={<ChevronDown size={14} />}>
            <div className="workflow-menu-title">{t("workbench:stage.schedule")}</div>
            {tools.slice(index, -1).map((_, offset) => {
              const stage = index + offset + 1;
              const selected = flow.scheduled === stage;
              return <ActionMenuItem key={stage} disabled={busy}
                onSelect={() => onChange(selected ? "clear_stage_pause" : "pause_after_stage", selected ? undefined : stage)}>
                <span className="workflow-menu-number">{stage}</span>
                {stageName(tools, stage - 1)}
                {selected && <Check className="ml-auto" size={14} />}
              </ActionMenuItem>;
            })}
            {!!pending && <><ActionMenuSeparator />
              <ActionMenuItem disabled={busy} onSelect={() => onChange("clear_stage_pause")}>
                <X size={14} />{t("workbench:stage.clear")}
              </ActionMenuItem>
            </>}
          </ActionMenu>}
        </div>}
      </div>
    </div>
    <div className="workflow-track" aria-hidden>
      {tools.map((_, i) => <span key={i} data-step={i < index ? "done" : i === index ? "active" : undefined}
        data-stop={flow.scheduled === i + 1 || undefined} />)}
    </div>
    {!!pending && <button type="button" disabled={busy} className="workflow-scheduled"
      aria-label={t("workbench:stage.clear")} onClick={() => onChange("clear_stage_pause")}>
      {t("workbench:stage.scheduled", { n: pending, name: stageName(tools, pending - 1) })}
      <X size={13} />
    </button>}
    {paused && flow.in_flight > 0 && <p role="status">{t("workbench:stage.inFlight", { n: flow.in_flight })}</p>}
    {editing === revision && editable && <form className="workflow-revision"
      onSubmit={event => {
        event.preventDefault();
        if (!busy && note.trim()) onChange("revise_stage", index + 1, note.trim());
      }}>
      <Textarea rows={2} autoFocus maxLength={8000} value={note}
        aria-label={t("workbench:stage.revise")} placeholder={t("workbench:stage.placeholder")}
        onChange={event => setNote(event.target.value)} disabled={busy} />
      <div>
        <span>{t(paused ? "workbench:stage.whilePaused" : "workbench:stage.requote")}</span>
        <Button type="button" size="sm" variant="ghost" disabled={busy}
          onClick={() => setEditing(null)}>{t("workbench:adjustCancel")}</Button>
        <Button type="submit" size="sm" disabled={!note.trim() || busy}>{t("workbench:stage.apply")}</Button>
      </div>
    </form>}
  </div>;
}
