import { parseJsonBytes } from './utils';

export type StatusFetcher = (url: string, init: RequestInit) => Promise<Response>;

const OPENAI_SUMMARY_URL = 'https://status.openai.com/api/v2/summary.json';
const CACHE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_BODY_BYTES = 65_536;
const RELEVANT_COMPONENT = /^(?:.*\bcodex\b.*|cli|login|conversations|responses|chatgpt(?:\s+api)?)$/i;
const IMPACTED_STATUSES = new Set([
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);

export const OPENAI_OUTAGE_SUFFIX = '；OpenAI 官方状态页当前报告相关服务波动';

let defaultFetcher: StatusFetcher | undefined;
let cached: { impacted: boolean; expiresAt: number } | undefined;
let inFlight: Promise<boolean> | undefined;

export function setStatusPageFetcher(fetcher?: StatusFetcher): void {
  defaultFetcher = fetcher;
}

export function resetOpenAiStatusCache(): void {
  cached = undefined;
  inFlight = undefined;
}

export function isTransientCodexError(message: string): boolean {
  return message.startsWith('官方服务暂不可用')
    || message.startsWith('网络连接或官方服务响应异常')
    || message.startsWith('额度查询未完成');
}

export function parseOpenAiCodexImpact(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  const status = record.status && typeof record.status === 'object' && !Array.isArray(record.status)
    ? record.status as Record<string, unknown>
    : undefined;
  const indicator = typeof status?.indicator === 'string' ? status.indicator : '';
  if (Array.isArray(record.components)) {
    const components = record.components.filter((item): item is { name: string; status: string } =>
      Boolean(item && typeof item === 'object'
        && typeof (item as Record<string, unknown>).name === 'string'
        && typeof (item as Record<string, unknown>).status === 'string'));
    return components.some(item => RELEVANT_COMPONENT.test(item.name.trim()) && IMPACTED_STATUSES.has(item.status));
  }
  return indicator === 'major' || indicator === 'critical' || indicator === 'maintenance';
}

async function readLimited(response: Response, limit: number): Promise<Buffer | undefined> {
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.length > limit ? undefined : bytes;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) {
      await response.body.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function isOpenAiCodexImpacted(options?: {
  fetcher?: StatusFetcher;
  now?: number;
  timeoutMs?: number;
}): Promise<boolean> {
  const fetcher = options?.fetcher ?? defaultFetcher;
  if (!fetcher) return false;
  const useCache = !options?.fetcher;
  const now = options?.now ?? Date.now();
  if (useCache && cached && now < cached.expiresAt) return cached.impacted;
  if (useCache && inFlight) return inFlight;

  const probe = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const response = await fetcher(OPENAI_SUMMARY_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return false;
      }
      const bytes = await readLimited(response, MAX_BODY_BYTES);
      if (!bytes) return false;
      return parseOpenAiCodexImpact(parseJsonBytes<unknown>(bytes));
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  })().then(impacted => {
    if (useCache) cached = { impacted, expiresAt: (options?.now ?? Date.now()) + CACHE_TTL_MS };
    return impacted;
  });

  if (useCache) {
    inFlight = probe.finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return probe;
}

export async function appendOpenAiOutageNote(
  message: string,
  options?: { fetcher?: StatusFetcher; now?: number; timeoutMs?: number },
): Promise<string> {
  if (!message || message.includes(OPENAI_OUTAGE_SUFFIX) || !isTransientCodexError(message)) return message;
  return (await isOpenAiCodexImpacted(options)) ? `${message}${OPENAI_OUTAGE_SUFFIX}` : message;
}
