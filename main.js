const { app, BrowserWindow, ipcMain, screen, dialog, shell, powerMonitor } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const core = require("./report-core");
const { createStorage } = require("./storage");

// Test / portable hooks: run against a separate profile and default-folder location
// without touching the real ones.
if (process.env.TIME_TRACKER_USER_DATA) app.setPath("userData", path.resolve(process.env.TIME_TRACKER_USER_DATA));
if (process.env.TIME_TRACKER_DOCUMENTS) app.setPath("documents", path.resolve(process.env.TIME_TRACKER_DOCUMENTS));

const W = 190, H = 290;
const ICON = path.join(__dirname, "icon.ico");
const SAVE_DEBOUNCE_MS = 500;
const HEARTBEAT_MS = 60 * 1000;
const STALE_TIMER_MS = 5 * 60 * 1000;      // a running timer unseen for longer than this asks what to do
const FOLDER_RETRY_MS = 30 * 1000;
const CSV_RETRY_MS = [2000, 5000, 10000, 30000];

const stateFile = () => path.join(app.getPath("userData"), "widget-position.json");
let widget = null, tracker = null, store = null;
// Widget height: full (H) with the panel, or just the button while the timer runs, so the
// empty space below the button doesn't block clicks on the windows underneath.
let curH = H;

// =====================================================================
// Window management
// =====================================================================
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
    minWidth: W, maxWidth: W, minHeight: 60, maxHeight: H,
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
    if (b.width !== W || b.height !== curH) widget.setBounds({ x: b.x, y: b.y, width: W, height: curH });
  };
  widget.on("move", keepSize);
  widget.on("resize", keepSize);
  widget.on("moved", () => { keepSize(); savePos(); });
  widget.on("close", flush);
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
  tracker.on("close", flush);                      // never lose edits made in the tracker
  tracker.on("closed", () => { tracker = null; });
}
const parentWin = () => (tracker && !tracker.isDestroyed() ? tracker : widget) || undefined;

function broadcast(channel, payload, except){
  for (const w of BrowserWindow.getAllWindows())
    if (!w.isDestroyed() && w.webContents !== except) w.webContents.send(channel, payload);
}

// =====================================================================
// Data: the file on disk is the source of truth; this is its in-memory copy
// =====================================================================
const S = {
  folder: null, folderOk: false, folderError: null,
  state: null,          // { projects, codes, titles, entries, loose }
  savedAt: 0,           // version of S.state
  diskSavedAt: null,    // savedAt of what is on disk (our base for detecting outside edits)
  dirty: false,         // S.state not yet on disk
  holdWrites: false,    // a "which version?" question is open
  lastSavedAt: null, lastError: null, csvOk: true, csvLocked: false,
  notice: "", source: "", recover: null,
};

function info(){
  return {
    folder: S.folder, folderOk: S.folderOk, folderError: S.folderError,
    lastSavedAt: S.lastSavedAt, lastError: S.lastError, csvOk: S.csvOk, csvLocked: S.csvLocked,
    saving: S.dirty, notice: S.notice, source: S.source, userData: app.getPath("userData"),
  };
}
const pushStatus = () => broadcast("storage-status", info());

/** A window sent new state (or main changed it). Validate, keep, sync other windows, save soon. */
function accept(state, sender){
  if (!S.state) return { ok: false, error: "Data is not loaded yet" };
  const bad = core.validateState(state);
  if (bad){ store.log(`rejected save: ${bad}`); return { ok: false, error: `Rejected invalid data: ${bad}` }; }
  S.state = { projects: state.projects, codes: state.codes, titles: core.withTitles(state), entries: state.entries, loose: state.loose ?? null };
  S.savedAt = Math.max(Date.now(), S.savedAt + 1);
  S.dirty = true;
  broadcast("data-changed", { state: S.state, savedAt: S.savedAt }, sender);
  if (S.recover){                              // the stale timer was stopped some other way
    const t = core.runningTimer(S.state);
    if (!t || t.start !== S.recover.start){ S.recover = null; broadcast("recover-prompt", null); }
  }
  updateHeartbeat();
  scheduleFlush();
  return { ok: true, savedAt: S.savedAt };
}

