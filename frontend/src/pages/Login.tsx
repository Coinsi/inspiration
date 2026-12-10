import { message as uiText } from "@/lib/localization";
import { LanguageSelect } from "@/components/ui/language-select";
import {
  ArrowRight,
  Clapperboard,
  Eye,
  EyeOff,
  Loader2,
  LockKeyhole,
  Mail,
  Moon,
  Sun,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { newPasswordLengthError } from "@/lib/password-length";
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
  const registeredEmail: string | undefined = location.state?.registeredEmail;
  const [email, setEmail] = useState(registeredEmail ?? "");
  const { t, lang } = useI18n(),
    locale = lang;
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [passwordLengthInvalid, setPasswordLengthInvalid] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const passwordAttempt = useRef<AbortController | null>(null);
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
    if (error && !busy) errorMessage.current?.focus();
  }, [error, busy]);

  useLayoutEffect(() => {
    setGoogleBusy(false);
    setBusy(false);
    return () => {
      passwordAttempt.current?.abort();
      passwordAttempt.current = null;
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
    setError(googleAuthError("google_cancelled", locale));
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
        const next = await loginWithDesktopGoogle(returnPath, uiText("account:en"), attempt.signal);
        if (desktopAttempt.current !== attempt || attempt.signal.aborted) return;
        desktopAttempt.current = null;
        navigate(safeAuthNext(next), { replace: true });
      } catch (reason) {
        if (desktopAttempt.current === attempt && !attempt.signal.aborted)
          setError(googleAuthError(reason, locale));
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
      setError(googleAuthError(reason, locale));
      setGoogleBusy(false);
    }
  }
  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || passwordAttempt.current || !email.trim() || !password) return;
    if (registering && newPasswordLengthError(password, locale)) {
      setError(null);
      setPasswordLengthInvalid(true);
      passwordInput.current?.focus();
      return;
    }
    const attempt = new AbortController();
    passwordAttempt.current = attempt;
    let created = false;
    setBusy(true);
    setError(null);
    try {
      if (registering) {
        await api.post("/auth/register", {
          email: email.trim(),
          password,
        }, { signal: attempt.signal });
        created = true;
      }
      if (passwordAttempt.current !== attempt) return;
      await login(email.trim(), password, attempt.signal);
      if (passwordAttempt.current === attempt) navigate(returnPath, { replace: true });
    } catch (err) {
      if (passwordAttempt.current !== attempt) return;
      if (created) {
        setShowPassword(false);
        navigate(`/login?next=${encodeURIComponent(returnPath)}`, {
          replace: true, state: { registeredEmail: email.trim() },
        });
      }
      setError(err instanceof ApiError ? err.message : t("login.failed"));
    } finally {
      if (passwordAttempt.current === attempt) {
        passwordAttempt.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <main className="login-scene">
      <section
        className="login-art"
        aria-label={uiText("account:creativeInspiration")}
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
          <h1>
            {(
              <>{uiText("account:letTheImagesInTheMind")}<br />{uiText("account:becomeYourOwnCreation")}</>
            )}
          </h1>
          <p>
            {uiText("account:fromTheFirstIdeaToAStoryOfYourOwn")}
            <br />
            {uiText("account:yourNextCreativeChapterStartsHere")}
          </p>
        </div>
      </section>
      <section className="login-pane">
        <div className="login-appearance" role="group" aria-label={t("login.appearance")}>
          <Link to="/" className="login-home-link">
            {t("login.home")}
          </Link>
          <LanguageSelect className="login-language-button" />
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
              ? uiText("account:createYourAccount")
              : enteringAdmin
                ? uiText("account:signInToPlatformAdministration")
                : uiText("account:backToYourStudio")}
          </h2>
          <p className="mt-3 text-sm text-muted-foreground">
            {enteringAdmin
              ? uiText("account:signInWithAPlatformAdministratorAccountToManageThe")
              : uiText("account:yourStoriesReferencesAndIdeasAreWaiting")}
          </p>
          {!registering && registeredEmail && (
            <p role="status" className="mt-4 text-sm text-foreground">
              {uiText("account:yourAccountHasBeenCreatedSignInToContinue")}
            </p>
          )}
          {error && (
            <p ref={errorMessage} tabIndex={-1} role="alert" className="mt-5 rounded-lg border border-danger/20 bg-danger/10 p-3 text-sm text-danger">
              {error}
            </p>
          )}
          {showGoogle && (
            <div className="login-google">
              <GoogleAuthButton loading={googleBusy} disabled={busy} onClick={() => void signInWithGoogle()}>
                {registering ? (uiText("account:signUpWithGoogle")) : (uiText("account:signInWithGoogle"))}
              </GoogleAuthButton>
              {desktopGoogle && googleBusy && (
                <div className="mt-3 text-sm text-muted-foreground">
                  <p role="status">
                    {uiText("account:completeGoogleSignInInYourBrowserYouWillReturn")}
                  </p>
                  <Button type="button" variant="ghost" className="mt-2" onClick={cancelGoogleLogin}>
                    {uiText("account:cancelSignIn")}
                  </Button>
                </div>
              )}
              <div className="login-google-divider">
                {uiText("account:orUseYourEmailAndPassword")}
              </div>
            </div>
          )}
          {providers.isError && (
            <p className="mt-4 text-xs text-muted-foreground" role="status">
              {uiText("account:otherSignInMethodsCouldNotBeLoaded")}
              <button type="button" className="ml-1 underline" disabled={busy || providers.isFetching} onClick={() => void providers.refetch()}>
                {uiText("common:retry")}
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
                  ref={passwordInput}
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={
                    registering ? "new-password" : "current-password"
                  }
                  aria-invalid={registering && passwordLengthInvalid || undefined}
                  aria-describedby={registering ? (passwordLengthInvalid ? "password-guidance password-length-error" : "password-guidance") : undefined}
                  minLength={registering ? 8 : undefined}
                  required
                  disabled={busy}
                  placeholder={t("login.password")}
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setPasswordLengthInvalid(false); }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={
                    (showPassword ? uiText("account:hidePassword") : uiText("account:showPassword"))
                  }
                  aria-pressed={showPassword}
                  className="studio-icon-button"
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {registering && passwordLengthInvalid && (
                <p id="password-length-error" role="alert" className="mt-2 text-sm text-danger">
                  {newPasswordLengthError(password, locale)}
                </p>
              )}
              {registering && (
                <p id="password-guidance" className="mt-2 text-xs text-muted-foreground">
                  {uiText("account:atLeast8CharactersUpTo72Utf8Bytes")}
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
                ? registering ? (uiText("account:creatingAccount")) : t("login.submitting")
                : registering
                  ? uiText("account:createAccount")
                  : enteringAdmin
                    ? uiText("account:signInToAdministration")
                    : uiText("account:enterYourStudio")}
              {!passwordBusy && <ArrowRight size={17} />}
            </Button>
          </form>
          <p className="mt-6 text-sm text-muted-foreground">
            {registering
              ? uiText("account:alreadyHaveAnAccount")
              : uiText("account:newHere")}
            <Link
              className="ml-2 text-foreground underline underline-offset-4"
              to={`${registering ? "/login" : "/register"}?next=${encodeURIComponent(returnPath)}`}
              onClick={() => {
                setError(null);
                setPassword("");
                setPasswordLengthInvalid(false);
                setShowPassword(false);
              }}
            >
              {registering
                ? uiText("account:signIn")
                : uiText("account:createAccountLogin")}
            </Link>
          </p>
          {!registering && import.meta.env.DEV && (
            <div className="login-demo">
              <span>{uiText("account:demoAccount")}</span>
              <p>{t("login.demo")}</p>
            </div>
          )}
        </div>
        <p className="login-footer">
          INSPIRATION <span>·</span>{" "}
          {uiText("account:makeYourIdeasReal")}
        </p>
      </section>
    </main>
  );
}
