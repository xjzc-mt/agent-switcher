/* Shared quota decisions; cross-tier Pro amounts use an estimated tier weight. */
(function (root) {
  const windows = (status, agent = 'codex') => (agent === 'agy' && status?.quota?.buckets
    ? (status?.quota?.buckets || []).flatMap(bucket => bucket.windows) : [status?.quota?.primaryWindow, status?.quota?.secondaryWindow])
    .filter(w => w && Number.isFinite(w.usedPercent));
  const remaining = w => Math.max(0, Math.min(100, 100 - w.usedPercent));
  function resetText(timestamp, countdown = false) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '—';
    if (!countdown) return new Date(timestamp * 1000).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    const diff = timestamp * 1000 - Date.now();
    if (diff <= 0) return '待刷新';
    const totalMins = Math.ceil(diff / 60000);
    if (totalMins < 60) return `${totalMins}分`;
    const days = Math.floor(totalMins / 1440);
    const remMins = totalMins % 1440;
    const hours = Math.floor(remMins / 60);
    if (days >= 1) {
      return hours > 0 ? `${days}天${hours}时` : `${days}天`;
    }
    const mins = remMins % 60;
    return mins > 0 ? `${hours}时${String(mins).padStart(2,'0')}分` : `${hours}时`;
  }
  function modelBucket(status, model) {
    const name = model === 'gemini' ? /^gemini(?: models)?$/i : /^claude\s*(?:and|\/)\s*gpt(?: models)?$/i;
    return status?.quota?.buckets?.find(bucket => name.test(bucket.id) || name.test(bucket.label));
  }
  const plan = status => String(status?.plan || status?.quota?.plan || '未识别套餐').trim().toLowerCase();
  function planInfo(status, agent = 'codex') {
    if ((agent === 'codex' || agent === 'claude') && (status?.relay || status?.authMode === 'ags_relay')) return { key:'__relay__', label:'API', tier:'' };
    const raw = plan(status);
    // Double-underscore keys are reserved for groups that do not represent a plan.
    const key = raw.startsWith('__') ? '_' + raw : raw;
    const normalized = raw.replace(/[\s·_$-]/g, '');
    if (agent === 'agy') {
      const ultra = /^google ai ultra (5×|20×)$/.exec(raw);
      if (ultra) return { key:raw, label:`Ultra ${ultra[1]}`, tier:'' };
      const labels = { pro:'Pro', ultra:'Ultra', plus:'Plus', free:'Free', 'antigravity starter quota':'Starter', team:'Team', enterprise:'Enterprise' };
      const display = raw.replace(/^google ai (pro|ultra|plus)$/, '$1');
      return { key, label:labels[display] || (['unknown','未识别套餐'].includes(raw) ? '已保存账号' : (status?.plan || status?.quota?.plan || raw)), tier:'' };
    }
    // Official plan IDs distinguish Pro 100 (prolite), 200 (pro), and 500 (promax).
    // Keep explicit numeric labels compatible with imported snapshots.
    const proTiers = { prolite:'100', pro:'200', promax:'500' };
    if (Object.hasOwn(proTiers, normalized) || /^pro\d+$/.test(normalized)) {
      return { key:'pro', label:'Pro', tier: proTiers[normalized] || normalized.slice(3) };
    }
    const labels = { plus:'Plus', go:'Go', free:'Free', team:'Team', business:'Business', enterprise:'Enterprise', edu:'Edu', '未识别套餐':'套餐未知', unknown:'套餐未知' };
    return { key, label:labels[raw] || raw, tier:'' };
  }
  function defaultPlanRank(info, agent) {
    if (info.key === '__invalid__') return 10;
    if (['unknown', '未识别套餐'].includes(info.key)) return 8;
    const groups = agent === 'agy'
      ? [['google ai ultra 20×'], ['google ai ultra 5×'], ['google ai ultra', 'ultra'], ['google ai pro', 'pro'],
        ['google ai plus', 'plus'], ['antigravity starter quota', 'free']]
      : [['pro'], ['plus'], ['go'], ['__relay__'], ['free']];
    const index = groups.findIndex(keys => keys.includes(info.key));
    return index < 0 ? 7 : index;
  }
  function columns(status) {
    const ws = windows(status).sort((a, b) => (a.windowMins || 0) - (b.windowMins || 0));
    // A weekly-only/monthly-only account belongs in the long-window column.
    if (ws.length === 1 && ws[0].windowMins >= 1440) return [undefined, ws[0]];
    return [ws[0], ws[1]];
  }
  function quotaSlots(status, agent = 'codex') {
    if (agent === 'agy') return [...(modelBucket(status, 'gemini')?.windows || [])].sort((a,b) => (a.windowMins || Infinity) - (b.windowMins || Infinity));
    const ws = windows(status, agent).sort((a, b) => (a.windowMins || Infinity) - (b.windowMins || Infinity));
    if (agent !== 'codex' || planInfo(status, agent).key !== 'plus' || !ws.length) return ws;
    return columns(status).map((w, i) => w || { windowMins: i ? 10080 : 300 });
  }
  const queryInvalidated = status => !!status?.authExpired || status?.state !== 'ok' || !Number.isFinite(Date.parse(status?.fetchedAt));
  const resetPassed = (w, now) => Number.isFinite(w?.resetsAt) && w.resetsAt * 1000 <= now;
  function invalidated(status, now = Date.now(), agent = 'codex', samples = windows(status, agent)) {
    return queryInvalidated(status) || samples.some(w => resetPassed(w, now));
  }
  function quotaWindowView(w, previouslyInvalidated = false, now = Date.now()) {
    const invalidated = previouslyInvalidated || resetPassed(w, now);
    if (!Number.isFinite(w?.usedPercent)) return { remaining: undefined, text: '—', invalidated, tone: undefined };
    const value = remaining(w), percent = Math.round(value);
    const text = value > 0 && percent === 0 ? '<1%' : percent + '%';
    const tone = invalidated ? 'cached' : value === 0 ? 'zero' : percent <= 30 ? 'low' : percent >= 80 ? 'ample' : 'normal';
    return { remaining: value, text, invalidated, tone };
  }
  function stale(status, now = Date.now(), agent = 'codex', interval = '5m') {
    const match = typeof interval === 'string' && /^(\d{1,5})m$/.exec(interval);
    const parsed = match ? Math.min(1440, Number(match[1])) : 0;
    const minutes = interval === 'manual' ? 30 : parsed >= 1 ? (parsed <= 5 ? 5 : parsed + 1) : 5;
    return invalidated(status, now, agent) || now - Date.parse(status?.fetchedAt) > minutes * 60000;
  }
  function resetExpiryDays(summary, now = Date.now()) {
    // Compare local calendar dates, not elapsed hours (also stable across DST).
    const day = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
    const today = day(new Date(now));
    const days = (summary?.credits || [])
      .filter(c => c.status === 'available' && Number.isFinite(c.expiresAt) && c.expiresAt > 0)
      .map(c => day(new Date(c.expiresAt * 1000)) - today)
      .filter(n => Number.isFinite(n) && n >= 0);
    return days.length ? Math.min(...days) : null;
  }
  function needsCredentialUpdate(status) {
    return !!status?.authExpired || status?.state === 'expired' ||
      (status?.state === 'error' && ['authentication-rejected','account-unavailable','quota-recovery-required'].includes(status.authFailure));
  }
  function isAccessRestricted(status) {
    return !!status?.accessRestricted ||
      (status?.state === 'error' && /(?:访问受限|账号暂无可用订阅或工作区受限)/.test(status.extra || ''));
  }
  function unverifiedLabel(status) {
    if (status?.state !== 'unverified') return '';
    if (status.unverifiedReason === 'client-renewal') return '待客户端续期';
    if (status.unverifiedReason === 'sources-unknown') return '来源待确认';
    if (status.unverifiedReason === 'pending-apply') return '待应用新凭据';
    return '';
  }
  function errorLabel(status, agent = 'codex') {
    if (status?.state !== 'error') return '';
    const extra = typeof status.extra === 'string' ? status.extra : '';
    if (/访问受限/.test(extra)) return '访问受限';
    if (/订阅|工作区受限/.test(extra)) return '订阅受限';
    if (status?.accessRestricted) return agent === 'agy' ? '访问受限' : '订阅受限';
    if (/^额度查询未完成/.test(extra)) return '查询失败';
    if (/429|请求过(?:于)?频繁|限制了额度查询/.test(extra)) return '接口限流';
    if (/网络|代理|连接|超时/.test(extra)) return '网络异常';
    if (/暂不可用|服务暂忙/.test(extra)) return '服务暂忙';
    if (/身份.*(?:冲突|不一致|不符)/.test(extra)) return '身份冲突';
    return '查询失败';
  }
  function quotaConfirmed(status, now = Date.now(), agent = 'codex', slots = quotaSlots(status, agent)) {
    return status?.available !== false && !invalidated(status, now, agent, slots) &&
      slots.length > 0 && slots.every(w => Number.isFinite(w.usedPercent));
  }
  function compare(a, b, now = Date.now(), agent = 'codex') {
    const byName = () => a.name.localeCompare(b.name, 'zh-CN');
    const ap = planInfo(a.status, agent), bp = planInfo(b.status, agent);
    const byPlan = ap.key.localeCompare(bp.key, 'zh-CN');
    if (byPlan) return byPlan;
    if (ap.key === '__relay__') return byName();
    const left = quotaSlots(a.status, agent), right = quotaSlots(b.status, agent);
    const aConfirmed = quotaConfirmed(a.status, now, agent, left), bConfirmed = quotaConfirmed(b.status, now, agent, right);
    if (aConfirmed !== bConfirmed) return aConfirmed ? -1 : 1;
    if (!aConfirmed) return byName();
    const headroom = slots => Math.min(...slots.map(remaining));
    if (agent === 'agy' || (agent === 'codex' && ap.key === 'plus')) {
      const amounts = slots => {
        const short = remaining(slots[0]);
        const long = slots.length > 1 ? headroom(slots.slice(1)) : short;
        return [long > 0 ? short : 0, long];
      };
      const [acurrent, aweekly] = amounts(left), [bcurrent, bweekly] = amounts(right);
      return bcurrent - acurrent || bweekly - aweekly || byName();
    }
    if (agent === 'codex' && ap.key === 'pro') {
      // Prices identify tiers, not a server-provided absolute quota. Preserve any
      // additional limiting window if one is actually returned for this account.
      return headroom(right) * Number(bp.tier) - headroom(left) * Number(ap.tier) || byName();
    }
    return headroom(right) - headroom(left) || byName();
  }
  const PAID_CODEX_PLANS = new Set(['plus', 'pro', 'go', 'team', 'business', 'enterprise', 'edu']);
  function isFreePlan(status, agent = 'codex') {
    const key = planInfo(status, agent).key;
    return key === 'free' || (agent === 'agy' && key === 'antigravity starter quota');
  }
  function isPaidCodexPlan(status) {
    return Boolean(status?.plan || status?.quota?.plan) && PAID_CODEX_PLANS.has(planInfo(status, 'codex').key);
  }
  function confirmedPaidAt(status) {
    if (!status) return undefined;
    const saved = typeof status.paidAt === 'string' && Number.isFinite(Date.parse(status.paidAt)) ? status.paidAt : undefined;
    const fetched = isPaidCodexPlan(status) && typeof status.fetchedAt === 'string' &&
      Number.isFinite(Date.parse(status.fetchedAt)) ? status.fetchedAt : undefined;
    if (saved && fetched) return Date.parse(fetched) > Date.parse(saved) ? fetched : saved;
    return fetched || saved;
  }
  function latestPaidAt(a, b) {
    const left = confirmedPaidAt(a), right = confirmedPaidAt(b);
    if (left && right) return Date.parse(right) > Date.parse(left) ? right : left;
    return right || left;
  }
  function addMonthsDate(y, m, d, months = 1) {
    const total = y * 12 + (m - 1) + months;
    const ty = Math.floor(total / 12), tm = (total % 12) + 1;
    const maxDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
    return `${String(ty).padStart(4, '0')}-${String(tm).padStart(2, '0')}-${String(Math.min(d, maxDay)).padStart(2, '0')}`;
  }
  function localCalendarDate(ms) {
    const d = new Date(ms);
    return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function validCalendarDate(day) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const utc = new Date(day + 'T00:00:00Z');
    return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0,10) === day;
  }
  function savedAtTime(value) {
    const day = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/i.exec(value)?.[1];
    if (!validCalendarDate(day)) return NaN;
    // Old backups may store a calendar date without a time or offset.
    return Date.parse(value === day ? day + 'T12:00:00' : value);
  }
  function subscriptionInfo(meta, officialBilling, now = Date.now()) {
    if (officialBilling && typeof officialBilling === 'object') {
      const st = officialBilling.status;
      const confirmed = st && st.state !== 'unverified' && !st.planUnconfirmed && (st.plan || st.quota?.plan);
      const planSource = confirmed ? st : (officialBilling.plan ? { plan: officialBilling.plan } : st);
      if (isFreePlan(planSource, officialBilling.agent || 'codex')) return { mode: 'free', free: true };
    }
    const sub = meta?.subscription;
    const savedMs = savedAtTime(meta?.savedAt);
    const base = new Date(Number.isFinite(savedMs) ? savedMs : now);
    const defaultFromSaved = addMonthsDate(base.getFullYear(), base.getMonth() + 1, base.getDate(), 1);
    const manualDate = sub?.mode === 'date' && validCalendarDate(sub.expiresAt) ? sub.expiresAt : undefined;
    const rawOfficial = typeof officialBilling === 'object' && officialBilling ? officialBilling.expiresAt : officialBilling;
    let official = validCalendarDate(rawOfficial) ? rawOfficial : undefined;
    if (!manualDate && official && officialBilling?.monthly) {
      const paidAt = confirmedPaidAt(officialBilling.status);
      if (paidAt) {
        const fetchedDay = localCalendarDate(Date.parse(paidAt));
        if (official < fetchedDay) {
          const [uy, um, ud] = official.split('-').map(Number), [fy, fm] = fetchedDay.split('-').map(Number);
          const anchor = Number.isInteger(officialBilling.anchorDay) && officialBilling.anchorDay >= ud && officialBilling.anchorDay <= 31
            ? officialBilling.anchorDay : ud;
          const k = Math.max(1, (fy - uy) * 12 + (fm - um));
          const next = addMonthsDate(uy, um, anchor, k);
          official = next < fetchedDay ? addMonthsDate(uy, um, anchor, k + 1) : next;
        }
      }
    }
    const defaultExpiresAt = manualDate || official || defaultFromSaved;
    if (sub?.mode === 'perpetual') {
      return { mode: 'perpetual', perpetual: true, detailDate: '长期', defaultExpiresAt, hasManual: true };
    }
    const effDate = manualDate || official;
    if (!effDate) {
      return { mode: 'unset', unset: true, detailDate: '未设置', defaultExpiresAt, hasManual: false };
    }
    const [y, m, d] = effDate.split('-').map(Number);
    const today = new Date(now);
    const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
    const tag = days < 0 ? { text: '已到期', level: 'expired' }
      : days === 0 ? { text: '今日到期', level: 'urgent' }
      : days === 1 ? { text: '明日到期', level: 'urgent' }
      : days <= 7 ? { text: `剩 ${days} 天`, level: 'soon' }
      : { text: `剩 ${days} 天`, level: 'normal' };
    return { mode: manualDate ? 'date' : 'auto', days, detailDate: effDate, detailTag: tag, cardBadge: days <= 7 ? tag : undefined,
      defaultExpiresAt, hasManual: !!manualDate };
  }
  const policy = { windows, resetText, modelBucket, plan, planInfo, defaultPlanRank, isFreePlan, isPaidCodexPlan, confirmedPaidAt, latestPaidAt, columns, quotaSlots, queryInvalidated, quotaWindowView, invalidated, stale, resetExpiryDays, validCalendarDate, savedAtTime, subscriptionInfo, needsCredentialUpdate, isAccessRestricted, unverifiedLabel, errorLabel, quotaConfirmed, compare };
  if (typeof module !== 'undefined' && module.exports) module.exports = policy;
  else root.AccountPolicy = policy;
})(typeof globalThis === 'undefined' ? this : globalThis);
