'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { matchLanguage, nativeText, offlineCopy } = require('./localization.cjs');
let language = 'zh';
const t = (key, values) => nativeText(language, key, values);
const { pathToFileURL } = require('node:url');
const { CLOUD_ORIGIN, resolveOrigin, isInternal, isExternal, isGoogleAuth } = require('./policy.cjs');
const { googleSignIn } = require('./google-sign-in.cjs');
const { checkForUpdates } = require('./updates.cjs');
const { getWindowChromeOptions, attachWindowChrome } = require('./window-chrome.cjs');

// Packaged apps always use the production origin.
const origin = resolveOrigin(app.isPackaged ? CLOUD_ORIGIN : process.env.INSPIRATION_DESKTOP_ORIGIN, !app.isPackaged);
const home = `${origin}/projects`;
const fallback = pathToFileURL(path.join(__dirname, 'offline.html')).href;
const interruptedWindows = new WeakSet();
let mainWindow;
let googleNoticeOpen = false;
let googleAttempt;
let updateCheckRunning = false;
let startupUpdateScheduled = false;

function loadHome() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  void mainWindow.loadURL(home).catch(() => {}); // did-fail-load renders the recovery page.
}

function isSignInPage(url) {
  return isInternal(url, origin) && /^\/(login|register)\/?$/.test(new URL(url).pathname);
}

function isSignInSender(event) {
  const contents = mainWindow?.webContents;
  return contents && contents === event.sender && event.senderFrame &&
    event.senderFrame === contents.mainFrame && isSignInPage(event.senderFrame.url);
}

function installGoogleSignIn() {
  ipcMain.handle('inspiration:google-sign-in', async (event, next, language) => {
    if (!isSignInSender(event) || typeof next !== 'string' || next.length > 2048 ||
      !matchLanguage(language)) return { error: 'google_desktop_unavailable' };
    if (googleAttempt && !googleAttempt.signal.aborted) return { error: 'google_desktop_unavailable' };

    const attempt = new AbortController();
    googleAttempt = attempt;
    try {
      const result = await googleSignIn({
        origin, next, language, signal: attempt.signal,
        openBrowser: url => shell.openExternal(url),
      });
      if (attempt.signal.aborted || googleAttempt !== attempt || !isSignInSender(event)) {
        return { error: 'google_cancelled' };
      }
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible() && (app.isPackaged || process.env.INSPIRATION_DESKTOP_SMOKE !== '1')) mainWindow.show();
      if (process.platform === 'darwin' && !result.error) app.focus({ steal: true });
      mainWindow.focus();
      return result;
    } finally {
      if (googleAttempt === attempt) googleAttempt = undefined;
    }
  });
  ipcMain.handle('inspiration:google-cancel', event => {
    if (isSignInSender(event)) googleAttempt?.abort();
  });
}

async function handleExternal(url) {
  if (isGoogleAuth(url)) {
    if (googleNoticeOpen) return;
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    const source = win.webContents.getURL();
    const signingIn = isSignInPage(source);
    googleNoticeOpen = true;
    // A legacy login page expected to navigate away and keeps its submit button
    // busy when this embedded-browser navigation is blocked. Restore the form.
    if (signingIn) win.reload();
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'info', title: t('googleSignIn'),
        message: signingIn ? t('clientSignInUnavailable') : t('manageGoogle'),
        detail: signingIn
          ? t('otherSignIn')
          : t('accountSecurity'),
        buttons: [t('backToApp'), t('openWeb')], defaultId: 0, cancelId: 0,
      });
      if (response === 1) await shell.openExternal(signingIn ? source : `${origin}/login`);
    } finally { googleNoticeOpen = false; }
    return;
  }
  if (!isExternal(url)) return;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question', title: t('externalLink'), message: t('confirmExternalLink'),
    detail: url, buttons: [t('cancel'), t('open')], defaultId: 0, cancelId: 0,
  });
  if (response === 1) await shell.openExternal(url);
}

