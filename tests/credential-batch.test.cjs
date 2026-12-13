const { createTestHome, readCredentialFile, jwt, accessToken } = require('./helpers/test-env.cjs');
const {test,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root = createTestHome('ags-batch-import-');
const store=require('../dist/store');
const batchImport=require('../dist/credential-import');
const {codexAgent}=require('../dist/agents/codex');
const {atomicWrite}=require('../dist/utils');
Object.defineProperty(codexAgent,'homeDir',{value:path.join(root,'live')});
const auth=(workspace,email=`${workspace}@example.test`,subject=workspace)=>Buffer.from(JSON.stringify({tokens:{access_token:'secret-access-fixture',refresh_token:'secret-refresh-fixture',account_id:workspace,id_token:jwt({email,sub:subject})}}));
const native=id=>JSON.parse(auth(id));
const document=value=>Buffer.from(JSON.stringify(value));
const put=(name,data)=>atomicWrite(path.join(store.profileDir('codex',name),'auth.json'),data);
const parse=(value,fileName,agent='codex')=>batchImport.parseCredentialBatch(Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value)),agent,fileName);
const namesFor=(batch,rename={})=>Object.fromEntries(batch.items.filter(x=>x.state==='ready').map(x=>[x.key,rename[x.profile]||x.profile]));
const commit=(batch,names=namesFor(batch))=>batchImport.installCredentialBatch(batch,Object.keys(names),names);
beforeEach(()=>{fs.rmSync(store.STORE_DIR,{recursive:true,force:true});fs.rmSync(codexAgent.homeDir,{recursive:true,force:true});});

test('a single document derives editable names from filename and identity, without exposing credentials',async()=>{
  const single=await parse(auth('work'),'工作主力.json');
  assert.equal(single.items[0].profile,'工作主力');
  const generic=await parse(auth('alice'),'auth (1).json');
  assert.equal(generic.items[0].profile,'alice');
  const batch=await parse([{name:'../../escape',...JSON.parse(auth('one','alice@example.test'))},JSON.parse(auth('two','alice@other.test'))]);
  assert.deepEqual(batch.items.map(x=>x.profile),['alice','alice (2)']);
  assert.equal(new Set(batch.items.map(x=>x.key)).size,2);
  assert.doesNotMatch(JSON.stringify(batch.items),/secret-access|secret-refresh|id_token/);
});

test('names are validated in the main process and cannot bypass identity-based deduplication',async()=>{
  const batch=await parse([JSON.parse(auth('a')),JSON.parse(auth('b'))]);
  for(const value of ['../escape','a/b','a\\b','',null,'a\n'])await assert.rejects(commit(batch,{[batch.items[0].key]:value}),/名称/);
  await assert.rejects(commit(batch,{[batch.items[0].key]:'same',[batch.items[1].key]:'same'}),/重复/);
  await assert.rejects(batchImport.installCredentialBatch(batch,['unknown'],{unknown:'x'}),/有效/);
  await assert.rejects(batchImport.installCredentialBatch(batch,[batch.items[0].key],{}),/填写/);
  assert.deepEqual(store.listProfiles('codex'),[]);
  assert.equal((await commit(batch)).imported.length,2);
  const again=await commit(batch,{[batch.items[0].key]:'另一名称'});
  assert.deepEqual(again.imported,[]);assert.equal(again.skipped.length,1);
});

test('late name collision rolls back only this batch, then permits retry with a corrected name',async()=>{
  const batch=await parse([JSON.parse(auth('a')),JSON.parse(auth('b'))]);
  put('冲突',auth('other'));
  await assert.rejects(commit(batch,{[batch.items[0].key]:'可用',[batch.items[1].key]:'冲突'}),/已被使用/);
  assert.deepEqual(store.listProfiles('codex'),['冲突']);
  const result=await commit(batch,{[batch.items[0].key]:'可用',[batch.items[1].key]:'改好了'});
  assert.deepEqual(result.imported,['codex/可用','codex/改好了']);
});

