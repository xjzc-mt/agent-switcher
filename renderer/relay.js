function relayBadge(unsaved) {
  return '<span class="relay-badge">API</span>' + (unsaved
    ? '<span class="current-plan">未保存</span><button class="relay-link" data-action="saveCurrentRelay">保存当前 API</button>' : '');
}

function relayLatency({ latencyMs: ms, probeError }) {
  const latency = probeError || (ms ? ms + 'ms' : '—');
  const tone = probeError || ms > 800 ? 'error' : !ms ? '' : ms < 300 ? 'ample' : 'low';
  return { latency, tone };
}
function latencyText(relay, detail = false) {
  const { latency, tone } = relayLatency(relay);
  return `<b class="relay-${tone}${relay.probeError?' relay-failed':''}" data-tooltip="${escapeHTML(relay.detail || latency)}">${escapeHTML(detail && latency === '—' ? '未测速' : latency)}</b>`;
}
function adaptiveRelayVal(wide, tight) {
  if (!tight || wide === tight) return escapeHTML(wide);
  return `<span class="relay-val-wide">${escapeHTML(wide)}</span><span class="relay-val-tight">${escapeHTML(tight)}</span>`;
}
function throughputText(r, compact = false, detail = false) {
  const error = !detail && r.probeError;
  const tip = [error, error && r.detail !== error && r.detail, r.tps ? `本机近期输出吞吐 ${r.throughput}` : '暂无本机有效生成样本',
    r.tpsTone === 'low' && '近期实测输出吞吐偏慢',
    compact && r.cacheTone === 'low' && `缓存命中偏低（${r.cache}）`,
    !r.probeError && r.latencyMs && `上次连通测速 ${r.latencyMs}ms`].filter(Boolean).join(' · ');
  const html = error ? escapeHTML(error) : compact ? adaptiveRelayVal(r.throughputCompact, r.throughputTight) : escapeHTML(r.throughput);
  return `<b class="relay-${error ? 'error relay-failed' : r.tpsTone}" data-tooltip="${escapeHTML(tip)}">${html}</b>`;
}
function cacheText(r) {
  const tip = r.cacheTone === 'low' ? '输入已超 20K 但缓存命中低于 15%，该接口可能未透传 Prompt Cache' : '';
  return `<b class="relay-${r.cacheTone}" data-tooltip="${tip}">${r.cache}</b>`;
}
function relayBalanceTip(r) {
  if (!r?.hasBalance) return '';
  return [
    `剩余余额 ${r.balanceText}${r.balanceCached ? '（上次记录）' : ''}`,
    r.balanceTone === 'error' && '余额已耗尽',
    r.balanceTone === 'low' && '余额偏低',
    r.totalTokens > 0 && `本机已用 ${r.used}`,
  ].filter(Boolean).join(' · ');
}
function relayHeaderBalance(r) {
  if (!r?.hasBalance) return '';
  const tip = relayBalanceTip(r);
  return `<div class="relay-header-balance"${r.balanceTone ? ` data-tone="${r.balanceTone}"` : ''} aria-label="${escapeHTML(tip)}" data-tooltip="${escapeHTML(tip)}"><span class="relay-balance-label"><i class="relay-balance-dot" aria-hidden="true"></i>剩余余额</span><b class="relay-balance-val">${escapeHTML(r.balanceText)}</b></div>`;
}
function relayBalanceCell(r, compact = false) {
  const cls = r.balanceTone ? `relay-${r.balanceTone}` : '';
  const html = compact ? adaptiveRelayVal(r.balanceCompact, r.balanceTight) : escapeHTML(r.balanceText);
  return `<b class="${cls}" data-tooltip="${escapeHTML(relayBalanceTip(r))}">${html}</b>`;
}
function relayFlowArrow() {
  return `<svg class="relay-flow-arrow" width="24" height="39" viewBox="0 0 24 39" aria-hidden="true"
      fill="none" stroke="#6366f1" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
    <path d="M 3 24.5 C 11 24.5, 12 16.5, 21 16.5 M 3 24.5 C 11 24.5, 12 32.5, 21 32.5" stroke="#eef2ff" stroke-width="1.3"/>
    <path class="relay-flow-dash" d="M 3 24.5 C 11 24.5, 12 16.5, 20.2 16.5 M 3 24.5 C 11 24.5, 12 32.5, 20.2 32.5" stroke-opacity="0.9"/>
    <path d="M 18.4 14.4 L 21.5 16.5 L 18.4 18.6 M 18.4 30.4 L 21.5 32.5 L 18.4 34.6"/>
    <circle cx="2.5" cy="24.5" r="1.7" fill="#818cf8" stroke="none"/>
  </svg>`;
}
function relayMetrics(r, detail = false) {
  const tip = '按模型官方标准 API 单价（含缓存折扣）折算参考' + (r.unpricedTokens ? '，未收录的模型不计价' : '');
  const sep = '<i class="relay-sep" aria-hidden="true"></i>';
  if (detail) {
    const ioTip = r.totalTokens > 0 ? `入 ${r.input} · 出 ${r.output}` : '';
    const usedTip = [ioTip, r.hasBalance && r.value !== '—' && tip].filter(Boolean).join(' · ');
    const usedLabel = r.hasBalance && r.value !== '—' ? `已用 · 约${escapeHTML(r.value)}` : '已用 Token';
    return `<div class="relay-metrics">
      ${r.hasBalance ? `<div class="relay-balance-metric"><small>剩余余额</small>${relayBalanceCell(r, false)}</div>${sep}` : ''}
      <div><small>吞吐速率</small>${throughputText(r,false,true)}</div>
      ${sep}
      <div><small>缓存命中</small>${cacheText(r)}</div>
      ${sep}
      ${r.hasBalance ? '' : `<div data-tooltip="${tip}"><small>计算价值</small><b>${escapeHTML(r.value)}</b></div>${sep}`}
      <div${usedTip ? ` data-tooltip="${escapeHTML(usedTip)}"` : ''}><small>${usedLabel}</small><b>${r.used}</b></div>
    </div>`;
  }
  return `<div class="relay-metrics">
    <div><small>吞吐速率</small>${throughputText(r,false,false)}</div>
    ${sep}
    <div><small>缓存命中</small>${cacheText(r)}</div>
    ${sep}
    <div data-tooltip="${tip}"><small>计算价值</small><b>${escapeHTML(r.value)}</b></div>
    ${sep}
    <div class="relay-total"><div><small>已用 Token</small><b>${r.used}</b></div>
      ${r.totalTokens > 0 ? `${relayFlowArrow()}<div class="relay-io">
        输入<span>${r.input}</span>输出<span>${r.output}</span>
      </div>` : ''}
    </div>
  </div>`;
}
function relayCompact(r, row, showBalanceCol = false) {
  const cell = (label, value) => `<div>${row ? '' : `<small>${label}</small>`}${value}</div>`;
  if (row) {
    const bal = showBalanceCol ? cell('余额', r.hasBalance ? relayBalanceCell(r, false) : '<b class="relay-cached">—</b>') : '';
    return `<div class="relay-compact">${cell('吞吐',throughputText(r,true))}${cell('缓存',cacheText(r))}${cell('已用',`<b>${r.used}</b>`)}${bal}</div>`;
  }
  const second = r.hasBalance ? cell('余额', relayBalanceCell(r, true)) : cell('已用', `<b>${r.used}</b>`);
  return `<div class="relay-compact">${cell('吞吐',throughputText(r,true))}${second}</div>`;
}

