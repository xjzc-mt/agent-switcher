import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import { inspectCodexConfig, type CodexConfig } from './codex-file-auth';
import type { CredentialFiles, LiveMutationJournal } from './agents/base';
import { atomicWrite, fingerprint, parseJsonBytes, readBuffer, replaceFiles } from './utils';
import { normalizeRelayBaseUrl, readRelay, relayAuth, relayName, relayProviderId, type RelayAuth } from './codex-relay';

const catalogFile = 'ags-relay-models.json';
const configFile = 'config.toml';
const authFile = 'auth.json';
type Model = Record<string, unknown> & { slug: string };
let embedded: { path: string; size: number; mtimeMs: number; models: Model[] } | undefined;

function templates(bytes: Buffer | null) {
  const models = parseJsonBytes<{ models: Model[] }>(bytes)?.models;
  return Array.isArray(models) ? models.filter(m => typeof m?.slug === 'string' && m.slug &&
    Array.isArray(m.supported_reasoning_levels) && typeof m.support_verbosity === 'boolean' &&
    typeof m.shell_type === 'string' && typeof m.display_name === 'string' && typeof m.visibility === 'string' &&
    typeof m.supported_in_api === 'boolean' && Number.isInteger(m.priority) && m.truncation_policy && 'apply_patch_tool_type' in m &&
    (m.model_messages || m.base_instructions)) : [];
}

// Scan bounded chunks so loading a large executable does not retain it in Electron.
function embeddedModels(binary: string): Model[] {
  const { size, mtimeMs } = fs.statSync(binary);
  if (embedded?.path === binary && embedded.size === size && embedded.mtimeMs === mtimeMs) return embedded.models;
  const fd = fs.openSync(binary, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let models: Model[] = [];
  try {
    for (let pos = 0; pos < size && !models.length; pos += buffer.length - 128) {
      const block = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, pos));
      if (!block.includes('"models"')) continue;
      for (const match of block.toString('latin1').matchAll(/\{\s*"models"\s*:\s*\[\s*\{/g)) {
        const data = Buffer.allocUnsafe(Math.min(size - pos - match.index, 8 * 1024 * 1024));
        const n = fs.readSync(fd, data, 0, data.length, pos + match.index);
        // Braces inside instructions and escaped JSON are not structural.
        let depth = 0, quoted = false;
        for (let i = 0; i < n; i++) {
          if (quoted && data[i] === 92) i++;
          else if (data[i] === 34) quoted = !quoted;
          else if (!quoted && data[i] === 123) depth++;
          else if (!quoted && data[i] === 125 && --depth === 0) {
            models = templates(data.subarray(0, i + 1));
            break;
          }
        }
        if (models.length) break;
      }
    }
  } finally { fs.closeSync(fd); }
  embedded = { path: binary, size, mtimeMs, models };
  return models;
}

function modelCatalog(home: string, stars: string[], findBinary: () => string | undefined) {
  if (!stars.length) return null;
  let pool: Model[] = [];
  try { pool = templates(readBuffer(path.join(home, 'models_cache.json'))); } catch {}
  if (!pool.length) {
    try {
      const binary = findBinary();
      if (binary) pool = embeddedModels(binary);
    } catch { /* The optional catalog must never prevent a switch. */ }
  }
  const base = pool.find(m => m.slug === 'gpt-5.5') || pool[0];
  if (!base) return null;
  const models = stars.map((slug, priority) => {
    const model = pool.find(m => m.slug === slug) ?? { ...base, slug, display_name: slug,
      description: 'Relay model ' + slug, upgrade: null, availability_nux: null };
    return { ...model, visibility: 'list', supported_in_api: true, prefer_websockets: false, priority };
  });
  return Buffer.from(JSON.stringify({ models }));
}

type Config = {
  model_provider?: string; model_catalog_json?: string; model?: string;
  model_providers?: Record<string, { base_url?: string; env_key?: string; experimental_bearer_token?: string; name?: string }>;
};
const managedCatalog = (home: string, file?: string) => typeof file === 'string' &&
  path.resolve(home, file) === path.resolve(home, catalogFile);

// Keep TOML statements intact, including literal strings, nested arrays and multiline prompts.
function* statements(text: string) {
  let start = 0, quote = '', depth = 0, comment = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (quote[0] === '"' && c === '\\') i++;
      else if (text.startsWith(quote, i)) {
        i += quote.length - 1;
        if (quote.length === 3) while (text[i + 1] === c) i++;
        quote = '';
      }
    } else if (c === '#') {
      if (!depth) comment = i;
      const end = text.indexOf('\n', i);
      i = (end < 0 ? text.length : end) - 1;
    } else if (c === '"' || c === "'") {
      quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += quote.length - 1;
    } else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === '\n' && !depth) {
      yield { raw: text.slice(start, i + 1), comment: comment < 0 ? '' : text.slice(comment, i + 1) };
      start = i + 1;
      comment = -1;
    }
  }
  if (start < text.length) yield { raw: text.slice(start), comment: comment < 0 ? '' : text.slice(comment) };
}

