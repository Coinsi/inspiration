import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Timeline } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { WorkPicker, type Work } from "./WorkPicker";

export function WorkEditing({
  projectId,
  workId,
}: {
  projectId: string;
  workId: string;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [choosing, setChoosing] = useState(false);
  const [selected, setSelected] = useState("");
  const linked = useQuery({
    queryKey: ["work-timelines", projectId, workId],
    queryFn: () => api.get<Timeline[]>(`${base}/works/${workId}/timelines`),
  });
  const all = useQuery({
    queryKey: ["timelines", projectId],
    queryFn: () => api.get<Timeline[]>(`${base}/timelines`),
    enabled: choosing,
  });
  const path = (id: string) => `${base}/cuts?timeline=${id}&work=${workId}`;
  const connect = useMutation({
    mutationFn: (id?: string) =>
      api.post<Timeline>(`${base}/works/${workId}/timelines`, {
        timeline_id: id || null,
      }),
    onSuccess: async (t) => {
      await qc.invalidateQueries({
        queryKey: ["work-timelines", projectId, workId],
      });
      await qc.invalidateQueries({ queryKey: ["timelines", projectId] });
      navigate(path(t.id));
    },
  });
  return (
    <section className="space-y-4 rounded-2xl border bg-surface p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold">{uiText("editing:workingEditing")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{uiText("editing:theTimelineInEditingIsAlsoPartOfThe")}</p>
        </div>
        <div className="flex gap-2">
          {!linked.isPending && !linked.error && !linked.data?.length && (
            <Button
              disabled={connect.isPending}
              onClick={() => connect.mutate(undefined)}
            >{uiText("editing:startEditing")}</Button>
          )}
          <Button variant="outline" onClick={() => setChoosing(!choosing)}>{uiText("editing:associateExistingTimelines")}</Button>
        </div>
      </div>
      {linked.isPending && <p role="status">{uiText("editing:readingAssociatedClips")}</p>}
      {linked.data?.map((t) => (
        <Link
          key={t.id}
          className="flex items-center justify-between rounded-xl border p-4 hover:bg-muted"
          to={path(t.id)}
        >
          <span className="truncate">{t.name}</span>
          <span className="shrink-0 text-sm text-primary">{uiText("editing:continueEditing")}</span>
        </Link>
      ))}
      {choosing && (
        <div className="flex flex-wrap gap-2">
          <SelectField
            label={uiText("editing:existingTimeline")}
            value={selected}
            onChange={setSelected}
            options={[
              { value: "", label: uiText("editing:selectTheTimelineYouWantToAssociate") },
              ...(all.data || [])
                .filter((t) => !linked.data?.some((l) => l.id === t.id))
                .map((t) => ({ value: t.id, label: t.name })),
            ]}
          />
          <Button
            disabled={!selected || connect.isPending}
            onClick={() => connect.mutate(selected)}
          >{uiText("editing:associateAndOpen")}</Button>
          <p className="w-full text-xs text-muted-foreground">{uiText("editing:theConnectionsAreBasedOnTheSameTimelineOf")}</p>
        </div>
      )}
      {(linked.error || all.error || connect.error) && (
        <p role="alert" className="text-sm text-danger">
          {(linked.error || all.error || connect.error)?.message}
          <Button
            variant="ghost"
            onClick={() => {
              void linked.refetch();
              if (choosing) void all.refetch();
            }}
          >{uiText("editing:refresh")}</Button>
        </p>
      )}
    </section>
  );
}

export function TimelineWorks({
  projectId,
  timelineId,
}: {
  projectId: string;
  timelineId: string;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const [choosing, setChoosing] = useState(false);
  const [selected, setSelected] = useState("");
  const linked = useQuery({
    queryKey: ["timeline-works", projectId, timelineId],
    queryFn: () =>
      api.get<Work[]>(`${base}/works/timeline-links?timeline_id=${timelineId}`),
    enabled: !!timelineId,
  });
  const connect = useMutation({
    mutationFn: () =>
      api.post(`${base}/works/${selected}/timelines`, {
        timeline_id: timelineId,
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({
        queryKey: ["timeline-works", projectId, timelineId],
      });
      await qc.invalidateQueries({ queryKey: ["work-timelines", projectId] });
      setChoosing(false);
    },
  });
  if (!timelineId) return null;
  return (
    <div className="timeline-work-links flex flex-wrap items-center gap-3 text-sm">
      <span className="text-muted-foreground">{uiText("editing:linkWork")}</span>
      {linked.data?.map((w) => (
        <Link key={w.id} className="text-primary" to={`${base}/works/${w.id}`}>{uiText("editing:titleReturnToWorks", { title: w.title })}</Link>
      ))}
      {linked.isPending && <span>{uiText("editing:readingWorkediting")}</span>}
      {linked.data?.length === 0 && <span>{uiText("editing:unlinked")}</span>}
      <Button size="sm" variant="ghost" onClick={() => setChoosing(!choosing)}>{uiText("editing:linkWork")}</Button>
      {choosing && (
        <>
          <WorkPicker
            projectId={projectId}
            value={selected}
            onChange={setSelected}
            disabled={connect.isPending}
          />
          <Button
            size="sm"
            disabled={!selected || connect.isPending}
            onClick={() => connect.mutate()}
          >{uiText("editing:saveAssociation")}</Button>
        </>
      )}
      {(linked.error || connect.error) && (
        <span role="alert" className="text-danger">
          {(linked.error || connect.error)?.message}
          <Button variant="ghost" onClick={() => linked.refetch()}>{uiText("editing:refresh")}</Button>
        </span>
      )}
    </div>
  );
}
