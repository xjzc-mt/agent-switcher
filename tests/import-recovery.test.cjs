const { mockIdleClients, createTestHome, readCredentialFile, jwt, accessToken } = require('./helpers/test-env.cjs');
const {test,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root = createTestHome('ags-import-recovery-');
mockIdleClients();
const accounts=require('../dist/accounts'),store=require('../dist/store');
const backup=require('../dist/backup'),batchImport=require('../dist/credential-import');
const {codexAgent:agent}=require('../dist/agents/codex');
const {credentialState}=require('../dist/credential-state');
const {atomicWrite}=require('../dist/utils');
const vault = require('../dist/credential-vault');
Object.defineProperty(agent,'homeDir',{value:path.join(root,'live')});
const auth=(id,token='new',member='person',lastRefresh)=>Buffer.from(JSON.stringify({...(lastRefresh?{last_refresh:lastRefresh}:{}),tokens:{account_id:id,access_token:accessToken(id,member,'same@example.test',token),refresh_token:token,id_token:jwt({sub:member,email:'same@example.test','https://api.openai.com/auth':{chatgpt_account_id:id,user_id:member}})}}));
const file=name=>path.join(store.profileDir('codex',name),'auth.json');
const staged=name=>path.join(store.profileDir('codex',name),'auth.json.pending');
function put(name,id,state='expired',token='old',lastRefresh) {
  atomicWrite(file(name),auth(id,token,'person',lastRefresh));
  store.writeProfileMeta('codex',name,{label:'原昵称',quotaNote:'保留备注',savedAt:'2026-01-01',snapshot:{
    state,available:true,authExpired:state==='expired',credentialRevision:credentialState(agent,store.profileDir('codex',name)).revision,
    checkedAt:'2026-11-01',fetchedAt:'2026-10-31',quota:{primaryWindow:{usedPercent:90}},
  }});
}
const parse=values=>batchImport.parseCredentialBatch(Buffer.from(JSON.stringify(values.map(bytes=>JSON.parse(bytes)))), 'codex');
const commit=batch=>{
  const names=Object.fromEntries(batch.items.filter(x=>['ready','update'].includes(x.state)).map(x=>[x.key,x.profile]));
  return batchImport.installCredentialBatch(batch,Object.keys(names),names);
};
async function combine(entries) {
  const parts=await Promise.all(entries.map(([name,bytes])=>backup.parseCredentials(bytes,'codex',name)));
  return {items:parts.flatMap(p=>p.items),groups:new Map(parts.flatMap(p=>[...p.groups]))};
}
beforeEach(()=>{
  accounts.cancelLogin();
  fs.rmSync(store.STORE_DIR,{recursive:true,force:true});
  fs.rmSync(agent.homeDir,{recursive:true,force:true});
  atomicWrite(path.join(agent.homeDir,'auth.json'),auth('unrelated-current','live'));
  store.setActiveProfile('codex','current');
});

test('a mixed 64-account import reads the vault key only at batch boundaries', async () => {
  const key = Buffer.alloc(32, 7);
  let reads = 0;
  const restore = vault.setCredentialKeyProvider({ read: () => { reads++; return key; } });
  try {
    const entries = [];
    for (let i = 0; i < 64; i++) {
      const id = `batch-${i}`;
      if (i % 2) put(id, id);
      entries.push([id, auth(id)]);
    }
    const parsed = await combine(entries);
    reads = 0;
    const result = await backup.installBackup(parsed, parsed.items.map(item => item.key));
    assert.equal(reads, 3);
    assert.equal(result.imported.length, 32);
    assert.equal(result.updated.length, 32);
    for (const [id, bytes] of entries) {
      const installed = file(id);
      assert.ok(fs.readFileSync(installed).toString('ascii', 0, 17).startsWith('AGS-CREDENTIALS-1'));
      assert.deepEqual(JSON.parse(readCredentialFile(installed)), JSON.parse(bytes));
      assert.equal(fs.existsSync(staged(id)), false);
    }
  } finally { restore(); }
});

test('losing or replacing the batch key before or during installation restores all originals', async () => {
  put('existing', 'existing');
  const live = path.join(agent.homeDir, 'auth.json');
  const originalLive = auth('existing', 'old');
  atomicWrite(live, originalLive);
  const meta = path.join(store.profileDir('codex', 'existing'), '_meta.json');
  const original = fs.readFileSync(file('existing')), originalMeta = fs.readFileSync(meta);
  const parsed = await combine([['candidate', auth('existing')], ['added', auth('added')]]);
  for (const [failAt, replacement] of [[2, null], [3, Buffer.alloc(32, 8)]]) {
    let reads = 0;
    const restore = vault.setCredentialKeyProvider({ read: () => {
      if (++reads !== failAt) return Buffer.alloc(32, 7);
      assert.equal(!fs.readFileSync(file('existing')).equals(original), failAt === 3);
      assert.equal(fs.existsSync(file('added')), failAt === 3);
      return replacement;
    } });
    try {
      await assert.rejects(backup.installBackup(parsed, parsed.items.map(item => item.key)), /密钥/);
      assert.deepEqual(fs.readFileSync(file('existing')), original);
      assert.deepEqual(fs.readFileSync(meta), originalMeta);
      assert.deepEqual(readCredentialFile(live), originalLive);
      assert.ok(!fs.existsSync(staged('existing')) && !fs.existsSync(file('added')));
      assert.ok(!fs.readdirSync(store.STORE_DIR).some(name => name.startsWith('.import-')));
    } finally { restore(); }
  }
});

test('an open import cannot authorize unrelated writes and its writer expires after closing', async () => {
  const staging = fs.mkdtempSync(path.join(store.STORE_DIR, '.import-'));
  let key = Buffer.alloc(32, 7);
  const restore = vault.setCredentialKeyProvider({ read: () => key });
  const candidate = path.join(staging, 'codex', '0', 'auth.json');
  try {
    const writer = await vault.createImportCredentialWriter(staging);
    atomicWrite(candidate, auth('candidate'), writer);
    key = Buffer.alloc(32, 9);
    assert.throws(() => atomicWrite(file('other'), auth('other')), /密钥/);
    assert.throws(() => atomicWrite(file('other'), auth('other'), writer), /范围/);
    const scoped = writer.forReplacement(store.profileDir('codex', 'selected'));
    assert.throws(() => atomicWrite(file('other'), auth('other'), scoped), /范围/);
    await assert.rejects(writer.verifySystemKey(), /密钥/);
    writer.close();
    assert.throws(() => atomicWrite(candidate, auth('candidate', 'again'), writer), /范围/);
    assert.equal(fs.existsSync(file('other')), false);
  } finally { restore(); }
});

test('a corrupted encrypted staging file prevents the batch from publishing any account', async t => {
  const parsed = await combine([['a', auth('first')], ['b', auth('second')]]);
  const write = fs.writeFileSync;
  let corrupted = false;
  t.mock.method(fs, 'writeFileSync', (dest, data, ...args) => {
    if (typeof dest === 'string' && dest.includes('.import-') && dest.includes(path.join('1', 'auth.json.')) && dest.endsWith('.tmp')) {
      data = Buffer.from(data);
      data[data.length - 1] ^= 1;
      corrupted = true;
    }
    return write(dest, data, ...args);
  });
  await assert.rejects(backup.installBackup(parsed, parsed.items.map(item => item.key)), /校验失败/);
  assert.ok(corrupted);
  assert.deepEqual(store.listProfiles('codex'), []);
  assert.ok(!fs.readdirSync(store.STORE_DIR).some(name => name.startsWith('.import-')));
});

test('mixed Session import updates expired identity in place, skips identical/older healthy and batch duplicates, and adds new identities',async()=>{
  put('失效账号','expired');put('正常账号','healthy','ok','old','2026-11-02T00:00:00Z');
  const live=readCredentialFile(path.join(agent.homeDir,'auth.json'));
  const healthy=readCredentialFile(file('正常账号'));
  const batch=await parse([auth('expired'),auth('healthy','older-copy','person','2026-11-01T00:00:00Z'),auth('expired','second-copy'),auth('new')]);
  assert.deepEqual(batch.items.map(x=>x.state),['update','duplicate','duplicate','ready']);
  assert.equal(batch.items[0].profile,'失效账号');
  assert.equal(batch.items[1].duplicate.source,'pool');
  assert.equal(batch.items[1].duplicate.reason,'older');
  assert.equal(batch.items[2].duplicate.source,'batch');
  assert.equal(batch.items[2].duplicate.key,batch.items[0].key);
  assert.doesNotMatch(JSON.stringify(batch.items),/access-new|refresh_token|credentialRevision/);
  await assert.rejects(batchImport.installCredentialBatch(batch,[batch.items[0].key],{[batch.items[0].key]:'改名'}),/保留原账号名称/);
  const result=await commit(batch);
  assert.deepEqual(result.updated,['codex/失效账号']);assert.equal(result.imported.length,1);assert.equal(result.skipped.length,2);
  assert.deepEqual(JSON.parse(readCredentialFile(file('失效账号'))),JSON.parse(auth('expired')));
  assert.equal(fs.existsSync(staged('失效账号')),false);
  assert.deepEqual(readCredentialFile(file('正常账号')),healthy);
  const meta=store.readProfileMeta('codex','失效账号');
  assert.equal(meta.label,'原昵称');assert.equal(meta.quotaNote,'保留备注');assert.equal(meta.savedAt,'2026-01-01');
  assert.equal(meta.snapshot.state,'unverified');assert.equal(meta.snapshot.authExpired,false);assert.equal(meta.snapshot.checkedAt,undefined);
  assert.equal(meta.snapshot.quota.primaryWindow.usedPercent,90);
  assert.equal(meta.snapshot.fetchedAt,'2026-10-31');
  assert.equal(store.listProfiles('codex').length,3);
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),live);assert.equal(store.getActiveProfile('codex'),'current');
  const repeated=await commit(await parse([auth('expired')]));
  assert.equal(repeated.updated,undefined);assert.equal(repeated.skipped.length,1);
});

