const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sidebar', {
  setIgnoreMouseEvents: (ignore, opts) => ipcRenderer.send('set-ignore-mouse', ignore, opts),
  toggleExpand: (expanded) => ipcRenderer.send('toggle-expand', expanded),
  move: (dx, dy) => ipcRenderer.send('move-window', dx, dy),
  resize: (dir, dx, dy) => ipcRenderer.send('resize-window', dir, dx, dy),
  getTabConfig: () => ipcRenderer.invoke('get-tab-config'),
  saveTabConfig: (config) => ipcRenderer.send('save-tab-config', config),
  saveCredential: (data) => ipcRenderer.send('save-credential', data),
  getCredential: (domain) => ipcRenderer.invoke('get-credential', domain),
  openExternal: (url) => ipcRenderer.send('open-external', url),
  closeApp: () => ipcRenderer.send('close-app'),
  hideApp: () => ipcRenderer.send('hide-app'),
  // Tab BrowserView management
  createTabView: (tabId, url) => ipcRenderer.send('tab-create-view', { tabId, url }),
  showTabView: (tabId) => ipcRenderer.send('tab-show-view', tabId),
  removeTabView: (tabId) => ipcRenderer.send('tab-remove-view', tabId),
  hideTabViews: () => ipcRenderer.send('tab-views-hide'),
  restoreTabViews: () => ipcRenderer.send('tab-views-restore'),
  autoFitTab: () => ipcRenderer.invoke('tab-auto-fit'),
  onWecomReport: (callback) => ipcRenderer.on('wecom-report', (event, data) => callback(data)),
});
