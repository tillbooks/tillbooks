// main.mjs: the TILL desktop app for Windows and Linux, an Electron port of packaging/macos/TillApp.swift.
//
// THE CONTRACT IS THE MAC APP'S. Read TillApp.swift first: every behaviour here mirrors it, and the
// comments name the Swift function each part ports. In short:
//   - start `till up --no-open` (TILL_SUPERVISED=app), or ADOPT the `till up` the support directory's
//     lock names on our port; Quit stops the server either way (the Mac app does the same: "ADOPTS a
//     running one on the same port and support dir, so Quit still stops it"): TERM, then KILL after 5 s;
//   - load nothing until the server PROVES it holds the owner-only key (`POST /studio/prove`), then
//     load `http://127.0.0.1:<port>/#t=<ticket>`, a one-time HMAC-SHA256 ticket over the lock's pid and
//     start time, so the key never leaves its file;
//   - re-prove after every load, before any Studio navigation the page starts itself, and every 5 s;
//   - the Studio's `rekey` (at most once per 10 s) reloads with a fresh ticket; `tillPick` opens the
//     native file picker; a server exit 75 (a book switch) restarts it and reloads, a crash restarts
//     it at most once a minute;
//   - the window only ever loads the Studio on 127.0.0.1:<port> (and the app's own message pages);
//     other http(s) and mailto links open in the system browser, any other scheme is refused.
//
// THE SERVER RUNS ON ELECTRON'S OWN NODE: `process.execPath` with ELECTRON_RUN_AS_NODE=1 and the
// bundled payload's `bin/till.mjs` (packaging/desktop/build-payload.mjs), so a machine with no Node
// installed runs it. `~/.till/app.json` (or TILL_APP_CONFIG) overrides it exactly as on the Mac:
// { "command", "port", "supportDir", "logFile" }.

import { app, BrowserWindow, Menu, dialog, ipcMain, session, shell } from 'electron';
import { spawn, execFile } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  baseUrl,
  classifyNavigation,
  isAgentLink,
  deriveTicket,
  expectedProof,
  isAlive,
  isGerman,
  isStudioUrl,
  isTrustedSender,
  loadConfig,
  looksLikeNodeChildArgv,
  messageHtml,
  parseLsofPids,
  parseNetstatPids,
  parseSsPids,
  proofMatches,
  randomNonce,
  readLiveLock,
  readStudioKey,
  shellQuote,
  uniqueDownloadPath,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === 'win32';

// A helper the server spawned through `process.execPath` with a scrubbed environment lands here as
// the app (see lib.mjs `looksLikeNodeChildArgv`): end it before it can open a window.
const nodeChild = looksLikeNodeChildArgv(process.argv);
// One TILL per user: a second launch focuses the first window instead of starting a rival server.
const primary = !nodeChild && app.requestSingleInstanceLock();
if (!primary) app.exit(nodeChild ? 70 : 0);

const config = loadConfig();
const base = baseUrl(config);
let german = true;
const L = (de, en) => (german ? de : en);

let win = null;
/** The `till up` this app started or adopted, and stops on Quit. */
let serverPid = null;
/** The child process this app started (null for an adopted server). */
let serverChild = null;
/** Windows only: the configured command runs through cmd.exe, so the server is its child. */
let serverViaShell = false;
let spawnedAt = 0;
let watchdog = null;
let lastAgentLink = 0;
let lastRekey = 0;
let lastAutoRestart = 0;
let launchGeneration = 0;
let quitting = false;
let stopped = false;
let pickerOpen = false;
/** Studio URLs (without fragment) the app itself is loading, let through the request gate once. */
const approved = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stripFragment = (url) => url.split('#')[0];

// --- plumbing (Swift: `logHandle`, `log`) ------------------------------------------------------------

function ensureLogDir() {
  try {
    mkdirSync(dirname(config.logFile), { recursive: true });
  } catch {
    /* the log is best effort */
  }
}

