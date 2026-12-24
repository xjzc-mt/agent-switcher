const { mockKeychainCommands, createTestHome, installMockKeychain, readCredentialFile, jwt, accessToken } = require('./helpers/test-env.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const root = createTestHome('ags-import-ipc-', { mockKeychain: false });
const { readNativeToken: realReadNative, writeNativeToken: realWriteNative } = require('../dist/antigravity-native');
installMockKeychain();
const channels = new Map();
const appEvents = new Map(), openedUrls = [], confirmations = [], quitErrors = [];
let quitCount = 0, confirmationResponse = 0;
const app = {
  requestSingleInstanceLock: () => true, isReady: () => true,
  on: (event, listener) => appEvents.set(event, listener), whenReady: () => new Promise(() => {}),
  quit() {
    let prevented = false;
    appEvents.get('before-quit')?.({ preventDefault: () => { prevented = true; } });
    if (!prevented) quitCount++;
    return prevented;
  },
};
let selectedFile,selectedFiles,lastDialogOptions,copiedText,openFilePicker,saveFilePicker;
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === 'electron') return {
    app,
    ipcMain: { handle: (channel, callback) => channels.set(channel, callback) },
    clipboard: { writeText: text => { copiedText = text; } },
    shell: { openExternal: async url => { openedUrls.push(url); } },
    dialog: {
      showOpenDialog: async (_window,options) => {lastDialogOptions=options;if(openFilePicker)return openFilePicker;const files=selectedFiles|| (selectedFile?[selectedFile]:[]);return {filePaths:files,canceled:!files.length};},
      showSaveDialog: async (_window,options) => {lastDialogOptions=options;return saveFilePicker?await saveFilePicker(options):{canceled:true};},
      showMessageBox: async (...args) => { confirmations.push(args.at(-1)); return { response: confirmationResponse ?? args.at(-1).defaultId }; },
      showErrorBox: (title, message) => { quitErrors.push({ title, message }); },
    },
  };
  return load.call(this, name, ...args);
};
try { require('../dist/main'); } finally { Module._load = load; }
const invoke = (channel, ...args) => channels.get(channel)({senderFrame:{url:pathToFileURL(path.join(__dirname,'../renderer/index.html')).href}}, ...args);
const backup = require('../dist/backup');
const store = require('../dist/store');
const { codexAgent } = require('../dist/agents/codex');
Object.defineProperty(codexAgent,'homeDir',{value:path.join(root,'live')});
const { atomicWrite } = require('../dist/utils');

test('Codex recovery asks once before shutdown in the window and binds tray consent to the actual config', async t => {
  const clients=require('../dist/clients'), actions=[];
  let running=true;
  t.mock.method(clients,'runningClients',async()=>running?['Codex']:[]);
  t.mock.method(clients,'quitClients',async()=>{running=false;actions.push('quit')});
  t.mock.method(clients,'openClients',async()=>{running=true;actions.push('open')});
  t.mock.method(codexAgent,'assertSwitchSessions',async()=>{});
  const dir=codexAgent.homeDir, cfg=path.join(dir,'config.toml'), file=path.join(dir,'auth.json');
  t.after(()=>{
    confirmationResponse=0;
    for(const d of [dir,store.STORE_DIR])fs.rmSync(d,{recursive:true,force:true});
  });
  const target=JSON.stringify({tokens:{email:'user@test.example',access_token:'access',refresh_token:'new'}});
  atomicWrite(path.join(store.profileDir('codex','Recovery'),'auth.json'),target);
  atomicWrite(cfg,'model_provider="missing"');
  const switchTo=(...args)=>invoke('use-profile','codex','Recovery',...args);
  atomicWrite(file,'{"tokens":');
  assert.deepEqual(await switchTo(),{canceled:true});
  assert.match(confirmations.at(-1).detail,/auth\.json\.bak.*退出/s);
  assert.deepEqual(confirmations.at(-1).buttons,['取消','恢复并切换']);
  assert.equal(fs.existsSync(file+'.bak'),false);
  assert.equal(fs.readFileSync(file,'utf8'),'{"tokens":');
  atomicWrite(file,JSON.stringify({OPENAI_API_KEY:'original'}));
  const before=confirmations.length;
  assert.deepEqual(await switchTo(),{canceled:true});
  assert.deepEqual(actions,[]);
  assert.match(fs.readFileSync(cfg,'utf8'),/missing/);
  assert.match(fs.readFileSync(file,'utf8'),/original/);
  assert.deepEqual(confirmations.at(-1).buttons,['取消','不保存，恢复并切换','保存、恢复并切换']);
  assert.match(confirmations.at(-1).detail,/尚未保存.*退出/s);
  confirmationResponse=2;
  const result=await switchTo();
  assert.equal(result.ok,true,result.error);
  assert.equal(confirmations.length,before+2);
  assert.deepEqual(actions,['quit','open']);
  assert.ok(store.listProfiles('codex').some(n=>n.startsWith('backup-')));
  atomicWrite(cfg,'cli_auth_credentials_store="auto"');
  const first=(await switchTo('tray')).confirmation;
  assert.match(first.recovery,/钥匙串/);
  atomicWrite(cfg,'model_provider="ollama"');
  const second=(await switchTo('tray',{token:first.token})).confirmation;
  assert.match(second.recovery,/内置/);
  assert.deepEqual(actions,['quit','open']);
  const done=await switchTo('tray',{token:second.token});
  assert.equal(done.ok,true,done.error);
  assert.deepEqual(actions,['quit','open','quit','open']);
  assert.equal(confirmations.length,before+2);
  assert.equal(fs.readFileSync(file,'utf8'),target);
});

