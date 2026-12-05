// storage.js: all filesystem access for tracker data (main process only).
//
// <DataFolder>/
//   time-tracker-data.json        source of truth (full state + savedAt)
//   time-entries.csv              one row per entry per local day (see report-core.js)
//   daily-summary.csv             day x project x code
//   backups/time-tracker-data.YYYY-MM-DD.json   first save of each day, last 30 kept
//   backups/time-tracker-data.prev.json         previous good version before each overwrite
//
// <userData>/config.json      { dataFolder, ... }    (next to widget-position.json)
// <userData>/heartbeat.json   { lastSeenAt }         written while a timer runs
// <userData>/storage.log      which data source was used, recoveries, errors
//
// Every write is atomic: write *.tmp, fsync, rename over the target.
const fs = require("fs");
const path = require("path");
const core = require("./report-core");

const FILES = { data: "time-tracker-data.json", entries: "time-entries.csv", summary: "daily-summary.csv" };
const BACKUP_DIR = "backups";
const PREV = "time-tracker-data.prev.json";
const KEEP_DAILY = 30;
const DAILY_RE = /^time-tracker-data\.(\d{4}-\d{2}-\d{2})\.json$/;
const LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function createStorage({ userData, documents }) {
  const configFile = path.join(userData, "config.json");
  const heartbeatFile = path.join(userData, "heartbeat.json");
  const logFile = path.join(userData, "storage.log");
  const defaultFolder = path.join(documents, "TimeTracker");

  function log(msg) {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log("[storage]", msg);
    try { fs.appendFileSync(logFile, line + "\r\n"); } catch {}
  }

  // ---------- small file helpers ----------
  function writeAtomic(file, content) {
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w");
    try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.renameSync(tmp, file); }
    catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  }
  function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

  // ---------- config ----------
  function readConfig() { try { return readJson(configFile); } catch { return {}; } }
  function writeConfig(cfg) {
    fs.mkdirSync(userData, { recursive: true });
    writeAtomic(configFile, JSON.stringify(cfg, null, 2));
  }

  // ---------- heartbeat ----------
  function readHeartbeat() { try { const h = readJson(heartbeatFile); return Number.isFinite(h.lastSeenAt) ? h.lastSeenAt : 0; } catch { return 0; } }
  function writeHeartbeat(t) { try { writeAtomic(heartbeatFile, JSON.stringify({ lastSeenAt: t })); } catch (e) { log(`heartbeat write failed: ${e.message}`); } }

  // ---------- folder ----------
  /** Exists, is a directory and accepts a write. */
  function checkFolder(folder) {
    try {
      if (!fs.statSync(folder).isDirectory()) return { ok: false, error: "Not a folder" };
      const probe = path.join(folder, `.write-test-${process.pid}`);
      fs.writeFileSync(probe, "ok"); fs.unlinkSync(probe);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.code === "ENOENT" ? "Folder not found" : e.message };
    }
  }

  // ---------- reading ----------
  /** Parse + validate a data document. Returns { state, savedAt } or throws. */
  function parseDoc(text) {
    const doc = JSON.parse(text);
    const bad = core.validateState(doc);
    if (bad) throw new Error(`invalid data: ${bad}`);
    const { projects, codes, entries } = doc;
    return { state: { projects, codes, titles: core.withTitles(doc), entries, loose: doc.loose ?? null }, savedAt: Number.isFinite(doc.savedAt) ? doc.savedAt : 0 };
  }

  /** Just the main file: { status: "missing" | "ok" | "corrupt", state, savedAt, error } */
  function readDataFile(folder) {
    const file = path.join(folder, FILES.data);
    let text;
    try { text = fs.readFileSync(file, "utf8"); }
    catch (e) { if (e.code === "ENOENT") return { status: "missing" }; return { status: "error", error: e.message }; }
    try { return { status: "ok", ...parseDoc(text) }; }
    catch (e) { return { status: "corrupt", error: e.message }; }
  }

  function datedBackups(folder) {
    try {
      return fs.readdirSync(path.join(folder, BACKUP_DIR)).filter(n => DAILY_RE.test(n)).sort().reverse();
    } catch { return []; }
  }

  /**
   * Load with recovery. A corrupt main file is renamed to time-tracker-data.corrupt-<ts>.json
   * (never overwritten), then backups/prev.json and the newest dated backups are tried.
   * Returns { status: "ok" | "missing" | "unrecoverable" | "error", state, savedAt, source, corruptKeptAs, error }.
   */
  function load(folder) {
    const r = readDataFile(folder);
    if (r.status === "ok") return { ...r, source: FILES.data };
    if (r.status !== "corrupt") return r;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const corruptKeptAs = `time-tracker-data.corrupt-${stamp}.json`;
    try { fs.renameSync(path.join(folder, FILES.data), path.join(folder, corruptKeptAs)); }
    catch (e) { log(`could not rename corrupt file: ${e.message}`); }
    log(`${FILES.data} is damaged (${r.error}); kept as ${corruptKeptAs}`);

    const candidates = [PREV, ...datedBackups(folder)];
    for (const name of candidates) {
      try {
        const got = parseDoc(fs.readFileSync(path.join(folder, BACKUP_DIR, name), "utf8"));
        log(`restored from ${BACKUP_DIR}/${name}`);
        return { status: "ok", ...got, source: `${BACKUP_DIR}/${name}`, recovered: true, corruptKeptAs, error: r.error };
      } catch {}
    }
    return { status: "unrecoverable", corruptKeptAs, error: r.error };
  }

  // ---------- writing ----------
  function docText(state, savedAt) {
    const { projects, codes, entries } = state;
    return JSON.stringify({ format: "project-time-tracker", version: 2, savedAt, projects, codes, titles: core.withTitles(state), entries, loose: state.loose ?? null }, null, 2);
  }

  /** CSVs only. Returns { csvOk, csvLocked, csvError }. Never throws. */
  function writeCsvs(folder, state) {
    try {
      writeAtomic(path.join(folder, FILES.entries), core.entriesCsv(state));
      writeAtomic(path.join(folder, FILES.summary), core.dailySummaryCsv(state));
      return { csvOk: true, csvLocked: false, csvError: null };
    } catch (e) {
      return { csvOk: false, csvLocked: LOCK_CODES.has(e.code), csvError: e.message };
    }
  }

  /**
   * JSON (+ backups), then CSVs. Throws if the JSON write fails; a locked CSV does not
   * fail the save, it is reported in the result so the caller can retry.
   */
  function writeAll(folder, state, savedAt) {
    const backups = path.join(folder, BACKUP_DIR);
    fs.mkdirSync(backups, { recursive: true });
    const main = path.join(folder, FILES.data);
    const text = docText(state, savedAt);

    // keep the previous good version before overwriting it
    try {
      const old = fs.readFileSync(main, "utf8");
      parseDoc(old);
      writeAtomic(path.join(backups, PREV), old);
    } catch (e) { if (e.code !== "ENOENT") log(`previous version not backed up: ${e.message}`); }

    writeAtomic(main, text);

    const daily = path.join(backups, `time-tracker-data.${core.ymd(Date.now())}.json`);
    if (!fs.existsSync(daily)) {
      writeAtomic(daily, text);
      for (const old of datedBackups(folder).slice(KEEP_DAILY)) {
        try { fs.unlinkSync(path.join(backups, old)); } catch {}
      }
    }
    return writeCsvs(folder, state);
  }

  // ---------- watching ----------
  /** Calls cb(name) for changes to our three files in folder. Returns a close() function. */
  function watch(folder, cb) {
    try {
      const w = fs.watch(folder, { persistent: false }, (_evt, name) => {
        if (name && Object.values(FILES).includes(String(name))) cb(String(name));
      });
      w.on("error", e => log(`watch error: ${e.message}`));
      return () => { try { w.close(); } catch {} };
    } catch (e) { log(`cannot watch ${folder}: ${e.message}`); return () => {}; }
  }

  return {
    FILES, defaultFolder, log, readConfig, writeConfig, readHeartbeat, writeHeartbeat,
    checkFolder, readDataFile, load, writeAll, writeCsvs, watch,
    exists: (folder, name) => fs.existsSync(path.join(folder, name)),
  };
}

module.exports = { createStorage, FILES };
