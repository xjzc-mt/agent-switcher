const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const windows = require('../dist/antigravity-windows');
const realWindows = process.platform === 'win32';
const hostedWindows = realWindows && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';

test('Windows packaged helpers must match the manifest in the application archive', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ags-helper-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app.asar', 'dist');
  const executable = path.join(root, 'app.asar.unpacked', 'dist', 'windows-helpers', 'AgySandbox.exe');
  fs.mkdirSync(path.join(app, 'windows-helpers'), { recursive: true });
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.copyFileSync(require.resolve('../dist/windows-helper'), path.join(app, 'windows-helper.js'));
  const { windowsHelper } = require(path.join(app, 'windows-helper.js'));
  const digest = require('node:crypto').createHash('sha256').update('fixture').digest('hex');
  fs.writeFileSync(path.join(app, 'windows-helpers/sha256.json'), JSON.stringify({ AgySandbox: digest }));
  fs.writeFileSync(executable, 'fixture');
  assert.equal(windowsHelper('AgySandbox'), executable);
  fs.writeFileSync(executable, 'changed');
  assert.throws(() => windowsHelper('AgySandbox'), /校验失败/);
});

test('Windows installs Mac personal credentials using exact bytes and rolls back an uncommitted long switch', t => {
  const privateParent = realWindows && process.env.LOCALAPPDATA && fs.existsSync(process.env.LOCALAPPDATA)
    ? path.join(fs.realpathSync.native(process.env.LOCALAPPDATA), 'AgentSwitcher-Temp') : os.tmpdir();
  if (privateParent !== os.tmpdir()) fs.mkdirSync(privateParent, { recursive: true });
  const root = fs.mkdtempSync(path.join(privateParent, 'ags-win-native-'));
  let removeCredential;
  t.after(() => { try { removeCredential?.(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  t.mock.method(os, 'homedir', () => root);
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  require('../dist/credential-vault').setCredentialKeyProvider({ read: () => Buffer.alloc(32, 17) });
  const native = require('../dist/antigravity-native');
  const token = (email, padding) => Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email,
    token: { refresh_token: 'synthetic-' + email, access_token: 'x'.repeat(padding) } }));
  const first = token('a@example.test', 6), second = token('b@example.test', 7000);
  let current = { data: null }, next = 0;
  if (hostedWindows) {
    const { fixtureHelper } = require('./helpers/windows-helper.cjs');
    const target = 'ags-fixture:' + require('node:crypto').randomUUID();
    const source = fs.readFileSync(path.join(__dirname, '../assets/windows/AntigravityCredential.cs'), 'utf8');
    const fixture = source.replace('"gemini:antigravity"', JSON.stringify(target));
    assert.ok(fixture !== source && !fixture.includes('gemini:antigravity'));
    const fixtureProgram = fixtureHelper(root, 'CredentialFixture', fixture);
    t.mock.method(require('../dist/windows-helper'), 'windowsHelper', () => fixtureProgram);
    removeCredential = () => {
      const run = require('node:child_process').execFileSync;
      const [revision, data] = run(fixtureProgram, ['read'], { encoding: 'utf8' }).split(':');
      if (revision !== '-') run(fixtureProgram, ['replace'], { input: [data, revision, '-'].join('\n') + '\n' });
    };
  } else {
    t.mock.method(windows, 'readWindowsCredential', () => ({ ...current }));
    t.mock.method(windows, 'replaceWindowsCredential', (before, bytes) => {
      assert.deepEqual(before.data, current.data);
      assert.equal(before.revision, current.revision);
      assert.ok(!bytes || bytes.length <= 2560);
      current = bytes ? { data: bytes.toString('base64'), revision: String(++next).padStart(16, '0') } : { data: null };
    });
  }
  // Local Windows tests only exercise real NTFS ACLs. The disposable hosted runner uses its own fixture credential.
  if (!realWindows) {
    t.mock.method(windows, 'privateWindowsFile', file => (fs.statSync(file).mode & 0o777) === 0o600);
    t.mock.method(windows, 'writePrivateWindowsFile', (file, bytes) => fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }));
  } else {
    const directory = path.join(root, 'quota'), login = path.join(directory, 'synthetic');
    windows.createPrivateWindowsQuotaDirectory(directory);
    fs.writeFileSync(login, first);
    assert.equal(windows.privateWindowsFile(login), true);
    assert.throws(() => windows.createPrivateWindowsQuotaDirectory(directory), /专用/);

    const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    const outer = path.join(root, 'outer-local'), junction = path.join(root, 'local-junction');
    fs.mkdirSync(outer);
    require('node:child_process').execFileSync(icacls, [outer, '/grant', '*S-1-5-11:(OI)(CI)M']);
    fs.symlinkSync(outer, junction, 'junction');
    const agsTemp = path.join(junction, 'AGS-Temp'), quotaParent = path.join(agsTemp, '12345678');
    fs.mkdirSync(agsTemp); // Pre-existing unprotected folder inheriting S-1-5-11 Modify
    const stageDir = path.join(fs.realpathSync(agsTemp), 'ags-install-test');
    require('../dist/private-files').createPrivateWindowsDirectory(stageDir, [fs.realpathSync(agsTemp)]);
    const quotaDir = path.join(quotaParent, 'ags-agy-quota-test'), quotaFile = path.join(quotaDir, 'token');
    windows.createPrivateWindowsQuotaDirectory(quotaDir, [agsTemp, quotaParent]);
    fs.writeFileSync(quotaFile, first);
    assert.equal(windows.trustedWindowsQuotaDirectory(quotaDir), true);
    assert.equal(windows.privateWindowsFile(quotaFile), true);
  }
  native.writeNativeToken(first, { clearFallbacks: 'all' });
  assert.deepEqual(Buffer.from(windows.readWindowsCredential().data, 'base64'), first);
  assert.deepEqual(native.readSharedQuotaLogin(native.readNativeToken([])), first);
  assert.equal(native.assertNativeSwitchReady(second), 'files');
  const journal = native.createNativeMutationJournal();
  const options = { clearFallbacks: 'all', allowFileMigration: true };
  native.writeNativeToken(second, { ...options, journal });
  assert.deepEqual(native.readNativeToken(), first);
  journal.restore();
  assert.deepEqual(native.readNativeToken(), first);
  const desktop = path.join(root, '.gemini', native.NATIVE_TOKEN_FILE);
  assert.equal(fs.existsSync(desktop), false);
  native.writeNativeToken(second, options);
  assert.equal(windows.readWindowsCredential().data, null);
  assert.equal(windows.privateWindowsFile(desktop), true);
  assert.deepEqual(native.readSharedQuotaLogin(native.readNativeToken([])), second);
  const nextLogin = JSON.parse(second);
  nextLogin.token.access_token = 'synthetic-renewed';
  nextLogin.token.expiry = new Date(Date.now() + 3600000).toISOString();
  const renewed = Buffer.from(JSON.stringify(nextLogin));
  fs.writeFileSync(path.join(root, '.gemini/antigravity-cli/antigravity-oauth-token'), renewed);
  assert.deepEqual(native.readSharedQuotaLogin(native.readNativeToken([])), renewed);
  native.writeNativeToken(first, options);
  assert.equal(fs.existsSync(desktop), false);
  assert.deepEqual(native.readNativeToken(), first);

  // Two distinct NTFS file IDs can have identical Number representations. A replacement
  // with the same content and timestamp still belongs to the external writer on rollback.
  const installedId = 2n ** 54n;
  let visibleId = installedId;
  for (const method of ['lstatSync', 'statSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function (file, opts) {
      const stat = original.call(this, file, opts);
      if (stat?.isFile() && (file === desktop || String(file).startsWith(desktop + '.'))) {
        stat.ino = opts?.bigint ? visibleId : Number(visibleId);
      }
      return stat;
    });
  }
  const interrupted = native.createNativeMutationJournal();
  native.writeNativeToken(second, { ...options, journal: interrupted });
  visibleId += 1n;
  interrupted.restore();
  assert.equal(require('../dist/antigravity-switch-recovery').hasPendingAntigravitySwitch(), false);
  assert.deepEqual(fs.readFileSync(desktop), second);
});