function log(line) {
  ensureLogDir();
  try {
    appendFileSync(config.logFile, `TILL desktop ${new Date().toISOString()}: ${line}\n`, { mode: 0o600 });
  } catch {
    /* the log is best effort */
  }
}

// --- the server proof (Swift: `proveServer`, `provenLock`, `serverIsOurs`, `listenerPids`) ---------

async function proveServer(key, lock) {
  const nonce = randomNonce();
  try {
    const res = await fetch(`${base}/studio/prove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' },
      body: JSON.stringify({ nonce }),
      signal: AbortSignal.timeout(2000),
    });
    if (res.status !== 200) return 'refused';
    const json = await res.json().catch(() => null);
    return proofMatches(json?.proof, expectedProof(key, lock, nonce)) ? 'proven' : 'refused';
  } catch (e) {
    return e?.name === 'TimeoutError' ? 'inconclusive' : 'refused';
  }
}

/** The live lock of OUR `till up` and the key, when the server PROVES it holds that key. Strict. */
async function provenLock() {
  followLockPid();
  const lock = readLiveLock(config);
  if (lock === null || lock.pid !== serverPid) return null;
  const key = readStudioKey(config.supportDir);
  if (key === null) return null;
  return (await proveServer(key, lock)) === 'proven' ? { lock, key } : null;
}

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 3000, windowsHide: true }, (error, stdout) => resolve(error && !stdout ? null : String(stdout)));
  });
}

/** The pids listening on exactly 127.0.0.1:<port>; empty when the platform tool is missing. */
async function listenerPids(port) {
  if (isWindows) {
    const out = await run('netstat', ['-ano', '-p', 'TCP']);
    return out === null ? [] : parseNetstatPids(out, port);
  }
  const lsof = await run(existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-t']);
  if (lsof !== null) return parseLsofPids(lsof);
  const ss = await run('ss', ['-Hltnp']);
  return ss === null ? [] : parseSsPids(ss, port);
}

/**
 * Is the server on the port still OURS? A matching proof says yes; short of it, yes only while every
 * listener on the port is the `till up` this app started or adopted. Silence is never a pass.
 */
async function serverIsOurs() {
  const pid = serverPid;
  if (pid === null || !isAlive(pid)) return false;
  const lock = readLiveLock(config);
  if (lock === null || lock.pid !== pid) return false;
  const key = readStudioKey(config.supportDir);
  if (key !== null && (await proveServer(key, lock)) === 'proven') return true;
  const listeners = await listenerPids(config.port);
  return listeners.length > 0 && listeners.every((p) => p === pid);
}

function recheck() {
  serverIsOurs().then((ours) => {
    if (!ours && !quitting && serverPid !== null) showForeign();
  });
}

async function answers() {
  try {
    const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(1500), cache: 'no-store' });
    return res.status < 500;
  } catch {
    return false;
  }
}

// --- server lifecycle (Swift: `startOrAdopt`, `startServer`, `stopServer`, `watch`, `serverExited`) -

/**
 * Windows runs a configured `command` through cmd.exe, so the pid this app holds is the shell's and
 * the lock names its child. Once a lock written after our spawn names a live `till up` while our shell
 * still runs, that is our server (the proof still decides whether anything loads).
 */
function followLockPid() {
  if (!serverViaShell || serverChild === null || serverPid !== serverChild.pid) return;
  const lock = readLiveLock(config);
  if (lock === null || lock.pid === serverPid) return;
  const started = Date.parse(lock.startedAt);
  if (Number.isFinite(started) && started >= spawnedAt - 2000 && isAlive(serverChild.pid)) serverPid = lock.pid;
}

async function startOrAdopt() {
  const generation = launchGeneration;
  const lock = readLiveLock(config);
  if (lock !== null) {
    serverPid = lock.pid;
    serverChild = null;
    serverViaShell = false;
    log(`adopted till up pid ${lock.pid} on port ${config.port}`);
  } else if (await answers()) {
    // Something that is not our `till up` holds the port: say so rather than load it.
    showMessage(L(`Der Port ${config.port} ist belegt.`, `Port ${config.port} is in use.`),
      L('Ein anderes Programm verwendet ihn. Beende es und öffne TILL noch einmal.',
        'Another program is using it. Quit that program and open TILL again.'));
    return;
  } else {
    startServer();
  }
  for (let i = 0; i < 120; i++) { // up to 60 s: a first start creates the book
    if (await answers()) break;
    if (serverPid !== null && !isAlive(serverPid)) break;
    await sleep(500);
  }
  let proven = await provenLock();
  for (let i = 0; i < 20 && proven === null && serverPid !== null && isAlive(serverPid); i++) {
    await sleep(500);
    proven = await provenLock();
  }
  if (generation !== launchGeneration || quitting) return; // superseded by an automatic restart
  if (proven === null) {
    if (serverPid !== null && isAlive(serverPid)) showForeign();
    else serverStopped();
    return;
  }
  await loadStudio(proven);
  watch();
}

function payloadEntry() {
  return app.isPackaged ? join(process.resourcesPath, 'app', 'bin', 'till.mjs') : join(here, 'payload', 'bin', 'till.mjs');
}

function startServer() {
  const bundled = payloadEntry();
  const env = {
    ...process.env,
    TILL_PORT: String(config.port),
    TILL_SUPPORT_DIR: config.supportDir,
    TILL_NO_OPEN: '1',
    // `till up` exits 75 after the Studio adopted a book; under this flag it leaves the restart to the app.
    TILL_SUPERVISED: 'app',
  };
  let file;
  let args;
  let viaShell = false;
  if (config.command === null && existsSync(bundled)) {
    // The release build: Electron's own Node runs the packed package. Nothing from the person's PATH or
    // shell profile decides which runtime opens the book.
    file = process.execPath;
    args = [bundled, 'up', '--no-open'];
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    const command = config.command;
    if (isWindows) {
      // cmd.exe runs the configured launcher (or a `till` on PATH); the lock names the server it starts.
      file = process.env.ComSpec || 'cmd.exe';
      // `/s` strips one pair of outer quotes, so the launcher path keeps its own pair inside them.
      args = ['/d', '/s', '/c', `"${command !== null ? `"${command}"` : 'till up --no-open'}"`];
      viaShell = true;
    } else {
      // A login shell, so a desktop launch sees the person's PATH; `exec` keeps the pid the server's own.
      file = process.platform === 'darwin' ? '/bin/zsh' : (process.env.SHELL || '/bin/sh');
      args = ['-lc', command !== null ? `exec ${shellQuote(command)}` : 'exec till up --no-open'];
    }
  }
  ensureLogDir();
  let fd = 'ignore';
  try {
    fd = openSync(config.logFile, 'a', 0o600);
  } catch {
    fd = 'ignore';
  }
  try {
    const child = spawn(file, args, { env, stdio: ['ignore', fd, fd], windowsHide: true, windowsVerbatimArguments: viaShell });
    child.on('error', (e) => log(`could not start till up: ${e.message}`));
    child.on('exit', (code) => {
      if (child !== serverChild) return;
      serverExited(serverPid, code);
    });
    serverChild = child;
    serverViaShell = viaShell;
    serverPid = child.pid ?? null;
    spawnedAt = Date.now();
    log(`started till up pid ${child.pid} on port ${config.port}`);
  } catch (e) {
    log(`could not start till up: ${e.message}`);
  } finally {
    if (typeof fd === 'number') closeSync(fd);
  }
}

function signal(pid, sig) {
  try {
    process.kill(pid, sig);
  } catch {
    /* already gone */
  }
}

/** TERM, then KILL after 5 seconds. A KILL is safe: SQLite's WAL keeps every committed write. */
async function stopServer() {
  if (watchdog) clearInterval(watchdog);
  const pid = serverPid;
  const child = serverChild;
  serverPid = null;
  serverChild = null;
  if (pid === null) return;
  if (isWindows && serverViaShell && child?.pid && child.pid !== pid) {
    await run('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  }
  signal(pid, 'SIGTERM'); // Windows: TerminateProcess, there is no gentler signal
  for (let i = 0; i < 20; i++) {
    if (!isAlive(pid)) {
      log(`till up pid ${pid} stopped`);
      return;
    }
    await sleep(250);
  }
  signal(pid, 'SIGKILL');
  log(`till up pid ${pid} killed after 5 s`);
}

function watch() {
  if (watchdog) clearInterval(watchdog);
  watchdog = setInterval(() => {
    const pid = serverPid;
    if (quitting || pid === null) return;
    if (!isAlive(pid)) {
      serverExited(pid, null);
      return;
    }
    recheck();
  }, 5000);
}

/**
 * The server this app started or adopted is gone. Exit 75 is a restart the person asked for (a book
 * switch) and never counts; any other end restarts at most once a minute, else the stopped page.
 */
function serverExited(pid, status) {
  if (quitting || pid === null || serverPid !== pid) return;
  serverPid = null;
  serverChild = null;
  if (watchdog) clearInterval(watchdog);
  const deliberate = status === 75;
  if (!deliberate && Date.now() - lastAutoRestart <= 60_000) {
    serverStopped();
    return;
  }
  if (!deliberate) lastAutoRestart = Date.now();
  launchGeneration += 1;
  log(`till up pid ${pid} exited${status === null || status === undefined ? '' : ` (${status})`}; restarting`);
  showMessage(L('TILL wird neu gestartet …', 'Restarting TILL …'), '');
  (async () => {
    // A respawning `till up` takes a moment to write its lock: give a successor up to 5 s to appear.
    if (!deliberate) for (let i = 0; i < 10 && readLiveLock(config) === null; i++) await sleep(500);
    await startOrAdopt();
  })();
}

function showForeign() {
  if (watchdog) clearInterval(watchdog);
  showMessage(L('TILL kann sich nicht sicher verbinden.', 'TILL cannot connect safely.'),
    L(`Auf Port ${config.port} antwortet ein Programm, das nicht dein TILL ist. Beende TILL, warte einen Moment und öffne es noch einmal.`,
      `A program that is not your TILL answers on port ${config.port}. Quit TILL, wait a moment and open it again.`),
    L('Neu verbinden', 'Reconnect'));
}

function serverStopped() {
  if (watchdog) clearInterval(watchdog);
  showMessage(L('TILL läuft nicht mehr.', 'TILL is not running.'),
    L(`Details stehen im Protokoll ${config.logFile}.`, `Details are in the log ${config.logFile}.`),
    L('Neu starten', 'Restart'));
}

// --- the Studio (Swift: `loadStudio`, `proveAndLoad`, the message handlers) --------------------------

function tillSession() {
  return session.fromPartition('persist:till'); // keeps this window's pairing across launches
}

/** The kinds of website data a page could leave behind to run again later (Swift: `staleData`). */
async function clearStale() {
  const ses = tillSession();
  await ses.clearCache().catch(() => {});
  await ses.clearStorageData({ storages: ['serviceworkers', 'cachestorage', 'indexdb', 'shadercache'] }).catch(() => {});
}

async function loadStudio({ lock, key }) {
  if (!win || win.isDestroyed()) return;
  await clearStale();
  const url = `${base}/#t=${deriveTicket(key, lock)}`;
  approved.add(stripFragment(url));
  await win.loadURL(url, { extraHeaders: 'pragma: no-cache\ncache-control: no-cache\n' }).catch(() => {});
}

async function proveAndLoad() {
  const proven = await provenLock();
  if (proven !== null) await loadStudio(proven);
  else showForeign();
}

function showMessage(title, body, action = null) {
  if (!win || win.isDestroyed()) return;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(messageHtml(title, body, action))}`).catch(() => {});
}

function senderIsStudio(event) {
  if (!win || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  return frame !== null && isTrustedSender({ isMainFrame: frame === win.webContents.mainFrame, url: frame.url }, config.port);
}

function installHandlers() {
  // `till`: the Studio asks for a fresh ticket when the engine refuses its key (Swift: `rekey`).
  ipcMain.on('till', (event, body) => {
    if (!senderIsStudio(event) || body?.type !== 'rekey') return;
    if (Date.now() - lastRekey <= 10_000) return; // a refused key must not reload in a loop
    lastRekey = Date.now();
    proveAndLoad();
  });
  // `tillAgent`: a question for the person's agent app. Only the links of `isAgentLink`, only where the system names an app
  // for them, at most one a second; answers whether it was opened, else the Studio copies the question.
  ipcMain.handle('tillAgent', async (event, address) => {
    if (!senderIsStudio(event) || !isAgentLink(address) || Date.now() - lastAgentLink < 1000) return false;
    // Windows takes no longer address (Electron, `shell.openExternal`): the Studio copies the question then.
    if (process.platform === 'win32' && address.length > 2081) return false;
    if (app.getApplicationNameForProtocol(address) === '') return false;
    lastAgentLink = Date.now();
    try {
      await shell.openExternal(address);
      return true;
    } catch {
      return false;
    }
  });
  // `tillPick`: the first-run door's "Datei wählen …", one file, the chosen path or null. Nothing else.
  ipcMain.handle('tillPick', async (event) => {
    if (!senderIsStudio(event) || pickerOpen) return null;
    pickerOpen = true;
    try {
      const result = await dialog.showOpenDialog(win, {
        title: L('Hauptbuch wählen', 'Choose your book'),
        message: L('Wähle die Datei deines TILL-Hauptbuchs.', 'Choose the file of your TILL book.'),
        buttonLabel: L('Wählen', 'Choose'),
        properties: ['openFile'],
      });
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
    } finally {
      pickerOpen = false;
    }
  });
}

// --- the window and its guards (Swift: `decidePolicyFor`, `createWebViewWith`, downloads) -----------

function openExternally(url) {
  shell.openExternal(url).catch(() => {});
}

function guardSession() {
  const ses = tillSession();
  // No permission prompts: the Studio needs none but writing to the clipboard.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
  // The window only ever loads the Studio on our loopback port: every top-level or frame load is gated
  // here, the place no page can route around. A load the app started itself passes once; any other
  // Studio load (a reload, a page-initiated navigation) only onto a server that is still ours.
  ses.webRequest.onBeforeRequest((details, callback) => {
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return callback({});
    const kind = classifyNavigation(details.url, config.port);
    if (kind === 'inline') return callback({});
    if (kind !== 'studio') return callback({ cancel: true });
    if (details.resourceType === 'subFrame') return callback({});
    if (approved.delete(stripFragment(details.url))) return callback({});
    serverIsOurs().then((ours) => {
      callback(ours ? {} : { cancel: true });
      if (!ours) showForeign();
    });
  });
  // Downloads (pain.001 files, PDFs) land in the Downloads folder under a name that is still free.
  ses.on('will-download', (_event, item) => {
    item.setSavePath(uniqueDownloadPath(app.getPath('downloads'), item.getFilename()));
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    title: 'TILL',
    show: false,
    backgroundColor: '#faf8f4',
    icon: join(here, 'build', 'icon.png'),
    autoHideMenuBar: false,
    webPreferences: {
      partition: 'persist:till',
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', (e) => e.preventDefault()); // the window stays "TILL"

  const wc = win.webContents;
  wc.on('will-navigate', (event, url) => {
    const kind = classifyNavigation(url, config.port);
    if (kind === 'studio' || kind === 'inline') return; // the request gate decides a Studio load
    event.preventDefault();
    if (kind === 'restart') {
      showMessage(L('TILL wird gestartet …', 'Starting TILL …'), '');
      startOrAdopt();
    } else if (kind === 'external') {
      openExternally(url);
    }
  });
  wc.on('will-redirect', (event, url) => {
    if (classifyNavigation(url, config.port) !== 'studio') event.preventDefault();
  });
  // `target="_blank"` and `window.open`: the Studio in this window, http(s) and mail outside, nothing else.
  wc.setWindowOpenHandler(({ url }) => {
    const kind = classifyNavigation(url, config.port);
    if (kind === 'studio') {
      serverIsOurs().then((ours) => {
        if (!ours) return showForeign();
        approved.add(stripFragment(url));
        win.loadURL(url).catch(() => {});
      });
    } else if (kind === 'external') {
      openExternally(url);
    }
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  // After every Studio page load, prove the server again (closes the gap between proof and load).
  wc.on('did-finish-load', () => {
    if (!quitting && isStudioUrl(wc.getURL(), config.port)) recheck();
  });
  // Still binding on a slow first start: try once more shortly.
  wc.on('did-fail-load', (_e, errorCode, _desc, url, isMainFrame) => {
    if (quitting || !isMainFrame || errorCode === -3 || errorCode === -20 || !isStudioUrl(url, config.port)) return;
    setTimeout(() => proveAndLoad(), 1000);
  });
}

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: L('Datei', 'File'),
      submenu: [{ role: 'quit', label: L('TILL beenden', 'Quit TILL') }],
    },
    {
      label: L('Bearbeiten', 'Edit'),
      submenu: [
        { role: 'undo', label: L('Widerrufen', 'Undo') },
        { role: 'redo', label: L('Wiederholen', 'Redo') },
        { type: 'separator' },
        { role: 'cut', label: L('Ausschneiden', 'Cut') },
        { role: 'copy', label: L('Kopieren', 'Copy') },
        { role: 'paste', label: L('Einsetzen', 'Paste') },
        { role: 'selectAll', label: L('Alles auswählen', 'Select All') },
      ],
    },
    {
      label: L('Darstellung', 'View'),
      submenu: [
        { label: L('Neu laden', 'Reload'), accelerator: 'CmdOrCtrl+R', click: () => proveAndLoad() },
        { type: 'separator' },
        { role: 'resetZoom', label: L('Originalgrösse', 'Actual Size') },
        { role: 'zoomIn', label: L('Vergrössern', 'Zoom In') },
        { role: 'zoomOut', label: L('Verkleinern', 'Zoom Out') },
      ],
    },
    {
      label: L('Fenster', 'Window'),
      submenu: [
        { role: 'minimize', label: L('Minimieren', 'Minimize') },
        { role: 'close', label: L('Schliessen', 'Close') },
      ],
    },
    {
      label: L('Hilfe', 'Help'),
      submenu: [{ label: L('Über TILL', 'About TILL'), click: () => app.showAboutPanel() }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- app lifecycle (Swift: `applicationDidFinishLaunching`, `applicationWillTerminate`) ------------

app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.on('window-all-closed', () => app.quit()); // closing the window quits, as on the Mac

app.on('before-quit', (event) => {
  if (stopped || !primary) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  stopServer().finally(() => {
    stopped = true;
    app.quit();
  });
});

// A plain `kill` of the app takes the same way out as Quit, so the server is stopped too.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => app.quit());

app.whenReady().then(async () => {
  if (!primary) return;
  german = isGerman(app.getPreferredSystemLanguages?.() ?? [app.getLocale()]);
  app.setAboutPanelOptions({ applicationName: 'TILL', applicationVersion: app.getVersion(), copyright: 'Nomadik GmbH, MIT' });
  buildMenu();
  guardSession();
  installHandlers();
  createWindow();
  showMessage(L('TILL wird gestartet …', 'Starting TILL …'), '');
  // Nothing a previous page left on this origin may run again: cleared at launch and before every load.
  await clearStale();
  await startOrAdopt();
});
