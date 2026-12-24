import { compareImportedCredentials, importPool, isAutoBackup, normalizeSameGrantBytes, planImport, type ImportPlan, type PlanItemInput } from './import-pool';
import fs from 'fs';
import path from 'path';
import { randomBytes, scrypt, createCipheriv, createDecipheriv } from 'crypto';
import { buffer } from 'stream/consumers';
import { promisify, isDeepStrictEqual } from 'util';
import { ZipFile } from 'yazl';
import unzipper from 'unzipper';
import { isSameIdentity, resolveAgent, renameAccountLocked, credentialUpdateTarget, availableCredentialUpdateTarget, replaceAccountCredentialsLocked, updateAccountCredentials, CredentialUpdateTarget, withProfileCredentialLocks, preparedProfileCredentials } from './accounts';
import type { BaseAgent, Identity } from './agents/base';
import { STORE_DIR, type ProfileMeta, listProfiles, normalizeSubscription, profileDir, profileExists, profileNameKey, readProfileMeta, writeProfileMeta, validateName, validatePoolName } from './store';
import { atomicWrite, differentEmail, ensureDir, extractRefreshToken, jwtInfo, parseJsonBytes, readJsonFile } from './utils';
import { createTemporaryCredentials, pendingAntigravityQuota, removeTemporaryCredentials } from './temporary-credentials';
import { parseCredentialDocument, type CredentialEntry } from './credential-document';
import { parseCredentialJson } from './credential-json';
import { createImportCredentialWriter } from './credential-vault';
import { bindNativeTokenIdentity, type NativeToken, parseNativeToken, tokenEmail } from './antigravity-native';
const derive = promisify(scrypt);
const MAGIC_V1 = Buffer.from('AGS1');
const MAGIC_V2 = Buffer.from('AGS2');
const KDF_PROFILE = Buffer.from([1, 16, 8, 1]);
const MAX_BACKUP = 32 * 1024 * 1024;
const MAX_FILE = 1024 * 1024;
const MAX_ENTRIES = 10000;
const { savedAtTime }: { savedAtTime(value: unknown): number } = require('../renderer/account-policy.js');
function firstSavedAt(...dates: (string | undefined)[]): string {
  return dates.find(value => Number.isFinite(savedAtTime(value))) ?? new Date().toISOString();
}
export type BackupItem = { agent: string; profile: string };
export interface ImportResult {
  imported: string[];
  updated?: string[];
  skipped: Array<{ key: string; existing: string }>;
  warnings?: string[];
}

function unsealAgs(aad: Buffer, iv: Buffer, tag: Buffer, body: Buffer, key: Buffer): Buffer {
  const cipher = createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad); cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(body), cipher.final()]);
}

