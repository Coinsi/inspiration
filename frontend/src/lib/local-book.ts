import { message as uiText } from "./localization";
import EpubWorker from "./epub-reader.worker?worker&inline";

export type BookPage = {
  key: string;
  title: string;
  content: string;
  partial?: boolean;
};
export type LocalBook = {
  title: string;
  length: number;
  first: number;
  openingPages: BookPage[];
  read: (index: number, maxBytes?: number) => Promise<BookPage[]>;
  finishIndex?: (changed: () => void) => Promise<void>;
};
const heading =
  /^\s*(?:第\s*[\d〇零一二三四五六七八九十百千万两]+\s*[章回节卷].{0,100}|Chapter\s+\d+\b.{0,100}|(?:序章|序言|楔子|引子|尾声|后记|终章|番外(?:[一二三四五六七八九十\d]+)?)(?:[\s：:·—（(].{0,80})?)\s*$/i;
const stem = (file: File) => file.name.replace(/\.[^.]+$/, "") || file.name;
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function paragraphs(root: Element, section: number): BookPage[] {
  const pages: BookPage[] = [];
  let title = "",
    lines: string[] = [];
  const flush = () => {
    if (title || lines.length)
      pages.push({
        key: section + 1 + "." + (pages.length + 1),
        title,
        content: lines.join("\n\n"),
      });
    lines = [];
  };
  const visit = (el: Element) => {
    const tag = el.localName.toLowerCase();
    if (["style", "script", "nav"].includes(tag)) return;
    if (
      !el.childElementCount ||
      ["p", "h1", "h2", "h3", "li", "blockquote"].includes(tag)
    ) {
      const value = el.textContent?.trim();
      if (!value) return;
      if (tag === "h1" || tag === "h2" || heading.test(value)) {
        flush();
        title = value;
      } else lines.push(value);
      return;
    }
    for (const child of el.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) visit(child as Element);
      else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim())
        lines.push(child.textContent.trim());
    }
  };
  visit(root);
  flush();
  return pages;
}

async function epub(file: File, signal: AbortSignal): Promise<LocalBook> {
  const worker = new EpubWorker();
  let serial = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  function stop(error: Error) {
    worker.terminate();
    for (const promise of pending.values()) promise.reject(error);
    pending.clear();
  }
  const abort = () => stop(new DOMException(uiText("writing:closed"), "AbortError"));
  signal.addEventListener("abort", abort, { once: true });
  worker.onerror = () => stop(Error(uiText("writing:unableToOpenTheManuscript")));
  worker.onmessage = ({ data }) => {
    const promise = pending.get(data.id);
    if (promise) {
      pending.delete(data.id);
      if (data.error) promise.reject(Error(data.error));
      else promise.resolve(data.result);
    }
  };
  function request<T>(message: { file: File } | { index: number }) {
    signal.throwIfAborted();
    const id = ++serial;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ ...message, id });
    });
  }
  try {
    const info = await request<{
      title: string;
      first: number;
      length: number;
      xml: string;
    }>({ file });
    let last = -1,
      cached: BookPage[] = [];
    const read = async (index: number) => {
      if (index === last) return cached;
      const data =
        info.xml && index === info.first
          ? info.xml
          : await request<string>({ index });
      if (index === info.first) info.xml = "";
      const doc = new DOMParser().parseFromString(data, "application/xml");
      if (doc.getElementsByTagName("parsererror").length)
        throw Error(uiText("writing:bookPageFormatIsAbnormal"));
      const body = doc.getElementsByTagNameNS("*", "body")[0];
      const pages = body ? paragraphs(body, index) : [];
      last = index;
      cached = pages;
      return pages;
    };
    for (const start of new Set([info.first, 0])) {
      for (let i = start; i < info.length; i++) {
        const openingPages = await read(i);
        if (openingPages.some((ch) => ch.content.trim()))
          return {
            title: info.title || stem(file),
            length: info.length,
            first: i,
            openingPages,
            read,
          };
      }
    }
    throw Error(uiText("writing:theBookContainsNoReadableText"));
  } catch (error) {
    abort();
    throw error;
  }
}

function encodingOf(sample: Uint8Array) {
  if (sample[0] === 255 && sample[1] === 254) return "utf-16le";
  if (sample[0] === 254 && sample[1] === 255) return "utf-16be";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
    return "utf-8";
  } catch {
    return "gb18030";
  }
}