test('dropped files preview offline and pasted renewal uses only the official adapter on commit', async t => {
  const synth = (user, day, token) => ({ auth_mode:'chatgpt', last_refresh:`2026-12-${day}T00:00:00Z`,
    tokens:{ account_id:user, access_token:accessToken(user, user, `${user}@example.test`, day),
      refresh_token:token, id_token:jwt({ sub:user, email:`${user}@example.test` }) } });
  let calls = 0;
  t.mock.method(codexAgent, 'queryLiveRpc', async (directory, allow, force, accountOnly) => {
    assert.ok(allow && force && accountOnly && directory !== codexAgent.homeDir);
    const file = path.join(directory, 'auth.json'), seed = JSON.parse(fs.readFileSync(file));
    calls++;
    assert.equal(seed.tokens.account_id, '');
    const token = seed.tokens.refresh_token;
    if (token === 'rt_rejected') throw new Error('官方 CLI 未接受此 Token');
    const name = token === 'rt_fresh' ? 'fresh' : token === 'rt_other' ? 'other-rt' : 'primary-rt';
    atomicWrite(file, JSON.stringify(synth(name, '06', token+'-renewed')));
    return { account:{ type:'chatgpt', email:`${name}@example.test`, planType:'plus' } };
  });
  const initialProfiles = new Set(store.listProfiles('codex'));
  t.after(() => {
    for (const name of store.listProfiles('codex')) {
      if (!initialProfiles.has(name)) fs.rmSync(store.profileDir('codex',name), {recursive:true, force:true});
    }
  });
  const file = path.join(root,'auth-rt.json');
  fs.writeFileSync(file, JSON.stringify(synth('primary-rt','01','earlier-rt')));
  const preview = await invoke('preview-import','auto','codex',file);
  assert.equal(calls, 0);
  assert.equal(preview.kind,'credentials');
  const row = preview.items[0];
  assert.deepEqual((await invoke('commit-import',preview.id,[row.key],{[row.key]:'RT original'})).imported,['codex/RT original']);
  const original = path.join(store.profileDir('codex','RT original'),'auth.json');
  store.writeProfileMeta('codex','RT original',{ email:'primary-rt@example.test', subscription:{ mode:'date', expiresAt:'2027-01-01' }, snapshot:{
    state:'expired', available:false, authExpired:true,
  } });
  const previous = readCredentialFile(original);
  const oldToken=process.env.CODEX_ACCESS_TOKEN;
  process.env.CODEX_ACCESS_TOKEN='fixture';
  t.after(()=>{ if(oldToken===undefined) delete process.env.CODEX_ACCESS_TOKEN; else process.env.CODEX_ACCESS_TOKEN=oldToken; });
  assert.ok(codexAgent.switchSupport());
  const localFile=path.join(codexAgent.homeDir,'auth.json');
  atomicWrite(localFile,JSON.stringify(synth('local','01','rt_local')));
  const running=t.mock.method(require('../dist/clients'),'runningClients',async()=>['Codex']);
  const shared=await invoke('import-refresh-tokens','rt_local','codex');
  assert.match(shared.failed[0].error,/正由客户端使用/);
  assert.equal(calls,0);
  const mismatch = await invoke('import-refresh-tokens','rt_other','codex','RT original');
  running.mock.restore();
  fs.unlinkSync(localFile);
  delete process.env.CODEX_ACCESS_TOKEN;
  assert.equal(calls,1);
  assert.equal(mismatch.imported.length,1,JSON.stringify(mismatch));
  const saved = mismatch.imported[0].slice('codex/'.length);
  assert.match(saved,/^backup-/);
  assert.deepEqual(readCredentialFile(original),previous);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex',saved),'auth.json'))).tokens.refresh_token,'rt_other-renewed');
  const imported = await invoke('import-refresh-tokens','备注 rt_primary\nrt_rejected\n# comment\n1//wrong-platform','codex');
  assert.deepEqual(imported.updated,['codex/RT original'], JSON.stringify(imported));
  assert.deepEqual(store.readProfileMeta('codex','RT original').subscription,{mode:'date',expiresAt:'2027-01-01'});
  assert.equal(imported.failed.length,2);
  assert.equal(JSON.parse(readCredentialFile(original)).tokens.refresh_token,'rt_primary-renewed');
  assert.equal(calls,3);

  const { parseRefreshTokenInput, countRefreshTokens } = require('../renderer/token-import.js');
  // Dot-versioned OpenAI RT (rt.1....), comma/semicolon/space separation, JSON arrays/objects, and copied JSON field lines
  const dotRt = 'rt.1.SyntheticDotToken_Abc123--Xyz_987';
  assert.equal(countRefreshTokens(dotRt), 1);
  assert.equal(parseRefreshTokenInput(dotRt).tokens[0].platform, 'codex');
  assert.equal(countRefreshTokens(`"refresh_token": "${dotRt}",`), 1);
  assert.equal(parseRefreshTokenInput(`"refresh_token": "${dotRt}",`).tokens[0].label, undefined);
  assert.equal(countRefreshTokens(`${dotRt}, rt_second; "rt-0-third"`), 3);
  assert.deepEqual(
    parseRefreshTokenInput(JSON.stringify([dotRt, 'rt_second'])).tokens.map(item => item.token),
    [dotRt, 'rt_second'],
  );
  const objParsed = parseRefreshTokenInput(JSON.stringify([
    { name: '主力号', refresh_token: dotRt },
    { email: 'team@example.test', tokens: { refreshToken: 'rt_second' } },
  ]));
  assert.deepEqual(objParsed.tokens.map(item => [item.label, item.token]), [['主力号', dotRt], ['team', 'rt_second']]);

  // Full credential JSON (or broken full JSON with both access_token and refresh_token) stays in offline JSON mode
  assert.equal(parseRefreshTokenInput(JSON.stringify({ tokens: { access_token: 'eyJ.a.b', refresh_token: dotRt } })), null);
  assert.equal(parseRefreshTokenInput(`{"tokens":{"access_token":"eyJ.a.b","refresh_token":"${dotRt}"`), null);

  // Short-lived Google ya29. access_token (bare or JSON field snippet) produces clear actionable guidance
  const shortLived = await invoke('import-refresh-tokens', '"access_token": "ya29.a0SyntheticShortLivedAccessToken123456",', 'agy');
  assert.equal(shortLived.ok, false);
  assert.match(shortLived.error, /短期 Access Token.*1\/\/ 开头的 refresh_token/);
  const dotImported = await invoke('import-refresh-tokens', JSON.stringify([{ name: 'DotRT', refresh_token: dotRt }]), 'codex');
  assert.equal(dotImported.updated.includes('codex/RT original') || dotImported.imported.includes('codex/DotRT'), true);

  // Unreadable login: only allow isolated renewal once no local client can be using it.
  fs.mkdirSync(localFile);
  try {
    const busy=t.mock.method(require('../dist/clients'),'runningClients',async()=>['Codex']);
    assert.match((await invoke('import-refresh-tokens','rt_fresh','codex')).failed[0].error,/无法核对本机登录/);
    busy.mock.mockImplementation(async()=>[]);
    t.mock.method(codexAgent,'sharedSessionIssue',async()=>undefined);
    const fresh=await invoke('import-refresh-tokens','rt_fresh','codex');
    assert.equal(fresh.imported.length,1,JSON.stringify(fresh));
    assert.ok(fs.statSync(localFile).isDirectory());
    busy.mock.restore();
  } finally { fs.rmdirSync(localFile); }

  // Wrapped flat Antigravity OAuth task export previews with real email and commits cleanly under 2.x native mode
  const agyInitial = new Set(store.listProfiles('agy'));
  t.after(() => {
    for (const name of store.listProfiles('agy')) {
      if (!agyInitial.has(name)) fs.rmSync(store.profileDir('agy', name), { recursive: true, force: true });
    }
  });
  const agyPreview = await invoke('preview-credentials', JSON.stringify({
    code: null, data: { task_type: 'ANTIGRAVITY', auth: {
      email: 'task-export@example.test', created_at: 1796723447, expires_in: 3599,
      access_token: 'ya29.a0SyntheticTaskExportToken123456', refresh_token: '1//0eSyntheticTaskExportRefresh123456',
    } },
  }), 'agy');
  assert.equal(agyPreview.kind, 'credentials');
  assert.equal(agyPreview.items[0].email, 'task-export@example.test');
  assert.equal(agyPreview.items[0].profile, 'task-export');
  const agyCommit = await invoke('commit-import', agyPreview.id, [agyPreview.items[0].key], { [agyPreview.items[0].key]: 'task-export' });
  assert.deepEqual(agyCommit.imported, ['agy/task-export']);

  // Multi-delimiter spliced formats (email----RT, email----pass----aux----2fa----RT, remark----email----pass----RT, RT----email, TSV/CSV/pipe/.env)
  const realShapeCodexRt = 'rt.1.AADb1pPeSynthetic4L--bryMteDoubleDashPreserved_99';
  const spliced = parseRefreshTokenInput([
    `shop1@example.test----1//0eShopFirstToken==`,
    `shop2@example.test----MySecretPass!----aux@mail.test----JBSWY3DPEHPK3PXP----${realShapeCodexRt}`,
    `主力备注----shop3@example.test----Pass123----rt_shop_third`,
    `04----1//0eTokenFirstColumn----shop4@example.test`,
    `shop5@example.test\tPassTab\trt_tab_fifth`,
    `shop6@example.test | PassPipe | rt.2.PipeSixth_Token`,
    `export REFRESH_TOKEN="1//0eEnvSeventh=="`,
  ].join('\n'));
  assert.equal(spliced.errors.length, 0, JSON.stringify(spliced.errors));
  assert.deepEqual(
    spliced.tokens.map(x => [x.label, x.email, x.token]),
    [
      ['shop1', 'shop1@example.test', '1//0eShopFirstToken=='],
      ['shop2', 'shop2@example.test', realShapeCodexRt],
      ['主力备注', 'shop3@example.test', 'rt_shop_third'],
      ['shop4', 'shop4@example.test', '1//0eTokenFirstColumn'],
      ['shop5', 'shop5@example.test', 'rt_tab_fifth'],
      ['shop6', 'shop6@example.test', 'rt.2.PipeSixth_Token'],
      [undefined, undefined, '1//0eEnvSeventh=='],
    ],
  );

  // Antigravity JSON with email + 1// RT (no access_token) routes directly to offline preview; keyring base64 also previews offline while 3-part JWT stays rejected
  assert.equal(parseRefreshTokenInput(JSON.stringify({ email: 'offline-agy@example.test', refresh_token: '1//0eOfflineJson' })), null);
  const offlineAgyPreview = await invoke('preview-credentials', JSON.stringify({
    email: 'offline-agy@example.test', access_token: null, refresh_token: '1//0eOfflineJson',
  }), 'agy');
  assert.equal(offlineAgyPreview.items[0].email, 'offline-agy@example.test');
  const keyringEncoded = 'go-keyring-base64:' + Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'kr-ipc@example.test', token: { refresh_token: '1//0eKrIpc' },
  })).toString('base64');
  assert.equal(parseRefreshTokenInput(keyringEncoded), null);
  const krPreview = await invoke('preview-credentials', keyringEncoded, 'agy');
  assert.equal(krPreview.items[0].email, 'kr-ipc@example.test');
  const realShapeJwt = `${Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"short-jwt"}').toString('base64url')}.signature123456`;
  assert.match((await invoke('import-refresh-tokens', realShapeJwt, 'codex')).error, /短期 Access Token/);

  // Dropping a .txt file of spliced email----RT loads tokenText offline without triggering any live RPC call
  const txtFile = path.join(root, 'spliced-accounts.txt');
  fs.writeFileSync(txtFile, `offline-drop@example.test----Pass!----1//0eDroppedTxtToken\n`);
  const callsBeforeDrop = calls;
  const droppedTxt = await invoke('preview-import', 'auto', 'agy', txtFile);
  assert.equal(calls, callsBeforeDrop);
  assert.equal(droppedTxt.fileName, 'spliced-accounts.txt');
  assert.match(droppedTxt.tokenText, /offline-drop@example\.test/);

  // Desktop-only Antigravity (agy CLI missing) still imports email----1//... lines offline without requiring agy CLI
  const cliMod = require('../dist/antigravity-cli');
  t.mock.method(cliMod, 'antigravityCliStatus', () => ({ state: 'missing' }));
  const noCliBare = await invoke('import-refresh-tokens', '1//0eBareWithoutEmail', 'agy');
  assert.equal(noCliBare.ok, false);
  assert.match(noCliBare.error, /安装或更新官方 agy CLI/);
  const noCliWithEmail = await invoke('import-refresh-tokens', 'win-no-cli@example.test----SecretPass----1//0eWinNoCliToken', 'agy');
  assert.equal(noCliWithEmail.ok, true);
  assert.deepEqual(noCliWithEmail.imported, ['agy/win-no-cli']);

  // AGS-0040: First-principles layered RT lexer preserves leading/trailing '-', internal '---', quoted '----', OpenAI 'rt-<opaque>', and Google legacy '1/<32+>' while rejecting ordinary words/URLs
  const boundaryTokens = [
    ['codex', 'rt_-0123456789abcdefghijklmnopqrstuvwxyzABCDEF-'],
    ['codex', 'rt.1.-ADb1pPe---1sgxapPoal9QuE3NO7ULM35zbEeWFk9LK5ODZ4rqAquNxKYkZUTM-'],
    ['codex', 'rt-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'],
    ['agy', '1//-ewQ3w---9recCgYIARAAGA4SSQF-L9IrPFBgVvKMN16SvZ2NokwUBpP0nyYriGtYk3yGLhLFN-'],
    ['agy', '1/fFAGRNJru1FTz70BzhT3Zg_0ewQ3wLPa9recCgYIARAAGA4SSQFL9IrPFBgVvKMN16SvZ2Nokw'],
  ];
  for (const [expectedPlatform, tok] of boundaryTokens) {
    const bare = parseRefreshTokenInput(tok);
    assert.deepEqual([bare?.tokens?.[0]?.platform, bare?.tokens?.[0]?.token, bare?.errors?.length], [expectedPlatform, tok, 0], tok);
    const splicedRow = parseRefreshTokenInput(`edge@example.test----Secret!----${tok}`);
    assert.deepEqual([splicedRow?.tokens?.[0]?.email, splicedRow?.tokens?.[0]?.token, splicedRow?.errors?.length], ['edge@example.test', tok, 0], tok);
    const asJson = parseRefreshTokenInput(JSON.stringify({ refresh_token: tok }));
    assert.deepEqual([asJson?.tokens?.[0]?.platform, asJson?.tokens?.[0]?.token, asJson?.errors?.length], [expectedPlatform, tok, 0], tok);
  }
  const quotedFourDash = 'rt.1.AADb----QuotedFourDashPreserved-';
  assert.equal(parseRefreshTokenInput(`export REFRESH_TOKEN="${quotedFourDash}"`)?.tokens?.[0]?.token, quotedFourDash);
  for (const noise of [
    'rt-config',
    'rt-linux-kernel',
    'rt-auto-refresh-interval',
    '1/shortToken12345',
    'https://example.com/1/fFAGRNJru1FTz70BzhT3Zg_0ewQ3wLPa9recCgYIARAAGA4SSQFL9Ir',
    '/Users/demo/1/fFAGRNJru1FTz70BzhT3Zg_0ewQ3wLPa9recCgYIARAAGA4SSQFL9Ir/file',
  ]) {
    assert.equal(parseRefreshTokenInput(noise), null, noise);
  }
  const { parseCredentialDocument } = require('../dist/credential-document');
  const flatOpaqueCodex = parseCredentialDocument(Buffer.from(JSON.stringify({
    access_token: `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from('{"sub":"u-rt-dash","email":"rtdash@example.test"}').toString('base64url')}.sig`,
    refresh_token: 'rt-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  })));
  assert.equal(flatOpaqueCodex.entries[0].agent, 'codex');
  const legacySingleSlashAgy = '1/fFAGRNJru1FTz70BzhT3Zg_0ewQ3wLPa9recCgYIARAAGA4SSQFL9IrPFBgVvKMN16SvZ2Nokw';
  assert.equal(parseRefreshTokenInput(JSON.stringify({ email: 'legacy-slash@example.test', refresh_token: legacySingleSlashAgy })), null);
  const flatLegacyAgy = parseCredentialDocument(Buffer.from(JSON.stringify({
    email: 'legacy-slash@example.test', refresh_token: legacySingleSlashAgy,
  })));
  assert.equal(flatLegacyAgy.entries[0].agent, 'agy');

  // AGS-0041: Complementary partition & zero cross-rule interference between TokenImport and preview-credentials across multi-agent tools
  const v1JwtWithEmail = 'v1.' + Buffer.from('{"alg":"RS256"}').toString('base64url') + '.' + Buffer.from('{"email":"v1agy@example.test"}').toString('base64url') + '.sig';
  for (const [platform, fullPayload] of [
    ['agy', JSON.stringify({ email: 'mgr-rt@example.test', rt: '1//04MgrOfflineRtToken', remark: '离线RT备注' })],
    ['agy', JSON.stringify({ email: 'cockpit-tok@example.test', token: '1//04CockpitOfflineScalarToken', remark: '离线Token备注' })],
    ['agy', JSON.stringify({ version: 3, accounts: [{ email: 'oc-full@example.test', refreshToken: '1//04OpenCodeOffline|gcp-proj-1|managed-2' }] })],
    ['agy', JSON.stringify({ id_token: v1JwtWithEmail, rt: '1//04V1IdTokenOffline' })],
    ['agy', JSON.stringify({ id_token_email: 'ser@example.test', token: JSON.stringify({ access_token: 'ya29.ser', refresh_token: '1//04SerializedObj' }) })],
    ['agy', '[\n  "go-keyring-base64:' + Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: 'arr-kr@example.test', token: { refresh_token: '1//04ArrKr' } })).toString('base64') + '"\n]'],
  ]) {
    assert.equal(parseRefreshTokenInput(fullPayload), null, fullPayload);
    const previewRes = await invoke('preview-credentials', fullPayload, platform);
    assert.equal(previewRes.ok !== false && previewRes.items?.[0]?.state, 'ready', fullPayload);
    await invoke('cancel-import');
  }

  // Lightweight RT JSONs (Codex2API { rt, remark }, email-less OpenCode { refreshToken: '1//...|proj' }, custom single-object key, dictionary map, outer csrf wrapper)
  const lightweightBatch = parseRefreshTokenInput(JSON.stringify([
    { rt: 'rt_codex2api_primary_01', remark: 'Codex主力' },
    { token: 'rt.1.codex2api_secondary_02', email: 'c2@example.test', name: '显式名称优先', remark: '次选备注' },
    { refreshToken: '1//04OpenCodeNoEmail_03|proj-alpha|managed-beta', remark: '无邮箱OpenCode' },
    { email: 'custom-field@example.test', custom_oauth_rt: '1//04CustomKey_04', remark: '自定义字段不抢名' },
    { token: 'csrf-ignore-me', data: { rt: 'rt-0123456789abcdefghijklmnopqrstuvwxyzABCDEF_05', remark: '穿透外层token' } },
    { '字典一号': 'rt_dict_one_06', '字典二号': 'rt_dict_two_07' },
  ]));
  assert.equal(lightweightBatch?.errors?.length, 0);
  assert.deepEqual(lightweightBatch?.tokens?.map(t => [t.platform, t.label, t.email || null, t.token]), [
    ['codex', 'Codex主力', null, 'rt_codex2api_primary_01'],
    ['codex', '显式名称优先', 'c2@example.test', 'rt.1.codex2api_secondary_02'],
    ['agy', '无邮箱OpenCode', null, '1//04OpenCodeNoEmail_03'],
    ['agy', '自定义字段不抢名', 'custom-field@example.test', '1//04CustomKey_04'],
    ['codex', '穿透外层token', null, 'rt-0123456789abcdefghijklmnopqrstuvwxyzABCDEF_05'],
    ['codex', '字典一号', null, 'rt_dict_one_06'],
    ['codex', '字典二号', null, 'rt_dict_two_07'],
  ]);

  // Plain-text 'email: ... rt: ...' key-value lines & pipe tables must not mistake reserved keys for remarks or corrupt pipe columns
  const kvAndPipe = parseRefreshTokenInput([
    'email: kvuser@example.test, rt: 1//04KvLineCleanToken',
    'rt: rt_bare_kv_codex_token',
    'pipeuser@example.test | PassWord! | 1//04PipeTableCleanToken',
  ].join('\n'));
  assert.equal(kvAndPipe?.errors?.length, 0);
  assert.deepEqual(kvAndPipe?.tokens?.map(t => [t.platform, t.label || null, t.email || null, t.token]), [
    ['agy', 'kvuser', 'kvuser@example.test', '1//04KvLineCleanToken'],
    ['codex', null, null, 'rt_bare_kv_codex_token'],
    ['agy', 'pipeuser', 'pipeuser@example.test', '1//04PipeTableCleanToken'],
  ]);

  // Short-lived v1.eyJ... 4-part JWT, scalar { token: 'ya29...' }, and accidental '1//a|1//b' inside JSON string are deterministically caught
  assert.match(parseRefreshTokenInput('v1.eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlMTIz')?.errors?.[0]?.error || '', /短期 Access Token/);
  assert.match(parseRefreshTokenInput(JSON.stringify({ token: 'ya29.a0ShortLivedScalarToken123456' }))?.errors?.[0]?.error || '', /ya29/);
  assert.equal(parseRefreshTokenInput(JSON.stringify({ refreshToken: '1//04First|1//04Second' }))?.errors?.length, 1);

  // Independent review regressions (AGS-0040 & AGS-0041):
  // 1) Standalone & 'email----token' last-column tokens containing '----' pass intact to renewal/pool; ambiguous multi-column '----' fails closed without truncation
  const seenCodexTokens = [];
  const codexAdapter = require('../dist/agents/codex').codexAgent;
  const origCompleteCodex = codexAdapter.completeImportedLogin;
  codexAdapter.completeImportedLogin = async (dir, tok) => {
    seenCodexTokens.push(tok);
    const slug = seenCodexTokens.length === 1 ? 'fourdash' : `mock-${seenCodexTokens.length}`;
    const idJwt = `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: `sub-${slug}`, email: `${slug}@example.test` })).toString('base64url')}.sig`;
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: idJwt, refresh_token: tok, id_token: idJwt, account_id: `ws-${slug}` },
    }));
    return 'plus';
  };
  try {
    const fourDashCodex = 'rt_fixtureAlpha----fixtureBeta';
    const codexFourDashRes = await invoke('import-refresh-tokens', fourDashCodex, 'codex');
    assert.equal(codexFourDashRes.ok, true);
    assert.deepEqual(seenCodexTokens, [fourDashCodex]);
    const savedCodexFourDash = JSON.parse(readCredentialFile(path.join(store.profileDir('codex', 'fourdash'), 'auth.json')));
    assert.equal(savedCodexFourDash.tokens.refresh_token, fourDashCodex);

    const fourDashAgy = '1//fixtureAlpha----fixtureBeta';
    const agyFourDashRes = await invoke('import-refresh-tokens', `fixture@example.test----${fourDashAgy}`, 'agy');
    assert.equal(agyFourDashRes.ok, true);
    assert.deepEqual(agyFourDashRes.imported, ['agy/fixture']);
    const savedAgyFourDash = JSON.parse(readCredentialFile(path.join(store.profileDir('agy', 'fixture'), 'jetski-standalone-oauth-token')));
    assert.equal(savedAgyFourDash.token.refresh_token, fourDashAgy);

    // Quoted multi-column and .env unquoted also preserve '----'
    assert.equal(parseRefreshTokenInput('REFRESH_TOKEN=rt_envAlpha----envBeta')?.tokens?.[0]?.token, 'rt_envAlpha----envBeta');
    assert.equal(parseRefreshTokenInput('q@example.test----Pass!----"1//quotedAlpha----quotedBeta"')?.tokens?.[0]?.token, '1//quotedAlpha----quotedBeta');

    // Ambiguous column ownership fails closed with zero CLI calls and zero pool writes
    const callsBeforeAmbig = seenCodexTokens.length;
    for (const ambigLine of [
      'ambig1@example.test----Pass!----1//ambigAlpha----ambigBeta',
      '1//ambigAlpha----ambigBeta----ambig2@example.test',
      '备注----rt_ambigAlpha----ambigBeta',
      'ambig3@example.test----1//paddedAlpha==----ambigBeta',
    ]) {
      const ambigParsed = parseRefreshTokenInput(ambigLine);
      assert.equal(ambigParsed?.tokens?.length, 0, ambigLine);
      assert.match(ambigParsed?.errors?.[0]?.error || '', /加上引号|JSON/, ambigLine);
    }
    const ambigImport = await invoke('import-refresh-tokens', '备注----rt_ambigAlpha----ambigBeta', 'codex');
    assert.equal(ambigImport.ok, false);
    assert.match(ambigImport.error, /加上引号|JSON/);
    assert.equal(seenCodexTokens.length, callsBeforeAmbig);

    // 2) Conflicting refresh aliases in the same JSON object fail closed across BOTH online and offline entry points with zero renewal/writes
    for (const conflictObj of [
      { refresh_token: 'rt_conf_a', rt: 'rt_conf_b' },
      { refresh_token: 'rt_conf_c', refreshToken: 'rt_conf_d' },
      { tokens: { refresh_token: 'rt_conf_inner' }, rt: 'rt_conf_outer' },
      { email: 'conf-agy@example.test', refresh_token: '1//04ConfOne', rt: '1//04ConfTwo' },
    ]) {
      const payload = JSON.stringify(conflictObj);
      const onlineRes = await invoke('import-refresh-tokens', payload, 'codex');
      assert.equal(onlineRes.ok, false, payload);
      assert.match(onlineRes.error, /冲突的凭据字段/, payload);
      const offlineRes = await invoke('preview-credentials', payload, 'codex');
      assert.equal(offlineRes.ok, false, payload);
      assert.match(offlineRes.error, /冲突的凭据字段/, payload);
    }
    const partialConflict = await invoke('import-refresh-tokens', JSON.stringify([
      { refresh_token: 'rt_row1_a', rt: 'rt_row1_b' },
      { rt: 'rt_row2_clean' },
    ]), 'codex');
    assert.equal(partialConflict.ok, true);
    assert.equal(partialConflict.failed.length, 1);
    assert.match(partialConflict.failed[0].error, /冲突的凭据字段/);
    assert.deepEqual(seenCodexTokens.slice(-1), ['rt_row2_clean']);

    // 3) Mixed JSON array containing go-keyring-base64 (or bare Base64 JSON) + bare RT routes to offline preview without dropping the full account
    const mixedFullKr = 'go-keyring-base64:' + Buffer.from(JSON.stringify({
      auth_method: 'consumer', id_token_email: 'mixed-full@example.test',
      token: { access_token: 'ya29.mixedFull', refresh_token: '1//04MixedFullAccount' },
    })).toString('base64');
    const mixedPayload = JSON.stringify([mixedFullKr, '1//04MixedBareOnly']);
    assert.equal(parseRefreshTokenInput(mixedPayload), null);
    const mixedPreview = await invoke('preview-credentials', mixedPayload, 'agy');
    assert.deepEqual(mixedPreview.items.map(x => [x.state, x.email || null]), [
      ['ready', 'mixed-full@example.test'],
      ['error', null],
    ]);
    assert.match(mixedPreview.items[1].error, /单独粘贴/);
    const mixedCommit = await invoke('commit-import', mixedPreview.id, [mixedPreview.items[0].key], { [mixedPreview.items[0].key]: 'mixed-full' });
    assert.deepEqual(mixedCommit.imported, ['agy/mixed-full']);

    // 4) Pretty-printed indented JSON array as bare Base64 ('Wwog...') previews & imports cleanly, while trailing chars after '=' block the entire multi-line batch
    const { isEncodedJsonPayload } = require('../renderer/token-import.js');
    const prettyArrayB64 = Buffer.from(JSON.stringify([
      { email: 'pretty-b64-1@example.test', rt: '1//04PrettyB64One' },
      { email: 'pretty-b64-2@example.test', rt: '1//04PrettyB64Two' },
    ], null, 2)).toString('base64');
    assert.match(prettyArrayB64, /^Ww/);
    assert.equal(isEncodedJsonPayload(prettyArrayB64), true);
    assert.equal(parseRefreshTokenInput(prettyArrayB64), null);
    const prettyPreview = await invoke('preview-credentials', prettyArrayB64, 'agy');
    assert.deepEqual(prettyPreview.items.map(x => [x.state, x.email]), [
      ['ready', 'pretty-b64-1@example.test'],
      ['ready', 'pretty-b64-2@example.test'],
    ]);
    await invoke('cancel-import');

    const padLine1 = Buffer.from(JSON.stringify({ email: 'pad1@example.test', rt: '1//04PadLineOne_A' })).toString('base64');
    const padLine2 = Buffer.from(JSON.stringify({ email: 'pad2@example.test', rt: '1//04PadLineTwo_' })).toString('base64');
    assert.ok(padLine2.endsWith('='));
    for (const badBatch of [
      `${padLine1}\n${padLine2}ABCD`,
      `go-keyring-base64:${padLine1}\ngo-keyring-base64:${padLine2}ABCD`,
      `${padLine1}\n${padLine2}==`,
    ]) {
      assert.equal(isEncodedJsonPayload(badBatch), false, badBatch);
      const badRes = await invoke('preview-credentials', badBatch, 'agy');
      assert.equal(badRes.ok, false, badBatch);
    }

    // 5) Round-2 independent review regressions:
    // 5a) Full 72-combination matrix (6 prefixes x 6 input forms x internal '---' / '----') behaves identically in single-line, batch, and file drop
    const matrixPrefixes = [
      ['codex', sep => `rt_ShortA01${sep}restMoreThan32Chars1234123451234567890`],
      ['codex', sep => `rt.1.ShortA01${sep}restMoreThan32Chars1234123451234567890`],
      ['codex', sep => `rt-1-ShortA01${sep}restMoreThan32Chars1234123451234567890`],
      ['codex', sep => `rt-LongStartA01${sep}restMoreThan32Chars1234123451234567890`],
      ['agy', sep => `1//04ShortA01${sep}restMoreThan32Chars1234123451234567890`],
      ['agy', sep => `1/LongStartA01${sep}restMoreThan32Chars1234123451234567890`],
    ];
    for (const [plat, buildTok] of matrixPrefixes) {
      for (const sep of ['---', '----']) {
        const tok = buildTok(sep);
        const forms = [
          tok,
          `alpha@example.test----${tok}`,
          `export REFRESH_TOKEN="${tok}"`,
          JSON.stringify({ refresh_token: tok }),
          `// jsonc\n{\n  "rt": ${JSON.stringify(tok)},\n}`,
          `${JSON.stringify({ rt: tok })}\n${JSON.stringify({ rt: plat === 'agy' ? '1//04CompanionToken' : 'rt_CompanionToken' })}`,
        ];
        for (const sample of forms) {
          const singleParsed = parseRefreshTokenInput(sample);
          assert.equal(singleParsed?.errors?.length, 0, sample);
          assert.equal(singleParsed?.tokens?.[0]?.platform, plat, sample);
          assert.equal(singleParsed?.tokens?.[0]?.token, tok, sample);
        }
        // Single-line file drop on email----rt- / email----1/ loads tokenText cleanly (same as batch)
        const singleDropFile = path.join(root, `single-${plat}-${sep.length}.txt`);
        fs.writeFileSync(singleDropFile, `alpha@example.test----${tok}\n`);
        const singleDropped = await invoke('preview-import', 'auto', plat, singleDropFile);
        assert.equal(singleDropped.tokenText?.trim(), `alpha@example.test----${tok}`);
      }
      // Ambiguous multi-column with early '----' inside <20 / <32 char prefix still fails closed on single line
      const earlyAmbig = `备注----${buildTok('----')}`;
      assert.equal(parseRefreshTokenInput(earlyAmbig)?.tokens?.length, 0, earlyAmbig);
      assert.match(parseRefreshTokenInput(earlyAmbig)?.errors?.[0]?.error || '', /加上引号|JSON/, earlyAmbig);
    }

    // 5b) Nested tokens + outer scalar token conflict AND duplicate JSON keys fail closed across paste, file drop, import-refresh-tokens, and preview-credentials with zero renewals/writes
    const callsBeforeRound2 = seenCodexTokens.length;
    for (const [badPlat, badRaw, expectedPattern] of [
      ['codex', '{"tokens":{"refresh_token":"rt_Inner"},"token":"rt_Outer"}', /冲突的凭据字段/],
      ['agy', '{"token":{"refresh_token":"1//04Inner"},"rt":"1//04Outer"}', /冲突的凭据字段/],
      ['codex', '{"tokens":{"refresh_token":"rt_Inner"},"token":{"refresh_token":"rt_Other"}}', /冲突的凭据字段/],
      ['codex', '{"refresh_token":"rt_A","refresh_token":"rt_B"}', /重复字段/],
      ['codex', '[{"rt":"rt_CleanBefore"},{"refresh_token":"rt_Dup1","refresh_token":"rt_Dup2"}]', /重复字段/],
      ['codex', '{"data":"{\\"rt\\":\\"rt_StrA\\",\\"rt\\":\\"rt_StrB\\"}"}', /重复字段/],
    ]) {
      const parsedBad = parseRefreshTokenInput(badRaw);
      assert.equal(parsedBad?.tokens?.length || 0, 0, badRaw);
      assert.match(parsedBad?.errors?.[0]?.error || '', expectedPattern, badRaw);

      const onlineBad = await invoke('import-refresh-tokens', badRaw, badPlat);
      assert.equal(onlineBad.ok, false, badRaw);
      assert.match(onlineBad.error, expectedPattern, badRaw);

      const offlineBad = await invoke('preview-credentials', badRaw, badPlat);
      assert.equal(offlineBad.ok, false, badRaw);
      assert.match(offlineBad.error, expectedPattern, badRaw);

      const badFile = path.join(root, 'bad-conflict-or-dup.json');
      fs.writeFileSync(badFile, badRaw);
      const droppedBad = await invoke('preview-import', 'auto', badPlat, badFile);
      assert.equal(droppedBad.tokenText, undefined, badRaw);
      if (droppedBad.ok === false) assert.match(droppedBad.error, expectedPattern, badRaw);
      else {
        assert.equal(droppedBad.items?.[0]?.state, 'error', badRaw);
        assert.match(droppedBad.items?.[0]?.error || '', expectedPattern, badRaw);
        await invoke('cancel-import');
      }
    }
    assert.equal(seenCodexTokens.length, callsBeforeRound2);
    // Benign outer token: 'csrf' alongside nested tokens continues to work without false conflict
    assert.equal(parseRefreshTokenInput('{"tokens":{"refresh_token":"rt_BenignInner"},"token":"csrf"}')?.tokens?.[0]?.token, 'rt_BenignInner');

    // 6) Round-3 independent review regressions:
    // 6a) JSONC (leading '//' or '/*' comments, trailing comma followed by comment) & truncated/malformed JSON never fall back to line-by-line scavenging
    const callsBeforeRound3 = seenCodexTokens.length;
    for (const [badPlat, badDoc, expectedRe] of [
      ['codex', '// 备用账号\n{"refresh_token":"rt_First","refresh_token":"rt_Last"}', /重复字段/],
      ['codex', '/* 头部注释 */\n{"tokens":{"refresh_token":"rt_Inner"},"token":"rt_Outer"}', /冲突的凭据字段/],
      ['codex', '{"refresh_token":"rt_Unfinished"', /JSON 语法不完整/],
      ['codex', '// 残缺 JSONC\n{"refresh_token":"rt_UnfinishedJsonc"', /JSON 语法不完整/],
      ['codex', '[{"rt":"rt_ArrayUnfinished"', /JSON 语法不完整/],
      ['codex', '/* 未闭合注释\n{"rt":"rt_UnclosedComment"}', /JSON 语法不完整/],
      ['codex', '```json\n{"rt":"rt_UnclosedFence"}', /JSON 语法不完整/],
      ['codex', '# 非法井号头\n{"refresh_token":"rt_HashA","refresh_token":"rt_HashB"}', /JSON 语法不完整/],
    ]) {
      const parsedDoc = parseRefreshTokenInput(badDoc);
      assert.equal(parsedDoc?.tokens?.length || 0, 0, badDoc);
      if (parsedDoc !== null) assert.match(parsedDoc?.errors?.[0]?.error || '', expectedRe, badDoc);

      const onlineDoc = await invoke('import-refresh-tokens', badDoc, badPlat);
      assert.equal(onlineDoc.ok, false, badDoc);
      assert.match(onlineDoc.error, expectedRe, badDoc);

      const offlineDoc = await invoke('preview-credentials', badDoc, badPlat);
      assert.equal(offlineDoc.ok, false, badDoc);
      assert.match(offlineDoc.error, expectedRe, badDoc);

      const docFile = path.join(root, 'round3-bad.jsonc');
      fs.writeFileSync(docFile, badDoc);
      const droppedDoc = await invoke('preview-import', 'auto', badPlat, docFile);
      assert.equal(droppedDoc.tokenText, undefined, badDoc);
      if (droppedDoc.ok === false) assert.match(droppedDoc.error, expectedRe, badDoc);
      else {
        assert.equal(droppedDoc.items?.[0]?.state, 'error', badDoc);
        assert.match(droppedDoc.items?.[0]?.error || '', expectedRe, badDoc);
        await invoke('cancel-import');
      }
    }
    assert.equal(seenCodexTokens.length, callsBeforeRound3);

    // Valid JSONC with leading comment + trailing comma before line comment preserves Antigravity email/remark in desktop-only offline preview (no agy CLI needed)
    const validAgyJsonc = [
      '// Antigravity 个人账号 JSONC',
      '{',
      '  "email": "jsonc-agy@example.test",',
      '  "rt": "1//04JsoncAgyPersonalToken",',
      '  "remark": "[工作] 美区JSONC", // 尾随逗号后接行注释',
      '}',
    ].join('\n');
    assert.equal(parseRefreshTokenInput(validAgyJsonc), null);
    const jsoncFile = path.join(root, 'personal-agy.jsonc');
    fs.writeFileSync(jsoncFile, validAgyJsonc);
    for (const preview of [
      await invoke('preview-credentials', validAgyJsonc, 'agy'),
      await invoke('preview-import', 'auto', 'agy', jsoncFile),
    ]) {
      assert.equal(preview.tokenText, undefined);
      assert.equal(preview.items?.[0]?.state, 'ready');
      assert.equal(preview.items?.[0]?.email, 'jsonc-agy@example.test');
      assert.equal(preview.items?.[0]?.profile, '[工作] 美区JSONC');
      await invoke('cancel-import');
    }
    const jsoncPreviewToSave = await invoke('preview-credentials', validAgyJsonc, 'agy');
    const jsoncCommit = await invoke('commit-import', jsoncPreviewToSave.id, [jsoncPreviewToSave.items[0].key], { [jsoncPreviewToSave.items[0].key]: jsoncPreviewToSave.items[0].profile });
    assert.deepEqual(jsoncCommit.imported, ['agy/[工作] 美区JSONC']);
    const savedJsoncAgy = JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '[工作] 美区JSONC'), 'jetski-standalone-oauth-token')));
    assert.equal(savedJsoncAgy.id_token_email, 'jsonc-agy@example.test');

    // Plain-text lists with '//' or '#' comments and single-line JSON field snippets continue to work
    const commentedPlainList = parseRefreshTokenInput('// 第一组\nrt_CommentListOne\n# 第二组\n"refresh_token": "1//04SingleFieldSnippet",');
    assert.equal(commentedPlainList?.errors?.length, 0);
    assert.deepEqual(commentedPlainList?.tokens?.map(t => t.token), ['rt_CommentListOne', '1//04SingleFieldSnippet']);

    // 6b) Bracket/brace/tilde display names and remarks ('[工作] 备用', '[1]', '{主力}', '~备用') never alter import mode and preserve naming priority across paste, file drop, and commit
    for (const [field, displayVal, tokenVal] of [
      ['remark', '[工作] 备用', 'rt_SyntheticFixtureWork12345'],
      ['name', '[工作] 正式名', 'rt_SyntheticBracketName23456'],
      ['remark', '[1]', 'rt_SyntheticNumericBracket345'],
      ['name', '{主力} 节点', 'rt_SyntheticBraceName456789'],
      ['remark', '~波浪备注', 'rt_SyntheticTildeRemark56789'],
    ]) {
      const specialJson = JSON.stringify({ rt: tokenVal, [field]: displayVal });
      const specialParsed = parseRefreshTokenInput(specialJson);
      assert.equal(specialParsed?.errors?.length, 0, specialJson);
      assert.equal(specialParsed?.tokens?.[0]?.token, tokenVal, specialJson);
      assert.equal(specialParsed?.tokens?.[0]?.label, displayVal, specialJson);

      const specialFile = path.join(root, 'special-name.json');
      fs.writeFileSync(specialFile, specialJson);
      const droppedSpecial = await invoke('preview-import', 'auto', 'codex', specialFile);
      assert.equal(droppedSpecial.tokenText, specialJson);
    }
    const bracketImportRes = await invoke('import-refresh-tokens', JSON.stringify({ rt: 'rt_SyntheticFixtureWork12345', remark: '[工作] 备用' }), 'codex');
    assert.equal(bracketImportRes.ok, true);
    assert.deepEqual(bracketImportRes.imported, ['codex/[工作] 备用']);
    const priorityParsed = parseRefreshTokenInput(JSON.stringify({ name: '[优先] 名称', remark: '[次选] 备注', rt: 'rt_PriorityBracketCheck' }));
    assert.equal(priorityParsed?.tokens?.[0]?.label, '[优先] 名称');
  } finally {
    codexAdapter.completeImportedLogin = origCompleteCodex;
  }
});

