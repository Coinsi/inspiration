import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Check, History, Plus, Search, Users, X } from "lucide-react";
import { api, blobUrl, type Asset } from "@/lib/api";
import { mediaTime } from "@/lib/library";
import {
  LibraryVersionPicker,
  useLibraryVersion,
} from "@/components/LibraryVersionPicker";
import { Button, buttonVariants } from "@/components/ui/button";
import { MediaSegmentPlayer } from "@/components/MediaSegmentPlayer";
import { MediaImage } from "@/components/MediaImage";
import { useConfirm } from "@/components/ui/confirm";
type Identity = {
  id: string;
  name: string;
  aliases: string[];
  description: string;
  asset_id: string | null;
  revision: number;
};
type Evidence = {
  id: string;
  identity_id: string | null;
  version_id: string;
  start_ms: number;
  end_ms: number;
  kind: "visual" | "speech";
  status: "proposed" | "confirmed" | "rejected";
  observation: string;
  note: string;
  revision: number;
  name: string;
  ordinal: number;
  proxy_hash: string;
  poster_hash: string;
};
type Draft = Pick<
  Evidence,
  "identity_id" | "kind" | "status" | "observation" | "note"
>;
type Candidate = {
  id: string;
  version_id: string;
  name: string;
  start_ms: number;
  end_ms: number;
  thumbnail_hash: string;
  score: number;
};
const field =
  "w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary";
