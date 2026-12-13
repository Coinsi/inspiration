import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { type ShotChoice, useShotChoice, useShotChoices } from "@/lib/useShotContext";
import { shotName } from "@/lib/shotLabels";
import { Check, ChevronRight, Film } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { ShotMedia } from "@/components/ShotMedia";
import "./material-shot-picker.css";

export function MaterialShotPicker({
  projectId, saved, onSelect,
}: {
  projectId: string;
  saved?: ShotChoice | null;
  onSelect: (id: string) => void;
}) {
  const selected = saved?.id ?? "";
  const locale = useI18n().lang;
  const [open, setOpen] = useState(false);
  const [candidate, setCandidate] = useState(selected);
  const [query, setQuery] = useState("");
  const [scriptId, setScriptId] = useState("");
  const { sources, pages, loading, total, matches } = useShotChoices(projectId, open, query, scriptId);
  const inspected = useShotChoice(projectId, open ? candidate : "");
  const chosen = inspected.data;
  const sceneName = (s: ShotChoice) => s.scene_title || uiText("library:untitledScene");
  const scriptName = (s: ShotChoice) => s.script_title || uiText("library:sourceScriptUnavailable");
  const sourceName = (s: ShotChoice) => s.script_title || (s.novel_title
    ? `${uiText("nar.title")} · ${s.novel_title}`
    : scriptName(s));
  return (
    <>
      <button
        className="material-shot-trigger"
        onClick={() => {
          setCandidate(selected);
          setOpen(true);
        }}
      >
        <Film size={17} />
        <span>
          <strong>
            {saved
              ? shotName(saved, locale)
              : uiText("library:chooseAShot")}
          </strong>
          <small>
            {saved
              ? `${sourceName(saved)} / ${sceneName(saved)}`
              : uiText("library:findByScriptSceneOrDescription")}
          </small>
        </span>
        <ChevronRight size={15} />
      </button>
      {saved && (
        <p className="material-shot-selection">
          {saved.description ||
            (uiText("library:thisShotHasNoDescriptionYet"))}
        </p>
      )}
      <Modal
        open={open}
        title={
          uiText("library:whichShotShouldUseThisMaterial")
        }
        width={1040}
        onClose={() => setOpen(false)}
        bodyClassName="material-shot-dialog"
      >
        <div className="material-shot-toolbar">
          <SearchField
            label={uiText("library:searchShots")}
            placeholder={
              uiText("library:searchDescriptionsPeopleScenesOrChapters")
            }
            value={query} maxLength={120} onValueChange={setQuery}
          />
          <SelectField
            label={uiText("library:filterByScript")}
            value={scriptId}
            disabled={!sources.data}
            options={[
              { value: "", label: uiText("library:allScripts") },
              {
                value: "unlinked",
                label: uiText("library:shotsFromOtherSources"),
              },
              ...(sources.data || []).map((s) => ({
                value: s.id,
                label: s.title,
              })),
            ]}
            onChange={setScriptId}
          />
        </div>
        {sources.isError && (
          <div className="material-shot-context-error" role="alert">
            {uiText("library:scriptContextUnavailableSceneAndShotDetailsRemainAvailable")}
            <button onClick={() => void sources.refetch()}>
              {uiText("common:retry")}
            </button>
          </div>
        )}
        <div className="material-shot-layout">
          <div className="material-shot-results">
            <p className="material-shot-count">
              {loading
                ? uiText("library:loadingShots")
                : uiText("library:lengthShots", { length: total })}
            </p>
            {pages.isError && !pages.data ? (
              <Button variant="ghost" onClick={() => void pages.refetch()}>
                {uiText("library:retryShots")}
              </Button>
            ) : (
              <div
                role="group"
                aria-label={uiText("library:availableShots")}
              >
                {matches.map((s) => (
                  <button
                    key={s.id}
                    className="material-shot-option"
                    aria-pressed={candidate === s.id}
                    aria-label={`${sourceName(s)} / ${sceneName(s)} / ${uiText("library:shotOrdinal", { ordinal: s.ordinal })} · ${shotName(s, locale)}`}
                    onClick={() => setCandidate(s.id)}
                  >
                    <span className="material-shot-thumb">
                      {s.selected_generation_id ? (
                        <ShotMedia projectId={projectId} shot={s} thumbnail />
                      ) : (
                        <>
                          <Film size={20} />
                          <small>{uiText("library:noImage")}</small>
                        </>
                      )}
                    </span>
                    <span className="material-shot-option-text">
                      <small>
                        {sourceName(s)} / {sceneName(s)}
                      </small>
                      <strong>{shotName(s, locale)}</strong>
                      <span>
                        {s.description ||
                          (uiText("library:noDescriptionCheckTheSceneBeforeConfirming"))}
                      </span>
                    </span>
                    {candidate === s.id && (
                      <Check size={16} className="material-shot-check" />
                    )}
                  </button>
                ))}
                {!loading && !matches.length && (
                  <p className="material-shot-empty">
                    {query.trim() || scriptId
                      ? uiText("library:noMatchingShotsTryAnotherDescription")
                      : uiText("library:createAShotInStoryboardFirst")}
                  </p>
                )}
                {pages.hasNextPage && !loading && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pages.isFetchingNextPage}
                    onClick={() => void pages.fetchNextPage()}
                  >
                    {uiText(pages.isFetchNextPageError ? "library:retryShots" : "library:loadMoreShots")}
                  </Button>
                )}
              </div>
            )}
          </div>
          <aside
            className="material-shot-inspect"
            aria-label={uiText("library:shotDetails")}
          >
            {candidate && inspected.isError ? (
              <Button variant="ghost" onClick={() => void inspected.refetch()}>
                {uiText("library:retryShots")}
              </Button>
            ) : candidate && inspected.isPending ? (
              <p role="status">{uiText("library:loadingShots")}</p>
            ) : chosen ? (
              <>
                <div
                  className={`material-shot-cover ${chosen.selected_generation_id ? "" : "is-empty"}`}
                >
                  <ShotMedia projectId={projectId} shot={chosen} thumbnail />
                </div>
                {!chosen.selected_generation_id && (
                  <p className="material-shot-muted">
                    {uiText("library:noSelectedImageCheckTheDescriptionBelow")}
                  </p>
                )}
                <div className="material-shot-inspect-title">
                  <h3>{shotName(chosen, locale)}</h3>
                  {chosen.title && <span>{uiText("library:shotOrdinal", { ordinal: chosen.ordinal })}</span>}
                </div>
                <dl>
                  <div>
                    <dt>{uiText("library:script")}</dt>
                    <dd>{scriptName(chosen)}</dd>
                  </div>
                  <div>
                    <dt>{uiText("library:scene")}</dt>
                    <dd>{sceneName(chosen)}</dd>
                  </div>
                  {chosen.chapter_title && (
                    <div>
                      <dt>{uiText("library:chapter")}</dt>
                      <dd>
                        {[chosen.novel_title, chosen.chapter_title]
                          .filter(Boolean)
                          .join(" / ")}
                      </dd>
                    </div>
                  )}
                </dl>
                <h4>{uiText("library:shotDescription")}</h4>
                <p className="material-shot-description">
                  {chosen.description || (uiText("library:noDescription"))}
                </p>
                {chosen.scene_summary && (
                  <>
                    <h4>{uiText("library:sceneSummary")}</h4>
                    <p className="material-shot-description">
                      {chosen.scene_summary}
                    </p>
                  </>
                )}
              </>
            ) : (
              <div className="material-shot-empty">
                <Film size={28} />
                <p>{uiText("library:selectAShot")}</p>
                <span>
                  {uiText("library:checkItsImageScriptAndDescriptionBeforeConfirming")}
                </span>
              </div>
            )}
          </aside>
        </div>
        <footer className="material-shot-footer">
          <span>
            {uiText("library:confirmYourSelectionThenSaveTheAssetReferences")}
          </span>
          <Button
            disabled={!chosen || inspected.isError || inspected.isFetching}
            onClick={() => {
              if (chosen) {
                onSelect(chosen.id);
                setOpen(false);
              }
            }}
          >
            {uiText("library:useThisShot")}
          </Button>
        </footer>
      </Modal>
    </>
  );
}
