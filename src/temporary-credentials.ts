import { hasUnsafeParent, replacePrivateFile } from './private-files';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { promisify } from 'util';
import { execFile, execFileSync, type ChildProcess } from 'child_process';
import { earlierWindowsBoot, windowsBoot } from './windows-processes';
import { createPrivateWindowsQuotaDirectory, trustedWindowsQuotaDirectory } from './antigravity-windows';
import { atomicWrite, readBuffer } from './utils';
import { processProbeError, stepDiagnostic } from './diagnostics';

const run = promisify(execFile);

type Purpose = 'login' | 'quota' | 'agy-quota' | 'preview' | 'update' | 'import';
interface Owner {
  version: 1; pid: number; nonce: string; launching: boolean;
  pendingCommit?: boolean;
  windowsBoot?: string;
  refreshInput?: string;
  inputDigest?: string;
  inputRevision?: string;
  quotaIdentity?: string;
  recoveryDigest?: string;
  storedDigest?: string;
  verification?: boolean;
  processes: Array<{ pid: number; group: boolean; jobDrained?: true }>;
}
const marker = '.ags-temporary-owner.json';
const owned = new Map<string, Owner>();
let boot: string | undefined, bootQuery: Promise<void> | undefined;
export async function initializeTemporaryBoot(): Promise<void> {
  if (process.platform !== 'win32') return;
  bootQuery ??= windowsBoot().then(value => { boot = value; });
  await bootQuery;
}
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const temporaryName = new RegExp(`^ags-(?:login|quota|agy-quota|preview|update|import)-${uuid}$`);
const importName = new RegExp(`^\\.import-${uuid}$`);