/** Replace in-memory state with a version read from disk. */
function adopt(state, savedAt, why){
  S.state = state;
  S.savedAt = savedAt || Date.now();
  S.diskSavedAt = savedAt;
  S.dirty = false;
  store.log(`loaded data (${why}): ${state.projects.length} projects, ${state.entries.length} entries`);
  broadcast("data-changed", { state: S.state, savedAt: S.savedAt, reason: why });
  if (S.folderOk) applyCsv(store.writeCsvs(S.folder, S.state));   // CSVs must match the JSON
  updateHeartbeat();
  pushStatus();
}

// ---------- writing ----------
let flushTimer = null, retryTimer = null, csvTimer = null, csvAttempt = 0, folderTimer = null;

function scheduleFlush(){
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, SAVE_DEBOUNCE_MS);
  pushStatus();
}

/** Write pending changes now (synchronous, so it is safe in quit / close handlers). */
function flush(){
  clearTimeout(flushTimer); flushTimer = null;
  if (!store || !S.dirty || !S.state || S.holdWrites) return;
  if (!S.folderOk){
    const c = store.checkFolder(S.folder);
    if (!c.ok){ setFolderDown(c.error); return; }
    onFolderBack(); return;
  }
  try {
    const r = store.writeAll(S.folder, S.state, S.savedAt);
    S.diskSavedAt = S.savedAt; S.dirty = false; S.lastSavedAt = Date.now();
    if (S.lastError && !S.lastError.startsWith("CSV")) S.lastError = null;
    clearTimeout(retryTimer); retryTimer = null;
    applyCsv(r);
  } catch (e) {
    S.lastError = e.message;
    store.log(`save failed: ${e.message}`);
    const c = store.checkFolder(S.folder);
    if (!c.ok) setFolderDown(c.error);
    else if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; flush(); }, FOLDER_RETRY_MS);
  }
  pushStatus();
}

/** CSV result: a locked CSV never fails the save; retry with backoff (then every 30 s). */
function applyCsv(r){
  if (r.csvOk){
    S.csvOk = true; S.csvLocked = false; csvAttempt = 0;
    clearTimeout(csvTimer); csvTimer = null;
    if (S.lastError && S.lastError.startsWith("CSV")) S.lastError = null;
    return;
  }
  S.csvOk = false; S.csvLocked = r.csvLocked;
  S.lastError = r.csvLocked ? null : `CSV: ${r.csvError}`;
  if (csvAttempt === 0) store.log(`CSV not written: ${r.csvError}`);
  clearTimeout(csvTimer);
  csvTimer = setTimeout(retryCsv, CSV_RETRY_MS[Math.min(csvAttempt, CSV_RETRY_MS.length - 1)]);
  csvAttempt++;
}
function retryCsv(){
  csvTimer = null;
  if (S.dirty){ flush(); return; }                  // the next save writes the CSVs too
  if (!S.folderOk || !S.state) return;
  applyCsv(store.writeCsvs(S.folder, S.state));
  pushStatus();
}

// ---------- folder availability ----------
function setFolderDown(error){
  if (S.folderOk || S.folderError !== error) store.log(`data folder unavailable: ${S.folder} (${error})`);
  S.folderOk = false; S.folderError = error;
  stopWatch();
  if (!folderTimer) folderTimer = setInterval(() => {
    const c = store.checkFolder(S.folder);
    if (c.ok) onFolderBack();
  }, FOLDER_RETRY_MS);
  pushStatus();
}

/** Folder reachable again: write what we have, unless the file changed meanwhile (then ask). */
function onFolderBack(){
  clearInterval(folderTimer); folderTimer = null;
  S.folderOk = true; S.folderError = null;
  store.log(`data folder available: ${S.folder}`);
  startWatch();
  const r = store.readDataFile(S.folder);
  if (r.status === "ok" && r.savedAt !== S.diskSavedAt){
    if (S.dirty) askWhichVersion("The data folder is available again, but the file there was changed while it was unavailable.");
    else adopt(r.state, r.savedAt, "data folder back");
    return;
  }
  if (r.status === "corrupt"){ store.load(S.folder); S.dirty = true; }   // keeps the damaged copy
  if (S.dirty) flush(); else pushStatus();
}

