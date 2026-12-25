import { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, clipboard, powerMonitor, screen, shell, session } from 'electron';
import path from 'path';
import fs from 'fs';
import { pathToFileURL } from 'url';
import { saveCurrentRelay, addRelayAccount, editRelayAccount, probeRelayDraft, ALL_AGENTS, resolveAgent, dashboard, saveAccount, useAccount, prepareSwitchTarget, previewTraySwitch, removeAccount, previewRemoveAccount, switchBackupNotice, clientSwitchRevision, targetAccessRestriction, frequentSwitchMinutes, setCriticalCommitTracker, renameAccount, setAccountSubscription, refreshAccount, prepareLogin, loginStatus, cancelLogin, RemovalPreview } from './accounts';
import { antigravityLogin } from './antigravity-login';
import { antigravityCliGuide } from './antigravity-cli';
import { antigravityAgent } from './agents/antigravity';
import { withDashboardNativeSnapshot, withNativeReadSnapshot } from './antigravity-native';
import { profileDir, readProfileMeta, withStoreLock } from './store';
import { credentialState } from './credential-state';
import { codexLogin } from './codex-login';
import { runningClients, quitClients, openClients } from './clients';
import { exportBackup, exportPlainBackup, exportRefreshTokens, parseBackup, parseCredentials, isEncryptedBackup, installBackup, ParsedBackup, BackupItem, previewCredentialUpdate, installCredentialUpdate } from './backup';
import { CredentialBatch, classifyBackup, editableBackup, parseCredentialBatch, installCredentialBatch, importRefreshTokens, extractRefreshTokenFileText } from './credential-import';
import type { CredentialUpdateTarget } from './accounts';
import { atomicWrite } from './utils';
import { readSettings, saveSettings } from './settings';
import { randomUUID } from 'crypto';
import { installApplicationMenu } from './application-menu';
import { minimumWidth, updateWindowSidebarLayout, initialWindowWidth, initialWindowHeight, windowChromeOptions, readWindowBounds, saveWindowBounds, resolveWindowBounds, type WindowBounds } from './window-layout';
import { openPrivateBrowser } from './private-browser';
import { CODEX_CLEANUP_PROMPT } from './cleanup-prompt';
import { maintainCredentialStorage, createStorageGate } from './storage-maintenance';
import { AppUpdates } from './app-updates';
import { createQuitGuard } from './app-quit';
import { createTrayPanel, type TraySnapshot, type WindowCommand } from './tray-menu';
import { initializeDiagnostics, runDiagnostic, resultDiagnostic, stepDiagnostic, exportDiagnostics, sourceDiagnosticVersion } from './diagnostics';
import { setStatusPageFetcher } from './status-page';
const deletePreviews = new Map<string, { id: string; preview: RemovalPreview; expires: number }>();
let pendingImport: { id: string; parsed?: ParsedBackup; encrypted?: Buffer; target?: CredentialUpdateTarget; batch?: CredentialBatch; archiveBatch?: CredentialBatch } | undefined;
let importGeneration = 0;
function beginImportPreview() {
  requireOpenDraft();
  const generation = ++importGeneration, previous = pendingImport;
  return () => generation === importGeneration && previous === pendingImport;
}
function requireOpenDraft() {
  if (quitGuard.isClosing()) throw new Error('正在准备退出 AgentSwitcher，请稍后重试');
}
function cancelImportPreview() {
  importGeneration++;
  pendingImport = undefined;
}
let mainWindow: BrowserWindow | null = null;
let mainWindowWantShow = false;
let mainWindowShowTimer: ReturnType<typeof setTimeout> | undefined;
let recoverMainWindow: (() => void) | undefined;
let rendererGone = false;
const rendererReloadTimes: number[] = [];
let storageGate = createStorageGate(maintainCredentialStorage, error => {
  dialog.showErrorBox('账号池安全存储需要处理', error.message + '\n已有文件已保留；请解锁系统安全存储或恢复备份后重试。');
});
const immediateIpcChannels = new Set([
  'get-app-update-state', 'check-app-updates', 'download-app-update', 'cancel-app-update', 'install-app-update',
  'set-auto-update-check', 'set-auto-update-download', 'open-project-page', 'get-settings', 'save-settings',
  'get-quota-paused', 'set-sidebar-layout', 'copy-cleanup-prompt', 'export-diagnostics',
]);
function clearMainWindowShowTimer() {
  clearTimeout(mainWindowShowTimer);
  mainWindowShowTimer = undefined;
}
let suspended = false, screenLocked = false;
let pendingQuotaPlatform: string | undefined;
let tray: Tray | null = null;
let trayPanel: ReturnType<typeof createTrayPanel> | undefined;
let traySnapshot: TraySnapshot | undefined;
let trayReady = false;
let updateMenu: ReturnType<typeof installApplicationMenu> | undefined;
let pendingTrayCommand: WindowCommand | undefined;
const pendingRefresh = new Set<NonNullable<TraySnapshot['selectedAgent']>>();
let appUpdates: AppUpdates | undefined;
let waitingToQuit = false;
const projectUrl = 'https://github.com/xjzc-mt/agent-switcher';
const rendererFile = path.join(__dirname, '..', 'renderer', 'index.html');
const loginManagers = new Map([['codex', codexLogin], ['agy', antigravityLogin]]);
async function isolatedLogin(id: string, seenAttempt?: number) {
  const manager = loginManagers.get(id);
  if (resolveAgent(id).management().isolatedLogin) return manager;
  if (manager?.canDiscardForDesktop(seenAttempt)) await manager.cancel();
  return manager?.hasLogin() ? manager : undefined;
}
function endWindowLogin() {
  return Promise.all([...loginManagers.values()].map(login => login.cancel())).catch(() => { console.warn('无法清理独立登录目录'); });
}
function hasWindowDrafts() {
  return [...loginManagers.values()].some(login => login.hasLogin()) ||
    !!(pendingImport?.parsed || pendingImport?.encrypted || pendingImport?.batch);
}
const quitGuard = createQuitGuard({
  hasDrafts: hasWindowDrafts,
  isDownloading: () => appUpdates?.isManualDownloading() ?? false,
  confirm: async () => {
    const detail = [
      [...loginManagers.values()].some(login => login.hasLogin()) ? '未保存的登录将取消；需要保留时请返回保存。' : '',
      pendingImport?.parsed || pendingImport?.encrypted || pendingImport?.batch ? '待确认的导入将取消，原文件保留。' : '',
      appUpdates?.isManualDownloading() ? '未完成的安装包下载将取消，已下载完成的安装包保留。' : '',
    ].filter(Boolean).join('\n');
    const options = { type: 'question' as const, buttons: ['继续使用', '退出 AgentSwitcher'], defaultId: 0, cancelId: 0,
      message: '退出 AgentSwitcher 前还有未完成的操作', detail };
    if (mainWindow && !mainWindow.isDestroyed()) {
      revealMainWindow();
      app.focus({ steal: true });
      return (await dialog.showMessageBox(mainWindow, options)).response === 1;
    }
    return (await dialog.showMessageBox(options)).response === 1;
  },
  cleanup: async () => {
    await Promise.all([...loginManagers.values()].map(login => login.cancel()));
    cancelImportPreview();
  },
  quit: () => { if (quitGuard.canQuit()) setImmediate(() => app.quit()); else app.quit(); },
  quitResetMs: 1500,
  onError: error => dialog.showErrorBox('暂时无法退出 AgentSwitcher', error.message),
  onWaiting: waiting => {
    waitingToQuit = waiting;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app-quit-state', { waiting });
  },
});
setCriticalCommitTracker(quitGuard.trackCritical, quitGuard.run);
// ── Window ───────────────────────────────────────────────────────────────────

