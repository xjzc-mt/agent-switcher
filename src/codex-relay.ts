import type { scanRelayUsage } from './codex-relay-usage';
import { fingerprint, parseJsonBytes } from './utils';
import { stepDiagnostic } from './diagnostics';
import { profileNameError } from './store';

export type ClaudeModelSlots = {
  model?: string;
  haiku?: string;
  sonnet?: string;
  opus?: string;
};
export type RelayProtocol = 'openai' | 'anthropic';
export type RelayAuth = {
  auth_mode: 'ags_relay';
  base_url: string;
  api_key: string;
  starred_models: string[];
  catalog_models?: string[];
  claude_models?: ClaudeModelSlots;
};
export type RelayBalanceDialect =
  | 'sub2api' | 'openai-billing' | 'newapi-token' | 'openrouter' | 'litellm'
  | 'deepseek' | 'moonshot' | 'siliconflow' | 'none';
export type RelayBalance = {
  amount?: number;
  unlimited?: boolean;
  usedAmount?: number;
  currency: 'USD' | 'CNY';
};
export type ProbeSnapshot = {
  probedAt: string;
  latencyMs?: number;
  probeError?: string;
  detail?: string;
  balance?: RelayBalance;
  balanceCached?: boolean;
  balanceDialect?: RelayBalanceDialect;
  quotaPerUnit?: number;
};
export type ProbeResult = ProbeSnapshot & { ok: boolean; models: string[] };
export type ProbeOptions = {
  previous?: ProbeSnapshot;
  checkBalance?: boolean;
  skipKnownUnsupportedBalance?: boolean;
  protocol?: RelayProtocol;
};

export function normalizeRelayBaseUrl(value: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  try {
    const url = new URL(raw);
    if (/^https?:\/\/[^/]/i.test(raw) && !/[?#\\\s]/.test(raw) && !url.username && !url.password &&
        !raw.split('/')[2].includes('@')) return url.href.replace(/\/+$/, '');
  } catch { /* Never echo URL parser errors containing credentials. */ }
  throw new Error('请填写有效的 HTTP 或 HTTPS 地址，不能包含登录信息、查询参数或片段');
}

export const displayRelayHost = (baseUrl: string) => baseUrl.replace(/^https?:\/\//i, '');
export function relayName(baseUrl: string): string {
  const host = new URL(baseUrl).hostname.replace(/[\[\]:]/g, '-').replace(/\.{2,}/g, '.').slice(0, 96).replace(/\.+$/, '');
  return profileNameError(host, true) ? 'relay-' + host.slice(0, 90) : host;
}
export function maskRelayApiKey(key: string): string {
  if (key.length <= 3) return '••••';
  return key.length <= 10 ? key[0] + '••••' + key.slice(-2) : key.slice(0, 3) + '••••' + key.slice(-4);
}

export function cleanModels(value: unknown, limit = 200): string[] {
  const models = new Set<string>();
  if (Array.isArray(value)) for (const item of value) {
    const id = typeof item === 'string' ? item : item?.id ?? item?.slug ?? item?.name;
    if (typeof id !== 'string' || /\p{Cc}/u.test(id) || !id.trim() || id.trim().length > 120) continue;
    models.add(id.trim());
    if (models.size >= limit) break;
  }
  return [...models];
}

export function cleanModelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return !trimmed || trimmed.length > 120 || /\p{Cc}/u.test(trimmed) ? undefined : trimmed;
}

export function cleanClaudeModels(value: unknown): ClaudeModelSlots | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: ClaudeModelSlots = {};
  for (const key of ['model', 'haiku', 'sonnet', 'opus'] as const) {
    const id = cleanModelId(raw[key]);
    if (id) out[key] = id;
  }
  return Object.keys(out).length ? out : undefined;
}

