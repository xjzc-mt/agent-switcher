const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { spawnSync, spawn } = require('node:child_process');
const { parse } = require('smol-toml');
const { createTestHome, mockIdleClients, readCredentialFile } = require('./helpers/test-env.cjs');
const root = createTestHome('ags-test-relay-');
mockIdleClients();
const accounts = require('../dist/accounts');
const { codexAgent: agent } = require('../dist/agents/codex');
const store = require('../dist/store');
const utils = require('../dist/utils');
const backup = require('../dist/backup');
const imports = require('../dist/credential-import');
const relay = require('../dist/codex-relay');
const policy = require('../renderer/account-policy.js');
const { scanRelayUsage, scanRelayUsageCached, refreshRelayUsageAsync, resetRelayUsageMemoryCache, formatCompactTokens, lookupModelPrice } = require('../dist/codex-relay-usage');
const { initializeDiagnostics, exportDiagnostics } = require('../dist/diagnostics');
const live = file => path.join(agent.homeDir, file);
const pool = name => path.join(store.profileDir('codex', name), 'auth.json');
const saved = name => JSON.parse(readCredentialFile(pool(name)));
const config = () => parse(fs.readFileSync(live('config.toml'), 'utf8'));
const draft = { base_url:'http://127.0.0.1:41944/Chat///', api_key:'sk-fixture-secret', name:'Alpha' };
const add = input => accounts.addRelayAccount({ ...draft, ...input });
const use = name => accounts.useAccount(agent, name);
const snapshot = name => accounts.dashboard()[0].profiles.find(p => p.name === name).meta.snapshot;
const official = { auth_mode:'chatgpt', tokens:{ access_token:'access', refresh_token:'refresh', email:'fixture@example.test' } };

beforeEach(() => {
  for (const key of ['OPENAI_API_KEY','CODEX_API_KEY','OPENAI_BASE_URL']) delete process.env[key];
  for (const dir of [agent.homeDir, store.STORE_DIR]) fs.rmSync(dir, { recursive:true, force:true });
  fs.mkdirSync(agent.homeDir);
  utils.atomicWrite(pool('Official'), JSON.stringify(official));
});