function createWindow(show = true) {
  const primaryWorkArea = screen.getPrimaryDisplay()?.workArea;
  const displays = screen.getAllDisplays().map(d => d.workArea);
  const initialBounds = resolveWindowBounds({
    saved: readWindowBounds(),
    displays,
    primaryWorkArea,
    minWidth: minimumWidth(152),
    minHeight: 620,
    defaultWidth: initialWindowWidth(process.platform),
    defaultHeight: initialWindowHeight(process.platform, primaryWorkArea?.height),
  });
  clearMainWindowShowTimer();
  mainWindowWantShow = show;
  rendererGone = false;
  const win = new BrowserWindow({
    show: false,
    paintWhenInitiallyHidden: show,
    width: initialBounds.width,
    height: initialBounds.height,
    ...(initialBounds.x !== undefined && initialBounds.y !== undefined ? { x: initialBounds.x, y: initialBounds.y } : { center: true }),
    minWidth: minimumWidth(152),
    minHeight: 620,
    title: 'AgentSwitcher',
    ...windowChromeOptions(process.platform),
    backgroundColor: '#f7f9fc',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
    roundedCorners: true,
  });
  mainWindow = win;
  let boundsTimer: ReturnType<typeof setTimeout> | undefined;
  let lastNormalBounds: WindowBounds | undefined;
  let lastSavedBoundsKey = '';
  const captureNormalBounds = () => {
    if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
    lastNormalBounds = win.getNormalBounds();
  };
  const flushWindowBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = undefined;
    captureNormalBounds();
    if (!lastNormalBounds) return;
    const key = `${lastNormalBounds.x},${lastNormalBounds.y},${lastNormalBounds.width},${lastNormalBounds.height}`;
    if (key === lastSavedBoundsKey) return;
    lastSavedBoundsKey = key;
    saveWindowBounds(lastNormalBounds);
  };
  const scheduleSaveWindowBounds = () => {
    captureNormalBounds();
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(flushWindowBounds, 400);
    boundsTimer.unref?.();
  };
  win.on('resize', scheduleSaveWindowBounds);
  win.on('move', scheduleSaveWindowBounds);
  let windowPainted = false;
  let paintRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPaintRecoveryTimer = () => {
    clearTimeout(paintRecoveryTimer);
    paintRecoveryTimer = undefined;
  };
  const markWindowPainted = () => {
    windowPainted = true;
    clearPaintRecoveryTimer();
    appUpdates?.scheduleMaintenance(150);
  };
  const armPaintRecovery = () => {
    if (windowPainted || paintRecoveryTimer) return;
    paintRecoveryTimer = setTimeout(() => {
      paintRecoveryTimer = undefined;
      if (!windowPainted) recoverRenderer();
    }, 2500);
    paintRecoveryTimer.unref?.();
  };
  const showWhenPainted = (fromFallback = false) => {
    clearMainWindowShowTimer();
    if (mainWindow !== win || win.isDestroyed() || !mainWindowWantShow) return;
    mainWindowWantShow = false;
    if (!win.isVisible()) win.show();
    if (fromFallback && !windowPainted) armPaintRecovery();
  };
  win.on('ready-to-show', () => { markWindowPainted(); showWhenPainted(false); });
  if (show) {
    mainWindowShowTimer = setTimeout(() => showWhenPainted(true), 1200);
    mainWindowShowTimer.unref?.();
  }

  win.loadFile(rendererFile);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  const publishVisibility = () => mainWindow?.webContents.send('main-visibility', mainWindow.isVisible() && !mainWindow.isMinimized());
  win.on('show', () => { clearMainWindowShowTimer(); if (!windowPainted) armPaintRecovery(); publishVisibility(); });
  win.on('hide', () => { mainWindowWantShow = false; clearMainWindowShowTimer(); clearPaintRecoveryTimer(); flushWindowBounds(); publishVisibility(); });
  win.on('minimize', publishVisibility).on('restore', publishVisibility);
  win.on('focus', () => {
    if (!mainWindow?.webContents.isLoadingMainFrame()) mainWindow?.webContents.send('quota-open');
  });
  win.webContents.on('did-finish-load', () => {
    publishVisibility();
    mainWindow?.webContents.send('app-quit-state', { waiting: waitingToQuit });
    if (pendingQuotaPlatform || mainWindow?.isFocused()) mainWindow?.webContents.send('quota-open', pendingQuotaPlatform);
    pendingQuotaPlatform = undefined;
  });
  const recoverRenderer = () => {
    if (quitGuard.isClosing() || mainWindow !== win || win.isDestroyed()) return;
    rendererGone = true;
    if (!mainWindowWantShow && !win.isVisible()) return;
    const now = Date.now();
    while (rendererReloadTimes.length && now - rendererReloadTimes[0] > 15000) rendererReloadTimes.shift();
    if (rendererReloadTimes.length >= 2) return;
    rendererReloadTimes.push(now);
    rendererGone = false;
    windowPainted = false;
    clearPaintRecoveryTimer();
    win.loadFile(rendererFile);
    armPaintRecovery();
  };
  const recoverIfUnpainted = () => { if (!windowPainted) recoverRenderer(); };
  recoverMainWindow = recoverIfUnpainted;
  win.webContents.on('did-start-loading', () => { trayReady = false; rendererGone = false; });
  win.webContents.on('did-fail-load', (_event, errorCode, _desc, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) recoverRenderer();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    resetTrayWindow();
    cancelImportPreview();
    void endWindowLogin();
    if (details.reason !== 'clean-exit') recoverRenderer();
  });
  win.on('close', event => {
    flushWindowBounds();
    if (quitGuard.isClosing()) {
      if (!quitGuard.canQuit()) event.preventDefault();
    } else if (process.platform === 'darwin') {
      event.preventDefault();
      if (!(trayReady && traySnapshot?.menu?.blocked) && !hasWindowDrafts() && !appUpdates?.isManualDownloading()) mainWindow?.hide();
    }
  });
  win.on('closed', () => {
    clearTimeout(boundsTimer);
    boundsTimer = undefined;
    clearMainWindowShowTimer();
    clearPaintRecoveryTimer();
    if (recoverMainWindow === recoverIfUnpainted) recoverMainWindow = undefined;
    mainWindowWantShow = false;
    rendererGone = false;
    mainWindow = null;
    resetTrayWindow();
    cancelImportPreview();
    deletePreviews.clear();
    void endWindowLogin();
  });
  return win;
}

