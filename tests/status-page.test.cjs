const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTestHome, installMockKeychain } = require('./helpers/test-env.cjs');

const root = createTestHome('ags-test-status-page-');
installMockKeychain();

const AccountPolicy = require('../renderer/account-policy.js');
const statusPage = require('../dist/status-page');
const { codexAgent } = require('../dist/agents/codex');
const { antigravityAgent } = require('../dist/agents/antigravity');
const backup = require('../dist/backup');
const relay = require('../dist/codex-relay');
const store = require('../dist/store');
const TokenImport = require('../renderer/token-import.js');

const summaryResponse = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  body: null,
  arrayBuffer: async () => Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
});

const jwt = payload => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
const codexAuth = (sub, email, accountId = 'acct-1') => Buffer.from(JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    id_token: jwt({ sub, email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
    access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    refresh_token: 'rt_test_status_page',
    account_id: accountId,
  },
}));

test('parseOpenAiCodexImpact filters authoritative Codex/Login components and avoids unrelated outages', () => {
  assert.equal(statusPage.parseOpenAiCodexImpact({
    status: { indicator: 'none' },
    components: [
      { name: 'Codex in ChatGPT Desktop', status: 'operational' },
      { name: 'Login', status: 'operational' },
    ],
  }), false);

  // Present components array with only unrelated services must never fall back to global indicator.
  assert.equal(statusPage.parseOpenAiCodexImpact({
    status: { indicator: 'major' },
    components: [{ name: 'Ads API', status: 'major_outage' }],
  }), false);
  assert.equal(statusPage.parseOpenAiCodexImpact({
    status: { indicator: 'critical' },
    components: [],
  }), false);

  // Unrelated OpenAI products (including ChatGPT Work) degraded while Codex/CLI/Login are operational -> no false attribution.
  assert.equal(statusPage.parseOpenAiCodexImpact({
    status: { indicator: 'major' },
    components: [
      { name: 'Ads Manager', status: 'major_outage' },
      { name: 'Fine-tuning', status: 'partial_outage' },
      { name: 'Voice mode', status: 'degraded_performance' },
      { name: 'ChatGPT Work', status: 'major_outage' },
      { name: 'Codex in ChatGPT Desktop', status: 'operational' },
      { name: 'Codex on Web', status: 'operational' },
      { name: 'Codex API', status: 'operational' },
      { name: 'CLI', status: 'operational' },
      { name: 'Login', status: 'operational' },
      { name: 'Conversations', status: 'operational' },
      { name: 'Responses', status: 'operational' },
    ],
  }), false);

  for (const [name, state] of [
    ['Codex in ChatGPT Desktop', 'degraded_performance'],
    ['Codex on Web', 'partial_outage'],
    ['CLI', 'partial_outage'],
    ['Login', 'major_outage'],
    ['Conversations', 'degraded_performance'],
    ['Responses', 'under_maintenance'],
    ['Codex API', 'degraded_performance'],
  ]) {
    assert.equal(statusPage.parseOpenAiCodexImpact({
      status: { indicator: 'minor' },
      components: [{ name, status: state }],
    }), true, `${name}:${state} should count as impacted`);
  }

  // Global fallback applies only when components array is absent.
  assert.equal(statusPage.parseOpenAiCodexImpact({ status: { indicator: 'major' } }), true);
  assert.equal(statusPage.parseOpenAiCodexImpact({ status: { indicator: 'critical' } }), true);
  assert.equal(statusPage.parseOpenAiCodexImpact({ status: { indicator: 'minor' } }), false);
  assert.equal(statusPage.parseOpenAiCodexImpact(null), false);
});