function roots() {
  const user = createHash('sha256').update(os.homedir()).digest('hex').slice(0, 16);
  const name = `agent-switcher-${user}`, legacy = path.join(os.tmpdir(), name);
  const local = process.platform === 'win32' && process.env.LOCALAPPDATA;
  const candidate = local && path.isAbsolute(local) ? path.join(local, 'AGS-Temp', user.slice(0, 8)) : legacy;
  const current = path.relative(candidate, legacy) ? candidate : legacy;
  return { temporary: current, legacy, store: path.join(os.homedir(), '.agent-switcher') };
}
function quotaRoots(prefix?: string): string[] {
  const { temporary, legacy } = roots();
  return prefix === 'ags-agy-quota-' || temporary === legacy ? [temporary] : [temporary, legacy];
}
function inaccessibleLegacyQuota(parent: string, prefix: string, error: unknown): boolean {
  const { temporary, legacy } = roots();
  return prefix !== 'ags-agy-quota-' && temporary !== legacy && parent === legacy &&
    ['EACCES', 'EPERM', 'ENOENT'].includes((error as NodeJS.ErrnoException).code || '');
}
function directoryIsOwned(directory: string): boolean {
  const stat = fs.lstatSync(directory);
  return stat.isDirectory() && !stat.isSymbolicLink() &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid());
}
function checkedDirectory(directory: string): boolean {
  const { temporary, legacy, store } = roots(), parent = path.dirname(directory), name = path.basename(directory);
  return (((parent === temporary || parent === legacy) && temporaryName.test(name)) ||
    (parent === store && importName.test(name))) &&
    directoryIsOwned(parent) && directoryIsOwned(directory) && (parent !== legacy || temporary === legacy ||
      !name.startsWith('ags-agy-quota-') || trustedWindowsQuotaDirectory(directory));
}
function writeOwner(directory: string, owner: Owner) {
  replacePrivateFile(path.join(directory, marker), JSON.stringify(owner));
}
function readOwner(directory: string): Owner | undefined {
  if (!checkedDirectory(directory)) return;
  const file = path.join(directory, marker), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return;
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pid = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
  if (value?.version !== 1 || !pid(value.pid) || typeof value.nonce !== 'string' ||
      typeof value.launching !== 'boolean' || !Array.isArray(value.processes) ||
      (value.pendingCommit !== undefined && typeof value.pendingCommit !== 'boolean') ||
      !value.processes.every((p: { pid?: number; group?: boolean; jobDrained?: unknown }) => p && pid(p.pid) &&
        typeof p.group === 'boolean' && (p.jobDrained === undefined || (p.jobDrained === true && !p.group)))) return;
  return value;
}
function alive(pid: number, group = false): boolean {
  try { process.kill(group ? -pid : pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
export function groupHasLiveWriters(pgid: number): boolean {
  if (!alive(pgid, true)) return false;
  if (process.platform === 'win32') return true;
  try {
    const out = execFileSync('/bin/ps', ['-xo', 'pgid=,stat='], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const states = out.split('\n').flatMap(line => {
      const match = line.trim().match(/^(\d+)\s+(\S+)/);
      return match && Number(match[1]) === pgid ? [match[2]] : [];
    });
    return states.some(state => !state.startsWith('Z'));
  } catch { return true; }
}
function writersRemain(owner: Owner, directory?: string): boolean {
  // On Windows a dead direct child does not prove its descendants have stopped.
  if (earlierWindowsBoot(owner.windowsBoot, boot)) return false;
  return owner.launching || owner.processes.some(p => !p.jobDrained &&
    !(directory && !p.group && windowsQuotaReceipt(directory, p.pid) !== undefined) &&
    (!p.group || groupHasLiveWriters(p.pid)));
}

function ownerStillRunning(owner: Owner): boolean {
  return !earlierWindowsBoot(owner.windowsBoot, boot) && alive(owner.pid);
}

/** Only the Windows quota runner can attest that its kernel job has no remaining writers. */
function windowsQuotaReceipt(directory: string, pid: number | undefined): number | undefined {
  if (!pid) return;
  try {
    const receipt = path.join(directory, '.ags-win-drained-' + pid), stat = fs.lstatSync(receipt);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 3) return;
    const text = fs.readFileSync(receipt, 'ascii');
    if (['0', '1', '124'].includes(text)) return Number(text);
  } catch { /* An unavailable receipt proves nothing about the job. */ }
}
export function confirmWindowsQuotaExit(directory: string, child: ChildProcess, code: number | null): boolean {
  if (code !== 0 && code !== 1 && code !== 124) return false;
  const owner = owned.get(directory);
  if (!owner) return true;
  try {
    const record = readOwner(directory);
    const processRecord = record?.processes.find(p => p.pid === child.pid && !p.group);
    if (!record || owner.nonce !== record.nonce || !processRecord) return false;
    if (windowsQuotaReceipt(directory, child.pid) !== code) return false;
    processRecord.jobDrained = true;
    writeOwner(directory, record);
    owned.set(directory, record);
    return true;
  } catch { return false; }
}

/** A retained directory can outlive its PID. Confirm the working directory before excluding another AGS process. */
export async function sharedCliSessions(local: Set<number>, matches: (command: string) => boolean): Promise<number[]> {
  const { stdout } = await run('/bin/ps', ['-xo', 'pid=,pgid=,comm='], { timeout: 3000 }).catch(error => {
    throw processProbeError(error, '无法检测共用登录的终端或 IDE 会话，请关闭相关进程后重试', '检测共用登录的终端或 IDE 会话超时，请稍后重试');
  });
  const candidates = stdout.split('\n').flatMap(line => {
    const row = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line.trim());
    if (!row || !matches(row[3])) return [];
    const pid = Number(row[1]), group = Number(row[2]);
    return local.has(group) || local.has(pid) ? [] : [{ pid, group }];
  });
  const shared = candidates.map(row => row.pid);
  if (!shared.length) return [];
  const groups = new Set(candidates.map(row => row.group));
  const directories = new Map<string, Set<number>>();
  try {
    const root = roots().temporary;
    if (!directoryIsOwned(root)) return shared;
    for (const name of fs.readdirSync(root).filter(name => temporaryName.test(name))) {
      const directory = path.join(root, name);
      try {
        const owner = readOwner(directory);
        const ids = owner?.processes.filter(p => p.group && groups.has(p.pid)).map(p => p.pid);
        if (ids?.length) directories.set(fs.realpathSync(directory), new Set(ids));
      } catch { /* A concurrent cleanup or unreadable marker proves no ownership. */ }
    }
    if (!directories.size) return shared;
    const recorded = new Set([...directories.values()].flatMap(ids => [...ids]));
    const probes = new Set(candidates.filter(row => recorded.has(row.group)).flatMap(row => [row.pid, row.group]));
    const { stdout: files } = await run('/usr/sbin/lsof', ['-nP', '-a', '-d', 'cwd', '-p', [...probes].join(','), '-F0pn'],
      { timeout: 2000, maxBuffer: 1024 * 1024 });
    const cwd = new Map<number, string>();
    let pid = 0;
    for (const field of files.split('\0')) {
      const value = field.replace(/^\n/, '');
      if (/^p\d+$/.test(value)) pid = Number(value.slice(1));
      if (pid && value.startsWith('n/')) cwd.set(pid, value.slice(1));
    }
    return candidates.filter(row => ![row.group, row.pid].some(pid =>
      directories.get(cwd.get(pid) || '')?.has(row.group))).map(row => row.pid);
  } catch { return shared; }
}

/** Register ownership before callers can write any credentials. */
export function createTemporaryCredentials(purpose: Purpose, options: { store?: boolean } = {}): string {
  if (options.store && purpose !== 'import') throw new Error('仅导入暂存目录可位于账号池');
  const { temporary, store } = roots();
  const parent = options.store ? store : temporary;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!directoryIsOwned(parent)) throw new Error('临时凭据目录不安全');
  fs.chmodSync(parent, 0o700);
  const directory = path.join(parent, `${options.store ? '.import' : `ags-${purpose}`}-${randomUUID()}`);
  if (process.platform === 'win32' && (purpose === 'agy-quota' || (purpose === 'quota' && typeof process.getuid !== 'function'))) {
    const managed = path.basename(path.dirname(parent)) === 'AGS-Temp' ? [path.dirname(parent), parent] : [parent];
    createPrivateWindowsQuotaDirectory(directory, managed);
  }
  else fs.mkdirSync(directory, { mode: 0o700 });
  const owner: Owner = { version: 1, pid: process.pid, nonce: randomUUID(), launching: false, processes: [], windowsBoot: boot };
  try { writeOwner(directory, owner); }
  catch (error) { fs.rmdirSync(directory); throw error; }
  owned.set(directory, owner);
  return directory;
}

export function stopTemporaryProcess(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { /* Fall back if not a group leader. */ }
  }
  try { child.kill(signal); } catch {}
}