test('Windows window chrome and initial height adapt to display work area', () => {
  const { initialWindowWidth, initialWindowHeight, windowChromeOptions } = require('../dist/window-layout');
  assert.equal(initialWindowWidth('win32'), 858);
  assert.equal(initialWindowWidth('darwin'), 840);
  assert.deepEqual(windowChromeOptions('win32'), {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#172033', height: 43 },
  });
  assert.deepEqual(windowChromeOptions('darwin'), {
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 14 },
  });
  assert.equal(initialWindowHeight('win32', 1032), 640);
  assert.equal(initialWindowHeight('win32', 752), 620);
  assert.equal(initialWindowHeight('win32', 1392), 700);
  assert.equal(initialWindowHeight('darwin', 1400), 700);
  assert.equal(initialWindowHeight('darwin', 720), 640);
});

test('window bounds persistence restores visible geometry and falls back to centered primary work area when unplugged', () => {
  const { resolveWindowBounds, readWindowBounds, saveWindowBounds } = require('../dist/window-layout');
  const primary = { x: 0, y: 25, width: 1440, height: 875 };
  const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };
  const defaults = { displays: [primary, secondary], primaryWorkArea: primary, minWidth: 748, minHeight: 620, defaultWidth: 840, defaultHeight: 700 };

  assert.deepEqual(resolveWindowBounds({ ...defaults, saved: undefined }), { width: 840, height: 700, center: true });
  assert.deepEqual(resolveWindowBounds({ ...defaults, saved: { x: 1520, y: 80, width: 1080, height: 780 } }), { x: 1520, y: 80, width: 1080, height: 780 });
  // Unplugged secondary monitor keeps user's preferred size (clamped) and centers on primary display.
  assert.deepEqual(resolveWindowBounds({ ...defaults, displays: [primary], saved: { x: 1520, y: 80, width: 1600, height: 950 } }), { width: 1440, height: 875, center: true });
  // Saved size below minimums clamps up to minWidth/minHeight.
  assert.deepEqual(resolveWindowBounds({ ...defaults, displays: [primary], saved: { x: 100, y: 40, width: 400, height: 300 } }), { x: 100, y: 40, width: 748, height: 620 });

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ags-bounds-')), 'window-bounds.json');
  assert.equal(readWindowBounds(file), undefined);
  saveWindowBounds({ x: 120.4, y: 60.6, width: 960.2, height: 720.8 }, file);
  assert.deepEqual(readWindowBounds(file), { x: 120, y: 61, width: 960, height: 721 });
  fs.writeFileSync(file, '{corrupt');
  assert.equal(readWindowBounds(file), undefined);
});

