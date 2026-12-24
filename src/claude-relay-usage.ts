import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  PRICES_HASH, lines, lookupModelPrice, nonNeg, recent, sanitizeProviders, summarizeIndex,
  type HashedSession, type Sample,
} from './codex-relay-usage';
import { STORE_DIR } from './store';
import { atomicWrite, fingerprint, readJsonFile } from './utils';

export type ClaudeTimelineSpan = { providerHash: string; fromMs: number; toMs?: number };
type TimelineFile = { v: 1; homeHash: string; spans: ClaudeTimelineSpan[] };
type ClaudeIndexEntry = { mtimeMs: number; size: number; spansKey: string; providers: HashedSession };
type ClaudeCacheFile = { v: 1; homeHash: string; pricesHash: string; files: Record<string, ClaudeIndexEntry> };

const TIMELINE_FILE = path.join(STORE_DIR, 'claude-relay-timeline.json');
const CACHE_FILE = path.join(STORE_DIR, 'claude-relay-usage-cache.json');
const MAX_SPANS = 500;

const homeKey = (home: string) => fingerprint(path.resolve(home));
const fileKey = (home: string, file: string) => fingerprint(path.relative(home, file).replace(/\\/g, '/'));
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function parseTs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

export function readClaudeRelayTimeline(claudeHome: string): ClaudeTimelineSpan[] {
  const hk = homeKey(claudeHome);
  try {
    const file = readJsonFile<TimelineFile>(TIMELINE_FILE);
    if (!file || file.v !== 1 || file.homeHash !== hk || !Array.isArray(file.spans)) return [];
    const spans: ClaudeTimelineSpan[] = [];
    for (const item of file.spans) {
      if (!item || typeof item !== 'object') continue;
      const ph = (item as Record<string, unknown>).providerHash;
      const fromMs = (item as Record<string, unknown>).fromMs;
      const toMs = (item as Record<string, unknown>).toMs;
      if (typeof ph === 'string' && /^[0-9a-f]{16,64}$/.test(ph) && typeof fromMs === 'number' && Number.isFinite(fromMs) && fromMs > 0) {
        spans.push({ providerHash: ph, fromMs, ...(typeof toMs === 'number' && Number.isFinite(toMs) && toMs >= fromMs ? { toMs } : {}) });
      }
    }
    return spans;
  } catch {
    return [];
  }
}

export function recordClaudeRelayActivation(claudeHome: string, providerId: string | null, now = Date.now()): void {
  const hk = homeKey(claudeHome);
  const nextHash = providerId ? fingerprint(providerId) : null;
  const spans = readClaudeRelayTimeline(claudeHome);
  const last = spans.at(-1);
  if (last && last.toMs === undefined) {
    if (last.providerHash === nextHash) return;
    last.toMs = Math.max(last.fromMs, now);
  } else if (!nextHash) {
    return;
  }
  if (nextHash) spans.push({ providerHash: nextHash, fromMs: now });
  const trimmed = spans.length > MAX_SPANS ? spans.slice(spans.length - MAX_SPANS) : spans;
  try {
    atomicWrite(TIMELINE_FILE, JSON.stringify({ v: 1, homeHash: hk, spans: trimmed }));
  } catch { /* Non-blocking usage ledger. */ }
}

function spansKeyForMtime(spans: ClaudeTimelineSpan[], mtimeMs: number): string {
  const relevant = spans
    .filter(s => s.fromMs <= mtimeMs + 2000)
    .map(s => [s.providerHash, s.fromMs, s.toMs !== undefined && s.toMs <= mtimeMs + 2000 ? s.toMs : 0]);
  return fingerprint(JSON.stringify(relevant));
}

function resolveProviderHash(spans: ClaudeTimelineSpan[], ts: number): string | undefined {
  if (!ts || !spans.length) return undefined;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    if (ts >= s.fromMs && (s.toMs === undefined || ts <= s.toMs)) return s.providerHash;
  }
  return undefined;
}

type AssistantTurn = {
  providerHash: string;
  model: string;
  input: number;
  cached: number;
  output: number;
  startTs: number;
  endTs: number;
};

