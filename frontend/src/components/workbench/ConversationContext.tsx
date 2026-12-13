import { useI18n } from "@/lib/i18n";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, FileText, Image, ListFilter, Sparkles } from "lucide-react";
import { api, blobUrl } from "@/lib/api";
import type { SkillCard, SkillUse } from "@/lib/skills";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { navigateTabs } from "@/lib/tab-navigation";

export type ConversationTarget = { target_type: string; target_id: string };
type TargetKind = "script" | "scene" | "shot" | "asset" | "setting";
type SourceKind = "script" | "novel";
type Source = { id: string; name: string; kind: SourceKind };
type Entry = {
  id: string; name: string | null; ordinal?: number; image?: string | null;
  scene?: string | null; script?: string; novel?: string | null; chapter?: string | null;
  blocks?: number; scenes?: number; category?: string; description?: string | null;
};
type Page = { items: Entry[]; next_after: string | null; counts?: Record<TargetKind, number> };
type Chip = { id: string; kind: TargetKind; name: string | null };

export function useConversationObjects(projectId: string, targets: ConversationTarget[], visible: boolean) {
  const { t } = useI18n();
  const ids = [...new Set(targets.map(target => target.target_id))].sort();
  const query = useQuery({
    queryKey: ["conversation-object-labels", projectId, ids],
    enabled: visible && ids.length > 0,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      for (const id of ids) params.append("ids", id);
      return api.get<Chip[]>(`/projects/${projectId}/conversations/objects/labels?${params}`, { signal });
    },
  });
  return {
    items: (query.data ?? []).map(row => ({
      ...row, type: row.kind, source: t(`workbench:library.${row.kind}`),
    })),
    loading: query.isPending,
    error: query.isError,
  };
}

function useObjectPage(projectId: string, kind: TargetKind | SourceKind, query: string, source?: string) {
  const [search, setSearch] = useState("");
  const [counts, setCounts] = useState<Page["counts"]>();
  const [cursors, setCursors] = useState<string[]>([]);
  const after = cursors[cursors.length - 1];
  const pending = search !== query.trim();
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query, pending]);
  const result = useQuery({
    queryKey: ["conversation-object-catalog", projectId, kind, search, source, after],
    enabled: !pending,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ kind });
      if (!counts) params.set("totals", "true");
      if (after) params.set("after", after);
      if (source) params.set("source_id", source);
      if (search) params.set("q", search);
      return api.get<Page>(`/projects/${projectId}/conversations/objects?${params}`, { signal });
    },
  });
  const totals = result.data?.counts;
  useEffect(() => { if (totals) setCounts(totals); }, [totals]);
  return {
    counts, loading: pending || result.isPending, error: result.isError, retry: result.refetch,
    rows: result.data?.items ?? [], more: result.data?.next_after,
    cursors, setCursors, reset: () => setCursors([]),
  };
}

