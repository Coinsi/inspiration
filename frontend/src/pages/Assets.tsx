import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckSquare,
  ImageOff,
  LayoutGrid,
  List,
  Plus,
  Share2,
  SlidersHorizontal,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  AssetActions,
  assetPath,
  invalidateAssetLists,
  useAssetPermissions,
  useAssetTrash,
} from "@/components/AssetActions";
import AssetGraph from "@/components/AssetGraph";
import { countForSort, groupByArtwork, type SortKey } from "@/lib/asset-display";
import { MaterialTabs } from "@/components/MaterialTabs";
import { SceneMaterials } from "@/components/SceneMaterials";
import { storyScope } from "@/lib/story-scope";
import { AssetGallery, AssetList, type BrowseTools } from "@/components/AssetResults";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { api, apiUpload, ASSET_TYPES, type Asset } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { usePersistentState } from "@/lib/usePersistentState";
import { useWorkspaceScroll } from "@/lib/useWorkspaceScroll";

const PAGE_SIZE = 48;
const commonTypes = ["character", "location", "prop"];
type SortDir = "asc" | "desc";
type View = "cards" | "list" | "graph";

export default function Assets() {
  const { projectId } = useParams();
  return <AssetsContent key={projectId} projectId={projectId!} />;
}

function AssetsContent({ projectId }: { projectId: string }) {
  const qc = useQueryClient(),
    navigate = useNavigate(),
    location = useLocation();
  const [params, setParams] = useSearchParams();
  const scope = storyScope(params);
  const scopeKey = scope.toString();
  const inScene = scope.has("scene_id");
  const toast = useToast(),
    { t, lang } = useI18n();
  const zh = lang === "zh";
  const { canEdit } = useAssetPermissions(projectId);
  const base = `/projects/${projectId}`;
  const here = location.pathname + location.search;
  const [filter, setFilter] = usePersistentState(`assets.type.${projectId}`, "");
  const [q, setQ] = usePersistentState(`assets.search.${projectId}`, "");
  const [tag, setTag] = usePersistentState(`assets.tag.${projectId}`, "");
  const [view, setView] = usePersistentState<View>(`assets.view.${projectId}`, "list");
  const [page, setPage] = usePersistentState(`assets.page.${projectId}`, 0);
  const [sortKey, setSortKey] = usePersistentState<SortKey>(
    `assets.sort.${projectId}`,
    "shot_count",
  );
  const [sortDir, setSortDir] = usePersistentState<SortDir>(
    `assets.sortDirection.${projectId}`,
    "desc",
  );
  const [query, setQuery] = useState(q.trim());
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [name, setName] = useState("");
  const [type, setType] = useState("character");

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [q]);

  const fileInput = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<Asset | null>(null);
  const upload = useMutation({
    mutationFn: ({ asset, file }: { asset: Asset; file: File }) => {
      const data = new FormData();
      data.append("file", file);
      return apiUpload(`${base}/assets/${asset.id}/reference-images`, data);
    },
    onSuccess: (_, { asset }) => {
      void qc.invalidateQueries({ queryKey: ["asset", asset.id] });
      void qc.invalidateQueries({ queryKey: ["asset-refimg", asset.id] });
      invalidateAssetLists(qc, projectId);
      toast.push(t("toast.refUploaded"), "success");
    },
    onError: error => toast.push(error.message, "error"),
  });

  const list = useQuery({
    queryKey: ["assets", projectId, filter, query, scopeKey, "usage-scope"],
    queryFn: () => {
      const search = new URLSearchParams(scopeKey);
      search.set("usage_scope", "true");
      if (filter) search.set("type", filter);
      if (query) search.set("q", query);
      return api.get<Asset[]>(`${base}/assets?${search}`);
    },
  });
  const availableTags = useMemo(() => {
    const options = new Set<string>(tag ? [tag] : []);
    for (const asset of list.data ?? []) for (const value of asset.tags) options.add(value);
    return [...options].sort((a, b) => a.localeCompare(b, lang));
  }, [list.data, tag, lang]);
  const sorted = useMemo(() => {
    const rows = (list.data ?? []).filter((a) => !tag || a.tags.includes(tag));
    const direction = sortDir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      if (sortKey === "name" || sortKey === "type")
        return a[sortKey].localeCompare(b[sortKey], lang) * direction;
      return (countForSort(a, sortKey) - countForSort(b, sortKey)) * direction;
    });
    if (view !== "cards") return rows;
    const { illustrated, missing } = groupByArtwork(rows, inScene);
    return [...illustrated, ...missing];
  }, [list.data, tag, sortKey, sortDir, lang, view, inScene]);
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const pageIndex = Math.min(Math.max(0, page), pages - 1);
  const visible = sorted.slice(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE);
  const ready = list.isSuccess && query === q.trim();
  useEffect(() => {
    if (ready && page !== pageIndex) setPage(pageIndex);
  }, [ready, pageIndex, page, setPage]);
  useWorkspaceScroll(
    `assets.${projectId}.${view}.${pageIndex}.${filter}.${query}.${tag}.${sortKey}.${sortDir}.${scopeKey}`,
    ready,
  );

  function changeFilter(set: (value: string) => void, next: string) {
    set(next);
    setSelected(new Set());
    setPage(0);
  }
  function sortBy(key: SortKey, direction: SortDir) {
    setSortKey(key);
    setSortDir(direction);
    setPage(0);
  }
  function changeView(next: View) {
    if (next === view) return;
    setView(next);
    setPage(0);
  }
  function exitSelection() {
    setSelecting(false);
    setSelected(new Set());
  }
  const selectingItems = selecting && canEdit;
  const selectable = sorted.filter((a) => a.status !== "locked");
  const pageSelectable = visible.filter((a) => a.status !== "locked");
  const selectedItems = selectable.filter((a) => selected.has(a.id));
  const pageSelected = pageSelectable.length > 0 && pageSelectable.every((a) => selected.has(a.id));
  function togglePage() {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const a of pageSelectable) {
        if (pageSelected) next.delete(a.id);
        else next.add(a.id);
      }
      return next;
    });
  }

  const trash = useAssetTrash(projectId, exitSelection);
  const create = useMutation({
    mutationFn: () =>
      api.post<Asset>(base + "/assets", { name: name.trim(), type, tags: [], metadata: {} }),
    onSuccess: (asset) => {
      setCreateOpen(false);
      setName("");
      qc.setQueryData(["asset", asset.id, projectId], asset);
      navigate(assetPath(projectId, asset.id, here, "info"));
      invalidateAssetLists(qc, projectId);
      toast.push(zh ? `已创建「${asset.name}」` : `Created “${asset.name}”`, "success");
    },
    onError: (error) => toast.push(error.message, "error"),
  });
  const readyToSelect = ready && !list.isFetching && !trash.isPending;
  const tools: BrowseTools = {
    projectId,
    selecting: selectingItems,
    selected,
    blocked: !readyToSelect,
    activate: (asset) => {
      if (!selectingItems) return navigate(assetPath(projectId, asset.id, here));
      if (!readyToSelect || asset.status === "locked") return;
      setSelected((previous) => {
        const next = new Set(previous);
        if (!next.delete(asset.id)) next.add(asset.id);
        return next;
      });
    },
    menu: (asset) => (
      <AssetActions
        projectId={projectId}
        asset={asset}
        returnTo={here}
        canTrash={canEdit && !trash.isPending}
        onTrash={() => trash.mutate([asset])}
      />
    ),
    detailPath: (asset, tab) => assetPath(projectId, asset.id, here, tab),
    inScene,
    canEdit,
    uploading: upload.isPending ? upload.variables.asset.id : null,
    upload: (asset) => {
      uploadTarget.current = asset;
      fileInput.current?.click();
    },
  };
  const otherTypes = ASSET_TYPES.filter((k) => !commonTypes.includes(k));
  const choices: [View, typeof List, string][] = [
    ["list", List, t("assets.viewList")],
    ["cards", LayoutGrid, filter === "character" ? (zh ? "角色图册" : "Character gallery") : (zh ? "图览" : "Gallery")],
    ["graph", Share2, t("assets.viewGraph")],
  ];
  const sortOptions = [
    ["shot_count.desc", zh ? "镜头使用最多" : "Most used in shots"],
    ["shot_count.asc", zh ? "镜头使用最少" : "Least used in shots"],
    ["scene_count.desc", zh ? "出现场次最多" : "Most scenes"],
    ["scene_count.asc", zh ? "出现场次最少" : "Fewest scenes"],
    ["gen_count.desc", zh ? "生成版本最多" : "Most generations"],
    ["gen_count.asc", zh ? "生成版本最少" : "Fewest generations"],
    ["ref_count.desc", zh ? "参考图片最多" : "Most references"],
    ["ref_count.asc", zh ? "参考图片最少" : "Fewest references"],
    ["name.asc", zh ? "名称 A → Z" : "Name A → Z"],
    ["name.desc", zh ? "名称 Z → A" : "Name Z → A"],
    ["type.asc", zh ? "类型 A → Z" : "Type A → Z"],
    ["type.desc", zh ? "类型 Z → A" : "Type Z → A"],
  ];
  const activeFilterCount = Number(!!filter) + Number(!!tag) + scope.size;
  const resultCount = list.isError
    ? (zh ? "素材数量暂不可用" : "Count unavailable")
    : !ready
      ? (zh ? "正在查找素材…" : "Finding assets…")
      : (zh ? `${sorted.length} 项` : `${sorted.length} results`);
  const oldPreview = params.get("preview");
  if (oldPreview) {
    const from = new URLSearchParams(params);
    from.delete("preview");
    const listPath = location.pathname + (from.size ? "?" + from : "");
    return <Navigate replace to={assetPath(projectId, oldPreview, listPath)} />;
  }
  return (
    <div className="studio-page material-workspace unified-materials space-y-3">
      <input ref={fileInput} hidden type="file" accept="image/*" onChange={event => {
        const file = event.currentTarget.files?.[0];
        const asset = uploadTarget.current;
        event.currentTarget.value = "";
        uploadTarget.current = null;
        if (file && asset && canEdit && asset.status !== "locked") upload.mutate({ asset, file });
      }} />
      <header className="materials-heading !mb-3 flex-wrap">
        <h1>{t("assets.title")}</h1>
        {canEdit && (
          <div className="materials-heading-actions">
            <Link
              to={base + "/assets/import"}
              className="inline-flex min-h-11 items-center gap-1.5"
            >
              <Upload size={15} />
              {zh ? "导入目录" : "Import catalog"}
            </Link>
            <Button
              onClick={() => {
                setType(filter || "character");
                setCreateOpen(true);
              }}
            >
              <Plus size={16} />
              {t("common.new")}
            </Button>
          </div>
        )}
      </header>
      <div className="materials-navigation !mb-3">
        <MaterialTabs projectId={projectId} />
      </div>
      <div className="flex flex-col gap-3">
        <div id="assets-story-filters" className={`order-2 sm:order-1 sm:block ${showFilters ? "" : "hidden"}`}>
          <SceneMaterials projectId={projectId} scope={scope} canEdit={canEdit} onChange={nextScope => {
            const next = new URLSearchParams(params);
            for (const field of scope.keys()) next.delete(field);
            nextScope.forEach((value, key) => next.set(key, value));
            next.delete("preview");
            setParams(next);
            exitSelection();
            setPage(0);
          }} />
        </div>

        <div className="order-1 flex flex-wrap items-center gap-2 sm:order-2">
          <SearchField
            label={t("assets.search")}
            placeholder={zh ? "搜索角色、场景或道具" : "Search characters, scenes or props"}
            value={q}
            onValueChange={(value) => changeFilter(setQ, value)}
            className="min-w-0 flex-1 sm:mr-auto sm:w-72 sm:flex-initial"
          />
          <Button
            className="sm:hidden"
            variant={showFilters || activeFilterCount ? "default" : "outline"}
            aria-expanded={showFilters}
            aria-controls="assets-story-filters assets-category-filters"
            onClick={() => setShowFilters(!showFilters)}
          >
            <SlidersHorizontal size={15} />
            {zh ? "筛选" : "Filters"}{activeFilterCount > 0 && ` · ${activeFilterCount}`}
          </Button>
          <div className="flex w-full flex-wrap items-center gap-2 sm:contents">
            <div
              className="inline-flex rounded-lg border bg-card p-0.5"
              role="group"
              aria-label={zh ? "显示方式" : "View"}
            >
              {choices.map(([key, Icon, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={view === key}
                  disabled={selectingItems && key === "graph"}
                  onClick={() => changeView(key)}
                  className={`inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 text-sm disabled:opacity-40 sm:min-h-9 sm:px-3 ${view === key ? "bg-elevated text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                >
                  <Icon size={15} />
                  {label}
                </button>
              ))}
            </div>
            <Button
              variant="outline"
              disabled={!canEdit || (!selectingItems && (!selectable.length || !readyToSelect))}
              onClick={() => {
                if (selectingItems) return exitSelection();
                if (view === "graph") changeView("list");
                setSelecting(true);
              }}
            >
              <CheckSquare size={15} />
              {selectingItems ? (zh ? "退出选择" : "Done") : zh ? "选择" : "Select"}
            </Button>
            <span role="status" className="ml-auto text-xs text-muted-foreground sm:hidden">{resultCount}</span>
          </div>
        </div>

        <div id="assets-category-filters" className={`order-3 flex-wrap items-center gap-2 border-b pb-3 text-xs text-muted-foreground sm:flex ${showFilters ? "flex" : "hidden"}`}>
          <div className="hidden items-center gap-1.5 sm:flex">
            <div className="materials-kinds !w-auto" role="group" aria-label={t("assets.colType")}>
              {["", ...commonTypes].map((key) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={filter === key}
                  onClick={() => changeFilter(setFilter, key)}
                >
                  {key ? t(`asset.${key}`) : t("assets.all")}
                </button>
              ))}
            </div>
            <SelectField
              label={zh ? "更多类型" : "More types"}
              value={commonTypes.includes(filter) ? "" : filter}
              onChange={(value) => changeFilter(setFilter, value)}
              options={[
                { value: "", label: zh ? "更多类型" : "More types" },
                ...otherTypes.map((value) => ({ value, label: t(`asset.${value}`) })),
              ]}
            />
          </div>
          <div className="min-w-0 flex-1 sm:hidden">
            <SelectField
              label={t("assets.colType")}
              value={filter}
              onChange={(value) => changeFilter(setFilter, value)}
              className="!px-2"
              options={[
                { value: "", label: zh ? "全部类型" : "All types" },
                ...ASSET_TYPES.map((value) => ({ value, label: t(`asset.${value}`) })),
              ]}
            />
          </div>
          <div className="min-w-0 flex-1 sm:max-w-48 sm:flex-initial">
            <SelectField
              label={t("assets.filterTag")}
              value={tag}
              onChange={(value) => changeFilter(setTag, value)}
              className="!px-2 sm:!px-3"
              searchable
              options={[
                { value: "", label: zh ? "全部标签" : "All tags" },
                ...availableTags.map((value) => ({ value, label: value })),
              ]}
            />
          </div>
          {(q || tag || filter) && (
            <button
              type="button"
              className="min-h-9 px-1 underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                setFilter("");
                setTag("");
                changeFilter(setQ, "");
              }}
            >
              {zh ? "清除筛选" : "Clear filters"}
            </button>
          )}
          <span role="status" className="ml-auto hidden whitespace-nowrap sm:inline">
            {zh && ready && !list.isError && "当前结果 "}{resultCount}
          </span>
          {view !== "graph" && (
            <SelectField
              label={zh ? "素材排序" : "Sort assets"}
              className="!px-2 sm:!px-3"
              value={`${sortKey}.${sortDir}`}
              onChange={(value) => {
                const [key, dir] = value.split(".");
                sortBy(key as SortKey, dir as SortDir);
              }}
              options={sortOptions.map(([value, label]) => ({ value, label }))}
            />
          )}
        </div>
      </div>

      {selectingItems && (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border bg-surface p-2.5 text-sm">
          <strong role="status" className="px-1 font-medium">
            {t("assets.selected").replace("{n}", String(selectedItems.length))}
          </strong>
          <Button
            variant="outline"
            size="sm"
            disabled={!readyToSelect || !pageSelectable.length}
            onClick={togglePage}
          >
            {pageSelected
              ? zh
                ? "取消本页选择"
                : "Deselect page"
              : zh
                ? "选择本页"
                : "Select page"}
          </Button>
          {selectable.length > pageSelectable.length &&
            selectedItems.length < selectable.length && (
              <Button
                variant="ghost"
                size="sm"
                disabled={!readyToSelect}
                onClick={() => setSelected(new Set(selectable.map((a) => a.id)))}
              >
                {zh
                  ? `选择全部匹配（${selectable.length}）`
                  : `Select all matching (${selectable.length})`}
              </Button>
            )}
          {!!selectedItems.length && (
            <Button
              variant="ghost"
              size="sm"
              disabled={trash.isPending}
              onClick={() => setSelected(new Set())}
            >
              {zh ? "清除选择" : "Clear selection"}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className="text-danger"
            disabled={!readyToSelect || !selectedItems.length}
            onClick={() => trash.mutate(selectedItems)}
          >
            <Trash2 size={15} />
            {zh ? "移入回收站" : "Move to trash"}
          </Button>
        </div>
      )}

      {list.isError ? (
        <div role="alert" className="studio-empty">
          <p>{t("common.loadFailed")}</p>
          <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
            {zh ? "重试" : "Retry"}
          </Button>
        </div>
      ) : list.isPending ? (
        <div className={view === "list" ? "space-y-2" : "grid grid-cols-2 gap-3 lg:grid-cols-4"}>
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className={view === "list" ? "h-14 rounded-md" : "aspect-square rounded-lg"} />
          ))}
        </div>
      ) : !sorted.length ? (
        <div className="studio-empty">
          <ImageOff size={28} />
          <p>
            {q || tag || filter || scopeKey
              ? zh
                ? "没有符合筛选的素材"
                : "No matching assets"
              : zh
                ? "还没有角色与场景"
                : "No characters or scenes yet"}
          </p>
        </div>
      ) : view === "graph" ? (
        <AssetGraph
          assets={sorted}
          inScene={inScene}
          projectId={projectId}
          onOpen={(id) => navigate(assetPath(projectId, id, here))}
        />
      ) : view === "list" ? (
        <AssetList
          assets={visible}
          tools={tools}
          sortKey={sortKey}
          sortDir={sortDir}
          onSort={(key) =>
            sortBy(
              key,
              key === sortKey
                ? sortDir === "asc"
                  ? "desc"
                  : "asc"
                : key === "name" || key === "type"
                  ? "asc"
                  : "desc",
            )
          }
        />
      ) : (
        <AssetGallery assets={visible} tools={tools} />
      )}

      {view !== "graph" && pages > 1 && (
        <div className="flex items-center justify-center gap-4 py-5">
          <Button
            variant="outline"
            disabled={pageIndex === 0}
            onClick={() => setPage(pageIndex - 1)}
          >
            {zh ? "上一页" : "Previous"}
          </Button>
          <span className="text-sm">
            {pageIndex + 1} / {pages}
          </span>
          <Button
            variant="outline"
            disabled={pageIndex + 1 >= pages}
            onClick={() => setPage(pageIndex + 1)}
          >
            {zh ? "下一页" : "Next"}
          </Button>
        </div>
      )}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title={t("common.new")}
        width={480}
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canEdit && name.trim() && !create.isPending) create.mutate();
          }}
        >
          <label className="block space-y-2 text-sm">
            <span>{t("assets.colType")}</span>
            <SelectField
              label={t("assets.colType")}
              value={type}
              onChange={setType}
              options={ASSET_TYPES.map((value) => ({ value, label: t(`asset.${value}`) }))}
            />
          </label>
          <label className="block space-y-2 text-sm">
            <span>{t("assets.colName")}</span>
            <Input
              autoFocus
              maxLength={255}
              placeholder={t("assets.newName")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!canEdit || !name.trim() || create.isPending}>
              {t("common.create")}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
