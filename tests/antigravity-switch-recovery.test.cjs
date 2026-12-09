const { createTestHome, installMockKeychain } = require('./helpers/test-env.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = createTestHome('ags-switch-recovery-');
const recovery = require('../dist/antigravity-switch-recovery');
const { ANTIGRAVITY_SWITCH_FILE } = require('../dist/credential-vault');
const journal = path.join(root, '.agent-switcher', ANTIGRAVITY_SWITCH_FILE);
const files = ['desktop', 'cli'].map(name => path.join(root, name));
const old = Buffer.from('previous-private-token'), target = Buffer.from('next-private-token');
const capture = file => {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return { path: file, bytes: stat ? fs.readFileSync(file) : null, mode: 0o600, dev: stat?.dev, ino: stat?.ino, mtimeNs: stat?.mtimeNs };
};
const write = (file, bytes) => bytes === null ? fs.rmSync(file, { force: true }) : fs.writeFileSync(file, bytes, { mode: 0o600 });
const restore = (before, current) => {
  assert.deepEqual(capture(before.path).bytes, current.bytes);
  write(before.path, before.bytes);
};
const recover = (keychain, replace = restore) => recovery.recoverPendingSwitch(() => keychain, files, capture, replace, () => true);
let record;
function begin(keychain) {
  files.forEach(file => write(file, old));
  record = recovery.beginSwitchRecovery(keychain, target, files.map(capture));
}

function install(i) {
  const stage = files[i] + '.stage';
  write(stage, target);
  record.installing(i, fs.statSync(stage, { bigint: true }));
  fs.renameSync(stage, files[i]);
}

test('a restarted process restores the files from its sealed journal when the original Keychain item still exists', () => {
  write(files[0], old);
  write(files[1], null);
  const script = `
    const fs=require('node:fs'), os=require('node:os');
    os.homedir=()=>process.argv[1];
    require('./tests/helpers/test-env.cjs').installMockKeychain();
    const files=process.argv.slice(2), next=Buffer.from('next-private-token');
    const record=require('./dist/antigravity-switch-recovery').beginSwitchRecovery('mock-keychain',next,
      files.map(path=>({path,bytes:fs.existsSync(path)?fs.readFileSync(path):null,mode:0o600})));
    const stage=files[0]+'.stage';fs.writeFileSync(stage,next);
    record.installing(0,fs.statSync(stage,{bigint:true}));fs.renameSync(stage,files[0]);
    process.exit(23);
  `;
  const child = spawnSync(process.execPath, ['-e', script, root, ...files], { cwd: path.join(__dirname, '..') });
  assert.equal(child.status, 23, child.stderr.toString());
  const raw = fs.readFileSync(journal);
  assert.ok(raw.toString('utf8', 0, 18).startsWith('AGS-CREDENTIALS-1'));
  for (const secret of [old, target, Buffer.from('mock-keychain')]) {
    assert.equal(raw.includes(secret), false);
    assert.equal(raw.includes(secret.toString('base64')), false);
  }
  recover('mock-keychain');
  assert.deepEqual(files.map(file => capture(file).bytes), [old, null]);
  assert.equal(recovery.hasPendingAntigravitySwitch(), false);
  recovery.recoverPendingSwitch(() => assert.fail('no Keychain read without a record'), files, capture, restore);
});

test('both target files survive completed retirement; an interrupted rollback can retry', () => {
  begin('prior');
  files.forEach((_, i) => install(i));
  record.retiring();
  recover(null);
  assert.deepEqual(files.map(file => capture(file).bytes), [target, target]);
  begin(null);
  install(0);
  assert.throws(() => recover(null, () => { throw Error('temporary write failure'); }), /temporary write/);
  assert.ok(recovery.hasPendingAntigravitySwitch());
  recover(null);
  assert.deepEqual(files.map(file => capture(file).bytes), [old, old]);
});

test('external logout or replacement removes only the half written by AGS', () => {
  for (const live of [null, 'external', 'prior']) {
    begin('prior');
    install(0);
    write(files[1], Buffer.from('external-file'));
    recover(live);
    assert.deepEqual(files.map(file => capture(file).bytes), [null, Buffer.from('external-file')]);
    assert.ok(!recovery.hasPendingAntigravitySwitch());
  }
  begin('prior');
  install(0);
  // An official rewrite can contain the same login bytes as AGS's lost target.
  write(files[0] + '.official', target);
  fs.renameSync(files[0] + '.official', files[0]);
  recover('external');
  assert.deepEqual(capture(files[0]).bytes, target);
});

test('an unsafe path prevents any rollback and retains the encrypted journal and its key', () => {
  begin('prior');
  install(0);
  assert.throws(() => recovery.recoverPendingSwitch(() => 'external', files,
    file => ({ ...capture(file), unsafe: file === files[1] }), () => assert.fail('unsafe recovery wrote credentials')), /普通文件/);
  assert.deepEqual(capture(files[0]).bytes, target);
  assert.equal(recovery.hasPendingAntigravitySwitch(), true);
  const vault = require('../dist/credential-vault');
  const reset = vault.setCredentialKeyProvider({ read: () => null, create: () => assert.fail('recovery requires the original key') });
  try {
    const profile = path.join(root, '.agent-switcher', 'agy', 'test', 'jetski-standalone-oauth-token');
    assert.throws(() => vault.encodeCredentialFile(profile, target), /账号池密钥不存在/);
  } finally { reset(); recovery.finishSwitchRecovery(); }
});

test('plaintext or damaged journals cannot authorize writes or contact Keychain', () => {
  fs.writeFileSync(journal, '{}');
  assert.throws(() => recovery.recoverPendingSwitch(() => assert.fail(), files, capture, restore), /加密校验/);
  assert.equal(fs.readFileSync(journal, 'utf8'), '{}');
});
