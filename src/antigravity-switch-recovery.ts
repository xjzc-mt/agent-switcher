import fs from 'fs';
import path from 'path';
import os from 'os';
import { ANTIGRAVITY_SWITCH_FILE } from './credential-vault';
import { atomicWrite, readBuffer } from './utils';

export interface RecoveryFile {
  path: string;
  bytes: Buffer | null;
  mode?: number;
  unsafe?: boolean;
  dev?: bigint;
  ino?: bigint;
  mtimeNs?: bigint;
  markerMtimeMs?: number;
}

interface SavedFile {
  data: string | null;
  installed?: string;
}
interface SwitchRecord {
  version: 1 | 2;
  retiring?: true;
  keychain: string | null;
  target: string;
  before: SavedFile[];
}

function recordPath(): string { return path.join(os.homedir(), '.agent-switcher', ANTIGRAVITY_SWITCH_FILE); }
export function hasPendingAntigravitySwitch(): boolean { return fs.existsSync(recordPath()); }

/** Call under the account-pool write lock, before changing either official file. */
export function beginSwitchRecovery(keychain: string | null, target: Buffer, files: readonly RecoveryFile[]) {
  if (hasPendingAntigravitySwitch()) throw new Error('仍有上次切换的恢复记录，请先核对并恢复');
  if (files.length !== 2 || files.some(file => file.unsafe)) throw new Error('无法保护原有的 Antigravity 文件登录');
  const before: SavedFile[] = files.map(({ bytes }) => ({ data: bytes?.toString('base64') ?? null }));
  const record: SwitchRecord = { version: 2, keychain, target: target.toString('base64'), before };
  const save = () => atomicWrite(recordPath(), JSON.stringify(record));
  save();
  return {
    installing(index: number, stat: fs.BigIntStats) {
      before[index].installed = fileId(stat);
      save();
    },
    retiring() { record.retiring = true; save(); },
  };
}

function fileId(file: Pick<RecoveryFile, 'dev' | 'ino' | 'mtimeNs'>): string | undefined {
  if (file.dev !== undefined && file.ino !== undefined && file.mtimeNs !== undefined) return [file.dev, file.ino, file.mtimeNs].join('/');
}

export function finishSwitchRecovery(): void { fs.rmSync(recordPath(), { force: true }); }

/** The caller supplies the two official paths, in desktop/CLI order, never paths from the record. */
export function recoverPendingSwitch(
  readKeychain: () => string | null,
  paths: readonly [string, string],
  capture: (file: string) => RecoveryFile,
  restore: (before: RecoveryFile, current: RecoveryFile) => void,
  activeFileLogin: (file: string) => boolean,
): void {
  if (!hasPendingAntigravitySwitch()) return;
  const bytes = readBuffer(recordPath());
  if (!bytes) throw new Error('切换恢复记录已变化，请重试');
  const record: SwitchRecord = JSON.parse(bytes.toString());
  if (!record || (record.version !== 1 && record.version !== 2) || (record.keychain !== null && typeof record.keychain !== 'string') ||
      typeof record.target !== 'string' || !Array.isArray(record.before) || record.before.length !== paths.length ||
      record.before.some(file => !file || (file.data !== null && typeof file.data !== 'string'))) {
    throw new Error('切换恢复记录格式无法识别，已保留现场');
  }

  const keychain = readKeychain();
  const target = Buffer.from(record.target, 'base64');
  const current = paths.map(capture);
  if (current.some(file => file.unsafe)) throw new Error('登录回退路径必须是普通文件，已保留切换恢复记录');
  const isTarget = (file: RecoveryFile) => file.mode === 0o600 && !!file.bytes?.equals(target);
  const before = record.before.map(({ data }, i) => ({
    path: paths[i], bytes: data === null ? null : Buffer.from(data, 'base64'),
  }));
  const matchesBefore = (file: RecoveryFile, i: number) => before[i].bytes === null
    ? file.bytes === null : !!file.bytes?.equals(before[i].bytes!);
  const completed = keychain === null && current.every(isTarget) && (record.keychain === null || record.version === 1 || record.retiring);
  const external = keychain !== record.keychain || current.some((file, i) => !isTarget(file) && !matchesBefore(file, i));
  if (!completed) {
    for (let i = current.length - 1; i >= 0; i--) {
      const file = current[i];
      if (matchesBefore(file, i) || !isTarget(file)) continue;
      const installed = record.before[i].installed;
      if (record.version === 2 && (!installed || installed !== fileId(file))) continue;
      if (external && record.version === 1) {
        if (keychain === null) throw new Error('上次切换的文件归属无法确认，请在官方客户端确认登录，已保留恢复记录');
        continue;
      }
      if (readKeychain() !== keychain) throw new Error('恢复期间官方登录已变化，请重新核对');
      const drop = external && (keychain === null || activeFileLogin(file.path));
      restore(drop ? { path: file.path, bytes: null } : before[i], file);
    }
  }
  finishSwitchRecovery();
}
