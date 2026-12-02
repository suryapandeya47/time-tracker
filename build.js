// Builds dist/Project Time Tracker/Project Time Tracker.exe (Windows x64).
// Same layout electron-packager produces: the Electron runtime with electron.exe renamed,
// and this app's files in resources/app. Run with:  npm run build
const fs = require("fs");
const path = require("path");

const NAME = "Project Time Tracker";
const APP_FILES = ["package.json", "main.js", "preload.js", "storage.js", "report-core.js", "index.html", "widget.html", "icon.ico"];

const root = __dirname;
const runtime = path.join(root, "node_modules", "electron", "dist");
// node build.js --out <dir>  builds into <dir>/Project Time Tracker instead of dist/ (e.g. while the app is running)
const outArg = process.argv.indexOf("--out");
const out = outArg > 0 && process.argv[outArg + 1] ? path.resolve(process.argv[outArg + 1], NAME) : path.join(root, "dist", NAME);

if (!fs.existsSync(path.join(runtime, "electron.exe"))) {
  console.error("Electron runtime not found in node_modules/electron/dist. Run npm install first.");
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(runtime, out, { recursive: true });
fs.renameSync(path.join(out, "electron.exe"), path.join(out, `${NAME}.exe`));
fs.rmSync(path.join(out, "resources", "default_app.asar"), { force: true });

const appDir = path.join(out, "resources", "app");
fs.mkdirSync(appDir, { recursive: true });
for (const f of APP_FILES) fs.copyFileSync(path.join(root, f), path.join(appDir, f));

// The packaged app has no dev dependencies.
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
delete pkg.devDependencies; delete pkg.scripts; delete pkg.allowScripts;
fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify(pkg, null, 2));

// Put our icon and name into the exe itself (Explorer, taskbar pin, Alt+Tab).
(async () => {
  const exe = path.join(out, `${NAME}.exe`);
  const { rcedit } = await import("rcedit");
  await rcedit(exe, {
    icon: path.join(root, "icon.ico"),
    "file-version": pkg.version,
    "product-version": pkg.version,
    "version-string": {
      ProductName: NAME, FileDescription: NAME,
      InternalName: NAME, OriginalFilename: `${NAME}.exe`,
    },
  });
  console.log(`Built: ${exe}`);
})().catch(e => { console.error("Setting the exe icon failed:", e.message); process.exit(1); });
