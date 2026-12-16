import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BookmarkPlus, Plus, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/api";
import { asDraft, kinds, topics, label, type Draft, type Edition, type Kind } from "@/lib/creative";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { EffectCoverEditor } from "./EffectCover";

export function CreativeEditor({ initial, edit, close, done }: {
  initial?: Partial<Draft>; edit?: Edition; close: () => void; done?: (item: Edition) => void;
}) {
  useI18n();
  const toast = useToast(), confirm = useConfirm(), qc = useQueryClient();
  const [draft, setDraft] = useState(() => asDraft(initial));
  const [tags, setTags] = useState(draft.tags.join(", ")), [tools, setTools] = useState(draft.required_tools.join(", "));
  const [busy, setBusy] = useState(false), [coverBusy, setCoverBusy] = useState(false);
  const [error, setError] = useState("");
  const key = useRef(""), dirty = useRef(false);
  const update = (data: Partial<Draft>) => {
    setDraft(old => ({...old, ...data}));
    dirty.current = true; key.current = "";
  };
  const attemptClose = async () => {
    if (!busy && (!dirty.current || await confirm({message: label("discard"), danger: true}))) close();
  };
  const split = (text: string) => [...new Set(text.split(/[,，]/).map(x => x.trim()).filter(Boolean))];
  async function save() {
    if (busy || coverBusy) return;
    const payload = asDraft({
      ...draft, required_tools: draft.kind === "skill" ? split(tools) : [],
      files: draft.kind === "skill" ? draft.files : [], tags: draft.kind === "prompt" ? split(tags) : [],
      negative: draft.kind === "prompt" ? draft.negative : "",
    });
    setError(""); setBusy(true);
    key.current ||= crypto.randomUUID();
    try {
      const item = edit
        ? await api.put<Edition>("/creative/" + edit.id, { revision: edit.revision, draft: payload })
        : await api.post<Edition>("/creative", { request_key: key.current, draft: payload });
      void qc.invalidateQueries({queryKey:["creative"]});
      void qc.invalidateQueries({queryKey:["composer-commands"]});
      toast.push(label(edit ? "updated" : "savedNew"), "success");
      done?.(item);
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : label("wrong"));
    } finally { setBusy(false); }
  }
  return <Modal open onClose={() => void attemptClose()} title={label(edit ? "editTitle" : "newTitle")}
    width={720} closeDisabled={busy} bodyClassName="min-h-0 flex flex-col">
    <form className="min-h-0 flex flex-col" onSubmit={e => { e.preventDefault(); e.stopPropagation(); void save(); }}>
      <div className="min-h-0 overflow-y-auto space-y-4 p-5 text-sm">
        <div className="flex flex-wrap gap-2">
          {kinds.map(kind => <Button key={kind} type="button" size="sm" disabled={!!edit && kind !== draft.kind}
            aria-pressed={kind === draft.kind} variant={kind === draft.kind ? "default" : "outline"}
            onClick={() => update({kind})}>{label(kind)}</Button>)}
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
          <label className="grid gap-1.5">{label("title")}
            <Input maxLength={120} autoFocus required value={draft.title} onChange={e => update({title:e.target.value})}/>
          </label>
          <div className="grid gap-1.5"><span>{label("category")}</span>
            <StudioSelect value={draft.category} aria-label={label("category")} onValueChange={category => update({category})}>
              {topics.map(topic => <option key={topic} value={topic}>{label("topic." + topic)}</option>)}
            </StudioSelect>
          </div>
        </div>
        <label className="grid gap-1.5">{label("description")}
          <Input maxLength={1000} value={draft.description} placeholder={label("descriptionHint")} onChange={e => update({description:e.target.value})}/>
        </label>
        <label className="grid gap-1.5">{label(draft.kind === "skill" ? "instructions" : "body")}
          <Textarea className="min-h-40 resize-y leading-relaxed" rows={7} required maxLength={20000} value={draft.body}
            onChange={e => update({body:e.target.value})}/>
          <span className="text-xs text-faint justify-self-end">{draft.body.length} / 20000</span>
        </label>
        {draft.kind === "prompt" && <>
          <label className="grid gap-1.5">{label("negative")}<Textarea rows={2} maxLength={6000} value={draft.negative}
            onChange={e => update({negative:e.target.value})}/></label>
          <label className="grid gap-1.5">{label("tags")}<Input value={tags} onChange={e => {setTags(e.target.value);update({});}}/></label>
        </>}
        {draft.kind === "skill" && <>
          <label className="grid gap-1.5">{label("tools")}<Input value={tools} onChange={e => {setTools(e.target.value);update({});}}/>
            <span className="text-xs text-muted-foreground">{label("toolsHint")}</span></label>
          {draft.files.map(file => <div className="flex items-center justify-between" key={file.path}>
            <span className="break-all">{file.path}</span>
            <Button type="button" size="icon" variant="ghost" aria-label={label("removeFile", {name:file.path})}
              onClick={() => update({files:draft.files.filter(f => f !== file)})}><X size={14}/></Button>
          </div>)}
        </>}
        <label className="grid gap-1.5">{label("example")}<Textarea rows={3} maxLength={3000} placeholder={label("exampleHint")}
          value={draft.example} onChange={e => update({example:e.target.value})}/></label>
        <details className="rounded-xl border border-border p-3">
          <summary className="cursor-pointer">{label("cover")}</summary>
          <div className="mt-3 space-y-3">
            <EffectCoverEditor value={draft.cover_image} onChange={cover_image => update({cover_image})} onBusyChange={setCoverBusy}/>
            <label className="grid gap-1.5">{label("videoLink")}
              <Input type="url" value={draft.sample_video} onChange={e => update({sample_video:e.target.value})}/></label>
          </div>
        </details>
      </div>
      <div className="border-t border-border px-5 py-4">
        {error && <p role="alert" className="text-sm text-danger mb-3">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex-1 min-w-36 text-xs text-muted-foreground">{label("private")}</span>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void attemptClose()}>{label("cancel")}</Button>
          <Button type="submit" disabled={busy || coverBusy || !draft.title.trim() || !draft.body.trim() || draft.body.length > 20000}>
            {edit ? <BookmarkPlus size={15}/> : <Plus size={15}/>}{label("save")}</Button>
        </div>
      </div>
    </form>
  </Modal>;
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