export function ConversationObjectDialog({
  projectId, value, mediaMode, onChange, onClose,
}: {
  projectId: string;
  value: ConversationTarget[];
  mediaMode: boolean;
  onChange: (value: ConversationTarget[]) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [selection, setSelection] = useState(value);
  const [kind, setKind] = useState<TargetKind>("script");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<Source>();
  const [sourcePicker, setSourcePicker] = useState<SourceKind>();
  const [sourceSearch, setSourceSearch] = useState("");
  const filterable = kind === "shot" || kind === "scene";
  const search = sourcePicker ? sourceSearch : query;
  const page = useObjectPage(
    projectId, sourcePicker ?? kind, search,
    !sourcePicker && filterable ? source?.id : undefined,
  );
  const results = useRef<HTMLDivElement>(null);
  function reset() {
    page.reset();
    if (results.current) results.current.scrollTop = 0;
  }
  function pickSource(next?: Source) {
    setSource(next);
    setSourcePicker(undefined);
    setSourceSearch("");
    reset();
  }
  const kinds: TargetKind[] = ["script", "scene", "shot", "asset", "setting"];
  const sources: SourceKind[] = ["script", "novel"];
  const sourceTitle = source ? t(source.kind === "script" ? "workbench:scriptTitle" : "workbench:storyTitle", {
    title: source.name,
  }) : t("workbench:allScriptAndSources");
  const related = (row: Entry) => [row.script, row.scene, row.novel, row.chapter].filter(Boolean).join(" / ");
  const describe = (row: Entry) => {
    if (sourcePicker) return { category: t(`workbench:library.${sourcePicker}`), detail: "" };
    if (kind === "script") return {
      category: t("scripts.title"),
      detail: t("workbench:scenesValueParagraphsValue2", { value: row.scenes ?? 0, value2: row.blocks ?? 0 }),
    };
    if (kind === "asset") {
      const category: Record<string, string> = {
        character: t("se.bt.character"), location: t("asset.location"),
        scene: t("asset.location"), prop: t("asset.prop"),
      };
      return { category: category[row.category ?? ""] || t("workbench:library.asset"),
        detail: row.description || t("workbench:noDescriptionForThisSettingYet") };
    }
    if (kind === "setting") return {
      category: [row.category, row.novel].filter(Boolean).join(" / "),
      detail: row.description || t("workbench:noDescriptionForThisSettingYet"),
    };
    return { category: related(row), detail: row.description || t("workbench:noVisualDescriptionYet") };
  };
  return <Modal open title={t(sourcePicker ? "workbench:sourceOfTheScriptOrStory" :
    "workbench:whatWouldYouLikeToModifyTogetherThisTime")} width={920}
    onClose={onClose} bodyClassName="conversation-picker">
    <p className="conversation-picker-intro">{t(sourcePicker ? "workbench:chooseSourceHint" :
      "workbench:objectScopeHint")}</p>
    <div className="conversation-picker-tabs" role="tablist" aria-label={t("workbench:contentType")} onKeyDown={navigateTabs}>
      {(sourcePicker ? sources : kinds).map(id => {
        const active = (sourcePicker ?? kind) === id;
        return <button key={id} role="tab" aria-selected={active} tabIndex={active ? 0 : -1}
          onClick={() => {
            if (sourcePicker) setSourcePicker(id as SourceKind);
            else setKind(id as TargetKind);
            reset();
          }}>
          {t(`workbench:library.${id}`)}
          {!sourcePicker && id !== "novel" && page.counts && <small>{page.counts[id]}</small>}
        </button>;
      })}
    </div>
    <div className="conversation-picker-search">
      <SearchField label={t("workbench:searchForCreativeContent")} maxLength={120}
        placeholder={t("workbench:searchForNamesDescriptionsCharactersOrScenes")} value={search}
        onValueChange={text => {
          if (sourcePicker) setSourceSearch(text);
          else setQuery(text);
          reset();
        }} />
      {sourcePicker
        ? <Button variant="outline" onClick={() => pickSource()}>{t("workbench:allScriptAndSources")}</Button>
        : filterable && <Button variant="outline" aria-label={t("workbench:sourceOfTheScriptOrStory")}
          title={sourceTitle} onClick={() => { setSourcePicker(source?.kind ?? "script"); reset(); }}>
          <ListFilter size={16} /><span className="truncate">{sourceTitle}</span>
        </Button>}
    </div>
    <div className="conversation-picker-results" ref={results}>
      {page.loading ? <p role="status">{t("workbench:readingCreativeContent")}</p>
        : page.error ? <p role="alert">{t("workbench:contentReadingFailed")}
          <button onClick={() => void page.retry()}>{t("common:retryClipdetails")}</button>
        </p>
        : page.rows.length ? page.rows.map(row => {
          const checked = sourcePicker ? source?.id === row.id :
            selection.some(item => item.target_type === kind && item.target_id === row.id);
          const { category, detail } = describe(row);
          const name = row.name || t(kind === "shot" ? "workbench:shotOrdinal" :
            "workbench:sceneOrdinal", { ordinal: row.ordinal });
          const Cover = kind === "asset" || kind === "shot" && !sourcePicker ? Image : FileText;
          return <button key={`${sourcePicker ?? kind}:${row.id}`} className="conversation-object-row"
            aria-pressed={checked} disabled={!sourcePicker && !checked && selection.length >= 12}
            onClick={() => {
              if (sourcePicker) return pickSource({ id: row.id, name, kind: sourcePicker });
              setSelection(checked
                ? selection.filter(item => !(item.target_type === kind && item.target_id === row.id))
                : [...selection, { target_type: kind, target_id: row.id }]);
            }}>
            <span className="conversation-object-cover">
              {row.image
                ? <img src={blobUrl(projectId, row.image, "thumbnail")} alt="" loading="lazy" />
                : <Cover size={23} />}
            </span>
            <span className="conversation-object-copy">
              <small>{category}</small><strong>{name}</strong>{detail && <span>{detail}</span>}
            </span>
            <span className="conversation-choice-check">{checked && <Check size={14} />}</span>
          </button>;
        }) : <p className="conversation-picker-empty">
          {search || source || page.cursors.length ? t("workbench:noMatchingContentFoundTryOtherKeywordsOrSources")
            : t("workbench:thereIsNoContentHereYetYouCanReturnTo")}
        </p>}
      {!page.loading && (!!page.more || page.cursors.length > 0) && <div className="conversation-picker-pagination">
        <Button variant="ghost" disabled={!page.cursors.length} onClick={() => {
          page.setCursors(page.cursors.slice(0, -1));
          if (results.current) results.current.scrollTop = 0;
        }}>{t("common:previous")}</Button>
        <Button variant="ghost" disabled={!page.more} onClick={() => {
          page.setCursors([...page.cursors, page.more!]);
          if (results.current) results.current.scrollTop = 0;
        }}>{t("common:next")}</Button>
      </div>}
    </div>
    <footer className="conversation-picker-footer">
      <span>{t("workbench:selectedLengthOf12", { length: selection.length })}{selection.length > 0 && !sourcePicker &&
        <button onClick={() => setSelection([])}>{t("workbench:clear")}</button>}
      </span>
      <div>
        {sourcePicker ? <Button variant="ghost" onClick={() => pickSource(source)}>{t("common.cancel")}</Button>
          : <>
            <Button variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
            <Button onClick={() => { onChange(selection); onClose(); }}>
              {mediaMode && selection.length ? t("workbench:quoteAndSwitchToDialogue") : t("workbench:confirmTheSelection")}
            </Button>
          </>}
      </div>
    </footer>
  </Modal>;
}

export function ConversationSkillDialog({
  projectId,
  value,
  onChange,
  onClose,
}: {
  projectId: string;
  value: SkillUse[];
  onChange: (value: SkillUse[]) => void;
  onClose: () => void;
}) {
  const { t: uiText } = useI18n();
  const [selection, setSelection] = useState(value);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const list = useQuery({
    queryKey: ["skills", projectId, "conversation-picker", query, offset],
    queryFn: () =>
      api.get<{ items: SkillCard[]; total: number }>(
        `/projects/${projectId}/skills/catalog?q=${encodeURIComponent(query)}&offset=${offset}`,
      ),
  });
  return (
    <Modal
      open
      title={uiText("workbench:addSkillsForThisCreation")}
      width={720}
      onClose={onClose}
      bodyClassName="conversation-picker"
    >
      <p className="conversation-picker-intro">{uiText("workbench:usingExistingCreativeMethodsToAssistTheAssistantIn")}</p>
      <div className="conversation-picker-search">
        <SearchField
          label={uiText("workbench:searchSkills")}
          placeholder={uiText("workbench:searchBySkillNameOrPurpose")}
          value={query}
          onValueChange={(v) => {
            setQuery(v);
            setOffset(0);
          }}
        />
      </div>
      <div className="conversation-picker-results">
        {list.isPending && <p role="status">{uiText("workbench:readingSkills")}</p>}
        {list.isError && (
          <p role="alert">{uiText("workbench:skillReadingFailed")}<button onClick={() => list.refetch()}>{uiText("common:retryClipdetails")}</button>
          </p>
        )}
        {list.data?.items.map((s) => {
          const checked = selection.some((v) => v.id === s.id);
          return (
            <button
              key={s.id}
              className="conversation-object-row"
              aria-pressed={checked}
              disabled={
                !s.id || !s.revision || (!checked && selection.length >= 3)
              }
              onClick={() =>
                setSelection(
                  checked
                    ? selection.filter((v) => v.id !== s.id)
                    : [
                        ...selection,
                        { id: s.id!, revision: s.revision!, name: s.name },
                      ],
                )
              }
            >
              <span className="conversation-object-cover skill">
                <Sparkles size={23} />
              </span>
              <span className="conversation-object-copy">
                <strong>{s.name}</strong>
                <span>{s.description || uiText("workbench:noInstructionsYet")}</span>
              </span>
              <span className="conversation-choice-check">
                {checked && <Check size={14} />}
              </span>
            </button>
          );
        })}
        {list.data?.total === 0 && (
          <p className="conversation-picker-empty">
            {query
              ? uiText("workbench:noMatchingSkillsFound")
              : uiText("workbench:noCreativeSkillsYetInstallOrCreateASkill")}
          </p>
        )}
        {!!list.data && list.data.total > 24 && (
          <div className="conversation-picker-pagination">
            <Button
              variant="ghost"
              disabled={!offset}
              onClick={() => setOffset(offset - 24)}
            >{uiText("common:previous")}</Button>
            <Button
              variant="ghost"
              disabled={offset + 24 >= list.data.total}
              onClick={() => setOffset(offset + 24)}
            >{uiText("common:next")}</Button>
          </div>
        )}
      </div>
      <footer className="conversation-picker-footer">
        <span>{uiText("workbench:selectedLength3Items", { length: selection.length })}</span>
        <div>
          <Button variant="ghost" onClick={onClose}>{uiText("common.cancel")}</Button>
          <Button
            onClick={() => {
              onChange(selection);
              onClose();
            }}
          >{uiText("workbench:confirmTheSelection")}</Button>
        </div>
      </footer>
    </Modal>
  );
}
