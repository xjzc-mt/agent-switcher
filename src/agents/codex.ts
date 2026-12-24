import { runningCodexSessions } from '../client-logout';
import { agentMetadata } from './metadata';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { startCodexProcess } from '../codex-process';
import { findWindowsCodexBinary, missingWindowsCodexRuntime } from '../windows-codex';
import { CodexJournal, liveRelay } from '../codex-relay-config';
import { readRelay, relayAuth, relayIdentity, type RelayAuth } from '../codex-relay';
import type { AuxiliaryCredential, LiveMutationJournal } from './base';
import { codexFileIssue, inspectCodexConfig } from '../codex-file-auth';
import { codexRpcSteps, stepDiagnostic } from '../diagnostics';
import { BaseAgent, StatusResult, QuotaDetail, QuotaWindow, Identity, CredentialFiles, CredentialQuery, QueryOptions } from './base';
import { atomicWrite, readBuffer, readJsonFile, parseJsonBytes, jwtInfo, fingerprint, differentEmail, validCalendarDate } from '../utils';
import { CredentialChangedError, QuotaBearerRejected } from '../credential-state';
import { ConsumedCodexRotation, createTemporaryCredentials, markTemporaryCredentialsPending, quarantineCodexQuota, releaseTemporaryCredentials } from '../temporary-credentials';
import { appendOpenAiOutageNote } from '../status-page';

interface CodexAuth extends Partial<RelayAuth> {
  OPENAI_API_KEY?: string;
  tokens?: { id_token?: string; access_token?: string; refresh_token?: string; account_id?: string; email?: string };
}
interface RateWindow { usedPercent?: number | null; windowDurationMins?: number | null; resetsAt?: number | null }
interface RateLimit {
  limitId?: string; limitName?: string; planType?: string;
  primary?: RateWindow | null; secondary?: RateWindow | null;
  credits?: { balance?: string; unlimited?: boolean; hasCredits?: boolean };
}
interface Account { email?: string; planType?: string; type?: string }
export const liveAuthRejected = '当前登录已被官方拒绝（客户端可能已退回登录页），请更新凭据重新登录';
type AuthFailure = NonNullable<StatusResult['authFailure']>;
export class CodexQueryError extends Error {
  constructor(message: string, readonly authFailure?: AuthFailure, readonly unknown = false) { super(message); }
}
const failedExchange = /access token could not be refreshed/i;
const expiredGuidance = '登录凭据已失效，请更新凭据重新登录';
const networkGuidance = '网络连接或官方服务响应异常，无需重新登录，请检查网络或代理后点击刷新重试';
const subscriptionRestrictedGuidance = '账号暂无可用订阅或工作区受限，已暂停自动刷新；请在网页端确认恢复后在详情中单独刷新或重新登录';
function unknownQueryGuidance(rpcCode?: number, httpStatus?: number): string {
  const tag = httpStatus ? `HTTP ${httpStatus}` : rpcCode !== undefined ? `RPC ${rpcCode}` : '';
  return `额度查询未完成${tag ? `（${tag}）` : ''}，多为网络或服务瞬断，请稍后刷新重试`;
}
// The CLI may append arbitrary response bodies or include a URL in a transport error.
const errorHeader = (text: string) => text.slice(0, 4096).split(/;\s*(?:content-type|body)=|\r?\n/, 1)[0].replace(/https?:\/\/\S+/gi, '<url>');

/** Keep only allowlisted reasons; never persist or display raw RPC text. */
export function codexAuthFailure(error: unknown, depth = 0): AuthFailure | undefined {
  if (depth > 5) return undefined;
  if (typeof error === 'string') {
    const text = errorHeader(error);
    if (/refresh[_ -]?token[_ -]?reused|refresh token.{0,140}(?:already been used|\breused\b)/i.test(text)) return 'refresh-reused';
    if (/refresh[_ -]?token[_ -]?(?:invalidated|revoked)|refresh token.{0,140}revoked/i.test(text)) return 'refresh-revoked';
    if (/refresh[_ -]?token[_ -]?expired|refresh token.{0,140}expired/i.test(text)) return 'refresh-expired';
    if (/refresh[_ -]?token[_ -]?invalid|refresh token.{0,140}invalid|invalid[_ -]?grant|凭据失效/i.test(text)) return 'refresh-invalid';
    if (failedExchange.test(text) || /please log out and sign in again|token[_ -]?(?:expired|revoked)|invalidated oauth token|invalid[_ -]?token|insufficient_user_authentication|\bunauthori[sz]ed\b|\bunauthenticated\b|\bnot (?:authenticated|logged in)\b|(?:HTTP(?: error| status)?|status(?: code)?)\s*[:=]?\s*401\b|^401\b/i.test(text)) return 'authentication-rejected';
    return undefined;
  }
  if (!error || typeof error !== 'object') return undefined;
  const value = error as Record<string, unknown>;
  const reasons = ['code', 'message', 'data', 'error', 'error_description', 'reason', 'cause'].map(key => codexAuthFailure(value[key], depth + 1));
  return reasons.find(reason => reason?.startsWith('refresh-')) || reasons.find(Boolean) ||
    (['code', 'status', 'statusCode', 'httpStatusCode'].some(key => value[key] === 401 || value[key] === '401') ? 'authentication-rejected' : undefined);
}
interface RateResponse { rateLimits?: RateLimit | null; rateLimitsByLimitId?: Record<string, RateLimit | null> | null; rateLimitResetCredits?: unknown }
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const positiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