// ── Tray ─────────────────────────────────────────────────────────────────────

function resetTrayWindow() {
  pendingRefresh.clear();
  pendingTrayCommand = undefined;
  trayPanel?.cancelSwitch();
  trayReady = false;
  updateMenu?.({ tab: 'codex', layout: 'cards', blocked: false });
  if (traySnapshot) {
    traySnapshot = { ...traySnapshot, groups: traySnapshot.groups.map(g => ({...g, refreshing:false, bulkRefreshing:false})), switching:false, menu:undefined };
    trayPanel?.update();
  }
}

function revealMainWindow() {
  trayPanel?.hide();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindowWantShow = false;
  clearMainWindowShowTimer();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function reloadIfRendererGone(win: BrowserWindow) {
  if (rendererGone || win.webContents.isCrashed()) {
    rendererGone = false;
    win.loadFile(rendererFile);
  }
}

function dispatchTrayCommand(command: WindowCommand) {
  if (command.action === 'open' && !quitGuard.canQuit()) {
    const win = mainWindow ?? createWindow(true);
    reloadIfRendererGone(win);
    revealMainWindow();
    return;
  }
  if (quitGuard.isClosing()) {
    if (command.action === 'switch' && command.request) trayPanel?.replySwitch(command.request, { error: '正在准备退出 AgentSwitcher' });
    return;
  }
  if (command.action === 'quit') { app.quit(); return; }
  if (command.action === 'menu' && command.operation === 'refresh' && trayPanel?.refreshIfVisible()) return;
  const show = command.action !== 'refresh' && command.action !== 'switch' && !(command.action === 'menu' && command.operation === 'refresh');
  const win = mainWindow ?? createWindow(show);
  reloadIfRendererGone(win);
  if (show) revealMainWindow();
  if (command.action === 'open') return;
  if (trayReady) win.webContents.send('tray-command', command);
  else if (command.action === 'refresh') pendingRefresh.add(command.agent ?? 'codex');
  else if (command.action === 'menu' && command.operation === 'refresh') pendingRefresh.add(traySnapshot?.selectedAgent ?? 'codex');
  else {
    if (pendingTrayCommand?.action === 'switch') trayPanel?.cancelSwitch();
    pendingTrayCommand = command.action === 'add' && !command.agent ? { ...command, agent: traySnapshot?.selectedAgent } : command;
  }
}

function createTray() {
  const windows = process.platform === 'win32';
  const iconPath = path.join(__dirname, '..', 'assets', windows ? 'gate-mark.png' : 'trayTemplate.png');
  const img = nativeImage.createFromPath(iconPath);
  if (!windows) img.setTemplateImage(true);
  tray = new Tray(img);
  if (process.platform === 'darwin') {
    tray.setToolTip('AgentSwitcher');
    trayPanel = createTrayPanel(tray, () => traySnapshot, dispatchTrayCommand, platform => {
      if (quitGuard.isClosing()) return;
      const win = mainWindow ?? createWindow(false);
      reloadIfRendererGone(win);
      if (win.webContents.isLoadingMainFrame()) pendingQuotaPlatform = platform;
      else win.webContents.send('quota-open', platform);
    });
    return;
  }
  const openMain = () => dispatchTrayCommand({ action: 'open' });
  tray.setToolTip('AgentSwitcher — AI Agent Quota & Account Manager');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: windows ? '打开 AgentSwitcher' : 'Open AgentSwitcher', click: openMain },
      { type: 'separator' },
      { label: windows ? '退出' : 'Quit', click: () => app.quit() },
    ])
  );
  tray.on('click', openMain);
}

// ── App lifecycle ─────────────────────────────────────────────────────────────

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (tray) dispatchTrayCommand({ action: 'open' }); });
app.whenReady().then(async () => {
  screenLocked = powerMonitor.getSystemIdleState(1) === 'locked';
  function updatePower(asleep: boolean, locked: boolean) {
    const wasPaused = suspended || screenLocked;
    suspended = asleep;
    screenLocked = locked;
    if (wasPaused !== (asleep || locked)) mainWindow?.webContents.send('quota-power', asleep || locked);
  }
  powerMonitor.on('suspend', () => updatePower(true, screenLocked));
  powerMonitor.on('resume', () => updatePower(false, screenLocked));
  powerMonitor.on('lock-screen', () => updatePower(suspended, true));
  powerMonitor.on('unlock-screen', () => updatePower(suspended, false));
  const version = app.getVersion();
  const userDataDir = app.getPath('userData');
  const statusSession = session.fromPartition('ags-status-check');
  setStatusPageFetcher((url, init) => statusSession.fetch(url, init));
  initializeDiagnostics(path.join(userDataDir, 'diagnostics'), app.isPackaged ? version : sourceDiagnosticVersion(version));
  if (!app.isPackaged) app.dock?.setIcon(path.join(app.getAppPath(), 'packaging', 'app-icon.png'));
  const downloadsDir = path.join(userDataDir, 'updates');
  const legacyDownloadsDirs: string[] = [];
  try { if (process.platform === 'win32') legacyDownloadsDirs.push(app.getPath('downloads')); } catch {}
  let desktopDir: string | undefined;
  try { if (process.platform === 'win32') desktopDir = app.getPath('desktop'); } catch {}
  appUpdates = new AppUpdates({
    currentVersion: app.getVersion(), userDataDir, downloadsDir, legacyDownloadsDirs, desktopDir,
    deferMaintenance: true,
    platform: process.platform, arch: process.arch, isPackaged: app.isPackaged, execPath: process.execPath,
    electronVersion: process.versions.electron,
    onChange: state => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app-update-state', state); },
  });
  if (process.platform === 'darwin') {
    updateMenu = installApplicationMenu(operation => dispatchTrayCommand({ action: 'menu', operation }),
      () => dispatchTrayCommand({ action: 'open' }), issues => { void shell.openExternal(issues ? projectUrl + '/issues' : projectUrl); }, app.isPackaged);
  } else {
    Menu.setApplicationMenu(null);
  }
  createWindow();
  createTray();
  appUpdates.scheduleMaintenance(15000);
  void storageGate.ensure().catch(() => {});
  if (app.isPackaged) appUpdates.start();
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU' && details.reason !== 'clean-exit') recoverMainWindow?.();
  });
  app.on('activate', () => {
    dispatchTrayCommand({ action: 'open' });
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', event => {
  if (!app.isReady() || quitGuard.canQuit()) return;
  event.preventDefault();
  if (!quitGuard.isClosing()) importGeneration++; // Discard late picker results while retaining any confirmed preview.
  void quitGuard.finishQuit();
});
app.on('will-quit', () => { quitGuard.markWillQuit(); appUpdates?.stop(); });


