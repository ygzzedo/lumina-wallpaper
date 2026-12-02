const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('player', {
  onConfig: (cb) => ipcRenderer.on('player:config', (_e, cfg) => cb(cfg)),
  onState: (cb) => ipcRenderer.on('player:state', (_e, st) => cb(st)),
  ready: () => ipcRenderer.send('player:ready'),
  onPointer: (cb) => ipcRenderer.on('player:pointer', (_e, p) => cb(p)),
  wantsMedia: () => ipcRenderer.send('player:wantsMedia'),
  onMedia: (cb) => ipcRenderer.on('player:media', (_e, m) => cb(m)),
  stalled: () => ipcRenderer.send('player:stalled'),
});
