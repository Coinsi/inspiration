import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Film, Scissors } from "lucide-react";
import { blobUrl, type Timeline, type TimelineFrame } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type ShelfProps = { project: string; work: string | null };

function TimelineCard({ project, cut, work }: ShelfProps & { cut: Timeline }) {
  const { t, lang } = useI18n();
  const frames = cut.frames ?? [];
  const [focus, setFocus] = useState(0);
  const index = frames[focus] ? focus : 0;
  const part = frames[index];
  const cover = part ? part.poster_hash : cut.poster_hash;
  const resume = t("editing:continueEditing");
  const count = cut.clip_count ?? frames.length;
  const address = (clip?: TimelineFrame) => {
    const query = new URLSearchParams({ timeline: cut.id });
    if (clip) query.set("clip", clip.id);
    if (work) query.set("work", work);
    return "?" + query;
  };
  const label = (n: number) => String(n + 1).padStart(2, "0");
  const title = (n: number) => frames[n]?.title?.trim() || t("editing:shelfClip", { number: label(n) });
  const updated = cut.updated_at || cut.created_at;
  return (
    <article className="cut-proof">
      <Link
        className="cut-window"
        to={address(part)}
        state={{ resumeCreative: !part }}
        aria-label={cut.name + " · " + (part ? title(index) : resume)}
      >
        {cover ? (
          <img key={cover} alt="" loading="lazy" src={blobUrl(project, cover, "display")} />
        ) : (
          <Film size={36} strokeWidth={1.25} />
        )}
        <span>
          {part && <i>{label(index)}</i>}
          <strong>{part ? title(index) : count ? resume : t("editing:shelfAdd")}</strong>
          <ArrowUpRight size={18} />
        </span>
      </Link>
      {!!frames.length && (
        <div
          className="cut-reel"
          onMouseLeave={() => setFocus(0)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setFocus(0);
          }}
        >
          {frames.map((clip, n) => (
            <Link
              key={clip.id}
              to={address(clip)}
              data-current={n === index}
              aria-label={t("editing:shelfSeek", { number: n + 1, title: title(n) })}
              title={title(n) + (clip.duration_ms ? " · " + clip.duration_ms / 1000 + "s" : "")}
              onMouseEnter={() => setFocus(n)}
              onFocus={() => setFocus(n)}
            >
              {clip.poster_hash ? (
                <img src={blobUrl(project, clip.poster_hash, "thumbnail")} alt="" loading="lazy" />
              ) : (
                <Film size={14} />
              )}
            </Link>
          ))}
        </div>
      )}
      <footer>
        <div>
          <h2>
            <Link to={address()} state={{ resumeCreative: true }}>
              {cut.name}
            </Link>
          </h2>
          <span>
            {t("editing:clipCountPictureClips", { clip_count: count })}
            {updated && (
              <>
                {" "}
                · <time dateTime={updated}>{new Date(updated).toLocaleDateString(lang)}</time>
              </>
            )}
          </span>
        </div>
        <Link to={address()} state={{ resumeCreative: true }} aria-label={resume + " · " + cut.name}>
          <Scissors size={15} />
          {resume}
        </Link>
      </footer>
    </article>
  );
}

export function CutShelf({ project, work, cuts }: ShelfProps & { cuts: Timeline[] }) {
  return (
    <div className="cut-shelf">
      {cuts.map((cut) => (
        <TimelineCard key={cut.id} cut={cut} project={project} work={work} />
      ))}
    </div>
  );
}
