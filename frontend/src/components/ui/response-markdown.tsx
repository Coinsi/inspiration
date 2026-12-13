import { useI18n } from "@/lib/i18n";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import "./response-markdown.css";

export type ProseSource = { number: number; name: string; open: () => void };

type Node = {
  type: string;
  value?: string;
  children?: Node[];
  url?: string;
  data?: { hProperties: { className: string[] } };
};

// Turn citations in plain prose into local links. Do not rewrite code, URLs,
// existing links, or any number that has no server-verified locator.
function citeText(sources: Map<number, ProseSource>) {
  return () => {
    function visit(node: Node) {
      if (!node.children || ["link", "linkReference", "code", "inlineCode"].includes(node.type)) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== "text" || !child.value) {
          visit(child);
          return [child];
        }
        const parts: Node[] = [];
        let offset = 0;
        for (const match of child.value.matchAll(/【([0-9]{1,6})】[，。、：；！？,.!?;:）”’》)]{0,3}/g)) {
          const source = sources.get(Number(match[1]));
          if (!source) continue;
          const index = match.index!;
          if (index > offset) parts.push({ type: "text", value: child.value.slice(offset, index) });
          parts.push({ type: "link", url: "#source-" + source.number,
            data: { hProperties: { className: ["conversation-source-placeholder"] } },
            children: [{ type: "text", value: match[0] }] });
          offset = index + match[0].length;
        }
        if (offset === 0) return [child];
        if (offset < child.value.length) parts.push({ type: "text", value: child.value.slice(offset) });
        return parts;
      });
    }
    return visit;
  };
}

/** One reading style for ordinary replies and prose inside interactive answers. */
export function ResponseMarkdown({ children, sources }: { children: string; sources?: ProseSource[] }) {
  const links = new Map(sources?.map(file => [file.number, file]));
  const { t: uiText } = useI18n();
  return <div className="response-prose">
    <ReactMarkdown remarkPlugins={links.size ? [remarkGfm, citeText(links)] : [remarkGfm]} components={{
      table: ({ children }) => <div className="response-table-scroll" tabIndex={0} role="region" aria-label={uiText("interface:table")}><table>{children}</table></div>,
      img: ({ alt, src }) => <img src={src} alt={alt || uiText("interface:imageInTheAnswer")} loading="lazy" />,
      a: ({ children, href, className }) => {
        const number = href?.match(/^#source-([0-9]+)$/)?.[1];
        const source = number && links.get(Number(number));
        if (source && className === "conversation-source-placeholder") {
          const tail = String(children).split("】", 2)[1];
          return <span className="conversation-citation-run"><button type="button"
            className="conversation-citation" title={source.name}
            aria-label={number + " · " + source.name} onClick={source.open}>{number}</button>{tail}</span>;
        }
        return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
      },
    }}>{children}</ReactMarkdown>
  </div>;
}