test('appendOpenAiOutageNote skips non-transient errors, preserves 4-char labels, and caches/dedupes fetches', async () => {
  statusPage.resetOpenAiStatusCache();
  let calls = 0;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  statusPage.setStatusPageFetcher(async (_url, init) => {
    calls++;
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    await barrier;
    return summaryResponse({
      status: { indicator: 'minor' },
      components: [{ name: 'Codex in ChatGPT Desktop', status: 'partial_outage' }],
    });
  });

  try {
    // Non-transient errors never trigger a status-page request.
    for (const msg of [
      '官方接口请求过于频繁（429），无需重新登录，请稍后刷新重试',
      '账号暂无可用订阅或工作区受限，已暂停自动刷新；请在网页端确认恢复后在详情中单独刷新或重新登录',
      '登录凭据已失效，请更新凭据重新登录',
      'Codex 凭据与登记身份或工作区冲突，已保留原凭据',
    ]) {
      assert.equal(await statusPage.appendOpenAiOutageNote(msg, { now: 1000 }), msg);
    }
    assert.equal(calls, 0);

    // Concurrent transient failures share one in-flight request.
    const transient = [
      ['官方服务暂不可用（HTTP 503），无需重新登录，请稍后刷新重试', '服务暂忙'],
      ['网络连接或官方服务响应异常，无需重新登录，请检查网络或代理后点击刷新重试', '网络异常'],
      ['额度查询未完成（RPC -32603），多为网络或服务瞬断，请稍后刷新重试', '查询失败'],
    ];
    const pending = transient.map(([msg]) => statusPage.appendOpenAiOutageNote(msg, { now: 1000 }));
    release();
    const results = await Promise.all(pending);
    assert.equal(calls, 1);

    for (let i = 0; i < transient.length; i++) {
      const [msg, expectedLabel] = transient[i];
      assert.equal(results[i], msg + statusPage.OPENAI_OUTAGE_SUFFIX);
      assert.equal(AccountPolicy.errorLabel({ state: 'error', extra: results[i] }, 'codex'), expectedLabel);
      assert.equal(AccountPolicy.isAccessRestricted({ state: 'error', extra: results[i] }), false);
      // Idempotent if called again on already-attributed note.
      assert.equal(await statusPage.appendOpenAiOutageNote(results[i], { now: 1000 }), results[i]);
    }

    // Subsequent call within 60s TTL hits memory cache (still 1 fetch).
    await statusPage.appendOpenAiOutageNote(transient[0][0], { now: 59_000 });
    assert.equal(calls, 1);

    // After TTL expires, fetches again and caches negative/failure cleanly.
    statusPage.setStatusPageFetcher(async () => {
      calls++;
      throw new Error('offline');
    });
    assert.equal(await statusPage.appendOpenAiOutageNote(transient[0][0], { now: 70_000 }), transient[0][0]);
    assert.equal(calls, 2);
    assert.equal(await statusPage.appendOpenAiOutageNote(transient[0][0], { now: 80_000 }), transient[0][0]);
    assert.equal(calls, 2, 'Failed status probe is negative-cached within TTL');

    // Non-200 redirect and oversized responses fail open safely.
    assert.equal(await statusPage.isOpenAiCodexImpacted({ fetcher: async () => summaryResponse({}, 302) }), false);
    assert.equal(await statusPage.isOpenAiCodexImpacted({ fetcher: async () => summaryResponse('x'.repeat(70_000), 200) }), false);
  } finally {
    statusPage.setStatusPageFetcher(undefined);
    statusPage.resetOpenAiStatusCache();
  }
});

test('codexAgent.queryCredential attaches OpenAI outage note only on transient failures', async () => {
  const originalRpc = codexAgent.queryLiveRpc;
  statusPage.resetOpenAiStatusCache();
  let statusCalls = 0;
  statusPage.setStatusPageFetcher(async () => {
    statusCalls++;
    return summaryResponse({
      status: { indicator: 'major' },
      components: [{ name: 'Responses', status: 'major_outage' }],
    });
  });

  try {
    const auth = codexAuth('sub-status', 'status@example.test');
    codexAgent.queryLiveRpc = async () => {
      throw new Error('官方服务暂不可用（HTTP 503），无需重新登录，请稍后刷新重试');
    };
    const transient = await codexAgent.queryCredential(auth, { allowRefresh: false });
    assert.equal(transient.status.state, 'error');
    assert.match(transient.status.extra, /OpenAI 官方状态页当前报告相关服务波动/);
    assert.equal(AccountPolicy.errorLabel(transient.status, 'codex'), '服务暂忙');
    assert.equal(statusCalls, 1);

    statusPage.resetOpenAiStatusCache();
    codexAgent.queryLiveRpc = async () => {
      throw new Error('官方接口请求过于频繁（429），无需重新登录，请稍后刷新重试');
    };
    const limited = await codexAgent.queryCredential(auth, { allowRefresh: false });
    assert.equal(limited.status.state, 'error');
    assert.doesNotMatch(limited.status.extra, /状态页/);
    assert.equal(statusCalls, 1, '429 rate limit must not query status page');
  } finally {
    codexAgent.queryLiveRpc = originalRpc;
    statusPage.setStatusPageFetcher(undefined);
    statusPage.resetOpenAiStatusCache();
  }
});

