import { useEffect, useState } from "react";
import { useAdminUnsaved } from "./navigation";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { useConfirm } from "@/components/ui/confirm";
import { date, Empty, ErrorNotice, Heading, kinds, Loading, Notice, short, useFilters } from "./shared";
import { useAdminAccess } from "./access";
import { MorePager, useRequestKey } from "./OperationalUI";

type CaseRow = {
  id: string;
  target_type: string;
  target_id: string;
  user_name?: string;
  project_name?: string;
  status: string;
  category: string;
  disposition?: string;
  assignee?: string;
  mine: boolean;
  revision: number;
  created_at: string;
  updated_at: string;
};
type Draft = { note: string; change: (text: string) => void };
type Detail = CaseRow & {
  more: boolean;
  entries: { actor: string; action: string; note: string; created_at: string; revision: number }[];
};

function Status({ value, disposition }: { value: string; disposition?: string }) {
  const { t } = useI18n();
  return (
    <span
      className={
        "admin-badge " +
        (disposition === "flag"
          ? "warn"
          : value === "resolved"
            ? "good"
            : value === "waiting"
              ? "warn"
              : "neutral")
      }
    >
      {t(
        (disposition ? "administration:ops.case." : "administration:ops.state.") +
          (disposition || value),
      )}
    </span>
  );
}

function Subject({ kind, id }: { kind: string; id: string }) {
  const { t } = useI18n();
  const { superAdmin } = useAdminAccess();
  const url =
    kind === "user"
      ? "/admin/users?user=" + id
      : kind === "project"
        ? (superAdmin ? "/admin/projects?project_id=" : "/admin/tasks?project_id=") + id
        : "/admin/tasks?detail=" + encodeURIComponent(kind + ":" + id);
  const name =
    kind === "project"
      ? t("administration:projectOverview")
      : kind === "user"
        ? t("administration:userAccount")
        : kinds[kind];
  return (
    <Link className="admin-text-link" to={url}>
      {name} #{short(id)} ↗
    </Link>
  );
}