function createClaudeSessionParser(spans: ClaudeTimelineSpan[]) {
  const turns = new Map<string, AssistantTurn>();
  let stepStartMs = 0;
  let seq = 0;
  return {
    feed(line: string) {
      if (!spans.length || !line.includes('"type"')) return;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line); } catch { return; }
      if (!isRecord(row)) return;
      const ts = parseTs(row.timestamp);
      if (row.type === 'user') {
        if (ts > 0) stepStartMs = ts;
        return;
      }
      if (row.type !== 'assistant' || !isRecord(row.message)) return;
      const msg = row.message;
      const usage = isRecord(msg.usage) ? msg.usage : undefined;
      if (!usage) return;
      const providerHash = resolveProviderHash(spans, ts);
      if (!providerHash) {
        if (ts > 0) stepStartMs = ts;
        return;
      }
      const rawIn = Math.floor(nonNeg(usage.input_tokens));
      const cacheCreate = Math.floor(nonNeg(usage.cache_creation_input_tokens));
      const cacheRead = Math.floor(nonNeg(usage.cache_read_input_tokens));
      const output = Math.floor(nonNeg(usage.output_tokens));
      const input = rawIn + cacheCreate + cacheRead;
      if (!input && !output) return;
      const key = typeof msg.id === 'string' && msg.id ? msg.id
        : typeof row.uuid === 'string' && row.uuid ? row.uuid : `line-${++seq}`;
      const existing = turns.get(key);
      const startTs = existing ? existing.startTs : stepStartMs;
      const endTs = ts || existing?.endTs || 0;
      const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : (existing?.model || 'unknown');
      if (!existing || output >= existing.output || input > existing.input) {
        turns.set(key, {
          providerHash, model,
          input: Math.max(input, existing?.input ?? 0),
          cached: Math.min(Math.max(input, existing?.input ?? 0), Math.max(cacheRead, existing?.cached ?? 0)),
          output: Math.max(output, existing?.output ?? 0),
          startTs, endTs,
        });
      }
      if (endTs > 0) stepStartMs = endTs;
    },
    finish(): HashedSession {
      const grouped = new Map<string, { models: Map<string, { input: number; cached: number; output: number }>; samples: Sample[] }>();
      for (const turn of turns.values()) {
        let entry = grouped.get(turn.providerHash);
        if (!entry) {
          entry = { models: new Map(), samples: [] };
          grouped.set(turn.providerHash, entry);
        }
        const bucket = entry.models.get(turn.model) ?? { input: 0, cached: 0, output: 0 };
        bucket.input += turn.input;
        bucket.cached += turn.cached;
        bucket.output += turn.output;
        entry.models.set(turn.model, bucket);
        const durationMs = turn.endTs - turn.startTs;
        if (turn.startTs > 0 && turn.output > 0 && durationMs >= 80 && durationMs <= 600_000) {
          entry.samples.push({ at: turn.endTs, output: turn.output, durationMs });
        }
      }
      const providers: HashedSession = {};
      for (const [pk, entry] of grouped) {
        let input = 0, cached = 0, output = 0, unpriced = 0, cost = 0;
        for (const [m, t] of entry.models) {
          input += t.input;
          cached += t.cached;
          output += t.output;
          const price = lookupModelPrice(m);
          if (price) cost += (t.input - t.cached) * price[0] + t.cached * price[1] + t.output * price[2];
          else unpriced += t.input + t.output;
        }
        providers[pk] = { input, cached, output, unpriced, cost, samples: recent(entry.samples) };
      }
      return providers;
    },
  };
}

function parseClaudeFile(file: string, spans: ClaudeTimelineSpan[]): HashedSession {
  const parser = createClaudeSessionParser(spans);
  for (const line of lines(file)) parser.feed(line);
  return parser.finish();
}

async function parseClaudeFileAsync(file: string, spans: ClaudeTimelineSpan[]): Promise<HashedSession> {
  const parser = createClaudeSessionParser(spans);
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(65536), decoder = new StringDecoder();
    let partial = '';
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      const rows = (partial + decoder.write(buffer.subarray(0, bytesRead))).split('\n');
      partial = rows.pop()!;
      for (const row of rows) parser.feed(row);
    }
    if (partial) parser.feed(partial + decoder.end());
  } finally { await handle.close(); }
  return parser.finish();
}

let index = new Map<string, ClaudeIndexEntry>();
let loadedHomeHash: string | undefined;
let hadDiskEntries = false;
const inflightScans = new Map<string, Promise<{ changed: boolean; scan: ReturnType<typeof summarizeIndex> }>>();

function ensureCacheLoaded(claudeHome: string): string {
  const hk = homeKey(claudeHome);
  if (loadedHomeHash === hk) return hk;
  index = new Map();
  loadedHomeHash = hk;
  hadDiskEntries = false;
  try {
    const cached = readJsonFile<ClaudeCacheFile>(CACHE_FILE);
    if (cached && cached.v === 1 && cached.homeHash === hk && cached.pricesHash === PRICES_HASH && isRecord(cached.files)) {
      for (const [fk, entry] of Object.entries(cached.files)) {
        if (!/^[0-9a-f]{16,64}$/.test(fk) || !isRecord(entry)) continue;
        const providers = sanitizeProviders(entry.providers);
        if (providers && Number.isFinite(entry.mtimeMs) && Number.isSafeInteger(entry.size) && entry.size >= 0 && typeof entry.spansKey === 'string') {
          index.set(fk, { mtimeMs: entry.mtimeMs as number, size: entry.size as number, spansKey: entry.spansKey, providers });
        }
      }
      hadDiskEntries = index.size > 0;
    }
  } catch { /* Corrupt or missing cache falls back cleanly to a fresh scan. */ }
  return hk;
}

