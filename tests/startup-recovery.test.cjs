const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const { createStorageGate } = require('../dist/storage-maintenance');
const repoRoot = path.resolve(__dirname, '..');
const rendererHref = pathToFileURL(path.join(repoRoot, 'renderer', 'index.html')).href;

test('createStorageGate blocks dependent calls on failure, alerts once, and coalesces concurrent explicit retries', async () => {
  let calls = 0;
  const alerts = [];
  let mode = 'fail-1';
  let releasePending;
  const gate = createStorageGate(async () => {
    calls++;
    if (mode === 'fail-1') throw new Error('钥匙串尚未解锁');
    if (mode === 'fail-2') throw new Error('仍未解锁');
    if (mode === 'slow-ok') await new Promise(resolve => { releasePending = resolve; });
    return { migrated: 0 };
  }, err => alerts.push(err.message));

  await assert.rejects(() => gate.ensure(), /钥匙串尚未解锁/);
  assert.equal(calls, 1);
  assert.deepEqual(alerts, ['钥匙串尚未解锁']);
  assert.equal(gate.isReady(), false);

  await assert.rejects(() => gate.ensure(false), /钥匙串尚未解锁/);
  assert.equal(calls, 1);
  assert.equal(alerts.length, 1);

  mode = 'fail-2';
  await assert.rejects(() => gate.ensure(true), /仍未解锁/);
  assert.equal(calls, 2);
  assert.equal(alerts.length, 1);
  assert.equal(gate.isReady(), false);

  mode = 'slow-ok';
  const p1 = gate.ensure(true);
  const p2 = gate.ensure(true);
  const p3 = gate.ensure(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 3);
  releasePending();
  await Promise.all([p1, p2, p3]);
  assert.equal(gate.isReady(), true);
  assert.equal(calls, 3);

  await gate.ensure(true);
  assert.equal(calls, 3);
});

