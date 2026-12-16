function relayBadge(unsaved) {
  return '<span class="relay-badge">中转</span>' + (unsaved
    ? '<span class="current-plan">未保存</span><button class="relay-link" data-action="saveCurrentRelay">保存当前中转</button>' : '');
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
function throughputText(r, compact = false, detail = false) {
  const error = !detail && r.probeError;
  const tip = [error, error && r.detail !== error && r.detail, r.tps ? `本机近期输出吞吐 ${r.throughput}` : '暂无本机有效生成样本',
    r.tpsTone === 'low' && '近期实测输出吞吐偏慢',
    !r.probeError && r.latencyMs && `上次连通测速 ${r.latencyMs}ms`].filter(Boolean).join(' · ');
  const value = error || (compact ? r.throughputCompact : r.throughput);
  return `<b class="relay-${error ? 'error relay-failed' : r.tpsTone}" data-tooltip="${escapeHTML(tip)}">${escapeHTML(value)}</b>`;
}
function cacheText(r) {
  const tip = r.cacheTone === 'low' ? '输入已超 20K 但缓存命中低于 15%，该中转站可能未透传 Prompt Cache' : '';
  return `<b class="relay-${r.cacheTone}" data-tooltip="${tip}">${r.cache}</b>`;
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
  return `<div class="relay-metrics">
    <div><small>吞吐速率</small>${throughputText(r,false,detail)}</div>
    ${sep}
    <div><small>缓存命中</small>${cacheText(r)}</div>
    ${sep}
    <div data-tooltip="${tip}"><small>计算价值</small><b>${escapeHTML(r.value)}</b></div>
    ${sep}
    <div class="relay-total"><div><small>已用 Token</small><b>${r.used}</b></div>
      ${r.totalTokens > 0 ? `${detail ? '' : relayFlowArrow()}<div class="relay-io">
        ${detail?'入':'输入'}<span>${r.input}</span>${detail?'出':'输出'}<span>${r.output}</span>
      </div>` : ''}
    </div>
  </div>`;
}
function relayCompact(r, row) {
  const cell = (label, value) => `<div>${row ? '' : `<small>${label}</small>`}${value}</div>`;
  return `<div class="relay-compact">${cell('吞吐',throughputText(r,true))}${cell('缓存',cacheText(r))}${cell('已用',`<b>${r.used}</b>`)}</div>`;
}

function relayButton(action, title, image) {
  return `<button type="button" class="btn-icon-ghost" data-action="${action}" aria-label="${title}" data-tooltip="${title}">${icon(image)}</button>`;
}

function relayFields(relay) {
  return `<div class="grouped-form">
    ${relay ? '' : `<label class="grouped-row"><span>名称</span><input id="relayName" maxlength="100" placeholder="例如：团队私密中转（留空取域名）"></label>`}
    <label class="grouped-row"><span>地址</span><input class="relay-url relay-mono" spellcheck="false" value="${escapeHTML(relay?.baseUrl)}" placeholder="https://.../v1"></label>
    <div class="grouped-row"><span>密钥</span><input class="relay-key relay-mono" aria-label="密钥" autocomplete="off" type="password" placeholder="${relay?'输入新 API Key（留空不修改）':'sk-...'}">
      ${relayButton('toggleRelayKey','显示或隐藏密钥','eye')}</div>
  </div>`;
}

function relayModelRank(model) {
  if (/embedding|bge-|tts|whisper|audio|realtime|moderation|rerank|dall-e|gpt-image|flux|stable-diffusion/i.test(model)) return 2;
  return /gpt-[456]|o[134]|codex|claude|gemini|deepseek|qwen|glm|kimi/i.test(model) ? 0 : 1;
}
function relayPills(r, expanded, query = '', pinStars = false) {
  const stars = new Set(r.starredModels);
  const others = expanded ? r.catalogModels.filter(m => !stars.has(m))
    .sort((a,b) => relayModelRank(a) - relayModelRank(b) || a.localeCompare(b)) : [];
  const match = query.trim().toLowerCase();
  return [...stars,...others].filter(m => (pinStars && stars.has(m)) || m.toLowerCase().includes(match)).map(model => {
    const selected = stars.has(model);
    return `<button type="button" class="relay-pill relay-mono${!selected && relayModelRank(model) === 2 ? ' aux' : ''}" data-action="toggleRelayStar"
      data-star-model="${escapeHTML(model)}" aria-pressed="${selected}">${selected ? '<span aria-hidden="true">✓</span>' : ''}<span>${escapeHTML(model)}</span></button>`;
  }).join('');
}
function relayModels(r, detail = false, expanded = true, query = '') {
  const selected = r.starredModels.length;
  const initial = !detail && !r.probedAt && !selected;
  const hint = detail ? '搜索或回车添加可见模型' : initial ? '添加可见模型（输入模型名按 Enter）' : '搜索或回车添加可见模型…';
  const count = new Set([...r.starredModels, ...r.catalogModels]).size;
  const heading = selected ? `可见模型（${selected}）` : '可见模型（未限制，使用客户端默认）';
  const note = initial ? '选中的模型将显示在 Codex /model 列表中；不选则保持客户端默认'
    : selected ? `已选 ${selected} 个可见模型（首项 ${r.starredModels[0]} 为默认）` : '未选择特定模型，将保持 Codex 默认列表';
  return `${detail ? `<div class="relay-heading"><span${selected ? ' data-tooltip="首个勾选的模型为默认模型"' : ''}>${heading}</span>
      <button type="button" class="relay-link" data-action="expandRelay" aria-expanded="${expanded}">${expanded ? '收起 ▴' : r.starredModels.length ? `全部 (${count}) ▾` : '选择模型 ▾'}</button></div>` : ''}
    ${expanded ? `<div class="relay-tools">
      <input class="modal-input relay-search" aria-label="搜索或添加可见模型" maxlength="120" value="${escapeHTML(query)}" placeholder="${hint}">
      ${detail || initial ? '' : latencyText(r)}
      ${initial ? `<button type="button" class="btn btn-sm" data-action="fetchRelayModels" data-tooltip="可选，拉取站点模型列表并勾选显示在 Codex 中">${icon('restart')} 获取模型</button>`
        : relayButton(detail ? 'refreshRelay' : 'fetchRelayModels','同步站点模型','restart')}
    </div>` : ''}
    <div class="model-scroll-box">${relayPills(r, expanded, query, !detail)}</div>
    ${detail ? '' : `<div class="relay-model-note" data-tooltip-overflow data-tooltip="${escapeHTML(note)}">${escapeHTML(note)}</div>`}`;
}

function relayDetails(r, profile, dialog) {
  const edit = profile.unsaved ? '' : relayButton('editRelay','编辑地址与密钥','edit');
  const credentials = dialog?.relayEditing ? `<div class="relay-edit" data-revision="${r.revision}">${relayFields(r)}
      <div class="relay-edit-actions"><button class="btn btn-sm" data-action="cancelRelayEdit">取消</button>
        <button class="btn btn-sm btn-primary" data-action="saveRelayEdit">保存</button></div></div>`
    : `<div class="relay-line"><span>接口地址</span><code>${escapeHTML(r.baseUrl)}</code>${relayButton('copyRelay','复制地址','copy')}${edit}</div>
       <div class="relay-line"><span>接口密钥</span><code>${escapeHTML(r.maskedKey)}</code>${edit}</div>`;
  return `<div class="relay-connection">
      ${credentials}
      <div class="relay-line"><span>连接延迟</span>${latencyText(r,true)}${r.needsKey ? '' : relayButton('refreshRelay','测速','restart')}</div>
      ${r.probeError && r.detail !== r.probeError ? `<p class="relay-error">${escapeHTML(r.detail)}</p>` : ''}
      ${r.envOverride ? '<p class="relay-low">检测到系统环境变量覆盖，客户端可能优先使用环境变量</p>' : ''}
    </div>
    <div class="relay-usage">${relayMetrics(r, true)}
      ${profile.unsaved ? relayBadge(true) : relayModels(r, true, !!dialog?.relayExpanded, dialog?.relayQuery)}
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
  tray.classList.toggle('relay-tray', !!r.probedAt || r.starredModels.length > 0);
  tray.innerHTML = relayModels(r, false, true, r.query);
  if (editing) {
    const field = tray.querySelector('.relay-search');
    field.focus({preventScroll:true});
    field.setSelectionRange(search.selectionStart,search.selectionEnd);
  }
  setRelayProbeBusy(tray.querySelector('[data-action=fetchRelayModels]'), !!activeDialog.relayProbing);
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
  if (input.base_url) dialog.relayEditing = false;
  else if (dialog.relayEditing) dialog.querySelector('.relay-edit').dataset.revision = result.revision;
  if (loading) await loading;
  await loadStatus();
  if (result.warning) showToast(result.warning,'warn');
  else if (result.notice) showToast(result.notice,'ok');
}
async function changeRelayStar(target, model, addOnly = false) {
  const { dialog, r } = relayAt(target);
  if (!model || /\p{Cc}/u.test(model) || model.length > 120) throw new Error('请输入有效的模型名');
  const selected = r.starredModels.includes(model);
  const stars = selected ? r.starredModels.filter(m => m !== model) : [...r.starredModels, model];
  if (dialog) {
    if (addOnly) {
      dialog.relayQuery = '';
      target.value = '';
    }
    if (!selected || !addOnly) await saveRelayChanges(dialog, { revision:r.revision, starred_models:stars });
    else updateAccountDetails();
  } else {
    if (!selected || !addOnly) r.starredModels = stars;
    if (addOnly) r.query = '';
    drawRelayPicker();
    if (addOnly) $('relayPicker').querySelector('input').focus();
  }
}

const relayActions = {
  toggleRelayKey(_id, _name, target) {
    const input = target.closest('.grouped-row').querySelector('input');
    input.type = input.type === 'password' ? 'text' : 'password';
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
    dialog.relayExpanded = !dialog.relayExpanded;
    dialog.relayQuery = '';
    updateAccountDetails();
    dialog.querySelector('.relay-search')?.focus();
  },
  async refreshRelay(_id, _name, target) {
    const { dialog, profile } = relayAt(target);
    const restore = document.activeElement === target;
    const row = target.closest('.relay-tools') ? '.relay-tools' : '.relay-line';
    try { await refreshSelected('codex', profile, true, undefined, 'manual'); }
    finally {
      if (restore && dialog.isConnected && document.activeElement === document.body) {
        dialog.querySelector(row + ' [data-action=refreshRelay]')?.focus({preventScroll:true});
      }
    }
  },
  async copyRelay(_id, _name, target) {
    await navigator.clipboard.writeText(relayAt(target).r.baseUrl);
    showToast('已复制地址');
  },
  editRelay(_id, _name, target) {
    const { dialog } = relayAt(target);
    dialog.relayEditing = true;
    updateAccountDetails();
    dialog.querySelector('.relay-url').focus();
  },
  cancelRelayEdit(_id, _name, target) {
    relayAt(target).dialog.relayEditing = false;
    updateAccountDetails();
  },
  saveRelayEdit(_id, _name, target) {
    const { dialog } = relayAt(target);
    const editor = target.closest('.relay-edit');
    return saveRelayChanges(dialog, { ...relayConnection(editor), revision:editor.dataset.revision });
  },
  async saveCurrentRelay(_id, _name, target) {
    const r = detailAccount('codex').status.relay;
    await target.closest('dialog')?.dismissAccountDialog(false);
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
  target.closest('.relay-usage, #relayPicker').querySelector('.model-scroll-box').innerHTML = relayPills(r,true,target.value,!dialog);
});
document.addEventListener('keydown', event => {
  if (!event.target.matches?.('.relay-search') || event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  changeRelayStar(event.target, event.target.value.trim(), true).catch(error => showToast(error.message,'error'));
});
