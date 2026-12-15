import { StreamPace, units, type Ink, type Unit } from "./stream-pace";

// A temporary projection for incomplete Markdown. Never store this string in
// the message cache, persist it, or use it for copy/retry.
export function pendingMarkdown(source: string) {
  const lines = source.split("\n");
  let fence = "";
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const marker = lines[i].match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
    if (!marker) continue;
    if (!fence) { fence = marker; start = i; }
    else if (marker.startsWith(fence) && lines[i].trim() === marker) fence = "";
  }
  if (fence) {
    // GFM closes the fence. Delay its empty shell and a partial closing fence.
    if (lines.length <= start + 2) return lines.slice(0, start).join("\n");
    if (/^ {0,3}(`{1,2}|~{1,2})$/.test(lines[lines.length - 1])) lines.pop();
    return lines.join("\n");
  }
  const tail = lines.pop() || "";
  // Hold a partial table header until we have a usable separator row.
  const previous = lines[lines.length - 1];
  const columns = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/);
  if (previous?.includes("|") && !lines[lines.length - 2]?.includes("|")
    && /^[\s|:-]*$/.test(tail) && (columns(previous).length !== columns(tail).length
      || !columns(tail).every(column => /^\s*:?-{3,}:?\s*$/.test(column)))) {
    lines.pop();
    return lines.join("\n");
  }
  if (/^\s*\|/.test(tail) && !previous?.includes("|")) return lines.join("\n");
  let line = tail
    .replace(/!?\[([^\]\n]*)\]\([^)]*$/u, "$1")
    .replace(/!?\[([^\]\n]*)$/u, "$1")
    .replace(/【\d{0,6}$/u, "")
    .replace(/^\s*(?:#{1,6}|[-+*]|\d+\.)\s*$/u, "");
  // Escaped delimiters and literal code do not open emphasis runs.
  const markers: string[] = [];
  for (const match of line.matchAll(/\\.|\x60+|\*{1,3}|_{1,3}/gu)) {
    const mark = match[0], i = match.index!;
    if (mark.startsWith("\\") || (mark[0] === "_" && /\w/.test(line[i - 1] || "") &&
      /\w/.test(line[i + mark.length] || ""))) continue;
    const last = markers[markers.length - 1];
    if (last === mark) markers.pop();
    else if (last?.startsWith("`")) continue;
    else if (i + mark.length === line.length) line = line.slice(0, i);
    else if (!/\s/.test(line[i + mark.length])) markers.push(mark);
  }
  return [...lines, line.trimEnd() + markers.reverse().join("")].join("\n");
}

type Tree = {
  type: string; tagName?: string; properties?: Record<string, unknown>;
  value?: string; children?: Tree[];
};

// Reuse the application's GFM parser. Only live text leaves are empty,
// React-owned containers whose text children are managed by the frame clock.
// No raw HTML, duplicated hidden answer, or Markdown parse per animation frame.
export function streamLeaves() {
  return (root: Tree) => {
    let at = 0;
    function walk(parent: Tree, mode: Ink) {
      const tag = parent.tagName || "";
      if (["pre", "code", "a", "table"].includes(tag)) mode = "literal";
      if (/^h[1-6]$/.test(tag)) mode = "title";
      if (tag === "blockquote") mode = "prompt";
      if (tag && /^(p|li|ul|ol|h[1-6]|pre|blockquote|table|tr|hr|br|img|code)$/.test(tag)) {
        parent.properties = { ...parent.properties, "data-stream-block": at };
      }
      parent.children = parent.children?.map(child => {
        if (child.type === "element") walk(child, mode);
        if (child.type !== "text" || !child.value || child.value === "\n") return child;
        const props = { "data-stream-ink": mode, "data-stream-value": child.value };
        at += child.value.length;
        return { type: "element", tagName: "span", properties: props, children: [] };
      });
    }
    walk(root, "prose");
  };
}

type Leaf = {
  node: HTMLElement; value: string; start: number; emitted: number;
  stops: Unit[]; next: number;
};
type Moving = { node: HTMLSpanElement; born: number };

function settle(node: HTMLSpanElement) {
  const previous = node.previousSibling;
  if (previous instanceof Text) {
    previous.appendData(node.textContent || "");
    node.remove();
  } else node.replaceWith(document.createTextNode(node.textContent || ""));
}

export class StreamPainter {
  private pace = new StreamPace();
  private shown = 0;
  private text = "";
  private leaves: Leaf[] = [];
  private blocks: HTMLElement[] = [];
  private moving: Moving[] = [];
  private final = false;
  private flushing = false;

  update(root: HTMLElement, final: boolean, prompt: boolean, now: number) {
    this.final = final;
    this.leaves = [];
    const nodes = Array.from(root.querySelectorAll<HTMLElement>("[data-stream-ink]"));
    const next = nodes.map(el => el.dataset.streamValue!).join("");
    // A corrected prefix, reconnect or a very long first snapshot is already
    // readable history. Never type the old text a second time.
    const replaced = !next.startsWith(this.text.slice(0, this.shown));
    if (replaced || (!this.text && next.length > 96)) {
      this.pace = new StreamPace();
      // An opening snapshot may start mid-emoji or a long-running stream.
      // Never split a grapheme just to animate the last few characters.
      this.shown = this.pace.position = next.length;
    }
    this.text = next;
    this.pace.offer(next.length, now, final);
    this.moving = this.moving.filter(item => root.contains(item.node));
    let start = 0;
    for (const node of nodes) {
      const value = node.dataset.streamValue!;
      const emitted = Math.min(value.length, Math.max(0, this.shown - start));
      const prefix = value.slice(0, emitted);
      if (node.textContent !== prefix) node.textContent = prefix;
      if (emitted < value.length) {
        const ink = node.dataset.streamInk as Ink;
        const kind = ink === "prose" && prompt ? "prompt" : ink;
        const stops = units(value.slice(emitted), kind, emitted);
        this.leaves.push({ node, value, start, emitted, stops, next: 0 });
      }
      start += value.length;
    }
    this.blocks = Array.from(root.querySelectorAll<HTMLElement>("[data-stream-block]"))
      .filter(el => (el.hidden = Number(el.dataset.streamBlock) >= this.shown));
  }

  draw(now: number, done: () => void) {
    const front = this.pace.advance(now);
    // Once an effect has cleared, merge it into the leaf's single text node.
    while (this.moving.length && now - this.moving[0].born >= 500) {
      settle(this.moving.shift()!.node);
    }
    while (this.leaves.length) {
      const leaf = this.leaves[0];
      const { node, start, stops, value } = leaf;
      let effect: Unit["effect"] | undefined;
      let end = leaf.emitted;
      while (leaf.next < stops.length && start + stops[leaf.next].end <= front) {
        const stop = stops[leaf.next++];
        end = stop.end;
        effect = stop.effect;
      }
      if (end > leaf.emitted) {
        const span = document.createElement("span");
        span.className = "stream-unit stream-" + effect;
        span.textContent = value.slice(leaf.emitted, end);
        node.appendChild(span);
        this.moving.push({ node: span, born: now });
        this.shown = start + end;
        leaf.emitted = end;
      }
      if (end !== value.length) break;
      this.leaves.shift();
    }
    while (this.blocks.length && Number(this.blocks[0].dataset.streamBlock) < this.shown) {
      this.blocks.shift()!.hidden = false;
    }
    if (this.final && !this.leaves.length) {
      if (!this.flushing) done();
      this.flushing = true;
      return false;
    }
    return this.leaves.length > 0 || this.moving.length > 0;
  }
}
