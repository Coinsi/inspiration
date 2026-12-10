import { useI18n } from "@/lib/i18n";

import { StudioSelect } from "@/components/ui/studio-select";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";

export type CreativeDefaults = {
  revision: number;
  image_count: number;
  shot_count: number;
  use_references: boolean;
  generation_guidance: string;
  assistant_guidance: string;
};
export function useCreativeDefaults(projectId: string) {
  useI18n();
  return useQuery({
    queryKey: ["creative-preferences", projectId],
    queryFn: () =>
      api.get<CreativeDefaults>(`/projects/${projectId}/creative-preferences`),
  });
}
const field =
  "w-full rounded-lg border border-border bg-background p-3 text-sm";
export default function CreativePreferences({
  projectId,
  admin,
}: {
  projectId: string;
  admin: boolean;
}) {
  const { t: uiText } = useI18n();
  const query = useCreativeDefaults(projectId),
    qc = useQueryClient(),
    confirm = useConfirm(),
    userId = useAuth().me?.user.id;
  const key = `creative-preferences-draft:${userId}:${projectId}`;
  const [local] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? "null");
      return v &&
        typeof v.generation_guidance === "string" &&
        typeof v.assistant_guidance === "string" &&
        Number.isInteger(v.revision)
        ? (v as CreativeDefaults)
        : null;
    } catch {
      return null;
    }
  });
  const [draft, setDraft] = useState<CreativeDefaults | null>(local),
    [baseline, setBaseline] = useState<CreativeDefaults | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(
      local ? uiText("interface:theLocalPreferencesHaveBeenRestoredWithoutSavingPlease") : "",
    );
  const saving = useRef(false),
    dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(baseline);
  useEffect(() => {
    if (query.data && !draft) {
      setDraft(query.data);
      setBaseline(query.data);
    }
  }, [query.data, draft]);
  useEffect(() => {
    try {
      if (dirty) localStorage.setItem(key, JSON.stringify(draft));
      else localStorage.removeItem(key);
    } catch {
      setError(uiText("interface:thisDeviceCannotSaveDraftsPleaseSaveThemTo"));
    }
  }, [key, dirty, draft]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  async function save() {
    if (!draft || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await api.put<CreativeDefaults>(
        `/projects/${projectId}/creative-preferences`,
        draft,
      );
      setDraft(result);
      setBaseline(result);
      qc.setQueryData(["creative-preferences", projectId], result);
      setMessage(uiText("interface:projectCreationPreferencesHaveBeenSavedUseTheDefault"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      saving.current = false;
    }
  }
  return (
    <div className="settings-pane">
      <div className="settings-pane-heading">
        <h2>{uiText("interface:creativePreferences")}</h2>
        <p>{uiText("interface:theDefaultSettingsSharedForTheCurrentProjectAre")}</p>
      </div>
      {query.error && (
        <p role="alert" className="text-danger">
          {query.error.message}
          <button onClick={() => void query.refetch()}>{uiText("common:retry")}</button>
        </p>
      )}
      {!draft ? (
        <p>{uiText("interface:readingPreferences")}</p>
      ) : (
        <fieldset className="space-y-6" disabled={busy || !admin}>
          <div className="settings-row">
            <div>
              <h3>{uiText("interface:defaultNumberOfCandidates")}</h3>
              <p>{uiText("interface:whenThereAreLimitationsOnTheModelTheNumber")}</p>
            </div>
            <div className="flex flex-wrap gap-3">
              {(
                [
                  ["image_count", uiText("interface:assetImage")],
                  ["shot_count", uiText("interface:shotOutputs")],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="text-sm">
                  {label}
                  <StudioSelect
                    aria-label={label + uiText("interface:defaultQuantity")}
                    className={field}
                    value={draft[k]}
                    onValueChange={(selectedValue) =>
                      setDraft({ ...draft, [k]: Number(selectedValue) })
                    }
                  >
                    {[1, 2, 3, 4].map((n) => (
                      <option key={n} value={n}>{uiText("interface:nItems", { n })}</option>
                    ))}
                  </StudioSelect>
                </label>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-3 text-sm">
            <input
              type="checkbox"
              checked={draft.use_references}
              onChange={(e) =>
                setDraft({ ...draft, use_references: e.target.checked })
              }
            />{uiText("interface:includeLinkedReferenceImagesByDefaultWhenTheModel")}</label>
          <label className="block space-y-2 text-sm">
            <span>{uiText("interface:projectRequirementsForImagesAndVideos")}</span>
            <textarea
              aria-label={uiText("interface:projectRequirementsForImagesAndVideos")}
              className={`${field} min-h-32`}
              maxLength={4000}
              placeholder={uiText("interface:useSoftAndNaturalLightConsistentlyMaintainingTheContinuity")}
              value={draft.generation_guidance}
              onChange={(e) =>
                setDraft({ ...draft, generation_guidance: e.target.value })
              }
            />
            <span className="text-xs text-muted-foreground">{uiText("interface:thesePreferencesAreAddedToNewGenerationRequestsAnd")}</span>
          </label>
          <label className="block space-y-2 text-sm">
            <span>{uiText("interface:objectAssistantSDraftingPreferences")}</span>
            <textarea
              aria-label={uiText("interface:objectAssistantSDraftingPreferences")}
              className={`${field} min-h-32`}
              maxLength={4000}
              placeholder={uiText("interface:forExampleKeepTheCharacterSSpeechPatternsAnd")}
              value={draft.assistant_guidance}
              onChange={(e) =>
                setDraft({ ...draft, assistant_guidance: e.target.value })
              }
            />
            <span className="text-xs text-muted-foreground">{uiText("interface:newInformationForAssistantsInTheSidebarForObjects")}</span>
          </label>
          <div className="flex gap-3">
            <Button disabled={busy || !dirty} onClick={() => void save()}>
              {busy ? uiText("interface:saving") : uiText("interface:saveCreativePreferences")}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={async () => {
                if (
                  dirty &&
                  !(await confirm({
                    message: uiText("interface:reloadingWillReplaceUnsavedPreferencesContinue"),
                  }))
                )
                  return;
                setError("");
                const r = await query.refetch();
                if (r.data) {
                  setDraft(r.data);
                  setBaseline(r.data);
                  setMessage(uiText("interface:theProjectHasBeenLoadedSaveTheVersion"));
                }
              }}
            >{uiText("interface:reload")}</Button>
          </div>
        </fieldset>
      )}
      {!admin && (
        <p className="settings-note">{uiText("interface:onlyProjectAdministratorsCanModifySharingPreferences")}</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-success">
          {message}
        </p>
      )}
      <p className="settings-note">{uiText("interface:theDefaultModelIsSetInTheChannelThe")}</p>
      <Link className="studio-link" to={`?section=channels`}>{uiText("interface:managementChannelAndDefaultModel")}</Link>
    </div>
  );
}
