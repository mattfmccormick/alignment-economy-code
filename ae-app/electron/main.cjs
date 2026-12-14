// Electron main process for the Alignment Economy Wallet desktop app.
//
// Boot sequence (production):
//   1. Locate the bundled ae-node (resourcesPath/ae-node/dist/node/cli.js)
//   2. Spawn it with Electron's built-in Node (ELECTRON_RUN_AS_NODE=1)
//   3. Poll /api/v1/health until 200 (timeout: 30s)
//   4. Create the wallet window pointing at the bundled React build
//   5. On quit, ask the ae-node child to shut down and wait for it
//
// Dev mode (ELECTRON_DEV=1):
//   - Skip the spawn. Assume the developer is running `npm run dev` in ae-node
//     manually. Window points at the Vite dev server (localhost:5173).

const { app, BrowserWindow, shell, dialog, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

// Auto-update via electron-updater. Loaded lazily so plain dev runs without
// a published GitHub release just no-op the update check; the require()
// is wrapped in a try/catch in case electron-updater isn't installed yet
// (the package.json may have it but a fresh checkout might not).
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
const NODE_PORT = 3000;
const HEALTH_URL = `http://localhost:${NODE_PORT}/api/v1/health`;

// A fresh random secret for every launch. The packaged app's pages load from
// file://, so their requests reach the node as Origin "null". Sandboxed iframes
// on any web page send "null" too, so the node accepts that origin only when
// the request carries this token (ae-node/src/api/origin-policy.ts). The node
// learns it from AE_DESKTOP_ORIGIN_TOKEN at spawn; our own window sends it as
// the X-AE-Desktop-Token header (attachDesktopToken below). No web page ever
// sees it.
const DESKTOP_ORIGIN_TOKEN = crypto.randomBytes(32).toString('hex');

// Network config layout. When the user finishes the Start-new or Join-existing
// onboarding flow, the renderer pushes the spec + keystore + chosen mode here
// via aeNetwork:saveConfig (preload bridge). Next time main starts ae-node it
// reads these and boots onto that network with the right genesis + keys. None
// of these files are touched on a Solo wallet, whose node makes and keeps its
// own private one-validator chain under ae-node-data/solo/.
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

let nodeChild = null;
let platformChild = null;
let mainWindow = null;

// The hosted-account service. Must match DEFAULT_PLATFORM_URL in
// ae-app/src/lib/platform.ts, which is where the renderer looks for it.
const PLATFORM_PORT = 3500;

function findAeNodeEntry() {
  // In packaged builds, electron-builder copies extraResources to:
  //   - process.resourcesPath/ae-node/...    (when asar packed)
  // In development running `electron .`, prefer the workspace layout:
  //   - <repoRoot>/ae-node/dist/node/cli.js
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
  if (isDev) return Promise.resolve(); // assume dev server is running externally

  const entry = findAeNodeEntry();
  const cwd = findAeNodeWorkdir();
  if (!entry || !cwd) {
    return Promise.reject(new Error('Bundled ae-node not found. Resources missing from build.'));
  }

  // Persist the SQLite database under userData so it survives reinstalls and
  // doesn't pollute the read-only resources directory.
  const dataDir = path.join(app.getPath('userData'), 'ae-node-data');
  fs.mkdirSync(dataDir, { recursive: true });

  // Pick spawn env based on the saved network config. Solo (or no config)
  // gives the node no genesis file, so it creates a private one-validator
  // chain of its own on first start (ae-node solo-network.ts) in its own
  // folder. BFT loads the genesis + keystore the user persisted during
  // Start-new/Join-existing onboarding so the node can peer with other
  // operators on the same network.
  const cfg = readNetworkConfig();
  const np = networkPaths();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    AE_API_PORT: String(NODE_PORT),
    // P2P port 9000 (default). Wallet uses 9000, miner uses 9001 so that
    // both installed apps on one machine each get their own listening port.
    AE_P2P_PORT: '9000',
    AE_LOG_LEVEL: 'info',
    // Our window's Origin is "null" (file://). The node accepts it only with
    // this launch's token, which attachDesktopToken() adds to our requests.
    // Listing "null" in AE_CORS_ORIGINS, as this app used to, no longer opens
    // it: that let any web page's sandboxed iframe read from this node.
    AE_DESKTOP_ORIGIN_TOKEN: DESKTOP_ORIGIN_TOKEN,
    // Where POST /founder/validator-keys writes the keys it makes, in both
    // modes. Without this the node writes next to its database, which in Solo
    // mode is solo/, and aeNetwork:saveConfig (validatorKeyFilePath) never
    // finds the key the founder ceremony just made.
    AE_VALIDATOR_KEY_DIR: validatorKeyDir(),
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
      // The key file this node made for itself during the founder ceremony
      // (cfg.nodeKeyPath), or a keystore an operator loaded from the
      // command-line genesis tool.
      AE_NODE_KEY_PATH: cfg.nodeKeyPath || np.keystore,
      AE_BFT_LOCAL_ACCOUNT_ID: cfg.accountId,
      AE_NODE_ID: cfg.accountId,
    });
    console.log(`[ae-network] booting in BFT mode for ${cfg.networkId || '(unknown network)'} as ${cfg.accountId}`);
  } else {
    // Its own database, so a database left by the old single-authority Solo
    // mode (ae-node.db, refused by current nodes) is never opened.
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

// ─── platform-server (the hosted email + password account track) ──────────
//
// The default "Create Account" flow calls a platform-server on :3500. Nothing
// used to start it, and nothing shipped it, so on a clean install the primary
// onboarding button failed with a raw "Failed to fetch". Bundling and spawning
// it here makes that path work.
//
// IMPORTANT — what this is and is not. Running platform-server on localhost
// gives you email+password login and an encrypted local vault. It does NOT
// give you what a hosted service would: the vault lives on this machine, so
// "sign in from another device" and "recover after losing this computer" do
// not work, and the recovery email has nowhere to go without SMTP configured
// (email mode is 'dev', which returns the token to the caller instead of
// sending it). Onboarding copy must not promise otherwise — see the
// local-only note on the platform signup screen.
//
// Pointing the wallet at a genuinely hosted instance later is a one-line
// change: set VITE_PLATFORM_URL at build time and skip this spawn.
function findPlatformServerEntry() {
  const candidates = [
    path.join(process.resourcesPath || '', 'platform-server', 'dist', 'index.js'),
    path.join(__dirname, '..', '..', 'platform-server', 'dist', 'index.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function startPlatformServer() {
  if (isDev) return; // developer runs it themselves if they want the hosted track

  const entry = findPlatformServerEntry();
  if (!entry) {
    // Non-fatal by design. Self-custody is the complete, working path and it
    // needs only ae-node; killing the whole app because an optional service is
    // missing would be a worse failure than the one it prevents.
    console.warn('[platform-server] not bundled; the hosted account track will be unavailable');
    return;
  }

  const dataDir = path.join(app.getPath('userData'), 'platform-server-data');
  fs.mkdirSync(dataDir, { recursive: true });

  platformChild = spawn(process.execPath, [entry], {
    cwd: path.dirname(path.dirname(entry)),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      AE_PLATFORM_PORT: String(PLATFORM_PORT),
      AE_PLATFORM_DB_PATH: path.join(dataDir, 'platform.db'),
      // No SMTP credentials ship with the app, so real mail cannot be sent.
      // 'dev' returns the recovery token to the caller instead of emailing it,
      // which is the only mode that can work on a single machine.
      AE_PLATFORM_EMAIL_MODE: 'dev',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  platformChild.stdout.on('data', (c) => process.stdout.write(`[platform-server] ${c}`));
  platformChild.stderr.on('data', (c) => process.stderr.write(`[platform-server] ${c}`));
  platformChild.on('exit', (code) => {
    platformChild = null;
    if (code !== 0 && code !== null) {
      console.error(`[platform-server] exited with code ${code}`);
    }
  });
}

function stopPlatformServer() {
  if (platformChild && !platformChild.killed) {
    platformChild.kill('SIGTERM');
    setTimeout(() => { if (platformChild && !platformChild.killed) platformChild.kill('SIGKILL'); }, 3000);
  }
}

// Add this launch's token (DESKTOP_ORIGIN_TOKEN) to the requests our own
// windows make to the node we spawned: HTTP and the WebSocket upgrade, nothing
// else. The URL filter names only the node's address, and a request from any
// other web contents passes through untouched.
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
    width: 420,
    height: 820,
    minWidth: 360,
    minHeight: 600,
    title: 'Alignment Economy Wallet',
    backgroundColor: '#0f1a2e',
    // Menu bar visible by default (File / Edit / View / Window / Help).
    // The default Electron menu has Reload, DevTools, Zoom, Copy/Paste, etc.
    // Useful for testers and we'll customize with our own File entries later.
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
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  // Allow F12 / Ctrl+Shift+I to open DevTools in the packaged build too.
  // While the wallet is in alpha and we're catching first-install bugs by
  // looking at console output, having a way to surface errors is critical.
  // Production-final builds may want to gate this behind a setting.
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
    if (url.startsWith('file://') || (isDev && url.startsWith('http://localhost:5173'))) return;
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

// Where the bundled node keeps the validator key files it makes. Passed to
// the node as AE_VALIDATOR_KEY_DIR, so the node and this file agree whatever
// database path the current mode uses.
function validatorKeyDir() {
  return path.join(app.getPath('userData'), 'ae-node-data', 'validator-keys');
}

function validatorKeyFilePath(nodePublicKey) {
  return path.join(validatorKeyDir(), `${nodePublicKey}.json`);
}

// Renderer asks main to write the active network config + spec + keystore to
// userData. We validate the shape just enough to keep junk off disk; the
// renderer is the source of truth for what's a valid spec/keystore.
ipcMain.handle('aeNetwork:saveConfig', async (_event, opts) => {
  if (!opts || typeof opts !== 'object') return { ok: false, error: 'opts required' };
  const { mode, spec, keystore, accountId, nodePublicKey } = opts;
  if (mode !== 'solo' && mode !== 'bft') return { ok: false, error: "mode must be 'solo' or 'bft'" };
  const np = networkPaths();
  fs.mkdirSync(np.dir, { recursive: true });
  if (mode === 'solo') {
    // Back to the private one-validator chain (Solo) on next boot.
    if (fs.existsSync(np.config)) fs.unlinkSync(np.config);
    if (fs.existsSync(np.genesis)) fs.unlinkSync(np.genesis);
    if (fs.existsSync(np.keystore)) fs.unlinkSync(np.keystore);
    return { ok: true, mode: 'solo' };
  }
  // BFT: a spec, plus either the key file our own node made (nodePublicKey)
  // or a keystore an operator loaded from the command-line genesis tool.
  if (!spec || typeof spec !== 'object' || typeof spec.networkId !== 'string') {
    return { ok: false, error: 'BFT mode requires a valid spec' };
  }
  if (nodePublicKey !== undefined) {
    if (typeof nodePublicKey !== 'string' || !/^[0-9a-f]{64}$/.test(nodePublicKey)) {
      return { ok: false, error: 'nodePublicKey must be 64 lower-case hex characters' };
    }
    if (typeof accountId !== 'string' || !/^[0-9a-f]{40}$/.test(accountId)) {
      return { ok: false, error: 'accountId must be 40 lower-case hex characters' };
    }
    const accounts = Array.isArray(spec.accounts) ? spec.accounts : [];
    if (!accounts.some((a) => a && a.validator && a.validator.nodePublicKey === nodePublicKey)) {
      return { ok: false, error: 'This network does not list this computer as a validator' };
    }
    const nodeKeyPath = validatorKeyFilePath(nodePublicKey);
    if (!isDev && !fs.existsSync(nodeKeyPath)) {
      return { ok: false, error: 'This computer does not hold the validator key for this network' };
    }
    fs.writeFileSync(np.genesis, JSON.stringify(spec, null, 2));
    // A keystore from an earlier setup is no longer used; do not leave it around.
    if (fs.existsSync(np.keystore)) fs.unlinkSync(np.keystore);
    fs.writeFileSync(np.config, JSON.stringify({
      mode: 'bft',
      networkId: spec.networkId,
      accountId,
      nodeKeyPath,
      savedAt: new Date().toISOString(),
    }, null, 2));
    return { ok: true, mode: 'bft', configPath: np.config };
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

// Renderer asks main to relaunch the Electron app. Used by the
// "Apply now / restart" button after onboarding writes a new network
// config — the running ae-node child has stale spawn env until the next
// startup, so we cleanly tear down + relaunch. Returns nothing because
// the process is gone immediately after.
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
      'Alignment Economy Wallet',
      `Could not start the local network node:\n\n${err.message || err}\n\nThe wallet will open but transactions won't work until the node is running.`,
    );
  }

  // Fire-and-forget, and deliberately not awaited or health-polled: the hosted
  // account track is optional, and self-custody works without it. Blocking
  // startup on it would turn an optional service into a hard dependency, which
  // is the opposite of the problem being fixed.
  startPlatformServer();

  createWindow();

  // Check for updates in packaged production builds only. In dev (running
  // electron . from source) skip — there's no installer to swap. The check
  // is fire-and-forget; downloads run in the background and a notification
  // appears when ready. Reads the publish config from package.json's build
  // block (GitHub Releases provider).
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
  stopPlatformServer();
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