async function mockServer(t, handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('canonical endpoints, identity, masks, duplicate handling and encrypted backup recovery', async () => {
  assert.equal(relay.normalizeRelayBaseUrl(' HTTPS://EXAMPLE.TEST/Path/// '), 'https://example.test/Path');
  assert.equal(relay.normalizeRelayBaseUrl('http://127.0.0.1/'), 'http://127.0.0.1');
  for (const url of ['file:///tmp', 'ssh://server', 'https://me:pw@server', 'https://x/?', 'http://x#fragment','https://']) {
    assert.throws(() => relay.normalizeRelayBaseUrl(url));
  }
  assert.equal(relay.maskRelayApiKey('1234567890'), '1••••90');
  assert.equal(relay.maskRelayApiKey(draft.api_key), 'sk-••••cret');
  assert.equal(relay.maskRelayApiKey('ab'), '••••');
  await add({ starred_models:['gpt-5.4'], catalog_models:['custom'] });
  await assert.rejects(add({ name:'Duplicate', base_url:draft.base_url.slice(0,-3), api_key:' '+draft.api_key }), /已存在/);
  assert.equal((await add({ name:'', api_key:'another' })).profile, '127.0.0.1');
  assert.equal((await add({ name:'', api_key:'other' })).profile, '127.0.0.1 (2)');
  const original = saved('Alpha');
  assert.deepEqual(agent.identity(store.profileDir('codex','Alpha')), {id:'relay:'+utils.fingerprint(original.base_url+'\0'+draft.api_key)});
  const bytes = fs.readFileSync(pool('Alpha'));
  assert.ok(bytes.toString().startsWith('AGS-CREDENTIALS-1') && !bytes.includes(draft.api_key) && !bytes.includes(original.base_url));
  const encrypted = await backup.exportBackup([{agent:'codex',profile:'Alpha'}], 'local-password');
  assert.ok(!encrypted.includes(draft.api_key));
  await accounts.removeAccount(agent,'Alpha');
  const archive = await backup.parseBackup(encrypted,'local-password');
  await backup.installBackup(archive, ['codex/Alpha']);
  assert.deepEqual(saved('Alpha'),original);
  assert.doesNotMatch(JSON.stringify(accounts.dashboard()),/sk-fixture-secret/);
});

test('batch JSON defaults to hostname, deduplicates and updates stars by identity', async () => {
  const auth = relay.relayAuth(draft);
  const batch = await imports.parseCredentialBatch(Buffer.from(JSON.stringify([auth,auth,{...auth,api_key:'new-key'}])), 'codex');
  const ready = batch.items.filter(i => i.state === 'ready');
  assert.deepEqual(ready.map(r=>r.profile),['127.0.0.1','127.0.0.1 (2)']);
  await imports.installCredentialBatch(batch,ready.map(i=>i.key),Object.fromEntries(ready.map(i=>[i.key,i.profile])));
  const update = await imports.parseCredentialBatch(Buffer.from(JSON.stringify({...auth,starred_models:['updated']})),'codex');
  const [item] = update.items;
  assert.equal(item.state,'update');
  await imports.installCredentialBatch(update,[item.key],{[item.key]:item.profile});
  assert.deepEqual(saved('127.0.0.1').starred_models,['updated']);
  await assert.rejects(backup.parseCredentials(Buffer.from(JSON.stringify({...auth, ...official, auth_mode:'ags_relay'})),'codex'),/多种/);
  await assert.rejects(backup.parseCredentials(Buffer.from(JSON.stringify(auth)),'agy'),/Codex/);
});

const model = { slug:'gpt-5.5', display_name:'GPT-5.5', visibility:'hide', supported_in_api:false, supported_reasoning_levels:[],
  support_verbosity:true, shell_type:'shell_command', truncation_policy:{mode:'tokens',limit:10000},
  apply_patch_tool_type:'freeform', base_instructions:'test model', model_messages:null, priority:33, extra_field:'retained' };
const withModels = () => fs.writeFileSync(live('models_cache.json'),JSON.stringify({ models:[model] }));
const catalog = () => JSON.parse(fs.readFileSync(live('ags-relay-models.json'))).models;
const allFiles = () => ['config.toml','auth.json','ags-relay-models.json'].map(name => utils.readBuffer(live(name)));

test('OAuth ↔ starred ↔ unrestricted preserves unrelated TOML and restores user settings', async () => {
  const tables = '[model_providers.custom]\nbase_url = "http://127.0.0.1/custom"\n# keep\n[projects."/tmp"]\ntrust_level="trusted"\n[mcp_servers.one]\ncommand="tool"\n';
  const roots = '# user comment\napproval_policy="never"\nmodel = "initial" # original\nmodel_catalog_json="mine.json"\n' +
    'prompt="""\n[model_providers.ags_deadbeef]\nmodel = "ignore"\n"""\nitems = [\n  [1], [2]\n]\n';
  fs.writeFileSync(live('config.toml'),roots+tables+'[model_providers."ags_obsolete"]\nname="retired"\n');
  withModels();
  await use('Official');
  await add({ starred_models:['custom-x','gpt-5.5'] });
  await add({ name:'Beta', api_key:'beta-key' });
  await use('Alpha');
  const id = config().model_provider;
  assert.match(id,/^ags_[0-9a-f]{8}$/);
  assert.equal(id, 'ags_'+utils.fingerprint(agent.identity().id).slice(0,8));
  assert.equal(config().model_providers[id].name,'Alpha');
  assert.equal(config().model_providers[id].base_url,'http://127.0.0.1:41944/Chat');
  assert.equal(config().model,'custom-x');
  assert.ok(fs.readFileSync(live('config.toml'),'utf8').includes('# original'));
  assert.deepEqual(JSON.parse(fs.readFileSync(live('auth.json'))), {auth_mode:'apikey', OPENAI_API_KEY:draft.api_key});
  assert.deepEqual(catalog().map(m=>[m.slug,m.priority,m.visibility,m.prefer_websockets,m.extra_field]),[
    ['custom-x',0,'list',false,'retained'],['gpt-5.5',1,'list',false,'retained']]);
  assert.equal(accounts.dashboard()[0].active, 'Alpha');
  await use('Beta');
  assert.notEqual(config().model_provider,id);
  assert.equal(config().model,'initial');
  assert.equal(config().model_catalog_json,'mine.json');
  assert.ok(!fs.existsSync(live('ags-relay-models.json')));
  await use('Alpha');
  assert.equal(config().model_provider,id);
  await use('Official');
  assert.deepEqual(JSON.parse(fs.readFileSync(live('auth.json'))),official);
  assert.equal(fs.readFileSync(live('config.toml'),'utf8'),roots+tables);
  assert.ok(!fs.existsSync(live('ags-relay-models.json')));
});

test('missing template never emits a partial catalog and a manual provider can be saved or discarded', async t => {
  t.mock.method(agent,'findCodexBinary',()=>undefined);
  fs.writeFileSync(live('models_cache.json'),'{"models":[{"slug":"broken"}]}');
  const custom = '[model_providers.work]\nbase_url="http://127.0.0.1/Custom"\n';
  fs.writeFileSync(live('config.toml'),'model_provider = "work"\n'+custom);
  fs.writeFileSync(live('auth.json'),JSON.stringify({OPENAI_API_KEY:'external-fixture'}));
  assert.equal(accounts.dashboard()[0].status.relay.providerId,'work');
  assert.ok(accounts.switchBackupNotice(agent,'Official').saveByDefault);
  await assert.rejects(use('Official'),/保存后切换/);
  const rev = accounts.dashboard()[0].status.relay.revision;
  await assert.rejects(accounts.saveCurrentRelay('stale'));
  const savedProfile = await accounts.saveCurrentRelay(rev);
  await accounts.renameAccount(agent, savedProfile.profile, 'External');
  const switchedOfficial = await use('Official');
  assert.deepEqual(switchedOfficial.warnings, []);
  assert.match(switchedOfficial.notes?.[0] || '', /已更新本地凭据/);
  assert.equal(fs.readFileSync(live('config.toml'),'utf8'),custom);
  await add({ starred_models:['custom'] });
  await use('Alpha');
  assert.equal(config().model,'custom');
  assert.equal(config().model_catalog_json,undefined);
  assert.equal(allFiles()[2],null);
  await use('External');
  assert.equal(accounts.dashboard()[0].active,'External');
  assert.equal(config().model,undefined);
  await accounts.removeAccount(agent,'External',{logout:true});
  assert.equal(config().model_provider,undefined);
  assert.equal(allFiles()[1],null);
  fs.writeFileSync(live('config.toml'),'model_provider = "missing"');
  assert.equal(agent.switchSupport(),undefined);
  await assert.rejects(use('Official'),/--restore-config/);
});

test('an external env_key never borrows another login, even with key overrides', async t => {
  let hits = 0;
  const url = await mockServer(t,(_req,res)=>{hits++;res.end('[]');});
  const table = '[model_providers.other]\nbase_url="'+url+'"\nenv_key="CODEX_API_KEY"\n';
  process.env.CODEX_API_KEY = 'private-environment';
  fs.writeFileSync(live('config.toml'),'model_provider="other"\n'+table);
  fs.writeFileSync(live('auth.json'),JSON.stringify({OPENAI_API_KEY:'official-unrelated'}));
  const {status,active} = accounts.dashboard()[0];
  assert.equal(active,undefined);
  assert.equal(status.relay.needsKey,true);
  assert.ok(status.relay.envOverride && !JSON.stringify(status).includes('private-environment'));
  await accounts.refreshAccount(agent,undefined,true,'manual');
  assert.equal(hits,0);
  await assert.rejects(use('Official'),/保存后切换/);
  await accounts.useAccount(agent,'Official',{saveUnmanaged:true});
  const backupName = store.listProfiles('codex').find(name=>name.startsWith('backup-'));
  assert.equal(saved(backupName).OPENAI_API_KEY,'official-unrelated');
  assert.equal(fs.readFileSync(live('config.toml'),'utf8'),table);
});

test('a user-changed model survives leaving a relay and non-managed catalogs keep their own path', async () => {
  withModels();
  const original = 'model="mine" # user note\nmodel_catalog_json="private/ags-relay-models.json"\n';
  fs.writeFileSync(live('config.toml'),original);
  await add({starred_models:['selected','custom']});
  await use('Alpha');
  const updated = fs.readFileSync(live('config.toml'),'utf8').replace('model = "selected"','model = "custom"');
  fs.writeFileSync(live('config.toml'),updated);
  await use('Official');
  assert.equal(config().model,'custom');
  assert.doesNotMatch(fs.readFileSync(live('config.toml'),'utf8'),/# ags:/);
  assert.equal(config().model_catalog_json,'private/ags-relay-models.json');
  assert.ok(fs.readFileSync(live('config.toml'),'utf8').includes('# user note'));
});

test('switching relays selects the destination first star unless a user-selected model still matches', async () => {
  withModels();
  const stars = ['o3-pro','gpt-5.4'];
  await add({starred_models:stars});
  await add({name:'Beta',api_key:'second-key',starred_models:[...stars].reverse()});
  await use('Alpha');
  assert.equal(config().model,'o3-pro');
  await use('Beta');
  assert.equal(config().model,'gpt-5.4');
  await use('Alpha');
  assert.equal(config().model,'o3-pro');
  await use('Official');
  assert.equal(config().model,undefined);

  const user = 'model = "o3-pro" # my preference\n';
  fs.writeFileSync(live('config.toml'),user);
  await use('Alpha');
  await use('Beta');
  assert.equal(config().model,'o3-pro');
  await use('Official');
  assert.equal(fs.readFileSync(live('config.toml'),'utf8'),user);

  fs.writeFileSync(live('config.toml'),'model = "outside"\n');
  await use('Alpha');
  const file = live('config.toml');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('model = "o3-pro"','model = "gpt-5.4"'));
  await use('Beta');
  await use('Alpha');
  assert.equal(config().model,'gpt-5.4');
  await use('Official');
  assert.equal(config().model,'gpt-5.4');
});

test('all three files roll back on each interrupted write, including a failed active profile commit', async t => {
  withModels();
  await add({ starred_models:['gpt-5.5'] });
  await add({ name:'Other',api_key:'other',starred_models:['model-b'] });
  await use('Alpha');
  const original = allFiles();
  for (const file of [live('ags-relay-models.json'),live('config.toml'),live('auth.json'),path.join(store.STORE_DIR,'meta.json')]) {
    const rename = fs.renameSync;
    let once = true;
    const fail = t.mock.method(fs,'renameSync',(from,to)=>{
      if (to === file && once) { once = false; throw new Error('fixture disk failure'); }
      return rename(from,to);
    });
    await assert.rejects(use('Other'),/fixture disk failure/);
    fail.mock.restore();
    assert.deepEqual(allFiles(),original);
    assert.equal(accounts.activeProfile(agent),'Alpha');
  }
});

test('inline edits apply immediately, distinguish busy and idle clients and roll back a failed commit', async t => {
  withModels();
  await add({});
  await add({ name:'Other',api_key:'other' });
  await use('Alpha');
  const edit = patch => accounts.editRelayAccount('Alpha',{revision:snapshot('Alpha').relay.revision,...patch});
  await assert.rejects(edit({api_key:'other'}),/其他 API/);
  assert.equal((await edit({starred_models:['team']})).notice,undefined);
  assert.equal(catalog()[0].slug,'team');
  assert.equal((await edit({api_key:'new-secret'})).notice,'API 配置已更新');
  const prev = allFiles();
  const desktop = t.mock.method(require('../dist/clients'),'runningClients',async()=>['Codex']);
  const spare = await accounts.editRelayAccount('Other',{revision:snapshot('Other').relay.revision,starred_models:['other']});
  assert.equal(spare.notice,undefined);
  assert.equal(spare.warning,undefined);
  assert.deepEqual(saved('Other').starred_models,['other']);
  assert.deepEqual(allFiles(),prev);

  const updated = await edit({starred_models:['first','second']});
  assert.equal(updated.warning,undefined);
  assert.equal(updated.notice,'可见模型已更新，重启客户端后生效');
  assert.deepEqual(catalog().map(m=>m.slug),['first','second']);
  assert.equal(config().model,'first');
  assert.equal(config().model_catalog_json,live('ags-relay-models.json'));
  desktop.mock.restore();
  t.mock.method(agent,'sharedSessionIssue',async()=>'CLI');
  const base_url = 'http://127.0.0.1:45454/v1';
  assert.equal((await edit({api_key:'cli-key',base_url})).notice,'API 配置已更新，重启客户端后生效');
  assert.equal(config().model_providers[config().model_provider].base_url,base_url);
  assert.equal(JSON.parse(allFiles()[1]).OPENAI_API_KEY,'cli-key');

  const before = allFiles(), original = saved('Alpha');
  const rename = fs.renameSync;
  let failed = false;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===pool('Alpha') && !failed) { failed=true; throw new Error('pool full'); }
    return rename(from,to);
  });
  await assert.rejects(edit({api_key:'rollback',starred_models:[]}),/pool full/);
  assert.deepEqual(allFiles(),before);
  assert.deepEqual(saved('Alpha'),original);
  await edit({starred_models:[]});
  assert.equal(allFiles()[2],null);
  assert.equal(config().model_catalog_json,undefined);
});

test('a separate official login alongside a relay bearer is never overwritten by inline edits', async () => {
  await add({});
  fs.writeFileSync(live('auth.json'),JSON.stringify(official));
  fs.writeFileSync(live('config.toml'),`model_provider="external"
[model_providers.external]
base_url="${draft.base_url}"
experimental_bearer_token="${draft.api_key}"
`);
  const before = allFiles();
  const result = await accounts.editRelayAccount('Alpha',{revision:snapshot('Alpha').relay.revision,starred_models:['team']});
  assert.match(result.warning,/仍在使用旧登录.*应用新凭据/);
  assert.equal(result.notice,undefined);
  assert.deepEqual(saved('Alpha').starred_models,['team']);
  assert.deepEqual(allFiles(),before);
});

test('macOS Codex drain waits only for bundled binaries, buffers on exit and gives up quietly', async () => {
  const { drainMacCodexChildren } = require('../dist/macos-desktop');
  const cli = '/opt/homebrew/bin/codex\n/Applications/Codex.app/Contents/Resources/codex-helper';
  const samples = [binary,'/My Apps/Codex.app/Contents/Resources/codex',cli];
  const delays = [];
  const wait = async ms=>{delays.push(ms);};
  await drainMacCodexChildren(async()=>samples.shift(),wait);
  assert.equal(samples.length,0);
  assert.equal(delays.length,3);
  assert.equal(delays.pop(),250);
  assert.ok(delays.every(ms=>ms<=150));
  delays.length=0;
  await drainMacCodexChildren(async()=>{throw new Error('ps failed');},wait);
  assert.deepEqual(delays,[]);
  let count=0;
  await drainMacCodexChildren(async()=>{count++;return binary;},wait);
  assert.equal(count,16);
  assert.ok(!delays.includes(250));
});