// ---------- outside edits to the data file ----------
let unwatch = () => {}, watchTimer = null;
function startWatch(){
  stopWatch();
  unwatch = store.watch(S.folder, () => { clearTimeout(watchTimer); watchTimer = setTimeout(checkExternal, 400); });
}
function stopWatch(){ unwatch(); unwatch = () => {}; clearTimeout(watchTimer); }

function checkExternal(){
  if (!S.folderOk || S.holdWrites || !S.state) return;
  const r = store.readDataFile(S.folder);
  if (r.status === "missing"){
    const c = store.checkFolder(S.folder);
    if (!c.ok){ setFolderDown(c.error); return; }
    store.log("data file was deleted; recreating it");
    S.dirty = true; flush(); return;
  }
  if (r.status === "corrupt"){
    const l = store.load(S.folder);               // renames the damaged file
    store.log("data file was replaced with an unreadable file; rewriting from memory");
    dialog.showMessageBox(parentWin(), { type: "warning", message: "The data file was changed outside the app and can't be read.",
      detail: `It was kept as ${l.corruptKeptAs || "a .corrupt copy"} in ${S.folder}. The app's current data has been saved again.` });
    S.dirty = true; flush(); return;
  }
  if (r.status === "ok" && r.savedAt !== S.diskSavedAt){
    if (S.dirty) askWhichVersion("The data file was changed outside the app while you had unsaved changes.");
    else adopt(r.state, r.savedAt, "changed outside the app");
    return;
  }
  // a CSV was deleted: recreate it
  if (!store.exists(S.folder, store.FILES.entries) || !store.exists(S.folder, store.FILES.summary)){
    applyCsv(store.writeCsvs(S.folder, S.state)); pushStatus();
  }
}

async function askWhichVersion(message){
  if (S.holdWrites) return;
  S.holdWrites = true;
  try {
    const { response } = await dialog.showMessageBox(parentWin(), {
      type: "question", buttons: ["Keep the app's version", "Use the file's version"], defaultId: 0, cancelId: 0,
      message, detail: `Folder: ${S.folder}\n\nKeep the app's version: the file is overwritten (its current content is kept in backups/time-tracker-data.prev.json).\nUse the file's version: the app's unsaved changes are discarded.`,
    });
    S.holdWrites = false;
    if (response === 1){
      const r = store.readDataFile(S.folder);
      if (r.status === "ok"){ adopt(r.state, r.savedAt, "chosen file version"); return; }
    }
    S.dirty = true; flush();
  } finally { S.holdWrites = false; }
}

// =====================================================================
// Startup: folder, data source, migration
// =====================================================================
async function setupFolder(){
  const cfg = store.readConfig();
  if (cfg.dataFolder){ S.folder = cfg.dataFolder; return; }
  const def = store.defaultFolder;
  try { fs.mkdirSync(def, { recursive: true }); } catch {}
  const r = await dialog.showOpenDialog({
    title: "Choose where to save your time tracker data", defaultPath: def, buttonLabel: "Use this folder",
    properties: ["openDirectory", "createDirectory"],
  });
  if (r.canceled || !r.filePaths[0]){
    S.folder = def;
    S.notice = `No folder was chosen, so your data is saved in ${def}. You can change this in the tracker window.`;
  } else S.folder = r.filePaths[0];
  store.writeConfig({ ...cfg, dataFolder: S.folder });
  store.log(`data folder set to ${S.folder}${r.canceled ? " (default; picker cancelled)" : ""}`);
}

let resolving = null;
const ensureResolved = mirror => (resolving ||= resolveState(mirror));

/**
 * Pick the data source, in this order:
 *  1. time-tracker-data.json in the folder (with backup recovery if it is damaged)
 *  2. the renderer's localStorage copy (first run after the update = migration)
 *  3. defaults (the seeded charge codes in report-core.js)
 */