function patchConfig(home: string, original: string, auth: RelayAuth | undefined, name: string, drop: Set<string>, catalog?: string) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const roots: string[] = [], tables: string[] = [];
  const overrides = new Set<string>();
  parse(original); // Validate the whole file before removing even AGS-managed tables.
  let root = true, managed = false, providerTable = false;
  const removeProvider = (key: string) => key.startsWith('ags_') || (key === 'openai' && drop.has('openai'));
  for (const { raw, comment } of statements(original)) {
    const line = raw.trimStart();
    if (line.startsWith('[')) {
      root = false;
      const section = parse(raw) as Config;
      const keys = Object.keys(section.model_providers ?? {});
      providerTable = !!section.model_providers && !keys.length;
      managed = keys.some(removeProvider);
    }
    if (!root) {
      const skip = managed || (providerTable && !line.startsWith('[') && Object.keys(parse(raw)).some(removeProvider));
      if (!skip || !line.trim() || line.startsWith('#')) tables.push(raw);
      else if (comment) tables.push(comment);
      continue;
    }
    if (drop.size && line.trim() && !line.startsWith('#')) {
      const fields = parse(raw);
      const key = Object.keys(fields)[0];
      if (key !== 'openai' && drop.has(key)) {
        if (comment) roots.push(comment);
        continue;
      }
      // Dotted assignments and inline provider maps need the same treatment as table headers.
      if (key === 'model_providers' && typeof fields[key] === 'object' && fields[key]) {
        const entries = Object.entries(fields[key]);
        const keep = entries.filter(([id]) => !removeProvider(id));
        if (keep.length !== entries.length) {
          if (comment) roots.push(comment);
          if (keep.length) tables.push(stringify({ model_providers: Object.fromEntries(keep) }) + eol);
          continue;
        }
      }
    }
    // Undo only our own previous overrides before deciding which keys to take over.
    if (/^# ags:override [a-f0-9]{64}$/.test(comment.trim()) && /^(model|model_catalog_json) = /.test(line)) {
      const assignment = raw.slice(0, -comment.length).trimEnd();
      if (comment.trim() === '# ags:override ' + fingerprint(assignment.trim())) overrides.add(line.split(' ')[0]);
      else roots.push(assignment + eol);
    } else roots.push(raw);
  }
  // Restore the exact original assignment only if our replacement is still present and untouched.
  const restored = roots.map(raw => {
    const saved = /^# ags:previous (model|model_catalog_json) ([A-Za-z0-9+/=]+)(?: (#.*))?/.exec(raw);
    if (!saved) return raw;
    const [, key, data, comment] = saved;
    if (!overrides.has(key)) return comment ? comment + eol : '';
    const prior = Buffer.from(data, 'base64').toString();
    const fields = Object.entries(parse(prior));
    if (fields.length !== 1 || fields[0][0] !== key || typeof fields[0][1] !== 'string') return raw;
    return prior;
  });
  const settings = parse(restored.join('')) as Config;
  const stars = auth?.starred_models ?? [];
  const updates = new Map<string, string | undefined>();
  if (auth || (settings.model_provider && settings.model_provider !== 'openai')) updates.set('model_provider', auth && relayProviderId(auth));
  if (catalog || managedCatalog(home, settings.model_catalog_json)) updates.set('model_catalog_json', catalog);
  if (stars.length && !stars.includes(settings.model ?? '')) updates.set('model', stars[0]);
  const output: string[] = [];
  for (const raw of restored) {
    const key = /^\s*["']?(model_provider|model_catalog_json|model)["']?\s*=/.exec(raw)?.[1];
    if (!key || !updates.has(key)) { output.push(raw); continue; }
    const comment = [...statements(raw)][0].comment;
    if (key !== 'model_provider' && !(key === 'model_catalog_json' && managedCatalog(home, settings.model_catalog_json))) {
      output.push('# ags:previous ' + key + ' ' + Buffer.from(raw).toString('base64') + (comment ? ' ' + comment : eol));
    } else if (comment) output.push(comment);
  }
  const append = (line: string) => {
    if (output.length && !output.at(-1)!.endsWith('\n')) output.push(eol);
    output.push(line + eol);
  };
  for (const [key, value] of updates) {
    if (value === undefined) continue;
    const assignment = key + ' = ' + JSON.stringify(value);
    append(key === 'model_provider' ? assignment : assignment + ' # ags:override ' + fingerprint(assignment));
  }
  output.push(...tables);
  if (auth) {
    append('[model_providers.' + relayProviderId(auth) + ']');
    append('name = ' + JSON.stringify(name));
    append('base_url = ' + JSON.stringify(auth.base_url));
    append('wire_api = "responses"');
    append('requires_openai_auth = true');
  }
  const text = output.join('');
  const checked = parse(text) as Config;
  if ((checked.model_provider || 'openai') !== (auth ? relayProviderId(auth) : 'openai')) throw new Error('无法安全更新模型服务配置');
  return text;
}

