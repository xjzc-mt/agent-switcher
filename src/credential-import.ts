import { importPool, planImport, type ImportPlan, type PlanItemInput } from './import-pool';
import path from 'path';
import fs from 'fs';
import { Worker } from 'worker_threads';
import { randomUUID } from 'crypto';
import { resolveAgent, CredentialUpdateTarget, credentialUpdateTarget, isSameIdentity } from './accounts';
import { ParsedBackup, emptyCredentialBackup, appendCredentialEntry, installBackup, installCredentialUpdate, ImportResult } from './backup';
import { profileNameError, profileNameKey, profileDir, withStoreLock, writeProfileMeta } from './store';
import { parseCredentialDocument } from './credential-document';
const { parseRefreshTokenInput, isStructuredPaste, INVALID_HINT } = require('../renderer/token-import.js') as {
  parseRefreshTokenInput: (raw: string, options?: { relayTabVisible?: boolean }) => {
    tokens: Array<{ label?: string; email?: string; fromEmail?: boolean; token: string; platform: 'codex' | 'agy'; sourceIndex: number }>;
    errors: Array<{ sourceIndex: number; error: string }>;
  } | null;
  isStructuredPaste: (raw: string) => boolean;
  INVALID_HINT: string;
};

import { codexAgent } from './agents/codex';
import { antigravityCliStatus, cliTokenPath, completeAntigravityImport } from './antigravity-cli';
import { assertCredentialWriteReady } from './credential-vault';
import { createTemporaryCredentials, markTemporaryCredentialsPending, releaseTemporaryCredentials } from './temporary-credentials';
import { differentEmail, extractRefreshToken, parseJsonBytes, readBuffer } from './utils';
import { runningClients } from './clients';

const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
export interface CredentialImportItem {
  key: string;
  agent?: string;
  profile: string;
  sourceProfile?: string;
  email?: string;
  fileName?: string;
  sourceIndex?: number;
  state: 'ready' | 'update' | 'duplicate' | 'error';
  duplicate?: { key: string; profile: string; source: 'pool' | 'batch'; reason?: 'same' | 'older' };
  error?: string;
}
export interface CredentialBatch {
  parsed: ParsedBackup;
  items: CredentialImportItem[];
  updates: Map<string, CredentialUpdateTarget>;
  plan?: ImportPlan;
}
function defaultName(fileName: string | undefined, email: string | undefined, agent: string): string {
  const stem = fileName?.replace(/\.(?:json|jsonl|ndjson|jsonc)$/i, '').replace(/^\./, '').trim();
  const generic = /^(?:auth|credentials?|session|oauth|tokens?|jetski-standalone-oauth-token)(?:[-_ ]*\d+|\s*\(\d+\)|[-_ ]copy|[-_ ]副本)?$/i;
  const raw = stem && !generic.test(stem) ? stem : email?.split('@')[0] || `${agent}-账号`;
  const name = raw.replace(/[\\/\x00-\x1f\x7f]/g, '-').replace(/\.{2,}/g, '-').trim().slice(0, 80).trim();
  return !name || name === '.' ? `${agent}-账号` : name;
}

/** Only identity metadata is exposed to the renderer. Credential bytes stay in the main process. */
function classify(batch: CredentialBatch, renameCollisions = true): void {
  const pool = importPool();
  const parsedItems = new Map(batch.parsed.items.map(item => [item.key, item]));
  const planInputs: PlanItemInput[] = [];
  for (const item of batch.items) {
    if (item.state === 'error' || !item.agent) continue;
    const agent = resolveAgent(item.agent);
    const identity = batch.parsed.identities.get(item.key)!;
    const bytes = batch.parsed.groups.get(item.key)!.get(agent.authFiles[0])!;
    planInputs.push({ key: item.key, agent, profile: item.profile, identity, bytes });
  }
  const plan = planImport(planInputs, pool, { archive: Boolean(batch.parsed.archive), allowUnknown: true });
  batch.plan = plan;
  const usedByAgent = new Map<string, Set<string>>();
  const usedNames = (agentId: string) => {
    let used = usedByAgent.get(agentId);
    if (!used) { used = new Set(pool(resolveAgent(agentId)).names); usedByAgent.set(agentId, used); }
    return used;
  };
  for (const item of batch.items) {
    if (item.state === 'error' || !item.agent) continue;
    const planned = plan.entries.get(item.key);
    if (!planned) continue;
    if (planned.kind === 'update' && planned.target) {
      item.state = 'update';
      item.duplicate = undefined;
      if (item.profile !== planned.target.profile) item.sourceProfile = item.profile;
      item.profile = planned.target.profile;
      batch.updates.set(item.key, planned.target);
    } else if (planned.kind === 'duplicate') {
      item.state = 'duplicate';
      item.duplicate = planned.duplicate;
    } else {
      item.state = 'ready';
      item.duplicate = undefined;
      const used = usedNames(item.agent);
      if (renameCollisions) {
        const original = item.profile;
        let suffix = 2;
        while (used.has(profileNameKey(item.profile))) item.profile = `${original.slice(0, 80)} (${suffix++})`;
        parsedItems.get(item.key)!.profile = item.profile;
      }
      used.add(profileNameKey(item.profile));
    }
  }
  for (const item of batch.items) {
    if (item.duplicate?.source === 'batch') item.duplicate.profile = parsedItems.get(item.duplicate.key)?.profile ?? item.duplicate.profile;
  }
}

