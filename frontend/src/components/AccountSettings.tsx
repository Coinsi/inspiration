import { message as uiText } from "@/lib/localization";
import { LanguageSelect } from "./ui/language-select";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import {
  ArrowUpRight,
  Cloud,
  Camera,
  KeyRound,
  Check,
  Languages,
  LockKeyhole,
  Moon,
  SlidersHorizontal,
  Sun,
  UserRound,
} from "lucide-react";
import { api, apiUpload, setToken } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { newPasswordLengthError } from "@/lib/password-length";
import { useTheme } from "@/lib/theme";
import { isGeneratedUsername } from "@/lib/username";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { GoogleAuthButton } from "@/components/GoogleAuthButton";
import { googleAuthError, startGoogleAuth, type AuthProviders } from "@/lib/google-auth";
import { CloudAccounts } from "./CloudDrives";
import { AssistantPreferences } from "./AssistantPreferences";
import "./account-settings.css";

const PersonalModelServices = lazy(() => import("./PersonalModelServices").then(module => ({
  default: module.PersonalModelServices,
})));

export function AccountSettings(props: {
  panel: string | null;
  onSelect: (v: string) => void;
  onClose: () => void;
}) {
  useI18n();
  if (
    !["profile", "security", "preferences", "models", "assistant", "drives"].includes(
      props.panel || "",
    )
  )
    return null;
  return <SettingsContent {...props} />;
}

