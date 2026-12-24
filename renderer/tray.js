'use strict';

const panel = window.trayPanel;
const $ = id => document.getElementById(id);
const tabs = [...document.querySelectorAll('[role=tab]')];
const choices = $('choices');
let snapshot = { groups: [] }, agent = 'codex', panelHeight;
let switching;
const group = () => snapshot.groups.find(g => g.id === agent);
const dispatch = (action, name) => panel.action({ action, ...(group() ? { agent } : {}), ...(name === undefined ? {} : { name }) });

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function relayTitle(account) {
  const r = account.relay;
  const status = r.probeError ? [r.probeError, r.detail !== r.probeError && r.detail] :
    [r.latencyMs && `上次连通测速 ${r.latencyMs}ms`];
  const unlimitedMeta = [r.balanceUsedText && `已用 ${r.balanceUsedText}`, r.balanceCached && '上次记录'].filter(Boolean).join('，');
  const balance = r.hasBalance
    ? (r.balanceUnlimited
      ? `令牌为无限额度${unlimitedMeta ? `（${unlimitedMeta}）` : ''}，在网站控制台改为具体额度可显示余额`
      : `余额 ${r.balanceText}${r.balanceCached ? '（上次记录）' : ''}`)
    : '';
  return [account.label, 'API', balance, '吞吐 ' + r.throughput, '缓存 ' + r.cache, '已用 ' + r.used, ...status].filter(Boolean).join(' · ');
}

function relaySpeed(r, narrow = false) {
  const rate = narrow ? (r.throughputTight || r.throughputCompact) : r.throughputCompact;
  const text = narrow && r.probeError === '连接超时' ? '超时' : r.probeError || rate;
  const tone = r.probeError ? 'error relay-failed' : r.tpsTone;
  return element(narrow ? 'span' : 'strong', (narrow ? 'chip relay-chip ' : 'amount ') + 'relay-' + tone, text);
}

function relayCell(label, note, valueNode) {
  const cell = element('div', 'period');
  cell.append(element('span', 'period-label', label), element('span', 'period-reset', note), valueNode);
  return cell;
}

function fitPanel() {
  const height = Math.ceil($('panel').getBoundingClientRect().height);
  if (height === panelHeight) return;
  panelHeight = height;
  panel.resize(height);
}

