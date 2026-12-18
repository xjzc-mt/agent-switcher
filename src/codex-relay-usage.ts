import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { SYNCED_MODEL_PRICES, type ModelPrice } from './model-prices';

type Tokens = { input: number; cached: number; output: number };
type Sample = { at: number; output: number; durationMs: number };
type Session = Map<string, { models: Map<string, Tokens>; samples: Sample[] }>;
const zero = (): Tokens => ({ input: 0, cached: 0, output: 0 });
const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0;

const LEGACY_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'gpt-5': [1.25, 0.125, 10],
  'gpt-5-mini': [0.25, 0.025, 2],
  'gpt-5-nano': [0.05, 0.005, 0.4],
  'gpt-5-pro': [15, 1.5, 120],
  'gpt-4.1-nano': [0.1, 0.025, 0.4],
  'o3-pro': [20, 5, 80],
  'o3': [2, 0.5, 8],
  'o3-mini': [1.1, 0.275, 4.4],
  'o4-mini': [1.1, 0.275, 4.4],
  'codex-mini': [1.1, 0.275, 4.4],
  'o1': [15, 7.5, 60],
  'claude-opus-4': [15, 1.5, 75],
  'claude-opus-4-1': [15, 1.5, 75],
  'claude-sonnet-4': [3, 0.3, 15],
  'claude-sonnet-4-5': [3, 0.3, 15],
  'claude-3-7-sonnet': [3, 0.3, 15],
  'claude-3-5-sonnet': [3, 0.3, 15],
  'claude-3-5-haiku': [0.8, 0.08, 4],
  'deepseek-r1': [0.55, 0.14, 2.19],
  'deepseek-reasoner': [0.55, 0.14, 2.19],
  'deepseek-v3': [0.27, 0.07, 1.1],
  'deepseek-chat': [0.27, 0.07, 1.1],
  'gemini-2.5-pro': [1.25, 0.31, 10],
};

// Estimates for unlisted variants only. Match specific tiers before the general family.
const FAMILY_PRICE_PATTERNS: [RegExp, ModelPrice][] = [
  [/^gpt-6\b.*-pro\b/, [30, 30, 180]],
  [/^gpt-6\b/, [10, 1, 50]],
  [/^gpt-5\b.*-pro\b/, [30, 30, 180]],
  [/^gpt-5\b.*-nano\b/, [0.2, 0.02, 1.25]],
  [/^gpt-5\b.*-mini\b/, [0.75, 0.075, 4.5]],
  [/^gpt-5\b/, [2.5, 0.25, 15]],
  [/^gpt-4\.1-nano\b/, LEGACY_MODEL_PRICES['gpt-4.1-nano']],
  [/^gpt-4\.1-mini\b/, [0.4, 0.1, 1.6]],
  [/^gpt-4\.1\b/, [2, 0.5, 8]],
  [/^gpt-4o-mini\b/, [0.15, 0.075, 0.6]],
  [/^gpt-4o\b/, [2.5, 1.25, 10]],
  [/^o3-pro\b/, LEGACY_MODEL_PRICES['o3-pro']],
  [/^(?:o[34]|codex)-mini\b/, LEGACY_MODEL_PRICES['o3-mini']],
  [/^o3\b/, LEGACY_MODEL_PRICES.o3],
  [/^o1\b/, LEGACY_MODEL_PRICES.o1],
  [/^claude-opus-(?:5|4[.-][5-9])\b/, [5, 0.5, 25]],
  [/^claude-opus-4\b/, LEGACY_MODEL_PRICES['claude-opus-4']],
  [/^claude-sonnet-5\b/, [2, 0.2, 10]],
  [/^claude-(?:sonnet-4|3-[57]-sonnet)\b/, LEGACY_MODEL_PRICES['claude-sonnet-4']],
  [/^claude-haiku-5\b/, [0.1, 0.01, 0.5]],
  [/^claude-haiku-4\b/, [1, 0.1, 5]],
  [/^claude-(?:3-5-)?haiku\b/, LEGACY_MODEL_PRICES['claude-3-5-haiku']],
  [/^deepseek-v4-pro\b/, [0.66, 0.022, 1.98]],
  [/^deepseek-v4\b/, [0.15, 0.003, 0.6]],
  [/^deepseek-(?:r1|reasoner)\b/, LEGACY_MODEL_PRICES['deepseek-r1']],
  [/^deepseek-(?:v3|chat)\b/, LEGACY_MODEL_PRICES['deepseek-v3']],
  [/^gemini-(?:.*-)?pro\b/, LEGACY_MODEL_PRICES['gemini-2.5-pro']],
  [/^gemini-(?:.*-)?flash\b/, [0.3, 0.03, 2.5]],
  [/^qwen.*-coder\b/, [0.3, 0.06, 1.5]],
  [/^qwen.*-max\b/, [1.6, 1.6, 6.4]],
  [/^qwen.*-plus\b/, [0.4, 0.08, 1.2]],
  [/^qwen.*-flash\b/, [0.05, 0.01, 0.4]],
  [/^glm-5\b/, [1.4, 0.26, 4.4]],
  [/^glm-4\b/, [0.6, 0.11, 2.2]],
  [/^kimi-k3\b/, [3, 0.3, 15]],
  [/^kimi-k2\b/, [0.95, 0.16, 4]],
  [/^minimax-m\d/, [0.3, 0.06, 1.2]],
  [/^doubao-seed\b/, [0.25, 0.05, 2]],
  [/^grok-4\b/, [3, 0.75, 15]],
];