type CredentialDocument = ReturnType<typeof parseCredentialDocument>;

/** Classify a standard archive for preview so users can see and toggle in-place updates. */
export function classifyBackup(parsed: ParsedBackup): CredentialBatch {
  const batch: CredentialBatch = { parsed, updates: new Map(), items: parsed.items.map(item => ({ ...item, state: 'ready' })) };
  classify(batch, false);
  return batch;
}

/** Older backups with nonportable names use the existing editable import preview. */
export function editableBackup(parsed: ParsedBackup, all = false): CredentialBatch | undefined {
  if (!all && !parsed.items.some(item => profileNameError(item.profile))) return;
  const batch: CredentialBatch = { parsed, updates: new Map(), items: parsed.items.map(item => ({ ...item, state: 'ready' })) };
  classify(batch);
  return batch;
}

async function parseForPreview(data: Buffer, agent?: string): Promise<CredentialDocument> {
  if (data.length < 256 * 1024) return parseCredentialDocument(data, agent);
  const worker = new Worker(path.join(__dirname, 'credential-worker.js'), { workerData: { data, agent } });
  const document = await new Promise<CredentialDocument>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('凭据解析中断，请重试')));
  });
  for (const entry of document.entries) {
    if (entry.data) entry.data = Buffer.from(entry.data);
  }
  return document;
}

/** Each preview is one pasted document or one file; a document may contain many accounts. */
export async function parseCredentialBatch(data: Buffer, agent?: string, fileName?: string): Promise<CredentialBatch> {
  if (agent) resolveAgent(agent);
  if (data.length > MAX_DOCUMENT_BYTES) throw new Error('凭据文件超过 32 MB');
  const document = await parseForPreview(data, agent);
  const batch: CredentialBatch = {
    items: [], updates: new Map(),
    parsed: emptyCredentialBackup(),
  };
  for (const [index, entry] of document.entries.entries()) {
    const sourceIndex = document.collection ? index + 1 : undefined;
    try {
      const item = appendCredentialEntry(batch.parsed, entry, { key: randomUUID() });
      // A bundle filename is not an account name. Prefer per-account metadata or identity.
      item.profile = entry.name || defaultName(document.collection ? undefined : fileName, item.email, item.agent);
      batch.items.push({ ...item, fileName, sourceIndex, state: 'ready' });
    } catch (error) {
      batch.items.push({ key: randomUUID(), profile: '', fileName, sourceIndex, state: 'error', error: (error as Error).message });
    }
  }
  classify(batch);
  return batch;
}

export async function installCredentialBatch(batch: CredentialBatch, keys: string[], names: Record<string, string>): Promise<ImportResult & { failed: Array<{ fileName?: string; sourceIndex?: number; error: string }> }> {
  if (!Array.isArray(keys) || new Set(keys).size !== keys.length || keys.some(key => !batch.items.some(item => item.key === key && ['ready', 'update'].includes(item.state)))) throw new Error('请选择有效的导入账号');
  if (!names || typeof names !== 'object' || Array.isArray(names) || Object.keys(names).length !== keys.length || keys.some(key => !Object.hasOwn(names, key))) throw new Error('请为所选账号填写名称');
  const renamed = new Map<string, string>();
  for (const key of keys) {
    if (batch.updates.has(key) && names[key] !== batch.updates.get(key)!.profile) throw new Error('更新凭据会保留原账号名称');
    renamed.set(key, names[key]);
  }
  const result = keys.length ? await installBackup(batch.parsed, keys, renamed, batch.updates, batch.plan) : { imported: [], skipped: [] };
  return {
    ...result,
    skipped: [...batch.items.filter(item => item.state === 'duplicate').map(item => ({ key: item.key, existing: item.duplicate!.key })), ...result.skipped],
    failed: batch.items.filter(item => item.state === 'error').map(item => ({ fileName: item.fileName, sourceIndex: item.sourceIndex, error: item.error! })),
  };
}

