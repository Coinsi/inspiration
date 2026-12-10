import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { modalityNames } from "./ModelCapabilitySummary";
import { SelectField } from "./ui/select-field";
import { Modal } from "./ui/modal";
import { SearchField } from "./ui/search-field";
import { Button } from "./ui/button";
import type { ModelListItem } from "@/lib/model-connection";

// Suggestions make adding familiar IDs easier; they are not capability verification.
export function modelSuggestion(id: string) {
  const code = id.toLowerCase();
  if (/gpt-image|dall-e/.test(code))
    return { modality: "image", protocol: "gpt_image" };
  if (/seedream/.test(code))
    return { modality: "image", protocol: "ark_image" };
  if (/seedance/.test(code))
    return { modality: "video", protocol: "ark_video" };
  if (/^sora/.test(code))
    return { modality: "video", protocol: "openai_video" };
  if (/hailuo/.test(code))
    return { modality: "video", protocol: "minimax_video" };
  if (
    !/audio|image|embed|tts|realtime|whisper/.test(code) &&
    /^(gpt-|claude-|deepseek-|qwen|o[134](?:-|$))/.test(code)
  )
    return { modality: "text", protocol: "cloud_llm" };
  return { modality: "", protocol: "" };
}

const purposes = { get text() { return uiText("production:textDialogue"); }, get image() { return uiText("production:imageGeneration"); }, get video() { return uiText("production:videoGeneration"); } };

export function ModelDirectory({
  open,
  name,
  models,
  added,
  truncated,
  close,
  select,
  manual,
  addMany,
  busy,
  error,
}: {
  open: boolean;
  name: string;
  models: ModelListItem[];
  added: { model: string; modality: string }[];
  truncated: boolean;
  close: () => void;
  select: (code: string, modality: string) => void;
  manual: () => void;
  addMany: (items: {code: string; modality: string}[]) => void;
  busy: boolean;
  error?: string;
}) {
  const { t: uiText } = useI18n();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const term = query.trim().toLowerCase();
  const matches = models.filter((model) =>
    (model.id + " " + (model.name ?? "")).toLowerCase().includes(term),
  );
  const documentedCount = matches.filter((model) => model.source === "documentation").length;
  return (
    <Modal open={open} title={uiText("production:selectModelName", { name })} width={680} onClose={() => { if (!busy) close(); }}>
      <div className="service-model-picker">
        <p>{uiText("production:selectTheModelAndChooseThePurposeToBe")}</p>
        <SearchField
          label={uiText("production:searchServiceModel")}
          value={query}
          onValueChange={setQuery}
          placeholder={uiText("production:searchModelNameOrNumber")}
        />
        <div className="service-model-picker-count" role="status">
          {documentedCount
            ? uiText("production:theInterfaceReturnsValueItemsInTotalIncludingDocumentedcount", { value: matches.length - documentedCount, documentedCount })
            : uiText("production:lengthModels", { length: matches.length })}{uiText("production:thisServiceHasAddedLength", { length: models.filter((model) => added.some(item => item.model === model.id)).length })}{truncated ? uiText("production:theDirectoryOnlyShowsTheFirst1000Items") : ""}
        </div>
        <div className="service-model-picker-list">
          {matches.map((model) => {
            const id = model.id;
            const supported = Object.entries(purposes).filter(([kind]) => !model.outputs?.length || model.outputs.includes(kind));
            const available = supported.filter(([kind]) => !added.some(item => item.model === id && item.modality === kind));
            const installed = supported.length > 0 && available.length === 0;
            const suggested = modelSuggestion(id).modality;
            const type = available.length === 1 ? available[0][0] : available.some(([kind]) => kind === suggested) ? suggested : "";
            const checked = Object.prototype.hasOwnProperty.call(selected, id);
            return (
              <div key={id} className="model-directory-row">
                <label className="flex items-center gap-3 min-w-0 flex-1">
                  <input type="checkbox" aria-label={uiText("production:selectId", { id })} disabled={!available.length || busy} checked={installed || checked} onChange={e => setSelected(current => { if (e.target.checked) return {...current, [id]: type}; const next = {...current}; delete next[id]; return next; })} />
                  <span className="min-w-0">
                    <strong className="break-all">{id}</strong>
                    <small>
                      {model.source === "documentation" && uiText("production:officialDocumentation")}
                      {model.inputs?.length ? uiText("production:input") + model.inputs.map(k => modalityNames[k] ?? k).join("、") + " · " : ""}
                      {model.outputs?.length ? uiText("production:output") + model.outputs.map(k => modalityNames[k] ?? k).join("、") : uiText("production:outputTypeToConfirm")}
                      {installed ? uiText("production:added") : !supported.length ? uiText("production:currentlyNoUsageOptionsAreAvailable") : ""}
                    </small>
                    {model.note && <small>{model.note}</small>}
                  </span>
                </label>
                {checked && available.length > 0 && <SelectField disabled={busy} label={uiText("production:purposeOfUseOfId", { id })} value={selected[id]}
                  options={[{value: "", label: uiText("production:selectPurpose"), disabled: true}, ...available.map(([value, label]) => ({value, label}))]}
                  onChange={value => setSelected(current => ({...current, [id]: value}))} />}
                {available.length > 0 && <button type="button" disabled={busy} onClick={() => select(id, type)}>{uiText("production:configureSeparately")}</button>}
              </div>
            );
          })}
          {!matches.length && (
            <p className="service-model-picker-empty">
              {models.length
                ? uiText("production:noMatchingModelFoundTryAnotherName")
                : uiText("production:theServiceDidNotReturnAModelYouCanManually")}
            </p>
          )}
        </div>
        {error && <p role="alert" className="text-danger">{error}</p>}
        <footer>
          <span>{uiText("production:theModelsListedInTheCatalogMayNotBe")}</span>
          <Button disabled={busy} variant="outline" onClick={manual}>{uiText("production:manuallyAdded")}</Button>
          <Button disabled={busy || !Object.keys(selected).length || Object.values(selected).some(value => !value) || Object.keys(selected).length > 100} onClick={() => addMany(Object.entries(selected).map(([code, modality]) => ({code, modality})))}>{busy ? uiText("production:adding") : uiText("production:addSelectedModelLength", { length: Object.keys(selected).length })}</Button>
        </footer>
      </div>
    </Modal>
  );
}