export default function Cases() {
  const { t, lang } = useI18n();
  const access = useAdminAccess();
  const confirm = useConfirm();
  const [pending, updateDraft] = useState({ key: "", text: "" });
  const { params, set, setParams, offset } = useFilters();
  const target = params.get("target_id") || "";
  const category = params.get("category") || "";
  const kind = params.get("new") || "";
  const detail = params.get("detail");
  // Keep the unsent note across history pages and revision conflicts.
  // Do not persist private notes or move them to a different case.
  const key = JSON.stringify([detail, kind, target]);
  const draft: Draft = {
    note: pending.key === key ? pending.text : "",
    change: (text) => updateDraft({ key, text }),
  };
  const dirty = !!draft.note.trim();
  useAdminUnsaved(dirty);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const view = params.get("view") || "active";
  const filter = new URLSearchParams({ view, offset: String(offset) });
  if (category) filter.set("category", category);
  if (target) filter.set("target_id", target);
  const categories =
    access.role === "finance"
      ? ["billing"]
      : ["support", "incident", "billing", ...(access.superAdmin ? ["review"] : [])];
  const list = useQuery({
    queryKey: ["admin", "cases", filter.toString(), lang],
    queryFn: ({ signal }) =>
      api.get<{ items: CaseRow[]; more: boolean }>("/admin/cases?" + filter, { signal }),
    refetchInterval: detail || kind ? false : 60_000,
  });
  function close(id?: string) {
    draft.change("");
    const next = new URLSearchParams(params);
    next.delete("new");
    if (id) next.set("detail", id);
    else next.delete("detail");
    setParams(next);
  }
  async function dismiss() {
    if (
      dirty &&
      !(await confirm({
        title: t("administration:ops.noteMissing"),
        message: t("administration:ops.caseHint"),
        confirmText: t("administration:abandonModificationAndLeave"),
        danger: true,
      }))
    )
      return;
    close();
  }
  return (
    <>
      <Heading title={t("administration:ops.cases")} description={t("administration:ops.caseDesc")}>
        <Button variant="outline" disabled={list.isFetching} onClick={() => void list.refetch()}>
          <RefreshCw size={15} />
          {t("common:refresh")}
        </Button>
      </Heading>
      <div className="admin-filters">
        <StudioSelect
          aria-label={t("administration:ops.caseView")}
          value={view}
          onValueChange={(v) => set("view", v)}
        >
          {["active", "mine", "open", "assigned", "waiting", "resolved", "all"]
            .filter((v) => access.cases || v !== "mine")
            .map((v) => (
              <option key={v} value={v}>
                {t("administration:ops.state." + v)}
              </option>
            ))}
        </StudioSelect>
        <StudioSelect
          aria-label={t("administration:ops.caseCategory")}
          value={category}
          onValueChange={(v) => set("category", v)}
        >
          <option value="">{t("administration:ops.allCategories")}</option>
          {categories.map((v) => (
            <option key={v} value={v}>
              {t("administration:ops.caseType." + v)}
            </option>
          ))}
        </StudioSelect>
        {target && (
          <small>
            {t("administration:ops.caseTarget")} · #{short(target)}
          </small>
        )}
        {(target || category || view !== "active") && (
          <Link className="admin-text-link" to="/admin/cases">
            {t("administration:ops.clear")}
          </Link>
        )}
      </div>
      {list.error ? (
        <ErrorNotice error={list.error} retry={() => void list.refetch()} />
      ) : !list.data ? (
        <Loading />
      ) : (
        <section className="admin-panel">
          {!list.data.items.length ? (
            <Empty>{t("administration:ops.noCases")}</Empty>
          ) : (
            <div className="admin-table-scroll">
              <table className="admin-resource-table" aria-label={t("administration:ops.cases")}>
                <thead>
                  <tr>
                    {["ops.caseCategory", "ops.issue", "ops.assignee", "taskStatus", "latestUpdate"].map(
                      (k) => (
                        <th key={k}>{t("administration:" + k)}</th>
                      ),
                    )}
                    <th aria-label={t("common:actions")} />
                  </tr>
                </thead>
                <tbody>
                  {list.data.items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <strong>{t("administration:ops.caseType." + item.category)}</strong>
                        <small>#{short(item.id)}</small>
                      </td>
                      <td>
                        <Subject kind={item.target_type} id={item.target_id} />
                        <small>{[item.project_name, item.user_name].filter(Boolean).join(" · ")}</small>
                      </td>
                      <td>
                        <span className="admin-resource-label">{t("administration:ops.assignee")}</span>
                        {item.assignee ?? t("administration:ops.notAssigned")}
                      </td>
                      <td>
                        <Status value={item.status} disposition={item.disposition} />
                      </td>
                      <td>{date(item.updated_at)}</td>
                      <td className="admin-resource-actions">
                        <Button variant="ghost" onClick={() => set("detail", item.id)}>
                          {t("administration:ops.caseOpen")}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <MorePager
            offset={offset}
            more={list.data.more}
            size={25}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      <Modal
        open={!!detail || !!(kind && target && access.cases)}
        onClose={() => void dismiss()}
        width={700}
        title={
          detail
            ? t("administration:ops.caseId", { id: short(detail) })
            : t("administration:ops.openCase")
        }
      >
        {detail ? (
          <CaseDetail id={detail} key={detail} draft={draft} />
        ) : (
          kind &&
          target &&
          access.cases && (
            <div className="admin-detail">
              <Subject kind={kind} id={target} />
              <CaseForm target={target} kind={kind} initial={category} done={close} draft={draft} />
            </div>
          )
        )}
      </Modal>
    </>
  );
}

function CaseDetail({ id, draft }: { id: string; draft: Draft }) {
  const { operate } = useAdminAccess();
  const { t, lang } = useI18n();
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors[cursors.length - 1];
  const q = useQuery({
    queryKey: ["admin", "case", id, before, lang],
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) =>
      api.get<Detail>("/admin/cases/" + id + (before ? "?before=" + before : ""), { signal }),
    retry: 1,
    gcTime: 0,
  });
  if (q.error) return <ErrorNotice error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <Loading />;
  const item = q.data;
  return (
    <div className="admin-detail">
      <div className="ops-head">
        <h3>
          {t("administration:ops.caseType." + item.category)}{" "}
          <Status value={item.status} disposition={item.disposition} />
        </h3>
        <Subject kind={item.target_type} id={item.target_id} />
        {operate && (
          <Link className="admin-text-link" to={"/admin/audit?target_id=" + id}>
            {t("administration:ops.auditTarget")} ↗
          </Link>
        )}
      </div>
      <div className="ops-trace-summary">
        <span>{[item.project_name, item.user_name].filter(Boolean).join(" · ")}</span>
        <span>
          {t("administration:ops.assignee")} · {item.assignee ?? t("administration:ops.notAssigned")}
        </span>
      </div>
      {!before && (
        <CaseForm
          item={item}
          kind={item.target_type}
          target={item.target_id}
          initial={item.category}
          key={item.revision}
          draft={draft}
        />
      )}
      <h3>{t("administration:ops.caseHistory")}</h3>
      <ol className="ops-timeline">
        {item.entries.map((note) => (
          <li key={note.revision}>
            <div>
              <strong>
                {note.actor} · {t("administration:ops.case." + note.action)}
              </strong>
              <p className="ops-case-note">{note.note}</p>
            </div>
            <small>{date(note.created_at)}</small>
          </li>
        ))}
      </ol>
      <MorePager
        offset={cursors.length * 30}
        size={30}
        more={item.more}
        onPage={(next) =>
          setCursors((prev) =>
            next < prev.length * 30
              ? prev.slice(0, -1)
              : [...prev, item.entries[item.entries.length - 1].revision],
          )
        }
      />
    </div>
  );
}

function UnsentNote({ note }: { note: string }) {
  const { t } = useI18n();
  return (
    <label>
      {t("administration:ops.unsentNote")}
      <textarea readOnly rows={3} value={note} className="ops-textarea" />
    </label>
  );
}

function CaseForm({
  item,
  initial,
  target,
  kind,
  done,
  draft,
}: {
  draft: Draft;
  item?: CaseRow;
  initial: string;
  target: string;
  kind: string;
  done?: (id: string) => void;
}) {
  const { t } = useI18n();
  const access = useAdminAccess();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const requestKey = useRequestKey();
  const { note, change: setNote } = draft;
  const [category, choose] = useState(initial || (kind === "user" ? "support" : "incident"));
  const allowed = [
    "support",
    "incident",
    "billing",
    ...(kind === "project" && access.superAdmin ? ["review"] : []),
  ];
  const review = category === "review";
  const subject = useQuery({
    queryKey: ["admin", "subject", kind, target],
    enabled: !item && access.cases,
    queryFn: ({ signal }) =>
      api.get<{ project_name: string | null; user_name: string | null; active: Record<string, string> }>(
        "/admin/cases/subject?" + new URLSearchParams({ target_type: kind, target_id: target }),
        { signal },
      ),
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    retry: 1,
  });
  const existing = subject.data?.active[category];
  const actions = !item
    ? ["create"]
    : item.status === "resolved"
      ? ["reopen"]
      : !item.mine
        ? item.status === "open" || access.superAdmin
          ? ["claim"]
          : []
        : [
            "note",
            item.status === "waiting" ? "claim" : "wait",
            "release",
            ...(review ? ["clear", "flag"] : ["resolve"]),
          ];
  const [action, select] = useState(actions[0]);
  const label = (key: string) =>
    t(
      "administration:ops.case." +
        (key !== "claim" || item?.status === "open" ? key : item?.mine ? "resume" : "takeover"),
    );
  const mutate = useMutation({
    mutationFn: (body: object) =>
      api.post<{ id: string }>("/admin/cases" + (item ? "/" + item.id + "/actions" : ""), body),
    retry: false,
    onSuccess: async (response) => {
      setNote("");
      await Promise.all(
        ["case", "cases", "pulse"].map((k) => qc.invalidateQueries({ queryKey: ["admin", k] })),
      );
      done?.(response.id);
    },
  });
  if (!access.cases) return null;
  if (!actions.length) return note ? <UnsentNote note={note} /> : null;
  async function submit() {
    if (!note.trim() || !actions.includes(action) || existing || mutate.isPending) return;
    if (
      ["clear", "flag", "resolve", "reopen"].includes(action) ||
      (action === "claim" && item?.assignee && !item.mine)
    ) {
      if (!(await confirm({ title: label(action), message: note.trim(), confirmText: label(action) })))
        return;
    }
    const body = item
      ? { action, revision: item.revision, note: note.trim() }
      : { target_type: kind, target_id: target, category, note: note.trim() };
    mutate.mutate({ ...body, request_key: requestKey({ id: item?.id, ...body }) });
  }
  return (
    <form
      className="ops-case-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {subject.data && (
        <div className="ops-subject">
          {t("administration:ops.associated")} ·{" "}
          {[subject.data.project_name, subject.data.user_name].filter(Boolean).join(" · ")}
        </div>
      )}
      <div className="ops-activity">
        {item ? (
          <StudioSelect aria-label={t("common:actions")} value={action} onValueChange={select}>
            {actions.map((v) => (
              <option key={v} value={v}>
                {label(v)}
              </option>
            ))}
          </StudioSelect>
        ) : (
          <StudioSelect
            aria-label={t("administration:ops.caseCategory")}
            value={category}
            onValueChange={choose}
          >
            {allowed.map((v) => (
              <option key={v} value={v}>
                {t("administration:ops.caseType." + v)}
              </option>
            ))}
          </StudioSelect>
        )}
      </div>
      {subject.error ? (
        <ErrorNotice error={subject.error} retry={() => void subject.refetch()} />
      ) : !item && !subject.data ? (
        <Loading />
      ) : existing ? (
        <Notice>
          {t("administration:ops.pendingCase")} {!!note && <UnsentNote note={note} />}
          <Link className="admin-text-link" to={"/admin/cases?detail=" + existing}>
            {t("administration:ops.caseOpen")} ↗
          </Link>
        </Notice>
      ) : (
        <>
          {review && <Notice>{t("administration:ops.caseWarning")}</Notice>}
          <label>
            {t("administration:ops.caseNote")}
            <textarea
              className="ops-textarea"
              rows={3}
              required
              maxLength={500}
              value={note}
              disabled={mutate.isPending}
              placeholder={t("administration:ops.caseHint")}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          {mutate.error && (
            <ErrorNotice
              error={mutate.error}
              retry={() => {
                mutate.reset();
                if (item) void qc.invalidateQueries({ queryKey: ["admin", "case", item.id] });
                else void subject.refetch();
              }}
            />
          )}
          <div className="ops-activity">
            <small>{t("administration:ops.createHelp")}</small>
            <Button
              type="submit"
              disabled={mutate.isPending || !note.trim() || !allowed.includes(category)}
            >
              {label(action)}
            </Button>
          </div>
        </>
      )}
    </form>
  );
}