let nextQuotaReset = Infinity;
function quotaView(slot) {
  const view = AccountPolicy.quotaWindowView(slot, slot.invalidated);
  if (!view.invalidated && Number.isFinite(slot.resetsAt)) nextQuotaReset = Math.min(nextQuotaReset, slot.resetsAt * 1000);
  return { label: slot.label, resetsAt: slot.resetsAt, ...view };
}
function renderChoices(data) {
  const accounts = data?.alternates || [], hasQuota = !!data?.canRefresh;
  $('content').classList.toggle('no-quota', !hasQuota);
  choices.hidden = !accounts.length;
  const runs = [];
  if (hasQuota) {
    for (let i = 0; i < accounts.length; i++) {
      const account = accounts[i], isRelay = !!account.relay, title = account.group || account.plan || '其他';
      const last = runs.at(-1);
      if (last && last.title === title && last.isRelay === isRelay) { last.count++; last.free &&= !!account.free; }
      else runs.push({ start: i, key: runs.length + ':' + title, title, count: 1, free: !!account.free, isRelay });
    }
  }
  const anyRelayBalance = accounts.some(a => a.relay?.hasBalance);
  $('add').hidden = !data || !!data.total;
  $('add').disabled = !!snapshot.switching;
  const empty = $('empty');
  empty.hidden = !data?.total || !!accounts.length;
  if (!empty.hidden) empty.textContent = data?.switchUnsupported ? '当前配置暂不支持切换' : '暂无可切换备用项，请在主窗口更新凭据';
  const rows = new Map([...choices.querySelectorAll('.alternative')].map(row => [row.accountName, row]));
  const headers = new Map([...choices.querySelectorAll('.plan-group')].map(el => [el.dataset.groupKey, el]));
  const focused = document.activeElement, scroll = choices.scrollTop;
  const runStarts = hasQuota ? new Map(runs.map(run => [run.start, run])) : null;
  let cursor = 0;
  const place = node => {
    if (choices.children[cursor] !== node) choices.insertBefore(node, choices.children[cursor] || null);
    cursor++;
  };
  accounts.forEach((account, index) => {
    const run = runStarts?.get(index);
    if (run) {
      let head = headers.get(run.key);
      if (!head) {
        head = element('div', 'plan-group');
        head.dataset.groupKey = run.key;
        head.setAttribute('role', 'presentation');
      }
      headers.delete(run.key);
      head.toggleAttribute('data-free', run.free);
      const cols = run.isRelay ? ['吞吐', anyRelayBalance ? '余额' : '缓存'] : ['5h', '7d'];
      head.replaceChildren(
        element('span', 'plan-group-name', run.title),
        element('span', 'plan-group-count', String(run.count)),
        element('span', 'group-col', cols[0]),
        element('span', 'group-col', cols[1]),
      );
      place(head);
    }
    let row = rows.get(account.name);
    if (!row) {
      row = element('button', 'alternative choice-grid');
      row.accountName = account.name;
      row.onclick = () => switchAccount(row);
    }
    rows.delete(account.name);
    row.disabled = !!snapshot.switching;
    row.toggleAttribute('data-free', !!account.free);
    const identity = element('span', 'alt-identity');
    identity.append(element('span', 'alt-name', account.label));
    row.replaceChildren(identity);
    const slots = account.windows.map(quotaView);
    if (account.weeklyPro || (!hasQuota && account.plan)) identity.append(element('span', 'plan', account.weeklyPro ? 'PRO' : account.plan));
    if (account.expiry) {
      const exp = element('span', 'expiry', account.expiry.text);
      exp.dataset.expiry = account.expiry.level;
      identity.append(exp);
    }
    const description = slots.map(w => w.label + ' ' + w.text).join(' · ');
    const statusNote = account.errorLabel || ((account.cached || slots.some(w => w.invalidated)) && '上次记录');
    row.title = [account.label, account.plan, description, statusNote].filter(Boolean).join(' · ');
    if (account.relay) {
      const r = account.relay;
      row.title = relayTitle(account);
      const second = anyRelayBalance
        ? (r.hasBalance ? element('span', 'chip relay-chip relay-' + r.balanceTone, r.balanceTight || r.balanceCompact) : element('span', 'chip relay-chip note', '—'))
        : element('span', 'chip relay-chip relay-' + r.cacheTone, r.cache);
      row.append(relaySpeed(r,true), second);
    } else if (hasQuota) {
      if (slots.some(w => !['5h','7d'].includes(w.label)) || new Set(slots.map(w => w.label)).size !== slots.length) {
        const summary = element('span', 'unusual');
        for (const slot of slots) {
          if (summary.childNodes.length) summary.append(' · ');
          const part = element('span', '', slot.label + ' ' + slot.text);
          if (slot.tone) part.dataset.tone = slot.tone;
          summary.append(part);
        }
        row.append(summary);
      } else {
        for (const label of ['5h', '7d']) {
          const slot = slots.find(w => w.label === label);
          const unlimited = label === '5h' && account.weeklyPro;
          const chip = element('span', unlimited ? 'chip unlimited' : 'chip', unlimited ? '不限' : (slot?.text || '—'));
          if (!unlimited && slot?.tone) chip.dataset.tone = slot.tone;
          chip.title = unlimited ? '无 5h 窗口限制' : label + ' 剩余 ' + chip.textContent;
          chip.setAttribute('aria-label', chip.title);
          row.append(chip);
        }
      }
    }
    place(row);
  });
  rows.forEach(row => row.remove());
  headers.forEach(head => head.remove());
  if (focused?.classList.contains('alternative') && document.activeElement !== focused) {
    (focused.isConnected && !focused.disabled ? focused : $(agent)).focus({ preventScroll: true });
  }
  choices.scrollTop = scroll;
}