const row = (type,payload) => JSON.stringify({type,payload})+'\n';
const meta = (provider,model) => row('session_meta',{model_provider:provider,model});
const turn = model => row('turn_context',{model});
const settings = (provider,model) => row('event_msg',{type:'thread_settings_applied',thread_settings:{model_provider_id:provider,model}});
const usage = (input_tokens,cached_input_tokens,output_tokens) => ({input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens:7});
const tokens = (total,last) => row('event_msg',{type:'token_count', info:{ total_token_usage:total,last_token_usage:last }});
function sessionFile(name, body) {
  const file = live('sessions/2026/12/15/'+name+'.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,body);
  return file;
}

test('rollout attribution, cumulative deltas, model pricing, fallback, incremental cache and deletion', t => {
  const provider='ags_a1b2c3d4', total=usage(1200,900,50);
  const file = sessionFile('one',meta(provider,'openai/GPT-5.4-20251111')+tokens(total,total)+tokens(total,total)+
    tokens(usage(500,200,30))+turn('anthropic/claude-sonnet-4-2025-10-01')+tokens(usage(2000,1500,100))+
    settings(provider,'custom')+tokens(null,usage(500,550,20))+'{broken');
  sessionFile('official',meta('openai','gpt-5')+tokens(usage(9900,0,10)));
  sessionFile('other',settings('work','unknown')+tokens(usage(100,50,30)));
  if (process.platform!=='win32') fs.symlinkSync(file,live('sessions/link.jsonl'));
  const scan = () => scanRelayUsage(agent.homeDir);
  const result=scan()(provider);
  assert.deepEqual([result.totalTokens,result.inputTokens,result.cachedInputTokens,result.outputTokens,result.cacheHitRate,result.unpricedTokens],
    [2620,2500,2000,120,80,520]);
  assert.equal(result.costUsd,(300*2.5+900*.25+50*15+200*3+600*.3+50*15)/1e6);
  assert.equal(result.value,'<$0.01');
  assert.equal(result.cacheTone,'');
  const read=t.mock.method(fs,'readSync');
  assert.equal(scan()('work').value,'—');
  assert.equal(read.mock.callCount(),0);
  fs.appendFileSync(file,'\n'+tokens(usage(22000,1600,100)));
  assert.equal(scan()(provider).cacheTone,'low');
  assert.ok(read.mock.callCount()>0);
  fs.rmSync(file);
  assert.equal(scan()(provider).totalTokens,0);
  assert.deepEqual([0,850,12400,850000,18400000,1240000000].map(formatCompactTokens),['—','850','12.4K','850K','18.4M','1.24B']);
});

const timed = (ms,type,payload) => JSON.stringify({timestamp:new Date(1700000000000+ms),type,payload})+'\n';
const start = ms => timed(ms,'event_msg',{type:'task_started'});
const record = (ms,out) => timed(ms,'token_usage_record',{usage:{output_tokens:out}});
const completed = (ms,type) => timed(ms,'event_msg',{type:'item_completed',item:{type}});
const response = (ms,type,role) => timed(ms,'response_item',{type,role});
const counted = (ms,out) => timed(ms,'event_msg',{type:'token_count',info:{total_token_usage:usage(100,20,out)}});
const stats = id => scanRelayUsage(agent.homeDir)(id);

test('moving a rollout into archived_sessions preserves totals and throughput without counting it twice', () => {
  const id = 'ags_archive';
  const file = sessionFile('moved',meta(id,'gpt-5.4')+start(0)+record(1000,50)+tokens(usage(1200,900,50)));
  sessionFile('active',meta(id,'custom')+tokens(usage(100,0,10)));
  const before = stats(id);
  assert.equal(before.totalTokens,1360);
  const archive = live('archived_sessions/moved.jsonl');
  fs.mkdirSync(path.dirname(archive));
  fs.renameSync(file,archive);
  assert.deepEqual(stats(id),before);
  fs.appendFileSync(archive,tokens(usage(1300,950,60)));
  assert.equal(stats(id).totalTokens,1470);
  fs.rmSync(archive);
  assert.equal(stats(id).totalTokens,110);
});

test('official turns advance the baseline but only relay deltas and samples count after a switch', () => {
  const id = 'ags_switch';
  const file = sessionFile('switch',meta('openai','gpt-5')+start(0)+response(100,'message','user')+
    turn('gpt-5.4')+record(500,300)+tokens(usage(5000,2000,300))+
    settings(id)+start(1000)+response(1500,'message','user')+record(3000,150)+tokens(usage(6200,2800,450)));
  const r = stats(id);
  assert.deepEqual([r.inputTokens,r.cachedInputTokens,r.outputTokens,r.tps],[1200,800,150,100]);
  assert.equal(r.costUsd,(400*2.5+800*.25+150*15)/1e6);
  assert.equal(stats('openai').totalTokens,0);
  fs.appendFileSync(file,settings('openai')+start(4000)+record(4500,300)+tokens(usage(9000,3000,750))+
    settings(id)+start(5000)+record(5500,50)+tokens(usage(9100,3020,800)));
  const after = stats(id);
  assert.deepEqual([after.inputTokens,after.cachedInputTokens,after.outputTokens,after.tps],[1300,820,200,100]);
});

test('per-response throughput excludes parallel tool time and never consumes the next step on delayed counts', () => {
  const id='ags_12345678';
  for (const modern of [true,false]) {
    const file = sessionFile('steps',meta(id,'gpt-5')+start(0)+response(100,'message','user')+completed(200,'UserMessage')+
      response(400,'reasoning')+response(650,'function_call')+(modern?record(700,40):'')+
      completed(2700,'CommandExecution')+counted(2750,40)+response(3000,'function_call_output')+
      completed(4500,'McpToolCall')+response(5000,'custom_tool_call_output')+
      response(5900,'message','assistant')+completed(6000,'AgentMessage')+(modern?record(6000,110):'')+
      counted(9400,150)+counted(9500,150));
    const r=stats(id);
    assert.equal(r.outputTokens,150);
    // Only the record timestamp (700) or last output (650) closes the first response.
    assert.equal(r.tps,modern?100:103);
    assert.equal(r.throughput,r.tps+' tok/s');
    assert.equal(r.throughputCompact,r.tps+' t/s');
    assert.equal(r.tpsTone,'');
    fs.rmSync(file);
  }
  sessionFile('legacy',settings(id,'custom')+start(0)+counted(1000,25)+start(2000)+counted(3000,60));
  assert.equal(stats(id).tps,30);
  assert.equal(stats(id).tpsTone,'');
  sessionFile('mixed',meta('mixed')+start(0)+record(500,40)+completed(2500,'PatchApply')+
    counted(2800,40)+response(3000,'local_shell_call_output')+response(4000,'web_search_call')+counted(6000,90));
  assert.equal(stats('mixed').tps,60);
});

test('latest 20 generations by timestamp across rollouts prefer long samples and fall back to short ones', () => {
  const id='ags_abcdef12';
  const none=stats(id);
  assert.deepEqual([none.tps,none.throughput,none.throughputCompact,none.tpsTone],[undefined,'—','—','']);
  const sample=(at,out,duration=1000)=>start(at-duration)+record(at,out);
  sessionFile('invalid',meta(id)+sample(1000,200,79)+sample(700000,1,600001)+record(701000,500));
  assert.equal(stats(id).tps,undefined);
  const short=sessionFile('short',meta(id)+sample(1000,80,80)+
    Array.from({length:20},(_,i)=>sample(100000+2000*i,1,150)).join(''));
  assert.equal(stats(id).throughput,'6.7 tok/s');
  assert.equal(stats(id).tpsTone,'low');
  fs.appendFileSync(short,sample(150000,100,149));
  const newer=sessionFile('a',settings(id,'other')+sample(44000,60)+sample(46000,60));
  sessionFile('z',meta(id)+sample(1000,900)+sample(3000,900)+
    Array.from({length:18},(_,i)=>sample(5000+2000*i,20)).join('')+settings('openai')+sample(50000,900));
  assert.equal(stats(id).tps,24);
  fs.rmSync(newer);
  assert.equal(stats(id).tps,108);
  assert.equal(stats('openai').tps,undefined);
  sessionFile('bounds',meta('slow')+sample(600000,20,600000)+settings('fast')+sample(601000,20,150));
  assert.equal(stats('slow').tps,0.1);
  assert.equal(stats('fast').tps,133);
  sessionFile('thresholds',start(0)+settings('first')+record(1000,60)+settings('second')+sample(2000,25));
  assert.equal(stats('first').tpsTone,'');
  assert.equal(stats('second').tpsTone,'');
  sessionFile('short-limit',meta('tiny')+sample(1000,1,80)+settings('kilo')+sample(2000,1000,1000));
  assert.equal(stats('tiny').tps,13);
  assert.deepEqual([stats('kilo').throughputCompact,stats('kilo').throughputTight],['1000 t/s','1.0K t/s']);
});

test('replacing a live key outside AGS never assigns the previous provider history to the new key', async () => {
  await add({});
  await use('Alpha');
  const original = config().model_provider;
  sessionFile('prior',meta(original,'gpt-5.4')+tokens(usage(100,5,10)));
  fs.writeFileSync(live('auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'independent'}));
  const current = accounts.dashboard()[0];
  assert.equal(current.active,undefined);
  assert.equal(current.status.relay.totalTokens,0);
  assert.equal(snapshot('Alpha').relay.totalTokens,110);
  assert.notEqual(current.status.relay.providerId,original);
});

test('compact token units carry only when rounding reaches the next unit', () => {
  assert.deepEqual([999,1000,999949,999950,999999,1000000,999949999,999950000,999999999,1000000000]
    .map(formatCompactTokens),['999','1K','999.9K','1M','1M','1M','999.9M','1B','1B','1B']);
});

test('relay prices prefer exact models and handle routed, dated and reordered slugs', () => {
  const cases = [
    [['gpt-5'],[1.25,.125,10]],
    [['gpt-5-mini'],[.25,.025,2]],
    [['gpt-5-nano'],[.05,.005,.4]],
    [['gpt-5.3-codex','gpt-5.3-codex-20260101-high'],[1.75,.175,14]],
    [['gpt-5.4','openai:gpt-5.4','gpt-5.4:thinking','openai/gpt-5-4','gpt-5.4-2026-01-01'],[2.5,.25,15]],
    [['gpt-5.4-mini'],[.75,.075,4.5]],
    [['gpt-6.3-astra',' [逆向] [渠道] OPENAI:GPT-6-3-ASTRA-260101-xhigh '],[8,.4,40]],
    [['claude-opus-4-6','claude-4.6-opus','claude-4-6-opus','[channel]claude-opus-4.6-thinking'],[5,.5,25]],
    [['claude-4.5-sonnet','claude-sonnet-4.5','claude-3.7-sonnet'],[3,.3,15]],
    [['claude-4.5-haiku','claude-haiku-4.5','claude-haiku-4-5'],[1,.1,5]],
    [['gemini-2-5-flash'],[.3,.03,2.5]],
    [['glm-5.3','glm-5-3'],[1.4,.26,4.4]],
    [['qwen3-coder-flash'],[.3,.06,1.5]],
    [['kimi-k2.7-code'],[.95,.19,4]],
    [['minimax-m4'],[.8,.05,3.1]],
    [['gpt-6.99-pro'],[30,30,180]],
    [['deepseek-v4-pro-custom'],[.66,.022,1.98]],
    [['qwen9-coder-flash'],[.3,.06,1.5]],
    [['doubao-seed-99'],[.25,.05,2]],
    [['grok-4-custom'],[3,.75,15]],
    [['unknown','private-custom-model','unlisted-custom','constructor','gpt-50'],undefined],
  ];
  for (const [names,price] of cases) {
    for (const name of names) assert.deepEqual(lookupModelPrice(name),price,name);
  }
});

test('price sync prefers providers, filters invalid and auxiliary entries and keeps differently priced snapshots', () => {
  const { extractModelPrices } = require('../scripts/sync-model-prices.cjs');
  const entry = (input,output,cache_read) => ({cost:{input,output,cache_read}});
  const same = entry(1,4,.125);
  const catalog = {
    zhipuai:{models:{glm:entry(8,9)}},
    zai:{models:{' GLM ':entry(.123456,1.23456,.012345)}},
    openai:{models:{
      'model-2025-11-01':same, 'model-20251101':same, 'model-251101':same, 'model-latest':same,
      'model-20251201':entry(1,4,.25), 'Model':same, freeInput:entry(0,1), noCache:entry(1,2,-1),
      zeroCache:entry(2,3,0), invalid:entry(-1,2), badOutput:entry(1,Infinity), missing:{},
      string:entry('1',2), zero:entry(1,0), 'text-embedding':same, 'gpt-image':same, 'live-translate':same,
    }},
    anthropic:{models:{model:entry(8,9)}},
    reseller:{models:{other:same}},
  };
  assert.deepEqual(extractModelPrices(catalog),{
    freeinput:[0,0,1], glm:[.1235,.0123,1.2346], model:[1,.125,4], 'model-20251201':[1,.25,4],
    nocache:[1,1,2], zerocache:[2,0,3],
  });
});

test('offline price sync writes sorted TypeScript to the requested path', () => {
  const file = path.join(root,'catalog.json'), out = path.join(root,'prices.ts');
  const entry = {cost:{input:2,output:8,cache_read:.5}};
  fs.writeFileSync(file,JSON.stringify({openai:{models:{Z:entry,a:entry}}}));
  const script = require.resolve('../scripts/sync-model-prices.cjs');
  const result = spawnSync(process.execPath,[script,'--file',file,'--out',out],{cwd:root,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const source = fs.readFileSync(out,'utf8');
  assert.match(source,/export const MODEL_PRICES_SYNCED_AT = '\d{4}-\d{2}-\d{2}'/);
  assert.match(source,/export const SYNCED_MODEL_PRICES: Readonly<Record<string, ModelPrice>>/);
  assert.match(source,/"a": \[2, 0.5, 8\],\n  "z": \[2, 0.5, 8\],/);
});

test('cache warning thresholds and dollar formatting', () => {
  const id='ags_00000001';
  for (const [n,c,tone] of [[19999,0,''],[20000,3000,''],[20000,0,'low'],[20000,10000,'']]) {
    sessionFile('rate',meta(id,'gpt-5')+tokens(usage(n,c,0)));
    assert.equal(scanRelayUsage(agent.homeDir)(id).cacheTone,tone);
  }
  sessionFile('large',meta(id,'o3-pro')+tokens(usage(64e6,0,0)));
  assert.equal(scanRelayUsage(agent.homeDir)(id).value,'$1.28k');
});

test('automatic, open, dashboard, CLI status and switch never probe. Explicit refresh persists only safe metadata', async t => {
  const requests = [];
  let code = 200;
  const url = await mockServer(t,(req,res)=>{
    requests.push([req.url, req.headers.authorization]);
    res.writeHead(code).end(JSON.stringify({models:[{slug:'private-model'},{name:'ignored\nmodel'},'private-model']}));
  });
  await add({ base_url:url+'/v1', name:'PrivateName', starred_models:[] });
  await use('PrivateName');
  for (const name of ['Spare1','Spare2']) await add({name,base_url:url+'/v1',api_key:'key-'+name});
  await require('../dist/settings').saveSettings({ showResetTimes:true, openPrivateLogin:true, liveRefreshInterval:'1m', spareRefreshInterval:'5m' });
  const dir = path.join(root,'diagnostics');
  initializeDiagnostics(dir,'0.1.7');
  const scan = source => accounts.refreshAccount(agent,'PrivateName',true,source);
  const deadlines = () => accounts.dashboard()[0].profiles.filter(p=>p.meta.snapshot?.relay)
    .map(p=>[p.name,Number.isFinite(p.refreshAt),Number.isFinite(p.hotRefreshAt)]).sort();
  assert.deepEqual(deadlines(),[['PrivateName',true,true],['Spare1',false,false],['Spare2',false,false]]);
  const status = accounts.dashboard()[0].status;
  assert.equal(status.relay.latencyMs,undefined);
  sessionFile('one',meta(status.relay.providerId,'gpt-5')+tokens(usage(100,25,15)));
  for (const trigger of ['automatic','on-open',undefined]) assert.equal((await scan(trigger)).relay.totalTokens,115);
  await use('Spare1');
  assert.deepEqual(deadlines(),[['PrivateName',false,false],['Spare1',true,true],['Spare2',false,false]]);
  await accounts.refreshAccount(agent,undefined,true,'on-open');
  await use('PrivateName');
  assert.equal(requests.length,0);
  assert.deepEqual(exportDiagnostics().operations,[]);
  assert.deepEqual(fs.readdirSync(dir),[]);
  for (const source of ['manual','tray']) {
    const r = await scan(source);
    assert.ok(r.relay.latencyMs>0);
    assert.deepEqual(saved('PrivateName').catalog_models,['private-model']);
    assert.equal(snapshot('PrivateName').relay.probedAt,r.relay.probedAt);
  }
  assert.deepEqual(requests,[
    ['/v1/models','Bearer '+draft.api_key],
    ['/v1/usage','Bearer '+draft.api_key],
    ['/api/usage/token/','Bearer '+draft.api_key],
    ['/v1/dashboard/billing/subscription','Bearer '+draft.api_key],
    ['/key/info','Bearer '+draft.api_key],
    ['/v1/models','Bearer '+draft.api_key],
  ]);
  code=401;
  const result = await scan('manual');
  assert.equal(result.relay.probeError,'密钥无效');
  assert.equal(policy.planInfo(result).key,'__relay__');
  assert.deepEqual(saved('PrivateName').catalog_models,['private-model']);
  assert.equal((await scan('automatic')).relay.probeError,'密钥无效');
  assert.equal(requests.length,7);
  assert.deepEqual(exportDiagnostics().operations.map(r=>[r.trigger,r.result]),
    [['manual','ok'],['tray','ok'],['manual','failed']]);
  const report = JSON.stringify(exportDiagnostics());
  assert.match(report,/"httpStatus":401/);
  for (const text of [report,...fs.readdirSync(dir).map(name=>fs.readFileSync(path.join(dir,name),'utf8')),
    fs.readFileSync(path.join(path.dirname(pool('PrivateName')),'_meta.json'),'utf8')]) {
    assert.doesNotMatch(text,/PrivateName|127\.0\.0\.1|https?:|private-model|sk-fixture-secret/);
  }
});

test('models requires a JSON object or array and HTML cannot pass the responses fallback', async t => {
  const url = 'https://fixture.invalid';
  t.mock.method(global,'fetch',(target,options)=>{
    const route = new URL(target).pathname.split('/')[1];
    if (route==='404' || route==='405') {
      if (options.method!=='POST') return new Response(null,{status:Number(route)});
      return new Response('{}',{headers:{'content-type':'Application/XHTML+XML'}});
    }
    if (route==='header') return new Response('[]',{headers:{'content-type':'Text/HTML; charset=utf-8'}});
    const bodies = {doc:'  <!DOCTYPE html>',html:' <HTML lang="en">',plain:'not json',scalar:'"hello"',empty:'',array:'[]',object:'{"data":[]}'};
    return new Response(bodies[route]);
  });
  for (const route of ['404','405','header','doc','html','plain','scalar','empty','array','object']) {
    const result = await relay.probeCodexRelay(url+'/'+route,draft.api_key);
    if (route==='array' || route==='object') {
      assert.equal(result.ok,true);
      assert.equal(result.detail,'接口连通（未返回模型列表，将保持客户端默认）');
    } else {
      assert.equal(result.ok,false,route);
      assert.equal(result.probeError,'地址异常');
      assert.equal(result.detail,['plain','scalar','empty'].includes(route)
        ? '接口返回了非 JSON 内容，请检查 API 地址是否正确' : '接口返回了网页而非 JSON，请检查地址末尾是否漏填 /v1');
    }
  }
});

test('bounded probe rejects redirects, oversized replies, timeouts and distinguishes status codes', async t => {
  let redirects=0, posts=0, inFlight=0, peak=0;
  const sink = await mockServer(t,(_req,res)=>{redirects++;res.end();});
  const url = await mockServer(t,async(req,res)=>{
    const [,route] = req.url.split('/');
    if (req.method==='POST') {
      let body='';for await(const chunk of req) body+=chunk;
      assert.equal(body,'{"model":""}');
      assert.equal(req.url,'/'+route+'/responses');
      posts++;
      if (route==='405') return res.writeHead(302,{location:sink}).end();
      if (route==='both404') return res.writeHead(404).end();
      return res.writeHead(422).end();
    }
    if (route==='302') return res.writeHead(302,{location:sink}).end();
    if (route==='large') return res.end('x'.repeat(1048577));
    if (route==='slow') return;
    if (route==='models') {
      peak=Math.max(peak,++inFlight);
      await new Promise(resolve=>setTimeout(resolve,20));
      inFlight--;
      return res.end(JSON.stringify({data:[{id:'x'},' ',{id:'x'},'a'.repeat(121),...Array.from({length:220},(_,i)=>'id-'+i)]}));
    }
    if (route==='both404') return res.writeHead(404).end();
    res.writeHead(Number(route)).end('fixture error');
  });
  const probe = route => relay.probeCodexRelay(url+'/'+route,draft.api_key);
  for (const [code,expected] of [[302,'地址异常'],[401,'密钥无效'],[402,'余额不足'],[403,'访问被拒'],[418,'请求异常'],[429,'接口限流'],[503,'服务异常'],['large','服务异常'],[405,'地址异常'],['both404','地址异常']]) {
    assert.equal((await probe(code)).probeError,expected);
  }
  assert.equal((await probe(404)).ok,true);
  assert.equal(posts,3);
  assert.equal(redirects,0);
  const results = await Promise.all(Array.from({length:9},()=>probe('models')));
  assert.equal(peak,4);
  assert.equal(results[0].models.length,200);
  assert.deepEqual(results[0].models.slice(0,2),['x','id-0']);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',ms=>{assert.equal(ms,8000);return timeout(30);});
  assert.equal((await probe('slow')).probeError,'连接超时');
});

test('an in-flight result cannot overwrite a changed connection or recreate a deleted account', async t => {
  let send;
  const url = await mockServer(t,(req,res)=>{
    if (req.url.endsWith('/models')) send=()=>res.end('["obsolete"]');
    else res.writeHead(404).end();
  });
  await add({base_url:url});
  for (const remove of [false,true]) {
    send=null;
    const pending=accounts.refreshAccount(agent,'Alpha',true,'manual');
    while (!send) await new Promise(resolve=>setTimeout(resolve,10));
    if (remove) await accounts.removeAccount(agent,'Alpha');
    else await accounts.editRelayAccount('Alpha',{revision:snapshot('Alpha').relay.revision,api_key:'replacement'});
    send();
    await assert.rejects(pending);
    if (!remove) assert.equal(saved('Alpha').catalog_models,undefined);
  }
  assert.ok(!fs.existsSync(pool('Alpha')));
});

test('CLI stdin, list, use and removal reuse the encrypted pool and never print a key', () => {
  const bootstrap = path.join(root,'cli-fixture.cjs');
  const helper = require.resolve('./helpers/test-env.cjs');
  fs.writeFileSync(bootstrap,`const h = require(${JSON.stringify(helper)}); h.installMockKeychain(); h.mockIdleClients();`);
  const cli = (...args) => {
    const proc = spawnSync(process.execPath,['--require',bootstrap,require.resolve('../dist/index.js'),...args],{
      input:draft.api_key+'\n',encoding:'utf8',env:process.env,timeout:10000,
    });
    assert.equal(proc.status,0,proc.stderr);
    assert.ok(!proc.stdout.includes(draft.api_key));
    return proc.stdout;
  };
  cli('add-relay','CLI','--key-stdin','--url',draft.base_url,'--star','first','--star','second');
  assert.deepEqual(saved('CLI').starred_models,['first','second']);
  withModels();
  cli('use','codex','CLI');
  sessionFile('cli',meta(config().model_provider,'first')+start(0)+record(500,10)+tokens(usage(200,50,10)));
  assert.match(cli('list','codex'),/CLI \[API\] 127\.0\.0\.1:41944\/Chat · 吞吐 20 t\/s · 缓存 25% · 已用 210/);
  assert.match(cli('status'),/吞吐 20 t\/s · 缓存 25% · 已用 210/);
  cli('rm','codex','CLI','--yes','--logout');
  assert.equal(config().model_provider,undefined);
  assert.equal(allFiles()[1],null);
  assert.equal(allFiles()[2],null);
});

const binary = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
test('real Codex strict-config, streamed Responses and on-disk rollout close the loop', {
  skip: !fs.existsSync(binary) && 'Bundled Codex CLI not installed',
}, async t => {
  const received = [];
  const url = await mockServer(t,async(req,res)=>{
    let data='';for await(const chunk of req) data+=chunk;
    if(req.url!=='/v1/responses') return res.writeHead(404).end();
    const model = JSON.parse(data).model;
    received.push([req.headers.authorization,model]);
    const item = {type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok',annotations:[]}]};
    const response = {object:'response',id:'resp_1',created_at:Math.floor(Date.now()/1000),model,output:[item],status:'completed',
      usage:{input_tokens:1200,input_tokens_details:{cached_tokens:900},output_tokens:50,output_tokens_details:{reasoning_tokens:10},total_tokens:1250}};
    // Keep the real rollout above the minimum duration even on fast loopback.
    await new Promise(resolve=>setTimeout(resolve,220));
    res.writeHead(200,{'content-type':'text/event-stream'});
    for (const event of [
      {type:'response.created',response:{...response,output:[],status:'in_progress'}},
      {type:'response.output_item.added',output_index:0,item:{...item,content:[]}},
      {type:'response.output_text.delta',output_index:0,content_index:0,delta:'ok',item_id:'msg_1'},
      {type:'response.output_item.done',output_index:0,item},{type:'response.completed',response},
    ]) res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    res.end();
  });
  await add({base_url:url+'/v1',starred_models:['gpt-5.4','private-model']});
  await use('Alpha');
  assert.equal(catalog()[1].slug,'private-model');
  const proc = spawn(binary,['exec','--strict-config','--skip-git-repo-check','--sandbox','read-only',
    '-c','analytics.enabled=false','-c','check_for_update_on_startup=false','ok'],{
    cwd:root,env:{ HOME:root, CODEX_HOME:agent.homeDir, PATH:'/usr/bin:/bin', TMPDIR:require('node:os').tmpdir() },
    stdio:['ignore','pipe','pipe'],timeout:30000,
  });
  let stderr='';
  proc.stderr.on('data',chunk=>{stderr+=chunk;});
  const [code] = await once(proc,'close');
  assert.equal(code,0,stderr);
  assert.deepEqual(received,[['Bearer '+draft.api_key,'gpt-5.4']]);
  const r = accounts.dashboard()[0].status.relay;
  assert.ok(r.tps > 0 && r.tps <= 250, '50 output tokens over at least 200 ms');
  assert.equal(r.throughput,r.tps+' tok/s');
  assert.deepEqual([r.totalTokens,r.inputTokens,r.cachedInputTokens,r.outputTokens,r.cacheHitRate,r.costUsd],[1250,1200,900,50,75,.001725]);
});

test('multi-protocol balance discovery remembers the matched dialect, skips none on batch refresh, and retains cached balance on transient errors', async t => {
  const hits = [];
  let mode = 'sub2api';
  const url = await mockServer(t, (req, res) => {
    hits.push([req.url, req.headers.authorization || '']);
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: ['gpt-5.4'] }));
    if (mode === 'transient' && req.url === '/v1/usage') return res.writeHead(503).end();
    if (mode === 'sub2api' && req.url === '/v1/usage') {
      return res.end(JSON.stringify({ isValid: true, unit: 'CNY', remaining: 1280.5 }));
    }
    if (mode === 'sub2api-unlimited' && req.url === '/v1/usage') {
      return res.end(JSON.stringify({ isValid: true, mode: 'unrestricted', planName: 'Pro', unit: 'USD' }));
    }
    if (mode === 'billing' && req.url === '/v1/dashboard/billing/subscription') {
      return res.end(JSON.stringify({ object: 'billing_subscription', hard_limit_usd: 50, has_payment_method: true }));
    }
    if (mode === 'billing' && req.url.startsWith('/v1/dashboard/billing/usage?')) {
      return res.end(JSON.stringify({ total_usage: 4680 }));
    }
    if (mode === 'billing-unlimited' && req.url === '/v1/dashboard/billing/subscription') {
      return res.end(JSON.stringify({ object: 'billing_subscription', hard_limit_usd: 100000000 }));
    }
    if (mode === 'billing-unlimited-used' && req.url === '/v1/dashboard/billing/subscription') {
      return res.end(JSON.stringify({ object: 'billing_subscription', hard_limit_usd: 100000000 }));
    }
    if (mode === 'billing-unlimited-used' && req.url.startsWith('/v1/dashboard/billing/usage?')) {
      return res.end(JSON.stringify({ total_usage: 1731.49 }));
    }
    if (mode === 'newapi' && req.url === '/api/usage/token/') {
      return res.end(JSON.stringify({ code: true, data: { object: 'token_usage', unlimited_quota: false, total_available: 250000 } }));
    }
    if (mode === 'newapi' && req.url === '/api/status') {
      return res.end(JSON.stringify({ success: true, data: { quota_per_unit: 1000000 } }));
    }
    if ((mode === 'newapi-unlimited' || mode === 'newapi-user-quota' || mode === 'newapi-capped-user') && req.url === '/api/status') {
      return res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }));
    }
    if (mode === 'newapi-unlimited' && req.url === '/api/usage/token/') {
      return res.end(JSON.stringify({ code: true, data: { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 8657469 } }));
    }
    if (mode === 'newapi-user-quota' && req.url === '/api/usage/token/') {
      return res.end(JSON.stringify({
        code: true,
        data: { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 8657469, user_quota: { total_available: 25000000 } },
      }));
    }
    if (mode === 'newapi-capped-user' && req.url === '/api/usage/token/') {
      return res.writeHead(301, { location: '/api/usage/token' }).end();
    }
    if (mode === 'newapi-capped-user' && req.url === '/api/usage/token') {
      return res.end(JSON.stringify({
        code: true,
        data: { object: 'token_usage', unlimited_quota: false, total_available: 50000000, user_quota: { total_available: 6000000 } },
      }));
    }
    if (mode === 'litellm' && req.url === '/key/info') {
      return res.end(JSON.stringify({ info: { max_budget: 20, spend: 20.5 } }));
    }
    res.writeHead(404).end('{}');
  });

  // 1. Sub2API discovery + remembered single-request reuse + transient fallback
  const first = await relay.probeCodexRelay(url + '/v1', draft.api_key);
  assert.equal(first.balanceDialect, 'sub2api');
  assert.deepEqual(first.balance, { amount: 1280.5, currency: 'CNY' });
  assert.deepEqual(relay.formatRelayBalance(first), {
    hasBalance: true, balanceText: '¥1,280.50', balanceCompact: '¥1.28K', balanceTight: '¥1.3K', balanceTone: 'ample',
  });
  assert.deepEqual(relay.formatRelayBalance({ probedAt: first.probedAt, balance: { amount: 1000, currency: 'USD' } }), {
    hasBalance: true, balanceText: '$1,000.00', balanceCompact: '$1.0K', balanceTight: '$1.0K', balanceTone: 'ample',
  });
  assert.deepEqual(relay.formatRelayBalance({ probedAt: first.probedAt, balance: { amount: 185.5, currency: 'USD' } }), {
    hasBalance: true, balanceText: '$185.50', balanceCompact: '$185.50', balanceTight: '$185.5', balanceTone: 'ample',
  });
  hits.length = 0;
  const second = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: first });
  assert.deepEqual(hits.map(([u]) => u), ['/v1/models', '/v1/usage']);
  assert.equal(second.balanceCached, undefined);

  mode = 'transient';
  hits.length = 0;
  const cached = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: second });
  assert.deepEqual(hits.map(([u]) => u), ['/v1/models', '/v1/usage']);
  assert.equal(cached.balanceCached, true);
  assert.equal(relay.formatRelayBalance(cached).balanceTone, 'cached');

  // 2. Sub2API unlimited, OpenAI-compatible billing (low USD & 100M unlimited), New-API (no auth leaked to /api/status), LiteLLM (negative error tone)
  mode = 'sub2api-unlimited';
  assert.deepEqual(relay.formatRelayBalance(await relay.probeCodexRelay(url + '/v1', draft.api_key)), {
    hasBalance: true, balanceUnlimited: true, balanceText: '不限额', balanceCompact: '不限额', balanceTight: '不限额', balanceTone: 'ample',
  });

  mode = 'billing';
  const billing = await relay.probeCodexRelay(url + '/v1', draft.api_key);
  assert.equal(billing.balanceDialect, 'openai-billing');
  assert.deepEqual(relay.formatRelayBalance(billing), {
    hasBalance: true, balanceText: '$3.20', balanceCompact: '$3.20', balanceTight: '$3.20', balanceTone: 'low',
  });

  mode = 'billing-unlimited';
  hits.length = 0;
  const billingInf = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: billing });
  assert.deepEqual(hits.map(([u]) => u), [
    '/v1/models',
    '/v1/dashboard/billing/subscription',
    hits[2][0],
    '/api/usage/token/',
  ]);
  assert.match(hits[2][0], /^\/v1\/dashboard\/billing\/usage\?/);
  assert.equal(billingInf.balance.unlimited, true);

  mode = 'billing-unlimited-used';
  const billingInfUsed = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: billingInf });
  assert.equal(relay.formatRelayBalance(billingInfUsed).balanceUsedText, '$17.31');

  mode = 'newapi-unlimited';
  hits.length = 0;
  const upgradedNewapi = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: billingInf });
  assert.equal(upgradedNewapi.balanceDialect, 'newapi-token');
  assert.deepEqual(hits.map(([u]) => u), ['/v1/models', '/api/usage/token/', '/api/status']);
  assert.deepEqual(relay.formatRelayBalance(upgradedNewapi), {
    hasBalance: true, balanceUnlimited: true, balanceUsedText: '$17.31',
    balanceText: '不限额', balanceCompact: '不限额', balanceTight: '不限额', balanceTone: 'ample',
  });
  assert.match(relay.relaySummary({ throughputCompact: '94 t/s', cache: '78%', used: '1.2M', ...relay.formatRelayBalance(upgradedNewapi) }),
    /余额 不限额（已用 \$17\.31）/);

  mode = 'newapi-user-quota';
  const realOwnerQuota = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: upgradedNewapi });
  assert.equal(relay.formatRelayBalance(realOwnerQuota).balanceText, '$50.00');
  assert.equal(relay.formatRelayBalance(realOwnerQuota).balanceUnlimited, undefined);

  mode = 'newapi-capped-user';
  const cappedByUser = await relay.probeCodexRelay(url + '/v1', draft.api_key);
  assert.equal(relay.formatRelayBalance(cappedByUser).balanceText, '$12.00');

  mode = 'newapi';
  hits.length = 0;
  const newapi = await relay.probeCodexRelay(url + '/v1', draft.api_key);
  assert.equal(newapi.balanceDialect, 'newapi-token');
  assert.equal(newapi.quotaPerUnit, 1000000);
  assert.equal(hits.find(([u]) => u === '/api/status')[1], '');
  assert.equal(relay.formatRelayBalance(newapi).balanceText, '$0.25');

  // Non-default quota_per_unit (1,000,000) normal -> /api/status 503 failure -> recovery for both unlimited spend & owner quota, plus cold unverified status failure
  {
    let statusCode = 200, unitRate = 1000000, tokenPayload = { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 10000000 };
    const customUrl = await mockServer(t, (req, res) => {
      if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: ['gpt-5.4'] }));
      if (req.url === '/api/usage/token/') return res.end(JSON.stringify({ code: true, data: tokenPayload }));
      if (req.url === '/api/status') {
        return statusCode === 200
          ? res.end(JSON.stringify({ success: true, data: unitRate ? { quota_per_unit: unitRate } : {} }))
          : res.writeHead(statusCode).end();
      }
      res.writeHead(404).end('{}');
    });

    // Cold unverified card when /api/status is 503 or 404 must NEVER fabricate $20/$50 from a guessed 500,000 divisor.
    statusCode = 503;
    const coldUnlimited503 = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key);
    assert.equal(coldUnlimited503.balance, undefined);
    assert.equal(coldUnlimited503.balanceDialect, undefined);
    tokenPayload = { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 10000000, user_quota: { total_available: 25000000 } };
    const coldOwner503 = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key);
    assert.equal(coldOwner503.balance, undefined);
    assert.equal(coldOwner503.balanceDialect, undefined);
    statusCode = 404;
    const coldOwner404 = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key);
    assert.equal(coldOwner404.balance, undefined);
    assert.equal(coldOwner404.balanceDialect, 'none');
    tokenPayload = { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 10000000 };
    const coldUnlimited404 = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key);
    assert.deepEqual(coldUnlimited404.balance, { unlimited: true, currency: 'USD' });
    assert.equal(relay.formatRelayBalance(coldUnlimited404).balanceUsedText, undefined);

    // Unlimited token with non-default ratio: normal ($10.00) -> 503 failure ($10.00 + cached) -> 200 recovery ($7.50 live with updated ratio 2,000,000)
    statusCode = 200;
    unitRate = 1000000;
    const infOk = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key, { previous: coldUnlimited503 });
    assert.equal(infOk.quotaPerUnit, 1000000);
    assert.equal(infOk.balanceCached, undefined);
    assert.equal(relay.formatRelayBalance(infOk).balanceUsedText, '$10.00');
    assert.equal(relay.formatRelayBalance(infOk).balanceTone, 'ample');

    statusCode = 503;
    const infFail = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key, { previous: infOk });
    assert.equal(infFail.quotaPerUnit, 1000000);
    assert.equal(infFail.balanceCached, true);
    assert.equal(relay.formatRelayBalance(infFail).balanceUsedText, '$10.00');
    assert.equal(relay.formatRelayBalance(infFail).balanceTone, 'cached');
    assert.match(relay.relaySummary({ throughputCompact: '94 t/s', cache: '78%', used: '1.2M', ...infFail, ...relay.formatRelayBalance(infFail) }),
      /余额 不限额（已用 \$10\.00，上次记录）/);

    statusCode = 200;
    unitRate = 2000000;
    tokenPayload = { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 15000000 };
    const infRecovered = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key, { previous: infFail });
    assert.equal(infRecovered.quotaPerUnit, 2000000);
    assert.equal(infRecovered.balanceCached, undefined);
    assert.equal(relay.formatRelayBalance(infRecovered).balanceUsedText, '$7.50');
    assert.equal(relay.formatRelayBalance(infRecovered).balanceTone, 'ample');

    // Owner quota (user_quota.total_available) with non-default ratio: normal ($25.00) -> 503 failure ($25.00 + cached) -> 200 recovery ($20.00 live)
    unitRate = 1000000;
    tokenPayload = { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 10000000, user_quota: { total_available: 25000000 } };
    const ownerOk = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key);
    assert.equal(ownerOk.balanceCached, undefined);
    assert.equal(relay.formatRelayBalance(ownerOk).balanceText, '$25.00');
    assert.equal(relay.formatRelayBalance(ownerOk).balanceTone, 'ample');

    statusCode = 503;
    const ownerFail = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key, { previous: ownerOk });
    assert.equal(ownerFail.balanceCached, true);
    assert.equal(relay.formatRelayBalance(ownerFail).balanceText, '$25.00');
    assert.equal(relay.formatRelayBalance(ownerFail).balanceTone, 'cached');

    statusCode = 200;
    tokenPayload = { object: 'token_usage', unlimited_quota: true, total_available: 0, total_used: 10000000, user_quota: { total_available: 20000000 } };
    const ownerRecovered = await relay.probeCodexRelay(customUrl + '/v1', draft.api_key, { previous: ownerFail });
    assert.equal(ownerRecovered.balanceCached, undefined);
    assert.equal(relay.formatRelayBalance(ownerRecovered).balanceText, '$20.00');
    assert.equal(relay.formatRelayBalance(ownerRecovered).balanceTone, 'ample');
  }

  mode = 'litellm';
  const litellm = await relay.probeCodexRelay(url + '/v1', draft.api_key);
  assert.equal(litellm.balanceDialect, 'litellm');
  assert.deepEqual(relay.formatRelayBalance(litellm), {
    hasBalance: true, balanceText: '-$0.50', balanceCompact: '-$0.50', balanceTight: '-$0.50', balanceTone: 'error',
  });

  // 3. Unsupported site remembers 'none': batch refresh skips balance probes (0 extra requests), detail refresh re-probes
  mode = 'none';
  const unsupported = await relay.probeCodexRelay(url + '/v1', draft.api_key);
  assert.equal(unsupported.balanceDialect, 'none');
  hits.length = 0;
  await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: unsupported, skipKnownUnsupportedBalance: true });
  assert.deepEqual(hits.map(([u]) => u), ['/v1/models']);
  hits.length = 0;
  mode = 'sub2api';
  const reprobed = await relay.probeCodexRelay(url + '/v1', draft.api_key, { previous: unsupported, skipKnownUnsupportedBalance: false });
  assert.equal(reprobed.balanceDialect, 'sub2api');

  // 4. Official dedicated host balance endpoints (OpenRouter, DeepSeek, Moonshot/Kimi, SiliconFlow) + legacy 'none' auto-upgrade
  t.mock.method(global, 'fetch', async target => {
    const u = new URL(target);
    if (u.pathname.endsWith('/models')) return new Response(JSON.stringify({ data: ['deepseek-chat'] }));
    if (u.hostname === 'openrouter.ai' && u.pathname === '/api/v1/key') {
      return new Response(JSON.stringify({ data: { limit: 100, limit_remaining: 42.15, usage: 57.85 } }));
    }
    if (u.hostname === 'api.deepseek.com' && u.pathname === '/user/balance') {
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: 'USD', total_balance: '0.00' }, { currency: 'CNY', total_balance: '68.40' }],
      }));
    }
    if (u.hostname === 'api.moonshot.cn' && u.pathname === '/v1/users/me/balance') {
      return new Response(JSON.stringify({ code: 0, status: true, data: { available_balance: 49.58, cash_balance: 49.58 } }));
    }
    if (u.hostname === 'api.siliconflow.cn' && u.pathname === '/v1/user/info') {
      return new Response(JSON.stringify({ code: 20000, status: true, data: { balance: '0.88', chargeBalance: '88.00', totalBalance: '88.88' } }));
    }
    return new Response(null, { status: 404 });
  });
  const openrouter = await relay.probeCodexRelay('https://openrouter.ai/api/v1', draft.api_key);
  assert.equal(openrouter.balanceDialect, 'openrouter');
  assert.equal(relay.formatRelayBalance(openrouter).balanceText, '$42.15');

  const deepseek = await relay.probeCodexRelay('https://api.deepseek.com', draft.api_key, {
    previous: { probedAt: first.probedAt, balanceDialect: 'none' }, skipKnownUnsupportedBalance: true,
  });
  assert.equal(deepseek.balanceDialect, 'deepseek');
  assert.equal(relay.formatRelayBalance(deepseek).balanceText, '¥68.40');

  const moonshot = await relay.probeCodexRelay('https://api.moonshot.cn/v1', draft.api_key);
  assert.equal(moonshot.balanceDialect, 'moonshot');
  assert.equal(relay.formatRelayBalance(moonshot).balanceText, '¥49.58');

  const silicon = await relay.probeCodexRelay('https://api.siliconflow.cn/v1', draft.api_key);
  assert.equal(silicon.balanceDialect, 'siliconflow');
  assert.equal(relay.formatRelayBalance(silicon).balanceText, '¥88.88');
});