export function relayAuth(value: Partial<RelayAuth>): RelayAuth {
  const base_url = normalizeRelayBaseUrl(value.base_url || '');
  const api_key = typeof value.api_key === 'string' ? value.api_key.trim() : '';
  if (!api_key || /\p{Cc}/u.test(api_key)) throw new Error('请填写有效的接口密钥');
  const claude_models = cleanClaudeModels(value.claude_models);
  return { auth_mode: 'ags_relay', base_url, api_key, starred_models: cleanModels(value.starred_models, Infinity),
    ...(value.catalog_models ? { catalog_models: cleanModels(value.catalog_models) } : {}),
    ...(claude_models ? { claude_models } : {}) };
}
export function readRelay(bytes: Buffer | null) {
  const auth = parseJsonBytes<RelayAuth>(bytes);
  if (auth?.auth_mode === 'ags_relay') return relayAuth(auth);
}
export const relayIdentity = (auth: RelayAuth) => 'relay:' + fingerprint(auth.base_url + '\0' + auth.api_key);
export const relayProviderId = (auth: RelayAuth) => 'ags_' + fingerprint(relayIdentity(auth)).slice(0, 8);

async function readBody(response: Response, limit = 1_048_576) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new RangeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function finiteNum(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
function normalizeCurrency(v: unknown): 'USD' | 'CNY' {
  return typeof v === 'string' && /^(?:cny|rmb|¥|￥)$/i.test(v.trim()) ? 'CNY' : 'USD';
}

type JsonFetchOutcome = { status: number; location?: string; json?: Record<string, unknown>; transient?: boolean };
async function fetchBalanceJson(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<JsonFetchOutcome> {
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal });
    const status = response.status;
    if (status === 429 || status >= 500) {
      await response.body?.cancel();
      return { status, transient: true };
    }
    if (!response.ok) {
      const location = response.headers.get('location') || undefined;
      await response.body?.cancel();
      return { status, ...(location ? { location } : {}) };
    }
    const html = /text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') || '');
    if (html) {
      await response.body?.cancel();
      return { status };
    }
    const body = await readBody(response, 65_536);
    const parsed = parseJsonBytes<unknown>(body);
    return isRecord(parsed) ? { status, json: parsed } : { status };
  } catch {
    return { status: 0, transient: true };
  }
}

function billingDate(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function dedicatedHostDialect(host: string): Exclude<RelayBalanceDialect, 'none'> | undefined {
  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return 'openrouter';
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host === 'api.moonshot.cn' || host === 'api.moonshot.ai' || host.endsWith('.moonshot.cn') || host.endsWith('.moonshot.ai')) return 'moonshot';
  if (host === 'api.siliconflow.cn' || host === 'api.siliconflow.com' || host.endsWith('.siliconflow.cn') || host.endsWith('.siliconflow.com')) return 'siliconflow';
  return undefined;
}

type DialectOutcome = {
  balance?: RelayBalance;
  cached?: boolean;
  quotaPerUnit?: number;
  transient?: boolean;
  unscaledUnlimited?: boolean;
};