function relayButton(action, title, image, extra = '') {
  return `<button type="button" class="btn-icon-ghost"${extra} data-action="${action}" aria-label="${title}" data-tooltip="${title}">${icon(image)}</button>`;
}

function relayFields() {
  return `<div class="grouped-form">
    <label class="grouped-row"><span>名称</span><input id="relayName" maxlength="100" placeholder="例如：DeepSeek / 团队网关（留空取域名）"></label>
    <label class="grouped-row"><span>地址</span><input class="relay-url relay-mono" spellcheck="false" autocomplete="off" placeholder="https://.../v1"></label>
    <div class="grouped-row"><span>密钥</span><input class="relay-key relay-mono is-masked" aria-label="密钥" autocomplete="off" spellcheck="false" type="text" placeholder="sk-...">
      ${relayButton('toggleRelayKey','显示或隐藏密钥','eye')}</div>
  </div>`;
}

function relayModelRank(model) {
  if (/embedding|bge-|tts|whisper|audio|realtime|moderation|rerank|dall-e|gpt-image|flux|stable-diffusion/i.test(model)) return 2;
  return /gpt-[456]|o[134]|codex|claude|gemini|deepseek|qwen|glm|kimi/i.test(model) ? 0 : 1;
}
function sortedRelayModels(r) {
  return [...new Set([...r.catalogModels, ...r.starredModels])]
    .sort((a,b) => relayModelRank(a) - relayModelRank(b) || a.localeCompare(b));
}
function relayPills(r, expanded, query = '') {
  const stars = new Set(r.starredModels);
  const all = sortedRelayModels(r);
  const list = expanded ? all : all.filter(m => stars.has(m));
  const match = expanded ? (query || '').trim().toLowerCase() : '';
  const visible = match ? list.filter(m => m.toLowerCase().includes(match)) : list;
  if (!visible.length && match) return '<div class="relay-model-empty">未找到匹配的模型</div>';
  return visible.map(model => {
    const selected = stars.has(model);
    return `<button type="button" class="relay-pill relay-mono${!selected && relayModelRank(model) === 2 ? ' aux' : ''}" data-action="toggleRelayStar"
      data-star-model="${escapeHTML(model)}" aria-pressed="${selected}">${selected ? '<span aria-hidden="true">✓</span>' : ''}<span>${escapeHTML(model)}</span></button>`;
  }).join('');
}
function relayModels(r, detail = false, expanded = true, query = '') {
  const all = sortedRelayModels(r);
  const selected = r.starredModels.length;
  const heading = selected ? `可见模型（${selected}）` : '可见模型（未限制，使用客户端默认）';
  if (!all.length) {
    const emptyNote = r.probedAt && !r.probeError
      ? '该接口未返回模型列表，将保持 Codex 默认列表'
      : '选中的模型将显示在 Codex /model 列表中；不选则保持客户端默认';
    if (detail) {
      return `<div class="relay-heading"><span>${heading}</span>${r.needsKey ? '' : `<button type="button" class="btn btn-xs" data-action="refreshRelay">${icon('restart')} 获取模型</button>`}</div>
        ${r.probedAt && !r.probeError ? `<div class="relay-model-note">${emptyNote}</div>` : ''}`;
    }
    return `<div class="relay-empty-fetch"><div class="relay-model-note" data-tooltip-overflow data-tooltip="${emptyNote}">${emptyNote}</div>
      <button type="button" class="btn btn-sm" data-action="fetchRelayModels">${icon('restart')} 获取模型</button></div>`;
  }
  const note = selected ? `已选 ${selected} 个可见模型（首项 ${r.starredModels[0]} 为默认）` : '未选择特定模型，将保持 Codex 默认列表';
  return `${detail ? `<div class="relay-heading"><span${selected ? ' data-tooltip="首个勾选的模型为默认模型"' : ''}>${heading}</span>
      <button type="button" class="relay-link" data-action="expandRelay" aria-expanded="${expanded}">${expanded ? '收起 ▴' : selected ? `全部 (${all.length}) ▾` : '选择模型 ▾'}</button></div>` : ''}
    ${expanded ? `<div class="relay-tools">
      <input class="modal-input relay-search" aria-label="搜索模型" maxlength="120" value="${escapeHTML(query)}" placeholder="搜索模型…">
      ${detail ? '' : latencyText(r)}
      ${relayButton(detail ? 'refreshRelay' : 'fetchRelayModels','同步模型列表','restart')}
    </div>` : ''}
    <div class="model-scroll-box">${relayPills(r, expanded, query)}</div>
    ${detail ? '' : `<div class="relay-model-note" data-tooltip-overflow data-tooltip="${escapeHTML(note)}">${escapeHTML(note)}</div>`}`;
}

