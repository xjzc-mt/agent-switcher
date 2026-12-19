const { mockIdleClients, createTestHome, readCredentialFile, jwt } = require('./helpers/test-env.cjs');
const {test,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root = createTestHome('ags-credential-update-');
const clients = mockIdleClients();
const store=require('../dist/store');
const backup=require('../dist/backup');
const accounts=require('../dist/accounts');
const {codexAgent:agent}=require('../dist/agents/codex');
const utils=require('../dist/utils');
Object.defineProperty(agent,'homeDir',{value:path.join(root,'live')});

const auth=(workspace,token='old',member='person',email='same@example.test')=>Buffer.from(JSON.stringify({
  auth_mode:'chatgpt',
  tokens:{
    account_id:workspace,
    access_token:'access-'+token,
    refresh_token:token,
    id_token:jwt({sub:member,email,'https://api.openai.com/auth':{chatgpt_account_id:workspace,user_id:member}}),
  },
}));
const file=name=>path.join(store.profileDir('codex',name),'auth.json');
function expired(name,id,token='old'){
  utils.atomicWrite(file(name),auth(id,token));
  store.writeProfileMeta('codex',name,{label:name,email:'same@example.test',savedAt:'2026-01-01',quotaNote:'keep',snapshot:{state:'expired',authExpired:true,available:true,plan:'plus',checkedAt:'2026-01-02',fetchedAt:'2026-01-01',extra:'凭据失效',refreshFailures:3,quota:{primaryWindow:{usedPercent:40}}}});
}
const preview=(name,id,token='new',member)=>backup.previewCredentialUpdate(auth(id,token,member),'codex',name);
const install=p=>backup.installCredentialUpdate(p.parsed,p.target);

function mockNormalRpc(workspace, member='person', rotatedToken, email='same@example.test') {
  return async dir => {
    if (rotatedToken) utils.atomicWrite(path.join(dir, 'auth.json'), auth(workspace, rotatedToken, member, email));
    return { account: { email, planType: 'plus' }, rates: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } } };
  };
}

beforeEach(()=>{
  for(const dir of [store.STORE_DIR,agent.homeDir])fs.rmSync(dir,{recursive:true,force:true});
  agent.queryLiveRpc=mockNormalRpc('A');
});

test('local replacement validation rejects conflicting JWT claims, wrong email, consumed tokens, and mismatched identity shapes',async()=>{
  // 1. Conflicting id_token vs access_token claims inside the candidate JSON are rejected at preview and install.
  expired('conflict-card','WS1');
  const orig=readCredentialFile(file('conflict-card'));
  const conflicting=JSON.parse(auth('WS1','new-rt'));
  conflicting.tokens.access_token=jwt({sub:'other-member',email:'other@example.test','https://api.openai.com/auth':{chatgpt_account_id:'WS-OTHER'}});
  await assert.rejects(backup.previewCredentialUpdate(Buffer.from(JSON.stringify(conflicting)),'codex','conflict-card'),/冲突/);
  assert.deepEqual(readCredentialFile(file('conflict-card')),orig);

  // 2. Wrong email compared to registered card metadata is rejected on install.
  expired('email-card','WS2');
  const wrongEmail=auth('WS2','new-rt','person','other@example.test');
  const pEmail=await backup.previewCredentialUpdate(wrongEmail,'codex','email-card');
  await assert.rejects(install(pEmail),/邮箱不符/);
  assert.deepEqual(readCredentialFile(file('email-card')),auth('WS2','old'));

  // 3. Re-submitting an explicitly consumed refresh token is rejected.
  expired('consumed-card','WS3','spent-rt');
  const meta=store.readProfileMeta('codex','consumed-card');
  meta.snapshot.refreshConsumed=true;
  meta.snapshot.consumedRefreshFingerprint=utils.fingerprint('spent-rt');
  store.writeProfileMeta('codex','consumed-card',meta);
  const pSpent=await preview('consumed-card','WS3','spent-rt');
  await assert.rejects(install(pSpent),/已被消耗/);

  // 4. sameRefreshedIdentity rejects when one side only has email and the other only has sub.
  assert.equal(agent.sameRefreshedIdentity(
    {tokens:{access_token:'a1',refresh_token:'r1',email:'only@example.test'}},
    {tokens:{access_token:'a2',refresh_token:'r2',id_token:jwt({sub:'sub-without-email'})}},
  ),false);
});