test('unsupported account switching is rejected before inspecting or quitting running clients',async()=>{
  const agent=require('../dist/accounts').resolveAgent('agy');
  const clients=require('../dist/clients');
  const previousSupport=agent.switchSupport,previousRunning=clients.runningClients;
  let inspected=0;
  agent.switchSupport=()=> '官方共用认证不支持文件切换';
  clients.runningClients=async()=>{inspected++;return ['Antigravity'];};
  try {
    const result=await invoke('use-profile','agy','unused');
    assert.equal(result.ok,false);assert.match(result.error,/共用认证/);assert.equal(inspected,0);
  } finally {agent.switchSupport=previousSupport;clients.runningClients=previousRunning;}
});
test('Desktop-only Antigravity restores backups; GUI use-profile invalidates stale confirmation when CLI changes B->C or marker active state flips during final async session check', { skip: process.platform !== 'darwin' }, async t => {
  const native = require('../dist/antigravity-native');
  const clients = require('../dist/clients');
  const accounts = require('../dist/accounts');
  const agyAgent = accounts.resolveAgent('agy');
  const prevReadNative = native.readNativeToken;
  const prevWriteNative = native.writeNativeToken;
  const prevRunning = clients.runningClients;
  const prevShared = native.sharedAntigravitySessions;
  const prevSwitchSupport = agyAgent.switchSupport;
  const prevNativeEnabled = agyAgent.nativeEnabled;
  const gemini = path.join(root, '.gemini');
  const cliPath = path.join(gemini, 'antigravity-cli/antigravity-oauth-token');
  const desktopPath = path.join(gemini, native.NATIVE_TOKEN_FILE);
  const desktopMarker = path.join(gemini, 'cache/antigravity-keyring-unavailable');
  const makeTok = (email, gen = 1) => Buffer.from(JSON.stringify({
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: `a-${email}-${gen}`, refresh_token: `r-${email}-${gen}`, expiry: new Date(1795000000000 + gen * 60000).toISOString() },
  }));
  const keychain = mockKeychainCommands(makeTok('kc-a@example.test', 1));
  keychain.state.verifyRetiredPayload = true;
  native.readNativeToken = realReadNative;
  native.writeNativeToken = realWriteNative;
  clients.runningClients = async () => [];
  agyAgent.nativeEnabled = true;
  agyAgent.switchSupport = () => undefined;
  try {
    fs.rmSync(gemini, { recursive: true, force: true });
    let cliState = 'missing';
    t.mock.method(agyAgent, 'cliStatus', () => ({ state: cliState }));
    assert.equal(agyAgent.management().quota, false);
    const launch = t.mock.method(clients, 'openClients', async names => assert.deepEqual(names, ['Antigravity']));
    const login = await invoke('login-status', 'agy');
    assert.equal(login.email, 'kc-a@example.test');
    assert.equal((await invoke('save-profile', 'agy', 'AGY-A')).ok, true);
    cliState = 'ready';
    t.mock.method(require('../dist/antigravity-cli'), 'startAcpLogin', () => {
      cliState = 'outdated';
      const refused = Promise.reject(new Error('fixture: unsupported acp'));
      return { link: refused, complete: refused, stop: async () => {} };
    });
    assert.match((await invoke('launch-login', 'agy')).error, /unsupported acp/);
    assert.equal((await invoke('launch-login', 'agy')).ok, true);
    assert.equal(launch.mock.callCount(), 1);
    launch.mock.restore();
    atomicWrite(path.join(store.profileDir('agy', 'AGY-TARGET'), agyAgent.authFiles[0]), makeTok('target@example.test', 1));

    const target = store.profileDir('agy', 'AGY-TARGET');
    store.writeProfileMeta('agy', 'AGY-A', { email: 'kc-a@example.test', snapshot: { available: true, plan: 'Google AI Pro' } });
    selectedFile = path.join(root, 'desktop-only.ags');
    atomicWrite(selectedFile, await backup.exportBackup([{ agent:'agy', profile:'AGY-TARGET' }], 'fixture-pass'));
    fs.rmSync(target, { recursive:true });
    const selected = await invoke('preview-import', 'backup');
    const unlocked = await invoke('unlock-import', selected.id, 'fixture-pass');
    const restoredBackup = await invoke('commit-import', unlocked.id, [unlocked.items[0].key]);
    assert.deepEqual(restoredBackup.imported, ['agy/AGY-TARGET']);
    const savedStatus = accounts.dashboard().find(agent => agent.id === 'agy');
    assert.equal(savedStatus.active, 'AGY-A');
    assert.equal(savedStatus.status.plan, 'Google AI Pro');
    assert.equal(savedStatus.profiles.find(p => p.name === 'AGY-TARGET').meta.email, 'target@example.test');
    const newerDesktop = t.mock.method(agyAgent, 'desktopLogin', () => makeTok('kc-a@example.test', 2));
    const local = (await invoke('get-status')).find(agent => agent.id === 'agy');
    assert.equal(local.active, 'AGY-A');
    assert.equal(local.status.plan, 'Google AI Pro');
    assert.equal(local.status.quota, undefined);
    newerDesktop.mock.restore();

    const big = Buffer.from(JSON.stringify({ ...JSON.parse(makeTok('long@example.test')), id_token: 'x'.repeat(8000) }));
    atomicWrite(path.join(store.profileDir('agy', 'AGY-LONG'), agyAgent.authFiles[0]), big);
    for (const running of [[], ['Antigravity']]) {
      clients.runningClients = async () => running;
      const before = confirmations.length, oldItem = keychain.state.stored;
      confirmationResponse = 0;
      assert.deepEqual(await invoke('use-profile', 'agy', 'AGY-LONG'), { canceled: true });
      assert.equal(confirmations.length, before + 1);
      const question = confirmations.at(-1);
      assert.equal(question.defaultId, 0);
      assert.match(question.buttons.join(' '), running.length ? /退出并切换/ : /使用文件并切换/);
      assert.match(question.detail, /文件/);
      assert.match(question.detail, /0600/);
      assert.equal(keychain.state.stored, oldItem);
      assert.equal(fs.existsSync(cliPath), false);
      assert.equal(fs.existsSync(desktopPath), false);
    }
    const desktopActions = [];
    let running = true;
    clients.runningClients = async () => running ? ['Antigravity'] : [];
    t.mock.method(clients, 'quitClients', async () => { running = false; desktopActions.push('quit'); });
    t.mock.method(clients, 'openClients', async () => { running = true; desktopActions.push('open'); });
    native.sharedAntigravitySessions = async () => [];
    const nativeDialogs = confirmations.length;
    let interrupted = true;
    t.mock.method(agyAgent, 'hasInterruptedSwitch', () => interrupted);
    t.mock.method(agyAgent, 'recoverInterruptedSwitch', async () => { interrupted = false; });
    const traySwitch = decision => invoke('use-profile', 'agy', 'AGY-LONG', 'tray', decision);
    const initial = (await traySwitch()).confirmation;
    assert.deepEqual(initial, { token: initial.token, clients: ['Antigravity'], interrupted: true, unsaved: undefined, migration: false });
    assert.equal(interrupted, true);
    assert.deepEqual(desktopActions, []);
    const unmanaged = makeTok('unsaved@example.test');
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    fs.writeFileSync(cliPath, unmanaged);
    // The CLI login changed after showing the question. The old consent cannot quit the desktop or recover.
    const renewed = (await traySwitch({ token: initial.token })).confirmation;
    assert.notEqual(renewed.token, initial.token);
    assert.equal(interrupted, true);
    assert.deepEqual(desktopActions, []);
    const next = (await traySwitch({ token: renewed.token })).confirmation;
    assert.deepEqual(next, { token: next.token, clients: ['Antigravity'], interrupted: false, unsaved: { detail: 'CLI 登录 unsaved@example.test 尚未保存。', saveByDefault: true }, migration: true });
    assert.deepEqual(desktopActions, ['quit', 'open']);
    assert.deepEqual(fs.readFileSync(cliPath), unmanaged);
    const poolBefore = store.listProfiles('agy');
    const replay = (await traySwitch({ token: renewed.token, saveUnmanaged: false })).confirmation;
    assert.notEqual(replay.token, next.token);
    assert.deepEqual(desktopActions, ['quit', 'open']);
    assert.deepEqual(store.listProfiles('agy'), poolBefore);
    desktopActions.length = 0;
    const applied = await traySwitch({ token: replay.token, saveUnmanaged: true });
    assert.equal(confirmations.length, nativeDialogs);
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(desktopActions, ['quit', 'open']);
    assert.equal(keychain.state.stored, null);
    assert.deepEqual(fs.readFileSync(cliPath), big);
    assert.deepEqual(fs.readFileSync(desktopPath), big);
    clients.runningClients = async () => [];
    const canceledFrequent = await invoke('use-profile', 'agy', 'AGY-A');
    assert.deepEqual(canceledFrequent, { canceled: true });
    assert.equal(confirmations.at(-1).type, 'warning');
    assert.match(confirmations.at(-1).message, /刚刚已切换过账号/);
    confirmationResponse = 1;
    const restored = await invoke('use-profile', 'agy', 'AGY-A');
    confirmationResponse = 0;
    assert.equal(restored.ok, true, restored.error);
    fs.rmSync(path.join(store.STORE_DIR, 'switch-activity.json'), { force: true });
    const nativeAfterFrequent = confirmations.length;
    const activeItem = keychain.state.stored;
    let inventories = 0;
    // The desktop starts during the transaction, after preflight and its initial process inventory.
    clients.runningClients = async () => ++inventories >= 3 ? ['Antigravity'] : [];
    const reopened = await invoke('use-profile', 'agy', 'AGY-TARGET', 'tray');
    assert.match(reopened.error, /重新打开/);
    assert.equal(keychain.state.stored, activeItem);
    clients.runningClients = async () => [];
    assert.equal((await invoke('use-profile', 'agy', 'AGY-TARGET', 'tray')).ok, true);
    fs.rmSync(path.join(store.STORE_DIR, 'switch-activity.json'), { force: true });
    assert.equal((await invoke('use-profile', 'agy', 'AGY-A', 'tray')).ok, true);
    assert.equal(confirmations.length, nativeAfterFrequent);
    fs.rmSync(path.join(store.STORE_DIR, 'switch-activity.json'), { force: true });

    // Case 1: CLI holds unmanaged B when user confirms discard (response=1), then during final async sharedAntigravitySessions(), CLI changes B -> C!
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    const tokB = makeTok('cli-b@example.test', 1), tokC = makeTok('cli-c@example.test', 1);
    fs.writeFileSync(cliPath, tokB);
    confirmationResponse = 1; // "不保存并切换"
    native.sharedAntigravitySessions = async () => {
      // Simulate official CLI logging into C right during the last async check before writeNativeToken!
      fs.writeFileSync(cliPath, tokC);
      return [];
    };
    const r1 = await invoke('use-profile', 'agy', 'AGY-TARGET');
    assert.equal(r1.ok, false);
    assert.match(r1.error || '', /确认期间|已变化/);
    assert.deepEqual(fs.readFileSync(cliPath), tokC, 'new CLI login C must not be deleted by stale confirmation');
    assert.equal(keychain.state.stored, 'go-keyring-base64:' + makeTok('kc-a@example.test', 1).toString('base64'));

    // User can now re-confirm cleanly on C:
    native.sharedAntigravitySessions = async () => [];
    confirmationResponse = undefined; // accept the recommended action
    const r1Retry = await invoke('use-profile', 'agy', 'AGY-TARGET');
    assert.equal(r1Retry.ok, true, r1Retry.error);
    assert.equal(confirmations.at(-1).defaultId, 2);
    assert.equal(confirmations.at(-1).detail, 'CLI 登录 cli-c@example.test 尚未保存。');
    assert.equal(fs.existsSync(cliPath), false);
    assert.equal(store.listProfiles('agy').some(p => agyAgent.identity(store.profileDir('agy', p))?.email === 'cli-c@example.test'), true);
    fs.rmSync(path.join(store.STORE_DIR, 'switch-activity.json'), { force: true });

    // Case 2: Desktop marker flips from expired (>1h) to active (<1h) via mtime touch ONLY during final async check!
    keychain.state.stored = 'go-keyring-base64:' + makeTok('kc-a@example.test', 1).toString('base64');
    fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
    fs.mkdirSync(path.dirname(desktopMarker), { recursive: true });
    const deskTok = makeTok('cli-c@example.test', 1); // already in pool, so needsUnmanagedChoice is false!
    fs.writeFileSync(desktopPath, deskTok);
    fs.writeFileSync(desktopMarker, '');
    const expiredTs = (Date.now() - 7200_000) / 1000;
    fs.utimesSync(desktopMarker, expiredTs, expiredTs); // marker expired -> active identity is kc-a
    native.sharedAntigravitySessions = async () => {
      const freshTs = Date.now() / 1000;
      fs.utimesSync(desktopMarker, freshTs, freshTs); // marker now active -> flips active identity without changing file bytes!
      return [];
    };
    const r2 = await invoke('use-profile', 'agy', 'AGY-TARGET');
    assert.equal(r2.ok, false);
    assert.match(r2.error || '', /确认期间|已变化/);
    assert.deepEqual(fs.readFileSync(desktopPath), deskTok);
    assert.equal(fs.existsSync(desktopMarker), true);
  } finally {
    confirmations.length = 0;
    confirmationResponse = 0;
    fs.rmSync(gemini, { recursive: true, force: true });
    fs.rmSync(path.join(store.STORE_DIR, 'agy'), { recursive: true, force: true });
    keychain.restore();
    native.readNativeToken = prevReadNative;
    native.writeNativeToken = prevWriteNative;
    clients.runningClients = prevRunning;
    native.sharedAntigravitySessions = prevShared;
    agyAgent.switchSupport = prevSwitchSupport;
    agyAgent.nativeEnabled = prevNativeEnabled;
  }
});
test('actual import IPC selects encrypted file before password, supports retry and commits only selection', async () => {
  const profiles = ['source', 'unselected'];
  for (const name of profiles) atomicWrite(path.join(store.profileDir('codex', name), 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-' + name }));
  selectedFile=path.join(root,'fixture.ags');
  atomicWrite(selectedFile,await backup.exportBackup(profiles.map(profile => ({agent:'codex',profile})), 'test-password'));
  for (const name of profiles) fs.rmSync(store.profileDir('codex', name), {recursive:true});
  const selected=await invoke('preview-import','backup');
  assert.equal(selected.needsPassword,true); assert.equal(selected.fileName,'fixture.ags');
  assert.equal(selected.items,undefined); assert.equal(selected.ok,undefined);
  assert.deepEqual(store.listProfiles('codex'),[]);
  const wrong=await invoke('unlock-import',selected.id,'wrong-password');
  assert.equal(wrong.ok,false); assert.match(wrong.error,/密码不正确/);
  const unlocked=await invoke('unlock-import',selected.id,'test-password');
  assert.deepEqual(unlocked.items.map(item => item.profile), profiles);
  assert.deepEqual(store.listProfiles('codex'),[]);
  assert.equal((await invoke('commit-import', unlocked.id, ['codex/missing'])).ok, false);
  assert.deepEqual(store.listProfiles('codex'),[]);
  selectedFiles=[];
  try {
    for (const args of [['preview-import','credentials','codex'], ['preview-import','backup'], ['preview-credential-update','codex','source']]) {
      assert.deepEqual(await invoke(...args), {canceled:true});
    }
  } finally { selectedFiles=undefined; }
  const result=await invoke('commit-import',unlocked.id,[unlocked.items[0].key]);
  assert.deepEqual(result.imported,['codex/source']);
  assert.deepEqual(result.skipped,[]);
  assert.deepEqual(store.listProfiles('codex'), ['source']);
  assert.equal(codexAgent.identity(),undefined);
  assert.equal((await invoke('commit-import',unlocked.id,[unlocked.items[0].key])).ok,false);

  // Standard encrypted .ags archive with no comparable timestamps surfaces an opt-in update row.
  const noTs = token => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: 'opaque-' + token, refresh_token: token, account_id: 'ws-nots', id_token: jwt({ sub: 'u-nots', email: 'nots@example.test' }) },
  }));
  atomicWrite(path.join(store.profileDir('codex', '无时间卡'), 'auth.json'), noTs('rt-remote'));
  selectedFile = path.join(root, 'nots.ags');
  atomicWrite(selectedFile, await backup.exportBackup([{ agent: 'codex', profile: '无时间卡' }], 'test-password'));
  atomicWrite(path.join(store.profileDir('codex', '无时间卡'), 'auth.json'), noTs('rt-local'));
  store.writeProfileMeta('codex', '无时间卡', { snapshot: { state: 'ok', available: true } });
  const selNoTs = await invoke('preview-import', 'backup');
  const previewNoTs = await invoke('unlock-import', selNoTs.id, 'test-password');
  assert.equal(previewNoTs.items[0].state, 'update');
  assert.equal(previewNoTs.items[0].profile, '无时间卡');
  // Unchecking the update row keeps the local copy untouched.
  const uncheckedNoTs = await invoke('commit-import', previewNoTs.id, []);
  assert.equal(uncheckedNoTs.ok, true);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '无时间卡'), 'auth.json'))).tokens.refresh_token, 'rt-local');
  // Checking it updates the formal credential directly without creating .pending.
  const selNoTs2 = await invoke('preview-import', 'backup');
  const previewNoTs2 = await invoke('unlock-import', selNoTs2.id, 'test-password');
  const checkedNoTs = await invoke('commit-import', previewNoTs2.id, [previewNoTs2.items[0].key]);
  assert.deepEqual(checkedNoTs.updated, ['codex/无时间卡']);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', '无时间卡'), 'auth.json'))).tokens.refresh_token, 'rt-remote');
  assert.equal(fs.existsSync(path.join(store.profileDir('codex', '无时间卡'), 'auth.json.pending')), false);

  // Archive containing independent A and B logins reserves exact-name B regardless of entry order (both timed and untimed).
  const codexLogin = (token, lastRefresh) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', ...(lastRefresh ? { last_refresh: lastRefresh } : {}),
    tokens: { access_token: 'access-' + token, refresh_token: token, account_id: 'ws-order', id_token: jwt({ sub: 'u-order', email: 'order@example.test' }) },
  }));
  for (const withTime of [true, false]) {
    for (const order of [['A', 'B'], ['B', 'A']]) {
      fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
      const zip = new (require('yazl').ZipFile)();
      for (const name of order) {
        const bytes = codexLogin('rt-' + name + '-remote', withTime ? '2026-11-02T00:00:00Z' : undefined);
        zip.addBuffer(bytes, `codex/${name}/auth.json`);
        zip.addBuffer(Buffer.from(JSON.stringify({ email: 'order@example.test' })), `codex/${name}/_meta.json`);
      }
      zip.end();
      const archive = await backup.encryptBackup(await require('node:stream/consumers').buffer(zip.outputStream), 'test-password');
      selectedFile = path.join(root, `order-${withTime}-${order.join('')}.ags`);
      atomicWrite(selectedFile, archive);
      atomicWrite(path.join(store.profileDir('codex', 'B'), 'auth.json'), codexLogin('rt-B-local', withTime ? '2026-11-01T00:00:00Z' : undefined));
      store.writeProfileMeta('codex', 'B', { snapshot: { state: 'ok', available: true } });
      const sel = await invoke('preview-import', 'backup');
      const prev = await invoke('unlock-import', sel.id, 'test-password');
      const itemA = prev.items.find(i => i.key === 'codex/A');
      const itemB = prev.items.find(i => i.key === 'codex/B');
      assert.equal(itemA.state, 'ready', `order=${order} withTime=${withTime}`);
      assert.equal(itemB.state, 'update', `order=${order} withTime=${withTime}`);
      assert.equal(itemB.profile, 'B');
      const onlyB = await invoke('commit-import', prev.id, [itemB.key]);
      assert.deepEqual(onlyB.updated, ['codex/B']);
      assert.deepEqual(store.listProfiles('codex'), ['B']);
      assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', 'B'), 'auth.json'))).tokens.refresh_token, 'rt-B-remote');

      // Selecting only A (unchecking B) installs A as an independent card without touching local B.
      atomicWrite(path.join(store.profileDir('codex', 'B'), 'auth.json'), codexLogin('rt-B-local', withTime ? '2026-11-01T00:00:00Z' : undefined));
      const selOnlyA = await invoke('preview-import', 'backup');
      const prevOnlyA = await invoke('unlock-import', selOnlyA.id, 'test-password');
      const onlyA = await invoke('commit-import', prevOnlyA.id, ['codex/A']);
      assert.deepEqual(onlyA.imported, ['codex/A']);
      assert.deepEqual(new Set(store.listProfiles('codex')), new Set(['A', 'B']));
      assert.equal(fs.existsSync(path.join(store.profileDir('codex', 'B'), 'auth.json.pending')), false);
    }
  }

  // Antigravity archive full selection merges freshest same-grant bearer from backup-1 while single selection respects the older card.
  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyTok = (access, expiry) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'merge@example.test',
    token: { access_token: access, refresh_token: 'rt-agy-merge', expiry },
  }));
  const agyZip = new (require('yazl').ZipFile)();
  for (const [name, bytes] of [['个人-Pro', agyTok('access-nov1', '2026-11-01T00:00:00Z')], ['backup-1', agyTok('access-dec5', '2026-12-05T00:00:00Z')]]) {
    agyZip.addBuffer(bytes, `agy/${name}/${agy.authFiles[0]}`);
    agyZip.addBuffer(Buffer.from(JSON.stringify({ email: 'merge@example.test' })), `agy/${name}/_meta.json`);
  }
  agyZip.end();
  selectedFile = path.join(root, 'agy-merge.ags');
  atomicWrite(selectedFile, await backup.encryptBackup(await require('node:stream/consumers').buffer(agyZip.outputStream), 'test-password'));
  const selAll = await invoke('preview-import', 'backup');
  const prevAll = await invoke('unlock-import', selAll.id, 'test-password');
  assert.deepEqual(prevAll.items.map(i => i.state), ['ready', 'ready']);
  const fullRes = await invoke('commit-import', prevAll.id, prevAll.items.map(i => i.key));
  assert.deepEqual(fullRes.imported, ['agy/个人-Pro']);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '个人-Pro'), agy.authFiles[0]))).token.access_token, 'access-dec5');

  fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  const selOne = await invoke('preview-import', 'backup');
  const prevOne = await invoke('unlock-import', selOne.id, 'test-password');
  const formalItem = prevOne.items.find(i => i.key === 'agy/个人-Pro');
  const singleRes = await invoke('commit-import', prevOne.id, [formalItem.key]);
  assert.deepEqual(singleRes.imported, ['agy/个人-Pro']);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '个人-Pro'), agy.authFiles[0]))).token.access_token, 'access-nov1');

  // Non-empty pool with older formal card (Oct 1): full selection updates directly to Dec 5.
  atomicWrite(path.join(store.profileDir('agy', '个人-Pro'), agy.authFiles[0]), agyTok('access-oct1', '2026-10-01T00:00:00Z'));
  const selPoolAll = await invoke('preview-import', 'backup');
  const prevPoolAll = await invoke('unlock-import', selPoolAll.id, 'test-password');
  assert.deepEqual(prevPoolAll.items.map(i => i.state), ['update', 'update']);
  const poolAllRes = await invoke('commit-import', prevPoolAll.id, prevPoolAll.items.map(i => i.key));
  assert.deepEqual(poolAllRes.updated, ['agy/个人-Pro']);
  assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '个人-Pro'), agy.authFiles[0]))).token.access_token, 'access-dec5');
});

