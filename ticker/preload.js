const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ticker', {
  snapshot: () => ipcRenderer.invoke('snapshot'),
  streams: () => ipcRenderer.invoke('streams'),
  pick: (key) => ipcRenderer.invoke('pick', key),
  toggle: () => ipcRenderer.invoke('toggle'),
  reset: () => ipcRenderer.invoke('reset'),
  fit: (height, folded) => ipcRenderer.invoke('fit', height, folded),
  choose: (folded) => ipcRenderer.invoke('choose', folded),
  onCollapse: (cb) => ipcRenderer.on('collapse', (_e, folded) => cb(folded)),
  minimize: () => ipcRenderer.invoke('minimize'),
  close: () => ipcRenderer.invoke('close'),
});