test('unknown exporters: nested wrappers, JSON strings, object maps and extra metadata are accepted',async()=>{
  const batch=await parse(document({version:99,statistics:{total:3},data:{accounts:{
    '工作':{credentials:JSON.stringify(native('work')),notes:'ignored'},
    '备用':{label:'单独命名',payload:{auth_json:JSON.stringify(JSON.stringify(native('spare')))}},
    '另一个':{vendorContainer:{...native('third'),arbitraryMetadata:{secret:'discard'}}},
  }}}));
  assert.deepEqual(batch.items.map(x=>x.state),['ready','ready','ready']);
  assert.deepEqual(batch.items.map(x=>x.profile),['工作','单独命名','另一个']);
  assert.equal((await commit(batch)).imported.length,3);
  assert.doesNotMatch(JSON.stringify(batch.items),/secret-access|secret-refresh|arbitraryMetadata|discard/);
  assert.deepEqual(JSON.parse(readCredentialFile(path.join(store.profileDir('codex','另一个'),'auth.json'))),native('third'));
});

test('snake_case and camelCase flat OAuth records keep tokens intact and discard exporter fields',async()=>{
  const tokens=native('alias').tokens;
  const batch=await parse(document([{nickname:'兼容命名',accessToken:tokens.access_token,refreshToken:tokens.refresh_token,idToken:tokens.id_token,accountId:tokens.account_id,
    expiresIn:3600,remark:'discard',apiBase:'https://untrusted.example',config:{model:'discard'}}]));
  assert.equal(batch.items[0].state,'ready');
  await commit(batch);
  assert.deepEqual(JSON.parse(readCredentialFile(path.join(store.profileDir('codex','兼容命名'),'auth.json'))),{tokens});
});

test('only allowlisted auth fields persist; optional nulls and BOM do not prevent import',async()=>{
  const value={...native('clean'),OPENAI_API_KEY:null,auth_mode:'chatgpt',last_refresh:'2026-11-10T00:00:00Z',admin:true,
    config:{model:'discard'},logs:[native('old')],tokens:{...native('clean').tokens,extra_secret:'discard',email:null}};
  const batch=await parse(Buffer.from('\uFEFF'+JSON.stringify(value)));
  assert.equal(batch.items.length,1);await commit(batch);
  const saved=JSON.parse(readCredentialFile(path.join(store.profileDir('codex',batch.items[0].profile),'auth.json')));
  assert.deepEqual(saved,{tokens:native('clean').tokens,auth_mode:'chatgpt',last_refresh:value.last_refresh});
});

test('incomplete records never borrow tokens from siblings or parents, conflicting aliases are rejected',async()=>{
  const batch=await parse(document([
    {credentials:{access_token:'access-only'},refresh_token:'parent-refresh'},
    {access_token:'access-only'}, {refresh_token:'refresh-only'},
    {tokens:{...native('conflict').tokens,refreshToken:'different-generation'}},
    {tokens:native('types').tokens,OPENAI_API_KEY:'another-auth'},
    {tokens:{...native('badtype').tokens,access_token:123}},
    native('valid'),
  ]));
  assert.deepEqual(batch.items.map(x=>x.state),['error','error','error','error','error','error','ready']);
  assert.doesNotMatch(JSON.stringify(batch.items),/access-only|parent-refresh|different-generation|another-auth/);
  assert.equal((await commit(batch)).imported.length,1);
});

test('metadata and cached credential histories are not mistaken for new accounts',async()=>{
  const batch=await parse(document({logs:[native('history')],cache:native('cached'),metadata:{credentials:native('meta')},arbitraryWrapper:{accounts:[native('current')]}}));
  assert.equal(batch.items.length,1);assert.equal(batch.items[0].email,'current@example.test');
});

test('oversized and deeply nested documents fail safely without partial installation',async()=>{
  const {parseCredentialDocument}=require('../dist/credential-document');
  assert.throws(()=>parseCredentialDocument(Buffer.alloc(32*1024*1024+1)),/32 MB/);
  assert.throws(()=>parseCredentialDocument(Buffer.from(JSON.stringify(Array.from({length:201},()=>native('many')))),'codex'),/200/);
  let deep=native('deep');for(let i=0;i<26;i++)deep={data:deep};
  assert.throws(()=>parseCredentialDocument(Buffer.from(JSON.stringify(deep)),'codex'),/复杂/);
  const batch=await parse(document([{tokens:{...native('large').tokens,access_token:'x'.repeat(1024*1024+1)}},native('small')]));
  assert.deepEqual(batch.items.map(x=>x.state),['error','ready']);assert.match(batch.items[0].error,/1 MB/);
  assert.deepEqual(store.listProfiles('codex'),[]);
});

