import { createContext, lazy, Suspense, useCallback, useContext, useState, type ReactNode } from "react";

const ToastList = lazy(() => import("./toast-list"));
type Kind = "success" | "error" | "info";
export interface Toast {
  id: number;
  kind: Kind;
  msg: string;
}

const ToastContext = createContext<{ push: (msg: string, kind?: Kind) => void } | null>(null);
let seq = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((msg: string, kind: Kind = "info") => {
    const id = seq++;
    setToasts(items => [...items, { id, kind, msg }]);
  }, []);

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      {toasts.length > 0 && (
        <Suspense fallback={null}>
          <ToastList toasts={toasts} dismiss={id => setToasts(items => items.filter(item => item.id !== id))} />
        </Suspense>
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within ToastProvider");
  return ctx;
}
