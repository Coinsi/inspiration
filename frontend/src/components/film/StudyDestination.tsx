import { ArrowLeft, ArrowRight, CirclePlus, Loader2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Project } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import type { Film } from "./catalog";

export function StudyDestination({ film, title, setTitle, projectId, newProject, setProjectId, onCreate, onImport, busy, back }: {
  film: Film; title: string; setTitle: (title: string) => void;
  projectId: string; newProject?: Project; setProjectId: (id: string) => void;
  onCreate: () => void; onImport: (project: string) => void; busy: boolean; back: () => void;
}) {
  const { me } = useAuth();
  const { t } = useI18n();
  const [touched, setTouched] = useState(false);
  const list = useQuery({
    queryKey: ["projects"], queryFn: () => api.get<Project[]>("/projects"), staleTime: 30_000,
  });
  const canEdit = new Set(me?.memberships.filter(m => m.role === "admin" || m.role === "director").map(m => m.project_id));
  const projects = (list.data ?? []).filter(p => canEdit.has(p.id));
  if (newProject && !projects.some(p => p.id === newProject.id)) projects.unshift(newProject);
  const selected = projects.find(p => p.id === projectId);
  return <div className="study-copy">
    <button type="button" className="study-back" onClick={back} disabled={busy}>
      <ArrowLeft size={15} />{t("cinema:back")}
    </button>
    <h3>{t("cinema:toProject")}</h3>
    <label className="study-field">
      <span>{t("cinema:storyTitle")}</span>
      <input value={title} maxLength={160} disabled={busy} onChange={e => setTitle(e.target.value)}
        onBlur={() => setTouched(true)} />
    </label>
    {touched && !title.trim() && <p role="alert">{t("cinema:fillTitle")}</p>}
    {projects.length > 0 ? <div className="study-field">
      <span>{t("cinema:chooseProject")}</span>
      <SelectField label={t("cinema:chooseProject")} className="w-full" disabled={busy}
        options={projects.map(p => ({ label: p.name, value: p.id, meta: p.code }))}
        value={selected?.id ?? ""} onChange={setProjectId} placeholder={t("cinema:chooseProject")} />
    </div> : list.isError ? <div role="alert">{t("cinema:projectIssue")}
      <Button size="sm" variant="ghost" onClick={() => void list.refetch()}>{t("cinema:retry")}</Button>
    </div> : <p>{list.isLoading ? t("cinema:loading") : list.data?.length ? t("cinema:noPermission") : t("cinema:emptyProject")}</p>}
    <button type="button" className="study-back" disabled={busy} onClick={onCreate}>
      <CirclePlus size={15} />{t("cinema:newProject")}
    </button>
    <p>{t("cinema:importInfo", { count: film.frames.length })}</p>
    <Button className="w-full" disabled={busy || !title.trim() || !selected} onClick={() => selected && onImport(selected.id)}>
      {busy ? <><Loader2 size={16} className="animate-spin" />{t("cinema:importing")}</> :
        <>{t("cinema:createScene")}<ArrowRight size={15} /></>}
    </Button>
  </div>;
}
