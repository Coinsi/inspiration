'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function restoreRecoveryPreferences() {
  const pending = ipcRenderer.sendSync('inspiration:recovery-preferences');
  if (!pending) return;
  try {
    if (pending.theme) localStorage.setItem('inspiration_theme', pending.theme);
    if (pending.language) localStorage.setItem('inspiration_lang', pending.language);
    ipcRenderer.send('inspiration:recovery-applied', pending);
  } catch { /* A later navigation can retry if storage is unavailable. */ }
}

function bindRecoveryControls() {
  const root = document.documentElement;
  const button = document.getElementById('recovery-theme');
  const select = document.getElementById('recovery-language');
  if (!button || !select) return;
  let theme;
  let revision = 0;
  async function refresh(change) {
    const request = ++revision;
    const copy = await ipcRenderer.invoke('inspiration:offline-copy', change);
    if (!copy || request !== revision) return;
    theme = copy.theme;
    root.classList.toggle('light', theme === 'light');
    root.classList.toggle('dark', theme === 'dark');
    root.lang = copy.tag;
    root.dir = copy.dir;
    button.dataset.message = theme === 'dark' ? 'switchToLight' : 'switchToDark';
    for (const element of document.querySelectorAll('[data-message]')) {
      element.textContent = copy[element.dataset.message];
    }
    if (!select.options.length) {
      for (const locale of copy.options) {
        const option = document.createElement('option');
        option.value = locale.id;
        option.lang = locale.tag;
        option.textContent = locale.name;
        select.add(option);
      }
    }
    select.value = copy.locale;
    button.disabled = false;
    select.disabled = false;
  }
  button.addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark';
    void refresh({ theme }).catch(() => {});
  });
  select.addEventListener('change', () => { void refresh({ language: select.value }).catch(() => {}); });
  void refresh().catch(() => {});
}

if (process.isMainFrame) {
  if (window.location.protocol === 'http:' || window.location.protocol === 'https:') restoreRecoveryPreferences();
  contextBridge.exposeInMainWorld('inspirationDesktop', {
    googleSignIn: (next, language) => ipcRenderer.invoke('inspiration:google-sign-in', next, language),
    cancelGoogleSignIn: () => ipcRenderer.invoke('inspiration:google-cancel'),
  });

  window.addEventListener('DOMContentLoaded', () => {
    if (window.location.protocol === 'file:') {
      bindRecoveryControls();
    } else {
      // The web app sets this only after restoring its preference. The original
      // HTML language alone must not overwrite an offline user's last selection.
      const reportLanguage = () => {
        const locale = document.documentElement.dataset.appLanguage;
        if (locale) ipcRenderer.send('inspiration:language', locale);
      };
      reportLanguage();
      new MutationObserver(reportLanguage).observe(document.documentElement, {
        attributes: true, attributeFilter: ['data-app-language'],
      });
    }
    const reportTheme = () => {
      const classes = document.documentElement.classList;
      if (classes.contains('light')) ipcRenderer.send('inspiration:window-theme', 'light');
      else if (classes.contains('dark')) ipcRenderer.send('inspiration:window-theme', 'dark');
    };
    reportTheme();
    new MutationObserver(reportTheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }, { once: true });
}
