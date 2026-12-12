import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Captions, Play } from "lucide-react";
import { Link } from "react-router-dom";
import { MediaSegmentPlayer } from "@/components/MediaSegmentPlayer";
import { Button } from "@/components/ui/button";
import { api, blobUrl } from "@/lib/api";
import { message as t } from "@/lib/localization";
import type { Review } from "./ConversationRun";
import { checkedCues, readTranscriptDecision, type TranscriptCue } from "./transcript-decision";

function stamp(ms: number) {
  return String(Math.floor(ms / 60000)).padStart(2, "0") + ":" +
    (ms % 60000 / 1000).toFixed(3).padStart(6, "0");
}

function Cue({ cue, caption, play }: {
  cue: TranscriptCue; caption: string; play: (cue: TranscriptCue) => void;
}) {
  const range = stamp(cue.start_ms) + " – " + stamp(cue.end_ms);
  return <div className="transcript-cue">
    <small>{caption}</small>
    <Button type="button" size="sm" variant="ghost" onClick={() => play(cue)}
      aria-label={t("workbench:cueListen", { range })}><Play size={13} />{range}</Button>
    <p>{cue.text}</p>
  </div>;
}

export function TranscriptDecision({ projectId, review, disabled, onDecide }: {
  projectId: string; review: Review; disabled: boolean;
  onDecide: (decision: "approve_tool" | "reject_tool") => void;
}) {
  const action = useMemo(() => readTranscriptDecision(review), [review]);
  const publication = action?.tool === "project.publish_transcription" ? action.proposal : null;
  const edits = action?.tool === "project.update_transcription" ? action.proposal : null;
  const parent = action?.proposal.parent;
  const [confirmed, setConfirmed] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [start, setStart] = useState(0);
  const [active, setActive] = useState<TranscriptCue | null>(null);
  const version = useQuery({
    queryKey: ["transcript-review", projectId, review.review_id, publication?.original],
    queryFn: async ({ signal }) => {
      const data = await api.get(`/projects/${projectId}/transcriptions/${parent!.id}`, { signal });
      const checked = await checkedCues(publication!, data);
      if (!checked) throw new Error(t("workbench:cueStale"));
      return checked;
    },
    enabled: !!publication && inspecting,
    staleTime: 30000, gcTime: 0, retry: false,
  });
  const ready = !publication || (version.isSuccess && !version.isFetching);
  const title = t("workbench:run." + review.tool);
  const page = 8;
  return <section className="conversation-decision project-decision transcript-decision" aria-label={title}>
    <h4><Captions size={17} />{title}</h4>
    {!action || !parent ? <p role="alert">{t("workbench:runCodeMissing")}</p> : <>
      <strong>{t("workbench:libraryTranscriptTitle", { name: parent.name, revision: parent.revision })}</strong>
      {edits && <>
        <small>{t("workbench:cueEditSummary", { n: edits.cue_changes.length, count: edits.new_count })}</small>
        <ol className="transcript-changes">
          {edits.cue_changes.map(({ before, after }) => <li key={before?.id || after?.id}>
            {before && <Cue cue={before} caption={t(after ? "workbench:cueBefore" : "workbench:cueRemove")} play={setActive} />}
            {after && <Cue cue={after} caption={t(before ? "workbench:cueAfter" : "workbench:cueNew")} play={setActive} />}
          </li>)}
        </ol>
      </>}
      {publication && <>
        <p className="decision-warning">{publication.previous
          ? t("workbench:cueReplace", { n: parent.cue_count, old: publication.previous.count })
          : t("workbench:cuePublishInfo", { n: parent.cue_count })}</p>
        {!inspecting && <Button type="button" size="sm" variant="outline"
          onClick={() => setInspecting(true)}>{t("workbench:cueInspect")}</Button>}
        {inspecting && version.isPending && <p role="status">{t("workbench:libraryLoading")}</p>}
        {version.isError && <div role="alert">{version.error.message}
          <Button type="button" variant="ghost" onClick={() => {
            setConfirmed(false); void version.refetch();
          }}>{t("common:retry")}</Button>
        </div>}
        {version.isSuccess && <div>
          <ol className="transcript-changes" start={start + 1}>
            {version.data.slice(start, start + page).map((cue, index) =>
              <li key={cue.id}><Cue cue={cue} caption={String(start + index + 1)} play={setActive} /></li>)}
          </ol>
          {version.data.length > page && <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={start === 0}
              onClick={() => setStart(start - page)}>{t("workbench:cuePrev")}</Button>
            <span>{start + 1}–{Math.min(start + page, version.data.length)} / {version.data.length}</span>
            <Button type="button" size="sm" variant="ghost" disabled={start + page >= version.data.length}
              onClick={() => setStart(start + page)}>{t("workbench:cueNext")}</Button>
          </div>}
        </div>}
      </>}
      {active && <MediaSegmentPlayer key={active.id + ":" + active.start_ms + ":" + active.end_ms}
        src={blobUrl(projectId, action.proposal.source_hash)} label={t("writing:subtitleCorrespondingAudioClips")}
        start={active.start_ms} end={active.end_ms} autoPlay showRangeControls={false} />}
      <Link to={`/projects/${projectId}/transcriptions?version=${parent.version_id}&run=${parent.id}`}>
        {t("workbench:libraryTranscriptOpen")}<ArrowUpRight size={15} />
      </Link>
      {publication && <label>
        <input type="checkbox" checked={confirmed} disabled={disabled || !ready}
          onChange={event => setConfirmed(event.target.checked)} />
        {t("workbench:cueConsent")}
      </label>}
    </>}
    <footer>
      {action && <Button type="button" size="sm" disabled={disabled || !ready || (!!publication && !confirmed)}
        onClick={() => onDecide("approve_tool")}>
        {t(publication ? "workbench:cuePublish" : "workbench:cueSave")}
      </Button>}
      <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => onDecide("reject_tool")}>{t("workbench:decisionSkip")}</Button>
    </footer>
  </section>;
}
