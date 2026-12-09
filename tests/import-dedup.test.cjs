const { createTestHome, readCredentialFile, jwt } = require('./helpers/test-env.cjs');
const {test,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root = createTestHome('ags-import-dedup-');
const store=require('../dist/store');
const backup=require('../dist/backup');
const {atomicWrite}=require('../dist/utils');
const auth=(workspace,subject='person',refresh='original')=>Buffer.from(JSON.stringify({tokens:{
  access_token:'fixture-access',refresh_token:refresh,account_id:workspace,
  id_token:jwt({sub:subject,email:'same@example.test'}),
}}));
const put=(name,bytes)=>atomicWrite(path.join(store.profileDir('codex',name),'auth.json'),bytes);
const combine=async entries=>{
  const parts=await Promise.all(entries.map(([name,bytes,agent='codex'])=>backup.parseCredentials(bytes,agent,name)));
  return {groups:new Map(parts.flatMap(p=>[...p.groups])),items:parts.flatMap(p=>p.items)};
};
const install=parsed=>backup.installBackup(parsed,parsed.items.map(i=>i.key));
beforeEach(()=>fs.rmSync(store.STORE_DIR,{recursive:true,force:true}));

test('mixed imports skip existing and within-backup identities without touching existing credentials',async()=>{
  const existing=auth('personal','person','live-rotated');put('已保存',existing);
  const parsed=await combine([
    ['换个名字的同一账号',auth('personal','person','old-backup')],
    ['新账号',auth('new')],['备份内重复',auth('new','person','another-token')],
  ]);
  const result=await install(parsed);
  assert.deepEqual(result,{imported:['codex/新账号'],skipped:[
    {key:'codex/换个名字的同一账号',existing:'codex/已保存'},
    {key:'codex/备份内重复',existing:'codex/新账号'},
  ]});
  assert.deepEqual(readCredentialFile(path.join(store.profileDir('codex','已保存'),'auth.json')),existing);
  assert.equal(store.listProfiles('codex').length,2);
  const repeat=await install(parsed);assert.equal(repeat.imported.length,0);assert.equal(repeat.skipped.length,3);
  assert.equal(store.listProfiles('codex').length,2);
});
test('same display name for a new identity is renamed, while duplicates added after preview are skipped',async()=>{
  put('同名',auth('first'));
  const preview=await combine([['同名',auth('new')],['预览后已存在',auth('late')]]);
  put('另一个名字',auth('late','person','newer-token'));
  assert.deepEqual(await install(preview),{imported:['codex/同名-import-1'],skipped:[{key:'codex/预览后已存在',existing:'codex/另一个名字'}]});
});
test('API keys deduplicate by key identity and remain separate across providers',async()=>{
  const api=Buffer.from(JSON.stringify({OPENAI_API_KEY:'fixture-key'}));put('API',api);
  // Force equal identity strings across providers to check namespace isolation.
  const keyIdentity=require('../dist/agents/codex').codexAgent.identity(store.profileDir('codex','API')).id;
  const agy=Buffer.from(JSON.stringify({auth_method:'consumer',id_token_email:keyIdentity,token:{refresh_token:'fixture-refresh'}}));
  const result=await install(await combine([['重复Key',api],['不同Key',Buffer.from(JSON.stringify({OPENAI_API_KEY:'another-key'}))],['另一平台',agy,'agy']]));
  assert.equal(result.imported.length,2);assert.deepEqual(result.skipped,[{key:'codex/重复Key',existing:'codex/API'}]);
});
test('case-colliding backup profile names stage separately without overwriting credentials on case-insensitive disks', async () => {
  const first = auth('case-alice', 'alice-sub', 'alice-rt');
  const second = auth('case-bob', 'bob-sub', 'bob-rt');
  const parsed = await combine([['work', first], ['Work', second]]);
  const result = await install(parsed);
  assert.deepEqual(result.imported, ['codex/work', 'codex/Work-import-1']);
  assert.deepEqual(readCredentialFile(path.join(store.profileDir('codex', 'work'), 'auth.json')), first);
  assert.deepEqual(readCredentialFile(path.join(store.profileDir('codex', 'Work-import-1'), 'auth.json')), second);
});

test('encrypted backups merge a proven AGY grant across email formats and preserve independent sessions', async () => {
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const file = name => path.join(store.profileDir('agy', name), agy.authFiles[0]);
  const login = (grant, email) => Buffer.from(JSON.stringify({ auth_method:'consumer', id_token_email:email,
    token:{access_token:'access-' + grant, refresh_token:grant} }));
  const email = 'member@example.test', formal = '个人-Pro';
  const local = login('one'), named = login('one', email), independent = login('two', email);
  const fresh = { ...JSON.parse(local), token:{refresh_token:'one',access_token:'valid',expiry:'2099-01-01T00:00:00Z'} };
  const older = { ...JSON.parse(named), token:{refresh_token:'one',access_token:'expired',expiry:'2000-01-01T00:00:00Z'} };
  // A historical archive retains the raw CLI copy without a desktop email.
  const zip = new (require('yazl').ZipFile)();
  for (const [name, bytes] of [['backup-2',independent],['backup-1',Buffer.from(JSON.stringify(fresh))],[formal,Buffer.from(JSON.stringify(older))]]) {
    zip.addBuffer(bytes, 'agy/' + name + '/' + agy.authFiles[0]);
    const meta = {email, ...(name === formal && {subscription:{mode:'perpetual'}})};
    zip.addBuffer(Buffer.from(JSON.stringify(meta)), 'agy/' + name + '/_meta.json');
  }
  zip.end();
  const archive = await backup.encryptBackup(await require('node:stream/consumers').buffer(zip.outputStream), 'fixture-pass');
  const parsed = await backup.parseBackup(archive, 'fixture-pass');
  const cliFiles = parsed.groups.get('agy/backup-1'), meta = cliFiles.get('_meta.json');
  cliFiles.set('_meta.json', Buffer.from(JSON.stringify({email:'someone-else@example.test'})));
  await assert.rejects(backup.installBackup(parsed, parsed.items.map(i => i.key)), /不同邮箱/);
  assert.deepEqual(store.listProfiles('agy'), []);
  cliFiles.set('_meta.json', meta);
  await backup.installBackup(parsed, ['agy/' + formal]);
  assert.deepEqual(JSON.parse(readCredentialFile(file(formal))), older, 'unselected backups cannot supply a bearer');
  fs.rmSync(store.STORE_DIR, {recursive:true,force:true});
  const restored = await backup.installBackup(parsed, parsed.items.map(i => i.key).reverse());
  assert.deepEqual(new Set(restored.imported), new Set(['agy/' + formal, 'agy/backup-2']));
  assert.deepEqual(restored.skipped, [{key:'agy/backup-1',existing:'agy/' + formal}]);
  assert.deepEqual(readCredentialFile(file('backup-2')), independent);
  assert.deepEqual(JSON.parse(readCredentialFile(file(formal))), {...fresh, id_token_email:email});
  assert.deepEqual(store.readProfileMeta('agy', formal).subscription, {mode:'perpetual'});

  fs.rmSync(store.STORE_DIR, {recursive:true,force:true});
  atomicWrite(file('backup-1'), local);
  store.setActiveProfile('agy','backup-1');
  store.writeProfileMeta('agy','backup-1',{email,savedAt:'2026-01-31',subscription:{mode:'perpetual'}});
  const metaFile = path.join(store.profileDir('agy','backup-1'),'_meta.json');
  const before = fs.readFileSync(metaFile);
  atomicWrite(file('已有卡'), login('three', 'other@example.test'));
  const destinations = new Map([['agy/' + formal,formal],['agy/backup-2','已有卡']]);
  await assert.rejects(backup.installBackup(parsed,[...destinations.keys()],destinations), /已被使用/);
  assert.deepEqual(fs.readFileSync(metaFile), before);
  assert.deepEqual(readCredentialFile(file('backup-1')),local);
  assert.equal(store.getActiveProfile('agy'),'backup-1');
  assert.equal(fs.existsSync(file(formal)),false);
  const sessions = require('../dist/credential-import');
  const batch = await sessions.parseCredentialBatch(named,'agy',formal + '.json');
  assert.equal(batch.items[0].state,'ready');
  const key = batch.items[0].key;
  const promoted = await sessions.installCredentialBatch(batch,[key],{[key]:formal});
  assert.deepEqual(promoted.updated,['agy/' + formal]);
  assert.deepEqual(new Set(store.listProfiles('agy')),new Set([formal,'已有卡']));
  assert.equal(store.getActiveProfile('agy'),formal);
  assert.equal(store.readProfileMeta('agy',formal).savedAt,'2026-01-31');
  const credential = readCredentialFile(file(formal));
  assert.equal(agy.identityFromBytes(credential).email,email);
  assert.deepEqual(JSON.parse(credential).token,JSON.parse(local).token);
});

test('a same-email import never stages credentials on an unrelated expired card', async () => {
  const agent = require('../dist/agents/antigravity').antigravityAgent;
  const sessions = require('../dist/credential-import');
  const login = (grant, expiry) => Buffer.from(JSON.stringify({auth_method:'consumer',id_token_email:'same@example.test',
    token:{access_token:'access-' + grant,refresh_token:grant,...(expiry?{expiry}:{})}}));
  const file = name => path.join(store.profileDir('agy',name),agent.authFiles[0]);
  atomicWrite(file('A'),login('one','2026-11-02T00:00:00Z')); atomicWrite(file('B'),login('two','2026-11-01T00:00:00Z'));
  store.writeProfileMeta('agy','B',{snapshot:{state:'expired',available:true,authExpired:true}});
  const olderNamed = await sessions.parseCredentialBatch(login('three','2026-11-01T00:00:00Z'),'agy','A.json');
  assert.equal(olderNamed.items[0].state,'duplicate');
  assert.equal(olderNamed.items[0].duplicate.profile,'A');
  assert.equal(olderNamed.items[0].duplicate.reason,'older');
  const unknownNamed = await sessions.parseCredentialBatch(login('three'),'agy','A.json');
  assert.equal(unknownNamed.items[0].state,'update');
  assert.equal(unknownNamed.items[0].profile,'A');
  const ambiguous = await sessions.parseCredentialBatch(login('three'),'agy','C.json');
  assert.equal(ambiguous.items[0].state,'ready');
  const key = ambiguous.items[0].key;
  await sessions.installCredentialBatch(ambiguous,[key],{[key]:'C'});
  assert.deepEqual(readCredentialFile(file('B')),login('two','2026-11-01T00:00:00Z'));
  assert.equal(fs.existsSync(file('B') + '.pending'),false);
  assert.deepEqual(JSON.parse(readCredentialFile(file('C'))).token,JSON.parse(login('three')).token);
});

test('cross-machine .ags archives update a sole matching card in place, skip older copies, and upgrade promoted backups', async () => {
  const timed = (workspace, refresh, lastRefresh, sub = 'person') => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: lastRefresh,
    tokens: {
      access_token: 'access-' + refresh, refresh_token: refresh, account_id: workspace,
      id_token: jwt({ sub, email: 'same@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: workspace, user_id: sub } }),
    },
  }));
  const exportOne = async (name, bytes) => {
    put(name, bytes);
    const data = await backup.exportBackup([{ agent: 'codex', profile: name }], 'fixture-pass');
    fs.rmSync(store.profileDir('codex', name), { recursive: true, force: true });
    return backup.parseBackup(data, 'fixture-pass');
  };
  const newerArchive = await exportOne('新机办公', timed('ws-sync', 'rt-new', '2026-11-02T00:00:00Z'));
  const olderArchive = await exportOne('老机备份', timed('ws-sync', 'rt-old', '2026-10-01T00:00:00Z'));
  put('本地工作', timed('ws-sync', 'rt-mid', '2026-11-01T00:00:00Z'));
  store.writeProfileMeta('codex', '本地工作', {
    label: '本地工作', subscription: { mode: 'perpetual' },
    snapshot: { state: 'ok', available: true },
  });
  // Older backup is safely skipped without creating -import-1.
  const skippedOld = await install(olderArchive);
  assert.deepEqual(skippedOld, { imported: [], skipped: [{ key: 'codex/老机备份', existing: 'codex/本地工作' }] });
  assert.deepEqual(store.listProfiles('codex'), ['本地工作']);
  assert.equal(fs.existsSync(path.join(store.profileDir('codex', '本地工作'), 'auth.json.pending')), false);
  // Newer backup updates the sole matching healthy card under its local nickname directly.
  const updatedNew = await install(newerArchive);
  assert.deepEqual(updatedNew, { imported: [], updated: ['codex/本地工作'], skipped: [] });
  assert.deepEqual(store.listProfiles('codex'), ['本地工作']);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '本地工作'), 'auth.json'))).tokens.refresh_token, 'rt-new');
  assert.equal(fs.existsSync(path.join(store.profileDir('codex', '本地工作'), 'auth.json.pending')), false);
  assert.deepEqual(store.readProfileMeta('codex', '本地工作').subscription, { mode: 'perpetual' });

  // Promoting a sole auto-backup also writes newer credentials directly.
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  put('backup-1', timed('ws-sync', 'rt-mid', '2026-11-01T00:00:00Z'));
  store.setActiveProfile('codex', 'backup-1');
  const promoted = await install(newerArchive);
  assert.deepEqual(promoted, { imported: [], updated: ['codex/新机办公'], skipped: [] });
  assert.deepEqual(store.listProfiles('codex'), ['新机办公']);
  assert.equal(store.getActiveProfile('codex'), '新机办公');
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '新机办公'), 'auth.json'))).tokens.refresh_token, 'rt-new');

  // Exact-name formal card beats a same-grant auto-backup or sibling formal card across both .ags and JSON.
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const sessions = require('../dist/credential-import');
  const workOld = timed('ws-prio', 'rt-work-old', '2026-11-01T00:00:00Z');
  const sharedGrantOld = timed('ws-prio', 'rt-shared', '2026-11-01T00:00:00Z');
  const workNewSameGrant = timed('ws-prio', 'rt-shared', '2026-11-02T00:00:00Z');
  const workArchive = await exportOne('工作', workNewSameGrant);
  put('工作', workOld);
  put('backup-1', sharedGrantOld);
  const agsPrio = await install(workArchive);
  assert.deepEqual(agsPrio, { imported: [], updated: ['codex/工作'], skipped: [] });
  assert.deepEqual(new Set(store.listProfiles('codex')), new Set(['工作', 'backup-1']));
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '工作'), 'auth.json'))).tokens.refresh_token, 'rt-shared');

  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  put('工作', workOld);
  put('backup-1', sharedGrantOld);
  const jsonPrio = await sessions.parseCredentialBatch(workNewSameGrant, 'codex', '工作.json');
  assert.equal(jsonPrio.items[0].state, 'update');
  assert.equal(jsonPrio.items[0].profile, '工作');

  // With two formal cards, exact name still hits「工作」instead of the same-grant sibling「备用」.
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  put('工作', workOld);
  put('备用', sharedGrantOld);
  const siblingAgs = await install(workArchive);
  assert.deepEqual(siblingAgs, { imported: [], updated: ['codex/工作'], skipped: [] });
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '工作'), 'auth.json'))).tokens.refresh_token, 'rt-shared');
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '备用'), 'auth.json'))).tokens.refresh_token, 'rt-shared');

  // Promoting an Antigravity auto-backup updates the formal file directly and cleans any leftover legacy .pending,
  // while still blocking when a real unapplied background quota renewal exists.
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyFile = name => path.join(store.profileDir('agy', name), agy.authFiles[0]);
  const agyTok = (access, expiry) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'agy-promote@example.test',
    token: { access_token: access, refresh_token: 'agy-rt-promote', expiry },
  }));
  const agyNov1 = agyTok('access-nov1', '2026-11-01T00:00:00Z');
  const agyNov10 = agyTok('access-nov10', '2026-11-10T00:00:00Z');
  const agyNov15 = agyTok('access-nov15', '2026-11-15T00:00:00Z');
  atomicWrite(agyFile('backup-1'), agyNov1);
  atomicWrite(agyFile('backup-1') + '.pending', agyNov10);
  const agyBatch = await sessions.parseCredentialBatch(agyNov15, 'agy', '正式AGY.json');
  assert.equal(agyBatch.items[0].state, 'ready');
  const agyKey = agyBatch.items[0].key;
  const agyPromoted = await sessions.installCredentialBatch(agyBatch, [agyKey], { [agyKey]: '正式AGY' });
  assert.deepEqual(agyPromoted.updated, ['agy/正式AGY']);
  assert.deepEqual(store.listProfiles('agy'), ['正式AGY']);
  assert.equal(JSON.parse(readCredentialFile(agyFile('正式AGY'))).token.access_token, 'access-nov15');
  assert.equal(fs.existsSync(agyFile('正式AGY') + '.pending'), false);

  // With a genuine pending background quota renewal, promotion still protects the recovery copy.
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const tempCreds = require('../dist/temporary-credentials');
  atomicWrite(agyFile('backup-1'), agyNov1);
  const recoveryDir = tempCreds.createTemporaryCredentials('agy-quota');
  try {
    tempCreds.markTemporaryCredentialsPending(recoveryDir, 'agy-promote@example.test', 'agy-rt-promote', agyNov1);
    atomicWrite(require('../dist/antigravity-cli').cliTokenPath(recoveryDir), agyNov15);
    const blocked = await sessions.parseCredentialBatch(agyNov15, 'agy', '正式AGY.json');
    const bk = blocked.items[0].key;
    await assert.rejects(sessions.installCredentialBatch(blocked, [bk], { [bk]: '正式AGY' }), /待写回/);
    assert.deepEqual(store.listProfiles('agy'), ['backup-1']);
  } finally { tempCreds.releaseTemporaryCredentials(recoveryDir); }
});

test('encrypted Codex backups restore independent grants and keep member and workspace boundaries', async () => {
  const profiles = new Map([
    ['Office', auth('team', 'alice', 'grant-one')],
    ['Laptop', auth('team', 'alice', 'grant-two')],
    ['Other member', auth('team', 'bob', 'grant-one')],
    ['Other workspace', auth('personal', 'alice', 'grant-one')],
  ]);
  for (const [name, bytes] of profiles) put(name, bytes);
  const selected = [...profiles.keys()].map(profile => ({ agent: 'codex', profile }));
  const archive = await backup.exportBackup(selected, 'fixture-pass');
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const restored = await install(await backup.parseBackup(archive, 'fixture-pass'));
  assert.deepEqual(new Set(restored.imported), new Set(selected.map(({profile}) => 'codex/' + profile)));
  assert.deepEqual(restored.skipped, []);
  for (const [name, bytes] of profiles) {
    assert.deepEqual(readCredentialFile(path.join(store.profileDir('codex', name), 'auth.json')), bytes);
  }
});
