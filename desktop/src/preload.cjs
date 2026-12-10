'use strict';

const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('inspirationDesktop', {
    googleSignIn: (next, language) => ipcRenderer.invoke('inspiration:google-sign-in', next, language),
    cancelGoogleSignIn: () => ipcRenderer.invoke('inspiration:google-cancel'),
  });

  window.addEventListener('DOMContentLoaded', () => {
    if (window.location.protocol === 'file:') {
      ipcRenderer.invoke('inspiration:offline-copy').then(copy => {
        if (!copy) return;
        document.documentElement.lang = copy.tag;
        document.documentElement.dir = copy.dir;
        for (const element of document.querySelectorAll('[data-message]')) {
          element.textContent = copy[element.dataset.message];
        }
      }).catch(() => {});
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
    const reportTheme = () => ipcRenderer.send('inspiration:window-theme',
      document.documentElement.classList.contains('light') ? 'light' : 'dark');
    reportTheme();
    new MutationObserver(reportTheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }, { once: true });
}
