import { relayAuth, relayName } from './codex-relay';
import type { AgentId } from './agents/metadata';
import { validateName } from './store';
import { decodeBase64Json, DuplicateFieldError, parseCredentialJson } from './credential-json';

type ObjectValue = Record<string, unknown>;
export interface CredentialEntry { agent?: AgentId; data?: Buffer; name?: string; error?: string }
const record = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (value: ObjectValue, key: string) => Object.hasOwn(value, key);
const keyName = (key: string) => key.replace(/[_ .-]/g, '').toLowerCase();
const collections = new Set(['accounts', 'profiles', 'sessions', 'users', 'records', 'entries', 'items', 'list']);
const wrappers = new Set(['data', 'result', 'results', 'payload', 'response', 'export', 'credentials', 'credential', 'credentialjson', 'credentialsjson', 'auth', 'authjson', 'authdata', 'oauth', 'oauthtoken', 'oauthcreds', 'session', 'sessionjson', 'tokens', 'token', 'account', 'profile', 'user', 'record', 'entry', 'item', 'detail', 'details', 'info', 'value', ...collections]);
const isWrapperField = (field: string) => wrappers.has(field) || field.endsWith('oauthtoken') || field.endsWith('authjson') || field.endsWith('credentialjson');
const ignored = new Set(['metadata', 'meta', 'settings', 'config', 'configuration', 'stats', 'statistics', 'usage', 'history', 'logs', 'cookies', 'headers', 'cache', 'proto', 'constructor', 'prototype']);
const metadataStringKeys = new Set(['name', 'label', 'nickname', 'displayname', 'profilename', 'remark', 'note', 'notes', 'description', 'title', 'email', 'idtokenemail', 'accountid', 'loginownerid', 'authmode', 'authmethod', 'type', 'platform', 'provider', 'agent', 'tasktype', 'taskid', 'status', 'state', 'errormessage', 'failurereason', 'errmsg', 'scope', 'clientid', 'tokentype', 'expiry', 'expirydate', 'expiresat', 'expireat', 'expired', 'lastrefresh']);
const isEncodedJsonString = (v: unknown): v is string =>
  typeof v === 'string' && (/^[\s\uFEFF]*(?:[\[{]|`{3,}|~{3,}|"[\s\\]*[\[{]|go-keyring-base64:)/.test(v) || Boolean(decodeBase64Json(v)));
const accessKeys = ['access_token', 'accessToken'];
const refreshKeys = ['refresh_token', 'refreshToken', 'rt'];
const idKeys = ['id_token', 'idToken'];
const accountKeys = ['account_id', 'accountId'];
const OPENCODE_AGY_RT = /^(1\/\/(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])[A-Za-z0-9._~+/-]+={0,2})\|[A-Za-z0-9._:-]*(?:\|[A-Za-z0-9._:-]*)?$/;
const unwrapAgyRt = (s?: string) => (s ? s.replace(OPENCODE_AGY_RT, '$1') : undefined);
const isAgyRt = (s?: string) => {
  const rt = unwrapAgyRt(s);
  return !!rt && (/^1\/\/(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])[A-Za-z0-9._~+/-]+={0,2}$/.test(rt) || /^1\/(?!\/)(?=[A-Za-z0-9_-]*[A-Za-z0-9])[A-Za-z0-9_-]{32,}={0,2}$/.test(rt));
};
const isCodexRt = (s?: string) => !!s && /^(?:rt_(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])[A-Za-z0-9._~+/-]+|rt\.[A-Za-z0-9]{1,8}\.(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])[A-Za-z0-9._~+/-]+|rt-\d{1,4}-(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])[A-Za-z0-9._~+/-]+|rt-(?![a-z]+(?:-[a-z]+)*$)(?=[A-Za-z0-9._~+/-]*[A-Z0-9_])[A-Za-z0-9._~+/-]{20,})={0,2}$/.test(s);

/** Aliases must agree. In particular, never silently choose between two token generations. */
function stringField(value: ObjectValue, keys: string[], required = false): string | undefined {
  const fields = keys.filter(key => own(value, key) && value[key] != null && value[key] !== '');
  if (fields.some(key => typeof value[key] !== 'string')) throw new Error('凭据字段类型不正确');
  const strings = fields.map(key => value[key] as string).filter(field => field.trim());
  if (new Set(strings).size > 1) throw new Error('同一项包含冲突的凭据字段，请检查后重新导入');
  if (required && !strings.length) throw new Error('凭据不完整，缺少登录所需的 Token');
  return strings[0];
}
function nameOf(value: ObjectValue): string | undefined {
  for (const key of ['name', 'label', 'displayName', 'display_name', 'profileName', 'profile_name', 'nickname', 'profile']) {
    const name = safeName(value[key]);
    if (name) return name;
  }
  const remark = safeName(value.remark);
  if (remark && !/^(?:\d{1,4}|\d{9,14}|https?:\/\/\S+)$/i.test(remark) && !isAgyRt(remark) && !isCodexRt(remark)) return remark;
}
function safeName(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return;
  try { validateName(value.trim()); return value.trim(); } catch { return; }
}
function optionalText(value: ObjectValue, keys: string[]): string | undefined {
  return keys.map(key => value[key]).find(field => typeof field === 'string' && field.trim()) as string | undefined;
}
function oauthFields(value: ObjectValue, required = false): ObjectValue {
  return {
    access_token: stringField(value, accessKeys, required), refresh_token: stringField(value, refreshKeys, required),
    id_token: stringField(value, idKeys), account_id: stringField(value, accountKeys), email: optionalText(value, ['email']),
  };
}
function nestedObject(value: unknown): ObjectValue {
  // Exporters sometimes serialize the auth object twice; decoding is bounded.
  for (let i = 0; i < 4 && typeof value === 'string'; i++) {
    value = parseCredentialJson(value);
  }
  if (!record(value)) throw new Error('凭据内容必须是 JSON 对象');
  return value;
}

function tokenContainer(value: unknown): boolean {
  for (let i = 0; i < 4 && typeof value === 'string'; i++) {
    if (!isEncodedJsonString(value)) return false;
    value = parseCredentialJson(value);
  }
  return record(value) && [...accessKeys, ...refreshKeys, ...idKeys, ...accountKeys].some(key => own(value, key));
}

function codexMode(value: ObjectValue, expected: string): string | undefined {
  const mode = stringField(value, ['auth_mode', 'authMode']);
  if (!mode) return undefined;
  if (mode.trim().toLowerCase() !== expected) throw new Error('此登录类型与凭据不一致，暂不支持导入');
  return expected;
}

function codexTokenMetadata(value: ObjectValue): ObjectValue {
  const raw = value.oauth_provenance ?? value.oauthProvenance;
  let provenance: ObjectValue | undefined;
  if (raw != null) {
    const p = nestedObject(raw);
    provenance = { issuer: stringField(p, ['issuer'], true), client_id: stringField(p, ['client_id', 'clientId'], true) };
    if (own(value, 'oauth_provenance') && own(value, 'oauthProvenance') && value.oauthProvenance != null) {
      const alias = nestedObject(value.oauthProvenance);
      if (provenance.issuer !== stringField(alias, ['issuer'], true) || provenance.client_id !== stringField(alias, ['client_id', 'clientId'], true)) throw new Error('同一项包含冲突的 OAuth 来源字段');
    }
  }
  return { oauth_provenance: provenance, login_owner_id: stringField(value, ['login_owner_id', 'loginOwnerId']) };
}

function jwtClaims(token?: string) {
  if (typeof token !== 'string' || !token) return {};
  const parts = (token.startsWith('v1.') ? token.slice(3) : token).split('.');
  if (parts.length !== 3) return {};
  try {
    const info = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (!record(info)) return {};
    const profile = record(info['https://api.openai.com/profile']) ? info['https://api.openai.com/profile'] : undefined;
    const auth = record(info['https://api.openai.com/auth']) ? info['https://api.openai.com/auth'] : undefined;
    const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
    return {
      sub: text(info.sub),
      member: auth ? text(auth.user_id) || text(auth.chatgpt_user_id) : undefined,
      email: text(info.email) || (profile ? text(profile.email) : undefined),
      workspace: auth ? text(auth.chatgpt_account_id) : undefined,
      plan: auth ? text(auth.chatgpt_plan_type)?.toLowerCase() : undefined,
    };
  } catch { return {}; }
}

function minimalIdToken(payload: ObjectValue): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.sig`;
}

const sameEmail = (a?: string, b?: string) => !a || !b || a.trim().toLowerCase() === b.trim().toLowerCase();

function parseTimestampValue(raw: unknown): string | undefined {
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()))) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 946684800) return undefined;
    const d = new Date(n > 1e11 ? n : n * 1000);
    return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
  }
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Date.parse(raw.trim()))) return raw.trim();
  return undefined;
}

