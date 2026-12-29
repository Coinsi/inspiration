import {CueProof} from "./CaptionProof";
import { downloadSrt } from "@/lib/shot-captions";
import { formatLocale } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { TimelineTimeInput } from "./TimelineTimeInput";
import { StudioSelect } from "@/components/ui/studio-select";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Captions,
  Music2,
  Plus,
  Trash2,
  Upload,
  History as HistoryIcon,
  Download,
} from "lucide-react";
import { api, apiUpload, blobUrl } from "@/lib/api";
import type {
  AudioClip,
  SubtitleCue,
  TimelineContent,
  TimelineDocument,
} from "@/lib/timeline-edit";
import { Button } from "@/components/ui/button";
import { MediaAudio } from "@/components/MediaAudio";
import { useConfirm } from "@/components/ui/confirm";
import { useI18n } from "@/lib/i18n";

type AudioSource = {
  id: string;
  name: string;
  blob_hash: string;
  duration_ms: number;
};
const input = "h-9 min-w-0 w-full rounded-md border bg-bg px-2 text-sm";

function Seconds({
  label,
  value,
  onChange,
  max,
  disabled,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  max?: number;
  disabled: boolean;
}) {
  useI18n();
  return (
    <label className="min-w-0 text-xs text-muted-foreground">
      {label}
      <TimelineTimeInput
        aria-label={label}
        value={value}
        max={max}
        className={`${input} mt-1 text-foreground tabular-nums`}
        disabled={disabled}
        onChange={onChange}
      />
    </label>
  );
}

