import { useI18n } from "@/lib/i18n";

import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { animate } from "./stream-pace";
import { pendingMarkdown, streamLeaves, StreamPainter } from "./stream-markdown";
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

export type ReplyStream = "active" | "draft" | "complete";
type MarkdownProps = { children: string; sources?: ProseSource[]; stream?: ReplyStream };

/** Historical replies, failed previews and cards never enter the playback queue. */
export function ResponseMarkdown({ children, sources, stream }: MarkdownProps) {
  const live = stream === "active" || stream === "draft";
  const [draining, setDraining] = useState(live);
  const settle = useCallback(() => setDraining(false), []);
  useLayoutEffect(() => {
    if (live) setDraining(true);
    else if (!stream) setDraining(false);
  }, [live, stream]);
  if (live || (draining && stream === "complete")) {
    return <LiveMarkdown content={children} final={!live} prompt={stream === "draft"}
      settled={settle} />;
  }
  return <div className="response-prose">
    <MarkdownBody sources={sources}>{children}</MarkdownBody>
  </div>;
}

function LiveMarkdown({ content, final, prompt, settled }: {
  content: string; final: boolean; prompt: boolean; settled: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [player] = useState(() => new StreamPainter());
  const [instant, setInstant] = useState(() => document.hidden ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useLayoutEffect(() => {
    root.current?.setAttribute("inert", "");
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const skip = () => { if (document.hidden || preference.matches) setInstant(true); };
    document.addEventListener("visibilitychange", skip);
    preference.addEventListener("change", skip);
    return () => {
      document.removeEventListener("visibilitychange", skip);
      preference.removeEventListener("change", skip);
    };
  }, []);
  useLayoutEffect(() => {
    if (instant) {
      if (final) settled();
      return;
    }
    player.update(root.current!, final, prompt, performance.now());
    return animate(now => player.draw(now, settled));
  }, [content, final, prompt, player, instant, settled]);
  return <div ref={root} className="response-prose is-streaming" aria-busy="true" aria-hidden="true">
    <MarkdownBody live={!instant}>{final ? content : pendingMarkdown(content)}</MarkdownBody>
  </div>;
}

/** One reading style for ordinary replies and prose inside interactive answers. */
const MarkdownBody = memo(function MarkdownBody({ children, sources, live }: MarkdownProps & { live?: boolean }) {
  const links = new Map(sources?.map(file => [file.number, file]));
  const { t: uiText } = useI18n();
  return <ReactMarkdown remarkPlugins={links.size ? [remarkGfm, citeText(links)] : [remarkGfm]}
    rehypePlugins={live ? [streamLeaves] : []} components={{
      table: ({ children, node }) => <div className="response-table-scroll" tabIndex={0}
        data-stream-block={live ? Number(node?.properties["data-stream-block"]) : undefined}
        role="region" aria-label={uiText("interface:table")}><table>{children}</table></div>,
      img: ({ alt, src }) => live ? null : <img src={src} alt={alt || uiText("interface:imageInTheAnswer")} loading="lazy" />,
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
    }}>{children}</ReactMarkdown>;
});
