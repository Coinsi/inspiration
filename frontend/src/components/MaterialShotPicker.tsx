import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useShotContext } from "@/lib/useShotContext";
import { shotName } from "@/lib/shotLabels";
import { Check, ChevronRight, Film } from "lucide-react";
import { type Shot } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { ShotMedia } from "@/components/ShotMedia";
import "./material-shot-picker.css";

export function MaterialShotPicker({
  projectId,
  shots,
  selected,
  loading,
  error,
  onRetry,
  onSelect,
}: {
  projectId: string;
  shots: Shot[];
  selected: string;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onSelect: (id: string) => void;
}) {
  const locale = useI18n().lang;
  const [open, setOpen] = useState(false);
  const [candidate, setCandidate] = useState(selected);
  const [query, setQuery] = useState("");
  const [scriptId, setScriptId] = useState("");
  const [limit, setLimit] = useState(30);
  const context = useShotContext(projectId, open || Boolean(selected));
  const sceneName = (s: Shot) =>
    s.scene_title ||
    context.data?.scenes[s.scene_id]?.scene.title ||
    (uiText("library:untitledScene"));
  const scriptName = (s: Shot) =>
    context.data?.scenes[s.scene_id]?.script.title ||
    (context.isPending
      ? uiText("library:loadingScript")
      : uiText("library:sourceScriptUnavailable"));
  const sourceName = (s: Shot) =>
    context.data?.scenes[s.scene_id]?.script.title ||
    (s.novel_title
      ? `${uiText("nar.title")} · ${s.novel_title}`
      : scriptName(s));
  const matches = shots.filter(
    (s) =>
      (!scriptId ||
        (scriptId === "unlinked"
          ? !context.data?.scenes[s.scene_id]
          : context.data?.scenes[s.scene_id]?.script.id === scriptId)) &&
      [
        shotName(s, locale),
        s.description,
        s.code,
        sceneName(s),
        scriptName(s),
        s.chapter_title,
        s.novel_title,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const chosen = shots.find((s) => s.id === candidate);
  const saved = shots.find((s) => s.id === selected);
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
            value={query}
            onValueChange={(value) => {
              setQuery(value);
              setLimit(30);
            }}
          />
          <SelectField
            label={uiText("library:filterByScript")}
            value={scriptId}
            disabled={!context.data}
            options={[
              { value: "", label: uiText("library:allScripts") },
              {
                value: "unlinked",
                label: uiText("library:shotsFromOtherSources"),
              },
              ...(context.data?.scripts || []).map((s) => ({
                value: s.id,
                label: s.title,
              })),
            ]}
            onChange={(value) => {
              setScriptId(value);
              setLimit(30);
            }}
          />
        </div>
        {context.isError && (
          <div className="material-shot-context-error" role="alert">
            {uiText("library:scriptContextUnavailableSceneAndShotDetailsRemainAvailable")}
            <button onClick={() => void context.refetch()}>
              {uiText("common:retry")}
            </button>
          </div>
        )}
        <div className="material-shot-layout">
          <div className="material-shot-results">
            <p className="material-shot-count">
              {loading
                ? uiText("library:loadingShots")
                : uiText("library:lengthShots", { length: matches.length })}
            </p>
            {error ? (
              <Button variant="ghost" onClick={onRetry}>
                {uiText("library:retryShots")}
              </Button>
            ) : (
              <div
                role="group"
                aria-label={uiText("library:availableShots")}
              >
                {matches.slice(0, limit).map((s) => (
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
                    {shots.length
                      ? uiText("library:noMatchingShotsTryAnotherDescription")
                      : uiText("library:createAShotInStoryboardFirst")}
                  </p>
                )}
                {matches.length > limit && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setLimit(limit + 30)}
                  >
                    {uiText("library:loadMoreShots")}
                  </Button>
                )}
              </div>
            )}
          </div>
          <aside
            className="material-shot-inspect"
            aria-label={uiText("library:shotDetails")}
          >
            {chosen ? (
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
                {context.data?.scenes[chosen.scene_id]?.scene.summary && (
                  <>
                    <h4>{uiText("library:sceneSummary")}</h4>
                    <p className="material-shot-description">
                      {context.data.scenes[chosen.scene_id].scene.summary}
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
            disabled={!chosen || loading || error}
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
