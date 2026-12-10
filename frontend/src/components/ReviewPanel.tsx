import { message as uiText } from "@/lib/localization";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import { api, type Review, type Shot } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { ShotMedia } from "@/components/ShotMedia";

export default function ReviewPanel({ projectId, shot }: { projectId: string; shot: Shot }) {
  const shotId = shot.id;
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const { t: tr } = useI18n();

  const { me } = useAuth();
  const role = me?.memberships.find(m => m.project_id === projectId)?.role ?? "";
  const canSubmit = ["admin", "director", "artist"].includes(role);
  const canDecide = ["admin", "director"].includes(role);
  const [expandedRound, setExpandedRound] = useState<string | null>(null);
  const { data: reviews, isLoading, error, refetch } = useQuery({
    queryKey: ["reviews", shotId],
    queryFn: () => api.get<Review[]>(`${base}/reviews?target_type=shot&target_id=${shotId}`),
  });
  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: ["reviews", shotId] }),
    qc.invalidateQueries({ queryKey: ["all-shots", projectId] }),
    qc.invalidateQueries({ queryKey: ["scene-shots", projectId] }),
  ]);
  const create = useMutation({
    mutationFn: () => api.post(`${base}/reviews`, {
      target_type: "shot", target_id: shotId, expected_selected_generation_id: shot.selected_generation_id,
    }),
    onSuccess: refresh,
    onError: refresh,
  });
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) =>
      api.post(`${base}/reviews/${id}/decide`, { approve, note: approve ? uiText("rev.approved") : uiText("rev.rejected") }),
    onSuccess: refresh,
    onError: refresh,
  });
  const newestFirst = [...(reviews ?? [])].reverse();
  const latestForVersion = newestFirst.find(r => r.generation_id === shot.selected_generation_id);
  const currentPending = latestForVersion?.status === "pending" ? latestForVersion.id : null;
  const submitLabel = latestForVersion
    ? (uiText("interface:startAnotherReview"))
    : shot.selected_generation_id
      ? (uiText("interface:submitFrameForReview"))
      : (uiText("interface:submitDescriptionForReview"));

  return (
    <div className="max-w-3xl space-y-3">
      <h3 className="text-sm font-medium">{shot.selected_generation_id
        ? (uiText("interface:selectedFrame")) : (uiText("shot.desc"))}</h3>
      {shot.selected_generation_id ? (
        <div className="aspect-video overflow-hidden rounded-lg border"><ShotMedia projectId={projectId} shot={shot} contain /></div>
      ) : <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{shot.description || tr("shot.noDesc")}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <h3 className="text-sm font-medium">{uiText("interface:reviewHistory")}</h3>
        {canSubmit && !currentPending && !isLoading && !error && <Button size="sm" variant="outline" disabled={create.isPending} onClick={() => create.mutate()}>
          {submitLabel}
        </Button>}
      </div>
      {isLoading && <p className="text-sm text-muted-foreground" role="status">{tr("common.loading")}</p>}
      {reviews?.length === 0 && <p className="py-2 text-sm text-muted-foreground">{uiText("interface:noReviewsForThisShotYet")}</p>}
      {(error || create.error || decide.error) && <p role="alert" className="text-sm text-danger">
        {(error || create.error || decide.error)?.message}
        {error && <Button size="sm" variant="ghost" onClick={() => void refetch()}>{uiText("common:retry")}</Button>}
      </p>}
      {newestFirst.map((r) => {
        const currentVersion = r.generation_id === shot.selected_generation_id;
        const expanded = expandedRound === r.id;
        return (
          <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-sm">
            <span>
              {tr("rev.roundN", { n: String(r.round_no) })} ·{" "}
              {r.generation_id ? (currentVersion
                ? (uiText("interface:currentFrame")) : (uiText("interface:otherFrameVersion")))
                : (uiText("interface:noLinkedFrame"))} ·{" "}
              <span
                className={
                  r.status === "approved"
                    ? "text-success"
                    : r.status === "rejected"
                      ? "text-danger"
                      : "text-warning"
                }
              >
                {r.status === "pending" ? tr("rev.pending") : r.status === "approved" ? tr("rev.approved") : tr("rev.rejected")}
              </span>
            </span>
            {!currentVersion && <Button size="sm" variant="ghost" aria-expanded={expanded}
              onClick={() => setExpandedRound(expanded ? null : r.id)}>
              {expanded ? (uiText("common:collapse")) : (uiText("interface:viewThisRound"))}
            </Button>}
            {!currentVersion && expanded && (
              r.generation_id ? <div className="aspect-video w-full overflow-hidden rounded-lg border">
                <ShotMedia projectId={projectId} shot={{ ...shot, selected_generation_id: r.generation_id }} contain />
              </div> : <p className="w-full text-sm text-muted-foreground">
                {uiText("interface:noFrameWasAttachedToThisRound")}
              </p>
            )}
            {canDecide && r.status === "pending" && (currentVersion || expanded) && (
              <span className="flex gap-1">
                <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, approve: true })}>
                  {tr("rev.approved")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: r.id, approve: false })}
                >
                  {tr("rev.rejected")}
                </Button>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