test('truncated encrypted files report corruption rather than asking for a password again', async () => {
  await assert.rejects(backup.decryptBackup(Buffer.from('AGS1'),'test-password'),/损坏/);
});

test('credential update IPC cancels file previews and binds pasted candidates to a single update commit',async()=>{
  const clients=require('../dist/clients');clients.runningClients=async()=>[];
  const logout=require('../dist/client-logout');logout.runningCodexSessions=async()=>[];
  const credential=token=>JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'fake',refresh_token:token,account_id:'update-target',id_token:jwt({sub:'update-member',email:'update@example.test','https://api.openai.com/auth':{chatgpt_account_id:'update-target',user_id:'update-member'}})}});
  const dir=store.profileDir('codex','expired-target');
  atomicWrite(path.join(dir,'auth.json'),credential('old'));
  store.writeProfileMeta('codex','expired-target',{snapshot:{state:'expired',authExpired:true,available:true}});
  selectedFile=path.join(root,'replacement.json');
  atomicWrite(selectedFile,credential('file-new'));
  const file=await invoke('preview-credential-update','codex','expired-target');
  assert.equal(file.updating,true);
  await invoke('cancel-import');
  assert.equal((await invoke('commit-credential-update',file.id)).ok,false);
  const pasted=await invoke('preview-credential-update','codex','expired-target',credential('new'));
  assert.equal(pasted.updating,true);assert.equal(pasted.profile,'expired-target');
  assert.equal((await invoke('commit-import',pasted.id,[pasted.items[0].key])).ok,false);
  assert.equal((await invoke('commit-credential-update',pasted.id)).ok,true);
  // Direct atomic update writes auth.json immediately with no .pending file and clears expired state.
  assert.equal(JSON.parse(readCredentialFile(path.join(dir,'auth.json'))).tokens.refresh_token,'new');
  assert.equal(fs.existsSync(path.join(dir,'auth.json.pending')),false);
  // Once updated, single-card update refuses re-preview unless marked expired again, and replay fails.
  assert.equal((await invoke('preview-credential-update','codex','expired-target',credential('another'))).ok,false);
  assert.equal((await invoke('commit-credential-update',pasted.id)).ok,false);
});

test('file and paste IPC share a multi-account preview and commit only selected editable names',async()=>{
  const file=path.join(root,'accounts.jsonl');
  const credential=(name,i)=>({name,tokens:{access_token:'fake',refresh_token:'batch-'+i,account_id:'batch-'+i}});
  const expired=credential('原名',2);
  expired.tokens.id_token=jwt({sub:'batch-member',email:'batch@example.test'});
  const saved=path.join(store.profileDir('codex','原名'),'auth.json');
  atomicWrite(saved,JSON.stringify({tokens:{...expired.tokens,refresh_token:'previous'}}));
  store.writeProfileMeta('codex','原名',{snapshot:{state:'expired',authExpired:true,available:true}});
  const document=[{tokens:{refresh_token:'incomplete'}},credential('批量甲',0),credential('批量乙',1),credential('重复',0),expired]
    .map(value=>JSON.stringify(value)).join('\n');
  atomicWrite(file,document);
  selectedFiles=[file];
  try {
    const preview=await invoke('preview-import','credentials','codex');
    assert.deepEqual(lastDialogOptions.properties,['openFile']);
    assert.ok(lastDialogOptions.filters[0].extensions.includes('jsonl'));
    assert.equal(preview.kind,'credentials');
    assert.deepEqual(preview.items.map(x=>x.state),['error','ready','ready','duplicate','update']);
    assert.equal(preview.items[1].profile,'批量甲');
    assert.equal(preview.items[0].sourceIndex,1);
    assert.doesNotMatch(JSON.stringify(preview),/refresh_token|batch-0/);
    const pasted=await invoke('preview-credentials',document,'codex');
    assert.deepEqual(pasted.items.map(x=>[x.profile,x.state]),preview.items.map(x=>[x.profile,x.state]));
    assert.equal((await invoke('commit-import',preview.id,[preview.items[1].key])).ok,false);
    const key=pasted.items[2].key;
    const update=pasted.items[4];
    const result=await invoke('commit-import',pasted.id,[key,update.key],{[key]:'导入时命名',[update.key]:update.profile});
    assert.deepEqual(result.updated,['codex/原名']);
    assert.equal(JSON.parse(readCredentialFile(saved)).tokens.refresh_token,expired.tokens.refresh_token);
    assert.equal(fs.existsSync(saved+'.pending'),false);
    assert.deepEqual(result.imported,['codex/导入时命名']);assert.equal(result.skipped.length,1);assert.equal(result.failed.length,1);
    assert.equal(store.profileExists('codex','批量甲'),false);
    assert.equal(codexAgent.identity(),undefined);
    selectedFiles=[];assert.equal((await invoke('preview-import','credentials','codex')).canceled,true);
    selectedFiles=[file,file];assert.equal((await invoke('preview-import','credentials','codex')).ok,false);
  } finally {
    selectedFiles=undefined;
  }
});

