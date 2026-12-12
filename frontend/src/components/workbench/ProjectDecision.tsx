import { useMemo, useState } from "react";
import { ArrowUpRight, ClipboardCheck, LockKeyhole } from "lucide-react";
import { Link } from "react-router-dom";
import { MediaImage } from "@/components/MediaImage";
import { MediaVideo } from "@/components/MediaVideo";
import { Button } from "@/components/ui/button";
import { blobUrl } from "@/lib/api";
import { message as t } from "@/lib/localization";
import type { Review } from "./ConversationRun";
import { readProjectDecision, type Footage, type ProjectApproval } from "./project-decision";

function Preview({ projectId, item, caption, loaded }: {
  projectId: string; item: Footage; caption: string; loaded?: (ready: boolean) => void;
}) {
  return <figure>
    <figcaption>{caption}</figcaption>
    <div onLoadedDataCapture={e => {
      const video = e.target;
      if (video instanceof HTMLVideoElement && video.videoWidth && video.videoHeight) loaded?.(true);
    }} onErrorCapture={() => loaded?.(false)}>
      {item.media_type === "image"
        ? <MediaImage src={blobUrl(projectId, item.blob_hash, "display")} alt={caption}
          onDimensions={() => loaded?.(true)} priority showLoadingLabel />
        : <MediaVideo src={blobUrl(projectId, item.blob_hash, "playback")} label={caption} />}
    </div>
  </figure>;
}

function name(item: { name?: string | null; code?: string | null; id: string }) {
  return [item.code, item.name].filter(Boolean).join(" · ") || item.id;
}

function Contents({ projectId, action, loaded }: {
  projectId: string; action: ProjectApproval; loaded: (ready: boolean) => void;
}) {
  if (action.tool === "project.adopt_media") {
    const { candidate, previous, previous_id, parent } = action.proposal;
    return <>
      <strong>{t(parent.kind === "shot" ? "workbench:runCanvasShot" : "workbench:runCanvasAsset",
        { target: name(parent) })}</strong>
      <div className="decision-footage">
        {previous && <Preview projectId={projectId} item={previous} caption={t("workbench:decisionCurrent")} />}
        <Preview projectId={projectId} item={candidate} loaded={loaded} caption={t("workbench:decisionProposed")} />
      </div>
      {previous_id && !previous && <small>{t("workbench:decisionOldHidden")}</small>}
      <small>{t(parent.kind === "shot" ? "workbench:decisionKeepEdits" : "workbench:decisionCover")}</small>
    </>;
  }
  if (action.tool === "project.decide_review") {
    const { parent, review, candidate, current_selection, note, annotation_count, annotations, description, more_description } = action.proposal;
    return <>
      <strong>{t("workbench:decisionRound", { target: parent ? name(parent) : t("workbench:decisionCandidate"), n: review.round_no })}</strong>
      {!current_selection && <p className="decision-warning">{t("workbench:decisionOlder")}</p>}
      {candidate
        ? <div className="decision-footage"><Preview projectId={projectId} item={candidate} loaded={loaded}
          caption={t("workbench:decisionInReview")} /></div>
        : <p className="run-excerpt" tabIndex={0}>{description || t("workbench:decisionNoPicture")}{more_description && "…"}</p>}
      <div className="decision-notes">
        <small>{t("workbench:decisionComments", { total: annotation_count, n: annotations.length })}</small>
        {annotations.map((a, i) => <p key={i}>
          {a.timecode_ms != null && <span>{t("workbench:decisionSeconds", { seconds: a.timecode_ms / 1000 })} · </span>}
          {a.text}{a.text.length === 240 && "…"}
        </p>)}
        {parent && <Link to={`/projects/${projectId}/shots?shot=${parent.id}&tab=review`}>
          {t("workbench:decisionOpenShot")}<ArrowUpRight size={14} />
        </Link>}
      </div>
      <strong>{t("workbench:decisionFeedback")}</strong>
      <p tabIndex={0} className="run-excerpt">{note}</p>
    </>;
  }
  const { parent, timeline, cut_kind, tracks, shots, duration_ms, missing_media } = action.proposal;
  return <>
    <strong>{name(parent)} · {t("workbench:decisionCut." + cut_kind)}</strong>
    <Link to={`/projects/${projectId}/cuts?timeline=${timeline.id}`}>
      {t("workbench:decisionOpenEdit", { name: name(timeline), revision: timeline.revision })}
      <ArrowUpRight size={14} />
    </Link>
    <p>{t("workbench:decisionTracks", { ...tracks, shots, seconds: duration_ms / 1000 })}</p>
    {!!missing_media && <p className="decision-warning">{t("workbench:decisionMissing", { n: missing_media })}</p>}
    <p>{t("workbench:decisionLockTerms")}</p>
  </>;
}

function label(action: ProjectApproval) {
  if (action.tool === "project.adopt_media") return t("workbench:decisionAdopt");
  if (action.tool === "project.finalize_cut") return t("workbench:decisionLock");
  return t(action.proposal.decision === "approve" ? "workbench:decisionApprove" : "workbench:decisionReturn");
}

export function ProjectDecision({ projectId, review, disabled, onDecide }: {
  projectId: string; review: Review; disabled: boolean;
  onDecide: (decision: "approve_tool" | "reject_tool") => void;
}) {
  const action = useMemo(() => readProjectDecision(review), [review]);
  const [seen, setSeen] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const title = t("workbench:run." + review.tool);
  const locks = action?.tool === "project.finalize_cut";
  const Icon = locks ? LockKeyhole : ClipboardCheck;
  const media = action && !locks && action.proposal.candidate;
  const ready = action && (!media || media.blob_hash === seen);
  return <section className="conversation-decision project-decision" aria-label={title}>
    <h4><Icon size={17} />{title}</h4>
    {action
      ? <Contents projectId={projectId} action={action} loaded={ok => setSeen(ok && media ? media.blob_hash : "")} />
      : <p role="alert">{t("workbench:runCodeMissing")}</p>}
    {media && !ready && <small role="status">{t("workbench:decisionPreviewFirst")}</small>}
    {locks && <label>
      <input type="checkbox" checked={confirmed} disabled={disabled}
        onChange={event => setConfirmed(event.target.checked)} />
      {t("workbench:decisionRead")}
    </label>}
    <footer>
      {action && <Button type="button" size="sm" disabled={disabled || !ready || (locks && !confirmed)}
        onClick={() => onDecide("approve_tool")}>{label(action)}</Button>}
      <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => onDecide("reject_tool")}>{t("workbench:decisionSkip")}</Button>
    </footer>
  </section>;
}