async function resolveState(mirror){
  const mirrorSavedAt = mirror && Number.isFinite(mirror.savedAt) ? mirror.savedAt : null;
  const mirrorOk = !!mirror && !core.validateState(mirror);
  const fromMirror = () => ({ projects: mirror.projects, codes: mirror.codes, titles: core.withTitles(mirror), entries: mirror.entries, loose: mirror.loose ?? null });
  let state, savedAt = null, source, dirty = false, notify = null;

  const c = store.checkFolder(S.folder);
  S.folderOk = c.ok; S.folderError = c.ok ? null : c.error;
  const r = c.ok ? store.load(S.folder) : { status: "folder-unavailable" };

  if (r.status === "ok"){
    state = r.state; savedAt = r.savedAt; source = r.source;
    if (r.recovered){
      dirty = true;
      S.notice = `Data restored from ${r.source}; the damaged file was kept as ${r.corruptKeptAs}.`;
      notify = { type: "warning", message: "Your data file was damaged, so it was restored from a backup.",
        detail: `Restored from: ${r.source}\nDamaged copy kept as: ${r.corruptKeptAs}\nFolder: ${S.folder}` };
    }
  } else if (r.status === "missing"){
    dirty = true;
    if (mirrorOk){
      state = fromMirror();
      const cfg = store.readConfig();
      source = cfg.migratedAt ? "localStorage copy (data file was missing)" : "localStorage (migrated)";
      if (!cfg.migratedAt) store.writeConfig({ ...cfg, migratedAt: new Date().toISOString(), migratedFrom: "localStorage timeTracker.v2" });
    } else { state = core.emptyState(); source = "defaults"; }
  } else if (r.status === "unrecoverable"){
    dirty = true;
    if (mirrorOk){
      state = fromMirror(); source = "localStorage copy (data file damaged, no readable backup)";
      S.notice = `Data restored from the app's local copy; the damaged file was kept as ${r.corruptKeptAs}.`;
      notify = { type: "warning", message: "Your data file was damaged and no backup could be read, so it was restored from the app's local copy.",
        detail: `Damaged copy kept as: ${r.corruptKeptAs}\nFolder: ${S.folder}` };
    } else {
      const { response } = await dialog.showMessageBox({
        type: "error", buttons: ["Start with empty data", "Quit"], defaultId: 1, cancelId: 1,
        message: "Your data file is damaged and no backup could be read.",
        detail: `The damaged file was kept as ${r.corruptKeptAs} in ${S.folder}.\n\nStart with empty data (the damaged copy stays in the folder), or quit and repair the file.`,
      });
      if (response === 1){ app.quit(); return new Promise(() => {}); }
      state = core.emptyState(); source = "defaults (after damaged file)";
    }
  } else {
    // folder unavailable (or unreadable): work from the local copy, save when it is back
    if (r.status === "error"){ S.folderOk = false; S.folderError = r.error; }
    if (mirrorOk){ state = fromMirror(); savedAt = mirrorSavedAt; source = "localStorage copy (data folder unavailable)"; }
    else { state = core.emptyState(); source = "defaults (data folder unavailable)"; }
    S.notice = `Data folder not available: ${S.folder}. Working from the local copy; changes are saved when it is back.`;
  }

  S.state = state; S.source = source; S.dirty = dirty;
  S.savedAt = savedAt || Date.now();
  S.diskSavedAt = r.status === "ok" && !r.recovered ? savedAt : (S.folderOk ? null : mirrorSavedAt);
  store.log(`data source: ${source} (${state.projects.length} projects, ${state.entries.length} entries)`);

  if (S.folderOk){ startWatch(); if (S.dirty) flush(); }
  else setFolderDown(S.folderError || "Folder not found");

  // A timer that was running while the app was not: ask before counting that time.
  checkStale(Math.max(store.readHeartbeat(), r.status === "ok" ? savedAt || 0 : 0));
  updateHeartbeat();
  if (notify) dialog.showMessageBox(parentWin(), notify);
  pushStatus();
}

// =====================================================================
// Heartbeat + stale-timer recovery
// =====================================================================
let hbTimer = null, lastBeat = 0;
const timerRunning = () => !!(S.state && core.runningTimer(S.state));
function beat(){ lastBeat = Date.now(); store.writeHeartbeat(lastBeat); }

