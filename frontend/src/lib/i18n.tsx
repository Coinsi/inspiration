import { useEffect, useState, type ReactNode } from "react";
import { I18nextProvider, useTranslation } from "react-i18next";
import { currentLanguage, i18n, languages, languageStorageKey, reflectDocumentMessages, selectLanguage, storedLanguage } from "./localization";

export type { Lang } from "./localization";

export function I18nProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(() => currentLanguage() === storedLanguage());
  useEffect(() => {
    let mounted = true;
    const reflect = () => {
      const lang = currentLanguage();
      if (typeof document !== "undefined") {
        document.documentElement.setAttribute?.("data-app-language", lang);
        document.documentElement.lang = languages[lang].tag;
        document.documentElement.dir = languages[lang].dir;
        reflectDocumentMessages();
      }
      try { localStorage.setItem(languageStorageKey, lang); } catch { /* storage may be disabled */ }
    };
    const restore = () => {
      void selectLanguage(storedLanguage()).then(reflect, reflect).finally(() => {
        if (mounted) setReady(true);
      });
    };
    const syncTab = (event: StorageEvent) => { if (event.key === languageStorageKey || event.key === null) restore(); };
    i18n.on("languageChanged", reflect);
    restore();
    if (typeof window !== "undefined") window.addEventListener?.("storage", syncTab);
    return () => {
      mounted = false;
      i18n.off("languageChanged", reflect);
      if (typeof window !== "undefined") window.removeEventListener?.("storage", syncTab);
    };
  }, []);
  if (!ready) return null;
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

export function useI18n() {
  const { t } = useTranslation(undefined, { i18n, useSuspense: false });
  return { lang: currentLanguage(), setLang: selectLanguage, t };
}