test('manual recovery restores official and API targets without changing unrelated user settings', async () => {
  await add({});
  const extra = '# retained\n[projects.demo]\ntrust_level="trusted"\n[mcp_servers.demo]\ncommand="demo"\n';
  for (const [root, table=''] of [
    ['model_provider="missing"'], ['model_provider=123'],
    ['model_provider="other"', '[model_providers.other]\nbase_url="wrong"\n'],
    ['model_provider="other"', '[model_providers.other]\nbase_url="https://example.test"\nexperimental_bearer_token="bad\\nkey"\n'],
    ['profile="../x"'], ['profile="work"', '[profiles.work]\nmodel_provider="custom"\n'],
    ['forced_login_method="api"\nforced_chatgpt_workspace_id="w"'],
    ['chatgpt_base_url="https://other.invalid"\nopenai_base_url="http://localhost"'],
    ['model_provider="openai"', '[model_providers.openai]\nbase_url="https://other.invalid"\n'],
    ['model_providers.openai.base_url="https://other.invalid"'],
    ['cli_auth_credentials_store="auto"'],['cli_auth_credentials_store="keychain"'],
    ...['ollama','lmstudio','amazon-bedrock','amazon-bedrock-runtime','gcp'].map(id=>['model_provider="'+id+'"']),
  ]) for (const name of ['Official','Alpha']) {
    const original = root+'\n'+table+extra;
    fs.writeFileSync(live('config.toml'),original);
    fs.writeFileSync(live('auth.json'),JSON.stringify(official));
    const dash=accounts.dashboard()[0];
    assert.equal(dash.switchUnsupported,undefined);
    assert.equal(dash.active,undefined);
    const {state}=await accounts.previewTraySwitch(agent,name);
    assert.ok(state.recovery,root);
    assert.equal(state.unsaved,undefined);
    assert.equal(fs.readFileSync(live('config.toml'),'utf8'),original);
    await accounts.useAccount(agent,name,{restoreConfig:true,expectedCurrentRevision:state.currentRevision});
    const after=fs.readFileSync(live('config.toml'),'utf8');
    assert.ok(after.includes('# retained') && after.includes(extra.slice(extra.indexOf('['))) && after.includes(table.includes('[model_providers.openai]')?'':table));
    assert.equal(config().model_provider ?? 'openai',name==='Official'?'openai':relay.relayProviderId(saved(name)));
    assert.equal(config().model_providers?.openai,undefined);
    assert.equal(agent.configRecovery(),undefined);
    assert.equal(accounts.dashboard()[0].active,name);
  }
});

