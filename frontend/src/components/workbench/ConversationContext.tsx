import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, FileText, Image, Sparkles } from "lucide-react";
import { api, blobUrl, type Asset, type Shot } from "@/lib/api";
import { useShotContext } from "@/lib/useShotContext";
import type { SkillCard, SkillUse } from "@/lib/skills";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { ShotMedia } from "@/components/ShotMedia";
import { navigateTabs } from "@/lib/tab-navigation";

export type ConversationTarget = { target_type: string; target_id: string };
export function useConversationObjects(projectId: string, enabled: boolean) {
  const { t: uiText } = useI18n();
  const context = useShotContext(projectId, enabled);
  const query = useQuery({
    queryKey: ["conversation-object-catalog", projectId],
    enabled,
    queryFn: async () => {
      const [shots, assets] = await Promise.all([
        api.get<Shot[]>(`/projects/${projectId}/shots`),
        api.get<Asset[]>(`/projects/${projectId}/assets`),
      ]);
      return { shots, assets };
    },
  });
  const items = [
    ...(context.data?.scripts || []).map((s) => ({
      id: s.id,
      type: "script",
      name: s.title || uiText("scripts.untitled"),
      source: uiText("scripts.title"),
      description: uiText("workbench:scenesValueParagraphsValue2", { value: s.scene_count ?? 0, value2: s.block_count ?? 0 }),
      scriptId: s.id,
      shot: undefined as Shot | undefined,
      image: null as string | null,
    })),
    ...(query.data?.shots || []).map((s) => {
      const c = context.data?.scenes[s.scene_id];
      return {
        id: s.id,
        type: "shot",
        name: s.title || uiText("workbench:shotOrdinal", { ordinal: s.ordinal }),
        source: [
          c?.script.title || s.novel_title || uiText("workbench:otherSource"),
          c?.scene.title || s.scene_title || uiText("workbench:untitledScene"),
          s.chapter_title,
        ]
          .filter(Boolean)
          .join(" / "),
        description: s.description || uiText("workbench:noVisualDescriptionYet"),
        scriptId:
          c?.script.id || (s.novel_id ? `story:${s.novel_id}` : "unlinked"),
        shot: s,
        image: null as string | null,
      };
    }),
    ...(query.data?.assets || []).map((a) => ({
      id: a.id,
      type: "asset",
      name: a.name,
      source:
        (
          { character: uiText("se.bt.character"), scene: uiText("asset.location"), prop: uiText("asset.prop") } as Record<
            string,
            string
          >
        )[a.type] || uiText("workbench:charactersAndSettings"),
      description: a.summary || uiText("workbench:noDescriptionForThisSettingYet"),
      scriptId: "",
      shot: undefined as Shot | undefined,
      image: a.representative_blob_hash,
    })),
  ];
  return {
    items,
    scripts: context.data?.scripts || [],
    stories: [
      ...new Map(
        (query.data?.shots || [])
          .filter((s) => s.novel_id && !context.data?.scenes[s.scene_id])
          .map((s) => [
            s.novel_id!,
            { id: `story:${s.novel_id}`, title: s.novel_title || uiText("workbench:unnamedStory") },
          ]),
      ).values(),
    ],
    loading: query.isPending || context.isPending,
    error: query.isError || context.isError,
    retry: () => {
      void query.refetch();
      void context.refetch();
    },
  };
}
export function ConversationObjectDialog({
  projectId,
  catalog,
  value,
  mediaMode,
  onChange,
  onClose,
}: {
  projectId: string;
  catalog: ReturnType<typeof useConversationObjects>;
  value: ConversationTarget[];
  mediaMode: boolean;
  onChange: (value: ConversationTarget[]) => void;
  onClose: () => void;
}) {
  const { t: uiText } = useI18n();
  const [selection, setSelection] = useState(value);
  const [kind, setKind] = useState("script");
  const [query, setQuery] = useState("");
  const [script, setScript] = useState("");
  const [limit, setLimit] = useState(24);
  const matches = catalog.items.filter(
    (i) =>
      i.type === kind &&
      (!script || i.scriptId === script) &&
      `${i.name} ${i.source} ${i.description}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <Modal
      open
      title={uiText("workbench:whatWouldYouLikeToModifyTogetherThisTime")}
      width={920}
      onClose={onClose}
      bodyClassName="conversation-picker"
    >
      <p className="conversation-picker-intro">{uiText("workbench:findTheScriptShotsOrSettingsByContentAndAdd")}</p>
      <div
        className="conversation-picker-tabs"
        role="tablist"
        aria-label={uiText("workbench:contentType")}
        onKeyDown={navigateTabs}
      >
        {[
          ["script", uiText("scripts.title")],
          ["shot", uiText("workbench:shot")],
          ["asset", uiText("workbench:charactersAndSettings")],
        ].map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={kind === id}
            tabIndex={kind === id ? 0 : -1}
            onClick={() => {
              setKind(id);
              setScript("");
              setLimit(24);
            }}
          >
            {label}
            <small>{catalog.items.filter((i) => i.type === id).length}</small>
          </button>
        ))}
      </div>
      <div className="conversation-picker-search">
        <SearchField
          label={uiText("workbench:searchForCreativeContent")}
          placeholder={uiText("workbench:searchForNamesDescriptionsCharactersOrScenes")}
          value={query}
          onValueChange={(v) => {
            setQuery(v);
            setLimit(24);
          }}
        />
        {kind === "shot" && (
          <SelectField
            label={uiText("workbench:sourceOfTheScriptOrStory")}
            value={script}
            onChange={(v) => {
              setScript(v);
              setLimit(24);
            }}
            options={[
              { value: "", label: uiText("workbench:allScriptAndSources") },
              ...catalog.scripts.map((s) => ({
                value: s.id,
                label: uiText("workbench:scriptTitle", { title: s.title }),
              })),
              ...catalog.stories.map((s) => ({
                value: s.id,
                label: uiText("workbench:storyTitle", { title: s.title }),
              })),
              { value: "unlinked", label: uiText("workbench:otherSource") },
            ]}
          />
        )}
      </div>
      <div className="conversation-picker-results">
        {catalog.loading ? (
          <p role="status">{uiText("workbench:readingCreativeContent")}</p>
        ) : catalog.error ? (
          <p role="alert">{uiText("workbench:contentReadingFailed")}<button onClick={catalog.retry}>{uiText("common:retryClipdetails")}</button>
          </p>
        ) : matches.length ? (
          matches.slice(0, limit).map((i) => {
            const checked = selection.some(
              (t) => t.target_type === i.type && t.target_id === i.id,
            );
            return (
              <button
                key={`${i.type}:${i.id}`}
                className="conversation-object-row"
                aria-pressed={checked}
                disabled={!checked && selection.length >= 12}
                onClick={() =>
                  setSelection(
                    checked
                      ? selection.filter(
                          (t) =>
                            !(t.target_type === i.type && t.target_id === i.id),
                        )
                      : [
                          ...selection,
                          { target_type: i.type, target_id: i.id },
                        ],
                  )
                }
              >
                <span className="conversation-object-cover">
                  {i.shot ? (
                    <ShotMedia projectId={projectId} shot={i.shot} thumbnail />
                  ) : i.image ? (
                    <img
                      src={blobUrl(projectId, i.image, "thumbnail")}
                      alt=""
                      loading="lazy"
                    />
                  ) : i.type === "script" ? (
                    <FileText size={23} />
                  ) : (
                    <Image size={23} />
                  )}
                </span>
                <span className="conversation-object-copy">
                  <small>{i.source}</small>
                  <strong>{i.name}</strong>
                  <span>{i.description}</span>
                </span>
                <span className="conversation-choice-check">
                  {checked && <Check size={14} />}
                </span>
              </button>
            );
          })
        ) : (
          <p className="conversation-picker-empty">
            {query || script
              ? uiText("workbench:noMatchingContentFoundTryOtherKeywordsOrSources")
              : uiText("workbench:thereIsNoContentHereYetYouCanReturnTo")}
          </p>
        )}
        {matches.length > limit && (
          <Button variant="ghost" onClick={() => setLimit(limit + 24)}>{uiText("workbench:viewMoreLimitLength", { limit, length: matches.length })}</Button>
        )}
      </div>
      <footer className="conversation-picker-footer">
        <span>{uiText("workbench:selectedLengthOf12", { length: selection.length })}{selection.length > 0 && (
            <button onClick={() => setSelection([])}>{uiText("workbench:clear")}</button>
          )}
        </span>
        <div>
          <Button variant="ghost" onClick={onClose}>{uiText("common.cancel")}</Button>
          <Button
            onClick={() => {
              onChange(selection);
              onClose();
            }}
          >
            {mediaMode && selection.length > 0 ? uiText("workbench:quoteAndSwitchToDialogue") : uiText("workbench:confirmTheSelection")}
          </Button>
        </div>
      </footer>
    </Modal>
  );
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
