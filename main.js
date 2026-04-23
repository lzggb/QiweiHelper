const { app, BrowserWindow, BrowserView, ipcMain, safeStorage, session, shell } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

// Prevent crash from unhandled errors
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});

const BTN_WIDTH = 44;
const DEFAULT_PANEL_WIDTH = 400;
const MIN_WIDTH = 250;
const MIN_HEIGHT = 300;
const HEADER_HEIGHT = 44;
const TAB_BAR_HEIGHT = 36;
const RESIZE_EDGE = 6;

let mainWindow;
let expanded = false;
let panelWidth = DEFAULT_PANEL_WIDTH;
let watcherProcess = null;
let lastWeComBounds = null;
let sidebarHidden = false;
let reportServer = null;
let autoFitted = false;
let originalBounds = null;
let isQuitting = false;

// === BrowserView management: one per tab URL ===
const tabViews = {};
let activeViewId = null;

const zeroBounds = { x: 0, y: 0, width: 0, height: 0 };

function getContentBounds() {
  if (!mainWindow) return { x: 0, y: 0, width: 0, height: 0 };
  const wb = mainWindow.getBounds();
  return {
    x: RESIZE_EDGE,
    y: HEADER_HEIGHT + TAB_BAR_HEIGHT,
    width: wb.width - RESIZE_EDGE * 2,
    height: wb.height - HEADER_HEIGHT - TAB_BAR_HEIGHT - RESIZE_EDGE,
  };
}

function showView(tabId) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    // Only remove the previously active view instead of iterating all views
    if (activeViewId && tabViews[activeViewId] && activeViewId !== tabId) {
      mainWindow.removeBrowserView(tabViews[activeViewId]);
    }
    if (tabViews[tabId]) {
      mainWindow.addBrowserView(tabViews[tabId]);
      tabViews[tabId].setBounds(getContentBounds());
      activeViewId = tabId;
    }
  } catch (e) {
    console.error('[showView]', e.message);
  }
}

function buildFillJS(username, password) {
  const u = JSON.stringify(username);
  const p = JSON.stringify(password);
  return `
    (function() {
      if (window.__autoFillDone && Date.now() - window.__autoFillDone < 10000) return false;
      const pwd = document.querySelector('input[type="password"]');
      if (!pwd || (pwd.value && pwd.value.length > 0)) return false;

      function setVal(el, val) {
        el.focus();
        el.select();
        document.execCommand('insertText', false, val);
        if (el.value !== val) {
          const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          const t = el._valueTracker; if (t) t.setValue('');
          s.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }

      const allInputs = Array.from(document.querySelectorAll('input')).filter(i =>
        i.type !== 'hidden' && i.type !== 'checkbox' && i.type !== 'radio' && i.type !== 'password' && i.type !== 'submit' && i.type !== 'button'
      );

      const user = allInputs.find(i => i.name === 'username' || i.name === 'account' || i.name === 'email' || i.name === 'loginname')
                || allInputs.find(i => /user|account|login|email|phone|手机|账号|用户|mobile|邮箱/i.test((i.name||'')+(i.placeholder||'')+(i.id||'')))
                || allInputs[0];
      if (!user) return false;
      const scope = user.closest('form') || document;

      user.focus(); setVal(user, ${u});
      setTimeout(() => {
        pwd.focus(); setVal(pwd, ${p});
        setTimeout(() => {
          const btns = scope.querySelectorAll('button, [type="submit"], [role="button"], a[class*="btn"], div[class*="btn"], span[class*="btn"]');
          for (const b of btns) {
            const text = (b.textContent||'').trim();
            if (/登|login|sign|submit|确|Log/i.test(text) || b.type === 'submit') {
              b.click();
              break;
            }
          }
          window.__autoFillDone = Date.now();
        }, 500);
      }, 200);
      return true;
    })()
  `;
}

