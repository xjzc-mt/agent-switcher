import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentMetadata } from './metadata';
import { BaseAgent, type AccountManagement, type CredentialFiles, type Identity, type LiveMutationJournal } from './base';
import {
  cleanClaudeModels, displayRelayHost, normalizeRelayBaseUrl, readRelay, relayAuth, relayIdentity, relayProviderId,
  type RelayAuth,
} from '../codex-relay';
import { recordClaudeRelayActivation } from '../claude-relay-usage';
import { hasUnsafeParent, readRegularFile, replacePrivateFile } from '../private-files';
import { sharedCliSessions } from '../temporary-credentials';
import { ensureDir, fingerprint, parseJsonBytes } from '../utils';

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const MANAGED_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function claudeHomeDir(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.claude');
}

function onboardingFile(homeDir: string): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim()
    ? path.join(homeDir, '.claude.json')
    : path.join(os.homedir(), '.claude.json');
}

export type LiveClaudeRelay = { auth: RelayAuth; provider: string; name: string };

type ClaudeConfigInspection = {
  blocked?: string;
  recovery?: string;
  corrupted?: boolean;
  settings?: Record<string, unknown>;
  relay?: LiveClaudeRelay;
};

function directoryIssue(homeDir: string): string | undefined {
  try {
    const userHome = os.homedir();
    const rootBoundary = homeDir.startsWith(userHome + path.sep) || homeDir === userHome ? userHome : path.dirname(homeDir);
    if (hasUnsafeParent(path.join(homeDir, 'settings.json'), rootBoundary)) {
      return 'Claude Code 配置目录包含符号链接，请先在本地修复后再操作';
    }
    const dirStat = fs.lstatSync(homeDir, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isDirectory()) return 'Claude Code 配置路径不是目录，请先在本地修复';
    const fileStat = fs.lstatSync(path.join(homeDir, 'settings.json'), { throwIfNoEntry: false });
    if (fileStat?.isSymbolicLink()) return '~/.claude/settings.json 是符号链接，已停止写入以保护本机配置';
    if (fileStat && !fileStat.isFile()) return '~/.claude/settings.json 不是普通文件，请先核对本机配置';
    return undefined;
  } catch {
    return '无法安全检查 Claude Code 配置目录';
  }
}

export function inspectClaudeConfig(homeDir = claudeHomeDir()): ClaudeConfigInspection {
  const blocked = directoryIssue(homeDir);
  if (blocked) return { blocked };
  const settingsPath = path.join(homeDir, 'settings.json');
  const raw = readRegularFile(settingsPath);
  if (!raw) return {};
  if (!raw.toString('utf8').trim()) return { settings: {} };
  const parsed = parseJsonBytes<unknown>(raw);
  if (!isRecord(parsed)) {
    return {
      corrupted: true,
      recovery: '检测到 Claude Code 配置文件 settings.json 语法损坏；确认后将在原目录私密备份为 .bak 并写入所选 API 配置',
    };
  }
  if (parsed.env !== undefined && !isRecord(parsed.env)) {
    return {
      settings: parsed,
      recovery: '检测到 Claude Code 配置文件 settings.json 的 env 字段异常；确认后将修复 env 并写入所选 API 配置',
    };
  }
  const env = isRecord(parsed.env) ? parsed.env : undefined;
  const rawUrl = typeof env?.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL.trim() : '';
  const rawToken = typeof env?.ANTHROPIC_AUTH_TOKEN === 'string' ? env.ANTHROPIC_AUTH_TOKEN.trim() : '';
  const rawKey = typeof env?.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY.trim() : '';
  const hasManagedModel = Boolean(env && (env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_HAIKU_MODEL ||
    env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_DEFAULT_OPUS_MODEL));
  if (!rawUrl && !rawToken && !rawKey) {
    return { settings: parsed };
  }
  let baseUrl = DEFAULT_ANTHROPIC_BASE_URL;
  if (rawUrl) {
    try { baseUrl = normalizeRelayBaseUrl(rawUrl); }
    catch {
      return {
        settings: parsed,
        recovery: '检测到 Claude Code 配置文件中的 ANTHROPIC_BASE_URL 格式异常；确认后将更新为所选 API 配置',
      };
    }
  }
  const apiKey = rawToken || rawKey;
  if (apiKey && /\p{Cc}/u.test(apiKey)) {
    return {
      settings: parsed,
      recovery: '检测到 Claude Code 配置文件中的接口密钥含非法字符；确认后将更新为所选 API 配置',
    };
  }
  const claudeModels = cleanClaudeModels({
    model: env?.ANTHROPIC_MODEL,
    haiku: env?.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    sonnet: env?.ANTHROPIC_DEFAULT_SONNET_MODEL,
    opus: env?.ANTHROPIC_DEFAULT_OPUS_MODEL,
  });
  const auth: RelayAuth = {
    auth_mode: 'ags_relay',
    base_url: baseUrl,
    api_key: apiKey,
    starred_models: [],
    ...(claudeModels ? { claude_models: claudeModels } : hasManagedModel ? {} : {}),
  };
  const provider = apiKey ? relayProviderId(auth) : 'external:' + baseUrl;
  return { settings: parsed, relay: { auth, provider, name: displayRelayHost(baseUrl) } };
}