export async function encryptBackup(zip: Buffer, password: string): Promise<Buffer> {
  if (typeof password !== 'string' || password.length < 6 || !password.trim()) throw new Error('备份密码至少需要 6 个字符');
  const salt = randomBytes(16), iv = randomBytes(12), header = Buffer.concat([MAGIC_V2, KDF_PROFILE]);
  const key = await new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFC'), salt, 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (err, derived) => err ? reject(err) : resolve(derived)));
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    const data = Buffer.concat([cipher.update(zip), cipher.final()]);
    return Buffer.concat([header, salt, iv, cipher.getAuthTag(), data]);
  } finally { key.fill(0); }
}
export async function decryptBackup(data: Buffer, password?: string): Promise<Buffer> {
  const magic = data.subarray(0, 4);
  if (magic.equals(MAGIC_V2)) {
    if (data.length < 52) throw new Error('加密备份文件已损坏');
    const version = data[4], logN = data[5], r = data[6], p = data[7];
    if (version !== 1 || logN < 14 || logN > 17 || r !== 8 || (p !== 1 && p !== 2)) {
      throw new Error('备份文件加密版本或参数不受支持');
    }
    if (!password) throw new Error('请输入备份密码');
    const N = 1 << logN, maxmem = 256 * 1024 * 1024;
    const key = await new Promise<Buffer>((resolve, reject) =>
      scrypt(password.normalize('NFC'), data.subarray(8, 24), 32, { N, r, p, maxmem }, (err, derived) => err ? reject(err) : resolve(derived)));
    try { return unsealAgs(data.subarray(0, 8), data.subarray(24, 36), data.subarray(36, 52), data.subarray(52), key); }
    catch { throw new Error('密码不正确或备份文件已损坏'); }
    finally { key.fill(0); }
  }
  if (!magic.equals(MAGIC_V1)) return data; // Legacy plain ZIP import.
  if (data.length < 48) throw new Error('加密备份文件已损坏');
  if (!password) throw new Error('请输入备份密码');
  const candidates = [...new Set([password, password.normalize('NFC')])];
  for (const secret of candidates) {
    const key = await derive(secret, data.subarray(4, 20), 32) as Buffer;
    try { return unsealAgs(MAGIC_V1, data.subarray(20, 32), data.subarray(32, 48), data.subarray(48), key); }
    catch {} finally { key.fill(0); }
  }
  throw new Error('密码不正确或备份文件已损坏');
}
async function collectExportEntries(items: BackupItem[]): Promise<{ files: Array<{ name: string; data: Buffer }>; refreshTokens: string[] }> {
  if (!Array.isArray(items) || !items.length) throw new Error('没有可导出的账号');
  const profiles = items.map(({ agent, profile }) => ({ agent: resolveAgent(agent), profile }));
  return withProfileCredentialLocks(profiles, async () => {
    let size = 0;
    const selected = new Set<string>();
    const seenTokens = new Set<string>();
    const refreshTokens: string[] = [];
    // The official client may have changed accounts since AGS last switched.
    // All selected profiles compare with the same live observation.
    const liveCredentials = new Map<BaseAgent, { bytes: Buffer | null } | { error: unknown }>();
    const readCurrent = (agent: BaseAgent) => {
      let observed = liveCredentials.get(agent);
      if (!observed) {
        try {
          observed = { bytes: agent.readSwitchableCredentials().files[agent.authFiles[0]] };
        } catch (error) { observed = { error }; }
        liveCredentials.set(agent, observed);
      }
      if ('error' in observed) throw observed.error;
      return observed.bytes;
    };
    // Collect first, so a validation failure never leaves a live archive stream behind.
    const files: Array<{ name: string; data: Buffer }> = [];
    const collect = (name: string, data: Buffer) => {
      if (data.length > MAX_FILE) throw new Error('备份中的文件过大');
      if (files.length >= MAX_ENTRIES) throw new Error('备份文件包含过多条目');
      size += data.length;
      if (size > MAX_BACKUP) throw new Error('备份数据过大');
      files.push({ name, data });
    };
    const archiveLimitErrors = new Set(['备份文件包含过多条目', '备份数据过大', '重复选择了同一个导出账号']);
    const withExportAccountPrefix = (agent: BaseAgent, profile: string, error: unknown): unknown => {
      if (!(error instanceof Error) || archiveLimitErrors.has(error.message)) return error;
      const fullPrefix = `${agent.label}「${profile}」`;
      if (error.message.startsWith(fullPrefix)) return error;
      const namePrefix = `「${profile}」`;
      const detail = error.message.startsWith(namePrefix) ? error.message.slice(namePrefix.length) : error.message;
      error.message = `${fullPrefix}${detail}`;
      return error;
    };
    for (const { agent, profile } of profiles) {
      try {
        const dir = profileDir(agent.id, profile);
        const stat = fs.statSync(dir, { bigint: true });
        const selectionKey = stat.ino ? `${stat.dev}:${stat.ino}` : fs.realpathSync(dir);
        if (selected.has(selectionKey)) throw new Error('重复选择了同一个导出账号');
        selected.add(selectionKey);
        const credentials = preparedProfileCredentials(agent, profile, readCurrent);
        for (const [name, data] of Object.entries(credentials)) {
          if (data) {
            collect(`${agent.id}/${profile}/${name}`, data);
            if (name === agent.authFiles[0]) {
              parseCredentialJson(data.toString());
              const rt = extractRefreshToken(data)?.trim();
              if (rt && !seenTokens.has(rt)) { seenTokens.add(rt); refreshTokens.push(rt); }
            }
          }
        }
        const meta = readProfileMeta(agent.id, profile);
        const email = meta.email || agent.identity(dir, credentials)?.email;
        const subscription = normalizeSubscription(meta.subscription);
        const metaBytes = Buffer.from(JSON.stringify({ label: meta.label, email, savedAt: meta.savedAt, ...(subscription ? { subscription } : {}) }));
        collect(`${agent.id}/${profile}/_meta.json`, metaBytes);
      } catch (error) {
        throw withExportAccountPrefix(agent, profile, error);
      }
    }
    return { files, refreshTokens };
  });
}

