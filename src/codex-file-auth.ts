import fs from 'node:fs';
import path from 'node:path';
import { parse, TomlError } from 'smol-toml';
import { readRegularFile } from './private-files';
import { parseJsonBytes } from './utils';
import { normalizeRelayBaseUrl, relayAuth, relayIdentity, type RelayAuth } from './codex-relay';

type Layer = Record<string, unknown>;
const table = (v: unknown): v is Layer => !!v && typeof v === 'object' && !Array.isArray(v);
const builtins = new Set(['ollama','lmstudio','amazon-bedrock','Amazon Bedrock','amazon-bedrock-runtime','Amazon Bedrock Runtime','gcp','Google Cloud Vertex AI']);
const loginKeys = ['forced_login_method', 'forced_chatgpt_workspace_id'];
const routing = ['model_provider', 'model_providers', 'chatgpt_base_url', 'openai_base_url', 'cli_auth_credentials_store', ...loginKeys];
const systemRoot = () => process.platform === 'win32' ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'OpenAI', 'Codex') : '/etc/codex';

function config(dir: string, file: string): Layer {
  return parse(readRegularFile(path.join(dir, file))?.toString() ?? '');
}
function checkPath(file: string, directory = false) {
  try {
    const stat = fs.lstatSync(file);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error();
    fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
function addressOverrides(layer: Layer) {
  const keys = [];
  if (layer.chatgpt_base_url !== undefined && layer.chatgpt_base_url !== 'https://chatgpt.com/backend-api' && layer.chatgpt_base_url !== 'https://chatgpt.com/backend-api/') keys.push('chatgpt_base_url');
  if (layer.openai_base_url !== undefined && layer.openai_base_url !== 'https://api.openai.com/v1' && layer.openai_base_url !== 'https://api.openai.com/v1/') keys.push('openai_base_url');
  return keys;
}
function policyIssue(layer: Layer) {
  if (['allowed_login_methods','allowed_chatgpt_workspaces', ...loginKeys].some(k => k in layer)) return 'Codex 配置限制了登录方式或工作区，请在官方客户端管理账号';
  if (layer.cli_auth_credentials_store !== undefined && layer.cli_auth_credentials_store !== 'file') return 'Codex 管理策略未使用文件凭据存储';
  if (layer.profile !== undefined || (layer.model_provider !== undefined && layer.model_provider !== 'openai') ||
      addressOverrides(layer).length || (table(layer.model_providers) && 'openai' in layer.model_providers)) return 'Codex 系统或管理策略指定了模型服务，请先核对配置';
}

export interface CodexConfig {
  blocked?: string;
  recovery?: string;
  idleNotice?: string;
  unknownStorage?: boolean;
  profileFile?: string;
  broken?: string;
  provider?: unknown;
  drop: Set<string>;
  secrets: RelayAuth[];
  backupConfig?: boolean;
  backupAuth?: boolean;
  relayUsesFileKey?: boolean;
}

// A cleared login is disposable. Preserve partial and unfamiliar credentials verbatim.
function needsAuthBackup(auth: unknown) {
  if (!table(auth)) return true;
  const text = (value: unknown) => typeof value === 'string' && !!value.trim();
  const tokens = auth.tokens;
  if (text(auth.OPENAI_API_KEY) || (table(tokens) && text(tokens.access_token) && text(tokens.refresh_token))) return false;
  const empty = (value: unknown) => value == null || value === '';
  return Object.entries(auth).some(([key, value]) => {
    if (key === 'auth_mode' || key === 'last_refresh') return false;
    if (key === 'tokens' && table(value)) return Object.values(value).some(v => !empty(v));
    return !empty(value);
  });
}

// Only the user layer can be repaired. The same checks run against the proposed file before publication.
export function inspectCodexConfig(home: string, isolated = false, system = systemRoot(), proposed?: string): CodexConfig {
  const state: CodexConfig = { drop: new Set(), secrets: [] };
  try {
    if (!isolated) {
      if (process.env.OPENAI_FEDERATION_RULE_ID !== undefined || process.env.OPENAI_IDENTITY_TOKEN_FILE !== undefined ||
          process.env.CODEX_ACCESS_TOKEN?.trim()) return { ...state, blocked: 'Codex 检测到环境变量认证，无法用本地文件确认或切换当前账号' };
      checkPath(home, true);
      for (const file of ['config.toml','auth.json','ags-relay-models.json']) checkPath(path.join(home, file));
    }
    const defaults = config(system,'config.toml');
    const enforced = [config(system,'requirements.toml'), config(home,'requirements.toml'),
      config(home,'managed_config.toml'), config(system,'managed_config.toml')];
    for (const layer of [defaults, ...enforced]) {
      const blocked = policyIssue(layer);
      if (blocked) return { ...state, blocked };
    }
    if (isolated) return state;
    const readUser = (file: string): Layer => {
      try { return file === 'config.toml' && proposed !== undefined ? parse(proposed) : config(home,file); }
      catch (error) {
        if (!(error instanceof TomlError)) throw error;
        state.broken = file;
        return {};
      }
    };
    const user = readUser('config.toml');
    const name = user.profile;
    let profile: Layer = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || !/^[\p{L}\p{N}_.-]+$/u.test(name)) state.drop.add('profile');
      else {
        state.profileFile = name + '.config.toml';
        for (const layer of [defaults, ...enforced]) {
          const inherited = table(layer.profiles) && layer.profiles[name];
          if (table(inherited) && routing.some(k => k in inherited)) return { ...state, blocked: 'Codex 系统档案指定了登录或模型服务，请先核对配置' };
        }
        const legacy = table(user.profiles) ? user.profiles[name] : undefined;
        profile = { ...(table(legacy) ? legacy : {}), ...readUser(state.profileFile) };
        if (state.broken) checkPath(path.join(home, state.profileFile));
        if (state.broken || routing.some(k => k in profile)) state.drop.add('profile');
      }
    }
    const store = profile.cli_auth_credentials_store ?? user.cli_auth_credentials_store;
    if (user.cli_auth_credentials_store !== undefined && user.cli_auth_credentials_store !== 'file') state.drop.add('cli_auth_credentials_store');
    state.unknownStorage = !!state.broken || (store !== undefined && store !== 'file');
    for (const key of [...loginKeys, ...addressOverrides(user)]) if (key in user) state.drop.add(key);
    const providers = table(user.model_providers) ? user.model_providers : {};
    if ('openai' in providers) state.drop.add('openai');
    const id = user.model_provider;
    state.provider = id;
    if (id !== undefined && id !== 'openai' && enforced.some(layer => layer.model_provider === 'openai')) {
      return { ...state, blocked: 'Codex 管理策略固定使用官方模型服务，请先核对配置' };
    }
    if (typeof id === 'string' && id !== 'openai' && [defaults, ...enforced].some(layer =>
      table(layer.model_providers) && id in layer.model_providers)) {
      return { ...state, blocked: 'Codex 系统配置定义了同名模型服务，请先核对配置' };
    }
    const builtin = typeof id === 'string' && builtins.has(id);
    if (id !== undefined && id !== 'openai') {
      const def = typeof id === 'string' && providers[id];
      try {
        if (builtin || !id || !table(def)) throw new Error();
        normalizeRelayBaseUrl(def.base_url as string);
        const token = def.experimental_bearer_token;
        if (token !== undefined && (typeof token !== 'string' || !token.trim() || /\p{Cc}/u.test(token))) throw new Error();
      } catch { state.drop.add('model_provider'); }
    }
    // AGS-owned tables are removed on switch. Never silently discard an embedded key.
    for (const [key, def] of Object.entries(providers)) {
      if (!(key === 'openai' || key.startsWith('ags_')) || !table(def) || !def.experimental_bearer_token) continue;
      try { state.secrets.push(relayAuth({ base_url: def.base_url as string, api_key: def.experimental_bearer_token as string })); }
      catch { state.backupConfig = true; }
    }
    if (state.drop.size || state.broken || state.backupConfig) {
      const bytes = readRegularFile(path.join(home, 'auth.json'));
      const login = parseJsonBytes<Layer>(bytes);
      state.backupAuth = !!bytes?.length && needsAuthBackup(login);
      // Resolve the active provider before removing the profile override. Never borrow an env_key.
      const selected = profile.model_provider ?? id;
      if (typeof selected === 'string' && selected !== 'openai' && !builtins.has(selected)) {
        const base = providers[selected];
        const override = table(profile.model_providers) && profile.model_providers[selected];
        const def = { ...(table(base) ? base : {}), ...(table(override) ? override : {}) };
        const fileKey = login?.OPENAI_API_KEY;
        const key = def.experimental_bearer_token || (!def.env_key && fileKey);
        if (typeof key === 'string' && typeof def.base_url === 'string') {
          try {
            const relay = relayAuth({ base_url: def.base_url, api_key: key });
            if (!state.secrets.some(item => relayIdentity(item) === relayIdentity(relay))) state.secrets.push(relay);
            state.relayUsesFileKey = key === fileKey;
          } catch { /* Invalid routes cannot be saved as a usable relay. Keep the original file login. */ }
        }
      }
      const reason = builtin ? '当前使用 Codex 内置模型服务' : state.broken ? '当前 Codex 配置文件（TOML）无法解析' :
        state.drop.has('model_provider') ? '当前模型服务配置不完整或无效' :
        state.drop.has('profile') ? '当前配置档案影响登录或服务选择' : '当前 Codex 配置需要调整';
      state.idleNotice = `${reason}，点击下方任意项「切换」即可自动备份并恢复官方配置`;
      state.recovery = [
        `${builtin ? '当前使用 Codex 内置模型服务' : state.drop.has('model_provider') ? '当前模型服务配置不完整或无效' :
          state.drop.has('profile') ? '当前配置档案影响登录或服务选择' : '当前 Codex 配置需要调整'}。`,
        '将恢复默认服务设置，再应用所选账号。',
        (state.unknownStorage || state.drop.has('cli_auth_credentials_store')) && '切换后使用文件凭据，原钥匙串登录不会删除。',
        state.broken && 'TOML 无法解析，将先备份损坏文件为 .bak，再重建配置。',
        state.backupAuth && '无法识别原登录，将先私密备份为 auth.json.bak。',
        state.backupConfig && '无法识别的服务密钥将保留在配置备份 .bak 中。',
      ].filter(Boolean).join('');
    }
    return state;
  } catch {
    return { ...state, blocked: '无法安全读写 Codex 配置，请检查文件权限、符号链接和系统 TOML 配置' };
  }
}

export function codexFileIssue(home: string, isolated = false, system?: string) {
  const state = inspectCodexConfig(home, isolated, system);
  return state.blocked || state.recovery;
}
