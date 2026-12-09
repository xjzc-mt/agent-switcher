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