test('broken TOML stays private, non-clobbering and reversible through an auth write failure',async t=>{
  const file=live('config.toml'), bak=file+'.bak';
  fs.writeFileSync(file,'model = "unfinished');
  fs.writeFileSync(bak,'older');
  const fault=t.mock.method(utils,'replaceFiles',()=>{throw new Error('write failure');});
  await assert.rejects(accounts.useAccount(agent,'Official',{restoreConfig:true}),/write failure/);
  assert.equal(fs.readFileSync(file,'utf8'),'model = "unfinished');
  assert.deepEqual(fs.readdirSync(agent.homeDir).sort(),['config.toml','config.toml.bak']);
  fault.mock.restore();
  await accounts.useAccount(agent,'Official',{restoreConfig:true});
  assert.equal(fs.readFileSync(bak,'utf8'),'older');
  const copy=live(fs.readdirSync(agent.homeDir).find(n=>n.startsWith('config.toml.bak.')));
  assert.equal(fs.readFileSync(copy,'utf8'),'model = "unfinished');
  if(process.platform!=='win32')assert.equal(fs.statSync(copy).mode&0o777,0o600);
  assert.deepEqual({...config()},{});
});

test('profile changes invalidate consent and malformed active profile alone gets backed up',async()=>{
  const file=live('work.config.toml');
  fs.writeFileSync(live('config.toml'),'profile="work"\nmodel="retain"\n');
  fs.writeFileSync(file,'openai_base_url="https://other.invalid"');
  const preview=await accounts.previewTraySwitch(agent,'Official');
  assert.ok(preview.state.recovery);
  fs.writeFileSync(file,'broken = [');
  assert.throws(preview.recheck,/已变化/);
  await assert.rejects(accounts.useAccount(agent,'Official',{restoreConfig:true,expectedCurrentRevision:preview.state.currentRevision}),/变化/);
  await accounts.useAccount(agent,'Official',{restoreConfig:true});
  assert.equal(fs.readFileSync(file+'.bak','utf8'),'broken = [');
  assert.deepEqual({...config()},{model:'retain'});
});

