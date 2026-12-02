import { StudioSelect } from "@/components/ui/studio-select";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import {
  Camera,
  KeyRound,
  Check,
  Languages,
  LockKeyhole,
  Moon,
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
import "./account-settings.css";

const PersonalModelServices = lazy(() => import("./PersonalModelServices").then(module => ({
  default: module.PersonalModelServices,
})));

export function AccountSettings(props: {
  panel: string | null;
  onSelect: (v: string) => void;
  onClose: () => void;
}) {
  if (
    !["profile", "security", "preferences", "models"].includes(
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
    { lang, setLang } = useI18n(),
    { theme, toggle } = useTheme();
  const zh = lang === "zh",
    confirm = useConfirm();
  const location = useLocation();
  const queryClient = useQueryClient();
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
      title: zh ? "离开并绑定 Google？" : "Leave to connect Google?",
      message: zh ? "未保存的个人设置将丢失。" : "Your unsaved account changes will be lost.",
      confirmText: zh ? "继续绑定" : "Continue",
    }))) return;
    setBusy(true);
    setGoogleBusy(true);
    setError("");
    setNotice("");
    try {
      await startGoogleAuth(location.pathname + location.search + location.hash, "link");
    } catch (reason) {
      setError(googleAuthError(reason, zh));
      setBusy(false);
      setGoogleBusy(false);
    }
  }
  async function close() {
    if (busy) return;
    if (
      dirty &&
      !(await confirm({
        title: zh ? "放弃未保存的修改？" : "Discard unsaved changes?",
        message: zh
          ? "你的个人设置还没有保存。"
          : "Your account changes have not been saved.",
        confirmText: zh ? "放弃修改" : "Discard",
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
      label: zh ? "模型服务" : "Model services",
      icon: KeyRound,
    },
    { key: "profile", label: zh ? "个人资料" : "Profile", icon: UserRound },
    { key: "security", label: zh ? "账户安全" : "Security", icon: LockKeyhole },
    {
      key: "preferences",
      label: zh ? "外观与语言" : "Appearance",
      icon: Languages,
    },
  ];
  return (
    <Modal
      open
      onClose={() => void close()}
      title={zh ? "个人设置" : "Personal settings"}
      width={880}
    >
      <div className="account-settings">
        <nav
          className="account-settings-nav"
          aria-label={zh ? "个人设置分类" : "Settings sections"}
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
        </nav>
        <section className="account-settings-content">
          {panel === "models" && (
            <Suspense fallback={<p role="status">{zh ? "正在读取模型服务…" : "Loading model services…"}</p>}>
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
              <h2>{zh ? "让大家认识你" : "Make yourself at home"}</h2>
              <p className="account-description">
                {zh
                  ? "头像和昵称会展示在你参与的项目中。"
                  : "Your avatar and name appear in your projects."}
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
                    {zh ? "更换头像" : "Change avatar"}
                    <input
                      aria-label={zh ? "上传头像" : "Upload avatar"}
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
                            zh
                              ? "头像大小不能超过5 MB"
                              : "Maximum avatar size is 5 MB",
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
                          zh ? "头像已更新" : "Avatar updated",
                        );
                      }}
                    />
                  </label>
                  <p className="account-hint">
                    JPG / PNG / WebP ·{" "}
                    {zh
                      ? "最大5 MB，居中裁剪为正方形"
                      : "Up to 5 MB, cropped to square"}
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
                          zh ? "已移除头像" : "Avatar removed",
                        )
                      }
                    >
                      {zh ? "移除头像" : "Remove avatar"}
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
                    zh ? "个人资料已保存" : "Profile saved",
                  );
                }}
                className="account-form"
              >
                <label>
                  {zh ? "昵称" : "Display name"}
                  <input
                    required
                    maxLength={128}
                    value={name}
                    disabled={busy}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label>
                  {zh ? "个人简介" : "About you"}
                  <textarea
                    rows={3}
                    maxLength={500}
                    value={bio}
                    disabled={busy}
                    onChange={(e) => setBio(e.target.value)}
                    placeholder={
                      zh
                        ? "你的创作方向、擅长的领域…"
                        : "What do you love creating?"
                    }
                  />
                </label>
                <div>
                  <label>
                    {zh ? "用户名" : "Username"}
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
                      placeholder={zh ? "例如 story_writer" : "e.g. story_writer"}
                      aria-describedby={invalidField === "username" ? "account-username-error account-username-hint" : "account-username-hint"}
                    />
                  </label>
                  {invalidField === "username" && (
                    <p className="account-field-error" id="account-username-error" role="alert">
                      {zh ? "请填写 3–64 个字符的用户名，可用英文字母、数字、下划线、点和连字符。"
                        : "Use 3–64 letters, digits, underscores, dots or hyphens for the username."}
                    </p>
                  )}
                  <p className="account-hint" id="account-username-hint">
                    {zh
                      ? "别人可以用用户名把你添加到项目。登录时请使用注册邮箱。"
                      : "Others can add you to projects with your username. Use your registered email to sign in."}
                  </p>
                </div>
                <div className="account-readonly">
                  <div>
                    <span>{zh ? "注册邮箱" : "Account email"}</span>
                    <strong>{me?.user.email}</strong>
                  </div>
                </div>
                <div className="account-footer">
                  <Button
                    type="submit"
                    disabled={busy || !name.trim() || !profileDirty}
                  >
                    {busy
                      ? zh
                        ? "保存中…"
                        : "Saving…"
                      : zh
                        ? "保存修改"
                        : "Save changes"}
                  </Button>
                </div>
              </form>
            </>
          )}
          {panel === "security" && (
            <>
              <h2>{zh ? "账户安全" : "Account security"}</h2>
              <p className="account-description">
                {zh
                  ? "管理登录密码与已绑定的登录方式。"
                  : "Manage your password and connected sign-in methods."}
              </p>
              {security.isLoading ? (
                <p>{zh ? "正在加载…" : "Loading…"}</p>
              ) : security.error ? (
                <p role="alert">{security.error.message}</p>
              ) : (
                <>
                  {security.data?.has_password === false && (
                    <p className="account-message">
                      {security.data.identities.some((identity) => identity.provider === "google")
                        ? zh
                          ? "此账户使用 Google 登录，没有设置登录密码。请继续使用 Google 登录。"
                          : "This account uses Google and has no password. Continue signing in with Google."
                        : zh
                          ? "此账户使用第三方登录，没有设置登录密码。请继续使用已绑定的登录方式。"
                          : "This account has no password. Continue using the connected sign-in method below."}
                    </p>
                  )}
                  {security.data?.has_password && (
                    <form
                      className="account-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        setError("");
                        setNotice("");
                        if (newPasswordLengthError(password, zh)) {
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
                          zh
                            ? "密码已更新，其他设备需要重新登录"
                            : "Password updated. Other sessions have been signed out.",
                        );
                      }}
                    >
                      <label>
                        {zh ? "当前密码" : "Current password"}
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
                        {zh ? "新密码" : "New password"}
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
                          {newPasswordLengthError(password, zh)}
                        </p>
                      )}
                      <label>
                        {zh ? "确认新密码" : "Confirm new password"}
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
                          {zh ? "两次输入的新密码不一致" : "Passwords do not match"}
                        </p>
                      )}
                      <p className="account-hint">
                        {zh
                          ? "至少 8 个字符，最多 72 字节。修改后，其他设备的登录会失效。"
                          : "At least 8 characters, up to 72 bytes. Other devices will be signed out."}
                      </p>
                      <div className="account-footer">
                        <Button
                          type="submit"
                          disabled={busy || !current || !password || !repeat}
                        >
                          {zh ? "更新密码" : "Update password"}
                        </Button>
                      </div>
                    </form>
                  )}
                  <div className="account-connections">
                    <h3>{zh ? "第三方登录" : "Connected accounts"}</h3>
                    {security.data?.identities.length ? (
                      security.data.identities.map((i) => (
                        <p key={i.id}>
                          {i.provider === "google" ? "Google" : i.provider} · {zh ? "已绑定" : "Connected"}
                        </p>
                      ))
                    ) : (
                      <p className="account-description">
                        {zh
                          ? "尚未绑定第三方账号。"
                          : "No connected accounts yet."}
                      </p>
                    )}
                    {providers.data?.providers.some((provider) => provider.id === "google") && !security.data?.identities.some((identity) => identity.provider === "google") && (
                      <div className="mt-4">
                        <GoogleAuthButton loading={googleBusy} disabled={busy} onClick={() => void connectGoogle()}>
                          {zh ? "绑定 Google" : "Connect Google"}
                        </GoogleAuthButton>
                        <p className="account-hint">
                          {zh ? "绑定后，可以使用 Google 登录此账户。" : "After connecting, you can use Google to sign in to this account."}
                        </p>
                      </div>
                    )}
                    {providers.isError && (
                      <p className="account-hint">
                        {zh ? "暂时无法加载可绑定的账号。" : "Available sign-in methods could not be loaded. "}
                        <button type="button" className="ml-1 underline" disabled={busy || providers.isFetching} onClick={() => void providers.refetch()}>
                          {zh ? "重试" : "Retry"}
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
              <h2>{zh ? "外观与语言" : "Appearance and language"}</h2>
              <p className="account-description">
                {zh
                  ? "自动保存到当前浏览器，在不同项目间共用。"
                  : "Saved in this browser and shared across projects."}
              </p>
              <h3>{zh ? "界面主题" : "Theme"}</h3>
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
                        ? zh
                          ? "深色"
                          : "Dark"
                        : zh
                          ? "浅色"
                          : "Light"}
                    </span>
                    {theme === value && <Check size={16} />}
                  </button>
                ))}
              </div>
              <label className="account-language">
                {zh ? "界面语言" : "Language"}
                <StudioSelect
                  value={lang}
                  onValueChange={(selectedValue) =>
                    setLang(selectedValue as "zh" | "en")
                  }
                >
                  <option value="zh">简体中文</option>
                  <option value="en">English</option>
                </StudioSelect>
              </label>
            </>
          )}
        </section>
      </div>
    </Modal>
  );
}