test('multi-platform exportBackup packs Codex official, Codex API relay, and Antigravity into one encrypted archive', async () => {
  const officialDir = store.profileDir('codex', 'Official');
  codexAgent.writeCredentials(officialDir, { 'auth.json': codexAuth('sub-exp', 'exp@example.test') });
  store.writeProfileMeta('codex', 'Official', { email: 'exp@example.test', savedAt: '2026-12-24T00:00:00Z' });

  const relayDir = store.profileDir('codex', 'MyAPI');
  const relayDraft = { base_url: 'https://relay.example.test/v1', api_key: 'sk-relay-secret-1234', starred_models: ['gpt-5'] };
  codexAgent.writeCredentials(relayDir, { 'auth.json': Buffer.from(JSON.stringify(relay.relayAuth(relayDraft))) });
  store.writeProfileMeta('codex', 'MyAPI', { savedAt: '2026-12-24T00:00:00Z' });

  const agyDir = store.profileDir('agy', 'Personal');
  const agyToken = Buffer.from(JSON.stringify({
    auth_method: 'consumer',
    id_token_email: 'agy@example.test',
    token: { access_token: 'ya29.test', refresh_token: '1//0g-test-refresh', expiry: '2027-01-01T00:00:00Z' },
  }));
  antigravityAgent.writeCredentials(agyDir, { [antigravityAgent.authFiles[0]]: agyToken });
  store.writeProfileMeta('agy', 'Personal', { email: 'agy@example.test', savedAt: '2026-12-24T00:00:00Z' });

  const archive = await backup.exportBackup([
    { agent: 'codex', profile: 'Official' },
    { agent: 'codex', profile: 'MyAPI' },
    { agent: 'agy', profile: 'Personal' },
  ], 'full-backup-pass');
  assert.equal(backup.isEncryptedBackup(archive), true);

  const parsed = await backup.parseBackup(archive, 'full-backup-pass');
  assert.deepEqual(
    parsed.items.map(i => `${i.agent}/${i.profile}`).sort(),
    ['agy/Personal', 'codex/MyAPI', 'codex/Official'],
  );

  // Plain .zip export preserves multi-platform credentials and manual subscription metadata without a password.
  store.writeProfileMeta('codex', 'Official', {
    email: 'exp@example.test', savedAt: '2026-12-24T00:00:00Z',
    subscription: { mode: 'date', expiresAt: '2027-06-30' },
  });
  const plainZip = await backup.exportPlainBackup([
    { agent: 'codex', profile: 'Official' },
    { agent: 'codex', profile: 'MyAPI' },
    { agent: 'agy', profile: 'Personal' },
  ]);
  assert.equal(backup.isEncryptedBackup(plainZip), false);
  assert.equal(plainZip.subarray(0, 2).toString(), 'PK');
  const parsedPlain = await backup.parseBackup(plainZip);
  assert.deepEqual(
    parsedPlain.items.map(i => `${i.agent}/${i.profile}`).sort(),
    ['agy/Personal', 'codex/MyAPI', 'codex/Official'],
  );
  assert.deepEqual(
    JSON.parse(parsedPlain.groups.get('codex/Official').get('_meta.json').toString()).subscription,
    { mode: 'date', expiresAt: '2027-06-30' },
  );

  // RT-only export emits pure one-per-line refresh tokens, skips API items, deduplicates shared RTs, and rejects API-only selections.
  const dupDir = store.profileDir('codex', 'OfficialDup');
  codexAgent.writeCredentials(dupDir, { 'auth.json': codexAuth('sub-exp', 'exp@example.test') });
  store.writeProfileMeta('codex', 'OfficialDup', { email: 'exp@example.test', savedAt: '2026-12-24T00:00:00Z' });
  const rtResult = await backup.exportRefreshTokens([
    { agent: 'codex', profile: 'Official' },
    { agent: 'codex', profile: 'MyAPI' },
    { agent: 'codex', profile: 'OfficialDup' },
    { agent: 'agy', profile: 'Personal' },
  ]);
  assert.equal(rtResult.count, 2);
  assert.equal(rtResult.text, 'rt_test_status_page\n1//0g-test-refresh\n');
  assert.equal(TokenImport.countRefreshTokens(rtResult.text), 2);
  await assert.rejects(backup.exportRefreshTokens([{ agent: 'codex', profile: 'MyAPI' }]), /不含 Refresh Token/);
});

