const DEFAULT_AGENTS = [
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'Antigravity' },
  { id: 'claude', label: 'Claude' },
];
const CLAUDE_LOGIN_DISABLED_TIP = '暂不支持 Claude Code 官方账号登录，请使用 API 接入';
const supportsRelay = id => id === 'codex' || id === 'claude';

let currentTab = 'codex';
let lastAgentTab = 'codex';
let agentsData = [];
// Start local-only until the user's saved refresh preference is available.
let settings = { showResetTimes: true, openPrivateLogin: true, passwordlessExport: false, liveRefreshInterval: 'manual', spareRefreshInterval: 'manual' };
let appUpdateState = { currentVersion: '', status: 'idle', autoCheck: true, autoDownload: true };
let appUpdateRevision = 0, appUpdateFeedback = '', appUpdateFeedbackError = false;
const appUpdatePending = new Set();
let accountLayout = readLayout('accountLayout', 'cards') === 'rows' ? 'rows' : 'cards';
let inputModality = 'pointer';
const exportSelection = new Set();
let selecting = false, filter = '';
let refreshPopoverOpen = false, refreshPopoverRehydrated = false, refreshDraft = null;
let lastLiveMinutes = Math.max(1, Math.min(1440, Number.parseInt(readLayout('refreshMinutes.live', '30'), 10) || 30));
let lastSpareMinutes = Math.max(1, Math.min(1440, Number.parseInt(readLayout('refreshMinutes.spare', '30'), 10) || 30));
let groupDragState = null, groupSettleFinish = null, groupCleanupTimer = null, suppressGroupClick = false;
let marqueeState = null, suppressMarqueeClick = false, deferredWorkbenchRender = false;
let loading, retryStatusLoading = null;
const refreshBatches = new Map();
let switchingAccount = false, switchSettleUntil = 0;
const refreshFailedAt = new Map();
let activeDialog = newAccountDialog(0);
function newAccountDialog(generation) {
  return { generation, tab:'local', loginMode:'open', login:{} };
}
let quotaRefreshTimer;
let quotaPaused, quotaInitialized = false, initialOpenPlatform;
let statusRetryAt = 0, statusLoadError = '', statusRetryTimer, initialStatusRetried = false;
const $ = id => document.getElementById(id);
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const stateLabels = { ok: '查询成功', error: '查询失败', expired: '凭据失效', unsupported: '暂不支持', unverified: '尚未查询', 'signed-out': '未检测到凭据' };
const time = date => date ? new Date(date).toLocaleString('zh-CN', { hour12: false }) : '尚未查询';
function windows(status) {
  return AccountPolicy.windows(status, currentTab).sort((a,b) => (a.windowMins || Infinity) - (b.windowMins || Infinity));
}
function quotaWindowLabel(w) {
  const minutes = w.windowMins;
  if (!minutes) return '周期未知';
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
function creditInfo(status, current = false) {
  const credits = status?.quota?.credits;
  if (!credits) return null;
  const raw = credits.balance == null ? '' : String(credits.balance).replace(/,/g,'').trim();
  const amount = raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
  const balance = credits.unlimited ? '∞' : amount !== null ? (Math.abs(amount)>0 && Math.abs(amount)<.01 ? new Intl.NumberFormat('en-US',{maximumSignificantDigits:2}).format(amount) : amount.toLocaleString('en-US',{maximumFractionDigits:2})) : credits.hasCredits === false ? '0' : '—';
  const available = credits.unlimited === true || (amount !== null ? amount !== 0 : credits.hasCredits === true);
  const recent = status.state === 'ok' && status.creditActivity && Date.now() - Date.parse(status.creditActivity.lastDecreaseAt) < 300000;
  const tooltipBalance = amount === null ? credits.hasCredits === false ? '0.00' : '余额未取得' : amount > 0 && amount < .01 ? '<0.01' : amount < 0 && amount > -.01 ? '>-0.01' : amount.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  const title = `Credits ${credits.unlimited ? '不限额' : tooltipBalance}${stale(status, currentTab, current) ? '（缓存）' : ''}`;
  // Subscription-window resets do not invalidate a separately reported balance.
  const unconfirmed = AccountPolicy.invalidated({ ...status, quota: undefined });
  return { balance, title, available, negative:amount !== null && amount<0, recent, unconfirmed, unknown:amount===null && !credits.unlimited && credits.hasCredits!==false };
}
function creditBadge(status, current = false) {
  if (credentialsExpired(status)) return '';
  const c=creditInfo(status, current); if(!c || (!c.available && !c.unknown && !(current&&c.recent)))return '';
  return `<span class="credit-badge ${current?'current-credit-badge':''} ${c.negative?'negative':''} ${c.recent?'credit-spending':''} ${c.unconfirmed?'cached':''}" aria-label="${escapeHTML(c.title)}${c.recent?'；最近检测到余额下降':''}"><small>Credits</small><b data-tooltip-overflow data-tooltip="${escapeHTML(c.title)}">${escapeHTML(c.balance)}</b></span>`;
}
function creditCorner(status) {
  const c=creditInfo(status);if(!c?.available)return '';
  return `<span class="credit-corner ${c.negative?'negative':''} ${c.unconfirmed?'cached':''}" tabindex="0" role="img" data-tooltip-instant data-tooltip="${escapeHTML(c.title)}" aria-label="${escapeHTML(c.title)}"></span>`;
}
function resetTicket(agent,p,status) {
  if (credentialsExpired(status)) return '';
  const summary=status?.quota?.resetCredits,n=summary?.availableCount;if(!Number.isSafeInteger(n)||n<=0)return '';
  const days=AccountPolicy.resetExpiryDays(summary),expiring=days!==null&&days<=1;
  const expiry=days===null?'':days===0?' · 最近一张今天到期':days===1?' · 最近一张明天到期':` · 最近一张 ${days} 天后到期`;
  const tip=`重置卡 ${n} 张${stale(status, agent.id, !!(p?.isActive || p?.unsaved))?' · 缓存':''}${expiry}`;
  return `<button class="reset-ticket ${expiring?'expiring':''}" data-action="openResetCards" data-agent="${agent.id}" ${p?.name?`data-profile="${escapeHTML(p.name)}"`:''} data-tooltip-instant data-tooltip="${escapeHTML(tip)}" aria-label="${escapeHTML(tip)}">${icon('ticket')}<span>${n>99?'99+':n}</span></button>`;
}
function accountRefreshInterval(id, profile) {
  const agent = agentsData.find(a => a.id === id);
  const isLive = !profile || !!agent?.profiles.find(p => p.name === profile)?.isActive;
  return isLive ? settings.liveRefreshInterval : settings.spareRefreshInterval;
}
function stale(status, agent = currentTab, current = false) {
  return AccountPolicy.stale(status, Date.now(), agent, current ? settings.liveRefreshInterval : settings.spareRefreshInterval);
}
function credentialsExpired(status) { return !!status?.authExpired || status?.state === 'expired'; }
function planLabel(status, className='', agentId=currentTab, showOverflow=false) {
  const info=AccountPolicy.planInfo(status,agentId);
  const label = escapeHTML(info.tier ? `${info.label}·${info.tier}` : info.label);
  const tooltip = showOverflow ? ` data-tooltip-overflow data-tooltip="${label}"` : '';
  return `<span class="${className}"${tooltip}${info.tier?` data-plan-tier="${escapeHTML(info.tier)}"`:''}>${escapeHTML(info.label)}${info.tier?`<span aria-hidden="true">·</span>${escapeHTML(info.tier)}`:''}</span>`;
}
function canUpdateCredentials(_profile, status) {
  return AccountPolicy.needsCredentialUpdate(status);
}
function queryWarning(status, agentId = currentTab) {
  if(status?.state!=='error'||!windows(status).length)return '';
  const label = AccountPolicy.errorLabel(status, agentId) || '查询失败';
  const tip = status.extra ? `${status.extra}（暂显示上次额度；可右键刷新）` : '查询失败，暂显示上次额度；可右键刷新';
  return `<span class="account-query-warning" role="img" aria-label="${escapeHTML(label)}，显示上次额度" data-tooltip-instant data-tooltip="${escapeHTML(tip)}">${icon('warning')}</span>`;
}
function resetLabel(w) {
  const hasReset=Number.isFinite(w.resetsAt)&&w.resetsAt>0;
  return `<span class="quota-reset" data-tooltip="${escapeHTML(hasReset?`${quotaWindowLabel(w)} 重置：${time(w.resetsAt*1000)}`:'服务端未提供重置时间')}"><span class="reset-symbol" aria-hidden="true">↻</span>${hasReset?`<span class="${settings.showResetTimes?'reset-countdown':'reset-date'}">${escapeHTML(AccountPolicy.resetText(w.resetsAt, settings.showResetTimes))}</span>`:'<span>—</span>'}</span>`;
}
function quotaCell(w, status, model = '', current = false) {
  const label = `${model ? model+' · ' : ''}${quotaWindowLabel(w)}`;
  const tip = model ? ` data-tooltip="${escapeHTML(`${label} 剩余额度；${Number.isFinite(w.resetsAt)?'重置：'+time(w.resetsAt*1000):'重置时间未提供'}`)}"` : '';
  const view = AccountPolicy.quotaWindowView(w, AccountPolicy.queryInvalidated(status));
  if (view.remaining === undefined) return `<div class="quota-cell" aria-label="${escapeHTML(label)} 未提供"${tip}><div class="quota-cell-line"><span class="quota-label">${escapeHTML(quotaWindowLabel(w))}</span><strong class="quota-value"><span class="quota-number">${view.text}</span></strong><span class="quota-reset">未提供</span></div></div>`;
  return `<div class="quota-cell" data-tone="${view.tone}" aria-label="${escapeHTML(`${label} 剩余 ${view.text}${stale(status, currentTab, current)?'（上次查询）':''}`)}"${tip}>
    <div class="quota-cell-line"><span class="quota-label">${escapeHTML(quotaWindowLabel(w))}</span><strong class="quota-value"><span class="quota-number">${escapeHTML(view.text.slice(0,-1))}<small>%</small></span></strong>${resetLabel(w)}</div><progress class="quota-track" aria-hidden="true" value="${view.remaining}" max="100"></progress></div>`;
}
function quotaSummary(bucket, status, current) {
  const name = escapeHTML(bucket.label), compact = !current;
  return `<div class="quota-summary"><span class="quota-summary-name" data-tooltip="${name}"><span${compact?' class="model-name-full"':''}>${name}</span>${compact?'<span class="model-name-short" aria-label="Claude / GPT">C/G</span>':''}</span><div class="quota-summary-windows">${bucket.windows.length?bucket.windows.map(w=>quotaCell(w,status,bucket.label,current)).join(''):'<span class="quota-unavailable">未提供</span>'}</div></div>`;
}
function quotaCells(status, agent = 'codex', current = false, row = false) {
  const pro = agent === 'codex' && AccountPolicy.planInfo(status, agent).key === 'pro';
  const wrap = content => row ? `<div class="row-windows ${pro?'pro-windows':''}">${content}${pro?planLabel(status,'plan-tier',agent):''}</div>` : content;
  if(credentialsExpired(status))return wrap(`<span class="account-state auth-expired" data-tooltip-instant data-tooltip="${escapeHTML(status.extra||'请更新此账号的凭据')}">${icon('warning')}凭据失效</span>`);
  const ws=AccountPolicy.windows(status, agent);
  if(!ws.length&&status?.state==='error'){
    const authBroken=status.available===false||AccountPolicy.needsCredentialUpdate(status);
    const label=status.available===false?'凭据不可用':authBroken?'凭据失效':AccountPolicy.errorLabel(status, agent)||'查询失败';
    return wrap(`<span class="account-state ${authBroken?'auth-expired':'query-failed'}" data-tooltip-instant data-tooltip="${escapeHTML(status.extra||'暂时无法查询额度，请稍后重试')}">${icon('warning')}${escapeHTML(label)}</span>`);
  }
  if(!ws.length)return wrap(`<span class="quota-unavailable" data-tooltip="${escapeHTML(status?.extra||'刷新后查看额度')}">${escapeHTML(status?.state==='ok'?'额度未提供':AccountPolicy.unverifiedLabel(status)||stateLabels[status?.state]||'额度尚未查询')}</span>`);
  if (agent === 'agy') {
    const primary = AccountPolicy.modelBucket(status, 'gemini'), slots = AccountPolicy.quotaSlots(status, agent);
    const main = slots.length ? `<div class="quota-cells" data-window-count="${slots.length}">${slots.map(w=>quotaCell(w,status,primary.label,current)).join('')}</div>` : '<span class="quota-unavailable">Gemini 额度未取得</span>';
    const groups = current ? (status.quota?.buckets || []).filter(bucket=>bucket!==primary) : [AccountPolicy.modelBucket(status, 'claude')].filter(Boolean);
    const summary = groups.map(bucket=>quotaSummary(bucket,status,current)).join('');
    return current ? `<div class="model-quotas">${main}${summary?`<div class="model-quota-summaries">${summary}</div>`:''}</div>` : wrap(main)+summary;
  }
  const slots = AccountPolicy.quotaSlots(status, agent);
  return wrap(`<div class="quota-cells" data-window-count="${slots.length}">${slots.map(w=>quotaCell(w,status,'',current)).join('')}</div>`);
}
const ICON_PATHS = {
  // GitHub outline from lucide-static v0.468.0 (ISC).
  github: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2',
  copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
  export: 'M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 4v12m-4-4 4 4 4-4',
  delete: 'M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6m4-6v6',
  restart: 'M4 4v5h5M20 20v-5h-5M4.6 9a8 8 0 0113.2-4M19.4 15a8 8 0 01-13.2 4',
  ticket: 'M4 5h16a1 1 0 0 1 1 1v3a3 3 0 0 0 0 6v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a3 3 0 0 0 0-6V6a1 1 0 0 1 1-1Zm8 0v2m0 4v2m0 4v2',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  rows: 'M3 5h18M3 12h18M3 19h18',
  warning: 'M12 8v5m0 3h.01M10.3 3.8 2.4 17.5A2 2 0 0 0 4.1 20h15.8a2 2 0 0 0 1.7-2.5L13.7 3.8a2 2 0 0 0-3.4 0Z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  edit: 'm15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15z',
  check: 'm6 12 4 4 8-8',
  close: 'm6 6 12 12M6 18 18 6',
  chevron: 'm9 5 7 7-7 7',
  shield: 'M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3zm-2.8 9 2 2 3.8-4',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  import: 'M12 16V4m-4 4 4-4 4 4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
  relaunch: 'M11 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5M3 8h18M21 15v4h-4M21 19a5 5 0 1 0-1.4 3.4',
  relay: 'M13 2 4 14h7l-1 8 9-12h-7l1-8Z',
};
function icon(name) {
  return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[name]}"/></svg>`;
}
function button(action, label, agent, profile, cls = 'btn btn-sm', disabled = false) {
  return `<button class="${cls}" data-action="${action}" data-agent="${escapeHTML(agent || currentTab)}" ${profile !== undefined ? `data-profile="${escapeHTML(profile)}"` : ''} ${disabled ? 'disabled' : ''}>${label}</button>`;
}
let toastTimer, toastExitTimer;
const toastBox=$('toastBox');
function restoreToastLayer(dialog) {
  if(!dialog.contains(toastBox))return;
  const visible=toastBox.matches(':popover-open');
  toastBox.hidePopover();document.body.append(toastBox);
  if(visible)toastBox.showPopover();
}
document.addEventListener('close',event=>restoreToastLayer(event.target),true);
function showToast(message, type = 'ok', action) {
  clearTimeout(toastTimer);clearTimeout(toastExitTimer);
  const hasAction = !!(action?.label && typeof action.onClick === 'function');
  const toast=document.createElement('div'),duration=type==='ok'&&!hasAction?3000:6500;
  toast.className=`toast-item ${type}`;
  toast.setAttribute('role',type==='error'?'alert':'status');
  toast.setAttribute('aria-atomic','true');
  const actionHtml = hasAction ? `<button type="button" class="toast-action">${escapeHTML(action.label)}</button>` : '';
  toast.innerHTML=`<span class="toast-symbol">${icon(type==='ok'?'check':'warning')}</span><span class="toast-message">${escapeHTML(message)}</span>${actionHtml}<button type="button" class="toast-close" aria-label="关闭提示">${icon('close')}</button>`;
  const dismiss=()=>{
    clearTimeout(toastTimer);toast.classList.add('leaving');
    toastExitTimer=setTimeout(()=>{toastBox.hidePopover();toastBox.replaceChildren();},120);
  };
  const schedule=()=>{clearTimeout(toastTimer);toastTimer=setTimeout(dismiss,duration);};
  toast.querySelector('.toast-close').addEventListener('click',dismiss);
  if (hasAction) {
    toast.querySelector('.toast-action').addEventListener('click',()=>{
      dismiss();
      Promise.resolve(action.onClick()).catch(error=>showToast(error.message,'error'));
    });
  }
  toast.addEventListener('pointerenter',()=>clearTimeout(toastTimer));
  toast.addEventListener('pointerleave',()=>{if(!toast.contains(document.activeElement))schedule();});
  toast.addEventListener('focusin',()=>clearTimeout(toastTimer));
  toast.addEventListener('focusout',()=>{if(!toast.matches(':hover'))schedule();});
  // A modal makes outside content inert. Keep its feedback inside the active dialog.
  const host=document.querySelector('dialog[open]:not([data-closing])')||document.body;
  if(toastBox.parentElement!==host){toastBox.hidePopover();host.append(toastBox);}
  toastBox.replaceChildren(toast);
  toastBox.showPopover();schedule();
}
function check(result) {
  if (result?.ok === false) throw new Error(result.error || '操作失败');
  return result;
}
function agentEnabled(id) { return DEFAULT_AGENTS.some(agent => agent.id === id); }
function platformOptions(list, selected) {
  return list.filter(a => agentEnabled(a.id)).map(a => `<label><input type="radio" name="addPlatform" value="${escapeHTML(a.id)}" aria-label="${escapeHTML(a.label)}" data-tooltip-instant data-tooltip="${escapeHTML(a.label)}" ${a.id === selected ? 'checked' : ''}><span>${agentLogo(a.id, 'add')}</span></label>`).join('');
}
function selectedAddPlatform() { return $('modalPlatformSelect')?.querySelector('input:checked')?.value; }
function pendingAppUpdate(state = appUpdateState) {
  if (state?.status === 'downloaded') return 'downloaded';
  if (state?.status === 'error' && state?.errorStage === 'download' && state?.release?.downloadable) return 'error';
  return ['available', 'downloading', 'verifying'].includes(state?.status) ? 'available' : '';
}
function updateBadgeText(kind) {
  return kind === 'downloaded' ? '待安装' : kind === 'error' ? '下载失败' : kind ? '有新版' : '';
}
function syncSettingsUpdateBadge() {
  const button = $('utilitySettings'), badge = $('settingsUpdateBadge');
  if (!button || !badge) return;
  const kind = currentTab === 'settings' ? '' : pendingAppUpdate();
  const rawVersion = appUpdateState.release?.version?.trim() || '';
  const version = rawVersion ? (rawVersion.startsWith('v') ? rawVersion : `v${rawVersion}`) : '';
  const label = currentTab === 'settings' ? '返回' : !kind ? '设置'
    : kind === 'downloaded' ? `设置 · 新版本${version ? ` ${version}` : ''} 待安装`
    : kind === 'error' ? `设置 · 新版本${version ? ` ${version}` : ''} 下载失败`
    : `设置 · 发现新版本${version ? ` ${version}` : ''}`;
  button.title = label;
  button.setAttribute('aria-label', label);
  if (kind) button.dataset.updateState = kind; else delete button.dataset.updateState;
  badge.hidden = !kind;
  badge.textContent = updateBadgeText(kind);
  if (kind) badge.dataset.state = kind; else delete badge.dataset.state;
}
function cancelWorkbenchGestures() {
  if (groupSettleFinish) groupSettleFinish();
  if (groupCleanupTimer) { clearTimeout(groupCleanupTimer); groupCleanupTimer = null; }
  if (groupDragState) { groupDragState.slotEl?.remove(); groupDragState = null; }
  if (marqueeState) {
    if (marqueeState.scrollRaf) cancelAnimationFrame(marqueeState.scrollRaf);
    marqueeState.boxEl?.remove();
    marqueeState = null;
  }
  deferredWorkbenchRender = false;
}
function pruneExportSelection() {
  if (!agentsData.length || !exportSelection.size) return;
  const valid = new Set(agentsData.flatMap(a => a.profiles.map(p => profileKey(a.id, p.name))));
  for (const key of exportSelection) if (!valid.has(key)) exportSelection.delete(key);
}
function selectTab(id, _profile, trigger) {
  if (id !== 'settings' && !agentEnabled(id)) return;
  const changed = currentTab !== id;
  if (id !== 'settings') lastAgentTab = id;
  cancelWorkbenchGestures();
  currentTab = id; filter = ''; selecting = false; exportSelection.clear();
  if (changed) policyGuideOpen = false;
  if (refreshPopoverOpen) closeRefreshPopover();
  document.querySelectorAll('.nav-item').forEach(el => {const active=el.id===`nav-${id}`;el.classList.toggle('active',active);if(active)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});
  $('viewTitle').textContent = id === 'settings' ? '设置' : '';
  $('utilitySettings').dataset.agent = id === 'settings' ? lastAgentTab : 'settings';
  $('settingsLabel').textContent = id === 'settings' ? '返回' : '设置';
  $('utilitySettings').classList.toggle('active',id==='settings');
  syncSettingsUpdateBadge();
  if (changed && $('workspaceContent')) $('workspaceContent').scrollTop = 0;
  renderWorkbench();
  if (id === 'settings' && trigger?.id === 'utilitySettings' && pendingAppUpdate()) {
    const view = $('workspaceContent')?.getBoundingClientRect(), panel = $('appUpdatePanel')?.getBoundingClientRect();
    if (view && panel && (panel.bottom > view.bottom || panel.top < view.top)) {
      $('appUpdatePanel').scrollIntoView({ block: 'end', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }
  if (changed && id === 'agy' && agentsData.find(agent => agent.id === id)?.management?.cliStatus?.state === 'unverified') {
    void loadStatus(true);
  }
  syncTray();
}
function profileStatus(agent, profile) { return profile?.isActive || profile?.unsaved ? agent.status : profile?.meta?.snapshot; }
function profileSubscription(agent, profile) {
  const useLive = (profile.isActive || profile.unsaved) && Boolean(agent.officialExpiresAt || agent.officialPlan);
  return AccountPolicy.subscriptionInfo(profile.meta, {
    agent: agent.id,
    expiresAt: useLive ? agent.officialExpiresAt : profile.officialExpiresAt,
    monthly: useLive ? agent.officialMonthly : profile.officialMonthly,
    anchorDay: useLive ? agent.officialAnchorDay : profile.officialAnchorDay,
    plan: useLive ? agent.officialPlan : profile.officialPlan,
    status: profileStatus(agent, profile),
  });
}
function hasIsolatedLogin(id) { return agentsData.find(a => a.id === id)?.management?.isolatedLogin ?? id === 'codex'; }
function hasQuota(agent) { return agent?.management?.quota ?? agent?.id === 'codex'; }
function canSaveLocal(agent) { return agent?.management?.canSaveCurrent ?? true; }
const knownPlan = status => status?.plan || status?.quota?.plan;
const profileKey = (id, name) => `${id}/${name}`;

function providerNotice(management) {
  const cli = management?.cliStatus;
  if (!cli || cli.state === 'ready') return management?.notice ? `<p class="provider-notice">${escapeHTML(management.notice)}</p>` : '';
  const missing = cli.state === 'missing', guide = management?.cliGuide;
  const message = missing ? '查看额度需安装官方 agy CLI' : cli.state === 'outdated'
    ? `本机 agy CLI 版本过旧${cli.version ? `（当前 v${cli.version}）` : ''}，更新后可查看额度`
    : '未能确认本机 agy CLI 版本，请检查安装后重新检测。';
  const bar = guide ? `<div class="session-guide-row cli-command-row"><span class="session-os-badge">${escapeHTML(guide.shell)}</span><code class="session-guide-code" data-action="copyAntigravityCli" data-copy-mode="command" title="点击复制命令">${escapeHTML(guide.command)}</code><button type="button" class="btn btn-xs btn-copy-cmd" data-action="copyAntigravityCli" data-copy-mode="command">复制命令</button><button type="button" class="btn btn-xs btn-copy-cmd" data-action="copyAntigravityCli" data-copy-mode="prompt" data-tooltip-instant data-tooltip="粘贴到 Antigravity 或 Codex 对话框自动安装">复制 Agent 指令</button></div>` : '';
  return `<div class="provider-notice cli-notice"><div class="cli-notice-head"><span>${escapeHTML(message)}</span>${button('recheckAntigravityCli','重新检测','agy',undefined,'app-update-link')}</div>${bar}</div>`;
}
function expiryPill(badge, date) {
  if (!badge) return '';
  const tip = date ? ` data-tooltip-instant data-tooltip="${escapeHTML(`到期日期：${date}`)}"` : '';
  return `<span class="account-expiry-pill" data-expiry="${badge.level}"${tip}>${escapeHTML(badge.text)}</span>`;
}
function parseIntervalMinutes(value) {
  const match = typeof value === 'string' && /^(\d{1,5})m$/.exec(value.trim());
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 1 ? Math.min(1440, n) : null;
}
function clampRefreshMinutes(raw, fallback) {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(1440, n) : fallback;
}
function rememberRefreshMinutes() {
  const live = parseIntervalMinutes(settings.liveRefreshInterval);
  if (live) { lastLiveMinutes = live; writeLayout('refreshMinutes.live', String(live)); }
  const spare = parseIntervalMinutes(settings.spareRefreshInterval);
  if (spare) { lastSpareMinutes = spare; writeLayout('refreshMinutes.spare', String(spare)); }
}
function formatCompactRefreshMinutes(mins) {
  if (mins < 60) return `${mins}m`;
  const hours = Math.round((mins / 60) * 10) / 10;
  return Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(1)}h`;
}
function refreshSummaryHtml(liveOn, liveMin, spareOn, spareMin) {
  if (liveOn === undefined) {
    const l = parseIntervalMinutes(settings.liveRefreshInterval), s = parseIntervalMinutes(settings.spareRefreshInterval);
    liveOn = !!l; liveMin = l || lastLiveMinutes; spareOn = !!s; spareMin = s || lastSpareMinutes;
  }
  if (liveOn && spareOn) return `${formatCompactRefreshMinutes(liveMin)}/${formatCompactRefreshMinutes(spareMin)}`;
  if (liveOn) return `<span class="refresh-badge-prefix">主</span>${formatCompactRefreshMinutes(liveMin)}`;
  if (spareOn) return `<span class="refresh-badge-prefix">备</span>${formatCompactRefreshMinutes(spareMin)}`;
  return '手动';
}
function initRefreshDraft() {
  const live = parseIntervalMinutes(settings.liveRefreshInterval), spare = parseIntervalMinutes(settings.spareRefreshInterval);
  return { liveOn: !!live, liveMin: live || lastLiveMinutes, spareOn: !!spare, spareMin: spare || lastSpareMinutes, liveEdited: false, spareEdited: false };
}
function renderRefreshPopoverHtml() {
  const d = refreshDraft || initRefreshDraft();
  const row = (kind, label, on, mins) => `<div class="refresh-pop-row" data-refresh-kind="${kind}"><span class="refresh-pop-label">${label}</span><div class="refresh-pop-controls"><div class="refresh-pop-phrase ${on ? '' : 'is-off'}" data-refresh-phrase="${kind}"><input id="refresh-${kind}-input" class="refresh-num-input" data-refresh-input="${kind}" type="text" inputmode="numeric" aria-label="${label}刷新间隔（分）" value="${mins}"><span>分</span></div><button type="button" role="switch" id="refresh-${kind}-switch" class="refresh-switch" data-action="toggleRefreshSwitch" data-refresh-kind="${kind}" aria-label="${label}自动刷新" aria-checked="${on}"></button></div></div>`;
  return `<div class="refresh-popover ${refreshPopoverRehydrated ? 'is-rehydrated' : ''}" id="refreshPopover" role="group" aria-label="自动刷新设置"${refreshPopoverOpen ? '' : ' hidden'}><svg class="refresh-popover-beak" width="12" height="7" viewBox="0 0 12 7" aria-hidden="true"><path d="M0.5 7 L0.5 5.6 L5.2 1.1 Q6 0.35 6.8 1.1 L11.5 5.6 L11.5 7 Z" fill="#ffffff"/><path d="M0.8 5.6 L5.2 1.1 Q6 0.35 6.8 1.1 L11.2 5.6" fill="none" stroke="#d6deeb" stroke-width="1"/></svg>${row('live', '当前使用', d.liveOn, d.liveMin)}${row('spare', '其他备用', d.spareOn, d.spareMin)}</div>`;
}
function currentSectionHead(caption, agent, loadingFailed = false) {
  const hidden = agent ? (!hasQuota(agent) && !!agent.management?.cliStatus) : false;
  const disabled = agent ? false : !loadingFailed;
  const title = agent ? (hasQuota(agent) ? `刷新全部 ${agent.label} 状态；右键可在详情中单独刷新` : '刷新列表') : '刷新实时额度与状态';
  const refreshSvg = `<svg id="refreshIcon" width="13" height="13" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>`;
  if (agent && hasQuota(agent)) {
    const d = refreshDraft || initRefreshDraft();
    const clockSvg = `<svg width="11.5" height="11.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><circle cx="12" cy="12.5" r="8"/><path d="M12 8.5v4l2.5 1.5"/><path d="M9.5 2.5h5"/></svg>`;
    return `<div class="current-section-head"><div class="section-caption">${caption}</div><div class="refresh-split-wrap"><div class="refresh-split"><button type="button" id="btnRefresh" data-action="loadStatus" title="${escapeHTML(title)}">${refreshSvg}<span id="refreshLabel">刷新全部</span></button><button type="button" class="refresh-split-clock ${refreshPopoverOpen ? 'is-open' : ''}" id="btnRefreshClock" data-action="toggleRefreshPopover" aria-label="刷新间隔设置" aria-expanded="${refreshPopoverOpen}" title="自动刷新间隔">${clockSvg}<span id="refreshClockSummary">${refreshSummaryHtml(d.liveOn, d.liveMin, d.spareOn, d.spareMin)}</span></button></div>${renderRefreshPopoverHtml()}</div></div>`;
  }
  return `<div class="current-section-head"><div class="section-caption">${caption}</div><button class="btn btn-sm" id="btnRefresh" data-action="loadStatus" title="${escapeHTML(title)}"${hidden ? ' hidden' : ''}${disabled ? ' disabled' : ''}>${refreshSvg}<span id="refreshLabel">刷新全部</span></button></div>`;
}
function restartClientButton(agent) {
  if (!['codex', 'agy'].includes(agent.id)) return '';
  const label = `启动或重启 ${agent.label} 客户端`;
  return `<button type="button" class="btn-icon-ghost btn-restart-client" data-action="handleRestartClient" data-agent="${escapeHTML(agent.id)}" aria-label="${escapeHTML(label)}" data-tooltip-instant data-tooltip="${escapeHTML(label)}">${icon('relaunch')}</button>`;
}
function renderProviderCurrent(agent, current, status) {
  const title=current?.meta?.label||current?.name||(status.available?'已登录':status.state==='signed-out'?'尚未登录':'登录状态未确认');
  const managed=agent.management?.storage==='unified'||agent.management?.storage==='unknown';
  const account=status.account||current?.meta?.email|| (managed?'在官方客户端查看与切换账号':status.state==='error'?(status.extra||'暂时无法读取登录状态'):'未检测到登录账号');
  const action=agent.management?.loginLabel||'打开官方登录';
  const selectable=selecting&&current,checked=selectable&&exportSelection.has(profileKey(agent.id,current.name));
  const interaction=selectable?`data-account-context tabindex="0" data-action="toggleExport" role="button" aria-pressed="${!!checked}"`:status.available?'data-account-context tabindex="0" aria-haspopup="dialog" aria-keyshortcuts="Enter Shift+F10"':'';
  const sub=current?profileSubscription(agent, current):undefined;
  return `<section class="current-section">${currentSectionHead(status.available?'当前使用':'客户端登录', agent)}
    <article class="active-session-card provider-session-card ${selectable?'selectable':''} ${checked?'is-selected':''}" ${interaction} data-agent="${agent.id}" data-profile="${escapeHTML(current?.name||'')}">
      <div class="session-card-header"><div class="session-meta-group"><div class="platform-logo-big">${status.available ? currentAccountLogo(agent.id, false, 'current') : agentLogo(agent.id, 'current')}</div>
        <div class="session-title-group"><div class="detail-title"><strong class="account-name">${escapeHTML(managed?'Antigravity':title)}</strong>${knownPlan(status)?planLabel(status,'current-plan',agent.id):''}${expiryPill(sub?.cardBadge,sub?.detailDate)}</div><div class="session-account-line"><span class="session-account-email" data-tooltip-overflow data-tooltip="${escapeHTML(account)}">${escapeHTML(account)}</span></div></div></div>
        <div class="detail-header-actions">${selectable?`<span class="selection-check ${checked?'checked':''}" aria-hidden="true">${checked?'✓':''}</span>`:button('handleOfficialLogin',action,agent.id,undefined,'btn btn-sm')}${!selecting&&status.available&&!current&&canSaveLocal(agent)?button('openSaveModal','保存',agent.id):''}</div>
      </div>${providerNotice(agent.management)}
    </article></section>`;
}
function renderCurrentSectionHtml(agent, current, status, statusTip) {
  const pending = !current && status.available && agent.pendingSyncProfile;
  if (!hasQuota(agent) && !pending) return renderProviderCurrent(agent,current,status);
  if (!current && status.available) current = { name: '', meta: {label:pending ? `${pending}（待应用新凭据）` : '当前登录（未保存）'}, unsaved:true };
  if (current) {
    const relay = status.relay;
    const account = relay?.host || status.account || current.meta?.email || '未检测到登录账号';
    const title = !pending && current.unsaved && relay ? relay.name || relay.host : current.meta?.label || current.name || agent.label;
    const hasWindows = windows(status).length > 0;
    const problem = status.state === 'error' && !credentialsExpired(status) && hasWindows;
    const problemLabel = problem ? (status.available === false ? '凭据不可用' : AccountPolicy.needsCredentialUpdate(status) ? '凭据失效' : (AccountPolicy.errorLabel(status, agent.id) || stateLabels[status.state])) : '';
    const problemTip = problem ? (status.extra ? `${status.extra}（当前显示上次额度）` : (statusTip || '暂时无法查询额度，请稍后重试')) : '';
    const activeChecked = exportSelection.has(profileKey(agent.id, current.name));
    const sub = profileSubscription(agent, current);
    return `
      <section class="current-section">${currentSectionHead('当前使用', agent)}
      <article class="active-session-card ${selecting && !current.unsaved ? 'selectable' : ''} ${selecting && activeChecked ? 'is-selected' : ''}" data-account-context data-agent="${agent.id}" data-profile="${escapeHTML(current.name)}" tabindex="0" ${selecting && !current.unsaved ? `data-action="toggleExport" role="button" aria-pressed="${activeChecked}"` : 'aria-haspopup="dialog" aria-keyshortcuts="Enter Shift+F10"'} aria-label="当前使用 ${escapeHTML(title)}">
        <div class="session-card-header">
          <div class="session-meta-group"><div class="platform-logo-big">${currentAccountLogo(agent.id, !!relay, 'current')}</div><div class="session-title-group"><div class="detail-title"><strong class="account-name" data-tooltip-overflow data-tooltip="${escapeHTML(title)}">${escapeHTML(title)}</strong>${relay ? relayBadge(current.unsaved, relay) : (status.plan ? planLabel(status,'current-plan') : '') + expiryPill(sub.cardBadge,sub.detailDate)}${problem ? `<span class="pill-badge pill-query-error" data-tooltip-instant data-tooltip="${escapeHTML(problemTip)}">${escapeHTML(problemLabel)}</span>` : ''}</div><div class="session-account-line"><span class="session-account-email ${relay?'relay-mono':''}" ${relay?'':'data-tooltip-overflow'} data-tooltip="${escapeHTML(relay?.baseUrl || account)}">${escapeHTML(account)}</span></div></div></div>
          ${relay ? relayHeaderBalance(relay) : creditBadge(status,true)}<div class="detail-header-actions">${resetTicket(agent,current,status)}${pending ? button('handleSwitchProfile', '应用新凭据', agent.id, pending) : current.unsaved && !relay ? button('openSaveModal', '保存当前登录', agent.id) : selecting ? `<span class="selection-check ${activeChecked ? 'checked' : ''}" aria-hidden="true">${activeChecked ? '✓' : ''}</span>` : `${canUpdateCredentials(current, status) ? button('openCredentialUpdate', '更新', agent.id, current.name) : !status.available ? button('reloginAccount', '登录', agent.id, current.name) : ''}${restartClientButton(agent)}`}</div>
        </div>
        <div class="current-quota">${relay ? relayMetrics(relay) : quotaCells(status, agent.id, true)}</div>
      </article></section>`;
  }
  const loginError = status.state === 'error' && status.extra;
  const configNotice = !loginError && supportsRelay(agent.id) && agent.management?.notice;
  const unassignedTitle = loginError ? '登录状态待核对' : configNotice ? (agent.switchUnsupported ? '配置受限' : '配置待恢复') : '暂未激活';
  return `
    <section class="current-section">${currentSectionHead('当前使用', agent)}
    <article class="active-session-card unassigned-session-card">
      <div class="session-card-header">
        <div class="session-meta-group"><div class="platform-logo-big unassigned-logo">${agentLogo(agent.id, 'current')}</div><div class="session-title-group"><div class="detail-title"><strong class="unassigned-title">${unassignedTitle}</strong></div><div class="session-account-line"><span class="unassigned-tip">${escapeHTML(loginError || configNotice || '当前未选择任何项，请从下方其他备用中点击「切换」使用')}</span></div></div></div>
        ${loginError || configNotice ? `<div class="detail-header-actions">${button('recheckLogin', '重新核对', agent.id, undefined, 'btn btn-sm')}</div>` : ''}
      </div>
    </article></section>`;
}

function renderEmptyWorkbench(agent, status) {
  const isAgy = agent.id === 'agy';
  const isClaude = agent.id === 'claude';
  const detected = !isClaude && !!status.available && (canSaveLocal(agent) || hasIsolatedLogin(agent.id));
  const loginText = agent.management?.loginLabel || (isAgy ? '登录 Antigravity 账号' : '通过官方浏览器登录');
  const cliNotice = !hasQuota(agent) ? providerNotice(agent.management) : '';
  const emblem = `<div class="empty-icon-wrap">${agentLogo(agent.id, 'current')}<span class="empty-gate-badge" aria-hidden="true"><img src="../assets/gate-mark.png" width="14" height="14" alt=""></span></div>`;
  const trustBar = `<div class="empty-trust-bar"><span class="empty-trust-item">${icon('shield')} 零自建后端</span><span>·</span><span>本机 AES-256-GCM 加密</span><span>·</span><span>${isAgy?'仅放行官方域名':'API 仅手动测速'}</span></div>`;
  if (isClaude) {
    return `<div class="platform-empty">${emblem}<h2>连接你的 Claude Code API</h2><p>集中管理官方或各类兼容 Anthropic 协议的 API，余额、吞吐与四档模型槽位一键切换。</p>
      <div class="empty-actions"><button type="button" class="btn is-disabled-action" aria-disabled="true" data-tooltip-instant data-tooltip="${CLAUDE_LOGIN_DISABLED_TIP}">${icon('globe')} 官方账号登录</button><button type="button" class="btn btn-primary" data-action="openSaveModal" data-agent="claude" data-tab="relay">${icon('relay')} 接入 API</button><button type="button" class="btn" data-action="openSaveModal" data-agent="claude" data-tab="session">${icon('import')} 导入备份或配置</button></div>${trustBar}</div>`;
  }
  if (detected) {
    const account = status.account || '当前客户端账号';
    const plan = knownPlan(status) ? planLabel(status, 'empty-detected-plan', agent.id) : '';
    const quickLinks = isAgy
      ? `<button type="button" class="empty-import-link" data-action="openSaveModal" data-agent="${escapeHTML(agent.id)}" data-tab="session">或直接导入 .ags 备份 / Refresh Token</button>`
      : `<div class="empty-quick-links"><button type="button" class="empty-import-link" data-action="openSaveModal" data-agent="${escapeHTML(agent.id)}" data-tab="relay">接入 API</button><span class="empty-link-sep" aria-hidden="true">·</span><button type="button" class="empty-import-link" data-action="openSaveModal" data-agent="${escapeHTML(agent.id)}" data-tab="session">导入 .ags 备份 / Token</button></div>`;
    return `<div class="platform-empty platform-empty-detected">${emblem}<h2>欢迎使用 AgentSwitcher</h2><p>把多个 ${escapeHTML(agent.label)} ${isAgy ? '账号' : '账号与 API'}收进同一窗口，余量一目了然，随时顺手切换。</p>
      <div class="empty-detected-card"><div class="empty-detected-head"><div class="empty-detected-meta"><span class="empty-detected-status">检测到本机 ${escapeHTML(agent.label)} 已登录</span><strong class="empty-detected-email" data-tooltip-overflow data-tooltip="${escapeHTML(account)}">${escapeHTML(account)}</strong></div>${plan}</div>
      <div class="empty-detected-actions">${button('openSaveModal', '一键保存', agent.id, undefined, 'btn btn-primary')}${button('handleLaunchLogin', '登录其他号', agent.id, undefined, 'btn')}</div></div>
      ${quickLinks}${cliNotice}${trustBar}</div>`;
  }
  const title = isAgy ? `添加你的第一个 ${agent.label} 账号` : `连接你的 ${agent.label} 账号或 API`;
  const desc = isAgy
    ? '添加多个 Google 个人号，集中对比 Gemini 与 Claude / GPT 模型组余量，一键切换不串号。'
    : '官方订阅号与各类直连或自建 API 同窗管理，余量、吞吐与消耗一目了然，点一下顺手切换。';
  const relayBtn = isAgy ? '' : `<button type="button" class="btn btn-brand-soft" data-action="openSaveModal" data-agent="${escapeHTML(agent.id)}" data-tab="relay">${icon('relay')} 接入 API</button>`;
  return `<div class="platform-empty">${emblem}<h2>${escapeHTML(title)}</h2><p>${desc}</p>
    <div class="empty-actions"><button type="button" class="btn btn-primary" data-action="openSaveModal" data-agent="${escapeHTML(agent.id)}" data-tab="local">${icon('globe')} ${escapeHTML(loginText)}</button>${relayBtn}<button type="button" class="btn" data-action="openSaveModal" data-agent="${escapeHTML(agent.id)}" data-tab="session">${icon('import')} 导入备份或 Token</button></div>${cliNotice}${trustBar}</div>`;
}

function renderWorkbench(allowDuringGesture = false) {
  const container = $('workspaceContent');
  if (!container) return;
  if (currentTab === 'settings') { if (!$('appUpdatePanel')) renderSettings(); else syncSettingsBackupRow(); return; }
  if (allowDuringGesture !== true && (groupDragState || marqueeState || refreshPopoverOpen)) {
    deferredWorkbenchRender = true;
    return;
  }
  if (groupSettleFinish) groupSettleFinish(true);
  if (groupCleanupTimer) { clearTimeout(groupCleanupTimer); groupCleanupTimer = null; }
  deferredWorkbenchRender = false;
  pruneExportSelection();
  const agent = agentsData.find(a => a.id === currentTab);
  if (!agent) {
    const failed = statusRetryAt > 0;
    const label = DEFAULT_AGENTS.find(a => a.id === currentTab)?.label || currentTab;
    container.innerHTML = `<section class="current-section">${currentSectionHead('当前使用', null, failed)}
      <article class="active-session-card unassigned-session-card">
        <div class="session-card-header">
          <div class="session-meta-group"><div class="platform-logo-big unassigned-logo">${agentLogo(currentTab, 'current')}</div><div class="session-title-group"><div class="detail-title"><strong class="unassigned-title">${failed ? '状态暂未加载' : '正在读取状态…'}</strong></div><div class="session-account-line"><span class="unassigned-tip">${escapeHTML(failed ? (statusLoadError || `暂时无法读取 ${label} 本机状态，请重试`) : `正在读取本机 ${label} 状态，请稍候…`)}</span></div></div></div>
          ${failed ? `<div class="detail-header-actions">${button('retryLoadStatus', '重新加载', currentTab, undefined, 'btn btn-sm')}</div>` : ''}
        </div>
      </article></section>`;
    return;
  }
  const current = agent.profiles.find(p => p.isActive), status = agent.status;
  const poolCount = agent.profiles.filter(p => !p.isActive).length;
  const allSelected = agent.profiles.length > 0 && agent.profiles.every(p => exportSelection.has(profileKey(agent.id, p.name)));
  if (!agent.profiles.length && !status.relay && !(status.state === 'error' && status.extra) && (hasQuota(agent) || canSaveLocal(agent) || hasIsolatedLogin(agent.id))) {
    container.innerHTML = renderEmptyWorkbench(agent, status);
    syncRefreshUi();
    return;
  }
  const focus = document.activeElement;
  const focusedControl = ['accountSearch', 'refresh-live-input', 'refresh-spare-input', 'refresh-live-switch', 'refresh-spare-switch'].includes(focus?.id) ? focus.id : null;
  const focusedGroup = focus?.closest('.account-group-head button')?.dataset;
  const textSelection = ['accountSearch', 'refresh-live-input', 'refresh-spare-input'].includes(focus?.id) ? [focus.selectionStart, focus.selectionEnd] : null;
  if (refreshPopoverOpen) refreshPopoverRehydrated = true;
  container.innerHTML = `${renderCurrentSectionHtml(agent, current, status, status.extra || `额度更新：${time(status.fetchedAt)}`)}
    <section class="account-section ${agent.id==='agy'&&hasQuota(agent)?'model-account-section':''} ${hasQuota(agent)?'':'credentials-section'} ${!poolCount?'empty-pool':''}" data-layout="${accountLayout}" data-reset-format="${settings.showResetTimes?'countdown':'date'}">
      <div class="matrix-section-header"><div class="matrix-title"><h4>${selecting ? '批量管理' : '其他备用'} <span class="pool-badge">${selecting ? `已选 ${exportSelection.size}` : poolCount}</span></h4></div><div class="pool-tools">
        <input type="search" id="accountSearch" aria-label="搜索名称或类型" placeholder="搜索…" value="${escapeHTML(filter)}">
        <div class="layout-toggle" role="group" aria-label="列表展示方式"><button type="button" data-action="setAccountLayout" data-layout="cards" aria-label="紧凑卡片" aria-pressed="${accountLayout==='cards'}" data-tooltip="紧凑卡片">${icon('grid')}</button><button type="button" data-action="setAccountLayout" data-layout="rows" aria-label="单行比较" aria-pressed="${accountLayout==='rows'}" data-tooltip="单行比较">${icon('rows')}</button></div>
        <div class="detail-header-actions">${selecting ? `
        ${button('selectAllExport', allSelected ? '取消全选' : `全选全部 ${agent.profiles.length} 个`, agent.id)}
        ${button('handleDeleteSelected', '删除', agent.id, undefined, 'btn btn-sm btn-danger-ghost', !exportSelection.size)}
        ${button('exportSelected', '导出', agent.id, undefined, 'btn btn-sm', !exportSelection.size)}
        ${button('endSelection', '完成', agent.id, undefined, 'btn btn-primary btn-sm')}` : `
        ${agent.profiles.length ? button('startSelection', '管理', agent.id) : ''}
        ${button('openSaveModal', '+ 添加', agent.id, undefined, 'btn btn-primary btn-sm')}`}</div></div></div>
      <div class="account-list" id="accountGrid" aria-label="其他备用"></div>
    </section>`;
  renderCards();
  syncRefreshUi();
  if (focusedGroup) focusAccountGroup(focusedGroup.family, focusedGroup.action, focusedGroup.direction);
  if (focusedControl) $(focusedControl)?.focus({ preventScroll: true });
  if (focusedControl && textSelection) $(focusedControl)?.setSelectionRange(...textSelection);
}
function sortedProfiles(agent) {
  const now = Date.now();
  const pool = agent.profiles.filter(p => !p.isActive);
  if (!hasQuota(agent)) return pool.sort((a,b) => a.name.localeCompare(b.name,'zh-CN'));
  const order = readAccountGroups(agent.id).order;
  const rank = info => order.includes(info.key) ? order.indexOf(info.key) : order.length + AccountPolicy.defaultPlanRank(info, agent.id);
  return pool.sort((a,b) => {
    const left = profileStatus(agent,a), right = profileStatus(agent,b);
    const aPlan = AccountPolicy.planInfo(left, agent.id), bPlan = AccountPolicy.planInfo(right, agent.id);
    return rank(aPlan) - rank(bPlan)
      || (agent.id === 'agy' ? aPlan.label.localeCompare(bPlan.label, 'zh-CN') : 0)
      || AccountPolicy.compare({ name:a.name, status:left }, { name:b.name, status:right }, now, agent.id);
  });
}

function trayNickname(profile, status, positions) {
  let nickname = typeof profile.meta?.label === 'string' && profile.meta.label || profile.name;
  // Imported profile names can consist of, or contain, the full login email.
  if (nickname.includes('@')) {
    const email = profile.meta?.email || status?.account;
    if (email && nickname.includes(email)) nickname = nickname.replaceAll(email, '').replace(/^[\s_-]+|[\s_-]+$/g, '');
    const index = positions.get(profile);
    const privacyLabel = index ? `账号 ${index}` : (status?.relay ? '当前 API' : '当前登录');
    nickname = nickname && !nickname.includes('@') ? `${nickname} · ${privacyLabel}` : privacyLabel;
  }
  return nickname;
}

function trayAccount(agent, profile, positions, freshRows) {
  const status = profileStatus(agent, profile);
  const expired = !profile.unsaved && canUpdateCredentials(profile, status);
  const nickname = trayNickname(profile, status, positions);
  const groupInfo = AccountPolicy.planInfo(status, agent.id);
  if (status?.relay) {
    const { used, input, output, cache, cacheTone, value, host, totalTokens,
      throughput, throughputCompact, throughputTight, tpsTone, latencyMs, probeError, detail,
      hasBalance, balanceUnlimited, balanceUsedText, balanceText, balanceCompact, balanceTight, balanceTone, balanceCached } = status.relay;
    return { name:profile.name, label:nickname, group:groupInfo.label, plan:'API', windows:[], weeklyPro:false, expired:false,
      relay:{ used, input, output, cache, cacheTone, value, host, totalTokens, throughput, throughputCompact, throughputTight, tpsTone, latencyMs, probeError, detail,
        hasBalance, balanceUnlimited, balanceUsedText, balanceText, balanceCompact, balanceTight, balanceTone, balanceCached } };
  }
  const plan = knownPlan(status) && groupInfo.label;
  const slots = hasQuota(agent) && !expired ? AccountPolicy.quotaSlots(status, agent.id) : [];
  const sub = !expired ? profileSubscription(agent, profile) : undefined;
  const errorLabel = !expired && status?.state === 'error' ? (status.available === false ? '凭据不可用' : AccountPolicy.errorLabel(status, agent.id) || '查询失败') : undefined;
  const errorDetail = (expired || errorLabel) && typeof status?.extra === 'string' && !status.extra.includes('@') ? status.extra : undefined;
  const row = {
    name: profile.name, label: nickname, expired,
    ...(sub?.free ? { free: true } : {}),
    ...(sub?.cardBadge ? { expiry: sub.cardBadge } : {}),
    ...(errorLabel ? { errorLabel } : {}),
    ...(errorDetail ? { errorDetail } : {}),
    group: typeof groupInfo.label === 'string' && !groupInfo.label.includes('@') ? groupInfo.label : undefined,
    plan: typeof plan === 'string' && !plan.includes('@') ? plan : undefined,
    weeklyPro: agent.id === 'codex' && plan === 'Pro' && slots.length === 1 && slots[0].windowMins === 10080 &&
      [status.quota.primaryWindow, status.quota.secondaryWindow].every(w => !w || w.windowMins === 10080),
    windows: slots.map(w => ({
      label: quotaWindowLabel(w),
      usedPercent: w.usedPercent,
      invalidated: AccountPolicy.quotaWindowView(w, AccountPolicy.queryInvalidated(status)).invalidated,
      resetsAt: w.resetsAt,
    })),
  };
  if (row.windows.some(w => Number.isFinite(w.usedPercent))) {
    const isLive = !!profile.isActive || !!profile.unsaved;
    row.cached = stale(status, agent.id, isLive);
    if (!row.cached) freshRows.push({ row, status, agent: agent.id, isLive });
  }
  return row;
}

let trayGroups, lastTrayState, lastTrayJson, freshTrayRows = [];
function syncTray(rebuild = false, cacheChanged = false) {
  if (!window.api.updateTray) return;
  if (rebuild) {
    freshTrayRows = [];
    trayGroups = DEFAULT_AGENTS.map(({id}) => {
      const agent = agentsData.find(a => a.id === id);
      if (!agent || statusRetryAt) return { id, unavailable:'账号状态未取得', total:0, alternates:[], unmanaged:false, canRefresh:false };
      const active = agent.profiles.find(p => p.isActive);
      const pool = sortedProfiles(agent);
      const positions = new Map(agent.profiles.map((profile, i) => [profile, i + 1]));
      const alternates = agent.switchUnsupported ? [] : pool
        .filter(p => !canUpdateCredentials(p, profileStatus(agent, p)) && p.meta.snapshot?.available !== false)
        .map(p => trayAccount(agent, p, positions, freshTrayRows));
      const unmanaged = !active && !agent.pendingSyncProfile && agent.status.available && canSaveLocal(agent);
      const liveCurrent = active || (!agent.pendingSyncProfile && agent.status.available
        ? { name: '', unsaved: true, meta: { label: agent.status.relay ? (agent.status.relay.name || agent.status.relay.host || '当前 API') : '当前登录' } }
        : undefined);
      const pending = agent.pendingSyncProfile && (agent.profiles.find(p => p.name === agent.pendingSyncProfile) || { name: agent.pendingSyncProfile });
      const unavailable = liveCurrent || unmanaged ? undefined :
        pending ? `${trayNickname(pending, profileStatus(agent, pending) || agent.status, positions)}（待应用新凭据）` :
        (supportsRelay(id) && (agent.management?.notice || agent.switchUnsupported)) ||
        (agent.status.state !== 'signed-out' ? '登录状态未确认' : undefined);
      return { id, current: liveCurrent && trayAccount(agent, liveCurrent, positions, freshTrayRows), unmanaged, unavailable, canRefresh:hasQuota(agent),
        switchUnsupported: !!agent.switchUnsupported, alternates, total:pool.length, hasTargets: hasQuota(agent) && refreshTargets(agent, 'tray', pool).length > 0 };
    });
  }
  if (!trayGroups) return;
  let busyChanged = false;
  for (const group of trayGroups) {
    const refreshing = [...refreshQueue.jobs.values()].some(job => job.payload.id === group.id && !job.payload.localScan);
    const bulkRefreshing = !!refreshBatches.get(group.id)?.manual.size;
    busyChanged ||= group.refreshing !== refreshing || group.bulkRefreshing !== bulkRefreshing;
    Object.assign(group, { refreshing, bulkRefreshing });
  }
  const menu = { tab: currentTab, layout: accountLayout, blocked: !!document.querySelector('dialog[open]') || switchingAccount };
  if (!rebuild && !cacheChanged && menu.tab === lastTrayState?.menu.tab && menu.layout === lastTrayState?.menu.layout &&
      menu.blocked === lastTrayState?.menu.blocked && !busyChanged &&
      switchingAccount === lastTrayState?.switching && lastAgentTab === lastTrayState?.selectedAgent &&
      settings.showResetTimes === lastTrayState?.countdown) return;
  const state = { groups: trayGroups, switching:switchingAccount, selectedAgent:lastAgentTab, countdown:settings.showResetTimes, menu };
  lastTrayState = state;
  const serialized = JSON.stringify(state);
  if (serialized !== lastTrayJson) {
    lastTrayJson = serialized;
    window.api.updateTray(state);
  }
}

async function handleTrayCommand({action, agent:id, name, operation, decision}) {
  if (loading && action !== 'add' && action !== 'open') await loading;
  if (action === 'open') return;
  if (switchingAccount || document.querySelector('dialog[open]')) {
    if (action === 'switch') throw new Error(switchingAccount ? '另一项切换正在进行' : '请先完成主窗口中的操作');
    return;
  }
  if (action === 'menu') {
    switch (operation) {
      case 'settings': case 'codex': case 'agy': case 'claude': return selectTab(operation);
      case 'sidebar': return toggleSidebar();
      case 'add': return openSaveModal(lastAgentTab);
    }
    if (!agentEnabled(currentTab)) return;
    if (operation === 'refresh') return actions.loadStatus();
    if (operation === 'restart') return handleRestartClient(currentTab);
    if (operation === 'cards' || operation === 'rows') return setAccountLayout(operation);
    return;
  }
  if (action === 'add') return openSaveModal(id || lastAgentTab);
  if (action === 'refresh') return id && refreshAll(true, id, 'tray');
  if (statusRetryAt) {
    if (action === 'switch') throw new Error('暂时无法读取账号列表，请稍后重试');
    return;
  }
  const agent = agentsData.find(a => a.id === id && agentEnabled(a.id));
  if (!agent) {
    if (action === 'switch') throw new Error('账号列表已变更，请重新选择');
    return;
  }
  if (action === 'save') {
    if (!agent.active && !agent.pendingSyncProfile && agent.status.available && canSaveLocal(agent)) {
      selectTab(id);
      return agent.status.relay ? actions.saveCurrentRelay(id) : openSaveModal(id);
    }
    return;
  }
  const profile = agent.profiles.find(p => p.name === name);
  if (!profile) throw new Error('账号列表已变更，请重新选择');
  if (canUpdateCredentials(profile,profileStatus(agent,profile))) {
    if (action === 'switch') throw new Error('请先在主窗口更新此账号的凭据');
    if (!document.querySelector('dialog[open]')) { selectTab(id); return openCredentialUpdate(id,name); }
  } else if (action === 'switch' && !profile.isActive) {
    if (agent.switchUnsupported) throw new Error(agent.switchUnsupported);
    return handleSwitchProfile(id,name,'tray',decision);
  }
}
const invalidGroup = { key: '__invalid__', label: '凭据失效' };
function invalidCredentialLabel(status) {
  return status.available === false ? '凭据不可用' : invalidGroup.label;
}
function renderCardHTML(agent, p, invalid = false, relayHasBalance = false) {
  const status = profileStatus(agent, p);
  const relay = status?.relay;
  const email = relay?.host || p.meta.email || status?.account || '账号信息未识别';
  const checked = exportSelection.has(profileKey(agent.id, p.name));
  const info=AccountPolicy.planInfo(status,agent.id);
  const needsLogin=canUpdateCredentials(p, status);
  const sub=invalid||relay?undefined:profileSubscription(agent, p);
  const badge=expiryPill(sub?.cardBadge, sub?.detailDate);
  if (!hasQuota(agent)) return `<article class="account-card credential-card ${selecting?'selectable':''} ${selecting&&checked?'is-selected':''}" role="listitem" data-account-context data-agent="${agent.id}" data-profile="${escapeHTML(p.name)}" ${selecting?'data-action="toggleExport"':'tabindex="0" aria-haspopup="dialog" aria-keyshortcuts="Enter Shift+F10"'} aria-label="${escapeHTML(p.meta.label||p.name)}"><div class="account-summary"><div class="account-title-row"><strong class="account-main-name" data-tooltip-overflow data-tooltip="${escapeHTML(p.meta.label||p.name)}">${escapeHTML(p.meta.label||p.name)}</strong>${accountLayout==='rows'?badge:''}${knownPlan(status)?planLabel(status,'plan-tier',agent.id):''}</div><div class="account-secondary">${accountLayout==='cards'?badge:''}<span class="account-email-sub" data-tooltip-overflow data-tooltip="${escapeHTML(email)}">${escapeHTML(email)}</span></div></div><div class="card-actions">${selecting?`<input type="checkbox" class="account-select" data-action="toggleExport" data-agent="${agent.id}" data-profile="${escapeHTML(p.name)}" ${checked?'checked':''} aria-label="选择 ${escapeHTML(p.name)}">`:agent.switchUnsupported?'':button('handleSwitchProfile','切换',agent.id,p.name,'btn btn-brand-soft btn-switch',needsLogin||status?.available===false)}</div></article>`;
  let resources;
  if (relay) resources = relayCompact(relay, accountLayout === 'rows', relayHasBalance);
  else if (invalid) {
    const label = invalidCredentialLabel(status);
    const detail = status.extra || (needsLogin ? '请更新此账号的凭据' : label);
    const plan = info.key && !['unknown', '未识别套餐'].includes(info.key) ? planLabel(status,'plan-tier',agent.id,true) : '';
    resources = `<div class="credential-status"><span class="account-state auth-expired" data-tooltip-instant data-tooltip="${escapeHTML(detail)}">${icon('warning')}${label}</span>${plan}</div>`;
  } else {
    resources = quotaCells(status, agent.id, false, accountLayout==='rows') + (accountLayout==='rows' ? creditBadge(status) : '');
  }
  return `<article class="account-card ${relay?'relay-card':''} ${selecting ? 'selectable' : ''} ${selecting && checked ? 'is-selected' : ''}" role="listitem" data-account-context data-agent="${agent.id}" data-profile="${escapeHTML(p.name)}" ${selecting?'data-action="toggleExport"':'tabindex="0" aria-haspopup="dialog" aria-keyshortcuts="Enter Shift+F10"'} aria-label="${escapeHTML(p.meta.label||p.name)}">
    <div class="account-summary"><div class="account-title-row"><strong class="account-main-name" ${accountLayout==='cards'?'data-tooltip-overflow':''} data-tooltip="${escapeHTML((p.meta.label||p.name)+' · '+(relay?.baseUrl||email))}">${escapeHTML(p.meta.label || p.name)}</strong>${accountLayout==='rows'?badge:''}${invalid?'':queryWarning(status, agent.id)}</div>
    <div class="account-secondary">${!invalid&&accountLayout==='cards'&&info.tier?planLabel(status,'plan-tier'):''}${accountLayout==='cards'?badge:''}<span class="account-email-sub" ${relay?'':'data-tooltip-overflow'} data-tooltip="${escapeHTML(relay?.baseUrl || email)}">${escapeHTML(email)}</span></div></div>
    <div class="card-actions">${!selecting&&!invalid?resetTicket(agent,p,status):''}${selecting ? `<input type="checkbox" class="account-select" data-action="toggleExport" data-agent="${agent.id}" data-profile="${escapeHTML(p.name)}" ${checked ? 'checked' : ''} aria-label="选择 ${escapeHTML(p.name)}">` : button(needsLogin?'openCredentialUpdate':'handleSwitchProfile', needsLogin?'更新':'切换', agent.id, p.name, 'btn btn-brand-soft btn-switch', !needsLogin&&(invalid||!!agent.switchUnsupported)).replace('<button ', `<button title="${escapeHTML(needsLogin?'更新此账号的登录凭据':invalid?'当前凭据不可用':agent.switchUnsupported || '切换到此账号')}" aria-label="${needsLogin?'更新凭据':'切换到'} ${escapeHTML(p.name)}" `)}</div>
    <div class="card-resources">${resources}</div>${!invalid&&accountLayout==='cards'?creditCorner(status):''}</article>`;
}
function readAccountGroups(id) {
  let saved;
  try { saved = JSON.parse(readLayout(`accountGroups.${id}`, '{}')); } catch { /* Ignore malformed display preferences. */ }
  const keys = value => Array.isArray(value) ? [...new Set(value.filter(key => typeof key === 'string'))] : [];
  return { order: keys(saved?.order), collapsed: keys(saved?.collapsed) };
}
function focusAccountGroup(family, action = 'toggleAccountGroup', direction) {
  const controls = [...document.querySelectorAll('.account-group-head button')];
  const sameGroup = button => button.dataset.family === family && !button.disabled;
  const target = controls.find(button => sameGroup(button) && button.dataset.action === action && button.dataset.direction === direction)
    || controls.find(sameGroup);
  target?.focus({ preventScroll: true });
}
function toggleAccountGroup(id, _profile, target) {
  if (filter.trim()) return;
  const saved = readAccountGroups(id), family = target.dataset.family;
  saved.collapsed = saved.collapsed.includes(family) ? saved.collapsed.filter(key => key !== family) : [...saved.collapsed, family];
  writeLayout(`accountGroups.${id}`, JSON.stringify(saved));
  renderCards();
  focusAccountGroup(family);
}
function persistAccountGroupOrder(id, keys) {
  const saved = readAccountGroups(id);
  saved.order = [...keys, ...saved.order.filter(key => !keys.includes(key))];
  writeLayout(`accountGroups.${id}`, JSON.stringify(saved));
  syncTray(true);
}
function stepAccountGroupOrder(id, family, direction) {
  if (filter.trim()) return;
  const keys = [...document.querySelectorAll('#accountGrid .account-plan-group[data-family]')].map(group => group.dataset.family).filter(key => key !== invalidGroup.key);
  const from = keys.indexOf(family), to = from + direction;
  if (from < 0 || to < 0 || to >= keys.length) return;
  [keys[from], keys[to]] = [keys[to], keys[from]];
  persistAccountGroupOrder(id, keys);
  renderCards();
  focusAccountGroup(family);
}
function sizeAccountRows(grid, agent, groups, pool, states) {
  if (accountLayout !== 'rows') return;
  const values = [...groups.values()];
  grid.style.setProperty('--window-count', Math.max(1, ...values.map(g => g.pro || g.info.key === '__relay__' ? 2 : g.windowCount)));
  grid.style.setProperty('--first-label-space', values.some(g => !g.shared || g.pro && g.windowCount > 1) ? '28px' : '0px');
  grid.style.setProperty('--other-label-space', values.some(g => !g.pro && !g.shared) ? '28px' : '0px');
  grid.style.setProperty('--actions-width', states.some(status => resetTicket(agent, null, status)) ? '84px' : groups.has('__relay__') ? '52px' : '48px');
  const name = grid.querySelector('.account-main-name'), style = getComputedStyle(name || grid);
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = name ? style.font : `600 13px ${style.fontFamily}`;
  const width = Math.ceil(Math.max(measure.measureText('账号名称测试').width, ...pool.map(p => {
    const sub = profileSubscription(agent, p);
    return measure.measureText(p.meta.label || p.name).width + (profileStatus(agent,p)?.relay ? 158 : sub.cardBadge ? 52 : 0);
  })));
  const warningSpace = states.some(status => queryWarning(status)) ? 19 : 0;
  grid.style.setProperty('--name-width', `${width + warningSpace}px`);
}
function renderCards() {
  const grid = $('accountGrid');
  if (!grid) return;
  const agent = agentsData.find(a => a.id === currentTab);
  const pool = sortedProfiles(agent);
  const query = filter.trim().toLowerCase();
  const compactQuery = query.replace(/×/g, 'x').replace(/[\s·_$-]+/g, '');
  const normalizePlan = value => String(value || '').toLowerCase().replace(/×/g, 'x').replace(/[\s·_$-]+/g, '');
  const matches = (p, plan, status, state = '') => {
    if (!query) return true;
    const raw = [
      p.name, p.meta.email, p.meta.label, p.meta.snapshot?.relay?.host, p.meta.snapshot?.relay?.baseUrl,
      plan.label, plan.tier, plan.key === '__relay__' ? 'api relay 中转站' : '',
      AccountPolicy.isFreePlan(status, agent.id) ? '免费 free' : '', state,
    ].join(' ').toLowerCase();
    if (raw.includes(query)) return true;
    if (!compactQuery) return false;
    return [`${plan.label}${plan.tier}`, plan.label, plan.tier, plan.label.replace(/×/g, '')]
      .map(normalizePlan).filter(Boolean).some(token => token.includes(compactQuery));
  };
  if (!hasQuota(agent)) {
    const profiles = pool.filter(p => { const s = profileStatus(agent,p); return matches(p, AccountPolicy.planInfo(s, agent.id), s); });
    grid.innerHTML=profiles.length?`<div class="account-plan-group credential-group"><div class="accounts-grid" role="list">${profiles.map(p=>renderCardHTML(agent,p)).join('')}</div></div>`:`<div class="empty-accounts-box"><div>${filter?'没有符合条件的项':'暂无备用项'}</div><div class="empty-accounts-sub">${filter?'试试其他关键词':'可导入已有的文件凭据或备份'}</div></div>`;
    syncRefreshUi(); return;
  }
  const groups = new Map(), quotaStates = [];
  for (const p of pool) {
    const status = profileStatus(agent,p);
    const plan = AccountPolicy.planInfo(status, agent.id);
    const info = canUpdateCredentials(p,status) || status?.available === false ? invalidGroup : plan;
    if (info !== invalidGroup) quotaStates.push(status);
    if (!groups.has(info.key)) groups.set(info.key, { info, profiles:[], samples:[] });
    const group = groups.get(info.key), slots = info === invalidGroup ? [] : AccountPolicy.quotaSlots(status,agent.id);
    if (matches(p, plan, status, info === invalidGroup ? `${info.label} ${invalidCredentialLabel(status)}` : (status?.state === 'error' ? `查询失败 ${AccountPolicy.errorLabel(status, agent.id)}` : ''))) group.profiles.push(p);
    if (slots.length) group.samples.push(slots);
  }
  for (const group of groups.values()) {
    group.ws = group.samples[0] || [];
    group.shared = group.samples.every(sample => sample.map(quotaWindowLabel).join('|') === group.ws.map(quotaWindowLabel).join('|'));
    group.windowCount = Math.max(1, ...group.samples.map(ws => ws.length));
    group.pro = agent.id === 'codex' && group.info.key === 'pro';
  }
  const saved = readAccountGroups(agent.id), searching = !!query;
  const ordered=[...groups.values()].filter(g=>g.profiles.length && g.info !== invalidGroup);
  const movableCount = ordered.length, invalid = groups.get(invalidGroup.key);
  if (invalid?.profiles.length) ordered.push(invalid);
  const credits = accountLayout === 'rows' && quotaStates.some(status => creditBadge(status));
  const relayBalance = accountLayout === 'rows' && quotaStates.some(status => status?.relay?.hasBalance);
  const summary = accountLayout === 'rows' && agent.id==='agy' && quotaStates.some(status => AccountPolicy.modelBucket(status,'claude'));
  grid.classList.toggle('has-credits', credits);
  grid.classList.toggle('has-model-summary', summary);
  grid.innerHTML = ordered.length ? ordered.map((group, index)=>{
    const { ws, shared, pro, windowCount } = group;
    const family = escapeHTML(group.info.key), label = escapeHTML(group.info.label);
    const collapsed = !searching && saved.collapsed.includes(group.info.key);
    const isInvalidGroup = group.info === invalidGroup;
    const now = Date.now();
    const relayGroup = family === '__relay__';
    const pending = collapsed && !isInvalidGroup && !relayGroup ? group.profiles.filter(p => !AccountPolicy.quotaConfirmed(profileStatus(agent,p), now, agent.id)).length : 0;
    const warning = `${pending} 个额度待确认`;
    const groupId = `account-group-${index}`;
    const movable = !searching && !isInvalidGroup && movableCount > 1;
    const columnHeads = relayGroup ? `<span>吞吐</span><span>缓存</span><span>已用</span>${relayBalance ? '<span>余额</span>' : ''}` : pro ? `<span>${shared && windowCount === 1 && ws.length ? escapeHTML(quotaWindowLabel(ws[0]))+' 剩余' : '周期额度 · 剩余'}</span><span>档位</span>` : shared && ws.length ? ws.map(w=>`<span${agent.id==='agy'?' data-tooltip="Gemini 剩余额度"':''}>${escapeHTML(quotaWindowLabel(w))} 剩余</span>`).join('') : '<span class="row-window-label">周期额度 · 剩余</span>';
    return `<section class="account-plan-group ${shared?'shared-windows':'mixed-windows'} ${pro&&windowCount>1?'pro-multi':''} ${relayGroup&&relayBalance?'has-relay-balance':''} ${collapsed?'is-collapsed':''}" data-family="${family}"${movable?' data-movable="true"':''}><div class="account-group-head">
      <h4><button type="button" class="account-group-toggle" data-action="toggleAccountGroup" data-family="${family}" aria-expanded="${!collapsed}" aria-controls="${groupId}" ${searching?'disabled':''}>${icon('chevron')}<span class="account-group-name" data-tooltip-overflow data-tooltip="${label}">${label}</span><span class="group-count">${group.profiles.length}</span></button>${pending ? `<button type="button" class="account-group-alert" data-action="toggleAccountGroup" data-family="${family}" aria-label="${label}：${warning}，展开查看" data-tooltip="${warning}">${icon('warning')}<span>${pending}</span></button>` : ''}</h4>
      ${accountLayout==='rows'?`<div class="row-column-head"><div class="row-window-head">${isInvalidGroup?'凭据状态':columnHeads}</div>${!isInvalidGroup&&summary?'<span class="row-model-head" data-tooltip="Claude / GPT 剩余额度">Claude / GPT</span>':''}${!isInvalidGroup&&!relayGroup&&credits?'<span class="row-credit-head">Credits</span>':''}</div><span class="row-action-head" aria-hidden="true"></span>`:''}</div><div class="account-group-body"><div class="account-group-body-inner"><div class="accounts-grid" id="${groupId}" role="list" ${collapsed?'hidden':''}>${group.profiles.map(p=>renderCardHTML(agent,p,isInvalidGroup,relayBalance)).join('')}</div></div></div></section>`;
  }).join('') : `<div class="empty-accounts-box"><div>${filter?'没有符合条件的项':'暂无备用项'}</div><div class="empty-accounts-sub">${filter?'试试其他关键词':'点击「+ 添加」录入新的登录或 API'}</div></div>`;
  sizeAccountRows(grid, agent, groups, pool, quotaStates);
  syncRefreshUi();
}
let policyGuideOpen = false;
function togglePolicyGuide() {
  policyGuideOpen = !policyGuideOpen;
  const body = $('policyGuideBody'), btn = $('btnTogglePolicyGuide');
  if (body) body.hidden = !policyGuideOpen;
  if (btn) {
    btn.setAttribute('aria-expanded', String(policyGuideOpen));
    btn.textContent = policyGuideOpen ? '收起说明 ▴' : '查看说明 ▾';
  }
}
function allExportableProfiles() {
  return agentsData.filter(a => agentEnabled(a.id))
    .flatMap(a => (a.profiles || []).map(p => ({ agent: a.id, profile: p.name })));
}
function settingsBackupSummary() {
  const parts = agentsData.filter(a => agentEnabled(a.id) && a.profiles?.length)
    .map(a => `${a.label}（${a.profiles.length}）`);
  return parts.length ? `将已保存的 ${parts.join('、')} 打包导出` : '暂无已保存账号';
}
function syncSettingsBackupRow() {
  const hint = $('fullBackupHint'), btn = $('btnExportAllBackup');
  if (!hint || !btn) return;
  hint.textContent = settingsBackupSummary();
  btn.disabled = !allExportableProfiles().length;
}
function renderSettings() {
  const preferences = [
    ['showResetTimes', '额度重置时间', [[true, '倒计时'], [false, '日期时间']]],
    ['openPrivateLogin', '无痕登录入口', [[true, '自动打开'], [false, '仅复制链接']]],
    ['passwordlessExport', '默认导出方式', [[false, '加密'], [true, '免密']]],
  ];
  const exportTotal = allExportableProfiles().length;
  $('workspaceContent').innerHTML = `<div class="settings-layout">
    <section class="settings-panel" aria-labelledby="preferencesTitle">
      <h3 id="preferencesTitle">偏好设置</h3><div class="settings-card settings-preferences">
        ${preferences.map(([name, label, options]) => `<div class="setting-row">
          <strong id="${name}Label">${label}</strong><div class="setting-options" role="radiogroup" aria-labelledby="${name}Label">
            ${options.map(([value, text]) => `<label><input type="radio" name="${name}" value="${value}" ${Boolean(settings[name]) === value ? 'checked' : ''}><span>${text}</span></label>`).join('')}
          </div></div>`).join('')}
      </div>
    </section>
    <section class="settings-panel" aria-labelledby="cleanupSettingsTitle">
      <h3 id="cleanupSettingsTitle">本机数据</h3><div class="settings-card setting-data-card">
        <div class="setting-cleanup">
          <div class="setting-copy"><strong>全平台账号备份</strong><span id="fullBackupHint">${escapeHTML(settingsBackupSummary())}</span></div>
          <button type="button" class="btn btn-sm" id="btnExportAllBackup" data-action="exportAllProfiles" aria-describedby="fullBackupHint"${exportTotal ? '' : ' disabled'}>${icon('export')}<span>导出全部</span></button>
        </div>
        <div class="setting-cleanup">
          <div class="setting-copy"><strong>Codex 本机账号数据</strong><span id="cleanupHint">与 AI 助手的对话，选择要清理的历史遗留账号和数据</span></div>
          <button type="button" class="btn btn-sm" data-action="copyCleanupPrompt" aria-label="复制 Codex 检查与清理指令" aria-describedby="cleanupHint">${icon('copy')}<span>复制指令</span></button>
        </div>
      </div>
    </section>
    <section class="settings-panel" aria-labelledby="policySettingsTitle">
      <h3 id="policySettingsTitle">平台规则与机制</h3><div class="settings-card setting-policy-card">
        <div class="setting-cleanup">
          <div class="setting-copy"><strong>官方使用边界与账号安全说明</strong><span id="policyGuideHint">常见风控诱因、主账号影响范围、AGS 本机做法与稳妥使用建议</span></div>
          <button type="button" class="btn btn-sm" id="btnTogglePolicyGuide" data-action="togglePolicyGuide" aria-expanded="${policyGuideOpen}" aria-controls="policyGuideBody" aria-describedby="policyGuideHint">${policyGuideOpen ? '收起说明 ▴' : '查看说明 ▾'}</button>
        </div>
        <div id="policyGuideBody" class="setting-policy-body" role="region" aria-labelledby="policySettingsTitle"${policyGuideOpen ? '' : ' hidden'}>
          <p><strong>官方常见风控范围：</strong>平台风控通常针对多人共用单人订阅、商业代充号池、第三方接口转发，以及短时间多号高频接力刷配额等异常行为；个人在本机正常切换自有账号、低频查看余量，一般不属于违规目标。</p>
          <p><strong>为什么切号仍可能受限：</strong>实际使用中，若前一个账号刚达到额度上限，紧接着换号在同一个长对话里继续高频发送请求，或网络与代理节点频繁剧烈跳变，较容易触发官方自动风控审查。</p>
          <p><strong>受限影响与本机安全性：</strong>AGS 不修改客户端、不伪造设备信息，凭据仅保存在本机，切换过程等同于客户端退出后重新登录。若个别账号在 Antigravity 出现访问受限（403），通常仅针对该开发工具本身，一般不会波及 Gmail、Google Drive 等主账号服务，可通过官方渠道核对或申诉；受限期间 AGS 会自动暂停该号后台刷新，减少无效请求。</p>
          <p><strong>日常稳妥使用建议：</strong>尽量避免短时间频繁来回切号；因额度用尽换号重开客户端后，建议新开对话继续工作；尽量保持常用网络节点稳定；备用账号较多时，自动刷新建议保持手动或设为 30 分钟以上（后台刷新也会自动错峰请求）。</p>
        </div>
      </div>
    </section>
    <section class="settings-panel" id="appUpdatePanel" aria-labelledby="appUpdateTitle">
    <h3 id="appUpdateTitle">应用与更新</h3><div class="settings-card app-update-card">
      <div class="app-update-heading">
        <div class="app-update-identity">
          <img class="app-update-mark" src="../assets/gate-mark.png" width="28" height="28" alt="">
          <div class="app-update-copy">
            <div class="app-update-name"><strong>AgentSwitcher</strong><span id="appUpdateVersion"></span><span class="settings-update-badge" id="appUpdateBadge" aria-hidden="true" hidden></span></div>
            <div class="app-update-status"><span id="appUpdateStatus" role="status"></span><button class="app-update-link" data-action="appUpdate" data-update-action="notes" aria-expanded="false" aria-controls="appUpdateNotes" hidden>更新说明 ▾</button><button class="app-update-link" data-action="appUpdate" data-update-action="check">检查新版</button></div>
          </div>
        </div>
        <div class="app-update-actions">
          <button class="btn btn-sm" data-action="appUpdate" data-update-action="download" disabled>下载安装包</button>
          <button class="btn btn-sm" data-action="appUpdate" data-update-action="cancel" hidden>取消下载</button>
          <button class="btn btn-sm" data-action="appUpdate" data-update-action="install" hidden>立即安装并重启</button>
        </div>
      </div>
      <div id="appUpdateProgress" class="app-update-progress" hidden><progress max="100" aria-label="安装包下载进度"></progress></div>
      <div id="appUpdateNotes" class="app-update-notes" role="region" aria-label="更新说明" hidden><p></p></div>
      <p id="appUpdateMessage" class="app-update-hint" role="status" hidden></p>
      <p id="appUpdateInstallHint" class="app-update-hint" hidden></p>
      <div class="app-update-footer"><div class="app-update-toggles"><label class="app-update-auto"><input id="autoCheckUpdates" type="checkbox">自动检查新版</label><label class="app-update-auto"><input id="autoDownloadUpdates" type="checkbox">自动下载更新</label></div><div class="app-update-actions">
        <button class="btn btn-sm" data-action="exportDiagnostics">导出故障报告</button><button class="btn btn-sm app-update-project" data-action="appUpdate" data-update-action="project">${icon('github')}<span>GitHub</span></button>
      </div></div>
    </div></section></div>`;
  updateAppUpdatePanel();
  readAppUpdateState();
}
async function readAppUpdateState(silent = false) {
  const revision = appUpdateRevision;
  try {
    const state = check(await window.api.getAppUpdateState?.());
    if (state && revision === appUpdateRevision) appUpdateState = state;
  } catch (error) { if (!silent) { appUpdateFeedback = error.message; appUpdateFeedbackError = true; } }
  updateAppUpdatePanel();
}
function updateAppUpdatePanel() {
  syncSettingsUpdateBadge();
  const panel = $('appUpdatePanel');
  if (!panel) return;
  const state = appUpdateState, release = state.release, updateKind = pendingAppUpdate(state), panelBadge = $('appUpdateBadge');
  if (updateKind) panel.dataset.updateState = updateKind; else delete panel.dataset.updateState;
  if (panelBadge) {
    panelBadge.hidden = !updateKind;
    panelBadge.textContent = updateBadgeText(updateKind);
    if (updateKind) panelBadge.dataset.state = updateKind; else delete panelBadge.dataset.state;
  }
  const busy = ['checking', 'downloading', 'verifying'].includes(state.status);
  const downloaded = state.status === 'downloaded';
  const available = !!release?.downloadable && ['available', 'error'].includes(state.status);
  const downloadFailed = state.status === 'error' && state.errorStage === 'download';
  const checkFailed = state.status === 'error' && !downloadFailed;
  const size = release?.size ? (release.size < 1048576 ? ` · ${Math.max(1, Math.round(release.size / 1024))} KB` : ` · ${Math.round(release.size / 1048576)} MB`) : '';
  const labels = { idle: '尚未检查新版', checking: '正在检查新版…', available: `新版 ${release?.version || ''}${size}`, current: '当前已是最新版本', unavailable: '暂未取得可用版本', error: '更新暂不可用', downloading: typeof state.progress === 'number' ? `正在下载 · ${Math.floor(state.progress)}%` : '准备下载…', verifying: '正在校验安装包…', downloaded: `${release?.version || ''} 安装包已下载` };
  $('appUpdateVersion').textContent = state.currentVersion || '正在读取版本…';
  $('appUpdateStatus').textContent = labels[state.status] || labels.unavailable;
  const message = appUpdateFeedback || (state.status === 'unavailable' ? '' : state.message) || '';
  $('appUpdateMessage').textContent = message === labels[state.status] ? '' : message;
  $('appUpdateMessage').hidden = !$('appUpdateMessage').textContent;
  $('appUpdateMessage').classList.toggle('app-update-error', appUpdateFeedbackError || state.status === 'error');
  const canShowNotes = !!release?.notes?.trim() && ['available', 'checking', 'error', 'downloaded'].includes(state.status);
  const notes = $('appUpdateNotes'), toggle = panel.querySelector('[data-update-action="notes"]');
  if (notes.dataset.version !== (release?.version || '') || !canShowNotes) notes.hidden = true;
  notes.dataset.version = release?.version || '';
  notes.querySelector('p').textContent = release?.notes || '';
  toggle.setAttribute('aria-expanded', String(!notes.hidden));
  toggle.textContent = notes.hidden ? '更新说明 ▾' : '收起说明 ▴';
  const visibility = { download: !downloaded && state.status !== 'downloading', cancel: state.status === 'downloading', install: downloaded, notes: canShowNotes, check: checkFailed || (!available && !downloaded && (!busy || state.status === 'checking')) };
  const focused = document.activeElement;
  for (const button of panel.querySelectorAll('[data-update-action]')) {
    const action = button.dataset.updateAction;
    button.hidden = visibility[action] === false;
    button.disabled = appUpdatePending.has(action) || (action === 'download' && !available) || (action === 'check' && busy);
    button.classList.toggle('btn-primary', (action === 'download' && available) || (action === 'install' && downloaded));
  }
  panel.querySelector('[data-update-action="download"]').textContent = downloadFailed ? '重新下载' : state.status === 'verifying' ? '正在校验…' : '下载安装包';
  $('appUpdateProgress').hidden = !['downloading', 'verifying'].includes(state.status);
  const progress = $('appUpdateProgress').querySelector('progress');
  if (typeof state.progress === 'number') progress.value = Math.max(0, Math.min(100, state.progress));
  else progress.removeAttribute('value');
  const manualInstall = state.installMode === 'open';
  panel.querySelector('[data-update-action="install"]').textContent = manualInstall ? '打开安装并退出' : '立即安装并重启';
  $('appUpdateInstallHint').hidden = !downloaded || !manualInstall;
  $('appUpdateInstallHint').textContent = manualInstall ? '将 AgentSwitcher 拖入「应用程序」替换，再重新打开。' : '';
  $('autoCheckUpdates').checked = state.autoCheck;
  $('autoCheckUpdates').disabled = appUpdatePending.has('auto');
  $('autoDownloadUpdates').checked = state.autoDownload !== false;
  $('autoDownloadUpdates').disabled = !state.autoCheck || appUpdatePending.has('auto') || appUpdatePending.has('autoDownload');
  if (focused?.hidden && panel.contains(focused)) panel.querySelector('.app-update-actions button:not([hidden]):not(:disabled)')?.focus();
}
async function handleAppUpdateAction(action, value) {
  if (action === 'notes') { $('appUpdateNotes').hidden = !$('appUpdateNotes').hidden; updateAppUpdatePanel(); return; }
  const requests = {
    check: () => window.api.checkAppUpdates(), download: () => window.api.downloadAppUpdate(),
    cancel: () => window.api.cancelAppUpdate(), install: () => window.api.installAppUpdate(),
    auto: () => window.api.setAutoUpdateCheck(value),
    autoDownload: () => window.api.setAutoUpdateDownload(value),
    project: () => window.api.openProjectPage(),
  };
  if (!requests[action] || appUpdatePending.has(action)) return;
  appUpdateFeedback = '';
  appUpdateFeedbackError = false;
  appUpdatePending.add(action);
  updateAppUpdatePanel();
  try {
    check(await requests[action]());
    await readAppUpdateState();
  } catch (error) { appUpdateFeedback = error.message; appUpdateFeedbackError = true; }
  finally { appUpdatePending.delete(action); updateAppUpdatePanel(); }
}
function setAccountLayout(layout) {
  accountLayout = layout === 'rows' ? 'rows' : 'cards';
  writeLayout('accountLayout', accountLayout);
  renderWorkbench();
  syncTray();
  document.querySelector(`.layout-toggle [data-layout="${accountLayout}"]`)?.focus();
}
function accountContextCard(id,name) {
  return [...document.querySelectorAll('[data-account-context]')].find(el=>el.dataset.agent===id&&el.dataset.profile===(name||''));
}
function showAccountDialog(dialog,origin) {
  dialog.classList.add('account-modal');
  dialog.accountOrigin=origin;
  let closing;
  dialog.dismissAccountDialog=(restoreFocus=true)=>{
    if(closing)return closing;
    dialog.style.setProperty('--dialog-close-opacity',getComputedStyle(dialog).opacity);
    dialog.style.setProperty('--backdrop-close-opacity',getComputedStyle(dialog,'::backdrop').opacity);
    dialog.dataset.closing='';
    dialog.inert=true;
    closing=(async()=>{
      const animations=dialog.getAnimations({subtree:true}).filter(a=>['account-dialog-out','account-backdrop-out'].includes(a.animationName));
      let timeout;
      await Promise.race([Promise.allSettled(animations.map(a=>a.finished)),new Promise(resolve=>{timeout=setTimeout(resolve,180);})]);
      clearTimeout(timeout);
      dialog.close();restoreToastLayer(dialog);dialog.remove();
      if(!restoreFocus)return;
      if(origin.keyboard){
        const target=origin.trigger?.isConnected?origin.trigger:accountContextCard(origin.id,origin.name);
        target?.focus({preventScroll:true});
        if(target===document.activeElement)target.dataset.keyboardFocus='';
      }else if(document.activeElement?.closest('[data-account-context]'))document.activeElement.blur();
    })();
    return closing;
  };
  dialog.querySelector('[data-close-dialog]')?.addEventListener('click',()=>dialog.dismissAccountDialog());
  dialog.addEventListener('cancel',event=>{event.preventDefault();dialog.dismissAccountDialog();});
  dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.dismissAccountDialog();}});
  if(!origin.keyboard)document.activeElement?.blur();
  document.body.append(dialog);dialog.showModal();return dialog;
}
function accountDialog(id,name,title,content,trigger) {
  const dialog=document.createElement('dialog');dialog.className='password-dialog account-detail-dialog';
  dialog.setAttribute('aria-label',title);
  dialog.innerHTML=`<div class="account-dialog-head"><strong>${escapeHTML(title)}</strong><button class="btn-icon-ghost" data-close-dialog aria-label="关闭">${icon('close')}</button></div><div class="account-dialog-body">${content}</div>`;
  return showAccountDialog(dialog,{id,name,trigger,keyboard:inputModality==='keyboard'});
}
function detailAccount(id,name) {
  const agent=agentsData.find(a=>a.id===id);
  const p=name?agent?.profiles.find(p=>p.name===name):agent?.profiles.find(p=>p.isActive)||
    (agent?.status.available?{name:'',meta:{label:agent.pendingSyncProfile?`${agent.pendingSyncProfile}（待应用新凭据）`:'当前登录（未保存）'},unsaved:true}:undefined);
  return {agent,p,status:p&&!p.unsaved?profileStatus(agent,p):agent?.status};
}
function accountDetailActions(id,p,status,dialog) {
  if (p.unsaved) return '';
  const name = p.name;
  if(dialog?.hasAttribute('data-delete-confirm')) {
    const preview=dialog.deletePreview, isRelay=!!status?.relay;
    const scope=preview?(isRelay?'仅从 AGS 移除此 API 记录。':'仅移除此账号的本机备份。'):'正在核对删除范围…';
    const logout=preview?.current?`<label class="delete-logout-choice"><input type="checkbox" data-delete-logout ${dialog.deleteLogout?'checked':''} ${preview.logoutUnsupported?'disabled':''}>${isRelay?'同时清除当前客户端 API 配置':'同时退出当前客户端登录'}</label>${preview.logoutUnsupported?`<span>${escapeHTML(preview.logoutUnsupported)}</span>`:''}`:'';
    const retained=dialog.deleteLogout?'客户端历史记录和项目文件将保留。':(isRelay?'客户端当前 API 配置、历史记录和项目文件将保留。':'客户端登录、历史记录和项目文件将保留。');
    return `<div class="detail-delete-confirm" role="group" aria-label="删除确认"><p>从 AGS 移除「${escapeHTML(p.meta.label||p.name)}」？</p><span>${dialog.dataset.deleteError&&!preview?'未能取得删除范围，请重新核对。':scope}</span>${logout}<span class="delete-retained">${retained}</span>${dialog.dataset.deleteError?`<p class="detail-delete-error" role="alert">${escapeHTML(dialog.dataset.deleteError)}</p>`:''}<div class="detail-actions">${button('cancelDeleteProfile','取消',id,name)}${dialog.dataset.deleteError?button('handleDeleteProfile','重新核对',id,name):''}${button('confirmDeleteProfile',dialog.deleteLogout?(isRelay?'清除并移除':'退出并移除'):'从 AGS 移除',id,name,'btn btn-danger',!preview)}</div></div>`;
  }
  const update = canUpdateCredentials(p, status) ? button('openCredentialUpdate', '更新凭据', id, name, 'btn btn-sm btn-brand-soft') : '';
  return `<div class="detail-actions account-actions">${button('handleDeleteProfile',`${icon('delete')}<span>删除</span>`,id,name,'btn detail-account-action btn-delete-account')}${button('handleExportProfile',`${icon('export')}<span>导出</span>`,id,name,'btn detail-account-action')}${update}</div>`;
}
function accountDetailStatus(status, id) {
  const unavailable = status?.available === false;
  const expired = !unavailable && canUpdateCredentials(null, status);
  const restricted = !unavailable && !expired && AccountPolicy.isAccessRestricted(status);
  const baseTitle = unavailable ? '凭据不可用' : expired ? '凭据失效' : status?.state === 'error' ? (AccountPolicy.errorLabel(status, id) || '查询失败') : '';
  const title = restricted && baseTitle ? `${baseTitle} · 已暂停自动刷新` : baseTitle;
  const tone = unavailable || expired ? 'is-expired' : restricted ? 'is-restricted' : 'is-warning';
  const row = title ? `<div class="detail-status-row"><span class="detail-status ${tone}">${icon('warning')}${title}</span>${status?.quota?'<span class="detail-history-label">上次额度</span>':''}</div>` : '';
  let note = status?.extra;
  if (!title && !note) {
    const missing = AccountPolicy.quotaSlots(status, id).filter(w => !Number.isFinite(w.usedPercent));
    if (missing.length) note = `${missing.map(w => w.windowMins === 10080 ? '周' : quotaWindowLabel(w)).join('、')}额度未提供`;
  }
  return row + (note && note !== baseTitle && note !== title ? `<p class="detail-note detail-status-note${restricted?' is-restricted':''}">${escapeHTML(note)}</p>` : '');
}
function accountExpiryRow(id,p,agent,dialog) {
  const sub=profileSubscription(agent, p);
  if(sub.free) {
    if(dialog){delete dialog.dataset.editingExpiry;delete dialog.expiryDraftDate;delete dialog.expiryDraftPerpetual;}
    return '';
  }
  if(p.unsaved) return sub.unset?'':`<div class="account-detail-line account-expiry-line"><span>到期</span><span class="account-expiry-value">${expiryPill(sub.detailTag)}<b>${escapeHTML(sub.detailDate)}</b></span></div>`;
  const name=p.name;
  if(dialog?.hasAttribute('data-editing-expiry')) {
    const date = dialog.expiryDraftDate ?? sub.defaultExpiresAt;
    const perpetual = !!dialog.expiryDraftPerpetual;
    const account = `data-agent="${escapeHTML(id)}" data-profile="${escapeHTML(name)}"`;
    return `<div class="account-detail-line account-expiry-line is-editing"><span>到期</span><div class="account-expiry-editor">
      <input type="date" class="account-expiry-input" value="${escapeHTML(date)}" ${perpetual?'disabled':''} ${sub.hasManual?'title="清空日期后保存可取消手动设置"':'required'} aria-label="到期日期">
      <button type="button" class="account-perpetual-btn" data-action="toggleExpiryPerpetual" ${account} aria-pressed="${perpetual}">长期</button>
      <button type="button" class="btn-icon-ghost account-expiry-save" data-action="saveProfileExpiry" ${account} aria-label="保存到期设置">${icon('check')}</button>
      <button type="button" class="btn-icon-ghost" data-action="cancelProfileExpiry" ${account} aria-label="取消修改">${icon('close')}</button>
    </div></div>`;
  }
  return `<div class="account-detail-line account-expiry-line"><span>到期</span><span class="account-expiry-value">${expiryPill(sub.detailTag)}<b class="${sub.unset?'is-unset':''}">${escapeHTML(sub.detailDate)}</b><button type="button" class="btn-icon-ghost account-expiry-edit-btn" data-action="editProfileExpiry" data-agent="${escapeHTML(id)}" data-profile="${escapeHTML(name)}" aria-label="设置到期时间">${icon('edit')}</button></span></div>`;
}
function accountDetailsContent(id,name,dialog) {
  const {agent,p,status}=detailAccount(id,name);if(!p)return '<p class="detail-note">此账号已移除。</p>';
  if (status?.relay) return relayDetails(status.relay, p, dialog, id) + accountDetailActions(id,p,status,dialog);
  const savedPlan=knownPlan(status);
  const plan=savedPlan?(id==='agy'?escapeHTML(savedPlan):planLabel(status,'',id)):'未取得';
  const expiry=accountExpiryRow(id,p,agent,dialog);
  if (!hasQuota(agent)) return `<p class="account-dialog-email">${escapeHTML(p.meta.email||status?.account||'账号信息未识别')}</p>${savedPlan?`<div class="account-detail-line"><span>套餐</span><b>${plan}</b></div>`:''}${expiry}${agent?.switchUnsupported?'<p class="detail-note provider-detail-note">可重命名、导出或从本机移除这份备份。</p>':''}${accountDetailActions(id,p,status,dialog)}`;
  const credit=creditInfo(status, !!(p.isActive || p.unsaved)),email=p.meta.email||status?.account||'未取得';
  const refresh=button('refreshSelected',icon('restart'),id,name,'btn-icon-ghost detail-refresh').replace('<button ','<button data-refresh-account data-tooltip-instant data-tooltip="刷新额度" aria-label="刷新额度" ');
  return `<p class="account-dialog-email">${escapeHTML(email)}</p><div class="account-detail-line"><span>套餐</span><b>${plan}</b></div>${expiry}${id==='codex'||credit?`<div class="account-detail-line"><span>Credits</span><b>${escapeHTML(credit?.balance??'未取得')}</b></div>`:''}<div class="detail-quota-list">${accountDetailStatus(status,id)}${(id==='agy'?(status?.quota?.buckets||[]).flatMap(bucket=>bucket.windows.map(w=>({...w,model:bucket.label}))):windows(status)).map(w=>`<div class="account-detail-line"><span>${escapeHTML(w.model?`${w.model} · ${quotaWindowLabel(w)}`:quotaWindowLabel(w))} 剩余</span><b>${escapeHTML(AccountPolicy.quotaWindowView(w).text)}</b><span>${Number.isFinite(w.resetsAt)?AccountPolicy.resetText(w.resetsAt):'重置时间未提供'}</span></div>`).join('')}</div><div class="detail-update-row"><span>${status?.fetchedAt?'上次更新：':''}${escapeHTML(time(status?.fetchedAt))}</span>${refresh}</div>${accountDetailActions(id,p,status,dialog)}`;
}
function updateAccountDetails() {
  document.querySelectorAll('dialog[data-account-details]:not([data-closing])').forEach(dialog=>{
    if(dialog.hasAttribute('data-deleting')||dialog.hasAttribute('data-saving-expiry'))return;
    const relayEdit = dialog.querySelector('.relay-edit');
    const relayField = dialog.querySelector('.relay-search');
    const claudeSlotInput = document.activeElement?.dataset?.claudeSlot && dialog.contains(document.activeElement) ? document.activeElement : null;
    const modelScroll = dialog.querySelector('.model-scroll-box')?.scrollTop ?? 0;
    const starFocus = dialog.contains(document.activeElement) ? document.activeElement.dataset?.starModel : null;
    const refocus = document.activeElement === relayField || relayEdit?.contains(document.activeElement) || claudeSlotInput ? document.activeElement : null;
    const expiryInput=dialog.querySelector('.account-expiry-input');
    const focusExpiryInput=dialog.contains(document.activeElement)&&document.activeElement===expiryInput;
    const activeBtn = dialog.contains(document.activeElement) && document.activeElement.dataset?.action ? document.activeElement : null;
    const focusSpec = activeBtn ? {
      action: activeBtn.dataset.action,
      field: activeBtn.dataset.field || '',
      slot: activeBtn.dataset.slot || '',
      inLine: !!activeBtn.closest('.relay-line'),
    } : null;
    const focusLogout=dialog.contains(document.activeElement)&&document.activeElement.matches('[data-delete-logout]');
    dialog.querySelector('.account-dialog-body').innerHTML=accountDetailsContent(dialog.dataset.agent,dialog.dataset.profile,dialog);
    // A partially entered native date has an empty .value. Keep its edit state across status updates.
    if(relayEdit)dialog.querySelector('.relay-edit')?.replaceWith(relayEdit);
    if(relayField && (dialog.relayExpanded ?? true)) dialog.querySelector('.relay-search')?.replaceWith(relayField);
    if(claudeSlotInput)dialog.querySelector(`[data-claude-slot="${claudeSlotInput.dataset.claudeSlot}"]`)?.replaceWith(claudeSlotInput);
    const nextModelBox = dialog.querySelector('.model-scroll-box');
    if (nextModelBox) nextModelBox.scrollTop = modelScroll;
    refocus?.focus({preventScroll:true});
    if(expiryInput)dialog.querySelector('.account-expiry-input')?.replaceWith(expiryInput);
    if(focusExpiryInput)expiryInput.focus({preventScroll:true});
    else if(starFocus)[...dialog.querySelectorAll('[data-star-model]')].find(el=>el.dataset.starModel===starFocus)?.focus({preventScroll:true});
    else if(focusSpec)[...dialog.querySelectorAll('[data-action]')].find(el=>
      el.dataset.action===focusSpec.action &&
      (el.dataset.field||'')===focusSpec.field &&
      (el.dataset.slot||'')===focusSpec.slot &&
      !!el.closest('.relay-line')===focusSpec.inLine)?.focus({preventScroll:true});
    if(focusLogout)dialog.querySelector('[data-delete-logout]')?.focus({preventScroll:true});
  });
  syncRefreshUi();
}
function openAccountDetails(id,name,trigger) {
  closeRefreshPopover();
  const {p,status}=detailAccount(id,name);if(!p)return;
  const dialog=accountDialog(id,name,p.meta.label||p.name,accountDetailsContent(id,name),trigger);
  dialog.dataset.accountDetails='';dialog.dataset.agent=id;dialog.dataset.profile=name||'';
  if(!p.unsaved) {
    installAccountNameEditor(dialog);
    if(status?.relay) dialog.querySelector('.account-name-display').insertAdjacentHTML('beforeend',relayBadge());
    dialog.addEventListener('keydown',event=>{
      if(event.key==='Escape'&&dialog.relayEditing){event.preventDefault();event.stopPropagation();dialog.relayEditing=false;updateAccountDetails();return;}
      if(event.key==='Escape'&&dialog.hasAttribute('data-editing-expiry')){event.preventDefault();event.stopPropagation();cancelProfileExpiry(dialog.dataset.agent,dialog.dataset.profile,dialog);}
    });
    dialog.addEventListener('cancel',event=>{
      if(dialog.relayEditing){event.preventDefault();event.stopImmediatePropagation();dialog.relayEditing=false;updateAccountDetails();return;}
      if(dialog.hasAttribute('data-editing-expiry')){event.preventDefault();event.stopImmediatePropagation();cancelProfileExpiry(dialog.dataset.agent,dialog.dataset.profile,dialog);}
    },{capture:true});
  }
  syncRefreshUi();
}
function openResetCards(id,name,trigger) {
  const {p,status}=detailAccount(id,name),summary=status?.quota?.resetCredits;if(!summary)return;
  const details=summary.credits;
  accountDialog(id,name,`重置卡 ${summary.availableCount} 张`,`<p class="account-dialog-email">${escapeHTML(p?.meta?.label||name||status?.account||'当前账号')}</p>${details?.length?details.map(c=>`<div class="reset-credit-detail"><strong>${escapeHTML(c.title||'额度重置卡')}</strong>${c.description?`<p>${escapeHTML(c.description)}</p>`:''}<p>${c.expiresAt===null?'无到期时间':Number.isFinite(c.expiresAt)?`${AccountPolicy.resetText(c.expiresAt)} 到期`:'有效期未提供'}${c.status==='redeeming'?' · 正在处理':c.status==='redeemed'?' · 已使用':''}</p></div>`).join(''):'<p class="detail-note">已取得张数，适用范围和有效期待刷新。</p>'}${details&&details.length<summary.availableCount?'<p class="detail-note">其余重置卡详情待刷新。</p>':''}<p class="detail-note">使用重置卡请在 Codex 客户端操作。</p>`,trigger);
}
function startSelection() { selecting = true; exportSelection.clear(); renderWorkbench(); }
function endSelection() { if (!selecting && !exportSelection.size) return; selecting = false; exportSelection.clear(); renderWorkbench(); }
function syncSelectionDom() {
  const agent = agentsData.find(a => a.id === currentTab);
  if (!agent || !selecting) return;
  const allSelected = agent.profiles.length > 0 && agent.profiles.every(p => exportSelection.has(profileKey(agent.id, p.name)));
  const badge = document.querySelector('.matrix-title .pool-badge');
  if (badge) badge.textContent = `已选 ${exportSelection.size}`;
  const selectAllBtn = document.querySelector('[data-action="selectAllExport"]');
  if (selectAllBtn) selectAllBtn.textContent = allSelected ? '取消全选' : `全选全部 ${agent.profiles.length} 个`;
  for (const action of ['handleDeleteSelected', 'exportSelected']) {
    const btn = document.querySelector(`[data-action="${action}"]`);
    if (btn) btn.disabled = !exportSelection.size;
  }
  document.querySelectorAll('.active-session-card.selectable[data-profile]').forEach(card => {
    const checked = exportSelection.has(profileKey(card.dataset.agent, card.dataset.profile));
    card.classList.toggle('is-selected', checked);
    card.setAttribute('aria-pressed', String(checked));
    const checkEl = card.querySelector('.selection-check');
    if (checkEl) { checkEl.classList.toggle('checked', checked); checkEl.textContent = checked ? '✓' : ''; }
  });
  document.querySelectorAll('#accountGrid .account-card.selectable[data-profile]').forEach(card => {
    const checked = exportSelection.has(profileKey(card.dataset.agent, card.dataset.profile));
    card.classList.toggle('is-selected', checked);
    const input = card.querySelector('.account-select');
    if (input) input.checked = checked;
  });
}
function toggleExport(id, name, trigger) {
  const key = profileKey(id, name);
  if (exportSelection.has(key)) exportSelection.delete(key); else exportSelection.add(key);
  syncSelectionDom();
  if (trigger && trigger.tabIndex >= 0 && document.activeElement !== trigger) trigger.focus({ preventScroll: true });
}
function selectAllExport() {
  const agent = agentsData.find(a => a.id === currentTab);
  const allProfiles = agent.profiles;
  const allSelected = allProfiles.length > 0 && allProfiles.every(p => exportSelection.has(profileKey(agent.id, p.name)));
  if (allSelected) allProfiles.forEach(p => exportSelection.delete(profileKey(agent.id, p.name)));
  else allProfiles.forEach(p => exportSelection.add(profileKey(agent.id, p.name)));
  syncSelectionDom();
}
function exportSuccessToast(mode, count, singleName) {
  if (singleName) return mode === 'rt' ? `已导出 ${singleName} 的 RT` : `已${mode === 'plain' ? '免密' : '加密'}导出 ${singleName}`;
  return mode === 'rt' ? `已导出 ${count} 个 RT` : `已${mode === 'plain' ? '免密' : '加密'}导出 ${count} 个账号`;
}
async function exportSelected() {
  const items = [...exportSelection].map(key => { const [agent, profile] = key.split('/'); return { agent, profile }; });
  const choice = await askPassword(items); if (!choice) return;
  const result = check(await window.api.exportProfiles(items, choice));
  if (!result.canceled) { showToast(exportSuccessToast(choice.mode, result.count)); endSelection(); }
}
async function exportAllProfiles() {
  const items = allExportableProfiles();
  if (!items.length) return;
  const choice = await askPassword(items); if (!choice) return;
  const result = check(await window.api.exportProfiles(items, choice));
  if (!result.canceled) showToast(exportSuccessToast(choice.mode, result.count));
}