test('backup import updates expired identities directly, without importing source metadata or overwriting twice',async()=>{
  put('原账号','backup');
  const parsed=await combine([['来自别人的名称',auth('backup')],['另一份',auth('backup','later-copy')]]);
  parsed.groups.get(parsed.items[0].key).set('_meta.json',Buffer.from(JSON.stringify({label:'不应该覆盖',snapshot:{state:'ok'}})));
  const result=await backup.installBackup(parsed,parsed.items.map(x=>x.key));
  assert.deepEqual(result.updated,['codex/原账号']);assert.equal(result.imported.length,0);assert.equal(result.skipped.length,1);
  assert.deepEqual(readCredentialFile(file('原账号')),auth('backup'));
  assert.equal(fs.existsSync(staged('原账号')),false);
  assert.equal(store.readProfileMeta('codex','原账号').label,'原昵称');
  assert.equal(store.readProfileMeta('codex','原账号').snapshot.state,'unverified');
});

test('healthy and unverified cards accept newer or unknown-order imports in preview, skip older or identical copies, and update directly',async()=>{
  put('普通错误','network','error','old','2026-11-02T00:00:00Z');
  put('额度耗尽','empty','ok','old','2026-11-02T00:00:00Z');
  put('未验证卡','unverified','unverified','old','2026-11-02T00:00:00Z');
  const skipBatch=await parse([
    auth('network','older-rt','person','2026-11-01T00:00:00Z'),
    auth('empty','old','person','2026-11-02T00:00:00Z'),
    auth('unverified','older-rt','person','2026-11-01T00:00:00Z'),
  ]);
  assert.deepEqual(skipBatch.items.map(x=>x.state),['duplicate','duplicate','duplicate']);
  assert.equal(skipBatch.items[0].duplicate.reason,'older');
  assert.equal(skipBatch.items[1].duplicate.reason,undefined);
  assert.equal((await commit(skipBatch)).skipped.length,3);

  const upgradeBatch=await parse([
    auth('empty','newer-rt','person','2026-11-03T00:00:00Z'),
    auth('unverified','no-ts-rt'),
  ]);
  assert.deepEqual(upgradeBatch.items.map(x=>[x.profile,x.state]),[['额度耗尽','update'],['未验证卡','update']]);
  assert.deepEqual((await commit(upgradeBatch)).updated,['codex/额度耗尽','codex/未验证卡']);
  assert.equal(JSON.parse(readCredentialFile(file('额度耗尽'))).tokens.refresh_token,'newer-rt');
  assert.equal(fs.existsSync(staged('额度耗尽')),false);

  // Re-importing skips older copies and overwrites with a newer copy.
  const olderAgain=await parse([auth('empty','mid-rt','person','2026-11-02T12:00:00Z')]);
  assert.equal(olderAgain.items[0].state,'duplicate');
  assert.equal(olderAgain.items[0].duplicate.reason,'older');
  const newerAgain=await parse([auth('empty','newest-rt','person','2026-11-04T00:00:00Z')]);
  assert.equal(newerAgain.items[0].state,'update');
  assert.deepEqual((await commit(newerAgain)).updated,['codex/额度耗尽']);
  assert.equal(JSON.parse(readCredentialFile(file('额度耗尽'))).tokens.refresh_token,'newest-rt');

  // Antigravity email-less CLI JSON proving the same grant updates a registered-email card while keeping its email.
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyFile = name => path.join(store.profileDir('agy', name), agy.authFiles[0]);
  const agyCard = (email, access, expiry) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', ...(email ? { id_token_email: email } : {}),
    token: { access_token: access, refresh_token: 'agy-same-rt', expiry },
  }));
  atomicWrite(agyFile('AGY主力'), agyCard('agy@example.test', 'old-access', '2026-11-01T00:00:00Z'));
  const agyOlder = await batchImport.parseCredentialBatch(agyCard(undefined, 'stale-access', '2026-10-01T00:00:00Z'), 'agy', 'cli.json');
  assert.equal(agyOlder.items[0].state, 'duplicate');
  assert.equal(agyOlder.items[0].duplicate.reason, 'older');
  const agyNewer = await batchImport.parseCredentialBatch(agyCard(undefined, 'fresh-access', '2026-11-02T00:00:00Z'), 'agy', 'cli.json');
  assert.equal(agyNewer.items[0].state, 'update');
  assert.equal(agyNewer.items[0].profile, 'AGY主力');
  const agyRes = await commit(agyNewer);
  assert.deepEqual(agyRes.updated, ['agy/AGY主力']);
  const agySaved = JSON.parse(readCredentialFile(agyFile('AGY主力')));
  assert.equal(agySaved.id_token_email, 'agy@example.test');
  assert.equal(agySaved.token.access_token, 'fresh-access');
  assert.equal(fs.existsSync(agyFile('AGY主力') + '.pending'), false);
});