function backupCorruptedSettings(settingsPath: string, original: Buffer): string {
  let bak = settingsPath + '.bak';
  if (fs.lstatSync(bak, { throwIfNoEntry: false })) {
    bak = `${settingsPath}.${Date.now()}.bak`;
  }
  replacePrivateFile(bak, original);
  return bak;
}

function ensureOnboardingFlag(homeDir: string): { path: string; previous: Buffer | null; written: Buffer } | undefined {
  const file = onboardingFile(homeDir);
  try {
    const rootBoundary = path.dirname(file);
    if (hasUnsafeParent(file, rootBoundary)) return undefined;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) return undefined;
    const previous = stat ? readRegularFile(file) : null;
    let obj: Record<string, unknown> = {};
    if (previous && previous.toString('utf8').trim()) {
      const parsed = parseJsonBytes<unknown>(previous);
      if (!isRecord(parsed)) return undefined;
      if (parsed.hasCompletedOnboarding === true) return undefined;
      obj = { ...parsed };
    }
    obj.hasCompletedOnboarding = true;
    const written = Buffer.from(JSON.stringify(obj, null, 2) + '\n');
    ensureDir(path.dirname(file));
    replacePrivateFile(file, written);
    return { path: file, previous, written };
  } catch {
    return undefined;
  }
}

class ClaudeJournal implements LiveMutationJournal {
  private mutated = false;
  private settingsPath = '';
  private previousSettings: Buffer | null = null;
  private writtenSettings: Buffer | null = null;
  private backupCreated: string | undefined;
  private onboardingMutation: { path: string; previous: Buffer | null; written: Buffer } | undefined;

  constructor(private readonly allowRecovery = false) {}

  hasMutations(): boolean { return this.mutated; }