test('recovery protects both unmanaged auth file and an embedded managed provider key',async()=>{
  fs.writeFileSync(live('auth.json'),JSON.stringify({OPENAI_API_KEY:'external-key'}));
  fs.writeFileSync(live('config.toml'),'model_provider="missing"\n[model_providers.ags_old]\nbase_url="https://fixture.test"\nexperimental_bearer_token="embedded"');
  await assert.rejects(accounts.useAccount(agent,'Official',{restoreConfig:true}),/保存后切换/);
  await accounts.useAccount(agent,'Official',{restoreConfig:true,saveUnmanaged:true});
  const backups=store.listProfiles('codex').filter(n=>n.startsWith('backup-')).map(saved);
  assert.deepEqual(backups.map(a=>a.api_key||a.OPENAI_API_KEY).sort(),['embedded','external-key']);
});

test('policy and file safety override recovery, even if the restriction arrived during confirmation',async()=>{
  const file=live('config.toml'), managed=live('managed_config.toml');
  fs.writeFileSync(file,'model_provider="broken"');
  const preview=await accounts.previewTraySwitch(agent,'Official');
  for(const layer of ['openai_base_url="https://blocked.invalid"','[model_providers.openai]','forced_login_method="apikey"','broken=[']){
    fs.writeFileSync(managed,layer);
    assert.ok(agent.switchSupport());
    assert.throws(preview.recheck);
    await assert.rejects(accounts.useAccount(agent,'Official',{restoreConfig:true}));
    assert.equal(fs.existsSync(live('auth.json')),false);
  }
  fs.unlinkSync(managed);
  if(process.platform!=='win32'){
    fs.renameSync(file,managed+'.external');
    fs.symlinkSync(managed+'.external',file);
    assert.match(agent.switchSupport(),/符号链接/);
  }
});