export function TimelineTracks({
  projectId,
  timelineId,
  content,
  durationMs,
  disabled,
  onChange,
  activeTab,
  selectedId = "",
  onDeselect,
  onTabChange,
  onInspect,
  onBusy,
  onAddLibraryAudio,
}: {
  projectId: string;
  timelineId: string;
  content: TimelineContent;
  durationMs: number;
  disabled: boolean;
  onChange: (next: TimelineContent) => void;
  activeTab?: "audio" | "subtitles";
  selectedId?: string;
  onDeselect?: () => void;
  onTabChange?: (tab: "audio" | "subtitles") => void;
  onInspect: (start: number, end: number) => void;
  onBusy?: (busy: boolean) => void;
  onAddLibraryAudio: () => void;
}) {
  const { t: uiText } = useI18n();
  const [localTab, setLocalTab] = useState<"audio" | "subtitles">("audio");
  const tab = activeTab ?? localTab;
  const setTab = (next: "audio" | "subtitles") => {
    setLocalTab(next);
    onTabChange?.(next);
  };
  const [sourceId, setSourceId] = useState("");
  const [sourcePage, setSourcePage] = useState(0);
  const [cuePage, setCuePage] = useState(0);
  const [encoding, setEncoding] = useState("utf-8");
  const [fileError, setFileError] = useState("");
  const [captionPreview, setCaptionPreview] = useState<{
    items: SubtitleCue[];
    matched_clips: number;
    skipped_clips: number[];
    fingerprint: string;
  } | null>(null);
  const [localSources, setLocalSources] = useState<AudioSource[]>([]);
  const qc = useQueryClient();
  const base = `/projects/${projectId}/timelines/${timelineId}`;
  const sources = useQuery({
    queryKey: ["audio-sources", projectId, sourcePage],
    queryFn: () =>
      api.get<{ items: AudioSource[]; has_more: boolean }>(
        `/projects/${projectId}/audio-sources?offset=${sourcePage * 50}`,
      ),
  });
  const allSources = [
    ...localSources,
    ...(sources.data?.items || []).filter(
      (s) => !localSources.some((l) => l.id === s.id),
    ),
  ];
  const source = allSources.find((s) => s.id === sourceId);
  const appendAudio = (source: AudioSource) => {
    if (!source.duration_ms || durationMs < 100 || content.audio.length >= 24)
      return;
    onChange({
      ...content,
      audio: [
        ...content.audio,
        {
          generation_id: source.id,
          id: crypto.randomUUID(),
          name: source.name,
          kind: "music",
          start_ms: 0,
          in_point_ms: 0,
          duration_ms: Math.min(source.duration_ms, durationMs),
          gain_db: 0,
          fade_in_ms: 0,
          fade_out_ms: 0,
          muted: false,
        },
      ],
    });
  };
  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 100 * 1024 * 1024)
        throw new Error(
          uiText("editing:audioMustBeUnder100Mb"),
        );
      const form = new FormData();
      form.append("file", file);
      return apiUpload<AudioSource>(`${base}/audio`, form);
    },
    onSuccess: (s) => {
      setLocalSources((previous) => [s, ...previous]);
      setSourceId(s.id);
      appendAudio(s);
      void qc.invalidateQueries({ queryKey: ["audio-sources", projectId] });
    },
  });
  const parse = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 1_000_000)
        throw new Error(
          uiText("editing:subtitlesMustBeUnder1Mb"),
        );
      const text = new TextDecoder(encoding, { fatal: true }).decode(
        await file.arrayBuffer(),
      );
      return api.post<{ items: SubtitleCue[] }>(`${base}/subtitles/parse`, {
        content: text,
      });
    },
    onSuccess: (result) => {
      if (content.subtitles.length + result.items.length > 10000) {
        setFileError(uiText("editing:maximum10000Cues"));
        return;
      }
      onChange({
        ...content,
        subtitles: [...content.subtitles, ...result.items].sort(
          (a, b) => a.start_ms - b.start_ms,
        ),
      });
      setCuePage(0);
    },
  });
  const mapCaptions = useMutation({
    mutationFn: async (snapshot: TimelineContent) => ({
      ...(await api.post<{
        items: SubtitleCue[];
        matched_clips: number;
        skipped_clips: number[];
      }>(`${base}/subtitles/from-sources`, { items: snapshot.items })),
      fingerprint: JSON.stringify(snapshot),
    }),
    onSuccess: setCaptionPreview,
  });
  const busy =
    disabled || upload.isPending || parse.isPending || mapCaptions.isPending;
  const localBusy =
    upload.isPending || parse.isPending || mapCaptions.isPending;
  useEffect(() => {
    onBusy?.(localBusy);
    return () => onBusy?.(false);
  }, [localBusy, onBusy]);
  const changeAudio = (i: number, patch: Partial<AudioClip>) => {
    const next = { ...content.audio[i], ...patch };
    if (patch.start_ms !== undefined || patch.duration_ms !== undefined)
      onInspect(next.start_ms, next.start_ms + next.duration_ms);
    onChange({
      ...content,
      audio: content.audio.map((a, n) => (n === i ? next : a)),
    });
  };
  const changeCue = (i: number, patch: Partial<SubtitleCue>) => {
    const next = { ...content.subtitles[i], ...patch };
    if (patch.start_ms !== undefined || patch.end_ms !== undefined) onInspect(next.start_ms, next.end_ms);
    onChange({
      ...content,
      subtitles: content.subtitles.map((c, n) => n === i ? next : c),
    });
  };
  const page = Math.min(
    cuePage,
    Math.max(0, Math.ceil(content.subtitles.length / 50) - 1),
  );
  const focusIndex = content[tab].findIndex(item => item.id === selectedId);
  const focused = focusIndex >= 0;
  return (
    <section
      data-track={tab} data-focused={focused} className="overflow-hidden rounded-xl border bg-panel cut-track-form"
      aria-label={uiText("editing:audioAndCaptions")}
    >
      {!focused && <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div
          className="flex gap-1"
          role="tablist"
          aria-label={uiText("editing:trackType")}
        >
          <Button
            role="tab"
            aria-selected={tab === "audio"}
            variant={tab === "audio" ? "outline" : "ghost"}
            size="sm"
            onClick={() => setTab("audio")}
          >
            <Music2 className="h-4 w-4" />
            {uiText("editing:audioTimelinetracks")}{" "}
            <span className="text-muted-foreground">
              {content.audio.length}
            </span>
          </Button>
          <Button
            role="tab"
            aria-selected={tab === "subtitles"}
            variant={tab === "subtitles" ? "outline" : "ghost"}
            size="sm"
            onClick={() => setTab("subtitles")}
          >
            <Captions className="h-4 w-4" />
            {uiText("editing:captions")}{" "}
            <span className="text-muted-foreground">
              {content.subtitles.length}
            </span>
          </Button>
        </div>
        <span className="text-xs tabular-nums text-muted-foreground">
          00:00 — {(durationMs / 1000).toFixed(1)} s
        </span>
      </div>}
      <div className={`space-y-4 p-4 ${focused ? "cut-focused-properties" : ""}`} role={focused ? undefined : "tabpanel"}>
        {focused && <div className="cut-property-context"><strong>{tab === "audio" ? content.audio[focusIndex].name : uiText("editing:subtitleValue", { value: focusIndex + 1 })}</strong>
          <button onClick={onDeselect}>{tab === "audio" ? uiText("editing:allAudioTracks") : uiText("editing:allSubtitles")}</button></div>}
        {tab === "audio" ? (
          <>
            <p className="text-xs leading-5 text-muted-foreground">
              {uiText("editing:placeMusicDialogueAndEffectsOnTheTimelineRemovingA")}
            </p>
            <Button
              variant="outline"
              disabled={busy || content.audio.length >= 24}
              onClick={onAddLibraryAudio}
            >{uiText("editing:addAudioFromMaterialLibrary")}</Button>
            {durationMs < 100 && (
              <p role="status" className="text-xs text-muted-foreground">{uiText("editing:addAnImageOrVideoBeforeAddingAnAudio")}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <StudioSelect
                aria-label={uiText("editing:audioSource")}
                className={`${input} flex-1 basis-48`}
                value={sourceId}
                onValueChange={(selectedValue) => setSourceId(selectedValue)}
                disabled={busy}
              >
                <option value="">
                  {uiText("editing:chooseProjectAudio")}
                </option>
                {allSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {((s.duration_ms || 0) / 1000).toFixed(1)} s
                  </option>
                ))}
              </StudioSelect>
              <Button
                size="sm"
                disabled={
                  busy ||
                  !source?.duration_ms ||
                  durationMs < 100 ||
                  content.audio.length >= 24
                }
                onClick={() => source && appendAudio(source)}
              >
                <Plus className="h-4 w-4" />
                {uiText("editing:addAudio")}
              </Button>
              <label className="relative inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm">
                <Upload className="h-4 w-4" />
                {upload.isPending
                  ? uiText("editing:reading")
                  : uiText("editing:uploadAudio")}
                <input
                  aria-label={uiText("editing:uploadAudioFile")}
                  type="file"
                  accept=".wav,.mp3,.m4a,.ogg,.flac"
                  className="absolute inset-0 w-full cursor-pointer opacity-0"
                  disabled={
                    busy || durationMs < 100 || content.audio.length >= 24
                  }
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) upload.mutate(file);
                    e.target.value = "";
                  }}
                />
              </label>
            </div>
            {(sourcePage > 0 || sources.data?.has_more) && (
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!sourcePage}
                  onClick={() => setSourcePage((p) => p - 1)}
                >
                  {uiText("editing:previousSources")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!sources.data?.has_more}
                  onClick={() => setSourcePage((p) => p + 1)}
                >
                  {uiText("editing:nextSources")}
                </Button>
              </div>
            )}
            {sources.error && (
              <div role="alert" className="text-sm text-danger">
                {(sources.error as Error).message}
                <Button variant="ghost" onClick={() => void sources.refetch()}>
                  {uiText("common:retry")}
                </Button>
              </div>
            )}
            {source && (
              <MediaAudio src={blobUrl(projectId, source.blob_hash)} />
            )}
            {!content.audio.length && (
              <div className="rounded-lg border border-dashed py-8 text-center text-sm text-muted-foreground">
                {uiText("editing:chooseOrUploadAudioToAddSoundToYourFilm")}
              </div>
            )}
            {content.audio.map((a, i) => (!focused || focusIndex === i) && (
              <article
                key={a.id ?? i}
                className="space-y-3 rounded-lg border p-3"
                aria-label={`${uiText("editing:audioClip")} ${i + 1}`}
                onFocus={event => {
                  if (event.target.matches("input,textarea,select")) onInspect(a.start_ms, a.start_ms + a.duration_ms);
                }}
              >
                <div className="flex items-center gap-2">
                  <span className="rounded bg-accent/10 p-1.5 text-accent">
                    <Music2 className="h-4 w-4" />
                  </span>
                  <input
                    className={`${input} flex-1`}
                    aria-label={uiText("editing:audioName")}
                    value={a.name}
                    maxLength={255}
                    disabled={busy}
                    onChange={(e) => changeAudio(i, { name: e.target.value })}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={
                      uiText("editing:removeAudioValue", { value: i + 1 })
                    }
                    disabled={busy}
                    onClick={() =>
                      onChange({
                        ...content,
                        audio: content.audio.filter((_, n) => n !== i),
                      })
                    }
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                <div
                  className="relative h-7 overflow-hidden rounded bg-elevated"
                  aria-label={`${a.start_ms / 1000}–${(a.start_ms + a.duration_ms) / 1000} s`}
                >
                  <div
                    className={`absolute inset-y-1 min-w-1 rounded ${a.muted ? "bg-muted-foreground/30" : "bg-accent/60"}`}
                    style={{
                      left: `${(a.start_ms / Math.max(1, durationMs)) * 100}%`,
                      width: `${(a.duration_ms / Math.max(1, durationMs)) * 100}%`,
                    }}
                  />
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
                  <Seconds
                    label={uiText("editing:timelineStartS")}
                    value={a.start_ms}
                    onChange={(n) => changeAudio(i, { start_ms: n })}
                    max={durationMs}
                    disabled={busy}
                  />
                  <Seconds
                    label={uiText("editing:sourceInS")}
                    value={a.in_point_ms}
                    onChange={(n) => changeAudio(i, { in_point_ms: n })}
                    disabled={busy}
                  />
                  <Seconds
                    label={uiText("editing:audioDurationS")}
                    value={a.duration_ms}
                    onChange={(n) => changeAudio(i, { duration_ms: n })}
                    max={durationMs}
                    disabled={busy}
                  />
                  <Seconds
                    label={uiText("editing:fadeInS")}
                    value={a.fade_in_ms}
                    onChange={(n) => changeAudio(i, { fade_in_ms: n })}
                    max={60000}
                    disabled={busy}
                  />
                  <Seconds
                    label={uiText("editing:fadeOutS")}
                    value={a.fade_out_ms}
                    onChange={(n) => changeAudio(i, { fade_out_ms: n })}
                    max={60000}
                    disabled={busy}
                  />
                  <label className="text-xs text-muted-foreground">
                    {uiText("editing:gainDb")}
                    <Input unstyled
                      aria-label={uiText("editing:gainDb")}
                      type="number"
                      min={-60}
                      max={12}
                      step={1}
                      className={`${input} mt-1 text-foreground`}
                      value={a.gain_db}
                      disabled={busy}
                      onChange={(e) =>
                        changeAudio(i, { gain_db: Number(e.target.value) })
                      }
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-4">
                  <StudioSelect
                    aria-label={uiText("editing:audioKind")}
                    className="h-8 rounded border bg-bg px-2 text-xs"
                    value={a.kind}
                    disabled={busy}
                    onValueChange={(selectedValue) =>
                      changeAudio(i, {
                        kind: selectedValue as AudioClip["kind"],
                      })
                    }
                  >
                    <option value="music">{uiText("editing:music")}</option>
                    <option value="dialogue">{uiText("se.bt.dialogue")}</option>
                    <option value="effect">{uiText("editing:effect")}</option>
                  </StudioSelect>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={a.muted}
                      disabled={busy}
                      onChange={(e) =>
                        changeAudio(i, { muted: e.target.checked })
                      }
                    />
                    {uiText("editing:muteThisClip")}
                  </label>
                </div>
              </article>
            ))}
          </>
        ) : (
          <>
            <div className="space-y-3 rounded-lg border border-border bg-bg p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="max-w-xl text-xs leading-5 text-muted-foreground">
                  {uiText("editing:mapReviewedLibraryCaptionsToThisCutIncludingTrimsAnd")}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !content.items.length}
                  onClick={() => mapCaptions.mutate(structuredClone(content))}
                >
                  {mapCaptions.isPending
                    ? uiText("editing:matching")
                    : uiText("editing:matchSourceCaptions")}
                </Button>
              </div>
              {mapCaptions.error && (
                <p role="alert" className="text-xs text-danger">
                  {mapCaptions.error.message}
                </p>
              )}
              {captionPreview && (
                <div className="space-y-2 border-t pt-3">
                  <p role="status" className="text-xs">
                    {uiText("editing:lengthCaptionsAcrossMatchedClipsClipsValueClipsUnmatched", { length: captionPreview.items.length, matched_clips: captionPreview.matched_clips, value: captionPreview.skipped_clips.length ? uiText("editing:theValueThSegmentDidNotMatch", { value: captionPreview.skipped_clips.join("、") }) : "" })}
                  </p>
                  {captionPreview.items.slice(0, 3).map((cue, i) => (
                    <p
                      key={i}
                      className="truncate text-xs text-muted-foreground"
                    >
                      {(cue.start_ms / 1000).toFixed(2)}–
                      {(cue.end_ms / 1000).toFixed(2)}s · {cue.text}
                    </p>
                  ))}
                  <Button
                    size="sm"
                    disabled={
                      busy ||
                      !captionPreview.items.length ||
                      captionPreview.fingerprint !== JSON.stringify(content)
                    }
                    onClick={() => {
                      onChange({ ...content, subtitles: captionPreview.items });
                      setCaptionPreview(null);
                      setCuePage(0);
                    }}
                  >
                    {uiText("editing:replaceCaptionDraftWithMatches")}
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    {captionPreview.fingerprint !== JSON.stringify(content)
                      ? uiText("editing:theCutOrCaptionsChangedMatchAgain")
                      : uiText("editing:undoIsAvailableChangesPersistOnlyWhenSavingTheCut")}
                  </p>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="relative inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm">
                <Upload className="h-4 w-4" />
                {parse.isPending
                  ? uiText("editing:readingTimelinetracks")
                  : uiText("editing:appendSrt")}
                <input
                  aria-label={
                    uiText("editing:importTimelineSubtitles")
                  }
                  type="file"
                  accept=".srt"
                  className="absolute inset-0 w-full cursor-pointer opacity-0"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    setFileError("");
                    if (file) parse.mutate(file);
                    e.target.value = "";
                  }}
                />
              </label>
              <StudioSelect
                aria-label={uiText("editing:subtitleEncoding")}
                className="h-9 rounded-md border bg-bg px-2 text-xs"
                value={encoding}
                onValueChange={(selectedValue) => setEncoding(selectedValue)}
              >
                <option value="utf-8">UTF-8</option>
                <option value="gb18030">GB18030</option>
              </StudioSelect>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  busy || durationMs < 100 || content.subtitles.length >= 10000
                }
                onClick={() => {
                  const start = Math.min(
                    content.subtitles[content.subtitles.length - 1]?.end_ms ||
                      0,
                    Math.max(0, durationMs - 100),
                  );
                  onChange({
                    ...content,
                    subtitles: [
                      ...content.subtitles,
                      {
                        start_ms: start,
                        id: crypto.randomUUID(),
                        end_ms: Math.min(start + 2000, durationMs),
                        text: "",
                      },
                    ],
                  });
                  setCuePage(Math.floor(content.subtitles.length / 50));
                }}
              >
                <Plus className="h-4 w-4" />
                {uiText("editing:addCaption")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={
                  !content.subtitles.length ||
                  content.subtitles.some(
                    (c) =>
                      !c.text.trim() ||
                      c.start_ms < 0 ||
                      c.end_ms <= c.start_ms,
                  )
                }
                onClick={() => downloadSrt(content.subtitles)}
              >
                <Download className="h-4 w-4" />
                {uiText("editing:exportSrtDraft")}
              </Button>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              {uiText("editing:captionsUseTimelineTimeImportsAppendAndCanBeUndone")}
            </p>
            {!content.subtitles.length && (
              <div className="rounded-lg border border-dashed py-8 text-center text-sm text-muted-foreground">
                {uiText("editing:importYourDialogueOrAddACaption")}
              </div>
            )}
            {content.subtitles
              .slice(focused ? focusIndex : page * 50, focused ? focusIndex + 1 : page * 50 + 50)
              .map((c, offset) => {
                const i = focused ? focusIndex : page * 50 + offset;
                return (
                  <article
                    key={c.id??i} data-focus-cue={focused}
                    className="grid gap-3 rounded-lg border p-3 sm:grid-cols-[9rem_minmax(0,1fr)_2rem]"
                    aria-label={`${uiText("editing:captions")} ${i + 1}`}
                    onFocus={event => {
                      if (event.target.matches("input,textarea")) onInspect(c.start_ms, c.end_ms);
                    }}
                  >
                    <textarea
                      aria-label={`${uiText("editing:captionText")} ${i + 1}`}
                      className="min-h-24 w-full resize-y rounded-md border bg-bg p-3 text-sm leading-6"
                      maxLength={4000}
                      value={c.text}
                      disabled={busy}
                      placeholder={uiText("editing:caption")}
                      onChange={(e) => changeCue(i, { text: e.target.value })}
                    />
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-1">
                      <Seconds
                        label={uiText("editing:startS")}
                        value={c.start_ms}
                        onChange={(n) => changeCue(i, { start_ms: n })}
                        max={durationMs}
                        disabled={busy}
                      />
                      <Seconds
                        label={uiText("editing:endS")}
                        value={c.end_ms}
                        onChange={(n) => changeCue(i, { end_ms: n })}
                        max={durationMs}
                        disabled={busy}
                      />
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={
                        uiText("editing:deleteCaptionValue", { value: i + 1 })
                      }
                      disabled={busy}
                      onClick={() =>
                        onChange({
                          ...content,
                          subtitles: content.subtitles.filter(
                            (_, n) => n !== i,
                          ),
                        })
                      }
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                    {focused&&<CueProof cue={c} inspect={onInspect}/>}
                  </article>
                );
              })}
            {content.subtitles.length > 50 && (
              <div className="flex items-center justify-between text-xs">
                <Button
                  variant="ghost"
                  disabled={!page}
                  onClick={() => setCuePage(page - 1)}
                >
                  {uiText("common:previous")}
                </Button>
                <span>
                  {page + 1} / {Math.ceil(content.subtitles.length / 50)}
                </span>
                <Button
                  variant="ghost"
                  disabled={(page + 1) * 50 >= content.subtitles.length}
                  onClick={() => setCuePage(page + 1)}
                >
                  {uiText("common:next")}
                </Button>
              </div>
            )}
          </>
        )}
        {(upload.error || parse.error || fileError) && (
          <p role="alert" className="text-sm text-danger">
            {fileError ||
              (upload.error as Error)?.message ||
              (parse.error as Error)?.message}
          </p>
        )}
      </div>
    </section>
  );
}