function setupAutoLogin(view) {
  let lastFilledUrl = '';
  let stableCount = 0;

  const pollTimer = setInterval(async () => {
    try {
      const wc = view.webContents;
      if (wc.isDestroyed()) { clearInterval(pollTimer); return; }

      const url = wc.getURL();
      const state = await wc.executeJavaScript(`
        (function() {
          var p = document.querySelector('input[type="password"]');
          if (!p) return 0;
          if (p.value && p.value.length > 0) return 2;
          return 1;
        })()
      `);

      if (state === 0) { stableCount = 0; lastFilledUrl = ''; return; }
      if (state === 2) { stableCount = 0; return; }

      const hasError = await wc.executeJavaScript(
        '!!(document.body && document.body.innerText && /重复提交|duplicate/i.test(document.body.innerText))'
      );
      if (hasError) {
        lastFilledUrl = '';
        wc.reload();
        return;
      }

      const urlBase = url.split('?')[0];
      if (urlBase === lastFilledUrl) return;

      stableCount++;
      if (stableCount < 2) return;

      let domain = '';
      try { domain = new URL(url).hostname; } catch {}
      const creds = readAllCreds();
      const entry = creds[domain] || creds[getRootDomain(domain)] || creds['__global__'];
      if (!entry) return;

      await wc.executeJavaScript(buildFillJS(
        decryptStr(entry.username), decryptStr(entry.password)
      ));
      lastFilledUrl = urlBase;
      stableCount = 0;
    } catch (e) {
      console.error('[auto-login]', e.message);
    }
  }, 2000);
}

function createTabView(tabId, url) {
  if (tabViews[tabId] || !url || !mainWindow || mainWindow.isDestroyed()) return;

  try {
    const view = new BrowserView({
      webPreferences: {
        partition: 'persist:sidebar',
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'view-preload.js'),
      },
    });

    view.setBounds(zeroBounds);
    view.setAutoResize({ width: false, height: false });
    view.webContents.loadURL(url);
    setupAutoLogin(view);
    tabViews[tabId] = view;
  } catch (e) {
    console.error('[createTabView]', e.message);
  }
}

function removeTabView(tabId) {
  const view = tabViews[tabId];
  if (!view) return;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.removeBrowserView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  } catch (e) {
    console.error('[removeTabView]', e.message);
  }
  delete tabViews[tabId];
}

function resizeActiveView() {
  if (activeViewId && tabViews[activeViewId] && expanded) {
    tabViews[activeViewId].setBounds(getContentBounds());
  }
}

function hideAllViews() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  for (const view of Object.values(tabViews)) {
    try {
      view.setBounds(zeroBounds);
      mainWindow.removeBrowserView(view);
    } catch (e) {}
  }
  try { mainWindow.webContents.focus(); } catch (e) {}
}

function restoreActiveView() {
  if (!expanded || !activeViewId || !tabViews[activeViewId] || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const view = tabViews[activeViewId];
    mainWindow.addBrowserView(view);
    view.setBounds(getContentBounds());
  } catch (e) {
    console.error('[restoreActiveView]', e.message);
  }
}

// === WeCom window tracking ===
const RESTRICTED_HEADERS = new Set([
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
]);

function snapToWeCom(bounds, minimized, foreground) {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  lastWeComBounds = bounds;

  if (minimized) {
    if (!sidebarHidden) {
      sidebarHidden = true;
      hideAllViews();
      mainWindow.hide();
    }
    return;
  }

  // Set position BEFORE showing to avoid flicker
  if (expanded) {
    const cur = mainWindow.getBounds();
    mainWindow.setBounds({
      x: bounds.x + bounds.width,
      y: bounds.y,
      width: cur.width,
      height: autoFitted ? cur.height : bounds.height,
    });
  } else {
    mainWindow.setBounds({
      x: bounds.x + bounds.width,
      y: bounds.y,
      width: BTN_WIDTH,
      height: bounds.height,
    });
  }

  // Recover if hidden (by flag or actual window state)
  if (sidebarHidden || !mainWindow.isVisible()) {
    sidebarHidden = false;
    mainWindow.setOpacity(0);
    mainWindow.show();
    restoreActiveView();
    resizeActiveView();
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setOpacity(1);
    }, 16);
    return;
  }

  resizeActiveView();
}

