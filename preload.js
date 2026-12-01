const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  openTracker: () => ipcRenderer.send("open-tracker"),
  quit: () => ipcRenderer.send("quit"),
  minimize: () => ipcRenderer.send("minimize"),
  moveBy: (dx, dy) => ipcRenderer.send("move-by", dx, dy),
  dragEnd: () => ipcRenderer.send("drag-end"),
});
