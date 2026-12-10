import { useI18n } from "@/lib/i18n";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api, clearToken, getToken, setToken, type Me } from "./api";
import { useQueryClient } from "@tanstack/react-query";
import { exchangeGoogleSession, startDesktopGoogleAuth, type GoogleAuthResult } from "./google-auth";

interface AuthState {
  me: Me | null;
  loading: boolean;
  login: (email: string, password: string, signal?: AbortSignal) => Promise<void>;
  completeGoogleLogin: () => Promise<Pick<GoogleAuthResult, "next" | "linked">>;
  loginWithDesktopGoogle: (next: string, language: string, signal: AbortSignal) => Promise<string>;
  logout: () => Promise<void>;
  logoutError: string;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { t: uiText } = useI18n();
  const queryClient = useQueryClient();
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [logoutError, setLogoutError] = useState("");
  const googleCompletion = useRef<Promise<Pick<GoogleAuthResult, "next" | "linked">> | null>(null);

  const refresh = useCallback(async () => {
    const requestedToken = getToken();
    if (!requestedToken) {
      setMe(null);
      setLoading(false);
      return;
    }
    try {
      const result = await api.get<Me>("/me");
      if (getToken() === requestedToken) setMe(result);
    } catch {
      if (!getToken() || getToken() === requestedToken) {
        clearToken();
        setMe(null);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const acceptSession = useCallback(async (accessToken: string, session?: Me, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    setToken(accessToken);
    setMe(null);
    // Keep the sign-in controls available while a sign-in attempt can still be cancelled.
    if (!signal) queryClient.clear();
    const cancel = () => {
      if (getToken() === accessToken) {
        clearToken();
        setMe(null);
      }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = session ?? await api.get<Me>("/me", signal ? { signal } : undefined);
      signal?.throwIfAborted();
      if (getToken() !== accessToken) throw new Error("Session changed while signing in");
      if (signal) queryClient.clear();
      setMe(result);
      setLogoutError("");
    } catch (error) {
      if (getToken() === accessToken) {
        clearToken();
        setMe(null);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      setLoading(false);
    }
  }, [queryClient]);

  const completeGoogleLogin = useCallback(() => {
    googleCompletion.current ??= exchangeGoogleSession().then(async (result) => {
      await acceptSession(result.access_token);
      return { next: result.next, linked: result.linked };
    });
    return googleCompletion.current;
  }, [acceptSession]);

  const loginWithDesktopGoogle = useCallback(async (next: string, language: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const result = await startDesktopGoogleAuth(next, language, signal);
    signal.throwIfAborted();
    await acceptSession(result.access_token, undefined, signal);
    return result.next;
  }, [acceptSession]);

  async function login(email: string, password: string, signal?: AbortSignal) {
    const { access_token, me: session } = await api.post<{ access_token: string; me?: Me }>(
      "/auth/login",
      {
        email: email.trim(),
        password,
      },
      { signal },
    );
    await acceptSession(access_token, session, signal);
    // Start the landing data request without delaying sign-in or navigation.
    void queryClient.prefetchQuery({
      queryKey: ["projects"], queryFn: () => api.get("/projects"), staleTime: 30_000, retry: false,
    });
  }

  async function logout() {
    setLogoutError("");
    try {
      await api.post("/auth/logout");
      clearToken();
      setMe(null);
      queryClient.clear();
    } catch {
      if (!getToken()) setMe(null);
      else
        setLogoutError(
          uiText("account:exitIsIncompletePleaseCheckTheNetworkAndTry"),
        );
    }
  }

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <AuthContext.Provider
      value={{ me, loading, login, completeGoogleLogin, loginWithDesktopGoogle, logout, logoutError, refresh }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  useI18n();
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