function updateHeartbeat(){
  if (timerRunning() && !hbTimer){
    beat();
    hbTimer = setInterval(() => {
      if (Date.now() - lastBeat > STALE_TIMER_MS) checkStale(lastBeat);   // slept without a suspend event
      beat();
    }, HEARTBEAT_MS);
  } else if (!timerRunning() && hbTimer){ clearInterval(hbTimer); hbTimer = null; }
}

function checkStale(lastSeen){
  const t = S.state && core.runningTimer(S.state);
  if (!t || !lastSeen || S.recover) return;
  const seen = Math.max(lastSeen, t.start);
  if (Date.now() - seen <= STALE_TIMER_MS) return;
  S.recover = { label: t.label, start: t.start, lastSeenAt: seen, code: t.code, projectId: t.kind === "project" ? t.project.id : null };
  store.log(`timer "${t.label}" was running while the app was not; last seen ${new Date(seen).toISOString()}`);
  broadcast("recover-prompt", S.recover);
}

/** choice: "keep" (count to now) | "stop" (end at last seen) | "discard" (drop the running time). */
function resolveRecover(choice){
  const r = S.recover;
  if (!r) return { ok: true };
  S.recover = null;
  broadcast("recover-prompt", null);
  if (choice !== "stop" && choice !== "discard"){ store.log("stale timer: kept counting"); return { ok: true }; }
  const st = structuredClone(S.state);
  const t = core.runningTimer(st);
  if (!t || t.start !== r.start) return { ok: true };
  if (choice === "stop" && r.lastSeenAt - t.start >= 1000)
    st.entries.push({ id: crypto.randomUUID(), projectId: r.projectId, code: t.code, start: t.start, end: r.lastSeenAt });
  if (t.kind === "project") t.project.running = null; else st.loose = null;
  store.log(`stale timer: ${choice === "stop" ? `stopped at ${new Date(r.lastSeenAt).toISOString()}` : "discarded"}`);
  return accept(st, null);
}

// =====================================================================
// IPC
// =====================================================================
ipcMain.on("open-tracker", openTracker);
ipcMain.on("quit", () => app.quit());
ipcMain.on("minimize", () => widget && widget.minimize());
// Dragging: the window follows the real cursor, read here in main, as an absolute offset from
// where it was grabbed. (Summing the page's mouse deltas drifted: the page's screenX lags the
// window's own moves, and at 125–175 % scaling every step was rounded, so the cursor slipped off.)
let dragging = null;
function stopDrag(){
  if (!dragging) return;
  clearInterval(dragging.timer); dragging = null;
  savePos();
}
ipcMain.on("drag-start", (_e, dx, dy) => {
  if (!widget) return;
  stopDrag();
  const c = screen.getCursorScreenPoint();
  const [wx, wy] = widget.getPosition();
  // dx/dy: how far the pointer already moved before the drag threshold was crossed
  const d = { cx: c.x - Math.round(dx || 0), cy: c.y - Math.round(dy || 0), wx, wy, lx: wx, ly: wy };
  d.timer = setInterval(() => {
    if (!widget || widget.isDestroyed()) return stopDrag();
    const p = screen.getCursorScreenPoint();
    const x = d.wx + p.x - d.cx, y = d.wy + p.y - d.cy;
    if (x === d.lx && y === d.ly) return;
    d.lx = x; d.ly = y;
    // setBounds (not setPosition) so the size is re-applied on every step
    widget.setBounds({ x, y, width: W, height: curH });
  }, 8);
  dragging = d;
});
ipcMain.on("drag-end", stopDrag);
// The widget page asks for its height: just the button while running, full otherwise.
ipcMain.on("widget-height", (_e, h) => {
  if (!widget || widget.isDestroyed()) return;
  const want = Math.max(60, Math.min(H, Math.round(Number(h) || H)));
  if (want === curH) return;
  curH = want;
  const b = widget.getBounds();
  // growing back near the bottom of the screen: move up so the panel stays visible
  const wa = screen.getDisplayMatching(b).workArea;
  const y = Math.max(wa.y, Math.min(b.y, wa.y + wa.height - curH));
  widget.setBounds({ x: b.x, y, width: W, height: curH });
});