// Index byte offsets, retaining only titles. Opening a section reads the original
// File slice. Even a long line without a newline can display its first screen.
async function plain(file: File, signal: AbortSignal): Promise<LocalBook> {
  const sample = new Uint8Array(await file.slice(0, 32768).arrayBuffer());
  const encoding = encodingOf(sample);
  const decoder = new TextDecoder(encoding);
  const stride = encoding.startsWith("utf-16") ? 2 : 1;
  const be = encoding === "utf-16be";
  const markdown = /\.(md|markdown)$/i.test(file.name);
  const chapters: { start: number; end: number; title: string }[] = [];
  let cursor = 0,
    start = 0,
    accumulated = new Uint8Array(0),
    title = "",
    seen = false,
    prevCR = false;
  let scannedTo = 0,
    storyTitle = "";
  function finishLine(end: number, after: number, bytes: Uint8Array) {
    const short = end - start <= 1024 || (markdown && bytes[0] === 35);
    const line = short ? decoder.decode(bytes).trim() : "";
    const md = markdown && /^(#{1,3})\s+(.*)$/.exec(line);
    if (
      md &&
      md[1] === "#" &&
      !storyTitle &&
      !chapters.length &&
      !seen &&
      !title
    ) {
      storyTitle = md[2].trim();
      cursor = after;
    } else if (md || (!markdown && short && heading.test(line))) {
      if (title || seen) chapters.push({ start: cursor, end: start, title });
      cursor = after;
      title = md ? md[2].trim() : line;
      seen = false;
    } else if (line || !short) seen = true;
  }
  function scan(bytes: Uint8Array) {
    const offset = scannedTo;
    let fragment = 0;
    const prefix = (end: number) => {
      const remaining = Math.max(0, 1024 - accumulated.length);
      if (!accumulated.length)
        return bytes.subarray(fragment, Math.min(end, fragment + remaining));
      const joined = new Uint8Array(
        accumulated.length + Math.min(end - fragment, remaining),
      );
      joined.set(accumulated);
      joined.set(
        bytes.subarray(fragment, fragment + joined.length - accumulated.length),
        accumulated.length,
      );
      return joined;
    };
    for (let p = 0; p + stride <= bytes.length; p += stride) {
      const val =
        stride === 1
          ? bytes[p]
          : be
            ? bytes[p] * 256 + bytes[p + 1]
            : bytes[p] + bytes[p + 1] * 256;
      if (val === 10 && prevCR) {
        if (cursor === offset + p) cursor += stride;
        start = offset + p + stride;
        fragment = p + stride;
      } else if (val === 10 || val === 13) {
        finishLine(offset + p, offset + p + stride, prefix(p));
        accumulated = new Uint8Array(0);
        start = offset + p + stride;
        fragment = p + stride;
      }
      prevCR = val === 13;
    }
    accumulated = new Uint8Array(prefix(bytes.length));
    scannedTo += bytes.length;
    if (scannedTo === file.size && start < scannedTo)
      finishLine(scannedTo, scannedTo, accumulated);
  }
  scan(sample);
  const length = () =>
    chapters.length + (title || seen || start < scannedTo ? 1 : 0);
  let indexing: Promise<void> | undefined;
  const book: LocalBook = {
    get title() {
      return storyTitle || stem(file);
    },
    get length() {
      return length();
    },
    first: 0,
    openingPages: [],
    async read(index, maxBytes = 128 * 1024) {
      const ch =
        chapters[index] ||
        (index === chapters.length
          ? { start: cursor, end: scannedTo, title }
          : null);
      if (!ch) return [];
      const end = Math.min(ch.end, ch.start + maxBytes);
      const text = new TextDecoder(encoding)
        .decode(await file.slice(ch.start, end).arrayBuffer(), {
          stream: end < ch.end,
        })
        .trim();
      return [
        {
          key: String(index + 1),
          title: ch.title,
          content: text,
          partial: end < ch.end,
        },
      ];
    },
    finishIndex(changed) {
      indexing ??= (async () => {
        while (scannedTo < file.size) {
          signal.throwIfAborted();
          scan(
            new Uint8Array(
              await file.slice(scannedTo, scannedTo + 256 * 1024).arrayBuffer(),
            ),
          );
          changed();
          await pause();
        }
      })();
      return indexing.then(changed);
    },
  };
  while (true) {
    for (let index = book.first; index < book.length; index++) {
      const opening = await book.read(index);
      if (opening.some((ch) => ch.content)) {
        book.first = index;
        book.openingPages = opening;
        return book;
      }
    }
    if (scannedTo === file.size) throw Error(uiText("writing:theBookContainsNoReadableText"));
    signal.throwIfAborted();
    book.first = Math.max(0, book.length - 1);
    scan(
      new Uint8Array(
        await file.slice(scannedTo, scannedTo + 32768).arrayBuffer(),
      ),
    );
  }
}

export function canReadLocally(file: File) {
  return /\.(epub|txt|md|markdown)$/i.test(file.name);
}

export function openLocalBook(file: File, signal: AbortSignal) {
  return /\.epub$/i.test(file.name) ? epub(file, signal) : plain(file, signal);
}
