# Desktop app for Windows and Linux

The Windows and Linux counterpart of the macOS `TILL.app` (`packaging/macos`). It is an Electron
port of `packaging/macos/TillApp.swift`, and that file stays the contract: when one of them changes
behaviour, the other follows.

## What it does

- Starts `till up --no-open` (with `TILL_SUPERVISED=app`), or adopts the `till up` that the support
  directory's `up.lock` names on its port. Quit stops the server in both cases, as on the Mac: TERM,
  then KILL after 5 seconds. On Windows a signal is always a hard stop, and SQLite's WAL keeps every
  committed write.
- Loads nothing until the server proves it holds the owner-only key (`POST /studio/prove`). Then it
  loads `http://127.0.0.1:<port>/#t=<ticket>`. The ticket is a one-time HMAC-SHA256 over the lock's
  pid and start time, so the key never leaves `studio.key`. The app proves the server again after
  every load, before any Studio navigation a page starts, and every 5 seconds.
- `rekey` from the Studio (at most once per 10 s) reloads with a fresh ticket. `tillPick` opens the
  native file picker. When the server exits 75 (a book switch), the app restarts it and reloads. A
  crash restarts it at most once a minute.
- The window only ever loads the Studio on `127.0.0.1:<port>` and the app's own message pages. Other
  http(s) and mailto links open in the system browser, and every other scheme is refused. The
  renderer runs with `contextIsolation`, `sandbox` and no Node. `preload.cjs` exposes only the two
  bridges the Swift app exposes, under the names the Studio already looks for
  (`window.webkit.messageHandlers.till` and `.tillPick`).
- One instance per user. German or English by the system language.

The server runs on Electron's own Node (`ELECTRON_RUN_AS_NODE=1`) from the bundled payload at
`resources/app`, so a machine without Node runs it.

## Configuration

Same file and keys as on the Mac: `~/.till/app.json`, or the file `TILL_APP_CONFIG` names.

```json
{ "command": "~/.till/run-studio.sh", "port": 8790, "supportDir": "~/.till/books", "logFile": "..." }
```

Defaults: no command (the bundled payload), port 8788, support dir `~/.till`. The log goes to
`%LOCALAPPDATA%\TILL\TILL.log` on Windows and `$XDG_STATE_HOME/TILL/TILL.log` (or
`~/.local/state/TILL/TILL.log`) on Linux. On Linux, `command` runs through a login shell with
`exec`. On Windows it runs through `cmd.exe`, and the app follows the pid that the lock names.

## Building

```
npm ci && (cd app && npm ci)                    # at the repository root
node packaging/desktop/build-payload.mjs        # npm pack + production deps -> packaging/desktop/payload
cd packaging/desktop && npm ci
npm run dist:win     # on Windows: out/TILL-windows-x64-setup.exe (+ .appx with the identity below)
npm run dist:linux   # on Linux:   out/TILL-linux-x86_64.AppImage, out/TILL-linux-amd64.deb
npm start            # a dev window on this machine, with the payload above
```

`build-payload.mjs --smoke <electron binary>` also opens SQLite and runs `till version` on that
runtime. The release build is `.github/workflows/desktop-release.yml` in the public repository: it
builds both platforms and uploads them to the GitHub release. Started by hand with `upload` off, it
builds any branch and keeps the files on the run only.

## Microsoft Store identity

The `.appx` carries the identity that Partner Center reserved for TILL (Partner Center > Apps and
games > TILL Books > Product management > Product identity). The values are not secret and stand in
`electron-builder.config.cjs`. To publish your own build, replace them through the environment, or
through repository variables of the same name in the release workflow:

| Variable | Partner Center field | Default |
|---|---|---|
| `TILL_APPX_IDENTITY_NAME` | Package/Identity/Name | `NomadikGmbH.TILLBooks` |
| `TILL_APPX_PUBLISHER` | Package/Identity/Publisher | `CN=55EA33D0-5006-4E93-B47B-976C37220DE4` |
| `TILL_APPX_DISPLAY_NAME` | the reserved app name | `TILL Books` |
| `TILL_APPX_VERSION` | the package version | from `store-version.cjs`, `1.0.0-beta.12` is `1.0.1200.0` |
| `TILL_APPX_APPLICATION_ID` | the manifest Application Id | `TILL` |

The Store refuses a package whose name is not reserved. "TILL" alone is taken there, so the Store
app is called "TILL Books"; the direct downloads stay "TILL". `publisherDisplayName` is fixed to
"Nomadik GmbH". Microsoft re-signs a Store submission, so the appx needs no certificate. The NSIS
setup is unsigned for now, and SmartScreen will warn until it is signed.
