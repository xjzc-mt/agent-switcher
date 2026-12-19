const { createTestHome, readCredentialFile, jwt, accessToken } = require('./helpers/test-env.cjs');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = createTestHome('ags-refresh-coordination-');
const store = require('../dist/store');
const accounts = require('../dist/accounts');
const { codexAgent: agent, CodexQueryError } = require('../dist/agents/codex');
const { atomicWrite } = require('../dist/utils');
Object.defineProperty(agent, 'homeDir', { value: path.join(root, 'live') });
const success = () => ({ rates: { rateLimits: { primary: { usedPercent: 20 } } } });
function put(name, token = 'first') {
  atomicWrite(path.join(store.profileDir('codex', name), 'auth.json'), JSON.stringify({
    tokens: { account_id: 'fixture-workspace', access_token: accessToken('fixture-workspace','fixture-user'), refresh_token: token,
      id_token: jwt({ sub: 'fixture-user' }) },
  }));
}
beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2000000000000 });
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  fs.mkdirSync(store.STORE_DIR, { recursive: true });
  atomicWrite(path.join(store.STORE_DIR, 'settings.json'), JSON.stringify({ showResetTimes: true, openPrivateLogin: true, liveRefreshInterval: '1m', spareRefreshInterval: '5m' }));
  agent.queryLiveRpc = async () => success();
});

test('an unreadable native login source prevents spare renewal even with the official clients closed', { skip: process.platform !== 'darwin' }, async t => {
  const native = require('../dist/antigravity-native');
  const { AntigravityAgent } = require('../dist/agents/antigravity');
  const agy = new AntigravityAgent(() => 'unified', true, () => ({ state: 'ready' })), file = agy.authFiles[0];
  const token = login => Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: login + '@example.test',
    token: { access_token: 'access-' + login, refresh_token: 'refresh-' + login } }));
  const spare = token('spare'), live = token('desktop');
  let denied = true;
  t.mock.method(native, 'readNativeToken', () => { if (denied) throw Error('unavailable'); return live; });
  t.mock.method(require('../dist/clients'), 'runningClients', async () => []);
  t.mock.method(native, 'sharedAntigravitySessions', async () => []);
  const requests = [];
  t.mock.method(agy, 'queryCredential', async (_original, options) => {
    requests.push({ rotates: options.allowRefresh });
    return { status: { available: true, state: 'unverified' } };
  });
  const cliFile = path.join(agy.homeDir, 'antigravity-cli', 'antigravity-oauth-token');
  for (const scenario of ['keychain', 'cli-file']) {
    if (scenario === 'cli-file') { denied = false; atomicWrite(cliFile, '{'); }
    const dir = store.profileDir('agy', scenario);
    atomicWrite(path.join(dir, file), spare);
    await accounts.refreshAccount(agy, scenario, true);
    assert.deepEqual(agy.readCredentials(dir)[file], spare);
  }
  assert.deepEqual(requests, [{ rotates: false }, { rotates: false }]);
  fs.rmSync(cliFile);
});

test('manual refresh reuses a completed query for 30 seconds without extending its age', async t => {
  put('A');
  let queries = 0;
  agent.queryLiveRpc = async () => { queries++; return success(); };
  const first = await accounts.refreshAccount(agent, 'A');
  t.mock.timers.tick(29999);
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).checkedAt, first.checkedAt);
  assert.equal(queries, 1);
  t.mock.timers.tick(1);
  agent.queryLiveRpc = async () => { queries++; throw new CodexQueryError('登录已过期', 'refresh-revoked'); };
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).state, 'expired');
  assert.equal(queries, 2);
  put('A', 'replacement');
  const changed = accounts.dashboard()[0].profiles.find(profile => profile.name === 'A');
  assert.equal(changed.meta.snapshot.state, 'unverified');
  assert.ok(changed.refreshAt <= Date.now());
  fs.rmSync(path.join(store.STORE_DIR, 'settings.json'), { force: true });
  fs.mkdirSync(path.join(store.STORE_DIR, 'settings.json')); // Unreadable preferences must preserve local status and explicit refresh.
  assert.equal(accounts.dashboard()[0].profiles.find(p => p.name === 'A').refreshAt, Infinity);
  agent.queryLiveRpc = async () => { queries++; return success(); };
  assert.notEqual((await accounts.refreshAccount(agent, 'A', true)).credentialRevision, first.credentialRevision);
  assert.equal(queries, 3);
});

