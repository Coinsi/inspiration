/// <reference lib="es2022.intl" />
// Time in milliseconds, positions in UTF-16 offsets (also used by Markdown).
// A source update is a complete, replaceable snapshot, never an append event.
const FIRST_PACKET_HOLD = 140;
const FINAL_CATCH_UP = 280;
const INITIAL_GAP = 0.5;
const MIN_RATE = 5;
const MAX_DELAY = 0.76;
const SOFT_BACKLOG = 36;

export class StreamPace {
  position = 0;
  private size = 0;
  private gap = INITIAL_GAP;
  private lastOffer?: number;
  private lastFrame = 0;
  private holdUntil = 0;
  private end?: number;
  private rate = MIN_RATE;

  offer(size: number, now: number, final: boolean) {
    const changed = size !== this.size;
    if (changed) {
      if (this.lastOffer !== undefined) {
        const interval = Math.max(0.1, Math.min(0.9, (now - this.lastOffer) / 1000));
        this.gap = 0.65 * this.gap + 0.35 * interval;
      } else if (size < 4) {
        this.holdUntil = now + FIRST_PACKET_HOLD;
      }
      if (this.position >= this.size) this.lastFrame = now;
      if (size >= 4) this.holdUntil = 0;
      this.size = size;
      this.lastOffer = now;
      const backlog = size - this.position;
      // Match recent inter-arrival times. Drain large bursts quickly, but
      // don't burn through an entire slow packet in its first few frames.
      this.rate = Math.max(MIN_RATE, backlog / Math.min(MAX_DELAY, this.gap * 1.09),
        (backlog - SOFT_BACKLOG) / 0.34);
    }
    if (final && this.end === undefined) this.end = now + FINAL_CATCH_UP;
  }

  advance(now: number) {
    const dt = Math.max(0, now - this.lastFrame);
    this.lastFrame = now;
    if (this.end === undefined && now < this.holdUntil) return 0;
    const left = this.size - this.position;
    let step = dt * this.rate / 1000;
    if (this.end !== undefined) {
      step = now >= this.end ? left : Math.max(step, left * dt / (this.end - now + dt));
    }
    this.position = Math.min(this.size, this.position + step);
    return Math.floor(this.position);
  }
}

export type Ink = "prose" | "title" | "literal" | "prompt";
export type Unit = { end: number; effect: "blur" | "rise" | "edge" | "ink" };

const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const closing = /^[，。；：、！？）》」』】”’…,.!?;:)\]}]$/u;
const latin = /^[\p{Script=Latin}\p{Number}_'’-]+$/u;
const delimiter = /[，。；：、！？,.;:!?\n]/u;

// Only segment the newly arriving tail. Preserve composed characters, emoji
// sequences, closing punctuation, and compact Latin words as a single unit.
export function units(value: string, kind: Ink, offset = 0): Unit[] {
  const parts: Unit[] = [];
  const effect = kind === "title" ? "rise" : kind === "literal" ? "ink"
    : kind === "prompt" ? "edge" : "blur";
  const graphemes = segmenter ? Array.from(segmenter.segment(value), item => item.segment)
    : Array.from(value);
  let end = offset;
  let word = false;
  let wordSize = 0;
  const phrase = kind === "title" || (kind === "prose" && offset + value.length >= 100);
  for (const char of graphemes) {
    end += char.length;
    const previous = parts[parts.length - 1];
    const isWord = latin.test(char);
    if (previous && kind !== "literal" && (closing.test(char) ||
      (isWord && word && wordSize < 22) || /^\s+$/u.test(char))) {
      previous.end = end;
    } else {
      parts.push({ end, effect });
      wordSize = 0;
    }
    word = isWord;
    wordSize++;
  }
  if (!phrase || /(?:https?:\/\/|\d[,.]\d)/u.test(value)) return parts;
  // Reveal short, complete clauses together. Never hold a long unpunctuated
  // paragraph, data, or an address waiting for a separator.
  const result: Unit[] = [];
  let start = 0;
  for (let i = 0; i < parts.length; i++) {
    const left = i ? parts[i - 1].end - offset : 0;
    if (!delimiter.test(value.slice(left, parts[i].end - offset)) &&
        !(kind === "title" && i === parts.length - 1)) continue;
    const length = parts[i].end - (start ? parts[start - 1].end : offset);
    if (length <= (kind === "title" ? 42 : 18)) result.push(parts[i]);
    else result.push(...parts.slice(start, i + 1));
    start = i + 1;
  }
  return result.concat(parts.slice(start));
}

/** One clock for all visible replies and wait indicators, released while idle. */
type Frame = (now: number) => boolean;
const players = new Set<Frame>();
let handle: number | undefined;
function draw(now: number) {
  for (const player of players) if (!player(now)) players.delete(player);
  handle = players.size ? requestAnimationFrame(draw) : undefined;
}

export function animate(player: Frame) {
  players.add(player);
  if (handle === undefined) handle = requestAnimationFrame(draw);
  return () => {
    players.delete(player);
    if (!players.size && handle !== undefined) {
      cancelAnimationFrame(handle);
      handle = undefined;
    }
  };
}