function modelCandidates(model: string) {
  const raw = model.trim().toLowerCase().replace(/^(?:\[[^\]]+\]\s*)+/, '');
  const slug = raw.slice(raw.lastIndexOf('/') + 1);
  const candidates = new Set([raw, slug]);
  // A colon may introduce a model or a routing tag. Keep exact snapshots ahead of their base.
  for (const part of slug.split(':')) {
    let id = part.trim();
    while (id) {
      candidates.add(id);
      candidates.add(id
        .replace(/^claude-([45](?:[.-]\d+)?)-(opus|sonnet|haiku)\b/, 'claude-$2-$1')
        .replace(/^(claude-(?:(?:opus|sonnet|haiku)-)?\d+)\.(\d+)\b/, '$1-$2')
        .replace(/^((?:gpt|glm|gemini)-\d+)-(\d{1,2})\b/, '$1.$2'));
      const base = id.replace(/-(?:\d{4}-?\d{2}-?\d{2}|\d{6}|thinking|high|medium|low|xhigh|minimal|preview|latest)$/, '');
      if (base === id) break;
      id = base;
    }
  }
  return candidates;
}

export function lookupModelPrice(model: string): ModelPrice | undefined {
  const candidates = modelCandidates(model);
  for (const table of [SYNCED_MODEL_PRICES, LEGACY_MODEL_PRICES]) {
    for (const id of candidates) if (Object.hasOwn(table, id)) return table[id];
  }
  for (const id of candidates) {
    if (id.includes('/') || id.includes(':')) continue;
    const match = FAMILY_PRICE_PATTERNS.find(([pattern]) => pattern.test(id));
    if (match) return match[1];
  }
}

export function formatCompactTokens(n: number): string {
  if (!n) return '—';
  if (n < 1000) return String(n);
  const thousands = Math.round(n / 100) / 10;
  if (thousands < 1000) return thousands + 'K';
  const millions = Math.round(n / 100000) / 10;
  if (millions < 1000) return millions + 'M';
  return Number((n / 1e9).toFixed(2)) + 'B';
}

function* lines(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(65536), decoder = new StringDecoder();
    let partial = '', n;
    while ((n = fs.readSync(fd, buffer))) {
      const rows = (partial + decoder.write(buffer.subarray(0, n))).split('\n');
      partial = rows.pop()!;
      yield* rows;
    }
    if (partial) yield partial + decoder.end();
  } finally { fs.closeSync(fd); }
}

function recent(samples: Sample[]) {
  const long = samples.filter(s => s.output >= 20 && s.durationMs >= 150);
  return (long.length ? long : samples).sort((a,b) => b.at - a.at).slice(0,20);
}