test('spare opens and regular queries share activity, reset and manual gates with the dashboard', async t => {
  put('A');
  const settings = require('../dist/settings');
  const setInterval = spareRefreshInterval => settings.saveSettings({ ...settings.readSettings(), spareRefreshInterval });
  const card = () => accounts.dashboard()[0].profiles.find(p => p.name === 'A');
  const open = () => accounts.refreshAccount(agent, 'A', true, 'on-open');
  await setInterval('15m');
  let queries = 0, used = 20, resetsAt;
  agent.queryLiveRpc = async () => {
    queries++;
    return { rates: { rateLimits: { primary: { usedPercent: used, windowDurationMins: 300, resetsAt } } } };
  };
  await open();
  used = 35;
  t.mock.timers.tick(120001);
  await open();
  assert.equal(queries, 1, 'Panel open must not override a 15m spare period down to 2 minutes');
  for (const [round, base] of [15, 15, 15, 30].entries()) {
    const wait = card().refreshAt - Date.now();
    if (wait > 0) t.mock.timers.tick(wait);
    assert.equal(card().hotRefreshAt, card().refreshAt);
    await open();
    assert.equal(queries, round + 2);
    const delta = card().refreshAt - Date.now();
    assert.ok(delta >= base * 60000 * 0.88 && delta <= Math.min(30, base * 1.15) * 60000);
    assert.equal(card().refreshAt, Date.now() + delta);
  }
  // Non-exhausted windows with an upcoming resetsAt must never cut short a user's long interval (e.g. 60m -> 5m+10s).
  await setInterval('60m');
  used = 25;
  resetsAt = Math.floor(Date.now() / 1000) + 300;
  t.mock.timers.tick(30000);
  await accounts.refreshAccount(agent, 'A', true, 'automatic');
  assert.ok(card().refreshAt - Date.now() >= 60 * 60000 * 0.88, 'Non-exhausted reset time must not override 60m interval');
  await setInterval('15m');
  queries = 5;
  used = 100;
  resetsAt = Math.floor(Date.now() / 1000) + 2700;
  t.mock.timers.tick(30000);
  await accounts.refreshAccount(agent, 'A', true, 'automatic');
  const due = card().refreshAt;
  assert.ok(due >= resetsAt * 1000 + 8000 && due <= resetsAt * 1000 + 25000);
  t.mock.timers.tick(due - Date.now() - 1);
  assert.equal(card().hotRefreshAt, Infinity);
  await accounts.refreshAccount(agent, 'A');
  await open();
  assert.equal(queries, 6);
  used = 0;
  t.mock.timers.tick(1);
  await accounts.refreshAccount(agent, 'A');
  assert.equal(queries, 7);
  assert.equal(card().meta.snapshot.quota.primaryWindow.usedPercent, 0);
  assert.equal(card().meta.snapshot.spareActivity.activeRounds, 1, 'A reset consumes one follow-up without inventing activity');
  t.mock.timers.tick(1800000);
  let queued;
  await store.withStoreLock(async () => {
    queued = accounts.refreshAccount(agent, 'A', true, 'automatic');
    await setInterval('manual');
  }, agent.identity(store.profileDir('codex', 'A')).id);
  await queued;
  assert.equal(card().hotRefreshAt, Infinity);
  await open();
  await accounts.refreshAccount(agent, 'A');
  assert.equal(queries, 7);
  await accounts.refreshAccount(agent, 'A', true);
  assert.equal(queries, 8);
});