test('wrong workspace, different member, malformed credentials and healthy targets cannot be replaced',async()=>{
  expired('target','B');const before=readCredentialFile(file('target'));
  await assert.rejects(preview('target','another-workspace'),/不属于/);
  await assert.rejects(preview('target','B','new','different-member'),/不属于/);
  await assert.rejects(backup.previewCredentialUpdate(Buffer.from('{}'),'codex','target'),/凭据/);
  store.writeProfileMeta('codex','target',{snapshot:{state:'ok',available:true}});
  await assert.rejects(preview('target','B'),/未标记/);
  assert.deepEqual(readCredentialFile(file('target')),before);
});

test('an unresolved authentication error permits replacement only while the error is current',async()=>{
  for(const reason of ['account-unavailable','authentication-rejected']) {
    expired('target','B');
    store.writeProfileMeta('codex','target',{snapshot:{state:'error',available:true,authFailure:reason}});
    assert.equal((await preview('target','B')).target.profile,'target');
  }
  for(const snapshot of [{state:'error',available:true,extra:'网络连接失败'},{state:'ok',available:true,authFailure:'account-unavailable'}]) {
    store.writeProfileMeta('codex','target',{snapshot});
    await assert.rejects(preview('target','B'),/未标记/);
  }
});

test('a plan-only server response survives rejection and failed replacement for the same saved login',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const name='plan-only', workspace='original-workspace';
  const card=()=>accounts.dashboard()[0].profiles.find(p=>p.name===name).meta.snapshot;
  const login=JSON.parse(auth(workspace));
  login.tokens.access_token=login.tokens.id_token;
  utils.atomicWrite(file(name),JSON.stringify(login));
  agent.queryLiveRpc=async()=>({account:{email:'same@example.test',planType:'pro'}});
  const initial=await accounts.refreshAccount(agent,name,true);
  assert.equal(initial.plan,'pro');assert.equal(initial.quota,undefined);
  t.mock.timers.tick(30000);
  const {CodexQueryError}=require('../dist/agents/codex');
  agent.queryLiveRpc=async()=>{throw new CodexQueryError('fixture rejection','authentication-rejected');};
  assert.equal((await accounts.refreshAccount(agent,name,true)).authFailure,'authentication-rejected');
  assert.equal(card().plan,'pro');
  await install(await preview(name,workspace));
  t.mock.method(agent,'queryCredential',async()=>({status:{state:'error',available:true,plan:'enterprise'}}));
  assert.equal((await accounts.refreshAccount(agent,name,true)).state,'error');
  assert.equal(card().plan,'pro');assert.equal(card().quota,undefined);
  utils.atomicWrite(file(name),auth('other-workspace'));
  assert.equal(card().plan,undefined,'A different workspace under the same email cannot inherit the previous plan');
});

test('commit rechecks deleted, replaced and recovered targets after preview',async()=>{
  expired('target','C');const p=await preview('target','C');
  fs.rmSync(store.profileDir('codex','target'),{recursive:true});
  await assert.rejects(install(p),/不存在/);
  expired('target','D');await assert.rejects(install(p),/已变化/);
  expired('target','C');store.writeProfileMeta('codex','target',{snapshot:{state:'ok',available:true}});
  await assert.rejects(install(p),/未标记/);
  assert.deepEqual(readCredentialFile(file('target')),auth('C'));
});

test('updating a standby account never switches the live account or touches project files',async()=>{
  expired('standby','E');utils.atomicWrite(path.join(agent.homeDir,'auth.json'),auth('LIVE'));
  const config=Buffer.from('model="keep"'),projects=Buffer.from('{"projects":["keep"]}');
  utils.atomicWrite(path.join(agent.homeDir,'config.toml'),config);
  utils.atomicWrite(path.join(agent.homeDir,'.codex-global-state.json'),projects);
  store.setActiveProfile('codex','current');
  await install(await preview('standby','E'));
  agent.queryLiveRpc=mockNormalRpc('E','person','verified-E');
  await accounts.refreshAccount(agent,'standby',true);
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('LIVE'));
  assert.equal(store.getActiveProfile('codex'),'current');
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'config.toml')),config);
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'.codex-global-state.json')),projects);
});