export function extractRefreshTokenFileText(data: Buffer, singleOnly = false): string | undefined {
  if (data.length > 256 * 1024) return undefined;
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(data); } catch { return undefined; }
  const parsed = parseRefreshTokenInput(text);
  if (!parsed || !parsed.tokens.length) return undefined;
  if (singleOnly && new Set(parsed.tokens.map(item => item.token)).size + parsed.errors.length > 1) {
    throw new Error('更新凭据只接受单账号 JSON 或一个 Token');
  }
  return text.replace(/^\uFEFF/, '');
}

export async function importRefreshTokens(text: unknown, id: string, profile?: string) {
  const agent = resolveAgent(id);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024) throw new Error('请输入有效的登录 Token');
  if (id !== 'codex' && id !== 'agy') throw new Error('此平台暂不支持 Token 导入');
  const parsed = parseRefreshTokenInput(text, { relayTabVisible: id === 'codex' && !profile });
  if (!parsed || (!parsed.tokens.length && !parsed.errors.length)) {
    throw new Error(isStructuredPaste(text) ? '凭据 JSON 语法不完整或分隔方式无法识别，请检查括号、引号及对象之间的内容' : INVALID_HINT);
  }
  if (!parsed.tokens.length && parsed.errors.length) throw new Error(parsed.errors[0].error);
  const totalCount = new Set(parsed.tokens.map(item => item.token)).size + parsed.errors.length;
  if (totalCount > (profile ? 1 : 50)) throw new Error(profile ? '更新凭据只接受一个 Token' : '一次可导入 1 至 50 个 Token');
  const target = profile === undefined ? undefined : credentialUpdateTarget(agent, profile);
  const agyCliReady = id === 'agy' && ['darwin', 'win32'].includes(process.platform) && antigravityCliStatus().state === 'ready';
  if (id === 'agy' && !agyCliReady && !parsed.tokens.some(item => item.platform === 'agy' && item.email)) {
    if (!['darwin', 'win32'].includes(process.platform)) throw new Error('此系统请使用完整的 Antigravity 凭据 JSON 导入。');
    throw new Error('请安装或更新官方 agy CLI，或按「邮箱----1//...」/ 完整凭据 JSON 导入。');
  }
  const result = { imported: [] as string[], updated: [] as string[],
    skipped: [] as ImportResult['skipped'], warnings: [] as string[], failed: [...parsed.errors] };
  const seen = new Set<string>();
  const authFile = agent.authFiles[0];
  let cliExchanges = 0;
  // Check that the pool can accept an official replacement before sending a one-use renewal.
  assertCredentialWriteReady(path.join(profileDir(agent.id, 'backup-' + Date.now()), authFile));
  for (const { label, email, fromEmail, token, platform, sourceIndex } of parsed.tokens) {
    if (platform !== id) {
      result.failed.push({ sourceIndex, error: `Token 与所选平台不匹配（${platform === 'agy' ? '1// 请切换到 Antigravity' : 'rt_ / rt. / rt- 请切换到 Codex'}）` });
      continue;
    }
    if (seen.has(token)) continue;
    seen.add(token);
    let directory: string | undefined, keep = false;
    try {
      let bytes: Buffer | null = null, plan: string | undefined, effectiveLabel = label;
      if (id === 'agy' && !agyCliReady) {
        if (!email) throw new Error('此条缺少账号邮箱，请安装官方 agy CLI 或补充「邮箱----Token」后导入');
        bytes = Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email, token: { refresh_token: token } }));
      } else {
        let liveCopies: (Buffer | null)[] | undefined;
        try {
          liveCopies = id === 'codex' ? codexAgent.readClientCopies() :
            [agent.readCredentials()[authFile], ...agent.auxiliaryCredentials().map(source => source.files[authFile])];
        } catch (error) {
          if (id !== 'codex') throw error;
          // An unreadable local file cannot conflict with isolated renewal while all clients are closed.
        }
        if ((!liveCopies || liveCopies.some(copy => extractRefreshToken(copy) === token)) &&
            ((await runningClients(id, { failClosed: true })).length || await agent.sharedSessionIssue())) {
          if (!liveCopies) throw new Error('无法核对本机登录。请先退出 Codex 客户端或导入完整凭据。');
          throw new Error('此 Token 正由客户端使用。请先退出客户端，或导入完整凭据。');
        }
        if (cliExchanges > 0) {
          await new Promise(resolve => setTimeout(resolve, 800 + Math.floor(Math.random() * 701)));
        }
        cliExchanges++;
        directory = createTemporaryCredentials(id === 'agy' ? 'agy-quota' : 'quota');
        const file = id === 'agy' ? cliTokenPath(directory) : path.join(directory, 'auth.json');
        await withStoreLock(async () => markTemporaryCredentialsPending(directory!, 'import:' + id, token));
        let officialError: unknown;
        try {
          plan = await (id === 'agy' ? completeAntigravityImport(directory, token) : codexAgent.completeImportedLogin(directory, token));
        } catch (error) { officialError = error; }
        keep = true; // Preserve official output if inspection or storage fails.
        bytes = readBuffer(file);
        const auth = parseJsonBytes<{ token?: { access_token?: string }; tokens?: { access_token?: string; id_token?: string } }>(bytes);
        const access = (auth?.tokens ?? auth?.token)?.access_token;
        keep = !!bytes && (!!access || extractRefreshToken(bytes) !== token);
        if (id === 'agy' && bytes && email && !agent.identityFromBytes(bytes)?.email) {
          bytes = Buffer.from(JSON.stringify({ ...JSON.parse(bytes.toString()), auth_method: 'consumer', id_token_email: email }));
        }
        const verified = bytes && agent.identityFromBytes(bytes);
        if (!bytes || !verified || !access || (id === 'codex' && !auth?.tokens?.id_token)) {
          const reason = officialError instanceof Error ? officialError.message : '官方 CLI 未返回完整凭据';
          throw new Error(reason);
        }
        if (email && verified.email && differentEmail(email, verified.email)) {
          if (fromEmail) effectiveLabel = undefined;
          result.warnings.push(`第 ${sourceIndex} 条 Token 实际归属 ${verified.email}（与前缀邮箱 ${email} 不一致），已按真实账号保存。`);
        }
      }
      const identity = bytes && agent.identityFromBytes(bytes);
      if (!bytes || !identity) throw new Error('无法确认导入账号身份');
      const input = !target && effectiveLabel && !profileNameError(effectiveLabel)
        ? Buffer.from(JSON.stringify({ ...JSON.parse(bytes.toString()), name: effectiveLabel })) : bytes;
      const batch = await parseCredentialBatch(input, id);
      const item = batch.items[0];
      if (!item || item.state === 'error') throw new Error('导入的凭据格式无法确认');
      const validated = batch.parsed.groups.get(item.key)?.get(authFile);
      if (!validated || agent.validateReplacement?.({ [authFile]: validated })) throw new Error('导入的身份信息不一致');
      if (target && isSameIdentity(target.identity, identity)) {
        const updated = await installCredentialUpdate(batch.parsed, target);
        result.updated.push(`${id}/${target.profile}`);
        if (updated.warning) result.warnings.push(updated.warning);
      } else if (target) {
        if (!directory) throw new Error('此凭据不属于待更新的账号，未执行替换');
        const saved = await withStoreLock(async () => {
          let stamp = Date.now();
          while (fs.existsSync(profileDir(agent.id, 'backup-' + stamp))) stamp++;
          const name = 'backup-' + stamp;
          await agent.save(name, directory, { [authFile]: validated });
          writeProfileMeta(agent.id, name, { email: identity.email, savedAt: new Date().toISOString() });
          return name;
        });
        result.imported.push(`${id}/${saved}`);
        result.warnings.push(`登录身份与目标不符。新登录已另存为「${saved}」。`);
      } else {
        const selectable = ['ready', 'update'].includes(item.state);
        if (plan && item.state === 'ready') {
          const group = batch.parsed.groups.get(item.key)!;
          const meta = parseJsonBytes<Record<string, unknown>>(group.get('_meta.json') ?? null);
          group.set('_meta.json', Buffer.from(JSON.stringify({ ...meta, snapshot: { state: 'unverified', available: true, plan } })));
        }
        const installed = await installCredentialBatch(batch, selectable ? [item.key] : [], selectable ? { [item.key]: item.profile } : {});
        result.imported.push(...installed.imported);
        result.updated.push(...installed.updated || []);
        result.skipped.push(...installed.skipped);
        result.warnings.push(...installed.warnings || []);
        if (!installed.imported.length && !installed.updated?.length) {
          // A concurrent change may have superseded a new login. Keep the copy until confirmed.
          if (item.duplicate?.reason !== 'same' && extractRefreshToken(validated) !== token) {
            throw new Error('本机账号已变化，无法确认导入结果');
          }
        }
      }
      keep = false;
    } catch (error) {
      const reason = error instanceof Error ? error.message : '导入失败';
      result.failed.push({ sourceIndex, error: keep
        ? `新凭据已保留在私有临时目录 ${directory}，请从中导入完整 JSON。`
        : reason.replaceAll(token, '…') });
    } finally { if (directory && !keep) releaseTemporaryCredentials(directory); }
  }
  return { ok: true, ...result };
}
