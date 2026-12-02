const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

contextBridge.exposeInMainWorld('lumina', {
  getState: () => call('state:get'),
  apply: (id, target) => call('wallpaper:apply', id, target),
  clear: (target) => call('wallpaper:clear', target),
  setProps: (id, patch) => call('wallpaper:props', id, patch),
  update: (id, patch) => call('wallpaper:update', id, patch),
  remove: (id) => call('wallpaper:delete', id),
  reveal: (id) => call('wallpaper:reveal', id),
  regenPreview: (id) => call('wallpaper:regenPreview', id),
  importFiles: (paths) => call('library:import', paths),
  importFolder: () => call('library:importFolder'),
  openLibrary: () => call('library:open'),
  setSettings: (patch) => call('settings:set', patch),
  pathForFile: (file) => webUtils.getPathForFile(file),
  weWorkshop: (workshopId) => call('we:workshop', workshopId),
  weMigrationPreview: () => call('we:migrationPreview'),
  weMigrate: (opts) => call('we:migrate', opts),
  pickFile: (kind) => call('dialog:pickFile', kind),
  create: (payload) => call('library:create', payload),
  acceptTerms: () => call('app:acceptTerms'),
  ok: () => call('app:ok'),
  weRescan: () => call('we:rescan'),
  weAddFolder: () => call('we:addFolder'),
  win: {
    minimize: () => call('window:minimize'),
    maximize: () => call('window:maximize'),
    close: () => call('window:close'),
    quit: () => call('app:quit'),
  },
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onMaximized: (cb) => ipcRenderer.on('window:maximized', (_e, v) => cb(v)),
  onVisible: (cb) => ipcRenderer.on('window:visible', (_e, v) => cb(v)),
});