test('matching email alone never updates a different workspace or member',async()=>{
  put('个人','personal');
  const batch=await parse([auth('team'),auth('personal','new','another-member')]);
  assert.deepEqual(batch.items.map(x=>x.state),['ready','ready']);
  assert.equal((await commit(batch)).imported.length,2);
  assert.deepEqual(readCredentialFile(file('个人')),auth('personal','old'));
});

test('only a selected update from the preview can stage a replacement',async()=>{
  put('取消','unchecked');
  const unchecked=await parse([auth('unchecked')]);
  await batchImport.installCredentialBatch(unchecked,[],{});
  assert.deepEqual(readCredentialFile(file('取消')),auth('unchecked','old'));
  put('已恢复','recovered');const batch=await parse([auth('recovered')]);
  put('已恢复','recovered','ok','newer-from-login');
  const result=await commit(batch);
  assert.equal(result.skipped.length,1);assert.equal(result.updated,undefined);
  assert.deepEqual(readCredentialFile(file('已恢复')),auth('recovered','newer-from-login'));
  const newAccount=await parse([auth('appeared-later')]);
  assert.equal(newAccount.items[0].state,'ready');
  put('刚出现','appeared-later');
  const late=await commit(newAccount);
  assert.equal(late.skipped.length,1);
  assert.deepEqual(readCredentialFile(file('刚出现')),auth('appeared-later','old'));
  assert.equal(fs.existsSync(staged('刚出现')),false);
});

