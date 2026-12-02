#!/usr/bin/env node
// Launches the Time Tracker app from any terminal and hands the terminal back.
const { spawn } = require("child_process");
const path = require("path");

const appDir = path.join(__dirname, "..");
let electron;
try {
  electron = require(path.join(appDir, "node_modules", "electron")); // path to electron.exe
} catch {
  console.error("Electron is not installed. Run `npm install` in " + appDir);
  process.exit(1);
}

const child = spawn(electron, [appDir], { detached: true, stdio: "ignore", windowsHide: false });
child.on("error", e => { console.error("Could not start Time Tracker: " + e.message); process.exit(1); });
child.unref();
console.log("Time Tracker started.");
