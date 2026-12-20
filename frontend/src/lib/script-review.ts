import type { ScriptBlock } from "./api";

export type DraftBlock = ScriptBlock & { key: number };
export type ReviewKind = "heading" | "blank" | "empty" | "speaker" | "speakerInline" |
  "silent" | "duplicate" | "longLine" | "dense" | "unbroken" | "noAction";
export type Finding = {
  type: ReviewKind; key: number; evidence?: number; value?: number;
  suggestion?: { before?: ScriptBlock; replace?: ScriptBlock; after?: ScriptBlock };
};
export type Passage = { block: DraftBlock; text: string; speaker?: string };
export type ReadingLine = Passage & {
  speaker: string; scene: Pick<SceneBeat, "key" | "number" | "heading">;
  before?: Passage; after?: Passage;
};
export type SceneBeat = {
  key: number; heading?: string; number: number; size: number; spoken: number; lines: number;
  passages: Passage[];
  speakers: Map<string, { key: number; lines: number }>; notes: Finding[]; blocks: DraftBlock[];
};
export function lengthOf(text: string) {
  return Array.from(text.replace(/\s+/gu, "")).length;
}
function splitSentence(block: DraftBlock) {
  const candidates = Array.from(block.text.matchAll(/[。！？；.!?;][”’"」』]?(?:\s+|(?=[^\x00-\x7F]))/gu),
    match => (match.index ?? 0) + match[0].length);
  const middle = block.text.length / 2;
  const at = candidates.filter(n => n > middle / 2 && n < middle * 1.5)
    .sort((a,b) => Math.abs(a - middle) - Math.abs(b - middle))[0];
  if (!at) return;
  return {
    replace: { block_type: block.block_type, text: block.text.slice(0, at).trimEnd() },
    after: { block_type: block.block_type, text: block.text.slice(at).trimStart() },
  };
}

function checkScene(scene: SceneBeat) {
  const { blocks, notes } = scene;
  const first = blocks[0];
  if (!scene.number) notes.push({ type: "heading", key: first.key,
    suggestion: { before: { block_type: "scene_heading", text: "" } } });
  else if (!first.text.trim()) notes.push({ type: "blank", key: first.key });
  const body = blocks.filter(b => b.block_type !== "scene_heading" && b.text.trim());
  if (!body.length) {
    notes.push({ type: "empty", key: first.key, suggestion: { after: { block_type: "action", text: "" } } });
    return;
  }
  let cue: DraftBlock | undefined;
  let run = 0, actions = 0;
  const previousLines = new Map<string, number>();
  for (const [i, b] of body.entries()) {
    const text = b.text.trim();
    const size = lengthOf(text);
    if (b.block_type !== "character" && b.block_type !== "dialogue") {
      scene.passages.push({ block: b, text });
    }
    if (b.block_type === "character") {
      cue = b;
      let next = i + 1;
      while (body[next]?.block_type === "parenthetical") next++;
      if (body[next]?.block_type !== "dialogue") {
        notes.push({ type: "silent", key: b.key, suggestion: { after: { block_type: "dialogue", text: "" } } });
      }
    } else if (b.block_type === "dialogue") {
      scene.spoken += size;
      scene.lines++;
      run++;
      const inline = !cue && text.match(/^([\p{L}\p{M} ·.'’\-]{1,22})[：:]\s*(\S[\s\S]*)$/u);
      if (inline) {
        notes.push({ type: "speakerInline", key: b.key, suggestion: {
          before: { block_type: "character", text: inline[1].trim() },
          replace: { block_type: "dialogue", text: inline[2] },
        } });
      } else if (!cue) {
        notes.push({ type: "speaker", key: b.key, suggestion: { before: { block_type: "character", text: "" } } });
      }
      const name = cue?.text.trim() || (inline ? inline[1].trim() : "");
      scene.passages.push({ block: b, text: inline ? inline[2] : text, speaker: name || undefined });
      if (name) {
        const person = scene.speakers.get(name) ?? { key: cue?.key ?? b.key, lines: 0 };
        person.lines++;
        scene.speakers.set(name, person);
      }
      const normalized = name + "\n" + text.replace(/\s+/g, " ");
      const previous = previousLines.get(normalized);
      if (previous !== undefined && size >= 5) notes.push({ type: "duplicate", key: b.key, evidence: previous });
      previousLines.set(normalized, b.key);
      if (size >= 110) notes.push({ type: "longLine", key: b.key, value: size, suggestion: splitSentence(b) });
      if (run === 6) {
        // Insert the beat before the cue to keep the speaker and line together.
        notes.push({ type: "unbroken", key: cue?.key ?? b.key, value: run,
          suggestion: { before: { block_type: "action", text: "" } } });
      }
    } else if (b.block_type !== "parenthetical") {
      cue = undefined;
      run = 0;
      if (b.block_type === "action") {
        actions++;
        if (size >= 160) notes.push({ type: "dense", key: b.key, value: size, suggestion: splitSentence(b) });
      }
    }
    if (b.block_type !== "character" && b.block_type !== "transition") scene.size += size;
  }
  if (!actions && scene.lines > 0 && scene.lines < 6) {
    notes.push({ type: "noAction", key: body[0].key, suggestion: { before: { block_type: "action", text: "" } } });
  }
}

export function reviewScript(blocks: DraftBlock[]) {
  const beats: SceneBeat[] = [];
  let number = 0;
  for (const b of blocks) {
    const heading = b.block_type === "scene_heading";
    if (!heading && !b.text.trim() && !beats.length) continue;
    if (heading || !beats.length) {
      if (heading) number++;
      beats.push({ key: b.key, number, heading: heading ? b.text.trim() : undefined, blocks: [],
        notes: [], size: 0, spoken: 0, lines: 0, speakers: new Map(), passages: [] });
    }
    beats[beats.length - 1].blocks.push(b);
  }
  for (const scene of beats) checkScene(scene);
  return beats;
}

// Exact cue names only. Do not infer who's speaking from an action block,
// merge similar names or carry context across a scene boundary.
export function dialogueBySpeaker(beats: SceneBeat[]) {
  const cast = new Map<string, ReadingLine[]>();
  for (const { key, heading, number, passages } of beats) {
    const scene = { key, heading, number };
    passages.forEach((line, i) => {
      if (!line.speaker) return;
      const lines = cast.get(line.speaker) ?? [];
      lines.push({ ...line, speaker: line.speaker, scene, before: passages[i - 1], after: passages[i + 1] });
      cast.set(line.speaker, lines);
    });
  }
  return cast;
}

// Replace only the utterance. Keep an inline speaker prefix, spacing and
// the source block's stable identity, even when the line repeats the name.
export function revisedLine(line: ReadingLine, words: string) {
  const { text } = line.block;
  const at = text.lastIndexOf(line.text);
  if (at < 0 || !words.trim() || words.trim() === line.text) return text;
  return text.slice(0, at) + words.trim() + text.slice(at + line.text.length);
}

export function matchingLines(lines: ReadingLine[], query: string) {
  const term = query.trim().toLowerCase();
  return term ? lines.filter(line =>
    line.text.toLowerCase().includes(term) || line.scene.heading?.toLowerCase().includes(term)) : lines;
}
