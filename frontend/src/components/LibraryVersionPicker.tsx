import { message as uiText } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, blobUrl } from "@/lib/api";
import {
  mediaTime,
  mediaTypeName,
  type MediaType,
  type MediaVersion,
} from "@/lib/library";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { AudioLines } from "lucide-react";
import { MediaImage } from "@/components/MediaImage";

type NamedVersion = MediaVersion & { name: string };
const field =
  "w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary";
const pageSize = 24;
type Filter = MediaType | "all" | "transcription";

export function versionCatalog(projectId: string, mediaType: Filter, query = "", offset = 0) {
  const filter = mediaType === "transcription" ? "&for_transcription=true"
    : mediaType === "all" ? "" : `&media_type=${mediaType}`;
  return {
    queryKey: ["library-version-catalog", projectId, query, offset, mediaType],
    queryFn: () => api.get<{ items: NamedVersion[]; total: number }>(
      `/projects/${projectId}/library/version-catalog?query=${encodeURIComponent(query)}&offset=${offset}&limit=${pageSize}${filter}`,
    ),
    // Let a mounted picker reuse the initial empty-state check on the same page.
    staleTime: 2000,
  };
}

export function useLibraryVersion(projectId: string, id: string, followProcessing = false) {
  useI18n();
  return useQuery({
    queryKey: ["library-version", projectId, id],
    queryFn: () =>
      api.get<NamedVersion>(`/projects/${projectId}/library/versions/${id}`),
    enabled: !!id,
    refetchInterval: q => followProcessing && ["queued", "processing"].includes(q.state.data?.status ?? "") ? 2000 : false,
  });
}

/** Selection is independent of the current search page and always pins a version. */
export function LibraryVersionPicker({
  projectId,
  value,
  onChange,
  label,
  disabled = false,
  mediaType = "video",
}: {
  projectId: string;
  value: string;
  onChange: (id: string) => void;
  label: string;
  disabled?: boolean;
  mediaType?: Filter;
}) {
  const locale = useI18n().lang;
  const [input, setInput] = useState(""),
    [query, setQuery] = useState(""),
    [offset, setOffset] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(input.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [input, mediaType]);
  const chosen = useLibraryVersion(projectId, value);
  const catalog = useQuery(versionCatalog(projectId, mediaType, query, offset));
  useEffect(() => {
    if (catalog.data && offset > 0 && offset >= catalog.data.total)
      setOffset(
        Math.max(0, Math.ceil(catalog.data.total / pageSize) - 1) * pageSize,
      );
  }, [catalog.data, offset]);
  const waiting = catalog.isFetching || input.trim() !== query;
  const items = catalog.data?.items ?? [];
  const selected = chosen.data;
  const name = (v: NamedVersion) =>
    `${v.name} · v${v.ordinal}${mediaType === "all" || mediaType === "transcription" ? ` · ${mediaTypeName(v.media_type || "video", locale)}` : ""}`;
  return (
    <div
      className="min-w-0 space-y-2"
      role="group"
      aria-label={uiText("library:labelSelector", { label })}
    >
      <SearchField
        className="w-full"
        label={uiText("library:labelSearch", { label })}
        placeholder={uiText("library:searchMediaNames")}
        maxLength={255}
        value={input}
        disabled={disabled}
        onValueChange={(value) => setInput(value)}
      />
      <StudioSelect
        className={field}
        aria-label={label}
        value={value}
        disabled={disabled || waiting || catalog.isError}
        onValueChange={(selectedValue) => onChange(selectedValue)}
      >
        <option value="">
          {uiText("library:chooseReadyMedia")}
        </option>
        {value && !items.some((v) => v.id === value) && (
          <option value={value}>
            {selected
              ? name(selected)
              : chosen.isError
                ? uiText("library:selectedVersionUnavailable")
                : uiText("library:loadingSelection")}
          </option>
        )}
        {items.map((v) => (
          <option value={v.id} key={v.id}>
            {name(v)}
          </option>
        ))}
      </StudioSelect>
      {catalog.isError ? (
        <div role="alert" className="text-xs text-danger">
          {uiText("library:couldNotLoadMedia")}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void catalog.refetch()}
          >
            {uiText("common:retry")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
          <span role="status">
            {waiting
              ? uiText("library:searching")
              : !catalog.data?.total
                ? query
                  ? uiText("library:noMatchingMedia")
                  : uiText("library:noReadyVersions")
                : `${offset + 1}–${Math.min(offset + pageSize, catalog.data.total)} / ${catalog.data.total} ${uiText("library:versions")}`}
          </span>
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="sm"
              aria-label={uiText("library:labelPreviousPage", { label })}
              disabled={disabled || waiting || !offset}
              onClick={() => setOffset((n) => Math.max(0, n - pageSize))}
            >
              {uiText("common:previous")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label={uiText("library:labelNextPage", { label })}
              disabled={
                disabled ||
                waiting ||
                offset + pageSize >= (catalog.data?.total ?? 0)
              }
              onClick={() => setOffset((n) => n + pageSize)}
            >
              {uiText("common:next")}
            </Button>
          </div>
        </div>
      )}
      {value && chosen.isError && (
        <div role="alert" className="text-xs text-danger">
          {uiText("library:cannotReadTheSelectedSourceRetryOrChooseAnother")}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void chosen.refetch()}
          >
            {uiText("library:reloadSelectedVersion")}
          </Button>
        </div>
      )}
      {selected && (
        <div className="flex min-w-0 items-center gap-3 rounded-lg bg-muted/50 p-2">
          <div className="h-12 w-20 shrink-0 overflow-hidden rounded">
            {selected.media_type === "audio" ? (
              <div className="flex h-full items-center justify-center rounded bg-elevated text-muted-foreground">
                <AudioLines size={24} />
              </div>
            ) : (
              <MediaImage
                src={
                  selected.poster_hash ||
                  (selected.media_type === "image" ? selected.proxy_hash : null)
                    ? blobUrl(
                        projectId,
                        (selected.poster_hash || selected.proxy_hash)!,
                      )
                    : null
                }
                alt={selected.name}
              />
            )}
          </div>
          <div className="min-w-0 text-xs">
            <p className="truncate font-medium" title={name(selected)}>
              {name(selected)}
            </p>
            <p className="mt-1 text-muted-foreground">
              {mediaTypeName(selected.media_type || "video", locale)}
              {selected.duration_ms != null
                ? ` · ${mediaTime(selected.duration_ms)}`
                : ""}{" "}
              · {uiText("library:sourceVersionPinned")}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
