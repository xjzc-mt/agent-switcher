import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { WindowCommand, TraySnapshot } from './tray-menu';
contextBridge.exposeInMainWorld('api', {
  windowChrome: process.platform === 'win32' ? 'win32-overlay' : 'default',
  getQuotaPaused: () => ipcRenderer.invoke('get-quota-paused'),
  onQuotaPower: (callback: (paused: boolean) => void) => { ipcRenderer.on('quota-power', (_event, paused) => callback(paused)); },
  onQuotaOpen: (callback: (platform?: string) => void) => { ipcRenderer.on('quota-open', (_event, platform) => callback(platform)); },
  onMainVisibility: (callback: (visible: boolean) => void) => { ipcRenderer.on('main-visibility', (_event, visible) => callback(visible)); },
  onRelayUsageUpdated: (callback: () => void) => { ipcRenderer.on('relay-usage-updated', () => callback()); },
  ...(process.platform === 'darwin' && {
    updateTray: (snapshot: TraySnapshot) => ipcRenderer.invoke('tray-state', snapshot),
    trayReady: () => ipcRenderer.invoke('tray-ready'),
    replyTraySwitch: (request: string, result: unknown) => ipcRenderer.invoke('tray-switch-result', request, result),
    onTrayCommand: (callback: (command: WindowCommand) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: WindowCommand) => callback(command);
      ipcRenderer.on('tray-command', listener);
      return () => ipcRenderer.removeListener('tray-command', listener);
    },
  }),
  getAppUpdateState: () => ipcRenderer.invoke('get-app-update-state'),
  checkAppUpdates: () => ipcRenderer.invoke('check-app-updates'),
  downloadAppUpdate: () => ipcRenderer.invoke('download-app-update'),
  cancelAppUpdate: () => ipcRenderer.invoke('cancel-app-update'),
  installAppUpdate: () => ipcRenderer.invoke('install-app-update'),
  setAutoUpdateCheck: (enabled: boolean) => ipcRenderer.invoke('set-auto-update-check', enabled),
  setAutoUpdateDownload: (enabled: boolean) => ipcRenderer.invoke('set-auto-update-download', enabled),
  openProjectPage: () => ipcRenderer.invoke('open-project-page'),
  exportDiagnostics: () => ipcRenderer.invoke('export-diagnostics'),
  onAppUpdateState: (callback: (state: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: unknown) => callback(state);
    ipcRenderer.on('app-update-state', listener);
    return () => ipcRenderer.removeListener('app-update-state', listener);
  },
  onAppQuitState: (callback: (state: { waiting?: boolean }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: { waiting?: boolean }) => callback(state);
    ipcRenderer.on('app-quit-state', listener);
    return () => ipcRenderer.removeListener('app-quit-state', listener);
  },
  getStatus: (retry?: boolean) => ipcRenderer.invoke('get-status', retry),
  copyAntigravityCli: (mode: 'command' | 'prompt') => ipcRenderer.invoke('copy-antigravity-cli', mode),
  recheckAntigravityCli: () => ipcRenderer.invoke('recheck-antigravity-cli'),
  setSidebarLayout: (collapsed: boolean, width: number) => ipcRenderer.invoke('set-sidebar-layout', collapsed, width),
  saveCurrentRelay: (revision: string, agent?: string) => ipcRenderer.invoke('save-current-relay', revision, agent),
  addRelay: (input: unknown) => ipcRenderer.invoke('add-relay', input),
  editRelay: (profile: string, input: unknown, agent?: string) => ipcRenderer.invoke('edit-relay', profile, input, agent),
  probeRelay: (input: unknown) => ipcRenderer.invoke('probe-relay', input),
  refreshAccount: (id: string, name?: string, force = false, source?: string) => ipcRenderer.invoke('refresh-account', id, name, force, source),
  loginStatus: (id: string) => ipcRenderer.invoke('login-status', id),
  saveProfile: (id: string, name: string, attempt?: number) => ipcRenderer.invoke('save-profile', id, name, attempt),
  updateFromLogin: (id: string, name: string, attempt: number) => ipcRenderer.invoke('update-from-login', id, name, attempt),
  useProfile: (id: string, name: string, source?: string, decision?: { token: string; saveUnmanaged?: boolean }) =>
    ipcRenderer.invoke('use-profile', id, name, source, decision),
  previewDeleteProfile: (id: string, name: string) => ipcRenderer.invoke('preview-delete-profile', id, name),
  deleteProfile: (id: string, name: string, options: { previewId: string; logout: boolean }) => ipcRenderer.invoke('delete-profile', id, name, options),
  renameProfile: (id: string, oldName: string, newName: string) => ipcRenderer.invoke('rename-profile', id, oldName, newName),
  setProfileSubscription: (id: string, name: string, subscription: unknown) => ipcRenderer.invoke('set-profile-subscription', id, name, subscription),
  exportProfiles: (items: Array<{ agent: string; profile: string }>, options: string | { mode?: 'encrypted' | 'plain' | 'rt'; password?: string }) => ipcRenderer.invoke('export-profiles', items, options),
  previewImport: (kind: string, agent?: string, profile?: string) => ipcRenderer.invoke('preview-import', kind, agent, undefined, profile),
  previewDroppedImport: (file: File, agent: string, profile?: string) =>
    ipcRenderer.invoke('preview-import', 'auto', agent, webUtils.getPathForFile(file), profile),
  importRefreshTokens: (text: string, id: string, profile?: string) => ipcRenderer.invoke('import-refresh-tokens', text, id, profile),
  unlockImport: (id: string, password: string) => ipcRenderer.invoke('unlock-import', id, password),
  previewCredentials: (text: string, id: string) => ipcRenderer.invoke('preview-credentials', text, id),
  commitImport: (id: string, keys: string[], names?: Record<string, string>) => ipcRenderer.invoke('commit-import', id, keys, names),
  previewCredentialUpdate: (id: string, name: string, text?: string) => ipcRenderer.invoke('preview-credential-update', id, name, text),
  commitCredentialUpdate: (id: string) => ipcRenderer.invoke('commit-credential-update', id),
  cancelImport: () => ipcRenderer.invoke('cancel-import'),
  cancelLogin: (id?: string) => ipcRenderer.invoke('cancel-login', id),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings: unknown) => ipcRenderer.invoke('save-settings', settings),
  copyCleanupPrompt: () => ipcRenderer.invoke('copy-cleanup-prompt'),
  launchLogin: (id: string, mode: 'open' | 'copy' | 'private' = 'open', seenAttempt?: number, updateProfile?: string) => ipcRenderer.invoke('launch-login', id, mode, seenAttempt, updateProfile),
  restartClient: (id: string) => ipcRenderer.invoke('restart-client', id),
});
