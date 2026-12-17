import { createInstance, type ResourceLanguage } from "i18next";
import languages from "../locales/languages.json";
import { initialResources, loaders } from "../locales/loaders";

export { languages };
export type Lang = keyof typeof languages;
export const defaultLanguage: Lang = "zh";
export const languageStorageKey = "inspiration_lang";

export function resolveLanguage(value: unknown): Lang {
  if (typeof value !== "string") return defaultLanguage;
  try {
    const [tag] = Intl.getCanonicalLocales(value.replace(/_/g, "-"));
    let id = tag;
    while (id) {
      if (Object.prototype.hasOwnProperty.call(languages, id)) return id as Lang;
      if (!id.includes("-")) break;
      id = id.slice(0, id.lastIndexOf("-"));
    }
  } catch { /* Invalid or old preferences fall back to the product default. */ }
  return defaultLanguage;
}
export function storedLanguage(): Lang {
  try { return resolveLanguage(localStorage.getItem(languageStorageKey)); }
  catch { return defaultLanguage; }
}
export const i18n = createInstance();
const bundles: Partial<Record<Lang, ResourceLanguage>> = { ...initialResources };
const initial = storedLanguage();
void i18n.init({
  lng: bundles[initial] ? initial : defaultLanguage,
  fallbackLng: defaultLanguage,
  supportedLngs: Object.keys(languages),
  resources: bundles,
  ns: Object.keys(initialResources[defaultLanguage]),
  defaultNS: "core",
  keySeparator: false,
  initAsync: false,
  returnEmptyString: false,
  interpolation: { escapeValue: false },
});
export function currentLanguage(): Lang { return resolveLanguage(i18n.language); }
export function formatLocale(locale: Lang = currentLanguage()) { return languages[locale].tag; }
export function formatList(items: string[], locale: Lang = currentLanguage()) {
  return new Intl.ListFormat(formatLocale(locale), { style: "short", type: "conjunction" }).format(items);
}
const loading = new Map<Lang, Promise<void>>();
let latest = 0;
export async function loadLanguage(locale: Lang) {
  if (!bundles[locale]) {
    let request = loading.get(locale);
    if (!request) {
      request = loaders[locale]().then(({ default: resources }) => {
        for (const [ns, data] of Object.entries(resources)) i18n.addResourceBundle(locale, ns, data);
        bundles[locale] = resources;
      }).finally(() => loading.delete(locale));
      loading.set(locale, request);
    }
    await request;
  }
}

export async function selectLanguage(value: string) {
  const locale = resolveLanguage(value);
  const version = ++latest;
  await loadLanguage(locale);
  if (version === latest && locale !== currentLanguage()) await i18n.changeLanguage(locale);
}
export function message(key: string, values?: Record<string, unknown>): string {
  return i18n.t(key, values ?? {});
}

/** Keep locale-dependent option lists stable across renders and refresh them on language change. */
export function localizedData<T>(build: () => T): () => T {
  const cache = new Map<Lang, T>();
  return () => {
    const language = currentLanguage();
    if (!cache.has(language)) cache.set(language, build());
    return cache.get(language)!;
  };
}

const pageTitles = new Map<symbol, string>();

export function reflectDocumentMessages() {
  if (typeof document === "undefined") return;
  const titles = Array.from(pageTitles.values());
  document.title = titles[titles.length - 1] ?? message("appTitle");
  document.querySelector?.('meta[name="description"]')?.setAttribute("content", message("appDescription"));
}

/** Restore the active route title or the current language's default when a page unmounts. */
export function setPageTitle(title: string) {
  const owner = Symbol();
  pageTitles.set(owner, title);
  reflectDocumentMessages();
  return () => { pageTitles.delete(owner); reflectDocumentMessages(); };
}
