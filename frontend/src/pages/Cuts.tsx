import { usePersistentState } from "@/lib/usePersistentState";
import { DocumentToolbar, ProjectDocumentCards, type DocumentLayout, type DocumentSort } from "@/components/ProjectDocumentCards";
import { StudioSelect } from "@/components/ui/studio-select";
import "./cuts.css";
import "./editing-workspace.css";
import { Film, Plus, X } from "lucide-react";
import { TimelineStudio } from "@/components/TimelineStudio";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel } from "@/components/ui/panel";
import { useToast } from "@/components/ui/toast";
import { useConfirm } from "@/components/ui/confirm";
import { api, blobUrl, type Baseline, type Shot, type Timeline } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

export default function Cuts() {
  const { projectId } = useParams();
  const [search, setSearch] = useSearchParams();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const { t: tr, lang } = useI18n();
  const zh = lang === "zh";
  const selected = search.get("timeline");
  const [filter, setFilter] = useState("");
  const [layout, setLayout] = usePersistentState<DocumentLayout>("cuts-library-layout", "grid");
  const [sort, setSort] = useState<DocumentSort>("updated");
  const [createOpen, setCreateOpen] = useState(false);
  const toast = useToast();
  const confirm = useConfirm();

  const timelineQuery = useQuery({
    queryKey: ["timelines", projectId],
    queryFn: () => api.get<Timeline[]>(`${base}/timelines`),
  });
  const timelines = timelineQuery.data;
  const { data: baselines } = useQuery({
    queryKey: ["baselines", projectId],
    queryFn: () => api.get<Baseline[]>(`${base}/baselines`),
  });
  const { data: shots } = useQuery({
    queryKey: ["all-shots", projectId],
    queryFn: () => api.get<Shot[]>(`${base}/shots`),
    enabled: !!selected,
  });

  const [tlName, setTlName] = useState("");
  const createTl = useMutation({
    mutationFn: async () => {
      const timeline = await api.post<Timeline>(`${base}/timelines`, {
        name: tlName.trim(),
        kind: "main",
      });
      if (search.get("work"))
        await api.post(`${base}/works/${search.get("work")}/timelines`, {
          timeline_id: timeline.id,
        });
      return timeline;
    },
    onSuccess: (timeline) => {
      qc.setQueryData<Timeline[]>(["timelines", projectId], current =>
        [timeline, ...(current ?? []).filter(item => item.id !== timeline.id)]);
      if (!selected) {
        const next = new URLSearchParams(search);
        next.set("timeline", timeline.id);
        setFilter("");
        setSearch(next);
      } else {
        toast.push(zh ? `已创建时间线「${timeline.name}」` : `Created timeline: ${timeline.name}`);
      }
      setTlName("");
      setCreateOpen(false);
      void qc.invalidateQueries({ queryKey: ["timelines", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });

  const [cutName, setCutName] = useState("");
  const [cutKind, setCutKind] = useState("rough");
  const [tlId, setTlId] = useState("");
  const finalize = useMutation({
    mutationFn: async () => {
      const cut = await api.post<{ id: string }>(`${base}/cuts`, {
        name: cutName,
        kind: cutKind,
        timeline_id: tlId,
      });
      return api.post(`${base}/cuts/${cut.id}/finalize`);
    },
    onSuccess: () => {
      setCutName("");
      void qc.invalidateQueries({ queryKey: ["baselines", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });

  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [diff, setDiff] = useState<unknown>(null);
  const compare = useMutation({
    mutationFn: () => api.get(`${base}/baselines/compare?a=${a}&b=${b}`),
    onSuccess: setDiff,
  });

  const matches = timelines?.filter(t => t.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())).sort((a, b) =>
    sort === "name" ? a.name.localeCompare(b.name, lang)
      : (b.updated_at || b.created_at || "").localeCompare(a.updated_at || a.created_at || ""));
  return (
    <div className={selected ? "cuts-page" : "writing-library"}>
      {selected ? <h1 className="sr-only">{tr("cuts.title")}</h1> : (
        <>
          <header className="writing-library-header">
            <h1>{zh ? "剪辑时间线" : "Timelines"}</h1>
            <Button onClick={() => setCreateOpen(true)}><Plus size={16} />{zh ? "新建时间线" : "New timeline"}</Button>
          </header>
          <DocumentToolbar layout={layout} onLayout={setLayout} label={zh ? "搜索时间线" : "Search timelines"} value={filter} onSearch={setFilter}
            sort={sort} onSort={setSort} count={timelineQuery.isSuccess
              ? (zh ? `${matches?.length} 条时间线` : `${matches?.length} timelines`) : ""} />
        </>
      )}
      {createOpen && (
        <form
          className="cuts-create-timeline"
          onSubmit={(e) => {
            e.preventDefault();
            if (tlName.trim() && !createTl.isPending) createTl.mutate();
          }}
        >
          <label>
            {zh ? "时间线名称" : "Timeline name"}
            <Input
              aria-label={zh ? "时间线名称" : "Timeline name"}
              autoFocus
              placeholder={tr("cuts.tlName")}
              value={tlName}
              maxLength={255}
              disabled={createTl.isPending}
              onChange={(e) => setTlName(e.target.value)}
            />
          </label>
          <Button disabled={!tlName.trim() || createTl.isPending}>
            {createTl.isPending
              ? zh
                ? "创建中…"
                : "Creating…"
              : tr("common.new")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={createTl.isPending}
            onClick={() => setCreateOpen(false)}
          >
            {zh ? "取消" : "Cancel"}
          </Button>
        </form>
      )}
      {timelineQuery.isError && (
        <div role="alert" className="cuts-load-error">
          {zh ? "时间线加载失败" : "Could not load timelines"}
          <Button variant="ghost" onClick={() => void timelineQuery.refetch()}>
            {zh ? "重试" : "Retry"}
          </Button>
        </div>
      )}
      {timelineQuery.isLoading && (
        <p role="status">{zh ? "正在读取时间线…" : "Loading timelines…"}</p>
      )}

      {!selected && timelineQuery.isSuccess && (matches?.length ? (
        <ProjectDocumentCards layout={layout} icon={Film} action={zh ? "继续剪辑" : "Open editor"} items={matches.map(t => ({
          id: t.id, name: t.name, to: `?timeline=${encodeURIComponent(t.id)}`,
          updated: t.updated_at,
          summary: t.clip_count == null ? (zh ? "时间线" : "Timeline")
            : t.clip_count ? (zh ? `${t.clip_count} 个画面片段` : `${t.clip_count} picture clips`)
            : (zh ? "尚无画面片段" : "No picture clips"),
          poster: t.poster_hash ? blobUrl(projectId!, t.poster_hash, "thumbnail") : undefined,
        }))} />
      ) : <div className="writing-empty"><Film size={32} strokeWidth={1.5} />
          <h2>{filter.trim() ? (zh ? "没有找到匹配的时间线" : "No matching timelines")
            : (zh ? "还没有时间线" : "No timelines yet")}</h2>
          {filter.trim() && <Button variant="outline" onClick={() => setFilter("")}>{zh ? "清除搜索" : "Clear search"}</Button>}
        </div>)}
      {selected && timelineQuery.isSuccess && !timelines?.some(t => t.id === selected) && (
        <div className="studio-empty"><p>{zh ? "找不到这条时间线" : "Timeline not found"}</p>
          <Button variant="outline" onClick={() => setSearch({})}>{zh ? "返回时间线列表" : "Back to timelines"}</Button>
        </div>
      )}
      {selected && timelines?.some(t => t.id === selected) && (
        <TimelineStudio
          projectId={projectId!}
          timelines={timelines || []}
          shots={shots || []}
          headerAction={
            <Button variant="outline" size="sm" onClick={() => setCreateOpen(!createOpen)}>
              {createOpen ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {zh ? "新建时间线" : "New timeline"}
            </Button>
          }
        />
      )}

      {(!!timelines?.length || !!baselines?.length) && (
        <details className="cuts-delivery-management">
          <summary>
            {zh ? "交付与版本对比" : "Delivery & version comparison"}
            <span>
              {zh
                ? "冻结定剪、保留基线与比较差异"
                : "Freeze cuts, preserve baselines and compare"}
            </span>
          </summary>
          <div className="cuts-delivery-grid">
            {/* 定剪冻结基线 */}
            <Panel title={tr("cuts.baselineFreeze")}>
              <div className="space-y-2">
                <StudioSelect
                  className="h-9 w-full rounded-md border border-border bg-bg px-2 text-sm"
                  value={tlId}
                  onValueChange={(selectedValue) => setTlId(selectedValue)}
                >
                  <option value="">{tr("cuts.selectTl")}</option>
                  {timelines?.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </StudioSelect>
                <div className="flex gap-2">
                  <Input
                    placeholder={tr("cuts.cutName")}
                    value={cutName}
                    onChange={(e) => setCutName(e.target.value)}
                  />
                  <StudioSelect
                    className="h-9 rounded-md border border-border bg-bg px-2 text-sm"
                    value={cutKind}
                    onValueChange={(selectedValue) => setCutKind(selectedValue)}
                  >
                    <option value="rough">{tr("cuts.rough")}</option>
                    <option value="fine">{tr("cuts.fine")}</option>
                    <option value="final">{tr("cuts.final")}</option>
                  </StudioSelect>
                </div>
                <Button
                  className="w-full"
                  size="sm"
                  disabled={!tlId || !cutName || finalize.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        title: tr("cuts.finalize"),
                        message: tr("cuts.finalizeConfirm"),
                        confirmText: tr("cuts.finalize"),
                      })
                    ) {
                      finalize.mutate();
                    }
                  }}
                >
                  {tr("cuts.finalize")}
                </Button>
              </div>
            </Panel>

            {/* 基线 */}
            <Panel title={tr("cuts.baselines")}>
              <div className="space-y-2">
                {baselines?.map((bl) => (
                  <div
                    key={bl.id}
                    className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm"
                  >
                    <span className="font-medium">{bl.name}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {bl.note}
                    </span>
                    <span className="ml-auto flex gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setA(bl.id)}
                      >
                        {tr("cuts.setA")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setB(bl.id)}
                      >
                        {tr("cuts.setB")}
                      </Button>
                    </span>
                  </div>
                ))}
                <div className="flex items-center gap-2 border-t border-border pt-2">
                  <span className="font-code text-xs text-muted-foreground">
                    A: {a.slice(0, 8)} · B: {b.slice(0, 8)}
                  </span>
                  <Button
                    size="sm"
                    disabled={!a || !b}
                    onClick={() => compare.mutate()}
                  >
                    {tr("cuts.compare")}
                  </Button>
                </div>
                {diff != null && (
                  <pre className="overflow-auto rounded-md bg-bg border border-border p-2 text-xs">
                    {JSON.stringify(diff, null, 2)}
                  </pre>
                )}
              </div>
            </Panel>
          </div>
        </details>
      )}
    </div>
  );
}
