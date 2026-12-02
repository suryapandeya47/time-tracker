# Project Time Tracker

Always-on-top project time tracker with charge codes, built with Electron.

## Setup

Requires [Node.js](https://nodejs.org/). In the project folder:

```powershell
npm install
```

## Open the app from any terminal

Register the `time-tracker` command once, from the project folder:

```powershell
npm link
```

Then, from any folder in PowerShell, cmd or Git Bash:

```powershell
time-tracker
```

The app starts and the terminal is free to use again; closing the terminal does not close the app. Only one copy runs at a time, so if the tracker is already open, the command brings the existing widget to the front.

The command points at this project folder. If you move the folder, run `npm link` again from its new location. To remove the command:

```powershell
npm unlink -g project-time-tracker
```

## Other ways to run it

- `npm start`: run from the project folder (keeps the terminal attached).
- `npm run build`: build a standalone `dist/Project Time Tracker/Project Time Tracker.exe`.

## Where your data is saved

On first launch the app asks for a data folder (default `Documents\TimeTracker`). You can change it any time in the tracker window with **Change folder…**. The folder holds:

| File | What it is |
|---|---|
| `time-tracker-data.json` | All projects, codes and time entries. This is the source of truth. |
| `time-entries.csv` | One row per entry per day (entries crossing midnight are split), kept up to date for Excel / Power BI. |
| `daily-summary.csv` | Hours per day × project × charge code. |
| `backups/` | `time-tracker-data.prev.json` (the version before the last save) and the first save of each day for the last 30 days. |

- Every change is saved automatically within about half a second.
- Running timers are not in the CSVs until they are stopped; the in-app Reports include them live.
- Sum the `hours_exact` column to match the app's totals exactly. The `hours` column is rounded to 2 decimals per row, so summing many rows can be off by 0.01.
- If a CSV is open in Excel, the JSON still saves and the CSV is rewritten once Excel releases it.
- If a timer was running while the app was closed, killed or asleep for more than 5 minutes, the app asks whether to keep the time, stop the timer at the last moment it was seen, or discard it.
- App settings (chosen folder, widget position, heartbeat, `storage.log`) are in `%APPDATA%\Project Time Tracker`.