function startWatcher() {
  const watcherPath = app.isPackaged
    ? path.join(process.resourcesPath, 'wecom-watcher.exe')
    : path.join(__dirname, 'watcher', 'wecom-watcher.exe');

  const hwndBuf = mainWindow.getNativeWindowHandle();
  const hwnd = hwndBuf.readUInt32LE(0).toString();
  watcherProcess = spawn(watcherPath, [hwnd], { stdio: ['ignore', 'pipe', 'pipe'] });

  let buffer = '';
  watcherProcess.stdout.on('data', (data) => {
    buffer += data.toString();
    const lastNewline = buffer.lastIndexOf('\n');
    if (lastNewline === -1) return;
    const complete = buffer.substring(0, lastNewline);
    buffer = buffer.substring(lastNewline + 1);
    const lines = complete.split('\n');
    // Process all HIDDEN lines immediately, but only use the last coordinate line
    let lastCoordLine = null;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed === 'HIDDEN') {
        if (mainWindow && !mainWindow.isDestroyed()) {
          sidebarHidden = true;
          hideAllViews();
          mainWindow.hide();
        }
        lastCoordLine = null; // HIDDEN overrides previous coord lines
        continue;
      }
      lastCoordLine = trimmed;
    }
    if (lastCoordLine) {
      const parts = lastCoordLine.split(',');
      if (parts.length === 6) {
        snapToWeCom(
          { x: +parts[0], y: +parts[1], width: +parts[2], height: +parts[3] },
          parts[4] === '1',
          parts[5] === '1'
        );
      }
    }
  });

  watcherProcess.stderr.on('data', (d) => console.error('[watcher]', d.toString()));
  watcherProcess.on('exit', () => {
    watcherProcess = null;
    // Watcher crashed — restart it after a short delay
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(startWatcher, 2000);
    }
  });
}

function stopWatcher() {
  if (watcherProcess) {
    const pid = watcherProcess.pid;
    try { watcherProcess.kill(); } catch (e) {}
    // Windows: force kill by PID to ensure the process is terminated
    if (pid) {
      try { spawn('taskkill', ['/F', '/PID', pid.toString()], { stdio: 'ignore' }); } catch (e) {}
    }
    watcherProcess = null;
  }
}

// === Report listener (http://127.0.0.1:9003/report) ===
function startReportServer() {
  reportServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/report') {
      res.writeHead(404); res.end(); return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      try {
        const data = JSON.parse(body);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('wecom-report', {
            robotid: data.robotid !== undefined ? data.robotid.toString() : '',
            reportId: data.reportId !== undefined ? data.reportId.toString() : '',
            userid: data.userid !== undefined ? data.userid.toString() : '',
          });
        }
      } catch {}
    });
  });
  reportServer.listen(9003, '127.0.0.1');
  reportServer.on('error', (e) => console.error('[report]', e.message));
}

function stopReportServer() {
  if (reportServer) {
    try { reportServer.close(); } catch (e) {}
    reportServer = null;
  }
}

