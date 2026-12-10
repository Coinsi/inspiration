
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useAssetPermissions } from "@/components/AssetActions";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type AffectedShot = {
  shot_id: string;
  title: string;
  revision: string;
  changes: {
    scene_title: string;
    scene_level: boolean;
    before: string | null;
    after: string | null;
  }[];
};

type Proposal = {
  revision: string;
  shot_revision: string;
  still_prompt: string;
  motion_prompt: string;
};

function RevisePrompts({
  path,
  shot,
  done,
}: {
  path: string;
  shot: AffectedShot;
  done: () => void;
}) {
  const { t: uiText } = useI18n();
  const toast = useToast();
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const url = path + "/" + shot.shot_id;
  const preview = useMutation({
    mutationFn: () =>
      api.post<Proposal>(url + "/preview", { revision: shot.revision }),
    onSuccess: setProposal,
    onError: (e) => toast.push(e.message, "error"),
  });
  const adopt = useMutation({
    mutationFn: () => api.post(url + "/adopt", proposal),
    onSuccess: done,
    onError: (e) => {
      toast.push(e.message, "error");
      setProposal(null);
      done();
    },
  });
  if (!proposal)
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={preview.isPending}
        onClick={() => preview.mutate()}
      >
        {preview.isPending
          ? uiText("writing:drafting")
          : uiText("writing:draftWithTextModel")}
      </Button>
    );
  return (
    <div className="w-full space-y-2">
      {(["still_prompt", "motion_prompt"] as const).map((field, i) => (
        <label key={field} className="block text-sm">
          {i
            ? uiText("writing:motionPrompt")
            : uiText("writing:stillPrompt")}
          <textarea
            rows={3}
            maxLength={12000}
            className="mt-1 w-full rounded-md border bg-background p-2"
            value={proposal[field]}
            onChange={(e) =>
              setProposal({ ...proposal, [field]: e.target.value })
            }
          />
        </label>
      ))}
      <p className="text-xs text-muted-foreground">
        {uiText("writing:adoptingUpdatesTheseTwoPromptsAManualFinalPromptStill")}
      </p>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={
            adopt.isPending ||
            !proposal.still_prompt.trim() ||
            !proposal.motion_prompt.trim()
          }
          onClick={() => adopt.mutate()}
        >
          {uiText("writing:adoptAndMarkReviewed")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={adopt.isPending}
          onClick={() => setProposal(null)}
        >
          {uiText("common.cancel")}
        </Button>
      </div>
    </div>
  );
}

export function ScriptSourceReview({
  projectId,
  scriptId,
}: {
  projectId: string;
  scriptId: string;
}) {
  const [open, setOpen] = useState(false);
  const { canEdit } = useAssetPermissions(projectId);
  const { t: uiText } = useI18n();

  const cache = useQueryClient();
  const toast = useToast();
  const key = ["script-source-review", projectId, scriptId];
  const path = `/projects/${projectId}/scripts/${scriptId}/affected-shots`;
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.get<AffectedShot[]>(path),
  });
  const confirm = useMutation({
    mutationFn: (shot: AffectedShot) =>
      api.post(`${path}/${shot.shot_id}/confirm`, { revision: shot.revision }),
    onSuccess: () => cache.invalidateQueries({ queryKey: key }),
    onError: (error) => {
      toast.push(error.message, "error");
      void query.refetch();
    },
  });
  const rows = query.data || [];
  if (!rows.length && !open && !query.isError) return null;
  return (
    <>
      {query.isError ? (
        <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>
          {uiText("writing:retryShotCheck")}
        </Button>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          {uiText("writing:reviewLengthShots", { length: rows.length })}
        </Button>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={uiText("writing:shotsAffectedByScriptEdits")}
      >
        <div className="space-y-5">
          {!rows.length && (
            <p className="text-sm">
              {uiText("writing:allShotsReviewed")}
            </p>
          )}
          {rows.map((shot) => (
            <section
              key={shot.shot_id}
              className="space-y-3 border-b border-border pb-4"
            >
              <h3 className="font-semibold">{shot.title}</h3>
              {shot.changes.map((change, i) => (
                <div key={i} className="space-y-1 text-sm">
                  <p className="text-muted-foreground">
                    {change.scene_title}
                    {change.scene_level &&
                      (uiText("writing:onlyTheSourceForTheWholeSceneWasRecorded"))}
                  </p>
                  <p className="whitespace-pre-wrap">
                    <strong>{uiText("writing:before")}</strong>
                    {change.before || "—"}
                  </p>
                  <p className="whitespace-pre-wrap">
                    <strong>{uiText("writing:now")}</strong>
                    {change.after ||
                      (uiText("writing:removedFromScript"))}
                  </p>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-4">
                <Link
                  className="studio-link text-sm"
                  to={`/projects/${projectId}/shots?shot=${shot.shot_id}`}
                >
                  {uiText("writing:openShotAndMedia")}
                </Link>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={confirm.isPending}
                    onClick={() => confirm.mutate(shot)}
                  >
                    {uiText("writing:keepShotAndMarkReviewed")}
                  </Button>
                )}
                {canEdit && shot.changes.some((c) => c.after) && (
                  <RevisePrompts
                    key={shot.revision}
                    path={path}
                    shot={shot}
                    done={() => {
                      void cache.invalidateQueries({ queryKey: key });
                      for (const name of [
                        "shot",
                        "all-shots",
                        "scene-shots",
                        "compose-prompt",
                      ])
                        void cache.invalidateQueries({ queryKey: [name] });
                    }}
                  />
                )}
              </div>
            </section>
          ))}
        </div>
      </Modal>
    </>
  );
}