test('updating the current expired account writes pool and idle live auth directly, cleaning up legacy .pending',async()=>{
  expired('current','F');utils.atomicWrite(path.join(agent.homeDir,'auth.json'),auth('F'));
  const legacyPending = file('current') + '.pending';
  utils.atomicWrite(legacyPending, auth('F', 'stale-pending'));
  store.setActiveProfile('codex','current');
  agent.queryLiveRpc=async()=>{throw new Error('凭据失效');};
  await accounts.refreshAccount(agent,'current',true);
  await install(await preview('current','F'));
  assert.deepEqual(readCredentialFile(file('current')),auth('F','new'));
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('F','new'));
  assert.equal(fs.existsSync(legacyPending),false);
  agent.queryLiveRpc=mockNormalRpc('F','person','verified-F');
  assert.equal((await accounts.refreshAccount(agent,'current',true)).state,'ok');
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('F','verified-F'));
  assert.deepEqual(readCredentialFile(file('current')),auth('F','verified-F'));
  assert.equal(accounts.dashboard()[0].status.state,'ok');
  assert.equal(store.getActiveProfile('codex'),'current');
});

test('a failed live write during trusted replacement rolls profile credentials and metadata back together',async()=>{
  expired('current','G');utils.atomicWrite(path.join(agent.homeDir,'auth.json'),auth('G'));
  const meta=readCredentialFile(path.join(store.profileDir('codex','current'),'_meta.json'));
  const target=accounts.credentialUpdateTarget(agent,'current');
  const isolated=path.join(root,'trusted-login');
  utils.atomicWrite(path.join(isolated,'auth.json'),auth('G','new'));
  const original=utils.replaceFiles;
  utils.replaceFiles=(dir,files)=>{if(dir===agent.homeDir)throw new Error('simulated write failure');return original(dir,files);};
  try{await assert.rejects(accounts.updateAccountCredentials(target,isolated,undefined,{trusted:true}),/write failure/);}finally{utils.replaceFiles=original;}
  assert.deepEqual(readCredentialFile(file('current')),auth('G'));
  assert.deepEqual(readCredentialFile(path.join(store.profileDir('codex','current'),'_meta.json')),meta);
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('G'));
});

test('credential update rejects duplicate JSON keys and strips extra root fields', async () => {
  expired('strict-target', 'S');
  const valid = JSON.parse(auth('S', 'clean-token'));
  const duplicateKey = `{"tokens":${JSON.stringify(valid.tokens)},"tokens":${JSON.stringify(valid.tokens)}}`;
  await assert.rejects(backup.previewCredentialUpdate(Buffer.from(duplicateKey), 'codex', 'strict-target'), /重复字段/);
  const fencedExtra = '```jsonc\n// update\n' + JSON.stringify({ ...valid, extraField: 'strip-me' }) + '\n```';
  const p = await backup.previewCredentialUpdate(Buffer.from(fencedExtra), 'codex', 'strict-target');
  await install(p);
  const saved = JSON.parse(readCredentialFile(file('strict-target')));
  assert.equal(saved.extraField, undefined);
  assert.equal(saved.tokens.refresh_token, 'clean-token');
  assert.equal(fs.existsSync(file('strict-target') + '.pending'), false);
});