async function queryDialect(
  dialect: Exclude<RelayBalanceDialect, 'none'>,
  v1Base: string,
  siteRoot: string,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
  host: string,
  prev?: ProbeSnapshot,
): Promise<DialectOutcome> {
  if (dialect === 'deepseek') {
    const res = await fetchBalanceJson(siteRoot + '/user/balance', authHeaders, signal);
    if (res.transient) return { transient: true };
    if (typeof res.json?.is_available !== 'boolean' || !Array.isArray(res.json.balance_infos)) return {};
    const parsed = res.json.balance_infos.filter(isRecord)
      .map(b => ({ amount: finiteNum(b.total_balance), currency: normalizeCurrency(b.currency) }))
      .filter((b): b is { amount: number; currency: 'USD' | 'CNY' } => b.amount !== undefined);
    const chosen = parsed.find(b => b.amount > 0) ?? parsed.find(b => b.amount < 0) ?? parsed[0] ?? { amount: 0, currency: 'CNY' as const };
    return { balance: chosen };
  }
  if (dialect === 'moonshot') {
    const res = await fetchBalanceJson(v1Base + '/users/me/balance', authHeaders, signal);
    if (res.transient) return { transient: true };
    const data = isRecord(res.json?.data) ? res.json.data : undefined;
    const rem = finiteNum(data?.available_balance);
    if (!data || rem === undefined || !('cash_balance' in data || 'voucher_balance' in data || res.json?.status === true)) return {};
    return { balance: { amount: rem, currency: host.endsWith('.ai') ? 'USD' : 'CNY' } };
  }
  if (dialect === 'siliconflow') {
    const res = await fetchBalanceJson(v1Base + '/user/info', authHeaders, signal);
    if (res.transient) return { transient: true };
    const data = isRecord(res.json?.data) ? res.json.data : undefined;
    const rem = finiteNum(data?.totalBalance) ?? finiteNum(data?.balance);
    if (!data || rem === undefined || !('totalBalance' in data || 'chargeBalance' in data)) return {};
    return { balance: { amount: rem, currency: host.endsWith('.com') ? 'USD' : 'CNY' } };
  }
  if (dialect === 'openrouter') {
    const res = await fetchBalanceJson(v1Base + '/key', authHeaders, signal);
    if (res.transient) return { transient: true };
    const data = isRecord(res.json?.data) ? res.json.data : undefined;
    const used = finiteNum(data?.usage);
    if (!data || !('limit' in data || 'limit_remaining' in data) || used === undefined) return {};
    const rem = finiteNum(data.limit_remaining);
    if (rem !== undefined) return { balance: { amount: rem, currency: 'USD' } };
    if (data.limit === null) return { balance: { unlimited: true, ...(used >= 0 ? { usedAmount: used } : {}), currency: 'USD' } };
    return {};
  }
  if (dialect === 'sub2api') {
    const res = await fetchBalanceJson(v1Base + '/usage', authHeaders, signal);
    if (res.transient) return { transient: true };
    if (typeof res.json?.isValid !== 'boolean' || !res.json.isValid) return {};
    const currency = normalizeCurrency(res.json.unit);
    const rem = finiteNum(res.json.remaining) ?? finiteNum(res.json.balance);
    if (rem !== undefined) return { balance: { amount: rem, currency } };
    if (typeof res.json.mode === 'string' || typeof res.json.planName === 'string' || typeof res.json.unit === 'string') {
      const used = finiteNum(res.json.used) ?? finiteNum(res.json.totalUsed);
      return { balance: { unlimited: true, ...(used !== undefined && used >= 0 ? { usedAmount: used } : {}), currency } };
    }
    return {};
  }
  if (dialect === 'openai-billing') {
    const sub = await fetchBalanceJson(v1Base + '/dashboard/billing/subscription', authHeaders, signal);
    if (sub.transient) return { transient: true };
    const json = sub.json;
    const limit = finiteNum(json?.hard_limit_usd) ?? finiteNum(json?.system_hard_limit_usd);
    if (!json || limit === undefined || limit < 0 ||
        !(json.object === 'billing_subscription' || 'soft_limit_usd' in json || 'has_payment_method' in json || 'access_until' in json)) {
      return {};
    }
    const usageUrl = `${v1Base}/dashboard/billing/usage?start_date=${billingDate(-99)}&end_date=${billingDate(1)}`;
    const usage = await fetchBalanceJson(usageUrl, authHeaders, signal);
    const usedCents = finiteNum(usage.json?.total_usage);
    if (limit >= 100_000_000) {
      if (usage.transient && prev?.balanceDialect === 'openai-billing' && prev.balance?.usedAmount !== undefined) {
        return { transient: true };
      }
      const usedAmount = usedCents !== undefined && usedCents >= 0 ? usedCents / 100 : undefined;
      return { balance: { unlimited: true, ...(usedAmount !== undefined ? { usedAmount } : {}), currency: 'USD' } };
    }
    if (usage.transient) return { transient: true };
    if (usedCents === undefined || usedCents < 0) return {};
    return { balance: { amount: limit - usedCents / 100, currency: 'USD' } };
  }
  if (dialect === 'newapi-token') {
    let tok = await fetchBalanceJson(siteRoot + '/api/usage/token/', authHeaders, signal);
    if ([301, 302, 307, 308].includes(tok.status) && tok.location) {
      try {
        if (new URL(tok.location, siteRoot + '/api/usage/token/').href === siteRoot + '/api/usage/token') {
          tok = await fetchBalanceJson(siteRoot + '/api/usage/token', authHeaders, signal);
        }
      } catch { /* ignore malformed redirect */ }
    }
    if (tok.transient) return { transient: true };
    const data = isRecord(tok.json?.data) ? tok.json.data : undefined;
    if (!data || !(data.object === 'token_usage' || (typeof data.unlimited_quota === 'boolean' && 'total_available' in data))) {
      return {};
    }
    const userQuota = isRecord(data.user_quota) ? data.user_quota : undefined;
    const userAvail = finiteNum(userQuota?.total_available);
    const tokenAvail = finiteNum(data.total_available);
    const unlimited = data.unlimited_quota === true;
    const avail = unlimited ? userAvail
      : tokenAvail !== undefined && userAvail !== undefined ? Math.min(tokenAvail, userAvail) : tokenAvail;
    if (!unlimited && avail === undefined) return {};
    const rawUsed = finiteNum(data.total_used);
    const prevQuotaUnit = prev?.quotaPerUnit && prev.quotaPerUnit > 0 ? prev.quotaPerUnit : undefined;
    const needsRate = (avail !== undefined && avail !== 0) || (avail === undefined && unlimited && rawUsed !== undefined && rawUsed > 0);
    if (!needsRate) {
      const balance: RelayBalance = avail !== undefined
        ? { amount: 0, currency: 'USD' }
        : { unlimited: true, ...(rawUsed === 0 ? { usedAmount: 0 } : {}), currency: 'USD' };
      return { balance, ...(prevQuotaUnit ? { quotaPerUnit: prevQuotaUnit } : {}) };
    }
    const pub = await fetchBalanceJson(siteRoot + '/api/status', { Accept: 'application/json' }, signal);
    const pubData = isRecord(pub.json?.data) ? pub.json.data : undefined;
    const liveRate = finiteNum(pubData?.quota_per_unit);
    if (liveRate && liveRate > 0) {
      if (avail !== undefined) return { balance: { amount: avail / liveRate, currency: 'USD' }, quotaPerUnit: liveRate };
      const usedAmount = rawUsed !== undefined && rawUsed >= 0 ? rawUsed / liveRate : undefined;
      return { balance: { unlimited: true, ...(usedAmount !== undefined ? { usedAmount } : {}), currency: 'USD' }, quotaPerUnit: liveRate };
    }
    if (prevQuotaUnit) {
      if (avail !== undefined) return { balance: { amount: avail / prevQuotaUnit, currency: 'USD' }, cached: true, quotaPerUnit: prevQuotaUnit };
      const usedAmount = rawUsed !== undefined && rawUsed >= 0 ? rawUsed / prevQuotaUnit : undefined;
      return { balance: { unlimited: true, ...(usedAmount !== undefined ? { usedAmount } : {}), currency: 'USD' }, cached: true, quotaPerUnit: prevQuotaUnit };
    }
    if (pub.transient) return { transient: true };
    return unlimited && avail === undefined ? { unscaledUnlimited: true } : {};
  }
  const infoRes = await fetchBalanceJson(siteRoot + '/key/info', authHeaders, signal);
  if (infoRes.transient) return { transient: true };
  const info = isRecord(infoRes.json?.info) ? infoRes.json.info : undefined;
  const spend = finiteNum(info?.spend);
  if (!info || spend === undefined || !(info.max_budget === null || finiteNum(info.max_budget) !== undefined)) return {};
  if (info.max_budget === null) return { balance: { unlimited: true, ...(spend >= 0 ? { usedAmount: spend } : {}), currency: 'USD' } };
  return { balance: { amount: finiteNum(info.max_budget)! - spend, currency: 'USD' } };
}