const stateName = {
  get proposed() { return uiText("tasks:needsVerification"); },
  get confirmed() { return uiText("tasks:confirmed"); },
  get rejected() { return uiText("tasks:negated"); },
};
const blank: Draft = {
  identity_id: null,
  kind: "visual",
  status: "proposed",
  observation: "",
  note: "",
};
export default function EvidencePage() {
  useI18n();
  const { projectId } = useParams();
  return <Workspace key={projectId} projectId={projectId!} />;
}
function Workspace({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const root = `/projects/${projectId}`,
    base = root + "/identity-evidence",
    qc = useQueryClient(),
    confirm = useConfirm(),
    [params] = useSearchParams();
  const [identityFilter, setIdentityFilter] = useState(""),
    [second, setSecond] = useState(""),
    [status, setStatus] = useState("confirmed"),
    [kind, setKind] = useState(""),
    [offset, setOffset] = useState(0),
    [identityOffset, setIdentityOffset] = useState(0),
    [identityQuery, setIdentityQuery] = useState("");
  const [identityDraft, setIdentityDraft] = useState<Partial<Identity> | null>(
      null,
    ),
    [editing, setEditing] = useState<Evidence | null>(null),
    [draft, setDraft] = useState<Draft>(blank),
    [form, setForm] = useState(!!params.get("version")),
    [version, setVersion] = useState(params.get("version") ?? ""),
    [start, setStart] = useState(
      String(Number(params.get("start") ?? 0) / 1000),
    ),
    [end, setEnd] = useState(String(Number(params.get("end") ?? 1000) / 1000));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [selected, setSelected] = useState<Evidence | null>(null),
    [historyOpen, setHistoryOpen] = useState(false),
    [historyOffset, setHistoryOffset] = useState(0),
    [search, setSearch] = useState(""),
    [candidates, setCandidates] = useState<Candidate[]>([]),
    [searched, setSearched] = useState(false);
  const identities = useQuery({
    queryKey: [
      "identities",
      projectId,
      identityQuery,
      identityOffset,
      params.get("asset"),
    ],
    queryFn: () =>
      api.get<Identity[]>(
        `${base}/identities?q=${encodeURIComponent(identityQuery)}&offset=${identityOffset}${params.get("asset") ? `&asset_id=${params.get("asset")}` : ""}`,
      ),
  });
  const selectedVersion = useLibraryVersion(projectId, version);
  const assets = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () => api.get<Asset[]>(root + "/assets"),
  });
  const query = new URLSearchParams({ offset: String(offset) });
  if (params.get("asset")) query.set("asset_id", params.get("asset")!);
  if (params.get("version")) query.set("version_id", params.get("version")!);
  if (identityFilter === "unknown") query.set("unknown", "true");
  else if (identityFilter) query.set("identity_id", identityFilter);
  if (status) query.set("status", status);
  if (kind) query.set("kind", kind);
  if (second) query.set("with_identity", second);
  const evidence = useQuery({
    queryKey: ["identity-evidence", projectId, query.toString()],
    queryFn: () =>
      api.get<{ total: number; items: Evidence[]; relation: string | null }>(
        `${base}?${query}`,
      ),
  });
  const history = useQuery({
    queryKey: ["evidence-history", selected?.id, historyOffset],
    queryFn: () =>
      api.get<{ revision: number; document: Evidence; created_at: string }[]>(
        `${base}/${selected!.id}/history?offset=${historyOffset}`,
      ),
    enabled: !!selected && historyOpen,
  });
  const v = selectedVersion.isError ? undefined : selectedVersion.data,
    startMs = Math.round(Number(start) * 1000),
    endMs = Math.round(Number(end) * 1000),
    valid =
      Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      startMs >= 0 &&
      endMs - startMs >= 100 &&
      endMs <= (v?.duration_ms ?? 0);
  const identityName = (id: string | null) =>
    id
      ? (identities.data?.find((i) => i.id === id)?.name ??
        uiText("tasks:characterRolesSearchableByName"))
      : uiText("tasks:unknownIdentity");
  async function perform(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
      await qc.invalidateQueries({
        queryKey: ["identity-evidence", projectId],
      });
      await qc.invalidateQueries({ queryKey: ["evidence-history"] });
      await qc.invalidateQueries({ queryKey: ["library-impact", projectId] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function setFilter(fn: () => void) {
    fn();
    setOffset(0);
    setSelected(null);
    setHistoryOpen(false);
  }
  function edit(e: Evidence) {
    setEditing(e);
    setDraft({
      identity_id: e.identity_id,
      kind: e.kind,
      status: e.status,
      observation: e.observation,
      note: e.note,
    });
    setVersion(e.version_id);
    setStart(String(e.start_ms / 1000));
    setEnd(String(e.end_ms / 1000));
    setForm(true);
  }
  async function decision(e: Evidence, next: Evidence["status"]) {
    const result = await api.put<Evidence>(`${base}/${e.id}`, {
      revision: e.revision,
      identity_id: e.identity_id,
      kind: e.kind,
      status: next,
      observation: e.observation,
      note: e.note,
    });
    if (selected?.id === e.id) setSelected({ ...e, ...result });
    setMessage(
      next === "confirmed"
        ? uiText("tasks:confirmedThisJudgmentNowEnteringTheRoleEvidenceRetrieval")
        : uiText("tasks:theJudgmentHasBeenNegatedAndTheOldRecords"),
    );
  }
  return (
    <div className="studio-page space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Users className="h-6 w-6" />{uiText("nav.evidence")}</h1>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-muted-foreground">{uiText("tasks:establishCharacterCluesBasedOnObservationsInTheOriginal")}</p>
        </div>
        <Link
          className={buttonVariants({ variant: "outline" })}
          to={
            params.get("return")?.startsWith(root + "/")
              ? params.get("return")!
              : root + "/materials"
          }
        >{uiText("tasks:backToMaterials")}</Link>
      </header>
      {params.get("asset") && (
        <p className="text-sm text-muted-foreground">{uiText("tasks:onlyTheIdentitiesAndFragmentsAssociatedWithThisRole")}</p>
      )}
      {params.get("version") && (
        <p className="text-sm text-muted-foreground">{uiText("tasks:currentlyViewingTheCharacterAnnotationsInTheSelectedMaterialVersion")}</p>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          {error}
        </div>
      )}
      {message && (
        <p role="status" className="text-sm text-primary">
          {message}
        </p>
      )}
      <div className="grid gap-5 xl:grid-cols-[240px_minmax(0,1fr)]">
        <aside className="space-y-4 rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">{uiText("tasks:characterIdentity")}</h2>
            <Button
              variant="ghost"
              aria-label={uiText("tasks:createNewCharacterRoles")}
              disabled={busy}
              onClick={() =>
                setIdentityDraft({
                  name: "",
                  aliases: [],
                  description: "",
                  asset_id: params.get("asset"),
                })
              }
            >
              <Plus className="h-4 w-4" />
            </Button>
          </div>
          <SearchField
            className="min-w-0 flex-1"
            label={uiText("tasks:searchForCharacterIdentities")}
            value={identityQuery}
            placeholder={uiText("tasks:searchByNameForCharacters")}
            onValueChange={(value) => {
              setIdentityQuery(value);
              setIdentityOffset(0);
            }}
          />
          <button
            className={`w-full rounded-lg px-3 py-2 text-left text-sm ${identityFilter === "" ? "bg-primary/15 text-primary" : "hover:bg-muted"}`}
            onClick={() =>
              setFilter(() => {
                setIdentityFilter("");
                setSecond("");
              })
            }
          >{uiText("tasks:allIdentities")}</button>
          <button
            className={`w-full rounded-lg px-3 py-2 text-left text-sm ${identityFilter === "unknown" ? "bg-primary/15 text-primary" : "hover:bg-muted"}`}
            onClick={() =>
              setFilter(() => {
                setIdentityFilter("unknown");
                setSecond("");
              })
            }
          >{uiText("tasks:unknownIdentityToBeIdentified")}</button>
          {identities.isError ? (
            <Button onClick={() => void identities.refetch()}>{uiText("tasks:repressTheIdentity")}</Button>
          ) : (
            identities.data?.map((i) => (
              <div
                key={i.id}
                className={`rounded-lg border p-2 ${identityFilter === i.id ? "border-primary bg-primary/10" : "border-transparent"}`}
              >
                <button
                  className="w-full text-left"
                  onClick={() =>
                    setFilter(() => {
                      setIdentityFilter(i.id);
                      setSecond("");
                    })
                  }
                >
                  <strong className="block text-sm">{i.name}</strong>
                  <span className="text-xs text-muted-foreground">
                    {i.aliases.join(" / ") || uiText("tasks:noAliasesYet")}
                  </span>
                </button>
                <button
                  className="mt-1 text-xs text-muted-foreground underline"
                  disabled={busy}
                  onClick={() => setIdentityDraft(i)}
                >{uiText("tasks:editingProfileInformation")}</button>
              </div>
            ))
          )}
          <div className="flex gap-2">
            {identityOffset > 0 && (
              <Button
                variant="ghost"
                onClick={() => setIdentityOffset(identityOffset - 100)}
              >{uiText("common:previous")}</Button>
            )}
            {identities.data?.length === 100 && (
              <Button
                variant="ghost"
                onClick={() => setIdentityOffset(identityOffset + 100)}
              >{uiText("common:next")}</Button>
            )}
          </div>
        </aside>
        <section className="min-w-0 space-y-5">
          {identityDraft && (
            <section className="space-y-3 rounded-xl border border-primary/30 bg-card p-4">
              <h2 className="font-medium">
                {identityDraft.id ? uiText("tasks:editingCharacterRoles") : uiText("tasks:creatingCharacterIdentities")}
              </h2>
              {!identityDraft.id && <p className="text-xs text-muted-foreground">{uiText("tasks:identityRepresentsTheSameCharacterInTheStoryChanges")}</p>}
              <fieldset disabled={busy} className="grid gap-3 md:grid-cols-2">
                <label className="space-y-1 text-xs">{uiText("tasks:characterNames")}<input
                    aria-label={uiText("tasks:characterNames")}
                    className={field}
                    value={identityDraft.name ?? ""}
                    maxLength={120}
                    onChange={(e) =>
                      setIdentityDraft({
                        ...identityDraft,
                        name: e.target.value,
                      })
                    }
                  />
                </label>
                <label className="space-y-1 text-xs">{uiText("tasks:alternativeNamesSeparatedByCommas")}<input
                    aria-label={uiText("tasks:characterAliases")}
                    className={field}
                    value={(identityDraft.aliases ?? []).join(",")}
                    onChange={(e) =>
                      setIdentityDraft({
                        ...identityDraft,
                        aliases: e.target.value.split(/[,，]/).slice(0, 20),
                      })
                    }
                  />
                </label>
                <label className="space-y-1 text-xs md:col-span-2">{uiText("tasks:identityDescription")}<textarea
                    aria-label={uiText("tasks:identityDescription")}
                    className={field}
                    value={identityDraft.description ?? ""}
                    maxLength={4000}
                    onChange={(e) =>
                      setIdentityDraft({
                        ...identityDraft,
                        description: e.target.value,
                      })
                    }
                  />
                </label>
                <label className="space-y-1 text-xs">{uiText("tasks:associateCreationRoleAssets")}<StudioSelect
                    aria-label={uiText("tasks:relatedCharacterAssets")}
                    className={field}
                    value={identityDraft.asset_id ?? ""}
                    onValueChange={(selectedValue) =>
                      setIdentityDraft({
                        ...identityDraft,
                        asset_id: selectedValue || null,
                      })
                    }
                  >
                    <option value="">{uiText("tasks:doNotAssociateForNow")}</option>
                    {assets.data
                      ?.filter((a) => a.type === "character")
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                  </StudioSelect>
                </label>
              </fieldset>
              <div className="flex gap-2">
                <Button
                  disabled={busy || !identityDraft.name?.trim()}
                  onClick={() =>
                    void perform(async () => {
                      const { id, revision, ...body } = identityDraft;
                      body.aliases = body.aliases
                        ?.map((s) => s.trim())
                        .filter(Boolean);
                      const result = id
                        ? await api.put<Identity>(`${base}/identities/${id}`, {
                            ...body,
                            revision,
                          })
                        : await api.post<Identity>(`${base}/identities`, body);
                      setIdentityDraft(null);
                      await qc.invalidateQueries({
                        queryKey: ["identities", projectId],
                      });
                      setIdentityFilter(result.id);
                      setOffset(0);
                      setMessage(uiText("tasks:roleIdentitySaved"));
                    })
                  }
                >{uiText("tasks:saveIdentity")}</Button>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setIdentityDraft(null)}
                >{uiText("common.cancel")}</Button>
              </div>
            </section>
          )}
          <section className="rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-medium">{uiText("tasks:similarVisualClues")}</h2>
              </div>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setEditing(null);
                  setDraft({
                    ...blank,
                    identity_id:
                      identityFilter && identityFilter !== "unknown"
                        ? identityFilter
                        : null,
                  });
                  setForm(true);
                }}
              >
                <Plus className="mr-1 h-4 w-4" />{uiText("tasks:recordAnObservation")}</Button>
            </div>
            <div className="mt-3 flex gap-2">
              <SearchField
                className="min-w-0 flex-1"
                label={uiText("tasks:appearanceClueSearch")}
                placeholder={uiText("tasks:thePersonInBlueJacketStandsAtTheStation")}
                value={search}
                maxLength={1000}
                disabled={busy}
                onValueChange={(value) => setSearch(value)}
              />
              <Button
                disabled={busy || !search.trim()}
                onClick={() =>
                  void perform(async () => {
                    const result = await api.post<{ items: Candidate[] }>(
                      base + "/suggestions",
                      { query: search },
                    );
                    setCandidates(result.items);
                    setSearched(true);
                  })
                }
              >
                <Search className="mr-1 h-4 w-4" />{uiText("tasks:findTheClues")}</Button>
            </div>
            {searched && <p className="mt-2 text-xs text-muted-foreground">
              {uiText("tasks:foundLengthSimilarCandidatesDisplayingUpTo8Not", { length: candidates.length })}
              {!!candidates.length && <> · {uiText("tasks:describeTheVisibleAppearanceOrSceneAndIdentifyThe")}</>}
            </p>}
            {!!candidates.length && (
              <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {candidates.map((c) => (
                  <button
                    key={c.id}
                    disabled={busy}
                    className="overflow-hidden rounded-lg border border-border text-left"
                    onClick={() => {
                      setEditing(null);
                      setDraft({
                        ...blank,
                        identity_id:
                          identityFilter && identityFilter !== "unknown"
                            ? identityFilter
                            : null,
                        note: uiText("tasks:similarSearchCluesSearchIdentityNotConfirmed", { search }),
                      });
                      setVersion(c.version_id);
                      setStart(String(c.start_ms / 1000));
                      setEnd(String(c.end_ms / 1000));
                      setForm(true);
                    }}
                  >
                    {c.thumbnail_hash && (
                      <MediaImage
                        src={blobUrl(projectId, c.thumbnail_hash, "thumbnail")}
                        alt={c.name}
                        className="aspect-video w-full object-cover"
                      />
                    )}
                    <div className="space-y-1 p-2 text-xs">
                      <strong>{c.name}</strong>
                      <p>
                        {mediaTime(c.start_ms)} — {mediaTime(c.end_ms)}
                      </p>
                      <p className="text-primary">{uiText("tasks:openForReview")}</p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
          {form && (
            <section className="space-y-4 rounded-xl border border-primary/40 bg-card p-4">
              <div className="flex items-center justify-between">
                <h2 className="font-medium">
                  {editing ? uiText("tasks:correctingEvidenceJudgment") : uiText("tasks:checkAndRecordObservations")}
                </h2>
                <Button
                  variant="ghost"
                  aria-label={uiText("tasks:closeEvidenceEditing")}
                  disabled={busy}
                  onClick={() => {
                    setForm(false);
                    setEditing(null);
                  }}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="space-y-3">
                  <div className="space-y-1 text-xs">
                    <p>{uiText("tasks:originalVersion")}</p>
                    <LibraryVersionPicker
                      projectId={projectId}
                      value={version}
                      label={uiText("tasks:evidenceVideoVersion")}
                      disabled={busy || !!editing}
                      onChange={setVersion}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 text-xs">{uiText("tasks:startSeconds")}<Input unstyled
                        aria-label={uiText("tasks:evidenceStartSeconds")}
                        className={field}
                        type="number"
                        min={0}
                        step={0.1}
                        disabled={busy || !!editing}
                        value={start}
                        onChange={(e) => setStart(e.target.value)}
                      />
                    </label>
                    <label className="space-y-1 text-xs">{uiText("tasks:endingSeconds")}<Input unstyled
                        aria-label={uiText("tasks:evidenceEndingSeconds")}
                        className={field}
                        type="number"
                        min={0.1}
                        step={0.1}
                        disabled={busy || !!editing}
                        value={end}
                        onChange={(e) => setEnd(e.target.value)}
                      />
                    </label>
                  </div>
                  {v?.proxy_hash && valid && (
                    <MediaSegmentPlayer
                      key={`${v.id}:${startMs}:${endMs}`}
                      src={blobUrl(projectId, v.proxy_hash)}
                      start={startMs}
                      end={endMs}
                      label={uiText("tasks:verifyEvidenceFootage")}
                    />
                  )}
                  <p className="text-xs leading-6 text-muted-foreground">
                    {editing
                      ? uiText("tasks:theVideoVersionAndOriginalFootageRemainUnchangedIf")
                      : uiText("tasks:pleaseShortenTheTimePeriodToAMoreManageable")}
                  </p>
                </div>
                <fieldset disabled={busy} className="space-y-3">
                  <label className="block space-y-1 text-xs">{uiText("tasks:associatedIdentities")}<StudioSelect
                      aria-label={uiText("tasks:evidenceAssociatedIdentities")}
                      className={field}
                      value={draft.identity_id ?? ""}
                      onValueChange={(selectedValue) =>
                        setDraft({
                          ...draft,
                          identity_id: selectedValue || null,
                        })
                      }
                    >
                      <option value="">{uiText("tasks:unknownIdentity")}</option>
                      {identities.data?.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.name}
                        </option>
                      ))}
                    </StudioSelect>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1 text-xs">{uiText("tasks:evidenceType")}<StudioSelect
                        aria-label={uiText("tasks:evidenceType")}
                        className={field}
                        value={draft.kind}
                        onValueChange={(selectedValue) =>
                          setDraft({
                            ...draft,
                            kind: selectedValue as Draft["kind"],
                          })
                        }
                      >
                        <option value="visual">{uiText("tasks:appearsOnTheScreen")}</option>
                        <option value="speech">{uiText("tasks:mentionedInTheLinesEvidence")}</option>
                      </StudioSelect>
                    </label>
                    <label className="space-y-1 text-xs">{uiText("tasks:verificationStatus")}<StudioSelect
                        aria-label={uiText("tasks:evidenceStatus")}
                        className={field}
                        value={draft.status}
                        onValueChange={(selectedValue) =>
                          setDraft({
                            ...draft,
                            status: selectedValue as Draft["status"],
                          })
                        }
                      >
                        <option value="proposed">{uiText("tasks:needsVerification")}</option>
                        <option value="confirmed">{uiText("tasks:confirmed")}</option>
                        <option value="rejected">{uiText("tasks:negated")}</option>
                      </StudioSelect>
                    </label>
                  </div>
                  <label className="block space-y-1 text-xs">{uiText("tasks:actualObservation")}<textarea
                      aria-label={uiText("tasks:actualObservation")}
                      className={`${field} min-h-24`}
                      placeholder={uiText("tasks:theClothingMovementsAndPositionsOfCharactersOrThe")}
                      value={draft.observation}
                      maxLength={4000}
                      onChange={(e) =>
                        setDraft({ ...draft, observation: e.target.value })
                      }
                    />
                  </label>
                  <label className="block space-y-1 text-xs">{uiText("tasks:judgmentBasisReasonForCorrection")}<textarea
                      aria-label={uiText("tasks:judgmentBasis")}
                      className={field}
                      value={draft.note}
                      maxLength={2000}
                      onChange={(e) =>
                        setDraft({ ...draft, note: e.target.value })
                      }
                    />
                  </label>
                  <Button
                    disabled={busy || !valid || !draft.observation.trim()}
                    onClick={() =>
                      void perform(async () => {
                        const result = editing
                          ? await api.put<Evidence>(`${base}/${editing.id}`, {
                              ...draft,
                              revision: editing.revision,
                            })
                          : await api.post<Evidence>(base, {
                              ...draft,
                              version_id: version,
                              start_ms: startMs,
                              end_ms: endMs,
                            });
                        if (editing && selected?.id === editing.id)
                          setSelected({ ...editing, ...result });
                        setForm(false);
                        setEditing(null);
                        setStatus(draft.status);
                        setOffset(0);
                        setMessage(
                          uiText("tasks:theObservationAndJudgmentHaveBeenSavedAndThe"),
                        );
                      })
                    }
                  >
                    {editing ? uiText("tasks:saveAndCorrect") : uiText("tasks:saveObservation")}
                  </Button>
                </fieldset>
              </div>
            </section>
          )}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="mr-auto font-medium">{uiText("tasks:evidenceRecord")}{" "}
                <span className="text-muted-foreground">
                  {evidence.data?.total ?? "—"}
                </span>
              </h2>
              <StudioSelect
                aria-label={uiText("tasks:filterEvidenceStatus")}
                className={`${field} max-w-36`}
                value={status}
                onValueChange={(selectedValue) =>
                  setFilter(() => setStatus(selectedValue))
                }
              >
                <option value="">{uiText("tasks:allStates")}</option>
                <option value="confirmed">{uiText("tasks:confirmed")}</option>
                <option value="proposed">{uiText("tasks:needsVerification")}</option>
                <option value="rejected">{uiText("tasks:negated")}</option>
              </StudioSelect>
              <StudioSelect
                aria-label={uiText("tasks:filterEvidenceType")}
                className={`${field} max-w-36`}
                value={kind}
                onValueChange={(selectedValue) =>
                  setFilter(() => setKind(selectedValue))
                }
              >
                <option value="">{uiText("tasks:allEvidence")}</option>
                <option value="visual">{uiText("tasks:screenAppears")}</option>
                <option value="speech">{uiText("tasks:mentionedInTheLines")}</option>
              </StudioSelect>
              {identityFilter && identityFilter !== "unknown" && (
                <StudioSelect
                  aria-label={uiText("tasks:overlappingIdentities")}
                  className={`${field} max-w-52`}
                  value={second}
                  onValueChange={(selectedValue) =>
                    setFilter(() => {
                      setSecond(selectedValue);
                      setStatus("confirmed");
                      setKind("visual");
                    })
                  }
                >
                  <option value="">{uiText("tasks:viewIndividualIdentities")}</option>
                  {identities.data
                    ?.filter((i) => i.id !== identityFilter)
                    .map((i) => (
                      <option key={i.id} value={i.id}>{uiText("tasks:overlappingWithName", { name: i.name })}</option>
                    ))}
                </StudioSelect>
              )}
            </div>
            {second && (
              <p className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-6">{uiText("tasks:itOnlyMatchesTheTimeIntersectionOfConfirmedVisual")}</p>
            )}
            {evidence.isLoading ? (
              <p className="text-sm text-muted-foreground">{uiText("tasks:readingEvidence")}</p>
            ) : evidence.isError ? (
              <Button onClick={() => void evidence.refetch()}>{uiText("tasks:evidenceRetrievalFailedTryAgain")}</Button>
            ) : !evidence.data?.items.length ? (
              <div className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">{uiText("tasks:noEvidenceFoundForTheCurrentFilterRecordThe")}</div>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {evidence.data.items.map((e) => (
                  <article
                    key={e.id}
                    className={`overflow-hidden rounded-xl border bg-card ${selected?.id === e.id ? "border-primary" : "border-border"}`}
                  >
                    <button
                      className="flex w-full gap-3 p-3 text-left"
                      onClick={() => {
                        setSelected(e);
                        setHistoryOpen(false);
                        setHistoryOffset(0);
                      }}
                    >
                      {e.poster_hash && (
                        <MediaImage
                          src={blobUrl(projectId, e.poster_hash, "thumbnail")}
                          alt={e.name}
                          className="h-20 w-28 shrink-0 rounded-lg object-cover"
                        />
                      )}
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap gap-2 text-xs">
                          <strong>{identityName(e.identity_id)}</strong>
                          <span
                            className={
                              e.status === "confirmed"
                                ? "text-primary"
                                : "text-muted-foreground"
                            }
                          >
                            {stateName[e.status]}
                          </span>
                          <span>
                            {e.kind === "visual" ? uiText("tasks:screenAppears") : uiText("tasks:mentionedInTheLines")}
                          </span>
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {e.name} · v{e.ordinal} · {mediaTime(e.start_ms)}—
                          {mediaTime(e.end_ms)}
                        </p>
                        <p className="line-clamp-2 text-sm">{e.observation}</p>
                      </div>
                    </button>
                    <div className="flex flex-wrap gap-2 border-t border-border px-3 py-2">
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => edit(e)}
                      >{uiText("tasks:correctAssessment")}</Button>
                      {e.status !== "confirmed" && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              if (
                                await confirm({
                                  title: uiText("tasks:confirmThisEvidence"),
                                  message:
                                    uiText("tasks:pleaseEnsureThatYouHaveCheckedTheIdentityEvidence"),
                                })
                              )
                                await decision(e, "confirmed");
                            })
                          }
                        >
                          <Check className="mr-1 h-3 w-3" />{uiText("common:confirm")}</Button>
                      )}
                      {e.status !== "rejected" && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              if (
                                await confirm({
                                  title: uiText("tasks:disagreeWithThisJudgment"),
                                  message:
                                    uiText("tasks:thisItemWillExitTheConfirmedRetrievalProcessAnd"),
                                })
                              )
                                await decision(e, "rejected");
                            })
                          }
                        >{uiText("tasks:denial")}</Button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
            {evidence.data && evidence.data.total > 50 && (
              <div className="flex items-center gap-3">
                <Button
                  variant="outline"
                  disabled={!offset}
                  onClick={() => setOffset(offset - 50)}
                >{uiText("common:previous")}</Button>
                <span className="text-xs">
                  {offset + 1}—{Math.min(offset + 50, evidence.data.total)} /{" "}
                  {evidence.data.total}
                </span>
                <Button
                  variant="outline"
                  disabled={offset + 50 >= evidence.data.total}
                  onClick={() => setOffset(offset + 50)}
                >{uiText("common:next")}</Button>
              </div>
            )}
          </section>
          {selected && (
            <section className="space-y-3 rounded-xl border border-primary/30 bg-card p-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-medium">
                  {identityName(selected.identity_id)}{uiText("tasks:originalFootageEvidence")}</h2>
                <Button
                  variant="outline"
                  onClick={() => setHistoryOpen(!historyOpen)}
                >
                  <History className="mr-1 h-4 w-4" />{uiText("tasks:correctedHistory")}</Button>
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                {selected.proxy_hash && (
                  <MediaSegmentPlayer
                    key={selected.id}
                    src={blobUrl(projectId, selected.proxy_hash)}
                    start={selected.start_ms}
                    end={selected.end_ms}
                    label={uiText("tasks:viewOriginalEvidence")}
                  />
                )}
                <div className="space-y-3 text-sm">
                  <p>{selected.observation}</p>
                  <p className="text-muted-foreground">
                    {selected.note || uiText("tasks:unfilledJudgmentBasis")}
                  </p>
                  <p className="text-xs">
                    {stateName[selected.status]}{uiText("tasks:revisedByRevision", { revision: selected.revision })}{selected.kind === "visual" ? uiText("tasks:screenAppears") : uiText("tasks:mentionedInTheLines")}
                  </p>
                </div>
              </div>
              {historyOpen && (
                <div className="space-y-2 border-t border-border pt-3">
                  <p className="text-xs text-muted-foreground">{uiText("tasks:latestIdentityApplies")}</p>
                  {history.isError ? (
                    <Button onClick={() => void history.refetch()}>{uiText("tasks:retryHistoryEvidence")}</Button>
                  ) : (
                    history.data?.map((h) => (
                      <div
                        key={h.revision}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 p-3 text-xs"
                      >
                        <div>
                          <strong>{uiText("tasks:revisedByRevisionEvidence", { revision: h.revision })}{identityName(h.document.identity_id)} ·{" "}
                            {stateName[h.document.status]}
                          </strong>
                          <p className="mt-1">{h.document.observation}</p>
                          <p className="mt-1 text-muted-foreground">
                            {h.document.note}
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          disabled={busy || h.revision === selected.revision}
                          onClick={() =>
                            void perform(async () => {
                              if (
                                !(await confirm({
                                  title: uiText("tasks:restoreTheRevisionRevision", { revision: h.revision }),
                                  message:
                                    uiText("tasks:useThisVersionSIdentityAndAssessmentTheCurrent"),
                                }))
                              )
                                return;
                              const result = await api.post<Evidence>(
                                `${base}/${selected.id}/history/${h.revision}/restore`,
                                { revision: selected.revision },
                              );
                              setSelected({ ...selected, ...result });
                              setMessage(uiText("tasks:historicalJudgmentHasBeenRestoredToTheNewlyRevised"));
                            })
                          }
                        >{uiText("nar.restore")}</Button>
                      </div>
                    ))
                  )}
                  <div className="flex gap-2">
                    {historyOffset > 0 && (
                      <Button
                        variant="ghost"
                        onClick={() => setHistoryOffset(historyOffset - 50)}
                      >{uiText("tasks:newerRevisions")}</Button>
                    )}
                    {history.data?.length === 50 && (
                      <Button
                        variant="ghost"
                        onClick={() => setHistoryOffset(historyOffset + 50)}
                      >{uiText("tasks:earlierRevisions")}</Button>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
        </section>
      </div>
    </div>
  );
}
