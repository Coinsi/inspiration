import { useEffect, useId, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n";
import type { ChatRun, GenerationConsent } from "./ConversationRun";
import "./generation-approval.css";

type Mode = GenerationConsent["mode"] | "manual";
const modes = ["manual", "smart", "continuous"] as const;
const media = ["image", "video", "audio"] as const;

export function pendingReview(run: ChatRun) {
  const estimate = run.plan_estimate;
  if (estimate?.status !== "estimated") return;
  if (estimate.input_review) return "inputHint";
  if (estimate.changes?.length) return "revisedHint";
}

export function validConsent(value: GenerationConsent | null): value is GenerationConsent {
  return !!value && ["smart", "continuous"].includes(value.mode) && Array.isArray(value.media)
    && !!value.media.length && value.media.every(m => media.includes(m))
    && Number.isInteger(value.budget_points) && value.budget_points > 0 && value.budget_points <= 1000000
    && Number.isInteger(value.max_outputs) && value.max_outputs > 0 && value.max_outputs <= 256;
}

export function GenerationApproval({ run, consent, saved, disabled, onChange }: {
  run: ChatRun | null;
  consent: GenerationConsent | null;
  saved: GenerationConsent | null;
  disabled: boolean;
  onChange: (value: GenerationConsent | null, remember: boolean | undefined, target: ChatRun | null, includePending: boolean) => void;
}) {
  const { t } = useI18n();
  const copy = (id: string, values: Record<string, unknown> = {}) => t("workbench:continuity." + id, values);
  const current = run ? run.automation_revoked ? null : run.automation : consent;
  const name = t("workbench:assistant.approvals");
  const label = current ? t("workbench:assistant.grant", {
    name: copy(current.mode), types: current.media.map(item => copy(item)).join(" / "), budget: current.budget_points,
  }) : copy("manual");
  const Icon = current?.mode === "continuous" ? ShieldAlert : current ? ShieldCheck : Shield;
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<Mode>("manual");
  const [allowed, setAllowed] = useState<GenerationConsent["media"]>([]);
  const [budget, setBudget] = useState("");
  const [limit, setLimit] = useState("");
  // A quick mode change is for this turn. Only an explicit checkbox edit
  // writes the remembered default for other conversations in this project.
  const [remember, setRemember] = useState<boolean>();
  const [changed, setChanged] = useState(false);
  const last = useRef<GenerationConsent | null>(null);
  const basis = useRef<ChatRun | null>(null);
  const selectedMode = useRef<Mode | null>(null);
  const credits = useRef<HTMLInputElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const formId = useId();
  const used = run?.approved_media_count ?? run?.automation?.used ?? 0;
  useEffect(() => {
    if (disabled || (basis.current && basis.current.automation_version !== run?.automation_version)) {
      setOpen(false);
    }
  }, [disabled, run?.automation_version]);

  function begin() {
    // Capture the actual version shown to the user, never a newer SSE snapshot.
    basis.current = run;
    selectedMode.current = null;
    const seed = current || run?.automation || last.current || saved;
    setChoice(current?.mode ?? "manual");
    const quoted = run?.status === "needs_plan_approval" ? media.filter(kind =>
      run.plan?.tasks?.some(step => step.tool === "media.generate" && step.arguments?.request_type === kind)
    ) : [];
    setAllowed(seed?.media ?? (quoted.length ? quoted : ["image"]));
    setBudget(seed ? String(seed.budget_points) : "");
    setLimit(String(seed?.max_outputs ?? 4));
    setRemember(undefined);
    setEditing(false);
    setChanged(false);
    setOpen(true);
  }
  function candidate(mode: Mode): GenerationConsent | null {
    return mode === "manual" ? null : {
      mode, media: allowed, budget_points: Number(budget), max_outputs: Number(limit),
    };
  }
  function apply(mode: Mode, explicit: boolean) {
    if (disabled) return;
    const value = candidate(mode);
    if (value && !validConsent(value)) {
      selectedMode.current = mode;
      setChoice(mode);
      setEditing(true);
      setChanged(true);
      requestAnimationFrame(() => credits.current?.focus());
      return;
    }
    if (value) last.current = value;
    else if (current) last.current = current;
    setOpen(false);
    const editingGrant = changed && (mode !== "manual" || (!run && remember !== undefined));
    if (editingGrant || mode !== (current?.mode ?? "manual") ||
        (explicit && mode === "continuous" && basis.current?.status === "needs_plan_approval")) {
      onChange(value, remember, basis.current, explicit && mode === "continuous");
    }
  }
  const valid = validConsent(candidate("continuous"));
  function changeOpen(next: boolean) {
    if (next) return begin();
    // Dismissal never grants generation rights or changes the spending limit.
    setOpen(false);
  }
  const scope = allowed.map(m => copy(m)).join(" · ");
  return <Popover.Root modal={false} open={open && !disabled} onOpenChange={changeOpen}>
    <Popover.Trigger asChild>
      <button type="button" className="conversation-tool approval-trigger" data-mode={current?.mode || "manual"}
        aria-label={name + " · " + label} title={name + " · " + label} disabled={disabled}>
        <Icon size={18} aria-hidden="true"/>
        {current && <span>{copy("shortLimit", { n: current.budget_points })}</span>}
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={10}
        aria-label={name} className="studio-popup generation-approval" data-action-menu
        onOpenAutoFocus={event => {
          event.preventDefault();
          group.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
        }}
        onKeyDown={event => event.stopPropagation()}>
        <header>
          <span>{run ? t("workbench:assistant.permissionStatus") : copy("nextApproval")}</span>
          <button type="button" aria-controls={formId} aria-expanded={editing}
            onClick={() => setEditing(v => !v)}>
            {copy("scope")}<ChevronDown size={14} aria-hidden/>
          </button>
        </header>
        <div ref={group} role="radiogroup" aria-label={name} onKeyDown={event => {
          const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
          const i = rows.indexOf(document.activeElement as HTMLButtonElement);
          const next = ({ ArrowUp: (i + 2) % 3, ArrowDown: (i + 1) % 3, Home: 0, End: 2 } as Record<string, number>)[event.key];
          if (next !== undefined) { event.preventDefault(); rows[next].focus(); }
        }}>
          {modes.map(mode => <button type="button" role="radio" aria-checked={choice === mode}
            key={mode} className="studio-menu-item approval-option" data-mode={mode}
            onClick={() => apply(mode, true)}>
            <span>
              <strong>{copy(mode)}</strong>
              <small>{copy(mode === "continuous" && run?.status === "needs_plan_approval"
                ? pendingReview(run) ?? "pendingHint" : mode + "Hint")}</small>
            </span>
            {choice === mode && <Check size={17} aria-hidden/>}
          </button>)}
        </div>
        {!editing && valid && <button type="button" className="approval-summary" onClick={() => setEditing(true)}>
          <span>{scope}</span><span>{copy("cap", { n: Number(budget), count: Number(limit) })}</span>
        </button>}
        {editing && <div className="approval-limits" id={formId} onKeyDown={e => {
          if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "number") {
            e.preventDefault();
            if (choice !== "manual") apply(choice, selectedMode.current === choice);
            else group.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]?.focus();
          }
        }}>
          <div className="approval-types">
            {media.map(m => <label key={m}>
              <input type="checkbox" checked={allowed.includes(m)} onChange={e => {
                setAllowed(e.target.checked ? [...allowed, m] : allowed.filter(x => x !== m));
                setChanged(true);
              }}/>{copy(m)}
            </label>)}
          </div>
          <div className="approval-numbers">
            <label>{copy("budget")}<Input ref={credits} type="number" inputMode="numeric" min={1} max={1000000} step={1}
              placeholder={copy("requiredCap")} value={budget} onChange={e => { setBudget(e.target.value); setChanged(true); }}/></label>
            <label>{copy("count")}<Input type="number" inputMode="numeric" min={1} max={256} step={1}
              value={limit} onChange={e => { setLimit(e.target.value); setChanged(true); }}/></label>
          </div>
          {!valid && <small role="status">{budget ? copy("invalid") : copy("setCap")}</small>}
          {valid && used > 0 && <small>{t("workbench:assistant.used", { n: used, max: Number(limit) })}</small>}
          {!run && <label className="approval-remember">
            <input type="checkbox" checked={remember ?? (!!saved && saved === current && !changed)}
              onChange={e => { setRemember(e.target.checked); setChanged(true); }}/>{copy("remember")}
          </label>}
          <div className="approval-actions">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>{t("cinema:cancel")}</Button>
            <Button type="button" size="sm" disabled={!valid || choice === "manual" || !changed}
              onClick={() => apply(choice, selectedMode.current === choice)}>
              {choice === "continuous" && selectedMode.current === choice && run?.status === "needs_plan_approval"
                ? t("cinema:applyPending") : t("cinema:applyLimit")}
            </Button>
          </div>
        </div>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
