import { PersonalPicker } from "./PersonalPicker";
import { SaveCreative } from "./CreativeEditor";
import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { EffectCover } from "./EffectCover";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Copy, Type } from "lucide-react";
import { api, type Prompt, type Fragment } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { SearchField } from "@/components/ui/search-field";

export const PROMPT_CATEGORIES: Record<string, string> = {
  get quality() { return uiText("library:imageQuality"); },
  get camera() { return uiText("library:shot"); },
  get lighting() { return uiText("library:lighting"); },
  get style() { return uiText("asset.style"); },
  get custom() { return uiText("library:other"); },
};
type Entry = {
  id: string;
  code: string;
  name: string;
  text: string;
  negative: string;
  cover_image?: string;
  category: string;
  prompt?: Prompt;
  fragment?: Fragment;
};
export function PromptLibrary({
  projectId,
  listHeader,
  onInsert,
  onEdit,
  onEditFragment,
  onDeleteFragment,
  deleting,
}: {
  projectId: string;
  listHeader?: ReactNode;
  onInsert?: (text: string) => void;
  onEdit?: (prompt: Prompt) => void;
  onEditFragment?: (fragment: Fragment) => void;
  onDeleteFragment?: (fragment: Fragment) => void;
  deleting?: boolean;
}) {
  const { t: uiText } = useI18n();
  const [query, setQuery] = useState(""),
    [category, setCategory] = useState(""),
    [selectedId, setSelectedId] = useState<string | null>(null);
  const lastViewedId = useRef<string | null>(null);
  const [personal,setPersonal] = useState(false);
  const lastViewedCard = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (selectedId) backButton.current?.focus();
    else lastViewedCard.current?.focus();
  }, [selectedId]);
  const toast = useToast();
  const prompts = useQuery({
    queryKey: ["prompts", projectId],
    queryFn: () => api.get<Prompt[]>(`/projects/${projectId}/prompts`),
  });
  const fragments = useQuery({
    queryKey: ["fragments", projectId],
    queryFn: () =>
      api.get<Fragment[]>(`/projects/${projectId}/prompt-fragments`),
  });
  const entries: Entry[] = [
    ...(prompts.data ?? []).map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      text: p.positive,
      negative: p.negative,
      category: "template",
      prompt: p,
      cover_image: p.cover_image,
    })),
    ...(fragments.data ?? []).map((f) => ({
      id: f.id,
      code: f.code,
      name: f.name,
      text: f.text,
      negative: "",
      category: f.category,
      fragment: f,
      cover_image: f.cover_image,
    })),
  ];
  const selected = entries.find((e) => e.id === selectedId);
  const filtered = entries.filter(
    (e) =>
      (!category || e.category === category) &&
      `${e.name} ${e.code} ${e.text}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const categories: Record<string, string> = {
    template: uiText("library:completePrompt"),
    ...PROMPT_CATEGORIES,
  };
  const DetailHeading = listHeader ? "h1" : "h3";
  if (selected)
    return (
      <div className="prompt-library space-y-5">
        <Button ref={backButton} variant="ghost" onClick={() => setSelectedId(null)}>
          <ArrowLeft size={15} />{uiText("library:returnToPromptList")}</Button>
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <p className="break-words text-xs text-muted-foreground mb-2">
              {categories[selected.category] ?? selected.category} · {selected.code}
            </p>
            <DetailHeading className="text-xl font-semibold break-words">{selected.name}</DetailHeading>
          </div>
          <div className="flex flex-wrap gap-2">
            {onInsert && (
              <Button disabled={!selected.text.trim()} onClick={() => onInsert(selected.text)}>{uiText("library:addToCreationInstructions")}</Button>
            )}
            <Button
              variant="outline"
              disabled={!selected.text.trim()}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(selected.text);
                  toast.push(uiText("library:promptHasBeenCopied"), "success");
                } catch {
                  toast.push(uiText("library:copyFailedPleaseSelectTheTextBeforeCopying"), "error");
                }
              }}
            >
              <Copy size={14} />{uiText("library:copyContent")}</Button>
            <SaveCreative value={{
              title:selected.name,kind:selected.fragment?"fragment":"prompt",body:selected.text,
              category:selected.fragment?.category,negative:selected.negative,cover_image:selected.cover_image,
              tags:selected.prompt?.tags,
            }}/>
            {selected.fragment && onEditFragment && (
              <Button variant="ghost" disabled={deleting} onClick={() => onEditFragment(selected.fragment!)}>{uiText("library:editClip")}</Button>
            )}
            {selected.fragment && onDeleteFragment && (
              <Button variant="ghost" disabled={deleting} onClick={() => onDeleteFragment(selected.fragment!)}>
                {deleting ? uiText("library:deleting") : uiText("library:deleteSegment")}
              </Button>
            )}
            {selected.prompt && onEdit && (
              <Button variant="ghost" onClick={() => onEdit(selected.prompt!)}>{uiText("library:editTipWords")}</Button>
            )}
          </div>
        </header>
        <div className="prompt-detail-content">
          {selected.cover_image && (
            <EffectCover src={selected.cover_image} name={selected.name} layout="original" zoomable />
          )}
          <div className="prompt-detail-text">
            <p className="whitespace-pre-wrap break-words">{selected.text || uiText("library:noContentYet")}</p>
            {!!selected.negative && (
              <details className="mt-5 text-sm">
                <summary className="cursor-pointer text-muted-foreground">{uiText("library:reversePromptSaveSeparatelyNotAddedToTheForward")}</summary>
                <p className="mt-3 whitespace-pre-wrap break-words">{selected.negative}</p>
              </details>
            )}
          </div>
        </div>
      </div>
    );
  return (
    <div className="prompt-library space-y-5">
      {listHeader}
      {onInsert && <div className="flex gap-2">
        <Button type="button" size="sm" variant={personal?"ghost":"outline"} onClick={()=>setPersonal(false)}>{uiText("workbench:creative.project")}</Button>
        <Button type="button" size="sm" variant={personal?"outline":"ghost"} onClick={()=>setPersonal(true)}>{uiText("workbench:creative.library")}</Button>
      </div>}
      {personal && onInsert ? <PersonalPicker projectId={projectId} onPick={(_,text)=>onInsert(text)}/> : <>
      <SearchField
        label={uiText("library:searchHintWords")}
        placeholder={uiText("library:searchByNameContentOrNumber")}
        value={query}
        onValueChange={setQuery}
      />
      <div className="prompt-categories flex flex-wrap gap-2" aria-label={uiText("library:hintWordClassification")}>
        {Object.entries({ "": uiText("bible.all"), ...categories }).map(([key, label]) => (
          <button
            key={key}
            aria-pressed={category === key}
            onClick={() => setCategory(key)}
            className={`min-h-11 sm:min-h-0 px-3 py-1.5 text-sm rounded-lg ${category === key ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-elevated"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {(prompts.isError || fragments.isError) && (
        <div role="alert" className="rounded-lg border p-4 text-sm">{uiText("library:somePromptsCouldNotBeReadButTheExisting")}<Button
            variant="ghost"
            onClick={() => {
              void prompts.refetch();
              void fragments.refetch();
            }}
          >{uiText("common:retry")}</Button>
        </div>
      )}
      {prompts.isPending || fragments.isPending ? (
        <p role="status" className="py-12 text-center text-muted-foreground">{uiText("shot.computing")}</p>
      ) : (
        <>
          <div className="prompt-gallery">
            {filtered.map((e) => (
              <button
                key={e.id}
                ref={lastViewedId.current === e.id ? lastViewedCard : undefined}
                aria-label={uiText("library:viewPromptsName", { name: e.name })}
                onClick={() => {
                  lastViewedId.current = e.id;
                  setSelectedId(e.id);
                }}
                className="prompt-cover-card"
              >
                {e.cover_image && <EffectCover src={e.cover_image} name={e.name} layout="original" />}
                <div className="prompt-cover-body">
                  <p className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    {categories[e.category] ?? e.category}
                    {!e.cover_image && <span className="prompt-cover-note">{uiText("interface:noRenderingsAddedYet")}</span>}
                    <ChevronRight size={14} aria-hidden="true" />
                  </p>
                  <h3 className="mt-1.5 text-base font-semibold line-clamp-2 break-words">{e.name}</h3>
                  <p className="mt-2 text-sm leading-6 text-muted-foreground line-clamp-3 break-words">
                    {e.text || uiText("library:noContentYet")}
                  </p>
                </div>
              </button>
            ))}
          </div>
          {!filtered.length && !prompts.isError && !fragments.isError && (
            <div className="py-14 text-center">
              <Type size={28} className="mx-auto mb-4 text-muted-foreground" />
              <p>
                {query || category
                  ? uiText("library:noMatchingPromptsFound")
                  : uiText("library:saveFrequentlyUsedVisualDescriptionsHere")}
              </p>
              <p className="text-sm text-muted-foreground mt-2">
                {query || category
                  ? uiText("library:tryAnotherKeywordOrCategory")
                  : uiText("library:saveDescriptionsOfShotsLightingAndStyleSoYou")}
              </p>
            </div>
          )}
        </>
      )}
      </>}
    </div>
  );
}
