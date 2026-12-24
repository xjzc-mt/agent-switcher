const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ags-claude-relay-'));
process.env.HOME = root;
process.env.USERPROFILE = root;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.ANTHROPIC_API_KEY;

const { installMockKeychain, mockIdleClients } = require('./helpers/test-env.cjs');
installMockKeychain();
mockIdleClients();

const store = require('../dist/store');
const accounts = require('../dist/accounts');
const backup = require('../dist/backup');
const { claudeAgent } = require('../dist/agents/claude');
const { parseCredentialBatch, installCredentialBatch } = require('../dist/credential-import');
const {
  resetClaudeRelayUsageMemoryCache, scanClaudeRelayUsageCached, refreshClaudeRelayUsageAsync,
} = require('../dist/claude-relay-usage');

assert.equal(claudeAgent.homeDir, path.join(root, '.claude'));
assert.ok(store.STORE_DIR.startsWith(root + path.sep));

function resetWorkspace() {
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  fs.rmSync(claudeAgent.homeDir, { recursive: true, force: true });
  fs.rmSync(path.join(root, '.claude.json'), { force: true });
  resetClaudeRelayUsageMemoryCache();
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('Claude API switch losslessly merges settings.json, disambiguates auth headers, maps 4 model slots, and clears cleanly on logout', async () => {
  resetWorkspace();
  fs.mkdirSync(claudeAgent.homeDir, { recursive: true });
  const settingsPath = path.join(claudeAgent.homeDir, 'settings.json');
  const legacyOauthPath = path.join(claudeAgent.homeDir, '.credentials.json');
  fs.writeFileSync(legacyOauthPath, '{"claudeAiOauth":{"accessToken":"keep-native"}}', { mode: 0o600 });
  fs.writeFileSync(settingsPath, JSON.stringify({
    permissions: { allow: ['Read'] },
    hooks: { PreToolUse: [] },
    env: {
      MY_CUSTOM_FLAG: '1',
      ANTHROPIC_API_KEY: 'sk-ant-stale-conflict',
    },
  }, null, 2));

  await accounts.addRelayAccount({
    agent: 'claude',
    name: 'DeepSeek',
    base_url: 'https://api.deepseek.com/anthropic/',
    api_key: 'sk-ds-secret-1234',
    catalog_models: ['deepseek-chat', 'deepseek-reasoner'],
    claude_models: {
      model: 'deepseek-chat',
      haiku: 'deepseek-chat',
      sonnet: 'deepseek-chat',
      opus: 'deepseek-reasoner',
    },
  });
  await accounts.addRelayAccount({
    agent: 'claude',
    name: 'AnthropicConsole',
    base_url: 'https://api.anthropic.com',
    api_key: 'sk-ant-api03-official9999',
    claude_models: { model: 'claude-sonnet-4-6' },
  });

  // Unsaved external API triggers protection unless saveUnmanaged is explicitly chosen.
  await assert.rejects(accounts.useAccount(claudeAgent, 'DeepSeek'), /当前 API 尚未保存/);
  await accounts.useAccount(claudeAgent, 'DeepSeek', { saveUnmanaged: false });
  const afterThirdParty = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(afterThirdParty.permissions, { allow: ['Read'] });
  assert.deepEqual(afterThirdParty.hooks, { PreToolUse: [] });
  assert.equal(afterThirdParty.env.MY_CUSTOM_FLAG, '1');
  assert.equal(afterThirdParty.env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
  assert.equal(afterThirdParty.env.ANTHROPIC_AUTH_TOKEN, 'sk-ds-secret-1234');
  assert.equal(afterThirdParty.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(afterThirdParty.env.ANTHROPIC_MODEL, 'deepseek-chat');
  assert.equal(afterThirdParty.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'deepseek-chat');
  assert.equal(afterThirdParty.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'deepseek-chat');
  assert.equal(afterThirdParty.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'deepseek-reasoner');
  const onboarding = JSON.parse(fs.readFileSync(path.join(root, '.claude.json'), 'utf8'));
  assert.equal(onboarding.hasCompletedOnboarding, true);

  // Live 4-slot edit removes cleared slot keys immediately from settings.json.
  const dsSnap = accounts.dashboard().find(a => a.id === 'claude').profiles.find(p => p.name === 'DeepSeek').meta.snapshot;
  await accounts.editRelayAccount('DeepSeek', {
    revision: dsSnap.relay.revision,
    claude_models: { model: 'deepseek-chat', opus: 'deepseek-reasoner' },
  }, 'claude');
  const afterSlotClear = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(afterSlotClear.env.ANTHROPIC_MODEL, 'deepseek-chat');
  assert.equal(afterSlotClear.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'deepseek-reasoner');
  assert.equal(afterSlotClear.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
  assert.equal(afterSlotClear.env.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined);

  // Switching to official api.anthropic.com flips to ANTHROPIC_API_KEY and strips ANTHROPIC_AUTH_TOKEN.
  await accounts.useAccount(claudeAgent, 'AnthropicConsole');
  const afterOfficial = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(afterOfficial.env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com');
  assert.equal(afterOfficial.env.ANTHROPIC_API_KEY, 'sk-ant-api03-official9999');
  assert.equal(afterOfficial.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(afterOfficial.env.ANTHROPIC_MODEL, 'claude-sonnet-4-6');
  assert.equal(afterOfficial.env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);

  // Deleting active card with logout clears only managed ANTHROPIC_* env vars and keeps native files intact.
  const preview = await accounts.previewRemoveAccount(claudeAgent, 'AnthropicConsole');
  assert.equal(preview.current, true);
  assert.equal(preview.logoutUnsupported, undefined);
  const removed = await accounts.removeAccount(claudeAgent, 'AnthropicConsole', { logout: true, approved: preview });
  assert.equal(removed.loggedOut, true);
  const afterLogout = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(afterLogout, {
    permissions: { allow: ['Read'] },
    hooks: { PreToolUse: [] },
    env: { MY_CUSTOM_FLAG: '1' },
  });
  assert.equal(fs.readFileSync(legacyOauthPath, 'utf8'), '{"claudeAiOauth":{"accessToken":"keep-native"}}');
});

test('external unsaved Claude settings.json detection, saveCurrentRelay, and corrupted settings.json recovery backup', async () => {
  resetWorkspace();
  fs.mkdirSync(claudeAgent.homeDir, { recursive: true });
  const settingsPath = path.join(claudeAgent.homeDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'glm-ext-key-7788',
      ANTHROPIC_MODEL: 'glm-5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.5-air',
    },
  }));

  const initial = accounts.dashboard().find(a => a.id === 'claude');
  assert.equal(initial.active, undefined);
  assert.equal(initial.status.available, true);
  assert.equal(initial.status.relay.baseUrl, 'https://open.bigmodel.cn/api/anthropic');
  assert.deepEqual(initial.status.relay.claudeModels, { model: 'glm-5', haiku: 'glm-4.5-air' });

  const saved = await accounts.saveCurrentRelay(initial.status.relay.revision, 'claude');
  assert.equal(saved.profile, 'open.bigmodel.cn');
  const afterSave = accounts.dashboard().find(a => a.id === 'claude');
  assert.equal(afterSave.active, 'open.bigmodel.cn');

  // Corrupt settings.json requires explicit restoreConfig confirmation and backs up original bytes to .bak.
  await accounts.addRelayAccount({
    agent: 'claude', name: 'TargetCard', base_url: 'https://relay.example.com', api_key: 'sk-target',
  });
  fs.writeFileSync(settingsPath, '{ broken json', { mode: 0o600 });
  assert.match(claudeAgent.configRecovery() || '', /语法损坏/);
  await assert.rejects(accounts.useAccount(claudeAgent, 'TargetCard'), /语法损坏/);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{ broken json');

  await accounts.useAccount(claudeAgent, 'TargetCard', { restoreConfig: true });
  assert.equal(fs.readFileSync(settingsPath + '.bak', 'utf8'), '{ broken json');
  const recovered = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(recovered.env.ANTHROPIC_BASE_URL, 'https://relay.example.com');
  assert.equal(recovered.env.ANTHROPIC_AUTH_TOKEN, 'sk-target');
});

test('Anthropic protocol probe validates headers, /v1/messages fallback, trailing /v1 hint, and /anthropic balance stripping', async () => {
  resetWorkspace();
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, version: req.headers['anthropic-version'], xKey: req.headers['x-api-key'], auth: req.headers.authorization });
    if (req.url === '/anthropic/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
    }
    if (req.url === '/v1/usage') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ isValid: true, unit: 'CNY', remaining: 88.5 }));
    }
    if (req.url === '/msgonly/v1/models') {
      res.statusCode = 404;
      return res.end('{}');
    }
    if (req.url === '/msgonly/v1/messages' && req.method === 'POST') {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      return res.end('{"type":"error"}');
    }
    res.statusCode = 404;
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await accounts.addRelayAccount({ agent: 'claude', name: 'AnthropicSub2', base_url: `${origin}/anthropic`, api_key: 'sk-sub2' });
    const probed = await accounts.refreshAccount(claudeAgent, 'AnthropicSub2', true, 'detail');
    assert.equal(probed.relay.probeError, undefined);
    assert.equal(probed.relay.balanceText, '¥88.50');
    assert.deepEqual(probed.relay.catalogModels, ['deepseek-chat', 'deepseek-reasoner']);
    assert.equal(seen[0].version, '2023-06-01');
    assert.equal(seen[0].xKey, 'sk-sub2');
    assert.equal(seen[0].auth, 'Bearer sk-sub2');

    const fallbackDraft = await accounts.probeRelayDraft({ agent: 'claude', base_url: `${origin}/msgonly`, api_key: 'sk-msg' });
    assert.equal(fallbackDraft.ok, true);

    const trailingV1 = await accounts.probeRelayDraft({ agent: 'claude', base_url: `${origin}/bad/v1`, api_key: 'sk-bad' });
    assert.equal(trailingV1.ok, false);
    assert.match(trailingV1.detail || '', /去掉地址末尾的 \/v1/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('time-windowed Claude JSONL scanner deduplicates streaming snapshots, isolates cards across switches, and persists redacted cache', async () => {
  resetWorkspace();
  const projectDir = path.join(claudeAgent.homeDir, 'projects', '-Users-demo-project');
  fs.mkdirSync(projectDir, { recursive: true });
  const logFile = path.join(projectDir, 'session-1.jsonl');

  // Pre-AGS log written before any Claude API card activation must not leak into subsequent cards.
  fs.writeFileSync(logFile, [
    JSON.stringify({ type: 'user', timestamp: '2026-12-24T01:00:00.000Z', message: { role: 'user', content: 'old' } }),
    JSON.stringify({
      type: 'assistant', timestamp: '2026-12-24T01:00:02.000Z',
      message: { id: 'msg_pre', model: 'claude-sonnet-4-6', usage: { input_tokens: 5000, output_tokens: 500 } },
    }),
  ].join('\n') + '\n');

  await accounts.addRelayAccount({ agent: 'claude', name: 'CardA', base_url: 'https://a.relay.example', api_key: 'sk-card-a' });
  await accounts.addRelayAccount({ agent: 'claude', name: 'CardB', base_url: 'https://b.relay.example', api_key: 'sk-card-b' });

  await accounts.useAccount(claudeAgent, 'CardA');
  const tAStart = Date.now() + 5;
  const tAEnd = tAStart + 100;
  fs.appendFileSync(logFile, [
    JSON.stringify({ type: 'user', timestamp: new Date(tAStart).toISOString(), message: { role: 'user', content: 'hi A' } }),
    // Streaming intermediate snapshot followed by final snapshot with same message.id:
    JSON.stringify({
      type: 'assistant', timestamp: new Date(tAStart + 40).toISOString(),
      message: { id: 'msg_a1', model: 'claude-sonnet-4-6', usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 1500, output_tokens: 5 } },
    }),
    JSON.stringify({
      type: 'assistant', timestamp: new Date(tAEnd).toISOString(),
      message: { id: 'msg_a1', model: 'claude-sonnet-4-6', usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 1500, output_tokens: 80 } },
    }),
  ].join('\n') + '\n');

  let claudeDash = accounts.dashboard().find(a => a.id === 'claude');
  assert.equal(claudeDash.status.relay.inputTokens, 2000);
  assert.equal(claudeDash.status.relay.cachedInputTokens, 1500);
  assert.equal(claudeDash.status.relay.outputTokens, 80);
  assert.equal(claudeDash.status.relay.tps, 800);
  assert.equal(claudeDash.status.relay.cache, '75%');
  const cardBInitial = claudeDash.profiles.find(p => p.name === 'CardB').meta.snapshot.relay;
  assert.equal(cardBInitial.totalTokens, 0);

  // Switch to CardB after tAEnd; subsequent turns in the same file belong strictly to CardB while CardA stays at 2080.
  await new Promise(r => setTimeout(r, 130));
  await accounts.useAccount(claudeAgent, 'CardB');
  const tBStart = Date.now() + 5;
  fs.appendFileSync(logFile, [
    JSON.stringify({ type: 'user', timestamp: new Date(tBStart).toISOString(), message: { role: 'user', content: 'hi B' } }),
    JSON.stringify({
      type: 'assistant', timestamp: new Date(tBStart + 100).toISOString(),
      message: { id: 'msg_b1', model: 'deepseek-chat', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 50 } },
    }),
  ].join('\n') + '\n');

  claudeDash = accounts.dashboard().find(a => a.id === 'claude');
  assert.equal(claudeDash.status.relay.totalTokens, 5050);
  assert.equal(claudeDash.status.relay.tps, 500);
  const cardAFinal = claudeDash.profiles.find(p => p.name === 'CardA').meta.snapshot.relay;
  assert.equal(cardAFinal.totalTokens, 2080);

  // Verify cold-start redacted cache contains zero plaintext model IDs, session names, URLs, or API keys.
  const rawTimeline = fs.readFileSync(path.join(store.STORE_DIR, 'claude-relay-timeline.json'), 'utf8');
  const rawCache = fs.readFileSync(path.join(store.STORE_DIR, 'claude-relay-usage-cache.json'), 'utf8');
  for (const secret of ['session-1', 'demo-project', 'claude-sonnet', 'deepseek-chat', 'relay.example', 'sk-card']) {
    assert.equal(rawTimeline.includes(secret), false, `timeline leaked ${secret}`);
    assert.equal(rawCache.includes(secret), false, `cache leaked ${secret}`);
  }
  resetClaudeRelayUsageMemoryCache();
  const coldScan = scanClaudeRelayUsageCached(claudeAgent.homeDir);
  assert.equal(coldScan(cardAFinal.providerId).totalTokens, 2080);
  const asyncRes = await refreshClaudeRelayUsageAsync(claudeAgent.homeDir);
  assert.equal(asyncRes.changed, false);
});

