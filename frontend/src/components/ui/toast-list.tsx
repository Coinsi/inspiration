import * as ToastPrimitive from "@radix-ui/react-toast";
import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { Toast } from "./toast";

const kinds = {
  success: { icon: CircleCheck, color: "text-success" },
  error: { icon: CircleAlert, color: "text-danger" },
  info: { icon: Info, color: "text-info" },
};
export default function ToastList({ toasts, dismiss }: { toasts: Toast[]; dismiss: (id: number) => void }) {
  const zh = useI18n().lang === "zh";
  return (
    <ToastPrimitive.Provider label={zh ? "通知" : "Notification"}>
      {toasts.map(({ id, kind, msg }) => {
        const { icon: Icon, color } = kinds[kind];
        return (
          <ToastPrimitive.Root key={id} duration={kind === "error" ? 9000 : 5000}
            type={kind === "error" ? "foreground" : "background"}
            onOpenChange={open => {
              if (!open) dismiss(id);
            }}
            className="studio-toast flex items-start gap-2.5 rounded-xl border bg-card p-3 text-sm shadow-lg">
            <Icon size={18} className={`mt-0.5 shrink-0 ${color}`} aria-hidden />
            <ToastPrimitive.Description className="min-w-0 flex-1 self-center [overflow-wrap:anywhere]">
              {msg}
            </ToastPrimitive.Description>
            <ToastPrimitive.Close aria-label={zh ? "关闭通知" : "Dismiss notification"}
              className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-elevated">
              <X size={15} />
            </ToastPrimitive.Close>
          </ToastPrimitive.Root>
        );
      })}
      <ToastPrimitive.Viewport label={zh ? "通知（{hotkey}）" : "Notifications ({hotkey})"}
        className="studio-toast-viewport fixed z-[130] flex max-h-[50dvh] w-80 max-w-[calc(100vw-32px)] flex-col gap-2 overflow-y-auto" />
    </ToastPrimitive.Provider>
  );
}