// === Window creation ===
function createWindow() {
  mainWindow = new BrowserWindow({
    width: BTN_WIDTH,
    height: 600,
    x: 0, y: 0,
    frame: false,
    transparent: true,
    alwaysOnTop: false,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const sidebarSession = session.fromPartition('persist:sidebar');
  sidebarSession.setPermissionRequestHandler((wc, perm, cb) => cb(true));
  const ua = sidebarSession.getUserAgent()
    .replace(/Electron\/[\d.]+ /g, '')
    .replace(/qiwei-sidebar\/[\d.]+ /g, '');
  sidebarSession.setUserAgent(ua);

  sidebarSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    let hasACAO = false;
    for (const key of Object.keys(headers)) {
      const lk = key.toLowerCase();
      if (RESTRICTED_HEADERS.has(lk)) {
        delete headers[key];
      } else if (lk === 'access-control-allow-origin') {
        hasACAO = true;
      }
    }
    if (!hasACAO) {
      headers['Access-Control-Allow-Origin'] = ['*'];
      headers['Access-Control-Allow-Methods'] = ['*'];
      headers['Access-Control-Allow-Headers'] = ['*'];
    }
    callback({ responseHeaders: headers });
  });

  mainWindow.loadFile('index.html');
  mainWindow.on('resize', resizeActiveView);
  startWatcher();
  startReportServer();

  mainWindow.on('closed', () => {
    mainWindow = null;
    stopWatcher();
    stopReportServer();
  });
}

// === IPC handlers ===
ipcMain.on('toggle-expand', (event, isExpanded) => {
  expanded = isExpanded;
  if (!mainWindow || !lastWeComBounds) return;
  const wb = lastWeComBounds;

  if (expanded) {
    mainWindow.setBounds({ x: wb.x + wb.width, y: wb.y, width: panelWidth, height: wb.height });
    resizeActiveView();
  } else {
    hideAllViews();
    mainWindow.setBounds({ x: wb.x + wb.width, y: wb.y, width: BTN_WIDTH, height: wb.height });
  }
});

ipcMain.on('move-window', (event, dx, dy) => {
  if (!mainWindow) return;
  const b = mainWindow.getBounds();
  mainWindow.setBounds({ x: b.x + dx, y: b.y + dy, width: b.width, height: b.height });
});

ipcMain.on('resize-window', (event, dir, dx, dy) => {
  if (!mainWindow) return;
  const b = mainWindow.getBounds();
  let { x, y, width, height } = b;
  if (dir.includes('left'))   { const nw = width - dx;  if (nw >= MIN_WIDTH)  { x += dx; width = nw; } }
  if (dir.includes('right'))  { const nw = width + dx;  if (nw >= MIN_WIDTH)  { width = nw; } }
  if (dir.includes('top'))    { const nh = height - dy; if (nh >= MIN_HEIGHT) { y += dy; height = nh; } }
  if (dir.includes('bottom')) { const nh = height + dy; if (nh >= MIN_HEIGHT) { height = nh; } }
  panelWidth = width;
  mainWindow.setBounds({ x, y, width, height });
  resizeActiveView();
});

