import { useI18n } from "@/lib/i18n";

import { SelectField } from "./ui/select-field";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { Link } from "react-router-dom";
import { api, type Script } from "@/lib/api";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";

export type Work = {
  id: string;
  title: string;
  script_id: string | null;
  engineering_revision: number;
};
export function WorkPicker({
  projectId,
  value,
  onChange,
  disabled = false,
  createOnly = false,
}: {
  projectId: string;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  createOnly?: boolean;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [script, setScript] = useState("");
  const works = useQuery({
    queryKey: ["works", projectId],
    staleTime: 30_000,
    enabled: !createOnly || open,
    queryFn: () => api.get<Work[]>(`${base}/works`),
  });
  const scripts = useQuery({
    queryKey: ["scripts", projectId],
    queryFn: () => api.get<Script[]>(`${base}/scripts`),
    enabled: open,
  });
  const chosen = works.data?.find((w) => w.id === value);
  const create = useMutation({
    mutationFn: () =>
      api.post<Work>(`${base}/works`, {
        title: title.trim(),
        script_id: script || null,
      }),
    onSuccess: async (w) => {
      await qc.invalidateQueries({ queryKey: ["works", projectId] });
      void qc.invalidateQueries({ queryKey: ["work-overview", projectId] });
      await qc.invalidateQueries({ queryKey: ["scripts", projectId] });
      onChange(w.id);
      setOpen(false);
      setTitle("");
      setScript("");
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {!createOnly && (
        <label className="flex items-center gap-2 text-muted-foreground">{uiText("nav.works")}<SelectField
            label={uiText("works:worksOfTheAuthor")}
            className="max-w-64"
            value={value}
            disabled={disabled || works.isPending || works.isError}
            onChange={onChange}
            options={[
              { value: "", label: uiText("works:freeExplorationNotCurrentlyAssociatedWithWorks") },
              ...(value && !chosen
                ? [{ value, label: uiText("works:associatedWorksTemporarilyUnavailable") }]
                : []),
              ...(works.data || []).map((w) => ({
                value: w.id,
                label: w.title,
              })),
            ]}
          />
        </label>
      )}
      <Button
        variant={createOnly ? "default" : "ghost"}
        size={createOnly ? "default" : "sm"}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {createOnly && <Plus size={16} aria-hidden />}{uiText("works:createANewProject")}</Button>
      {chosen && !createOnly && (
        <Link className="text-primary" to={`${base}/works/${chosen.id}`}>{uiText("works:viewWorks")}</Link>
      )}
      {chosen?.script_id && !createOnly && (
        <Link
          className="text-primary"
          to={`${base}/scripts/${chosen.script_id}`}
        >{uiText("works:viewAssociatedScripts")}</Link>
      )}
      {(!createOnly || open) && works.isError && (
        <p role="alert">{uiText("works:unableToReadTheWork")}<button onClick={() => works.refetch()}>{uiText("common:retry")}</button>
        </p>
      )}
      <Modal
        open={open}
        onClose={() => !create.isPending && setOpen(false)}
        title={uiText("works:createANewProject")}
        width={480}
      >
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <p className="text-sm text-muted-foreground">{uiText("works:theSameWorkCanBeAssociatedWithMultipleDialogues")}</p>
          <label className="block space-y-2">{uiText("works:titleOfTheWork")}<input
              autoFocus
              required
              maxLength={120}
              className="w-full rounded-lg border bg-background p-3"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="block space-y-2">{uiText("works:creativeStartingPoint")}<SelectField
              label={uiText("works:creativeStartingPoint")}
              className="w-full"
              value={script}
              onChange={setScript}
              disabled={create.isPending || scripts.isPending || works.isPending || works.isError}
              options={[
                { value: "", label: uiText("works:startingFromScratch") },
                ...(scripts.data || [])
                  .filter((s) => !works.data?.some((w) => w.script_id === s.id))
                  .map((s) => ({
                    value: s.id,
                    label: uiText("works:useTheExistingScriptTitle", { title: s.title }),
                  })),
              ]}
            />
          </label>
          {scripts.isError && (
            <p role="alert">{uiText("works:scriptReadingFailed")}{" "}
              <button type="button" onClick={() => scripts.refetch()}>{uiText("common:retry")}</button>
            </p>
          )}
          {create.error && <p role="alert">{create.error.message}</p>}
          <Button type="submit" disabled={!title.trim() || create.isPending}>
            {create.isPending ? uiText("works:creatingWorkpicker") : uiText("works:creatingWorks")}
          </Button>
        </form>
      </Modal>
    </div>
  );
}