export function liveRelay(home: string, bytes: Buffer | null) {
  const config = parse(readBuffer(path.join(home, configFile))?.toString() ?? '') as Config;
  const provider = config.model_provider;
  if (!provider || provider === 'openai') return;
  const definition = config.model_providers?.[provider];
  if (!definition?.base_url) throw new Error('Codex 缺少当前模型服务的接口地址');
  const fileKey = parseJsonBytes<{ OPENAI_API_KEY?: string }>(bytes)?.OPENAI_API_KEY;
  const key = definition.experimental_bearer_token || (!definition.env_key && fileKey);
  const stars = managedCatalog(home, config.model_catalog_json)
    ? templates(readBuffer(path.join(home, catalogFile))).map(m => m.slug) : [];
  // An env_key points to a different credential. Never borrow the official login or read that variable.
  const auth: RelayAuth = key ? relayAuth({ base_url: definition.base_url, api_key: key, starred_models: stars })
    : { auth_mode: 'ags_relay', base_url: normalizeRelayBaseUrl(definition.base_url), api_key: '', starred_models: stars };
  return { auth, provider, usesAuthFile: !!key && key === fileKey, name: typeof definition.name === 'string' && definition.name || relayName(auth.base_url) };
}

const same = (a: Buffer | null, b: Buffer | null) => a === b || !!(a && b && a.equals(b));
export class CodexJournal implements LiveMutationJournal {
  constructor(private readonly restoreConfig = false) {}

  private backup(home: string, key: string, bytes: Buffer) {
    const base = path.join(home, key + '.bak');
    const file = fs.existsSync(base) ? base + '.' + Date.now() : base;
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this.changes.push({ file, before: null, after: bytes, backupOf: path.join(home, key) });
    if (!same(readBuffer(file), bytes)) throw new Error('无法确认配置备份，已取消切换');
  }