test('running live client defers live sync on active replacement while updating pool, and official re-login cleans legacy .pending', async () => {
  const { createLoginManager } = require('../dist/isolated-login');
  const sessions = require('../dist/credential-import');
  const timed = (workspace, token, lastRefresh) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: lastRefresh,
    tokens: {
      account_id: workspace, access_token: 'access-' + token, refresh_token: token,
      id_token: jwt({ sub: 'person', email: 'same@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: workspace, user_id: 'person' } }),
    },
  }));
  const liveOld = timed('WS-BUSY', 'rt-old', '2026-11-01T00:00:00Z');
  const liveNew = timed('WS-BUSY', 'rt-new', '2026-11-05T00:00:00Z');
  utils.atomicWrite(file('active-live'), liveOld);
  utils.atomicWrite(path.join(agent.homeDir, 'auth.json'), liveOld);
  store.setActiveProfile('codex', 'active-live');
  store.writeProfileMeta('codex', 'active-live', {
    label: 'active-live', email: 'same@example.test',
    snapshot: { state: 'expired', authExpired: true, available: true },
  });
  expired('spare-card', 'WS-SPARE', 'rt-spare-old');
  await assert.rejects(
    backup.previewCredentialUpdate(Buffer.from(JSON.stringify({ OPENAI_API_KEY: 'sk-proj-syntheticApiKey1234567890' })), 'codex', 'spare-card'),
    /不能用于更新登录凭据.*Codex → \+ 添加 → API/,
  );

  const prevClients = clients.runningClients;
  try {
    clients.runningClients = async () => ['Codex'];
    // Active card update while Codex is running: updates pool, warns to switch, never touches live auth.json.
    const upd = await backup.previewCredentialUpdate(liveNew, 'codex', 'active-live');
    const res = await backup.installCredentialUpdate(upd.parsed, upd.target);
    assert.match(res.warning || '', /新凭据已保存.*切换到此账号/);
    assert.deepEqual(readCredentialFile(file('active-live')), liveNew);
    assert.deepEqual(readCredentialFile(path.join(agent.homeDir, 'auth.json')), liveOld);
    assert.equal(accounts.dashboard()[0].active, undefined);

    // Older backup is rejected after the newer replacement was written directly.
    const olderBatch = await sessions.parseCredentialBatch(timed('WS-BUSY', 'rt-older', '2026-10-01T00:00:00Z'), 'codex', 'older.json');
    assert.equal(olderBatch.items[0].state, 'duplicate');
    assert.equal(olderBatch.items[0].duplicate.reason, 'older');

    // Spare card update while client is running succeeds with no warning.
    const spareRes = await install(await preview('spare-card', 'WS-SPARE', 'rt-spare-new'));
    assert.equal(spareRes.warning, undefined);
    assert.equal(JSON.parse(readCredentialFile(file('spare-card'))).tokens.refresh_token, 'rt-spare-new');
  } finally { clients.runningClients = prevClients; }

  // Official isolated re-login cleans up any leftover legacy .pending and syncs idle live client.
  utils.atomicWrite(path.join(agent.homeDir, 'auth.json'), liveNew);
  store.setActiveProfile('codex', 'active-live');
  store.writeProfileMeta('codex', 'active-live', { label: 'active-live', email: 'same@example.test', snapshot: { state: 'expired', authExpired: true, available: true } });
  const legacyPending = file('active-live') + '.pending';
  utils.atomicWrite(legacyPending, liveOld);
  let fakePhase = 'waiting', capturedLoginDir = '';
  const loginMgr = createLoginManager(agent, (directory, target) => {
    capturedLoginDir = directory;
    return {
      attempt: 2, directory, target,
      link: Promise.resolve('https://auth.openai.com/authorize?test=2'),
      get phase() { return fakePhase; },
      async stop() {},
    };
  });
  await loginMgr.useLink(() => {}, undefined, 'active-live');
  utils.atomicWrite(path.join(capturedLoginDir, 'auth.json'), auth('WS-BUSY', 'official-relogin-rt'));
  fakePhase = 'complete';
  const updRes = await loginMgr.update('active-live', 2);
  assert.equal(updRes.ok, true);
  assert.equal(fs.existsSync(legacyPending), false);
  assert.deepEqual(readCredentialFile(file('active-live')), auth('WS-BUSY', 'official-relogin-rt'));
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir, 'auth.json')), auth('WS-BUSY', 'official-relogin-rt'));
});