function selectPlatform(id) {
  if (agent !== id) { switching = undefined; choices.scrollTop = 0; }
  agent = id;
  render();
  $(id).focus({ preventScroll: true });
}
for (const tab of tabs) {
  tab.insertAdjacentHTML('afterbegin', agentLogo(tab.id, 'tray'));
  tab.querySelector('svg').setAttribute('aria-hidden', 'true');
  tab.onclick = () => selectPlatform(tab.id);
  tab.onkeydown = event => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const enabled = tabs.filter(t => !t.disabled);
    const idx = enabled.indexOf(tab);
    const next = event.key === 'Home' ? enabled[0]
      : event.key === 'End' ? enabled.at(-1)
      : enabled[(idx + (event.key === 'ArrowRight' ? 1 : enabled.length - 1)) % enabled.length];
    if (next) selectPlatform(next.id);
  };
}

function renderHome(content, data) {
  const account = data?.current;
  if (!account && !data?.unmanaged) {
    content.append(element('span', 'note', data ? data.unavailable || (agent === 'claude' ? '暂未接入 API' : '尚未登录') : '正在读取账号…'));
    return;
  }
  const slots = account?.windows.map(quotaView) || [];
  if (account) {
    const identity = element('div', 'identity');
    if (account.expired || account.relay?.probeError) identity.dataset.state = 'expired';
    else if (account.errorLabel) identity.dataset.state = 'error';
    const name = element('strong', 'nickname', account.label);
    name.title = account.label;
    identity.append(name);
    if (account.plan) identity.append(element('span', account.relay ? 'plan plan-api' : 'plan', account.weeklyPro ? 'PRO' : account.plan));
    if (account.expiry) {
      const exp = element('span', 'expiry', account.expiry.text);
      exp.dataset.expiry = account.expiry.level;
      identity.append(exp);
    }
    if (account.expired) {
      const tag = element('span', 'cached is-expired', '凭据失效');
      if (account.errorDetail) tag.title = account.errorDetail;
      identity.append(tag);
    } else if (slots.length && (account.errorLabel || account.cached || slots.some(w => w.invalidated))) {
      const tag = element('span', 'cached', account.errorLabel || '上次记录');
      if (account.errorDetail) tag.title = account.errorDetail;
      identity.append(tag);
    }
    if (account.relay) {
      const r = account.relay;
      if (r.probeError || r.latencyMs) {
        const lat = element('span', r.probeError ? 'tray-latency relay-error' : 'tray-latency note', r.probeError || r.latencyMs + 'ms');
        if (r.probeError && r.detail && !r.detail.includes('@')) lat.title = r.detail;
        identity.append(lat);
      }
    }
    if (data.unmanaged) {
      const save = element('button', 'save-inline', '保存');
      save.onclick = () => dispatch('save');
      identity.append(save);
    }
    content.append(identity);
    if (account.relay) {
      const r = account.relay;
      const quotas = element('div', 'quotas relay-quotas');
      quotas.title = relayTitle(account);
      if (r.hasBalance) {
        const balNote = r.balanceUnlimited && r.balanceUsedText ? '已用 ' + r.balanceUsedText
          : r.totalTokens ? '已用 ' + r.used : (r.balanceCached ? '上次记录' : r.host);
        const balVal = element('strong', 'amount relay-' + r.balanceTone, r.balanceCompact || r.balanceText);
        quotas.append(relayCell('剩余余额', balNote, balVal), relayCell('吞吐速率', '缓存 ' + r.cache, relaySpeed(r)));
      } else {
        const speedNote = r.totalTokens ? (r.value === '—' ? '' : '约 ' + r.value) : r.host;
        const cacheNote = r.totalTokens ? '已用 ' + r.used : '';
        quotas.append(relayCell('吞吐速率', speedNote, relaySpeed(r)), relayCell('缓存命中', cacheNote, element('strong', 'amount relay-' + r.cacheTone, r.cache)));
      }
      content.append(quotas);
      return;
    }
  }
  if (!account || account.expired) {
    const btn = element('button', 'recovery', account ? '更新凭据' : '保存当前登录');
    btn.onclick = () => account ? dispatch('update', account.name) : dispatch('save');
    content.append(btn);
    return;
  }
  if (!slots.length) {
    if (data.canRefresh) {
      const note = element('span', 'note', account.errorLabel || '暂无额度数据');
      if (account.errorDetail) note.title = account.errorDetail;
      content.append(note);
    }
    return;
  }
  const quotas = element('div', slots.length > 2 ? 'quotas multiple' : 'quotas');
  for (const slot of slots) {
    const cell = element('div', 'period');
    if (slot.tone) cell.dataset.tone = slot.tone;
    const reset = element('span', 'period-reset');
    reset.dataset.at = slot.resetsAt ?? '';
    cell.append(element('span', 'period-label', slot.label + ' 剩余'), element('strong', 'amount', slot.text), reset);
    if (slot.remaining !== undefined) {
      const meter = element('progress', 'meter');
      meter.max = 100; meter.value = slot.remaining;
      meter.setAttribute('aria-hidden', 'true');
      cell.append(meter);
    }
    quotas.append(cell);
  }
  content.append(quotas);
  updateResetTimes();
}
function updateResetTimes() {
  for (const reset of document.querySelectorAll('.period-reset[data-at]')) {
    const text = AccountPolicy.resetText(Number(reset.dataset.at), snapshot.countdown);
    reset.textContent = '↻ ' + text;
    reset.title = text === '—' ? '未提供重置时间' : '重置时间：' + text;
  }
}

