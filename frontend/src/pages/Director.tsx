import { useI18n } from "@/lib/i18n";

import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { SelectField } from "@/components/ui/select-field";
import { shotChoices } from "@/lib/shotLabels";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import {
  Camera,
  Download,
  History,
  Pause,
  Play,
  Plus,
  Redo2,
  Save,
  Trash2,
  Undo2,
  Copy,
  Focus,
  Grid3X3,
  Lightbulb,
  Box,
  Maximize2,
  X,
} from "lucide-react";
import "./director.css";
import { navigateTabs } from "@/lib/tab-navigation";
import { fetchApi, api, apiUpload, getToken, type Shot } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button, buttonVariants } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import {
  DirectorViewport,
  type ViewportHandle,
} from "@/components/DirectorViewport";
import {
  person,
  cameraPath,
  sampleCamera,
  patchCamera,
  insertionProgress,
  sceneTemplate,
  type Stage,
  type StageDocument,
  type StageObject,
  type Vec,
  type StageCamera,
  type CameraKeyframe,
} from "@/lib/director";
const input =
  "w-full min-w-0 rounded-lg border border-border bg-background px-2 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary";
function NumberField({
  label,
  value,
  onChange,
  min = -500,
  max = 500,
  step = 0.1,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  useI18n();
  return (
    <label className="min-w-0 space-y-1 text-xs text-muted-foreground">
      <span>{label}</span>
      <Input unstyled
        aria-label={label}
        type="number"
        className={input}
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const n = e.target.valueAsNumber;
          if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
        }}
      />
    </label>
  );
}
function VectorFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Vec;
  onChange: (v: Vec) => void;
}) {
  useI18n();
  return (
    <div className="grid grid-cols-3 gap-2">
      {value.map((v, i) => (
        <NumberField
          key={i}
          label={`${label} ${["X", "Y", "Z"][i]}`}
          value={v}
          onChange={(n) =>
            onChange(value.map((x, j) => (i === j ? n : x)) as Vec)
          }
        />
      ))}
    </div>
  );
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export default function Director() {
  useI18n();
  const { projectId } = useParams();
  return <Workspace key={projectId} projectId={projectId!} />;
}
function Workspace({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const { me } = useAuth(),
    confirm = useConfirm(),
    qc = useQueryClient(),
    root = `/projects/${projectId}`,
    base = root + "/director-scenes",
    viewport = useRef<ViewportHandle>(null);
  const [stage, setStage] = useState<Stage | null>(null),
    [saved, setSaved] = useState(""),
    [selected, setSelected] = useState(""),
    [view, setView] = useState<"layout" | "camera">("layout"),
    [progress, setProgress] = useState(0),
    [playing, setPlaying] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [target, setTarget] = useState(""),
    [cameraTab, setCameraTab] = useState("camera"),
    [historyOpen, setHistoryOpen] = useState(false),
    [historyOffset, setHistoryOffset] = useState(0),
    [offset, setOffset] = useState(0),
    [recovery, setRecovery] = useState<Stage | null>(null);
  const [inspector, setInspector] = useState<"object" | "camera" | "light">(
      "camera",
    ),
    [guides, setGuides] = useState(false),
    [focused, setFocused] = useState(false),
    [exportProgress, setExportProgress] = useState<number | null>(null);
  const [mobilePanel, setMobilePanel] = useState<"preview" | "scene" | "inspector">("preview");
  const [showGestures, setShowGestures] = useState(() => {
    try { return !localStorage.getItem("director.gestures.seen"); } catch { return true; }
  });
  useEffect(() => {
    if (stage && view === "layout" && showGestures) {
      try { localStorage.setItem("director.gestures.seen", "1"); } catch { /* private browsing */ }
    }
  }, [!!stage, view, showGestures]);
  const busyRef = useRef(false),
    exportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => exportAbort.current?.abort(), []);
  const undo = useRef<StageDocument[]>([]),
    redo = useRef<StageDocument[]>([]),
    [historyTick, tick] = useState(0);
  void historyTick;
  const key = `director-draft:${me?.user.id}:${projectId}`;
  const list = useQuery({
    queryKey: ["director-list", projectId, offset],
    queryFn: () =>
      api.get<Pick<Stage, "id" | "name" | "revision">[]>(
        `${base}?offset=${offset}`,
      ),
  });
  const shots = useQuery({
    queryKey: ["shots", projectId],
    queryFn: () => api.get<Shot[]>(root + "/shots"),
  });
  const history = useQuery({
    queryKey: ["director-history", stage?.id, historyOffset],
    queryFn: () =>
      api.get<{ revision: number; created_at: string }[]>(
        `${base}/${stage!.id}/history?offset=${historyOffset}`,
      ),
    enabled: !!stage && historyOpen,
  });
  const dirty = !!stage && JSON.stringify(stage) !== saved;
  useEffect(() => {
    try {
      const d = JSON.parse(localStorage.getItem(key) || "null");
      if (d?.document?.objects && d.id) setRecovery(d);
    } catch {
      /* no saved draft */
    }
  }, [key]);
  useEffect(() => {
    if (!stage) return;
    try {
      if (dirty) localStorage.setItem(key, JSON.stringify(stage));
      else localStorage.removeItem(key);
    } catch {
      setError(uiText("production:theBrowserSDraftStorageIsUnavailablePleaseSaveThe"));
    }
  }, [stage, dirty, key]);
  useEffect(() => {
    const fn = (e: BeforeUnloadEvent) => {
      if (dirty || busy) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", fn);
    return () => window.removeEventListener("beforeunload", fn);
  }, [dirty, busy]);
  useEffect(() => {
    if (!playing || !stage) return;
    let frame = 0;
    const start = performance.now() - progress * stage.document.duration * 1000;
    const animate = () => {
      const t = Math.min(
        1,
        (performance.now() - start) / (stage.document.duration * 1000),
      );
      setProgress(t);
      if (t >= 1) setPlaying(false);
      else frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [playing, stage?.document.duration]);
  async function perform(fn: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setPlaying(false);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e) {
      if ((e as Error).name === "AbortError")
        setMessage(uiText("production:previewExportHasBeenCancelledTheScenesRemainUnchanged"));
      else setError((e as Error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setExportProgress(null);
      exportAbort.current = null;
    }
  }
  function accept(next: Stage) {
    setStage(next);
    setSaved(JSON.stringify(next));
    undo.current = [];
    redo.current = [];
    setSelected("");
    setHistoryOffset(0);
    setProgress(0);
    setInspector("camera");
    setCameraTab("camera");
  }
  function newStage(preset?: "dialogue" | "interior") {
    void perform(async () => {
      if (!(await switchAllowed())) return;
      const next = await api.post<Stage>(base, { name: uiText("production:newShotPreview") });
      accept(next);
      if (preset) {
        undo.current.push(next.document);
        setStage({ ...next, document: sceneTemplate(next.document, preset) });
      }
      await qc.invalidateQueries({ queryKey: ["director-list", projectId] });
    });
  }
  async function switchAllowed() {
    return (
      !dirty ||
      (await confirm({
        title: uiText("production:leavingTheCurrentRehearsal"),
        message: uiText("production:unsavedChangesWillBeLostYouCanCancelAnd"),
      }))
    );
  }
  function change(document: StageDocument) {
    if (!stage || busyRef.current || playing) return;
    undo.current = [...undo.current, stage.document].slice(-100);
    redo.current = [];
    setStage({ ...stage, document });
    tick((n) => n + 1);
  }
  function moveHistory(forward: boolean) {
    if (!stage || busy) return;
    const from = forward ? redo : undo,
      to = forward ? undo : redo,
      next = from.current.pop();
    if (next) {
      to.current.push(stage.document);
      setStage({ ...stage, document: next });
      tick((n) => n + 1);
    }
  }
  function selectObject(id: string) {
    setSelected(id);
    if (id) setInspector("object");
  }
  function duplicateObject() {
    if (
      !stage ||
      busyRef.current ||
      playing ||
      stage.document.objects.length >= 80
    )
      return;
    const source = stage.document.objects.find((o) => o.id === selected);
    if (!source) return;
    const copy = {
      ...structuredClone(source),
      id: crypto.randomUUID(),
      name: uiText("production:valueCopies", { value: source.name.slice(0, 115) }),
      position: [
        Math.min(500, source.position[0] + 0.8),
        source.position[1],
        source.position[2],
      ] as Vec,
    };
    change({ ...stage.document, objects: [...stage.document.objects, copy] });
    selectObject(copy.id);
  }
  function removeObject() {
    if (!stage || busyRef.current || playing || !selected) return;
    change({
      ...stage.document,
      objects: stage.document.objects.filter((o) => o.id !== selected),
    });
    setSelected("");
  }
  function frame(mode: "scene" | "selected" | "front" | "top") {
    setPlaying(false);
    setView("layout");
    viewport.current?.frame(mode);
  }
  function objectChange(changeSet: Partial<StageObject>) {
    if (stage)
      change({
        ...stage.document,
        objects: stage.document.objects.map((o) =>
          o.id === selected ? { ...o, ...changeSet } : o,
        ),
      });
  }
  async function save() {
    if (!stage) return;
    const next = await api.put<Stage>(`${base}/${stage.id}`, {
      name: stage.name,
      revision: stage.revision,
      document: stage.document,
    });
    setStage(next);
    setSaved(JSON.stringify(next));
    setMessage(uiText("production:savedVersionRevision", { revision: next.revision }));
    await qc.invalidateQueries({ queryKey: ["director-list", projectId] });
    await qc.invalidateQueries({ queryKey: ["director-history", stage.id] });
    return next;
  }
  const obj = stage?.document.objects.find((o) => o.id === selected),
    d = stage?.document;
  const path = d ? cameraPath(d) : [];
  const activeFrame = path.find((k) => k.id === cameraTab) ?? path[0];
  const frameIndex = path.findIndex((k) => k.id === activeFrame?.id);
  const nextFrame = path[frameIndex + 1],
    previousFrame = path[frameIndex - 1];
  function chooseFrame(point: CameraKeyframe) {
    setPlaying(false);
    setCameraTab(point.id);
    setProgress(point.at);
    setView("camera");
    setInspector("camera");
  }
  function updateCamera(patch: Partial<StageCamera>) {
    if (d && activeFrame)
      change(
        patchCamera(d, activeFrame.id, { ...activeFrame.camera, ...patch }),
      );
  }
  function updateFrame(
    patch: Partial<Pick<CameraKeyframe, "at" | "hold" | "ease">>,
  ) {
    if (!d || !activeFrame || activeFrame.id === "end_camera") return;
    if (activeFrame.id === "camera") {
      change({
        ...d,
        camera_hold: patch.hold ?? d.camera_hold ?? 0,
        camera_ease: patch.ease ?? d.camera_ease ?? "smooth",
      });
    } else {
      change({
        ...d,
        camera_keyframes: (d.camera_keyframes ?? []).map((k) =>
          k.id === activeFrame.id ? { ...k, ...patch } : k,
        ),
      });
    }
    setProgress(patch.at ?? activeFrame.at);
    setView("camera");
  }
  function addFrame() {
    if (!d || busyRef.current || playing) return;
    const at = insertionProgress(d, progress);
    if (at === null) return;
    const point: CameraKeyframe = {
      id: crypto.randomUUID(),
      at,
      camera: sampleCamera(d, at),
      hold: 0,
      ease: "smooth",
    };
    change({
      ...d,
      camera_keyframes: [...(d.camera_keyframes ?? []), point].sort(
        (a, b) => a.at - b.at,
      ),
    });
    chooseFrame(point);
  }
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (document.querySelector('[role="alertdialog"], [role="dialog"]'))
        return;
      const editing = (e.target as HTMLElement)?.closest(
        'input, textarea, select, [contenteditable="true"]',
      );
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (stage && dirty && stage.name.trim() && !busyRef.current)
          void perform(async () => {
            await save();
          });
        return;
      }
      if (editing || !stage || busyRef.current || playing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        moveHistory(e.shiftKey);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        duplicateObject();
      } else if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        frame(selected ? "selected" : "scene");
      } else if (e.key === "Delete") {
        e.preventDefault();
        removeObject();
      } else if (e.key === "Escape") setFocused(false);
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });
  return (
    <div className={`director-page ${focused ? "is-focused" : ""}`}>
      <header className="director-page-header">
        <div>
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <Camera className="h-4 w-4" />{uiText("nav.director")}</h1>
        </div>
        <Link className={buttonVariants({ variant: "outline" })} to={root + "/storyboard"}>{uiText("production:backToStoryboard2")}</Link>
      </header>
      {error && (
        <div
          role="alert"
          className="director-notice border border-destructive/40 bg-destructive/10 text-sm"
        >
          {error}
        </div>
      )}
      {message && (
        <p role="status" className="director-notice text-xs text-primary">
          {message}
        </p>
      )}
      {recovery && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/40 bg-primary/10 p-3 text-sm">
          <span>{uiText("production:foundAnUnsavedRehearsalDraftName", { name: recovery.name })}</span>
          <Button
            onClick={() =>
              void perform(async () => {
                const current = await api.get<Stage>(`${base}/${recovery.id}`);
                setSaved(JSON.stringify(current));
                setStage({ ...recovery, revision: current.revision });
                setRecovery(null);
                setMessage(
                  uiText("production:theDraftHasBeenRestoredPleaseCheckAndSaveIt"),
                );
              })
            }
          >{uiText("production:restoreDraft")}</Button>
          <Button
            variant="ghost"
            onClick={() => {
              localStorage.removeItem(key);
              setRecovery(null);
            }}
          >{uiText("production:discardTheDraft")}</Button>
        </div>
      )}
      <div className="director-document-bar">
        <StudioSelect
          aria-label={uiText("production:pretakeScene")}
          className="director-scene-select"
          value={stage?.id ?? ""}
          disabled={busy || list.isLoading}
          onValueChange={(selectedValue) => {
            const id = selectedValue;
            if (id)
              void perform(async () => {
                if (await switchAllowed())
                  accept(await api.get<Stage>(`${base}/${id}`));
              });
          }}
        >
          <option value="">
            {list.isLoading ? uiText("production:loadingScene") : uiText("production:selectTheRehearsalScene")}
          </option>
          {stage && !list.data?.some((s) => s.id === stage.id) && (
            <option value={stage.id}>
              {stage.name} · v{stage.revision}
            </option>
          )}
          {list.data?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · v{s.revision}
            </option>
          ))}
        </StudioSelect>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => newStage()}
        >
          <Plus className="mr-1 h-4 w-4" />{uiText("production:createARehearsal")}</Button>
        {offset > 0 && (
          <Button variant="ghost" onClick={() => setOffset(offset - 50)}>{uiText("common:previous")}</Button>
        )}
        {list.data?.length === 50 && (
          <Button variant="ghost" onClick={() => setOffset(offset + 50)}>{uiText("common:next")}</Button>
        )}
        {list.isError && (
          <Button variant="outline" onClick={() => void list.refetch()}>{uiText("production:retrySceneList")}</Button>
        )}
        {stage && (
          <>
            <span className="text-xs text-muted-foreground">
              {dirty ? uiText("production:thereAreUnsavedChanges") : uiText("production:savedVRevision", { revision: stage.revision })}
            </span>
            <div className="ml-auto flex gap-2">
              <Button
                variant="ghost"
                aria-label={uiText("production:cancelRehearsalModifications")}
                disabled={!undo.current.length || busy || playing}
                onClick={() => moveHistory(false)}
              >
                <Undo2 className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                aria-label={uiText("production:reDoRehearsalAndMakeModifications")}
                disabled={!redo.current.length || busy || playing}
                onClick={() => moveHistory(true)}
              >
                <Redo2 className="h-4 w-4" />
              </Button>
              <Button
                disabled={busy || !dirty || !stage.name.trim()}
                onClick={() =>
                  void perform(async () => {
                    await save();
                  })
                }
              >
                <Save className="mr-1 h-4 w-4" />{uiText("production:saveScene")}</Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setHistoryOpen(!historyOpen)}
              >
                <History className="mr-1 h-4 w-4" />{uiText("production:history")}</Button>
            </div>
          </>
        )}
      </div>
      {!stage ? (
        <div className="grid min-h-[440px] place-items-center rounded-2xl border border-dashed border-border bg-card p-8 text-center">
          <div className="max-w-lg space-y-4">
            <Camera className="mx-auto h-12 w-12 text-primary/70" />
            <h2 className="text-lg">{uiText("production:startingWithTheSet")}</h2>
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="outline" disabled={busy} onClick={() => newStage("dialogue")}>{uiText("production:twoPersonDialogue")}</Button>
              <Button variant="outline" disabled={busy} onClick={() => newStage("interior")}>{uiText("production:indoorScene")}</Button>
            </div>
          </div>
        </div>
      ) : (
        d && (
          <>
            {historyOpen && (
              <div className="rounded-xl border border-border bg-card p-4">
                <h2 className="mb-3 text-sm font-medium">{uiText("production:sceneVersion")}</h2>
                {history.isError ? (
                  <Button onClick={() => void history.refetch()}>{uiText("production:reloadHistory")}</Button>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {history.data?.map((h) => (
                      <Button
                        key={h.revision}
                        variant="outline"
                        disabled={busy || h.revision === stage.revision}
                        onClick={() =>
                          void perform(async () => {
                            if (
                              !(await confirm({
                                title: uiText("production:restoreVersionRevision", { revision: h.revision }),
                                message:
                                  uiText("production:theRestorationWillCreateANewVersionTheCurrent"),
                              }))
                            )
                              return;
                            accept(
                              await api.post<Stage>(
                                `${base}/${stage.id}/history/${h.revision}/restore`,
                                { revision: stage.revision },
                              ),
                            );
                            await qc.invalidateQueries({
                              queryKey: ["director-history", stage.id],
                            });
                            await qc.invalidateQueries({
                              queryKey: ["director-list", projectId],
                            });
                          })
                        }
                      >{uiText("production:restoreVRevision", { revision: h.revision })}</Button>
                    ))}
                  </div>
                )}
                {historyOffset > 0 && (
                  <Button
                    variant="ghost"
                    onClick={() => setHistoryOffset(historyOffset - 50)}
                  >{uiText("production:latestVersion")}</Button>
                )}
                {history.data?.length === 50 && (
                  <Button
                    variant="ghost"
                    onClick={() => setHistoryOffset(historyOffset + 50)}
                  >{uiText("production:earlierVersions")}</Button>
                )}
              </div>
            )}
            <nav className="director-mobile-tabs" aria-label={uiText("production:directorSConsoleWorkspace")}>
              {([
                ["preview", uiText("production:visualsAndOutputs")],
                ["scene", uiText("production:scenesAndSets")],
                ["inspector", uiText("production:objectAndCameraPositions")],
              ] as const).map(([tab, label]) => (
                <button
                  key={tab}
                  aria-pressed={mobilePanel === tab}
                  aria-controls={`director-mobile-${tab}`}
                  onClick={() => { setMobilePanel(tab); setFocused(false); }}
                >
                  {label}
                </button>
              ))}
            </nav>
            <div className="director-workspace" data-mobile-panel={mobilePanel}>
              <aside id="director-mobile-scene" className="director-scene-panel space-y-4">
                <h2 className="director-panel-title">
                  <Box className="h-4 w-4" />{uiText("production:scenesAndSets2")}</h2>
                <label className="block space-y-2 text-xs">{uiText("production:previewName")}<input
                    aria-label={uiText("production:previewName")}
                    className={input}
                    maxLength={120}
                    value={stage.name}
                    disabled={busy}
                    onChange={(e) =>
                      setStage({ ...stage, name: e.target.value })
                    }
                  />
                </label>
                <fieldset disabled={busy || playing} className="space-y-2">
                  <legend className="mb-2 text-xs text-muted-foreground">{uiText("production:startingWithTheSet")}</legend>
                  <Button
                    className="w-full"
                    variant="outline"
                    onClick={() =>
                      void perform(async () => {
                        if (
                          d.objects.length &&
                          !(await confirm({
                            title: uiText("production:usingATwoPersonDialogueSet"),
                            message: uiText("production:theCurrentSetWillBeReplacedYouCanRestore"),
                          }))
                        )
                          return;
                        undo.current.push(d);
                        setStage({
                          ...stage,
                          document: sceneTemplate(d, "dialogue"),
                        });
                        redo.current = [];
                      })
                    }
                  >{uiText("production:twoPersonDialogue")}</Button>
                  <Button
                    className="w-full"
                    variant="outline"
                    onClick={() =>
                      void perform(async () => {
                        if (
                          d.objects.length &&
                          !(await confirm({
                            title: uiText("production:usingIndoorSet"),
                            message: uiText("production:theCurrentSetWillBeReplacedYouCanRestore"),
                          }))
                        )
                          return;
                        undo.current.push(d);
                        setStage({
                          ...stage,
                          document: sceneTemplate(d, "interior"),
                        });
                        redo.current = [];
                      })
                    }
                  >{uiText("production:indoorScene")}</Button>
                </fieldset>
                <div className="director-object-list space-y-2">
                  <h2 className="text-xs text-muted-foreground">{uiText("production:sceneObjectLength80", { length: d.objects.length })}</h2>
                  {d.objects.map((o) => (
                    <button
                      key={o.id}
                      disabled={busy}
                      aria-pressed={o.id === selected}
                      className={`flex w-full items-center gap-2 rounded-lg border p-2 text-left text-xs ${o.id === selected ? "border-primary bg-primary/10" : "border-transparent hover:bg-muted"}`}
                      onClick={() => selectObject(o.id)}
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ background: o.color }}
                      />
                      <span className="truncate">{o.name}</span>
                    </button>
                  ))}
                  {!d.objects.length && (
                    <p className="py-5 text-xs leading-6 text-muted-foreground">{uiText("production:selectASetFromTheTopOrStartRehearsing")}</p>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {(["person", "box", "sphere", "wall"] as const).map(
                    (kind, i) => (
                      <Button
                        variant="outline"
                        key={kind}
                        disabled={busy || playing || d.objects.length >= 80}
                        onClick={() => {
                          const o = {
                            ...person(
                              [uiText("bible.cat.character"), uiText("production:tabletop"), uiText("production:sphere"), uiText("production:wallSurface")][i],
                              (d.objects.length % 5) - 2,
                            ),
                            kind,
                          };
                          change({ ...d, objects: [...d.objects, o] });
                          selectObject(o.id);
                        }}
                      >
                        {[uiText("production:characters"), uiText("production:stage"), uiText("production:spheres"), uiText("production:wallDirector")][i]}
                      </Button>
                    ),
                  )}
                </div>
              </aside>
              <section id="director-mobile-preview" className="director-stage-panel">
                <div className="director-viewport">
                  <DirectorViewport
                    ref={viewport}
                    document={d}
                    selected={selected}
                    view={view}
                    progress={progress}
                    disabled={busy || playing}
                    guides={guides}
                    onSelect={selectObject}
                    onMove={(id, position) =>
                      change({
                        ...d,
                        objects: d.objects.map((o) =>
                          o.id === id ? { ...o, position } : o,
                        ),
                      })
                    }
                  />
                  <div className="director-view-toolbar">
                    {(["layout", "camera"] as const).map((v, i) => (
                      <button
                        key={v}
                        className={`rounded px-3 py-2 text-xs ${v === view ? "bg-white/20" : ""}`}
                        aria-pressed={v === view}
                        disabled={busy}
                        onClick={() => {
                          setPlaying(false);
                          setView(v);
                        }}
                      >
                        {[uiText("production:setView"), uiText("production:cameraView")][i]}
                      </button>
                    ))}
                  </div>
                  <div className="director-view-actions">
                    <button
                      title={uiText("production:threePointCompositionGuideLines")}
                      aria-label={uiText("production:compositionAuxiliaryLines")}
                      aria-pressed={guides}
                      disabled={busy}
                      onClick={() => {
                        setGuides(!guides);
                        setView("camera");
                      }}
                    >
                      <Grid3X3 />
                    </button>
                    <button
                      title={uiText("production:focusOnTheSelectedObjectF")}
                      aria-label={uiText("production:focusOnTheSelectedObject")}
                      disabled={busy || !obj}
                      onClick={() => frame("selected")}
                    >
                      <Focus />
                    </button>
                    <button
                      title={focused ? uiText("production:exitFocus") : uiText("production:focusOnTheShot")}
                      aria-label={focused ? uiText("production:exitFocus") : uiText("production:focusOnTheShot")}
                      aria-pressed={focused}
                      onClick={() => setFocused(!focused)}
                    >
                      {focused ? <X /> : <Maximize2 />}
                    </button>
                  </div>
                  <div className="director-angle-toolbar">
                    {(["scene", "front", "top"] as const).map((mode, i) => (
                      <button
                        key={mode}
                        disabled={busy}
                        onClick={() => frame(mode)}
                      >
                        {[uiText("production:wideShot"), uiText("production:frontView"), uiText("production:highAngle")][i]}
                      </button>
                    ))}
                  </div>
                  {view === "layout" ? <div className="director-view-hint">
                    {showGestures && <p id="director-gesture-guide">
                      <span className="director-desktop-hint">{uiText("production:dragToRotateRightClickToPanScrollWith")}</span>
                      <span className="director-touch-hint">{uiText("production:singleFingerRotationDoubleFingerPanningAndZoomingDrag")}</span>
                    </p>}
                    <button type="button" className="pointer-events-auto rounded-md bg-black/60 px-2 py-1 text-xs text-white"
                      aria-expanded={showGestures} onClick={() => setShowGestures(current => !current)}>
                      {uiText(showGestures ? "production:hideGestures" : "production:showGestures")}
                    </button>
                  </div> : <p className="director-view-hint">{uiText("production:actualScreeningNoEntryOutsideTheSafetyFrameFor")}</p>}
                </div>
                <div className="director-playback">
                  <Button
                    aria-label={playing ? uiText("production:pauseRehearsal") : uiText("production:playPreview")}
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setView("camera");
                      if (progress >= 1) setProgress(0);
                      setPlaying(!playing);
                    }}
                  >
                    {playing ? (
                      <Pause className="h-4 w-4" />
                    ) : (
                      <Play className="h-4 w-4" />
                    )}
                  </Button>
                  <input
                    aria-label={uiText("production:previewProgress")}
                    className="min-w-0 flex-1 accent-primary"
                    type="range"
                    min={0}
                    max={1}
                    step={0.001}
                    value={progress}
                    disabled={busy}
                    onChange={(e) => {
                      setPlaying(false);
                      setProgress(+e.target.value);
                      setView("camera");
                    }}
                  />
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {(progress * d.duration).toFixed(1)} / {d.duration}s
                  </span>
                </div>
                <section
                  className="director-motion-strip"
                  aria-label={uiText("production:cameraMovementKeyframes")}
                >
                  <div className="director-motion-heading">
                    <span>{uiText("production:cinematographyLengthCameraPositions", { length: path.length })}</span>
                    <Button
                      variant="ghost"
                      disabled={
                        busy ||
                        playing ||
                        insertionProgress(d, progress) === null
                      }
                      onClick={addFrame}
                    >
                      <Plus className="h-3 w-3" />{uiText("production:addCameraPosition")}</Button>
                  </div>
                  <div className="director-motion-track">
                    <div
                      className="director-motion-playhead"
                      style={{ left: `${progress * 100}%` }}
                    />
                    {path.map((point, index) => (
                      <button
                        key={point.id}
                        aria-label={uiText("production:cameraPositionValue", { value: index + 1 })}
                        aria-pressed={point.id === activeFrame?.id}
                        title={`${index === 0 ? uiText("production:startingPoint") : index === path.length - 1 ? uiText("production:end") : uiText("production:seatValue", { value: index + 1 })} · ${(point.at * d.duration).toFixed(2)}s${point.hold ? uiText("production:stayForValueSeconds", { value: (point.hold * d.duration).toFixed(2) }) : ""}`}
                        disabled={busy || playing}
                        style={{ left: `${point.at * 100}%` }}
                        onClick={() => chooseFrame(point)}
                      >
                        {index + 1}
                      </button>
                    ))}
                  </div>
                  <div className="director-motion-times">
                    <span>0s</span>
                    <span>{uiText("production:dragTheProgressBarToSelectAPositionThen")}</span>
                    <span>{d.duration}s</span>
                  </div>
                </section>
                <div className="director-delivery">
                  <div className="director-panel-title">
                    <Camera className="h-4 w-4" />{uiText("production:outputsAndStoryboardReferences")}{" "}
                    <span className="ml-auto text-[10px] font-normal text-muted-foreground">
                      {d.aspect} · {d.duration}s
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () =>
                          download(
                            await viewport.current!.capture(),
                            `${stage.name}.png`,
                          ),
                        )
                      }
                    >
                      <Download className="mr-1 h-4 w-4" />{uiText("production:downloadTheShotImages")}</Button>
                    <Button
                      variant="outline"
                      disabled={busy || dirty}
                      onClick={() =>
                        void perform(async () => {
                          if (dirty)
                            throw Error(uiText("production:saveTheSceneFirstThenExportTheCameraFootage"));
                          setView("camera");
                          const controller = new AbortController();
                          exportAbort.current = controller;
                          setExportProgress(0);
                          const frames = await viewport.current!.record(
                              setExportProgress,
                              controller.signal,
                            ),
                            form = new FormData();
                          form.append("revision", String(stage.revision));
                          frames.forEach((f, i) =>
                            form.append("frames", f, `${i}.jpg`),
                          );
                          const response = await fetchApi(
                            `/api/v1${base}/${stage.id}/previsualization`,
                            {
                              method: "POST",
                              headers: {
                                Authorization: `Bearer ${getToken() ?? ""}`,
                              },
                              body: form,
                              signal: controller.signal,
                            },
                          );
                          if (!response.ok) {
                            const error = await response
                              .json()
                              .catch(() => null);
                            throw Error(
                              error?.error?.message || uiText("production:preRenderingVideoSynthesisFailed"),
                            );
                          }
                          download(await response.blob(), `${stage.name}.mp4`);
                          setMessage(uiText("production:previewVideoHasBeenExported"));
                        })
                      }
                    >{uiText("production:exportCinematographyVideo")}</Button>
                    <SelectField
                      label={uiText("production:referenceBackfillShot")}
                      placeholder={uiText("production:selectTheBackfillLens")}
                      searchPlaceholder={uiText("production:searchShotsOrScenes")}
                      searchable
                      className={`${input} max-w-60`}
                      value={target}
                      disabled={busy}
                      onChange={setTarget}
                      options={[
                        ...(target ? [{ value: "", label: uiText("production:clearSelectionDirector") }] : []),
                        ...shotChoices(shots.data ?? []),
                      ]}
                    />
                    <Button
                      disabled={busy || !target || dirty}
                      onClick={() =>
                        void perform(async () => {
                          const blob = await viewport.current!.capture(),
                            form = new FormData();
                          form.append("file", blob, "director.png");
                          form.append("revision", String(stage.revision));
                          form.append("shot_id", target);
                          form.append("request_key", crypto.randomUUID());
                          form.append("progress", String(progress));
                          await apiUpload(
                            `${base}/${stage.id}/references`,
                            form,
                          );
                          await qc.invalidateQueries({
                            queryKey: ["generations"],
                          });
                          setMessage(
                            uiText("production:theShotHasBeenAddedToTheCandidateList"),
                          );
                        })
                      }
                    >{uiText("production:addShotCandidates")}</Button>
                  </div>
                  {shots.isError && (
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void shots.refetch()}
                    >{uiText("production:shotLoadingFailedClickToRetry")}</Button>
                  )}
                  {!shots.isLoading &&
                    !shots.isError &&
                    !shots.data?.length && (
                      <p className="text-xs text-muted-foreground">{uiText("production:thereAreNoShotsAvailableCreateOneInThe")}</p>
                    )}
                  {exportProgress !== null && (
                    <div className="director-export-progress" role="status">
                      <progress
                        aria-label={uiText("production:previewExportProgress")}
                        max={1}
                        value={exportProgress}
                      />
                      <span>
                        {exportProgress < 1
                          ? uiText("production:renderingTheScreenValue", { value: Math.round(exportProgress * 100) })
                          : uiText("production:videoSynthesisInProgress")}
                      </span>
                      <Button
                        variant="ghost"
                        onClick={() => exportAbort.current?.abort()}
                      >{uiText("production:cancelExport")}</Button>
                    </div>
                  )}
                  <p className="text-xs leading-5 text-muted-foreground">
                    {busy
                      ? uiText("production:processingPleaseWait")
                      : dirty
                        ? uiText("production:saveBeforeApplyingTheReferenceImageWillBeLinkedTo")
                        : uiText("production:previewsAreUsedForReferenceInCompositionPositioningAnd")}{" "}{uiText("production:theCameraFootageIsRecordedAccordingToTheCurrent")}</p>
                </div>
              </section>
              <aside id="director-mobile-inspector" className="director-inspector">
                <div
                  className="director-inspector-tabs"
                  role="tablist"
                  aria-label={uiText("production:previewParameters")}
                  onKeyDown={navigateTabs}
                >
                  {(["object", "camera", "light"] as const).map((tab, i) => (
                    <button
                      key={tab}
                      id={`director-tab-${tab}`}
                      role="tab"
                      tabIndex={inspector === tab ? 0 : -1}
                      aria-selected={inspector === tab}
                      aria-controls={`director-panel-${tab}`}
                      onClick={() => setInspector(tab)}
                    >
                      {i === 0 ? <Box /> : i === 1 ? <Camera /> : <Lightbulb />}
                      {[uiText("production:item"), uiText("production:cameraPosition"), uiText("production:lighting")][i]}
                    </button>
                  ))}
                </div>
                <fieldset disabled={busy || playing} className="space-y-4">
                  <div
                    hidden={inspector !== "object"}
                    role="tabpanel"
                    id="director-panel-object"
                    aria-labelledby="director-tab-object"
                  >
                    {obj ? (
                      <section className="space-y-3">
                        <div className="flex items-center justify-between">
                          <h2 className="text-sm font-medium">{uiText("production:objectSettings")}</h2>
                          <Button
                            variant="ghost"
                            aria-label={uiText("production:copySelectedObject")}
                            title={uiText("production:copyCtrlD")}
                            disabled={d.objects.length >= 80}
                            onClick={duplicateObject}
                          >
                            <Copy className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            aria-label={uiText("production:deleteTheSelectedObject")}
                            onClick={removeObject}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                        <label className="block space-y-1 text-xs">{uiText("production:objectName")}<input
                            aria-label={uiText("production:objectName")}
                            className={input}
                            value={obj.name}
                            maxLength={120}
                            onChange={(e) =>
                              objectChange({ name: e.target.value })
                            }
                          />
                        </label>
                        <VectorFields
                          label={uiText("production:location")}
                          value={obj.position}
                          onChange={(position) => objectChange({ position })}
                        />
                        <div className="grid grid-cols-2 gap-2">
                          <NumberField
                            label={uiText("production:angleOfOrientation")}
                            value={obj.rotation}
                            onChange={(rotation) => objectChange({ rotation })}
                            min={-360}
                            max={360}
                            step={5}
                          />
                          <NumberField
                            label={uiText("production:objectSize")}
                            value={obj.scale}
                            onChange={(scale) => objectChange({ scale })}
                            min={0.1}
                            max={20}
                          />
                        </div>
                        <label className="flex items-center justify-between text-xs">{uiText("production:objectColor")}<input
                            aria-label={uiText("production:objectColor")}
                            type="color"
                            value={obj.color}
                            onChange={(e) =>
                              objectChange({ color: e.target.value })
                            }
                          />
                        </label>
                        {obj.kind === "person" && (
                          <label className="block space-y-1 text-xs">{uiText("production:pose")}<StudioSelect
                              aria-label={uiText("production:characterPostures")}
                              className={input}
                              value={obj.pose}
                              onValueChange={(selectedValue) =>
                                objectChange({
                                  pose: selectedValue as StageObject["pose"],
                                })
                              }
                            >
                              <option value="standing">{uiText("production:standing")}</option>
                              <option value="sitting">{uiText("production:sittingPosition")}</option>
                            </StudioSelect>
                          </label>
                        )}
                      </section>
                    ) : (
                      <p className="text-xs leading-6 text-muted-foreground">{uiText("production:selectACharacterOrPropAndAdjustItsPosition")}</p>
                    )}
                  </div>
                  <section
                    hidden={inspector !== "camera"}
                    role="tabpanel"
                    id="director-panel-camera"
                    aria-labelledby="director-tab-camera"
                    className="space-y-3"
                  >
                    <h2 className="text-sm font-medium">{uiText("production:cameraPositionsAndFraming")}</h2>
                    <div className="flex flex-wrap gap-2">
                      {path.map((point, i) => (
                        <Button
                          key={point.id}
                          variant={
                            activeFrame.id === point.id ? "default" : "outline"
                          }
                          onClick={() => chooseFrame(point)}
                        >
                          {i === 0
                            ? uiText("production:initialPosition")
                            : i === path.length - 1
                              ? uiText("production:endingCameraPosition")
                              : uiText("production:seatValue", { value: i + 1 })}
                        </Button>
                      ))}
                    </div>
                    {activeFrame.id !== "camera" &&
                      activeFrame.id !== "end_camera" && (
                        <div className="director-keyframe-time">
                          <NumberField
                            label={uiText("production:arrivalTimeSeconds")}
                            value={Number(
                              (activeFrame.at * d.duration).toFixed(4),
                            )}
                            min={
                              (previousFrame.at + previousFrame.hold + 0.01) *
                              d.duration
                            }
                            max={
                              (nextFrame.at - activeFrame.hold - 0.01) *
                              d.duration
                            }
                            step={0.1}
                            onChange={(seconds) =>
                              updateFrame({ at: seconds / d.duration })
                            }
                          />
                          <Button
                            variant="ghost"
                            aria-label={uiText("production:removeTheCurrentCameraPosition")}
                            onClick={() => {
                              change({
                                ...d,
                                camera_keyframes: (
                                  d.camera_keyframes ?? []
                                ).filter((k) => k.id !== activeFrame.id),
                              });
                              chooseFrame(previousFrame);
                            }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      )}
                    {nextFrame && (
                      <div className="grid grid-cols-2 gap-2">
                        <NumberField
                          label={uiText("production:durationSeconds")}
                          value={Number(
                            (activeFrame.hold * d.duration).toFixed(4),
                          )}
                          min={0}
                          max={Math.max(
                            0,
                            (nextFrame.at - activeFrame.at - 0.01) * d.duration,
                          )}
                          step={0.1}
                          onChange={(seconds) =>
                            updateFrame({ hold: seconds / d.duration })
                          }
                        />
                        <label className="space-y-1 text-xs text-muted-foreground">
                          <span>{uiText("production:goToTheNextCamera")}</span>
                          <StudioSelect
                            aria-label={uiText("production:cameraSpeedCurve")}
                            className={input}
                            value={activeFrame.ease}
                            onValueChange={(selectedValue) =>
                              updateFrame({
                                ease: selectedValue as CameraKeyframe["ease"],
                              })
                            }
                          >
                            <option value="smooth">{uiText("production:smoothStartAndEnd")}</option>
                            <option value="linear">{uiText("production:constantSpeed")}</option>
                          </StudioSelect>
                        </label>
                      </div>
                    )}
                    <Button
                      variant="outline"
                      className="w-full"
                      disabled={view !== "layout"}
                      onClick={() => updateCamera(viewport.current!.camera())}
                    >{uiText("production:setTheCameraPerspectiveToThisPosition")}</Button>
                    {view !== "layout" && (
                      <p className="text-[11px] leading-5 text-muted-foreground">{uiText("production:switchToTheSetPerspectiveFindTheCompositionAndSet")}</p>
                    )}
                    <Button
                      variant="ghost"
                      className="w-full"
                      onClick={() =>
                        change({
                          ...d,
                          [activeFrame.id === "camera"
                            ? "end_camera"
                            : "camera"]: structuredClone(activeFrame.camera),
                        })
                      }
                    >{uiText("production:copyTo")}{activeFrame.id === "camera" ? uiText("production:end") : uiText("production:startingPoint")}{uiText("production:cameraPosition")}</Button>
                    <VectorFields
                      label={uiText("production:cameraPosition")}
                      value={activeFrame.camera.position}
                      onChange={(position) => updateCamera({ position })}
                    />
                    <VectorFields
                      label={uiText("production:lookAt")}
                      value={activeFrame.camera.target}
                      onChange={(target) => updateCamera({ target })}
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label={uiText("production:angleOfView")}
                        value={activeFrame.camera.fov}
                        min={15}
                        max={100}
                        step={1}
                        onChange={(fov) => updateCamera({ fov })}
                      />
                      <NumberField
                        label={uiText("production:numberOfRehearsalSeconds")}
                        value={d.duration}
                        min={1}
                        max={15}
                        step={1}
                        onChange={(duration) => change({ ...d, duration })}
                      />
                    </div>
                    {path.length > 2 && (
                      <p className="text-[11px] leading-5 text-muted-foreground">{uiText("production:adjustingTheTotalRehearsalDurationWillProportionallyAdjustThe")}</p>
                    )}
                    <label className="block space-y-1 text-xs">{uiText("wb.info.ratio")}<StudioSelect
                        aria-label={uiText("wb.info.ratio")}
                        className={input}
                        value={d.aspect}
                        onValueChange={(selectedValue) =>
                          change({
                            ...d,
                            aspect: selectedValue as StageDocument["aspect"],
                          })
                        }
                      >
                        <option>16:9</option>
                        <option>9:16</option>
                        <option>1:1</option>
                      </StudioSelect>
                    </label>
                  </section>
                  <section
                    hidden={inspector !== "light"}
                    role="tabpanel"
                    id="director-panel-light"
                    aria-labelledby="director-tab-light"
                    className="space-y-3"
                  >
                    <h2 className="text-sm font-medium">{uiText("production:lightingAndEnvironment")}</h2>
                    <VectorFields
                      label={uiText("production:lighting")}
                      value={d.lighting.position}
                      onChange={(position) =>
                        change({ ...d, lighting: { ...d.lighting, position } })
                      }
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label={uiText("production:mainLightIntensity")}
                        min={0}
                        max={10}
                        value={d.lighting.intensity}
                        onChange={(intensity) =>
                          change({
                            ...d,
                            lighting: { ...d.lighting, intensity },
                          })
                        }
                      />
                      <NumberField
                        label={uiText("production:environmentalBrightness")}
                        min={0}
                        max={3}
                        value={d.lighting.ambient}
                        onChange={(ambient) =>
                          change({ ...d, lighting: { ...d.lighting, ambient } })
                        }
                      />
                    </div>
                    <label className="flex items-center justify-between text-xs">{uiText("production:lightColor")}<input
                        aria-label={uiText("production:lightColor")}
                        type="color"
                        value={d.lighting.color}
                        onChange={(e) =>
                          change({
                            ...d,
                            lighting: { ...d.lighting, color: e.target.value },
                          })
                        }
                      />
                    </label>
                    {(["background", "ground"] as const).map((k, i) => (
                      <label
                        key={k}
                        className="flex items-center justify-between text-xs"
                      >
                        {[uiText("production:backgroundColor"), uiText("production:groundColor")][i]}
                        <input
                          aria-label={[uiText("production:backgroundColor"), uiText("production:groundColor")][i]}
                          type="color"
                          value={d[k]}
                          onChange={(e) =>
                            change({ ...d, [k]: e.target.value })
                          }
                        />
                      </label>
                    ))}
                  </section>
                </fieldset>
              </aside>
            </div>
          </>
        )
      )}
    </div>
  );
}
