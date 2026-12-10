import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { languages } from "@/lib/localization";
import { StudioSelect } from "./studio-select";

export function LanguageSelect({ className }: { className?: string }) {
  const { t, lang, setLang } = useI18n();
  const [failed, setFailed] = useState(false);
  const choose = async (value: string) => {
    setFailed(false);
    try { await setLang(value); }
    catch { setFailed(true); }
  };
  return <><StudioSelect className={className} value={lang} aria-label={t("shell.language")}
    onValueChange={value => void choose(value)}>
    {Object.entries(languages).map(([id, locale]) => <option key={id} value={id} lang={locale.tag}>{locale.name}</option>)}
  </StudioSelect>{failed && <span role="alert">{t("languageLoadFailed")}</span>}</>;
}