export async function drainTemporaryProcessGroup(child: ChildProcess, graceMs = 200): Promise<void> {
  const pgid = child.pid;
  if (process.platform === 'win32' || !pgid || !groupHasLiveWriters(pgid)) return;
  try { process.kill(-pgid, 'SIGTERM'); } catch {}
  const termDeadline = Date.now() + Math.min(Math.max(graceMs, 50), 400);
  while (Date.now() < termDeadline && groupHasLiveWriters(pgid)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!groupHasLiveWriters(pgid)) return;
  try { process.kill(-pgid, 'SIGKILL'); } catch {}
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline && groupHasLiveWriters(pgid)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Callers launch POSIX children with detached:true so descendants share a tracked group. */
export function hasTemporaryOwner(directory: string): boolean {
  return owned.has(directory);
}

export function withTemporaryProcess<T extends ChildProcess>(directory: string, launch: () => T): T {
  const owner = owned.get(directory);
  if (!owner) return launch(); // Also used with externally supplied homes by protocol tests.
  if (readOwner(directory)?.nonce !== owner.nonce) throw new Error('临时凭据目录状态已变化');
  owner.launching = true;
  try { writeOwner(directory, owner); }
  catch (error) { owner.launching = false; throw error; }
  let child: T;
  try { child = launch(); }
  catch (error) { owner.launching = false; writeOwner(directory, owner); throw error; }
  if (child.pid) owner.processes.push({ pid: child.pid, group: process.platform !== 'win32' });
  // A crash before this write leaves launching:true; recovery must preserve the directory.
  owner.launching = false;
  try { writeOwner(directory, owner); }
  catch (error) { stopTemporaryProcess(child); throw error; }
  return child;
}

function matchingPending(parent: string, prefix: string, input: string, digest?: string) {
  const matches: Array<{ directory: string; record: Owner }> = [];
  const names = quotaDirectoryNames(parent, prefix);
  for (const name of names) {
    if (!name.startsWith(prefix) || !temporaryName.test(name)) continue;
    const directory = path.join(parent, name);
    let record: Owner | undefined;
    try { record = readOwner(directory); }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT' || inaccessibleLegacyQuota(parent, prefix, error)) continue;
      throw error;
    }
    if (record?.pendingCommit && (record.refreshInput === input || (digest && (record.recoveryDigest === digest || record.storedDigest === digest)))) {
      matches.push({ directory, record });
    }
  }
  return matches;
}
function quotaDirectoryNames(parent: string, prefix: string, cleanup = false): string[] {
  try {
    if (!directoryIsOwned(parent)) {
      if (cleanup) return [];
      throw new Error('临时凭据目录不安全');
    }
    return fs.readdirSync(parent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || inaccessibleLegacyQuota(parent, prefix, error)) return [];
    throw error;
  }
}
const bytesDigest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const refreshDigest = (prefix: string, identity: string, token: string) =>
  createHash('sha256').update(JSON.stringify([prefix, identity, token])).digest('hex');

