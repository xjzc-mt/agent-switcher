import { createHash } from 'node:crypto';
import type { QuotaWindow, StatusResult } from './agents/base';
import type { LiveRefreshInterval, SpareRefreshInterval } from './settings';

export const MIN_REFRESH_INTERVAL_MS = 30000;
export const MANUAL_RETRY_INTERVAL_MS = 2000;
export type RefreshInterval = LiveRefreshInterval | SpareRefreshInterval;

export function isAccessRestricted(status?: StatusResult): boolean {
  return Boolean(status?.accessRestricted) ||
    (status?.state === 'error' && /(?:访问受限|账号暂无可用订阅或工作区受限)/.test(status.extra || ''));
}

export function manualRefreshCooldownMs(status?: StatusResult): number {
  if ((status?.state === 'error' || status?.state === 'unverified') &&
      !isAccessRestricted(status) &&
      !/429|请求过(?:于)?频繁|限制了额度查询/.test(status.extra || '')) {
    return MANUAL_RETRY_INTERVAL_MS;
  }
  return MIN_REFRESH_INTERVAL_MS;
}

export function refreshPeriodMs(interval: RefreshInterval): number {
  if (interval === 'manual') return Infinity;
  const match = /^(\d{1,5})m$/.exec(interval);
  const minutes = match ? Math.max(1, Math.min(1440, Number(match[1]))) : 5;
  return minutes * 60000;
}

function quotaWindows(status?: StatusResult) {
  const windows = new Map<string, QuotaWindow>();
  function add(key: string, window?: QuotaWindow) {
    if (!window || !Number.isFinite(window.usedPercent)) return;
    const period = key + '/' + (window.windowMins ?? '');
    let slot = period;
    for (let i = 2; windows.has(slot); i++) slot = period + '/' + i;
    windows.set(slot, window);
  }
  const quota = status?.quota;
  add('primary', quota?.primaryWindow);
  add('secondary', quota?.secondaryWindow);
  for (const bucket of quota?.buckets || []) for (const window of bucket.windows) add('bucket/' + bucket.id, window);
  return windows;
}

export function spareQuotaActivity(previous: StatusResult | undefined, current: StatusResult) {
  if (previous?.state !== 'ok' || !previous.checkedAt) return;
  const before = quotaWindows(previous), after = quotaWindows(current);
  let unchanged = after.size > 0 && after.size === before.size;
  for (const [key, window] of after) {
    const old = before.get(key);
    const reset = (old?.resetsAt ?? 0) * 1000;
    if (old && !(Date.parse(previous.checkedAt) < reset && reset <= Date.now())) {
      if (window.usedPercent > old.usedPercent) return { activeRounds: 2, unchangedRounds: 0 };
      if (window.usedPercent === old.usedPercent) continue;
    }
    unchanged = false;
  }
  const activeRounds = Math.max(0, (previous.spareActivity?.activeRounds || 0) - 1);
  if (unchanged || activeRounds) return { activeRounds,
    unchangedRounds: unchanged ? Math.min(3, (previous.spareActivity?.unchangedRounds || 0) + 1) : 0 };
}

/** The timer, panel-open hint and query cache use the same identity and observation. */
export function quotaRefreshTimes(status: StatusResult | undefined, interval: RefreshInterval, identity: string, spare: boolean, now = Date.now()) {
  if (interval === 'manual' || (spare && status?.relay) || status?.available === false || isAccessRestricted(status) || ['expired', 'unsupported', 'signed-out'].includes(status?.state || '')) {
    return { refreshAt: Infinity, hotRefreshAt: Infinity };
  }
  const checked = Date.parse(status?.checkedAt || '');
  if (!status || !Number.isFinite(checked)) return { refreshAt: now, hotRefreshAt: now };
  const period = refreshPeriodMs(interval);
  const fraction = createHash('sha256').update(JSON.stringify([identity, checked])).digest().readUInt32BE(0) / 0xffffffff;
  const windows = [...quotaWindows(status).values()];
  const floor = checked + (period <= 60000 ? 52000 : MIN_REFRESH_INTERVAL_MS);
  const exhausted = (status.state === 'ok' || status.state === 'error')
    ? windows.filter(w => w.usedPercent >= 100 && (w.resetsAt || 0) > 0) : [];
  const futureReset = Math.min(...exhausted.filter(w => w.resetsAt! * 1000 > checked).map(w => w.resetsAt! * 1000));
  const wake = spare && Number.isFinite(futureReset) ? Math.max(floor, futureReset + 8000 + Math.round(17000 * fraction)) : 0;
  const latestExhaustedReset = Math.max(0, ...exhausted.map(w => w.resetsAt! * 1000));
  const afterReset = latestExhaustedReset ? latestExhaustedReset + 8000 + Math.round(17000 * fraction) : 0;
  if (status.state === 'error' || wake) {
    const backoff = [120000, 300000, 900000];
    const retryWait = status.state === 'error' ? Math.max(period, backoff[Math.min(Math.max((status.refreshFailures || 1) - 1, 0), 2)]) : 0;
    const retry = retryWait ? checked + Math.round(retryWait * (1 + 0.15 * fraction)) : 0;
    const refreshAt = Math.max(retry, wake);
    return { refreshAt, hotRefreshAt: now < wake ? Infinity : refreshAt };
  }
  const activity = spare && status.state === 'ok' ? status.spareActivity : undefined;
  let base = period, ceiling = Infinity;
  if (activity && !activity.activeRounds && activity.unchangedRounds >= 3) {
    ceiling = Math.max(period, 1800000);
    base = Math.min(ceiling, period * 2);
  }
  let refreshAt = checked + Math.min(ceiling, Math.round(base * (0.88 + 0.27 * fraction)));
  if (afterReset > checked) refreshAt = Math.min(refreshAt, afterReset);
  refreshAt = Math.max(floor, refreshAt);
  return { refreshAt, hotRefreshAt: refreshAt };
}
