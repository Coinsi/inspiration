import { useState } from "react";
import { Languages } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { languages } from "@/lib/localization";
import { SelectField } from "./select-field";

const options = Object.entries(languages).map(([value, locale]) => ({
  value,
  label: locale.name,
  lang: locale.tag,
  keywords: locale.tag,
}));

export function LanguageSelect({ className, compact = false }: { className?: string; compact?: boolean }) {
  const { t, lang, setLang } = useI18n();
  const [failed, setFailed] = useState(false);
  const choose = async (value: string) => {
    setFailed(false);
    try { await setLang(value); }
    catch { setFailed(true); }
  };
  const label = t("shell.language");
  return (
    <>
      <SelectField
        className={className}
        value={lang}
        label={label}
        title={label}
        options={options}
        triggerContent={compact ? <Languages size={18} aria-hidden="true" /> : undefined}
        menuAlign={compact ? "end" : "start"}
        menuWidth={compact ? 200 : undefined}
        onChange={choose}
      />
      {failed && <span role="alert">{t("languageLoadFailed")}</span>}
    </>
  );
}