test('failed queries retain quota history and back off; manual recovery clears failures', async t => {
  put('A');
  await accounts.refreshAccount(agent, 'A', true);
  const previous = store.readProfileMeta('codex', 'A').snapshot;
  t.mock.timers.tick(30000);
  let queries = 0;
  agent.queryLiveRpc = async () => { queries++; throw new Error('fixture network failure'); };
  const failed = await accounts.refreshAccount(agent, 'A', true);
  assert.equal(failed.state, 'error');
  assert.deepEqual(failed.quota, previous.quota); assert.equal(failed.fetchedAt, previous.fetchedAt);
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).refreshFailures, 1);
  assert.equal(queries, 1);
  t.mock.timers.tick(30000);
  await accounts.refreshAccount(agent, 'A');
  assert.equal(queries, 1);
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).refreshFailures, 2);
  assert.equal(queries, 2);
  const settings = require('../dist/settings');
  await settings.saveSettings({ ...settings.readSettings(), spareRefreshInterval: '30m' });
  const account = accounts.dashboard()[0].profiles.find(p => p.name === 'A');
  const checkedMs = Date.parse(account.meta.snapshot.checkedAt);
  assert.ok(account.refreshAt >= checkedMs + 1800000 && account.refreshAt <= checkedMs + 2070000);
  assert.equal(account.hotRefreshAt, account.refreshAt);
  t.mock.timers.tick(300000);
  assert.equal((await accounts.refreshAccount(agent, 'A', true, 'on-open')).refreshFailures, 2);
  t.mock.timers.tick(account.refreshAt - Date.now());
  assert.equal((await accounts.refreshAccount(agent, 'A')).refreshFailures, 3);
  t.mock.timers.tick(30000);
  agent.queryLiveRpc = async () => success();
  const recovered = await accounts.refreshAccount(agent, 'A', true);
  assert.equal(recovered.state, 'ok'); assert.equal(recovered.refreshFailures, undefined);

  // Non-429 transient errors permit manual retry after 2s, while 429 rate limits keep the full 30s manual guard.
  t.mock.timers.tick(30000);
  agent.queryLiveRpc = async () => { queries++; throw new Error('网络连接或官方服务响应异常，无需重新登录，请检查网络或代理后点击刷新重试'); };
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).state, 'error');
  const afterNetFail = queries;
  t.mock.timers.tick(2000);
  agent.queryLiveRpc = async () => { queries++; return success(); };
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).state, 'ok');
  assert.equal(queries, afterNetFail + 1);

  t.mock.timers.tick(30000);
  agent.queryLiveRpc = async () => { queries++; throw new Error('官方接口请求过于频繁（429），无需重新登录'); };
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).state, 'error');
  const afterRateLimit = queries;
  t.mock.timers.tick(2000);
  agent.queryLiveRpc = async () => { queries++; return success(); };
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).state, 'error');
  assert.equal(queries, afterRateLimit);
  t.mock.timers.tick(28000);
  assert.equal((await accounts.refreshAccount(agent, 'A', true)).state, 'ok');
  assert.equal(queries, afterRateLimit + 1);
});

test('renaming an account and restarting the backend preserve the cooldown', async () => {
  put('A');
  await accounts.refreshAccount(agent, 'A', true);
  await accounts.renameAccount(agent, 'A', 'renamed');
  const script = `
    require('node:os').homedir = () => process.argv[1];
    require('./tests/helpers/test-env.cjs').installMockKeychain();
    Date.now = () => 2000000000001;
    const { codexAgent } = require('./dist/agents/codex');
    Object.defineProperty(codexAgent, 'homeDir', { value: require('node:path').join(process.argv[1], 'live') });
    codexAgent.queryLiveRpc = async () => { throw new Error('unexpected repeat query'); };
    require('./dist/accounts').refreshAccount(codexAgent, 'renamed', true).then(status => {
      require('node:assert/strict').equal(status.state, 'ok');
    }).catch(() => { process.exitCode = 1; });
  `;
  execFileSync(process.execPath, ['-e', script, root], { cwd: path.join(__dirname, '..'), stdio: 'pipe' });
});

test('concurrent aliases and repeated requests share an isolated rotation without changing live auth or notes', async () => {
  put('A'); put('B');
  const liveFile = path.join(agent.homeDir, 'auth.json');
  atomicWrite(liveFile, JSON.stringify({ OPENAI_API_KEY: 'other-live-identity' }));
  const live = readCredentialFile(liveFile);
  store.writeProfileMeta('codex', 'B', { label: '备用', quotaNote: 'keep' });
  let queries = 0, started, release;
  const running = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  agent.queryLiveRpc = async directory => {
    queries++;
    assert.notEqual(directory, agent.homeDir); assert.notEqual(directory, store.profileDir('codex', 'A'));
    const file = path.join(directory, 'auth.json'), credentials = JSON.parse(readCredentialFile(file));
    assert.equal(credentials.tokens.refresh_token, 'first');
    started(); await gate;
    credentials.tokens.refresh_token = 'rotated'; atomicWrite(file, JSON.stringify(credentials));
    return success();
  };
  const pending = accounts.refreshAccount(agent, 'A', true);
  await running;
  const aliases = [accounts.refreshAccount(agent, 'B', true), accounts.refreshAccount(agent, 'A', true)];
  release();
  const [first, second] = await Promise.all([pending, ...aliases]);
  assert.equal(queries, 1);
  assert.equal(first.checkedAt, second.checkedAt);
  for (const name of ['A', 'B']) {
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', name), 'auth.json'))).tokens.refresh_token, 'rotated');
  }
  assert.deepEqual(readCredentialFile(liveFile), live);
  const meta = store.readProfileMeta('codex', 'B');
  assert.equal(meta.label, '备用'); assert.equal(meta.quotaNote, 'keep');
  assert.equal(meta.snapshot.checkedAt, first.checkedAt);
});

