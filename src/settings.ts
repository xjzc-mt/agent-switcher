import path from 'path';
import { STORE_DIR, withStoreLock } from './store';
import { atomicWrite, readJsonFile } from './utils';
export type MinuteRefreshInterval = `${number}m`;
export type LiveRefreshInterval = MinuteRefreshInterval | 'manual';
export type SpareRefreshInterval = MinuteRefreshInterval | 'manual';
export interface Settings {
  showResetTimes: boolean;
  openPrivateLogin: boolean;
  passwordlessExport: boolean;
  liveRefreshInterval: LiveRefreshInterval;
  spareRefreshInterval: SpareRefreshInterval;
}
type StoredSettings = Partial<Settings> & { autoRefreshInterval?: unknown };
function parseRefreshInterval(value: unknown): MinuteRefreshInterval | 'manual' | undefined {
  if (value === 'manual') return 'manual';
  if (typeof value !== 'string') return;
  const match = /^(\d{1,5})m$/.exec(value.trim());
  if (!match) return;
  const minutes = Number(match[1]);
  if (!Number.isFinite(minutes) || minutes < 1) return;
  return `${Math.min(1440, minutes)}m`;
}
function liveInterval(value: unknown, legacy?: unknown): LiveRefreshInterval {
  const parsed = parseRefreshInterval(value);
  if (parsed) return parsed;
  if (legacy === '5m') return '1m';
  if (legacy === '15m') return '3m';
  if (legacy === '30m') return '5m';
  return 'manual';
}
function spareInterval(value: unknown, legacy?: unknown): SpareRefreshInterval {
  const parsed = parseRefreshInterval(value);
  if (parsed) return parsed;
  return legacy === '5m' || legacy === '15m' || legacy === '30m' ? legacy : 'manual';
}
const file = path.join(STORE_DIR, 'settings.json');
export function readSettings(): Settings {
  const stored = readJsonFile<StoredSettings>(file);
  // Ignore retired ranking/coupled rules and migrate old settings without losing display preferences.
  return {
    liveRefreshInterval: liveInterval(stored?.liveRefreshInterval, stored?.autoRefreshInterval),
    spareRefreshInterval: spareInterval(stored?.spareRefreshInterval, stored?.autoRefreshInterval),
    showResetTimes: typeof stored?.showResetTimes === 'boolean' ? stored.showResetTimes : true,
    openPrivateLogin: typeof stored?.openPrivateLogin === 'boolean' ? stored.openPrivateLogin : true,
    passwordlessExport: typeof stored?.passwordlessExport === 'boolean' ? stored.passwordlessExport : false,
  };
}
// Keep the account list and explicit refresh available when preferences cannot be read.
export function readRefreshIntervals(): { live: LiveRefreshInterval; spare: SpareRefreshInterval } {
  try {
    const current = readSettings();
    return { live: current.liveRefreshInterval, spare: current.spareRefreshInterval };
  } catch { return { live: 'manual', spare: 'manual' }; }
}
export async function saveSettings(settings: Settings): Promise<Settings> {
  if (typeof settings?.showResetTimes !== 'boolean') throw new Error('无效的显示设置');
  if (settings.openPrivateLogin !== undefined && typeof settings.openPrivateLogin !== 'boolean') throw new Error('无效的登录设置');
  if (settings.passwordlessExport !== undefined && typeof settings.passwordlessExport !== 'boolean') throw new Error('无效的导出设置');
  return withStoreLock(async () => {
    const previous = readSettings();
    const clean: Settings = {
      showResetTimes: settings.showResetTimes,
      openPrivateLogin: settings.openPrivateLogin ?? previous.openPrivateLogin,
      passwordlessExport: settings.passwordlessExport ?? previous.passwordlessExport,
      liveRefreshInterval: settings.liveRefreshInterval === undefined ? previous.liveRefreshInterval : liveInterval(settings.liveRefreshInterval),
      spareRefreshInterval: settings.spareRefreshInterval === undefined ? previous.spareRefreshInterval : spareInterval(settings.spareRefreshInterval),
    };
    atomicWrite(file, JSON.stringify(clean, null, 2)); return clean;
  });
}
