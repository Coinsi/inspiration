import { currentLanguage, message as uiText, type Lang } from "./localization";
import { fetchApi, api, ApiError } from "./api";

export interface AuthProviders {
  registration_enabled: boolean;
  providers: { id: string; name: string; registration_enabled: boolean }[];
}

export interface GoogleAuthResult {
  access_token: string;
  next: string;
  linked: boolean;
}

interface DesktopGoogleAuth {
  googleSignIn: (next: string, language: string) => Promise<
    (GoogleAuthResult & { linked: false }) | { error: string }
  >;
  cancelGoogleSignIn: () => Promise<void>;
}

declare global {
  interface Window {
    inspirationDesktop?: DesktopGoogleAuth;
  }
}

export function getDesktopGoogleAuth(): DesktopGoogleAuth | undefined {
  const bridge = typeof window === "undefined" ? undefined : window.inspirationDesktop;
  return typeof bridge?.googleSignIn === "function" && typeof bridge.cancelGoogleSignIn === "function"
    ? bridge
    : undefined;
}

function localizedGoogleError(code: string) {
  return new ApiError(code, googleAuthError(code, currentLanguage()));
}

async function requireDesktopGoogleSupport(signal?: AbortSignal): Promise<void> {
  try {
    const timeout = AbortSignal.timeout(12_000);
    const response = await fetchApi("/api/v1/auth/google/desktop/capabilities", {
      method: "GET", credentials: "omit", cache: "no-store", redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 404 || response.status === 405)
      throw localizedGoogleError("google_desktop_server_outdated");
    if (!response.ok)
      throw localizedGoogleError("google_desktop_unavailable");
    const support = await response.json().catch(() => null);
    if (!support || !Number.isInteger(support.protocol) || typeof support.enabled !== "boolean")
      throw localizedGoogleError("google_desktop_server_outdated");
    if (support.protocol !== 1)
      throw localizedGoogleError("google_desktop_update_required");
    if (!support.enabled) throw localizedGoogleError("google_unavailable");
  } catch (error) {
    if (signal?.aborted) throw localizedGoogleError("google_cancelled");
    if (error instanceof ApiError) throw error;
    throw localizedGoogleError("google_network_error");
  }
}

export async function startDesktopGoogleAuth(next: string, language: string, signal?: AbortSignal): Promise<GoogleAuthResult> {
  const bridge = getDesktopGoogleAuth();
  if (!bridge) throw localizedGoogleError("google_desktop_unavailable");
  await requireDesktopGoogleSupport(signal);
  // A cancellation during the probe must not start a native attempt afterward.
  if (signal?.aborted) throw localizedGoogleError("google_cancelled");
  let result;
  try {
    result = await bridge.googleSignIn(safeAuthNext(next), language);
  } catch {
    throw localizedGoogleError("google_desktop_unavailable");
  }
  if (result && "error" in result) throw localizedGoogleError(result.error);
  if (!result || typeof result.access_token !== "string" || !result.access_token || typeof result.next !== "string" || result.linked !== false)
    throw localizedGoogleError("google_desktop_unavailable");
  return { ...result, next: safeAuthNext(result.next) };
}

export async function cancelDesktopGoogleAuth(): Promise<void> {
  await getDesktopGoogleAuth()?.cancelGoogleSignIn();
}

type GoogleAuthMode = "login" | "link";
const ATTEMPT_KEY = "inspiration_google_attempt";
let exchangePromise: Promise<GoogleAuthResult> | undefined;

// Match the registered admin screens only. AdminShell checks access after login.
const adminDestinations = new Set([
  "/admin",
  "/admin/trends",
  "/admin/users",
  "/admin/projects",
  "/admin/tasks",
  "/admin/cases",
  "/admin/channels",
  "/admin/models",
  "/admin/billing",
  "/admin/quotas",
  "/admin/website",
  "/admin/announcements",
  "/admin/creative",
  "/admin/blog",
  "/admin/system",
  "/admin/connections",
  "/admin/audit",
]);

/** Keep login destinations on the existing protected routes, even after URL normalization. */
export function safeAuthNext(requested: string | null | undefined): string {
  if (!requested || !requested.startsWith("/") || requested.startsWith("//") || /[\\\u0000-\u001f]/.test(requested))
    return "/projects";
  try {
    const url = new URL(requested, "https://inspiration.invalid");
    if (url.origin !== "https://inspiration.invalid") return "/projects";
    if (url.pathname.startsWith("/admin/")) url.pathname = url.pathname.replace(/\/$/, "");
    if (
      !/^\/(?:projects(?:\/|$)|creative$|oauth\/consent$|account\/connections$|billing$)/.test(url.pathname) &&
      !adminDestinations.has(url.pathname) &&
      !/^\/admin\/blog\/[\w-]+$/.test(url.pathname)
    )
      return "/projects";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/projects";
  }
}

export function getGoogleAttempt(): { next: string; mode: GoogleAuthMode } {
  try {
    const attempt = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) || "null");
    return {
      next: safeAuthNext(attempt?.next),
      mode: attempt?.mode === "link" ? "link" : "login",
    };
  } catch {
    return { next: "/projects", mode: "login" };
  }
}