async function showUpdate(manual) {
  const win = mainWindow;
  if (!win || win.isDestroyed() || updateCheckRunning) return;
  updateCheckRunning = true;
  try {
    const result = await checkForUpdates({ currentVersion: app.getVersion() });
    if (win.isDestroyed()) return;
    if (result.status === 'available') {
      const { response } = await dialog.showMessageBox(win, {
        type: 'info', title: t('checkUpdates'),
        message: t('versionAvailable', { version: result.version }),
        detail: t('downloadLater', { version: app.getVersion() }),
        buttons: [t('downloadUpdate'), t('later')], defaultId: 0, cancelId: 1,
      });
      if (response === 0) await shell.openExternal(result.downloadUrl);
    } else if (manual) {
      const current = result.status === 'up-to-date';
      await dialog.showMessageBox(win, {
        type: 'info', title: t('checkUpdates'),
        message: current ? t('upToDate') : t('updateUnavailable'),
        detail: current ? t('currentVersion', { version: app.getVersion() }) : t('checkConnection'),
        buttons: [t('ok')],
      });
    }
  } finally {
    updateCheckRunning = false;
  }
}

function scheduleStartupUpdate() {
  if (!app.isPackaged || startupUpdateScheduled) return;
  startupUpdateScheduled = true;
  setTimeout(() => { void showUpdate(false).catch(() => {}); }, 5_000).unref();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 960, minWidth: 960, minHeight: 640,
    title: 'Inspiration', backgroundColor: '#102d27', show: false,
    ...getWindowChromeOptions(),
    autoHideMenuBar: process.platform === 'win32',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      partition: 'persist:inspiration',
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      navigateOnDragDrop: false,
    },
  });
  const win = mainWindow;
  const chrome = attachWindowChrome(win, { origin, fallback, ipcMain });
  const contents = win.webContents;
  const ses = contents.session;
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(permission === 'fullscreen' && isInternal(details.requestingUrl, origin));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    permission === 'fullscreen' && isInternal(requestingOrigin, origin));
  contents.on('will-attach-webview', event => event.preventDefault());
  const guard = (event, url) => {
    if (isInternal(url, origin)) return;
    event.preventDefault();
    if (url === 'https://desktop-retry.invalid/' && contents.getURL() === fallback) loadHome();
    else void handleExternal(url).catch(() => {});
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('did-start-navigation', ({ isSameDocument, isMainFrame }) => {
    if (isMainFrame && !isSameDocument) googleAttempt?.abort();
  });
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame && !isSignInPage(url)) googleAttempt?.abort();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isInternal(url, origin)) void contents.loadURL(url).catch(() => {});
    else void handleExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || !isInternal(url, origin)) return;
    interruptedWindows.delete(contents);
    void win.loadFile(path.join(__dirname, 'offline.html')).catch(() => {});
  });
  contents.on('render-process-gone', () => {
    googleAttempt?.abort();
    interruptedWindows.add(contents);
    void win.loadFile(path.join(__dirname, 'offline.html')).catch(() => {});
  });
  win.once('ready-to-show', async () => {
    await chrome.ready;
    if (win.isDestroyed()) return;
    if (!(process.env.INSPIRATION_DESKTOP_SMOKE === '1' && !app.isPackaged)) win.show();
    scheduleStartupUpdate();
  });
  win.on('closed', () => { googleAttempt?.abort(); mainWindow = null; });
  // Chromium handles file inputs and blob downloads, including authenticated exports.
  // Always ask for a destination, never execute a downloaded file automatically.
  ses.removeAllListeners('will-download');
  ses.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: t('saveFile'), defaultPath: path.join(app.getPath('downloads'), path.basename(item.getFilename())) });
    item.once('done', (_event, state) => {
      if (state === 'interrupted' && mainWindow && !mainWindow.isDestroyed()) {
        void dialog.showMessageBox(mainWindow, { type: 'error', message: t('downloadInterrupted') });
      }
    });
  });
  loadHome();
}