function renderSwitch() {
  $('switchPrompt').hidden = !switching;
  $('content').hidden = !!switching;
  if (!switching) return;
  const { label, confirmation, message, busy } = switching;
  $('switchName').textContent = '切换到 ' + label;
  $('switchName').title = label;
  $('switchDetail').textContent = busy ? '正在切换…' : message || [
    confirmation.restricted && `该账号当前在官方侧${confirmation.restricted}（一般不影响主账号），建议确认恢复后再切换。`,
    confirmation.frequentMinutes !== undefined && `距上次切换${confirmation.frequentMinutes < 1 ? '不足 1' : '仅 ' + confirmation.frequentMinutes} 分钟。频繁换号接力同一对话较易触发官方限制，重开后建议新开对话。`,
    confirmation.clients.length && `将退出 ${confirmation.clients.join('、')}，切换后重新打开。请先结束正在进行的任务。`,
    confirmation.interrupted && '将先核对上次中断的切换。',
    confirmation.recovery,
    confirmation.unsaved?.detail,
    confirmation.migration && '完整凭据将存入桌面和 CLI 的私有登录文件，核对后移除旧钥匙串项。',
  ].filter(Boolean).join('\n');
  $('cancelSwitch').hidden = busy;
  $('cancelSwitch').textContent = message ? '返回' : '取消';
  $('skipSave').hidden = busy || !confirmation?.unsaved;
  $('skipSave').textContent = confirmation?.recovery ? '不保存并切换' : '直接切换';
  $('confirmSwitch').hidden = busy || !confirmation;
  if (confirmation) $('confirmSwitch').textContent = confirmation.recovery ? (confirmation.unsaved ? '保存并切换' : '恢复并切换') : confirmation.unsaved ? '保存并切换' : confirmation.clients.length ? '退出并切换' : confirmation.restricted ? '仍要切换' : '确认切换';
}
async function switchAccount(row, saveUnmanaged) {
  if (switching?.busy || (!row && !switching?.confirmation)) return;
  const draft = switching ||= { name: row.accountName, label: row.querySelector('.alt-name').textContent };
  const decision = draft.confirmation && { token: draft.confirmation.token, saveUnmanaged };
  draft.busy = true;
  render();
  let result;
  try { result = await panel.action({ action:'switch', agent, name:draft.name, decision }); }
  catch (error) { result = { error:error.message }; }
  if (switching !== draft) return;
  draft.busy = false;
  draft.confirmation = result?.confirmation;
  draft.message = result?.error || result?.warning;
  if (!draft.confirmation && !draft.message) {
    if (result?.canceled) return cancelSwitch();
    switching = undefined;
    return panel.close();
  }
  render();
  const focusConfirm = draft.confirmation && !draft.confirmation.restricted && draft.confirmation.frequentMinutes === undefined && draft.confirmation.unsaved?.saveByDefault !== false;
  $(focusConfirm ? 'confirmSwitch' : 'cancelSwitch').focus();
}
function cancelSwitch() {
  const name = switching?.name;
  switching = undefined;
  render();
  ([...choices.querySelectorAll('.alternative')].find(row => row.accountName === name && !row.disabled) || $(agent)).focus({ preventScroll:true });
}
function render() {
  nextQuotaReset = Infinity;
  const data = group(), current = $('current');
  for (const tab of tabs) {
    tab.disabled = !!switching?.busy || (!!snapshot.groups.length && !snapshot.groups.some(g => g.id === tab.id));
    tab.setAttribute('aria-selected', String(agent === tab.id));
    tab.tabIndex = agent === tab.id ? 0 : -1;
  }
  $('content').setAttribute('aria-labelledby', agent);
  const restoreAction = document.activeElement.matches('#current .recovery, #current .save-inline');
  current.replaceChildren();
  renderHome(current, data);
  if (restoreAction) (current.querySelector('.recovery, .save-inline') || $(agent)).focus({ preventScroll:true });
  renderChoices(data);
  renderSwitch();
  $('refresh').hidden = data?.canRefresh === false;
  $('refresh').disabled = !!switching || !!snapshot.switching || !!snapshot.menu?.blocked || !data?.hasTargets || !!data.bulkRefreshing;
  $('refresh').setAttribute('aria-busy', String(!!data?.refreshing));
}