export async function exportPlainBackup(items: BackupItem[]): Promise<Buffer> {
  const { files } = await collectExportEntries(items);
  const archive = new ZipFile();
  for (const file of files) archive.addBuffer(file.data, file.name, { compressionLevel: 9 });
  archive.end();
  const plainZip = await buffer(archive.outputStream);
  if (plainZip.length > MAX_BACKUP) throw new Error('备份文件过大');
  return plainZip;
}

export async function exportRefreshTokens(items: BackupItem[]): Promise<{ text: string; count: number }> {
  const { refreshTokens } = await collectExportEntries(items);
  if (!refreshTokens.length) throw new Error('所选账号均不含 Refresh Token');
  return { text: refreshTokens.join('\n') + '\n', count: refreshTokens.length };
}

export async function exportBackup(items: BackupItem[], password: string): Promise<Buffer> {
  const encrypted = await encryptBackup(await exportPlainBackup(items), password);
  if (encrypted.length > MAX_BACKUP) throw new Error('备份文件过大');
  return encrypted;
}

export interface ParsedBackup {
  groups: Map<string, Map<string, Buffer>>;
  items: Array<BackupItem & { key: string; email?: string }>;
  identities: Map<string, Identity>;
  archive?: true;
  skippedProfiles?: number;
}
export const isEncryptedBackup = (data: Buffer) => data.subarray(0, 4).equals(MAGIC_V1) || data.subarray(0, 4).equals(MAGIC_V2);

/** Native client credentials only; browser cookies are not interchangeable with CLI OAuth. */
export async function parseCredentials(data: Buffer, agentId?: string, name?: string): Promise<ParsedBackup> {
  if (data.length > MAX_FILE) throw new Error('凭据文件过大');
  const doc = parseCredentialDocument(data, agentId);
  if (doc.collection || doc.entries.length !== 1) throw new Error('请选择单个账号的客户端凭据 JSON');
  const parsed = emptyCredentialBackup();
  appendCredentialEntry(parsed, doc.entries[0], { name, original: data });
  return parsed;
}

export function emptyCredentialBackup(): ParsedBackup {
  return { groups: new Map(), items: [], identities: new Map() };
}

/** The document parser has already validated field names, aliases and per-account limits. */
export function appendCredentialEntry(parsed: ParsedBackup, entry: CredentialEntry, options: { name?: string; original?: Buffer; key?: string }) {
  const { name, original } = options;
  if (entry.error || !entry.data || !entry.agent) throw new Error(entry.error || '请提供完整的客户端凭据 JSON；单段 Session / Cookie 暂不支持');
  const normalized = JSON.parse(entry.data.toString());
  let direct: unknown;
  if (original) {
    try { direct = JSON.parse(original.toString()); } catch { /* Wrapped or nonstandard input uses the normalized bytes. */ }
  }
  const stored = original && isDeepStrictEqual(direct, normalized) ? original : entry.data;
  const agent = resolveAgent(entry.agent);
  const identity = agent.identityFromAuth(normalized);
  if (!identity) throw new Error(`${agent.label} 没有可用的认证凭据`);
  const profile = name?.trim() || entry.name || identity.email?.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 70) || `${agent.id}-import-${Date.now()}`;
  // This key stays in memory. New destinations are checked by installBackup; updates keep their existing name.
  validateName(profile, false);
  const key = `${agent.id}/${options.key ?? profile}`;
  const files = new Map([[agent.authFiles[0], stored], ['_meta.json', Buffer.from(JSON.stringify({email:identity.email,savedAt:new Date().toISOString()}))]]);
  const item = { key, agent: agent.id, profile, email: identity.email };
  parsed.groups.set(key, files);
  parsed.identities.set(key, identity);
  parsed.items.push(item);
  return item;
}