export function TimelineSavedHistory({
  projectId,
  timelineId,
  revision,
  dirty,
  disabled,
  onRestore,
  onBusy,
}: {
  projectId: string;
  timelineId: string;
  revision: number;
  dirty: boolean;
  disabled: boolean;
  onRestore: (doc: TimelineDocument) => void;
  onBusy: (busy: boolean) => void;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const confirm = useConfirm();
  const qc = useQueryClient();
  const base = `/projects/${projectId}/timelines/${timelineId}`;
  const history = useQuery({
    queryKey: ["timeline-history", projectId, timelineId, page],
    enabled: open,
    queryFn: () =>
      api.get<{
        items: {
          revision: number;
          label: string;
          created_at: string;
          clips: number;
          audio: number;
          subtitles: number;
          visuals: number;
        }[];
        has_more: boolean;
      }>(`${base}/history?offset=${page * 50}`),
  });
  const restore = useMutation({
    mutationFn: (target: number) =>
      api.post<TimelineDocument>(`${base}/history/${target}/restore`, {
        revision,
      }),
    onSuccess: (doc) => {
      onRestore(doc);
      setPage(0);
      void qc.invalidateQueries({
        queryKey: ["timeline-history", projectId, timelineId],
      });
      void qc.invalidateQueries({
        queryKey: ["timeline-document", projectId, timelineId],
      });
    },
  });
  const reload = useMutation({
    mutationFn: () => api.get<TimelineDocument>(`${base}/document`),
    onSuccess: onRestore,
  });
  useEffect(() => {
    onBusy(restore.isPending || reload.isPending);
  }, [restore.isPending, reload.isPending, onBusy]);
  return (
    <section className="rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <HistoryIcon className="h-4 w-4" />
          {uiText("editing:savedHistory")}
          <span className="text-muted-foreground">v{revision}</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled || reload.isPending || restore.isPending}
          onClick={async () => {
            if (
              !dirty ||
              (await confirm({
                title: uiText("editing:reloadTimeline"),
                message: uiText("editing:unsavedChangesWillBeLostTimelinetracks"),
              }))
            )
              reload.mutate();
          }}
        >
          {uiText("editing:reload")}
        </Button>
      </div>
      {open && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-muted-foreground">
            {uiText("editing:eachSavePreservesClipsAudioAndCaptionsRestoringCreatesA")}
          </p>
          {history.isLoading && (
            <p className="text-sm">{uiText("editing:loadingHistory")}</p>
          )}
          {history.data?.items.length === 0 && (
            <p className="py-3 text-sm text-muted-foreground">
              {uiText("editing:yourSavedRevisionsWillAppearHere")}
            </p>
          )}
          {history.data?.items.map((r) => (
            <div
              key={r.revision}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-elevated px-3 py-2"
            >
              <div className="min-w-0 text-xs">
                <p className="font-medium">
                  v{r.revision} · {r.label}
                </p>
                <p className="mt-1 text-muted-foreground">
                  {new Date(r.created_at).toLocaleString(formatLocale())} · {r.clips}{" "}
                  {uiText("editing:clipsTimelinetracks")} / {r.audio} {uiText("editing:audioTimelinetracks2")} /{" "}
                  {r.subtitles} {uiText("editing:captions")}
                  {" · "}
                  {r.visuals || 0} {uiText("editing:visualLayers")}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  disabled ||
                  restore.isPending ||
                  reload.isPending ||
                  r.revision === revision
                }
                onClick={async () => {
                  if (
                    await confirm({
                      title: uiText("editing:restoreRevisionRevision", { revision: r.revision }),
                      message: dirty
                        ? uiText("editing:unsavedChangesWillBeReplacedSavedHistoryIsPreserved")
                        : uiText("editing:createANewRevisionUsingThisSnapshot"),
                    })
                  )
                    restore.mutate(r.revision);
                }}
              >
                {uiText("nar.restore")}
              </Button>
            </div>
          ))}
          {(page > 0 || history.data?.has_more) && (
            <div className="flex justify-between">
              <Button
                size="sm"
                variant="ghost"
                disabled={!page}
                onClick={() => setPage((p) => p - 1)}
              >
                {uiText("editing:newer")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!history.data?.has_more}
                onClick={() => setPage((p) => p + 1)}
              >
                {uiText("editing:older")}
              </Button>
            </div>
          )}
        </div>
      )}
      {(history.error || restore.error || reload.error) && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {((restore.error || reload.error || history.error) as Error).message}
        </p>
      )}
    </section>
  );
}
