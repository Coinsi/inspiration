import { message as uiText } from "@/lib/localization";
import { GENERATION_PROMPT_LIMIT, promptCharacterCount, promptLengthWarning } from "@/lib/prompt-direction";
import { generationModels } from "@/lib/model-selection";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import { ArrowUpRight, Clapperboard, Images, Maximize2 } from "lucide-react";
import { ContextPromptAction } from "@/components/ContextPromptAction";
import { shotLink } from "@/components/ShotActions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { ProviderConfig, Shot } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { usePersistentState } from "@/lib/usePersistentState";

export type StoryboardReference = {
  name: string;
  source: "asset" | "media";
  kind: string;
  removed: boolean;
};
type Save = (body: Record<string, unknown>) => Promise<unknown>;
type PromptField = "still_prompt" | "motion_prompt" | "prompt_override";
type Media = "image" | "video";

function ShotDuration({ saved, onSave }: { saved: unknown; onSave: Save }) {
  const { t: uiText } = useI18n();
  const original = Number(saved) > 0 ? String(saved) : "";
  const [edit, setEdit] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  async function save() {
    if (edit === null || saving) return;
    const text = edit.trim();
    // Keep unfinished/invalid input visible so the user can correct it.
    if (text && (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) || !Number.isFinite(Number(text)) || Number(text) <= 0)) {
      setError(uiText("production:enterAPositiveDurationOrLeaveItBlank"));
      return;
    }
    if (Number(text) === Number(original)) {
      setEdit(null);
      return;
    }
    setSaving(true);
    try {
      await onSave({ storyboard: { duration_sec: text ? Number(text) : null } });
      setEdit(null);
    } catch {
      setError(uiText("production:couldNotSaveTryAgain"));
    } finally {
      setSaving(false);
    }
  }
  return <div>
    <label className="storyboard-duration">
      <span>{uiText("production:plannedDuration")}</span>
      <Input inputMode="decimal" aria-label={uiText("production:plannedShotDuration")} placeholder={uiText("production:tbd")}
        value={edit ?? original} disabled={saving} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
        onFocus={e => e.currentTarget.select()}
        onChange={e => { setEdit(e.target.value); setError(""); }}
        onBlur={() => void save()}
        onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      <span>{uiText("sb.sec")}</span>
    </label>
    {error && <p id={errorId} role="alert" className="text-xs text-danger">{error}</p>}
  </div>;
}