export async function parseBackup(data: Buffer, password?: string): Promise<ParsedBackup> {
  if (data.length > MAX_BACKUP) throw new Error('备份文件过大');
  const plainZip = await decryptBackup(data, password);
  const zip = await unzipper.Open.buffer(plainZip);
  if (zip.files.length > MAX_ENTRIES) throw new Error('备份文件包含过多条目');
  const groups = new Map<string, Map<string, Buffer>>();
  const skippedProfiles = new Set<string>();
  const retiredClaude = new Set<string>();
  const legacyConfig = ['config.toml', 'settings.json', 'settings.local.json'];
  let size = 0;
  for (const entry of zip.files) {
    if (entry.type === 'Directory') continue;
    const parts = entry.path.split('/');
    if (parts.length !== 3) throw new Error('备份中存在非法路径');
    const [id, name, file] = parts;
    // Archive keys are inspected in memory. Legacy names can be corrected in the preview.
    validateName(name, false);
    const mode = entry.externalFileAttributes >>> 16;
    if ((mode & 0o170000) === 0o120000) throw new Error('备份不能包含符号链接');
    // Skip archived OAuth accounts of the retired Claude login mode without opening their credential streams.
    if (id === 'claude' && (file === '.credentials.json' || retiredClaude.has(name))) {
      if (file !== '.credentials.json' && file !== '_meta.json' && !legacyConfig.includes(file)) throw new Error('备份包含不支持的文件');
      retiredClaude.add(name);
      skippedProfiles.add(name);
      groups.delete(`claude/${name}`);
      continue;
    }
    const agent = resolveAgent(id);
    // Old configuration snapshots are intentionally not restored into working environments.
    if (!agent.authFiles.includes(file) && file !== '_meta.json' && !legacyConfig.includes(file)) throw new Error('备份包含不支持的文件');
    if (entry.uncompressedSize > MAX_FILE) throw new Error('备份中的文件过大');
    const chunks: Buffer[] = [];
    let fileSize = 0;
    for await (const chunk of entry.stream()) {
      fileSize += chunk.length; size += chunk.length;
      if (fileSize > MAX_FILE || size > MAX_BACKUP) throw new Error('备份解压后过大');
      chunks.push(chunk);
    }
    if (legacyConfig.includes(file)) continue;
    const key = `${id}/${name}`;
    const files = groups.get(key) || new Map<string, Buffer>();
    if (files.has(file)) throw new Error('备份包含重复文件');
    files.set(file, Buffer.concat(chunks)); groups.set(key, files);
  }
  for (const name of retiredClaude) groups.delete(`claude/${name}`);
  for (const [key, files] of [...groups.entries()]) {
    if (key.startsWith('claude/') && !files.has('auth.json')) {
      groups.delete(key);
      skippedProfiles.add(key.slice('claude/'.length));
    }
  }
  if (!groups.size) throw new Error(skippedProfiles.size ? '备份中没有受支持的平台账号' : '备份中没有账号');
  const items: ParsedBackup['items'] = [];
  const identities = new Map<string, Identity>();
  const orderedGroups = [...groups.entries()].sort(([a], [b]) =>
    Number(isAutoBackup(a.split('/')[1])) - Number(isAutoBackup(b.split('/')[1])));
  for (const [key, files] of orderedGroups) {
    const [id, name] = key.split('/');
    const metadata = files.get('_meta.json');
    let savedEmail: string | undefined;
    if (metadata) {
      const old = JSON.parse(metadata.toString());
      const meta: Record<string, unknown> = {};
      for (const field of ['label', 'email', 'savedAt']) if (typeof old?.[field] === 'string') meta[field] = old[field].slice(0, 200);
      if (typeof meta.email === 'string') savedEmail = meta.email;
      const subscription = normalizeSubscription(old?.subscription);
      if (subscription) meta.subscription = subscription;
      files.set('_meta.json', Buffer.from(JSON.stringify(meta)));
    }
    const agent = resolveAgent(id);
    const authBytes = files.get(agent.authFiles[0]) || null;
    if (authBytes) parseCredentialJson(authBytes.toString());
    const identity = agent.identityFromBytes(authBytes);
    if (!identity) throw new Error(`${agent.label} 没有可用的认证凭据`);
    const email = identity.email || savedEmail;
    identities.set(key, { ...identity, email });
    items.push({ key, agent: id, profile: name, email });
  }
  return { groups, items, identities, skippedProfiles: skippedProfiles.size, archive: true };
}