function resolveExpiry(source: ObjectValue, outer: ObjectValue): string | undefined {
  for (const key of ['expiry', 'expiry_date', 'expiryDate', 'expires_at', 'expiresAt', 'expire_at', 'expireAt', 'expired']) {
    const direct = parseTimestampValue(source[key]);
    if (direct) return direct;
  }
  const created = Number(source.created_at ?? source.createdAt ?? source.issued_at ?? source.issuedAt ?? source.timestamp ??
    outer.created_at ?? outer.createdAt ?? outer.issued_at ?? outer.issuedAt ?? outer.timestamp);
  const ttl = Number(source.expires_in ?? source.expiresIn ?? outer.expires_in ?? outer.expiresIn);
  if (Number.isFinite(created) && created >= 946684800 && Number.isFinite(ttl) && ttl > 0) {
    const d = new Date((created > 1e11 ? created : created * 1000) + ttl * 1000);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  for (const key of ['expiry_date', 'expiryDate', 'expires_at', 'expiresAt', 'expire_at', 'expireAt', 'expired']) {
    const fallback = parseTimestampValue(outer[key]);
    if (fallback) return fallback;
  }
}

function taskWrapperError(value: ObjectValue): string | undefined {
  const status = optionalText(value, ['status', 'state', 'task_status', 'taskStatus']);
  const reason = optionalText(value, ['error_message', 'errorMessage', 'failure_reason', 'failureReason', 'err_msg']);
  const failed = status && /^(?:failed|error|canceled|cancelled|timeout|expired|pending|running|queued|processing|rejected)$/i.test(status.trim());
  const emptyAuth = ['auth', 'credentials', 'credential', 'oauth'].find(k => own(value, k) && (value[k] == null || value[k] === ''));
  if (!failed && !reason && !emptyAuth) return undefined;
  const cleanReason = reason ? reason.replace(/(?:ya29\.|1\/|rt[_.-])\S+/g, '…').slice(0, 60) : undefined;
  const detail = [status, cleanReason].filter(Boolean).join(' · ') || (emptyAuth ? `${emptyAuth} 为空` : '');
  return `该导出记录未包含可用凭据${detail ? `（${detail}）` : ''}`;
}

/** Project one self-contained credential onto fields understood by our clients. */
function normalize(value: ObjectValue, selectedAgent?: string): { agent: AgentId; auth: ObjectValue } | undefined {
  const hints = ['platform', 'provider', 'agent', 'type', 'task_type', 'taskType'].flatMap(key => typeof value[key] === 'string' ? [value[key].trim().toLowerCase()] : []);
  const isClaudeHint = hints.some(hint => /^(?:claude(?:[ _-]?code)?|anthropic)$/.test(hint));
  const envObj = own(value, 'env') && value.env && typeof value.env === 'object' && !Array.isArray(value.env)
    ? value.env as Record<string, unknown> : undefined;
  const claudeEnvKey = envObj ? (optionalText(envObj, ['ANTHROPIC_AUTH_TOKEN']) || optionalText(envObj, ['ANTHROPIC_API_KEY'])) : undefined;
  const relay = value.auth_mode === 'ags_relay';
  // Official Claude OAuth wrappers must not be walked as generic access/refresh token pairs.
  if (own(value, 'claudeAiOauth') || (isClaudeHint && !relay && !claudeEnvKey)) {
    throw new Error('暂不支持导入 Claude Code 官方账号凭据，请使用 API 接入');
  }
  // Container names alone are not proof of credentials (e.g. an export's "tokens" statistics).
  const codexTokens = own(value, 'tokens') && tokenContainer(value.tokens);
  const apiKey = value.OPENAI_API_KEY != null && (typeof value.OPENAI_API_KEY !== 'string' || Boolean(value.OPENAI_API_KEY.trim()));
  if (codexTokens && apiKey) throw new Error('同一项包含多种登录凭据，请拆分后导入');
  const token = own(value, 'token') && tokenContainer(value.token);
  if (codexTokens && token) throw new Error('同一项包含冲突的凭据字段，请检查后重新导入');
  const scalarToken = !token && own(value, 'token') && typeof value.token === 'string' && (isAgyRt(value.token.trim()) || isCodexRt(value.token.trim()))
    ? value.token.trim() : undefined;
  const hasExplicitRefresh = refreshKeys.some(key => own(value, key));
  const flat = [...accessKeys, ...refreshKeys].some(key => own(value, key)) || Boolean(scalarToken);
  if ((relay || claudeEnvKey) && (codexTokens || apiKey || flat || token)) throw new Error('同一项包含多种登录凭据，请拆分后导入');
  if (!relay && !claudeEnvKey && !codexTokens && !apiKey && !flat && !token) return;
  const explicitRefresh = hasExplicitRefresh ? stringField(value, refreshKeys) : undefined;
  if (explicitRefresh && scalarToken && unwrapAgyRt(explicitRefresh) !== unwrapAgyRt(scalarToken)) {
    throw new Error('同一项包含冲突的凭据字段，请检查后重新导入');
  }
  const flatRefresh = unwrapAgyRt(explicitRefresh ?? scalarToken);
  const flatAccess = flat ? stringField(value, accessKeys) : undefined;
  const flatAgent = flat
    ? (isAgyRt(flatRefresh) || flatAccess?.startsWith('ya29.') || own(value, 'id_token_email') || own(value, 'idTokenEmail')
        ? 'agy'
        : isCodexRt(flatRefresh) ? 'codex' : undefined)
    : undefined;
  const platforms: Record<string, string> = {
    codex: 'codex', openai: 'codex', chatgpt: 'codex',
    agy: 'agy', antigravity: 'agy', gemini: 'agy',
    claude: 'claude', 'claude-code': 'claude', claude_code: 'claude', 'claude code': 'claude', anthropic: 'claude',
  };
  const hintedPlatform = hints.map(h => own(platforms, h) ? platforms[h] : undefined).find(Boolean);
  const relayTarget = claudeEnvKey ? 'claude'
    : relay ? (hintedPlatform === 'claude' || own(value, 'claude_models') || (!hintedPlatform && selectedAgent === 'claude') ? 'claude' : 'codex')
    : undefined;
  const detected = relayTarget || (codexTokens || apiKey ? 'codex' : token ? 'agy' : flatAgent || selectedAgent);
  if (detected !== 'codex' && detected !== 'agy' && detected !== 'claude') throw new Error('无法识别该平台的客户端凭据');
  if (selectedAgent && detected !== selectedAgent) {
    const targetName = detected === 'agy' ? 'Antigravity' : detected === 'claude' ? 'Claude' : 'Codex';
    throw new Error(`凭据属于 ${targetName}，请切换平台后导入`);
  }
  if (hints.some(hint => own(platforms, hint) && platforms[hint] !== detected)) throw new Error('凭据的平台标识与所选平台不一致');
  if (detected === 'claude') {
    if (claudeEnvKey && envObj) {
      return {
        agent: 'claude',
        auth: relayAuth({
          base_url: optionalText(envObj, ['ANTHROPIC_BASE_URL']) || 'https://api.anthropic.com',
          api_key: claudeEnvKey,
          claude_models: {
            model: optionalText(envObj, ['ANTHROPIC_MODEL']),
            haiku: optionalText(envObj, ['ANTHROPIC_DEFAULT_HAIKU_MODEL']),
            sonnet: optionalText(envObj, ['ANTHROPIC_DEFAULT_SONNET_MODEL']),
            opus: optionalText(envObj, ['ANTHROPIC_DEFAULT_OPUS_MODEL']),
          },
        }),
      };
    }
    codexMode(value, 'ags_relay');
    return { agent: 'claude', auth: relayAuth(value) };
  }
  if (detected === 'codex') {
    if (relay) {
      codexMode(value, 'ags_relay');
      return { agent: detected, auth: relayAuth(value) };
    }
    if (apiKey) return { agent: detected, auth: { OPENAI_API_KEY: stringField(value, ['OPENAI_API_KEY'], true), auth_mode: codexMode(value, 'apikey') } };
    const tokenSource = codexTokens ? nestedObject(value.tokens) : value;
    const codexRefresh = codexTokens ? stringField(tokenSource, refreshKeys) : (explicitRefresh ?? scalarToken);
    const codexAccess = stringField(tokenSource, accessKeys);
    if (codexTokens && ((explicitRefresh && codexRefresh && explicitRefresh !== codexRefresh) ||
        (scalarToken && codexRefresh && scalarToken !== codexRefresh) ||
        (flatAccess && codexAccess && flatAccess !== codexAccess))) {
      throw new Error('同一项包含冲突的凭据字段，请检查后重新导入');
    }
    if (!codexAccess && codexRefresh) {
      throw new Error('此项仅含 Codex 续期 Token（缺少 access_token），请直接粘贴到输入框联网导入');
    }
    const tokens: ObjectValue = codexTokens || !scalarToken
      ? { ...oauthFields(tokenSource, true), ...codexTokenMetadata(tokenSource) }
      : { ...oauthFields(tokenSource, false), access_token: stringField(tokenSource, accessKeys, true), refresh_token: scalarToken, ...codexTokenMetadata(tokenSource) };
    if (typeof tokens.refresh_token === 'string' && /[\s|]/.test(tokens.refresh_token)) {
      throw new Error('续期 Token 格式无效，请检查是否混入多余分隔符');
    }
    const outerEmail = codexTokens ? optionalText(value, ['email']) : undefined;
    const innerEmail = tokens.email as string | undefined;
    const id = jwtClaims(tokens.id_token as string | undefined), access = jwtClaims(tokens.access_token as string | undefined);
    const jwtEmail = id.email || access.email, listedEmail = innerEmail || outerEmail;
    const jwtWorkspace = access.workspace || id.workspace, accountId = tokens.account_id as string | undefined;
    if (!sameEmail(outerEmail, innerEmail) || !sameEmail(id.email, access.email) || !sameEmail(jwtEmail, listedEmail) ||
        (id.sub && access.sub && id.sub !== access.sub) || (id.member && access.member && id.member !== access.member) ||
        (id.workspace && access.workspace && id.workspace !== access.workspace) ||
        (accountId && jwtWorkspace && accountId !== jwtWorkspace)) {
      throw new Error('同一凭据内的邮箱或工作区声明冲突，请检查后重新导入');
    }
    const sub = id.sub || access.sub || access.member || id.member, email = jwtEmail || listedEmail;
    if (tokens.account_id === undefined && (jwtWorkspace || tokens.id_token === undefined)) tokens.account_id = jwtWorkspace ?? '';
    if (tokens.id_token === undefined && (sub || email || jwtWorkspace)) {
      tokens.id_token = minimalIdToken({
        ...(sub ? { sub } : {}), ...(email ? { email } : {}),
        ...(jwtWorkspace || access.plan ? {
          'https://api.openai.com/auth': {
            ...(jwtWorkspace ? { chatgpt_account_id: jwtWorkspace } : {}),
            ...(access.plan ? { chatgpt_plan_type: access.plan } : {}),
          },
        } : {}),
      });
    }
    const lastRefresh = optionalText(value, ['last_refresh', 'lastRefresh']);
    const timestamp = lastRefresh && Number.isFinite(Date.parse(lastRefresh))
      ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(lastRefresh) ? lastRefresh : new Date(lastRefresh).toISOString()
      : undefined;
    return { agent: detected, auth: { tokens, auth_mode: codexMode(value, 'chatgpt'), last_refresh: timestamp } };
  }
  const source = token ? nestedObject(value.token) : value;
  const accessToken = stringField(source, accessKeys);
  const refreshToken = unwrapAgyRt(token ? stringField(source, refreshKeys) : (explicitRefresh ?? scalarToken));
  if (token && ((flatRefresh && refreshToken && flatRefresh !== refreshToken) || (flatAccess && accessToken && flatAccess !== accessToken))) {
    throw new Error('同一项包含冲突的凭据字段，请检查后重新导入');
  }
  if (!accessToken && !refreshToken) throw new Error('凭据不完整，缺少登录所需的 Token');
  if (refreshToken && (/[\s|]/.test(refreshToken) || (!token && !accessToken && !isAgyRt(refreshToken)))) {
    throw new Error('续期 Token 格式无效，请检查是否混入多余分隔符');
  }
  const idToken = stringField(value, idKeys) || (token ? stringField(source, idKeys) : undefined);
  const explicitIdEmail = stringField(value, ['id_token_email', 'idTokenEmail']);
  const outerEmail = optionalText(value, ['email']), innerEmail = token ? optionalText(source, ['email']) : undefined;
  const jwtEmail = jwtClaims(idToken).email;
  const emails = [explicitIdEmail, outerEmail, innerEmail, jwtEmail].filter((e): e is string => Boolean(e));
  if (emails.some(e => !sameEmail(emails[0], e))) throw new Error('同一凭据内的邮箱或身份声明冲突，请检查后重新导入');
  const idTokenEmail = explicitIdEmail || outerEmail || innerEmail || jwtEmail;
  if (!accessToken && !idTokenEmail) {
    throw new Error('此项仅含 Antigravity 续期 Token（缺少邮箱或 access_token），请补充邮箱或单独粘贴联网导入');
  }
  const tokenExpiry = resolveExpiry(source, value);
  const outerExpiry = token ? parseTimestampValue(value.expiry) : undefined;
  const authMethod = optionalText(value, ['auth_method', 'authMethod']) || (refreshToken ? 'consumer' : undefined);
  // Antigravity 2.x requires the canonical { token: { ... }, id_token_email, auth_method } envelope.
  return {
    agent: detected,
    auth: {
      token: {
        ...(accessToken ? { access_token: accessToken } : {}),
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
        ...(tokenExpiry ? { expiry: tokenExpiry } : {}),
      },
      ...(idToken ? { id_token: idToken } : {}),
      ...(idTokenEmail ? { id_token_email: idTokenEmail } : {}),
      ...(outerExpiry ? { expiry: outerExpiry } : {}),
      ...(authMethod ? { auth_method: authMethod } : {}),
    },
  };
}

/** Discover account records without joining fields from different nodes or traversing caches. */
export function parseCredentialDocument(data: Buffer, agent?: string): { entries: CredentialEntry[]; collection: boolean } {
  if (data.length > 32 * 1024 * 1024) throw new Error('凭据文件超过 32 MB');
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(data); }
  catch { throw new Error('凭据文件编码损坏，请使用 UTF-8 或带 BOM 的 UTF-16 文件'); }
  const root = parseCredentialJson(text);
  const entries: CredentialEntry[] = [];
  let nodes = 0, decodedBytes = 0, collection = false, lastTaskError: string | undefined;
  const add = (entry: CredentialEntry) => {
    if (entries.length >= 200) throw new Error('一次最多导入 200 个账号');
    entries.push(entry);
  };
  const visit = (input: unknown, depth: number, name?: string, required = false): void => {
    if (++nodes > 30000 || depth > 24) throw new Error('JSON 结构过于复杂，请精简后导入');
    if (required) lastTaskError = undefined;
    let value = input;
    if (isEncodedJsonString(value)) {
      decodedBytes += Buffer.byteLength(value);
      if (decodedBytes > 64 * 1024 * 1024) throw new Error('嵌套 JSON 内容过大');
      try { value = parseCredentialJson(value); }
      catch (error) {
        if (error instanceof DuplicateFieldError) { add({ name, error: error.message }); return; }
        if (required) add({ name, error: '此项不是有效的 JSON 凭据' });
        return;
      }
      visit(value, depth + 1, name, required); return;
    }
    if (Array.isArray(value)) {
      collection = true;
      for (const child of value) visit(child, depth + 1, undefined, required);
      return;
    }
    if (!record(value)) {
      if (required) {
        const bareRt = typeof value === 'string' && (isCodexRt(value.trim()) || isAgyRt(value.trim()));
        add({ name, error: bareRt ? '此项仅含续期 Token（缺少完整凭据），请单独粘贴到输入框联网导入' : '此项不是完整的账号凭据对象' });
      }
      return;
    }
    name = nameOf(value) || name;
    let credentials: ReturnType<typeof normalize>;
    try { credentials = normalize(value, agent); }
    catch (error) { add({ name, error: (error as Error).message }); return; }
    if (credentials) {
      if (!name && credentials.auth.auth_mode === 'ags_relay') name = relayName(String(credentials.auth.base_url));
      const bytes = Buffer.from(JSON.stringify(credentials.auth));
      add(bytes.length > 1024 * 1024 ? { name, error: '单个账号凭据超过 1 MB' } : { name, data: bytes, agent: credentials.agent });
      return; // Never descend into tokens or accidentally interpret one account twice.
    }
    const before = entries.length;
    const children = Object.entries(value).filter(([key, child]) => {
      const k = keyName(key);
      if (ignored.has(k)) return false;
      if (record(child) || Array.isArray(child)) return true;
      return !metadataStringKeys.has(k) && isEncodedJsonString(child);
    });
    for (const [key, child] of children) {
      const field = keyName(key);
      if (collections.has(field)) collection = true;
      visit(child, depth + 1, isWrapperField(field) || children.length === 1 && name ? name : safeName(key), collections.has(field));
    }
    if (entries.length === before) {
      const taskError = taskWrapperError(value);
      if (taskError) lastTaskError = taskError;
      if (required) {
        add({ name, error: taskError || lastTaskError || '未找到完整的客户端凭据；单段 Session / Cookie 不支持导入' });
        lastTaskError = undefined;
      }
    }
  };
  visit(root, 0, undefined, true);
  if (!entries.length) throw new Error('未找到可导入的账号凭据');
  return { entries, collection: collection || entries.length > 1 };
}