test('Antigravity credential fields survive extraction; selected platform is enforced',async()=>{
  const agy=await parse(document({token:{access_token:'a',refresh_token:'r',expiry:'2026-12-01'},auth_method:'oauth',junk:'remove'}),undefined,'agy');
  assert.equal(agy.items[0].state,'ready');
  const agyConsumer=await parse(document({auth_method:'consumer',id_token_email:'consumer@example.test',token:{access_token:'a2',refresh_token:'r2'}}),undefined,'agy');
  assert.equal(agyConsumer.items[0].state,'ready');
  assert.equal(JSON.parse(agyConsumer.parsed.groups.get(agyConsumer.items[0].key).get('jetski-standalone-oauth-token')).id_token_email,'consumer@example.test');
  const { parseNativeToken } = require('../dist/antigravity-native');
  const wrappedFlat = await parse(document({
    code: null, message: null,
    data: {
      task_id: '01a2550f-test', task_type: 'ANTIGRAVITY', status: 'SUCCEEDED',
      auth: {
        email: 'wrapped-flat@example.test', scope: 'openid email',
        client_id: 'synthetic-client.apps.googleusercontent.com',
        created_at: 1796723447, expires_in: 3599, token_type: 'Bearer',
        access_token: 'ya29.a0SyntheticWrappedFlatAccessToken123456',
        refresh_token: '1//0eSyntheticWrappedFlatRefreshToken123456',
      },
    },
  }), undefined, 'agy');
  assert.equal(wrappedFlat.items[0].state, 'ready');
  assert.equal(wrappedFlat.items[0].email, 'wrapped-flat@example.test');
  assert.equal(wrappedFlat.items[0].profile, 'wrapped-flat');
  const normalizedAgy = parseNativeToken(wrappedFlat.parsed.groups.get(wrappedFlat.items[0].key).get('jetski-standalone-oauth-token'));
  assert.equal(normalizedAgy.auth_method, 'consumer');
  assert.equal(normalizedAgy.id_token_email, 'wrapped-flat@example.test');
  assert.equal(normalizedAgy.token.refresh_token, '1//0eSyntheticWrappedFlatRefreshToken123456');
  assert.equal(normalizedAgy.token.expiry, new Date((1796723447 + 3599) * 1000).toISOString());
  const wrongTab = await parse(document({ data: { auth: { email: 'wrapped-flat@example.test', access_token: 'ya29.a0Synthetic', refresh_token: '1//0eSynthetic' } } }), undefined, 'codex');
  assert.equal(wrongTab.items[0].state, 'error');
  assert.match(wrongTab.items[0].error, /Antigravity.*切换平台/);
  const caseBatch=await parse([JSON.parse(auth('c1','Alice@example.test')),JSON.parse(auth('c2','alice@other.test'))]);
  assert.deepEqual(caseBatch.items.map(x=>x.profile),['Alice','alice (2)']);
  const retired = { data: { claudeAiOauth: { accessToken: 'a', refreshToken: 'r' } } };
  for (const platform of ['codex', 'agy']) {
    const wrong = await parse(retired, undefined, platform);
    assert.equal(wrong.items[0].state, 'error');
    assert.equal(wrong.parsed.groups.size, 0);
  }
});

test('API keys stay native; flat records with a conflicting platform and browser-only sessions are rejected',async()=>{
  const key=await parse(document({OPENAI_API_KEY:'fake-api-key',config:{model:'discard'}}));
  assert.equal(key.items[0].state,'ready');await commit(key);
  assert.deepEqual(JSON.parse(readCredentialFile(path.join(store.profileDir('codex',key.items[0].profile),'auth.json'))),{OPENAI_API_KEY:'fake-api-key'});
  const cases=await parse(document([{type:'claude',...native('foreign').tokens},{accessToken:'browser-only'},{cookie:'session-cookie',user:{email:'web@example.test'}}, {...native('valid'),last_refresh:'invalid-date'}]));
  assert.deepEqual(cases.items.map(x=>x.state),['error','error','error','ready']);
  const files=cases.parsed.groups.get(cases.items[3].key);assert.equal(JSON.parse(files.get('auth.json')).last_refresh,undefined);
});