/** Reject selected Antigravity copies that share one refresh grant but claim conflicting emails. */
function validateSelectedGrantEmails(entries: { key: string; agent: BaseAgent; files: Map<string, Buffer> }[]) {
  const emailByGrant = new Map<string, string>();
  for (const entry of entries) {
    if (entry.agent.id !== 'agy') continue;
    let native: NativeToken;
    try { native = parseNativeToken(entry.files.get(entry.agent.authFiles[0])!); } catch { continue; }
    const grant = native.token.refresh_token;
    const meta = entry.files.get('_meta.json');
    let metaEmail: string | undefined;
    if (meta) { try { const obj = JSON.parse(meta.toString()); if (typeof obj?.email === 'string') metaEmail = obj.email; } catch {} }
    let email = emailByGrant.get(grant);
    for (const claim of [tokenEmail(native), jwtInfo(native.id_token).email, metaEmail]) {
      if (typeof claim !== 'string' || !claim.trim()) continue;
      if (differentEmail(email, claim)) throw new Error('所选备份中的同一授权对应不同邮箱，请核对后分别导入');
      email = claim;
    }
    if (email) emailByGrant.set(grant, email);
  }
}

function promoteSavedBackup(agent: BaseAgent, old: string, name: string, source: string, donor: Buffer,
  incoming: ProfileMeta, writer: Awaited<ReturnType<typeof createImportCredentialWriter>>, undo: Array<() => void>, checkPendingQuota = false) {
  const id = agent.id, file = agent.authFiles[0], prior = profileDir(id, old), dest = profileDir(id, name);
  const meta = readProfileMeta(id, old), metadataFile = path.join(prior, '_meta.json');
  const metadata = fs.existsSync(metadataFile) ? fs.readFileSync(metadataFile) : undefined;
  const original = agent.credentials(prior)[file]!;
  const local = agent.identityFromBytes(original)!;
  const named = agent.identityFromBytes(donor)!;
  const priorAuth = path.join(source, '.prior-auth');
  const bind = id === 'agy' && !local.email && !!named.email;
  if (bind || (checkPendingQuota && id === 'agy')) {
    let native: NativeToken | undefined;
    try { native = parseNativeToken(original); } catch { if (bind) throw new Error('无法识别原自动备份的 Antigravity 凭据'); }
    if (native && pendingAntigravityQuota(local.id, native.token.refresh_token, original, true)) {
      throw new Error(`「${old}」有待写回的凭据，请先在该账号刷新后重新导入`);
    }
  }
  if (bind) {
    const bound = bindNativeTokenIdentity(original, parseNativeToken(donor));
    atomicWrite(path.join(source, file), bound, writer);
    fs.copyFileSync(path.join(prior, file), priorAuth, fs.constants.COPYFILE_EXCL);
  }
  renameAccountLocked(agent, old, name);
  undo.push(() => {
    if (bind) fs.renameSync(priorAuth, path.join(dest, file));
    renameAccountLocked(agent, name, old);
    if (metadata) atomicWrite(metadataFile, metadata);
    else fs.rmSync(metadataFile, { force: true });
  });
  if (bind) fs.renameSync(path.join(source, file), path.join(dest, file));
  writeProfileMeta(id, name, { ...meta, label: name, email: meta.email || named.email || incoming.email,
    savedAt: firstSavedAt(meta.savedAt, incoming.savedAt), subscription: meta.subscription ?? incoming.subscription });
  return agent.identity(dest)!;
}

