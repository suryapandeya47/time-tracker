const { app, BrowserWindow, ipcMain, screen } = require("electron");
const path = require("path");
const fs = require("fs");

const W = 190, H = 290;
const ICON = path.join(__dirname, "icon.ico");
const stateFile = () => path.join(app.getPath("userData"), "widget-position.json");
let widget = null, tracker = null;

function loadPos(){
  try {
    const p = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    // only reuse it if it is still on a connected screen
    const onScreen = screen.getAllDisplays().some(d => {
      const b = d.workArea;
      return p.x >= b.x - 50 && p.y >= b.y - 50 && p.x < b.x + b.width - 50 && p.y < b.y + b.height - 50;
    });
    if (onScreen) return p;
  } catch {}
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - W - 24, y: wa.y + wa.height - H - 24 };
}
function savePos(){
  if (!widget) return;
  const [x, y] = widget.getPosition();
  try { fs.writeFileSync(stateFile(), JSON.stringify({ x, y })); } catch {}
}

function createWidget(){
  const pos = loadPos();
  widget = new BrowserWindow({
    x: pos.x, y: pos.y, width: W, height: H,
    minWidth: W, maxWidth: W, minHeight: H, maxHeight: H,
    frame: false, transparent: true, resizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: false, hasShadow: false,
    alwaysOnTop: true, title: "Time Tracker", icon: ICON,
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  widget.setAlwaysOnTop(true, "screen-saver");   // stay above normal and most full-screen windows
  widget.setVisibleOnAllWorkspaces(true);
  widget.loadFile("widget.html");
  // With display scaling (125%, 175%...) Windows rounds the size on every move,
  // so the frameless window slowly grows. Snap it back to its fixed size.
  const keepSize = () => {
    if (!widget) return;
    const b = widget.getBounds();
    if (b.width !== W || b.height !== H) widget.setBounds({ x: b.x, y: b.y, width: W, height: H });
  };
  widget.on("move", keepSize);
  widget.on("resize", keepSize);
  widget.on("moved", () => { keepSize(); savePos(); });
  widget.on("closed", () => { widget = null; app.quit(); });
  // Some apps steal topmost when focused; re-assert it.
  widget.on("blur", () => widget && widget.setAlwaysOnTop(true, "screen-saver"));
}

function openTracker(){
  if (tracker){ tracker.show(); tracker.focus(); return; }
  tracker = new BrowserWindow({
    width: 1200, height: 850, title: "Project Time Tracker", autoHideMenuBar: true, icon: ICON,
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  tracker.loadFile("index.html");
  tracker.on("closed", () => { tracker = null; });
}

ipcMain.on("open-tracker", openTracker);
ipcMain.on("quit", () => app.quit());
ipcMain.on("minimize", () => widget && widget.minimize());
ipcMain.on("move-by", (_e, dx, dy) => {
  if (!widget) return;
  const [x, y] = widget.getPosition();
  // setBounds (not setPosition) so the size is re-applied on every step
  widget.setBounds({ x: Math.round(x + dx), y: Math.round(y + dy), width: W, height: H });
});
ipcMain.on("drag-end", savePos);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (widget){ widget.show(); widget.focus(); } });
  // Groups both windows under the app's own taskbar icon instead of Electron's.
  app.setAppUserModelId("ProjectTimeTracker");
  app.whenReady().then(createWidget);
  app.on("window-all-closed", () => app.quit());
}