test('archive preview targets match commit results across swapped grants, sole-card fallback, auto-backup promotion, and AGY backup-1 merges', async () => {
  const yazl = require('yazl');
  const { buffer } = require('node:stream/consumers');
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyFile = agy.authFiles[0];
  const makeCodex = (rt, at, lastRefresh, owner) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', ...(lastRefresh ? { last_refresh: lastRefresh } : {}),
    tokens: {
      account_id: 'ws-p1', access_token: at, refresh_token: rt, ...(owner ? { login_owner_id: owner } : {}),
      id_token: jwt({ sub: 'u-p1', email: 'p1@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-p1', user_id: 'u-p1' } }),
    },
  }));
  const makeAgy = (rt, at, expiry, email = 'p1@example.test') => Buffer.from(JSON.stringify({
    auth_method: 'consumer', ...(email ? { id_token_email: email } : {}),
    token: { access_token: at, refresh_token: rt, expiry },
  }));
  const makeZip = async (entries, pass = 'test-password') => {
    const z = new yazl.ZipFile();
    for (const { agent, name, bytes, email } of entries) {
      const authName = agent === 'agy' ? agyFile : 'auth.json';
      z.addBuffer(bytes, `${agent}/${name}/${authName}`);
      if (email) z.addBuffer(Buffer.from(JSON.stringify({ email })), `${agent}/${name}/_meta.json`);
    }
    z.end();
    return backup.encryptBackup(await buffer(z.outputStream), pass);
  };
  const unlockArchive = async (filePath, pass = 'test-password') => {
    selectedFile = filePath;
    const sel = await invoke('preview-import', 'backup');
    return invoke('unlock-import', sel.id, pass);
  };

  try {
    // 1. Source has independent A & B; target only has B holding A's old grant (Codex & Antigravity, both orders).
    for (const kind of ['codex', 'agy']) {
      for (const order of [['A', 'B'], ['B', 'A']]) {
        const aBytes = kind === 'codex'
          ? makeCodex('rt-A', 'at-A-day02', '2026-11-02T00:00:00Z', 'owner-A')
          : makeAgy('rt-A', 'at-A-day02', '2026-11-02T00:00:00Z');
        const bBytes = kind === 'codex'
          ? makeCodex('rt-B', 'at-B-day05', '2026-11-05T00:00:00Z', 'owner-B')
          : makeAgy('rt-B', 'at-B-day05', '2026-11-05T00:00:00Z');
        const localB = kind === 'codex'
          ? makeCodex('rt-A', 'at-A-day01', '2026-11-01T00:00:00Z', 'owner-A')
          : makeAgy('rt-A', 'at-A-day01', '2026-11-01T00:00:00Z');
        const archivePath = path.join(root, `swap-${kind}-${order.join('')}.ags`);
        const rows = order.map(name => ({ agent: kind, name, bytes: name === 'A' ? aBytes : bBytes, email: 'p1@example.test' }));
        atomicWrite(archivePath, await makeZip(rows));
        const authName = kind === 'agy' ? agyFile : 'auth.json';

        const resetPool = () => {
          fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
          atomicWrite(path.join(store.profileDir(kind, 'B'), authName), localB);
          store.writeProfileMeta(kind, 'B', { email: 'p1@example.test', snapshot: { state: 'ok', available: true } });
        };

        // Full select: restores A as new card and stages B update on B.
        resetPool();
        const prevAll = await unlockArchive(archivePath);
        const itemA = prevAll.items.find(i => i.key === `${kind}/A`);
        const itemB = prevAll.items.find(i => i.key === `${kind}/B`);
        assert.equal(itemA.state, 'ready', `${kind} ${order} A should be ready`);
        assert.equal(itemB.state, 'update', `${kind} ${order} B should be update`);
        assert.equal(itemB.profile, 'B');
        const resAll = await invoke('commit-import', prevAll.id, prevAll.items.map(i => i.key));
        assert.deepEqual(resAll.imported, [`${kind}/A`]);
        assert.deepEqual(resAll.updated, [`${kind}/B`]);
        assert.deepEqual(store.listProfiles(kind).sort(), ['A', 'B']);
        assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir(kind, 'B'), authName)))[kind === 'agy' ? 'token' : 'tokens'].refresh_token, 'rt-B');

        // Only A: installs A independently without touching B.
        resetPool();
        const prevA = await unlockArchive(archivePath);
        const resA = await invoke('commit-import', prevA.id, [`${kind}/A`]);
        assert.deepEqual(resA.imported, [`${kind}/A`]);
        assert.deepEqual(store.listProfiles(kind).sort(), ['A', 'B']);
        assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir(kind, 'B'), authName)))[kind === 'agy' ? 'token' : 'tokens'].refresh_token, 'rt-A');

        // Only B: updates B without adding A.
        resetPool();
        const prevB = await unlockArchive(archivePath);
        const resB = await invoke('commit-import', prevB.id, [`${kind}/B`]);
        assert.deepEqual(resB.updated, [`${kind}/B`]);
        assert.deepEqual(store.listProfiles(kind), ['B']);
      }
    }

    // 2a. Target has sole differently-named formal card C; archive has independent A & B; committing only B installs B cleanly.
    const soleArchive = path.join(root, 'sole-ab.ags');
    atomicWrite(soleArchive, await makeZip([
      { agent: 'codex', name: 'A', bytes: makeCodex('rt-A', 'at-A', '2026-11-05T00:00:00Z', 'owner-A'), email: 'p1@example.test' },
      { agent: 'codex', name: 'B', bytes: makeCodex('rt-B', 'at-B', '2026-11-06T00:00:00Z', 'owner-B'), email: 'p1@example.test' },
    ]));
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(path.join(store.profileDir('codex', 'C'), 'auth.json'), makeCodex('rt-C', 'at-C', '2026-11-01T00:00:00Z', 'owner-C'));
    store.writeProfileMeta('codex', 'C', { email: 'p1@example.test', snapshot: { state: 'ok', available: true } });
    const prevSoleC = await unlockArchive(soleArchive);
    assert.equal(prevSoleC.items.find(i => i.key === 'codex/A').state, 'update');
    assert.equal(prevSoleC.items.find(i => i.key === 'codex/A').profile, 'C');
    assert.equal(prevSoleC.items.find(i => i.key === 'codex/B').state, 'ready');
    const resOnlyB = await invoke('commit-import', prevSoleC.id, ['codex/B']);
    assert.deepEqual(resOnlyB.imported, ['codex/B']);
    assert.deepEqual(store.listProfiles('codex').sort(), ['B', 'C']);
    assert.equal(fs.existsSync(path.join(store.profileDir('codex', 'C'), 'auth.json.pending')), false);

    // 2b. Target has sole backup-1; archive has independent A & B; committing both promotes backup-1 once and installs second card without error.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(path.join(store.profileDir('codex', 'backup-1'), 'auth.json'), makeCodex('rt-bk', 'at-bk', '2026-11-01T00:00:00Z', 'owner-bk'));
    store.writeProfileMeta('codex', 'backup-1', { email: 'p1@example.test', snapshot: { state: 'ok', available: true } });
    const prevSoleBk = await unlockArchive(soleArchive);
    const resBothBk = await invoke('commit-import', prevSoleBk.id, ['codex/A', 'codex/B']);
    assert.equal(resBothBk.ok, true, resBothBk.error);
    assert.deepEqual(store.listProfiles('codex').sort(), ['A', 'B']);

    // 3. Antigravity archive has {工作(day05), backup-1(day15)} sharing grant-1 while local 工作 holds different grant-2 (days 01, 10, 20).
    for (const [dWork, dBk] of [['05', '15'], ['15', '05']]) {
      const agyArch = path.join(root, `agy-merge-${dWork}-${dBk}.ags`);
      atomicWrite(agyArch, await makeZip([
        { agent: 'agy', name: '工作', bytes: makeAgy('rt-g1', `at-day${dWork}`, `2026-12-${dWork}T00:00:00Z`), email: 'p1@example.test' },
        { agent: 'agy', name: 'backup-1', bytes: makeAgy('rt-g1', `at-day${dBk}`, `2026-12-${dBk}T00:00:00Z`), email: 'p1@example.test' },
      ]));
      const olderKey = dWork === '05' ? 'agy/工作' : 'agy/backup-1';
      const newerKey = dWork === '15' ? 'agy/工作' : 'agy/backup-1';
      const seedWork = day => {
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), makeAgy('rt-g2', `at-local-${day}`, `2026-12-${day}T00:00:00Z`));
        store.writeProfileMeta('agy', '工作', { email: 'p1@example.test', snapshot: { state: 'ok', available: true } });
      };

      // Local day 01: full select updates day 15 on 工作; only olderKey updates day 05 on 工作.
      seedWork('01');
      let p = await unlockArchive(agyArch);
      assert.deepEqual(p.items.map(i => [i.state, i.profile]), [['update', '工作'], ['update', '工作']]);
      let r = await invoke('commit-import', p.id, p.items.map(i => i.key));
      assert.deepEqual(r.updated, ['agy/工作']);
      assert.deepEqual(store.listProfiles('agy'), ['工作']);
      assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '工作'), agyFile))).token.access_token, 'at-day15');

      seedWork('01');
      p = await unlockArchive(agyArch);
      r = await invoke('commit-import', p.id, [olderKey]);
      assert.deepEqual(r.updated, ['agy/工作']);
      assert.deepEqual(store.listProfiles('agy'), ['工作']);
      assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '工作'), agyFile))).token.access_token, 'at-day05');

      // Local day 10: day 05 is duplicate(older), day 15 is update; forced commit of olderKey protects local day 10 and never creates backup-1.
      seedWork('10');
      p = await unlockArchive(agyArch);
      assert.equal(p.items.find(i => i.key === olderKey).state, 'duplicate');
      assert.equal(p.items.find(i => i.key === olderKey).duplicate.reason, 'older');
      assert.equal(p.items.find(i => i.key === newerKey).state, 'update');
      r = await invoke('commit-import', p.id, [olderKey]);
      assert.deepEqual(r.imported, []);
      assert.equal(r.updated, undefined);
      assert.deepEqual(store.listProfiles('agy'), ['工作']);
      assert.equal(fs.existsSync(path.join(store.profileDir('agy', '工作'), agyFile + '.pending')), false);

      // Local day 20 (newer than both): both duplicate(older), forced commit skips both without creating backup-1.
      seedWork('20');
      p = await unlockArchive(agyArch);
      assert.deepEqual(p.items.map(i => [i.state, i.duplicate?.reason]), [['duplicate', 'older'], ['duplicate', 'older']]);
      r = await invoke('commit-import', p.id, [newerKey]);
      assert.deepEqual(r.imported, []);
      assert.equal(r.updated, undefined);
      assert.deepEqual(store.listProfiles('agy'), ['工作']);
      assert.equal(fs.existsSync(path.join(store.profileDir('agy', '工作'), agyFile + '.pending')), false);
    }
  } finally {
    selectedFile = undefined;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('same-login multi-version imports pick the demonstrably newer credential regardless of order across JSON batches and Codex archives', async () => {
  const yazl = require('yazl');
  const { buffer } = require('node:stream/consumers');
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyFile = agy.authFiles[0];
  const codexObj = (name, rt, day, owner = 'owner-same') => ({
    name, auth_mode: 'chatgpt', last_refresh: `2026-12-${day}T00:00:00Z`,
    tokens: {
      account_id: 'ws-ver', access_token: `at-${day}`, refresh_token: rt, login_owner_id: owner,
      id_token: jwt({ sub: 'u-ver', email: 'ver@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-ver', user_id: 'u-ver' } }),
    },
  });
  const agyObj = (name, rt, day) => ({
    name, auth_method: 'consumer', id_token_email: 'ver@example.test',
    token: { access_token: `at-${day}`, refresh_token: rt, expiry: `2026-12-${day}T00:00:00Z` },
  });

  try {
    // 1. Bulk JSON (Codex & Antigravity), both [day10, day15] and [day15, day10] orders.
    for (const kind of ['codex', 'agy']) {
      const authName = kind === 'agy' ? agyFile : 'auth.json';
      const mk = (name, rt, day) => kind === 'codex' ? codexObj(name, rt, day) : agyObj(name, rt, day);
      const readAt = p => {
        const obj = JSON.parse(readCredentialFile(p));
        return kind === 'codex' ? obj.tokens.access_token : obj.token.access_token;
      };
      for (const order of [['10', '15'], ['15', '10']]) {
        const doc = order.map(d => JSON.stringify(mk(d === '10' ? '旧版' : '新版', 'rt-same', d))).join('\n');

        // Empty pool -> installs day 15.
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        let prev = await invoke('preview-credentials', doc, kind);
        const ready = prev.items.filter(i => i.state === 'ready');
        assert.equal(ready.length, 1);
        assert.equal(ready[0].profile, '新版');
        assert.equal(prev.items.find(i => i.state === 'duplicate').duplicate.source, 'batch');
        let res = await invoke('commit-import', prev.id, [ready[0].key], { [ready[0].key]: ready[0].profile });
        assert.deepEqual(res.imported, [`${kind}/新版`]);
        assert.equal(readAt(path.join(store.profileDir(kind, '新版'), authName)), 'at-15');

        // Local older (day 01) -> stages day 15.
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        atomicWrite(path.join(store.profileDir(kind, '工作'), authName), JSON.stringify(mk('工作', 'rt-same', '01')));
        store.writeProfileMeta(kind, '工作', { email: 'ver@example.test', snapshot: { state: 'ok', available: true } });
        prev = await invoke('preview-credentials', doc, kind);
        const upd = prev.items.filter(i => i.state === 'update');
        assert.equal(upd.length, 1);
        assert.equal(upd[0].profile, '工作');
        res = await invoke('commit-import', prev.id, [upd[0].key], { [upd[0].key]: '工作' });
        assert.deepEqual(res.updated, [`${kind}/工作`]);
        assert.equal(readAt(path.join(store.profileDir(kind, '工作'), authName)), 'at-15');

        // Local newer (day 20) -> both skipped as older.
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        atomicWrite(path.join(store.profileDir(kind, '工作'), authName), JSON.stringify(mk('工作', 'rt-same', '20')));
        store.writeProfileMeta(kind, '工作', { email: 'ver@example.test', snapshot: { state: 'ok', available: true } });
        prev = await invoke('preview-credentials', doc, kind);
        assert.deepEqual(prev.items.map(i => [i.state, i.duplicate?.reason]), [['duplicate', 'older'], ['duplicate', 'older']]);
      }
    }

    // 2. Codex encrypted archive with same-login two formal cards (rotated RT, same login_owner_id) and formal + backup-1.
    for (const pair of [[['主号', '10'], ['副号', '15']], [['副号', '15'], ['主号', '10']], [['工作', '10'], ['backup-1', '15']], [['backup-1', '15'], ['工作', '10']]]) {
      const z = new yazl.ZipFile();
      for (const [name, day] of pair) {
        z.addBuffer(Buffer.from(JSON.stringify(codexObj(name, `rt-${day}`, day, 'owner-codex'))), `codex/${name}/auth.json`);
        z.addBuffer(Buffer.from(JSON.stringify({ email: 'ver@example.test' })), `codex/${name}/_meta.json`);
      }
      z.end();
      selectedFile = path.join(root, `codex-ver-${pair[0][0]}-${pair[1][0]}.ags`);
      atomicWrite(selectedFile, await backup.encryptBackup(await buffer(z.outputStream), 'test-password'));

      // Empty pool full select -> single card carrying day 15 (formal name preferred over backup-1).
      fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
      let sel = await invoke('preview-import', 'backup');
      let prev = await invoke('unlock-import', sel.id, 'test-password');
      let res = await invoke('commit-import', prev.id, prev.items.map(i => i.key));
      assert.equal(res.imported.length, 1);
      const installedName = res.imported[0].slice('codex/'.length);
      assert.equal(installedName.startsWith('backup-'), false);
      assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', installedName), 'auth.json'))).tokens.access_token, 'at-15');

      // Single selection of the day 10 card installs day 10 without leaking unselected day 15.
      const oldName = pair.find(([, d]) => d === '10')[0];
      fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
      sel = await invoke('preview-import', 'backup');
      prev = await invoke('unlock-import', sel.id, 'test-password');
      res = await invoke('commit-import', prev.id, [`codex/${oldName}`]);
      assert.deepEqual(res.imported, [`codex/${oldName}`]);
      assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', oldName), 'auth.json'))).tokens.access_token, 'at-10');
    }
  } finally {
    selectedFile = undefined;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('legacy archive with unrelated invalid profile name allows merging same-target updates while still rejecting duplicate new names', async () => {
  const yazl = require('yazl');
  const { buffer } = require('node:stream/consumers');
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyFile = agy.authFiles[0];
  const agyTok = (email, rt, at, day) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: email,
    token: { access_token: at, refresh_token: rt, expiry: `2026-12-${day}T00:00:00Z` },
  }));
  const z = new yazl.ZipFile();
  z.addBuffer(agyTok('other@example.test', 'rt-other', 'at-other', '05'), `agy/Lab:Old/${agyFile}`);
  z.addBuffer(Buffer.from(JSON.stringify({ email: 'other@example.test' })), 'agy/Lab:Old/_meta.json');
  z.addBuffer(agyTok('work@example.test', 'rt-g1', 'at-day05', '05'), `agy/工作/${agyFile}`);
  z.addBuffer(Buffer.from(JSON.stringify({ email: 'work@example.test' })), 'agy/工作/_meta.json');
  z.addBuffer(agyTok('work@example.test', 'rt-g1', 'at-day15', '15'), `agy/backup-1/${agyFile}`);
  z.addBuffer(Buffer.from(JSON.stringify({ email: 'work@example.test' })), 'agy/backup-1/_meta.json');
  z.end();
  const legacyFile = path.join(root, 'legacy-invalid-name.ags');
  atomicWrite(legacyFile, await backup.encryptBackup(await buffer(z.outputStream), 'test-password'));

  const seedWork = () => {
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), agyTok('work@example.test', 'rt-g2', 'at-local-01', '01'));
    store.writeProfileMeta('agy', '工作', { email: 'work@example.test', snapshot: { state: 'ok', available: true } });
  };
  const openLegacy = async () => {
    selectedFile = legacyFile;
    const sel = await invoke('preview-import', 'backup');
    return invoke('unlock-import', sel.id, 'test-password');
  };

  try {
    // 1. Uncheck Lab:Old, commit both same-grant updates targeting 工作 -> merges and stages day 15 without duplicate-name error.
    seedWork();
    let prev = await openLegacy();
    assert.equal(prev.kind, 'credentials');
    assert.equal(prev.items.find(i => i.key === 'agy/Lab:Old').state, 'ready');
    assert.equal(prev.items.find(i => i.key === 'agy/工作').state, 'update');
    assert.equal(prev.items.find(i => i.key === 'agy/backup-1').state, 'update');
    assert.equal(prev.items.find(i => i.key === 'agy/backup-1').profile, '工作');
    assert.equal(prev.items.find(i => i.key === 'agy/backup-1').sourceProfile, 'backup-1');
    let res = await invoke('commit-import', prev.id, ['agy/工作', 'agy/backup-1'], { 'agy/工作': '工作', 'agy/backup-1': '工作' });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.updated, ['agy/工作']);
    assert.deepEqual(store.listProfiles('agy'), ['工作']);
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '工作'), agyFile))).token.access_token, 'at-day15');
    assert.equal(fs.existsSync(path.join(store.profileDir('agy', '工作'), agyFile + '.pending')), false);

    // 2. Single selection of 工作 updates day 05; single selection of backup-1 updates day 15.
    for (const [key, expectedAt] of [['agy/工作', 'at-day05'], ['agy/backup-1', 'at-day15']]) {
      seedWork();
      prev = await openLegacy();
      res = await invoke('commit-import', prev.id, [key], { [key]: '工作' });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(res.updated, ['agy/工作']);
      assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '工作'), agyFile))).token.access_token, expectedAt);
    }

    // 3. Negative guard: renaming the unrelated new card Lab:Old to collide with 工作 is still rejected.
    seedWork();
    prev = await openLegacy();
    const dupErr = await invoke('commit-import', prev.id, ['agy/Lab:Old', 'agy/工作'], { 'agy/Lab:Old': '工作', 'agy/工作': '工作' });
    assert.equal(dupErr.ok, false);
    assert.match(dupErr.error, /重复/);
  } finally {
    selectedFile = undefined;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('exact-name targets stay bound across same-login archives and dual-login JSON, single auto-backup selection updates in place, and historical AGY metadata restores newer CLI copies', async () => {
  const yazl = require('yazl');
  const { buffer } = require('node:stream/consumers');
  const agy = require('../dist/agents/antigravity').antigravityAgent;
  const agyFile = agy.authFiles[0];
  const makeCodex = (rt, day, owner) => ({
    auth_mode: 'chatgpt', last_refresh: `2026-12-${day}T00:00:00Z`,
    tokens: {
      account_id: 'ws-r5', access_token: `at-${rt}-${day}`, refresh_token: rt, ...(owner ? { login_owner_id: owner } : {}),
      id_token: jwt({ sub: 'u-r5', email: 'r5@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-r5', user_id: 'u-r5' } }),
    },
  });
  const makeAgy = (rt, day, email = 'r5@example.test') => ({
    auth_method: 'consumer', ...(email ? { id_token_email: email } : {}),
    token: { access_token: `at-${rt}-${day}`, refresh_token: rt, expiry: `2026-12-${day}T00:00:00Z` },
  });
  const makeZip = async entries => {
    const z = new yazl.ZipFile();
    for (const { agent, name, bytes, meta } of entries) {
      z.addBuffer(bytes, `${agent}/${name}/${agent === 'agy' ? agyFile : 'auth.json'}`);
      if (meta) z.addBuffer(Buffer.from(JSON.stringify(meta)), `${agent}/${name}/_meta.json`);
    }
    z.end();
    return backup.encryptBackup(await buffer(z.outputStream), 'test-password');
  };
  const unlock = async filePath => {
    selectedFile = filePath;
    const sel = await invoke('preview-import', 'backup');
    return invoke('unlock-import', sel.id, 'test-password');
  };
  const readRt = (kind, name) => {
    const file = path.join(store.profileDir(kind, name), kind === 'agy' ? agyFile : 'auth.json');
    const obj = JSON.parse(readCredentialFile(file));
    return kind === 'agy' ? obj.token.refresh_token : obj.tokens.refresh_token;
  };
  const readAt = (kind, name) => {
    const file = path.join(store.profileDir(kind, name), kind === 'agy' ? agyFile : 'auth.json');
    const obj = JSON.parse(readCredentialFile(file));
    return kind === 'agy' ? obj.token.access_token : obj.tokens.access_token;
  };

  try {
    // 1a. Archive with source A & B sharing one login against local formal A & B (different logins):
    // selecting only B updates local B without touching A, and cross-target versions do not overwrite a newer A.
    for (const kind of ['codex', 'agy']) {
      const authName = kind === 'agy' ? agyFile : 'auth.json';
      const mk = (rt, day, owner) => Buffer.from(JSON.stringify(kind === 'agy' ? makeAgy(rt, day) : makeCodex(rt, day, owner)));
      for (const order of [['A', 'B'], ['B', 'A']]) {
        const archPath = path.join(root, `r5-exact-${kind}-${order.join('')}.ags`);
        atomicWrite(archPath, await makeZip(order.map(name => ({
          agent: kind, name, bytes: mk('rt-shared-src', name === 'A' ? '10' : '15', 'owner-shared'), meta: { email: 'r5@example.test' },
        }))));
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        atomicWrite(path.join(store.profileDir(kind, 'A'), authName), mk('rt-local-A', '12', 'owner-local-A'));
        atomicWrite(path.join(store.profileDir(kind, 'B'), authName), mk('rt-local-B', '01', 'owner-local-B'));
        for (const n of ['A', 'B']) store.writeProfileMeta(kind, n, { email: 'r5@example.test', snapshot: { state: 'ok', available: true } });

        const prev = await unlock(archPath);
        const itemA = prev.items.find(i => i.key === `${kind}/A`);
        const itemB = prev.items.find(i => i.key === `${kind}/B`);
        assert.equal(itemA.state, 'duplicate', `${kind} ${order} older A must stay protected`);
        assert.equal(itemA.duplicate.profile, 'A');
        assert.equal(itemB.state, 'update', `${kind} ${order} B must target B`);
        assert.equal(itemB.profile, 'B');
        const res = await invoke('commit-import', prev.id, [`${kind}/B`]);
        assert.deepEqual(res.updated, [`${kind}/B`]);
        assert.equal(readRt(kind, 'B'), 'rt-shared-src');
        assert.equal(readAt(kind, 'B'), 'at-rt-shared-src-15');
        assert.equal(readRt(kind, 'A'), 'rt-local-A');
      }

      // 1b. Bulk JSON with two independent logins A (day 10) & B (day 15) against local formal A (day 01) & B (day 05).
      for (const order of [['A', 'B'], ['B', 'A']]) {
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        atomicWrite(path.join(store.profileDir(kind, 'A'), authName), mk('rt-local-A', '01', 'owner-A'));
        atomicWrite(path.join(store.profileDir(kind, 'B'), authName), mk('rt-local-B', '05', 'owner-B'));
        for (const n of ['A', 'B']) store.writeProfileMeta(kind, n, { email: 'r5@example.test', snapshot: { state: 'ok', available: true } });
        const doc = order.map(name => JSON.stringify({
          name,
          ...(kind === 'agy'
            ? makeAgy(name === 'A' ? 'rt-new-A' : 'rt-new-B', name === 'A' ? '10' : '15')
            : makeCodex(name === 'A' ? 'rt-new-A' : 'rt-new-B', name === 'A' ? '10' : '15', name === 'A' ? 'owner-A2' : 'owner-B2')),
        })).join('\n');

        // Full select updates A -> A and B -> B independently.
        let prev = await invoke('preview-credentials', doc, kind);
        assert.deepEqual(prev.items.map(i => [i.profile, i.state]).sort(), [['A', 'update'], ['B', 'update']]);
        let names = Object.fromEntries(prev.items.map(i => [i.key, i.profile]));
        let res = await invoke('commit-import', prev.id, prev.items.map(i => i.key), names);
        assert.deepEqual(res.updated.sort(), [`${kind}/A`, `${kind}/B`]);
        assert.equal(readRt(kind, 'A'), 'rt-new-A');
        assert.equal(readRt(kind, 'B'), 'rt-new-B');

        // Single select of B updates only B and leaves A untouched.
        fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
        atomicWrite(path.join(store.profileDir(kind, 'A'), authName), mk('rt-local-A', '01', 'owner-A'));
        atomicWrite(path.join(store.profileDir(kind, 'B'), authName), mk('rt-local-B', '05', 'owner-B'));
        for (const n of ['A', 'B']) store.writeProfileMeta(kind, n, { email: 'r5@example.test', snapshot: { state: 'ok', available: true } });
        prev = await invoke('preview-credentials', doc, kind);
        const onlyB = prev.items.find(i => i.profile === 'B');
        res = await invoke('commit-import', prev.id, [onlyB.key], { [onlyB.key]: 'B' });
        assert.deepEqual(res.updated, [`${kind}/B`]);
        assert.equal(readRt(kind, 'B'), 'rt-new-B');
        assert.equal(readRt(kind, 'A'), 'rt-local-A');
      }

      // 2. Local pool only has backup-1 (day 01); archive has same-grant formal A (day 17) + backup-1 (day 19).
      for (const order of [['A', 'backup-1'], ['backup-1', 'A']]) {
        const bkArch = path.join(root, `r5-bk-${kind}-${order.join('')}.ags`);
        atomicWrite(bkArch, await makeZip(order.map(name => ({
          agent: kind, name, bytes: mk('rt-bk-grant', name === 'A' ? '17' : '19', 'owner-bk'), meta: { email: 'r5@example.test' },
        }))));
        const seedBk = () => {
          fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
          atomicWrite(path.join(store.profileDir(kind, 'backup-1'), authName), mk('rt-bk-grant', '01', 'owner-bk'));
          store.writeProfileMeta(kind, 'backup-1', { email: 'r5@example.test', snapshot: { state: 'ok', available: true } });
        };

        // Single-select backup-1 updates local backup-1 in place with day 19.
        seedBk();
        let prev = await unlock(bkArch);
        assert.equal(prev.items.find(i => i.key === `${kind}/A`).state, 'ready');
        assert.equal(prev.items.find(i => i.key === `${kind}/backup-1`).state, 'update');
        let res = await invoke('commit-import', prev.id, [`${kind}/backup-1`]);
        assert.deepEqual(res.updated, [`${kind}/backup-1`]);
        assert.deepEqual(store.listProfiles(kind), ['backup-1']);
        assert.equal(readAt(kind, 'backup-1'), 'at-rt-bk-grant-19');

        // Full select promotes backup-1 -> A with day 19.
        seedBk();
        prev = await unlock(bkArch);
        res = await invoke('commit-import', prev.id, prev.items.map(i => i.key));
        assert.deepEqual(res.updated, [`${kind}/A`]);
        assert.deepEqual(store.listProfiles(kind), ['A']);
        assert.equal(readAt(kind, 'A'), 'at-rt-bk-grant-19');

        // Single-select A promotes backup-1 -> A with day 17.
        seedBk();
        prev = await unlock(bkArch);
        res = await invoke('commit-import', prev.id, [`${kind}/A`]);
        assert.deepEqual(res.updated, [`${kind}/A`]);
        assert.deepEqual(store.listProfiles(kind), ['A']);
        assert.equal(readAt(kind, 'A'), 'at-rt-bk-grant-17');
      }
    }

    // 3. Historical AGY archive: formal 工作 (day 05, with email) + email-less CLI backup-1 (day 15, same grant) WITH _meta.json email,
    // against local 工作 (day 10, different grant). Also verify conflicting metadata email and different grant stay protected.
    for (const hasMetaEmail of [true, false]) {
      const histArch = path.join(root, `r5-agy-hist-${hasMetaEmail}.ags`);
      atomicWrite(histArch, await makeZip([
        { agent: 'agy', name: '工作', bytes: Buffer.from(JSON.stringify(makeAgy('rt-hist-g1', '05', 'r5@example.test'))), meta: { email: 'r5@example.test' } },
        { agent: 'agy', name: 'backup-1', bytes: Buffer.from(JSON.stringify(makeAgy('rt-hist-g1', '15', null))), ...(hasMetaEmail ? { meta: { email: 'r5@example.test' } } : {}) },
      ]));
      fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
      atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), Buffer.from(JSON.stringify(makeAgy('rt-hist-g2', '10', 'r5@example.test'))));
      store.writeProfileMeta('agy', '工作', { email: 'r5@example.test', snapshot: { state: 'ok', available: true } });

      const prev = await unlock(histArch);
      assert.equal(prev.items.find(i => i.key === 'agy/工作').state, 'duplicate');
      const bkItem = prev.items.find(i => i.key === 'agy/backup-1');
      assert.equal(bkItem.state, 'update', `hasMetaEmail=${hasMetaEmail}`);
      assert.equal(bkItem.profile, '工作');
      const res = await invoke('commit-import', prev.id, [bkItem.key]);
      assert.deepEqual(res.updated, ['agy/工作']);
      assert.deepEqual(store.listProfiles('agy'), ['工作']);
      const savedObj = JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '工作'), agyFile)));
      assert.equal(savedObj.token.access_token, 'at-rt-hist-g1-15');
      assert.equal(savedObj.id_token_email, 'r5@example.test');
    }

    // Negative controls: conflicting metadata email and different-grant email-less backup-1 must not update 工作.
    const conflictArch = path.join(root, 'r5-agy-hist-conflict.ags');
    atomicWrite(conflictArch, await makeZip([
      { agent: 'agy', name: '工作', bytes: Buffer.from(JSON.stringify(makeAgy('rt-hist-g1', '05', 'r5@example.test'))), meta: { email: 'r5@example.test' } },
      { agent: 'agy', name: 'backup-1', bytes: Buffer.from(JSON.stringify(makeAgy('rt-hist-g1', '15', null))), meta: { email: 'other@example.test' } },
    ]));
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), Buffer.from(JSON.stringify(makeAgy('rt-hist-g2', '10', 'r5@example.test'))));
    store.writeProfileMeta('agy', '工作', { email: 'r5@example.test', snapshot: { state: 'ok', available: true } });
    const prevConflict = await unlock(conflictArch);
    assert.notEqual(prevConflict.items.find(i => i.key === 'agy/backup-1').state, 'update');

    const diffGrantArch = path.join(root, 'r5-agy-hist-diff-grant.ags');
    atomicWrite(diffGrantArch, await makeZip([
      { agent: 'agy', name: '工作', bytes: Buffer.from(JSON.stringify(makeAgy('rt-hist-g1', '05', 'r5@example.test'))), meta: { email: 'r5@example.test' } },
      { agent: 'agy', name: 'backup-1', bytes: Buffer.from(JSON.stringify(makeAgy('rt-hist-g3', '15', null))), meta: { email: 'r5@example.test' } },
    ]));
    const prevDiff = await unlock(diffGrantArch);
    assert.notEqual(prevDiff.items.find(i => i.key === 'agy/backup-1').state, 'update');
  } finally {
    selectedFile = undefined;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('AGS-0027: Desktop-only Antigravity without agy CLI updates existing cards directly from .ags backup and switches immediately', { skip: process.platform !== 'darwin' }, async t => {
  const native = require('../dist/antigravity-native');
  const clients = require('../dist/clients');
  const accounts = require('../dist/accounts');
  const agyAgent = accounts.resolveAgent('agy');
  const agyFile = agyAgent.authFiles[0];
  const prevReadNative = native.readNativeToken;
  const prevWriteNative = native.writeNativeToken;
  const prevRunning = clients.runningClients;
  const prevSwitchSupport = agyAgent.switchSupport;
  const prevNativeEnabled = agyAgent.nativeEnabled;
  const makeAgy = (email, rt, at, day) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: email,
    token: { access_token: at, refresh_token: rt, expiry: `2026-12-${day}T00:00:00Z` },
  }));
  const keychain = mockKeychainCommands(makeAgy('live@example.test', 'rt-live', 'at-live', '01'));
  keychain.state.verifyRetiredPayload = true;
  native.readNativeToken = realReadNative;
  native.writeNativeToken = realWriteNative;
  clients.runningClients = async () => [];
  agyAgent.nativeEnabled = true;
  agyAgent.switchSupport = () => undefined;
  t.mock.method(agyAgent, 'cliStatus', () => ({ state: 'missing' }));
  t.mock.method(native, 'sharedAntigravitySessions', async () => []);

  try {
    assert.equal(agyAgent.management().quota, false);
    const day05 = makeAgy('desk@example.test', 'rt-day05', 'at-day05', '05');
    const day15 = makeAgy('desk@example.test', 'rt-day15', 'at-day15', '15');
    const day01 = makeAgy('desk@example.test', 'rt-day01', 'at-day01', '01');

    // Export day15 and day01 encrypted backups.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), day15);
    const arch15 = path.join(root, 'ags27-day15.ags');
    atomicWrite(arch15, await backup.exportBackup([{ agent: 'agy', profile: '工作' }], 'desk-pass'));
    atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), day01);
    const arch01 = path.join(root, 'ags27-day01.ags');
    atomicWrite(arch01, await backup.exportBackup([{ agent: 'agy', profile: '工作' }], 'desk-pass'));

    // 1. Existing older card (day05) in Desktop-only mode updates directly to day15 with zero .pending left behind.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(path.join(store.profileDir('agy', 'LiveCard'), agyFile), makeAgy('live@example.test', 'rt-live', 'at-live', '01'));
    atomicWrite(path.join(store.profileDir('agy', '工作'), agyFile), day05);
    store.writeProfileMeta('agy', '工作', { email: 'desk@example.test', snapshot: { state: 'ok', available: true } });
    selectedFile = arch15;
    const sel15 = await invoke('preview-import', 'backup');
    const prev15 = await invoke('unlock-import', sel15.id, 'desk-pass');
    assert.equal(prev15.items[0].state, 'update');
    const res15 = await invoke('commit-import', prev15.id, [prev15.items[0].key]);
    assert.deepEqual(res15.updated, ['agy/工作']);
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', '工作'), agyFile))).token.access_token, 'at-day15');
    assert.equal(fs.existsSync(path.join(store.profileDir('agy', '工作'), agyFile + '.pending')), false);
    const card = accounts.dashboard().find(a => a.id === 'agy').profiles.find(p => p.name === '工作');
    assert.equal(card.meta.snapshot.stagedReplacement, undefined);

    // 2. Switching to the updated card via IPC immediately writes the 15-day credential into live Keychain.
    const sw = await invoke('use-profile', 'agy', '工作');
    assert.equal(sw.ok, true, sw.error);
    assert.equal(JSON.parse(native.readNativeToken().toString()).token.access_token, 'at-day15');

    // 3. Importing older day01 backup over the day15 card is still safely skipped.
    selectedFile = arch01;
    const sel01 = await invoke('preview-import', 'backup');
    const prev01 = await invoke('unlock-import', sel01.id, 'desk-pass');
    assert.equal(prev01.items[0].state, 'duplicate');
    assert.equal(prev01.items[0].duplicate.reason, 'older');
  } finally {
    selectedFile = undefined;
    keychain.restore();
    native.readNativeToken = prevReadNative;
    native.writeNativeToken = prevWriteNative;
    clients.runningClients = prevRunning;
    agyAgent.switchSupport = prevSwitchSupport;
    agyAgent.nativeEnabled = prevNativeEnabled;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('AGS-0027: normal imports surface running-client switch warnings and preserve pendingLiveRevision across consecutive updates (v1 -> v2 -> v3)', async () => {
  const clients = require('../dist/clients');
  const accounts = require('../dist/accounts');
  const { credentialState } = require('../dist/credential-state');
  const prevRunning = clients.runningClients;
  const makeTok = (rt, day, owner) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', last_refresh: `2026-12-${day}T00:00:00Z`,
    tokens: {
      account_id: 'ws-live-pending', access_token: `at-${rt}`, refresh_token: rt, login_owner_id: owner,
      id_token: jwt({ sub: 'u-live-pending', email: 'live-pending@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-live-pending', user_id: 'u-live-pending' } }),
    },
  }));
  const v1 = makeTok('rt-v1', '01', 'owner-1');
  const v2 = makeTok('rt-v2', '05', 'owner-2');
  const v3 = makeTok('rt-v3', '10', 'owner-3');
  const v4 = makeTok('rt-v4', '15', 'owner-4');
  const liveFile = path.join(codexAgent.homeDir, 'auth.json');
  const poolFile = path.join(store.profileDir('codex', 'A'), 'auth.json');

  try {
    // Export v2 as an encrypted .ags archive.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    atomicWrite(poolFile, v2);
    const archV2 = path.join(root, 'ags27-v2.ags');
    atomicWrite(archV2, await backup.exportBackup([{ agent: 'codex', profile: 'A' }], 'live-pass'));

    // Seed live client (running) and pool card A on v1.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(codexAgent.homeDir, { recursive: true, force: true });
    atomicWrite(liveFile, v1);
    atomicWrite(poolFile, v1);
    store.setActiveProfile('codex', 'A');
    store.writeProfileMeta('codex', 'A', { email: 'live-pending@example.test', snapshot: { state: 'ok', available: true } });
    const rev1 = credentialState(codexAgent).revision;

    clients.runningClients = async () => ['Codex'];

    // 1. Import v2 via .ags backup while Codex is running -> returns switch warning, keeps live on v1, marks pendingLiveRevision=rev1.
    selectedFile = archV2;
    const sel2 = await invoke('preview-import', 'backup');
    const prev2 = await invoke('unlock-import', sel2.id, 'live-pass');
    assert.equal(prev2.items[0].state, 'update');
    const res2 = await invoke('commit-import', prev2.id, [prev2.items[0].key]);
    assert.deepEqual(res2.updated, ['codex/A']);
    assert.equal(res2.warnings?.length, 1);
    assert.match(res2.warnings[0], /切换到此账号/);
    assert.equal(JSON.parse(readCredentialFile(poolFile)).tokens.refresh_token, 'rt-v2');
    assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-v1');
    assert.equal(store.readProfileMeta('codex', 'A').pendingLiveRevision, rev1);
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, undefined);

    // 2. Immediately import v3 via JSON (still while Codex runs v1, no refresh in between) -> preserves pendingLiveRevision=rev1 and warning!
    const prev3 = await invoke('preview-credentials', v3.toString(), 'codex');
    assert.equal(prev3.items[0].state, 'update');
    const res3 = await invoke('commit-import', prev3.id, [prev3.items[0].key], { [prev3.items[0].key]: 'A' });
    assert.deepEqual(res3.updated, ['codex/A']);
    assert.equal(res3.warnings?.length, 1);
    assert.match(res3.warnings[0], /切换到此账号/);
    assert.equal(JSON.parse(readCredentialFile(poolFile)).tokens.refresh_token, 'rt-v3');
    assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-v1');
    assert.equal(store.readProfileMeta('codex', 'A').pendingLiveRevision, rev1);
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, undefined);

    // 3. After Codex stops, switching applies v3 cleanly without false unmanaged-login notice and clears pendingLiveRevision.
    clients.runningClients = async () => [];
    assert.equal(accounts.switchBackupNotice(codexAgent, 'A'), undefined);
    const sw = await accounts.useAccount(codexAgent, 'A');
    assert.equal(sw.ok, true);
    assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-v3');
    assert.equal(store.readProfileMeta('codex', 'A').pendingLiveRevision, undefined);
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, 'A');

    // 4. If client stops between v3 -> v4 (after a running-client import set pendingLiveRevision), importing v4 syncs live immediately.
    clients.runningClients = async () => ['Codex'];
    const prev4a = await invoke('preview-credentials', makeTok('rt-v3b', '12', 'owner-3b').toString(), 'codex');
    const res4a = await invoke('commit-import', prev4a.id, [prev4a.items[0].key], { [prev4a.items[0].key]: 'A' });
    assert.equal(res4a.warnings?.length, 1);
    clients.runningClients = async () => [];
    const prev4b = await invoke('preview-credentials', v4.toString(), 'codex');
    const res4b = await invoke('commit-import', prev4b.id, [prev4b.items[0].key], { [prev4b.items[0].key]: 'A' });
    assert.equal(res4b.warnings, undefined);
    assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.refresh_token, 'rt-v4');
    assert.equal(store.readProfileMeta('codex', 'A').pendingLiveRevision, undefined);
  } finally {
    selectedFile = undefined;
    clients.runningClients = prevRunning;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(codexAgent.homeDir, { recursive: true, force: true });
  }
});