async function loadStatus(silent = false, readDashboard = window.api.getStatus) {
  if (loading) return loading;
  clearTimeout(statusRetryTimer);
  if (!agentsData.length && !statusRetryAt) initialStatusRetried = false;
  loading = (async () => {
    agentsData = check(await readDashboard());
    statusRetryAt = 0;
    statusLoadError = '';
    initialStatusRetried = false;
    syncTray(true);
    agentsData.forEach(a => { $(`badge-count-${a.id}`).textContent = a.profiles.length; $(`logo-nav-${a.id}`).innerHTML = agentLogo(a.id, 'sidebar'); });
    syncSidebarLabels();
    if ($('saveModalOverlay')?.open) {
      const currentSelected = selectedAddPlatform() || activeDialog.agent || currentTab;
      $('modalPlatformSelect').innerHTML = platformOptions(agentsData, currentSelected);
      if (!activeDialog.agent) { activeDialog.agent = currentSelected; pollLocalAccount(); }
    }
    renderWorkbench();
    updateAccountDetails();
    scheduleQuotaRefresh();
  })().catch(error => {
    const shouldAutoRetry = !agentsData.length && !initialStatusRetried;
    statusRetryAt = Date.now() + (!agentsData.length ? (shouldAutoRetry ? 5000 : 0) : 60000);
    statusLoadError = error?.message || '';
    syncTray(true);
    if (!agentsData.length) {
      renderWorkbench();
      if (shouldAutoRetry) {
        initialStatusRetried = true;
        statusRetryTimer = setTimeout(() => { if (!agentsData.length) void loadStatus(true, readDashboard); }, 5000);
      }
    }
    if (!silent) showToast(error.message, 'error');
    scheduleQuotaRefresh();
  }).finally(() => { loading = null; });
  return loading;
}
function isUserOperating() {
  return refreshPopoverOpen || switchingAccount || selecting || !!groupDragState || !!marqueeState ||
    !!document.querySelector('dialog[open]:not([data-account-details])');
}
function scheduleQuotaRefresh() {
  clearTimeout(quotaRefreshTimer);
  if (!canAutoRefresh() || !agentsData.length) return;
  if (isUserOperating()) {
    quotaRefreshTimer = setTimeout(scheduleQuotaRefresh, 3000);
    return;
  }
  if (statusRetryAt) {
    // Refresh the local deadlines before scheduling queries from a stale dashboard.
    quotaRefreshTimer = setTimeout(resumeQuotaRefresh, Math.max(0, statusRetryAt - Date.now()));
    return;
  }
  const targets = agentsData.filter(a => hasQuota(a) && !refreshBatches.has(a.id)).flatMap(a => refreshTargets(a));
  const deadline = Math.min(...targets.filter(t=>!refreshQueue.get(t.key)).map(t=>t.deadline));
  if (!Number.isFinite(deadline)) return;
  const settleWait = window.refreshTestApi && !window.refreshTestApi.staggerEnabled?.() ? 0 : switchSettleUntil - Date.now();
  quotaRefreshTimer = setTimeout(() => refreshAll(), Math.min(2147483647, Math.max(1000, deadline - Date.now(), settleWait)));
}
function refreshKey(id, profile) {
  const agent=agentsData.find(a=>a.id===id);
  return JSON.stringify([id, profile || agent?.profiles.find(p=>p.isActive)?.name || null]);
}
function probesRelay(source) {
  return source === 'manual' || source === 'detail' || source === 'tray';
}
function refreshTargets(agent, source = 'automatic', pool = sortedProfiles(agent)) {
  const active = agent.profiles.find(p => p.isActive);
  const targets = [];
  const add = (profile, live, record) => {
    const saved = profile?.meta.snapshot;
    const status = live ? agent.status : saved;
    const localScan = !!status?.relay && !probesRelay(source);
    if (localScan && !live) return;
    if ((!localScan && status?.relay?.needsKey) || saved?.available === false || ['signed-out','unsupported'].includes(status?.state) || credentialsExpired(status) || AccountPolicy.isAccessRestricted(status)) return;
    const key = JSON.stringify([agent.id, profile?.name || null]);
    const failed = refreshFailedAt.get(key);
    const retryAt = failed === undefined ? 0 : failed + agent.refreshPeriods[live ? 'live' : 'spare'];
    targets.push({key, id:agent.id, profile:profile?.name, live, localScan,
      deadline:Math.max(record.refreshAt ?? 0, retryAt), hotRefreshAt:Math.max(record.hotRefreshAt ?? Infinity, retryAt),
      switchable:!agent.switchUnsupported && !canUpdateCredentials(profile, status)});
  };
  if (active || agent.status.available) add(active, true, agent);
  for (const profile of pool) add(profile, false, profile);
  return targets;
}
function syncRefreshUi() {
  syncTray();
  const supportsQuota = hasQuota(agentsData.find(a=>a.id===currentTab));
  const batch = supportsQuota && refreshBatches.get(currentTab);
  const manual = batch?.manual?.size;
  $('refreshIcon')?.classList.toggle('spin',!!batch?.showProgress);
  if($('btnRefresh')){
    const waitingInitial = !agentsData.length && !statusRetryAt;
    $('btnRefresh').disabled = waitingInitial || !!manual;
    $('btnRefresh').setAttribute('aria-busy',String(!!batch?.showProgress));
    $('refreshLabel').textContent = !supportsQuota && agentsData.length ? '刷新' : batch?.showProgress ? `刷新中 ${batch.completed}/${batch.requests.size}` : '刷新全部';
  }
  document.querySelectorAll('[data-refresh-account]').forEach(el=>{
    const job=refreshQueue.get(refreshKey(el.dataset.agent,el.dataset.profile));
    el.disabled=!!el.closest('[data-deleting]')||job?.state==='running';
    el.dataset.refreshState=job?.state||'';
    el.setAttribute('aria-busy',String(!!job));
    const label=job?.state==='running'?'刷新中…':job?.state==='queued'?'等待刷新…':'刷新额度';
    el.setAttribute('aria-label',label);el.dataset.tooltip=label;
    el.querySelector('svg')?.classList.toggle('spin',job?.state==='running');
  });
  document.querySelectorAll('[data-action=refreshRelay]').forEach(button => {
    const {agent = 'codex', profile} = button.closest('[data-account-details]').dataset;
    setRelayProbeBusy(button, !!refreshQueue.get(requestKey(agent, profile, 'manual')));
  });
  scheduleQuotaRefresh();
}
function canAutoRefresh(payload) {
  if (!quotaInitialized || quotaPaused) return false;
  if (payload) {
    // A queued scan can lose its live slot while another account is switching in.
    const {p,status} = detailAccount(payload.id, payload.profile);
    if (payload.profile && status?.relay && !p?.isActive) return false;
    return accountRefreshInterval(payload.id, payload.profile) !== 'manual';
  }
  return settings.liveRefreshInterval !== 'manual' || settings.spareRefreshInterval !== 'manual';
}
const refreshQueue = new AccountRefreshQueue({
  serialGroup: ({id}) => id === 'agy' ? id : undefined,
  staggerMs: job => {
    if (job.payload?.localScan || job.payload?.source === 'detail') return 0;
    if (window.refreshTestApi && !window.refreshTestApi.staggerEnabled?.()) return 0;
    return job.automatic ? 3000 + Math.floor(Math.random() * 5001) : 300 + Math.floor(Math.random() * 501);
  },
  canAutoRefresh,
  onChange:syncRefreshUi,
  run:async ({id,profile,source},force)=>{
    const key=refreshKey(id,profile);
    const startingAgent = agentsData.find(a=>a.id===id);
    if (!hasQuota(startingAgent)) return { skipped: true };
    const startingSnapshot = profile ? startingAgent?.profiles.find(p=>p.name===profile)?.meta.snapshot : startingAgent?.status;
    try {
      const result=check(await window.api.refreshAccount(id,profile,force,source));
      if (result.skipped) return result;
      const reusedCache = Boolean(result.checkedAt && startingSnapshot?.checkedAt && result.checkedAt === startingSnapshot.checkedAt);
      const batch = refreshBatches.get(id);
      const agent = agentsData.find(a=>a.id===id);
      refreshFailedAt.delete(key);
      if (!batch) {
        await loadStatus(source === 'automatic' || source === 'on-open');
      } else if (agent) {
        const saved = agent.profiles.find(p => p.name === profile);
        if (startingAgent !== agent) {
          const revision = (profile ? saved?.meta.snapshot : agent.status)?.credentialRevision;
          if (!revision || (revision !== startingSnapshot?.credentialRevision && revision !== result.credentialRevision)) return reusedCache ? { ...result, reusedCache } : result;
        }
        if (saved) saved.meta.snapshot = result;
        if ((!profile && !agent.active) || saved?.isActive) agent.status = result;
        syncTray(true);
        updateAccountDetails();
        if (currentTab === id && !batch.frame) {
          batch.frame = requestAnimationFrame(() => {
            batch.frame = 0;
            if (refreshBatches.get(id) === batch && currentTab === id) renderWorkbench();
          });
        }
      }
      return reusedCache ? { ...result, reusedCache } : result;
    } catch(error) {
      // IPC / file errors have no saved checkedAt from which to calculate backoff.
      refreshFailedAt.set(key,Date.now());
      throw error;
    }
  },
});
// A running local scan must not consume a later explicit request to contact a relay.
function requestKey(id,profile,source) {
  const key = refreshKey(id,profile);
  return probesRelay(source) && detailAccount(id,profile).status?.relay ? key + ':probe' : key;
}
function requestRefresh(id,profile,force,priority,source = 'automatic') {
  const resolved=profile||agentsData.find(a=>a.id===id)?.profiles.find(p=>p.isActive)?.name;
  const localScan = !probesRelay(source) && !!detailAccount(id,resolved).status?.relay;
  return refreshQueue.request(requestKey(id,resolved,source),{id,profile:resolved,source,localScan},{force,priority,automatic:source === 'automatic' || source === 'on-open'});
}
function detailRefreshShortError(result, id) {
  const title = result.available === false ? '凭据不可用'
    : canUpdateCredentials(null, result) ? '凭据失效'
    : result.state === 'error' ? (AccountPolicy.errorLabel(result, id) || '查询失败') : '';
  return title ? (title === '查询失败' ? '刷新失败' : `刷新失败：${title}`) : '';
}
async function refreshSelected(id = currentTab, profile, force = true, trigger, source = 'detail') {
  if (!hasQuota(agentsData.find(a=>a.id===id))) { await loadStatus(); return; }
  const restoreFocus=trigger?.matches(':focus-visible');
  const previousCheckedAt=detailAccount(id,profile).status?.checkedAt;
  let result;
  try { result=await requestRefresh(id,profile,force || accountRefreshInterval(id, profile) === 'manual',4,source); }
  finally {
    if(restoreFocus&&document.activeElement===document.body)[...document.querySelectorAll('[data-refresh-account]')].find(el=>refreshKey(el.dataset.agent,el.dataset.profile)===refreshKey(id,profile))?.focus({preventScroll:true});
  }
  const resolvedProfile = profile || agentsData.find(a => a.id === id)?.profiles.find(p => p.isActive)?.name || '';
  const detailDialog = document.querySelector('dialog[data-account-details][open]:not([data-closing])');
  const sameDetailOpen = !!detailDialog && detailDialog.dataset.agent === id &&
    ((detailDialog.dataset.profile || '') === (profile || '') || (detailDialog.dataset.profile || '') === resolvedProfile);
  if (result.relay) {
    const r = result.relay;
    if (r.detail || r.probeError) {
      const text = sameDetailOpen && r.probeError ? `测速失败：${r.probeError}` : (r.detail || r.probeError);
      showToast(text, r.probeError ? 'error' : 'ok');
    }
    else if (force && source === 'detail') showToast(r.latencyMs ? `连接正常（${r.latencyMs}ms）` : '已同步 API 状态');
    return;
  }
  if(force&&!result.skipped){
    if(result.state==='ok')showToast(result.checkedAt&&result.checkedAt===previousCheckedAt?'已使用最近查询结果':'账号额度已刷新');
    else {
      const shortError = sameDetailOpen ? detailRefreshShortError(result, id) : '';
      showToast(shortError || result.extra || stateLabels[result.state] || '未取得额度', result.state==='error'?'error':'warn');
    }
  }
}
function runRefreshBatch(agentId, entries) {
  if (!entries.length) return Promise.resolve();
  let batch = refreshBatches.get(agentId);
  if (!batch) {
    batch = {requests:new Map(), manual:new Set(), completed:0};
    refreshBatches.set(agentId, batch);
  }
  batch.showProgress ||= entries.some(e => !e.localScan);
  for (const e of entries) {
    const key = requestKey(e.id, e.profile, e.source);
    if (e.reportManual) batch.manual.add(key);
    // Completed rows stay in the pass; queued rows can be promoted by a later foreground action.
    if (batch.requests.has(key) && !refreshQueue.get(key)) continue;
    const request = requestRefresh(e.id, e.profile, e.force, e.priority, e.source);
    if (!batch.requests.has(key)) batch.requests.set(key, request.then(result => ({result}), error => ({error}))
      .then(outcome => { batch.completed++; syncRefreshUi(); return outcome; }));
  }
  if (!batch.promise) batch.promise = Promise.resolve().then(async () => {
    let count, outcomes;
    do {
      do {
        count = batch.requests.size;
        outcomes = await Promise.all(batch.requests.values());
      } while (batch.requests.size !== count);
      if (outcomes.some(o => !o.result?.skipped)) {
        if (loading) await loading;
        await loadStatus(!batch.manual.size);
      }
    } while (batch.requests.size !== count);
    if (batch.manual.size) {
      const done = (await Promise.all([...batch.manual].map(key => batch.requests.get(key)))).filter(o => !o.result?.skipped);
      const failedItems = done.filter(o => o.error || o.result?.relay?.probeError || o.result?.state !== 'ok');
      const failed = failedItems.length;
      if (done.length) {
        let detail = '';
        if (failed) {
          const counts = new Map();
          for (const item of failedItems) {
            const r = item.result;
            const label = item.error ? '查询失败' : r?.available === false ? '凭据不可用' : canUpdateCredentials(null, r) ? '凭据失效'
              : r?.relay?.probeError || AccountPolicy.errorLabel(r, agentId)
              || AccountPolicy.unverifiedLabel(r) || stateLabels[r?.state] || '未取得额度';
            counts.set(label, (counts.get(label) || 0) + 1);
          }
          if (counts.size === 1) {
            const [[only]] = counts;
            const singleExtra = failedItems.length === 1 && failedItems[0].result?.extra;
            const hints = { 网络异常: '网络异常，请检查网络或代理', 接口限流: '接口限流，请稍后重试', 凭据失效: '凭据失效，请更新凭据', 服务暂忙: '官方服务暂忙，请稍后重试', 访问受限: '官方返回访问受限', 订阅受限: '订阅或工作区受限',
              待客户端续期: singleExtra || '等待客户端更新登录状态，请稍后刷新', 来源待确认: singleExtra || '无法确认全部登录来源，请检查登录存储' };
            const tag = !hints[only] && /（((?:RPC|HTTP|退出码)\s*[^）]+)）/.exec(failedItems[0].result?.extra || '')?.[1];
            detail = `（${hints[only] || (tag ? `${only} · ${tag}` : only)}）`;
          } else {
            detail = `（${[...counts].map(([k, n]) => `${n} 个${k}`).join('，')}）`;
          }
        }
        const failedAction = failedItems.some(o => o.result?.relay) ? '刷新失败' : '未取得新额度';
        showToast(failed ? `已检查 ${done.length} 项，${failed} 个${failedAction}${detail}` : `已检查 ${done.length} 项`, failed ? 'warn' : 'ok');
      }
    }
  }).finally(() => {
    cancelAnimationFrame(batch.frame);
    refreshBatches.delete(agentId);
    syncRefreshUi();
  });
  syncRefreshUi();
  return batch.promise;
}
function refreshAll(force = false, platform = currentTab, source = force ? 'manual' : 'automatic') {
  if (!force && (!canAutoRefresh() || statusRetryAt || isUserOperating())) return Promise.resolve();
  const hot = source === 'on-open';
  const agents = agentsData.filter(a => hasQuota(a) && ((!force && !hot) || a.id === platform));
  return Promise.all(agents.map(agent => {
    let targets = refreshTargets(agent, source);
    if (hot) {
      const candidates = targets.filter(t => !t.live && t.switchable && Number.isFinite(t.hotRefreshAt));
      targets = targets.filter(t => t.live).concat(candidates.slice(0, 4));
    }
    if (!force) targets = targets.filter(t => canAutoRefresh(t) && (hot ? t.hotRefreshAt : t.deadline) <= Date.now());
    if (!targets.length) {
      if (force && source === 'manual') {
        const statuses = [...(agent.status?.available || (agent.status?.state && agent.status.state !== 'signed-out') ? [agent.status] : []),
          ...agent.profiles.map(p => p.meta?.snapshot)];
        const hasExpired = statuses.some(s => credentialsExpired(s));
        const hasRestricted = statuses.some(s => AccountPolicy.isAccessRestricted(s));
        const hasUnavailable = statuses.some(s => s?.available === false);
        const hasExternalKey = statuses.some(s => s?.relay?.needsKey);
        const msg = hasExpired && hasRestricted ? '失效或受限账号已跳过批量刷新，请更新凭据或在账号详情单独刷新'
          : hasRestricted ? '受限账号已暂停批量刷新，恢复后可在账号详情单独刷新'
          : hasExpired ? '凭据失效账号已跳过批量刷新，请先点击「更新」重新登录'
          : hasUnavailable ? '当前凭据不可用，请核对或重新导入后再刷新'
          : hasExternalKey ? '当前外部 API 未保存密钥，无法执行刷新'
          : '当前没有可刷新的账号';
        showToast(msg, 'warn');
      }
      return;
    }
    return runRefreshBatch(agent.id, targets.map(t => ({
      ...t, force: force || hot, priority: force ? (t.live ? 3 : 2) : hot ? 1.5 : t.live ? 1 : 0, source, reportManual: force,
    })));
  }));
}
async function handleSwitchProfile(id, name, source, decision) {
  if (switchingAccount) return;
  switchingAccount = true;
  syncTray();
  const tray = source === 'tray';
  const joinWarnings = parts => parts.filter(Boolean).map(s => String(s).replace(/[。；.]+$/u, '')).join('。');
  let result;
  try {
    result = check(await window.api.useProfile(id, name, tray ? 'tray' : 'manual', decision));
    if (result.confirmation) return { confirmation: result.confirmation };
    if (result.canceled) return { canceled: true };
    if (!tray) {
      const warnText = joinWarnings([result.clientRestartError, ...(result.warnings || [])]);
      showToast(warnText || `已切换到 ${name}；已有终端会话请重新启动`, warnText ? 'warn' : 'ok');
    }
    switchSettleUntil = Date.now() + 12000;
    if (tray && loading) await loading;
    await loadStatus();
  } finally { switchingAccount = false; syncTray(); scheduleQuotaRefresh(); }
  if (tray) return { warning: joinWarnings([result.clientRestartError, ...(result.warnings || []), statusRetryAt && '账号已切换，暂时无法读取账号列表']) };
}
async function handleDeleteProfile(id,name,target) {
  const dialog=target.closest('[data-account-details]');if(!dialog)return;
  const request={};dialog.deleteRequest=request;dialog.deletePreview=undefined;dialog.deleteLogout=false;
  dialog.dataset.deleteConfirm='';delete dialog.dataset.deleteError;
  updateAccountDetails();dialog.querySelector('[data-action="cancelDeleteProfile"]')?.focus();
  try {
    const preview=check(await window.api.previewDeleteProfile(id,name));
    if(dialog.isConnected&&dialog.deleteRequest===request)dialog.deletePreview=preview;
  } catch(error) {
    if(dialog.isConnected&&dialog.deleteRequest===request)dialog.dataset.deleteError=error.message;
  }
  if(dialog.isConnected&&dialog.deleteRequest===request)updateAccountDetails();
}
function cancelDeleteProfile(id,name,target) {
  const dialog=target.closest('[data-account-details]');if(!dialog||dialog.hasAttribute('data-deleting'))return;
  delete dialog.dataset.deleteConfirm;delete dialog.dataset.deleteError;
  delete dialog.deleteRequest;delete dialog.deletePreview;delete dialog.deleteLogout;
  updateAccountDetails();dialog.querySelector('[data-action="handleDeleteProfile"]')?.focus();
}
function confirmDeleteProfile(id,name,target) {
  const dialog=target.closest('[data-account-details]');if(!dialog||!dialog.deletePreview||!dialog.hasAttribute('data-delete-confirm')||dialog.hasAttribute('data-deleting'))return;
  const isRelay=!!detailAccount(id,name).status?.relay;
  dialog.dataset.deleting='';dialog.setAttribute('aria-busy','true');
  dialog.querySelectorAll('button,input').forEach(el=>el.disabled=true);
  return (async()=>{
    try {
      const result=check(await window.api.deleteProfile(id,name,{previewId:dialog.deletePreview.id,logout:dialog.deleteLogout===true}));
      if(result.canceled)return;
      for(const removed of result.removed)exportSelection.delete(profileKey(id,removed));
      await dialog.dismissAccountDialog(false);
      if(loading)await loading;
      await loadStatus();showToast(result.warning||(result.loggedOut?`已${isRelay?'清除客户端 API 配置':'退出客户端'}并从 AGS 移除 ${name}`:`已从 AGS 移除 ${name}`),result.warning?'warn':'ok');
    } catch(error) {
      dialog.dataset.deleteError=error.message;
    } finally {
      delete dialog.dataset.deleting;dialog.removeAttribute('aria-busy');
      if(dialog.isConnected){dialog.querySelectorAll('button,input').forEach(el=>el.disabled=false);updateAccountDetails();dialog.querySelector('[data-action="cancelDeleteProfile"]')?.focus();}
    }
  })();
}
function editProfileExpiry(id,name,target) {
  const dialog=target.closest('[data-account-details]'),{agent,p}=detailAccount(id,name);if(!dialog||!p)return;
  const sub=profileSubscription(agent, p);if(sub.free)return;
  dialog.dataset.editingExpiry='';dialog.expiryDraftDate=sub.defaultExpiresAt;dialog.expiryDraftPerpetual=!!sub.perpetual;
  dialog.querySelector('.account-dialog-body').innerHTML=accountDetailsContent(id,name,dialog);syncRefreshUi();
  (dialog.querySelector('.account-expiry-input:not(:disabled)')||dialog.querySelector('[data-action="toggleExpiryPerpetual"]'))?.focus({preventScroll:true});
}
function cancelProfileExpiry(id,name,target) {
  const dialog=(target.matches?.('[data-account-details]')?target:target.closest('[data-account-details]'));if(!dialog||dialog.hasAttribute('data-saving-expiry'))return;
  delete dialog.dataset.editingExpiry;delete dialog.expiryDraftDate;delete dialog.expiryDraftPerpetual;
  dialog.querySelector('.account-dialog-body').innerHTML=accountDetailsContent(id,name,dialog);syncRefreshUi();
  dialog.querySelector('[data-action="editProfileExpiry"]')?.focus({preventScroll:true});
}
function toggleExpiryPerpetual(id,name,target) {
  const dialog=target.closest('[data-account-details]');if(!dialog||dialog.hasAttribute('data-saving-expiry'))return;
  const inp=dialog.querySelector('.account-expiry-input');if(inp&&!inp.disabled)dialog.expiryDraftDate=inp.value;
  dialog.expiryDraftPerpetual=!dialog.expiryDraftPerpetual;
  dialog.querySelector('.account-dialog-body').innerHTML=accountDetailsContent(id,name,dialog);syncRefreshUi();
  dialog.querySelector('[data-action="toggleExpiryPerpetual"]')?.focus({preventScroll:true});
}
async function saveProfileExpiry(id,name,target) {
  const dialog=target.closest('[data-account-details]');if(!dialog||dialog.hasAttribute('data-saving-expiry'))return;
  const input=dialog.querySelector('.account-expiry-input');
  if(!input||!input.reportValidity())return;
  dialog.expiryDraftDate=input.value;
  const subscription=dialog.expiryDraftPerpetual?{mode:'perpetual'}:input.value?{mode:'date',expiresAt:input.value}:null;
  dialog.dataset.savingExpiry='';
  try {
    check(await window.api.setProfileSubscription(id,name,subscription));
    delete dialog.dataset.editingExpiry;delete dialog.expiryDraftDate;delete dialog.expiryDraftPerpetual;
    if(loading)await loading;
    await loadStatus();
  } finally {
    delete dialog.dataset.savingExpiry;
    if(dialog.isConnected&&!dialog.hasAttribute('data-closing')){
      dialog.querySelector('.account-dialog-body').innerHTML=accountDetailsContent(dialog.dataset.agent,dialog.dataset.profile,dialog);
      syncRefreshUi();dialog.querySelector('[data-action="editProfileExpiry"]')?.focus({preventScroll:true});
    }
  }
}
async function handleExportProfile(id,name) {
  const items=[{agent:id,profile:name}],choice=await askPassword(items);if(!choice)return;
  const result=check(await window.api.exportProfiles(items,choice));
  if(!result.canceled)showToast(exportSuccessToast(choice.mode,result.count,name));
}
function installAccountNameEditor(dialog) {
  const title=dialog.querySelector('.account-dialog-head>strong');
  const heading=document.createElement('div');heading.className='account-name-heading';
  heading.innerHTML=`<div class="account-name-display"><strong></strong><button type="button" class="btn-icon-ghost" data-edit-account-name aria-label="重命名账号"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15z"/></svg></button></div><form class="account-name-editor" hidden novalidate><input class="account-name-input" name="name" aria-label="账号名称" maxlength="100" autocomplete="off" spellcheck="false"><button class="btn-icon-ghost" type="submit" aria-label="保存名称"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg></button><button class="btn-icon-ghost" type="button" data-cancel-name aria-label="取消重命名">${icon('close')}</button><p class="account-name-error" role="alert" hidden></p></form>`;
  const label=heading.querySelector('strong');label.textContent=title.textContent;title.replaceWith(heading);
  const view=heading.querySelector('.account-name-display'),form=heading.querySelector('form'),input=form.elements.name;
  const edit=heading.querySelector('[data-edit-account-name]'),errorBox=form.querySelector('.account-name-error'),close=dialog.querySelector('[data-close-dialog]');
  let saving=false,composing=false;
  const clearError=()=>{errorBox.hidden=true;errorBox.textContent='';input.removeAttribute('aria-invalid');};
  const finish=()=>{form.hidden=true;view.hidden=false;close.hidden=false;clearError();if(dialog.isConnected&&!dialog.hasAttribute('data-closing'))edit.focus({preventScroll:true});};
  const cancel=()=>{if(!saving)finish();};
  edit.addEventListener('click',()=>{input.value=label.textContent;clearError();view.hidden=true;form.hidden=false;close.hidden=true;input.focus();input.select();});
  form.querySelector('[data-cancel-name]').addEventListener('click',cancel);
  input.addEventListener('input',clearError);
  input.addEventListener('compositionstart',()=>{composing=true;});
  input.addEventListener('compositionend',()=>{composing=false;});
  dialog.addEventListener('keydown',event=>{if(event.key==='Escape'&&!form.hidden){event.preventDefault();event.stopPropagation();if(!composing&&!event.isComposing)cancel();}});
  dialog.addEventListener('cancel',event=>{if(!form.hidden){event.preventDefault();event.stopImmediatePropagation();if(!composing)cancel();}},{capture:true});
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if(saving||composing)return;
    const id=dialog.dataset.agent,oldName=dialog.dataset.profile,newName=input.value.trim();
    if(!newName){errorBox.textContent='名称不能为空';errorBox.hidden=false;input.setAttribute('aria-invalid','true');input.focus();return;}
    if(newName===label.textContent){finish();return;}
    saving=true;form.setAttribute('aria-busy','true');
    for(const control of form.elements)control.disabled=true;
    try {
      check(await window.api.renameProfile(id,oldName,newName));
      dialog.dataset.profile=newName;dialog.setAttribute('aria-label',newName);label.textContent=newName;
      dialog.accountOrigin.name=newName;dialog.accountOrigin.trigger=undefined;
      if(exportSelection.delete(profileKey(id,oldName)))exportSelection.add(profileKey(id,newName));
      if(loading)await loading;
      await loadStatus();finish();showToast(`已重命名为 ${newName}`);
    } catch (error) { errorBox.textContent=error.message;errorBox.hidden=false;input.setAttribute('aria-invalid','true'); }
    finally { saving=false;form.removeAttribute('aria-busy');for(const control of form.elements)control.disabled=false;if(!form.hidden&&dialog.isConnected&&!dialog.hasAttribute('data-closing'))input.focus({preventScroll:true}); }
  });
}
async function handleRestartClient(id) {
  const result = check(await window.api.restartClient(id));
  if (!result.canceled) showToast(result.message);
  return result;
}
async function handleOfficialLogin(id) {
  const result=check(await window.api.launchLogin(id));
  showToast(result.message);
  await loadStatus();
}
function showAddError(error) { $('addAccountError').textContent = error?.message || error || ''; }
const SESSION_INSTRUCTIONS = {
  codex: {
    file: '~/.codex/auth.json',
    mac: 'cat ~/.codex/auth.json | pbcopy',
    win: 'Get-Content -Raw ~\\.codex\\auth.json | Set-Clipboard',
    linux: 'cat ~/.codex/auth.json',
  },
  agy: {
    file: '个人 Google 账号凭据 JSON',
    mac: "security find-generic-password -s gemini -a antigravity -w | sed 's/^go-keyring-base64://' | base64 -d | pbcopy",
    win: null,
    linux: 'cat ~/.gemini/antigravity-cli/antigravity-oauth-token',
  },
  claude: {
    file: '',
    mac: null,
    win: null,
    linux: null,
  },
};