test('Windows Codex temporary quota process drains its kernel job and removes the directory immediately', {
  skip: process.platform !== 'win32',
}, async () => {
  const temp = require('../dist/temporary-credentials');
  const { startCodexProcess } = require('../dist/codex-process');
  const dir = temp.createTemporaryCredentials('quota');
  const seen = [];
  const server = startCodexProcess(process.execPath, dir, {
    onMessage: m => seen.push(m),
    onError: err => assert.fail('unexpected start error: ' + err),
    onClose() {},
  });
  await server.stop(50);
  assert.equal(temp.releaseTemporaryCredentials(dir), true);
  assert.equal(fs.existsSync(dir), false);
});

test('Windows dashboard snapshot pre-warms CLI version and WinCred asynchronously without main-thread sync spawns', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ags-win-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));

  const cp = require('node:child_process');
  const helperMod = require('../dist/windows-helper');
  const native = require('../dist/antigravity-native');
  const { AntigravityAgent } = require('../dist/agents/antigravity');

  const prevLocal = process.env.LOCALAPPDATA;
  delete process.env.LOCALAPPDATA;
  t.after(() => { if (prevLocal !== undefined) process.env.LOCALAPPDATA = prevLocal; });
  const fakeCli = path.join(root, '.gemini', 'bin', 'agy.exe');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(fakeCli, 'binary');
  t.mock.method(helperMod, 'windowsHelper', () => path.join(root, 'AntigravityCredential.exe'));
  t.mock.method(cp, 'spawnSync', () => assert.fail('dashboard must not block on spawnSync'));
  t.mock.method(cp, 'execFileSync', () => assert.fail('dashboard must not block on execFileSync'));

  const payload = Buffer.from(JSON.stringify({
    auth_method: 'consumer', id_token_email: 'win-async@example.test',
    token: { refresh_token: 'rt-win-async' },
  })).toString('base64');
  let asyncCalls = 0;
  t.mock.method(cp, 'execFile', (file, args, _opts, cb) => {
    asyncCalls++;
    if (file === fakeCli && args[0] === '--version') queueMicrotask(() => cb(null, 'agy version 1.6.2\n', ''));
    else if (args[0] === 'read') queueMicrotask(() => cb(null, `0000000000000001:${payload}`, ''));
    else queueMicrotask(() => cb(new Error('unexpected async command')));
    return { stdin: { end() {} } };
  });

  const agent = new AntigravityAgent(() => 'unified');
  assert.equal(asyncCalls, 0, 'Constructing AntigravityAgent must not probe eagerly');
  const snapshot = await native.withDashboardNativeSnapshot(true, () => ({
    management: agent.management(),
    identity: agent.identity(),
  }));
  assert.equal(asyncCalls, 2);
  assert.equal(snapshot.management.cliStatus.state, 'ready');
  assert.equal(snapshot.management.cliStatus.version, '1.6.2');
  assert.equal(snapshot.identity?.email, 'win-async@example.test');
});
