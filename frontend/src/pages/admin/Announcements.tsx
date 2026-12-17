import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Eye, Plus, RefreshCw, Send } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { useConfirm } from "@/components/ui/confirm";
import {
  NoticeArticle,
  NoticeKind,
  noticeDate,
  categories,
  type Article,
  type Category,
} from "@/components/Announcements";
import { useAdminUnsaved } from "./navigation";
import { MorePager, useRequestKey } from "./OperationalUI";
import { amount, Empty, ErrorNotice, Heading, Loading, SearchBox, useFilters } from "./shared";
import "./announcements.css";

const states = ["draft", "scheduled", "active", "expired", "withdrawn"] as const;
type Entry = Article & {
  id: string;
  state: (typeof states)[number];
  revision: number;
  operator: string | null;
  updated_at: string;
  readers: number;
};
type Selection = { item?: Entry; copy?: boolean; remove?: boolean };
const endpoint = "/admin/announcements";

function Status({ state }: { state: Entry["state"] }) {
  const { t } = useI18n();
  return (
    <span
      className={
        "admin-badge " + (state === "active" ? "good" : state === "scheduled" ? "warn" : "neutral")
      }
    >
      {t("administration:ann." + state)}
    </span>
  );
}

export default function Announcements() {
  const { t } = useI18n();
  const { params, set, offset } = useFilters();
  const [selection, select] = useState<Selection | null>(null);
  const [success, done] = useState("");
  const state = params.get("state") || "",
    search = params.get("search") || "";
  const filters = new URLSearchParams({ offset: String(offset), limit: "20" });
  if (state) filters.set("state", state);
  if (search) filters.set("search", search);
  const list = useQuery({
    queryKey: ["admin", "announcements", filters.toString()],
    queryFn: ({ signal }) =>
      api.get<{ items: Entry[]; more: boolean }>(endpoint + "?" + filters, { signal }),
    refetchInterval: selection ? false : 60_000,
    retry: 1,
  });
  function open(next: Selection) {
    done("");
    select(next);
  }
  return (
    <>
      <Heading title={t("account:notice.title")} description={t("administration:ann.intro")}>
        <div className="flex items-center gap-2 shrink-0">
          <Link className="admin-text-link" to="/admin/website#banners">{t("administration:websiteBanners")} ↗</Link>
          <Button variant="outline" disabled={list.isFetching} onClick={() => void list.refetch()}>
            <RefreshCw size={15} />
            {t("common:refresh")}
          </Button>
          <Button onClick={() => open({})}>
            <Plus size={16} />
            {t("administration:ann.create")}
          </Button>
        </div>
      </Heading>
      {success && (
        <p role="status" className="admin-success">
          {t("administration:ann.done." + success)}
        </p>
      )}
      <div className="admin-filters">
        <SearchBox
          initial={search}
          placeholder={t("administration:ann.find")}
          onSearch={(v) => set("search", v)}
        />
        <StudioSelect
          aria-label={t("administration:ann.status")}
          value={state}
          onValueChange={(v) => set("state", v)}
        >
          <option value="">{t("administration:ann.every")}</option>
          {states.map((s) => (
            <option key={s} value={s}>
              {t("administration:ann." + s)}
            </option>
          ))}
        </StudioSelect>
      </div>
      {list.error ? (
        <ErrorNotice error={list.error} retry={() => void list.refetch()} />
      ) : !list.data ? (
        <Loading />
      ) : (
        <section className="admin-panel">
          {!list.data.items.length ? (
            <Empty>
              {t(search || state || offset ? "administration:ann.notFound" : "administration:ann.empty")}
            </Empty>
          ) : (
            <div className="admin-table-scroll">
              <table className="admin-resource-table ann-table" aria-label={t("account:notice.title")}>
                <thead>
                  <tr>
                    {["subject", "status", "window", "readers", "operator"].map((k) => (
                      <th key={k}>{t("administration:ann." + k)}</th>
                    ))}
                    <th>
                      <span className="sr-only">{t("common:actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <button type="button" className="admin-text-link" onClick={() => open({ item })}>
                          {item.title}
                        </button>
                        <NoticeKind kind={item.category} />
                      </td>
                      <td>
                        <span className="admin-resource-label">{t("administration:ann.status")}</span>
                        <Status state={item.state} />
                      </td>
                      <td>
                        <span className="admin-resource-label">{t("administration:ann.window")}</span>
                        {item.starts_at ? noticeDate(item.starts_at) : "—"}
                        {item.ends_at && (
                          <small>
                            {t("account:notice.expires", { date: noticeDate(item.ends_at) })}
                          </small>
                        )}
                      </td>
                      <td>
                        <span className="admin-resource-label">{t("administration:ann.readers")}</span>
                        {amount(item.readers)}
                      </td>
                      <td>
                        <span className="admin-resource-label">{t("administration:ann.operator")}</span>
                        {item.operator || "—"}
                        <small>{noticeDate(item.updated_at)}</small>
                      </td>
                      <td className="admin-resource-actions">
                        <Button variant="ghost" onClick={() => open({ item })}>
                          {t(
                            item.state === "draft"
                              ? "administration:ann.edit"
                              : "administration:ann.details",
                          )}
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
            size={20}
            more={list.data.more}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      {selection && (
        <Manage
          key={String(selection.copy) + String(selection.remove) + (selection.item?.id ?? "new")}
          selection={selection}
          choose={open}
          close={() => select(null)}
          success={(action) => {
            select(null);
            done(action);
          }}
        />
      )}
    </>
  );
}

function localDateTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function iso(value: string) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const result = date.toISOString();
  return localDateTime(result) === value ? result : null;
}

function Manage({
  selection,
  choose,
  close,
  success,
}: {
  selection: Selection;
  choose: (next: Selection) => void;
  close: () => void;
  success: (action: string) => void;
}) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const key = useRequestKey();
  const { item, copy, remove } = selection;
  const current = copy ? undefined : item;
  const writing = !remove && (!current || current.state === "draft");
  const withdrawing = !!remove && !!current;
  const [title, setTitle] = useState(item?.title ?? "");
  const [body, setBody] = useState(item?.body ?? "");
  const [kind, setKind] = useState<Category>(item?.category ?? "general");
  const [start, setStart] = useState(localDateTime(current?.starts_at ?? null));
  const [end, setEnd] = useState(localDateTime(current?.ends_at ?? null));
  const [reason, setReason] = useState("");
  const [warning, warn] = useState("");
  const removing = current?.state === "draft" ? "discard" : "withdraw";
  const dirty =
    !!reason.trim() ||
    (writing &&
      (title !== (current?.title ?? "") ||
        body !== (current?.body ?? "") ||
        kind !== (current?.category ?? "general") ||
        start !== localDateTime(current?.starts_at ?? null) ||
        end !== localDateTime(current?.ends_at ?? null)));
  useAdminUnsaved(dirty);
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  const mutate = useMutation({
    mutationFn: ({ url, payload }: { url: string; payload: object; action: string }) =>
      api.post(url, { ...payload, request_key: key({ url, payload }) }),
    retry: false,
    onSuccess: (_, request) => {
      for (const name of [["admin", "announcements"], ["admin", "audit"], ["notices"]])
        void qc.invalidateQueries({ queryKey: name });
      success(request.action);
    },
  });
  async function dismiss() {
    if (mutate.isPending) return;
    if (
      dirty &&
      !(await confirm({
        title: t("administration:leaveTheCurrentEditing"),
        message: t("administration:theChangesAreNotSavedYetIfYouLeave"),
        confirmText: t("administration:abandonModificationAndLeave"),
        danger: true,
      }))
    )
      return;
    close();
  }
  const publish = start ? "schedule" : "publish";
  const ready = !!body.trim() && !!title.trim() && !mutate.isPending;
  const record: Article = {
    title: title.trim(),
    body: body.trim(),
    category: kind,
    starts_at: iso(start),
    ends_at: iso(end),
  };
  async function submit(action: "publish" | "save") {
    if (!ready || !writing) return;
    warn("");
    if ((start && !record.starts_at) || (end && !record.ends_at)) {
      warn("badTime");
      return;
    }
    if (
      record.ends_at &&
      Date.parse(record.ends_at) <=
        Math.max(Date.now(), record.starts_at ? Date.parse(record.starts_at) : 0)
    ) {
      warn("invalidEnd");
      return;
    }
    if (action === "publish") {
      if (record.starts_at && Date.parse(record.starts_at) <= Date.now()) {
        warn("past");
        return;
      }
      const when = record.starts_at ? noticeDate(record.starts_at) : t("administration:ann.now");
      if (
        !(await confirm({
          title: t("administration:ann.confirm"),
          message: t("administration:ann.audience", { title: record.title, when }),
          confirmText: t("administration:ann." + publish),
        }))
      )
        return;
    }
    mutate.mutate({
      url: endpoint,
      payload: { ...record, action, id: current?.id, revision: current?.revision ?? 0 },
      action: action === "publish" ? publish : action,
    });
  }
  function discard() {
    if (!current || !reason.trim() || mutate.isPending) return;
    mutate.mutate({
      url: endpoint + "/" + current.id + "/withdraw",
      payload: { reason: reason.trim(), revision: current.revision },
      action: removing,
    });
  }
  const label = withdrawing ? removing : !writing ? "details" : current ? "edit" : "create";
  return (
    <Modal
      open
      onClose={() => void dismiss()}
      width={writing ? 956 : 580}
      title={t("administration:ann." + label)}
    >
      <div className="ann-manage">
        {writing ? (
          <div className="ann-compose">
            <div className="ann-fields">
              <label>
                {t("administration:ann.category")}
                <StudioSelect
                  aria-label={t("administration:ann.category")}
                  value={kind}
                  onValueChange={(value) => setKind(value as Category)}
                >
                  {Object.keys(categories).map((k) => (
                    <option key={k} value={k}>
                      {t("account:notice." + k)}
                    </option>
                  ))}
                </StudioSelect>
              </label>
              <label>
                {t("administration:ann.subject")}
                <Input
                  value={title}
                  maxLength={100}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t("administration:ann.titleHint")}
                  disabled={mutate.isPending}
                />
              </label>
              <label>
                {t("administration:ann.body")}
                <textarea
                  className="ops-textarea"
                  rows={7}
                  value={body}
                  maxLength={4000}
                  disabled={mutate.isPending}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={t("administration:ann.bodyHint")}
                />
                <small className="ann-length">{body.length} / 4000</small>
              </label>
              <div className="ann-times">
                <label>
                  {t("administration:ann.start")}
                  <Input
                    type="datetime-local"
                    value={start}
                    onChange={(e) => setStart(e.target.value)}
                    disabled={mutate.isPending}
                  />
                <small>{t("administration:ann.noStart")}</small>
                </label>
                <label>
                  {t("administration:ann.end")}
                  <Input
                    type="datetime-local"
                    value={end}
                    onChange={(e) => setEnd(e.target.value)}
                    disabled={mutate.isPending}
                  />
                <small>{t("administration:ann.noEnd")}</small>
                </label>
              </div>
              <small>
                {t("administration:ann.clock", {
                  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                })}
              </small>
            </div>
            <aside className="ann-preview">
              <h3>
                <Eye size={15} />
                {t("administration:ann.preview")}
              </h3>
              {(record.title || record.body) && <NoticeArticle item={record}/>}
            </aside>
          </div>
        ) : (
          current && (
            <>
              <div className="ann-facts">
                <Status state={current.state} />
                <span>{t("administration:ann.readCount", { n: amount(current.readers) })}</span>
                <Link className="admin-text-link" to={"/admin/audit?target_id=" + current.id}>
                  {t("administration:ops.auditTarget")} ↗
                </Link>
              </div>
              <NoticeArticle item={current} />
              {withdrawing && (
                <label>
                  {t(
                    current.state === "draft"
                      ? "administration:ann.discardHint"
                      : "administration:ann.withdrawHint",
                  )}
                  <Input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={300}
                    placeholder={t("administration:reasonForTheOperation")}
                  />
                </label>
              )}
            </>
          )
        )}
        {warning && (
          <p role="alert" className="admin-error">
            {t("administration:ann." + warning)}
          </p>
        )}
        {mutate.error && <ErrorNotice error={mutate.error} />}
        <div className="ann-actions">
          {withdrawing ? (
            <>
              <Button variant="outline" onClick={() => void dismiss()} disabled={mutate.isPending}>
                {t("administration:ann.cancel")}
              </Button>
              <Button
                className="ann-danger"
                disabled={!reason.trim() || mutate.isPending}
                onClick={discard}
              >
                {t("administration:ann." + removing)}
              </Button>
            </>
          ) : writing ? (
            <>
              {current && !dirty && (
                <Button
                  variant="ghost"
                  className="ann-left"
                  disabled={mutate.isPending}
                  onClick={() => choose({ item: current, remove: true })}
                >
                  {t("administration:ann.discard")}
                </Button>
              )}
              <Button variant="outline" disabled={!ready} onClick={() => void submit("save")}>
                {t("administration:ann.save")}
              </Button>
              <Button disabled={!ready} onClick={() => void submit("publish")}>
                <Send size={14} />
                {t("administration:ann." + publish)}
              </Button>
            </>
          ) : (
            current && (
              <>
                {["active", "scheduled"].includes(current.state) && (
                  <Button
                    variant="outline"
                    className="ann-left"
                    onClick={() => choose({ item: current, remove: true })}
                  >
                    {t("administration:ann.withdraw")}
                  </Button>
                )}
                <Button onClick={() => choose({ item: current, copy: true })}>
                  <Copy size={15} />
                  {t("administration:ann.copy")}
                </Button>
              </>
            )
          )}
        </div>
      </div>
    </Modal>
  );
}