ipcMain.on('tab-create-view', (event, { tabId, url }) => createTabView(tabId, url));
ipcMain.on('tab-show-view', (event, tabId) => { if (expanded) showView(tabId); });
ipcMain.on('tab-remove-view', (event, tabId) => removeTabView(tabId));
ipcMain.on('tab-views-hide', hideAllViews);
ipcMain.on('tab-views-restore', restoreActiveView);
ipcMain.handle('tab-auto-fit', async () => {
  if (!mainWindow) return;

  // If already auto-fitted, restore original size snapped to WeCom
  if (autoFitted && originalBounds) {
    if (lastWeComBounds) {
      mainWindow.setBounds({
        x: lastWeComBounds.x + lastWeComBounds.width,
        y: lastWeComBounds.y,
        width: originalBounds.width,
        height: lastWeComBounds.height,
      });
    } else {
      mainWindow.setBounds(originalBounds);
    }
    panelWidth = originalBounds.width;
    autoFitted = false;
    originalBounds = null;
    resizeActiveView();
    return;
  }

  if (!activeViewId || !tabViews[activeViewId]) return;
  const view = tabViews[activeViewId];
  try {
    const size = await view.webContents.executeJavaScript(
      '({w: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)})'
    );
    const { screen } = require('electron');
    const display = screen.getDisplayMatching(mainWindow.getBounds());
    const maxW = Math.floor(display.workAreaSize.width * 0.8);
    const maxH = display.workAreaSize.height;

    const contentW = Math.min(Math.max(size.w + RESIZE_EDGE * 2, MIN_WIDTH), maxW);
    const contentH = Math.min(size.h + HEADER_HEIGHT + TAB_BAR_HEIGHT + RESIZE_EDGE, maxH);

    originalBounds = mainWindow.getBounds();
    panelWidth = contentW;
    mainWindow.setBounds({ x: originalBounds.x, y: originalBounds.y, width: contentW, height: contentH });
    autoFitted = true;
    resizeActiveView();
  } catch {}
});
ipcMain.on('close-app', () => {
  isQuitting = true;
  stopWatcher();
  stopReportServer();
  // Destroy all BrowserViews before quitting
  for (const [id, view] of Object.entries(tabViews)) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.removeBrowserView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    } catch (e) {}
    delete tabViews[id];
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  app.quit();
  // Force exit after 3s in case something hangs
  setTimeout(() => process.exit(0), 3000);
});
ipcMain.on('hide-app', () => { if (mainWindow) mainWindow.hide(); });
ipcMain.on('set-ignore-mouse', (event, ignore, opts) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setIgnoreMouseEvents(ignore, opts || {});
  }
});

ipcMain.on('open-external', (event, url) => {
  if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
    shell.openExternal(url);
  }
});

// Tab config persistence (path cached after first access)
let _configPath = null;
const getConfigPath = () => _configPath || (_configPath = path.join(app.getPath('userData'), 'tab-config.json'));

ipcMain.handle('get-tab-config', () => {
  try { return JSON.parse(fs.readFileSync(getConfigPath(), 'utf-8')); } catch { return null; }
});

ipcMain.on('save-tab-config', (event, config) => {
  try { fs.writeFileSync(getConfigPath(), JSON.stringify(config), 'utf-8'); } catch {}
});

// Credential storage (path cached after first access)
let _credPath = null;
const getCredPath = () => _credPath || (_credPath = path.join(app.getPath('userData'), 'credentials.json'));
let _credsCache = null;
function readAllCreds() {
  if (_credsCache) return _credsCache;
  try { _credsCache = JSON.parse(fs.readFileSync(getCredPath(), 'utf-8')); } catch { _credsCache = {}; }
  return _credsCache;
}
function writeAllCreds(c) { _credsCache = c; fs.writeFileSync(getCredPath(), JSON.stringify(c), 'utf-8'); }
function getRootDomain(h) { const p = h.split('.'); return p.length <= 2 ? h : p.slice(-2).join('.'); }

function encryptStr(s) {
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(s).toString('base64');
  return 'b64:' + Buffer.from(s).toString('base64');
}

function decryptStr(s) {
  if (s.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
  if (s.startsWith('b64:')) return Buffer.from(s.slice(4), 'base64').toString();
  return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(s, 'base64')) : Buffer.from(s, 'base64').toString();
}

ipcMain.on('save-credential', (event, { domain, username, password }) => {
  const creds = readAllCreds();
  const entry = { username: encryptStr(username), password: encryptStr(password) };
  creds[domain] = entry;
  const root = getRootDomain(domain);
  if (root !== domain) creds[root] = entry;
  writeAllCreds(creds);
});

ipcMain.handle('get-credential', (event, domain) => {
  const creds = readAllCreds();
  const entry = creds[domain] || creds[getRootDomain(domain)];
  if (!entry) return null;
  try { return { username: decryptStr(entry.username), password: decryptStr(entry.password) }; }
  catch { return null; }
});

// === Single instance lock ===
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.moveTop();
    }
  });
  app.on('before-quit', () => {
    isQuitting = true;
    stopWatcher();
    stopReportServer();
  });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}