$('refresh').onclick = () => dispatch('refresh');
panel.onRefresh(() => $('refresh').click());
$('add').onclick = () => dispatch('add');
$('open').onclick = () => dispatch('open');
$('quit').onclick = () => dispatch('quit');
$('confirmSwitch').onclick = () => switchAccount(null, true);
$('skipSave').onclick = () => switchAccount(null, false);
$('cancelSwitch').onclick = cancelSwitch;
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    if (switching && !switching.busy) cancelSwitch();
    else panel.close();
    return;
  }
  const button = event.target.closest('button');
  if (event.key === 'Enter' && (button?.classList.contains('alternative') ||
      (switching && !switching.busy && (!button || $('switchPrompt').contains(button))))) {
    event.preventDefault();
    if (!event.repeat) (button || $('confirmSwitch')).click();
    return;
  }
  if (!['ArrowDown','ArrowUp'].includes(event.key) || switching || choices.hidden || snapshot.switching) return;
  event.preventDefault();
  const items = [...choices.querySelectorAll('.alternative:not(:disabled)')];
  if (!items.length) return;
  const index = items.indexOf(document.activeElement), down = event.key === 'ArrowDown';
  const target = items[index < 0 ? (down ? 0 : items.length - 1) : (index + (down ? 1 : items.length - 1)) % items.length];
  target.focus();
  const head = target.previousElementSibling, top = head ? head.offsetTop - choices.offsetTop : 0;
  if (head?.classList.contains('plan-group') && choices.scrollTop > top) choices.scrollTop = top;
});
const contentObserver = new ResizeObserver(fitPanel);
function updateQuotaClock() {
  if (document.hidden) return;
  if (Date.now() >= nextQuotaReset) render();
  else if (snapshot.countdown) updateResetTimes();
}
setInterval(updateQuotaClock, 30000);
panel.onState((state, reset) => {
  if (reset) { panelHeight = undefined; switching = undefined; }
  snapshot = state || { groups: [] };
  if (reset || !group()) agent = snapshot.groups.find(g => g.id === snapshot.selectedAgent)?.id || snapshot.groups[0]?.id || 'codex';
  if (reset) choices.scrollTop = 0;
  render();
  if (reset) {
    contentObserver.observe($('panel'));
    document.activeElement?.blur();
    fitPanel();
  }
});
window.addEventListener('blur', () => { switching = undefined; });
panel.ready();