export function StoryboardShotProduction({ projectId, shot, providers, references, onSave, onPreview, children }: {
  projectId: string;
  shot: Shot;
  providers?: ProviderConfig[];
  references: StoryboardReference[];
  onSave: Save;
  onPreview: () => void;
  children: ReactNode;
}) {
  const { lang, t } = useI18n();
  const locale = lang;
  const { me } = useAuth();
  const navigate = useNavigate();
  const inputId = useId();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [media, setMedia] = useState<Media>("video");
  const [model, setModel] = useState("");
  const models = generationModels(providers, media, true);
  const defaultProvider = models.find(p => p.config.is_default)?.provider_name || "";

  const [drafts, setDrafts] = usePersistentState<Partial<Record<PromptField, string>>>(
    `storyboard.prompts.${me?.user.id}.${projectId}.${shot.id}`, {},
  );
  const [busy, setBusy] = useState(false);
  const shared = !!shot.prompt_override;
  const field: PromptField = shared ? "prompt_override" : media === "video" ? "motion_prompt" : "still_prompt";
  const saved = shared ? shot.prompt_override! : String(shot.storyboard?.[field] ?? "");
  const value = drafts[field] ?? saved;
  const length = promptCharacterCount(value);
  const tooLong = length > GENERATION_PROMPT_LIMIT;
  const dirty = value !== saved;
  function change(value: string) {
    setDrafts(previous => {
      const next = { ...previous };
      if (value === saved) delete next[field];
      else next[field] = value;
      return next;
    });
  }
  async function submit(startProduction: boolean) {
    if (busy || tooLong) return;
    setBusy(true);
    try {
      if (dirty) {
        await onSave(shared ? { prompt_override: value.trim() } : { storyboard: { [field]: value.trim() } });
        // Clear the persisted draft before navigation unmounts this editor.
        flushSync(() => setDrafts(previous => {
          const next = { ...previous };
          delete next[field];
          return next;
        }));
      }
      if (mounted.current && startProduction) {
        const options = new URLSearchParams({ media });
        if (model) options.set("model", model);
        navigate(shotLink(projectId, shot.id, "gen") + "&" + options);
      }
    } catch {
      // The parent mutation reports the API error. The editable draft stays intact.
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const roleLabel = (ref: StoryboardReference) => ref.source === "asset"
    ? t("asset." + ref.kind)
    : ({ image: uiText("common:image"), video: uiText("gen.video"), audio: uiText("common:audio") }[ref.kind] || ref.kind);
  return <div className="storyboard-shot-body">
    <div className="storyboard-shot-visual">
      <div className="storyboard-editor-media">{children}</div>
      <div className="storyboard-media-footer">
        <ShotDuration saved={shot.storyboard?.duration_sec} onSave={onSave} />
        {shot.selected_generation_id && <Button variant="ghost" size="sm" onClick={onPreview}>
          <Maximize2 size={14} />{uiText("common:previewScenerelationgraph")}
        </Button>}
      </div>
    </div>
    <div className="storyboard-shot-production">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <Tabs value={media} onChange={key => { if (!busy && key !== media) { setMedia(key === "image" ? "image" : "video"); setModel(""); } }}
          label={uiText("production:promptMedium")}
          tabs={[{ key: "video", label: uiText("production:videoPrompt") }, { key: "image", label: uiText("production:imagePrompt") }]} />
        {dirty && <Button size="sm" variant="ghost" disabled={busy || tooLong} onClick={() => void submit(false)}>
          {busy ? uiText("common:saving") : uiText("production:savePrompt")}
        </Button>}
      </div>
      {shared && <p className="text-xs text-muted-foreground">{uiText("production:thisShotUsesASharedPromptForImagesAndVideo")}</p>}
      <label htmlFor={inputId} className="sr-only">{media === "image" ? uiText("production:imagePrompt") : uiText("production:videoPrompt")}</label>
      <Textarea id={inputId} rows={value.length > 600 ? 10 : 4} aria-invalid={tooLong} value={value} onChange={e => change(e.target.value)} disabled={busy}
        placeholder={uiText("production:draftFromThisShotAndItsReferencesOrWriteYour")} />
      {tooLong && <p role="alert" className="text-xs text-danger">{promptLengthWarning(length, GENERATION_PROMPT_LIMIT, locale)}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <GenerationModelSelect models={models} value={model} onChange={setModel} defaultProvider={defaultProvider}
          disabled={busy || !providers} label={uiText("production:modelForThisShot")}>
          <Button size="sm" disabled={busy || tooLong} onClick={() => void submit(true)}>
            {media === "video" ? <Clapperboard size={15} /> : <Images size={15} />}
            {media === "video" ? uiText("production:generateVideo") : uiText("production:generateImage")}
            <ArrowUpRight size={13} />
          </Button>
        </GenerationModelSelect>
        <ContextPromptAction key={media} projectId={projectId} targetType="shot" targetId={shot.id} mediaType={media}
          value={value} onApply={change} disabled={busy || tooLong} />

      </div>
      <div className="storyboard-references">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">{uiText("production:shotReferences")}</span>
          <Link className="studio-link text-xs" to={shotLink(projectId, shot.id, "refs")}>{uiText("production:manageReferences")} ↗</Link>
        </div>
        {references.length ? <div className="storyboard-reference-names">
          {references.map((ref, i) => <Link key={i}
            to={shotLink(projectId, shot.id, "refs") + (ref.source === "media" ? "&ref=media" : "")}
            title={roleLabel(ref)}><Badge variant="outline">{roleLabel(ref)}</Badge><span>{ref.name}</span>{ref.removed && (uiText("production:removedStoryboardshotproduction"))}</Link>)}
        </div> : <p className="text-sm text-muted-foreground">{uiText("production:noReferencesYet")}</p>}
      </div>
    </div>
  </div>;
}