async function bootMainHarness(options = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ags-main-harness-'));
  const userDataDir = path.join(tempRoot, 'userData');
  const downloadsDir = path.join(tempRoot, 'Downloads');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });

  let virtualNow = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realDateNow = Date.now;

  global.setTimeout = (fn, ms = 0, ...args) => {
    const id = nextTimerId++;
    const entry = { id, due: virtualNow + Math.max(0, Number(ms) || 0), fn: () => fn(...args), unref() { return entry; } };
    timers.set(id, entry);
    return entry;
  };
  global.clearTimeout = handle => {
    if (handle && typeof handle === 'object' && timers.has(handle.id)) timers.delete(handle.id);
    else realClearTimeout(handle);
  };
  Date.now = () => virtualNow;

  const advanceTime = async ms => {
    const target = virtualNow + ms;
    for (;;) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.due <= target && (!earliest || t.due < earliest.due || (t.due === earliest.due && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      virtualNow = earliest.due;
      earliest.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    virtualNow = target;
    await new Promise(resolve => setImmediate(resolve));
  };

  const state = {
    windows: [],
    ipcHandlers: new Map(),
    errorBoxes: [],
    maintainCount: 0,
    dashboardCount: 0,
    saveAccountCount: 0,
    retryAccessCount: 0,
    cleanupCount: 0,
    cleanupTimes: [],
    showTimes: [],
  };

  let readyResolve;
  const readyPromise = new Promise(resolve => { readyResolve = resolve; });
  const appEmitter = new EventEmitter();
  Object.assign(appEmitter, {
    requestSingleInstanceLock: () => true,
    isReady: () => true,
    whenReady: () => readyPromise,
    getVersion: () => '0.1.11',
    isPackaged: false,
    getAppPath: () => repoRoot,
    getPath: name => (name === 'downloads' ? downloadsDir : userDataDir),
    dock: { setIcon: () => {} },
    focus: () => {},
    quit: () => { appEmitter.emit('will-quit'); },
  });

  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.mainFrame = { url: rendererHref };
    }
    setWindowOpenHandler() {}
    send() {}
    isLoadingMainFrame() { return false; }
    isCrashed() { return false; }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.visible = Boolean(opts?.show);
      this.destroyed = false;
      this.loadFiles = [];
      this.webContents = new FakeWebContents();
      state.windows.push(this);
    }
    loadFile(file) {
      this.loadFiles.push({ file, at: virtualNow });
      return Promise.resolve();
    }
    show() {
      this.visible = true;
      state.showTimes.push(virtualNow);
      this.emit('show');
    }
    hide() { this.visible = false; this.emit('hide'); }
    focus() {}
    restore() {}
    isVisible() { return this.visible; }
    isFocused() { return false; }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    getNormalBounds() { return { x: 100, y: 100, width: 840, height: 700 }; }
    getSize() { return [840, 700]; }
    setMinimumSize() {}
    setSize() {}
  }

  const fakeElectron = {
    app: appEmitter,
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle: (channel, handler) => { state.ipcHandlers.set(channel, handler); },
      on: () => {},
      off: () => {},
    },
    dialog: {
      showErrorBox: (title, content) => { state.errorBoxes.push({ title, content }); },
      showMessageBox: async () => ({ response: 0 }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    Tray: class FakeTray extends EventEmitter {
      setToolTip() {}
      setContextMenu() {}
      setIgnoreDoubleClickEvents() {}
    },
    Menu: {
      buildFromTemplate: () => ({}),
      setApplicationMenu: () => {},
      getApplicationMenu: () => null,
    },
    nativeImage: { createFromPath: () => ({ setTemplateImage: () => {} }) },
    clipboard: { writeText: () => {} },
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => 'active' }),
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
    },
    shell: { openExternal: async () => {}, openPath: async () => '' },
    session: { fromPartition: () => Object.assign(new EventEmitter(), { fetch: async () => new Response('', { status: 404 }) }) },
  };

  const mainModulePath = require.resolve('../dist/main');
  const appUpdatesModulePath = require.resolve('../dist/app-updates');
  delete require.cache[mainModulePath];
  delete require.cache[appUpdatesModulePath];

  const origLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    const loaded = origLoad.apply(this, arguments);
    if (parent && parent.filename === mainModulePath) {
      if (request === './storage-maintenance') {
        return {
          ...loaded,
          maintainCredentialStorage: async () => {
            state.maintainCount++;
            if (options.onMaintain) return await options.onMaintain(state.maintainCount);
            return { migrated: 0, corrupted: 0, retainedTemporary: 0 };
          },
        };
      }
      if (request === './accounts') {
        const fakeAgents = loaded.ALL_AGENTS.map(a => ({
          ...a,
          retryCredentialAccess: () => { state.retryAccessCount++; },
        }));
        return {
          ...loaded,
          ALL_AGENTS: fakeAgents,
          dashboard: () => {
            state.dashboardCount++;
            if (options.onDashboard) return options.onDashboard(state.dashboardCount);
            return [{ id: 'codex', profiles: [], status: { available: false, state: 'signed-out' }, management: {} }];
          },
          saveAccount: () => {
            state.saveAccountCount++;
            return { ok: true };
          },
        };
      }
      if (request === './tray-menu') {
        return {
          createTrayPanel: () => ({ hide: () => {}, update: () => {}, cancelSwitch: () => {}, replySwitch: () => {}, refreshIfVisible: () => false }),
        };
      }
      if (request === './application-menu') {
        return { installApplicationMenu: () => () => {} };
      }
      if (request === './app-updates') {
        const Orig = loaded.AppUpdates;
        const origPrune = Orig.prototype.pruneOrphanDownloads;
        if (!origPrune.__wrapped) {
          const wrapped = function(...a) {
            state.cleanupCount++;
            state.cleanupTimes.push(virtualNow);
            return origPrune.apply(this, a);
          };
          wrapped.__wrapped = true;
          Orig.prototype.pruneOrphanDownloads = wrapped;
        }
      }
    }
    return loaded;
  };

  try {
    require(mainModulePath);
  } finally {
    Module._load = origLoad;
  }

  readyResolve();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const win = state.windows[0];
  const invokeIpc = (channel, ...args) => {
    const handler = state.ipcHandlers.get(channel);
    assert.ok(handler, `Missing IPC handler: ${channel}`);
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    return handler(event, ...args);
  };

  const cleanup = () => {
    try { appEmitter.emit('will-quit'); } catch {}
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Date.now = realDateNow;
    delete require.cache[mainModulePath];
    delete require.cache[appUpdatesModulePath];
    fs.rmSync(tempRoot, { recursive: true, force: true });
  };

  return { state, win, app: appEmitter, invokeIpc, advanceTime, now: () => virtualNow, userDataDir, cleanup };
}

test('main.ts first-paint recovery ignores did-finish-load and tray-ready, reloads on timeout or pre-paint GPU crash with rate limit, and never reloads after ready-to-show', async () => {
  // 1) Timeout recovery when ready-to-show never fires, even after did-finish-load and tray-ready.
  const h1 = await bootMainHarness();
  try {
    assert.equal(h1.win.loadFiles.length, 1);
    h1.win.webContents.emit('did-finish-load');
    if (h1.state.ipcHandlers.has('tray-ready')) await h1.invokeIpc('tray-ready');
    assert.equal(h1.win.isVisible(), false);

    // Fallback reveals window at 1200ms and arms 2500ms paint recovery.
    await h1.advanceTime(1200);
    assert.equal(h1.win.isVisible(), true);
    assert.equal(h1.win.loadFiles.length, 1);

    // At 1200 + 2500ms: reload #1 fires despite did-finish-load and tray-ready having completed.
    await h1.advanceTime(2500);
    assert.equal(h1.win.loadFiles.length, 2);

    // At +2500ms: reload #2 fires.
    await h1.advanceTime(2500);
    assert.equal(h1.win.loadFiles.length, 3);

    // Rate limit (max 2 recovery reloads within 15s) prevents infinite reloading.
    await h1.advanceTime(5000);
    assert.equal(h1.win.loadFiles.length, 3);
  } finally {
    h1.cleanup();
  }

  // 2) Pre-paint GPU crash after did-finish-load and tray-ready still triggers immediate reload.
  const h2 = await bootMainHarness();
  try {
    h2.win.webContents.emit('did-finish-load');
    if (h2.state.ipcHandlers.has('tray-ready')) await h2.invokeIpc('tray-ready');
    assert.equal(h2.win.loadFiles.length, 1);
    h2.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 });
    assert.equal(h2.win.loadFiles.length, 2);
  } finally {
    h2.cleanup();
  }

  // 3) Normal ready-to-show marks window painted; neither post-paint timers nor later GPU crash reloads the window.
  const h3 = await bootMainHarness();
  try {
    h3.win.emit('ready-to-show');
    h3.win.webContents.emit('did-finish-load');
    if (h3.state.ipcHandlers.has('tray-ready')) await h3.invokeIpc('tray-ready');
    assert.equal(h3.win.isVisible(), true);
    h3.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 });
    await h3.advanceTime(6000);
    assert.equal(h3.win.loadFiles.length, 1);
  } finally {
    h3.cleanup();
  }
});