function installAppearance() {
  const prefs = path.join(app.getPath('userData'), 'language.json');
  const appearancePath = path.join(app.getPath('userData'), 'appearance.json');
  const isTheme = value => value === 'dark' || value === 'light';
  let theme = 'dark';
  const pending = {};
  try { language = matchLanguage(JSON.parse(fs.readFileSync(prefs, 'utf8'))) || language; } catch { /* first launch */ }
  try {
    const saved = JSON.parse(fs.readFileSync(appearancePath, 'utf8'));
    if (isTheme(saved.theme)) theme = saved.theme;
    if (isTheme(saved.pending?.theme)) pending.theme = saved.pending.theme;
    const locale = matchLanguage(saved.pending?.language);
    if (locale) pending.language = locale;
  } catch { /* first launch */ }
  const saveAppearance = () => {
    try {
      fs.writeFileSync(appearancePath + '.tmp', JSON.stringify({ theme, pending }));
      fs.renameSync(appearancePath + '.tmp', appearancePath);
    } catch { /* preferences still apply for this session */ }
  };
  const trusted = event => mainWindow && event.sender === mainWindow.webContents &&
    event.senderFrame && event.senderFrame === mainWindow.webContents.mainFrame;
  const fromWorkspace = event => trusted(event) && isInternal(event.senderFrame.url, origin);
  const setLanguage = value => {
    const locale = matchLanguage(value);
    if (!locale || locale === language) return;
    language = locale;
    installMenu();
    try { fs.writeFileSync(prefs, JSON.stringify(locale)); } catch { /* read-only user profile */ }
  };
  // Complete a saved recovery choice if a previous run stopped between profile writes.
  setLanguage(pending.language);
  ipcMain.on('inspiration:language', (event, value) => {
    if (fromWorkspace(event) && !pending.language) setLanguage(value);
  });
  ipcMain.on('inspiration:window-theme', (event, value) => {
    if (fromWorkspace(event) && !pending.theme && isTheme(value) && value !== theme) {
      theme = value;
      saveAppearance();
    }
  });
  ipcMain.handle('inspiration:offline-copy', (event, change) => {
    if (!trusted(event) || event.senderFrame.url !== fallback) return null;
    const locale = matchLanguage(change?.language);
    if (locale) pending.language = locale;
    const changingTheme = isTheme(change?.theme);
    if (changingTheme) {
      theme = change.theme;
      pending.theme = theme;
    }
    if (locale || changingTheme) saveAppearance();
    if (locale) setLanguage(locale);
    return { ...offlineCopy(language, interruptedWindows.has(event.sender)), theme };
  });
  // Restore only explicit recovery-page choices before the workspace reads localStorage.
  ipcMain.on('inspiration:recovery-preferences', event => {
    event.returnValue = fromWorkspace(event) && Object.keys(pending).length ? pending : null;
  });
  ipcMain.on('inspiration:recovery-applied', (event, applied) => {
    if (!fromWorkspace(event)) return;
    for (const key of Object.keys(pending)) {
      if (pending[key] === applied?.[key]) delete pending[key];
    }
    saveAppearance();
  });
}

function installMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: t('file'), submenu: [{ label: t('openWorkspace'), click: loadHome }, { type: 'separator' }, { role: process.platform === 'darwin' ? 'close' : 'quit', label: t(process.platform === 'darwin' ? 'close' : 'quit') }] },
    { label: t('edit'), submenu: [{ role: 'undo', label: t('undo') }, { role: 'redo', label: t('redo') }, { type: 'separator' }, { role: 'cut', label: t('cut') }, { role: 'copy', label: t('copy') }, { role: 'paste', label: t('paste') }, { role: 'selectAll', label: t('selectAll') }] },
    { label: t('view'), submenu: [
      { label: t('reload'), accelerator: 'CmdOrCtrl+R', click: () => {
        if (!mainWindow) return;
        if (isInternal(mainWindow.webContents.getURL(), origin)) mainWindow.reload(); else loadHome();
      } },
      { label: t('back'), accelerator: 'Alt+Left', click: () => {
        const history = mainWindow?.webContents.navigationHistory;
        if (history?.canGoBack()) history.goBack();
      } },
      { role: 'resetZoom', label: t('resetZoom') }, { role: 'zoomIn', label: t('zoomIn') }, { role: 'zoomOut', label: t('zoomOut') }, { role: 'togglefullscreen', label: t('togglefullscreen') },
    ] },
    { label: t('help'), submenu: [
      { label: t('checkUpdatesMenu'), click: () => { void showUpdate(true).catch(() => {}); } },
      { label: t('downloadInstaller'), click: () => shell.openExternal('https://github.com/Coinsi/inspiration/releases') },
      { label: t('about'), click: () => dialog.showMessageBox(mainWindow, {
        message: `Inspiration ${app.getVersion()}`,
        detail: t('aboutDescription'),
      }) },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show(); mainWindow.focus();
  });
  app.whenReady().then(() => {
    app.setAppUserModelId('com.coinisi.inspiration');
    installAppearance(); installGoogleSignIn(); installMenu(); createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