test('AGS-0027: updating active card while client runs never promotes an independent same-identity auto-backup or spare card to active', { skip: process.platform !== 'darwin' }, async t => {
  const native = require('../dist/antigravity-native');
  const clients = require('../dist/clients');
  const accounts = require('../dist/accounts');
  const agyAgent = accounts.resolveAgent('agy');
  const agyFile = agyAgent.authFiles[0];
  const prevReadNative = native.readNativeToken;
  const prevWriteNative = native.writeNativeToken;
  const prevRunning = clients.runningClients;
  const prevSwitchSupport = agyAgent.switchSupport;
  const prevNativeEnabled = agyAgent.nativeEnabled;
  const makeAgy = (rt, at, day) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'same@example.test',
    token: { access_token: at, refresh_token: rt, expiry: `2026-12-${day}T00:00:00Z` },
  }));
  const aOld = makeAgy('rt-A', 'at-A-day05', '05');
  const aNew = makeAgy('rt-A', 'at-A-day15', '15');
  const otherLogin = makeAgy('rt-OTHER', 'at-OTHER-day02', '02');
  const keychain = mockKeychainCommands(otherLogin);
  keychain.state.verifyRetiredPayload = true;
  native.readNativeToken = realReadNative;
  native.writeNativeToken = realWriteNative;
  clients.runningClients = async () => [];
  agyAgent.nativeEnabled = true;
  agyAgent.switchSupport = () => undefined;
  t.mock.method(agyAgent, 'cliStatus', () => ({ state: 'missing' }));
  t.mock.method(native, 'sharedAntigravitySessions', async () => []);

  try {
    // 1. Desktop-only Antigravity: empty pool -> import A -> live holds otherLogin -> switch to A with saveUnmanaged -> creates backup-*.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    const prevA = await invoke('preview-credentials', JSON.stringify({ name: 'A', ...JSON.parse(aOld.toString()) }), 'agy');
    const resA = await invoke('commit-import', prevA.id, [prevA.items[0].key], { [prevA.items[0].key]: 'A' });
    assert.deepEqual(resA.imported, ['agy/A']);
    await accounts.useAccount(agyAgent, 'A', { saveUnmanaged: true });
    const backupName = store.listProfiles('agy').find(n => /^backup-\d+$/.test(n));
    assert.ok(backupName);
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, 'A');
    assert.equal(accounts.activeProfile(agyAgent), 'A');

    // 2. Keep Antigravity running, import newer A via JSON -> live stays on aOld, pool A has aNew, and backup-* must NOT become active!
    clients.runningClients = async () => ['Antigravity'];
    const prevNew = await invoke('preview-credentials', JSON.stringify({ name: 'A', ...JSON.parse(aNew.toString()) }), 'agy');
    assert.equal(prevNew.items[0].state, 'update');
    assert.equal(prevNew.items[0].profile, 'A');
    const resNew = await invoke('commit-import', prevNew.id, [prevNew.items[0].key], { [prevNew.items[0].key]: 'A' });
    assert.deepEqual(resNew.updated, ['agy/A']);
    assert.match(resNew.warnings?.[0] || '', /切换到此账号/);
    assert.equal(JSON.parse(native.readNativeToken().toString()).token.access_token, 'at-A-day05');
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', 'A'), agyFile))).token.access_token, 'at-A-day15');
    const dash = accounts.dashboard().find(a => a.id === 'agy');
    assert.equal(dash.active, undefined, 'backup-* holding another grant must stay switchable instead of becoming active');
    assert.equal(accounts.activeProfile(agyAgent), undefined);
    assert.deepEqual(dash.profiles.map(p => p.name).sort(), ['A', backupName].sort());

    // 3. Switching to backup-* makes backup-* active (while A remains switchable); switching to A applies aNew and makes A active!
    clients.runningClients = async () => [];
    await accounts.useAccount(agyAgent, backupName, { saveUnmanaged: false });
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, backupName);
    assert.equal(accounts.activeProfile(agyAgent), backupName);
    await accounts.useAccount(agyAgent, 'A');
    assert.equal(JSON.parse(native.readNativeToken().toString()).token.access_token, 'at-A-day15');
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, 'A');
    assert.equal(accounts.activeProfile(agyAgent), 'A');

    // 4. Codex control: active A + unrelated spare/backup holding another grant while Codex runs A's old version -> active stays undefined.
    const makeCodex = (rt, day, owner) => Buffer.from(JSON.stringify({
      auth_mode: 'chatgpt', last_refresh: `2026-12-${day}T00:00:00Z`,
      tokens: {
        account_id: 'ws-p2', access_token: `at-${rt}`, refresh_token: rt, login_owner_id: owner,
        id_token: jwt({ sub: 'u-p2', email: 'p2@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-p2', user_id: 'u-p2' } }),
      },
    }));
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(codexAgent.homeDir, { recursive: true, force: true });
    const c1 = makeCodex('rt-c1', '01', 'owner-c1'), c2 = makeCodex('rt-c2', '10', 'owner-c2'), cSpare = makeCodex('rt-cs', '03', 'owner-cs');
    atomicWrite(path.join(codexAgent.homeDir, 'auth.json'), c1);
    atomicWrite(path.join(store.profileDir('codex', 'A'), 'auth.json'), c1);
    atomicWrite(path.join(store.profileDir('codex', 'backup-1'), 'auth.json'), cSpare);
    store.setActiveProfile('codex', 'A');
    clients.runningClients = async () => ['Codex'];
    const pCodex = await invoke('preview-credentials', JSON.stringify({ name: 'A', ...JSON.parse(c2.toString()) }), 'codex');
    const rCodex = await invoke('commit-import', pCodex.id, [pCodex.items[0].key], { [pCodex.items[0].key]: 'A' });
    assert.deepEqual(rCodex.updated, ['codex/A']);
    assert.match(rCodex.warnings?.[0] || '', /切换到此账号/);
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, undefined);
    assert.equal(accounts.activeProfile(codexAgent), undefined);
  } finally {
    keychain.restore();
    native.readNativeToken = prevReadNative;
    native.writeNativeToken = prevWriteNative;
    clients.runningClients = prevRunning;
    agyAgent.switchSupport = prevSwitchSupport;
    agyAgent.nativeEnabled = prevNativeEnabled;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(codexAgent.homeDir, { recursive: true, force: true });
  }
});

