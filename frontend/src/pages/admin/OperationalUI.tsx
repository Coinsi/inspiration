import { useRef } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import { message } from "@/lib/localization";
import { amount } from "./shared";
import { useAdminAccess } from "./access";

// Reuse a key after a transport failure, but never after the payload has changed.
export function useRequestKey() {
  const last = useRef<{ data: string; key: string }>();
  return (payload: object) => {
    const data = JSON.stringify(payload);
    if (last.current?.data !== data) last.current = { data, key: crypto.randomUUID() };
    return last.current.key;
  };
}

export function duration(seconds?: number | null) {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const [unit, divisor] =
    seconds >= 86400
      ? ["days", 86400]
      : seconds >= 3600
        ? ["hours", 3600]
        : seconds >= 60
          ? ["minutes", 60]
          : ["seconds", 1];
  return message("administration:ops." + unit, {
    value: amount(Math.max(0, seconds) / Number(divisor)),
  });
}

export function ratio(value: number, total: number) {
  return total > 0 ? amount((100 * value) / total) + "%" : "—";
}

export function MorePager({
  offset,
  more,
  onPage,
  size = 20,
}: {
  offset: number;
  more: boolean;
  onPage: (n: number) => void;
  size?: number;
}) {
  const { t } = useI18n();
  if (!offset && !more) return null;
  return (
    <nav className="ops-pages">
      <Button variant="ghost" disabled={!offset} onClick={() => onPage(Math.max(0, offset - size))}>
        <ChevronLeft size={14} />
        {t("administration:ops.previous")}
      </Button>
      <span>{Math.floor(offset / size) + 1}</span>
      <Button variant="ghost" disabled={!more} onClick={() => onPage(offset + size)}>
        {t("administration:ops.next")}
        <ChevronRight size={14} />
      </Button>
    </nav>
  );
}

export function CaseLinks({ kind, id, review = false }: { kind: string; id: string; review?: boolean }) {
  const { t } = useI18n();
  const { cases, superAdmin } = useAdminAccess();
  if (review && !superAdmin) return null;
  const base = "/admin/cases?view=all&target_id=" + encodeURIComponent(id);
  return (
    <>
      {cases && (
        <Link
          className="admin-text-link"
          to={base + "&new=" + encodeURIComponent(kind) + (review ? "&category=review" : "")}
        >
          <Plus size={14} />
          {t(review ? "administration:ops.newReview" : "administration:ops.openCase")}
        </Link>
      )}
      <Link className="admin-text-link" to={base}>
        {t("administration:ops.relatedCases")}
      </Link>
    </>
  );
}