test('concatenated native Codex records preserve OAuth source, login owner and timestamp precision on disk',async()=>{
  const first={auth_mode:'chatgpt',OPENAI_API_KEY:null,...native('source-a'),last_refresh:'2026-11-06T09:09:09.987210Z'};
  first.tokens.oauth_provenance={issuer:'https://auth.openai.com',client_id:'fixture-client',unrelated:'discard'};
  first.tokens.login_owner_id='fixture-login-owner';
  const second={auth_mode:'chatgpt',...native('source-b')};
  const batch=await parse(Buffer.from(JSON.stringify(first,null,2)+'\n'+JSON.stringify(second,null,2)),'concat.json');
  assert.deepEqual(batch.items.map(x=>x.state),['ready','ready']);
  await commit(batch);
  const saved=JSON.parse(readCredentialFile(path.join(store.profileDir('codex',batch.items[0].profile),'auth.json')));
  const {unrelated,...provenance}=first.tokens.oauth_provenance;
  assert.deepEqual(saved,{auth_mode:first.auth_mode,tokens:{...first.tokens,oauth_provenance:provenance},last_refresh:first.last_refresh});
  assert.equal(saved.tokens.refresh_token,first.tokens.refresh_token);
  assert.doesNotMatch(JSON.stringify(batch.items),/fixture-client|fixture-login-owner|secret-refresh/);
});

test('conflicting OAuth provenance, invalid login type and malformed token containers do not contaminate good records',async()=>{
 const base=native('ambiguous');
 const batch=await parse(document([
   {...base,tokens:{...base.tokens,oauth_provenance:{issuer:'https://auth.example.test',client_id:'one'},oauthProvenance:{issuer:'https://auth.example.test',clientId:'two'}}},
   {...base,auth_mode:'chatgptAuthTokens'},
   {tokens:42},
   native('good-record'),
 ]));
 assert.deepEqual(batch.items.map(x=>x.state),['error','error','error','ready']);
});

test('large JSONC documents use the worker and retain installable bytes; malformed documents fail', async () => {
  const large = { ...JSON.parse(auth('large')), logs: 'x'.repeat(300 * 1024) };
  const batch = await parse(Buffer.from(JSON.stringify(large) + '\n// fixture'), 'valid.jsonc');
  assert.deepEqual(batch.items.map(item => item.state), ['ready']);
  await commit(batch);
  assert.equal(codexAgent.identity(store.profileDir('codex', 'valid')).email, 'large@example.test');
  await assert.rejects(parse(Buffer.from(' '.repeat(300 * 1024) + '{')), /JSON/);
});

