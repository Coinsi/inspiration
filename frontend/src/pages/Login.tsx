import {
  ArrowRight,
  Clapperboard,
  Eye,
  EyeOff,
  Languages,
  Loader2,
  LockKeyhole,
  Mail,
  Moon,
  Sun,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";
import { LoginBackground } from "@/components/LoginBackground";
import { preloadEntry } from "@/lib/preload-entry";
import { GoogleAuthButton } from "@/components/GoogleAuthButton";
import { cancelDesktopGoogleAuth, getDesktopGoogleAuth, googleAuthError, safeAuthNext, startGoogleAuth, type AuthProviders } from "@/lib/google-auth";

export default function Login() {
  const { login, loginWithDesktopGoogle } = useAuth();
  const location = useLocation();
  const registering = location.pathname === "/register";
  const requestedPath = new URLSearchParams(location.search).get("next") || "";
  const returnPath = safeAuthNext(requestedPath);
  const enteringAdmin = returnPath.startsWith("/admin/");
  const [email, setEmail] = useState("");
  const { t, lang, setLang } = useI18n(),
    zh = lang === "zh";
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [passwordBusy, setBusy] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  const desktopAttempt = useRef<AbortController | null>(null);
  const desktopGoogle = !!getDesktopGoogleAuth();
  const busy = passwordBusy || googleBusy;
  const providers = useQuery({
    queryKey: ["auth-providers"],
    queryFn: () => api.get<AuthProviders>("/auth/providers"),
    staleTime: 60_000,
    retry: 1,
  });
  const google = providers.data?.providers.find((provider) => provider.id === "google");
  const showGoogle = google && (!registering || google.registration_enabled);

  useEffect(() => {
    setGoogleBusy(false);
    return () => {
      const attempt = desktopAttempt.current;
      if (!attempt) return;
      desktopAttempt.current = null;
      attempt.abort();
      void cancelDesktopGoogleAuth().catch(() => {});
    };
  }, [location.key]);

  function cancelGoogleLogin() {
    const attempt = desktopAttempt.current;
    if (!attempt) return;
    desktopAttempt.current = null;
    attempt.abort();
    setGoogleBusy(false);
    setError(googleAuthError("google_cancelled", zh));
    void cancelDesktopGoogleAuth().catch(() => {});
  }

  async function signInWithGoogle() {
    if (busy || desktopAttempt.current) return;
    setGoogleBusy(true);
    setError(null);
    if (desktopGoogle) {
      const attempt = new AbortController();
      desktopAttempt.current = attempt;
      try {
        const next = await loginWithDesktopGoogle(returnPath, zh ? "zh" : "en", attempt.signal);
        if (desktopAttempt.current !== attempt || attempt.signal.aborted) return;
        desktopAttempt.current = null;
        navigate(safeAuthNext(next), { replace: true });
      } catch (reason) {
        if (desktopAttempt.current === attempt && !attempt.signal.aborted)
          setError(googleAuthError(reason, zh));
      } finally {
        if (desktopAttempt.current === attempt) {
          desktopAttempt.current = null;
          setGoogleBusy(false);
        }
      }
      return;
    }
    try {
      await startGoogleAuth(returnPath);
    } catch (reason) {
      setError(googleAuthError(reason, zh));
      setGoogleBusy(false);
    }
  }
  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !email.trim() || !password) return;
    if (registering && new TextEncoder().encode(password).length > 72) {
      setError(zh ? "密码不能超过72字节" : "Password must not exceed 72 bytes");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (registering)
        await api.post("/auth/register", {
          email: email.trim(),
          password,
        });
      await login(email.trim(), password);
      navigate(returnPath, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("login.failed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login-scene">
      <section
        className="login-art"
        aria-label={zh ? "创作灵感" : "Creative inspiration"}
      >
        <LoginBackground />
        <div className="login-brand">
          <span className="studio-brand-mark">
            <Clapperboard size={23} />
          </span>
          <span>
            Inspiration
            <span className="block text-[10px] font-normal tracking-[.24em] text-white/60">
              {t("login.studio")}
            </span>
          </span>
        </div>
        <div className="login-story">
          <p className="text-[11px] tracking-[.24em] text-white/60">
            {t("login.storyEyebrow")}
          </p>
          <h1>
            {zh ? (
              <>
                让脑海中的画面，
                <br />
                成为你的作品。
              </>
            ) : (
              <>
                Bring your imagination
                <br />
                into the frame.
              </>
            )}
          </h1>
          <p>
            {zh
              ? "从一个想法，到一个完整的故事。"
              : "From the first idea to a story of your own."}
            <br />
            {zh
              ? "在这里，开始你的下一场创作。"
              : "Your next creative chapter starts here."}
          </p>
          <div className="login-frame-line">
            <span>INSPIRATION</span>
            <span />
            <span>{zh ? "让灵感开始流动" : "LET YOUR IDEAS FLOW"}</span>
          </div>
        </div>
      </section>
      <section className="login-pane">
        <div className="login-appearance" role="group" aria-label={t("login.appearance")}>
          <Link to="/" className="login-home-link">
            {t("login.home")}
          </Link>
          <button
            type="button"
            onClick={() => setLang(zh ? "en" : "zh")}
            className="studio-icon-button login-language-button"
            aria-label={`${t("login.languageName")} · ${t("login.switchLanguage")}`}
            title={t("login.switchLanguage")}
          >
            <Languages size={18} aria-hidden="true" />
            <span>{t("login.languageName")}</span>
          </button>
          <button
            type="button"
            onClick={toggle}
            className="studio-icon-button"
            aria-label={t(theme === "dark" ? "login.switchToLight" : "login.switchToDark")}
            title={t(theme === "dark" ? "login.switchToLight" : "login.switchToDark")}
          >
            {theme === "dark" ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
          </button>
        </div>
        <div className="login-form-wrap">
          <p className="text-[11px] tracking-[.2em] text-faint">
            {t("login.welcome")}
          </p>
          <h2>
            {registering
              ? zh
                ? "开始你的创作之旅"
                : "Create your account"
              : enteringAdmin
                ? zh
                  ? "登录平台管理"
                  : "Sign in to platform administration"
                : zh
                  ? "回到创作现场"
                  : "Back to your studio"}
          </h2>
          <p className="mt-3 text-sm text-muted-foreground">
            {enteringAdmin
              ? zh
                ? "请使用平台管理员账号登录，登录后会直接进入官网管理。"
                : "Sign in with a platform administrator account to manage the website."
              : zh
                ? "你的故事、素材与灵感，都在这里。"
                : "Your stories, references and ideas are waiting."}
          </p>
          {error && (
            <p role="alert" className="mt-5 rounded-lg border border-danger/20 bg-danger/10 p-3 text-sm text-danger">
              {error}
            </p>
          )}
          {showGoogle && (
            <div className="login-google">
              <GoogleAuthButton loading={googleBusy} disabled={busy} onClick={() => void signInWithGoogle()}>
                {registering ? (zh ? "使用 Google 注册" : "Sign up with Google") : (zh ? "使用 Google 登录" : "Sign in with Google")}
              </GoogleAuthButton>
              {desktopGoogle && googleBusy && (
                <div className="mt-3 text-sm text-muted-foreground">
                  <p role="status">
                    {zh ? "请在浏览器中完成 Google 登录，完成后会自动返回客户端。" : "Complete Google sign-in in your browser. You will return to the app automatically."}
                  </p>
                  <Button type="button" variant="ghost" className="mt-2" onClick={cancelGoogleLogin}>
                    {zh ? "取消登录" : "Cancel sign-in"}
                  </Button>
                </div>
              )}
              <div className="login-google-divider">
                {zh ? "或使用邮箱和密码" : "or use your email and password"}
              </div>
            </div>
          )}
          {providers.isError && (
            <p className="mt-4 text-xs text-muted-foreground" role="status">
              {zh ? "暂时无法加载其他登录方式。" : "Other sign-in methods could not be loaded. "}
              <button type="button" className="ml-1 underline" disabled={busy || providers.isFetching} onClick={() => void providers.refetch()}>
                {zh ? "重试" : "Retry"}
              </button>
            </p>
          )}
          <form onSubmit={onSubmit} className="mt-9 space-y-5">
            <div>
              <label htmlFor="login-email" className="login-label">
                {t("login.email")}
              </label>
              <div className="login-field">
                <Mail size={17} />
                <input
                  id="login-email"
                  onFocus={() => preloadEntry(returnPath)}
                  type="email"
                  autoComplete="email"
                  maxLength={254}
                  required
                  disabled={busy}
                  placeholder={t("login.email")}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
            </div>
            <div>
              <label htmlFor="login-password" className="login-label">
                {t("login.password")}
              </label>
              <div className="login-field">
                <LockKeyhole size={17} />
                <input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={
                    registering ? "new-password" : "current-password"
                  }
                  aria-describedby={registering ? "password-guidance" : undefined}
                  minLength={registering ? 8 : undefined}
                  maxLength={registering ? 72 : undefined}
                  required
                  disabled={busy}
                  placeholder={t("login.password")}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={
                    zh
                      ? showPassword
                        ? "隐藏密码"
                        : "显示密码"
                      : showPassword
                        ? "Hide password"
                        : "Show password"
                  }
                  aria-pressed={showPassword}
                  className="studio-icon-button"
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {registering && (
                <p id="password-guidance" className="mt-2 text-xs text-muted-foreground">
                  {zh ? "密码至少8位。" : "At least 8 characters."}
                </p>
              )}
            </div>
            <Button
              type="submit"
              className="login-submit w-full"
              disabled={busy || !email.trim() || !password}
            >
              {passwordBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {passwordBusy
                ? registering ? (zh ? "正在创建账户…" : "Creating account…") : t("login.submitting")
                : registering
                  ? zh
                    ? "创建账户并开始创作"
                    : "Create account"
                  : enteringAdmin
                    ? zh
                      ? "登录并进入管理端"
                      : "Sign in to administration"
                    : zh
                      ? "进入工作台"
                      : "Enter your studio"}
              {!passwordBusy && <ArrowRight size={17} />}
            </Button>
          </form>
          <p className="mt-6 text-sm text-muted-foreground">
            {registering
              ? zh
                ? "已有账户？"
                : "Already have an account? "
              : zh
                ? "还没有账户？"
                : "New here? "}
            <Link
              className="ml-2 text-foreground underline underline-offset-4"
              to={`${registering ? "/login" : "/register"}?next=${encodeURIComponent(returnPath)}`}
              onClick={() => {
                setError(null);
                setPassword("");
                setShowPassword(false);
              }}
            >
              {registering
                ? zh
                  ? "返回登录"
                  : "Sign in"
                : zh
                  ? "创建账户"
                  : "Create account"}
            </Link>
          </p>
          {!registering && import.meta.env.DEV && (
            <div className="login-demo">
              <span>{zh ? "体验账号" : "DEMO ACCOUNT"}</span>
              <p>{t("login.demo")}</p>
            </div>
          )}
        </div>
        <p className="login-footer">
          INSPIRATION <span>·</span>{" "}
          {zh ? "把灵感，变成作品" : "MAKE YOUR IDEAS REAL"}
        </p>
      </section>
    </main>
  );
}
