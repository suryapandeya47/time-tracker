/*
 * report-core.js: logic shared by the Reports view (index.html, loaded with <script>)
 * and the main process (require'd by storage.js), so the dashboard and the CSV files on
 * disk always use the same period, clipping and classification rules.
 *
 * Rules (must stay identical for app and CSV):
 *  - Periods are local time. Days run local midnight to local midnight, computed with
 *    new Date(y, m, d + 1) (never "+ 86 400 000 ms"), so 23 h / 25 h DST days are right.
 *  - Weeks start on Monday: dow = (getDay() + 6) % 7. Months run from the 1st to the 1st.
 *  - overlap() clips an entry to a period; entries crossing midnight are split per day.
 *  - Classification is by charge code: code.type === "DIRECT" is direct, everything else
 *    (including a missing or unknown code) is indirect. code.leave marks leave, which is a
 *    subset of its type bucket (HOL / VAC are INDIRECT, so leave sits inside indirect).
 *  - Hours are (ms / 3 600 000).toFixed(2); totals are summed from raw ms, never from rows.
 *
 * Difference between the CSV files and the in-app Reports:
 *  Running timers are NOT written to time-entries.csv / daily-summary.csv (the files would
 *  change every second). The in-app Reports include them live with end = Date.now().
 *  Once a timer is stopped its entry appears in both.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ReportCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const HOUR = 3600000;
  const NO_PROJECT = "Indirect (no project)";
  const UNASSIGNED = "Unassigned";
  const DEFAULT_CODES = [
    // Indirect (EXX) codes: no project
    { id: "E00", label: "Engineering Admin",               type: "INDIRECT", leave: false },
    { id: "E01", label: "Training / Education",            type: "INDIRECT", leave: false },
    { id: "E02", label: "CAD / PDM Issue Resolution",      type: "INDIRECT", leave: false },
    { id: "E03", label: "CAD / PDM Updates",               type: "INDIRECT", leave: false },
    { id: "E04", label: "CAD / PDM Customization",         type: "INDIRECT", leave: false },
    { id: "E10", label: "Sales/Demo Support",              type: "INDIRECT", leave: false },
    { id: "E11", label: "Model / Print Updates",           type: "INDIRECT", leave: false },
    { id: "E12", label: "Product Enhancements",            type: "INDIRECT", leave: false },
    { id: "E13", label: "Installed Product Support",       type: "INDIRECT", leave: false },
    { id: "E14", label: "Misc. Engineering",               type: "INDIRECT", leave: false },
    { id: "E15", label: "Purchasing / Vendor Support",     type: "INDIRECT", leave: false },
    { id: "E16", label: "Production Support",              type: "INDIRECT", leave: false },
    { id: "E17", label: "Service / Parts Support",         type: "INDIRECT", leave: false },
    { id: "E20", label: "Engineering Meetings",            type: "INDIRECT", leave: false },
    { id: "E21", label: "Production Meetings",             type: "INDIRECT", leave: false },
    { id: "E22", label: "Other Meetings",                  type: "INDIRECT", leave: false },
    { id: "E31", label: "Misc Non-Engineering",            type: "INDIRECT", leave: false },
    { id: "E32", label: "Travel Time",                     type: "INDIRECT", leave: false },
    { id: "E33", label: "SPO Meetings & Project Work",     type: "INDIRECT", leave: false },
    { id: "E34", label: "CI Team Meetings & Project Work", type: "INDIRECT", leave: false },
    // Direct codes: booked to a project
    { id: "10",  label: "Preliminary Design",              type: "DIRECT",   leave: false },
    { id: "20",  label: "Approval / Layout Prints",        type: "DIRECT",   leave: false },
    { id: "30",  label: "Detail Design / Modeling",        type: "DIRECT",   leave: false },
    { id: "40",  label: "Controls Design",                 type: "DIRECT",   leave: false },
    { id: "50",  label: "Programming",                     type: "DIRECT",   leave: false },
    { id: "60",  label: "Prints",                          type: "DIRECT",   leave: false },
    { id: "70",  label: "Production / Purchasing Support", type: "DIRECT",   leave: false },
    { id: "80",  label: "Manuals",                         type: "DIRECT",   leave: false },
    { id: "90",  label: "Testing",                         type: "DIRECT",   leave: false },
    // Leave: added as hours in the full tracker
    { id: "HOL", label: "Holiday",                         type: "INDIRECT", leave: true  },
    { id: "VAC", label: "Vacation",                        type: "INDIRECT", leave: true  },
  ];

  /**
   * Project titles (editable in the tracker). Each has a number prefix (stored as a one-item
   * `prefixes` list) and the number it starts at; the next number is suggested from those.
   */
  const DEFAULT_TITLES = [
    { name: "Extruder",  prefixes: ["EXT-"],                start: 1001, color: "#b45309" },
    { name: "OPTI-B",    prefixes: ["OPTI-B-"],             start: 1001, color: "#1d4ed8" },
    { name: "OPTI-C",    prefixes: ["OPTI-C-"],             start: 1001, color: "#a21caf" },
    { name: "OPTI-70",   prefixes: ["OPTI-70-"],            start: 7001, color: "#7c3aed" },
    { name: "COV",       prefixes: ["COV-"],                start: 2001, color: "#0f766e" },
    { name: "Mini COV",  prefixes: ["MCOV-"],               start: 3001, color: "#0891b2" },
    { name: "JET Knife", prefixes: ["JK-"],                 start: 5001, color: "#be123c" },
  ];
  const TITLE_COLORS = ["#b45309", "#1d4ed8", "#7c3aed", "#0f766e", "#0891b2", "#be123c",
    "#4d7c0f", "#c2410c", "#4338ca", "#a21caf", "#0369a1", "#475569"];

  /**
   * The state's title list, or the defaults for data saved before titles were editable.
   * Any title a project uses that is not in the list is added, so no project loses its title.
   */
  function withTitles(state) {
    let titles = Array.isArray(state.titles) ? state.titles.map(t => ({ ...t })) : DEFAULT_TITLES.map(t => ({ ...t, prefixes: [...t.prefixes] }));
    splitOptiBC(state, titles);
    titles = titles.filter(t => t.name !== OLD_OPTI);
    for (const p of state.projects || []) {
      if (p.type && !titles.some(t => t.name === p.type)) {
        const used = new Set(titles.map(t => t.color));
        titles.push({ name: p.type, prefixes: [], start: 1001, color: TITLE_COLORS.find(c => !used.has(c)) || TITLE_COLORS[0] });
      }
    }
    return titles;
  }

  /**
   * The old combined "OPTI-B/C" title became two titles, "OPTI-B" and "OPTI-C". Its projects move
   * to the one matching their number (OPTI-B-… -> OPTI-B, anything else -> OPTI-C), and the two
   * titles are added where the old one was. Changes state.projects in place; does nothing once done.
   */
  const OLD_OPTI = "OPTI-B/C";
  function splitOptiBC(state, titles) {
    const projects = state.projects || [];
    const i = titles.findIndex(t => t.name === OLD_OPTI);
    if (i < 0 && !projects.some(p => p.type === OLD_OPTI)) return;
    for (const p of projects)
      if (p.type === OLD_OPTI) p.type = /^OPTI-B-/i.test(p.number || "") ? "OPTI-B" : "OPTI-C";
    const add = DEFAULT_TITLES.filter(d => d.name === "OPTI-B" || d.name === "OPTI-C")
      .filter(d => !titles.some(t => t.name === d.name)).map(d => ({ ...d, prefixes: [...d.prefixes] }));
    titles.splice(i < 0 ? titles.length : i, 0, ...add);
  }

  /** Display order: indirect codes, then direct codes, then leave; each group by ID (E2 before E10). */
  function sortCodes(codes) {
    const rank = c => (c.leave ? 2 : c.type === "DIRECT" ? 1 : 0);
    return [...codes].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  }

  // ---------- local calendar helpers ----------
  const pad = n => String(n).padStart(2, "0");
  function startOfDay(t) { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
  function nextDay(t) { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); }
  function weekStart(t) {
    const d = new Date(startOfDay(t));
    const dow = (d.getDay() + 6) % 7;                       // Monday = 0
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow).getTime();
  }
  function ymd(t) { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function monthKey(t) { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
  function localStamp(t) { const d = new Date(t); return `${ymd(t)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }

  /** [start, end) of the day / week / month containing anchor, in local time. */
  function range(period, anchor) {
    const s = startOfDay(anchor);
    if (period === "day") return [s, nextDay(s)];
    if (period === "week") {
      const a = weekStart(s), d = new Date(a);
      return [a, new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7).getTime()];
    }
    const d = new Date(s);
    return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()];
  }

  const overlap = (e, a, b) => Math.max(0, Math.min(e.end, b) - Math.max(e.start, a));
  const hrs = ms => (ms / HOUR).toFixed(2);
  // CSV column hours_exact: summing many rows of the 2-decimal "hours" column can drift by
  // 0.01 from the app's totals (which round once, after summing raw ms). Pivot on hours_exact
  // to match the app exactly.
  const hrsExact = ms => (ms / HOUR).toFixed(6);

  /** Pieces of an entry, one per local calendar day it touches. */
  function daySegments(e) {
    const segs = [];
    for (let a = e.start; a < e.end; ) {
      const b = Math.min(e.end, nextDay(a));
      segs.push({ start: a, end: b });
      a = b;
    }
    return segs;
  }

  // ---------- classification ----------
  function codeIndex(codes) { const m = new Map(); for (const c of codes || []) m.set(c.id, c); return m; }
  /** code: the code object, or undefined for a missing / unknown code. */
  function classify(code) {
    return { bucket: code && code.type === "DIRECT" ? "DIRECT" : "INDIRECT", leave: !!(code && code.leave) };
  }
  function codeLabel(id, code) { if (!id) return UNASSIGNED; return code ? code.label : id; }

  /** Totals for [a, b): the numbers behind the Reports tiles and tables. */
  function summarize(entries, codes, a, b) {
    const idx = codeIndex(codes);
    const byProj = {}, byCode = {}, matrix = {}, inPeriod = [];
    let total = 0, direct = 0, indirect = 0, leave = 0;
    for (const e of entries) {
      const ms = overlap(e, a, b); if (!ms) continue;
      inPeriod.push({ ...e, ms });
      const pk = e.projectId || "", ck = e.code || "";
      total += ms;
      byProj[pk] = (byProj[pk] || 0) + ms;
      byCode[ck] = (byCode[ck] || 0) + ms;
      (matrix[pk] ||= {})[ck] = (matrix[pk][ck] || 0) + ms;
      const k = classify(idx.get(e.code));
      if (k.leave) leave += ms;
      if (k.bucket === "DIRECT") direct += ms; else indirect += ms;
    }
    return { a, b, total, direct, indirect, leave, byProj, byCode, matrix, inPeriod };
  }

  /** Per-day direct / indirect / leave ms for [a, b), one item per local day. */
  function dailyTotals(entries, codes, a, b) {
    const idx = codeIndex(codes), days = [];
    for (let t = a; t < b; t = nextDay(t)) {
      const t1 = nextDay(t);
      let direct = 0, indirect = 0, leave = 0;
      for (const e of entries) {
        const ms = overlap(e, t, t1); if (!ms) continue;
        const k = classify(idx.get(e.code));
        if (k.bucket === "DIRECT") direct += ms; else indirect += ms;
        if (k.leave) leave += ms;
      }
      days.push({ day: t, direct, indirect, leave });
    }
    return days;
  }

  // ---------- CSV (UTF-8 BOM, CRLF, every cell quoted, " doubled) ----------
  const csvCell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const toCsv = rows => "﻿" + rows.map(r => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const bool = v => (v ? "TRUE" : "FALSE");

  const ENTRY_COLUMNS = ["entry_id", "segment", "date", "week_start", "month", "start_local", "end_local",
    "start_iso", "end_iso", "hours", "project_id", "project_name", "project_number", "project_title",
    "project_desc", "code_id", "code_label", "code_bucket", "is_leave", "is_manual", "hours_exact"];
  const SUMMARY_COLUMNS = ["date", "week_start", "month", "project_title", "project_name", "project_number",
    "code_label", "code_bucket", "is_leave", "hours", "hours_exact"];

  /** Every stopped entry, split at local midnight: one row per entry per day. */
  function entrySegments(state) {
    const codes = codeIndex(state.codes), projs = new Map((state.projects || []).map(p => [p.id, p]));
    const sorted = [...state.entries].sort((x, y) => x.start - y.start || String(x.id).localeCompare(String(y.id)));
    const out = [];
    for (const e of sorted) {
      const p = e.projectId ? projs.get(e.projectId) : null;
      const c = e.code ? codes.get(e.code) : undefined;
      const k = classify(c);
      daySegments(e).forEach((s, i) => out.push({ e, p, c, k, seg: i + 1, start: s.start, end: s.end }));
    }
    return out;
  }

  function entriesCsv(state) {
    const rows = [ENTRY_COLUMNS];
    for (const { e, p, c, k, seg, start, end } of entrySegments(state)) {
      rows.push([e.id, seg, ymd(start), ymd(weekStart(start)), monthKey(start), localStamp(start), localStamp(end),
        new Date(start).toISOString(), new Date(end).toISOString(), hrs(end - start),
        e.projectId || "", p ? p.name : NO_PROJECT, p ? p.number : "", p ? p.type : "", p ? p.desc || "" : "",
        e.code || "", codeLabel(e.code, c), k.bucket, bool(k.leave), bool(e.manual), hrsExact(end - start)]);
    }
    return toCsv(rows);
  }

  /** day x project x code, summed from raw ms and rounded once. */
  function dailySummaryCsv(state) {
    const groups = new Map();
    for (const { e, p, c, k, start, end } of entrySegments(state)) {
      const key = `${ymd(start)}\u0000${e.projectId || ""}\u0000${e.code || ""}`;
      let g = groups.get(key);
      if (!g) groups.set(key, g = { day: start, p, code: e.code, c, k, ms: 0 });
      g.ms += end - start;
    }
    const list = [...groups.values()].map(g => ({
      cells: [ymd(g.day), ymd(weekStart(g.day)), monthKey(g.day), g.p ? g.p.type : "", g.p ? g.p.name : NO_PROJECT,
        g.p ? g.p.number : "", codeLabel(g.code, g.c), g.k.bucket, bool(g.k.leave), hrs(g.ms), hrsExact(g.ms)],
    }));
    list.sort((x, y) => x.cells[0].localeCompare(y.cells[0]) || x.cells[4].localeCompare(y.cells[4]) || x.cells[6].localeCompare(y.cells[6]));
    return toCsv([SUMMARY_COLUMNS, ...list.map(x => x.cells)]);
  }

  // ---------- state helpers ----------
  function emptyState() {
    return { projects: [], codes: DEFAULT_CODES.map(c => ({ ...c })), titles: withTitles({}), entries: [], loose: null };
  }

  /** First-version localStorage format (array of projects with sessions) -> current format. */
  function migrateV1(v1, uid) {
    const d = emptyState();
    for (const p of v1) {
      d.projects.push({ id: p.id, name: p.name, type: p.type, number: p.number, desc: p.desc, code: null,
        running: p.running ? { start: p.running, code: null } : null });
      for (const s of p.sessions || []) d.entries.push({ id: uid(), projectId: p.id, code: null, start: s.start, end: s.end });
    }
    return d;
  }

  const isNum = v => typeof v === "number" && Number.isFinite(v);
  const isStr = v => typeof v === "string" && v.length > 0;
  function badTimer(t) { return t != null && (typeof t !== "object" || !isNum(t.start) || (t.code != null && typeof t.code !== "string")); }

  /** Returns null when the state is usable, otherwise a short reason. */
  function validateState(s) {
    if (!s || typeof s !== "object") return "not an object";
    for (const k of ["projects", "codes", "entries"]) if (!Array.isArray(s[k])) return `${k} is not an array`;
    for (const [i, p] of s.projects.entries()) {
      if (!p || !isStr(p.id)) return `project ${i} has no string id`;
      if (badTimer(p.running)) return `project ${p.id} has an invalid running timer`;
    }
    for (const [i, c] of s.codes.entries()) if (!c || !isStr(c.id)) return `code ${i} has no string id`;
    if (s.titles != null) {                     // optional: data saved before titles were editable has none
      if (!Array.isArray(s.titles)) return "titles is not an array";
      for (const [i, t] of s.titles.entries())
        if (!t || !isStr(t.name) || !Array.isArray(t.prefixes) || !t.prefixes.every(x => typeof x === "string")) return `title ${i} is invalid`;
    }
    for (const [i, e] of s.entries.entries()) {
      if (!e || !isStr(e.id)) return `entry ${i} has no string id`;
      if (!isNum(e.start) || !isNum(e.end)) return `entry ${e.id} has a non-numeric start/end`;
      if (e.end < e.start) return `entry ${e.id} ends before it starts`;
      if (e.projectId != null && typeof e.projectId !== "string") return `entry ${e.id} has an invalid projectId`;
    }
    if (badTimer(s.loose)) return "loose timer is invalid";
    return null;
  }

  /** The running timer, if any: { kind, project?, start, code, label }. */
  function runningTimer(s) {
    const p = (s.projects || []).find(x => x.running);
    if (p) return { kind: "project", project: p, start: p.running.start, code: p.running.code, label: `${p.name} (${p.running.code || UNASSIGNED})` };
    if (s.loose) return { kind: "loose", start: s.loose.start, code: s.loose.code, label: s.loose.code || UNASSIGNED };
    return null;
  }

  return {
    HOUR, NO_PROJECT, UNASSIGNED, DEFAULT_CODES, DEFAULT_TITLES, TITLE_COLORS, withTitles, ENTRY_COLUMNS, SUMMARY_COLUMNS,
    startOfDay, nextDay, weekStart, ymd, monthKey, localStamp, range, overlap, hrs, hrsExact, daySegments,
    codeIndex, classify, codeLabel, sortCodes, summarize, dailyTotals,
    csvCell, toCsv, entriesCsv, dailySummaryCsv,
    emptyState, migrateV1, validateState, runningTimer,
  };
});
