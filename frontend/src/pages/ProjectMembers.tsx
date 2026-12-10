import { message as uiText } from "@/lib/localization";
import { SelectField } from "@/components/ui/select-field";
import { SearchField } from "@/components/ui/search-field";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { ShieldCheck, UserPlus, Users, Crown, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/avatar";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/lib/auth";
import { api, ApiError, type Member } from "@/lib/api";
import { isGeneratedUsername } from "@/lib/username";
import "./members.css";

const roles = [
  {
    id: "admin",
    get label() { return uiText("account:administrator"); },
    get desc() { return uiText("account:manageTheProjectMembersProvidersAndAllCreativeContent"); },
  },
  {
    id: "director",
    get label() { return uiText("account:director"); },
    get desc() { return uiText("account:manageCreativeWorkGenerationEditingAndReviews"); },
  },
  {
    id: "writer",
    get label() { return uiText("account:writer"); },
    get desc() { return uiText("account:editStoriesScriptsSkillsAndCanvasesUseTheAssistant"); },
  },
  {
    id: "artist",
    get label() { return uiText("account:artist"); },
    get desc() { return uiText("account:editAssetsShotsCanvasesAndStagesGenerateAndSubmitWork"); },
  },
  {
    id: "producer",
    get label() { return uiText("account:producer"); },
    get desc() { return uiText("account:viewProjectContentAndProgressCurrentlyReadOnly"); },
  },
  {
    id: "viewer",
    get label() { return uiText("account:viewer"); },
    get desc() { return uiText("account:viewProjectContentWithoutEditingOrGenerating"); },
  },
];

type LookupTarget =
  | { email: string; username?: never }
  | { username: string; email?: never };
interface MemberLookup {
  user_id: string;
  username: string;
  display_name: string;
  avatar_data: string | null;
  is_member: boolean;
}
interface MemberSearch {
  state: "idle" | "loading" | "found" | "missing" | "error";
  userId?: string;
  message?: string;
}
const completeEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ProjectMembers() {
  useI18n();
  const { projectId = "" } = useParams();
  return <ProjectMembersPanel key={projectId} projectId={projectId} />;
}

function ProjectMembersPanel({ projectId }: { projectId: string }) {
  const qc = useQueryClient(),
    { me, refresh } = useAuth(),
    confirm = useConfirm();
  const base = `/projects/${projectId}/members`;
  const members = useQuery({
    queryKey: ["members", projectId],
    queryFn: () => api.get<Member[]>(base),
  });
  const mine = members.data?.find((m) => m.user_id === me?.user.id),
    canManage = mine?.role === "admin";
  const [search, setSearch] = useState(""),
    [adding, setAdding] = useState(false),
    [identity, setIdentity] = useState(""),
    [role, setRole] = useState("artist");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [match, setMatch] = useState<{
    target: LookupTarget;
    user: MemberLookup;
  } | null>(null);
  const [finding, setFinding] = useState(false);
  const [listLookup, setListLookup] = useState<MemberSearch>({ state: "idle" });
  const addRequest = useRef<AbortController | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const operationBusy = useRef(false);
  useEffect(() => {
    return () => {
      addRequest.current?.abort();
      listRequest.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!canManage) {
      addRequest.current?.abort();
      listRequest.current?.abort();
      setAdding(false);
      setMatch(null);
      setFinding(false);
      setListLookup({ state: "idle" });
    }
  }, [canManage]);
  const nameOf = (user: Pick<Member, "display_name" | "username">) => {
    const displayName = user.display_name?.trim();
    if (displayName && !isGeneratedUsername(displayName)) return displayName;
    if (user.username && !isGeneratedUsername(user.username)) return user.username;
    return uiText("account:unnamedUser");
  };
  const emailSearch = canManage && completeEmail.test(search.trim());
  function changeSearch(value: string) {
    listRequest.current?.abort();
    setSearch(value);
    setListLookup({ state: "idle" });
  }
  function changeIdentity(value: string) {
    addRequest.current?.abort();
    setIdentity(value);
    setMatch(null);
    setFinding(false);
    setError("");
  }
  function closeAdd() {
    if (busy) return;
    addRequest.current?.abort();
    setAdding(false);
    setMatch(null);
    setFinding(false);
  }
  async function findMemberByEmail() {
    if (!canManage || !emailSearch) return;
    const email = search.trim().toLowerCase();
    if (!completeEmail.test(email)) {
      setListLookup({
        state: "error",
        message: uiText("account:enterACompleteEmailAddressToSearch"),
      });
      return;
    }
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    setListLookup({ state: "loading" });
    try {
      const user = await api.post<MemberLookup>(
        `${base}/lookup`,
        { email, member_only: true },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted && listRequest.current === controller) {
        setListLookup({ state: "found", userId: user.user_id });
      }
    } catch (e) {
      if (controller.signal.aborted || listRequest.current !== controller) return;
      const missing = e instanceof ApiError && e.code === "NOT_FOUND";
      setListLookup({
        state: missing ? "missing" : "error",
        message: missing
          ? uiText("account:noProjectMemberMatchesThisEmailAddress")
          : uiText("account:searchFailedPleaseTryAgain"),
      });
    }
  }
  async function findAccount() {
    if (!canManage || busy || finding) return;
    const value = identity.trim().replace(/^@/, "");
    if (!value) return;
    const target: LookupTarget = value.includes("@")
      ? { email: value.toLowerCase() }
      : { username: value };
    if (target.email && !completeEmail.test(target.email)) {
      setError(uiText("account:enterACompleteEmailAddressOrUseAUsername"));
      return;
    }
    addRequest.current?.abort();
    const controller = new AbortController();
    addRequest.current = controller;
    setFinding(true);
    setError("");
    setMatch(null);
    try {
      const user = await api.post<MemberLookup>(`${base}/lookup`, target, {
        signal: controller.signal,
      });
      if (!controller.signal.aborted && addRequest.current === controller) {
        setMatch({ target, user });
      }
    } catch (e) {
      if (controller.signal.aborted || addRequest.current !== controller) return;
      setError(
        e instanceof ApiError && e.code === "NOT_FOUND"
          ? uiText("account:noAccountFoundCheckTheRegisteredEmailAddressOrExact")
          : uiText("account:searchFailedPleaseTryAgain"),
      );
    } finally {
      if (!controller.signal.aborted && addRequest.current === controller) {
        setFinding(false);
      }
    }
  }
  const roleOptions = roles.map((r) => ({
    value: r.id,
    label: r.label,
    description: r.desc,
  }));
  const label = (id: string) => {
    const r = roles.find((r) => r.id === id);
    return r ? (r.label) : id;
  };
  async function perform(action: () => Promise<unknown>, message: string) {
    if (operationBusy.current) return false;
    operationBusy.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      await qc.invalidateQueries({ queryKey: ["members", projectId] });
      await refresh();
      setNotice(message);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      operationBusy.current = false;
      setBusy(false);
    }
  }
  const searchTerm = search.trim().replace(/^@/, "").toLowerCase();
  const filtered = (members.data || []).filter((m) => {
    if (emailSearch) {
      return listLookup.state === "found" && m.user_id === listLookup.userId;
    }
    return `${nameOf(m)} ${m.username ?? ""}`.toLowerCase().includes(searchTerm);
  });
  const searchPlaceholder = canManage
    ? uiText("account:nameUsernameOrFullEmail")
    : uiText("account:searchNameOrUsername");
  let searchMessage = listLookup.message;
  if (listLookup.state === "idle") {
    searchMessage = uiText("account:enterAFullEmailAndSearchForAMemberOf");
  } else if (listLookup.state === "loading") {
    searchMessage = uiText("account:searchingProjectMembers");
  } else if (listLookup.state === "found") {
    searchMessage = uiText("account:projectMemberMatchedByExactEmail");
  }
  return (
    <div className="members-page">
      <header className="members-heading">
        <div>
          <h1>{uiText("account:projectMembers")}</h1>
          <p>
            {uiText("account:viewProjectMembersRolesAndPermissions")}
          </p>
        </div>
        {canManage && (
          <Button
            onClick={() => {
              setAdding(true);
              setError("");
              changeIdentity("");
              setRole("artist");
            }}
          >
            <UserPlus size={16} />
            {uiText("account:addMember")}
          </Button>
        )}
      </header>
      <div className="members-summary">
        <span>
          <Users size={18} />
          <strong>{members.data?.length ?? "—"}</strong>
          {uiText("account:members")}
        </span>
        <span>
          <ShieldCheck size={18} />
          {uiText("account:yourRole")}
          <strong>
            {mine?.is_owner
              ? uiText("account:owner")
              : mine
                ? label(mine.role)
                : "—"}
          </strong>
        </span>
      </div>
      {error && !adding && (
        <p role="alert" className="members-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="members-notice">
          {notice}
        </p>
      )}
      <section className="members-panel">
        <div className="members-toolbar">
          <h2>{uiText("account:memberDirectory")}</h2>
          <form
            className="members-search"
            onSubmit={(e) => {
              e.preventDefault();
              void findMemberByEmail();
            }}
          >
            <SearchField
              className="members-search-field"
              label={uiText("account:searchMembers")}
              placeholder={searchPlaceholder}
              value={search}
              onValueChange={changeSearch}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={254}
            />
            {emailSearch && (
              <Button
                type="submit"
                variant="outline"
                disabled={listLookup.state === "loading"}
              >
                {listLookup.state === "loading"
                  ? uiText("account:searching")
                  : uiText("account:search")}
              </Button>
            )}
          </form>
        </div>
        {emailSearch && (
          <p
            className={`members-search-status${listLookup.state === "error" ? " members-search-error" : ""}`}
            role={listLookup.state === "error" ? "alert" : "status"}
          >
            {searchMessage}
          </p>
        )}
        {members.isLoading ? (
          <p className="members-empty">
            {uiText("account:loadingMembers")}
          </p>
        ) : members.error ? (
          <div role="alert" className="members-empty">
            {members.error.message}
            <Button variant="outline" onClick={() => void members.refetch()}>
              {uiText("common:retry")}
            </Button>
          </div>
        ) : (
          <>
            {!canManage && (
              <p className="members-readonly">
                {uiText("account:youCanViewMembersOnlyAdministratorsCanManageAccess")}
              </p>
            )}
            <div className="members-list">
              {filtered.map((m) => {
                const own = m.user_id === me?.user.id,
                  protectedMember = m.is_owner || own;
                return (
                  <div className="members-row" key={m.id}>
                    <Avatar
                      src={m.avatar_data}
                      name={nameOf(m)}
                      size={42}
                    />
                    <div className="members-name">
                      <strong>
                        {nameOf(m)}
                        {own && <small>{uiText("account:you")}</small>}
                      </strong>
                      {m.username && !isGeneratedUsername(m.username) && (
                        <span>@{m.username}</span>
                      )}
                    </div>
                    <div className="members-role">
                      {m.is_owner ? (
                        <span className="members-owner">
                          <Crown size={14} />
                          {uiText("account:owner")}
                        </span>
                      ) : canManage && !protectedMember ? (
                        <SelectField
                          label={`${uiText("account:roleFor")} ${nameOf(m)}`}
                          disabled={busy}
                          value={m.role}
                          options={roleOptions}
                          menuWidth={320}
                          onChange={async (next) => {
                            if (
                              !(await confirm({
                                title: uiText("account:changeMemberRole"),
                                message: uiText("account:changeValueToValue2AccessChangesTakeEffectImmediately", { value: nameOf(m), value2: label(next) }),
                                confirmText: uiText("account:changeRole"),
                              }))
                            )
                              return;
                            void perform(
                              () =>
                                api.patch(`${base}/${m.user_id}`, {
                                  role: next,
                                }),
                              uiText("account:roleUpdated"),
                            );
                          }}
                        />
                      ) : (
                        <span>{label(m.role)}</span>
                      )}
                    </div>
                    {canManage && !protectedMember && (
                      <button
                        className="members-remove"
                        aria-label={`${uiText("account:remove")} ${nameOf(m)}`}
                        disabled={busy}
                        onClick={async () => {
                          if (
                            !(await confirm({
                              title: uiText("account:removeMember"),
                              message: uiText("account:valueWillLoseAccessTheirExistingWorkWillRemain", { value: nameOf(m) }),
                              danger: true,
                              confirmText: uiText("account:remove"),
                            }))
                          )
                            return;
                          void perform(
                            () => api.del(`${base}/${m.user_id}`),
                            uiText("account:memberRemoved"),
                          );
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                );
              })}
              {!filtered.length && (!emailSearch || listLookup.state === "found") && (
                <p className="members-empty">
                  {uiText("account:noMatchingMembers")}
                </p>
              )}
            </div>
          </>
        )}
      </section>
      <details className="members-guide">
        <summary>
          <ShieldCheck size={17} />
          {uiText("account:whatCanEachRoleDo")}
        </summary>
        <div>
          {roles.map((r) => (
            <article key={r.id}>
              <h3>{r.label}</h3>
              <p>{r.desc}</p>
            </article>
          ))}
        </div>
        <p className="members-readonly">
          {uiText("account:theOwnerRetainsFullAccessAndCannotBeRemovedOr")}
        </p>
      </details>
      <Modal
        open={adding}
        onClose={closeAdd}
        title={uiText("account:addProjectMember")}
        width={500}
      >
        <form
          className="members-add-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!match) {
              void findAccount();
              return;
            }
            if (match.user.is_member || busy || !canManage) return;
            if (
              await perform(
                async () => {
                  try {
                    return await api.post(base, {
                      ...match.target,
                      expected_user_id: match.user.user_id,
                      role,
                    });
                  } catch (error) {
                    if (
                      error instanceof ApiError &&
                      error.code === "VERSION_CONFLICT"
                    ) {
                      setMatch(null);
                      throw new Error(uiText("account:thisAccountOrItsMembershipChangedSearchAgainBeforeAdding"));
                    }
                    throw error;
                  }
                },
                uiText("account:memberAdded"),
              )
            )
              setAdding(false);
          }}
        >
          <p>
            {uiText("account:findARegisteredEmailAddressOrUsernameThenCheckThe")}
          </p>
          <div className="members-identity-field">
            <label htmlFor="member-lookup-identity">
              {uiText("account:registeredEmailOrUsername")}
            </label>
            <div className="members-lookup-input">
              <input
                id="member-lookup-identity"
                required
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={254}
                value={identity}
                disabled={busy}
                placeholder={uiText("account:fullEmailAddressOrUsername")}
                onChange={(e) => changeIdentity(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && !match) {
                    e.preventDefault();
                    void findAccount();
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={busy || finding || !identity.trim()}
                onClick={() => void findAccount()}
              >
                {finding
                  ? uiText("account:searching")
                  : uiText("account:findUser")}
              </Button>
            </div>
          </div>
          {finding && (
            <p role="status">{uiText("account:lookingUpAccount")}</p>
          )}
          {match && (
            <div className="members-lookup-result" role="status">
              <Avatar
                src={match.user.avatar_data}
                name={nameOf(match.user)}
                size={44}
              />
              <div className="members-name">
                <strong>{nameOf(match.user)}</strong>
                {!isGeneratedUsername(match.user.username) && (
                  <span>@{match.user.username}</span>
                )}
                <span>
                  {match.user.is_member
                    ? uiText("account:alreadyAProjectMemberNoNeedToAddAgain")
                    : uiText("account:confirmThisIsThePersonYouWantToAdd")}
                </span>
              </div>
            </div>
          )}
          {match && !match.user.is_member && (
            <>
              <label>
                {uiText("account:projectRole")}
                <SelectField
                  label={uiText("account:projectRole")}
                  value={role}
                  disabled={busy}
                  options={roleOptions}
                  menuWidth={320}
                  onChange={setRole}
                />
              </label>
              <p className="members-role-description">
                {roles.find((r) => r.id === role)?.desc}
              </p>
            </>
          )}
          {error && (
            <p role="alert" className="members-error">
              {error}
            </p>
          )}
          <footer>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={closeAdd}
            >
              {uiText("common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={busy || finding || !match || match.user.is_member}
            >
              {busy
                ? uiText("account:adding")
                : uiText("account:confirmAndAdd")}
            </Button>
          </footer>
        </form>
      </Modal>
    </div>
  );
}
