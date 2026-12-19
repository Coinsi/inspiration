import { useState } from "react";
import { Plus, Undo2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useToast } from "@/components/ui/toast";

export function ShotColors({ colors, direction, change }: {
  colors: string[]; direction: string; change: (value: string) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [hovered, setHovered] = useState("");
  if (!colors.length) return null;
  const line = "\n" + t("cinema:paletteLine", { list: colors.join("  ") });
  const written = direction.endsWith(line);
  const exceeds = !written && direction.length + line.length > 1000;
  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      toast.push(t("cinema:colorCopied", { code }), "success");
    } catch {
      toast.push(t("cinema:copyColorManual", { code }), "info");
    }
  }
  return <div className="study-colors">
    <div>
      <span>{hovered || t("cinema:studyPalette")}</span>
      <button type="button" disabled={!direction.trim() || exceeds}
        title={exceeds ? t("cinema:paletteTooLong") : t("cinema:paletteHint")}
        onClick={() => change(written ? direction.slice(0, -line.length) : direction + line)}>
        {written ? <Undo2 size={12} /> : <Plus size={12} />}
        {t(written ? "cinema:removePalette" : "cinema:usePalette")}
      </button>
    </div>
    <div role="group" aria-label={t("cinema:studyPalette")}>
      {colors.map(code => <button key={code} type="button" style={{ backgroundColor: code }}
        aria-label={t("cinema:copyColor", { code })} title={t("cinema:copyColor", { code })}
        onFocus={() => setHovered(code)} onMouseEnter={() => setHovered(code)}
        onBlur={() => setHovered("")} onMouseLeave={() => setHovered("")}
        onClick={() => void copy(code)} />)}
    </div>
  </div>;
}
