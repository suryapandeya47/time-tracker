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