test('main.ts runs AppUpdates orphan cleanup strictly after ready-to-show and cancels on early quit', async () => {
  const h1 = await bootMainHarness();
  try {
    const orphan = path.join(h1.userDataDir, 'updates', 'AgentSwitcher-update-postpaint');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'AgentSwitcher-0.1.2-arm64.dmg'), 'orphan');

    // Multiple event-loop ticks + 400ms before ready-to-show: zero cleanup has started.
    await h1.advanceTime(400);
    assert.equal(h1.state.cleanupCount, 0);
    assert.equal(fs.existsSync(orphan), true);

    // First paint occurs at t+400ms -> window shows immediately before cleanup starts.
    const paintAt = h1.now();
    h1.win.emit('ready-to-show');
    assert.equal(h1.win.isVisible(), true);
    assert.equal(h1.state.cleanupCount, 0, 'First paint/show must not wait on synchronous cleanup');

    // Post-paint maintenance fires 150ms after ready-to-show.
    await h1.advanceTime(200);
    assert.equal(h1.state.cleanupCount, 1);
    assert.ok(h1.state.cleanupTimes[0] >= paintAt + 150);
    assert.equal(fs.existsSync(orphan), false);
  } finally {
    h1.cleanup();
  }

  // Early quit right after ready-to-show cancels pending maintenance cleanly.
  const h2 = await bootMainHarness();
  try {
    h2.win.emit('ready-to-show');
    assert.equal(h2.state.cleanupCount, 0);
    h2.app.quit();
    await h2.advanceTime(500);
    assert.equal(h2.state.cleanupCount, 0);
  } finally {
    h2.cleanup();
  }
});

test('main.ts get-status(true) retries failed storage maintenance, blocks premature account IPCs, and coalesces concurrent retries', async () => {
  let mode = 'fail-1';
  let releaseRetry;
  const h = await bootMainHarness({
    onMaintain: async () => {
      if (mode === 'fail-1') throw new Error('模拟钥匙串未解锁');
      if (mode === 'fail-2') throw new Error('钥匙串仍锁定');
      if (mode === 'slow-ok') await new Promise(resolve => { releaseRetry = resolve; });
      return { migrated: 1, corrupted: 0, retainedTemporary: 0 };
    },
  });
  try {
    // Initial boot maintenance failed: alerted once, and zero dashboard reads ran.
    assert.equal(h.state.maintainCount, 1);
    assert.equal(h.state.errorBoxes.length, 1);
    assert.equal(h.state.dashboardCount, 0);

    // Non-retry get-status and account write IPCs must reject without re-running maintenance or touching accounts.
    const blockedStatus = await h.invokeIpc('get-status');
    assert.deepEqual(blockedStatus, { ok: false, error: '模拟钥匙串未解锁' });
    const blockedSave = await h.invokeIpc('save-profile', 'codex', 'test');
    assert.deepEqual(blockedSave, { ok: false, error: '模拟钥匙串未解锁' });
    assert.equal(h.state.maintainCount, 1);
    assert.equal(h.state.dashboardCount, 0);
    assert.equal(h.state.saveAccountCount, 0);

    // Explicit retry (get-status with retry=true) while still locked retries maintenance, blocks dashboard, no duplicate alert.
    mode = 'fail-2';
    const secondFail = await h.invokeIpc('get-status', true);
    assert.deepEqual(secondFail, { ok: false, error: '钥匙串仍锁定' });
    assert.equal(h.state.maintainCount, 2);
    assert.equal(h.state.dashboardCount, 0);
    assert.equal(h.state.errorBoxes.length, 1);

    // Unlock and fire concurrent explicit retries + concurrent gated IPC -> single shared maintenance run.
    mode = 'slow-ok';
    const p1 = h.invokeIpc('get-status', true);
    const p2 = h.invokeIpc('get-status', true);
    const p3 = h.invokeIpc('get-status');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.state.maintainCount, 3);
    releaseRetry();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(h.state.maintainCount, 3);
    assert.ok(Array.isArray(r1) && Array.isArray(r2) && Array.isArray(r3));
    assert.ok(h.state.retryAccessCount >= 1);
    assert.equal(h.state.dashboardCount, 3);
  } finally {
    h.cleanup();
  }
});