test('a switch backup and a newer same-email login refresh their own credentials and cooldowns', async t => {
  const native = require('../dist/antigravity-native');
  const cli = require('../dist/antigravity-cli');
  const { AntigravityAgent } = require('../dist/agents/antigravity');
  const agy = new AntigravityAgent(() => 'unified', true, () => ({ state: 'ready' }));
  const providers = accounts.ALL_AGENTS.splice(0, accounts.ALL_AGENTS.length, agy);
  t.after(() => accounts.ALL_AGENTS.splice(0, 1, ...providers));
  function token(email, login, minutes) {
    return Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email,
      token: { access_token: 'access-' + login, refresh_token: 'refresh-' + login, expiry: new Date(Date.now() + minutes * 60000).toISOString() } }));
  }
  const email = 'backup@example.test';
  const previous = token(email, 'first', 60), current = token(email, 'second', 90);
  let live = token('other@example.test', 'other', 60), busy = false;
  t.mock.method(native, 'readNativeToken', () => live);
  t.mock.method(native, 'writeNativeToken', bytes => { live = bytes; });
  t.mock.method(native, 'sharedAntigravitySessions', async () => []);
  t.mock.method(require('../dist/clients'), 'runningClients', async () => busy ? ['Antigravity'] : []);
  await accounts.saveAccount(agy, 'Other');
  live = previous;
  assert.equal(!!accounts.switchBackupNotice(agy, 'Other'), true);
  await accounts.useAccount(agy, 'Other', { saveUnmanaged: true });
  const backup = store.listProfiles('agy').find(name => /^backup-\d+$/.test(name));
  assert.ok(backup);
  live = current;
  await accounts.saveAccount(agy, 'Personal');
  assert.equal(accounts.activeProfile(agy), 'Personal');
  const saved = name => agy.readCredentials(store.profileDir('agy', name))[agy.authFiles[0]];
  const usage = { groups: [{ name: 'Gemini', buckets: [{ id: 'g', remaining_fraction: 0.8 }] }] };
  const reads = [], rotations = [];
  t.mock.method(cli, 'queryAccessTokenUsage', async (_email, access) => { reads.push(access); return usage; });
  const nextBackup = token(email, 'first-renewed', 240);
  t.mock.method(cli, 'queryIsolatedUsage', async bytes => {
    rotations.push(JSON.parse(bytes).token.refresh_token);
    return { data: usage, rotated: nextBackup };
  });
  busy = true;
  const first = await accounts.refreshAccount(agy, backup);
  assert.equal(first.state, 'ok');
  assert.equal(store.readProfileMeta('agy', backup).snapshot.checkedAt, first.checkedAt);
  await accounts.refreshAccount(agy, backup, true);
  await accounts.refreshAccount(agy, backup);
  assert.deepEqual(reads, ['access-first']);
  assert.deepEqual(rotations, []);

  const independent = JSON.parse(token(email, 'independent', 120));
  independent.expiry = independent.token.expiry;
  delete independent.token.expiry;
  live = Buffer.from(JSON.stringify(independent));
  assert.equal(require('../dist/credential-state').credentialState(agy).updatedAt, Date.parse(independent.expiry));
  await accounts.refreshAccount(agy, 'Personal');
  assert.deepEqual(reads, ['access-first', 'access-independent']);
  assert.deepEqual(saved('Personal'), current, 'A later expiry cannot join independent logins');
  const renewed = JSON.parse(token(email, 'second', 120));
  renewed.token.access_token = 'access-official-renewal';
  live = Buffer.from(JSON.stringify(renewed));
  await accounts.refreshAccount(agy, 'Personal');
  assert.equal(reads.at(-1), 'access-official-renewal');
  assert.deepEqual(saved('Personal'), live);
  assert.deepEqual(saved(backup), previous);
  const official = live;
  busy = false;
  t.mock.timers.tick(30000);
  await accounts.refreshAccount(agy, backup, true);
  assert.deepEqual(rotations, ['refresh-first']);
  assert.deepEqual(saved(backup), nextBackup);
  assert.deepEqual(saved('Personal'), official);
  assert.deepEqual(live, official);

  t.mock.timers.tick(30000);
  cli.queryIsolatedUsage = async bytes => {
    live = bytes; // The official client selects this backup while its query is still running.
    return { data: usage, rotated: token(email, 'late-result', 300) };
  };
  await assert.rejects(accounts.refreshAccount(agy, backup, true), /查询期间登录凭据已更新/);
  assert.deepEqual(live, nextBackup);
  assert.deepEqual(saved(backup), nextBackup);
  assert.deepEqual(saved('Personal'), official);

  // The renderer uses the active card's name for the current account's deadline.
  const panel = () => accounts.dashboard()[0];
  const stored = store.readProfileMeta('agy', 'Personal').snapshot;
  live = token(email, 'earlier-login', 15);
  assert.equal(panel().active, 'Personal');
  assert.ok(panel().refreshAt <= Date.now());
  await accounts.refreshAccount(agy, panel().active);
  assert.equal(reads.at(-1), 'access-earlier-login');
  const after = panel();
  assert.equal(after.status.state, 'ok');
  assert.ok(after.refreshAt > Date.now());
  await accounts.refreshAccount(agy, after.active, true);
  assert.equal(reads.filter(access => access === 'access-earlier-login').length, 1);
  assert.deepEqual(store.readProfileMeta('agy', 'Personal').snapshot, stored);
  assert.deepEqual(saved('Personal'), official);

  const undated = JSON.parse(token(email, 'undated-login', 60));
  delete undated.token.expiry;
  live = Buffer.from(JSON.stringify(undated));
  const deferred = await accounts.refreshAccount(agy, panel().active);
  assert.equal(deferred.state, 'unverified');
  assert.doesNotMatch(deferred.extra, /客户端正在运行/);
  assert.match(deferred.extra, /凭据版本不同/);
  assert.ok(panel().refreshAt > Date.now());
  assert.deepEqual(saved('Personal'), official);

  busy = true;
  t.mock.method(native, 'readSharedQuotaLogin', bytes => bytes.equals(live) ? live : undefined);
  const shared = t.mock.method(cli, 'querySharedUsage', async () => { live = token(email, 'independent-running', 60); return usage; });
  t.mock.timers.tick(30000);
  assert.equal((await accounts.refreshAccount(agy, panel().active, true)).state, 'ok');
  assert.equal(reads.at(-1), 'access-undated-login');
  assert.equal(shared.mock.callCount(), 0, 'An undated bearer from the confirmed live source can be tried directly');
  live = token(email, 'independent-running', -1);
  const fresh = await accounts.refreshAccount(agy, panel().active, true);
  assert.equal(fresh.state, 'ok');
  assert.equal(reads.at(-1), 'access-undated-login', 'the verified shared CLI result does not repeat /usage');
  assert.equal(shared.mock.callCount(), 1);
  assert.equal((await accounts.refreshAccount(agy, panel().active, true)).checkedAt, fresh.checkedAt);
  assert.deepEqual(saved('Personal'), official);
  assert.deepEqual(store.readProfileMeta('agy', 'Personal').snapshot, stored);
  assert.deepEqual(rotations, ['refresh-first']);
  const incomplete = JSON.parse(token(email, 'second', 180));
  delete incomplete.token.access_token;
  const withoutAccess = Buffer.from(JSON.stringify(incomplete));
  live = withoutAccess;
  const beforeRead = reads.length;
  assert.equal((await accounts.refreshAccount(agy, 'Personal', true)).state, 'ok');
  assert.deepEqual(reads.slice(beforeRead), ['access-official-renewal']);
  assert.deepEqual(saved('Personal'), official, 'Keep the usable bearer even though the live copy has a later expiry');
  assert.deepEqual(live, withoutAccess);

  busy = false;
  t.mock.timers.tick(30000);
  live = token(email, 'second', -5);
  let renewals = 0;
  cli.queryIsolatedUsage = async bytes => { renewals++; return { data: usage, rotated: bytes }; };
  assert.equal((await accounts.refreshAccount(agy, 'Personal', true)).state, 'ok');
  assert.equal(renewals, 1, 'A different bearer date on the same login must not permanently block renewal');

  const outgoing = Buffer.from(JSON.stringify(independent));
  live = outgoing;
  await assert.rejects(accounts.useAccount(agy, 'Other'), /明确选择/);
  await accounts.useAccount(agy, 'Other', { saveUnmanaged: true });
  assert.deepEqual(saved('Personal'), official);
  assert.ok(store.listProfiles('agy').some(name => saved(name).equals(outgoing)), 'The independent outgoing login has its own backup');

  busy = true;
  live = token('desktop@example.test', 'desktop', 60);
  const spare = JSON.parse(nextBackup);
  delete spare.token.access_token;
  atomicWrite(path.join(store.profileDir('agy', backup), agy.authFiles[0]), Buffer.from(JSON.stringify(spare)));
  t.mock.method(agy, 'auxiliaryCredentials', () => [{ identity: agy.identityFromBytes(nextBackup), files: { [agy.authFiles[0]]: nextBackup } }]);
  assert.equal((await accounts.refreshAccount(agy, backup, true)).state, 'ok');
  assert.equal(reads.at(-1), 'access-first-renewed');
  assert.equal(renewals, 1);
  assert.equal(shared.mock.callCount(), 1, 'The spare never runs a query against the official login');
});