function compactRate(tps: number, wide: boolean): string {
  if (tps < (wide ? 10_000 : 1_000)) return `${tps} t/s`;
  const k = tps / 1_000;
  if (k >= 100) return `${Math.round(k)}K t/s`;
  if (k >= 10 || Number(k.toFixed(1)) >= 10) return `${wide ? k.toFixed(1).replace(/\.0$/, '') : Math.round(k)}K t/s`;
  return `${k.toFixed(1)}K t/s`;
}

function throughputStats(samples: Sample[]) {
  let output = 0, duration = 0;
  for (const sample of recent(samples)) {
    output += sample.output;
    duration += sample.durationMs;
  }
  const raw = duration ? output / (duration / 1000) : 0;
  const tps = !duration ? undefined : raw >= 10 ? Math.round(raw) : Math.max(.1, Math.round(raw * 10) / 10);
  return {
    tps, throughput: tps ? tps + ' tok/s' : '—',
    throughputCompact: tps ? compactRate(tps, true) : '—',
    throughputTight: tps ? compactRate(tps, false) : '—',
    tpsTone: !tps ? '' : tps < 25 ? 'low' : '',
  };
}

function parseSession(file: string): Session {
  const session: Session = new Map();
  let provider = '', model = 'unknown';
  const prev = zero();
  let stepStartMs = 0, lastOutputEndMs = 0, recorded = false;
  let pending: { start: number; end: number } | undefined;
  function station() {
    let entry = session.get(provider);
    if (!entry) {
      entry = { models: new Map(), samples: [] };
      session.set(provider, entry);
    }
    return entry;
  }
  function sample(start: number, at: number, output: number) {
    const durationMs = at - start;
    if (start > 0 && output > 0 && durationMs >= 80 && durationMs <= 600000) {
      station().samples.push({ at, output, durationMs });
    }
  }
  // Official turns still advance the cumulative baseline before a possible relay switch.
  const accounting = /thread_settings_applied|turn_context|token_count|session_meta/;
  const allEvents = /session_meta|thread_settings_applied|turn_context|token_count|token_usage_record|task_started|response_item|item_completed/;
  for (const line of lines(file)) {
    if (!(provider === 'openai' ? accounting : allEvents).test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
    if (!p) continue;
    if (row.type === 'session_meta') {
      provider = p.model_provider;
      model = p.model || 'unknown';
    } else if (row.type === 'turn_context') {
      model = p.model || model;
    } else if (row.type === 'event_msg' && p.type === 'thread_settings_applied') {
      const settings = p.thread_settings;
      const next = settings?.model_provider_id ?? p.model_provider_id ?? provider;
      if (provider && next !== provider) {
        stepStartMs = lastOutputEndMs = 0;
        pending = undefined;
        recorded = false;
      }
      provider = next;
      model = settings?.model || model;
    }
    const event = row.type === 'event_msg' && p.type;
    const item = event === 'item_completed' && p.item?.type;
    const response = row.type === 'response_item';
    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : 0;
    const relay = typeof provider === 'string' && !!provider && provider !== 'openai';
    if (event === 'task_started' || item === 'UserMessage' || (response && p.type === 'message' && p.role === 'user')) {
      if (event !== 'task_started' || !stepStartMs) {
        stepStartMs = ts;
        lastOutputEndMs = 0;
        recorded = false;
        pending = undefined;
      }
    } else if (['CommandExecution','McpToolCall','PatchApply'].includes(item) ||
        (response && ['function_call_output','custom_tool_call_output','local_shell_call_output'].includes(p.type))) {
      // A legacy count may arrive after the tool. Keep its window separate from the next request.
      if (lastOutputEndMs) pending = { start: stepStartMs, end: lastOutputEndMs };
      stepStartMs = ts;
      lastOutputEndMs = 0;
    } else if (item === 'AgentMessage' || (response && (p.role === 'assistant' ||
        ['function_call','custom_tool_call','local_shell_call','web_search_call','reasoning'].includes(p.type)))) {
      if (stepStartMs > 0 && ts >= stepStartMs) lastOutputEndMs = ts;
    } else if (row.type === 'token_usage_record') {
      if (relay) sample(stepStartMs, ts, count(p.usage?.output_tokens));
      pending = undefined;
      recorded = true;
      stepStartMs = lastOutputEndMs = 0;
    } else if (event === 'token_count') {
      const total = p.info?.total_token_usage, usage = total ?? p.info?.last_token_usage;
      if (!usage) continue;
      const input = count(usage.input_tokens), cached = count(usage.cached_input_tokens), output = count(usage.output_tokens);
      const di = Math.max(0, input - (total ? prev.input : 0));
      const dc = Math.min(di, Math.max(0, cached - (total ? prev.cached : 0)));
      const dout = Math.max(0, output - (total ? prev.output : 0));
      if (total) {
        prev.input = Math.max(prev.input, input);
        prev.cached = Math.max(prev.cached, cached);
        prev.output = Math.max(prev.output, output);
      }
      if (!relay || !(di || dout)) continue;
      if (dout) {
        if (pending) sample(pending.start, pending.end, dout);
        else if (!recorded) {
          sample(stepStartMs, lastOutputEndMs || ts, dout);
          stepStartMs = lastOutputEndMs = 0;
        }
        pending = undefined;
        recorded = false;
      }
      if (typeof model !== 'string') model = 'unknown';
      const { models } = station();
      const bucket = models.get(model) ?? zero();
      bucket.input += di;
      bucket.cached += dc;
      bucket.output += dout;
      models.set(model, bucket);
    }
  }
  // Per-file trimming preserves the global top 20 for both long and short-only histories.
  for (const entry of session.values()) entry.samples = recent(entry.samples);
  return session;
}

// Process-local only. No session names, arbitrary model IDs or external provider IDs go to disk.
type IndexEntry = { mtimeMs: number; size: number; session: Session };
let index = new Map<string, IndexEntry>();
export function scanRelayUsage(home: string) {
  const next = new Map<string, IndexEntry>();
  function visit(file: string) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file)) visit(path.join(file, name));
      } else if (stat.isFile() && file.endsWith('.jsonl')) {
        const { mtimeMs, size } = stat;
        const old = index.get(file);
        next.set(file, old && old.mtimeMs === mtimeMs && old.size === size ? old : { mtimeMs, size, session: parseSession(file) });
      }
    } catch { /* A missing or inaccessible rollout must not block account management. */ }
  }
  visit(path.join(home, 'sessions'));
  visit(path.join(home, 'archived_sessions'));
  index = next;
  return (provider: string) => {
    let inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, unpricedTokens = 0, cost = 0;
    const samples: Sample[] = [];
    for (const { session } of next.values()) {
      const entry = session.get(provider);
      if (!entry) continue;
      samples.push(...entry.samples);
      for (const [model, { input, cached, output }] of entry.models) {
        inputTokens += input;
        cachedInputTokens += cached;
        outputTokens += output;
        const price = lookupModelPrice(model);
        if (price) cost += (input - cached) * price[0] + cached * price[1] + output * price[2];
        else unpricedTokens += input + output;
      }
    }
    const totalTokens = inputTokens + outputTokens, pricedTokens = totalTokens - unpricedTokens;
    const costUsd = cost / 1e6;
    const cacheHitRate = inputTokens ? Math.min(100, Math.round(100 * cachedInputTokens / inputTokens)) : undefined;
    const cacheTone = inputTokens >= 20000 && cacheHitRate! < 15 ? 'low' : '';
    return { ...throughputStats(samples), inputTokens, cachedInputTokens, outputTokens, totalTokens, pricedTokens, unpricedTokens, costUsd, cacheHitRate, cacheTone,
      used: formatCompactTokens(totalTokens), input: formatCompactTokens(inputTokens), output: formatCompactTokens(outputTokens),
      cache: cacheHitRate === undefined ? '—' : cacheHitRate + '%',
      value: !pricedTokens ? '—' : costUsd < .01 ? '<$0.01' : costUsd >= 1000 ? '$' + (costUsd / 1000).toFixed(2) + 'k' : '$' + costUsd.toFixed(2) };
  };
}