test('exportBackup aborts and identifies platform and profile name when a second card ciphertext is corrupted', async () => {
  const healthyDir = store.profileDir('codex', 'Healthy');
  codexAgent.writeCredentials(healthyDir, {
    'auth.json': Buffer.from(JSON.stringify(relay.relayAuth({ base_url: 'https://healthy.example.test/v1', api_key: 'sk-healthy-1234' }))),
  });
  store.writeProfileMeta('codex', 'Healthy', { savedAt: '2026-12-24T00:00:00Z' });

  const badDir = store.profileDir('codex', 'BadCard');
  codexAgent.writeCredentials(badDir, {
    'auth.json': Buffer.from(JSON.stringify(relay.relayAuth({ base_url: 'https://bad.example.test/v1', api_key: 'sk-bad-1234' }))),
  });
  store.writeProfileMeta('codex', 'BadCard', { savedAt: '2026-12-24T00:00:00Z' });

  // Flip the last byte of BadCard's encrypted credential file on disk.
  const badAuthPath = path.join(badDir, 'auth.json');
  const tampered = Buffer.from(fs.readFileSync(badAuthPath));
  tampered[tampered.length - 1] ^= 0xff;
  fs.writeFileSync(badAuthPath, tampered);

  await assert.rejects(
    backup.exportBackup([
      { agent: 'codex', profile: 'Healthy' },
      { agent: 'codex', profile: 'BadCard' },
    ], 'full-backup-pass'),
    error => {
      assert.match(error.message, /^Codex「BadCard」加密凭据校验失败/);
      assert.doesNotMatch(error.message, /「BadCard」「BadCard」/);
      return true;
    },
  );
  assert.deepEqual(fs.readFileSync(badAuthPath), tampered, 'Corrupted file is preserved without overwrite');

  // Corrupt ciphertext on an Antigravity card also includes platform and profile name cleanly without duplicate prefix.
  const brokenAgyDir = store.profileDir('agy', 'BrokenAgy');
  const agyToken = Buffer.from(JSON.stringify({
    auth_method: 'consumer',
    id_token_email: 'broken-agy@example.test',
    token: { access_token: 'ya29.ok', refresh_token: '1//0g-ok', expiry: '2027-01-01T00:00:00Z' },
  }));
  antigravityAgent.writeCredentials(brokenAgyDir, { [antigravityAgent.authFiles[0]]: agyToken });
  const badAgyPath = path.join(brokenAgyDir, antigravityAgent.authFiles[0]);
  const badAgyBytes = Buffer.from(fs.readFileSync(badAgyPath));
  badAgyBytes[badAgyBytes.length - 1] ^= 0xff;
  fs.writeFileSync(badAgyPath, badAgyBytes);
  await assert.rejects(
    backup.exportBackup([
      { agent: 'codex', profile: 'Healthy' },
      { agent: 'agy', profile: 'BrokenAgy' },
    ], 'full-backup-pass'),
    error => {
      assert.match(error.message, /^Antigravity「BrokenAgy」加密凭据校验失败/);
      assert.doesNotMatch(error.message, /「BrokenAgy」「BrokenAgy」/);
      return true;
    },
  );
  assert.deepEqual(fs.readFileSync(badAgyPath), badAgyBytes, 'Corrupted Antigravity file is preserved');
});