test('detail refresh queries read-only ACP tier and persists live plan across token rotation and restart', async t => {
  const native = require('../dist/antigravity-native');
  const cli = require('../dist/antigravity-cli');
  const { AntigravityAgent } = require('../dist/agents/antigravity');
  const agy = new AntigravityAgent(() => 'unified', true, () => ({ state: 'ready' }));
  const providers = accounts.ALL_AGENTS.splice(0, accounts.ALL_AGENTS.length, agy);
  t.after(() => accounts.ALL_AGENTS.splice(0, 1, ...providers));
  const makeToken = (grant, access, minutes = 60) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'me@example.test',
    token: { access_token: access, refresh_token: grant, expiry: new Date(Date.now() + minutes * 60000).toISOString() },
  }));

  // Saved profile holds an older grant and a stale Starter snapshot.
  let live = makeToken('old-grant', 'old-access');
  t.mock.method(native, 'readNativeToken', () => live);
  t.mock.method(native, 'writeNativeToken', bytes => { live = bytes; });
  t.mock.method(native, 'sharedAntigravitySessions', async () => []);
  t.mock.method(require('../dist/clients'), 'runningClients', async () => ['Antigravity']);
  await accounts.saveAccount(agy, '我');
  store.writeProfileMeta('agy', '我', {
    ...store.readProfileMeta('agy', '我'),
    snapshot: {
      available: true, account: 'me@example.test', state: 'ok', plan: 'Antigravity Starter Quota',
      checkedAt: new Date(Date.now() - 86400000).toISOString(), fetchedAt: new Date(Date.now() - 86400000).toISOString(),
      quota: { buckets: [{ id: 'Gemini Models', label: 'Gemini', windows: [{ usedPercent: 0, windowMins: 10080 }] }] },
    },
  });

  // User re-logs in on the running desktop client after upgrading to Ultra 20x.
  live = makeToken('new-grant', 'new-access-1');
  const paidUsage = {
    groups: [
      { name: 'Gemini Models', buckets: [{ id: 'g5', name: '5h', window: '5h', remaining_fraction: 0.75 }, { id: 'gw', name: '7d', window: 'weekly', remaining_fraction: 0.84 }] },
      { name: 'Claude and GPT models', buckets: [{ id: 'c5', name: '5h', window: '5h', remaining_fraction: 1 }, { id: 'cw', name: '7d', window: 'weekly', remaining_fraction: 1 }] },
    ],
  };
  let usageCalls = 0, planCalls = 0, remoteTier = 'Google AI Ultra 20×';
  t.mock.method(cli, 'queryAccessTokenUsage', async () => { usageCalls++; return paidUsage; });
  t.mock.method(cli, 'queryAccessTokenPlan', async () => { planCalls++; return remoteTier; });

  // Normal refreshAll / automatic refresh only runs /usage (0 ACP calls).
  const routine = await accounts.refreshAccount(agy, '我', true);
  assert.equal(usageCalls, 1);
  assert.equal(planCalls, 0);
  assert.equal(routine.plan, 'Antigravity Starter Quota');

  // Right-click detail refresh penetrates the 30s /usage cooldown once to fetch the authoritative ACP tier.
  t.mock.timers.tick(5000);
  const detailed = await accounts.refreshAccount(agy, '我', true, 'detail');
  assert.equal(usageCalls, 2);
  assert.equal(planCalls, 1);
  assert.equal(detailed.plan, 'Google AI Ultra 20×');

  // Repeating detail refresh within 30s hits the planCheckedAt cooldown (no ACP spam).
  t.mock.timers.tick(5000);
  const repeated = await accounts.refreshAccount(agy, '我', true, 'detail');
  assert.equal(usageCalls, 2);
  assert.equal(planCalls, 1);
  assert.equal(repeated.checkedAt, detailed.checkedAt);

  // Tier change between paid tiers (Ultra 20x -> Ultra 5x) after 30s is picked up on detail refresh.
  t.mock.timers.tick(26000);
  remoteTier = 'Google AI Ultra 5×';
  const changedTier = await accounts.refreshAccount(agy, '我', true, 'detail');
  assert.equal(planCalls, 2);
  assert.equal(changedTier.plan, 'Google AI Ultra 5×');

  // Client rotates access_token 1h later: routine /usage refresh and fresh backend process both keep Ultra 5x, never reverting to old Starter.
  t.mock.timers.tick(3600000);
  live = makeToken('new-grant', 'new-access-2');
  assert.equal(accounts.dashboard()[0].status.plan, 'Google AI Ultra 5×');
  const afterRotation = await accounts.refreshAccount(agy, '我', true);
  assert.equal(planCalls, 2);
  assert.equal(afterRotation.plan, 'Google AI Ultra 5×');

  const script = `
    require('node:os').homedir = () => process.argv[1];
    require('./tests/helpers/test-env.cjs').installMockKeychain();
    const native = require('./dist/antigravity-native');
    native.readNativeToken = () => Buffer.from(process.argv[2]);
    const { AntigravityAgent } = require('./dist/agents/antigravity');
    const accounts = require('./dist/accounts');
    const agy = new AntigravityAgent(() => 'unified', true, () => ({ state: 'ready' }));
    accounts.ALL_AGENTS.splice(0, accounts.ALL_AGENTS.length, agy);
    require('node:assert/strict').equal(accounts.dashboard()[0].status.plan, 'Google AI Ultra 5×');
  `;
  execFileSync(process.execPath, ['-e', script, root, live.toString()], { cwd: path.join(__dirname, '..'), stdio: 'pipe' });
});