function syncExtractToggle(hasCommands = Boolean($('sessionCmdMac') && !$('sessionCmdMac').closest('.session-guide-row').hidden)) {
  const details = $('sessionExtractDetails'), toggle = $('btnToggleExtract');
  if (!details || !toggle) return;
  if (!hasCommands || activeDialog.encryptedImportId) details.open = false;
  toggle.hidden = !hasCommands || !$('tokenImportCount').hidden;
  toggle.textContent = `${details.open ? '▾' : '▸'} 提取指令`;
  toggle.setAttribute('aria-expanded', String(details.open));
}

function updateSessionGuide() {
  const agentId = activeDialog.agent || 'codex';
  const info = SESSION_INSTRUCTIONS[agentId] || SESSION_INSTRUCTIONS.codex;
  if ($('sessionGuideFile')) $('sessionGuideFile').textContent = info.file;
  if ($('sessionCmdMac')) $('sessionCmdMac').textContent = info.mac;
  if ($('sessionCmdWin')) $('sessionCmdWin').textContent = info.win;
  if ($('sessionCmdLinux')) $('sessionCmdLinux').textContent = info.linux;
  for(const [id,command] of [['sessionCmdMac',info.mac],['sessionCmdWin',info.win],['sessionCmdLinux',info.linux]]) $(id).closest('.session-guide-row').hidden=!command;
  const hasCommands = Boolean(info.mac || info.win || info.linux);
  if (!hasCommands) $('sessionExtractDetails').open = false;
  syncExtractToggle(hasCommands);
}