export async function installBackup(parsed: ParsedBackup, keys: string[], names?: ReadonlyMap<string, string>, updates?: ReadonlyMap<string, CredentialUpdateTarget>, previewPlan?: ImportPlan): Promise<ImportResult> {
  if (!Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length || keys.some(key => !parsed.groups.has(key))) throw new Error('请选择有效的导入账号');
  if (names && (names.size !== keys.length || keys.some(key => !names.has(key)))) throw new Error('请为所选账号填写名称');
  const destinationNames = names ?? new Map(parsed.items.map(item => [item.key, item.profile]));
  const destinations = new Map<string, CredentialUpdateTarget | undefined>();
  for (const key of keys) {
    const name = destinationNames.get(key)!;
    const update = updates?.get(key);
    validatePoolName(name, update?.profile === name);
    if (names) {
      const destination = `${key.split('/')[0]}/${profileNameKey(name)}`;
      if (destinations.has(destination)) {
        const prior = destinations.get(destination);
        if (!(update && prior && update.profile === prior.profile)) {
          throw new Error(`账号名称「${name}」重复，请修改后导入`);
        }
      } else {
        destinations.set(destination, update);
      }
    }
  }
  const entries = keys.map(key => {
    const agent = resolveAgent(key.split('/')[0]), files = parsed.groups.get(key)!;
    const id = agent.identityFromBytes(files.get(agent.authFiles[0]) ?? null)?.id;
    if (!id) throw new Error(`${agent.label} 没有可用的认证凭据`);
    return { key, agent, files, id };
  }).sort((a, b) => Number(isAutoBackup(destinationNames.get(a.key)!)) - Number(isAutoBackup(destinationNames.get(b.key)!)));
  validateSelectedGrantEmails(entries);
  // A CLI-only copy can use the grant fingerprint as its lock while the incoming copy uses an email.
  const promotions = new Map<string, { agent: BaseAgent; profile: string; grant: string }>();
  const agentsWithBackups = new Set<string>();
  for (const { agent } of entries) {
    if (!agentsWithBackups.has(agent.id) && listProfiles(agent.id).some(isAutoBackup)) agentsWithBackups.add(agent.id);
  }
  if (agentsWithBackups.size) {
    const precheck = importPool();
    const preInputs: PlanItemInput[] = [];
    for (const { key, agent, files } of entries) {
      if (!agentsWithBackups.has(agent.id)) continue;
      const bytes = files.get(agent.authFiles[0])!, identity = agent.identityFromBytes(bytes)!;
      const meta = files.get('_meta.json');
      let metaEmail: string | undefined;
      if (meta) { try { const obj = JSON.parse(meta.toString()); if (typeof obj?.email === 'string') metaEmail = obj.email; } catch {} }
      preInputs.push({ key, agent, profile: destinationNames.get(key)!, identity: { ...identity, email: identity.email || metaEmail }, bytes });
    }
    const prePlan = planImport(preInputs, precheck, {
      archive: Boolean(parsed.archive), allowUnknown: false, previewPlan, expectedTargets: updates,
    });
    const promotedGroups = new Set<number>();
    for (const { key, agent } of entries) {
      const planned = prePlan.entries.get(key);
      if (!planned || planned.kind !== 'promote' || !planned.poolProfile || !planned.promoteGrant) continue;
      if (updates?.has(key) || promotedGroups.has(planned.groupId)) continue;
      promotedGroups.add(planned.groupId);
      promotions.set(key, { agent, profile: planned.poolProfile, grant: planned.promoteGrant });
    }
  }
  return withProfileCredentialLocks([...promotions.values()], async lockedIds => {
    ensureDir(STORE_DIR);
    const staging = createTemporaryCredentials('import', { store: true });
    const installed: string[] = [];
    const updated: string[] = [];
    const rollbackUpdates: Array<() => void> = [];
    const postCommitSyncs: Array<() => Promise<string | undefined>> = [];
    const skipped: ImportResult['skipped'] = [];
    const pool = importPool();
    let writer: Awaited<ReturnType<typeof createImportCredentialWriter>> | undefined;
    try {
      try {
        writer = await createImportCredentialWriter(staging);
      for (const [index, { agent, files }] of entries.entries()) {
        for (const [file, bytes] of files) atomicWrite(path.join(staging, agent.id, String(index), file), bytes, writer);
      }
      await writer.verifySystemKey();
      const staged = entries.map((entry, index) => {
        const original = destinationNames.get(entry.key)!;
        const source = path.join(staging, entry.agent.id, String(index));
        const files = entry.agent.readCredentials(source);
        const identity = entry.agent.identity(source, files);
        if (!identity) throw new Error(`${entry.agent.label} 没有可用的认证凭据`);
        if (!lockedIds.has(identity.id)) throw new Error('待导入账号身份已变化，请重新解析凭据');
        const incoming = readJsonFile<ProfileMeta>(path.join(source, '_meta.json')) ?? {};
        const observed = { ...identity, email: identity.email || incoming.email };
        const rawAuthBytes = files[entry.agent.authFiles[0]]!;
        return { index, entry, original, source, files, identity, incoming, observed, rawAuthBytes };
      });
      const planInputs: PlanItemInput[] = staged.map(item => ({
        key: item.entry.key, agent: item.entry.agent, profile: item.original, identity: item.observed, bytes: item.rawAuthBytes,
      }));
      const commitPlan = planImport(planInputs, pool, {
        archive: Boolean(parsed.archive), allowUnknown: false, previewPlan, expectedTargets: updates,
      });
      const groupBestBytes = new Map<number, Buffer>();
      for (const item of staged) {
        const planned = commitPlan.entries.get(item.entry.key)!;
        const currentBest = groupBestBytes.get(planned.groupId);
        if (!currentBest || compareImportedCredentials(item.entry.agent, planned.bytes, currentBest) === 'newer') {
          groupBestBytes.set(planned.groupId, planned.bytes);
        }
      }
      const ordered = [...staged].sort((a, b) => {
        const pa = commitPlan.entries.get(a.entry.key), pb = commitPlan.entries.get(b.entry.key);
        const aExact = Number(Boolean(pa?.poolProfile && !isAutoBackup(a.original) && profileNameKey(a.original) === profileNameKey(pa.poolProfile)));
        const bExact = Number(Boolean(pb?.poolProfile && !isAutoBackup(b.original) && profileNameKey(b.original) === profileNameKey(pb.poolProfile)));
        if (aExact !== bExact) return bExact - aExact;
        const aBk = Number(isAutoBackup(a.original)), bBk = Number(isAutoBackup(b.original));
        if (aBk !== bBk) return aBk - bBk;
        return a.index - b.index;
      });
      const completedGroups = new Map<number, string>();
      for (const item of ordered) {
        const { entry: { key, agent }, original, source, files, incoming, rawAuthBytes } = item;
        const { id } = agent;
        const planned = commitPlan.entries.get(key)!;
        const completed = completedGroups.get(planned.groupId);
        if (completed) {
          skipped.push({ key, existing: completed });
          continue;
        }
        const expected = updates?.get(key);
        if (expected && (expected.agent !== id || !isSameIdentity(agent.identity(profileDir(id, expected.profile)), expected.identity))) {
          throw new Error('待更新账号已变化，请重新解析凭据');
        }
        const indexForAgent = pool(agent);
        const taken = indexForAgent.names;
        const authBytes = groupBestBytes.get(planned.groupId) ?? planned.bytes;
        const effectiveFiles = authBytes === rawAuthBytes ? files : { ...files, [agent.authFiles[0]]: authBytes };
        const poolEntry = planned.poolProfile ? indexForAgent.byProfile.get(planned.poolProfile) : undefined;
        const promote = !expected && planned.kind === 'promote' && Boolean(poolEntry);
        if ((promotions.has(key) && (!promote || poolEntry?.grant !== promotions.get(key)!.grant)) ||
            (promote && poolEntry && !lockedIds.has(poolEntry.identity.id))) {
          throw new Error('自动备份在导入期间发生变化，请重新核对');
        }
        if (planned.kind === 'update' && planned.target) {
          if (updates && !expected) {
            // A new identity appeared in the pool after preview; never silently turn a new import into an update.
            skipped.push({ key, existing: `${id}/${planned.target.profile}` });
            continue;
          }
          const importWriter = writer.forReplacement(profileDir(id, planned.target.profile));
          const replacement = await replaceAccountCredentialsLocked(expected || planned.target, effectiveFiles, {
            importWriter, allowHealthy: planned.target.allowHealthy,
          });
          if (replacement.rollback) rollbackUpdates.push(replacement.rollback);
          if (replacement.syncAfterCommit) postCommitSyncs.push(replacement.syncAfterCommit);
          const resultKey = `${id}/${replacement.result.profile}`;
          updated.push(resultKey);
          completedGroups.set(planned.groupId, resultKey);
          continue;
        }
        if (planned.kind === 'duplicate') {
          skipped.push({ key, existing: planned.duplicate!.key });
          continue;
        }
        if (names && (taken.has(profileNameKey(original)) || profileExists(id, original))) throw new Error(`账号名称「${original}」已被使用，请修改后导入`);
        let name = original, suffix = 1;
        while (taken.has(profileNameKey(name)) || profileExists(id, name)) name = `${original.slice(0, 80)}-import-${suffix++}`;
        if (promote && poolEntry) {
          const old = poolEntry.profile, priorBytes = poolEntry.bytes;
          const order = compareImportedCredentials(agent, authBytes, priorBytes);
          const shouldUpdate = order === 'newer' || (order !== 'same' && Boolean(availableCredentialUpdateTarget(agent, old)));
          promoteSavedBackup(agent, old, name, source, authBytes, incoming, writer, rollbackUpdates, shouldUpdate);
          taken.delete(profileNameKey(old));
          if (shouldUpdate) {
            const promoteTarget = availableCredentialUpdateTarget(agent, name, { allowHealthy: true });
            if (promoteTarget) {
              const replacement = await replaceAccountCredentialsLocked(promoteTarget, effectiveFiles, {
                importWriter: writer.forReplacement(profileDir(id, name)),
              });
              if (replacement.rollback) rollbackUpdates.push(replacement.rollback);
              if (replacement.syncAfterCommit) postCommitSyncs.push(replacement.syncAfterCommit);
            }
          }
          const resultKey = `${id}/${name}`;
          updated.push(resultKey);
          completedGroups.set(planned.groupId, resultKey);
        } else {
          const dest = profileDir(id, name);
          if (authBytes !== rawAuthBytes) atomicWrite(path.join(source, agent.authFiles[0]), authBytes, writer);
          const savedAt = firstSavedAt(incoming.savedAt);
          if (savedAt !== incoming.savedAt) atomicWrite(path.join(source, '_meta.json'), JSON.stringify({ ...incoming, savedAt }), writer);
          ensureDir(path.dirname(dest));
          fs.renameSync(source, dest);
          const resultKey = `${id}/${name}`;
          installed.push(resultKey);
          completedGroups.set(planned.groupId, resultKey);
        }
        taken.add(profileNameKey(name));
      }
      // A key can be revoked during installation too. Roll back while the store lock is held.
      await writer.verifySystemKey();
      } catch (error) {
        for (const key of installed) { const [id, name] = key.split('/'); fs.rmSync(profileDir(id, name), { recursive: true, force: true }); }
        for (const rollback of rollbackUpdates.reverse()) rollback();
        throw error;
      }
      const warnings: string[] = [];
      for (const sync of postCommitSyncs) {
        try {
          const warning = await sync();
          if (warning && !warnings.includes(warning)) warnings.push(warning);
        } catch (error) {
          const message = (error as Error).message;
          if (message && !warnings.includes(message)) warnings.push(message);
        }
      }
      return { imported: installed, ...(updated.length ? { updated } : {}), skipped, ...(warnings.length ? { warnings } : {}) };
    } finally {
      writer?.close();
      removeTemporaryCredentials(staging);
    }
  }, [...entries.map(entry => entry.id), ...entries.map(entry => updates?.get(entry.key)?.identity.id).filter((id): id is string => Boolean(id))]);
}