  private changes: { file: string; before: Buffer | null; after: Buffer | null; backupOf?: string }[] = [];
  hasMutations() { return this.changes.length > 0; }
  restore() {
    const failures: unknown[] = [];
    for (const { file, before, after, backupOf } of this.changes.splice(0).reverse()) {
      try {
        // Keep the only original if a later external edit or rollback failure prevented restoration.
        if (backupOf && !same(readBuffer(backupOf), after)) continue;
        if (!same(readBuffer(file), after)) continue;
        if (before) atomicWrite(file, before);
        else fs.rmSync(file, { force: true });
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, '未能完整恢复 Codex 配置，请核对客户端文件');
  }
  apply(home: string, bytes: Buffer | null, findBinary: () => string | undefined, name?: string) {
    const state = inspectCodexConfig(home);
    if (state.blocked) throw new Error(state.blocked);
    if (state.recovery && !this.restoreConfig) throw new Error(state.recovery + ' 请先确认恢复配置');
    const auth = readRelay(bytes);
    const before: CredentialFiles = {};
    for (const file of [configFile, authFile, catalogFile]) before[file] = readBuffer(path.join(home, file));
    const profile = state.profileFile && path.join(home, state.profileFile);
    const profileBefore = profile ? readBuffer(profile) : null;
    const catalog = modelCatalog(home, auth?.starred_models ?? [], findBinary);
    const original = before[configFile]?.toString() ?? '';
    const config = patchConfig(home, state.broken === configFile ? '' : original, auth, name || (auth ? relayName(auth.base_url) : ''), state.drop, catalog ? path.resolve(home, catalogFile) : undefined);
    const verify = (checked: CodexConfig) => {
      if (checked.blocked || checked.recovery || (checked.provider ?? 'openai') !== (auth ? relayProviderId(auth) : 'openai')) {
        throw new Error('无法确认目标模型服务和文件登录配置，已取消切换');
      }
    };
    verify(inspectCodexConfig(home, false, undefined, config));
    const target: CredentialFiles = {
      [catalogFile]: catalog,
      [configFile]: config === original ? before[configFile] : Buffer.from(config),
      [authFile]: auth ? Buffer.from(JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: auth.api_key })) : bytes,
    };
    if (state.broken && state.broken !== configFile) {
      before[state.broken] = profileBefore;
      target[state.broken] = null;
    }
    try {
      if (state.backupAuth && before[authFile]) this.backup(home, authFile, before[authFile]);
      for (const key of new Set([state.broken, state.backupConfig ? configFile : undefined])) {
        if (!key) continue;
        const bytes = before[key];
        if (!bytes) throw new Error('待备份配置已变化，请重新核对');
        this.backup(home, key, bytes);
      }
      for (const [key, after] of Object.entries(target)) {
        if (profile && !same(readBuffer(profile), profileBefore)) throw new Error('Codex 配置档案已变化，请重新核对');
        if (key === authFile) {
          if (!same(readBuffer(path.join(home, configFile)), target[configFile])) throw new Error('客户端配置已变化，请重新核对');
          verify(inspectCodexConfig(home));
        }
        if (same(before[key], after)) continue;
        const file = path.join(home, key);
        if (!same(readBuffer(file), before[key])) throw new Error('客户端配置已变化，请重新核对');
        if (key === authFile) replaceFiles(home, { [key]: after });
        else if (after) atomicWrite(file, after);
        else fs.rmSync(file, { force: true });
        this.changes.push({ file, before: before[key], after });
      }
      for (const [key, after] of Object.entries(target)) {
        if (!same(readBuffer(path.join(home, key)), after)) throw new Error('未能确认客户端配置已生效');
      }
    } catch (error) {
      this.restore();
      throw error;
    }
  }
}