test('third-party flat Codex tasks, AT-less Antigravity records, SDK timestamps, Base64 keyring wrappers, failed tasks and internal claim conflicts behave deterministically', async () => {
  const { parseNativeToken } = require('../dist/antigravity-native');
  // 1. Codex flat task JSON without id_token or top-level account_id backfills both from access_token JWT
  const codexTask = await parse(document({
    data: {
      task_type: 'CODEX', status: 'SUCCEEDED',
      auth: {
        email: 'flat-codex@example.test',
        access_token: accessToken('ws-team-9', 'user-sub-9', 'flat-codex@example.test', '08'),
        refresh_token: 'rt.1.SyntheticCodexFlatTask--KeepDoubleDash_99',
      },
    },
  }), undefined, 'codex');
  assert.equal(codexTask.items[0].state, 'ready');
  assert.equal(codexTask.items[0].email, 'flat-codex@example.test');
  await commit(codexTask);
  const savedCodex = JSON.parse(readCredentialFile(path.join(store.profileDir('codex', 'flat-codex'), 'auth.json')));
  assert.equal(savedCodex.tokens.account_id, 'ws-team-9');
  assert.equal(typeof savedCodex.tokens.id_token, 'string');
  assert.equal(codexAgent.identity(store.profileDir('codex', 'flat-codex')).id, 'ws-team-9:user-sub-9');

  // 2. Antigravity email + 1// without access_token + numeric SDK timestamps (expiry_date ms, expires_at sec) + go-keyring-base64
  const expiryMs = 1796727046000;
  const agyBatch = await parse(document([
    { email: 'no-at@example.test', access_token: null, refresh_token: '1//0eSyntheticNoAtToken', expiry_date: expiryMs },
    { id_token: jwt({ email: 'jwt-only@example.test', sub: 'g-1' }), refresh_token: '1//0eSyntheticJwtOnly', expires_at: 1796727046 },
  ]), undefined, 'agy');
  assert.deepEqual(agyBatch.items.map(x => [x.state, x.email]), [
    ['ready', 'no-at@example.test'],
    ['ready', 'jwt-only@example.test'],
  ]);
  const parsedFirst = parseNativeToken(agyBatch.parsed.groups.get(agyBatch.items[0].key).get('jetski-standalone-oauth-token'));
  assert.equal(parsedFirst.token.access_token, undefined);
  assert.equal(parsedFirst.token.expiry, new Date(expiryMs).toISOString());
  const keyringPayload = 'go-keyring-base64:' + Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'keyring@example.test', token: { refresh_token: '1//0eKeyringWrap' },
  })).toString('base64');
  const keyringParsed = await parse(Buffer.from(keyringPayload), undefined, 'agy');
  assert.equal(keyringParsed.items[0].state, 'ready');
  assert.equal(keyringParsed.items[0].email, 'keyring@example.test');

  // 3. Anti-splicing conflict checks & failed task wrapper diagnostics
  const conflicts = await parse(document([
    { email: 'spoof@example.test', access_token: accessToken('ws-1', 'sub-1', 'real@example.test', '01'), refresh_token: 'rt_conflict1' },
    { account_id: 'ws-wrong', access_token: accessToken('ws-real', 'sub-2', 'two@example.test', '01'), refresh_token: 'rt_conflict2' },
    { data: { status: 'FAILED', error_message: 'invalid_grant', auth: null } },
    { refresh_token: 'rt.1.OnlyCodexRtInMixedBatch' },
  ]), undefined, 'codex');
  assert.deepEqual(conflicts.items.map(x => x.state), ['error', 'error', 'error', 'error']);
  assert.match(conflicts.items[0].error, /邮箱或工作区声明冲突/);
  assert.match(conflicts.items[1].error, /邮箱或工作区声明冲突/);
  assert.match(conflicts.items[2].error, /FAILED.*invalid_grant/);
  assert.match(conflicts.items[3].error, /仅含 Codex 续期 Token/);

  const agyConflict = await parse(document({
    email: 'wrong@example.test', id_token: jwt({ email: 'actual@example.test' }), refresh_token: '1//0eConflict',
  }), undefined, 'agy');
  assert.equal(agyConflict.items[0].state, 'error');
  assert.match(agyConflict.items[0].error, /邮箱或身份声明冲突/);
});

