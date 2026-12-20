import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, Check, Columns2, LocateFixed, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import { matchingLines, revisedLine, type DraftBlock, type Passage, type ReadingLine } from "@/lib/script-review";
import "./dialogue-read.css";

type Props = {
  actor: string; cast: Map<string, ReadingLine[]>; locked: boolean; menu: ReactNode; status: ReactNode;
  select: (name: string) => void; jump: (block: DraftBlock) => void;
  discuss: (prompt: string, block?: DraftBlock) => void;
  revise: (key: number, text: string) => void;
};

const number = (n: number) => String(n).padStart(2, "0");
const clip = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("") + "…";
};

export function DialogueRead({ actor, cast, locked, menu, status, select, jump, discuss, revise }: Props) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [context, setContext] = useState(false);
  const [picked, setPicked] = useState<number[]>([]);
  const [draft, setDraft] = useState<{ key: number; words: string }>();
  const report = useRef<HTMLDivElement>(null);
  const lines = cast.get(actor)!;
  const found = matchingLines(lines, query);
  const scenes = new Set(lines.map(line => line.scene.key)).size;
  // The order of the draft wins over click order.
  const chosen = lines.filter(line => picked.includes(line.block.key));
  const compare = chosen.length === 2;
  const first = chosen[0], second = chosen[1];
  const indices = new Map(lines.map((l, i) => [l.block.key, i + 1]));
  const nameOf = (line: ReadingLine) => line.scene.heading ||
    t(line.scene.number ? "cinema:emptyHeading" : "cinema:missingHeading");
  const nearby = (passage: Passage) =>
    (passage.speaker || t("se.bt." + passage.block.block_type)) + " · " + passage.text;
  const label = (line: ReadingLine) => t("cinema:readLine", { n: indices.get(line.block.key) });

  useEffect(() => {
    if (!compare) return;
    const el = report.current;
    if (!el) return;
    el.scrollTop = 0;
    el.closest(".script-review-scroll")?.scrollTo({ top: 0 });
    el.querySelector<HTMLButtonElement>(".read-back")?.focus({ preventScroll: true });
  }, [compare]);

  function returnToList() {
    setPicked([]);
    setDraft(undefined);
    const id = picked[picked.length - 1];
    requestAnimationFrame(() => {
      const el = report.current?.querySelector<HTMLButtonElement>('[data-line-key="' + id + '"]');
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "nearest" });
    });
  }
  function ask() {
    const samples = chosen.map(line => [
      number(line.scene.number) + " · " + clip(nameOf(line), 80) + " · " + label(line),
      line.before && t("cinema:readBefore") + " · " + clip(nearby(line.before), 120),
      actor + " · " + clip(line.text, 440),
      line.after && t("cinema:readAfter") + " · " + clip(nearby(line.after), 120),
    ].filter(Boolean).join("\n"));
    discuss([t("cinema:readPrompt", { name: actor }), ...samples].join("\n\n"), second.block);
  }
  function quotes(line: ReadingLine, show: boolean) {
    return <>
      {show && line.before && <span className="read-context">{nearby(line.before)}</span>}
      <span className="read-words">{line.text}</span>
      {show && line.after && <span className="read-context">{nearby(line.after)}</span>}
    </>;
  }
  return <>
    <aside className="read-cast">
      {menu}
      <h3>{t("cinema:readCast")}</h3>
      <div className="read-actors">
        {[...cast].map(([person, entries]) => <button key={person} type="button"
          aria-pressed={person === actor} onClick={() => select(person)}>
          <span>{person}</span><small>{t("cinema:readCount", { count: entries.length })}</small>
        </button>)}
      </div>
      <p>{t("cinema:readNote")}</p>
    </aside>
    <div className="script-report read-report" ref={report}>
      <div className="read-top">
        <div>
          <h3>{actor}</h3>
          <span>{t("cinema:readSummary", { n: scenes, lines: lines.length })}</span>
        </div>
        {compare ? <Button size="sm" className="read-back" variant="outline" onClick={returnToList}>
          <ArrowLeft size={14} />{t("cinema:readBack")}
        </Button> : lines.length > 1 && <Button size="sm" className="read-bookends" variant="outline"
          onClick={() => setPicked([lines[0].block.key, lines[lines.length - 1].block.key])}>
          <Columns2 size={14} />{t("cinema:readBookends")}
        </Button>}
      </div>
      {status && <div className="script-report-status">{status}</div>}
      {compare ? <>
        <div className="read-pair">
          {chosen.map(line => <section key={line.block.key}>
            <small>{label(line)}</small>
            <h4>{number(line.scene.number)} · {nameOf(line)}</h4>
            <div>{quotes(line, true)}</div>
            <button type="button" className="read-link" onClick={() => jump(line.block)}>
              <LocateFixed size={14} />{t("cinema:reveal")}
            </button>
          </section>)}
        </div>
        {!draft ? <div className="read-actions">
          <Button size="sm" variant="outline" disabled={locked} onClick={() => setDraft({
            key: second.block.key, words: second.text,
          })}>{t("cinema:readTry")}</Button>
          <Button size="sm" disabled={locked} onClick={ask}>
            <ArrowUpRight size={15} />{t("cinema:askNote")}
          </Button>
          <small>{t("cinema:readAssistant")}</small>
        </div> : draft.key === second.block.key && <div className="script-proposal read-write">
          <label>
            <span>{t("cinema:readTry")} · {label(second)}</span>
            <textarea rows={3} value={draft.words} autoFocus onChange={e => setDraft({ ...draft, words: e.target.value })} />
          </label>
          <div className="script-note-buttons">
            <Button size="sm" variant="ghost" onClick={() => setDraft(undefined)}>{t("cinema:cancel")}</Button>
            <Button size="sm" disabled={locked || revisedLine(second, draft.words) === second.block.text} onClick={() => {
              revise(second.block.key, revisedLine(second, draft.words));
              setDraft(undefined);
            }}><Check size={14} />{t("cinema:acceptNote")}</Button>
          </div>
        </div>}
      </> : <>
        <div className="read-tools">
          <label><Search size={15} /><input type="search" value={query} aria-label={t("cinema:readSearch")}
            placeholder={t("cinema:readSearch")} onChange={e => setQuery(e.target.value)} /></label>
          <button type="button" aria-pressed={context} onClick={() => setContext(!context)}>
            {t("cinema:readContext")}
          </button>
        </div>
        {first ? <div className="read-pin">
          <span role="status">{t("cinema:readPicked", { line: label(first) })}</span>
          <button type="button" aria-label={t("cinema:readClear")} onClick={() => setPicked([])}><X size={15} /></button>
        </div> : <p className="read-tip">{t(lines.length > 1 ? "cinema:readPick" : "cinema:readSolo")}</p>}
        {!found.length && <p role="status" className="read-no-match">{t("cinema:readEmpty")}</p>}
        <div className="read-lines">
          {found.map((line, i) => {
            const key = line.block.key, selected = picked.includes(key);
            return <section key={key}>
              {found[i - 1]?.scene.key !== line.scene.key && <h4>
                <b>{number(line.scene.number)}</b><span>{nameOf(line)}</span>
              </h4>}
              <div className="read-line" data-selected={selected || undefined}>
                <button type="button" className="read-quote" data-line-key={key}
                  title={t(lines.length > 1 ? "cinema:readCompare" : "cinema:reveal")}
                  aria-pressed={selected} onClick={() => lines.length === 1 ? jump(line.block) :
                    setPicked(selected ? [] : [...picked, key])}>
                  <span>{number(indices.get(key)!)}</span>
                  <span>{quotes(line, context)}</span>
                  {lines.length > 1 && <i>{selected ? <Check size={15} /> : t("cinema:readCompare")}</i>}
                </button>
                <button type="button" title={t("cinema:reveal")} className="read-locate"
                  aria-label={label(line) + " · " + t("cinema:reveal")} onClick={() => jump(line.block)}><LocateFixed size={15} /></button>
              </div>
            </section>;
          })}
        </div>
      </>}
    </div>
  </>;
}