async function resolveRelayBalance(
  baseUrl: string,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
  options: ProbeOptions,
): Promise<Pick<ProbeSnapshot, 'balance' | 'balanceCached' | 'balanceDialect' | 'quotaPerUnit'>> {
  const prev = options.previous;
  const prevQuota = prev?.quotaPerUnit && prev.quotaPerUnit > 0 ? { quotaPerUnit: prev.quotaPerUnit } : {};
  if (options.checkBalance === false) {
    return prev?.balance || prev?.balanceDialect
      ? { balance: prev.balance, balanceCached: prev.balanceCached, balanceDialect: prev.balanceDialect, ...prevQuota } : prevQuota;
  }
  const host = new URL(baseUrl).hostname.toLowerCase();
  if (host === 'api.openai.com' || host === 'api.anthropic.com') return { balanceDialect: 'none' };
  const dedicated = dedicatedHostDialect(host);
  if (!dedicated && prev?.balanceDialect === 'none' && options.skipKnownUnsupportedBalance) return { balanceDialect: 'none' };
  const strippedAnthropic = baseUrl.replace(/\/(?:api\/anthropic|apps\/anthropic|anthropic)(?:\/v1)?$/i, '');
  const siteRoot = strippedAnthropic.replace(/\/(?:v1|beta)$/i, '');
  const v1Base = strippedAnthropic === baseUrl && /\/v1$/i.test(baseUrl) ? baseUrl : siteRoot + '/v1';
  const candidates: Array<Exclude<RelayBalanceDialect, 'none'>> =
    dedicated ? [dedicated] : ['sub2api', 'newapi-token', 'openai-billing', 'litellm'];
  const remembered = prev?.balanceDialect && prev.balanceDialect !== 'none' && candidates.includes(prev.balanceDialect)
    ? prev.balanceDialect : undefined;
  const upgradeUnlimited = remembered === 'openai-billing' && Boolean(prev?.balance?.unlimited);
  const toSnapshot = (dialect: RelayBalanceDialect, hit: DialectOutcome) => ({
    balance: hit.balance,
    ...(hit.cached ? { balanceCached: true } : {}),
    balanceDialect: dialect,
    ...(hit.quotaPerUnit ? { quotaPerUnit: hit.quotaPerUnit } : {}),
  });
  let sawTransient = false;
  let sawUnscaledUnlimited = false;
  if (upgradeUnlimited) {
    const upgraded = await queryDialect('newapi-token', v1Base, siteRoot, authHeaders, signal, host, prev);
    if (upgraded.balance) return toSnapshot('newapi-token', upgraded);
    if (upgraded.transient) sawTransient = true;
    if (upgraded.unscaledUnlimited) sawUnscaledUnlimited = true;
  }
  if (remembered) {
    const hit = await queryDialect(remembered, v1Base, siteRoot, authHeaders, signal, host, prev);
    if (hit.balance) {
      if (remembered === 'openai-billing' && hit.balance.unlimited && !upgradeUnlimited) {
        const upgraded = await queryDialect('newapi-token', v1Base, siteRoot, authHeaders, signal, host, prev);
        if (upgraded.balance) return toSnapshot('newapi-token', upgraded);
      }
      return toSnapshot(remembered, hit);
    }
    if (hit.transient) {
      return prev?.balance
        ? { balance: prev.balance, balanceCached: true, balanceDialect: remembered, ...prevQuota }
        : { balanceDialect: remembered, ...prevQuota };
    }
    if (hit.unscaledUnlimited) sawUnscaledUnlimited = true;
  }
  for (const dialect of candidates) {
    if (dialect === remembered || (upgradeUnlimited && dialect === 'newapi-token')) continue;
    const hit = await queryDialect(dialect, v1Base, siteRoot, authHeaders, signal, host, prev);
    if (hit.balance) return toSnapshot(dialect, hit);
    if (hit.transient) sawTransient = true;
    if (hit.unscaledUnlimited) sawUnscaledUnlimited = true;
  }
  if (sawTransient) {
    return prev?.balance
      ? { balance: prev.balance, balanceCached: true, balanceDialect: prev.balanceDialect, ...prevQuota }
      : { ...(prev?.balanceDialect ? { balanceDialect: prev.balanceDialect } : {}), ...prevQuota };
  }
  if (sawUnscaledUnlimited) return { balance: { unlimited: true, currency: 'USD' }, balanceDialect: 'newapi-token' };
  return { balanceDialect: 'none' };
}

