const CLAUDE_SLOTS = [
  { key: 'model', label: '主模型', short: '主', env: 'ANTHROPIC_MODEL', ph: '默认' },
  { key: 'haiku', label: 'Haiku', short: 'H', env: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', ph: '默认轻快槽' },
  { key: 'sonnet', label: 'Sonnet', short: 'S', env: 'ANTHROPIC_DEFAULT_SONNET_MODEL', ph: '默认日常槽' },
  { key: 'opus', label: 'Opus', short: 'O', env: 'ANTHROPIC_DEFAULT_OPUS_MODEL', ph: '默认深度槽' },
];

function claudeModelSummary(r) {
  const m = r?.claudeModels;
  if (!m) return null;
  const primary = m.model || m.sonnet || m.opus || m.haiku;
  if (!primary) return null;
  const tip = CLAUDE_SLOTS.filter(s => m[s.key]).map(s => `${s.label}: ${m[s.key]}`).join(' · ');
  return { primary, tip };
}

function relayBadge(unsaved, r) {
  const summary = claudeModelSummary(r);
  const modelChip = summary
    ? `<span class="current-plan relay-mono" data-tooltip="${escapeHTML(summary.tip)}">${escapeHTML(summary.primary)}</span>` : '';
  return '<span class="relay-badge">API</span>' + modelChip + (unsaved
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
function relayUnlimitedNote(r) {
  const meta = [r.balanceUsedText && `已用 ${r.balanceUsedText}`, r.balanceCached && '上次记录'].filter(Boolean).join('，');
  return `令牌为无限额度${meta ? `（${meta}）` : ''}，在网站控制台改为具体额度可显示余额`;
}
function relayBalanceTip(r) {
  if (!r?.hasBalance) return '';
  if (r.balanceUnlimited) return relayUnlimitedNote(r);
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

function relayFields(agentId = 'codex') {
  const isClaude = agentId === 'claude';
  const namePh = isClaude ? '例如：DeepSeek / 智谱 GLM（留空取域名）' : '例如：DeepSeek / 团队网关（留空取域名）';
  const urlPh = isClaude ? 'https://.../anthropic（无需加 /v1）' : 'https://.../v1';
  return `<div class="grouped-form">
    <label class="grouped-row"><span>名称</span><input id="relayName" maxlength="100" placeholder="${namePh}"></label>
    <label class="grouped-row"><span>地址</span><input class="relay-url relay-mono" spellcheck="false" autocomplete="off" placeholder="${urlPh}"></label>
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
function normalizeClaudeSlotsDraft(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const { key } of CLAUDE_SLOTS) {
      const val = typeof raw[key] === 'string' ? raw[key].trim() : '';
      if (val && val.length <= 120 && !/\p{Cc}/u.test(val)) out[key] = val;
    }
  }
  return out;
}
function sameClaudeSlots(a, b) {
  const left = normalizeClaudeSlotsDraft(a), right = normalizeClaudeSlotsDraft(b);
  return CLAUDE_SLOTS.every(({ key }) => (left[key] || '') === (right[key] || ''));
}
function sortedClaudeCatalog(r, slots) {
  const slotVals = CLAUDE_SLOTS.map(s => slots[s.key]).filter(Boolean);
  return [...new Set([...(r.catalogModels || []), ...(r.starredModels || []), ...slotVals])]
    .sort((a, b) => relayModelRank(a) - relayModelRank(b) || a.localeCompare(b));
}
function claudePills(r, slots, query = '') {
  const all = sortedClaudeCatalog(r, slots);
  const match = (query || '').trim().toLowerCase();
  const visible = match ? all.filter(m => m.toLowerCase().includes(match)) : all;
  if (!visible.length && match) return '<div class="relay-model-empty">未找到匹配的模型</div>';
  return visible.map(model => {
    const hits = CLAUDE_SLOTS.filter(s => slots[s.key] === model).map(s => s.short);
    const badge = hits.length ? `<small class="claude-slot-badge">${hits.length === 4 ? '四槽' : hits.join('/')}</small>` : '';
    const used = hits.length > 0;
    return `<button type="button" class="relay-pill relay-mono${!used && relayModelRank(model) === 2 ? ' aux' : ''}" data-action="pickClaudeModel"
      data-star-model="${escapeHTML(model)}" aria-pressed="${used}"><span>${escapeHTML(model)}</span>${badge}</button>`;
  }).join('');
}
function claudeModelsSection(r, detail, expanded, query, activeSlot, slots) {
  const all = sortedClaudeCatalog(r, slots);
  const targetMeta = CLAUDE_SLOTS.find(s => s.key === activeSlot) || CLAUDE_SLOTS[0];
  const hasMain = Boolean(slots.model && slots.model.trim());
  const hintHtml = all.length && expanded
    ? `点选胶囊填入「<b class="claude-active-slot-name">${escapeHTML(targetMeta.label)}</b>」，留空走默认`
    : '可选，留空保持客户端默认';
  const grid = `<div class="grouped-form claude-slots-grid">${CLAUDE_SLOTS.map(s => {
    const val = slots[s.key] || '';
    const isTarget = s.key === targetMeta.key;
    return `<div class="claude-slot-cell${isTarget ? ' is-target' : ''}" data-slot-cell="${s.key}" title="${s.env}">
      <span class="claude-slot-label">${s.label}</span>
      <input type="text" class="claude-slot-input relay-mono" data-claude-slot="${s.key}" aria-label="${s.label}" maxlength="120" spellcheck="false" autocomplete="off" placeholder="${s.ph}" value="${escapeHTML(val)}">
      <button type="button" class="btn-icon-ghost claude-slot-clear" data-action="clearClaudeSlot" data-slot="${s.key}" aria-label="清空${s.label}"${val ? '' : ' hidden'}>✕</button>
    </div>`;
  }).join('')}</div>`;
  const syncLink = `<button type="button" class="relay-link claude-sync-slots" data-action="syncClaudeSlots"${hasMain ? '' : ' hidden'}>一键同步三档</button>`;
  if (!all.length) {
    const emptyNote = r.probedAt && !r.probeError
      ? '该接口未返回模型列表，可直接在上方槽位手填模型名'
      : '可直接在上方槽位手填模型名，或拉取接口模型点选填入';
    return `<div class="relay-heading"><span>模型槽位 <small class="claude-slot-hint">（${hintHtml}）</small></span><span class="claude-slot-actions">${syncLink}${detail && !r.needsKey ? `<button type="button" class="btn btn-xs" data-action="refreshRelay">${icon('restart')} 获取模型</button>` : ''}</span></div>
      ${grid}
      ${detail ? (r.probedAt && !r.probeError ? `<div class="relay-model-note">${emptyNote}</div>` : '') : `<div class="relay-empty-fetch"><div class="relay-model-note" data-tooltip-overflow data-tooltip="${emptyNote}">${emptyNote}</div>
        <button type="button" class="btn btn-sm" data-action="fetchRelayModels">${icon('restart')} 获取模型</button></div>`}`;
  }
  return `<div class="relay-heading"><span>模型槽位 <small class="claude-slot-hint">（${hintHtml}）</small></span>
      <span class="claude-slot-actions">${syncLink}${detail ? `<button type="button" class="relay-link" data-action="expandRelay" aria-expanded="${expanded}">${expanded ? '收起 ▴' : `候选 (${all.length}) ▾`}</button>` : ''}</span></div>
    ${grid}
    ${expanded ? `<div class="relay-tray claude-catalog-tray"><div class="relay-tools">
      <input class="modal-input relay-search" aria-label="搜索模型" maxlength="120" value="${escapeHTML(query)}" placeholder="搜索模型…">
      ${detail ? '' : latencyText(r)}
      ${relayButton(detail ? 'refreshRelay' : 'fetchRelayModels','同步模型列表','restart')}
    </div><div class="model-scroll-box">${claudePills(r, slots, query)}</div></div>` : ''}`;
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
function relayModels(r, detail = false, expanded = true, query = '', agentId = 'codex', dialog = null) {
  if (agentId === 'claude') {
    const slots = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
    const activeSlot = (dialog ? dialog.activeClaudeSlot : r.activeClaudeSlot) || 'model';
    return claudeModelsSection(r, detail, expanded, query || '', activeSlot, slots);
  }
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

function relayDetails(r, profile, dialog, explicitAgentId) {
  const agentId = explicitAgentId || dialog?.dataset?.agent || currentTab || 'codex';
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
      ${dialog?.relayNeedsRestart ? '<div class="relay-restart-note"><span>配置已更新，重启客户端后生效</span><button type="button" class="relay-link" data-action="restartRelayClient">立即重启</button></div>' : ''}
    </div>
    <div class="relay-usage">${relayMetrics(r, true)}
      ${r.balanceUnlimited ? `<p class="relay-balance-note">${escapeHTML(relayUnlimitedNote(r))}</p>` : ''}
      ${profile.unsaved ? relayBadge(true, r) : relayModels(r, true, dialog?.relayExpanded ?? true, dialog?.relayQuery, agentId, dialog)}
    </div>`;
}

function relayConnection(panel) {
  return { base_url: panel.querySelector('.relay-url').value.trim(), api_key: panel.querySelector('.relay-key').value.trim() };
}
function relayDraft() {
  const r = activeDialog.relay;
  const agent = activeDialog.agent === 'claude' ? 'claude' : 'codex';
  const claude_models = agent === 'claude' ? normalizeClaudeSlotsDraft(r.claudeModels) : undefined;
  return { agent, ...relayConnection($('addPanel-relay')), name:$('relayName').value.trim(),
    starred_models:r.starredModels, catalog_models:r.catalogModels,
    ...(claude_models && Object.keys(claude_models).length ? { claude_models } : {}) };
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
  if (!tray) return;
  const agentId = activeDialog.agent === 'claude' ? 'claude' : 'codex';
  const search = tray.querySelector('.relay-search');
  const editing = search === document.activeElement;
  const focusedSlot = document.activeElement?.dataset?.claudeSlot;
  const slotSel = focusedSlot ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const scrollTop = tray.querySelector('.model-scroll-box')?.scrollTop ?? 0;
  const starFocus = tray.contains(document.activeElement) ? document.activeElement.dataset?.starModel : null;
  tray.classList.toggle('relay-tray', agentId === 'codex' && sortedRelayModels(r).length > 0);
  tray.classList.toggle('claude-relay-picker', agentId === 'claude');
  tray.innerHTML = relayModels(r, false, true, r.query, agentId);
  const nextBox = tray.querySelector('.model-scroll-box');
  if (nextBox) nextBox.scrollTop = scrollTop;
  if (editing) {
    const field = tray.querySelector('.relay-search');
    if (field) {
      field.focus({preventScroll:true});
      field.setSelectionRange(search.selectionStart,search.selectionEnd);
    }
  } else if (focusedSlot) {
    const slotInput = tray.querySelector(`[data-claude-slot="${focusedSlot}"]`);
    if (slotInput) {
      slotInput.focus({preventScroll:true});
      if (slotSel && slotSel[0] !== null) slotInput.setSelectionRange(slotSel[0], slotSel[1]);
    }
  } else if (starFocus) {
    [...tray.querySelectorAll('[data-star-model]')].find(el => el.dataset.starModel === starFocus)?.focus({preventScroll:true});
  }
  const fetchBtn = tray.querySelector('[data-action=fetchRelayModels]');
  if (fetchBtn) setRelayProbeBusy(fetchBtn, !!activeDialog.relayProbing);
}
function initRelayPanel(preserveInputs = false) {
  const panel = $('addPanel-relay');
  const prevName = preserveInputs && $('relayName') ? $('relayName').value : '';
  const prevUrl = preserveInputs && panel.querySelector('.relay-url') ? panel.querySelector('.relay-url').value : '';
  const prevKey = preserveInputs && panel.querySelector('.relay-key') ? panel.querySelector('.relay-key').value : '';
  const agentId = activeDialog.agent === 'claude' ? 'claude' : 'codex';
  activeDialog.relay = {
    starredModels: preserveInputs ? (activeDialog.relay?.starredModels || []) : [],
    catalogModels: [],
    claudeModels: preserveInputs ? (activeDialog.relay?.claudeModels || {}) : {},
    activeClaudeSlot: 'model',
  };
  panel.innerHTML = relayFields(agentId) + '<div id="relayPicker"></div>';
  if (preserveInputs) {
    if ($('relayName')) $('relayName').value = prevName;
    const u = panel.querySelector('.relay-url'), k = panel.querySelector('.relay-key');
    if (u) u.value = prevUrl;
    if (k) k.value = prevKey;
  }
  drawRelayPicker();
}
function relayAt(target) {
  const dialog = target.closest('[data-account-details]');
  const agentId = dialog ? (dialog.dataset.agent || 'codex') : (activeDialog.agent === 'claude' ? 'claude' : 'codex');
  const profile = dialog?.dataset.profile;
  const r = dialog ? detailAccount(agentId, profile).status.relay : activeDialog.relay;
  return { dialog, agentId, profile, r };
}

async function saveRelayChanges(dialog, input) {
  const agentId = dialog.dataset.agent || 'codex';
  const result = check(await window.api.editRelay(dialog.dataset.profile, { ...input, agent: agentId }, agentId));
  if (input.base_url !== undefined || input.api_key !== undefined) dialog.relayEditing = false;
  else if (dialog.relayEditing) dialog.querySelector('.relay-edit').dataset.revision = result.revision;
  if (Object.prototype.hasOwnProperty.call(input, 'claude_models')) delete dialog.claudeSlotDraft;
  if (result.restartAgent) dialog.relayNeedsRestart = result.restartAgent;
  else if (!result.warning) dialog.relayNeedsRestart = '';
  if (loading) await loading;
  await loadStatus();
  if (result.warning) showToast(result.warning,'warn');
  else if (result.notice) {
    const action = result.restartAgent ? { label: '立即重启', onClick: () => relayActions.restartRelayClient(undefined, undefined, dialog) } : undefined;
    showToast(result.notice,'ok',action);
  }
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
      form.relay = {
        ...probe, starredModels:r.starredModels, claudeModels:r.claudeModels || {},
        activeClaudeSlot:r.activeClaudeSlot || 'model', query:r.query,
        catalogModels:models.length ? models : r.catalogModels,
      };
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
  async pickClaudeModel(_id, _name, target) {
    const { dialog, r } = relayAt(target);
    const model = target.dataset.starModel;
    if (!model || /\p{Cc}/u.test(model) || model.length > 120) throw new Error('请输入有效的模型名');
    const slot = (dialog ? dialog.activeClaudeSlot : r.activeClaudeSlot) || 'model';
    const cur = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
    const next = { ...cur };
    if (next[slot] === model) delete next[slot];
    else next[slot] = model;
    if (dialog) await saveRelayChanges(dialog, { revision: r.revision, claude_models: next });
    else { r.claudeModels = next; drawRelayPicker(); }
  },
  async clearClaudeSlot(_id, _name, target) {
    const { dialog, r } = relayAt(target);
    const slot = target.dataset.slot || 'model';
    if (dialog) dialog.activeClaudeSlot = slot; else r.activeClaudeSlot = slot;
    const cur = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
    const next = { ...cur };
    delete next[slot];
    if (dialog) await saveRelayChanges(dialog, { revision: r.revision, claude_models: next });
    else { r.claudeModels = next; drawRelayPicker(); $('relayPicker')?.querySelector(`[data-claude-slot="${slot}"]`)?.focus({ preventScroll: true }); }
  },
  async syncClaudeSlots(_id, _name, target) {
    const { dialog, r } = relayAt(target);
    const cur = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
    if (!cur.model) return;
    const next = { model: cur.model, haiku: cur.model, sonnet: cur.model, opus: cur.model };
    if (dialog) await saveRelayChanges(dialog, { revision: r.revision, claude_models: next });
    else { r.claudeModels = next; drawRelayPicker(); }
  },
  expandRelay(_id, _name, target) {
    const { dialog } = relayAt(target);
    dialog.relayExpanded = !(dialog.relayExpanded ?? true);
    dialog.relayQuery = '';
    updateAccountDetails();
    if (dialog.relayExpanded) dialog.querySelector('.relay-search')?.focus();
  },
  async refreshRelay(_id, _name, target) {
    const { dialog, agentId, profile } = relayAt(target);
    const restore = document.activeElement === target;
    const inLine = !!target.closest('.relay-line');
    try { await refreshSelected(agentId, profile, true, undefined, 'detail'); }
    finally {
      if (restore && dialog.isConnected && (document.activeElement === document.body || document.activeElement === dialog)) {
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
  async restartRelayClient(_id, _name, target) {
    const dialog = target?.closest?.('[data-account-details]') || document.querySelector('dialog[data-account-details][open]');
    const result = await handleRestartClient(dialog?.relayNeedsRestart || 'codex');
    if (!result.canceled && dialog?.isConnected) {
      dialog.relayNeedsRestart = '';
      updateAccountDetails();
    }
  },
  async saveCurrentRelay(id, _name, target) {
    const agentId = (target?.closest?.('[data-account-details]')?.dataset?.agent) || (id === 'claude' || id === 'codex' ? id : (currentTab === 'claude' ? 'claude' : 'codex'));
    const r = detailAccount(agentId).status.relay;
    await target?.closest('dialog')?.dismissAccountDialog(false);
    if (r.needsKey) {
      openSaveModal(agentId, undefined, 'relay');
      await selectAddTab('relay');
      $('addPanel-relay').querySelector('.relay-url').value = r.baseUrl;
      $('addPanel-relay').querySelector('.relay-key').focus();
      return;
    }
    const result = check(await window.api.saveCurrentRelay(r.revision, agentId));
    await loadStatus();
    showToast('已保存 ' + result.profile);
  },
};

function syncClaudeSlotDom(container, slots, activeSlot, r, query) {
  const meta = CLAUDE_SLOTS.find(s => s.key === activeSlot) || CLAUDE_SLOTS[0];
  container.querySelectorAll('[data-slot-cell]').forEach(cell => {
    const key = cell.dataset.slotCell;
    cell.classList.toggle('is-target', key === meta.key);
    const clearBtn = cell.querySelector('.claude-slot-clear');
    if (clearBtn) clearBtn.hidden = !slots[key];
  });
  const activeName = container.querySelector('.claude-active-slot-name');
  if (activeName) activeName.textContent = meta.label;
  const syncBtn = container.querySelector('.claude-sync-slots');
  if (syncBtn) syncBtn.hidden = !slots.model;
  const pillBox = container.querySelector('.model-scroll-box');
  if (pillBox && r) pillBox.innerHTML = claudePills(r, slots, query);
}

async function commitClaudeDetailSlotsIfChanged(inputEl) {
  const dialog = inputEl?.closest?.('[data-account-details]');
  if (!dialog || !dialog.isConnected || dialog.hasAttribute('data-closing') || dialog.hasAttribute('data-deleting')) return;
  if (!dialog.claudeSlotDraft) return;
  const { r } = relayAt(inputEl);
  if (!r) return;
  const next = normalizeClaudeSlotsDraft(dialog.claudeSlotDraft);
  if (sameClaudeSlots(next, r.claudeModels)) {
    delete dialog.claudeSlotDraft;
    return;
  }
  await saveRelayChanges(dialog, { revision: r.revision, claude_models: next });
}

function activateClaudeSlot(target, slot) {
  const { dialog, r } = relayAt(target);
  if (!r || !slot) return;
  if (dialog) dialog.activeClaudeSlot = slot;
  else r.activeClaudeSlot = slot;
  const container = target.closest('.relay-usage, #relayPicker');
  const slots = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
  if (container) syncClaudeSlotDom(container, slots, slot, r, dialog ? dialog.relayQuery : r.query);
}

document.addEventListener('click', event => {
  const cell = event.target.closest?.('[data-slot-cell]');
  if (cell && !event.target.closest('button')) {
    activateClaudeSlot(cell, cell.dataset.slotCell);
    const input = cell.querySelector('[data-claude-slot]');
    if (input && document.activeElement !== input) input.focus();
  }
});
document.addEventListener('focusin', ({ target }) => {
  const slot = target?.dataset?.claudeSlot;
  if (slot) activateClaudeSlot(target, slot);
});
document.addEventListener('focusout', ({ target }) => {
  if (target?.dataset?.claudeSlot && target.closest('[data-account-details]')) {
    Promise.resolve(commitClaudeDetailSlotsIfChanged(target)).catch(error => showToast(error.message, 'error'));
  }
});

document.addEventListener('input', ({target}) => {
  if (target.matches('#addPanel-relay .grouped-row input')) {
    if (target.id !== 'relayName') {
      activeDialog.relay = {
        starredModels: activeDialog.relay.starredModels,
        claudeModels: activeDialog.relay.claudeModels || {},
        activeClaudeSlot: activeDialog.relay.activeClaudeSlot || 'model',
        catalogModels: [],
      };
      drawRelayPicker();
      showAddError('');
    }
    updateAddAction();
    return;
  }
  const claudeSlot = target.dataset?.claudeSlot;
  if (claudeSlot) {
    const { dialog, r } = relayAt(target);
    if (!r) return;
    const base = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
    const val = target.value.trim();
    if (val) base[claudeSlot] = val; else delete base[claudeSlot];
    if (dialog) { dialog.claudeSlotDraft = base; dialog.activeClaudeSlot = claudeSlot; }
    else { r.claudeModels = base; r.activeClaudeSlot = claudeSlot; }
    const container = target.closest('.relay-usage, #relayPicker');
    if (container) syncClaudeSlotDom(container, base, claudeSlot, r, dialog ? dialog.relayQuery : r.query);
    return;
  }
  if (!target.matches('.relay-search')) return;
  const { dialog, agentId, r } = relayAt(target);
  if (dialog) dialog.relayQuery = target.value;
  else r.query = target.value;
  const box = target.closest('.relay-usage, #relayPicker').querySelector('.model-scroll-box');
  if (agentId === 'claude') {
    const slots = normalizeClaudeSlotsDraft(dialog ? (dialog.claudeSlotDraft ?? r.claudeModels) : r.claudeModels);
    box.innerHTML = claudePills(r, slots, target.value);
  } else {
    box.innerHTML = relayPills(r, true, target.value);
  }
});
document.addEventListener('keydown', event => {
  if (event.target.matches?.('.relay-edit input') && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    Promise.resolve(relayActions.saveRelayEdit(undefined, undefined, event.target)).catch(error => showToast(error.message,'error'));
    return;
  }
  if (event.target.dataset?.claudeSlot && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    if (event.target.closest('[data-account-details]')) {
      Promise.resolve(commitClaudeDetailSlotsIfChanged(event.target)).catch(error => showToast(error.message, 'error'));
    }
    return;
  }
  if (event.target.matches?.('.relay-search') && event.key === 'Enter') event.preventDefault();
});