function tokenImportOptions() {
  return { relayTabVisible: !!activeDialog && !activeDialog.updateTarget && activeDialog.agent === 'codex' && !$('addTab-relay')?.hidden };
}

function tokenImportCount() {
  return window.TokenImport.countRefreshTokens($('sessionCredentials').value, tokenImportOptions());
}

function updateAddAction() {
  const hasPreview = !!activeDialog.preview;
  const agent=agentsData.find(a=>a.id===activeDialog.agent);
  const isolatedLocal = hasIsolatedLogin(activeDialog.agent) && activeDialog.tab === 'local' && !hasPreview;
  const officialOnly=activeDialog.tab==='local'&&!canSaveLocal(agent)&&!isolatedLocal&&!hasPreview;
  const batch = hasPreview && activeDialog.preview.kind === 'credentials' && !activeDialog.updateTarget;
  const count = $('addImportPreview').querySelectorAll('[name="account"]:checked').length;
  const canSaveDetected = (!!activeDialog.login.ready && (!activeDialog.login.existingProfile || !!activeDialog.login.updatable)) || !!activeDialog.login.unsavedHint;
  const savedLogin = !officialOnly && !activeDialog.updateTarget && !activeDialog.login.isolated && !canSaveDetected;
  const hideName = officialOnly || savedLogin || !!activeDialog.updateTarget;
  const isClaude = activeDialog.agent === 'claude';
  const rawImport = $('sessionCredentials').value.trim();
  const tokens = !hasPreview && !activeDialog.encryptedImportId && activeDialog.tab === 'session' && !isClaude ? tokenImportCount() : 0;
  $('tokenImportCount').hidden = !tokens;
  $('tokenImportCount').textContent = tokens ? `已识别 ${tokens} 个 Token` : '';
  $('modalProfileInput').required = activeDialog.tab === 'local' && !hideName;
  $('modalProfileInput').readOnly = activeDialog.login.updatable;
  $('modalProfileInput').hidden = hideName;
  $('addPanel-local').classList.toggle('saved-login', savedLogin);
  const launchPrimary = officialOnly || savedLogin || !!activeDialog.login.betweenAccounts || (!!activeDialog.updateTarget && !activeDialog.login.ready);
  $('btnModalLaunch').classList.toggle('btn-brand-soft', launchPrimary);
  $('btnModalLaunch').textContent=activeDialog.updateTarget?'重新登录':agent?.management?.loginLabel || (savedLogin ? '登录新账号' : '登录其他账号');
  $('btnModalLaunch').disabled = activeDialog.busy;
  $('btnCopyLoginLink').hidden = !isolatedLocal;
  $('btnCopyLoginLink').disabled = activeDialog.busy;
  $('btnCopyLoginLink').setAttribute('aria-label', settings.openPrivateLogin !== false ? '无痕登录' : '复制登录链接');
  $('btnCopyLoginLink').dataset.tooltip = settings.openPrivateLogin !== false ? '在默认浏览器的无痕窗口中登录' : '复制登录链接，在本机无痕窗口中打开';
  $('btnDetectLogin').disabled = activeDialog.busy || activeDialog.login.betweenAccounts || (!!activeDialog.updateTarget && !activeDialog.login.isolated);
  $('addMoreOption').hidden = !isolatedLocal || !!activeDialog.updateTarget;
  $('keepAdding').disabled = activeDialog.busy;
  $('btnConfirmSave').hidden = officialOnly;
  $('sessionCredentials').required = activeDialog.tab === 'session' && !hasPreview && !activeDialog.encryptedImportId;
  $('sessionCredentials').hidden = !!activeDialog.encryptedImportId;
  $('importEntryBar').hidden = !!activeDialog.encryptedImportId;
  $('backupFileBar').hidden = !activeDialog.encryptedImportId;
  $('backupPassword').required = activeDialog.tab === 'session' && !!activeDialog.encryptedImportId;
  $('backupPasswordField').hidden = !activeDialog.encryptedImportId;
  $('addPlatformField').hidden = !!activeDialog.updateTarget || !!activeDialog.encryptedImportId || hasPreview;
  $('addAccountTitle').textContent = activeDialog.updateTarget ? '更新凭据' : '添加';
  $('saveModalOverlay').classList.toggle('credential-update-dialog',!!activeDialog.updateTarget);
  const tabBar = document.querySelector('.add-account-tabs');
  tabBar.hidden = hasPreview && !activeDialog.updateTarget;
  tabBar.setAttribute('aria-label',activeDialog.updateTarget?'更新凭据方式':'添加方式');
  document.querySelector('.add-dialog-header [data-action="closeSaveModal"]').setAttribute('aria-label',activeDialog.updateTarget?'关闭更新凭据':'关闭添加');
  $('addTab-relay').hidden = !supportsRelay(activeDialog.agent) || !!activeDialog.updateTarget;
  $('addTab-local').hidden = !!activeDialog.updateTarget && !hasIsolatedLogin(activeDialog.agent);
  $('addTab-local').textContent=activeDialog.updateTarget?'重新登录':'本地登录';
  if (isClaude) {
    $('addTab-local').setAttribute('aria-disabled', 'true');
    $('addTab-local').dataset.tooltipInstant = '';
    $('addTab-local').dataset.tooltip = CLAUDE_LOGIN_DISABLED_TIP;
  } else {
    $('addTab-local').removeAttribute('aria-disabled');
    delete $('addTab-local').dataset.tooltipInstant;
    delete $('addTab-local').dataset.tooltip;
  }
  const localCaption = document.querySelector('.add-local-account .input-label');
  localCaption.hidden = savedLogin;
  localCaption.textContent = activeDialog.updateTarget ? '登录状态' : activeDialog.login.isolated ? '新登录账号' : activeDialog.login.updatable ? '可更新账号' : (activeDialog.login.ready || activeDialog.login.unsavedHint) ? '当前未保存账号' : '检测到的账号';
  $('credentialUpdateTarget').hidden = !activeDialog.updateTarget;
  $('credentialUpdateTarget').textContent = activeDialog.updateTarget ? `${activeDialog.updateTarget.profile}${activeDialog.updateTarget.email?' · '+activeDialog.updateTarget.email:''}` : '';
  $('saveModalOverlay').classList.toggle('credential-import-dialog',!!batch);
  const tokenPrefix = activeDialog.agent === 'agy' ? '1//...' : 'rt_ / rt. / rt-';
  $('sessionCredentials').placeholder = isClaude
    ? '粘贴 Claude API 配置 JSON（或 settings.json），或直接拖入 .ags / .zip / .json 文件'
    : activeDialog.updateTarget
      ? `粘贴凭据 JSON 或一个 Refresh Token (${tokenPrefix})，或直接拖入 JSON 文件`
      : `粘贴凭据 JSON 或 Refresh Token (${tokenPrefix})，或直接拖入 .ags / .zip / .json 文件`;
  $('btnAddBack').textContent = hasPreview ? '重新选择' : activeDialog.login.betweenAccounts ? '完成' : '取消';
  $('btnAddBack').dataset.action = hasPreview ? 'resetAddImport' : 'closeSaveModal';
  document.querySelectorAll('[data-add-tab]').forEach(el => {
    const localDisabled = isClaude && el.dataset.addTab === 'local';
    el.disabled = activeDialog.busy && !localDisabled;
    el.setAttribute('aria-selected', el.dataset.addTab === activeDialog.tab);
    el.tabIndex = el.dataset.addTab === activeDialog.tab ? 0 : -1;
  });
  for (const tab of ['local', 'session', 'relay']) $(`addPanel-${tab}`).hidden = tab !== activeDialog.tab || hasPreview;
  $('addImportPreview').hidden = !hasPreview;

  const currentInputName = $('modalProfileInput')?.value.trim();
  const isDuplicateName = !activeDialog.updateTarget && !activeDialog.login.updatable && activeDialog.tab === 'local' && !savedLogin && activeDialog.login.existingProfile && currentInputName && currentInputName !== activeDialog.login.existingProfile;
  const isUpdatingExisting = activeDialog.tab === 'local' && activeDialog.login.updatable;

  let confirmText = '保存';
  if (activeDialog.updateTarget) {
    const canCommit = hasPreview || activeDialog.tab === 'local' || tokens > 0;
    confirmText = activeDialog.busy ? (canCommit?'处理中…':'校验中…') : (canCommit || !rawImport)?'更新凭据':'校验凭据';
  }
  else if (hasPreview) {
    const selectable = activeDialog.preview.items.some(item=>!item.state || ['ready','update'].includes(item.state));
    const selectedUpdates = $('addImportPreview').querySelectorAll('[data-state="update"] [name="account"]:checked').length;
    confirmText = !selectable ? '完成' : count && selectedUpdates === count ? `更新 ${count} 个账号` : `导入 ${count} 个账号`;
  }
  else if (activeDialog.tab === 'relay') confirmText = '保存';
  else if (activeDialog.tab === 'local') confirmText = isUpdatingExisting ? '更新账号凭据' : '保存';
  else if (activeDialog.encryptedImportId) confirmText = '解锁';
  else confirmText = tokens ? `导入 ${tokens} 个账号` : rawImport ? '解析凭据' : '导入';
  if (isolatedLocal && !activeDialog.updateTarget && $('keepAdding').checked) confirmText = isUpdatingExisting ? '更新并继续' : '保存并继续';
  $('btnConfirmSave').textContent = confirmText;

  let saveDisabled = activeDialog.busy;
  if (hasPreview) saveDisabled = saveDisabled || (!activeDialog.updateTarget && !count && activeDialog.preview.items.some(item=>!item.state || ['ready','update'].includes(item.state)));
  else if (activeDialog.tab === 'local') saveDisabled = saveDisabled || savedLogin || !activeDialog.login.ready || !!isDuplicateName;
  else if (activeDialog.tab === 'relay') saveDisabled ||= !validRelayDraft();
  else if (!activeDialog.encryptedImportId) saveDisabled = saveDisabled || !rawImport;
  $('btnConfirmSave').disabled = saveDisabled;
  $('modalPlatformSelect').querySelectorAll('input').forEach(input => { input.disabled = activeDialog.busy; });
  $('btnChooseSessionFile').disabled = activeDialog.busy;
  $('btnReplaceBackupFile').disabled = activeDialog.busy;
  $('addImportPreview').querySelectorAll('button,input[type="checkbox"]').forEach(el=>{el.disabled=activeDialog.busy||el.hasAttribute('data-unavailable');});
  if (batch) {
    const invalid = updateCredentialImportSummary();
    $('btnConfirmSave').disabled = saveDisabled || !!invalid;
  } else if (hasPreview && !activeDialog.updateTarget) {
    updateArchiveImportSummary();
  }
  if (activeDialog.tab === 'session') updateSessionGuide();
}
function clearAddImport() {
  activeDialog.preview = undefined; activeDialog.encryptedImportId = undefined;
  $('addImportPreview').replaceChildren(); $('backupPassword').value = '';
  $('backupFileName').textContent = '';
  if ($('sessionExtractDetails')) $('sessionExtractDetails').open = false;
}
function pollLocalAccount() {
  clearInterval(activeDialog.pollTimer); activeDialog.pollTimer = null;
  if (activeDialog.agent === 'claude' || activeDialog.tab !== 'local' || !$('saveModalOverlay').open || activeDialog.login.betweenAccounts || (activeDialog.updateTarget && !activeDialog.login.isolated)) return;
  handleModalDetect().catch(showAddError);
  if (!canSaveLocal(agentsData.find(a=>a.id===activeDialog.agent)) && !activeDialog.login.isolated) return;
  activeDialog.pollTimer = setInterval(() => handleModalDetect().catch(showAddError), 2500);
}
function resetLocalDraft(label) {
  activeDialog.login = {};
  $('modalProfileInput').value = '';
  $('modalAccountEmail').textContent = label;
}
function seedLocalDraft(id) {
  const agent = agentsData.find(a => a.id === id);
  const active = agent?.profiles.find(p => p.isActive || p.name === agent.active);
  const updatable = !!(active && canUpdateCredentials(active, agent?.status));
  if (active && !updatable) {
    const email = active.meta?.email || agent?.status?.account || active.name;
    activeDialog.login = { ready: false, existingProfile: active.name, updatable: false };
    $('modalProfileInput').value = '';
    $('modalAccountEmail').textContent = `当前客户端：${email}（已保存）`;
    return;
  }
  if (!active && !agent?.pendingSyncProfile && agent?.status?.available && canSaveLocal(agent)) {
    const email = agent.status.account || '已检测到凭据';
    const suggestedName = email.includes('@') ? email.replace(/[@.]/g, '-') : '';
    activeDialog.login = { ready: false, unsavedHint: true, suggestedName };
    $('modalProfileInput').value = suggestedName;
    $('modalAccountEmail').textContent = email;
    return;
  }
  const signedOut = agent?.status?.state === 'signed-out' || (agent?.status && !agent.status.available && !active);
  resetLocalDraft(signedOut ? '当前客户端：未登录' : '当前客户端：检测中…');
}
async function selectAddTab(tab) {
  if (activeDialog.busy || tab === activeDialog.tab || !['local','session','relay'].includes(tab) || $(`addTab-${tab}`).hidden || $(`addTab-${tab}`).getAttribute('aria-disabled') === 'true') return;
  const session = ++activeDialog.generation;
  activeDialog.busy = true;
  clearInterval(activeDialog.pollTimer);
  const cleanup = activeDialog.tab === 'local' && hasIsolatedLogin(activeDialog.agent) ? window.api.cancelLogin(activeDialog.agent) : undefined;
  const clearPreview = activeDialog.preview || activeDialog.encryptedImportId ? window.api.cancelImport() : undefined;
  clearAddImport(); showAddError(''); activeDialog.tab = tab;
  if (activeDialog.updateTarget) resetLocalDraft('等待重新登录'); else seedLocalDraft(activeDialog.agent);
  updateAddAction();
  try {
    await Promise.all([cleanup,clearPreview].filter(Boolean).map(p=>p.then(check)));
  } finally {
    if (session === activeDialog.generation) { activeDialog.busy = false; updateAddAction(); pollLocalAccount(); }
  }
}
function openSaveModal(id, updateTarget, initialTab) {
  if (!agentEnabled(id)) return;
  closeRefreshPopover();
  clearInterval(activeDialog.pollTimer);
  activeDialog = newAccountDialog(activeDialog.generation + 1);
  const list = agentsData.length ? agentsData : DEFAULT_AGENTS;
  activeDialog.agent = list.some(a => a.id === id) ? id : (list.some(a => a.id === lastAgentTab) ? lastAgentTab : list[0].id);
  $('modalPlatformSelect').innerHTML = platformOptions(list, activeDialog.agent);
  $('sessionCredentials').value = '';
  $('keepAdding').checked = false;
  initRelayPanel();
  activeDialog.updateTarget = updateTarget;
  if (activeDialog.updateTarget) resetLocalDraft('等待重新登录'); else seedLocalDraft(activeDialog.agent);
  clearAddImport(); showAddError('');
  const isClaude = activeDialog.agent === 'claude';
  const local = !isClaude && (hasIsolatedLogin(activeDialog.agent) || (!updateTarget && canSaveLocal(list.find(a=>a.id===activeDialog.agent))));
  const allowRelay = supportsRelay(activeDialog.agent) && !updateTarget && (initialTab === 'relay' || (isClaude && initialTab !== 'session'));
  activeDialog.tab = allowRelay ? 'relay' : initialTab === 'session' ? 'session' : local ? 'local' : 'session';
  updateAddAction(); $('saveModalOverlay').showModal(); pollLocalAccount();
  $(activeDialog.tab==='relay'?'relayName':activeDialog.tab==='session'?'sessionCredentials':$('modalProfileInput').hidden?'btnModalLaunch':'modalProfileInput').focus();
}
async function openCredentialUpdate(id,name,target) {
  const {p,status}=detailAccount(id,name);
  if(!p||!canUpdateCredentials(p, status))throw new Error('此账号当前没有认证异常');
  await target?.closest('[data-account-details]')?.dismissAccountDialog(false);
  openSaveModal(id,{profile:name,email:p.meta.email||status?.account});
}
async function closeSaveModal() {
  if (!$('saveModalOverlay').open) return;
  clearInterval(activeDialog.pollTimer);
  activeDialog = newAccountDialog(activeDialog.generation + 1);
  $('addPanel-relay').replaceChildren();
  $('saveModalOverlay').close(); clearAddImport(); $('sessionCredentials').value = '';
  await Promise.all([window.api.cancelLogin(), window.api.cancelImport()].map(p => p.then(check)));
}
async function handleModalDetect() {
  if (!activeDialog.agent || activeDialog.tab !== 'local' || !$('saveModalOverlay').open || activeDialog.busy || activeDialog.login.betweenAccounts || (activeDialog.updateTarget && !activeDialog.login.isolated)) return;
  const id = activeDialog.agent, session = activeDialog.generation;
  try {
    const res = await window.api.loginStatus(id);
    const status = check(res);
    if (session !== activeDialog.generation || activeDialog.busy || activeDialog.login.betweenAccounts) return;
    if (activeDialog.login.isolated && !status.isolated) {
      activeDialog.login.ready = false;
      $('modalAccountEmail').textContent = '等待重新登录';
      updateAddAction();
      return;
    }
    const wasHidden = $('modalProfileInput').hidden;
    delete activeDialog.login.unsavedHint;
    activeDialog.login.ready = status.ready;
    activeDialog.login.existingProfile = status.existingProfile;
    activeDialog.login.updatable = !!status.existingProfileUpdatable;
    activeDialog.login.attempt = status.ready ? status.attempt : undefined;
    if (activeDialog.updateTarget) {
      activeDialog.login.ready = !!status.ready && status.isolated && status.updateProfile === activeDialog.updateTarget.profile && status.matchesTarget === true;
      $('modalAccountEmail').textContent = status.account || '等待重新登录';
      if (status.ready && !activeDialog.login.ready) showAddError('登录的账号或工作区与待更新账号不一致，请重新登录对应账号。');
      else showAddError(status.errorMessage || '');
      updateAddAction();
      return;
    }
    const email = status.email || (status.account?.includes('@') ? status.account : '');
    const suggestion = status.existingProfile || status.suggestedName || (status.ready ? email.replace(/[@.]/g, '-') : '');
    const input = $('modalProfileInput');
    if (activeDialog.login.updatable || !input.value || input.value === activeDialog.login.suggestedName) input.value = suggestion || '';
    activeDialog.login.suggestedName = suggestion || '';

    if (status.existingProfile) {
      const emailText = status.account || '已检测到凭据';
      const saved = !activeDialog.login.isolated && !activeDialog.login.updatable;
      $('modalAccountEmail').textContent = saved ? `当前客户端：${emailText}（已保存）`
        : activeDialog.login.updatable ? `${emailText} · 将更新「${status.existingProfile}」` : emailText;
      if (saved && document.activeElement === input) $('btnModalLaunch').focus();
      const currentName = $('modalProfileInput').value.trim();
      if (!saved && !activeDialog.login.updatable && currentName !== status.existingProfile) {
        showAddError(`该账号已存在于「${status.existingProfile}」，不能重复添加。`);
      } else if ($('addAccountError').textContent.includes('已存在于')) {
        showAddError('');
      }
    } else {
      const agent = agentsData.find(a => a.id === id);
      const officialOnly = !canSaveLocal(agent) && !hasIsolatedLogin(id);
      $('modalAccountEmail').textContent = !status.ready && !activeDialog.login.isolated && !officialOnly
        ? `当前客户端：${status.account || '未登录'}` : status.account || '等待登录';
      if ($('addAccountError').textContent.includes('已存在于')) showAddError('');
      if (status.errorMessage) showAddError(status.errorMessage);
    }
    updateAddAction();
    if (wasHidden && !input.hidden && document.activeElement === $('btnModalLaunch')) input.focus();
    return;
  } catch (err) {
    if (session === activeDialog.generation && !activeDialog.busy && !activeDialog.login.betweenAccounts) {
      delete activeDialog.login.unsavedHint;
      activeDialog.login.ready = false;
      $('modalAccountEmail').textContent = activeDialog.login.isolated ? '等待登录' : '当前客户端：未登录';
      showAddError(err);
    }
  }
  updateAddAction();
}
async function handleLaunchLogin(id, mode = 'open') {
  if (!$('saveModalOverlay').open) openSaveModal(id);
  if (activeDialog.busy || activeDialog.tab !== 'local') return;
  const session = ++activeDialog.generation;
  const seenAttempt = activeDialog.login.attempt;
  activeDialog.login.isolated = hasIsolatedLogin(activeDialog.agent);
  activeDialog.busy = true; activeDialog.login.betweenAccounts = false; activeDialog.login.ready = false;
  activeDialog.login.attempt = undefined; activeDialog.login.existingProfile = undefined; activeDialog.login.updatable = false;
  if ($('modalProfileInput').value === activeDialog.login.suggestedName) $('modalProfileInput').value = '';
  activeDialog.login.suggestedName = '';
  $('modalAccountEmail').textContent = hasIsolatedLogin(activeDialog.agent) ? '正在准备登录链接…' : '正在打开登录…';
  showAddError(''); updateAddAction();
  try {
    const result = check(await window.api.launchLogin(activeDialog.agent, mode, seenAttempt, activeDialog.updateTarget?.profile));
    if (session !== activeDialog.generation || result.canceled) return;
    activeDialog.loginMode = mode; showToast(result.message);
  } catch (error) {
    if (session === activeDialog.generation) showAddError(error);
  } finally {
    if (session === activeDialog.generation) { activeDialog.busy = false; updateAddAction(); pollLocalAccount(); }
  }
}
async function reloginAccount(id,name) {
  openSaveModal(id);
  $('modalProfileInput').value=name;
  await handleLaunchLogin(id);
}
async function reloadAfterSave(id, name) {
  // A dashboard read already in flight may predate the credential commit.
  if (loading) await loading;
  await loadStatus();
  if (!name || statusRetryAt || agentsData.find(a => a.id === id)?.pendingSyncProfile !== name) return false;
  await handleSwitchProfile(id, name);
  return true;
}
async function confirmSaveProfile() {
  const id = activeDialog.agent, session = activeDialog.generation;
  const name = $('modalProfileInput').value.trim();
  if (!name) throw new Error('请输入账号名称');
  const keepAdding = hasIsolatedLogin(id) && $('keepAdding').checked;
  const result = check(await window.api.saveProfile(id, name, activeDialog.login.attempt));
  const savedName = result.profile || name;
  if (session === activeDialog.generation) {
    if (keepAdding) {
      activeDialog.generation++; activeDialog.busy = false;
      resetLocalDraft('请登录下一个账号');
      activeDialog.login.betweenAccounts = true;
      showAddError(''); updateAddAction(); pollLocalAccount();
      $(activeDialog.loginMode === 'open' ? 'btnModalLaunch' : 'btnCopyLoginLink').focus();
    } else await closeSaveModal();
  }
  if (await reloadAfterSave(id, result.updated && !keepAdding ? savedName : undefined)) return;
  if (result.warnings?.length) { showToast(result.warnings.join(' '),'warn'); return; }
  showToast(`已${result.updated?'更新':'保存'} ${savedName}`);
  if (!hasQuota(agentsData.find(a=>a.id===id)) || accountRefreshInterval(id, savedName) === 'manual') return;
  if (keepAdding) void requestRefresh(id, savedName, true, 2).catch(() => {});
  else await refreshSelected(id, savedName, true, undefined, 'automatic');
}
function credentialImportDrafts() {
  return new Map([...$('addImportPreview').querySelectorAll('.credential-import-row')].map(row=>[
    row.dataset.key, { name:row.querySelector('[name="import-name"]')?.value ?? activeDialog.preview.items.find(item=>item.key===row.dataset.key)?.profile, selected:row.querySelector('[name="account"]')?.checked },
  ]));
}
function updateCredentialImportSummary() {
  const inputs = [...$('addImportPreview').querySelectorAll('[name="import-name"]')];
  const names = new Map();
  let error = '';
  const count = $('addImportPreview').querySelectorAll('[name="account"]:checked').length;
  const updating = $('addImportPreview').querySelectorAll('[data-state="update"] [name="account"]:checked').length;
  for (const input of inputs) {
    const row=input.closest('.credential-import-row'), selected=row.querySelector('[name="account"]').checked;
    input.disabled=activeDialog.busy||!selected; input.removeAttribute('aria-invalid');
    if (!selected) continue;
    const value=input.value.trim(), key=`${row.dataset.agent}/${value.normalize('NFC').toLowerCase()}`;
    const nameError=profileNameError(value);
    let invalid=!!nameError;
    if(invalid)error ||= nameError;
    if(names.has(key)){names.get(key).setAttribute('aria-invalid','true');invalid=true;error ||= '所选账号名称重复，请修改后导入';}
    names.set(key,input);
    if(agentsData.find(a=>a.id===row.dataset.agent)?.profiles.some(p=>p.name.normalize('NFC').toLowerCase()===value.normalize('NFC').toLowerCase())) {invalid=true;error ||= `名称「${value}」已被使用`;}
    if(invalid)input.setAttribute('aria-invalid','true');
  }
  const drafts=credentialImportDrafts();
  for(const row of $('addImportPreview').querySelectorAll('[data-state="duplicate"]')) {
    const item=activeDialog.preview.items.find(item=>item.key===row.dataset.key);
    if(item.duplicate.source==='batch') {
      const label=`本次重复 · ${drafts.get(item.duplicate.key)?.name||item.duplicate.profile}`;
      const state=row.querySelector('.credential-import-state');state.textContent=label;state.title=label;
    }
  }
  const skipped=activeDialog.preview.items.filter(item=>item.state==='duplicate').length, failed=activeDialog.preview.items.filter(item=>item.state==='error').length;
  const summary=$('credentialImportSummary');
  const selectedSummary=updating?[count-updating?`${count-updating} 个待新增`:null,`${updating} 个待更新`].filter(Boolean).join(' · '):`${count} 个待导入`;
  summary.textContent=error||[selectedSummary,skipped?`${skipped} 个重复`:null,failed?`${failed} 个无法导入`:null].filter(Boolean).join(' · ');
  summary.classList.toggle('import-error',!!error);
  const checks=[...$('addImportPreview').querySelectorAll('[name="account"]:not([data-unavailable])')], all=$('importSelectAll');
  all.checked=checks.length>0&&checks.every(check=>check.checked);all.indeterminate=count>0&&count<checks.length;
  return error;
}
function credentialImportContent(preview, drafts) {
  const rows=preview.items.map((item,i)=>{
    const ready=['ready','update'].includes(item.state),draft=drafts.get(item.key);
    const selected=ready&&(draft?.selected??true), name=draft?.name??item.profile;
    const duplicate=item.duplicate;
    const state=duplicate?(duplicate.source==='pool'?`${duplicate.reason==='older'?'本机较新':'已存在'} · ${duplicate.profile}`:`本次重复 · ${drafts.get(duplicate.key)?.name||duplicate.profile}`):item.error||'格式无法识别';
    const identity=item.email||item.profile||(item.sourceIndex?`第 ${item.sourceIndex} 项`:item.fileName||'客户端凭据');
    return `<div class="credential-import-row" data-key="${escapeHTML(item.key)}" data-agent="${escapeHTML(item.agent||'')}" data-state="${escapeHTML(item.state)}">
      <input type="checkbox" name="account" value="${i}" ${selected?'checked':''} ${ready?'':'disabled data-unavailable'} aria-label="导入 ${escapeHTML(identity)}">
      <div class="credential-import-identity"><span title="${escapeHTML(identity)}">${escapeHTML(identity)}</span></div>
      ${item.state==='update'?`<span class="credential-import-state" title="更新凭据，保留原名称 ${escapeHTML(item.profile)}">更新 · ${escapeHTML(item.profile)}${item.sourceProfile?`（${escapeHTML(item.sourceProfile)}）`:''}</span>`:ready?`<input name="import-name" class="modal-input credential-import-name" aria-label="${escapeHTML(item.email||item.fileName||name)} 的账号名称" maxlength="100" value="${escapeHTML(name)}" ${selected?'':'disabled'}>`:`<span class="credential-import-state" title="${escapeHTML(state)}">${escapeHTML(state)}</span>`}
    </div>`;
  }).join('');
  const fileName=preview.items.find(item=>item.fileName)?.fileName, recognized=preview.items.filter(item=>item.state!=='error').length;
  return `<div class="credential-import-heading"><span>${recognized?`已识别 ${recognized} 个账号`:'未识别到账号'}</span>${fileName?`<span class="credential-import-source" title="${escapeHTML(fileName)}">${escapeHTML(fileName)}</span>`:''}</div>
    <div class="credential-import-list"><div class="credential-import-head"><input type="checkbox" id="importSelectAll" aria-label="选择全部可导入账号"><span>账号</span><span>名称</span></div>${rows}</div><p id="credentialImportSummary" class="credential-import-summary" aria-live="polite"></p>`;
}
function updateArchiveImportSummary() {
  const summary = $('archiveImportSummary');
  if (!summary || !activeDialog.preview) return;
  const count = $('addImportPreview').querySelectorAll('[name="account"]:checked').length;
  const updating = $('addImportPreview').querySelectorAll('[data-state="update"] [name="account"]:checked').length;
  const skipped = activeDialog.preview.items.filter(item => item.state === 'duplicate').length;
  const parts = updating ? [count - updating ? `${count - updating} 个新增` : null, `${updating} 个更新`] : [`${count} 个待导入`];
  if (skipped) parts.push(`${skipped} 个重复`);
  summary.textContent = parts.filter(Boolean).join(' · ');
}
function showAddPreview(preview, drafts = new Map()) {
  if (!preview || preview.canceled) return;
  if (!$('saveModalOverlay').open) { window.api.cancelImport(); return; }
  activeDialog.encryptedImportId = undefined; activeDialog.preview = preview;
  $('backupPassword').value = ''; $('sessionCredentials').value = '';
  $('addImportPreview').innerHTML = activeDialog.updateTarget
    ? `<p class="detail-note">账号身份一致，将替换凭据并保留原账号信息。</p>`
    : preview.kind==='credentials' ? credentialImportContent(preview,drafts)
    : (() => {
      const selectable = preview.items.some(item => !item.state || ['ready', 'update'].includes(item.state));
      return `<label class="import-select-all"><input type="checkbox" id="importSelectAll" ${selectable ? 'checked' : 'disabled data-unavailable'}>全选</label><div class="import-list">${preview.items.map((item, i) => {
        const itemState = item.state || 'ready';
        const canSelect = itemState === 'ready' || itemState === 'update';
        const title = itemState === 'update' ? `更新 · ${item.profile}${item.sourceProfile ? `（${item.sourceProfile}）` : ''}`
          : itemState === 'duplicate' ? `${item.duplicate?.reason === 'older' ? '本机较新' : '已存在'} · ${item.duplicate?.profile || item.profile}`
          : item.profile;
        return `<label class="import-row" data-state="${escapeHTML(itemState)}"><input type="checkbox" name="account" value="${i}" ${canSelect ? 'checked' : 'disabled data-unavailable'}><span><strong>${escapeHTML(title)}</strong><small>${escapeHTML(agentsData.find(a => a.id === item.agent)?.label || item.agent)}${item.email ? ' · ' + escapeHTML(item.email) : ''}</small></span></label>`;
      }).join('')}</div><p id="archiveImportSummary" class="credential-import-summary" aria-live="polite"></p>`;
    })();
  if (preview.skippedProfiles > 0) {
    const note = document.createElement('p');
    note.className = 'detail-note';
    note.textContent = `已跳过 ${preview.skippedProfiles} 个不受支持的平台账号`;
    $('addImportPreview').prepend(note);
  }
  updateAddAction();
}
async function chooseImportFile(file) {
  if(activeDialog.busy)return;
  const session=activeDialog.generation;
  showAddError(''); activeDialog.busy = true; updateAddAction();
  try {
    const profile = activeDialog.updateTarget?.profile;
    const preview = check(await (file ? window.api.previewDroppedImport(file, activeDialog.agent, profile)
      : window.api.previewImport('auto', activeDialog.agent, profile)));
    if(session!==activeDialog.generation)return;
    if (preview.canceled) return;
    if (!$('saveModalOverlay').open) { await window.api.cancelImport(); return; }
    clearAddImport();
    if (preview.tokenText) {
      $('sessionCredentials').value = preview.tokenText;
      showToast(`已载入 ${preview.fileName || 'Token 文件'}，确认后点击导入`);
    } else if (preview.needsPassword) {
      activeDialog.encryptedImportId = preview.id;
      $('backupFileName').textContent = preview.fileName || '已选择加密备份';
      $('backupPassword').value = '';
    } else showAddPreview(preview);
  } finally { if(session===activeDialog.generation){activeDialog.busy = false; updateAddAction();} }
  if (activeDialog.encryptedImportId) $('backupPassword').focus();
}
async function resetAddImport() {
  if(activeDialog.busy)return;
  check(await window.api.cancelImport()); clearAddImport(); showAddError(''); updateAddAction();
}
async function submitAddAccount(event) {
  event.preventDefault();
  if (activeDialog.busy || (activeDialog.tab === 'local' && !activeDialog.login.ready)) return;
  const session = activeDialog.generation;
  showAddError(''); activeDialog.busy = true; updateAddAction();
  if (activeDialog.tab === 'local') $('btnConfirmSave').textContent = activeDialog.updateTarget || activeDialog.login.updatable ? '更新中…' : '保存中…';
  try {
    if (activeDialog.tab === 'relay' && !activeDialog.preview) {
      const saved = check(await window.api.addRelay(relayDraft()));
      if (session === activeDialog.generation) await closeSaveModal();
      await loadStatus();
      showToast('已保存 ' + saved.profile);
      return;
    }
    if (activeDialog.updateTarget && (activeDialog.preview || activeDialog.tab === 'local')) {
      const result = check(await (activeDialog.tab === 'local'
        ? window.api.updateFromLogin(activeDialog.agent,activeDialog.updateTarget.profile,activeDialog.login.attempt)
        : window.api.commitCredentialUpdate(activeDialog.preview.id)));
      if (session === activeDialog.generation) await closeSaveModal();
      if (await reloadAfterSave(result.agent, result.profile)) return;
      if (result.warning) { showToast(result.warning,'warn'); return; }
      if (!hasQuota(agentsData.find(a=>a.id===result.agent))) {
        showToast('凭据已更新'); return;
      }
      showToast('凭据已更新，正在查询额度');
      try {
        const status = await requestRefresh(result.agent,result.profile,true,2,'manual');
        if (status.skipped) return;
        if(status.state==='ok')showToast(status.extra || '凭据已更新，额度已刷新',status.extra?'warn':'ok');
        else showToast(credentialsExpired(status)?'已替换凭据，但验证仍未通过，请使用最新的凭据':`凭据已更新；${status.extra||'暂未取得额度'}`,'warn');
      } catch (error) { showToast(error.message || '暂未取得验证结果，请刷新账号状态','warn'); }
    } else if (activeDialog.preview || (activeDialog.tab === 'session' && !activeDialog.encryptedImportId && tokenImportCount())) {
      const keys = [...$('addImportPreview').querySelectorAll('[name="account"]:checked')].map(c => activeDialog.preview.items[Number(c.value)].key);
      const names=activeDialog.preview?.kind==='credentials'?Object.fromEntries([...credentialImportDrafts()].filter(([key,draft])=>keys.includes(key)).map(([key,draft])=>[key,draft.name.trim()])):undefined;
      if(activeDialog.preview?.kind==='credentials'&&updateCredentialImportSummary())return;
      const result = check(await (activeDialog.preview ? window.api.commitImport(activeDialog.preview.id, keys, names)
        : window.api.importRefreshTokens($('sessionCredentials').value, activeDialog.agent, activeDialog.updateTarget?.profile)));
      if (result.failed?.length && !result.imported.length && !result.updated?.length && !result.skipped?.length && !activeDialog.preview) {
        throw new Error(result.failed.map(row => `第 ${row.sourceIndex} 行：${row.error}`).join('\n'));
      }
      if (session === activeDialog.generation) await closeSaveModal();
      const summary = `导入完成：新增 ${result.imported.length} 个${result.updated?.length?`，更新 ${result.updated.length} 个`:''}，跳过重复 ${result.skipped?.length||0} 个${result.failed?.length?`，无法导入 ${result.failed.length} 个`:''}`;
      const notes = [...(result.warnings || []), ...(result.failed || []).map(row => row.error)];
      const warningText = notes.length ? `。 ${[...new Set(notes)].join(' ')}` : '';
      const single = result.updated?.length === 1 && !result.imported.length && !result.failed?.length && !result.skipped?.length;
      const key = single ? result.updated[0] : '';
      if (await reloadAfterSave(key.split('/')[0], key.slice(key.indexOf('/')+1))) return;
      showToast(summary + warningText, result.failed?.length || result.warnings?.length ? 'warn' : 'ok');
      const updatedSet = new Set(result.updated || []);
      const changed = [...new Set([...result.imported,...updatedSet])].filter(key=>{
        const [agentId, profileName] = [key.split('/')[0], key.slice(key.indexOf('/')+1)];
        if (detailAccount(agentId, profileName).status?.relay) return false;
        return hasQuota(agentsData.find(a=>a.id===agentId)) && (updatedSet.has(key) || accountRefreshInterval(agentId, profileName) !== 'manual');
      });
      const grouped = new Map();
      for (const item of changed) {
        const [agentId, profileName] = [item.split('/')[0], item.slice(item.indexOf('/') + 1)];
        if (!grouped.has(agentId)) grouped.set(agentId, []);
        grouped.get(agentId).push({
          id: agentId, profile: profileName, live: false, localScan: false,
          force: true, priority: 1, source: updatedSet.has(item) ? 'manual' : 'automatic', reportManual: false,
        });
      }
      await Promise.allSettled([...grouped].map(([agentId, entries]) => runRefreshBatch(agentId, entries)));
    } else if (activeDialog.tab === 'local') await confirmSaveProfile();
    else {
      if (!activeDialog.encryptedImportId) {
        const parsedTokens = window.TokenImport.parseRefreshTokenInput($('sessionCredentials').value, tokenImportOptions());
        if (parsedTokens && !parsedTokens.tokens.length && parsedTokens.errors.length) {
          throw new Error(parsedTokens.errors[0].error);
        }
      }
      const preview = check(await (activeDialog.encryptedImportId
        ? window.api.unlockImport(activeDialog.encryptedImportId, $('backupPassword').value)
        : activeDialog.updateTarget
          ? window.api.previewCredentialUpdate(activeDialog.agent,activeDialog.updateTarget.profile,$('sessionCredentials').value)
          : window.api.previewCredentials($('sessionCredentials').value, activeDialog.agent)));
      if (session === activeDialog.generation) showAddPreview(preview);
    }
  } catch (error) { if (session === activeDialog.generation) showAddError(error); }
  finally { if (session === activeDialog.generation) { activeDialog.busy = false; updateAddAction(); } }
}
$('sessionCredentials').addEventListener('paste', event => {
  const pasted = event.clipboardData?.getData('text') || '';
  const parsed = window.TokenImport.parseRefreshTokenInput(pasted, tokenImportOptions());
  if (window.TokenImport.isStructuredPaste(pasted) && !parsed?.tokens?.length) {
    setTimeout(() => $('addAccountForm').requestSubmit(), 0);
  }
});
$('sessionCredentials').addEventListener('input', updateAddAction);
$('sessionExtractDetails').addEventListener('toggle', () => syncExtractToggle());
$('saveModalOverlay').addEventListener('dragover', event => {
  if (!activeDialog.busy && event.dataTransfer?.types?.includes('Files')) event.preventDefault();
});
$('saveModalOverlay').addEventListener('drop', async event => {
  if (!event.dataTransfer?.files?.length && !event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  if (activeDialog.busy) return;
  const files = event.dataTransfer.files;
  if (files.length !== 1) return showAddError('请拖入一个账号文件');
  if (activeDialog.tab !== 'session') await selectAddTab('session');
  chooseImportFile(files[0]).catch(showAddError);
});
$('addAccountForm').addEventListener('submit', submitAddAccount);
$('saveModalOverlay').addEventListener('cancel', event => { event.preventDefault(); closeSaveModal().catch(error => showToast(error.message, 'error')); });
document.querySelector('.add-account-tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-add-tab]');
  if (tab && tab.getAttribute('aria-disabled') !== 'true') selectAddTab(tab.dataset.addTab).catch(showAddError);
});
document.querySelector('.add-account-tabs').addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  const tabs = [...document.querySelectorAll('[data-add-tab]:not([hidden]):not([aria-disabled="true"])')].map(el=>el.dataset.addTab);
  if (!tabs.length) return;
  const next = tabs[(tabs.indexOf(activeDialog.tab) + (event.key === 'ArrowRight' ? 1 : tabs.length-1)) % tabs.length];
  selectAddTab(next).then(() => $(`addTab-${next}`).focus()).catch(showAddError);
});
$('keepAdding').addEventListener('change', updateAddAction);
$('modalPlatformSelect').addEventListener('change', () => {
  const nextPlatform = selectedAddPlatform();
  if (!agentEnabled(nextPlatform)) { $('modalPlatformSelect').innerHTML = platformOptions(agentsData.length ? agentsData : DEFAULT_AGENTS, activeDialog.agent); return; }
  if (hasIsolatedLogin(activeDialog.agent) && activeDialog.tab === 'local') window.api.cancelLogin(activeDialog.agent).then(check).catch(showAddError);
  const prevAgent = activeDialog.agent;
  activeDialog.generation++;
  activeDialog.agent = nextPlatform || 'codex';
  if (activeDialog.agent === 'claude' && activeDialog.tab === 'local') activeDialog.tab = 'relay';
  else if (activeDialog.tab === 'relay' && !supportsRelay(activeDialog.agent)) {
    const canLocal = hasIsolatedLogin(activeDialog.agent) || canSaveLocal(agentsData.find(a => a.id === activeDialog.agent));
    activeDialog.tab = canLocal ? 'local' : 'session';
  }
  if (supportsRelay(activeDialog.agent) && prevAgent !== activeDialog.agent) initRelayPanel(true);
  seedLocalDraft(activeDialog.agent); showAddError(''); updateAddAction(); pollLocalAccount();
});
$('modalProfileInput').addEventListener('input', () => {
  if (activeDialog.login.existingProfile) {
    const val = $('modalProfileInput').value.trim();
    if (val && val !== activeDialog.login.existingProfile) {
      showAddError(`该账号已存在于「${activeDialog.login.existingProfile}」，不能重复添加`);
    } else {
      showAddError('');
    }
  }
  updateAddAction();
});
$('addImportPreview').addEventListener('change', event => {
  const checks = [...$('addImportPreview').querySelectorAll('[name="account"]:not([data-unavailable])')], all = $('importSelectAll');
  if(!all)return;
  if (event.target === all) checks.forEach(c => { c.checked = all.checked; });
  const count = checks.filter(c => c.checked).length;
  all.checked = count === checks.length; all.indeterminate = count > 0 && count < checks.length;
  updateAddAction();
});
$('addImportPreview').addEventListener('input',event=>{if(event.target.matches('[name="import-name"]')){showAddError('');updateAddAction();}});
function itemsLackRefreshToken(items) {
  if (!Array.isArray(items) || !items.length) return false;
  return items.every(({ agent: id, profile: name }) => {
    const agent = agentsData.find(a => a.id === id);
    const p = agent?.profiles?.find(item => item.name === name);
    return Boolean(p && profileStatus(agent, p)?.relay);
  });
}
function askPassword(items = []) {
  return new Promise(resolve => {
    const noRt = itemsLackRefreshToken(items);
    const title = items.length > 1 ? `导出 ${items.length} 个账号` : '导出账号';
    let mode = settings.passwordlessExport ? 'plain' : 'encrypted';
    let format = 'plain';
    let plainCount = Number.parseInt(readLayout('plainExportCount', '0'), 10) || 0;
    let promoted = !settings.passwordlessExport && plainCount >= 3;
    let countedThisOpen = false, savedDefault = false, hoverTimer;
    const dialog = document.createElement('dialog');
    dialog.className = 'password-dialog export-dialog';
    dialog.tabIndex = -1;
    dialog.innerHTML = `<form><div class="export-head"><strong>${escapeHTML(title)}</strong><div class="setting-options export-mode-tabs" role="radiogroup" aria-label="导出方式"><label data-export-tab="encrypted"><input type="radio" name="exportMode" value="encrypted"><span>加密</span></label><label data-export-tab="plain"><input type="radio" name="exportMode" value="plain"><span>免密</span></label></div></div><div class="export-promote" data-export-promote hidden><span data-export-promote-text>经常使用免密导出？</span><button type="button" data-export-set-default>设为默认</button></div><div class="export-fields" data-export-encrypted><input class="modal-input" type="password" name="password" autocomplete="new-password" aria-label="备份密码" placeholder="备份密码（至少 6 位）" required minlength="6"><input class="modal-input" type="password" name="repeat" autocomplete="new-password" aria-label="再次输入密码" placeholder="再次输入密码" required></div><div class="export-choices" data-export-plain role="radiogroup" aria-label="免密导出内容" hidden><button type="button" class="export-choice" role="radio" data-export-format="plain" aria-checked="true"><div class="export-choice-top"><strong>完整备份</strong><code>.zip</code></div><span>凭据与账号设置</span></button><button type="button" class="export-choice" role="radio" data-export-format="rt" aria-checked="false" ${noRt ? 'disabled' : ''}><div class="export-choice-top"><strong>仅 RT</strong><code>.txt</code></div><span>${noRt ? '无可用 RT' : '每行一条 Token'}</span></button></div><div class="detail-actions"><button class="btn" type="button" data-cancel>取消</button><button class="btn btn-brand-soft" type="submit">选择保存位置</button></div></form>`;
    const pw = dialog.querySelector('[name="password"]'), rep = dialog.querySelector('[name="repeat"]');
    const encBox = dialog.querySelector('[data-export-encrypted]'), plainBox = dialog.querySelector('[data-export-plain]');
    const promoteBox = dialog.querySelector('[data-export-promote]'), promoteText = dialog.querySelector('[data-export-promote-text]'), setDefBtn = dialog.querySelector('[data-export-set-default]');
    const sync = () => {
      const isPlain = mode === 'plain';
      for (const input of dialog.querySelectorAll('[name="exportMode"]')) input.checked = input.value === mode;
      encBox.hidden = isPlain; plainBox.hidden = !isPlain;
      pw.disabled = isPlain; rep.disabled = isPlain;
      if (noRt && format === 'rt') format = 'plain';
      for (const btn of dialog.querySelectorAll('[data-export-format]')) btn.setAttribute('aria-checked', String(btn.dataset.exportFormat === format));
      promoteBox.hidden = !((!settings.passwordlessExport && promoted) || savedDefault);
      promoteText.textContent = savedDefault ? '已设为默认免密' : '经常使用免密导出？';
      setDefBtn.hidden = savedDefault;
    };
    const done = value => { clearTimeout(hoverTimer); dialog.close(); dialog.remove(); resolve(value); };
    dialog.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    dialog.addEventListener('cancel', event => { event.preventDefault(); done(null); });
    const plainTab = dialog.querySelector('[data-export-tab="plain"]');
    plainTab.addEventListener('pointerenter', () => {
      if (settings.passwordlessExport || promoted) return;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => { promoted = true; sync(); }, 750);
    });
    plainTab.addEventListener('pointerleave', () => clearTimeout(hoverTimer));
    dialog.addEventListener('change', event => {
      if (event.target.name !== 'exportMode') return;
      mode = event.target.value === 'plain' ? 'plain' : 'encrypted';
      if (mode === 'plain' && !settings.passwordlessExport && !countedThisOpen) {
        countedThisOpen = true;
        plainCount += 1;
        writeLayout('plainExportCount', String(plainCount));
        if (plainCount >= 3) promoted = true;
      }
      sync();
      if (mode === 'encrypted') pw.focus();
    });
    dialog.querySelectorAll('[data-export-format]').forEach(btn => btn.addEventListener('click', () => {
      if (btn.disabled) return;
      format = btn.dataset.exportFormat;
      sync();
    }));
    setDefBtn.addEventListener('click', async () => {
      setDefBtn.disabled = true;
      try {
        settings = check(await window.api.saveSettings({ ...settings, passwordlessExport: true }));
        writeLayout('plainExportCount', '0');
        savedDefault = true; mode = 'plain'; sync();
        document.querySelectorAll('.setting-options input[name="passwordlessExport"]').forEach(input => {
          input.checked = String(Boolean(settings.passwordlessExport)) === input.value;
        });
      } catch (error) { showToast(error.message, 'error'); }
      finally { setDefBtn.disabled = false; }
    });
    dialog.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      if (mode === 'plain') { done({ mode: format === 'rt' ? 'rt' : 'plain' }); return; }
      const password = pw.value;
      if (!password.trim()) { pw.setCustomValidity('密码不能全为空格'); pw.reportValidity(); return; }
      if (password !== rep.value) { rep.setCustomValidity('两次密码不一致'); rep.reportValidity(); return; }
      done({ mode: 'encrypted', password });
    });
    dialog.addEventListener('input', () => { pw.setCustomValidity(''); rep.setCustomValidity(''); });
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Enter' && mode === 'plain' && event.target === dialog) { event.preventDefault(); dialog.querySelector('form').requestSubmit(); }
    });
    sync();
    document.body.appendChild(dialog); dialog.showModal();
    if (mode === 'plain') dialog.focus(); else pw.focus();
  });
}
async function handleDeleteSelected() {
  if (!exportSelection.size) return;
  const items = [...exportSelection].map(key => { const [agent, profile] = key.split('/'); return { agent, profile }; });
  const previews=[];
  for(const item of items) {
    const preview=check(await window.api.previewDeleteProfile(item.agent,item.profile));
    previews.push({...item,preview});
  }
  if (!confirm(`从 AGS 移除以下 ${items.length} 份备份？\n${items.map(item=>profileKey(item.agent,item.profile)).join('\n')}\n\n客户端登录、历史记录和项目文件将保留。`)) return;
  let removed=0;
  try {
    for(const {agent,profile,preview} of previews) {
      const result=check(await window.api.deleteProfile(agent,profile,{previewId:preview.id,logout:false}));
      for(const name of result.removed){exportSelection.delete(profileKey(agent,name));removed++;}
    }
    selecting=false;
    showToast(`已从 AGS 移除 ${removed} 份备份`);
  } catch(error) { throw new Error(`已移除 ${removed} 份备份；${error.message}`); }
  finally { await loadStatus(); }
}
function flashCopiedButton(copyBtn) {
  if (!copyBtn || copyBtn.classList.contains('btn-copied')) return;
  const oldText = copyBtn.textContent;
  copyBtn.textContent = '已复制';
  copyBtn.classList.add('btn-copied');
  setTimeout(() => { if (copyBtn.isConnected) { copyBtn.textContent = oldText; copyBtn.classList.remove('btn-copied'); } }, 1500);
}
const actions = {
  ...relayActions,
  selectTab, openSaveModal: (id, _profile, target) => openSaveModal(id, undefined, target?.dataset?.tab), openCredentialUpdate, closeSaveModal, handleModalDetect,
  handleLaunchLogin: id => handleLaunchLogin(id), privateLogin: id => handleLaunchLogin(id, 'private'), handleOfficialLogin, reloginAccount,
  handleSwitchProfile, handleDeleteProfile, cancelDeleteProfile, confirmDeleteProfile, handleExportProfile, handleDeleteSelected, handleRestartClient,
  editProfileExpiry, cancelProfileExpiry, toggleExpiryPerpetual, saveProfileExpiry,
  chooseImportFile: () => chooseImportFile(), resetAddImport,
  toggleExtractGuide: () => { $('sessionExtractDetails').open = !$('sessionExtractDetails').open; syncExtractToggle(); },
  startSelection, endSelection, toggleExport, selectAllExport, exportSelected, exportAllProfiles, toggleSidebar,
  setAccountLayout: (_id, _profile, target) => setAccountLayout(target.dataset.layout), toggleAccountGroup, openResetCards,
  toggleRefreshPopover, toggleRefreshSwitch: (_id, _profile, target) => toggleRefreshSwitch(target.dataset.refreshKind), togglePolicyGuide,
  copyCleanupPrompt: async () => { check(await window.api.copyCleanupPrompt());showToast('清理指令已复制，尚未执行清理'); },
  exportDiagnostics: async () => {
    const result = check(await window.api.exportDiagnostics());
    if (!result.canceled) showToast('故障报告已保存，可发给维护者');
  },
  refreshSelected: (id,profile,target) => refreshSelected(id,profile,true,target),
  copyAntigravityCli: async (_id, _profile, target) => {
    const mode = target.dataset.copyMode === 'prompt' ? 'prompt' : 'command';
    check(await window.api.copyAntigravityCli(mode));
    flashCopiedButton(target.tagName === 'BUTTON' ? target : target.parentElement?.querySelector('button[data-copy-mode="command"]'));
    showToast(mode === 'prompt' ? 'Agent 安装指令已复制，可粘贴给 AI 助手执行' : '命令已复制到剪贴板');
  },
  recheckAntigravityCli: async (_id, _profile, target) => {
    target.disabled = true;
    if (loading) await loading;
    try {
      await loadStatus(false, window.api.recheckAntigravityCli);
      if (statusRetryAt) return;
      const cli = agentsData.find(agent => agent.id === 'agy')?.management?.cliStatus;
      if (cli?.state === 'ready') showToast(`已识别 agy v${cli.version}`, 'ok');
      else showToast(cli?.state === 'missing' ? '未找到 agy，请先安装官方 CLI。'
        : cli?.state === 'outdated' ? '本机 agy CLI 版本过旧，请更新后重试。'
        : '暂未确认 agy CLI 版本。如果刚完成更新，请稍等几秒再试。', 'warn');
    }
    finally { target.disabled = false; }
  },
  recheckLogin: async (id, _profile, target) => {
    target.disabled = true;
    if (loading) await loading;
    try {
      await loadStatus(false, () => window.api.getStatus(true));
      if (statusRetryAt) return;
      const status = agentsData.find(agent => agent.id === id)?.status;
      showToast(status?.state === 'error' && status.extra ? status.extra : '当前登录状态已更新', status?.state === 'error' ? 'error' : 'ok');
    } finally { target.disabled = false; }
  },
  loadStatus: () => hasQuota(agentsData.find(a=>a.id===currentTab))?refreshAll(true):loadStatus(),
  retryLoadStatus: async (_id, _profile, target) => {
    if (target) target.disabled = true;
    try {
      if (!retryStatusLoading) {
        retryStatusLoading = (async () => {
          if (loading) await loading;
          return loadStatus(false, () => window.api.getStatus(true));
        })().finally(() => { retryStatusLoading = null; });
      }
      return await retryStatusLoading;
    } finally { if (target) target.disabled = false; }
  },
  copyInstruction: async (_id, _profile, target) => {
    const codeId = target.dataset.copyId;
    const el = $(codeId);
    if (!el) return;
    const text = el.textContent.trim();
    await navigator.clipboard.writeText(text);
    flashCopiedButton(target.tagName === 'BUTTON' ? target : target.parentElement?.querySelector('.btn-copy-cmd'));
    showToast('指令已复制到剪贴板');
  },
};
function syncRefreshPopoverDom() {
  const pop = $('refreshPopover'), btn = $('btnRefreshClock'), summary = $('refreshClockSummary');
  if (!btn || !summary) return;
  const d = refreshDraft || initRefreshDraft();
  if (pop) {
    pop.hidden = !refreshPopoverOpen;
    if (!refreshPopoverOpen) pop.classList.remove('is-rehydrated');
  }
  btn.classList.toggle('is-open', refreshPopoverOpen);
  btn.setAttribute('aria-expanded', String(refreshPopoverOpen));
  summary.innerHTML = refreshSummaryHtml(d.liveOn, d.liveMin, d.spareOn, d.spareMin);
  for (const kind of ['live', 'spare']) {
    const on = d[`${kind}On`], mins = d[`${kind}Min`];
    const phrase = document.querySelector(`[data-refresh-phrase="${kind}"]`);
    if (phrase) phrase.classList.toggle('is-off', !on);
    const inp = $(`refresh-${kind}-input`);
    if (inp && document.activeElement !== inp) inp.value = String(mins);
    const sw = $(`refresh-${kind}-switch`);
    if (sw) sw.setAttribute('aria-checked', String(on));
  }
}
let refreshSettingsQueue = Promise.resolve(), pendingRefreshIntervals = null;
function commitRefreshInputsToDraft() {
  if (!refreshDraft) refreshDraft = initRefreshDraft();
  for (const kind of ['live', 'spare']) {
    const inp = $(`refresh-${kind}-input`);
    if (inp) refreshDraft[`${kind}Min`] = clampRefreshMinutes(inp.value, refreshDraft[`${kind}Min`]);
  }
  lastLiveMinutes = refreshDraft.liveMin; writeLayout('refreshMinutes.live', String(lastLiveMinutes));
  lastSpareMinutes = refreshDraft.spareMin; writeLayout('refreshMinutes.spare', String(lastSpareMinutes));
}
function isShortRefresh(nextVal, baseVal, edited = false) {
  const nextMins = parseIntervalMinutes(nextVal);
  if (!nextMins || nextMins >= 30) return false;
  return edited || nextVal !== baseVal;
}
function askShortRefreshConfirm(shortLive, shortSpare) {
  const both = shortLive && shortSpare;
  const title = both ? '自动刷新间隔低于 30 分钟'
    : shortLive ? `当前使用每 ${shortLive} 分钟自动刷新` : `其他备用每 ${shortSpare} 分钟自动刷新`;
  const keepLabel = both
    ? `仍按 ${shortLive === shortSpare ? shortLive : `${shortLive}/${shortSpare}`} 分钟`
    : `仍按 ${shortLive || shortSpare} 分钟`;
  const note = shortSpare
    ? '正常查额度一般不涉及账号违规，但账号较多时刷新过密容易触发官方接口临时限流，建议设为 30 分钟以上。'
    : '正常查额度一般不涉及账号违规，但刷新过密容易触发官方接口临时限流，建议设为 30 分钟以上。';
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'confirm-dialog';
    dialog.tabIndex = -1;
    dialog.dataset.shortRefreshDialog = '';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<form><strong class="confirm-dialog-title">${title}</strong><p class="confirm-dialog-note">${note}</p><div class="confirm-dialog-actions"><button class="btn" type="button" data-short-refresh="cancel">取消</button><button class="btn btn-brand-soft" type="submit" data-short-refresh="keep">${keepLabel}</button></div></form>`;
    // Ignore any trailing mouseup/click from the outside pointerdown that closed the popover.
    let pointerArmed = false;
    dialog.addEventListener('pointerdown', () => { pointerArmed = true; }, true);
    dialog.addEventListener('click', event => {
      if (event.isTrusted && event.detail > 0 && !pointerArmed) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    const done = choice => { dialog.close(); dialog.remove(); syncTray(); scheduleQuotaRefresh(); resolve(choice); };
    dialog.querySelector('[data-short-refresh="cancel"]').addEventListener('click', () => done('cancel'));
    dialog.addEventListener('cancel', event => { event.preventDefault(); done('cancel'); });
    dialog.querySelector('form').addEventListener('submit', event => { event.preventDefault(); done('keep'); });
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    syncTray();
  });
}
function enqueueRefreshSettingsSave(nextLive, nextSpare) {
  const target = pendingRefreshIntervals || settings;
  if (nextLive === target.liveRefreshInterval && nextSpare === target.spareRefreshInterval) return refreshSettingsQueue;
  pendingRefreshIntervals = { liveRefreshInterval: nextLive, spareRefreshInterval: nextSpare };
  refreshSettingsQueue = refreshSettingsQueue.then(async () => {
    try {
      settings = check(await window.api.saveSettings({ ...settings, liveRefreshInterval: nextLive, spareRefreshInterval: nextSpare }));
      rememberRefreshMinutes();
      syncRefreshPopoverDom();
      if (loading) await loading;
      await loadStatus(true);
    } catch (error) {
      pendingRefreshIntervals = null;
      if (refreshPopoverOpen) refreshDraft = initRefreshDraft();
      syncRefreshPopoverDom();
      showToast(error.message, 'error');
    } finally {
      if (pendingRefreshIntervals?.liveRefreshInterval === nextLive && pendingRefreshIntervals?.spareRefreshInterval === nextSpare) {
        pendingRefreshIntervals = null;
      }
    }
  });
  return refreshSettingsQueue;
}
function persistRefreshDraft() {
  if (!refreshDraft) return refreshSettingsQueue;
  commitRefreshInputsToDraft();
  syncRefreshPopoverDom();
  const nextLive = refreshDraft.liveOn ? `${refreshDraft.liveMin}m` : 'manual';
  const nextSpare = refreshDraft.spareOn ? `${refreshDraft.spareMin}m` : 'manual';
  const target = pendingRefreshIntervals || settings;
  const shortLive = isShortRefresh(nextLive, target.liveRefreshInterval, refreshDraft.liveEdited) ? refreshDraft.liveMin : 0;
  const shortSpare = isShortRefresh(nextSpare, target.spareRefreshInterval, refreshDraft.spareEdited) ? refreshDraft.spareMin : 0;
  if (shortLive || shortSpare) {
    const fallbackLive = target.liveRefreshInterval, fallbackSpare = target.spareRefreshInterval;
    void askShortRefreshConfirm(shortLive, shortSpare).then(choice => {
      if (choice === 'keep') {
        void enqueueRefreshSettingsSave(nextLive, nextSpare);
      } else {
        if (shortLive) { lastLiveMinutes = parseIntervalMinutes(fallbackLive) || 30; writeLayout('refreshMinutes.live', String(lastLiveMinutes)); }
        if (shortSpare) { lastSpareMinutes = parseIntervalMinutes(fallbackSpare) || 30; writeLayout('refreshMinutes.spare', String(lastSpareMinutes)); }
        syncRefreshPopoverDom();
        const saveLive = shortLive ? fallbackLive : nextLive;
        const saveSpare = shortSpare ? fallbackSpare : nextSpare;
        if (saveLive !== (pendingRefreshIntervals || settings).liveRefreshInterval || saveSpare !== (pendingRefreshIntervals || settings).spareRefreshInterval) {
          void enqueueRefreshSettingsSave(saveLive, saveSpare);
        }
      }
    });
    return refreshSettingsQueue;
  }
  return enqueueRefreshSettingsSave(nextLive, nextSpare);
}
function toggleRefreshPopover() {
  if (refreshPopoverOpen) { closeRefreshPopover(); return; }
  refreshDraft = initRefreshDraft();
  refreshPopoverOpen = true;
  refreshPopoverRehydrated = false;
  syncRefreshPopoverDom();
}
function closeRefreshPopover() {
  if (!refreshPopoverOpen) return;
  const draftSnapshot = refreshDraft;
  refreshPopoverOpen = false;
  refreshPopoverRehydrated = false;
  refreshDraft = draftSnapshot;
  void persistRefreshDraft();
  refreshDraft = null;
  if (deferredWorkbenchRender) renderWorkbench();
  else syncRefreshPopoverDom();
  scheduleQuotaRefresh();
}
function toggleRefreshSwitch(kind) {
  if (!['live', 'spare'].includes(kind)) return;
  if (!refreshDraft) refreshDraft = initRefreshDraft();
  commitRefreshInputsToDraft();
  refreshDraft[`${kind}On`] = !refreshDraft[`${kind}On`];
  if (refreshDraft[`${kind}On`]) refreshDraft[`${kind}Edited`] = true;
  syncRefreshPopoverDom();
}

function startGroupHeaderPointer(event) {
  if (event.button !== 0 || groupDragState || marqueeState || filter.trim()) return;
  if (groupSettleFinish) groupSettleFinish();
  const headEl = event.target.closest('#accountGrid .account-group-head');
  if (!headEl) return;
  const section = headEl.closest('.account-plan-group[data-family]');
  const grid = $('accountGrid');
  if (!section || !grid || headEl.querySelector('.account-group-toggle:disabled')) return;
  if (groupCleanupTimer) {
    clearTimeout(groupCleanupTimer);
    groupCleanupTimer = null;
    grid.style.minHeight = '';
    grid.style.paddingTop = '';
  }
  const family = section.dataset.family;
  const secEls = [...grid.querySelectorAll('.account-plan-group[data-family]')].filter(el => el.dataset.family !== invalidGroup.key);
  const invalidEl = grid.querySelector(`.account-plan-group[data-family="${invalidGroup.key}"]`);
  const fromIdx = family === invalidGroup.key || secEls.length <= 1 ? -1 : secEls.indexOf(section);
  const headRect = headEl.getBoundingClientRect(), gridRect = grid.getBoundingClientRect();
  groupDragState = {
    pointerId: event.pointerId,
    downOnButton: !!event.target.closest('button'),
    family,
    headEl,
    grid,
    secEls,
    invalidEl,
    fromIdx,
    curIdx: fromIdx,
    initialX: event.clientX,
    initialY: event.clientY,
    pointerInHead: event.clientY - headRect.top,
    beforeTopInList: headRect.top - gridRect.top,
    beforeListHeight: gridRect.height,
    rowH: Math.max(18, Math.round(headRect.height)),
    gap: 10,
    padTop: 0,
    slotEl: null,
    anchorStartY: event.clientY,
    slotOffset: 0,
    pointerMoved: false,
    moved: false,
  };
}
function applyGroupDragShifts() {
  const s = groupDragState;
  if (!s) return;
  const step = s.rowH + s.gap;
  for (let i = 0; i < s.secEls.length; i++) {
    if (i === s.fromIdx) continue;
    const origBefore = i < s.fromIdx;
    const shift = origBefore && i >= s.curIdx ? step : !origBefore && i <= s.curIdx ? -step : 0;
    s.secEls[i].style.transform = shift ? `translateY(${shift}px)` : '';
  }
  if (s.slotEl) s.slotEl.style.top = `${s.padTop + s.curIdx * step}px`;
  s.slotOffset = (s.curIdx - s.fromIdx) * step;
}
function moveGroupHeaderPointer(event) {
  const s = groupDragState;
  if (!s) return;
  if (!s.pointerMoved && Math.hypot(event.clientX - s.initialX, event.clientY - s.initialY) >= 4) {
    s.pointerMoved = true;
    suppressGroupClick = true;
  }
  if (s.fromIdx < 0) return;
  if (!s.moved && Math.abs(event.clientY - s.initialY) < 4) return;
  if (!s.moved) {
    s.moved = true;
    suppressGroupClick = true;
    try { s.headEl.setPointerCapture(s.pointerId); } catch { /* Synthetic events may omit active pointer capture. */ }
    const step = s.rowH + s.gap;
    const totalRows = s.secEls.length + (s.invalidEl ? 1 : 0);
    const naturalFoldedTop = s.fromIdx * step;
    const foldedClusterH = totalRows * s.rowH + Math.max(0, totalRows - 1) * s.gap;
    s.padTop = Math.max(0, Math.min(
      Math.max(0, Math.round(s.beforeListHeight - foldedClusterH)),
      Math.round(s.beforeTopInList - naturalFoldedTop),
    ));
    s.grid.style.minHeight = `${Math.max(s.beforeListHeight, s.padTop + foldedClusterH)}px`;
    s.grid.classList.add('is-drag-folding');
    s.grid.style.paddingTop = `${s.padTop}px`;
    s.secEls.forEach((el, i) => {
      el.classList.add('is-temp-folded');
      if (i === s.fromIdx) el.classList.add('is-lifted');
      else el.classList.add('is-gliding');
    });
    if (s.invalidEl) s.invalidEl.classList.add('is-temp-folded', 'is-pinned-tail');
    s.anchorStartY = s.grid.getBoundingClientRect().top + s.padTop + naturalFoldedTop + s.pointerInHead;
    s.minDy = -s.fromIdx * step - 4;
    s.maxDy = (s.secEls.length - 1 - s.fromIdx) * step + 4;
    s.slotEl = document.createElement('div');
    s.slotEl.className = 'sort-slot-guide';
    s.slotEl.style.height = `${s.rowH}px`;
    s.grid.prepend(s.slotEl);
    applyGroupDragShifts();
  }
  const step = s.rowH + s.gap;
  const dy = Math.max(s.minDy, Math.min(s.maxDy, event.clientY - s.anchorStartY));
  s.secEls[s.fromIdx].style.transform = `translateY(${dy}px)`;
  const nextCurIdx = Math.max(0, Math.min(s.secEls.length - 1, Math.round((s.fromIdx * step + dy) / step)));
  if (nextCurIdx !== s.curIdx) {
    s.curIdx = nextCurIdx;
    applyGroupDragShifts();
  }
}
function endGroupHeaderPointer() {
  const s = groupDragState;
  if (!s) return;
  groupDragState = null;
  if (s.pointerMoved || s.moved) setTimeout(() => { suppressGroupClick = false; }, 0);
  if (!s.moved) {
    if (!s.pointerMoved && !s.downOnButton) s.headEl.querySelector('.account-group-toggle')?.click();
    if (deferredWorkbenchRender) renderWorkbench();
    return;
  }
  const orderedEls = [...s.secEls];
  if (s.curIdx !== s.fromIdx) {
    const [movedEl] = orderedEls.splice(s.fromIdx, 1);
    orderedEls.splice(s.curIdx, 0, movedEl);
    persistAccountGroupOrder(currentTab, orderedEls.map(el => el.dataset.family));
  }
  if (deferredWorkbenchRender) {
    s.slotEl?.remove();
    renderWorkbench();
    return;
  }
  const draggedEl = s.secEls[s.fromIdx];
  draggedEl.classList.add('is-gliding');
  draggedEl.style.transform = `translateY(${s.slotOffset}px)`;
  const settleMs = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 120;
  let timer = null;
  const finish = (skipDom = false) => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (groupSettleFinish === finish) groupSettleFinish = null;
    s.slotEl?.remove();
    if (skipDom || !s.grid.isConnected) return;
    orderedEls.forEach(el => {
      el.classList.remove('is-gliding', 'is-lifted');
      el.style.transform = '';
      s.grid.appendChild(el);
    });
    if (s.invalidEl) {
      s.invalidEl.classList.remove('is-pinned-tail');
      s.grid.appendChild(s.invalidEl);
    }
    s.grid.classList.remove('is-drag-folding');
    s.grid.style.paddingTop = '0px';
    orderedEls.forEach(el => el.classList.remove('is-temp-folded'));
    s.invalidEl?.classList.remove('is-temp-folded');
    groupCleanupTimer = setTimeout(() => {
      s.grid.style.minHeight = '';
      s.grid.style.paddingTop = '';
      groupCleanupTimer = null;
    }, settleMs ? 200 : 0);
  };
  groupSettleFinish = finish;
  timer = setTimeout(() => finish(false), settleMs);
}

function startMarqueePointer(event) {
  if (event.button !== 0 || marqueeState || groupDragState || currentTab === 'settings' || switchingAccount || document.querySelector('dialog[open]')) return;
  const wc = $('workspaceContent');
  if (!wc || !wc.contains(event.target)) return;
  if (!agentsData.find(a => a.id === currentTab)?.profiles.length) return;
  if (event.target.closest('button, input, textarea, select, a, label, summary, .account-group-head, .refresh-split-wrap, .provider-notice')) return;
  const rect = wc.getBoundingClientRect();
  if (event.clientX >= rect.left + wc.clientWidth || event.clientY >= rect.top + wc.clientHeight) return;
  const additive = event.shiftKey || event.metaKey || event.ctrlKey;
  marqueeState = {
    pointerId: event.pointerId,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startLocalX: event.clientX - rect.left + wc.scrollLeft,
    startLocalY: event.clientY - rect.top + wc.scrollTop,
    lastClientX: event.clientX,
    lastClientY: event.clientY,
    baseSelection: new Set(additive && selecting ? exportSelection : []),
    active: false,
    autoEntered: false,
    boxEl: null,
    scrollRaf: 0,
  };
}
function updateMarqueeSelection() {
  const s = marqueeState, wc = $('workspaceContent');
  if (!s?.active || !wc) return;
  const rect = wc.getBoundingClientRect();
  const curLocalX = Math.max(0, Math.min(wc.scrollWidth, s.lastClientX - rect.left + wc.scrollLeft));
  const curLocalY = Math.max(0, Math.min(wc.scrollHeight, s.lastClientY - rect.top + wc.scrollTop));
  const x1 = Math.min(s.startLocalX, curLocalX), y1 = Math.min(s.startLocalY, curLocalY);
  const w = Math.abs(curLocalX - s.startLocalX), h = Math.abs(curLocalY - s.startLocalY);
  Object.assign(s.boxEl.style, { left: `${x1}px`, top: `${y1}px`, width: `${w}px`, height: `${h}px` });

  const vx1 = x1 - wc.scrollLeft + rect.left, vy1 = y1 - wc.scrollTop + rect.top;
  const vx2 = vx1 + w, vy2 = vy1 + h;
  const next = new Set(s.baseSelection);
  wc.querySelectorAll('.active-session-card[data-profile], #accountGrid .account-card[data-profile]').forEach(card => {
    const profile = card.dataset.profile;
    if (!profile || card.offsetParent === null || card.closest('[hidden], .is-collapsed')) return;
    const cr = card.getBoundingClientRect();
    if (cr.right > vx1 && cr.left < vx2 && cr.bottom > vy1 && cr.top < vy2) {
      next.add(profileKey(card.dataset.agent, profile));
    }
  });

  if (!selecting && next.size > 0) {
    selecting = true;
    s.autoEntered = true;
    exportSelection.clear();
    next.forEach(k => exportSelection.add(k));
    renderWorkbench(true);
    wc.appendChild(s.boxEl);
    return;
  }
  if (selecting) {
    exportSelection.clear();
    next.forEach(k => exportSelection.add(k));
    syncSelectionDom();
  }
}
function tickMarqueeAutoScroll() {
  const s = marqueeState, wc = $('workspaceContent');
  if (!s?.active || !wc) return;
  const rect = wc.getBoundingClientRect(), edge = 34;
  let delta = 0;
  if (s.lastClientY < rect.top + edge) delta = -Math.ceil(((rect.top + edge - s.lastClientY) / edge) * 12);
  else if (s.lastClientY > rect.bottom - edge) delta = Math.ceil(((s.lastClientY - (rect.bottom - edge)) / edge) * 12);
  if (!delta) { s.scrollRaf = 0; return; }
  const before = wc.scrollTop;
  wc.scrollTop += delta;
  if (wc.scrollTop !== before) updateMarqueeSelection();
  s.scrollRaf = requestAnimationFrame(tickMarqueeAutoScroll);
}
function moveMarqueePointer(event) {
  const s = marqueeState, wc = $('workspaceContent');
  if (!s || !wc) return;
  s.lastClientX = event.clientX;
  s.lastClientY = event.clientY;
  if (!s.active) {
    if (Math.hypot(event.clientX - s.startClientX, event.clientY - s.startClientY) < 6) return;
    s.active = true;
    suppressMarqueeClick = true;
    try { wc.setPointerCapture(s.pointerId); } catch { /* Synthetic events may omit active pointer capture. */ }
    s.boxEl = document.createElement('div');
    s.boxEl.className = 'marquee-box';
    wc.appendChild(s.boxEl);
  }
  updateMarqueeSelection();
  if (!s.scrollRaf) s.scrollRaf = requestAnimationFrame(tickMarqueeAutoScroll);
}
function endMarqueePointer() {
  const s = marqueeState;
  if (!s) return;
  marqueeState = null;
  if (s.active) setTimeout(() => { suppressMarqueeClick = false; }, 0);
  if (s.scrollRaf) cancelAnimationFrame(s.scrollRaf);
  s.boxEl?.remove();
  pruneExportSelection();
  if (s.active && s.autoEntered && exportSelection.size === 0) {
    endSelection();
    return;
  }
  if (deferredWorkbenchRender) renderWorkbench();
}

function hasDraggedFiles(event) {
  return Boolean(event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files'));
}
function canAcceptPageFileDrop(event) {
  return hasDraggedFiles(event) && !switchingAccount && !activeDialog.busy && !document.querySelector('dialog[open]');
}

document.addEventListener('click', event => {
  if (!suppressGroupClick && !suppressMarqueeClick) return;
  suppressGroupClick = false;
  suppressMarqueeClick = false;
  event.preventDefault();
  event.stopPropagation();
}, true);
document.addEventListener('click', async event => {
  const target = event.target.closest('[data-action]');
  if (!target) {
    if (selecting && currentTab !== 'settings' && !document.querySelector('dialog[open]') &&
        event.target.closest('#workspaceContent') &&
        !event.target.closest('[data-account-context], button, input, textarea, select, a, label, summary, .pool-tools, .current-section-head, .account-group-head, .provider-notice, .refresh-popover')) {
      endSelection();
    }
    return;
  }
  if (target.disabled || target.getAttribute('aria-disabled') === 'true') return;
  if (target.dataset.action === 'appUpdate') { await handleAppUpdateAction(target.dataset.updateAction); return; }
  const action = actions[target.dataset.action];
  if (!action) return;
  const disable = target.tagName === 'BUTTON' && !target.matches('[data-refresh-account],[data-action=fetchRelayModels],[data-action=refreshRelay],[data-action=toggleRefreshPopover],[data-action=toggleRefreshSwitch]');
  if (disable) target.disabled = true;
  try { await action(target.dataset.agent || currentTab, target.dataset.profile, target); }
  catch (error) { if (target.closest('#saveModalOverlay')) showAddError(error); else showToast(error.message, 'error'); }
  finally { if (disable && target.isConnected) target.disabled = false; }
});
function openAccountContext(event) {
  if(selecting||event.defaultPrevented||document.querySelector('dialog[open]'))return;
  const card=event.target.closest('[data-account-context]');
  if(!card)return;
  event.preventDefault();
  inputModality=event.type==='keydown'?'keyboard':'pointer';
  const trigger=event.target.closest('button,[tabindex="0"]')||card;
  openAccountDetails(card.dataset.agent,card.dataset.profile,trigger);
}
document.addEventListener('pointerdown',event=>{
  inputModality='pointer';
  document.querySelectorAll('[data-keyboard-focus]').forEach(element=>element.removeAttribute('data-keyboard-focus'));
  if (refreshPopoverOpen && !event.target.closest('#refreshPopover, #btnRefreshClock')) closeRefreshPopover();
  const phrase = event.target.closest('[data-refresh-phrase]');
  if (phrase) {
    const kind = phrase.dataset.refreshPhrase;
    if (!refreshDraft) refreshDraft = initRefreshDraft();
    if (!refreshDraft[`${kind}On`]) {
      refreshDraft[`${kind}On`] = true;
      refreshDraft[`${kind}Edited`] = true;
      syncRefreshPopoverDom();
      requestAnimationFrame(() => $(`refresh-${kind}-input`)?.select());
    }
  }
  startGroupHeaderPointer(event);
  startMarqueePointer(event);
},true);
window.addEventListener('pointermove', event => {
  moveGroupHeaderPointer(event);
  moveMarqueePointer(event);
});
window.addEventListener('pointerup', () => {
  endGroupHeaderPointer();
  endMarqueePointer();
});
window.addEventListener('pointercancel', () => {
  endGroupHeaderPointer();
  endMarqueePointer();
});
window.addEventListener('dragenter', event => {
  if (canAcceptPageFileDrop(event)) { event.preventDefault(); $('pageDropOverlay').hidden = false; }
});
window.addEventListener('dragover', event => {
  if (canAcceptPageFileDrop(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; $('pageDropOverlay').hidden = false; }
});
window.addEventListener('dragleave', event => {
  if (!event.relatedTarget || !document.documentElement.contains(event.relatedTarget)) $('pageDropOverlay').hidden = true;
});
window.addEventListener('drop', event => {
  $('pageDropOverlay').hidden = true;
  if (event.defaultPrevented || !canAcceptPageFileDrop(event)) return;
  event.preventDefault();
  const files = event.dataTransfer?.files;
  if (!files?.length) return;
  if (files.length !== 1) { showToast('请拖入一个账号文件', 'error'); return; }
  const targetAgent = agentEnabled(currentTab) ? currentTab : lastAgentTab;
  if (currentTab === 'settings') selectTab(targetAgent);
  openSaveModal(targetAgent, undefined, 'session');
  chooseImportFile(files[0]).catch(showAddError);
});
document.addEventListener('keydown',()=>{inputModality='keyboard';},true);
document.addEventListener('focusin', event => {
  const kind = event.target.dataset?.refreshInput;
  if (!kind) return;
  if (!refreshDraft) refreshDraft = initRefreshDraft();
  if (!refreshDraft[`${kind}On`]) {
    refreshDraft[`${kind}On`] = true;
    refreshDraft[`${kind}Edited`] = true;
    syncRefreshPopoverDom();
  }
});
document.addEventListener('focusout',event=>{
  event.target.removeAttribute('data-keyboard-focus');
  if (event.target.dataset?.refreshInput && refreshPopoverOpen) {
    commitRefreshInputsToDraft();
    syncRefreshPopoverDom();
  }
});
document.addEventListener('contextmenu',openAccountContext);
document.addEventListener('input', event => {
  if (event.target.id === 'accountSearch') { filter = event.target.value; renderCards(); return; }
  const kind = event.target.dataset?.refreshInput;
  if (kind) {
    if (!refreshDraft) refreshDraft = initRefreshDraft();
    refreshDraft[`${kind}On`] = true;
    refreshDraft[`${kind}Edited`] = true;
    const n = Number.parseInt(event.target.value.trim(), 10);
    if (Number.isFinite(n) && n >= 1) refreshDraft[`${kind}Min`] = Math.min(1440, n);
    syncRefreshPopoverDom();
  }
});
document.addEventListener('change', async event => {
  if (event.target.id === 'autoCheckUpdates') { await handleAppUpdateAction('auto', event.target.checked); return; }
  if (event.target.id === 'autoDownloadUpdates') { await handleAppUpdateAction('autoDownload', event.target.checked); return; }
  if(event.target.matches('[data-delete-logout]')) {
    const dialog=event.target.closest('[data-account-details]');
    if(dialog){dialog.deleteLogout=event.target.checked;updateAccountDetails();dialog.querySelector('[data-delete-logout]')?.focus();}
    return;
  }
  if (!event.target.closest('.export-mode-tabs') && !event.target.matches('.setting-options input')) return;
  if (event.target.closest('.export-mode-tabs')) return;
  document.querySelectorAll('.settings-preferences .setting-options input').forEach(input => { input.disabled = true; });
  const { name, value } = event.target;
  try {
    settings = check(await window.api.saveSettings({ ...settings, [name]: value === 'true' }));
    if (name === 'passwordlessExport') writeLayout('plainExportCount', '0');
    if (name === 'showResetTimes') syncTray();
  }
  catch (error) { showToast(error.message, 'error'); }
  finally {
    document.querySelectorAll('.settings-preferences .setting-options input').forEach(input => {
      input.checked = String(Boolean(settings[input.name])) === input.value; input.disabled = false;
    });
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.dataset?.refreshInput) {
    event.preventDefault();
    closeRefreshPopover();
    return;
  }
  if (event.key === 'Escape') {
    if (refreshPopoverOpen) {
      event.preventDefault();
      closeRefreshPopover();
      return;
    }
    if (selecting && !document.querySelector('dialog[open]') && document.activeElement?.id !== 'accountSearch') {
      event.preventDefault();
      endSelection();
      return;
    }
  }
  if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key) && event.target.matches('.account-group-toggle')) {
    event.preventDefault();
    stepAccountGroupOrder(currentTab, event.target.dataset.family, event.key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')){openAccountContext(event);return;}
  if (event.target.matches('.active-session-card.selectable') && ['Enter', ' '].includes(event.key)) { event.preventDefault(); event.target.click(); }
  else if(event.key==='Enter'&&event.target.matches('[data-account-context]'))openAccountContext(event);
});
async function resumeQuotaRefresh(platform) {
  if (!quotaInitialized || quotaPaused || isUserOperating()) return;
  await loadStatus(true);
  if (canAutoRefresh() && !statusRetryAt && !isUserOperating()) return platform ? refreshAll(false, platform, 'on-open') : refreshAll(false);
}
window.api.onQuotaPower?.(paused => {
  quotaPaused = paused;
  clearTimeout(quotaRefreshTimer);
  if (!paused) void resumeQuotaRefresh();
});
window.api.onQuotaOpen?.(platform => {
  const selected = platform || currentTab;
  if (quotaInitialized) void resumeQuotaRefresh(selected);
  else initialOpenPlatform = selected;
});
// Age the tray snapshot and reset labels without another network request.
let mainWindowVisible = !document.hidden;
window.api.onMainVisibility?.(visible => { mainWindowVisible = visible; });
window.api.onRelayUsageUpdated?.(() => {
  if (loading) loading.finally(() => { void loadStatus(true); });
  else void loadStatus(true);
});
let displayedDay = new Date(Date.now()).toDateString();
function updateDisplayedTime() {
  const day = new Date(Date.now()).toDateString();
  const dayChanged = day !== displayedDay;
  displayedDay = day;
  if (dayChanged) updateAccountDetails();
  if (quotaPaused && !dayChanged) return;
  const freshCount = freshTrayRows.length;
  freshTrayRows = freshTrayRows.filter(({row,status,agent,isLive}) => {
    if (!stale(status, agent, isLive)) return true;
    row.cached = true;
    return false;
  });
  syncTray(dayChanged, freshTrayRows.length !== freshCount);
  if (currentTab !== 'settings' && (dayChanged || mainWindowVisible && !selecting && !refreshPopoverOpen && !groupDragState && !marqueeState &&
      !document.querySelector('dialog[open], details[open]') && !$('accountSearch')?.matches(':focus'))) renderWorkbench();
}
setInterval(updateDisplayedTime, 30000);
const resizer = $('sidebarResizer');
let resizing = false;
function readLayout(key, fallback) { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } }
function writeLayout(key, value) { try { localStorage.setItem(key, value); } catch { /* Private storage may be unavailable. */ } }
function setSidebarWidth(width) {
  $('appSidebar').style.width = `${width}px`;
  document.documentElement.style.setProperty('--sidebar-width', `${width}px`);
}
function applySidebar() {
  if(readLayout('sidebarLayoutVersion','')!=='3'){
    const previous=Number(readLayout('sidebarWidth','152'));
    writeLayout('sidebarWidth',Number.isFinite(previous)&&![176,216].includes(previous)?Math.max(144,Math.min(184,previous)):152);
    writeLayout('sidebarLayoutVersion','3');
  }
  const collapsed = readLayout('sidebarCollapsed', 'false') === 'true';
  $('appSidebar').classList.toggle('collapsed', collapsed);
  const storedWidth = Number(readLayout('sidebarWidth', '152'));
  setSidebarWidth(collapsed ? 56 : Number.isFinite(storedWidth) ? Math.max(144, Math.min(184, storedWidth)) : 152);
  $('sidebarToggle').setAttribute('aria-expanded', String(!collapsed));
  $('sidebarToggle').title = collapsed ? '展开侧边栏' : '收起侧边栏';
  $('sidebarToggle').setAttribute('aria-label', $('sidebarToggle').title);
  syncSidebarLabels();
  syncWindowLayout();
}
function syncSidebarLabels() {
  const collapsed=$('appSidebar').classList.contains('collapsed');
  DEFAULT_AGENTS.forEach(agent=>{
    const nav=$(`nav-${agent.id}`),count=$(`badge-count-${agent.id}`).textContent;
    const label=`${agent.label} · ${count} 个账号`;
    nav.setAttribute('aria-label',label);nav.removeAttribute('title');
    if(collapsed)nav.dataset.tooltip=label;else delete nav.dataset.tooltip;
  });
}
function syncWindowLayout() {
  const collapsed=$('appSidebar').classList.contains('collapsed');
  const width=parseInt($('appSidebar').style.width,10);
  window.api.setSidebarLayout(collapsed,width).then(check).catch(error=>showToast(error.message,'error'));
}
function toggleSidebar() {
  writeLayout('sidebarCollapsed', String(!$('appSidebar').classList.contains('collapsed')));
  applySidebar();
}
resizer.addEventListener('mousedown', event => { if (!$('appSidebar').classList.contains('collapsed')) { resizing = true; event.preventDefault(); } });
window.addEventListener('mousemove', event => { if (resizing) setSidebarWidth(Math.max(144, Math.min(184, event.clientX))); });
window.addEventListener('mouseup', () => {
  if(resizing){writeLayout('sidebarWidth',parseInt($('appSidebar').style.width,10));syncWindowLayout();}
  resizing=false;
});
// Bound card growth while letting the actual workspace determine how many fit.
new ResizeObserver(([entry])=>{
  const styles=getComputedStyle(entry.target),min=parseFloat(styles.getPropertyValue('--pool-card-min')),max=parseFloat(styles.getPropertyValue('--pool-card-max')),gap=parseFloat(styles.getPropertyValue('--pool-card-gap'));
  const columns=Math.max(1,Math.floor((entry.contentRect.width+gap)/(min+gap)));
  const cap=`${columns*max+(columns-1)*gap}px`;
  if(entry.target.style.getPropertyValue('--pool-max-width')!==cap)entry.target.style.setProperty('--pool-max-width',cap);
}).observe($('workspaceContent'));
DEFAULT_AGENTS.forEach(a => { $(`logo-nav-${a.id}`).innerHTML = agentLogo(a.id, 'sidebar'); });
if (window.api?.windowChrome === 'win32-overlay') document.documentElement.dataset.windowChrome = 'win32-overlay';
applySidebar();
renderWorkbench();
window.api.onAppUpdateState?.(state => {
  if (state.status !== appUpdateState.status || state.message !== appUpdateState.message) {
    appUpdateFeedback = ''; appUpdateFeedbackError = false;
  }
  appUpdateRevision++; appUpdateState = state; updateAppUpdatePanel();
});
window.api.onAppQuitState?.(state => {
  $('quitWaiting').hidden = !state.waiting;
  $('viewTitle').hidden = !!state.waiting;
});
if (window.api.updateTray) {
  // A closed dialog may be removed before its deferred toggle event reaches the document.
  document.addEventListener('beforetoggle', event => {
    if (event.target instanceof HTMLDialogElement) queueMicrotask(() => syncTray());
  }, true);
}
window.api.onTrayCommand?.(async command => {
  let result;
  try {
    result = await handleTrayCommand(command);
  } catch (error) {
    if (command.action !== 'switch') return showToast(error.message,'error');
    result = { error: error.message };
  }
  if (command.action === 'switch') await window.api.replyTraySwitch(command.request, result || {});
});
void readAppUpdateState(true);
Promise.all([window.api.getSettings(), window.api.getQuotaPaused?.() ?? false]).then(([prefs, paused]) => {
  settings = check(prefs);
  rememberRefreshMinutes();
  quotaPaused ??= paused;
}).catch(error => showToast(error.message, 'error')).then(() => loadStatus()).then(() => {
  quotaInitialized = true;
  selectTab(currentTab);
  window.api.trayReady?.();
  scheduleQuotaRefresh();
  if (canAutoRefresh()) {
    if (initialOpenPlatform) void refreshAll(false, initialOpenPlatform, 'on-open');
    return refreshAll(false);
  }
});
