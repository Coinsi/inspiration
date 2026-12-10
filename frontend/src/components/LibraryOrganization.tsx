
import { StudioSelect } from "@/components/ui/studio-select";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, FolderPlus, Move, Pencil, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";

type FolderItem = {
  id: string;
  name: string;
  parent_id: string | null;
  revision: number;
  media_count: number;
};
export function LibraryOrganization({
  projectId,
  value,
  onSelect,
  selection,
  onClear,
  onSelectPage,
  onChange,
}: {
  projectId: string;
  value: string;
  onSelect: (id: string) => void;
  selection: Record<string, string | null>;
  onClear: () => void;
  onSelectPage: () => void;
  onChange: () => void;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}/library`,
    qc = useQueryClient(),
    confirm = useConfirm();
  const folders = useQuery({
    queryKey: ["library-folders", projectId],
    queryFn: () => api.get<FolderItem[]>(base + "/folders"),
  });
  const [form, setForm] = useState<{
    mode: "create" | "edit" | "move";
    id?: string;
    revision?: number;
    name: string;
    parent: string;
  } | null>(null);
  const byId = new Map((folders.data ?? []).map((f) => [f.id, f]));
  const current = byId.get(value),
    count = Object.keys(selection).length;
  const path = (id: string) => {
    const names: string[] = [];
    let f = byId.get(id);
    for (let i = 0; f && i < 8; i++) {
      names.unshift(f.name);
      f = f.parent_id ? byId.get(f.parent_id) : undefined;
    }
    return names.join(" / ");
  };
  const parent = current?.id ?? null;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["library-folders", projectId] });
    onChange();
  };
  const change = useMutation({
    mutationFn: async () => {
      if (!form) return;
      if (form.mode === "move") {
        await api.post(base + "/move", {
          items: Object.entries(selection).map(
            ([media_id, expected_folder_id]) => ({
              media_id,
              expected_folder_id,
            }),
          ),
          folder_id: form.parent || null,
        });
        onClear();
      } else {
        const body = { name: form.name, parent_id: form.parent || null };
        const result = form.id
          ? await api.put<FolderItem>(base + "/folders/" + form.id, {
              ...body,
              revision: form.revision,
            })
          : await api.post<FolderItem>(base + "/folders", body);
        onSelect(result.id);
      }
    },
    onSuccess: () => {
      setForm(null);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (f: FolderItem) =>
      api.del(base + `/folders/${f.id}?revision=${f.revision}`),
    onSuccess: () => {
      onSelect(current?.parent_id ?? "root");
      refresh();
    },
  });
  const busy = change.isPending || remove.isPending;
  function open(next: NonNullable<typeof form>) {
    change.reset();
    remove.reset();
    setForm(next);
  }
  const options = (excluded?: string) =>
    folders.data
      ?.filter((f) => {
        let next: FolderItem | undefined = f;
        for (let i = 0; next && i < 8; i++) {
          if (next.id === excluded) return false;
          next = next.parent_id ? byId.get(next.parent_id) : undefined;
        }
        return true;
      })
      .map((f) => (
        <option key={f.id} value={f.id}>
          {path(f.id)}
        </option>
      ));
  return (
    <section
      aria-label={uiText("library:videoFolders")}
      className="mb-4 space-y-3 rounded-xl border bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Folder className="h-4 w-4 shrink-0 text-primary" />
        <StudioSelect
          aria-label={uiText("library:currentVideoFolder")}
          className="min-w-0 max-w-full flex-1 rounded-lg border bg-background p-2 text-sm"
          value={value}
          disabled={folders.isPending || folders.isError || busy}
          onValueChange={(selectedValue) => onSelect(selectedValue)}
        >
          <option value="all">
            {uiText("library:videosInAllFolders")}
          </option>
          <option value="root">{uiText("library:unfiledVideos")}</option>
          {options()}
        </StudioSelect>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || folders.isPending || folders.isError}
          onClick={() =>
            open({ mode: "create", name: "", parent: parent ?? "" })
          }
        >
          <FolderPlus size={14} />
          {uiText("library:newFolder")}
        </Button>
        {current && (
          <>
            <Button
              size="sm"
              variant="ghost"
              aria-label={uiText("library:editCurrentFolder")}
              disabled={busy}
              onClick={() =>
                open({
                  mode: "edit",
                  id: current.id,
                  revision: current.revision,
                  name: current.name,
                  parent: current.parent_id ?? "",
                })
              }
            >
              <Pencil size={14} />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={uiText("library:deleteCurrentFolder")}
              disabled={busy}
              onClick={async () => {
                if (
                  await confirm({
                    message: uiText("library:deleteThisEmptyFolderVideosAreNeverDeletedByThis"),
                  })
                )
                  remove.mutate(current);
              }}
            >
              <Trash2 size={14} />
            </Button>
          </>
        )}
      </div>
      {folders.isError && (
        <div role="alert" className="text-sm text-danger">
          {uiText("library:couldNotLoadFolders")}{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void folders.refetch()}
          >
            {uiText("common:retry")}
          </Button>
        </div>
      )}
      {folders.data && !["all", "root"].includes(value) && !current && (
        <p role="alert" className="text-sm text-danger">
          {uiText("library:thisFolderIsUnavailable")}
          <Button variant="ghost" size="sm" onClick={() => onSelect("all")}>
            {uiText("library:showAllFolders")}
          </Button>
        </p>
      )}
      {folders.data && (
        <div className="flex max-h-32 flex-wrap gap-2 overflow-auto">
          {current && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onSelect(current.parent_id ?? "root")}
            >
              ↑ {uiText("library:parent")}
            </Button>
          )}
          {folders.data
            .filter((f) => f.parent_id === parent)
            .map((f) => (
              <Button
                key={f.id}
                size="sm"
                variant="outline"
                disabled={busy}
                className="max-w-full"
                onClick={() => onSelect(f.id)}
              >
                <Folder size={14} />
                <span className="max-w-48 truncate">{f.name}</span>
                <span className="text-muted-foreground">{f.media_count}</span>
              </Button>
            ))}
        </div>
      )}
      {current && folders.data?.some((f) => f.parent_id === current.id) && (
        <p className="text-xs text-muted-foreground">
          {uiText("library:showingVideosDirectlyInThisFolderOpenAChildFolder")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t pt-2 text-xs">
        {!!count && (
          <span className="mr-auto text-muted-foreground" role="status">
            {uiText("library:countSelectedMoveUpTo100Items", { count })}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onSelectPage}
        >
          {uiText("library:selectPage")}
        </Button>
        {!!count && (
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={onClear}>
              {uiText("library:clearSelection")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || folders.isError}
              onClick={() =>
                open({ mode: "move", name: "", parent: parent ?? "" })
              }
            >
              <Move size={14} />
              {uiText("library:moveSelection")}
            </Button>
          </>
        )}
      </div>
      {remove.error && (
        <p role="alert" className="text-sm text-danger">
          {remove.error.message}
        </p>
      )}
      {form && (
        <Modal
          open
          title={
            form.mode === "move"
              ? uiText("library:moveSelection")
              : form.id
                ? uiText("library:editFolder")
                : uiText("library:newFolderLibraryorganization")
          }
          onClose={() => {
            if (!busy) setForm(null);
          }}
          width={500}
        >
          <div className="space-y-4">
            {form.mode !== "move" && (
              <label className="block space-y-2 text-xs">
                <span>{uiText("library:folderName")}</span>
                <input
                  aria-label={uiText("library:folderName")}
                  className="w-full rounded-lg border bg-background p-2 text-sm"
                  maxLength={120}
                  value={form.name}
                  disabled={busy}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </label>
            )}
            <label className="block space-y-2 text-xs">
              <span>
                {form.mode === "move"
                  ? uiText("library:destinationFolder")
                  : uiText("library:parentFolder")}
              </span>
              <StudioSelect
                aria-label={uiText("library:destinationFolder")}
                className="w-full rounded-lg border bg-background p-2 text-sm"
                value={form.parent}
                disabled={busy}
                onValueChange={(selectedValue) =>
                  setForm({ ...form, parent: selectedValue })
                }
              >
                <option value="">
                  {form.mode === "move"
                    ? uiText("library:unfiledVideos")
                    : uiText("library:topLevelFolder")}
                </option>
                {options(form.id)}
              </StudioSelect>
            </label>
            {form.mode === "move" && (
              <p className="text-sm text-muted-foreground">
                {uiText("library:moveCountItemsWhilePreservingVersionsAndExistingReferences", { count })}
              </p>
            )}
            {change.error && (
              <div role="alert" className="text-sm text-danger">
                {change.error.message}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (form.mode === "move") onClear();
                    setForm(null);
                    refresh();
                  }}
                >
                  {uiText("library:closeAndRefresh")}
                </Button>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => setForm(null)}
              >
                {uiText("common.cancel")}
              </Button>
              <Button
                disabled={busy || (form.mode !== "move" && !form.name.trim())}
                onClick={() => change.mutate()}
              >
                {busy
                  ? uiText("common:saving")
                  : form.mode === "move"
                    ? uiText("library:move")
                    : uiText("library:saveFolder")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
