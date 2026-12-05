const { contextBridge, ipcRenderer } = require("electron");

// Subscribe to a main -> renderer channel; returns an unsubscribe function.
function on(channel, cb){
  const h = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

contextBridge.exposeInMainWorld("desktop", {
  openTracker: () => ipcRenderer.send("open-tracker"),
  quit: () => ipcRenderer.send("quit"),
  minimize: () => ipcRenderer.send("minimize"),
  dragStart: (dx, dy) => ipcRenderer.send("drag-start", dx, dy),
  dragEnd: () => ipcRenderer.send("drag-end"),
  setHeight: (h) => ipcRenderer.send("widget-height", h),

  data: {
    /** mirror: this window's localStorage copy, used only if the data file doesn't exist yet. */
    load: mirror => ipcRenderer.invoke("data:load", { mirror }),
    save: state => ipcRenderer.invoke("data:save", state),
    onChanged: cb => on("data-changed", p => cb(p.state, p)),
    /** cb(prompt) when a stale timer needs a decision; cb(null) once it has been answered. */
    onRecoverPrompt: cb => {
      const off = on("recover-prompt", cb);
      ipcRenderer.invoke("recover:pending").then(p => { if (p) cb(p); });
      return off;
    },
    resolveRecover: choice => ipcRenderer.invoke("recover:resolve", choice),
  },

  storage: {
    getInfo: () => ipcRenderer.invoke("storage:getInfo"),
    onStatus: cb => on("storage-status", cb),
    chooseFolder: () => ipcRenderer.invoke("storage:chooseFolder"),
    openFolder: () => ipcRenderer.invoke("storage:openFolder"),
  },
});