test('a concurrent external edit survives rollback along with the sole backup of broken settings',async t=>{
  const file=live('config.toml');
  fs.writeFileSync(file,'broken=[');
  t.mock.method(utils,'replaceFiles',()=>{fs.writeFileSync(file,'model="external"');throw new Error('external edit');});
  await assert.rejects(accounts.useAccount(agent,'Official',{restoreConfig:true}),/external edit/);
  assert.equal(config().model,'external');
  assert.equal(fs.readFileSync(file+'.bak','utf8'),'broken=[');
});

test('signed-out shells allow recovery without an unnecessary backup',async()=>{
  for(const raw of ['{}\n','{"OPENAI_API_KEY":null,"tokens":null}','{"auth_mode":"apikey","OPENAI_API_KEY":""}']){
    fs.writeFileSync(live('config.toml'),'model_provider="missing"');
    fs.writeFileSync(live('auth.json'),raw);
    const {state}=await accounts.previewTraySwitch(agent,'Official');
    assert.ok(state.recovery);
    assert.equal(state.unsaved,undefined);
    await accounts.useAccount(agent,'Official',{restoreConfig:true});
    assert.equal(fs.existsSync(live('auth.json.bak')),false);
  }
});

test('unrecognized local auth is preserved privately only on commit and rolls back with configuration',async t=>{
  const file=live('auth.json'),cfg=live('config.toml');
  fs.writeFileSync(file+'.bak','previous');
  for(const raw of ['{"tokens":','{"other_secret":"fixture"}','{"tokens":{"refresh_token":"orphan"}}']){
    fs.writeFileSync(cfg,'model_provider="missing"');
    fs.writeFileSync(file,raw);
    const {state}=await accounts.previewTraySwitch(agent,'Official');
    assert.match(state.recovery,/auth\.json\.bak/);
    assert.equal(state.unsaved,undefined);
    assert.doesNotThrow(()=>agent.readClientCopies());
    const failure=t.mock.method(utils,'replaceFiles',()=>{throw new Error('write failure')});
    await assert.rejects(accounts.useAccount(agent,'Official',{restoreConfig:true}),/write failure/);
    failure.mock.restore();
    const copies=()=>fs.readdirSync(agent.homeDir).filter(f=>f.startsWith('auth.json.bak.'));
    assert.deepEqual(copies(),[]);
    assert.equal(fs.readFileSync(file,'utf8'),raw);
    await accounts.useAccount(agent,'Official',{restoreConfig:true});
    assert.equal(fs.readFileSync(file+'.bak','utf8'),'previous');
    const copy=live(copies()[0]);
    assert.equal(fs.readFileSync(copy,'utf8'),raw);
    if(process.platform!=='win32')assert.equal(fs.statSync(copy).mode&0o777,0o600);
    fs.unlinkSync(copy);
  }
});

