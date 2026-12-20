import { useMemo, useState } from "react";
import { ArrowUpRight, Check, LocateFixed, MessageSquareText, RotateCcw, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { ScriptBlock } from "@/lib/api";
import { dialogueBySpeaker, reviewScript, type DraftBlock, type Finding } from "@/lib/script-review";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { DialogueRead } from "./DialogueRead";
import "./script-review.css";

interface Options {
  blocks: DraftBlock[];
  title: string;
  active?: number;
  locked: boolean;
  close: () => void;
  jump: (block: DraftBlock) => void;
  discuss: (instruction: string, focus?: DraftBlock, scene?: boolean) => void;
  change: (blocks: DraftBlock[]) => void;
  create: (block: ScriptBlock) => DraftBlock;
}

type Patch = NonNullable<Finding["suggestion"]>;
const slots = ["before", "replace", "after"] as const;

function Suggestion({ note, block, locked, apply, jump, discuss, ignore }: {
  note: Finding; block: DraftBlock; locked: boolean;
  apply: (next: Patch) => void; jump: (key: number) => void;
  discuss: (instruction: string) => void; ignore: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Patch>();
  const reason = t("cinema:flag." + note.type, { value: note.value });
  const hint = t("cinema:hint." + note.type);
  const valid = draft && slots.every(k => !draft[k] || !!draft[k]!.text.trim()) && (
    !!draft.before || !!draft.after || !!draft.replace && draft.replace.text !== block.text
  );
  return <article className="script-note">
    <div className="script-note-heading">
      <h4>{reason}</h4>
      {!draft && <button type="button" onClick={ignore} title={t("cinema:later")} aria-label={t("cinema:later")}><X size={15} /></button>}
    </div>
    <p>{hint}</p>
    {block.text && <blockquote>
      <small>{t("se.bt." + block.block_type)}</small>
      <span>{block.text}</span>
    </blockquote>}
    {draft ? <div className="script-proposal">
      {slots.map(k => {
        const next = draft[k];
        if (!next) return null;
        const where = k === "before" ? "insertBefore" : k === "after" ? "insertAfter" : "afterNote";
        return <label key={k}>
          <span>{t("cinema:" + where)} · {t("se.bt." + next.block_type)}</span>
          <textarea rows={next.block_type === "character" ? 1 : 3} value={next.text} placeholder={t("se.bt." + next.block_type)}
            onChange={e => setDraft({ ...draft, [k]: { ...next, text: e.target.value } })} />
        </label>;
      })}
      <div className="script-note-buttons">
        <Button variant="ghost" size="sm" onClick={() => setDraft(undefined)}>{t("cinema:cancel")}</Button>
        <Button size="sm" disabled={locked || !valid} onClick={() => apply(draft)}><Check size={14} />{t("cinema:acceptNote")}</Button>
      </div>
    </div> : <div className="script-note-buttons">
      <Button variant="ghost" size="sm" onClick={() => jump(block.key)}><LocateFixed size={14} />{t("cinema:reveal")}</Button>
      {note.evidence !== undefined && <Button variant="ghost" size="sm" onClick={() => jump(note.evidence!)}>{t("cinema:earlier")}</Button>}
      {block.id && block.text.trim() && <Button variant="ghost" size="sm" disabled={locked}
        onClick={() => discuss(t("cinema:promptNote", { reason, hint }))}><MessageSquareText size={14} />{t("cinema:askNote")}</Button>}
      <Button variant="outline" size="sm" disabled={locked}
        onClick={() => setDraft(note.suggestion ?? { replace: { block_type: block.block_type, text: block.text } })}>
        {t(note.suggestion ? "cinema:tryNote" : "cinema:editNote")}
      </Button>
    </div>}
  </article>;
}

export function ScriptReview({ blocks, title, active, locked, close, jump, discuss, change, create }: Options) {
  const { t } = useI18n();
  const beats = useMemo(() => reviewScript(blocks), [blocks]);
  const [selected, setSelected] = useState(() => active ?? beats.find(b => b.notes.length)?.key);
  const [filter, setFilter] = useState("");
  const [reading, setReading] = useState(false);
  const [voice, setVoice] = useState("");
  const [undo, setUndo] = useState<{ original: DraftBlock[]; next: DraftBlock[] }>();
  const [ignored, setIgnored] = useState<string[]>([]);
  const byKey = new Map(blocks.map(b => [b.key, b]));
  const cast = useMemo(() => dialogueBySpeaker(beats), [beats]);
  const characters = new Set(cast.keys());
  const name = characters.has(filter) ? filter : "";
  const visible = name ? beats.filter(b => b.speakers.has(name)) : beats;
  const current = visible.find(b => b.key === selected) ?? visible[0];
  const max = beats.reduce((length, b) => Math.max(length, b.size), 1);
  const keyOf = (n: Finding) => n.key + "-" + n.type;
  const notes = current?.notes.filter(n => !ignored.includes(keyOf(n))) ?? [];
  const heading = (scene: typeof current) => scene.heading || t(scene.number ? "cinema:emptyHeading" : "cinema:missingHeading");

  function apply(key: number, patch: Patch) {
    const block = byKey.get(key);
    if (!block || locked) return;
    const pieces = [
      ...(patch.before ? [create(patch.before)] : []),
      patch.replace ? { ...block, text: patch.replace.text } : block,
      ...(patch.after ? [create(patch.after)] : []),
    ];
    const next = blocks.flatMap(b => b.key === key ? pieces : [b]);
    if (patch.before?.block_type === "scene_heading") setSelected(pieces[0].key);
    setUndo({ original: blocks, next });
    change(next);
  }
  const status = undo && blocks === undo.next ? <div role="status">
    {t("cinema:adopted")}
    <Button size="sm" variant="ghost" disabled={locked} onClick={() => { change(undo.original); setUndo(undefined); }}>
      <RotateCcw size={13} />{t("cinema:undoNote")}
    </Button>
  </div> : null;
  const actor = cast.has(voice) ? voice : name || current?.speakers.keys().next().value || [...characters][0];
  const menu = !!cast.size && <div className="review-mode" role="group" aria-label={t("cinema:doctor")}>
    <button type="button" aria-pressed={!reading} onClick={() => setReading(false)}>{t("cinema:reviewNotes")}</button>
    <button type="button" aria-pressed={reading} onClick={() => {
      if (name) setVoice(name);
      setReading(true);
    }}>{t("cinema:readRole")}</button>
  </div>;
  const panel = current && current.blocks.find(b => b.text.trim() && b.id);
  return <Modal open onClose={close} title={t("cinema:doctor") + " · " + title} width={1040} bodyClassName="script-review-scroll">
    {!current ? <p className="p-8">{t("cinema:waitingForText")}</p> : <div className="script-review">
      {reading && actor ? <DialogueRead key={actor} actor={actor} cast={cast} menu={menu} status={status}
        select={setVoice} locked={locked} jump={jump} discuss={discuss}
        revise={(key, text) => apply(key, { replace: { block_type: "dialogue", text } })} /> : <>
      <aside>
        {menu}
        <h3>{t("cinema:sceneRoute")}</h3>
        <div className="script-beat-key" title={t("cinema:sceneRouteHint")}>
          <span>{t("cinema:cueActions")}</span><span>{t("cinema:cueWords")}</span>
        </div>
        <nav aria-label={t("cinema:sceneRoute")}>{visible.map(scene => {
          const count = scene.notes.filter(n => !ignored.includes(keyOf(n))).length;
          return <button type="button" key={scene.key} aria-current={scene.key === current.key ? "location" : undefined}
            onClick={() => setSelected(scene.key)} title={heading(scene) + " · " + t("cinema:doctorMetric", { size: scene.size, lines: scene.lines })}>
            <span className="script-beat">
              <b>{String(scene.number).padStart(2, "0")}</b>
              <span>{heading(scene)}</span>
              {count > 0 && <small aria-label={t("cinema:countNotes", { count })}>{count}</small>}
            </span>
            <span className="script-bar">
              <i style={{ width: 100 * (scene.size - scene.spoken) / max + "%" }} />
              <i style={{ width: 100 * scene.spoken / max + "%" }} />
            </span>
          </button>;
        })}</nav>
        {!!characters.size && <div className="script-cast">
          <h4 title={t("cinema:castHint")}>{t("cinema:crossScene")}</h4>
          <div>
            <button type="button" aria-pressed={!name} onClick={() => setFilter("")}>{t("cinema:allNotes")}</button>
            {[...characters].map(actor => <button type="button" key={actor} aria-pressed={name === actor}
              onClick={() => setFilter(name === actor ? "" : actor)}>{actor}</button>)}
          </div>
          {name && <button className="script-ask" type="button" disabled={locked}
            onClick={() => discuss(t("cinema:promptCharacter", { title, character: name }))}>
            {t("cinema:askCharacter")}<ArrowUpRight size={14} />
          </button>}
        </div>}
      </aside>
      <div className="script-report" key={current.key}>
        <div className="script-report-status">
          {status ?? <p>{t("cinema:localRules")}</p>}
          <details><summary>{t("cinema:inspectRules")}</summary><p>{t("cinema:rulesInfo")}</p></details>
        </div>
        <div className="script-report-head">
          <h3>{heading(current)}</h3>
          <button type="button" onClick={() => jump(current.blocks[0])}><LocateFixed size={14} />{t("cinema:firstScene")}</button>
        </div>
        <div className="script-summary">
          <span>{t("cinema:doctorMetric", { size: current.size, lines: current.lines })}</span>
          {current.size > 0 && <span>{t("cinema:dialogueMetric", { percent: Math.round(current.spoken / current.size * 100) })}</span>}
          {panel && <button type="button" className="script-ask" disabled={locked}
            onClick={() => discuss(t("cinema:promptReview", { title: heading(current) }), panel, true)}>
            {t("cinema:sceneAsk")}<ArrowUpRight size={14} />
          </button>}
        </div>
        {!!current.speakers.size && <div className="script-talkers">
          {[...current.speakers].map(([actor, info]) => <button key={actor} type="button" onClick={() => jump(byKey.get(info.key)!)}>
            {t("cinema:speaking", { name: actor, count: info.lines })}
          </button>)}
        </div>}
        {notes.map(note => <Suggestion key={keyOf(note)} note={note} block={byKey.get(note.key)!} locked={locked}
          ignore={() => setIgnored(old => [...old, keyOf(note)])} apply={patch => apply(note.key, patch)}
          jump={key => jump(byKey.get(key)!)} discuss={text => discuss(text, byKey.get(note.key)!)} />)}
        {!notes.length && <div className="script-note-clear">
          <Check size={22} /><strong>{t("cinema:allClear")}</strong><span>{t("cinema:clearHint")}</span>
        </div>}
        {!!ignored.length && <Button size="sm" variant="ghost" onClick={() => setIgnored([])}>
          {t("cinema:dismissed", { count: ignored.length })}
        </Button>}
      </div>
      </>}
    </div>}
  </Modal>;
}
