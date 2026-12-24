import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronUp, Plus } from "lucide-react";
import { blobUrl, type Shot } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { useSceneDirectory } from "@/lib/use-scene-directory";
import { shotPickerGroups, plannedShotSeconds } from "@/lib/shot-sequence";
import { shotChoice } from "@/lib/shotLabels";
import type { Clip } from "@/lib/timeline-edit";
import type { ShotBatch } from "@/lib/timeline-shot-batch";
import { fromBoard } from "./film/camera";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { SearchField } from "./ui/search-field";
import { MediaImage } from "./MediaImage";
import "./timeline-shot-picker.css";

export function TimelineShotPicker({ project, shots, clips, busy, error, close, add, reset }: {
  project: string; shots: Shot[]; clips: Clip[]; busy: boolean; error?: string;
  close: () => void; add: (batch: ShotBatch) => void; reset: () => void;
}) {
  const { t, lang } = useI18n();
  const directory = useSceneDirectory(project);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(new Map<string, string>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [motion, setMotion] = useState(true);
  const [captions, setCaptions] = useState(false);
  const used = new Set(clips.map(clip => clip.shot_id));
  const { groups: sequence, current } = useMemo(() =>
    shotPickerGroups(shots, directory.data ?? [], clips.map(c => c.shot_id)), [shots, directory.data, clips]);
  const chosen = sequence.flatMap(group => group.shots.filter(s => selected.has(s.id)));
  const stale = selected.size !== chosen.length || chosen.some(s => selected.get(s.id) !== s.selected_generation_id);
  const search = query.trim().toLowerCase();
  const groups = sequence.map(({ id, scene, shots: group, scope, detached }) => {
    const sample = group[0];
    const source = [sample.novel_title, sample.chapter_title, sample.script_title]
      .filter((value, i, all) => value && all.indexOf(value) === i).join(" · ");
    const title = sample.scene_title || scene?.title || t("production:untitledSceneShots");
    const matches = group.filter(shot => shot.selected_generation_id &&
      (!search || [source, title, shot.title, shot.description, shot.code, shot.scene_code]
        .join(" ").toLowerCase().includes(search)));
    return { id, source, scope, detached, title, matches, missing: group.filter(shot => !shot.selected_generation_id).length };
  }).filter(group => group.matches.length);
  const remaining = 100 - clips.length;
  const over = selected.size > remaining;
  const scoped = !search && new Set(groups.map(g => g.scope)).size > 1;
  const available = groups
    .filter(g => !g.detached && (!scoped || g.scope === current))
    .flatMap(group => group.matches.filter(s => !used.has(s.id)));
  const pickLabel = search ? "editing:pickMatches" : !scoped ? "editing:pickRemaining"
    : available[0]?.chapter_id ? "editing:pickChapterRest" : "editing:pickScriptRest";
  const moves = chosen.filter(s => s.selected_preview?.type === "image" && fromBoard(s.storyboard)).length;
  const hasLines = chosen.some(s => typeof s.storyboard?.dialogue === "string" && s.storyboard.dialogue.trim());
  function toggle(rows: Shot[]) {
    const remove = rows.every(s => selected.has(s.id));
    const next = new Map(selected);
    for (const s of rows) {
      if (remove) next.delete(s.id);
      else if (s.selected_generation_id) next.set(s.id, s.selected_generation_id);
    }
    setSelected(next);
    reset();
  }
  function groupAction(rows: Shot[], label: string) {
    const free = rows.filter(s => !used.has(s.id));
    if (!free.length) return null;
    const all = free.every(s => selected.has(s.id));
    return <button type="button" className="cut-shot-group-action" disabled={busy || !directory.isSuccess}
      aria-pressed={all} onClick={() => toggle(free)}>
      {all ? <Check size={14}/> : <Plus size={14}/>}{label}
    </button>;
  }
  const scopes = new Map<string, Shot[]>();
  for (const group of groups) {
    if (!scopes.has(group.scope)) scopes.set(group.scope, []);
    scopes.get(group.scope)!.push(...group.matches);
  }
  return <Modal open width={790} title={t("editing:addAShot")} onClose={close} closeDisabled={busy}
    bodyClassName="cut-shot-picker">
    <div className="cut-shot-search">
      <SearchField label={t("interface:searchForCreativeSubjects")} placeholder={t("interface:searchByNameSceneOrChapter")}
        value={query} disabled={busy} onValueChange={setQuery} />
      {groupAction(available, t(pickLabel, { n: available.length }))}
    </div>
    <div className="cut-shot-groups">
      {directory.isError ? <Button variant="outline" onClick={() => void directory.refetch()}>{t("common:retry")}</Button> :
        !directory.data ? <p role="status">{t("common.loading")}</p> :
        !groups.length ? <p>{t("library:noMatchingShotsTryAnotherDescription")}</p> :
        groups.map((group, index) => {
          const scope = scopes.get(group.scope)!;
          const complete = !search && available.length > 0 && group.matches.every(shot => used.has(shot.id));
          const show = !complete || expanded.has(group.id);
          return <section key={group.id}>
            {group.source && (group.source !== group.title || scope.length > group.matches.length) &&
              groups[index - 1]?.scope !== group.scope &&
              <div className="cut-shot-scope">
                <span title={group.source}>{group.source}</span>
                {!search && scope.length > group.matches.length &&
                  groupAction(scope, t(group.matches[0].chapter_id ? "editing:pickChapter" : "editing:pickScript"))}
              </div>}
            <header>
              <strong title={group.title}>{group.title}</strong>
              {group.detached && <small>{t("writing:removedFromScript")}</small>}
              {!!group.missing && !search && <small>{t("editing:missingFrames", { n: group.missing })}</small>}
              {complete && <button type="button" className="cut-shot-group-action" aria-expanded={show}
                onClick={() => {
                  const open = new Set(expanded);
                  if (show) open.delete(group.id);
                  else open.add(group.id);
                  setExpanded(open);
                }}>
                {t("editing:inCutCount", { n: group.matches.length })}
                {show ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>}
              {groupAction(group.matches, t(search ? "editing:pickVisible" : "editing:pickScene"))}
            </header>
            {show && <div className="cut-shot-grid">
              {group.matches.map(shot => {
                const option = shotChoice(shot, lang);
                const hash = shot.selected_preview?.generation_id === shot.selected_generation_id ?
                  shot.selected_preview.blob_hash : null;
                return <button key={shot.id} type="button" disabled={busy}
                  aria-pressed={selected.has(shot.id)}
                  aria-label={t("interface:selectObjectDescriptionLabel", { description: option.description, label: option.label })}
                  title={[option.description, option.label, shot.description].filter(Boolean).join(" · ")}
                  onClick={() => toggle([shot])}>
                  <span className="cut-shot-thumb">
                    {hash && <MediaImage src={blobUrl(project, hash, "thumbnail")} deferUntilVisible alt="" />}
                    <i>{selected.has(shot.id) && <Check size={14}/>}</i>
                  </span>
                  <span className="cut-shot-name">{shot.title === t("production:shotOrdinal", { ordinal: shot.ordinal })
                    && shot.description ? shot.description : option.label}</span>
                  <small>
                    {t("production:shotOrdinalShotlabels", { ordinal: shot.ordinal })} · {plannedShotSeconds(shot) ?? 3}s
                    {used.has(shot.id) && " · " + t("editing:alreadyInCut")}
                  </small>
                </button>;
              })}
            </div>}
          </section>;
        })}
    </div>
    <footer>
      {(stale || over || error) && <p role="alert" className="text-danger">
        {stale ? t("editing:shotsChanged") : over ? t("editing:slotsLeft", { n: remaining }) : error}
      </p>}
      {(!!moves || hasLines) && <div className="cut-shot-options">
        {!!moves && <label><input type="checkbox" checked={motion} disabled={busy}
          onChange={e => { setMotion(e.target.checked); reset(); }} />{t("cinema:motionCarry", { n: moves })}</label>}
        {hasLines && <label><input type="checkbox" checked={captions} disabled={busy}
          onChange={e => { setCaptions(e.target.checked); reset(); }} />{t("editing:useDialogue")}</label>}
      </div>}
      <div className="cut-shot-summary">
        <span role="status">{t("editing:shotOrderHint")}</span>
        {selected.size > 0 && <Button variant="ghost" size="sm" disabled={busy}
          onClick={() => { setSelected(new Map()); reset(); }}>{t("production:clearSelection")}</Button>}
        <Button disabled={busy || stale || over || !chosen.length || !directory.isSuccess}
          onClick={() => add({ shots: chosen, captions: captions && hasLines, motion: motion && !!moves })}>
          {busy ? t("editing:adding") : t("editing:appendShots", { n: selected.size })}
        </Button>
      </div>
    </footer>
  </Modal>;
}