test('changed, replaced or removed update targets cannot be overwritten or recreated by a stale preview',async()=>{
  for(const change of ['credentials','identity','deleted']) {
    const name='target-'+change;put(name,change);
    const batch=await parse([auth(change)]);
    if(change==='credentials')put(name,change,'expired','different-generation');
    if(change==='identity')put(name,'another-identity');
    if(change==='deleted')fs.rmSync(store.profileDir('codex',name),{recursive:true});
    const before=fs.existsSync(file(name))?readCredentialFile(file(name)):null;
    await assert.rejects(commit(batch),/已变化/);
    assert.deepEqual(fs.existsSync(file(name))?readCredentialFile(file(name)):null,before);
  }
});

test('saving a separate local login recovers an expired profile under its original name',async()=>{
  put('自己的账号','local');
  const isolated=await accounts.prepareLogin(agent);atomicWrite(path.join(isolated,'auth.json'),auth('local'));
  const status=accounts.loginStatus(agent);
  assert.equal(status.existingProfile,'自己的账号');assert.equal(status.existingProfileUpdatable,true);
  const result=await accounts.saveAccount(agent,'另一个名称');
  assert.equal(result.profile,'自己的账号');assert.equal(result.updated,true);
  assert.deepEqual(store.listProfiles('codex'),['自己的账号']);
  assert.deepEqual(readCredentialFile(file('自己的账号')),auth('local'));
  assert.equal(fs.existsSync(isolated),false);
  assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('unrelated-current','live'));
  assert.equal(store.getActiveProfile('codex'),'current');
});

