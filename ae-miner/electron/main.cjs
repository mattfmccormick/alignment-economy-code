// Electron main process for the Alignment Economy Miner desktop app.
//
// Boot sequence (production):
//   1. Locate the bundled ae-node (resourcesPath/ae-node/dist/node/cli.js)
//   2. Spawn it with Electron's built-in Node (ELECTRON_RUN_AS_NODE=1) on
//      AE_API_PORT=3001 — the wallet's bundled node defaults to 3000, so a
//      machine running both apps gets two independent nodes instead of a
//      port collision. The DB lives under userData/ae-miner-data so the
//      miner has its own state, not the wallet's.
//   3. Poll /api/v1/health until 200 (timeout: 30s)
//   4. Create the miner window pointing at the bundled React build
//   5. On quit, ask the ae-node child to shut down and wait for it
//
// Dev mode (ELECTRON_DEV=1):
//   - Skip the spawn. Assume the developer is running `npm run dev` in ae-node
//     manually. Window points at the Vite dev server (localhost:5174).
//
// This mirrors ae-app/electron/main.cjs almost line-for-line. The only
// real differences are: a different default port, a different userData
// subdirectory, the dev Vite URL (5174 vs 5173), and the BrowserWindow
// dimensions (the miner is a desktop dashboard, not a phone-shaped wallet).

