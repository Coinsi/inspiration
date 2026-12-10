import type { ReactNode } from "react";
import { Moon, Sun } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";
import { LanguageSelect } from "./ui/language-select";

export function AppearanceControls() {
  const { t } = useI18n();
  const { theme, toggle } = useTheme();
  const label = theme === "dark" ? t("shell.switchToLight") : t("shell.switchToDark");
  const ThemeIcon = theme === "dark" ? Sun : Moon;

  return (
    <div className="appearance-controls" role="group" aria-label={t("shell.appearance")}>
      <button type="button" className="appearance-action" onClick={toggle} title={label} aria-label={label}>
        <ThemeIcon size={18} aria-hidden="true" />
      </button>
      <LanguageSelect compact className="appearance-action" />
    </div>
  );
}

/** Full-page states without a navigation bar keep the same actions in the corner. */
export function StandaloneAppearance({ children }: { children?: ReactNode }) {
  return (
    <div className="standalone-header-actions">
      {children}
      <AppearanceControls />
    </div>
  );
}
