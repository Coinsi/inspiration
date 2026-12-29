import { EditorSpace, OriginalCopy, PageCover } from "@/components/EditorSpace";
import { ResourceHeading } from "@/components/ResourceHeading";
import { useI18n } from "@/lib/i18n";

import { StudioSelect } from "@/components/ui/studio-select";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router-dom";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { useConfirm } from "@/components/ui/confirm";
import { PromptLibrary, PROMPT_CATEGORIES } from "@/components/PromptLibrary";
import { api, ApiError, type Prompt, type Fragment } from "@/lib/api";

export default function Prompts() {
  useI18n();
  const { projectId } = useParams();
  return <PromptWorkspace key={projectId} projectId={projectId!} />;
}
function PromptWorkspace({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [editing, setEditing] = useState<Prompt | Fragment | "new" | null>(
      null,
    ),
    [kind, setKind] = useState("prompt");
  const [coverBusy, setCoverBusy] = useState(false);
  const [cover, setCover] = useState("");
  const [name, setName] = useState(""),
    [text, setText] = useState(""),
    [negative, setNegative] = useState(""),
    [category, setCategory] = useState("quality");
  const qc = useQueryClient(),
    toast = useToast(),
    confirm = useConfirm(),
    base = `/projects/${projectId}`;
  const [reloading, setReloading] = useState(false);
  const original = editing && editing !== "new" ? editing : null;
  const originalText = original ? ("text" in original ? original.text : original.positive) : "";
  const textChanged = name !== (original?.name ?? "") || text !== originalText;
  const dirty =
    textChanged || cover !== (original?.cover_image ?? "") ||
    (original && "text" in original && category !== original.category) ||
    negative !== (original && "negative" in original ? original.negative : "");
  const save = useMutation({
    mutationFn: () =>
      editing && editing !== "new"
        ? "text" in editing
          ? api.patch(`${base}/prompt-fragments/${editing.id}`, {
              name: name.trim(),
              cover_image: cover,
              text,
              category,
              expected_updated_at: editing.updated_at,
            })
          : api.patch(`${base}/prompts/${editing.id}`, {
              name: name.trim(),
              cover_image: cover,
              positive: text,
              negative,
            })
        : kind === "prompt"
          ? api.post(`${base}/prompts`, {
              name: name.trim(),
              cover_image: cover,
              positive: text,
              negative,
            })
          : api.post(`${base}/prompt-fragments`, {
              name: name.trim(),
              cover_image: cover,
              text,
              category,
            }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["prompts", projectId] }),
        qc.invalidateQueries({ queryKey: ["fragments", projectId] }),
      ]);
      setEditing(null);
      toast.push(uiText("models:hintSaved"), "success");
    },
  });
  function open(p: Prompt | Fragment | "new") {
    save.reset();
    setEditing(p);
    setCover(p === "new" ? "" : p.cover_image ?? "");
    setKind(p !== "new" && "text" in p ? "fragment" : "prompt");
    setCategory(p !== "new" && "text" in p ? p.category : "quality");
    setName(p === "new" ? "" : p.name);
    setText(p === "new" ? "" : "text" in p ? p.text : p.positive);
    setNegative(p === "new" || "text" in p ? "" : p.negative);
  }
  async function reloadFragment() {
    if (!editing || editing === "new" || !("text" in editing)) return;
    if (!(await confirm({ message: uiText("models:readingTheLatestClipWillReplaceTheCurrentInputContinue") })))
      return;
    setReloading(true);
    try {
      const latest = await api.get<Fragment[]>(`${base}/prompt-fragments`);
      const item = latest.find((f) => f.id === editing.id);
      if (!item)
        throw new Error(uiText("models:theClipHasBeenDeletedTheInputIsStill"));
      qc.setQueryData(["fragments", projectId], latest);
      open(item);
    } catch (e) {
      toast.push((e as Error).message, "error");
    } finally {
      setReloading(false);
    }
  }
  const remove = useMutation({
    mutationFn: (f: Fragment) =>
      api.del(
        `${base}/prompt-fragments/${f.id}?expected_updated_at=${encodeURIComponent(f.updated_at)}`,
      ),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["fragments", projectId] });
      toast.push(uiText("models:theClipHasBeenDeleted"), "success");
    },
    onError: (e) => toast.push(e.message, "error"),
  });
  async function close() {
    if (save.isPending || reloading || coverBusy) return;
    if (
      dirty &&
      !(await confirm({ message: uiText("models:doYouWantToAbandonThisModificationForTerms") }))
    )
      return;
    setEditing(null);
  }
  return (
    <div className="pr-page pr-prompts">
      <PromptLibrary
        projectId={projectId}
        listHeader={
          <ResourceHeading>
            <Button size="sm" onClick={() => open("new")}>
              <Plus size={16} />
              {uiText("prompts.new")}
            </Button>
          </ResourceHeading>
        }
        onEdit={open}
        onEditFragment={open}
        deleting={remove.isPending}
        onDeleteFragment={async (f) => {
          if (
            await confirm({
              message: uiText("models:deleteNameTheGeneratedResultDoesNotAffectThe", { name: f.name }),
              danger: true,
            })
          )
            remove.mutate(f);
        }}
      />
      <EditorSpace
        busy={save.isPending || reloading || coverBusy}
        dirty={!!dirty}
        open={!!editing}
        onClose={() => void close()}
        title={
          editing === "new"
            ? uiText("models:saveACreativeIdea")
            : uiText(kind === "fragment" ? "interface:toolEditFragment" : "models:editTipWords")
        }
      >
        <form
          className="resource-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && text.trim() && !save.isPending && !reloading && !coverBusy) save.mutate();
          }}
        >
          <fieldset disabled={save.isPending || reloading || coverBusy} className="resource-fields">
            {editing === "new" && (
              <div className="prompt-kind" role="group" aria-label={uiText("models:typeOfPromptWord")}>
                <span>{uiText("models:saveAs")}</span>
                {(["prompt", "fragment"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={kind === option}
                    onClick={() => setKind(option)}
                  >
                    {uiText(option === "prompt" ? "models:completePrompt" : "models:composableFragments")}
                  </button>
                ))}
              </div>
            )}
            {kind === "fragment" && (
              <label className="block text-sm">
                {uiText("models:category")}
                <StudioSelect
                  aria-label={uiText("models:fragmentClassification")}
                  className="block w-full mt-2 rounded-lg border bg-bg p-2"
                  value={category}
                  onValueChange={(selectedValue) => setCategory(selectedValue)}
                >
                  {Object.entries(PROMPT_CATEGORIES).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </StudioSelect>
              </label>
            )}
            <label className="block text-sm">
              {uiText("prompts.namePh")}
              <Input
                type="text"
                aria-label={uiText("models:promptName")}
                className="mt-2"
                maxLength={255}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={uiText("models:neonStreetInARainyNight")}
              />
            </label>
            <label className="block text-sm">
              {uiText("models:content")}
              <Textarea
                id="project-prompt-content"
                aria-label={uiText("models:promptContent")}
                className="mt-2"
                rows={7}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={uiText("models:documentScenesLightingShotsOrStyleDescriptions")}
              />
            </label>
            <PageCover
              value={cover}
              title={name}
              content={text}
              kind={uiText(kind === "prompt" ? "workbench:creative.prompt" : "workbench:creative.fragment")}
              onChange={setCover}
              onBusyChange={setCoverBusy}
            >
              {original && textChanged && (
                <OriginalCopy
                  original={{ title: original.name, body: originalText }}
                  current={{ title: name, body: text }}
                />
              )}
            </PageCover>
            {kind === "prompt" && (
              <details open={!!negative || undefined}>
                <summary className="text-sm text-muted-foreground cursor-pointer">
                  {uiText("models:reversePromptOptional")}
                </summary>
                <Textarea
                  aria-label={uiText("models:reversePromptWords")}
                  className="mt-2"
                  rows={3}
                  value={negative}
                  onChange={(e) => setNegative(e.target.value)}
                />
              </details>
            )}
          </fieldset>
          {save.error && (
            <div role="alert" className="space-y-2 text-sm text-danger">
              <p>{uiText("models:saveFailedMessageTheInputIsRetained", { message: save.error.message })}</p>
              {save.error instanceof ApiError &&
                save.error.code === "VERSION_CONFLICT" &&
                editing &&
                editing !== "new" &&
                "text" in editing && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={reloading}
                    onClick={() => void reloadFragment()}
                  >
                    {reloading ? uiText("models:loading") : uiText("models:pleaseReloadTheLatestClip")}
                  </Button>
                )}
            </div>
          )}
          <div className="resource-save flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={save.isPending || reloading || coverBusy}
              onClick={() => void close()}
            >
              {uiText("common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={!name.trim() || !text.trim() || save.isPending || reloading || coverBusy}
            >
              {save.isPending ? uiText("models:saving") : uiText("models:savePrompt")}
            </Button>
          </div>
        </form>
      </EditorSpace>
    </div>
  );
}