const { app, BrowserWindow, shell, dialog, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (err) {
  console.warn('[updater] electron-updater not available:', err.message);
}

const isDev = process.env.ELECTRON_DEV === '1';
// Network ids are lower-case letters, digits and hyphens (NETWORK_ID_REGEX in
// ae-node), so a saved id can name a folder. Anything else never reaches a path.
const NETWORK_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const NODE_PORT = 3001;
const HEALTH_URL = `http://localhost:${NODE_PORT}/api/v1/health`;

// A fresh random secret for every launch, so the node accepts our window's
// "null" (file://) origin and no web page's. Same scheme as the wallet; see
// ae-app/electron/main.cjs and ae-node/src/api/origin-policy.ts.
const DESKTOP_ORIGIN_TOKEN = crypto.randomBytes(32).toString('hex');

let nodeChild = null;
let mainWindow = null;

// Same network-config layout as the wallet, scoped to the miner's userData
// so the two installed apps don't trample each other.
const networkPaths = () => {
  const dir = path.join(app.getPath('userData'), 'ae-network');
  return {
    dir,
    config: path.join(dir, 'network-config.json'),
    genesis: path.join(dir, 'genesis.json'),
    keystore: path.join(dir, 'keystore.json'),
  };
};

function readNetworkConfig() {
  try {
    const p = networkPaths();
    if (!fs.existsSync(p.config)) return null;
    const raw = fs.readFileSync(p.config, 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg && (cfg.mode === 'bft' || cfg.mode === 'solo')) return cfg;
    return null;
  } catch (err) {
    console.error('[ae-network] failed to read network-config.json:', err && err.message);
    return null;
  }
}

function findAeNodeEntry() {
  const candidates = [
    path.join(process.resourcesPath || '', 'ae-node', 'dist', 'node', 'cli.js'),
    path.join(__dirname, '..', '..', 'ae-node', 'dist', 'node', 'cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function findAeNodeWorkdir() {
  const candidates = [
    path.join(process.resourcesPath || '', 'ae-node'),
    path.join(__dirname, '..', '..', 'ae-node'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function startAeNode() {
  if (isDev) return Promise.resolve();

  const entry = findAeNodeEntry();
  const cwd = findAeNodeWorkdir();
  if (!entry || !cwd) {
    return Promise.reject(new Error('Bundled ae-node not found. Resources missing from build.'));
  }

  // Persist the SQLite database under userData so it survives reinstalls and
  // doesn't pollute the read-only resources directory. Separate from the
  // wallet's `ae-node-data` directory so two installed apps don't share state.
  const dataDir = path.join(app.getPath('userData'), 'ae-miner-data');
  fs.mkdirSync(dataDir, { recursive: true });

  // Spawn env mirrors the wallet's: a private one-validator chain (Solo) by
  // default, the saved network when a network config is present. Note the miner's userData is separate from
  // the wallet's, so each app has its own network choice; running both
  // apps on the same network requires configuring each individually.
  const cfg = readNetworkConfig();
  const np = networkPaths();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    AE_API_PORT: String(NODE_PORT),
    // P2P port: miner uses 9001 so it doesn't collide with the wallet's
    // bundled node on 9000 when both apps are installed on the same machine.
    AE_P2P_PORT: '9001',
    AE_LOG_LEVEL: 'info',
    // Our window's Origin is "null" (file://). The node accepts it only with
    // this launch's token, which attachDesktopToken() adds to our requests.
    AE_DESKTOP_ORIGIN_TOKEN: DESKTOP_ORIGIN_TOKEN,
  };
  if (cfg && cfg.mode === 'bft' && cfg.accountId) {
    Object.assign(env, {
      // One database per network, so switching networks, or upgrading from the
      // old single-authority Solo mode (which used ae-node.db), never opens
      // another chain's database.
      AE_DB_PATH: path.join(
        dataDir, 'networks', NETWORK_ID_RE.test(cfg.networkId || '') ? cfg.networkId : 'unnamed', 'ae-node.db',
      ),
      AE_GENESIS_CONFIG_PATH: np.genesis,
      AE_NODE_KEY_PATH: np.keystore,
      AE_BFT_LOCAL_ACCOUNT_ID: cfg.accountId,
      AE_NODE_ID: cfg.accountId,
    });
    console.log(`[ae-network] booting in BFT mode for ${cfg.networkId || '(unknown network)'} as ${cfg.accountId}`);
  } else {
    // No genesis file: the node creates its own private one-validator chain
    // on first start, with its own database, so a database left by the old
    // single-authority Solo mode (ae-node.db) is never opened.
    Object.assign(env, {
      AE_DB_PATH: path.join(dataDir, 'solo', 'ae-node.db'),
    });
    console.log('[ae-network] booting a private one-validator chain (Solo)');
  }

  // The 'ipc' channel is how we ask it to shut down (stopAeNode). Detached,
  // because Windows ends the others together with us if we crash: like this the
  // node sees that we are gone, hands over to the other computers and stops.
  // Opened again right after a crash, the old node may still hold the port while
  // it hands over (up to 30 s). Ours then ends at once, and is started again.
  let ready = false;
  const deadline = Date.now() + 45_000;
  const launch = () => {
    const child = spawn(process.execPath, [entry], { cwd, env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    nodeChild = child;
    child.stdout.on('data', (chunk) => process.stdout.write(`[ae-node] ${chunk}`));
    child.stderr.on('data', (chunk) => process.stderr.write(`[ae-node] ${chunk}`));
    child.on('exit', (code) => {
      nodeChild = null;
      if (code !== 0 && code !== null) {
        console.error(`[ae-node] exited with code ${code}`);
      }
      if (ready || child.stopping || Date.now() > deadline) return;
      setTimeout(() => {
        if (!quitting && !nodeChild) launch();
      }, 1000);
    });
  };
  launch();

  // Poll /health every 500ms until OUR node answers, max 45 seconds. A node
  // left over from an earlier launch can still hold the port and answer
  // /health; it does not know this launch's token, so it reports a mismatch
  // and we keep waiting instead of talking to the wrong node.
  let staleNodeSeen = false;
  return new Promise((resolve, reject) => {
    const poll = () => {
      const req = http.get(HEALTH_URL, { timeout: 1000, headers: { 'X-AE-Desktop-Token': DESKTOP_ORIGIN_TOKEN } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          let tokenState = null;
          try { tokenState = JSON.parse(body).desktopToken; } catch { /* not JSON yet */ }
          if (res.statusCode === 200 && tokenState === 'match') {
            ready = true;
            return resolve();
          }
          if (tokenState === 'mismatch') staleNodeSeen = true;
          scheduleNext();
        });
      });
      req.on('error', scheduleNext);
      req.on('timeout', () => { req.destroy(); scheduleNext(); });
    };
    const scheduleNext = () => {
      if (Date.now() > deadline) {
        return reject(new Error(staleNodeSeen
          ? `Another copy of the Alignment Economy node is still running on port ${NODE_PORT}. Close it (or restart the computer) and open the app again.`
          : 'ae-node did not respond on /api/v1/health within 45s'));
      }
      setTimeout(poll, 500);
    };
    poll();
  });
}

// A node that helps keep the record tells the other computers before it stops,
// and waits for them to take over (ae-node/src/node/seat-duty.ts): up to 30 s,
// usually a few. It has to be asked: on Windows kill() ends a program at once,
// whatever the signal.
const NODE_STOP_MS = 35_000;

function stopAeNode() {
  const child = nodeChild;
  if (!child || child.stopping) return;
  child.stopping = true;
  if (child.connected) child.send('shutdown', () => {});
  else child.kill('SIGTERM');
  setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, NODE_STOP_MS).unref();
}

function stopAeNodeAndWait() {
  const child = nodeChild;
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, NODE_STOP_MS + 2_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    stopAeNode();
  });
}

// Add this launch's token to the requests our own windows make to the node we
// spawned (HTTP and the WebSocket upgrade), nothing else. Same as the wallet.
const ownWebContentsIds = new Set();
let desktopTokenHookInstalled = false;
function attachDesktopToken(win) {
  const id = win.webContents.id;
  ownWebContentsIds.add(id);
  win.on('closed', () => ownWebContentsIds.delete(id));
  if (desktopTokenHookInstalled) return;
  desktopTokenHookInstalled = true;
  const urls = ['http', 'ws'].flatMap((scheme) =>
    ['localhost', '127.0.0.1'].map((host) => `${scheme}://${host}:${NODE_PORT}/*`),
  );
  win.webContents.session.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    if (!ownWebContentsIds.has(details.webContentsId)) return callback({});
    callback({ requestHeaders: { ...details.requestHeaders, 'X-AE-Desktop-Token': DESKTOP_ORIGIN_TOKEN } });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 800,
    minHeight: 600,
    title: 'Alignment Economy Miner',
    backgroundColor: '#0f1a2e',
    // Menu bar visible by default. See ae-app/electron/main.cjs.
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  attachDesktopToken(mainWindow);

  if (isDev) {
    mainWindow.loadURL('http://localhost:5174');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  // F12 / Ctrl+Shift+I toggles DevTools in the packaged build. See
  // ae-app/electron/main.cjs for the rationale.
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    const isToggleDevtools =
      input.key === 'F12' ||
      (input.control && input.shift && input.key.toLowerCase() === 'i');
    if (isToggleDevtools) {
      if (mainWindow.webContents.isDevToolsOpened()) {
        mainWindow.webContents.closeDevTools();
      } else {
        mainWindow.webContents.openDevTools({ mode: 'detach' });
      }
    }
  });

  // The window only ever shows this app. A navigation anywhere else would hand
  // that page the desktop token (attachDesktopToken adds it to every request
  // from this window) and the aeNetwork bridge, so links leave for the browser.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('file://') || (isDev && url.startsWith('http://localhost:5174'))) return;
    event.preventDefault();
    if (url.startsWith('https://') || url.startsWith('http://')) shell.openExternal(url);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
}

// Same IPC handler as the wallet. The miner doesn't yet ship a network
// picker UI of its own, but exposing this lets advanced setups (or a
// future picker added to ae-miner) push a config in without touching the
// filesystem from the renderer.
ipcMain.handle('aeNetwork:saveConfig', async (_event, opts) => {
  if (!opts || typeof opts !== 'object') return { ok: false, error: 'opts required' };
  const { mode, spec, keystore } = opts;
  if (mode !== 'solo' && mode !== 'bft') return { ok: false, error: "mode must be 'solo' or 'bft'" };
  const np = networkPaths();
  fs.mkdirSync(np.dir, { recursive: true });
  if (mode === 'solo') {
    if (fs.existsSync(np.config)) fs.unlinkSync(np.config);
    if (fs.existsSync(np.genesis)) fs.unlinkSync(np.genesis);
    if (fs.existsSync(np.keystore)) fs.unlinkSync(np.keystore);
    return { ok: true, mode: 'solo' };
  }
  if (!spec || typeof spec !== 'object' || typeof spec.networkId !== 'string') {
    return { ok: false, error: 'BFT mode requires a valid spec' };
  }
  if (!keystore || typeof keystore !== 'object' || typeof keystore.accountId !== 'string') {
    return { ok: false, error: 'BFT mode requires a valid keystore' };
  }
  fs.writeFileSync(np.genesis, JSON.stringify(spec, null, 2));
  fs.writeFileSync(np.keystore, JSON.stringify(keystore, null, 2), { mode: 0o600 });
  fs.writeFileSync(np.config, JSON.stringify({
    mode: 'bft',
    networkId: spec.networkId,
    accountId: keystore.accountId,
    savedAt: new Date().toISOString(),
  }, null, 2));
  return { ok: true, mode: 'bft', configPath: np.config };
});

ipcMain.handle('aeNetwork:relaunch', async () => {
  // app.exit() skips before-quit and window-all-closed, so stop the node here
  // and wait for it to exit. Otherwise it can outlive us and hold the port the
  // next launch needs.
  await stopAeNodeAndWait();
  app.relaunch();
  app.exit(0);
});

// One copy at a time. Opened again while the first one is still handing over in
// the background, its node would find the port taken and the new window would have
// no node. So the first copy opens the app again itself once its node has stopped.
let quitting = false;
let openAgain = false;
const firstCopy = isDev || app.requestSingleInstanceLock();
if (!firstCopy) app.quit();
app.on('second-instance', () => {
  if (quitting) openAgain = true;
  else if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (!firstCopy) return;
  try {
    await startAeNode();
  } catch (err) {
    dialog.showErrorBox(
      'Alignment Economy Miner',
      `Could not start the local network node:\n\n${err.message || err}\n\nThe miner UI will open but verifications and votes won't work until the node is running.`,
    );
  }

  createWindow();

  if (autoUpdater && app.isPackaged && !isDev) {
    autoUpdater.on('error', (err) => console.warn('[updater] error:', err && err.message));
    autoUpdater.on('update-available', (info) => console.log('[updater] update available:', info && info.version));
    autoUpdater.on('update-downloaded', (info) => console.log('[updater] downloaded, will install on quit:', info && info.version));
    try { autoUpdater.checkForUpdatesAndNotify(); } catch (err) { console.warn('[updater] check failed:', err && err.message); }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// On a Mac the app stays open without a window, and so does its node.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// The windows go at once; the app stays in the background until its node has
// handed over.
app.on('before-quit', (event) => {
  const first = !quitting;
  quitting = true;
  if (!nodeChild) return;
  event.preventDefault();
  if (!first) return;
  for (const w of BrowserWindow.getAllWindows()) w.hide();
  stopAeNodeAndWait().then(() => {
    nodeChild = null;
    app.quit();
  });
});

app.on('will-quit', () => {
  if (openAgain) app.relaunch();
});