  apply(homeDir: string, authBytes: Buffer | null): void {
    const state = inspectClaudeConfig(homeDir);
    if (state.blocked) throw new Error(state.blocked);
    if (state.recovery && authBytes !== null && !this.allowRecovery) throw new Error(state.recovery);

    const settingsPath = path.join(homeDir, 'settings.json');
    const previous = readRegularFile(settingsPath);
    if (!this.mutated) {
      this.settingsPath = settingsPath;
      this.previousSettings = previous;
      this.mutated = true;
    }

    let baseSettings: Record<string, unknown> = {};
    if (previous && previous.toString('utf8').trim()) {
      const parsed = parseJsonBytes<unknown>(previous);
      if (isRecord(parsed)) {
        baseSettings = { ...parsed };
      } else if (this.allowRecovery) {
        this.backupCreated = backupCorruptedSettings(settingsPath, previous);
        baseSettings = {};
      } else {
        throw new Error(state.recovery || 'Claude Code 配置文件格式异常');
      }
    }

    const prevEnv = isRecord(baseSettings.env) ? { ...baseSettings.env } : {};
    if (authBytes === null) {
      for (const key of MANAGED_ENV_KEYS) delete prevEnv[key];
      if (Object.keys(prevEnv).length) baseSettings.env = prevEnv;
      else delete baseSettings.env;
      ensureDir(homeDir);
      const nextBytes = Buffer.from(JSON.stringify(baseSettings, null, 2) + '\n');
      replacePrivateFile(settingsPath, nextBytes);
      this.writtenSettings = nextBytes;
      recordClaudeRelayActivation(homeDir, null);
      return;
    }

    const relay = readRelay(authBytes);
    if (!relay) throw new Error('暂不支持写入非 API 类型的 Claude Code 凭据');
    const officialHost = new URL(relay.base_url).hostname.toLowerCase() === 'api.anthropic.com';
    prevEnv.ANTHROPIC_BASE_URL = relay.base_url;
    if (officialHost) {
      prevEnv.ANTHROPIC_API_KEY = relay.api_key;
      delete prevEnv.ANTHROPIC_AUTH_TOKEN;
    } else {
      prevEnv.ANTHROPIC_AUTH_TOKEN = relay.api_key;
      delete prevEnv.ANTHROPIC_API_KEY;
    }
    const slots = relay.claude_models;
    const slotPairs: Array<[keyof NonNullable<RelayAuth['claude_models']>, string]> = [
      ['model', 'ANTHROPIC_MODEL'],
      ['haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
      ['sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
      ['opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
    ];
    for (const [slot, envKey] of slotPairs) {
      const val = slots?.[slot];
      if (val) prevEnv[envKey] = val;
      else delete prevEnv[envKey];
    }
    baseSettings.env = prevEnv;
    ensureDir(homeDir);
    const nextBytes = Buffer.from(JSON.stringify(baseSettings, null, 2) + '\n');
    replacePrivateFile(settingsPath, nextBytes);
    this.writtenSettings = nextBytes;
    if (!this.onboardingMutation) {
      this.onboardingMutation = ensureOnboardingFlag(homeDir);
    }
    recordClaudeRelayActivation(homeDir, relayProviderId(relay));
  }

  restore(): void {
    if (!this.mutated || !this.settingsPath) return;
    try {
      const current = readRegularFile(this.settingsPath);
      if (!this.writtenSettings || (current && Buffer.compare(current, this.writtenSettings) === 0)) {
        if (this.previousSettings === null) fs.rmSync(this.settingsPath, { force: true });
        else replacePrivateFile(this.settingsPath, this.previousSettings);
        if (this.backupCreated) fs.rmSync(this.backupCreated, { force: true });
      }
      if (this.onboardingMutation) {
        const curOnb = readRegularFile(this.onboardingMutation.path);
        if (curOnb && Buffer.compare(curOnb, this.onboardingMutation.written) === 0) {
          if (this.onboardingMutation.previous === null) fs.rmSync(this.onboardingMutation.path, { force: true });
          else replacePrivateFile(this.onboardingMutation.path, this.onboardingMutation.previous);
        }
      }
    } catch { /* Best-effort rollback on external interference. */ }
  }
}

export async function runningClaudeCliSessions(): Promise<number[]> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
  try {
    return sharedCliSessions(new Set(), command => ['claude', 'claude-code'].includes(path.basename(command).toLowerCase()));
  } catch {
    return [];
  }
}

export class ClaudeAgent extends BaseAgent {
  readonly id = 'claude';
  readonly label = agentMetadata.claude.label;
  get homeDir() { return claudeHomeDir(); }
  readonly authFiles = [agentMetadata.claude.credential];

  get usesCredentialRevisions() { return true; }

  async sharedSessionIssue(): Promise<string | undefined> {
    // Static API keys in ~/.claude/settings.json do not rotate; live terminal sessions never corrupt pool credentials.
    return undefined;
  }

  clientLogoutIssue(): string | undefined {
    const state = inspectClaudeConfig(this.homeDir);
    if (state.blocked) return state.blocked;
    if (state.recovery) return state.recovery;
    if (!state.relay?.auth.api_key) return '当前未检测到受管 Claude Code API 配置';
    return undefined;
  }

  switchSupport(): string | undefined {
    return inspectClaudeConfig(this.homeDir).blocked;
  }

  configRecovery(): string | undefined {
    return inspectClaudeConfig(this.homeDir).recovery;
  }

  management(): AccountManagement {
    const state = inspectClaudeConfig(this.homeDir);
    return {
      quota: true,
      storage: state.blocked ? 'unknown' : 'file',
      canSaveCurrent: !(state.blocked || state.recovery),
      isolatedLogin: false,
      notice: state.blocked || state.recovery,
    };
  }

  currentRelay(): LiveClaudeRelay | undefined {
    const state = inspectClaudeConfig(this.homeDir);
    if (state.blocked || state.recovery) return undefined;
    const live = state.relay;
    recordClaudeRelayActivation(this.homeDir, live?.auth.api_key ? live.provider : null);
    return live;
  }

  readCredentials(dir = this.homeDir): CredentialFiles {
    if (dir !== this.homeDir) return super.readCredentials(dir);
    const live = this.currentRelay();
    return { 'auth.json': live?.auth.api_key ? Buffer.from(JSON.stringify(live.auth)) : null };
  }

  readClientCopies(): Array<Buffer | null> {
    return [this.readCredentials()['auth.json']];
  }

  auxiliaryCredentials() {
    return [];
  }

  switchFingerprint(): string | undefined {
    const state = inspectClaudeConfig(this.homeDir);
    if (state.blocked) throw new Error(state.blocked);
    const data = readRegularFile(path.join(this.homeDir, 'settings.json'));
    return fingerprint(JSON.stringify([data ? fingerprint(data.toString('base64')) : null]));
  }

  readSwitchableCredentials(): { files: Record<string, Buffer | null>; corrupted?: boolean } {
    const state = inspectClaudeConfig(this.homeDir);
    if (state.blocked) throw new Error(state.blocked);
    if (state.corrupted) return { files: { 'auth.json': null }, corrupted: true };
    return { files: this.readCredentials() };
  }

  createMutationJournal(restoreConfig = false): LiveMutationJournal {
    return new ClaudeJournal(restoreConfig);
  }

  writeCredentials(dir: string, files: CredentialFiles, _profile?: string, journal?: LiveMutationJournal): void {
    if (dir !== this.homeDir) return super.writeCredentials(dir, files);
    const tx = journal instanceof ClaudeJournal ? journal : new ClaudeJournal();
    tx.apply(dir, files['auth.json']);
  }

  identityFromAuth(auth: object | null): Identity | undefined {
    if (auth && (auth as Partial<RelayAuth>).auth_mode === 'ags_relay') {
      try { return { id: relayIdentity(relayAuth(auth as Partial<RelayAuth>)) }; }
      catch { return undefined; }
    }
    return undefined;
  }

  validateReplacement(files: CredentialFiles): string | undefined {
    if (!readRelay(files[this.authFiles[0]])) {
      return '暂不支持导入 Claude Code 官方账号凭据，请使用 API 接入';
    }
    return undefined;
  }
}

export const claudeAgent = new ClaudeAgent();
