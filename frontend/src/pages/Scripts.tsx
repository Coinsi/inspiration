import { message as uiText, formatLocale } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import {
  NarrativeCover,
  NarrativeCoverEditor,
} from "@/components/NarrativeCover";
import { ScriptNameDialog } from "@/components/ScriptNameDialog";
import { SearchField } from "@/components/ui/search-field";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Clapperboard,
  FileText,
  Plus,
  ScrollText,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { useI18n } from "@/lib/i18n";
import { api, type Script } from "@/lib/api";
import "./writing.css";

export default function Scripts() {
  useI18n();
  const { projectId } = useParams();
  return <ScriptLibrary key={projectId} />;
}
function ScriptLibrary() {
  const { projectId } = useParams();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const { t: tr, lang } = useI18n();
  const [query, setQuery] = useState("");
  const [nameDialog, setNameDialog] = useState<Script | "new" | null>(null);
  const [sort, setSort] = useState("newest");
  const scripts = useQuery({
    queryKey: ["scripts", projectId],
    queryFn: () => api.get<Script[]>(`${base}/scripts`),
  });
  const fmtTime = (iso: string) =>
    new Date(iso).toLocaleDateString(formatLocale());
  const del = useMutation({
    mutationFn: (id: string) => api.del(`${base}/scripts/${id}`),
    onSuccess: () => {
      toast.push(tr("nar.scriptDeleted"), "success");
      void qc.invalidateQueries({ queryKey: ["scripts", projectId] });
    },
    onError: (e) => toast.push(e.message, "error"),
  });
  const visible = (scripts.data ?? [])
    .filter((s) =>
      `${s.title} ${s.code}`
        .toLocaleLowerCase(formatLocale())
        .includes(query.trim().toLocaleLowerCase(formatLocale())),
    )
    .sort((a, b) =>
      sort === "title"
        ? a.title.localeCompare(b.title, lang)
        : Date.parse(b.created_at) - Date.parse(a.created_at),
    );
  return (
    <div className="writing-library">
      {nameDialog && (
        <ScriptNameDialog
          projectId={projectId!}
          script={nameDialog === "new" ? undefined : nameDialog}
          onClose={() => setNameDialog(null)}
          onCreated={(s) => navigate(`${base}/scripts/${s.id}`)}
        />
      )}
      <header className="writing-library-header">
        <div>

          <h1>{tr("scripts.title")}</h1>
          <p>{uiText("writing:fromAStoryToEverySceneLetIdeasBecome")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => navigate(`${base}/narrative`)}
          >
            <ScrollText size={16} />
            {tr("scripts.fromChapter")}
          </Button>
          <Button onClick={() => setNameDialog("new")}>
            <Plus size={16} />
            {tr("scripts.new")}
          </Button>
        </div>
      </header>
      <div className="writing-library-toolbar">
        <SearchField
          label={uiText("writing:searchScript")}
          placeholder={uiText("writing:searchForTheScriptNameOrNumber")}
          value={query}
          onValueChange={setQuery}
          className="w-full sm:w-72"
        />
        <StudioSelect
          aria-label={uiText("writing:scriptSequencing")}
          value={sort}
          onValueChange={(selectedValue) => setSort(selectedValue)}
        >
          <option value="newest">{uiText("writing:recentProjects")}</option>
          <option value="title">{uiText("writing:name")}</option>
        </StudioSelect>
        <span className="writing-result-count">
          {scripts.data
            ? uiText("writing:lengthLength2Scripts", { length: visible.length, length2: scripts.data.length })
            : ""}
        </span>
      </div>
      {scripts.isPending ? (
        <div className="writing-empty" role="status">{uiText("writing:loadingScreenplay")}</div>
      ) : scripts.isError ? (
        <div className="writing-empty" role="alert">
          <p>{scripts.error.message}</p>
          <Button variant="outline" onClick={() => void scripts.refetch()}>{uiText("writing:letSRereadTheScript")}</Button>
        </div>
      ) : visible.length ? (
        <div className="writing-script-grid narrative-cover-grid">
          {visible.map((s) => (
            <article className="writing-script-card" key={s.id}>
              <Link
                className="writing-script-link"
                to={`${base}/scripts/${s.id}`}
              >
                <NarrativeCover
                  projectId={projectId!}
                  kind="script"
                  title={s.title}
                  hash={s.cover_blob_hash}
                />
                <div className="narrative-card-title">
                  <h2 title={s.title}>{s.title || tr("nar.untitled")}</h2>
                </div>
                <div className="writing-script-meta">
                  <span>
                    <Clapperboard size={14} />{uiText("writing:scenesValue", { value: s.scene_count ?? 0 })}</span>
                  <span>{uiText("writing:valueSegmentText", { value: s.block_count ?? 0 })}</span>
                  <ArrowUpRight size={16} />
                </div>
                <span className="sr-only">{uiText("writing:openScriptScripts")}</span>
              </Link>
              <NarrativeCoverEditor
                projectId={projectId!}
                kind="script"
                id={s.id}
                title={s.title}
                hash={s.cover_blob_hash}
                actions={{
                  rename: () => setNameDialog(s),
                  removing: del.isPending,
                  remove: async () => {
                    if (
                      await confirm({
                        title: tr("nar.deleteScript"),
                        message: tr("nar.deleteScriptConfirm", { name: s.title || tr("nar.untitled") }),
                        confirmText: tr("common.delete"),
                        danger: true,
                      })
                    )
                      del.mutate(s.id);
                  },
                }}
              />
              <footer>
                <span title={uiText("writing:creationDate")}>{fmtTime(s.created_at)}</span>
              </footer>
            </article>
          ))}
        </div>
      ) : (
        <div className="writing-empty">
          <FileText size={36} strokeWidth={1} />
          <h2>{query ? uiText("writing:noMatchingScriptFound") : uiText("writing:yourFirstSceneStartingFromHere")}</h2>
          <p>
            {query
              ? uiText("writing:tryADifferentNameOrClearTheSearchToView")
              : uiText("writing:createANewScriptOrAdaptFromAnExisting")}
          </p>
          <Button
            variant="outline"
            onClick={() => (query ? setQuery("") : setNameDialog("new"))}
          >
            {query ? uiText("writing:clearSearchScripts") : tr("scripts.new")}
          </Button>
        </div>
      )}
    </div>
  );
}