function relayDetails(r, profile, dialog) {
  const editing = !profile.unsaved && dialog?.relayEditing;
  const saveCancel = `<button type="button" class="btn-icon-ghost relay-inline-save" data-action="saveRelayEdit" aria-label="保存" data-tooltip="保存">${icon('check')}</button>${relayButton('cancelRelayEdit','取消','close')}`;
  const urlRow = editing === 'url'
    ? `<div class="relay-line relay-sub-url"><div class="relay-edit" data-field="url" data-revision="${r.revision}">
        <input type="text" class="relay-inline-input relay-url relay-mono" spellcheck="false" autocomplete="off" aria-label="接口地址" value="${escapeHTML(r.baseUrl)}">${saveCancel}</div></div>`
    : `<div class="relay-line relay-sub-url"><code>${escapeHTML(r.baseUrl)}</code>${relayButton('copyRelay','复制地址','copy')}${profile.unsaved ? '' : relayButton('editRelay','编辑地址','edit',' data-field="url"')}</div>`;
  const keyRow = editing === 'key'
    ? `<div class="relay-line relay-key-row"><span>密钥</span><div class="relay-edit" data-field="key" data-revision="${r.revision}">
        <div class="relay-key-box"><input type="text" class="relay-inline-input relay-key relay-mono is-masked" spellcheck="false" autocomplete="off" aria-label="密钥" placeholder="输入新 API Key">${relayButton('toggleRelayKey','显示或隐藏密钥','eye')}</div>${saveCancel}</div></div>`
    : `<div class="relay-line relay-key-row"><div class="relay-key-part"><span>密钥</span><code>${escapeHTML(r.maskedKey)}</code>${profile.unsaved ? '' : relayButton('editRelay','编辑密钥','edit',' data-field="key"')}</div>
        <div class="relay-latency-part"><span>延迟</span>${latencyText(r,true)}${r.needsKey ? '' : relayButton('refreshRelay','测速','restart')}</div></div>`;
  return `<div class="relay-connection">
      ${urlRow}
      ${keyRow}
      ${r.probeError && r.detail !== r.probeError ? `<p class="relay-error">${escapeHTML(r.detail)}</p>` : ''}
      ${r.envOverride ? '<p class="relay-low">检测到系统环境变量覆盖，客户端可能优先使用环境变量</p>' : ''}
    </div>
    <div class="relay-usage">${relayMetrics(r, true)}
      ${profile.unsaved ? relayBadge(true) : relayModels(r, true, dialog?.relayExpanded ?? true, dialog?.relayQuery)}
    </div>`;
}