export async function previewCredentialUpdate(data: Buffer, id: string, name: string) {
  const parsed = await parseCredentials(data, id, name);
  const agent = resolveAgent(id), target = credentialUpdateTarget(agent, name);
  const key = parsed.items[0].key;
  const group = parsed.groups.get(key);
  const rawStored = group?.get(agent.authFiles[0]) || null;
  const existingBytes = agent.readCredentials(profileDir(id, name))[agent.authFiles[0]];
  const stored = rawStored && existingBytes ? normalizeSameGrantBytes(agent, rawStored, existingBytes) : rawStored;
  if (stored && rawStored && stored !== rawStored && group) group.set(agent.authFiles[0], stored);
  if (id === 'codex' && stored && parseJsonBytes<{ OPENAI_API_KEY?: string }>(stored)?.OPENAI_API_KEY?.trim()) {
    throw new Error('检测到 API Key（sk-...），不能用于更新登录凭据；如需接入 API，请前往「Codex → + 添加 → API」。');
  }
  const identity = agent.identityFromBytes(stored);
  if (!identity) throw new Error(`${agent.label} 没有可用的认证凭据`);
  if (!isSameIdentity(target.identity, identity)) throw new Error('凭据不属于此账号或工作区，未进行更新');
  const validationError = stored ? agent.validateReplacement?.({ [agent.authFiles[0]]: stored }) : undefined;
  if (validationError) throw new Error(validationError);
  return { parsed, target };
}

export async function installCredentialUpdate(parsed: ParsedBackup, target: CredentialUpdateTarget) {
  if (parsed.items.length !== 1 || parsed.items[0].agent !== target.agent) throw new Error('凭据平台不匹配');
  const files = parsed.groups.get(parsed.items[0].key);
  if (!files) throw new Error('请重新选择凭据');
  const input = Object.fromEntries(resolveAgent(target.agent).authFiles.map(name => [name, files.get(name) ?? null]));
  return updateAccountCredentials(target, input);
}