ipcMain.handle("data:load", async (_e, arg) => {
  await ensureResolved(arg && arg.mirror);
  return { state: S.state, savedAt: S.savedAt, source: S.source };
});
ipcMain.handle("data:save", (e, state) => accept(state, e.sender));
ipcMain.handle("recover:pending", () => S.recover);
ipcMain.handle("recover:resolve", (_e, choice) => resolveRecover(choice));
ipcMain.handle("storage:getInfo", () => info());
ipcMain.handle("storage:openFolder", async () => {
  const err = await shell.openPath(S.folder);
  return { ok: !err, error: err || undefined };
});
ipcMain.handle("storage:chooseFolder", e => chooseFolder(BrowserWindow.fromWebContents(e.sender)));

async function chooseFolder(win){
  const r = await dialog.showOpenDialog(win, {
    title: "Choose data folder", defaultPath: S.folder || store.defaultFolder, buttonLabel: "Use this folder",
    properties: ["openDirectory", "createDirectory"],
  });
  if (r.canceled || !r.filePaths[0]) return info();
  const folder = r.filePaths[0];
  if (S.folderOk && path.resolve(folder).toLowerCase() === path.resolve(S.folder).toLowerCase()) return info();
  const c = store.checkFolder(folder);
  if (!c.ok){
    await dialog.showMessageBox(win, { type: "error", message: "That folder can't be used.", detail: `${folder}\n${c.error}` });
    return info();
  }
  const existing = store.readDataFile(folder);
  if (existing.status === "ok" || existing.status === "corrupt"){
    const { response } = await dialog.showMessageBox(win, {
      type: "question", buttons: ["Load the data in that folder", "Overwrite it with my current data", "Cancel"],
      defaultId: 0, cancelId: 2, message: "That folder already has time tracker data.",
      detail: `${folder}\n\nLoad: switch to the data saved there. Your current data stays in ${S.folder}.\n` +
              `Overwrite: replace it with your current data. Its old file is kept in backups/time-tracker-data.prev.json.`,
    });
    if (response === 2) return info();
    if (response === 0){
      const l = store.load(folder);
      if (l.status !== "ok"){
        await dialog.showMessageBox(win, { type: "error", message: "The data in that folder can't be read.", detail: `${l.error || l.status}${l.corruptKeptAs ? `\nKept as ${l.corruptKeptAs}` : ""}` });
        return info();
      }
      switchFolder(folder);
      adopt(l.state, l.savedAt, `loaded from ${folder}`);
      if (l.recovered){ S.dirty = true; S.notice = `Data restored from ${l.source} in the new folder.`; flush(); }
      return info();
    }
    if (existing.status === "corrupt") store.load(folder);     // keep the damaged copy before overwriting
  }
  switchFolder(folder);
  S.dirty = true; flush();
  return info();
}

function switchFolder(folder){
  if (S.dirty && S.folderOk) flush();                            // old folder gets the latest first
  S.folder = folder; S.folderOk = true; S.folderError = null; S.diskSavedAt = null; S.notice = "";
  clearInterval(folderTimer); folderTimer = null;
  store.writeConfig({ ...store.readConfig(), dataFolder: folder });
  store.log(`data folder changed to ${folder}`);
  startWatch();
}

// =====================================================================
// App lifecycle
// =====================================================================
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (widget){ widget.show(); widget.focus(); } });
  // Groups both windows under the app's own taskbar icon instead of Electron's.
  app.setAppUserModelId("ProjectTimeTracker");
  app.whenReady().then(async () => {
    store = createStorage({ userData: app.getPath("userData"), documents: app.getPath("documents") });
    store.log(`start: userData=${app.getPath("userData")} packaged=${app.isPackaged}`);
    await setupFolder();
    createWidget();
    powerMonitor.on("suspend", () => { if (timerRunning()) beat(); flush(); });
    powerMonitor.on("lock-screen", () => { if (timerRunning()) beat(); });
    powerMonitor.on("resume", () => { checkStale(store.readHeartbeat()); if (timerRunning()) beat(); });
  });
  app.on("before-quit", () => { if (store && timerRunning()) beat(); flush(); });
  app.on("will-quit", () => { flush(); stopWatch(); });
  app.on("window-all-closed", () => app.quit());
}
