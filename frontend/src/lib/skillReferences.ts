import type { Link, Parent, PhrasingContent, Root } from "mdast";

const withoutExtension = (name: string) => name.replace(/\.(?:md|markdown|txt)$/i, "");
const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function referenceLabel(path: string, label: string) {
  const name = leaf(path);
  const text = label.trim().replace(/^《(.+)》$/, "$1");
  return !text || text === path || text === name || text === withoutExtension(path)
    || text.endsWith("/" + name)
    ? withoutExtension(name)
    : text;
}

/** Resolve inside the package only. A bare title must identify a single document. */
export function skillReferences(paths: string[], current: string) {
  const exact = new Set(paths);
  const aliases = new Map<string, string | null>();
  const fold = (name: string) => name.normalize("NFC").toLowerCase();
  for (const path of paths) {
    const name = leaf(path);
    for (const alias of new Set([path, name, withoutExtension(path), withoutExtension(name)])) {
      const key = fold(alias);
      if (!aliases.has(key)) aliases.set(key, path);
      else if (aliases.get(key) !== path) aliases.set(key, null);
    }
  }
  const resolve = (input: string) => {
    const raw = input.trim().split(/[?#]/, 1)[0];
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) return;
    let ref: string;
    try { ref = decodeURIComponent(raw); } catch { return; }
    if (ref.includes("\\") || ref.startsWith("//") || ref.includes(":")) return;
    const parts = ref.startsWith("/") ? [] : current.split("/").slice(0, -1);
    for (const part of ref.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) return;
        parts.pop();
      } else parts.push(part);
    }
    const relative = parts.join("/");
    if (exact.has(relative)) return relative;
    const local = aliases.get(fold(relative));
    if (local && (ref.includes("/") || /\.[a-z0-9]+$/i.test(ref))) return local;
    if (ref.startsWith(".") || ref.startsWith("/")) return;
    return aliases.get(fold(ref)) || undefined;
  };

  // Operate on parsed prose only. Don't change the downloaded source, code blocks,
  // URLs, existing Markdown links, or the text passed to the agent.
  function link(path: string, text: string): Link {
    return { type: "link", url: "/" + path.split("/").map(encodeURIComponent).join("/"),
      children: [{ type: "text", value: referenceLabel(path, text) }] };
  }
  function splitText(value: string): PhrasingContent[] {
    const pieces: PhrasingContent[] = [];
    const references = /《([^《》\n]{1,240})》|\[\[([^\]|\n]{1,240})(?:\|([^\]\n]{1,160}))?\]\]|(?:^|(?<=[\s(（「：:,，、]))((?:\.{1,2}\/)?[\p{L}\p{N}_./-]{1,230}\.(?:md|markdown|txt))(?=$|[\s)）」，。；、,:;!?！？])/giu;
    let last = 0;
    for (const match of value.matchAll(references)) {
      const ref = match[1] || match[2] || match[4];
      const path = resolve(ref);
      if (!path || path === current) continue;
      const start = match.index!;
      if (last < start) pieces.push({ type: "text", value: value.slice(last, start) });
      pieces.push(link(path, match[3] || ref));
      last = start + match[0].length;
    }
    if (last < value.length) pieces.push({ type: "text", value: value.slice(last) });
    return pieces;
  }
  function visit(parent: Parent) {
    parent.children = parent.children.flatMap<Parent["children"][number]>(node => {
      if (node.type === "link" || node.type === "linkReference") return [node];
      if (node.type === "text") return splitText(node.value);
      if (node.type === "inlineCode" && /\.(md|markdown|txt)$/i.test(node.value)) {
        const path = resolve(node.value);
        if (path && path !== current) return [link(path, node.value)];
      }
      if ("children" in node) visit(node);
      return [node];
    });
  }
  return { resolve, plugin: () => (root: Root) => { if (paths.length > 1) visit(root); } };
}