for(const source of ['file','embedded','profile'])test('recovery saves the selected relay exactly once: '+source,async()=>{
  const endpoint='https://relay.example/v1',key='sk-fixture';
  const settings=source==='profile'?'profile="dev"\n[profiles.dev]\nmodel_provider="work"':'model_provider="work"';
  fs.writeFileSync(live('config.toml'),'forced_login_method="chatgpt"\n'+settings+
    '\n[model_providers.work]\nbase_url="'+endpoint+'"'+(source==='embedded'?'\nexperimental_bearer_token="'+key+'"':''));
  if(source!=='embedded')fs.writeFileSync(live('auth.json'),JSON.stringify({OPENAI_API_KEY:key}));
  const {state}=await accounts.previewTraySwitch(agent,'Official');
  assert.match(state.unsaved?.detail||'',/当前 API/);
  await accounts.useAccount(agent,'Official',{restoreConfig:true,saveUnmanaged:true});
  const backups=store.listProfiles('codex').filter(n=>n.startsWith('backup-')).map(saved);
  assert.deepEqual(backups,[relay.relayAuth({base_url:endpoint,api_key:key})]);
});

test('relay usage cache persists only hashed totals, skips unchanged files across restarts, and refreshes asynchronously', async t => {
  await add({ base_url: 'https://cache-fixture.invalid/v1', name: 'CachedRelay', starred_models: [] });
  await use('CachedRelay');
  const providerId = accounts.dashboard()[0].status.relay.providerId;
  const sessionDir = path.join(agent.homeDir, 'sessions');
  fs.mkdirSync(sessionDir, { recursive: true });
  const writeRollout = (name, rows) => fs.writeFileSync(path.join(sessionDir, name + '.jsonl'), rows.join('\n') + '\n');
  const firstFile = [
    JSON.stringify({ type: 'session_meta', payload: { model_provider: providerId, model: 'gpt-5' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'custom-secret-model' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 } } } }),
  ];
  writeRollout('secret-session-name', firstFile);
  assert.equal(scanRelayUsage(agent.homeDir)(providerId).totalTokens, 450);

  const cacheFile = path.join(store.STORE_DIR, 'relay-usage-cache.json');
  assert.equal(fs.existsSync(cacheFile), true);
  const rawCache = fs.readFileSync(cacheFile, 'utf8');
  assert.doesNotMatch(rawCache, new RegExp(`secret-session-name|custom-secret-model|gpt-5|${providerId}|cache-fixture`));

  // Simulate cold start: clear RAM index and verify cached read & unchanged sync scan open zero .jsonl files.
  resetRelayUsageMemoryCache();
  const openSpy = t.mock.method(fs, 'openSync');
  assert.equal(scanRelayUsageCached(agent.homeDir)(providerId).totalTokens, 450);
  assert.equal(scanRelayUsage(agent.homeDir)(providerId).totalTokens, 450);
  assert.equal(openSpy.mock.calls.filter(c => String(c.arguments[0]).endsWith('.jsonl')).length, 0);
  openSpy.mock.restore();

  // Add a new rollout and verify non-blocking dashboard returns cached totals immediately then notifies after async scan.
  writeRollout('second-session', [
    JSON.stringify({ type: 'session_meta', payload: { model_provider: providerId, model: 'gpt-5' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 600, cached_input_tokens: 0, output_tokens: 100 } } } }),
  ]);
  resetRelayUsageMemoryCache();
  let notified = 0;
  let resolveNotify;
  const done = new Promise(resolve => { resolveNotify = resolve; });
  const initial = accounts.dashboard({ allowCachedUsage: true, onRelayUsageUpdated: () => { notified++; resolveNotify(); } });
  assert.equal(initial[0].status.relay.totalTokens, 450);
  await done;
  assert.equal(notified, 1);
  assert.equal(scanRelayUsageCached(agent.homeDir)(providerId).totalTokens, 1150);

  // Subsequent async refresh with no disk changes reports changed=false.
  const second = await refreshRelayUsageAsync(agent.homeDir);
  assert.equal(second.changed, false);
  assert.equal(second.scan(providerId).totalTokens, 1150);
});