// IPC validates its sender once; domain logic is shared with the CLI.
const accountOperations = new Set([
  'save-profile', 'update-from-login', 'delete-profile', 'rename-profile', 'set-profile-subscription', 'use-profile',
  'export-profiles', 'import-refresh-tokens', 'commit-import', 'commit-credential-update', 'launch-login',
  'save-settings', 'restart-client', 'add-relay', 'edit-relay', 'save-current-relay',
]);
function formatClientError(message: string): string {
  return message
    .replace(/\s*请使用 --restore-config 确认恢复配置。?/, ' 请重新确认并恢复默认配置。')
    .replace(/（CLI[^）]*--[a-z-]+[^）]*）/g, '')
    .trim();
}
function handle(channel: string, callback: (...args: any[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.senderFrame?.url !== pathToFileURL(rendererFile).href) throw new Error('非法调用来源');
    try {
      const retryStorage = channel === 'get-status' && args[0] === true;
      if (!immediateIpcChannels.has(channel) && !storageGate.isReady()) await storageGate.ensure(retryStorage);
      const invoke = async () => {
        const result = await callback(...args);
        if (result && typeof result === 'object' && 'canceled' in result && result.canceled) resultDiagnostic('canceled');
        return result;
      };
      const execute = async () => accountOperations.has(channel) ? quitGuard.run(invoke) : invoke();
      switch (channel) {
        case 'use-profile': return await runDiagnostic('switch', args[0], args[2] === 'tray' ? 'tray' : 'manual', args[1], execute);
        case 'save-profile': return await runDiagnostic('save', args[0], 'manual', args[1], execute);
        case 'update-from-login': return await runDiagnostic('update', args[0], 'manual', args[1], execute);
        case 'commit-credential-update': return await runDiagnostic('update', pendingImport?.target?.agent, 'manual', pendingImport?.target?.profile, execute);
        case 'launch-login': return await runDiagnostic('login', args[0], 'manual', undefined, execute);
        case 'import-refresh-tokens':
        case 'commit-import': return await runDiagnostic('import', undefined, 'manual', undefined, execute);
        case 'export-profiles': return await runDiagnostic('export', undefined, 'manual', undefined, execute);
        case 'delete-profile': return await runDiagnostic('remove', args[0], 'manual', args[1], execute);
        default: return await execute();
      }
    }
    catch (error) { return { ok: false, error: formatClientError((error as Error).message) }; }
  });
}
if (process.platform === 'darwin') {
  function fromMainWindow(event: Electron.IpcMainInvokeEvent) {
    return mainWindow && event.sender === mainWindow.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url === pathToFileURL(rendererFile).href;
  }
  ipcMain.handle('tray-switch-result', (event, request: string, result: { error?: string; warning?: string }) => {
    if (fromMainWindow(event)) trayPanel?.replySwitch(request, result);
  });
  ipcMain.handle('tray-state', (event, snapshot: TraySnapshot) => {
    if (!fromMainWindow(event)) return;
    traySnapshot = snapshot;
    if (snapshot.menu) updateMenu?.(snapshot.menu);
    trayPanel?.update();
  });
  ipcMain.handle('tray-ready', event => {
    if (!fromMainWindow(event)) return;
    trayReady = true;
    if (!quitGuard.isClosing()) {
      if (pendingTrayCommand) event.sender.send('tray-command', pendingTrayCommand);
      for (const agent of pendingRefresh) event.sender.send('tray-command', {action:'refresh', agent});
    }
    pendingRefresh.clear();
    pendingTrayCommand = undefined;
  });
}
function updates() {
  if (!appUpdates) throw new Error('应用更新尚未初始化');
  return appUpdates;
}
handle('get-app-update-state', () => updates().getState());
handle('check-app-updates', () => updates().check());
handle('download-app-update', () => {
  if (quitGuard.isClosing()) throw new Error('AgentSwitcher 正在退出，请稍后重试');
  return updates().download();
});
handle('cancel-app-update', () => { updates().cancel(); return updates().getState(); });
handle('install-app-update', async () => {
  await quitGuard.installUpdate(() => updates().prepareInstall());
  return { ok: true };
});
handle('set-auto-update-check', (enabled: boolean) => { updates().setAutoCheck(enabled); return updates().getState(); });
handle('set-auto-update-download', (enabled: boolean) => { updates().setAutoDownload(enabled); return updates().getState(); });
handle('open-project-page', async () => {
  await shell.openExternal(projectUrl);
  return { ok: true };
});
handle('get-settings', readSettings);
handle('get-quota-paused', () => suspended || screenLocked);
handle('set-sidebar-layout', (collapsed: boolean, width: number) => updateWindowSidebarLayout(mainWindow, collapsed, width));
handle('save-settings', saveSettings);
handle('copy-cleanup-prompt', () => { clipboard.writeText(CODEX_CLEANUP_PROMPT); return { ok: true }; });
const notifyRelayUsageUpdated = () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('relay-usage-updated');
};
const getDashboard = () => withDashboardNativeSnapshot(!!resolveAgent('agy').sharedQuotaLogin, () => dashboard({
  allowCachedUsage: true,
  onRelayUsageUpdated: notifyRelayUsageUpdated,
}));
handle('get-status', (retry?: boolean) => {
  if (retry === true) for (const agent of ALL_AGENTS) agent.retryCredentialAccess?.();
  return getDashboard();
});
handle('copy-antigravity-cli', (mode: 'command' | 'prompt') => {
  const guide = antigravityCliGuide(antigravityAgent.management().cliStatus ?? { state: 'missing' });
  if (!guide) throw new Error('当前无需安装或更新 agy CLI');
  clipboard.writeText(mode === 'prompt' ? guide.prompt : guide.command);
  return { ok: true };
});
handle('recheck-antigravity-cli', async () => {
  await antigravityAgent.recheckCapabilitiesAsync();
  return getDashboard();
});
handle('login-status', async (id: string) => (await isolatedLogin(id))?.status() ?? loginStatus(resolveAgent(id)));
handle('save-current-relay', saveCurrentRelay);
handle('add-relay', addRelayAccount);
handle('edit-relay', editRelayAccount);
handle('probe-relay', probeRelayDraft);
handle('refresh-account', async (id: string, name?: string, force = false, source?: string) => {
  if (quitGuard.isClosing()) throw new Error('正在准备退出 AgentSwitcher，请稍后重试');
  if ((suspended || screenLocked) && (source === 'automatic' || source === 'on-open')) return { skipped: true };
  return refreshAccount(resolveAgent(id), name, force,
    source === 'on-open' || source === 'automatic' || source === 'detail' || source === 'manual' || source === 'tray' ? source : undefined);
});
handle('export-diagnostics', async () => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
    title: '导出故障报告', defaultPath: 'AGS-故障报告.json', filters: [{ name: 'JSON', extensions: ['json'] }],
    message: '保存后可将这份脱敏报告发给维护者。',
  });
  if (canceled || !filePath) return { canceled: true };
  const temporary = path.join(path.dirname(filePath), `.ags-report-${randomUUID()}.tmp`);
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(exportDiagnostics(), null, 2), { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(temporary, filePath);
  } finally { await fs.promises.rm(temporary, { force: true }); }
  return { ok: true };
});
handle('save-profile', async (id: string, name: string, attempt?: number) => {
  const agent = resolveAgent(id);
  agent.retryCredentialAccess?.();
  const login = await isolatedLogin(id);
  if (login) return login.save(name, attempt);
  if (attempt !== undefined) throw new Error('登录状态已变化，请重新检测账号后保存');
  return saveAccount(agent, name);
});
handle('update-from-login', async (id: string, name: string, attempt: number) => {
  const login = await isolatedLogin(id);
  if (!login) throw new Error('此平台暂不支持通过重新登录更新凭据');
  return login.update(name, attempt);
});
handle('preview-delete-profile', async (id: string, name: string) => {
  const preview = await previewRemoveAccount(resolveAgent(id), name);
  for (const [key, item] of deletePreviews) if (item.expires < Date.now()) deletePreviews.delete(key);
  // Keep the most recent confirmation for each selected account, including large restored pools.
  const previewId = randomUUID();
  deletePreviews.set(`${id}/${name}`, { id: previewId, preview, expires: Date.now() + 5 * 60000 });
  return { id: previewId, profiles: preview.profiles, current: preview.current, logoutUnsupported: preview.logoutUnsupported };
});
handle('delete-profile', async (id: string, name: string, options: { previewId: string; logout: boolean }) => {
  const key = `${id}/${name}`, pending = deletePreviews.get(key);
  if (!pending || pending.id !== options?.previewId || pending.expires < Date.now() || typeof options.logout !== 'boolean' ||
      pending.preview.agent !== id || pending.preview.profile !== name) throw new Error('删除预览已失效，请重新核对');
  const agent = resolveAgent(id);
  let closedClients: string[] = [];
  if (options.logout) {
    const fresh = await previewRemoveAccount(agent, name);
    if (fresh.signature !== pending.preview.signature || fresh.liveRevision !== pending.preview.liveRevision ||
        !pending.preview.current || !fresh.current || fresh.logoutUnsupported) {
      throw new Error(fresh.logoutUnsupported || '账号或删除范围已变化，请重新核对');
    }
    const clients = await runningClients(id);
    if (clients.length) {
      const { response } = await dialog.showMessageBox(mainWindow!, {
        type: 'question', buttons: ['取消', '退出并移除'], defaultId: 0, cancelId: 0,
        message: `退出 ${clients.join('、')} 并移除此账号？`, detail: '请先完成或停止正在运行的任务。客户端将保持关闭。',
      });
      if (response !== 1) return { canceled: true };
      await quitClients(clients);
      closedClients = clients;
    }
  }
  let result;
  try { result = await removeAccount(agent, name, { preview: pending.preview, logout: options.logout }); }
  catch (error) {
    try {
      if (closedClients.length && agent.identity()?.id === pending.preview.identity) await openClients(closedClients);
    } catch { /* Identity reads and relaunches are best effort after removal fails. */ }
    throw error;
  }
  if (deletePreviews.get(key) === pending) deletePreviews.delete(key);
  // Do not discard an unsaved authorization when an obsolete removal fails.
  try { await loginManagers.get(id)?.cancelRemovedProfile(name, pending.preview.identity, result.lastCopyRemoved); }
  catch { return { ...result, warning: '账号已移除；独立登录临时副本尚未清理，请关闭添加窗口或重启 AGS 后复查' }; }
  return result;
});
handle('rename-profile', (id: string, oldName: string, newName: string) => renameAccount(resolveAgent(id), oldName, newName));
handle('set-profile-subscription', (id: string, name: string, subscription: unknown) => setAccountSubscription(resolveAgent(id), name, subscription));
let pendingTraySwitch: { token: string; signature: string } | undefined;
handle('use-profile', async (id: string, name: string, source?: string, decision?: { token: string; saveUnmanaged?: boolean }) => {
  const fromTray = source === 'tray';
  const previous = pendingTraySwitch;
  if (fromTray) pendingTraySwitch = undefined; // One decision authorizes at most one invocation.
  const agent = resolveAgent(id);
  // Reject unsupported adapters before prompting to quit or touching a client.
  const unsupported = agent.switchSupport();
  if (unsupported) throw new Error(unsupported);
  agent.retryCredentialAccess?.();
  const native = !!agent.sharedQuotaLogin;
  const closed = new Set<string>();
  function confirmSwitch(options: Electron.MessageBoxOptions) {
    stepDiagnostic('confirm');
    revealMainWindow();
    return mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options);
  }
  async function closeForSwitch(clients: string[]) {
    await quitClients(clients);
    for (const client of clients) closed.add(client);
  }
  async function recoverSwitch(recheck?: () => void) {
    await withStoreLock(async () => {
      if ((await runningClients(id, { failClosed: true })).length) throw new Error('Antigravity 已重新打开，请先退出后重试');
      recheck?.();
      await agent.recoverInterruptedSwitch?.();
    });
  }
  async function switchFromTray() {
    // Recovery can reveal another live login. Obtain fresh consent for risks seen only after recovery.
    for (;;) {
      const { state, recheck } = await previewTraySwitch(agent, name);
      const clients = state.alreadySelected ? [] : await runningClients(id, { failClosed: native });
      const { interrupted, unsaved, migration, recovery, restricted, frequentMinutes } = state;
      if (interrupted || unsaved || migration || recovery || restricted || frequentMinutes !== undefined || clients.length) {
        const risks = {
          clients: [...new Set([...clients, ...closed])].sort(), unsaved, migration, interrupted,
          ...(recovery && { recovery }), ...(restricted && { restricted }),
          ...(frequentMinutes !== undefined && { frequentMinutes }),
        };
        const signature = JSON.stringify([id, name, state, risks]);
        if (!decision || !previous || previous.token !== decision.token || previous.signature !== signature ||
            (unsaved && typeof decision.saveUnmanaged !== 'boolean')) {
          const token = randomUUID();
          pendingTraySwitch = { token, signature };
          stepDiagnostic('confirm');
          return { confirmation: { token, ...risks } };
        }
      } else if (decision) {
        throw new Error('确认期间登录状态已变化，请重新选择账号');
      }
      if (clients.length) {
        recheck();
        await closeForSwitch(clients);
      }
      if (!interrupted) return useAccount(agent, name, {
        expectedCurrentRevision: state.currentRevision, expectedBackupNotice: unsaved, saveUnmanaged: unsaved ? decision?.saveUnmanaged : undefined,
        allowFileMigration: migration, allowRestricted: true, restoreConfig: !!recovery, recheckConfirmation: recheck,
      });
      await recoverSwitch(recheck);
      if (agent.hasInterruptedSwitch?.()) throw new Error('上次切换的恢复尚未完成，请重新核对');
      decision = undefined;
    }
  }
  async function switchFromWindow() {
    if (agent.hasInterruptedSwitch?.()) {
      const clients = await runningClients(id, { failClosed: true });
      if (clients.length) {
        const { response } = await confirmSwitch({
          type: 'question', buttons: ['取消', '退出并恢复'], defaultId: 0, cancelId: 0,
          message: '上次 Antigravity 切换中断，需要先核对登录',
          detail: '请先完成正在运行的任务。核对后会继续本次切换，结束时重新打开桌面客户端。',
        });
        if (response !== 1) return { canceled: true };
        await closeForSwitch(clients);
      }
      await recoverSwitch();
    }

    if (agent.configRecovery?.()) {
      const { state, recheck } = await previewTraySwitch(agent, name);
      const clients = await runningClients(id, { failClosed: true });
      const { unsaved, recovery, restricted } = state;
      if (!recovery) throw new Error('配置已变化，请重新选择账号');
      const { response } = await confirmSwitch({
        type: restricted ? 'warning' : 'question', defaultId: 0, cancelId: 0,
        buttons: unsaved ? ['取消', '不保存，恢复并切换', '保存、恢复并切换'] : ['取消', '恢复并切换'],
        message: `恢复 Codex 配置并切换到「${name}」？`,
        detail: [
          restricted && `该账号当前在官方侧处于${restricted}状态（一般不影响主账号其他服务），建议在官方端确认恢复后再切换。`,
          recovery, unsaved?.detail, clients.length && '请先结束当前任务。将退出 Codex，切换后重新打开。',
        ].filter(Boolean).join('\n'),
      });
      if (!response) return { canceled: true };
      recheck();
      if (clients.length) await closeForSwitch(clients);
      return useAccount(agent, name, { restoreConfig: true, allowRestricted: true, expectedCurrentRevision: state.currentRevision,
        expectedBackupNotice: unsaved, saveUnmanaged: unsaved ? response === 2 : undefined, recheckConfirmation: recheck });
    }
    const { expectedCurrentRevision, notice, applying, restricted, frequentMinutes } = withNativeReadSnapshot(() => {
      const pending = readProfileMeta(agent.id, name).pendingLiveRevision;
      const isApplying = !!pending && pending === credentialState(agent).revision;
      const currentLogin = agent.readSwitchableCredentials();
      const liveId = currentLogin.corrupted ? undefined : agent.identityFromBytes(currentLogin.files[agent.authFiles[0]]);
      const sameNonNative = !native && !currentLogin.corrupted && !liveId?.id.startsWith('relay:') &&
        !!liveId && liveId.id === agent.identity(profileDir(agent.id, name))?.id;
      const skipRiskPrompt = isApplying || sameNonNative;
      return {
        expectedCurrentRevision: clientSwitchRevision(agent), notice: switchBackupNotice(agent, name), applying: isApplying,
        restricted: skipRiskPrompt ? undefined : targetAccessRestriction(agent, name),
        frequentMinutes: skipRiskPrompt ? undefined : frequentSwitchMinutes(agent),
      };
    });
    let saveUnmanaged: boolean | undefined;
    if (notice) {
      const { response } = await confirmSwitch({
        type: 'question', buttons: ['取消', '不保存并切换', '保存后切换'], defaultId: notice.saveByDefault ? 2 : 0, cancelId: 0,
        message: '切换前保存这些登录？', detail: notice.detail,
      });
      if (response === 0) return { canceled: true };
      saveUnmanaged = response === 2;
    }
    const prepared = native ? await prepareSwitchTarget(agent, name, expectedCurrentRevision) : undefined;
    if (prepared?.alreadySelected) return { ok: true, files: [], warnings: prepared.warnings };
    const clients = await runningClients(id, { failClosed: native });
    const allowFileMigration = !!prepared && agent.needsFileMigration?.(prepared.target[agent.authFiles[0]]) === true;
    if (clients.length || allowFileMigration || restricted || frequentMinutes !== undefined) {
      const details = [];
      if (restricted) details.push('该账号当前在官方侧处于受限状态（一般不影响主账号其他服务）；继续切入可能无法正常对话，建议在官方端确认恢复后再切换。');
      if (frequentMinutes !== undefined) details.push('短时间频繁换号或在同一对话连续接力，较易触发官方风控限制；客户端重开后建议新开对话。');
      if (clients.length) details.push('请先完成或停止正在运行的任务。切换完成后会重新打开客户端。');
      if (allowFileMigration) details.push(process.platform === 'win32'
        ? '完整凭据将保存到 Antigravity 桌面和 CLI 的两个私有登录文件。两份文件核对成功后，AGS 才会移除 Windows 凭据管理器中该客户端原有的登录项。'
        : '完整凭据将保存到 Antigravity 桌面和 CLI 的两个本机认证文件（权限 0600）。两份文件核对成功后，AGS 才会移除该平台原有的个人登录钥匙串项。');
      const actionLabel = clients.length ? (applying ? '退出并应用' : '退出并切换')
        : allowFileMigration ? '使用文件并切换' : restricted ? '仍要切换' : '继续切换';
      const message = restricted ? `「${name}」当前${restricted}，仍要切换？`
        : frequentMinutes !== undefined
          ? (frequentMinutes < 1 ? `刚刚已切换过账号，继续切换到「${name}」？` : `距上次切换仅 ${frequentMinutes} 分钟，继续切换到「${name}」？`)
          : clients.length ? `需要退出 ${clients.join('、')} ${applying ? '以应用新凭据' : '才能切换账号'}` : '使用官方文件保存长凭据并切换账号？';
      const { response } = await confirmSwitch({
        type: restricted || frequentMinutes !== undefined ? 'warning' : 'question',
        buttons: ['取消', actionLabel], defaultId: 0, cancelId: 0, message, detail: details.join('\n'),
      });
      if (response !== 1) return { canceled: true };
      if (clients.length) await closeForSwitch(clients);
    }
    return useAccount(agent, name, { saveUnmanaged, expectedBackupNotice: notice, expectedCurrentRevision, allowFileMigration, allowRestricted: true });
  }
  let result;
  try { result = fromTray ? await switchFromTray() : await switchFromWindow(); }
  catch (error) {
    if (closed.size) {
      try { await openClients([...closed]); }
      catch { if (fromTray) throw new Error(`${(error as Error).message}。请手动重新打开 ${[...closed].join('、')}`); }
    }
    throw error;
  }
  if (closed.size) {
    stepDiagnostic('client-restart');
    try { await openClients([...closed]); }
    catch {
      const message = `自动重试 2 次后仍无法打开 ${[...closed].join('、')}，请手动启动`;
      if ('canceled' in result) throw new Error(`已取消切换。${message}`);
      if ('confirmation' in result) throw new Error(`登录已核对。${message}`);
      if (!fromTray) revealMainWindow();
      return { ...result, clientRestartError: `账号已切换。${message}` };
    }
  }
  return result;
});
handle('restart-client', async (id: string) => {
  if (id !== 'codex' && id !== 'agy') throw new Error('此平台无需重启独立桌面客户端');
  const agent = resolveAgent(id);
  const clients = await runningClients(id);
  if (!clients.length) {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return { ok: true, message: '暂不支持自动启动桌面客户端，请手动启动' };
    }
    try { await openClients([agent.label]); }
    catch (error) {
      const detail = (error as Error)?.message || '';
      throw new Error(/请手动|未确认/.test(detail) ? detail : `未找到或无法启动 ${agent.label} 桌面客户端，终端会话请手动启动`);
    }
    return { ok: true, message: `已启动 ${agent.label}` };
  }
  const { response } = await dialog.showMessageBox(mainWindow!, {
    type: 'question', buttons: ['取消', '重启'], defaultId: 0, cancelId: 0,
    message: `重启 ${clients.join('、')}？`, detail: '请先完成或停止正在运行的任务。',
  });
  if (response !== 1) return { canceled: true };
  await quitClients(clients);
  try { await openClients(clients); }
  catch { throw new Error('自动重试 2 次后仍无法打开客户端，请手动启动'); }
  return { ok: true, message: '客户端已重启' };
});
type ExportRequest = string | { mode?: 'encrypted' | 'plain' | 'rt'; password?: string };
async function exportItems(items: BackupItem[], request?: ExportRequest) {
  if (!items.length) throw new Error('没有可导出的账号');
  const mode = typeof request === 'string' || !request?.mode ? 'encrypted' : request.mode;
  if (mode !== 'encrypted' && mode !== 'plain' && mode !== 'rt') throw new Error('不支持的导出格式');
  const password = typeof request === 'string' ? request : request?.password ?? '';
  if (mode === 'encrypted' && (typeof password !== 'string' || password.length < 6 || !password.trim())) {
    throw new Error('备份密码至少需要 6 个字符');
  }
  const date = new Date().toISOString().slice(0, 10);
  const saveDialog = mode === 'rt'
    ? { title: '导出 Refresh Token', defaultPath: `agent-switcher-rt-${date}.txt`, filters: [{ name: 'Refresh Token 文本', extensions: ['txt'] }] }
    : mode === 'plain'
      ? { title: '免密导出账号备份', defaultPath: `agent-switcher-${date}.zip`, filters: [{ name: '账号备份压缩包', extensions: ['zip'] }] }
      : { title: '导出加密账号备份', defaultPath: `agent-switcher-${date}.ags`, filters: [{ name: '加密账号备份', extensions: ['ags'] }] };
  const { filePath, canceled } = await dialog.showSaveDialog(mainWindow!, saveDialog);
  if (canceled || !filePath) return { canceled: true };
  if (mode === 'rt') {
    const rt = await exportRefreshTokens(items);
    atomicWrite(filePath, rt.text);
    return { ok: true, mode, count: rt.count };
  }
  atomicWrite(filePath, mode === 'plain' ? await exportPlainBackup(items) : await exportBackup(items, password));
  return { ok: true, mode, count: items.length };
}
handle('export-profiles', exportItems);
function batchPreview(batch: CredentialBatch) {
  pendingImport = { id: randomUUID(), batch };
  return { id: pendingImport.id, kind: 'credentials', items: batch.items, skippedProfiles: batch.parsed.skippedProfiles };
}
function importPreview(parsed: ParsedBackup, current: () => boolean, editable = false) {
  if (!current()) return { canceled: true };
  const batch = editableBackup(parsed, editable);
  if (batch) return batchPreview(batch);
  const archiveBatch = classifyBackup(parsed);
  pendingImport = { id: randomUUID(), parsed, archiveBatch };
  return { id: pendingImport.id, items: archiveBatch.items, skippedProfiles: parsed.skippedProfiles };
}
handle('preview-import', async (kind = 'backup', agent?: string, dropped?: string, profile?: string) => {
  if (agent) resolveAgent(agent);
  const current = beginImportPreview();
  const extensions = kind === 'credentials' ? ['json', 'jsonl', 'ndjson', 'jsonc', 'txt', 'csv'] : ['ags', 'zip', 'json', 'jsonl', 'ndjson', 'jsonc', 'txt', 'csv'];
  let file: string;
  if (dropped !== undefined) {
    if (kind !== 'auto' || typeof dropped !== 'string' || !path.isAbsolute(dropped)) throw new Error('请拖入一个账号文件');
    file = dropped;
  } else {
    const selection = await dialog.showOpenDialog(mainWindow!, {
      title: '选择账号文件', properties: ['openFile'], filters: [{ name: '账号文件', extensions }],
    });
    if (!current() || selection.canceled || !selection.filePaths[0]) return { canceled: true };
    if (selection.filePaths.length !== 1) throw new Error('请选择一个账号文件');
    file = selection.filePaths[0];
  }
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw new Error('请选择账号文件');
  if (stat.size > (profile ? 1024 * 1024 : 32 * 1024 * 1024)) throw new Error('账号文件过大');
  const data = await fs.promises.readFile(file);
  if (!current()) return { canceled: true };
  const encrypted = isEncryptedBackup(data), zip = data.subarray(0, 2).toString() === 'PK';
  const tokenText = !encrypted && !zip && kind !== 'backup' ? extractRefreshTokenFileText(data, profile !== undefined) : undefined;
  if (tokenText !== undefined) return current() ? { tokenText, fileName: path.basename(file) } : { canceled: true };
  if (profile !== undefined && agent) {
    if (encrypted || zip) throw new Error('更新凭据只接受单账号 JSON 或一个 Token');
    return credentialUpdatePreview(data, agent, profile, current);
  }
  if (kind !== 'credentials' && encrypted) {
    pendingImport = { id: randomUUID(), encrypted: data };
    return { id: pendingImport.id, needsPassword: true, fileName: path.basename(file) };
  }
  if (kind !== 'credentials' && zip) return importPreview(await parseBackup(data), current, kind === 'auto');
  if (kind === 'backup') return importPreview(await parseCredentials(data), current);
  const batch = await parseCredentialBatch(data, agent, path.basename(file));
  return current() ? batchPreview(batch) : { canceled: true };
});
handle('import-refresh-tokens', (text: unknown, id: string, name?: string) => importRefreshTokens(text, id, name));
handle('unlock-import', async (id: string, password: string) => {
  if (!pendingImport?.encrypted || pendingImport.id !== id) throw new Error('请重新选择备份文件');
  const current = beginImportPreview();
  return importPreview(await parseBackup(pendingImport.encrypted, password), current);
});
handle('preview-credentials', async (text: string, id: string) => {
  resolveAgent(id);
  const current = beginImportPreview();
  if (typeof text !== 'string') throw new Error('请输入客户端凭据 JSON');
  const batch = await parseCredentialBatch(Buffer.from(text), id);
  if (!current()) return { canceled: true };
  if (batch.items[0].state === 'error' && !batch.items[0].sourceIndex) throw new Error(batch.items[0].error);
  return batchPreview(batch);
});
handle('commit-import', async (id: string, keys: string[], names?: Record<string, string>) => {
  const pending = pendingImport;
  if (!pending || pending.id !== id || pending.target || (!pending.batch && !pending.parsed)) throw new Error('请重新选择备份文件');
  let result;
  if (pending.batch) {
    result = await installCredentialBatch(pending.batch, keys, names || {});
  } else {
    const classified = pending.archiveBatch;
    const previewSkipped = classified
      ? classified.items.filter(item => item.state === 'duplicate' && !keys.includes(item.key)).map(item => ({ key: item.key, existing: item.duplicate!.key }))
      : [];
    const installed = keys.length ? await installBackup(pending.parsed!, keys, undefined, classified?.updates, classified?.plan) : { imported: [], skipped: [] };
    result = { ...installed, skipped: [...previewSkipped, ...installed.skipped] };
  }
  if (pendingImport === pending) pendingImport = undefined;
  return { ok: true, ...result };
});
handle('preview-credential-update', async (id: string, name: string, text?: string) => {
  const current = beginImportPreview();
  resolveAgent(id);
  let data: Buffer;
  if (text === undefined) {
    const { filePaths, canceled } = await dialog.showOpenDialog(mainWindow!, {
      title: '选择新的账号凭据', properties: ['openFile'], filters: [{ name: '客户端凭据', extensions: ['json'] }],
    });
    if (!current() || canceled || !filePaths[0]) return { canceled: true };
    if ((await fs.promises.stat(filePaths[0])).size > 1024 * 1024) throw new Error('凭据文件过大');
    data = await fs.promises.readFile(filePaths[0]);
  } else {
    if (typeof text !== 'string') throw new Error('请输入客户端凭据 JSON');
    data = Buffer.from(text);
  }
  if (!current()) return { canceled: true };
  return credentialUpdatePreview(data, id, name, current);
});
async function credentialUpdatePreview(data: Buffer, id: string, name: string, current: () => boolean) {
  const { parsed, target } = await previewCredentialUpdate(data, id, name);
  if (!current()) return { canceled: true };
  pendingImport = { id: randomUUID(), parsed, target };
  return { id: pendingImport.id, items: parsed.items, updating: true, profile: target.profile };
}
handle('commit-credential-update', async (id: string) => {
  if (!pendingImport?.parsed || !pendingImport.target || pendingImport.id !== id) throw new Error('请重新选择更新凭据');
  const pending = pendingImport;
  const result = await installCredentialUpdate(pending.parsed!, pending.target!);
  if (pendingImport === pending) pendingImport = undefined;
  return result;
});
handle('cancel-import', () => { requireOpenDraft(); cancelImportPreview(); });
handle('cancel-login', async (id?: string) => {
  requireOpenDraft();
  for (const agent of id ? [resolveAgent(id)] : ALL_AGENTS) {
    const login = loginManagers.get(agent.id);
    if (login) await login.cancel(); else cancelLogin(agent);
  }
  return { ok: true };
});
handle('launch-login', async (id: string, mode: 'open' | 'copy' | 'private' = 'open', seenAttempt?: number, updateProfile?: string) => {
  if (id === 'claude') throw new Error('暂不支持 Claude Code 官方账号登录，请使用 API 接入');
  const agent = resolveAgent(id);
  if (!['open', 'copy', 'private'].includes(mode)) throw new Error('未知登录方式');
  const login = await isolatedLogin(id, mode === 'open' && updateProfile === undefined ? seenAttempt : undefined);
  if (login) {
    let deliveryMessage: string | undefined;
    const result = await login.useLink(async url => {
      if (mode === 'private') {
        if (readSettings().openPrivateLogin) {
          try {
            const browser = await app.getApplicationInfoForProtocol(url);
            if (await openPrivateBrowser(browser.path, url)) {
              deliveryMessage = '已打开无痕窗口，请完成登录';
              return;
            }
          } catch { /* Preserve the same login link for manual use. */ }
          deliveryMessage = '未能自动打开无痕窗口，链接已复制，可手动粘贴';
        } else deliveryMessage = '链接已复制，可在本机无痕窗口中打开';
        clipboard.writeText(url);
        return;
      }
      if (mode === 'copy') {
        clipboard.writeText(url);
        return;
      }
      try { await shell.openExternal(url); }
      catch { throw new Error('无法打开默认浏览器，可使用旁边的无痕登录入口'); }
    }, seenAttempt, updateProfile);
    if (result.canceled) return result;
    if (result.completed) return { ok: true, message: updateProfile !== undefined ? '登录已完成，请核对账号后更新' : '登录已完成，可保存账号' };
    return { ok: true, message: deliveryMessage || (mode === 'copy' ? '链接已复制，可在本机无痕窗口中打开' : updateProfile !== undefined ? '已打开浏览器，请登录待更新账号' : '已打开浏览器，登录后即可保存账号') };
  }
  if (updateProfile !== undefined) throw new Error('此平台暂不支持通过重新登录更新凭据');
  if (mode !== 'open') throw new Error('此平台不支持无痕登录入口');
  await prepareLogin(agent);
  await openClients(['Antigravity']);
  return { ok: true, message: agent.management().canSaveCurrent ? '请在官方客户端完成登录，再返回保存账号' : '已打开 Antigravity，请在客户端中管理登录账号' };
});
