'use strict';

const languages = require('./locales/languages.json');
const catalogs = new Map();

function matchLanguage(value) {
  if (typeof value !== 'string') return;
  try {
    let [id] = Intl.getCanonicalLocales(value.replace(/_/g, '-'));
    while (id) {
      if (Object.hasOwn(languages, id)) return id;
      id = id.includes('-') ? id.slice(0, id.lastIndexOf('-')) : '';
    }
  } catch { /* Ignore malformed preferences. */ }
}

function nativeText(language, key, values = {}) {
  const locale = matchLanguage(language) || 'zh';
  if (!catalogs.has(locale)) catalogs.set(locale, require('./locales/' + locale + '.json'));
  const text = catalogs.get(locale)[key] ?? (locale === 'zh' ? key : nativeText('zh', key, values));
  return text.replace(/{{(\w+)}}/g, (_, name) => String(values[name]));
}

function offlineCopy(locale, interrupted = false) {
  const copy = {
    locale, tag: languages[locale].tag, dir: languages[locale].dir,
    options: Object.entries(languages).map(([id, { name, tag }]) => ({ id, name, tag })),
  };
  for (const key of ['offlineTitle', 'offlineHeading', 'offlineDescription', 'reconnect', 'language', 'switchToDark', 'switchToLight']) {
    copy[key] = nativeText(locale, key);
  }
  if (interrupted) copy.offlineHeading = nativeText(locale, 'interruptedHeading');
  return copy;
}

function escapeHTML(text) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, char => entities[char]);
}

module.exports = { languages, matchLanguage, nativeText, offlineCopy, escapeHTML };