const agySeal = '.agy-quota-output';
export function antigravitySealKind(file: string): string | undefined {
  if (process.platform !== 'win32' || path.basename(file) !== agySeal) return;
  const directory = path.dirname(file), name = path.basename(directory);
  const { temporary: quota } = roots();
  if (path.dirname(directory) !== quota || !name.startsWith('ags-agy-quota-') || !temporaryName.test(name)) return;
  if (hasUnsafeParent(file, quota)) throw new Error('额度恢复目录不安全');
  return name + '/' + agySeal;
}

export function antigravitySealFiles(): string[] {
  if (process.platform !== 'win32') return [];
  const { temporary: quota } = roots();
  return quotaDirectoryNames(quota, 'ags-agy-quota-', true).flatMap(name => {
    const file = path.join(quota, name, agySeal);
    return name.startsWith('ags-agy-quota-') && temporaryName.test(name) && checkedDirectoryIfPresent(path.dirname(file)) &&
      fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? [file] : [];
  });
}

function checkedDirectoryIfPresent(directory: string): boolean {
  try { return checkedDirectory(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function antigravityQuotaTokenPath(directory: string): string {
  return path.join(directory, ...(process.platform === 'win32' ? ['cli-home'] : []), '.gemini/antigravity-cli/antigravity-oauth-token');
}

function readAntigravityOutput(directory: string, record: Owner): Buffer | undefined {
  const file = antigravityQuotaTokenPath(directory);
  if (process.platform === 'win32') {
    if (!trustedWindowsQuotaDirectory(directory)) throw new PendingQuotaConflict();
    const sealed = readBuffer(path.join(directory, agySeal));
    if (sealed) return sealed;
    // A persisted receipt also covers a parent crash between Job exit and sealing.
    if (record.processes.some(p => windowsQuotaReceipt(directory, p.pid) === undefined)) {
      throw new PendingQuotaConflict(true, 'recovery-owner-unknown');
    }
  }
  const checkOwner = process.platform !== 'win32';
  if (hasUnsafeParent(file, roots().temporary, checkOwner)) throw new PendingQuotaConflict();
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
        (checkOwner && (stat.uid !== process.getuid!() || (stat.mode & 0o022)))) throw new PendingQuotaConflict();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino) throw new PendingQuotaConflict();
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export class PendingQuotaConflict extends Error {
  constructor(readonly needsAuthorization = true, readonly diagnostic: 'recovery-writer' | 'recovery-conflict' |
      'recovery-missing' | 'recovery-owner-unknown' = needsAuthorization ? 'recovery-conflict' : 'recovery-writer') {
    super(!needsAuthorization ? '上次额度查询仍在处理凭据，请稍后刷新。' : diagnostic === 'recovery-missing'
      ? '上次续期的结果文件缺失，已停止使用旧凭据。请更新此账号的登录凭据。'
      : '无法确认上次续期的结果，已保留现有记录。请更新此账号的登录凭据。');
  }
}

export class ConsumedCodexRotation extends PendingQuotaConflict {
  constructor(directory: string) {
    super();
    this.message = `旧续期凭据已轮换，无法确认新凭据属于登记账号，已停止使用旧凭据。请重新授权；恢复副本保留在 ${directory}`;
  }
}

/** Read back only a private, regular file inside a stopped Codex query's checked directory. */
function codexRecoveryFile(file: string): Buffer | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (process.platform !== 'win32' &&
      (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) throw new PendingQuotaConflict();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (actual.dev !== stat.dev || actual.ino !== stat.ino) throw new PendingQuotaConflict();
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

export function pendingCodexQuota(identity: string, token: string, original: Buffer, revision?: string) {
  const prefix = 'ags-quota-', digest = bytesDigest(original);
  return quotaRoots(prefix).flatMap(parent => matchingPending(parent, prefix, refreshDigest(prefix, identity, token), digest)).map(({ directory, record }) => {
    const check = () => {
      if (JSON.stringify(readOwner(directory)) !== JSON.stringify(record)) throw new PendingQuotaConflict();
      if (writersRemain(record, directory) || (ownerStillRunning(record) &&
          !(record.recoveryDigest && owned.get(directory)?.nonce === record.nonce))) throw new PendingQuotaConflict(false);
    };
    check();
    if (record.verification) {
      const error = new PendingQuotaConflict();
      error.message += ` 恢复副本保留在 ${directory}`;
      throw error;
    }
    if (!codexRecoveryFile(path.join(directory, marker))) throw new PendingQuotaConflict();
    const output = codexRecoveryFile(path.join(directory, 'auth.json'));
    if (record.recoveryDigest && (!output || record.recoveryDigest !== bytesDigest(output))) throw new PendingQuotaConflict();
    if (output && !original.equals(output) && (process.platform === 'win32' ? !trustedWindowsQuotaDirectory(directory, true) :
        [path.dirname(directory), directory].some(dir => fs.lstatSync(dir).mode & 0o077))) throw new PendingQuotaConflict();
    return { directory, output, alreadyStored: record.recoveryDigest === digest,
      exactInput: record.inputDigest && (record.inputDigest === bytesDigest(original) || (!!revision && record.inputRevision === revision)),
      matchesInput: (bytes: Buffer, version?: string) => (!!version && record.inputRevision === version) || record.inputDigest === bytesDigest(bytes),
      beforeStore(bytes: Buffer) {
        check();
        record.inputDigest ??= bytesDigest(original);
        record.inputRevision ??= revision;
        record.recoveryDigest = bytesDigest(bytes);
        writeOwner(directory, record);
      },
      finish() {
        check();
        owned.set(directory, record);
        if (!releaseTemporaryCredentials(directory)) throw new PendingQuotaConflict();
      },
    };
  });
}

/** Only the account refresh lock holder may reconcile a stopped query. */
export function pendingAntigravityQuota(identity: string, refreshToken: string, original: Buffer, preview = false) {
  const prefix = 'ags-agy-quota-', digest = bytesDigest(original);
  const input = refreshDigest(prefix, identity, refreshToken);
  const matches = matchingPending(roots().temporary, prefix, input, digest);
  if (!matches.length) return;
  if (matches.length !== 1) throw new PendingQuotaConflict();
  const { directory, record } = matches[0];
  if (writersRemain(record, directory) || (ownerStillRunning(record) && owned.get(directory)?.nonce !== record.nonce)) {
    throw new PendingQuotaConflict(true, 'recovery-owner-unknown');
  }
  const check = () => {
    if (JSON.stringify(readOwner(directory)) !== JSON.stringify(record) || writersRemain(record, directory)) throw new PendingQuotaConflict();
  };
  const finish = () => {
    check();
    owned.set(directory, record);
    if (!releaseTemporaryCredentials(directory)) throw new PendingQuotaConflict();
  };
  const output = readAntigravityOutput(directory, record);
  const rawDigest = output && bytesDigest(output);
  if (record.recoveryDigest && record.recoveryDigest !== rawDigest) throw new PendingQuotaConflict(true, output ? 'recovery-conflict' : 'recovery-missing');
  if (!record.recoveryDigest && (!output || rawDigest === (record.inputDigest ?? digest))) {
    if (!preview) finish();
    return;
  }
  const alreadyStored = Boolean(record.recoveryDigest && (record.recoveryDigest === digest || record.storedDigest === digest));
  if (!output || (!alreadyStored && record.inputDigest !== digest)) throw new PendingQuotaConflict();
  return {
    output, alreadyStored,
    matchesInput: (bytes: Buffer, token?: string) => record.inputDigest === bytesDigest(bytes) ||
      (!!token && record.refreshInput === refreshDigest(prefix, identity, token)),
    beforeStore(bytes: Buffer) {
      check();
      sealAntigravityOutput(directory, record, output, bytes);
    },
    finish,
  };
}

function sealAntigravityOutput(directory: string, record: Owner, output: Buffer, stored: Buffer): void {
  const seal = path.join(directory, agySeal);
  if (process.platform === 'win32' && !fs.existsSync(seal)) {
    atomicWrite(seal, output);
    const raw = antigravityQuotaTokenPath(directory);
    if (hasUnsafeParent(raw, path.dirname(directory))) throw new PendingQuotaConflict();
    fs.rmSync(raw, { force: true });
  }
  record.recoveryDigest = bytesDigest(output);
  record.storedDigest = output.equals(stored) ? undefined : bytesDigest(stored);
  writeOwner(directory, record);
  owned.set(directory, record);
}

/** A trusted replacement or final removal holds the identity and store locks.
 * Earlier releases only recorded a hash of the old grant in the temporary home. */
export function discardSupersededQuota(agent: string, identity: string, oldTokens: (string | undefined)[], replacing: boolean, currentToken?: string) {
  const prefix = agent === 'agy' ? 'ags-agy-quota-' : 'ags-quota-';
  const identityHash = bytesDigest(Buffer.from(identity));
  const inputs = new Set(oldTokens.filter((token): token is string => !!token && token !== currentToken)
    .map(token => refreshDigest(prefix, identity, token)));
  const superseded = (input: string | undefined, boundIdentity: boolean) =>
    !!input && (inputs.has(input) || !replacing && boundIdentity);
  const parents = quotaRoots(prefix);
  for (const temporary of parents) {
    for (const name of quotaDirectoryNames(temporary, prefix, true)) {
      if (!name.startsWith(prefix) || !temporaryName.test(name)) continue;
      const directory = path.join(temporary, name);
      try {
        const owner = readOwner(directory);
        if (!owner?.pendingCommit || (owner.quotaIdentity && owner.quotaIdentity !== identityHash) ||
            !superseded(owner.refreshInput, owner.quotaIdentity === identityHash) || writersRemain(owner, directory) ||
            (ownerStillRunning(owner) && owned.get(directory)?.nonce !== owner.nonce)) continue;
        owned.set(directory, owner);
        releaseTemporaryCredentials(directory);
      } catch { /* Unknown ownership or storage failure preserves the only recovery copy. */ }
    }
  }
}

/** A query can rotate a token before the account pool accepts it. Preserve its only disk copy. */
export function markTemporaryCredentialsPending(directory: string, identity?: string, refreshToken?: string, original?: Buffer, verification = false): void {
  const owner = owned.get(directory);
  if (!owner || readOwner(directory)?.nonce !== owner.nonce) throw new Error('临时凭据目录状态已变化');
  if (identity && refreshToken) {
    const prefix = path.basename(directory).startsWith('ags-agy-quota-') ? 'ags-agy-quota-' : 'ags-quota-';
    const input = refreshDigest(prefix, identity, refreshToken);
    const conflict = quotaRoots(prefix).flatMap(parent => matchingPending(parent, prefix, input)).find(entry => entry.directory !== directory);
    if (conflict) {
      const error = new PendingQuotaConflict(!(writersRemain(conflict.record) || ownerStillRunning(conflict.record)));
      if (verification || conflict.record.verification) error.message += ` 恢复副本保留在 ${conflict.directory}`;
      throw error;
    }
    if (verification) owner.verification = true;
    if (original && prefix === 'ags-agy-quota-') owner.quotaIdentity = bytesDigest(Buffer.from(identity));
    owner.refreshInput = input;
    if (original) owner.inputDigest = bytesDigest(original);
  }
  owner.pendingCommit = true;
  writeOwner(directory, owner);
}

/** Do not inspect or seal any output while a descendant can still write it. */
export function readDrainedAntigravityQuota(directory: string): Buffer | undefined {
  const record = readOwner(directory);
  if (!record?.pendingCommit || owned.get(directory)?.nonce !== record.nonce) throw new PendingQuotaConflict();
  if (writersRemain(record, directory)) throw new PendingQuotaConflict(false);
  return readAntigravityOutput(directory, record);
}

export function recordAntigravityQuotaOutput(directory: string, output: Buffer, stored = output): void {
  const record = readOwner(directory);
  if (!record?.pendingCommit || owned.get(directory)?.nonce !== record.nonce) throw new PendingQuotaConflict();
  if (writersRemain(record, directory)) throw new PendingQuotaConflict(false);
  sealAntigravityOutput(directory, record, output, stored);
}

/** A locally plausible token pair must never override an explicit identity rejection from the service. */
export function quarantineCodexQuota(directory: string): void {
  const owner = owned.get(directory);
  if (!owner || readOwner(directory)?.nonce !== owner.nonce) throw new PendingQuotaConflict();
  owner.verification = true;
  writeOwner(directory, owner);
}

/** Record the accepted bytes before the first write. Recovery separately confirms all writers have exited. */
export function recordCodexQuotaOutput(directory: string, revision: string | undefined, output: Buffer): void {
  const owner = owned.get(directory);
  if (!owner?.refreshInput || !path.basename(directory).startsWith('ags-quota-')) return;
  if (readOwner(directory)?.nonce !== owner.nonce) throw new PendingQuotaConflict();
  // Only ordinary refresh submits accepted output here; external replacement candidates have their own commit path.
  delete owner.verification;
  owner.recoveryDigest = bytesDigest(output);
  owner.inputRevision = revision;
  writeOwner(directory, owner);
}

/** Release only after a verified write-back, or after proving no credentials changed. */
export function releaseTemporaryCredentials(directory: string): boolean {
  try {
    const owner = owned.get(directory);
    if (!owner || readOwner(directory)?.nonce !== owner.nonce) return false;
    if (owner.pendingCommit && writersRemain(owner, directory)) return false;
    const released = { ...owner, pendingCommit: false };
    writeOwner(directory, released);
    owned.set(directory, released);
    if (!removeTemporaryCredentials(directory)) return false;
    return true;
  } catch { return false; }
}

/** A still-running descendant keeps its directory; the next startup can reclaim it. */
export function removeTemporaryCredentials(directory: string): boolean {
  const expected = owned.get(directory);
  if (!expected) return false;
  try {
    try { fs.lstatSync(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      owned.delete(directory); return true;
    }
    const owner = readOwner(directory);
    if (!owner || owner.nonce !== expected.nonce || owner.pendingCommit || writersRemain(owner, directory)) return false;
    fs.rmSync(directory, { recursive: true });
    owned.delete(directory);
    return true;
  } catch {
    // Callers may already hold rotated refresh tokens. Cleanup must never discard them.
    return false;
  }
}

/** Unknown legacy directories and live/reused PIDs are deliberately never reclaimed. */
export function reapTemporaryCredentials(): { removed: string[]; retained: string[] } {
  const result = { removed: [] as string[], retained: [] as string[] };
  const { temporary, store } = roots();
  for (const parent of [...quotaRoots(), store]) {
    const entries = quotaDirectoryNames(parent, 'ags-quota-', true);
    const names = entries.filter(name => parent === store ? importName.test(name) :
      temporaryName.test(name) && (parent === temporary || !name.startsWith('ags-agy-quota-')));
    for (const name of names) {
      const directory = path.join(parent, name);
      try {
        const owner = readOwner(directory);
        if (!owner || owner.pendingCommit || ownerStillRunning(owner) || writersRemain(owner, directory)) {
          result.retained.push(directory); continue;
        }
        fs.rmSync(directory, { recursive: true });
        result.removed.push(directory);
      } catch { result.retained.push(directory); }
    }
  }
  return result;
}