test('multi-agent ecosystem formats (Codex 0.172+/v1.JWT/Codex2API, Antigravity multi-line keyring/IDE/Gemini CLI/OpenCode/CLIProxyAPI/Manager) parse cleanly with zero cross-rule interference', async () => {
  const { parseNativeToken } = require('../dist/antigravity-native');
  const { jwtInfo } = require('../dist/utils');

  // 1. Multi-line go-keyring-base64 (with '=' and '==' padding on line 1) must decode ALL lines and fail closed if any line is corrupt
  const mkKeyring = (email, padExtra = '') => 'go-keyring-base64:' + Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: email,
    token: { refresh_token: `1//0eMultiKeyring_${email.split('@')[0]}${padExtra}` },
  })).toString('base64');
  const threeLines = [mkKeyring('kr1@example.test', 'A'), mkKeyring('kr2@example.test', 'AB'), mkKeyring('kr3@example.test', 'ABC')].join('\n');
  const multiKeyring = await parse(Buffer.from(threeLines), undefined, 'agy');
  assert.deepEqual(multiKeyring.items.map(x => [x.state, x.email]), [
    ['ready', 'kr1@example.test'], ['ready', 'kr2@example.test'], ['ready', 'kr3@example.test'],
  ]);
  await assert.rejects(parse(Buffer.from(mkKeyring('kr1@example.test') + '\ngo-keyring-base64:not-json===')), /JSON/);
  // JSON array of go-keyring-base64 strings must not collide with outer multi-line unwrapping
  const arrayKeyring = await parse(Buffer.from('[\n  ' + JSON.stringify(mkKeyring('arr1@example.test')) + ',\n  ' + JSON.stringify(mkKeyring('arr2@example.test')) + '\n]'), undefined, 'agy');
  assert.deepEqual(arrayKeyring.items.map(x => [x.state, x.email]), [['ready', 'arr1@example.test'], ['ready', 'arr2@example.test']]);

  // 2. OpenAI 4-segment v1.eyJ... access_token, case-insensitive auth_mode -> canonical lowercase, and flat { access_token, rt / token }
  const expSec = 1796800000;
  const v1Access = 'v1.' + jwt({
    sub: 'sub-v1-user', exp: expSec,
    'https://api.openai.com/profile': { email: 'v1user@example.test' },
    'https://api.openai.com/auth': { chatgpt_account_id: 'ws-v1', chatgpt_plan_type: 'Pro' },
  });
  assert.equal(jwtInfo(v1Access).exp, expSec);
  const codexEcosystem = await parse(document([
    { auth_mode: 'ChatGPT', access_token: v1Access, rt: 'rt-0123456789abcdefghijklmnopqrstuvwxyzABCDEF', remark: 'Codex主力' },
    { authMode: 'CHATGPT', accessToken: 'v1.' + accessToken('ws-v2', 'sub-v2', 'v2@example.test', '02'), token: 'rt.1.ScalarTokenCodex_02', nickname: '优先昵称', remark: '被忽略备注' },
    { OPENAI_API_KEY: 'sk-proj-syntheticApiKey1234567890', auth_mode: 'APIKEY' },
  ]), undefined, 'codex');
  assert.deepEqual(codexEcosystem.items.map(x => [x.state, x.profile]), [
    ['ready', 'Codex主力'], ['ready', '优先昵称'], ['ready', 'codex-账号'],
  ]);
  await commit(codexEcosystem);
  const savedV1 = JSON.parse(readCredentialFile(path.join(store.profileDir('codex', 'Codex主力'), 'auth.json')));
  assert.equal(savedV1.auth_mode, 'chatgpt');
  assert.equal(savedV1.tokens.account_id, 'ws-v1');
  assert.equal(codexAgent.identity(store.profileDir('codex', 'Codex主力')).email, 'v1user@example.test');
  const savedApiKey = JSON.parse(readCredentialFile(path.join(store.profileDir('codex', 'codex-账号'), 'auth.json')));
  assert.equal(savedApiKey.auth_mode, 'apikey');

  // 3. Antigravity ecosystem: IDE *oauthToken, singular wrappers vs user map keys, Gemini CLI, OpenCode v3 pipe suffix, CLIProxyAPI/CC Switch expiry, Manager/Cockpit { rt, token, remark }
  const tsMs = 1765400000000;
  const agyEcosystem = await parse(document([
    { 'antigravityUnifiedStateSync.oauthToken': mkKeyring('ide-sync@example.test') },
    { account: { email: 'singular-acc@example.test', refresh_token: '1//04SingularAccToken' } },
    { user: { profile: { email: 'singular-user@example.test', rt: '1//04SingularUserToken' } } },
    { accounts: { '美区工作': { email: 'map-work@example.test', rt: '1//04MapWorkToken', notes: 'memo-never-becomes-name' } } },
    {
      platform: 'gemini', access_token: 'ya29.a0GeminiCliAccess', refresh_token: '1//04GeminiCliRefresh',
      id_token: jwt({ email: 'geminicli@example.test', sub: 'g-cli-1' }), expiry_date: 1796727046000,
    },
    {
      version: 3,
      accounts: [
        { email: 'opencode1@example.test', refreshToken: '1//04OpenCodeProj_1|my-gcp-project-123|managed-proj-456', addedAt: tsMs },
        { email: 'opencode2@example.test', refreshToken: '1//04OpenCodeProj_2||managed-only-789' },
      ],
    },
    { type: 'antigravity', email: 'cliproxy@example.test', access_token: 'ya29.cp', refresh_token: '1//0eCliProxyIso', expired: '2026-12-11T15:53:19Z' },
    { type: 'antigravity', email: 'ccbool@example.test', access_token: 'ya29.cc1', refresh_token: '1//0eCcBoolFlag', timestamp: tsMs, expires_in: 3599, expired: false },
    { type: 'antigravity', email: 'ccint@example.test', access_token: 'ya29.cc2', refresh_token: '1//0eCcIntFlag', expired: 1 },
    { type: 'antigravity', email: 'cctsonly@example.test', access_token: 'ya29.cc3', refresh_token: '1//0eCcTsOnly', timestamp: tsMs },
    { email: 'mgr@example.test', rt: '1//04MgrRtToken', remark: 'Manager备注' },
    { email: 'cockpit@example.test', token: '1//04CockpitScalarToken', remark: '1234' },
    { token: 'csrf-outer-wrapper-ignored', data: { email: 'under-csrf@example.test', token: '1//04InnerScalarToken', remark: '穿透外层token' } },
    { id_token_email: 'double-enc@example.test', token: JSON.stringify({ access_token: 'ya29.dbl', refresh_token: '1//04DoubleEncodedObj' }) },
  ]), undefined, 'agy');

  assert.deepEqual(agyEcosystem.items.map(x => [x.state, x.profile, x.email]), [
    ['ready', 'ide-sync', 'ide-sync@example.test'],
    ['ready', 'singular-acc', 'singular-acc@example.test'],
    ['ready', 'singular-user', 'singular-user@example.test'],
    ['ready', '美区工作', 'map-work@example.test'],
    ['ready', 'geminicli', 'geminicli@example.test'],
    ['ready', 'opencode1', 'opencode1@example.test'],
    ['ready', 'opencode2', 'opencode2@example.test'],
    ['ready', 'cliproxy', 'cliproxy@example.test'],
    ['ready', 'ccbool', 'ccbool@example.test'],
    ['ready', 'ccint', 'ccint@example.test'],
    ['ready', 'cctsonly', 'cctsonly@example.test'],
    ['ready', 'Manager备注', 'mgr@example.test'],
    ['ready', 'cockpit', 'cockpit@example.test'],
    ['ready', '穿透外层token', 'under-csrf@example.test'],
    ['ready', 'double-enc', 'double-enc@example.test'],
  ]);

  const byEmail = Object.fromEntries(agyEcosystem.items.map(item => [
    item.email,
    parseNativeToken(agyEcosystem.parsed.groups.get(item.key).get('jetski-standalone-oauth-token')),
  ]));
  assert.equal(byEmail['opencode1@example.test'].token.refresh_token, '1//04OpenCodeProj_1');
  assert.equal(byEmail['opencode2@example.test'].token.refresh_token, '1//04OpenCodeProj_2');
  assert.equal(byEmail['cliproxy@example.test'].token.expiry, '2026-12-11T15:53:19Z');
  assert.equal(byEmail['ccbool@example.test'].token.expiry, new Date(tsMs + 3599 * 1000).toISOString());
  assert.equal(byEmail['ccint@example.test'].token.expiry, undefined);
  assert.equal(byEmail['cctsonly@example.test'].token.expiry, undefined);
  assert.equal(byEmail['cockpit@example.test'].token.refresh_token, '1//04CockpitScalarToken');
  assert.equal(byEmail['under-csrf@example.test'].token.refresh_token, '1//04InnerScalarToken');
  assert.equal(byEmail['double-enc@example.test'].token.refresh_token, '1//04DoubleEncodedObj');

  // 4. Adversarial conflict guards: rt vs token mismatch, accidental '1//a|1//b' join inside JSON string, and bare { rt: 'rt_...' } in mixed batch
  const agyGuards = await parse(document([
    { email: 'mismatch@example.test', rt: '1//04TokenOne', token: '1//04TokenTwo' },
    { email: 'badpipe@example.test', refreshToken: '1//04AccOne|1//04AccTwo' },
  ]), undefined, 'agy');
  assert.deepEqual(agyGuards.items.map(x => x.state), ['error', 'error']);
  assert.match(agyGuards.items[0].error, /冲突的凭据字段/);
  assert.match(agyGuards.items[1].error, /格式无效/);
});
