import { message as uiText } from "@/lib/localization";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { GoogleAuthButton } from "@/components/GoogleAuthButton";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { clearGoogleAttempt, getGoogleAttempt, googleAuthError, safeAuthNext, startGoogleAuth } from "@/lib/google-auth";

export default function GoogleAuthComplete() {
  const { completeGoogleLogin, me } = useAuth();
  const { lang } = useI18n();
  const locale = lang;
  const location = useLocation();
  const navigate = useNavigate();
  const callbackError = new URLSearchParams(location.search).get("error");
  const [error, setError] = useState<unknown>(callbackError || null);
  const [busy, setBusy] = useState(false);
  const [attempt] = useState(getGoogleAttempt);

  useEffect(() => {
    if (callbackError) return;
    let active = true;
    void completeGoogleLogin().then((result) => {
      if (!active) return;
      clearGoogleAttempt();
      navigate(safeAuthNext(result.next), { replace: true });
    }).catch((reason: unknown) => {
      if (active) setError(reason);
    });
    // The shared promise owns the one-time exchange. Cleanup only detaches this view.
    return () => { active = false; };
  }, [callbackError, completeGoogleLogin, navigate]);

  async function retry() {
    if (busy) return;
    setBusy(true);
    try {
      await startGoogleAuth(attempt.next, attempt.mode);
    } catch (reason) {
      setError(reason);
      setBusy(false);
    }
  }

  return (
    <main className="google-auth-complete">
      <section className="google-auth-card" aria-busy={!error || busy}>
        <h1>{error ? (uiText("account:googleSignInDidNotFinish")) : (uiText("account:completingGoogleSignIn"))}</h1>
        {error ? (
          <>
            <p role="alert">{googleAuthError(error, locale)}</p>
            <div className="google-auth-actions">
              <GoogleAuthButton loading={busy} onClick={() => void retry()}>
                {uiText("account:tryGoogleAgain")}
              </GoogleAuthButton>
              <Link className="underline underline-offset-4" to={attempt.mode === "link" && me ? attempt.next : `/login?next=${encodeURIComponent(attempt.next)}`} replace>
                {attempt.mode === "link" && me ? (uiText("account:backToAccountSettings")) : (uiText("account:backToSignIn"))}
              </Link>
            </div>
          </>
        ) : (
          <p role="status" className="flex items-center gap-3 text-muted-foreground">
            <Loader2 size={20} className="animate-spin" />
            {uiText("account:confirmingYourIdentityPleaseWait")}
          </p>
        )}
      </section>
    </main>
  );
}