test('independent login replacement on a spare card leaves sibling active card and live client untouched, while same-login renewal still syncs', async () => {
  const sessions = require('../dist/credential-import');
  const yazl = require('yazl');
  const { buffer } = require('node:stream/consumers');
  const owned = (token, lastRefresh, owner) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: lastRefresh,
    tokens: {
      account_id: 'WS-SIB', access_token: 'access-' + token, refresh_token: token, login_owner_id: owner,
      id_token: jwt({ sub: 'person', email: 'same@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'WS-SIB', user_id: 'person' } }),
    },
  }));
  const oldLogin = owned('rt-old', '2026-11-01T00:00:00Z', 'owner-old');
  const newSpareLogin = owned('rt-B-new', '2026-11-10T00:00:00Z', 'owner-B');
  const newActiveLogin = owned('rt-A-new', '2026-11-12T00:00:00Z', 'owner-A2');
  const sameOwnerRotated = owned('rt-old-rot', '2026-11-15T00:00:00Z', 'owner-old');
  const liveFile = path.join(agent.homeDir, 'auth.json');

  const seedPair = (expiredCards = []) => {
    for (const dir of [store.STORE_DIR, agent.homeDir]) fs.rmSync(dir, { recursive: true, force: true });
    for (const name of ['A', 'B']) {
      utils.atomicWrite(file(name), oldLogin);
      const isExp = expiredCards.includes(name);
      store.writeProfileMeta('codex', name, {
        label: name, email: 'same@example.test',
        snapshot: isExp ? { state: 'expired', authExpired: true, available: true } : { state: 'ok', available: true },
      });
    }
    utils.atomicWrite(liveFile, oldLogin);
    store.setActiveProfile('codex', 'A');
  };
  const mockVerifyOwner = (verifiedToken, verifiedOwner) => {
    agent.queryLiveRpc = async dir => {
      utils.atomicWrite(path.join(dir, 'auth.json'), owned(verifiedToken, '2026-11-20T00:00:00Z', verifiedOwner));
      return { account: { email: 'same@example.test', planType: 'plus' }, rates: { rateLimits: { primary: { usedPercent: 5 } } } };
    };
  };

  // 1a. Single-card update on expired spare B with an independent login must not rewrite active A or live auth.json.
  seedPair(['B']);
  mockVerifyOwner('rt-B-verified', 'owner-B');
  const direct = await backup.previewCredentialUpdate(newSpareLogin, 'codex', 'B');
  await backup.installCredentialUpdate(direct.parsed, direct.target);
  const resDirect = await accounts.refreshAccount(agent, 'B', true);
  assert.equal(resDirect.state, 'ok');
  assert.equal(JSON.parse(readCredentialFile(file('B'))).tokens.refresh_token, 'rt-B-verified');
  assert.deepEqual(readCredentialFile(file('A')), oldLogin);
  assert.deepEqual(readCredentialFile(liveFile), oldLogin);
  assert.equal(store.getActiveProfile('codex'), 'A');

  // 1b. Batch JSON import updating healthy spare B (matched by exact name) with an independent login keeps A and live auth.json intact.
  seedPair();
  mockVerifyOwner('rt-B-verified', 'owner-B');
  const jsonDoc = Buffer.from(JSON.stringify({ name: 'B', ...JSON.parse(newSpareLogin.toString()) }));
  const batch = await sessions.parseCredentialBatch(jsonDoc, 'codex', 'spare.json');
  assert.equal(batch.items[0].state, 'update');
  assert.equal(batch.items[0].profile, 'B');
  await sessions.installCredentialBatch(batch, [batch.items[0].key], { [batch.items[0].key]: 'B' });
  const resBatch = await accounts.refreshAccount(agent, 'B', true);
  assert.equal(resBatch.state, 'ok');
  assert.equal(JSON.parse(readCredentialFile(file('B'))).tokens.refresh_token, 'rt-B-verified');
  assert.deepEqual(readCredentialFile(file('A')), oldLogin);
  assert.deepEqual(readCredentialFile(liveFile), oldLogin);
  assert.equal(store.getActiveProfile('codex'), 'A');

  // 2. Archive import (both full-select and only-B select) updating spare B with an independent login keeps A and live auth.json intact.
  const zip = new yazl.ZipFile();
  zip.addBuffer(oldLogin, 'codex/A/auth.json');
  zip.addBuffer(Buffer.from(JSON.stringify({ email: 'same@example.test' })), 'codex/A/_meta.json');
  zip.addBuffer(newSpareLogin, 'codex/B/auth.json');
  zip.addBuffer(Buffer.from(JSON.stringify({ email: 'same@example.test' })), 'codex/B/_meta.json');
  zip.end();
  const archive = await backup.encryptBackup(await buffer(zip.outputStream), 'test-password');
  for (const mode of ['all', 'onlyB']) {
    seedPair();
    mockVerifyOwner('rt-B-verified', 'owner-B');
    const parsed = await backup.parseBackup(archive, 'test-password');
    const classified = sessions.classifyBackup(parsed);
    const keys = mode === 'all'
      ? classified.items.filter(i => i.state === 'ready' || i.state === 'update').map(i => i.key)
      : ['codex/B'];
    const installed = await backup.installBackup(parsed, keys, undefined, classified.updates, classified.plan);
    assert.deepEqual(installed.updated, ['codex/B']);
    const verified = await accounts.refreshAccount(agent, 'B', true);
    assert.equal(verified.state, 'ok');
    assert.equal(JSON.parse(readCredentialFile(file('B'))).tokens.refresh_token, 'rt-B-verified');
    assert.deepEqual(readCredentialFile(file('A')), oldLogin);
    assert.deepEqual(readCredentialFile(liveFile), oldLogin);
    assert.equal(store.getActiveProfile('codex'), 'A');
  }

  // 3. Updating active card A with an independent login updates A and live client, without overwriting spare B.
  seedPair(['A']);
  mockVerifyOwner('rt-A-verified', 'owner-A2');
  const activeUpd = await backup.previewCredentialUpdate(newActiveLogin, 'codex', 'A');
  await backup.installCredentialUpdate(activeUpd.parsed, activeUpd.target);
  const resActive = await accounts.refreshAccount(agent, 'A', true);
  assert.equal(resActive.state, 'ok');
  assert.equal(JSON.parse(readCredentialFile(file('A'))).tokens.refresh_token, 'rt-A-verified');
  assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-A-verified');
  assert.deepEqual(readCredentialFile(file('B')), oldLogin);

  // 4. Control: natural same-login renewal on spare B (same login_owner_id) still syncs sibling A and closed live client.
  seedPair(['B']);
  mockVerifyOwner('rt-old-rot-verified', 'owner-old');
  const sameUpd = await backup.previewCredentialUpdate(sameOwnerRotated, 'codex', 'B');
  await backup.installCredentialUpdate(sameUpd.parsed, sameUpd.target);
  const resSame = await accounts.refreshAccount(agent, 'B', true);
  assert.equal(resSame.state, 'ok');
  assert.equal(JSON.parse(readCredentialFile(file('B'))).tokens.refresh_token, 'rt-old-rot-verified');
  assert.equal(JSON.parse(readCredentialFile(file('A'))).tokens.refresh_token, 'rt-old-rot-verified');
  assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-old-rot-verified');
});