test('Claude API supports encrypted .ags backup/restore, raw settings.json import, and rejects Claude OAuth credentials', async () => {
  resetWorkspace();
  await accounts.addRelayAccount({
    agent: 'claude',
    name: 'GLM-Coding',
    base_url: 'https://open.bigmodel.cn/api/anthropic',
    api_key: 'sk-glm-backup',
    claude_models: { model: 'glm-5', haiku: 'glm-4.5-air', sonnet: 'glm-5', opus: 'glm-5' },
  });
  const encryptedBytes = await backup.exportBackup([{ agent: 'claude', profile: 'GLM-Coding' }], 'strong-pass');

  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const parsed = await backup.parseBackup(encryptedBytes, 'strong-pass');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].agent, 'claude');
  await backup.installBackup(parsed, ['claude/GLM-Coding']);
  const restored = accounts.dashboard().find(a => a.id === 'claude').profiles[0];
  assert.equal(restored.name, 'GLM-Coding');
  assert.deepEqual(restored.meta.snapshot.relay.claudeModels, {
    model: 'glm-5', haiku: 'glm-4.5-air', sonnet: 'glm-5', opus: 'glm-5',
  });

  // Raw settings.json import succeeds on Claude tab while OAuth credentials are rejected.
  const settingsBatch = await parseCredentialBatch(Buffer.from(JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://api.moonshot.cn/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'sk-kimi-import',
      ANTHROPIC_MODEL: 'kimi-k2.5',
    },
  })), 'claude', 'kimi-settings.json');
  assert.equal(settingsBatch.items[0].state, 'ready');
  await installCredentialBatch(settingsBatch, [settingsBatch.items[0].key], { [settingsBatch.items[0].key]: 'Kimi' });
  assert.ok(store.profileExists('claude', 'Kimi'));

  const oauthBatch = await parseCredentialBatch(Buffer.from(JSON.stringify({
    claudeAiOauth: { accessToken: 'oat', refreshToken: 'ort' },
  })), 'claude');
  assert.equal(oauthBatch.items[0].state, 'error');
  assert.match(oauthBatch.items[0].error || '', /官方账号凭据/);
});