function persistCache(hk: string, map: Map<string, ClaudeIndexEntry>): void {
  if (!map.size && !hadDiskEntries) return;
  try {
    const payload: ClaudeCacheFile = { v: 1, homeHash: hk, pricesHash: PRICES_HASH, files: Object.fromEntries(map) };
    atomicWrite(CACHE_FILE, JSON.stringify(payload));
    hadDiskEntries = map.size > 0;
  } catch { /* Non-blocking cache persistence. */ }
}

const hasTotals = (entry?: ClaudeIndexEntry) => !!entry && Object.keys(entry.providers).length > 0;

export function resetClaudeRelayUsageMemoryCache(): void {
  index = new Map();
  loadedHomeHash = undefined;
  hadDiskEntries = false;
  inflightScans.clear();
}

export function scanClaudeRelayUsageCached(claudeHome: string) {
  ensureCacheLoaded(claudeHome);
  return summarizeIndex(index);
}

export function scanClaudeRelayUsage(claudeHome: string) {
  const hk = ensureCacheLoaded(claudeHome);
  const spans = readClaudeRelayTimeline(claudeHome);
  const next = new Map<string, ClaudeIndexEntry>();
  let dirty = false;
  function visit(file: string) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file)) visit(path.join(file, name));
      } else if (stat.isFile() && file.endsWith('.jsonl')) {
        const fk = fileKey(claudeHome, file);
        const { mtimeMs, size } = stat;
        const sk = spansKeyForMtime(spans, mtimeMs);
        const old = index.get(fk);
        if (old && old.mtimeMs === mtimeMs && old.size === size && old.spansKey === sk) next.set(fk, old);
        else {
          next.set(fk, { mtimeMs, size, spansKey: sk, providers: parseClaudeFile(file, spans) });
          dirty = true;
        }
      }
    } catch { /* Inaccessible project log must not block account management. */ }
  }
  visit(path.join(claudeHome, 'projects'));
  if (next.size !== index.size) dirty = true;
  index = next;
  if (dirty) persistCache(hk, next);
  return summarizeIndex(next);
}

export function refreshClaudeRelayUsageAsync(claudeHome: string): Promise<{ changed: boolean; scan: ReturnType<typeof summarizeIndex> }> {
  const hk = ensureCacheLoaded(claudeHome);
  const existing = inflightScans.get(hk);
  if (existing) return existing;
  const run = (async () => {
    const baseline = index;
    const spans = readClaudeRelayTimeline(claudeHome);
    const next = new Map<string, ClaudeIndexEntry>();
    let dirty = false, dataChanged = false;
    async function visit(file: string): Promise<void> {
      try {
        const stat = await fs.promises.lstat(file);
        if (stat.isDirectory()) {
          for (const name of await fs.promises.readdir(file)) await visit(path.join(file, name));
        } else if (stat.isFile() && file.endsWith('.jsonl')) {
          const fk = fileKey(claudeHome, file);
          const { mtimeMs, size } = stat;
          const sk = spansKeyForMtime(spans, mtimeMs);
          const old = baseline.get(fk);
          if (old && old.mtimeMs === mtimeMs && old.size === size && old.spansKey === sk) next.set(fk, old);
          else {
            const fresh: ClaudeIndexEntry = { mtimeMs, size, spansKey: sk, providers: await parseClaudeFileAsync(file, spans) };
            next.set(fk, fresh);
            dirty = true;
            if (hasTotals(fresh) || hasTotals(old)) dataChanged = true;
          }
        }
      } catch { /* Ignore missing or inaccessible project logs. */ }
    }
    await visit(path.join(claudeHome, 'projects'));
    for (const [fk, old] of baseline) {
      if (!next.has(fk)) {
        dirty = true;
        if (hasTotals(old)) dataChanged = true;
      }
    }
    if (loadedHomeHash === hk) {
      index = next;
      if (dirty) persistCache(hk, next);
    }
    return { changed: dataChanged, scan: summarizeIndex(next) };
  })().finally(() => { if (inflightScans.get(hk) === run) inflightScans.delete(hk); });
  inflightScans.set(hk, run);
  return run;
}