export function clearGoogleAttempt() {
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch {
    // Storage is optional; the server holds the authenticated return destination.
  }
}

export async function startGoogleAuth(next: string, mode: GoogleAuthMode = "login") {
  const destination = safeAuthNext(next);
  const result = await api.post<{ authorization_url: string }>("/auth/google/start", {
    next: destination,
    mode,
  });
  const url = new URL(result.authorization_url);
  if (url.origin !== "https://accounts.google.com" || url.username || url.password)
    throw localizedGoogleError("google_unavailable");
  try {
    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ next: destination, mode }));
  } catch {
    // Do not prevent sign-in when the browser disables session storage.
  }
  exchangePromise = undefined;
  window.location.assign(url.href);
}

/** One exchange per document load: StrictMode and remounts share the single-use cookie result. */
export function exchangeGoogleSession(): Promise<GoogleAuthResult> {
  exchangePromise ??= api.post<GoogleAuthResult>("/auth/google/exchange");
  return exchangePromise;
}

export function googleAuthError(error: unknown, locale: Lang): string {
  const code = error instanceof ApiError ? error.code : typeof error === "string" ? error : "";
  const messages: Record<string, string> = {
    google_cancelled: uiText("account:googleSignInWasCancelledTryAgainOrUseAnother", { lng: locale }),
    google_unavailable: uiText("account:googleSignInIsUnavailableTryAgainLaterOrUse", { lng: locale }),
    google_desktop_timeout: uiText("account:browserAuthorizationTimedOutStartGoogleSignInAgain", { lng: locale }),
    google_desktop_unavailable: uiText("account:desktopSignInIsUnavailableTryAgainOrUseYour", { lng: locale }),
    google_desktop_server_outdated: uiText("account:theServerDoesNotSupportDesktopGoogleSignInYet", { lng: locale }),
    google_desktop_update_required: uiText("account:thisClientIsNotCompatibleWithTheServerSGoogle", { lng: locale }),
    google_state_invalid: uiText("account:thisAuthorizationExpiredOrCouldNotBeVerifiedStartGoogle", { lng: locale }),
    google_token_invalid: uiText("account:weCouldNotVerifyYourGoogleIdentityPleaseSignIn", { lng: locale }),
    google_network_error: uiText("account:weCouldNotReachGoogleCheckYourConnectionAndTry", { lng: locale }),
    google_registration_disabled: uiText("account:googleRegistrationIsClosedIfYouHaveAnAccountSign", { lng: locale }),
    google_email_unverified: uiText("account:verifyYourEmailWithGoogleThenSignInAgain", { lng: locale }),
    google_email_conflict: uiText("account:anAccountAlreadyUsesThisEmailSignInToThat", { lng: locale }),
    google_identity_conflict: uiText("account:thisGoogleAccountIsAlreadyConnectedToAnotherUserChoose", { lng: locale }),
    google_account_disabled: uiText("account:thisAccountIsDisabledPleaseContactAnAdministrator", { lng: locale }),
    google_session_expired: uiText("account:yourSessionExpiredSignInAgainBeforeConnectingGoogle", { lng: locale }),
    google_exchange_invalid: uiText("account:thisSignInHasExpiredOrWasAlreadyCompletedStart", { lng: locale }),
    TOO_MANY_ATTEMPTS: uiText("account:tooManyAttemptsPleaseTryAgainLater", { lng: locale }),
    UNAUTHORIZED: uiText("account:yourSessionExpiredPleaseSignInAgain", { lng: locale }),
    FORBIDDEN: uiText("account:googleSignInCouldNotBeCompletedPleaseSignIn", { lng: locale }),
  };
  return messages[code] ?? (uiText("account:googleSignInDidNotFinishTryAgainOrSign", { lng: locale }));
}