function quotaGuidance(status: number | undefined, text: string): string | undefined {
  if (status === 429 || (!status && /too many requests|rate[ _-]?limit[ _-]?exceeded/i.test(text)))
    return '官方接口请求过于频繁（429），无需重新登录，请稍后刷新重试';
  if (status === 402 || status === 403 || (!status && /forbidden|deactivated|subscription/i.test(text)))
    return subscriptionRestrictedGuidance;
  if (status && status >= 500)
    return `官方服务暂不可用（HTTP ${status}），无需重新登录，请稍后刷新重试`;
  if ((status === 407 || status === 408) || (!status && /timed?\s*out|econn|enotfound|tls|ssl|dns|proxy|network|fetch failed|connection|trying to connect|error sending request|lookup address|workspace routing|broken pipe|channel closed|\beof\b/i.test(text)))
    return networkGuidance;
}

function queryError(id: number | 'refresh-log', error: unknown, allowRefresh: boolean): CodexQueryError {
  const value = isRecord(error) ? error : {};
  const message = typeof error === 'string' ? error : typeof value.message === 'string' ? value.message : '';
  const data = isRecord(value.data) ? value.data : {};
  const status = [value.status, value.statusCode, value.httpStatusCode, data.status, data.statusCode, data.httpStatusCode, value.code, data.code]
    .find(s => (typeof s === 'number' && Number.isInteger(s) && s >= 400 && s < 600) || (typeof s === 'string' && /^[45]\d\d$/.test(s)));
  const header = errorHeader(message);
  const reason = /^workspace routing discovery failed\b/i.test(header) ? 'workspace-routing' : failedExchange.test(header) ? 'token-refresh-failed' : undefined;
  const match = /(?:^|(?:failed|failed to refresh token):\s*|\b(?:HTTP(?:\/\d(?:\.\d)?| (?:error|status)(?: code)?)?|status(?: code)?)\s*[:=]?\s*)([45]\d\d)\b/i.exec(header);
  const httpStatus = status !== undefined ? Number(status) : match ? Number(match[1]) : undefined;
  const rpcCode = typeof value.code === 'number' && Number.isSafeInteger(value.code) && value.code >= -32768 && value.code <= 999 ? value.code : undefined;
  if (id !== 'refresh-log') stepDiagnostic(codexRpcSteps[id], { rpcCode:typeof value.code === 'number' ? value.code : undefined, httpStatus, reason });
  const detail = isRecord(data.error) ? data.error : {};
  const guidance = quotaGuidance(httpStatus, [message,value.code,data.code,data.message,data.error,detail.code,detail.message]
    .filter((v): v is string => typeof v === 'string').map(errorHeader).join(' '));
  if (guidance) return new CodexQueryError(guidance);
  if (httpStatus && httpStatus !== 400 && httpStatus !== 401) return new CodexQueryError(unknownQueryGuidance(rpcCode, httpStatus), undefined, true);
  let auth = codexAuthFailure(error) ?? (httpStatus === 401 || (id === 'refresh-log' && httpStatus === 400) ? 'authentication-rejected' : undefined);
  if (auth && (!allowRefresh || (id === 2 && reason !== 'token-refresh-failed'))) auth = 'authentication-rejected'; // A quota rejection alone cannot invalidate the grant.
  else if (auth === 'authentication-rejected' && (id === 'refresh-log' || id === 3 || reason === 'token-refresh-failed')) auth = 'refresh-invalid';
  if (auth) return new CodexQueryError(auth.startsWith('refresh-') ? expiredGuidance : '认证请求未通过，请刷新重试', auth);
  return new CodexQueryError(unknownQueryGuidance(rpcCode, httpStatus), undefined, true);
}