test('healthy live cache for another credential version does not block recovery of the expired pool copy',async()=>{
  put('过期副本','cache-version');atomicWrite(path.join(agent.homeDir,'auth.json'),auth('cache-version','already-live'));
  const query=agent.queryLiveRpc;
  agent.queryLiveRpc=async()=>({account:{planType:'plus'},rates:{rateLimits:{primary:{usedPercent:12}}}});
  try {
    assert.equal((await accounts.refreshAccount(agent,undefined,true)).state,'ok');
    assert.equal(store.readProfileMeta('codex','过期副本').snapshot.state,'expired');
    const batch=await parse([auth('cache-version','incoming')]);
    assert.equal(batch.items[0].state,'update');
    assert.deepEqual((await commit(batch)).updated,['codex/过期副本']);
    assert.equal(JSON.parse(readCredentialFile(file('过期副本'))).tokens.refresh_token,'incoming');
    assert.equal(fs.existsSync(staged('过期副本')),false);
    assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('cache-version','already-live'));
    agent.queryLiveRpc=async dir=>{atomicWrite(path.join(dir,'auth.json'),auth('cache-version','incoming-verified'));return {account:{planType:'plus'},rates:{rateLimits:{primary:{usedPercent:12}}}};};
    assert.equal((await accounts.refreshAccount(agent,'过期副本',true)).state,'ok');
    assert.equal(JSON.parse(readCredentialFile(file('过期副本'))).tokens.refresh_token,'incoming');
    assert.deepEqual(readCredentialFile(path.join(agent.homeDir,'auth.json')),auth('cache-version','already-live'));
  } finally {agent.queryLiveRpc=query;}
});

