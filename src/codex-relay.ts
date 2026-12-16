import type { scanRelayUsage } from './codex-relay-usage';
import { fingerprint, parseJsonBytes } from './utils';
import { stepDiagnostic } from './diagnostics';
import { profileNameError } from './store';

export type RelayAuth = {
  auth_mode: 'ags_relay';
  base_url: string;
  api_key: string;
  starred_models: string[];
  catalog_models?: string[];
};
export type ProbeSnapshot = {
  probedAt: string;
  latencyMs?: number;
  probeError?: string;
  detail?: string;
};
export type ProbeResult = ProbeSnapshot & { ok: boolean; models: string[] };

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

export function relayAuth(value: Partial<RelayAuth>): RelayAuth {
  const base_url = normalizeRelayBaseUrl(value.base_url || '');
  const api_key = typeof value.api_key === 'string' ? value.api_key.trim() : '';
  if (!api_key || /\p{Cc}/u.test(api_key)) throw new Error('请填写有效的接口密钥');
  return { auth_mode: 'ags_relay', base_url, api_key, starred_models: cleanModels(value.starred_models, Infinity),
    ...(value.catalog_models ? { catalog_models: cleanModels(value.catalog_models) } : {}) };
}
export function readRelay(bytes: Buffer | null) {
  const auth = parseJsonBytes<RelayAuth>(bytes);
  if (auth?.auth_mode === 'ags_relay') return relayAuth(auth);
}
export const relayIdentity = (auth: RelayAuth) => 'relay:' + fingerprint(auth.base_url + '\0' + auth.api_key);
export const relayProviderId = (auth: RelayAuth) => 'ags_' + fingerprint(relayIdentity(auth)).slice(0, 8);

async function readModelBody(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1_048_576) throw new RangeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

let available = 4;
const waiting: Array<() => void> = [];
export async function probeCodexRelay(baseUrl: string, apiKey: string): Promise<ProbeResult> {
  const auth = relayAuth({ base_url: baseUrl, api_key: apiKey });
  if (available) available--;
  else await new Promise<void>(resolve => waiting.push(resolve));
  const started = performance.now();
  let responded = false;
  const signal = AbortSignal.timeout(8000);
  const failure = (probeError: string, detail = probeError): ProbeResult =>
    ({ ok: false, probeError, detail, probedAt: new Date().toISOString(), models: [] });
  try {
    const headers = { Authorization: 'Bearer ' + auth.api_key, Accept: 'application/json' };
    const options = { headers, redirect: 'manual' as const, signal };
    let response = await fetch(auth.base_url + '/models', options);
    const fallback = [404, 405].includes(response.status);
    if (fallback) {
      await response.body?.cancel();
      response = await fetch(auth.base_url + '/responses', { ...options, method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"model":""}' });
    }
    const status = response.status;
    stepDiagnostic('relay-probe', { httpStatus: status });
    responded = true;
    const ok = fallback ? [200, 400, 422].includes(status) : response.ok;
    if (!ok || fallback) await response.body?.cancel();
    if (!ok) {
      if (status >= 300 && status < 400) return failure('地址异常', '接口返回重定向，请填写最终直达 API 地址');
      if (status === 401 || status === 403) return failure('密钥无效', `中转站拒绝了当前密钥（HTTP ${status}），请点击密钥旁编辑图标核对更新`);
      return failure(status === 429 ? '接口限流' : status >= 500 ? '服务异常' : '连接失败');
    }
    const html = /text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') || '');
    const webPage = '接口返回了网页而非 JSON，请检查地址末尾是否漏填 /v1';
    let models: string[] = [];
    if (fallback) {
      if (status === 200 && html) return failure('地址异常', webPage);
    } else {
      const body = await readModelBody(response);
      const json = parseJsonBytes<{ data?: unknown; models?: unknown }>(body);
      if (html || (json === null && /^\s*<(?:!doctype\s+html|html)\b/i.test(body.toString()))) return failure('地址异常', webPage);
      if (!json || typeof json !== 'object') return failure('地址异常', '接口返回了非 JSON 内容，请检查 API 地址是否正确');
      models = cleanModels(json.data ?? json.models ?? json);
    }
    return { ok, models, probedAt: new Date().toISOString(), latencyMs: Math.max(1, Math.round(performance.now() - started)),
      ...(!models.length ? { detail: '站点连通（未提供模型列表，可直接输入模型名回车添加）' } : {}) };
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

export type RelayStatus = ReturnType<ReturnType<typeof scanRelayUsage>> & Partial<ProbeSnapshot> & {
  baseUrl: string; host: string; name?: string; maskedKey: string; starredModels: string[]; catalogModels: string[];
  providerId: string; revision: string; envOverride: boolean; needsKey: boolean;
};
export function relaySummary(r: RelayStatus) {
  return `吞吐 ${r.probeError || r.throughputCompact} · 缓存 ${r.cache} · 已用 ${r.used}`;
}
export function relayStatus(auth: RelayAuth, scan: ReturnType<typeof scanRelayUsage>, probe?: ProbeSnapshot, live?: { provider: string; name: string }) {
  // A hand-edited key with a stale AGS provider must never inherit another key's history.
  const providerId = live && !live.provider.startsWith('ags_') ? live.provider : relayProviderId(auth);
  const relay: RelayStatus = {
    ...scan(providerId), ...probe, providerId, name: live?.name, revision: fingerprint(JSON.stringify(auth)),
    baseUrl: auth.base_url, host: displayRelayHost(auth.base_url), needsKey: !auth.api_key,
    maskedKey: auth.api_key ? maskRelayApiKey(auth.api_key) : '未提供文件密钥',
    starredModels: auth.starred_models, catalogModels: auth.catalog_models ?? [],
    envOverride: ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY'].some(k => !!process.env[k]),
  };
  return { available: true, state: 'ok' as const, checkedAt: new Date().toISOString(), relay };
}