test('AGS-0027: switching B -> A clears pendingLiveRevision so natural renewal persists, and active backup renewal stays active', { skip: process.platform !== 'darwin' }, async t => {
  const native = require('../dist/antigravity-native');
  const clients = require('../dist/clients');
  const accounts = require('../dist/accounts');
  const agyAgent = accounts.resolveAgent('agy');
  const agyFile = agyAgent.authFiles[0];
  const prevReadNative = native.readNativeToken;
  const prevWriteNative = native.writeNativeToken;
  const prevRunning = clients.runningClients;
  const prevSwitchSupport = agyAgent.switchSupport;
  const prevNativeEnabled = agyAgent.nativeEnabled;
  const makeAgy = (email, rt, at, day) => Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: email,
    token: { access_token: at, refresh_token: rt, expiry: `2026-12-${day}T00:00:00Z` },
  }));
  const aDay10 = makeAgy('a@example.test', 'rt-A', 'at-A-day10', '10');
  const aDay20 = makeAgy('a@example.test', 'rt-A', 'at-A-day20', '20');
  const aDay23 = makeAgy('a@example.test', 'rt-A', 'at-A-day23', '23');
  const bDay10 = makeAgy('b@example.test', 'rt-B', 'at-B-day10', '10');
  const otherA10 = makeAgy('a@example.test', 'rt-OTHER', 'at-OTHER-day10', '10');
  const otherA25 = makeAgy('a@example.test', 'rt-OTHER', 'at-OTHER-day25', '25');
  const keychain = mockKeychainCommands(aDay10);
  keychain.state.verifyRetiredPayload = true;
  native.readNativeToken = realReadNative;
  native.writeNativeToken = realWriteNative;
  clients.runningClients = async () => [];
  agyAgent.nativeEnabled = true;
  agyAgent.switchSupport = () => undefined;
  t.mock.method(agyAgent, 'cliStatus', () => ({ state: 'missing' }));
  t.mock.method(native, 'sharedAntigravitySessions', async () => []);

  try {
    // 1. P1 on Desktop-only Antigravity: A(day10) active -> import A(day20) while running -> switch A->B->A -> natural renewal to day23 -> switch A->B->A must keep day23.
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    for (const [name, buf] of [['A', aDay10], ['B', bDay10]]) {
      const prev = await invoke('preview-credentials', JSON.stringify({ name, ...JSON.parse(buf.toString()) }), 'agy');
      await invoke('commit-import', prev.id, [prev.items[0].key], { [prev.items[0].key]: name });
    }
    store.setActiveProfile('agy', 'A');
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, 'A');

    clients.runningClients = async () => ['Antigravity'];
    const prevUpd = await invoke('preview-credentials', JSON.stringify({ name: 'A', ...JSON.parse(aDay20.toString()) }), 'agy');
    const resUpd = await invoke('commit-import', prevUpd.id, [prevUpd.items[0].key], { [prevUpd.items[0].key]: 'A' });
    assert.deepEqual(resUpd.updated, ['agy/A']);
    assert.ok(store.readProfileMeta('agy', 'A').pendingLiveRevision);

    clients.runningClients = async () => [];
    await accounts.useAccount(agyAgent, 'B');
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, 'B');
    await accounts.useAccount(agyAgent, 'A');
    assert.equal(JSON.parse(native.readNativeToken().toString()).token.access_token, 'at-A-day20');
    assert.equal(store.readProfileMeta('agy', 'A').pendingLiveRevision, undefined, 'B -> A must clear pendingLiveRevision once A is applied');

    native.writeNativeToken(aDay23);
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, 'A');
    assert.equal(accounts.activeProfile(agyAgent), 'A');

    await accounts.useAccount(agyAgent, 'B');
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', 'A'), agyFile))).token.access_token, 'at-A-day23');
    await accounts.useAccount(agyAgent, 'A');
    const finalAgy = JSON.parse(native.readNativeToken().toString());
    assert.equal(finalAgy.token.access_token, 'at-A-day23');
    assert.equal(finalAgy.token.expiry, '2026-12-23T00:00:00Z');
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', 'A'), agyFile))).token.expiry, '2026-12-23T00:00:00Z');

    // 2. P2 on Desktop-only Antigravity: active backup-* naturally renews -> must remain active so formal card A keeps its Switch action.
    native.writeNativeToken(otherA10);
    await accounts.useAccount(agyAgent, 'A', { saveUnmanaged: true });
    const backupName = store.listProfiles('agy').find(n => /^backup-\d+$/.test(n));
    assert.ok(backupName);
    await accounts.useAccount(agyAgent, backupName);
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, backupName);

    native.writeNativeToken(otherA25);
    const dashBackup = accounts.dashboard().find(a => a.id === 'agy');
    assert.equal(dashBackup.active, backupName, 'renewed active backup-* must stay active instead of promoting formal card A');
    assert.equal(accounts.activeProfile(agyAgent), backupName);
    assert.equal(dashBackup.profiles.find(p => p.name === 'A').isActive, false);
    assert.equal(dashBackup.profiles.find(p => p.name === backupName).isActive, true);
    assert.equal(accounts.switchBackupNotice(agyAgent, 'A'), undefined);

    await accounts.useAccount(agyAgent, 'A');
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('agy', backupName), agyFile))).token.access_token, 'at-OTHER-day25');
    assert.equal(JSON.parse(native.readNativeToken().toString()).token.access_token, 'at-A-day23');
    assert.equal(accounts.dashboard().find(a => a.id === 'agy').active, 'A');

    // 3. P1 & P2 Codex controls: B -> A clears pendingLiveRevision, and renewed active backup-* stays active.
    const makeCodex = (sub, email, ws, owner, rt, at, day) => Buffer.from(JSON.stringify({
      auth_mode: 'chatgpt', last_refresh: `2026-12-${day}T00:00:00Z`,
      tokens: {
        account_id: ws, access_token: at, refresh_token: rt, login_owner_id: owner,
        id_token: jwt({ sub, email, 'https://api.openai.com/auth': { chatgpt_account_id: ws, user_id: sub } }),
      },
    }));
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(codexAgent.homeDir, { recursive: true, force: true });
    const cA10 = makeCodex('u-a', 'a@example.test', 'ws-a', 'owner-a', 'rt-a10', 'at-a10', '10');
    const cA20 = makeCodex('u-a', 'a@example.test', 'ws-a', 'owner-a', 'rt-a20', 'at-a20', '20');
    const cA23 = makeCodex('u-a', 'a@example.test', 'ws-a', 'owner-a', 'rt-a23', 'at-a23', '23');
    const cB10 = makeCodex('u-b', 'b@example.test', 'ws-b', 'owner-b', 'rt-b10', 'at-b10', '10');
    const liveFile = path.join(codexAgent.homeDir, 'auth.json');
    atomicWrite(liveFile, cA10);
    atomicWrite(path.join(store.profileDir('codex', 'A'), 'auth.json'), cA10);
    atomicWrite(path.join(store.profileDir('codex', 'B'), 'auth.json'), cB10);
    store.setActiveProfile('codex', 'A');

    clients.runningClients = async () => ['Codex'];
    const pCodex = await invoke('preview-credentials', JSON.stringify({ name: 'A', ...JSON.parse(cA20.toString()) }), 'codex');
    await invoke('commit-import', pCodex.id, [pCodex.items[0].key], { [pCodex.items[0].key]: 'A' });
    assert.ok(store.readProfileMeta('codex', 'A').pendingLiveRevision);

    clients.runningClients = async () => [];
    await accounts.useAccount(codexAgent, 'B');
    await accounts.useAccount(codexAgent, 'A');
    assert.equal(store.readProfileMeta('codex', 'A').pendingLiveRevision, undefined);
    atomicWrite(liveFile, cA23);
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, 'A');
    await accounts.useAccount(codexAgent, 'B');
    await accounts.useAccount(codexAgent, 'A');
    assert.equal(JSON.parse(readCredentialFile(liveFile)).tokens.access_token, 'at-a23');
    assert.equal(JSON.parse(readCredentialFile(path.join(store.profileDir('codex', 'A'), 'auth.json'))).tokens.access_token, 'at-a23');

    const cBackup12 = makeCodex('u-a', 'a@example.test', 'ws-a', 'owner-backup', 'rt-bk12', 'at-bk12', '12');
    const cBackup25 = makeCodex('u-a', 'a@example.test', 'ws-a', 'owner-backup', 'rt-bk25', 'at-bk25', '25');
    atomicWrite(path.join(store.profileDir('codex', 'backup-1'), 'auth.json'), cBackup12);
    atomicWrite(liveFile, cBackup25);
    store.setActiveProfile('codex', 'backup-1');
    assert.equal(accounts.dashboard().find(a => a.id === 'codex').active, 'backup-1');
    assert.equal(accounts.activeProfile(codexAgent), 'backup-1');
  } finally {
    keychain.restore();
    native.readNativeToken = prevReadNative;
    native.writeNativeToken = prevWriteNative;
    clients.runningClients = prevRunning;
    agyAgent.switchSupport = prevSwitchSupport;
    agyAgent.nativeEnabled = prevNativeEnabled;
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.rmSync(codexAgent.homeDir, { recursive: true, force: true });
  }
});