let available = 4;
const waiting: Array<() => void> = [];
export async function probeCodexRelay(baseUrl: string, apiKey: string, probeOpts: ProbeOptions = {}): Promise<ProbeResult> {
  const auth = relayAuth({ base_url: baseUrl, api_key: apiKey });
  if (available) available--;
  else await new Promise<void>(resolve => waiting.push(resolve));
  const started = performance.now();
  let responded = false;
  const signal = AbortSignal.timeout(8000);
  const retainedQuota = probeOpts.previous?.quotaPerUnit && probeOpts.previous.quotaPerUnit > 0
    ? { quotaPerUnit: probeOpts.previous.quotaPerUnit } : {};
  const retainedBalance = probeOpts.previous?.balance
    ? { balance: probeOpts.previous.balance, balanceCached: true, balanceDialect: probeOpts.previous.balanceDialect, ...retainedQuota }
    : retainedQuota;
  const failure = (probeError: string, detail = probeError): ProbeResult =>
    ({ ok: false, probeError, detail, probedAt: new Date().toISOString(), models: [], ...retainedBalance });
  try {
    const anthropic = probeOpts.protocol === 'anthropic';
    const host = new URL(auth.base_url).hostname.toLowerCase();
    const bearerHeaders = { Authorization: 'Bearer ' + auth.api_key, Accept: 'application/json' };
    const headers: Record<string, string> = anthropic
      ? (host === 'api.anthropic.com'
          ? { 'x-api-key': auth.api_key, 'anthropic-version': '2023-06-01', Accept: 'application/json' }
          : { ...bearerHeaders, 'x-api-key': auth.api_key, 'anthropic-version': '2023-06-01' })
      : bearerHeaders;
    const options = { headers, redirect: 'manual' as const, signal };
    const modelsPath = anthropic ? '/v1/models' : '/models';
    const fallbackPath = anthropic ? '/v1/messages' : '/responses';
    const fallbackBody = anthropic ? '{"model":"","max_tokens":1,"messages":[]}' : '{"model":""}';
    let response = await fetch(auth.base_url + modelsPath, options);
    const fallback = [404, 405].includes(response.status);
    if (fallback) {
      await response.body?.cancel();
      response = await fetch(auth.base_url + fallbackPath, { ...options, method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' }, body: fallbackBody });
    }
    const status = response.status;
    stepDiagnostic('relay-probe', { httpStatus: status });
    responded = true;
    const ok = fallback ? [200, 400, 422].includes(status) : response.ok;
    if (!ok || fallback) await response.body?.cancel();
    if (!ok) {
      if (status >= 300 && status < 400) return failure('地址异常', '接口返回重定向，请填写最终直达 API 地址');
      if (status === 401) return failure('密钥无效', '接口拒绝了当前密钥（HTTP 401），请核对或更新 API Key');
      if (status === 403) return failure('访问被拒', '接口拒绝访问（HTTP 403），请检查密钥权限、代理或上游限制');
      if (status === 402) return failure('余额不足', '接口返回余额不足（HTTP 402），请充值或更换密钥');
      if (status === 404 || status === 405) {
        if (anthropic && /\/v1$/i.test(auth.base_url)) {
          return failure('地址异常', `未找到可用接口（HTTP ${status}）；Claude Code 会自动拼接 /v1/messages，请去掉地址末尾的 /v1`);
        }
        return failure('地址异常', anthropic
          ? `未找到兼容 Anthropic 的接口（HTTP ${status}），请检查地址路径（无需加 /v1）`
          : `未找到可用接口（HTTP ${status}），请检查地址是否包含 /v1`);
      }
      if (status === 429) return failure('接口限流', '接口请求过于频繁（HTTP 429），请稍后重试');
      if (status >= 500) return failure('服务异常', `上游服务暂不可用（HTTP ${status}），请稍后重试`);
      return failure('请求异常', `接口返回异常响应（HTTP ${status}），请核对地址与配置`);
    }
    const html = /text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') || '');
    const webPage = anthropic
      ? '接口返回了网页而非 JSON，请检查 Claude API 地址路径是否正确'
      : '接口返回了网页而非 JSON，请检查地址末尾是否漏填 /v1';
    let models: string[] = [];
    if (fallback) {
      if (status === 200 && html) return failure('地址异常', webPage);
    } else {
      const body = await readBody(response);
      const json = parseJsonBytes<{ data?: unknown; models?: unknown }>(body);
      if (html || (json === null && /^\s*<(?:!doctype\s+html|html)\b/i.test(body.toString()))) return failure('地址异常', webPage);
      if (!json || typeof json !== 'object') return failure('地址异常', '接口返回了非 JSON 内容，请检查 API 地址是否正确');
      models = cleanModels(json.data ?? json.models ?? json);
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    const balanceState = await resolveRelayBalance(auth.base_url, bearerHeaders, signal, probeOpts);
    return { ok, models, probedAt: new Date().toISOString(), latencyMs, ...balanceState,
      ...(!models.length ? { detail: '接口连通（未返回模型列表，将保持客户端默认）' } : {}) };
  } catch (error) {
    if (!responded) stepDiagnostic('relay-probe');
    if (signal.aborted || ['TimeoutError', 'AbortError'].includes((error as Error).name)) return failure('连接超时');
    if (error instanceof RangeError) return failure('服务异常', '模型列表超过 1 MB');
    return failure('连接失败');
  } finally {
    const next = waiting.shift();
    if (next) next(); else available++;
  }
}

function compactScaledMoney(scaled: number, suffix: string, wide: boolean): string {
  if (scaled >= 100) return `${Math.round(scaled)}${suffix}`;
  const digits = wide ? 2 : 1;
  if (scaled >= 10 || Number(scaled.toFixed(digits)) >= 10) {
    return `${wide ? scaled.toFixed(1).replace(/\.0$/, '') : Math.round(scaled)}${suffix}`;
  }
  return `${wide ? scaled.toFixed(2).replace(/0$/, '') : scaled.toFixed(1)}${suffix}`;
}

function formatExactMoney(amount: number, currency: 'USD' | 'CNY'): string {
  const sym = currency === 'CNY' ? '¥' : '$';
  const abs = Math.abs(amount), sign = amount < 0 ? '-' : '';
  return amount > 0 && amount < 0.01 ? `<${sym}0.01`
    : amount < 0 && amount > -0.01 ? `>-${sym}0.01`
    : `${sign}${sym}${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export type RelayBalanceTone = '' | 'ample' | 'low' | 'error' | 'cached';
export function formatRelayBalance(probe?: ProbeSnapshot): {
  hasBalance: boolean; balanceUnlimited?: boolean; balanceUsedText?: string;
  balanceText?: string; balanceCompact?: string; balanceTight?: string; balanceTone: RelayBalanceTone;
} {
  const bal = probe?.balance;
  if (!bal || (!bal.unlimited && !Number.isFinite(bal.amount))) return { hasBalance: false, balanceTone: '' };
  if (bal.unlimited) {
    const used = typeof bal.usedAmount === 'number' && Number.isFinite(bal.usedAmount) && bal.usedAmount >= 0
      ? formatExactMoney(bal.usedAmount, bal.currency) : undefined;
    return {
      hasBalance: true, balanceUnlimited: true, ...(used ? { balanceUsedText: used } : {}),
      balanceText: '不限额', balanceCompact: '不限额', balanceTight: '不限额',
      balanceTone: probe?.balanceCached ? 'cached' : 'ample',
    };
  }
  const amount = bal.amount!;
  const sym = bal.currency === 'CNY' ? '¥' : '$';
  const lowLimit = bal.currency === 'CNY' ? 35 : 5;
  const abs = Math.abs(amount), sign = amount < 0 ? '-' : '';
  const balanceText = formatExactMoney(amount, bal.currency);
  const formatCard = (wide: boolean) => {
    if (abs >= 999_500) return `${sign}${sym}${compactScaledMoney(Math.max(1, abs / 1_000_000), 'M', wide)}`;
    if (abs >= 1_000) return `${sign}${sym}${compactScaledMoney(abs / 1_000, 'K', wide)}`;
    if (wide) return balanceText;
    if (abs >= 100) return `${sign}${sym}${amount < 0 ? Math.round(abs) : abs.toFixed(1).replace(/\.0$/, '')}`;
    if (abs >= 10 && amount < 0) return `${sign}${sym}${abs.toFixed(1)}`;
    return balanceText;
  };
  const balanceTone: RelayBalanceTone = amount <= 0 ? 'error' : probe?.balanceCached ? 'cached' : amount < lowLimit ? 'low' : 'ample';
  return { hasBalance: true, balanceText, balanceCompact: formatCard(true), balanceTight: formatCard(false), balanceTone };
}

export type RelayStatus = ReturnType<ReturnType<typeof scanRelayUsage>> & Partial<ProbeSnapshot> & {
  baseUrl: string; host: string; name?: string; maskedKey: string; starredModels: string[]; catalogModels: string[];
  claudeModels?: ClaudeModelSlots;
  providerId: string; revision: string; envOverride: boolean; needsKey: boolean;
  hasBalance: boolean; balanceUnlimited?: boolean; balanceUsedText?: string;
  balanceText?: string; balanceCompact?: string; balanceTight?: string; balanceTone: RelayBalanceTone;
};
export function relaySummary(r: RelayStatus) {
  const meta = [r.balanceUnlimited && r.balanceUsedText && `已用 ${r.balanceUsedText}`, r.balanceCached && '上次记录'].filter(Boolean).join('，');
  const bal = `${r.balanceText}${meta ? `（${meta}）` : ''}`;
  return `吞吐 ${r.probeError || r.throughputCompact} · 缓存 ${r.cache} · ${r.hasBalance ? `余额 ${bal}` : `已用 ${r.used}`}`;
}
export function relayStatus(
  auth: RelayAuth,
  scan: ReturnType<typeof scanRelayUsage>,
  probe?: ProbeSnapshot,
  live?: { provider: string; name: string },
  protocol: RelayProtocol = 'openai',
) {
  // A hand-edited key with a stale AGS provider must never inherit another key's history.
  const providerId = live && !live.provider.startsWith('ags_') ? live.provider : relayProviderId(auth);
  const envKeys = protocol === 'anthropic'
    ? ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']
    : ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY'];
  const relay: RelayStatus = {
    ...scan(providerId), ...probe, ...formatRelayBalance(probe), providerId, name: live?.name, revision: fingerprint(JSON.stringify(auth)),
    baseUrl: auth.base_url, host: displayRelayHost(auth.base_url), needsKey: !auth.api_key,
    maskedKey: auth.api_key ? maskRelayApiKey(auth.api_key) : '未提供文件密钥',
    starredModels: auth.starred_models, catalogModels: auth.catalog_models ?? [],
    ...(auth.claude_models ? { claudeModels: auth.claude_models } : {}),
    envOverride: envKeys.some(k => !!process.env[k]),
  };
  return { available: true, state: 'ok' as const, checkedAt: new Date().toISOString(), relay };
}