function SettingsContent({
  panel,
  onSelect,
  onClose,
}: {
  panel: string | null;
  onSelect: (v: string) => void;
  onClose: () => void;
}) {
  const { me, refresh } = useAuth(),
    { lang } = useI18n(),
    { theme, toggle } = useTheme();
  const locale = lang,
    confirm = useConfirm();
  const location = useLocation();
  const queryClient = useQueryClient();
  const activeTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const tab = activeTab.current;
    const nav = tab?.parentElement;
    if (tab && nav && nav.scrollWidth > nav.clientWidth) {
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [panel]);
  const savedUsername = me?.user.username;
  const editableUsername = isGeneratedUsername(savedUsername)
    ? ""
    : (savedUsername ?? "");
  const [name, setName] = useState(me?.user.display_name || "");
  const [bio, setBio] = useState(me?.user.bio || "");
  const [username, setUsername] = useState(editableUsername);
  const [current, setCurrent] = useState(""),
    [password, setPassword] = useState(""),
    [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [invalidField, setInvalidField] = useState<"username" | "password" | "repeat" | null>(null);
  const usernameInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const repeatInput = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!busy && (notice || error)) feedback.current?.focus();
  }, [busy, notice, error]);
  const [googleBusy, setGoogleBusy] = useState(false);
  const providers = useQuery({
    queryKey: ["auth-providers"],
    queryFn: () => api.get<AuthProviders>("/auth/providers"),
    staleTime: 60_000,
    retry: 1,
    enabled: panel === "security",
  });
  const security = useQuery({
    queryKey: ["account-security", me?.user.id],
    queryFn: () =>
      api.get<{
        has_password: boolean;
        identities: { id: string; provider: string }[];
      }>("/me/security"),
    enabled: panel === "security",
  });
  const nextUsername = username.trim();
  const usernameChanged = nextUsername !== editableUsername;
  const profileDirty =
    name !== me?.user.display_name ||
    bio !== (me?.user.bio || "") ||
    usernameChanged;
  const dirty = profileDirty || !!current || !!password || !!repeat;
  async function connectGoogle() {
    if (busy) return;
    if (dirty && !(await confirm({
      title: uiText("account:leaveToConnectGoogle"),
      message: uiText("account:yourUnsavedAccountChangesWillBeLost"),
      confirmText: uiText("account:continue"),
    }))) return;
    setBusy(true);
    setGoogleBusy(true);
    setError("");
    setNotice("");
    try {
      await startGoogleAuth(location.pathname + location.search + location.hash, "link");
    } catch (reason) {
      setError(googleAuthError(reason, locale));
      setBusy(false);
      setGoogleBusy(false);
    }
  }
  async function close() {
    if (busy) return;
    if (
      dirty &&
      !(await confirm({
        title: uiText("account:discardUnsavedChanges"),
        message: uiText("account:yourAccountChangesHaveNotBeenSaved"),
        confirmText: uiText("account:discard"),
      }))
    )
      return;
    onClose();
  }
  async function perform(action: () => Promise<void>, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const tabs = [
    {
      key: "models",
      label: uiText("account:modelServices"),
      icon: KeyRound,
    },
    { key: "assistant", label: uiText("workbench:settingsTitle"), icon: SlidersHorizontal },
    { key: "drives", label: uiText("account:drive.title"), icon: Cloud },
    { key: "profile", label: uiText("account:profile"), icon: UserRound },
    { key: "security", label: uiText("account:security"), icon: LockKeyhole },
    {
      key: "preferences",
      label: uiText("account:appearance"),
      icon: Languages,
    },
  ];
  return (
    <Modal
      open
      onClose={() => void close()}
      title={uiText("account:personalSettings")}
      width={880}
    >
      <div className="account-settings">
        <nav
          className="account-settings-nav"
          aria-label={uiText("account:settingsSections")}
        >
          <div className="account-settings-person">
            <Avatar
              src={me?.user.avatar_data}
              name={me?.user.display_name}
              size={44}
            />
            <div>
              <strong>{me?.user.display_name}</strong>
              {editableUsername && <span>@{editableUsername}</span>}
            </div>
          </div>
          {tabs.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              ref={panel === key ? activeTab : undefined}
              disabled={busy}
              aria-current={panel === key ? "page" : undefined}
              onClick={() => {
                onSelect(key);
                setInvalidField(null);
                setError("");
                setNotice("");
              }}
            >
              <Icon size={17} />
              {label}
            </button>
          ))}
          <a href="/account/connections">
            <ArrowUpRight size={17} />
            {uiText("agents:authorizedApps")}
          </a>
        </nav>
        <section className="account-settings-content">
          {panel === "assistant" && <AssistantPreferences />}
          {panel === "drives" && <CloudAccounts />}
          {panel === "models" && (
            <Suspense fallback={<p role="status">{uiText("account:loadingModelServices")}</p>}>
              <PersonalModelServices />
            </Suspense>
          )}
          {error && (
            <p ref={feedback} tabIndex={-1} role="alert" className="account-message error">
              {error}
            </p>
          )}
          {notice && (
            <p ref={feedback} tabIndex={-1} role="status" className="account-message">
              <Check size={16} />
              {notice}
            </p>
          )}
          {panel === "profile" && (
            <>
              <h2>{uiText("account:makeYourselfAtHome")}</h2>
              <p className="account-description">
                {uiText("account:yourAvatarAndNameAppearInYourProjects")}
              </p>
              <div className="account-avatar-row">
                <Avatar
                  src={me?.user.avatar_data}
                  name={me?.user.display_name}
                  size={76}
                />
                <div>
                  <label
                    className={`account-upload ${busy ? "opacity-50" : ""}`}
                  >
                    <Camera size={16} />
                    {uiText("account:changeAvatar")}
                    <input
                      aria-label={uiText("account:uploadAvatar")}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      disabled={busy}
                      className="sr-only"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (!file) return;
                        if (file.size > 5 * 1024 * 1024) {
                          setError(
                            uiText("account:maximumAvatarSizeIs5Mb"),
                          );
                          return;
                        }
                        void perform(
                          async () => {
                            const body = new FormData();
                            body.append("file", file);
                            await apiUpload("/me/avatar", body);
                            await refresh();
                          },
                          uiText("account:avatarUpdated"),
                        );
                      }}
                    />
                  </label>
                  <p className="account-hint">
                    JPG / PNG / WebP ·{" "}
                    {uiText("account:upTo5MbCroppedToSquare")}
                  </p>
                  {me?.user.avatar_data && (
                    <button
                      disabled={busy}
                      className="text-xs text-muted-foreground underline"
                      onClick={() =>
                        void perform(
                          async () => {
                            await api.del("/me/avatar");
                            await refresh();
                          },
                          uiText("account:avatarRemoved"),
                        )
                      }
                    >
                      {uiText("account:removeAvatar")}
                    </button>
                  )}
                </div>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (
                    usernameChanged &&
                    !/^[A-Za-z0-9_.-]{3,64}$/.test(nextUsername)
                  ) {
                    setNotice("");
                    setError("");
                    setInvalidField("username");
                    usernameInput.current?.focus();
                    return;
                  }
                  void perform(
                    async () => {
                      await api.put("/me/profile", {
                        display_name: name.trim(),
                        bio: bio.trim(),
                        ...(usernameChanged ? { username: nextUsername } : {}),
                      });
                      setName(name.trim());
                      setBio(bio.trim());
                      setUsername(nextUsername);
                      await Promise.all([
                        refresh(),
                        queryClient.invalidateQueries({ queryKey: ["members"] }),
                      ]);
                    },
                    uiText("account:profileSaved"),
                  );
                }}
                className="account-form"
              >
                <label>
                  {uiText("account:displayName")}
                  <input
                    required
                    maxLength={128}
                    value={name}
                    disabled={busy}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label>
                  {uiText("account:aboutYou")}
                  <textarea
                    rows={3}
                    maxLength={500}
                    value={bio}
                    disabled={busy}
                    onChange={(e) => setBio(e.target.value)}
                    placeholder={
                      uiText("account:whatDoYouLoveCreating")
                    }
                  />
                </label>
                <div>
                  <label>
                    {uiText("account:username")}
                    <input
                      ref={usernameInput}
                      aria-invalid={invalidField === "username" || undefined}
                      autoCapitalize="none"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={64}
                      value={username}
                      disabled={busy}
                      onChange={(e) => { setUsername(e.target.value); setInvalidField(null); }}
                      placeholder={uiText("account:eGStoryWriter")}
                      aria-describedby={invalidField === "username" ? "account-username-error account-username-hint" : "account-username-hint"}
                    />
                  </label>
                  {invalidField === "username" && (
                    <p className="account-field-error" id="account-username-error" role="alert">
                      {uiText("account:use364LettersDigitsUnderscoresDotsOrHyphensForThe")}
                    </p>
                  )}
                  <p className="account-hint" id="account-username-hint">
                    {uiText("account:othersCanAddYouToProjectsWithYourUsernameUse")}
                  </p>
                </div>
                <div className="account-readonly">
                  <div>
                    <span>{uiText("account:accountEmail")}</span>
                    <strong>{me?.user.email}</strong>
                  </div>
                </div>
                <div className="account-footer">
                  <Button
                    type="submit"
                    disabled={busy || !name.trim() || !profileDirty}
                  >
                    {busy
                      ? uiText("common:saving")
                      : uiText("account:saveChanges")}
                  </Button>
                </div>
              </form>
            </>
          )}
          {panel === "security" && (
            <>
              <h2>{uiText("account:accountSecurity")}</h2>
              {security.isLoading ? (
                <p>{uiText("account:loading")}</p>
              ) : security.error ? (
                <p role="alert">{security.error.message}</p>
              ) : (
                <>
                  {security.data?.has_password === false && (
                    <p className="account-message">
                      {security.data.identities.some((identity) => identity.provider === "google")
                        ? uiText("account:thisAccountUsesGoogleAndHasNoPasswordContinueSigning")
                        : uiText("account:thisAccountHasNoPasswordContinueUsingTheConnectedSign")}
                    </p>
                  )}
                  {security.data?.has_password && (
                    <form
                      className="account-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        setError("");
                        setNotice("");
                        if (newPasswordLengthError(password, locale)) {
                          setInvalidField("password");
                          passwordInput.current?.focus();
                          return;
                        }
                        if (password !== repeat) {
                          setInvalidField("repeat");
                          repeatInput.current?.focus();
                          return;
                        }
                        void perform(
                          async () => {
                            const result = await api.post<{
                              access_token: string;
                            }>("/me/password", {
                              current_password: current,
                              new_password: password,
                            });
                            setToken(result.access_token);
                            setCurrent("");
                            setPassword("");
                            setRepeat("");
                            await refresh();
                          },
                          uiText("account:passwordUpdatedOtherSessionsHaveBeenSignedOut"),
                        );
                      }}
                    >
                      <label>
                        {uiText("account:currentPassword")}
                        <input
                          type="password"
                          autoComplete="current-password"
                          required
                          value={current}
                          disabled={busy}
                          onChange={(e) => setCurrent(e.target.value)}
                        />
                      </label>
                      <label>
                        {uiText("account:newPassword")}
                        <input
                          type="password"
                          autoComplete="new-password"
                          required
                          minLength={8}
                          ref={passwordInput}
                          aria-invalid={invalidField === "password" || undefined}
                          aria-describedby={invalidField === "password" ? "account-password-error" : undefined}
                          value={password}
                          disabled={busy}
                          onChange={(e) => { setPassword(e.target.value); setInvalidField(null); }}
                        />
                      </label>
                      {invalidField === "password" && (
                        <p className="account-field-error" id="account-password-error" role="alert">
                          {newPasswordLengthError(password, locale)}
                        </p>
                      )}
                      <label>
                        {uiText("account:confirmNewPassword")}
                        <input
                          type="password"
                          autoComplete="new-password"
                          required
                          ref={repeatInput}
                          aria-invalid={invalidField === "repeat" || undefined}
                          aria-describedby={invalidField === "repeat" ? "account-repeat-error" : undefined}
                          value={repeat}
                          disabled={busy}
                          onChange={(e) => { setRepeat(e.target.value); if (invalidField === "repeat") setInvalidField(null); }}
                        />
                      </label>
                      {invalidField === "repeat" && (
                        <p className="account-field-error" id="account-repeat-error" role="alert">
                          {uiText("account:passwordsDoNotMatch")}
                        </p>
                      )}
                      <p className="account-hint">
                        {uiText("account:atLeast8CharactersUpTo72BytesOtherDevices")}
                      </p>
                      <div className="account-footer">
                        <Button
                          type="submit"
                          disabled={busy || !current || !password || !repeat}
                        >
                          {uiText("account:updatePassword")}
                        </Button>
                      </div>
                    </form>
                  )}
                  <div className="account-connections">
                    <h3>{uiText("account:connectedAccounts")}</h3>
                    {security.data?.identities.length ? (
                      security.data.identities.map((i) => (
                        <p key={i.id}>
                          {i.provider === "google" ? "Google" : i.provider} · {uiText("account:connected")}
                        </p>
                      ))
                    ) : (
                      <p className="account-description">
                        {uiText("account:noConnectedAccountsYet")}
                      </p>
                    )}
                    {providers.data?.providers.some((provider) => provider.id === "google") && !security.data?.identities.some((identity) => identity.provider === "google") && (
                      <div className="mt-4">
                        <GoogleAuthButton loading={googleBusy} disabled={busy} onClick={() => void connectGoogle()}>
                          {uiText("account:connectGoogle")}
                        </GoogleAuthButton>
                        <p className="account-hint">
                          {uiText("account:afterConnectingYouCanUseGoogleToSignInTo")}
                        </p>
                      </div>
                    )}
                    {providers.isError && (
                      <p className="account-hint">
                        {uiText("account:availableSignInMethodsCouldNotBeLoaded")}
                        <button type="button" className="ml-1 underline" disabled={busy || providers.isFetching} onClick={() => void providers.refetch()}>
                          {uiText("common:retry")}
                        </button>
                      </p>
                    )}
                  </div>
                </>
              )}
            </>
          )}
          {panel === "preferences" && (
            <>
              <h2>{uiText("account:appearanceAndLanguage")}</h2>
              <p className="account-description">
                {uiText("account:savedInThisBrowserAndSharedAcrossProjects")}
              </p>
              <h3>{uiText("account:theme")}</h3>
              <div className="account-theme-options">
                {(["dark", "light"] as const).map((value) => (
                  <button
                    key={value}
                    aria-pressed={theme === value}
                    onClick={() => {
                      if (theme !== value) toggle();
                    }}
                  >
                    {value === "dark" ? <Moon size={22} /> : <Sun size={22} />}
                    <span>
                      {value === "dark"
                        ? uiText("account:dark")
                        : uiText("account:light")}
                    </span>
                    {theme === value && <Check size={16} />}
                  </button>
                ))}
              </div>
              <label className="account-language">
                {uiText("account:language")}
                <LanguageSelect />
              </label>
            </>
          )}
        </section>
      </div>
    </Modal>
  );
}
