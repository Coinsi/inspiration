import { message as uiText } from "./localization";
import { SaxesParser } from "saxes";
import { epubArchive } from "./epub-archive";
type EpubEntry = NonNullable<
  ReturnType<Awaited<ReturnType<typeof epubArchive>>>
>;

let sections: EpubEntry[] = [];

async function readXml(entry?: EpubEntry) {
  if (!entry || entry.encrypted || entry.size > 32 * 1024 ** 2)
    throw Error(uiText("interface:thisPageCannotBeRead"));
  const data = await entry.text();
  if (/<!ENTITY\s/i.test(data)) throw Error(uiText("interface:thisFileRequiresOnlineParsing"));
  return data;
}

async function open(file: File) {
  const files = await epubArchive(file);
  let opfPath = "";
  const container = new SaxesParser();
  container.on("opentag", (tag) => {
    if (!opfPath && tag.name.split(":").pop() === "rootfile")
      opfPath = String(tag.attributes["full-path"] || "");
  });
  container.write(await readXml(files("META-INF/container.xml"))).close();
  const opf = await readXml(files(opfPath));
  const items = new Map<string, string>(),
    spine: string[] = [];
  const base = new URL(opfPath, "https://epub.invalid/");
  const prefix = opfPath.slice(0, opfPath.lastIndexOf("/") + 1);
  let title = "",
    inTitle = false;
  const parser = new SaxesParser();
  parser.on("opentag", (tag) => {
    const name = tag.name.includes(":") ? tag.name.split(":").pop() : tag.name;
    const a = tag.attributes;
    if (name === "title" && !title) inTitle = true;
    if (name === "itemref" && a.linear !== "no") spine.push(a.idref as string);
    if (
      name === "item" &&
      (a["media-type"] === "application/xhtml+xml" ||
        a["media-type"] === "text/html") &&
      !/(?:^|\s)nav(?:$|\s)/.test(String(a.properties || ""))
    ) {
      const href = a.href as string;
      if (!/[%#?:\\]|(?:^|\/)\.\.?(?:\/|$)|^\//.test(href))
        items.set(a.id as string, prefix + href);
      else {
        const url = new URL(href, base);
        if (url.origin === base.origin)
          items.set(a.id as string, decodeURIComponent(url.pathname.slice(1)));
      }
    }
  });
  parser.on("text", (text) => {
    if (inTitle) title += text;
  });
  parser.on("closetag", (tag) => {
    if (inTitle && tag.name.split(":").pop() === "title") inTitle = false;
  });
  parser.write(opf).close();
  let total = 0;
  for (const id of spine) {
    const path = items.get(id);
    if (!path) continue;
    const entry = files(path);
    if (!entry) throw Error(uiText("interface:noEpubBookPagesFound"));
    total += entry.size;
    if (sections.length >= 20000 || total > 128 * 1024 ** 2)
      throw Error(uiText("interface:theUncompressedBookIsTooLargePleaseImportIt"));
    sections.push(entry);
  }
  const start = sections
    .slice(0, 12)
    .findIndex((e) => /(?:^|\/)(?:chapter|chap|ch)[_-\s]*\d/i.test(e.name));
  const first =
    start > 0 &&
    sections
      .slice(0, start)
      .some((e) => /cover|copyright|intro|titlepage/i.test(e.name))
      ? start
      : 0;
  return {
    title: title.trim(),
    first,
    length: sections.length,
    xml: sections.length ? await readXml(sections[first]) : "",
  };
}

self.onmessage = async ({
  data,
}: MessageEvent<{ id: number; file?: File; index: number }>) => {
  try {
    const result = data.file
      ? await open(data.file)
      : await readXml(sections[data.index]);
    self.postMessage({ id: data.id, result });
  } catch (e) {
    self.postMessage({ id: data.id, error: (e as Error).message });
  }
};