function relayConnection(panel) {
  return { base_url: panel.querySelector('.relay-url').value.trim(), api_key: panel.querySelector('.relay-key').value.trim() };
}
function relayDraft() {
  const r = activeDialog.relay;
  return { ...relayConnection($('addPanel-relay')), name:$('relayName').value.trim(),
    starred_models:r.starredModels, catalog_models:r.catalogModels };
}
function validRelayDraft() {
  const { base_url, api_key } = relayDraft();
  try {
    const url = new URL(base_url);
    return !!api_key && /^https?:\/\/[^/]/i.test(base_url) && !/[?#\\\s]/.test(base_url) && !url.username && !url.password && !base_url.split('/')[2].includes('@');
  } catch { return false; }
}
function setRelayProbeBusy(button, busy) {
  button.disabled = busy || !!button.closest('[data-deleting]');
  button.setAttribute('aria-busy',String(busy));
  button.querySelector('svg').classList.toggle('spin',busy);
}
function drawRelayPicker() {
  const r = activeDialog.relay, tray = $('relayPicker');
  const search = tray.querySelector('.relay-search');
  const editing = search === document.activeElement;
  const scrollTop = tray.querySelector('.model-scroll-box')?.scrollTop ?? 0;
  const starFocus = tray.contains(document.activeElement) ? document.activeElement.dataset?.starModel : null;
  tray.classList.toggle('relay-tray', sortedRelayModels(r).length > 0);
  tray.innerHTML = relayModels(r, false, true, r.query);
  const nextBox = tray.querySelector('.model-scroll-box');
  if (nextBox) nextBox.scrollTop = scrollTop;
  if (editing) {
    const field = tray.querySelector('.relay-search');
    if (field) {
      field.focus({preventScroll:true});
      field.setSelectionRange(search.selectionStart,search.selectionEnd);
    }
  } else if (starFocus) {
    [...tray.querySelectorAll('[data-star-model]')].find(el => el.dataset.starModel === starFocus)?.focus({preventScroll:true});
  }
  const fetchBtn = tray.querySelector('[data-action=fetchRelayModels]');
  if (fetchBtn) setRelayProbeBusy(fetchBtn, !!activeDialog.relayProbing);
}
function initRelayPanel() {
  activeDialog.relay = { starredModels:[], catalogModels:[] };
  $('addPanel-relay').innerHTML = relayFields() + '<div id="relayPicker"></div>';
  drawRelayPicker();
}
function relayAt(target) {
  const dialog = target.closest('[data-account-details]');
  const profile = dialog?.dataset.profile;
  const r = dialog ? detailAccount('codex',profile).status.relay : activeDialog.relay;
  return { dialog, profile, r };
}

async function saveRelayChanges(dialog, input) {
  const result = check(await window.api.editRelay(dialog.dataset.profile, input));
  if (input.base_url !== undefined || input.api_key !== undefined) dialog.relayEditing = false;
  else if (dialog.relayEditing) dialog.querySelector('.relay-edit').dataset.revision = result.revision;
  if (loading) await loading;
  await loadStatus();
  if (result.warning) showToast(result.warning,'warn');
  else if (result.notice) showToast(result.notice,'ok');
}
async function changeRelayStar(target, model) {
  const { dialog, r } = relayAt(target);
  if (!model || /\p{Cc}/u.test(model) || model.length > 120) throw new Error('请输入有效的模型名');
  const selected = r.starredModels.includes(model);
  const stars = selected ? r.starredModels.filter(m => m !== model) : [...r.starredModels, model];
  if (dialog) await saveRelayChanges(dialog, { revision:r.revision, starred_models:stars });
  else {
    r.starredModels = stars;
    drawRelayPicker();
  }
}

const relayActions = {
  toggleRelayKey(_id, _name, target) {
    const input = target.closest('.grouped-row, .relay-key-box').querySelector('input');
    input.classList.toggle('is-masked');
  },
  async fetchRelayModels(_id, _name, target) {
    const form = activeDialog, r = form.relay;
    if (form.relayProbing) return;
    if (!validRelayDraft()) throw new Error('请填写有效的地址与密钥');
    const restore = document.activeElement === target;
    form.relayProbing = true;
    setRelayProbeBusy(target, true);
    try {
      const result = await window.api.probeRelay(relayDraft());
      if (activeDialog !== form || form.relay !== r || form.tab !== 'relay') return;
      if (result.error) throw new Error(result.error);
      const { models, ...probe } = result;
      form.relay = { ...probe, starredModels:r.starredModels, query:r.query, catalogModels:models.length ? models : r.catalogModels };
      showAddError(result.probeError ? result.detail : '');
      if (result.ok && result.detail) showToast(result.detail);
      drawRelayPicker();
    } finally {
      form.relayProbing = false;
      const button = activeDialog === form && $('relayPicker')?.querySelector('[data-action=fetchRelayModels]');
      if (button) {
        setRelayProbeBusy(button, false);
        if (restore && document.activeElement === document.body) button.focus({preventScroll:true});
      }
    }
  },
  toggleRelayStar: (_id, _name, target) => changeRelayStar(target, target.dataset.starModel),
  expandRelay(_id, _name, target) {
    const { dialog } = relayAt(target);
    dialog.relayExpanded = !(dialog.relayExpanded ?? true);
    dialog.relayQuery = '';
    updateAccountDetails();
    if (dialog.relayExpanded) dialog.querySelector('.relay-search')?.focus();
  },
  async refreshRelay(_id, _name, target) {
    const { dialog, profile } = relayAt(target);
    const restore = document.activeElement === target;
    const inLine = !!target.closest('.relay-line');
    try { await refreshSelected('codex', profile, true, undefined, 'detail'); }
    finally {
      if (restore && dialog.isConnected && document.activeElement === document.body) {
        dialog.querySelector((inLine ? '.relay-line' : ':is(.relay-tools, .relay-heading)') + ' [data-action=refreshRelay]')?.focus({preventScroll:true});
      }
    }
  },
  async copyRelay(_id, _name, target) {
    await navigator.clipboard.writeText(relayAt(target).r.baseUrl);
    showToast('已复制地址');
  },
  editRelay(_id, _name, target) {
    const { dialog } = relayAt(target);
    dialog.relayEditing = target.dataset.field || 'url';
    updateAccountDetails();
    const input = dialog.querySelector('.relay-edit input');
    input?.focus();
    if (dialog.relayEditing === 'url') input?.select();
  },
  cancelRelayEdit(_id, _name, target) {
    relayAt(target).dialog.relayEditing = false;
    updateAccountDetails();
  },
  saveRelayEdit(_id, _name, target) {
    const { dialog } = relayAt(target);
    const editor = target.closest('.relay-edit');
    const field = editor.dataset.field;
    const patch = field === 'key'
      ? { api_key: editor.querySelector('.relay-key').value.trim() }
      : { base_url: editor.querySelector('.relay-url').value.trim() };
    if (field === 'key' && !patch.api_key) {
      dialog.relayEditing = false;
      updateAccountDetails();
      return;
    }
    return saveRelayChanges(dialog, { ...patch, revision:editor.dataset.revision });
  },
  async saveCurrentRelay(_id, _name, target) {
    const r = detailAccount('codex').status.relay;
    await target?.closest('dialog')?.dismissAccountDialog(false);
    if (r.needsKey) {
      openSaveModal('codex');
      await selectAddTab('relay');
      $('addPanel-relay').querySelector('.relay-url').value = r.baseUrl;
      $('addPanel-relay').querySelector('.relay-key').focus();
      return;
    }
    const result = check(await window.api.saveCurrentRelay(r.revision));
    await loadStatus();
    showToast('已保存 ' + result.profile);
  },
};

document.addEventListener('input', ({target}) => {
  if (target.matches('#addPanel-relay .grouped-row input')) {
    if (target.id !== 'relayName') {
      activeDialog.relay = { starredModels:activeDialog.relay.starredModels, catalogModels:[] };
      drawRelayPicker();
      showAddError('');
    }
    updateAddAction();
  }
  if (!target.matches('.relay-search')) return;
  const { dialog, r } = relayAt(target);
  if (dialog) dialog.relayQuery = target.value;
  else r.query = target.value;
  target.closest('.relay-usage, #relayPicker').querySelector('.model-scroll-box').innerHTML = relayPills(r,true,target.value);
});
document.addEventListener('keydown', event => {
  if (event.target.matches?.('.relay-edit input') && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    Promise.resolve(relayActions.saveRelayEdit(undefined, undefined, event.target)).catch(error => showToast(error.message,'error'));
    return;
  }
  if (event.target.matches?.('.relay-search') && event.key === 'Enter') event.preventDefault();
});