export function parseQuota(response?: RateResponse | null): QuotaDetail | undefined {
  if (!isRecord(response)) return undefined;
  const limits = new Map<string, RateLimit>();
  const legacy = isRecord(response.rateLimits) ? response.rateLimits : undefined;
  // Legacy responses without a bucket ID describe Codex. An explicitly named
  // model-specific bucket must never be displayed as the general Codex quota.
  if (legacy) limits.set(typeof legacy.limitId === 'string' && legacy.limitId ? legacy.limitId : 'codex', legacy);
  if (isRecord(response.rateLimitsByLimitId)) {
    for (const [id, value] of Object.entries(response.rateLimitsByLimitId)) {
      if (!isRecord(value)) continue;
      // When the multi-bucket view is incomplete, supplement omitted fields
      // from the same legacy bucket, but preserve explicit nulls.
      const defined = Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
      limits.set(id, { ...limits.get(id), ...defined });
    }
  }
  const window = (w?: RateWindow | null): QuotaWindow | undefined => {
    if (!isRecord(w) || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return undefined;
    const resetsAt = positiveNumber(w.resetsAt);
    return {
      usedPercent: Math.min(100, Math.max(0, w.usedPercent)),
      windowMins: positiveNumber(w.windowDurationMins),
      // The app-server contract uses Unix seconds. Do not infer a reset from
      // plan names or substitute another window's reset when it is missing.
      resetsAt: resetsAt !== undefined && Number.isFinite(new Date(resetsAt * 1000).getTime()) ? resetsAt : undefined,
    };
  };
  const main = limits.get('codex');
  if (!limits.size) return undefined;
  const reset = response.rateLimitResetCredits;
  // Only the explicit backend count establishes available rights. Detail rows
  // may be null, empty, or capped; their length is never a replacement count.
  const resetCredits = isRecord(reset) && Number.isSafeInteger(reset.availableCount) && Number(reset.availableCount) >= 0 ? {
    availableCount: Number(reset.availableCount),
    credits: Array.isArray(reset.credits) ? reset.credits.filter(isRecord).filter(c => typeof c.id === 'string').map(c => ({
      id: String(c.id), resetType: typeof c.resetType === 'string' ? c.resetType : 'unknown',
      status: typeof c.status === 'string' ? c.status : 'unknown', grantedAt: positiveNumber(c.grantedAt),
      expiresAt: c.expiresAt === null ? null : positiveNumber(c.expiresAt),
      title: typeof c.title === 'string' ? c.title : undefined,
      description: typeof c.description === 'string' ? c.description : undefined,
    })) : null,
  } : undefined;
  return {
    plan: main?.planType,
    primaryWindow: window(main?.primary), secondaryWindow: window(main?.secondary), credits: main?.credits ?? undefined,
    ...(resetCredits ? { resetCredits } : {}),
    buckets: [...limits].map(([id, value]) => ({
      id, label: value.limitName || id,
      windows: [window(value.primary), window(value.secondary)].filter((w): w is QuotaWindow => !!w),
    })),
  };
}

function minimalIdToken(payload: Record<string, unknown>): string {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.sig`;
}

function parseSubscriptionDate(value: unknown): string | undefined {
  let timestamp: number;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const day = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/i.exec(trimmed)?.[1];
    if (!validCalendarDate(day)) return undefined;
    if (trimmed === day) return day;
    timestamp = Date.parse(trimmed);
  } else if (typeof value === 'number' && value > 0) {
    timestamp = value > 1e11 ? value : value * 1000;
  } else return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function tokenClaims(token?: string) {
  const info = jwtInfo(token);
  const profile = info['https://api.openai.com/profile'], auth = info['https://api.openai.com/auth'];
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
  return {
    sub: text(info.sub), member: isRecord(auth) ? text(auth.user_id) || text(auth.chatgpt_user_id) : undefined,
    email: text(info.email) || (isRecord(profile) ? text(profile.email) : undefined),
    workspace: isRecord(auth) ? text(auth.chatgpt_account_id) : undefined,
    plan: isRecord(auth) ? text(auth.chatgpt_plan_type)?.toLowerCase() : undefined,
    subscriptionStart: isRecord(auth) ? parseSubscriptionDate(auth.chatgpt_subscription_active_start) : undefined,
    subscriptionUntil: isRecord(auth) ? parseSubscriptionDate(auth.chatgpt_subscription_active_until) : undefined,
  };
}

function codexAuthClaims(auth: CodexAuth | null) {
  const tokens = auth?.tokens, id = tokenClaims(tokens?.id_token), access = tokenClaims(tokens?.access_token);
  const listedEmail = typeof tokens?.email === 'string' ? tokens.email.trim() || undefined : undefined;
  const accountId = typeof tokens?.account_id === 'string' ? tokens.account_id.trim() || undefined : undefined;
  const sub = id.sub || access.sub || access.member || id.member;
  const email = id.email || access.email || listedEmail;
  const jwtAccountId = access.workspace || id.workspace;
  const conflict = Boolean((id.sub && access.sub && id.sub !== access.sub) ||
    (id.member && access.member && id.member !== access.member) || differentEmail(id.email, access.email) ||
    differentEmail(email, listedEmail) || (id.workspace && access.workspace && id.workspace !== access.workspace) ||
    (accountId && jwtAccountId && accountId !== jwtAccountId));
  return { tokens, email, sub, accountId, jwtAccountId, conflict };
}

function consumedRotation(original: CodexAuth | null, updated: CodexAuth | null, account: string, checkedAt: string, directory: string): CredentialQuery | undefined {
  const previous = original?.tokens?.refresh_token, next = updated?.tokens?.refresh_token;
  if (!previous || typeof next !== 'string' || !next || next === previous || !updated?.tokens?.access_token) return;
  // Keeping the directory outside commitQuery preserves the only copy until the user resolves the mismatch.
  return { status: { available: true, account, checkedAt, state: 'expired', authExpired: true, refreshConsumed: true,
    extra: new ConsumedCodexRotation(directory).message } };
}

export class CodexAgent extends BaseAgent {
  readonly id = 'codex';
  readonly label = agentMetadata.codex.label;
  readonly homeDir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  readonly authFiles = [agentMetadata.codex.credential];

  readonly bindsQuotaEmail = true;
  async sharedSessionIssue() {
    if ((await runningCodexSessions({ failClosed: true })).length) return '请先结束 Codex CLI、IDE 或其他正在使用凭据的会话';
  }
  async assertSwitchSessions() {
    if (process.platform === 'win32' && await this.sharedSessionIssue()) throw new Error('请先退出 Codex 桌面并结束共用登录的 CLI 或 IDE 会话，再切换账号');
  }
  clientLogoutIssue(): string | undefined {
    try {
      if (['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'].some(key => process.env[key]) && !this.currentRelay()) {
        return '检测到环境变量认证，请先在官方客户端退出';
      }
      if (fs.lstatSync(this.homeDir).isSymbolicLink()) return '登录目录是符号链接，请在官方客户端退出';
      const issue = codexFileIssue(this.homeDir);
      if (issue) return issue;
      const auth = readJsonFile<Record<string, unknown>>(path.join(this.homeDir, 'auth.json'));
      if (!auth || Object.keys(auth).some(key => !['auth_mode', 'OPENAI_API_KEY', 'tokens', 'last_refresh'].includes(key))) {
        return 'Codex 凭据结构尚未验证，请在官方客户端退出';
      }
      if (this.auxiliaryCredentials().length) return '当前文件还保存了独立登录，请先核对';
      if (!this.identity()) return '未确认当前 Codex 账号';
    } catch { return '无法确认 Codex 文件认证，请在官方客户端退出'; }
  }
  switchSupport() { return inspectCodexConfig(this.homeDir).blocked; }
  configRecovery() { return inspectCodexConfig(this.homeDir).recovery; }
  get usesCredentialRevisions() { return true; }
  management() {
    const state = inspectCodexConfig(this.homeDir);
    const notice = state.blocked || state.idleNotice;
    return { quota: true, storage: state.blocked || state.unknownStorage ? 'unknown' as const : 'file' as const,
      canSaveCurrent: !(state.blocked || state.recovery), isolatedLogin: !(state.blocked || state.recovery) || !codexFileIssue(this.homeDir, true), notice };
  }
  readCredentials(dir = this.homeDir) {
    if (dir === this.homeDir && codexFileIssue(dir)) return { 'auth.json': null };
    const files = super.readCredentials(dir);
    if (dir === this.homeDir) {
      const relay = liveRelay(dir, files['auth.json']);
      if (relay) files['auth.json'] = relay.auth.api_key ? Buffer.from(JSON.stringify(relay.auth)) : null;
    }
    return files;
  }
  currentRelay() {
    if (!codexFileIssue(this.homeDir)) return liveRelay(this.homeDir, super.readCredentials()['auth.json']);
  }
  readClientCopies() {
    // Token sharing depends on the raw login, even when provider settings hide it.
    if (fs.existsSync(this.homeDir) && !fs.lstatSync(this.homeDir).isDirectory()) throw new Error('无法安全检查 Codex 登录目录');
    return [super.readCredentials()['auth.json']];
  }
  auxiliaryCredentials() {
    const state = inspectCodexConfig(this.homeDir);
    if (state.blocked) return [];
    const files = super.readCredentials();
    const identity = !state.backupAuth && !state.relayUsesFileKey && this.identityFromBytes(files['auth.json']);
    const relay = !state.recovery && liveRelay(this.homeDir, files['auth.json']);
    const copies: AuxiliaryCredential[] = state.secrets.filter(auth => !relay || relayIdentity(auth) !== relayIdentity(relay.auth))
      .map(auth => ({ source: '原有 Codex API', identity: { id: relayIdentity(auth) },
        files: { 'auth.json': Buffer.from(JSON.stringify(auth)) } }));
    if (identity && (state.recovery || (relay && !relay.usesAuthFile))) copies.push({ source: '原有 Codex 登录', identity, files });
    return copies;
  }
  switchFingerprint() {
    const state = inspectCodexConfig(this.homeDir);
    if (state.blocked) throw new Error(state.blocked);
    const names = ['auth.json', 'config.toml', 'ags-relay-models.json'];
    if (state.profileFile) names.push(state.profileFile);
    return fingerprint(JSON.stringify(names.map(file => {
      const data = readBuffer(path.join(this.homeDir, file));
      return data && fingerprint(data.toString('base64'));
    })));
  }
  readSwitchableCredentials() {
    const issue = this.switchSupport();
    if (issue) throw new Error(issue);
    return { files: this.readCredentials() };
  }
  createMutationJournal(restoreConfig = false) { return new CodexJournal(restoreConfig); }
  writeCredentials(dir: string, files: CredentialFiles, profile?: string, journal?: LiveMutationJournal): void {
    if (dir !== this.homeDir) return super.writeCredentials(dir, files);
    const issue = this.switchSupport();
    if (issue) throw new Error(issue);
    // A renewal updates only the login. Configuration changes require an explicit switch, API edit or logout.
    if (!journal && files['auth.json'] && !readRelay(files['auth.json'])) {
      const recovery = this.configRecovery();
      if (recovery || this.currentRelay()) throw new Error(recovery || '当前模型服务已变化，请重新核对');
      return super.writeCredentials(dir, files);
    }
    const transaction = journal instanceof CodexJournal ? journal : new CodexJournal();
    transaction.apply(dir, files['auth.json'], () => this.findCodexBinary(), profile);
  }

  subscriptionBilling(bytes: Buffer | null): { expiresAt?: string; monthly?: boolean; anchorDay?: number; plan?: string } | undefined {
    const auth = parseJsonBytes<CodexAuth>(bytes);
    if (!auth || auth.OPENAI_API_KEY) return undefined;
    const id = tokenClaims(auth.tokens?.id_token), access = tokenClaims(auth.tokens?.access_token);
    const idPreferred = id.subscriptionUntil && (!access.subscriptionUntil || id.subscriptionUntil > access.subscriptionUntil ||
      (id.subscriptionUntil === access.subscriptionUntil && (Boolean(id.subscriptionStart) || !access.subscriptionStart)));
    const source = idPreferred ? id : access.subscriptionUntil ? access : (id.plan ? id : access);
    const plan = source.plan ?? id.plan ?? access.plan;
    if (plan === 'free') return { plan: 'free' };
    if (!source.subscriptionUntil) return plan ? { plan } : undefined;
    let monthly = false, anchorDay: number | undefined;
    if (source.subscriptionStart) {
      const [sy, sm, sd] = source.subscriptionStart.split('-').map(Number);
      const [uy, um, ud] = source.subscriptionUntil.split('-').map(Number);
      const span = (Date.UTC(uy, um - 1, ud) - Date.UTC(sy, sm - 1, sd)) / 86400000;
      monthly = span >= 27 && span <= 35;
      if (monthly) {
        const maxUntilDay = new Date(Date.UTC(uy, um, 0)).getUTCDate();
        anchorDay = ud === maxUntilDay && sd > ud ? sd : ud;
      }
    }
    return { expiresAt: source.subscriptionUntil, ...(monthly ? { monthly: true, anchorDay } : {}), ...(plan ? { plan } : {}) };
  }

  subscriptionUntil(bytes: Buffer | null): string | undefined {
    return this.subscriptionBilling(bytes)?.expiresAt;
  }

  identityFromAuth(auth: CodexAuth | null): Identity | undefined {
    if (auth?.auth_mode === 'ags_relay') return { id: relayIdentity(relayAuth(auth)) };
    if (typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) return { id: fingerprint(auth.OPENAI_API_KEY) };
    const { tokens, email, sub, accountId, jwtAccountId } = codexAuthClaims(auth);
    if (typeof tokens?.access_token !== 'string' || !tokens.access_token || typeof tokens?.refresh_token !== 'string' || !tokens.refresh_token) return undefined;
    const workspace = accountId || jwtAccountId;
    // A workspace ID alone cannot distinguish its different members.
    const user = sub || email?.toLowerCase();
    const id = user ? [workspace, user].filter(Boolean).join(':') : undefined;
    return { id: id || fingerprint(`${workspace || ''}:${tokens.refresh_token}`), email };
  }

  validateReplacement(files: CredentialFiles): string | undefined {
    const auth = parseJsonBytes<CodexAuth>(files[this.authFiles[0]]);
    if (auth && !auth.OPENAI_API_KEY && codexAuthClaims(auth).conflict) {
      return '凭据与登记用户或工作区的声明冲突，已保留原凭据';
    }
  }

  sameRefreshedIdentity(before: CodexAuth | null, after: CodexAuth | null): boolean {
    if (!this.identityFromAuth(before) || !this.identityFromAuth(after)) return false;
    const a = codexAuthClaims(before), b = codexAuthClaims(after);
    if (a.conflict || b.conflict || differentEmail(a.email, b.email)) return false;
    const workspaceA = a.accountId || a.jwtAccountId || '';
    const workspaceB = b.accountId || b.jwtAccountId || '';
    if (workspaceA !== workspaceB) return false;
    if (a.sub) return a.sub === b.sub;
    return Boolean(a.email && b.email && !differentEmail(a.email, b.email));
  }

  canRecoverQuotaRotation(original: Buffer, output: Buffer, registeredEmail?: string): boolean {
    const before = parseJsonBytes<CodexAuth>(original), after = parseJsonBytes<CodexAuth>(output);
    if (before?.OPENAI_API_KEY || after?.OPENAI_API_KEY || !this.sameRefreshedIdentity(before, after)) return false;
    const claims = codexAuthClaims(after), issued = claims.tokens, previous = before?.tokens;
    const expectedEmail = registeredEmail || codexAuthClaims(before).email;
    return Boolean(issued?.access_token && issued.refresh_token && previous &&
      (!expectedEmail || (claims.email && !differentEmail(expectedEmail, claims.email))));
  }

  missingRuntimeMessage(fallback: string): string {
    return (process.platform === 'win32' && missingWindowsCodexRuntime()) || fallback;
  }
  findCodexBinary(appDirs = [
    '/Applications/Codex.app', '/Applications/ChatGPT.app',
    path.join(os.homedir(), 'Applications/Codex.app'), path.join(os.homedir(), 'Applications/ChatGPT.app'),
  ]): string | undefined {
    if (process.platform === 'win32') return findWindowsCodexBinary();
    const candidates = [
      ...appDirs.flatMap(dir => [
        path.join(dir, 'Contents/Resources/codex'),
        path.join(dir, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
      ]),
      ...((process.env.PATH || '').split(path.delimiter).map(p => path.join(p, 'codex'))),
      '/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(os.homedir(), '.local/bin/codex'),
    ];
    return candidates.find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } });
  }

  // Protocol: https://developers.openai.com/codex/app-server#initialization
  queryLiveRpc(home: string, allowRefresh = true, forceRefresh = false, accountOnly = false): Promise<{ account?: Account | null; rates?: RateResponse }> {
    const bin = this.findCodexBinary();
    if (!bin) return Promise.reject(new Error(this.missingRuntimeMessage('未找到 Codex CLI')));
    return new Promise((resolve, reject) => {
      let refreshAttempted = false;
      let refreshFailure: CodexQueryError | undefined;
      let stderrTail = '';
      const observeRefreshLog = (line: string) => {
        const marker = /failed to refresh token|(?:refresh|access) token could not be refreshed/i.exec(errorHeader(line));
        if (!marker) return;
        const error = queryError('refresh-log', marker.input.slice(marker.index), allowRefresh);
        if (error.authFailure || !error.unknown) refreshFailure = error;
      };
      let account: Account | null | undefined;
      let outcome: { error?: Error; rates?: RateResponse } | undefined;
      let spawned = false;
      const disconnected = new Error(networkGuidance);
      const finish = (error?: Error, rates?: RateResponse) => {
        if (outcome) return;
        outcome = { error, rates };
        clearTimeout(timer);
        server.stop();
      };
      const refreshLogin = () => {
        if (!allowRefresh || refreshAttempted || refreshFailure) return false;
        refreshAttempted = true;
        account = undefined;
        server.send({ method: 'account/read', id: 3, params: { refreshToken: true } });
        return true;
      };
      const server = startCodexProcess(bin, home, {
        onSpawn() { spawned = true; stepDiagnostic('query-start'); },
        onError: kind => finish(kind === 'start' ? new Error('无法启动 Codex CLI') : disconnected),
        onClose() {
          if (spawned) stepDiagnostic('query-end');
          clearTimeout(timer);
          observeRefreshLog(stderrTail);
          // stdout and stderr can finish in either order. A successful account read supersedes earlier log lines.
          const error = outcome?.error;
          const inconclusive = !outcome || error === disconnected || (error instanceof CodexQueryError && (error.authFailure || error.unknown));
          if (refreshFailure && inconclusive && !(refreshAttempted && account)) reject(refreshFailure);
          else if (!outcome) reject(new Error('Codex 查询进程提前退出'));
          else if (outcome.error) reject(outcome.error);
          else resolve({ account, rates: outcome.rates });
        },
        onStderr(chunk) {
          // Some CLI versions return account:null after logging a failed refresh.
          // Retain only a known reason, never the log text or token material.
          const lines = (stderrTail + chunk.toString()).split('\n'); stderrTail = (lines.pop() || '').slice(0, 8192);
          for (const line of lines) observeRefreshLog(line);
        },
        onMessage(msg) {
          if (outcome || ![0, 1, 2, 3].includes(msg.id)) return;
          if (msg.error) {
            const error = queryError(msg.id, msg.error, allowRefresh);
            if (msg.id === 2 && refreshAttempted && account && error.authFailure === 'authentication-rejected') {
              finish(new CodexQueryError('账号已续期，额度接口暂未接受新的访问令牌，请稍后刷新'));
              return;
            }
            if (msg.id !== 0 && error.authFailure === 'authentication-rejected' && refreshLogin()) return;
            finish(error);
          } else if (msg.id === 0) {
            server.send({ method: 'initialized' });
            if (forceRefresh && refreshFailure) finish(refreshFailure);
            else if (forceRefresh) refreshLogin();
            else server.send({ method: 'account/read', id: 1, params: { refreshToken: false } });
          } else if (msg.id === 1 || msg.id === 3) {
            account = msg.result?.account;
            if (!account) {
              if (!refreshLogin()) finish(new CodexQueryError('未读取到登录状态，请刷新重试', 'account-unavailable'));
            }
            else if (accountOnly || account.type === 'apiKey') finish();
            else {
              refreshFailure = undefined;
              stderrTail = '';
              server.send({ method: 'account/rateLimits/read', id: 2 });
            }
          } else if (msg.id === 2) finish(undefined, msg.result);
        },
      });
      const timer = setTimeout(() => finish(new CodexQueryError(networkGuidance)), 20000);
      server.send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agent-switcher', version: require('../../package.json').version } } });
    });
  }

  async completeImportedLogin(home: string, token: string) {
    const file = path.join(home, 'auth.json');
    // Codex expects an account_id field even before this private file has an identity.
    // Only the CLI's resulting credentials may supply the actual account ID.
    atomicWrite(file, JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens: {
      account_id: '', id_token: minimalIdToken({}), access_token: '', refresh_token: token,
    } }));
    let plan: string | undefined, failure: unknown;
    try { plan = (await this.queryLiveRpc(home, true, true, true)).account?.planType; }
    catch (error) { failure = error; }
    const output = parseJsonBytes<CodexAuth>(readBuffer(file));
    const claims = codexAuthClaims(output);
    // Workspace discovery can fail after the CLI already persisted the renewed login.
    if (output?.tokens?.access_token && claims.jwtAccountId && !claims.accountId && !claims.conflict) {
      output.tokens.account_id = claims.jwtAccountId;
      atomicWrite(file, JSON.stringify(output));
    }
    if (failure && !output?.tokens?.access_token) throw failure;
    return plan || this.subscriptionBilling(readBuffer(file))?.plan;
  }

  // The RPC receives only a private copy. The caller commits a rotation under the store lock.
  async queryCredential(original: Buffer | null, options: QueryOptions = {}): Promise<CredentialQuery> {
    const auth = parseJsonBytes<CodexAuth>(original);
    const identity = this.identityFromAuth(auth);
    const config = inspectCodexConfig(this.homeDir);
    const backendIssue = config.blocked || (config.unknownStorage ? config.recovery : undefined);
    if (backendIssue) stepDiagnostic('storage-unavailable');
    if (!identity || !original) return { status: { available: false, state: backendIssue ? 'unsupported' : 'signed-out',
      extra: backendIssue || '未找到文件凭据；Keychain 登录暂不支持' } };
    const account = options.expectedEmail?.trim() || identity.email || 'API / OAuth 账号';
    const checkedAt = new Date().toISOString();
    if (auth?.auth_mode === 'ags_relay') return { status: { available: true, account: 'API', state: 'unsupported', checkedAt } };
    if (auth?.OPENAI_API_KEY) return { status: { available: true, account: 'API Key', state: 'unsupported', extra: 'API Key 不提供订阅额度', checkedAt } };
    // Without a known live backend we cannot prove a saved token belongs to a separate login.
    const allowRefresh = !backendIssue && options.allowRefresh !== false;
    const claims = codexAuthClaims(auth);
    if (claims.conflict || differentEmail(claims.email, options.expectedEmail)) {
      return { status: { available: true, account, state: 'error', extra: 'Codex 凭据与登记身份或工作区冲突，已保留原凭据', checkedAt } };
    }
    const accessExp = jwtInfo(auth?.tokens?.access_token).exp;
    const remainingMs = typeof accessExp === 'number' && Number.isFinite(accessExp) ? accessExp * 1000 - Date.now() : undefined;
    if (remainingMs !== undefined) stepDiagnostic(remainingMs <= 0 ? 'access-expired' : 'access-valid');
    if (!allowRefresh && remainingMs !== undefined && remainingMs <= 30_000) {
      return {
        waitingForClient: !backendIssue,
        status: {
          available: true, account, state: 'unverified', authExpired: false, checkedAt,
          unverifiedReason: backendIssue ? 'sources-unknown' : 'client-renewal',
          extra: backendIssue || '客户端正在运行且访问令牌待续期，请稍后或关闭客户端后刷新',
        },
      };
    }
    const canRotate = allowRefresh && (remainingMs === undefined || remainingMs <= 60_000 || !!options.renewRejectedBearer);
    if (allowRefresh && !canRotate) stepDiagnostic('read-only');
    const temp = createTemporaryCredentials('quota');
    const authPath = path.join(temp, 'auth.json');
    let mayHaveRotated = false;
    try {
      if (canRotate) {
        atomicWrite(authPath, original);
        markTemporaryCredentialsPending(temp, identity.id, auth?.tokens?.refresh_token, original);
        mayHaveRotated = true;
      } else {
        const nonRotating = Buffer.from(JSON.stringify({
          auth_mode: 'chatgpt', last_refresh: checkedAt,
          tokens: {
            access_token: claims.tokens!.access_token, account_id: claims.accountId || claims.jwtAccountId,
            // Older imports may omit the ID token required by the CLI's file parser.
            id_token: claims.tokens?.id_token || minimalIdToken({ sub: claims.sub, email: claims.email }),
            refresh_token: 'ags-refresh-disabled',
          },
        }));
        atomicWrite(authPath, nonRotating);
      }
      let status: StatusResult;
      let rpcEmail: string | undefined, wrongAccount = false;
      try {
        const live = await this.queryLiveRpc(temp, canRotate, canRotate && options.renewRejectedBearer);
        rpcEmail = live.account?.email;
        wrongAccount = Boolean(live.account?.type && live.account.type !== 'chatgpt') || differentEmail(rpcEmail, claims.email || options.expectedEmail);
        if (wrongAccount) throw new Error('Codex 返回的用户与登记身份不符，已忽略本次额度');
        const quota = live.rates ? parseQuota(live.rates) : undefined;
        status = {
          available: true, account,
          plan: quota?.plan && quota.plan !== 'unknown' ? quota.plan : live.account?.planType,
          quota, state: quota ? 'ok' : 'unsupported', authExpired: false, checkedAt,
          fetchedAt: quota ? checkedAt : undefined, extra: quota ? undefined : '此账号未返回额度数据',
        };
      } catch (error) {
        const message = (error as Error).message;
        const authFailure = error instanceof CodexQueryError ? error.authFailure : codexAuthFailure(message);
        const restricted = !backendIssue && message.startsWith('账号暂无可用订阅或工作区受限');
        if (!canRotate) {
          const rejected = authFailure === 'authentication-rejected' || authFailure === 'account-unavailable';
          if (allowRefresh && options.reportRejectedBearer && rejected) {
            throw new QuotaBearerRejected('访问令牌暂不可用，等待客户端续期后刷新');
          }
          const extra = !backendIssue && !allowRefresh && rejected ? liveAuthRejected
            : backendIssue || (restricted ? message : await appendOpenAiOutageNote(message));
          status = {
            available: true, account, state: 'error', authExpired: false, checkedAt,
            ...(restricted ? { accessRestricted: true } : {}),
            ...(!backendIssue && !allowRefresh && rejected ? { authFailure, extra } : { extra }),
          };
        } else {
          const expired = !!authFailure?.startsWith('refresh-');
          const extra = expired || restricted ? message : await appendOpenAiOutageNote(message);
          status = { available: true, account, state: expired ? 'expired' : 'error', authExpired: expired,
            ...(restricted ? { accessRestricted: true } : {}), extra, authFailure, checkedAt };
        }
      }
      if (!canRotate) return { status };
      const updated = readBuffer(authPath);
      if (updated && !original.equals(updated)) {
        const updatedAuth = parseJsonBytes<CodexAuth>(updated);
        const refreshed = codexAuthClaims(updatedAuth);
        if (wrongAccount || differentEmail(rpcEmail, refreshed.email) || !this.canRecoverQuotaRotation(original, updated, options.expectedEmail)) {
          quarantineCodexQuota(temp);
          const consumed = consumedRotation(auth, updatedAuth, account, checkedAt, temp);
          if (consumed) return consumed;
          throw new CredentialChangedError();
        }
        return { status, rotated: updated, temporaryDirectory: temp };
      }
      releaseTemporaryCredentials(temp);
      return { status };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('额度查询未完成');
      if (mayHaveRotated) failure.message += `；临时凭据已保留在 ${temp}`;
      throw failure;
    } finally {
      if (!mayHaveRotated) releaseTemporaryCredentials(temp);
    }
  }
}
export const codexAgent = new CodexAgent();