test('restricted 403/402 accounts circuit-break automatic and on-open refresh uniformly on Codex and Antigravity until manual recovery', async t => {
  const { AntigravityAccessRestricted } = require('../dist/antigravity-cli');
  const { AntigravityAgent } = require('../dist/agents/antigravity');
  put('RestrictedCodex');
  let codexCalls = 0;
  agent.queryLiveRpc = async () => {
    codexCalls++;
    throw new CodexQueryError('账号暂无可用订阅或工作区受限，已暂停自动刷新；请在网页端确认恢复后在详情中单独刷新或重新登录');
  };
  const codexRestricted = await accounts.refreshAccount(agent, 'RestrictedCodex', true);
  assert.equal(codexRestricted.state, 'error');
  assert.equal(codexRestricted.accessRestricted, true);
  const codexCard = () => accounts.dashboard()[0].profiles.find(p => p.name === 'RestrictedCodex');
  assert.equal(codexCard().refreshAt, Infinity);
  assert.equal(codexCard().hotRefreshAt, Infinity);
  t.mock.timers.tick(2000);
  // Restricted accounts keep the full 30s manual guard instead of 2s transient retry.
  await accounts.refreshAccount(agent, 'RestrictedCodex', true, 'detail');
  assert.equal(codexCalls, 1);
  // Same-version manual refresh hitting a transient network error must retain accessRestricted, switch warning, and auto-refresh pause.
  t.mock.timers.tick(29000);
  agent.queryLiveRpc = async () => { codexCalls++; throw new Error('网络连接或官方服务响应异常，无需重新登录'); };
  const codexOffline = await accounts.refreshAccount(agent, 'RestrictedCodex', true, 'detail');
  assert.equal(codexCalls, 2);
  assert.equal(codexOffline.accessRestricted, true);
  assert.equal(accounts.targetAccessRestriction(agent, 'RestrictedCodex'), '订阅受限');
  assert.equal(codexCard().refreshAt, Infinity);
  t.mock.timers.tick(3600_000);
  await accounts.refreshAccount(agent, 'RestrictedCodex', false, 'automatic');
  await accounts.refreshAccount(agent, 'RestrictedCodex', false, 'on-open');
  assert.equal(codexCalls, 2, 'Transient offline failure on same credential must not re-enable automatic polling');
  agent.queryLiveRpc = async () => { codexCalls++; return success(); };
  const codexRecovered = await accounts.refreshAccount(agent, 'RestrictedCodex', true, 'detail');
  assert.equal(codexRecovered.state, 'ok');
  assert.equal(codexRecovered.accessRestricted, undefined);
  assert.equal(accounts.targetAccessRestriction(agent, 'RestrictedCodex'), undefined);
  assert.ok(Number.isFinite(codexCard().refreshAt));

  // Cross-version transitions (both direct disk version change and replaceAccountCredentialsLocked) must immediately clear old accessRestricted without relying on a follow-up query.
  t.mock.timers.tick(31000);
  agent.queryLiveRpc = async () => { codexCalls++; throw new CodexQueryError('账号暂无可用订阅或工作区受限，请在网页端确认订阅状态或重新登录'); };
  assert.equal((await accounts.refreshAccount(agent, 'RestrictedCodex', true, 'detail')).accessRestricted, true);
  const codexFile = path.join(store.profileDir('codex', 'RestrictedCodex'), 'auth.json');
  const nextBytes = variant => {
    const parsed = JSON.parse(readCredentialFile(codexFile));
    parsed.tokens.refresh_token = 'rt-' + variant;
    parsed.last_refresh = new Date(Date.now() + 1000).toISOString();
    return Buffer.from(JSON.stringify(parsed));
  };
  const origBytes = Buffer.from(readCredentialFile(codexFile));
  atomicWrite(codexFile, nextBytes('disk-v2'));
  assert.equal(codexCard().meta.snapshot.state, 'unverified');
  assert.equal(codexCard().meta.snapshot.accessRestricted, undefined);
  assert.ok(Number.isFinite(codexCard().refreshAt));
  assert.equal(accounts.targetAccessRestriction(agent, 'RestrictedCodex'), undefined);
  atomicWrite(codexFile, origBytes);
  assert.equal(accounts.targetAccessRestriction(agent, 'RestrictedCodex'), '订阅受限');
  await store.withStoreLock(async () => {
    const target = accounts.credentialUpdateTarget(agent, 'RestrictedCodex', { allowHealthy: true });
    await accounts.replaceAccountCredentialsLocked(target, { 'auth.json': nextBytes('replaced-v3') });
  }, agent.identity(store.profileDir('codex', 'RestrictedCodex')).id);
  assert.equal(store.readProfileMeta('codex', 'RestrictedCodex').snapshot.accessRestricted, undefined);
  assert.equal(codexCard().meta.snapshot.state, 'unverified');
  assert.equal(codexCard().meta.snapshot.accessRestricted, undefined);
  assert.ok(Number.isFinite(codexCard().refreshAt));
  assert.equal(accounts.targetAccessRestriction(agent, 'RestrictedCodex'), undefined);

  const agy = new AntigravityAgent(() => 'unified', true, () => ({ state: 'ready' }));
  t.mock.method(require('../dist/clients'), 'runningClients', async () => []);
  t.mock.method(require('../dist/antigravity-native'), 'sharedAntigravitySessions', async () => []);
  t.mock.method(require('../dist/antigravity-native'), 'readNativeToken', () => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'live-agy@example.test', token: { access_token: 'live-at', refresh_token: 'live-rt' },
  })));
  const prevAgents = [...accounts.ALL_AGENTS];
  accounts.ALL_AGENTS.splice(0, accounts.ALL_AGENTS.length, agy);
  t.after(() => accounts.ALL_AGENTS.splice(0, accounts.ALL_AGENTS.length, ...prevAgents));
  atomicWrite(path.join(store.profileDir('agy', 'SuspendedAgy'), agy.authFiles[0]), JSON.stringify({
    auth_method: 'consumer', id_token_email: 'suspended@example.test',
    token: { access_token: 'at-1', refresh_token: 'rt-1', expiry: new Date(Date.now() + 3600_000).toISOString() },
  }));
  let agyMode = 'restricted', agyCalls = 0;
  t.mock.method(agy, 'queryCredential', async () => {
    agyCalls++;
    if (agyMode === 'restricted') return { status: { available: true, account: 'suspended@example.test', state: 'error', accessRestricted: true, extra: new AntigravityAccessRestricted().message } };
    if (agyMode === 'offline') return { status: { available: true, account: 'suspended@example.test', state: 'error', extra: '无法连接 Antigravity 额度服务，请检查网络后重试' } };
    return { status: { available: true, account: 'suspended@example.test', state: 'ok', plan: 'Google AI Pro', fetchedAt: new Date().toISOString(), quota: { buckets: [] } } };
  });
  const agyRestricted = await accounts.refreshAccount(agy, 'SuspendedAgy', true);
  assert.equal(agyRestricted.accessRestricted, true);
  const agyCard = () => accounts.dashboard()[0].profiles.find(p => p.name === 'SuspendedAgy');
  assert.equal(agyCard().refreshAt, Infinity);
  assert.equal(agyCard().hotRefreshAt, Infinity);
  t.mock.timers.tick(31000);
  agyMode = 'offline';
  const agyOffline = await accounts.refreshAccount(agy, 'SuspendedAgy', true, 'detail');
  assert.equal(agyOffline.accessRestricted, true);
  assert.equal(accounts.targetAccessRestriction(agy, 'SuspendedAgy'), '访问受限');
  t.mock.timers.tick(3600_000);
  await accounts.refreshAccount(agy, 'SuspendedAgy', false, 'automatic');
  assert.equal(agyCalls, 2);
  agyMode = 'ok';
  const agyRecovered = await accounts.refreshAccount(agy, 'SuspendedAgy', true, 'detail');
  assert.equal(agyRecovered.state, 'ok');
  assert.equal(agyRecovered.accessRestricted, undefined);
  assert.ok(Number.isFinite(agyCard().refreshAt));
});
