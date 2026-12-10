import { useI18n } from "@/lib/i18n";

import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { Button } from "./ui/button";

type Destination = {
  target_type: "shot" | "asset";
  target_id: string;
  name: string;
  path: string;
  current_generation_id: string | null;
};
type Usage = { state: string; uses: Destination[] };
export function AdoptMaterial({
  projectId,
  generationId,
  kind,
}: {
  projectId: string;
  generationId: string;
  kind: string;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`,
    qc = useQueryClient();
  const [open, setOpen] = useState(false),
    [target, setTarget] = useState(""),
    [search, setSearch] = useState("");
  const usage = useQuery({
    queryKey: ["generation-usage", projectId, generationId],
    queryFn: () => api.get<Usage>(`${base}/generations/${generationId}/usage`),
  });
  const targets = useQuery({
    queryKey: ["adoption-targets", projectId],
    queryFn: () => api.get<Destination[]>(`${base}/adoption-targets`),
    enabled: open,
  });
  const options =
    targets.data?.filter((t) => kind === "image" || t.target_type === "shot") ||
    [];
  const chosen = options.find(
    (t) => `${t.target_type}:${t.target_id}` === target,
  );
  const adopt = useMutation({
    mutationFn: () =>
      api.post(`${base}/generations/${generationId}/adopt`, {
        target_type: chosen!.target_type,
        target_id: chosen!.target_id,
        expected_generation_id: chosen!.current_generation_id,
      }),
    onSuccess: async () => {
      await Promise.all(
        [
          "generation-usage",
          "adoption-targets",
          "generations",
          "shots",
          "assets",
          "materials",
          "timeline",
        ].map((key) => qc.invalidateQueries({ queryKey: [key, projectId] })),
      );
      await qc.invalidateQueries({ queryKey: ["gens"] });
      setOpen(false);
      setTarget("");
    },
  });
  return (
    <section
      className="my-4 space-y-3 rounded-xl border p-4"
      aria-label={uiText("library:materialsAreLocatedAt")}
    >
      {usage.isPending ? (
        <p role="status">{uiText("library:readingTheInterfaceUsingThePosition")}</p>
      ) : usage.isError ? (
        <p role="alert">
          {usage.error.message}{" "}
          <button onClick={() => usage.refetch()}>{uiText("common:retry")}</button>
        </p>
      ) : (
        <>
          <p className="text-sm font-medium">
            {usage.data?.uses.length ? uiText("library:currentlyInUse") : uiText("library:candidateMaterialsNotYetUsed")}
          </p>
          {usage.data?.uses.map((t) => (
            <p
              className="text-sm text-muted-foreground"
              key={t.target_type + t.target_id}
            >
              {t.path} /{" "}
              <Link
                className="text-primary"
                to={
                  t.target_type === "asset"
                    ? `${base}/assets/${t.target_id}`
                    : `${base}/shots?shot=${t.target_id}`
                }
              >
                {t.name} ↗
              </Link>
            </p>
          ))}
        </>
      )}
      {!open ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setOpen(true);
            adopt.reset();
          }}
        >{uiText("library:adoptToShotOrCharacter")}</Button>
      ) : (
        <div className="space-y-3">
          <SearchField
            className="w-full"
            label={uiText("library:findUsingLocation")}
            placeholder={uiText("library:searchForWorksShotsOrCharacters")}
            value={search}
            onValueChange={(value) => setSearch(value)}
          />
          <StudioSelect
            aria-label={uiText("library:adoptALocation")}
            className="w-full rounded-lg border bg-background p-2 text-sm"
            value={target}
            onValueChange={(selectedValue) => {
              setTarget(selectedValue);
              adopt.reset();
            }}
          >
            <option value="">{uiText("library:selectASpecificLocation")}</option>
            {options
              .filter((t) =>
                `${t.path} ${t.name}`
                  .toLowerCase()
                  .includes(search.toLowerCase()),
              )
              .map((t) => (
                <option
                  key={t.target_type + t.target_id}
                  value={`${t.target_type}:${t.target_id}`}
                >
                  {t.path} / {t.name}
                  {t.current_generation_id ? uiText("library:existingVersionUsed") : ""}
                </option>
              ))}
          </StudioSelect>
          {targets.isPending && <p role="status">{uiText("library:readingPosition")}</p>}
          {targets.isError && (
            <p role="alert">
              {targets.error.message}{" "}
              <button onClick={() => targets.refetch()}>{uiText("common:retry")}</button>
            </p>
          )}
          {targets.isSuccess && !options.length && (
            <p className="text-sm text-muted-foreground">{uiText("library:addAShotToTheWorkOrCreateA")}</p>
          )}
          {chosen && (
            <p className="text-xs leading-6 text-muted-foreground">
              {chosen.current_generation_id
                ? uiText("library:thisPositionWillBeReplacedWithTheCurrentAdopted")
                : uiText("library:useThisCandidateAsTheSelectedVersionForThis")}{" "}{uiText("library:existingEditsRetainTheOriginalFootage")}</p>
          )}
          {adopt.error && (
            <p role="alert" className="text-sm">
              {adopt.error.message}{" "}
              <button
                onClick={() => {
                  setTarget("");
                  adopt.reset();
                  void targets.refetch();
                }}
              >{uiText("library:refreshPosition")}</button>
            </p>
          )}
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={!chosen || adopt.isPending}
              onClick={() => adopt.mutate()}
            >
              {adopt.isPending ? uiText("library:adopting") : uiText("library:confirmToUse")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={adopt.isPending}
              onClick={() => setOpen(false)}
            >{uiText("common.cancel")}</Button>
          </div>
        </div>
      )}
      {adopt.isSuccess && (
        <p role="status" className="text-sm text-primary">{uiText("library:acceptedTheOriginalMaterialAndOtherCandidatesAreStill")}</p>
      )}
    </section>
  );
}