test('export-profiles RT mode holds no lock across showSaveDialog, captures tokens renewed during dialog, and preserves target on corruption', async () => {
  const accounts = require('../dist/accounts');
  const dir = store.profileDir('codex', 'RtLive');
  const makeAuth = rt => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ sub: 'sub-rt-live', email: 'rtlive@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-rt' } }),
      access_token: accessToken(3600),
      refresh_token: rt,
      account_id: 'acct-rt',
    },
  }));
  const outTxt = path.join(root, 'exported-rt.txt');
  const cancelTxt = path.join(root, 'canceled-rt.txt');
  try {
    codexAgent.writeCredentials(dir, { 'auth.json': makeAuth('rt_before_dialog') });
    store.writeProfileMeta('codex', 'RtLive', { email: 'rtlive@example.test', savedAt: '2026-12-24T00:00:00Z' });

    // 1. Cancel writes nothing.
    saveFilePicker = async () => ({ filePath: cancelTxt, canceled: true });
    assert.deepEqual(await invoke('export-profiles', [{ agent: 'codex', profile: 'RtLive' }], { mode: 'rt' }), { canceled: true });
    assert.equal(fs.existsSync(cancelTxt), false);

    // 2. Credential rotation while showSaveDialog is open acquires identity+store locks without deadlock and writes only the new RT.
    saveFilePicker = async () => {
      await accounts.withProfileCredentialLocks([{ agent: codexAgent, profile: 'RtLive' }], async () => {
        codexAgent.writeCredentials(dir, { 'auth.json': makeAuth('rt_rotated_during_dialog') });
      });
      return { filePath: outTxt, canceled: false };
    };
    const saved = await invoke('export-profiles', [{ agent: 'codex', profile: 'RtLive' }], { mode: 'rt' });
    assert.deepEqual(saved, { ok: true, mode: 'rt', count: 1 });
    assert.equal(fs.readFileSync(outTxt, 'utf8'), 'rt_rotated_during_dialog\n');

    // 3. Ciphertext corruption during showSaveDialog aborts before atomicWrite and preserves pre-existing target file.
    saveFilePicker = async () => {
      const authPath = path.join(dir, 'auth.json');
      const tampered = Buffer.from(fs.readFileSync(authPath));
      tampered[tampered.length - 1] ^= 0xff;
      fs.writeFileSync(authPath, tampered);
      return { filePath: outTxt, canceled: false };
    };
    const failed = await invoke('export-profiles', [{ agent: 'codex', profile: 'RtLive' }], { mode: 'rt' });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /^Codex「RtLive」加密凭据校验失败/);
    assert.equal(fs.readFileSync(outTxt, 'utf8'), 'rt_rotated_during_dialog\n');
  } finally {
    saveFilePicker = undefined;
    fs.rmSync(outTxt, { force: true });
    fs.rmSync(cancelTxt, { force: true });
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('canceling during an asynchronous backup read keeps the pending import cleared', async () => {
  const file = path.join(root, 'cancel-preview.json');
  atomicWrite(file, JSON.stringify({ OPENAI_API_KEY: 'fixture-cancel-preview' }));
  selectedFiles = [file];
  const original = fs.promises.readFile;
  let started, release;
  const reading = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  fs.promises.readFile = async (...args) => {
    if (args[0] === file) { started(); await gate; }
    return original(...args);
  };
  try {
    const preview = invoke('preview-import', 'backup');
    await reading;
    await invoke('cancel-import');
    release();
    assert.deepEqual(await preview, { canceled: true });
  } finally {
    release();
    fs.promises.readFile = original;
    selectedFiles = undefined;
  }
});


test('logout IPC preserves the removal error when checking the closed client also fails', async t => {
  const accounts = require('../dist/accounts');
  const clients = require('../dist/clients');
  const preview = { agent: 'codex', profile: 'original', profiles: ['original'], identity: 'old',
    current: true, signature: 'same' };
  t.mock.method(accounts, 'previewRemoveAccount', async () => preview);
  t.mock.method(clients, 'runningClients', async () => ['Codex']);
  t.mock.method(clients, 'quitClients', async () => {});
  t.mock.method(accounts, 'removeAccount', async () => { throw new Error('移除失败，已保留账号'); });
  t.mock.method(codexAgent, 'identity', () => { throw new Error('登录暂时不可读'); });
  const previousResponse = confirmationResponse, previousCount = confirmations.length;
  confirmationResponse = 1;
  try {
    const { id } = await invoke('preview-delete-profile', 'codex', 'original');
    const result = await invoke('delete-profile', 'codex', 'original', { previewId: id, logout: true });
    assert.deepEqual(result, { ok: false, error: '移除失败，已保留账号' });
  } finally {
    confirmationResponse = previousResponse;
    confirmations.length = previousCount;
  }
});

test('deletion IPC binds a short-lived preview to the exact target and refuses replay', async () => {
  for (const name of ['delete-A', 'delete-copy', 'delete-B']) {
    atomicWrite(path.join(store.profileDir('codex', name), 'auth.json'), JSON.stringify({ OPENAI_API_KEY: name === 'delete-B' ? 'fixture-key-B' : 'fixture-key-A' }));
  }
  const preview = await invoke('preview-delete-profile', 'codex', 'delete-A');
  assert.deepEqual(preview.profiles, ['delete-A']);
  assert.doesNotMatch(JSON.stringify(preview), /fixture-key|identity|signature|liveRevision/);
  assert.equal((await invoke('delete-profile', 'codex', 'delete-B', { previewId: preview.id, logout: false })).ok, false);
  assert.equal((await invoke('delete-profile', 'codex', 'delete-A')).ok, false);
  const result = await invoke('delete-profile', 'codex', 'delete-A', { previewId: preview.id, logout: false });
  assert.deepEqual(result.removed, ['delete-A']);
  assert.equal(store.profileExists('codex', 'delete-B'), true);
  assert.equal(store.profileExists('codex', 'delete-copy'), true);
  assert.equal((await invoke('delete-profile', 'codex', 'delete-A', { previewId: preview.id, logout: false })).ok, false);
});

test('large deletion selections retain each confirmation and preserve aliases added later', async t => {
  const accounts = require('../dist/accounts');
  const put = (name, key) => atomicWrite(path.join(store.profileDir('codex', name), 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
  const first = 'selected-first', changed = 'selected-changed';
  put(first, 'large-selection-first'); put(changed, 'large-selection-changed');
  const original = accounts.previewRemoveAccount;
  t.mock.method(accounts, 'previewRemoveAccount', (agent, name) => name.startsWith('simulated-')
    ? Promise.resolve({ agent: agent.id, profile: name, profiles: [name], current: false, signature: name })
    : original(agent, name));
  const preview = name => invoke('preview-delete-profile', 'codex', name);
  const remove = (name, id) => invoke('delete-profile', 'codex', name, { previewId: id, logout: false });
  const previous = await preview(first), selected = await preview(first), other = await preview(changed);
  for (let i = 0; i < 203; i++) await preview(`simulated-${i}`);
  assert.equal((await remove(first, previous.id)).ok, false);
  assert.deepEqual((await remove(first, selected.id)).removed, [first]);
  put('new-alias', 'large-selection-changed');
  assert.deepEqual((await remove(changed, other.id)).removed, [changed]);
  assert.ok(store.profileExists('codex', 'new-alias'));
});

test('cleanup IPC copies only a generic instruction without inspecting or changing accounts', async () => {
  const before = store.listProfiles('codex');
  const accounts = require('../dist/accounts');
  const identity = codexAgent.identity;
  codexAgent.identity = () => { throw new Error('Cleanup copy must not inspect credentials'); };
  try { assert.deepEqual(await invoke('copy-cleanup-prompt'), { ok: true }); }
  finally { codexAgent.identity = identity; }
  assert.match(copiedText, /先只读检查/);
  assert.match(copiedText, /不能作为删除依据/);
  assert.doesNotMatch(copiedText, /fixture-key|example\.test/);
  assert.deepEqual(store.listProfiles('codex'), before);
});

test('refresh IPC omits local relay scans and records each explicit probe exactly once', async t => {
  const diagnostics = require('../dist/diagnostics');
  const server = require('node:http').createServer((_req,res) => res.end('["ipc-model"]')).listen(0,'127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await require('node:events').once(server,'listening');
  const draft = {name:'IPC-relay',base_url:'http://127.0.0.1:' + server.address().port,api_key:'ipc-private'};
  assert.equal((await invoke('add-relay',draft)).profile,draft.name);
  diagnostics.initializeDiagnostics(path.join(root,'relay-logs'),'0.1.7');
  const refresh = source => invoke('refresh-account','codex',draft.name,true,source);
  for (const source of ['automatic','on-open']) assert.ok((await refresh(source)).relay);
  assert.deepEqual(diagnostics.exportDiagnostics().operations,[]);
  for (const source of ['manual','tray']) assert.ok((await refresh(source)).relay.latencyMs);
  assert.ok((await invoke('probe-relay',draft)).ok);
  const report = diagnostics.exportDiagnostics();
  assert.deepEqual(report.operations.map(r => [r.trigger,r.result]),[['manual','ok'],['tray','ok'],['manual','ok']]);
  assert.doesNotMatch(JSON.stringify(report),/127\.0\.0\.1|https?:|ipc-private|ipc-model|IPC-relay/);
});

test('project IPC always opens the fixed project URL and obsolete actions are absent', async () => {
  const project = 'https://github.com/xjzc-mt/agent-switcher';
  assert.deepEqual(await invoke('open-project-page'), { ok: true });
  for (const page of ['release', 'releases', 'https://example.test', '../settings', 'file:///tmp/test']) {
    assert.deepEqual(await invoke('open-project-page', page, { url: page }), { ok: true });
  }
  assert.deepEqual(openedUrls, Array(6).fill(project));
  assert.equal(channels.has('copy-project-link'), false);
  assert.equal(channels.has('ignore-app-update'), false);
});

test('restricted 403/402 accounts and <30m frequent Antigravity switches require standalone confirmation across window, tray, and CLI', { skip: process.platform !== 'darwin' }, async t => {
  const accounts = require('../dist/accounts');
  const clients = require('../dist/clients');
  const native = require('../dist/antigravity-native');
  const { antigravityAgent: agyAgent } = require('../dist/agents/antigravity');
  const { credentialState } = require('../dist/credential-state');
  const gemini = path.join(root, '.gemini');
  const keychain = mockKeychainCommands({ stored: null });
  const prevRead = native.readNativeToken, prevWrite = native.writeNativeToken, prevSessions = native.sharedAntigravitySessions;
  const prevRunning = clients.runningClients, prevNative = agyAgent.nativeEnabled, prevSupport = agyAgent.switchSupport;
  native.readNativeToken = realReadNative;
  native.writeNativeToken = realWriteNative;
  native.sharedAntigravitySessions = async () => [];
  clients.runningClients = async () => [];
  agyAgent.nativeEnabled = true;
  agyAgent.switchSupport = () => undefined;
  const makeAgy = email => Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email, token: { access_token: 'at-' + email, refresh_token: 'rt-' + email } }));
  try {
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
    fs.mkdirSync(store.STORE_DIR, { recursive: true });
    keychain.state.stored = 'go-keyring-base64:' + makeAgy('live@example.test').toString('base64');
    for (const [name, email] of [['A', 'live@example.test'], ['B', 'restricted@example.test'], ['C', 'healthy@example.test']]) {
      atomicWrite(path.join(store.profileDir('agy', name), agyAgent.authFiles[0]), makeAgy(email));
    }
    const revB = credentialState(agyAgent, store.profileDir('agy', 'B')).revision;
    store.writeProfileMeta('agy', 'B', {
      email: 'restricted@example.test',
      snapshot: { available: true, state: 'error', accessRestricted: true, credentialRevision: revB, extra: '官方返回访问受限（403），已暂停自动刷新' },
    });

    // 1. CLI blocks switching into a restricted account unless --allow-restricted (allowRestricted: true) is passed.
    await assert.rejects(accounts.useAccount(agyAgent, 'B'), /访问受限.*--allow-restricted/);

    // 2. Main window shows standalone warning dialog even when desktop client is closed; default Cancel aborts safely.
    confirmations.length = 0;
    confirmationResponse = 0;
    assert.deepEqual(await invoke('use-profile', 'agy', 'B'), { canceled: true });
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].type, 'warning');
    assert.match(confirmations[0].message, /「B」当前访问受限，仍要切换？/);
    assert.deepEqual(confirmations[0].buttons, ['取消', '仍要切换']);

    // 3. Tray returns inline confirmation with restricted flag before committing.
    const trayPrompt = (await invoke('use-profile', 'agy', 'B', 'tray')).confirmation;
    assert.equal(trayPrompt.restricted, '访问受限');
    assert.equal((await invoke('use-profile', 'agy', 'B', 'tray', { token: trayPrompt.token })).ok, true);

    // 4. Immediate second Antigravity switch (<30m) triggers frequent-switch warning in both window and tray.
    confirmations.length = 0;
    confirmationResponse = 0;
    assert.deepEqual(await invoke('use-profile', 'agy', 'C'), { canceled: true });
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].type, 'warning');
    assert.match(confirmations[0].detail, /重开后建议新开对话/);
    const freqTray = (await invoke('use-profile', 'agy', 'C', 'tray')).confirmation;
    assert.equal(freqTray.frequentMinutes, 0);

    // Once >= 30 minutes have elapsed, switching to a healthy account proceeds in 1 click without warning.
    atomicWrite(path.join(store.STORE_DIR, 'switch-activity.json'), JSON.stringify({ agy: Date.now() - 31 * 60000 }));
    confirmations.length = 0;
    assert.equal((await invoke('use-profile', 'agy', 'C')).ok, true);
    assert.equal(confirmations.length, 0);
  } finally {
    confirmationResponse = 0;
    confirmations.length = 0;
    keychain.restore();
    native.readNativeToken = prevRead;
    native.writeNativeToken = prevWrite;
    native.sharedAntigravitySessions = prevSessions;
    clients.runningClients = prevRunning;
    agyAgent.nativeEnabled = prevNative;
    agyAgent.switchSupport = prevSupport;
    fs.rmSync(gemini, { recursive: true, force: true });
    fs.rmSync(store.STORE_DIR, { recursive: true, force: true });
  }
});

test('actual quit lifecycle quits promptly during slow network lookup, but drains active writes/rotation commits, preserves drafts and rejects new writes', async () => {
  const logins = [require('../dist/codex-login').codexLogin, require('../dist/antigravity-login').antigravityLogin];
  const cancels = logins.map(login => login.cancel);
  let cleanups = 0;
  logins.forEach((login, i) => { login.cancel = async () => { cleanups++; return cancels[i](); }; });
  let releaseLookup, lookupStarted, releaseCommit, commitEntered;
  const lookupGate = new Promise(resolve => { releaseLookup = resolve; });
  const lookupRunning = new Promise(resolve => { lookupStarted = resolve; });
  const commitGate = new Promise(resolve => { releaseCommit = resolve; });
  const commitRunning = new Promise(resolve => { commitEntered = resolve; });
  const drain = () => new Promise(resolve => setImmediate(resolve));
  const origQuery = codexAgent.queryLiveRpc;
  const origCommit = codexAgent.commitQuery.bind(codexAgent);
  const quitProfile = store.profileDir('codex', 'quit-test-card');
  atomicWrite(path.join(quitProfile, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: 'ws-q', access_token: accessToken('ws-q','uq','uq@example.test',1), refresh_token: 'rt1', id_token: jwt({ sub: 'uq', email: 'uq@example.test' }) },
  }));
  try {
    // Phase 1: Slow ordinary network lookup does NOT block Cmd+Q confirmation/quit!
    codexAgent.queryLiveRpc = async () => { lookupStarted(); await lookupGate; return { rates: { rateLimits: { primary: { usedPercent: 5 } } } }; };
    const draft = await invoke('preview-credentials', JSON.stringify({ OPENAI_API_KEY: 'quit-draft' }), 'codex');
    const slowLookup = invoke('refresh-account', 'codex', 'quit-test-card', true);
    await lookupRunning;
    let chooseFile;
    openFilePicker = new Promise(resolve => { chooseFile = resolve; });
    const latePreview = invoke('preview-import', 'backup');
    confirmationResponse = 0; // cancel quit at draft prompt — reached IMMEDIATELY without waiting for lookupGate!
    assert.equal(app.quit(), true);
    await drain();
    assert.equal(confirmations.length, 1, 'Cmd+Q must reach confirmation promptly without waiting on slow network lookup');
    assert.match(confirmations[0].detail, /待确认的导入/);
    assert.equal(quitCount, 0);
    chooseFile({ filePaths: [path.join(root, 'obsolete-choice.ags')], canceled: false });
    assert.deepEqual(await latePreview, { canceled: true }, 'a pre-quit file picker cannot replace the preserved draft after continuing');
    openFilePicker = undefined;
    releaseLookup();
    await slowLookup;

    // Phase 2: Once a query has rotated a token and entered the commit critical section, Cmd+Q DOES wait until safe persistence completes!
    const rotateProfile = store.profileDir('codex', 'quit-rotate-card');
    atomicWrite(path.join(rotateProfile, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { account_id: 'ws-q2', access_token: accessToken('ws-q2','uq2','uq2@example.test',1), refresh_token: 'rt1', id_token: jwt({ sub: 'uq2', email: 'uq2@example.test' }) },
    }));
    const key = draft.items[0].key;
    assert.equal((await invoke('commit-import', draft.id, [key], { [key]: '退出前保留' })).ok, true);
    await invoke('preview-credentials', JSON.stringify({ OPENAI_API_KEY: 'quit-confirmed-draft' }), 'codex');
    codexAgent.queryLiveRpc = async temp => {
      atomicWrite(path.join(temp, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { account_id: 'ws-q2', access_token: accessToken('ws-q2','uq2','uq2@example.test',2), refresh_token: 'rt2-rotated', id_token: jwt({ sub: 'uq2', email: 'uq2@example.test' }) },
      }));
      return { rates: { rateLimits: { primary: { usedPercent: 10 } } } };
    };
    const origQueryCredential = codexAgent.queryCredential;
    const origWithLock = store.withStoreLock;
    let blockNextCommitLock = false;
    codexAgent.queryCredential = async function (...a) {
      const res = await origQueryCredential.apply(this, a);
      blockNextCommitLock = true;
      return res;
    };
    store.withStoreLock = async (work, id) => {
      if (blockNextCommitLock && id === undefined) {
        blockNextCommitLock = false;
        commitEntered();
        await commitGate;
      }
      return origWithLock(work, id);
    };
    const rotatingRefresh = invoke('refresh-account', 'codex', 'quit-rotate-card', true);
    await commitRunning;
    confirmationResponse = 1;
    assert.equal(app.quit(), true);
    assert.equal(app.quit(), true);
    await drain();
    assert.equal(quitCount, 0, 'Cmd+Q must wait for post-rotation commit critical section');
    assert.equal(confirmations.length, 1);
    assert.match((await invoke('save-profile', 'codex', 'must-not-save')).error, /准备退出/);
    assert.match((await invoke('cancel-import')).error, /准备退出/);
    assert.match((await invoke('cancel-login', 'codex')).error, /准备退出/);
    releaseCommit();
    await rotatingRefresh;
    for (let i = 0; i < 10 && quitCount === 0; i++) await drain();
    assert.equal(JSON.parse(readCredentialFile(path.join(rotateProfile, 'auth.json'))).tokens.refresh_token, 'rt2-rotated');
    assert.equal(confirmations.length, 2); assert.equal(quitCount, 1); assert.equal(cleanups, 2);
    assert.deepEqual(quitErrors, []);
    assert.match((await invoke('save-profile', 'codex', 'must-not-save')).error, /准备退出/);
    codexAgent.queryCredential = origQueryCredential;
    store.withStoreLock = origWithLock;
  } finally {
    openFilePicker = undefined;
    releaseLookup?.(); releaseCommit?.();
    codexAgent.queryLiveRpc = origQuery;
    codexAgent.commitQuery = origCommit;
    logins.forEach((login, i) => { login.cancel = cancels[i]; });
  }
});
