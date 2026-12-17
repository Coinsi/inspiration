import { useI18n } from "@/lib/i18n";

import { ChevronDown, Play } from "lucide-react";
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
  timelines,
  onPreview,
}: {
  projectId: string;
  workId: string;
  timelines: Timeline[];
  onPreview: (timeline: Timeline) => void;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [choosing, setChoosing] = useState(false);
  const [selected, setSelected] = useState("");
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
      void qc.invalidateQueries({ queryKey: ["work-overview", projectId] });
      navigate(path(t.id));
    },
  });
  const associate = <button type="button" className="work-link" aria-expanded={choosing}
    onClick={() => setChoosing(!choosing)}>{uiText("editing:associateExistingTimelines")}</button>;
  return (
    <div className="work-editing">
      {!timelines.length && <Button disabled={connect.isPending}
        onClick={() => connect.mutate(undefined)}>{uiText("editing:startEditing")}</Button>}
      {!!timelines.length && <details onToggle={event => { if (!event.currentTarget.open) setChoosing(false); }}>
        <summary>{uiText("editing:workingEditing")} · {timelines.length} <ChevronDown size={14}/></summary>
        {timelines.map(t => <div key={t.id} className="work-cut">
          <Link className="min-w-0 truncate" title={t.name} to={path(t.id)}>{t.name}</Link>
          <span className="shrink-0">{uiText("works:clipCount", { n: t.clip_count || 0 })}</span>
          {!!t.clip_count && <button type="button" className="p-1" aria-label={uiText("works:playNamedCut", {name:t.name})}
            onClick={() => onPreview(t)}><Play size={14}/></button>}
        </div>)}
        <div className="pt-2">{associate}</div>
      </details>}
      {!timelines.length && associate}
      {choosing && (
        <div className="flex flex-wrap gap-2">
          <SelectField
            label={uiText("editing:existingTimeline")}
            value={selected}
            onChange={setSelected}
            options={[
              { value: "", label: uiText("editing:selectTheTimelineYouWantToAssociate") },
              ...(all.data || [])
                .filter((t) => !timelines.some((l) => l.id === t.id))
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
      {(all.error || connect.error) && (
        <p role="alert" className="text-sm text-danger">
          {(all.error || connect.error)?.message}
          <Button
            variant="ghost"
            onClick={() => {
              if (choosing) void all.refetch();
            }}
          >{uiText("editing:refresh")}</Button>
        </p>
      )}
    </div>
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
      void qc.invalidateQueries({ queryKey: ["work-overview", projectId] });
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
