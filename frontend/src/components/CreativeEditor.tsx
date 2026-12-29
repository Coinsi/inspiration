import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BookmarkPlus, BookOpen, Plus, Upload } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api, apiUpload } from "@/lib/api";
import { asDraft, kinds, topics, label, type Draft, type Edition, type Kind } from "@/lib/creative";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EditorSpace, ExtraWriting, OriginalCopy, PageCover } from "./EditorSpace";
import { StudioSelect } from "@/components/ui/studio-select";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { LocalVideo } from "./CreativeVideo";

import { SkillContents, SkillFilesEditor } from "./SkillPackage";
import type { Skill } from "@/lib/skills";

export function ImportSkill({onImport, replace = false, disabled, onBusy}: {
  onImport: (draft: Partial<Draft>) => void; replace?: boolean; disabled?: boolean; onBusy?: (busy: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast(), confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const read = async (file: File) => {
    if (file.size > 32_000_000) {toast.push(label("sizeLimit"), "error"); return;}
    if (replace && !await confirm({message: label("replaceAsk")})) return;
    const data = new FormData();
    data.append("file", file);
    setBusy(true); onBusy?.(true);
    try {
      const result = await apiUpload<Skill>("/creative/import-preview", data);
      onImport({kind:"skill", title:result.name, description:result.description, body:result.instructions,
        category:result.category, files:result.files || [], required_tools:result.required_tools});
    } catch (e) { toast.push((e as Error).message, "error"); }
    finally { setBusy(false); onBusy?.(false); }
  };
  return <>
    <input type="file" hidden accept=".md,.markdown,.zip" ref={input} aria-label={label("importSkill")}
      onChange={e=>{const file=e.target.files?.[0]; e.target.value=""; if(file) void read(file);}}/>
    <Button type="button" size="sm" variant="outline" disabled={disabled || busy} onClick={()=>input.current?.click()}>
      <Upload size={15}/>{label(busy?"loading":replace?"replaceSkill":"importSkill")}
    </Button>
  </>;
}

export function CreativeEditor({ initial, edit, close, done, official = false }: {
  official?: boolean;
  initial?: Partial<Draft> & { has_video?: boolean; revision?: number }; edit?: Edition; close: () => void; done?: (item: Edition) => void;
}) {
  const { t } = useI18n();
  const toast = useToast(), confirm = useConfirm(), qc = useQueryClient();
  const [draft, setDraft] = useState(() => asDraft(initial));
  const [tags, setTags] = useState(draft.tags.join(", ")), [tools, setTools] = useState(draft.required_tools.join(", "));
  const [busy, setBusy] = useState(false), [coverBusy, setCoverBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(Boolean(initial?.kind === "skill" && initial.body && !edit && official));
  const [importing, setImporting] = useState(false);
  const [clip, setClip] = useState<File>();
  const [progress, setProgress] = useState(0);
  const [keepVideo, setKeepVideo] = useState(Boolean(official && edit && initial?.has_video));
  const fileInput = useRef<HTMLInputElement>(null);
  const blocked = busy || importing || coverBusy;
  const base = official ? "/admin/creative/official" : "/creative";
  const skill: Skill = {name:draft.title, instructions:draft.body, files:draft.files, description:draft.description,
    required_tools:draft.required_tools, source:"Inspiration"};
  const key = useRef(""), dirty = useRef(false);
  const update = (data: Partial<Draft>) => {
    setDraft(old => ({...old, ...data}));
    dirty.current = true; key.current = "";
  };
  const attemptClose = async () => {
    if (!blocked && (!dirty.current || await confirm({message: label("discard"), danger: true}))) close();
  };
  const split = (text: string) => [...new Set(text.split(/[,，]/).map(x => x.trim()).filter(Boolean))];
  async function save() {
    if (blocked) return;
    const missing = (["title", ...(official ? ["description" as const] : []), "body"] as const).find(k=>!draft[k].trim());
    if (missing) {
      setPreview(false);
      requestAnimationFrame(() => {
        const el = document.getElementById("creative-field-" + missing) as HTMLInputElement | HTMLTextAreaElement | null;
        el?.focus(); el?.reportValidity();
      });
      return;
    }
    const payload = asDraft({
      ...draft, required_tools: draft.kind === "skill" ? split(tools) : [],
      files: draft.kind === "skill" ? draft.files : [], tags: draft.kind === "prompt" ? split(tags) : [],
      negative: draft.kind === "prompt" ? draft.negative : "",
    });
    setError(""); setBusy(true);
    key.current ||= crypto.randomUUID();
    try {
      const video = keepVideo && !clip ? {video_revision: initial?.revision} : {};
      const command = edit
        ? { revision: edit.revision, draft: {...payload, ...video} }
        : { request_key: key.current, draft: payload };
      let item: Edition;
      if (official && clip) {
        setProgress(0);
        const data = new FormData();
        data.append("metadata", new Blob([JSON.stringify({id:edit?.id, command})], {type:"application/json"}), "draft.json");
        data.append("file", clip);
        item = await apiUpload<Edition>(base + "/video-draft", data, {
          onProgress:setProgress, responseTimeoutMs:260_000,
        });
      } else {
        item = edit ? await api.put<Edition>(base + "/" + edit.id, command) : await api.post<Edition>(base, command);
      }
      void qc.invalidateQueries({queryKey:["creative"]});
      void qc.invalidateQueries({queryKey:["composer-commands"]});
      toast.push(label(official ? "draftSaved" : edit ? "updated" : "savedNew"), "success");
      done?.(item);
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : label("wrong"));
    } finally { setBusy(false); }
  }
  return (
    <EditorSpace
      open
      busy={blocked}
      dirty={dirty.current}
      onClose={() => void attemptClose()}
      title={label(official ? (edit ? "editOfficial" : "createOfficial") : edit ? "editTitle" : "newTitle")}
      actions={
        <div className="editor-actions">
          <span className="editor-visibility">{label(official ? "draftOnly" : "private")}</span>
          {draft.kind === "skill" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={blocked || !draft.body.trim()}
              onClick={() => setPreview((v) => !v)}
            >
              <BookOpen size={15} />
              {label(preview ? "edit" : "preview")}
            </Button>
          )}
          <Button type="button" onClick={() => void save()} disabled={blocked || draft.body.length > 20000}>
            {busy && clip ? (
              <span role="status">
                {progress < 1
                  ? label("videoProgress", { n: Math.floor(progress * 100) })
                  : label("transcoding")}
              </span>
            ) : (
              <>
                {edit ? <BookmarkPlus size={15} /> : <Plus size={15} />}
                {label(official ? "saveDraft" : "save")}
              </>
            )}
          </Button>
        </div>
      }
    >
      <div className="prompt-desk">
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {preview && (
          <div className="h-[min(660px,64dvh)] min-h-0 flex flex-col">
            <div className="px-5 pt-4 pb-3 space-y-2 break-words">
              <h2 className="font-semibold text-xl">{draft.title}</h2>
              <p className="text-muted-foreground text-sm">{draft.description}</p>
            </div>
            <SkillContents skill={skill} />
          </div>
        )}
        <div className="desk-content" hidden={preview}>
          <aside className="writing-stage">
            <PageCover
              value={draft.cover_image}
              title={draft.title}
              content={draft.body}
              kind={label(draft.kind)}
              onChange={(cover_image) => update({ cover_image })}
              onBusyChange={setCoverBusy}
              disabled={blocked}
            />
            {initial && <OriginalCopy original={initial} current={draft} />}
          </aside>
          <fieldset className="desk-page" disabled={blocked}>
            <div className="flex flex-wrap gap-2">
              {!edit &&
                kinds.map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    size="sm"
                    disabled={!!edit && kind !== draft.kind}
                    aria-pressed={kind === draft.kind}
                    variant={kind === draft.kind ? "default" : "outline"}
                    onClick={() => update({ kind })}
                  >
                    {label(kind)}
                  </Button>
                ))}
              {draft.kind === "skill" && (
                <>
                  <ImportSkill
                    disabled={blocked}
                    onBusy={setImporting}
                    replace={!!(draft.body || draft.title || draft.files.length)}
                    onImport={(d) => {
                      update(d);
                      setTools(d.required_tools?.join(", ") || "");
                      setPreview(true);
                    }}
                  />
                  <span className="text-xs self-center text-muted-foreground">{label("formats")}</span>
                </>
              )}
            </div>
            <div className="desk-title">
              <label className="grid gap-1.5">
                {label("title")}
                <Input
                  id="creative-field-title"
                  maxLength={120}
                  placeholder={t("interface:draftTitle")}
                  autoFocus={!preview && !edit && window.innerWidth > 800}
                  required
                  value={draft.title}
                  onChange={(e) => update({ title: e.target.value })}
                />
              </label>
              <div className="grid gap-1.5">
                <span>{label("category")}</span>
                <StudioSelect
                  value={draft.category}
                  aria-label={label("category")}
                  onValueChange={(category) => update({ category })}
                >
                  {topics.map((topic) => (
                    <option key={topic} value={topic}>
                      {label("topic." + topic)}
                    </option>
                  ))}
                </StudioSelect>
              </div>
            </div>
            <label className="grid gap-1.5">
              {label("description")}
              <Input
                id="creative-field-description"
                required={official}
                maxLength={1000}
                value={draft.description}
                placeholder={label("descriptionHint")}
                onChange={(e) => update({ description: e.target.value })}
              />
            </label>
            <label className="desk-body">
              {label(draft.kind === "skill" ? "instructions" : draft.kind)}
              <Textarea
                id="creative-field-body"
                placeholder={t(
                  draft.kind === "skill"
                    ? "interface:skillExample"
                    : draft.kind === "fragment"
                      ? "interface:fragmentExample"
                      : "interface:pictureExample",
                )}
                className="min-h-40 resize-y leading-relaxed"
                rows={7}
                required
                maxLength={20000}
                value={draft.body}
                onChange={(e) => update({ body: e.target.value })}
              />
              <span className="text-xs text-faint justify-self-end">{draft.body.length} / 20000</span>
            </label>
            <ExtraWriting
              heading={
                draft.kind === "skill"
                  ? t("interface:moreSkillFields")
                  : draft.kind === "prompt"
                    ? t("interface:morePromptFields")
                    : label("example")
              }
              summary={
                draft.kind === "skill" ? t("tasks:skillFileCount", { count: draft.files.length }) : undefined
              }
            >
              {draft.kind === "prompt" && (
                <>
                  <label className="grid gap-1.5">
                    {label("negative")}
                    <Textarea
                      rows={2}
                      maxLength={6000}
                      value={draft.negative}
                      onChange={(e) => update({ negative: e.target.value })}
                    />
                  </label>
                  <label className="grid gap-1.5">
                    {label("tags")}
                    <Input
                      value={tags}
                      onChange={(e) => {
                        setTags(e.target.value);
                        update({});
                      }}
                    />
                  </label>
                </>
              )}
              {draft.kind === "skill" && (
                <>
                  <label className="grid gap-1.5">
                    {label("tools")}
                    <Input
                      value={tools}
                      onChange={(e) => {
                        setTools(e.target.value);
                        update({});
                      }}
                    />
                    <span className="text-xs text-muted-foreground">{label("toolsHint")}</span>
                  </label>
                  <details className="rounded-xl border border-border p-3">
                    <summary className="cursor-pointer">
                      {label("files")} · {draft.files.length}
                    </summary>
                    <div className="mt-3">
                      {official && <p className="text-xs text-muted-foreground mb-3">{label("textFiles")}</p>}
                      <SkillFilesEditor
                        showCategory={false}
                        skill={skill}
                        disabled={blocked}
                        onChange={(data) => update({ files: data.files ?? [] })}
                        run={async (fn) => {
                          setImporting(true);
                          try {
                            await fn();
                          } finally {
                            setImporting(false);
                          }
                        }}
                      />
                    </div>
                  </details>
                </>
              )}
              <label className="grid gap-1.5">
                {label("example")}
                <Textarea
                  rows={3}
                  maxLength={3000}
                  placeholder={label("exampleHint")}
                  value={draft.example}
                  onChange={(e) => update({ example: e.target.value })}
                />
              </label>
            </ExtraWriting>
            <ExtraWriting
              heading={t("interface:demoClip")}
              summary={
                clip?.name ||
                t(keepVideo || draft.sample_video ? "interface:provided" : "interface:optionalFields")
              }
            >
              {official && (
                <div className="creative-upload-video">
                  {clip && <LocalVideo file={clip} />}
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      hidden
                      type="file"
                      ref={fileInput}
                      aria-label={label("uploadVideo")}
                      accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (!file) return;
                        if (!file.size || file.size > 80 * 1024 * 1024) {
                          toast.push(label("videoLimit"), "error");
                          return;
                        }
                        setError("");
                        setClip(file);
                        setKeepVideo(false);
                        update({ sample_video: "" });
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => fileInput.current?.click()}
                    >
                      <Upload size={15} />
                      {label(clip || keepVideo ? "replaceVideo" : "uploadVideo")}
                    </Button>
                    {(clip || keepVideo) && (
                      <>
                        <span className="min-w-0 flex-1 truncate text-sm" title={clip?.name}>
                          {clip?.name ?? label("videoAttached")}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setClip(undefined);
                            setKeepVideo(false);
                            update({});
                          }}
                        >
                          {label("removeVideo")}
                        </Button>
                      </>
                    )}
                  </div>
                  {!clip && !keepVideo && (
                    <p className="mt-2 text-xs text-muted-foreground">{label("videoLimit")}</p>
                  )}
                </div>
              )}
              {!clip && !keepVideo && (
                <label className="grid gap-1.5">
                  {label("videoLink")}
                  <Input
                    type="url"
                    value={draft.sample_video}
                    onChange={(e) => update({ sample_video: e.target.value })}
                  />
                </label>
              )}
            </ExtraWriting>
          </fieldset>
        </div>
      </div>
    </EditorSpace>
  );
}

export function SaveCreative({ value, compact = false, title, kind = "prompt" }: {
  value: Partial<Draft>; compact?: boolean; title?: string; kind?: Kind;
}) {
  useI18n();
  const [open, setOpen] = useState(false);
  const name = title ?? label("fromChat");
  return <>
    <Button type="button" variant="ghost" size={compact ? "icon" : "sm"} title={name} aria-label={name}
      onClick={e => {e.stopPropagation(); setOpen(true);}}><BookmarkPlus size={15}/>{!compact && name}</Button>
    {open && <CreativeEditor initial={{kind,...value}} close={() => setOpen(false)}/>}
  </>;
}