test('AGS-0027: batch rollback preserves legacy .pending before commit, and post-commit cleanup or meta failures never tear pool vs live client', async t => {
  const { fingerprint } = require('../dist/utils');
  const live = path.join(agent.homeDir, 'auth.json');

  // 1. Validation rejection on B rolls back A and preserves A's legacy .pending untouched.
  put('A', 'ws-a', 'expired', 'old-a', '2026-11-01T00:00:00Z');
  put('B', 'ws-b', 'expired', 'spent-b', '2026-11-01T00:00:00Z');
  const metaB = store.readProfileMeta('codex', 'B');
  metaB.snapshot.refreshConsumed = true;
  metaB.snapshot.consumedRefreshFingerprint = fingerprint('spent-b');
  store.writeProfileMeta('codex', 'B', metaB);
  const legacyA = auth('ws-a', 'legacy-cand-a', 'person', '2026-11-02T00:00:00Z');
  atomicWrite(staged('A'), legacyA);
  const origA = fs.readFileSync(file('A')), origMetaA = fs.readFileSync(path.join(store.profileDir('codex', 'A'), '_meta.json'));
  const origPendingA = fs.readFileSync(staged('A'));
  const spentIncoming = JSON.parse(auth('ws-b', 'spent-b', 'person', '2026-11-05T00:00:00Z').toString());
  spentIncoming.tokens.access_token = accessToken('ws-b', 'person', 'same@example.test', 'spent-b-copy');
  const batchReject = await combine([
    ['A', auth('ws-a', 'new-a', 'person', '2026-11-05T00:00:00Z')],
    ['B', Buffer.from(JSON.stringify(spentIncoming))],
  ]);
  await assert.rejects(backup.installBackup(batchReject, batchReject.items.map(i => i.key)), /已被消耗/);
  assert.deepEqual(fs.readFileSync(file('A')), origA);
  assert.deepEqual(fs.readFileSync(path.join(store.profileDir('codex', 'A'), '_meta.json')), origMetaA);
  assert.deepEqual(fs.readFileSync(staged('A')), origPendingA);

  // 2. Final verifySystemKey() failure rolls back both cards and preserves legacy .pending and live client.
  put('B', 'ws-b', 'expired', 'old-b', '2026-11-01T00:00:00Z');
  const origB = fs.readFileSync(file('B'));
  const batchKey = await combine([
    ['A', auth('ws-a', 'new-a2', 'person', '2026-11-06T00:00:00Z')],
    ['B', auth('ws-b', 'new-b2', 'person', '2026-11-06T00:00:00Z')],
  ]);
  let reads = 0;
  const restoreKey = vault.setCredentialKeyProvider({ read: () => (++reads === 3 ? Buffer.alloc(32, 9) : Buffer.alloc(32, 7)) });
  try {
    await assert.rejects(backup.installBackup(batchKey, batchKey.items.map(i => i.key)), /密钥/);
    assert.deepEqual(fs.readFileSync(file('A')), origA);
    assert.deepEqual(fs.readFileSync(file('B')), origB);
    assert.deepEqual(fs.readFileSync(staged('A')), origPendingA);
  } finally { restoreKey(); }

  // 3. Permission error removing B's obsolete .pending post-commit does not fail commit or half-rollback B.
  const legacyB = auth('ws-b', 'legacy-cand-b', 'person', '2026-11-02T00:00:00Z');
  atomicWrite(staged('B'), legacyB);
  const origRmSync = fs.rmSync;
  const rmMock = t.mock.method(fs, 'rmSync', (target, opts) => {
    if (target === staged('B')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return origRmSync(target, opts);
  });
  const okWithPermErr = await backup.installBackup(batchKey, batchKey.items.map(i => i.key));
  rmMock.mock.restore();
  assert.deepEqual(okWithPermErr.updated.sort(), ['codex/A', 'codex/B']);
  assert.equal(JSON.parse(readCredentialFile(file('A'))).tokens.refresh_token, 'new-a2');
  assert.equal(JSON.parse(readCredentialFile(file('B'))).tokens.refresh_token, 'new-b2');
  assert.equal(fs.existsSync(staged('A')), false);

  // 4. After idle live client sync succeeds, a failure clearing pendingLiveRevision in _meta.json warns without rolling back the pool!
  for (const mode of ['batch', 'single']) {
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(agent.homeDir, { recursive: true, force: true });
    const v1 = auth('ws-sync-meta', 'rt-v1', 'person', '2026-11-01T00:00:00Z');
    const v2 = auth('ws-sync-meta', 'rt-v2', 'person', '2026-11-05T00:00:00Z');
    atomicWrite(file('LiveA'), v1);
    atomicWrite(live, v1);
    store.setActiveProfile('codex', 'LiveA');
    store.writeProfileMeta('codex', 'LiveA', { email: 'same@example.test', snapshot: { state: 'expired', authExpired: true, available: true } });

    const origWrite = fs.writeFileSync;
    let liveUpdated = false;
    const writeMock = t.mock.method(fs, 'writeFileSync', (dest, data, ...rest) => {
      if (typeof dest === 'string' && dest.startsWith(live + '.')) liveUpdated = true;
      if (liveUpdated && typeof dest === 'string' && dest.includes(path.join('LiveA', '_meta.json.'))) {
        throw new Error('simulated ENOSPC clearing pendingLiveRevision');
      }
      return origWrite(dest, data, ...rest);
    });
    try {
      if (mode === 'batch') {
        const parsed = await combine([['LiveA', v2]]);
        const res = await backup.installBackup(parsed, parsed.items.map(i => i.key));
        assert.deepEqual(res.updated, ['codex/LiveA']);
        assert.match(res.warnings?.[0] || '', /待应用标记/);
      } else {
        const p = await backup.previewCredentialUpdate(v2, 'codex', 'LiveA');
        const res = await backup.installCredentialUpdate(p.parsed, p.target);
        assert.equal(res.ok, true);
        assert.match(res.warning || '', /待应用标记/);
      }
      assert.equal(JSON.parse(readCredentialFile(file('LiveA'))).tokens.refresh_token, 'rt-v2');
      assert.equal(JSON.parse(readCredentialFile(live)).tokens.refresh_token, 'rt-v2');
      assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, 'LiveA');
    } finally { writeMock.mock.restore(); }
  }
});