test('updating the true live card syncs the idle client when activeProfiles is missing or points to another card', async () => {
  const owned = (token, lastRefresh, owner) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: lastRefresh,
    tokens: {
      account_id: 'WS-LIVE-DISAMBIG', access_token: 'access-' + token, refresh_token: token, login_owner_id: owner,
      id_token: jwt({ sub: 'person', email: 'same@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'WS-LIVE-DISAMBIG', user_id: 'person' } }),
    },
  }));
  const loginA = owned('rt-A', '2026-11-01T00:00:00Z', 'owner-A');
  const loginB = owned('rt-B', '2026-11-02T00:00:00Z', 'owner-B');
  const loginBNew = owned('rt-B-new', '2026-11-10T00:00:00Z', 'owner-B2');
  const liveFile = path.join(agent.homeDir, 'auth.json');

  for (const mode of ['missing', 'stale-A']) {
    for (const dir of [store.STORE_DIR, agent.homeDir]) fs.rmSync(dir, { recursive: true, force: true });
    utils.atomicWrite(file('A'), loginA);
    utils.atomicWrite(file('B'), loginB);
    store.writeProfileMeta('codex', 'A', { label: 'A', email: 'same@example.test', snapshot: { state: 'ok', available: true } });
    store.writeProfileMeta('codex', 'B', { label: 'B', email: 'same@example.test', snapshot: { state: 'expired', authExpired: true, available: true } });
    utils.atomicWrite(liveFile, loginB);
    if (mode === 'missing') store.clearActiveProfile('codex');
    else store.setActiveProfile('codex', 'A');

    assert.equal(accounts.activeProfile(agent), 'B', `mode=${mode}`);
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, 'B', `mode=${mode}`);

    agent.queryLiveRpc = async dir => {
      utils.atomicWrite(path.join(dir, 'auth.json'), owned('rt-B-verified', '2026-11-15T00:00:00Z', 'owner-B2'));
      return { account: { email: 'same@example.test', planType: 'plus' }, rates: { rateLimits: { primary: { usedPercent: 8 } } } };
    };
    const upd = await backup.previewCredentialUpdate(loginBNew, 'codex', 'B');
    await backup.installCredentialUpdate(upd.parsed, upd.target);
    const verified = await accounts.refreshAccount(agent, 'B', true);
    assert.equal(verified.state, 'ok');
    assert.equal(verified.extra, undefined);
    assert.equal(JSON.parse(readCredentialFile(file('B'))).tokens.refresh_token, 'rt-B-verified');
    assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-B-verified');
    assert.deepEqual(readCredentialFile(file('A')), loginA);
  }
});
