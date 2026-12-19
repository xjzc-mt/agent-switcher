import fs from 'fs';
import { QuotaBearerRejected } from './credential-state';
import { bindNativeTokenIdentity, findQuotaBearer, nativeTokenIdentity, parseNativeToken, tokenEmail, type NativeToken, type UsageData } from './antigravity-native';
import os from 'os';
import path from 'path';
import { execFile, spawn, spawnSync } from 'child_process';
import type { AntigravityCliStatus } from './agents/base';
import { createInterface } from 'readline';
import { atomicWrite, ensureDir } from './utils';
import { macUsageLaunch, prepareMacLoginLink } from './mac-usage';
import { stopWindowsQuota, windowsUsageLaunch } from './windows-usage';
import { resultDiagnostic, stepDiagnostic } from './diagnostics';
import { confirmWindowsQuotaExit, createTemporaryCredentials, drainTemporaryProcessGroup, markTemporaryCredentialsPending, PendingQuotaConflict, recordAntigravityQuotaOutput, readDrainedAntigravityQuota, antigravityQuotaTokenPath, releaseTemporaryCredentials, stopTemporaryProcess, withTemporaryProcess } from './temporary-credentials';

export const isolatedCliPids = new Set<number>();
export class AntigravityLoginRequired extends Error {
  constructor() { super('Antigravity 登录已失效，请更新此账号的凭据'); }
}
export class AntigravityAccessRejected extends QuotaBearerRejected {
  constructor() { super('Antigravity 未接受本次额度查询的访问令牌'); }
}
export const antigravityRestrictedHint = '官方当前返回访问受限（403），此类限制通常仅针对该开发工具本身、一般不影响 Gmail 等 Google 主账号；已暂停后台自动刷新，可在官方端核对或申诉，恢复后手动刷新';
export class AntigravityAccessRestricted extends Error {
  constructor() { super(antigravityRestrictedHint); }
}
function isAntigravityRestrictedError(raw: string): boolean {
  const reason = raw.replace(/https?:\/\/[^\s"'<>]+/gi, '');
  if (/<\s*(?:!doctype|html|head|body)\b/i.test(reason)) return false;
  return /\b(?:PERMISSION_DENIED|TOS_VIOLATION|ACCOUNT_SUSPENDED|USER_DISABLED)\b/i.test(reason) ||
    /(?:\b(?:403|forbidden)\b[\s\S]{0,160}\b(?:terms of service|tos\b|suspended|disabled|not eligible|ineligible|permission|access denied|violation)|(?:violat(?:ing|ion of) (?:the )?terms of service|access to antigravity has been (?:temporarily )?suspended|(?:service|gemini) has been disabled))/i.test(reason);
}
const isolatedLaunchFailed = () => new Error('Windows 未能启动隔离的 Antigravity CLI，请检查安装和目录权限后重试。');
export const cliTokenPath = antigravityQuotaTokenPath;

export function antigravityPlan(tier?: { name?: unknown; id?: unknown } | null): string | undefined {
  const name = tier?.name;
  if (typeof name !== 'string' || !name.trim()) return undefined;
  if (name === 'Google AI Ultra') {
    if (tier?.id === 'g1-ultra-lite-tier') return 'Google AI Ultra 5×';
    if (tier?.id === 'g1-ultra-tier') return 'Google AI Ultra 20×';
  }
  return name;
}

export function resolveAntigravityCli(): string | undefined {
  const local = process.env.LOCALAPPDATA;
  const candidates = process.platform === 'win32'
    ? [local && path.isAbsolute(local) && path.join(local, 'agy', 'bin', 'agy.exe'), path.join(os.homedir(), '.gemini', 'bin', 'agy.exe')]
    : [path.join(os.homedir(), '.local/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  for (const file of candidates) {
    try { if (file && fs.statSync(file).isFile()) return file; }
    catch { /* Check the other official install locations. */ }
  }
}

let versionProbe: { fingerprint: string; status: AntigravityCliStatus; unsupportedSyntax?: boolean; retryAt?: number } | undefined;
let pendingVersionProbe: Promise<AntigravityCliStatus> | undefined;

function cliFingerprint(file: string) {
  const stat = fs.statSync(file, { bigint: true });
  return [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function parseCliVersionProbe(stdout: string, stderr: string, exitOk: boolean, unsupportedSyntax?: boolean): AntigravityCliStatus {
  const match = exitOk && /^(?:(?:agy|antigravity(?: cli)?) +)?(?:version[: ]+)?v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[\w.-]+)?(?:\+[\w.-]+)?$/im.exec(stdout + '\n' + stderr);
  if (!match) return { state: 'unverified' };
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  const supported = major > 1 || (major === 1 && (minor > 5 || (minor === 5 && (patch > 9 || (patch === 9 && !match[4])))));
  return { state: supported && !unsupportedSyntax ? 'ready' : 'outdated', version: match.slice(1, 4).join('.') + (match[4] || '') };
}

export function antigravityCliStatus(recheck = false): AntigravityCliStatus {
  const file = resolveAntigravityCli();
  if (!file) { versionProbe = undefined; return { state: 'missing' }; }
  let fingerprint: string;
  try { fingerprint = cliFingerprint(file); }
  catch { return { state: 'unverified' }; }
  const cached = versionProbe?.fingerprint === fingerprint ? versionProbe : undefined;
  if (!recheck && cached && (cached.retryAt === undefined || Date.now() < cached.retryAt)) return cached.status;
  let status: AntigravityCliStatus = { state: 'unverified' };
  const unsupportedSyntax = cached?.unsupportedSyntax;
  try {
    const probe = spawnSync(file, ['--version'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      timeout: recheck ? 10000 : 5000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 });
    status = parseCliVersionProbe(probe.stdout || '', probe.stderr || '', probe.status === 0, unsupportedSyntax);
  } catch { /* Temporary probe errors can be retried after the cooldown. */ }
  versionProbe = { fingerprint, status, unsupportedSyntax, retryAt: status.state === 'unverified' ? Date.now() + 5000 : undefined };
  return status;
}

export function warmAntigravityCliStatus(recheck = false): Promise<AntigravityCliStatus> {
  const current = (exports as { antigravityCliStatus?: typeof antigravityCliStatus }).antigravityCliStatus;
  if (current && current !== antigravityCliStatus) return Promise.resolve().then(() => current(recheck));
  const file = resolveAntigravityCli();
  if (!file) { versionProbe = undefined; return Promise.resolve({ state: 'missing' }); }
  let fingerprint: string;
  try { fingerprint = cliFingerprint(file); }
  catch { return Promise.resolve({ state: 'unverified' }); }
  const cached = versionProbe?.fingerprint === fingerprint ? versionProbe : undefined;
  if (!recheck && cached && (cached.retryAt === undefined || Date.now() < cached.retryAt)) return Promise.resolve(cached.status);
  if (pendingVersionProbe && !recheck) return pendingVersionProbe;
  const unsupportedSyntax = cached?.unsupportedSyntax;
  const run = new Promise<AntigravityCliStatus>(resolve => {
    execFile(file, ['--version'], {
      encoding: 'utf8', windowsHide: true, timeout: recheck ? 10000 : 5000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
    }, (error, stdout, stderr) => {
      const status = parseCliVersionProbe(stdout || '', stderr || '', !error, unsupportedSyntax);
      versionProbe = { fingerprint, status, unsupportedSyntax, retryAt: status.state === 'unverified' ? Date.now() + 5000 : undefined };
      resolve(status);
    });
  }).finally(() => { if (pendingVersionProbe === run) pendingVersionProbe = undefined; });
  pendingVersionProbe = run;
  return run;
}

export interface AntigravityCliGuide { shell: string; command: string; prompt: string }

export function antigravityCliGuide(cli?: AntigravityCliStatus, platform = process.platform): AntigravityCliGuide | undefined {
  if (!cli || (cli.state !== 'missing' && cli.state !== 'outdated')) return undefined;
  const win = platform === 'win32';
  const shell = win ? 'PowerShell' : '终端';
  const installCommand = win
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  const command = cli.state === 'outdated' ? 'agy update' : installCommand;
  const location = win
    ? '%LOCALAPPDATA%\\agy\\bin\\agy.exe（或 %USERPROFILE%\\.gemini\\bin\\agy.exe）'
    : '~/.local/bin/agy（或 /opt/homebrew/bin/agy、/usr/local/bin/agy）';
  const verify = win ? '& "$env:LOCALAPPDATA\\agy\\bin\\agy.exe" --version' : '~/.local/bin/agy --version';
  const docs = 'https://antigravity.google/docs/getting-started.md（或查阅 https://antigravity.google/llms.txt 与 https://antigravity.google/docs/install）';
  const prompt = cli.state === 'missing'
    ? [
        `请帮我在当前${win ? ' Windows' : ''}系统安装 Google 官方 Antigravity CLI（agy，需 v1.5.9 或更高版本）：`,
        `1. 先检查本机 ${location} 是否已存在且版本 >= 1.5.9；若尚未安装，优先在${shell}执行当前官方安装命令：${installCommand}`,
        `2. 若上述脚本地址变更、404 或执行报错，请直接访问 Google 官方最新文档 ${docs} 按当前系统最新的官方方式完成安装；若下载超时，请复用本机现有的终端或系统代理重试。`,
        `3. 安装后确认可执行文件位于上述官方默认路径，并运行 ${verify}（或实际安装路径 --version）确认输出版本号 >= 1.5.9。`,
        `注意：仅安装 CLI 程序，不要退出、删除或修改我本机现有的 Antigravity 登录凭据与会话数据。完成后告诉我版本号，以便我回到 AgentSwitcher 点击「重新检测」。`,
      ].join('\n')
    : [
        `请帮我将本机的 Google 官方 Antigravity CLI（agy${cli.version ? `，当前 v${cli.version}` : ''}）更新到最新版本（需 >= v1.5.9）：`,
        `1. 先尝试执行 agy update；若当前版本不支持该子命令、更新失败或命令已变更，请执行官方安装命令覆盖更新（${installCommand}），或访问官方最新文档 ${docs} 按最新官方方式完成更新；若下载超时，请复用本机现有的终端或系统代理重试。`,
        `2. 更新后确认可执行文件位于 ${location}，并运行 ${verify}（或实际安装路径 --version）确认输出版本号 >= 1.5.9。`,
        `注意：仅更新 CLI 程序，不要退出、删除或修改我本机现有的 Antigravity 登录凭据与会话数据。完成后告诉我新版本号，以便我回到 AgentSwitcher 点击「重新检测」。`,
      ].join('\n');
  return { shell, command, prompt };
}

// Keep only a short suffix between pipe chunks. Raw diagnostics may contain account data.
function watchUnsupportedSyntax(stderr: NodeJS.ReadableStream, launched: string, fail: (message: string) => void) {
  let tail = '';
  stderr.on('data', (chunk: Buffer) => {
    const text = tail + chunk.toString('utf8');
    if (/(?:unknown|unrecogni[sz]ed|unsupported|unexpected|no such)\s+(?:(?:shorthand|command-line)\s+)?(?:flag|option|argument|subcommand|command)s?\b|flag provided but not defined|no help topic for\b/i.test(text)) {
      const probe = versionProbe;
      const version = probe && probe.fingerprint === launched ? probe.status.version : undefined;
      if (probe && probe.fingerprint === launched) {
        probe.unsupportedSyntax = true;
        probe.status = { state: 'outdated', version };
        probe.retryAt = undefined;
      }
      fail(`本机 agy CLI${version ? '（当前 v' + version + '）' : ''}不支持此命令，请运行 agy update 更新后重试`);
    }
    tail = text.slice(-96);
  });
}

function officialCli(): string {
  const binary = ['darwin', 'win32'].includes(process.platform) && resolveAntigravityCli();
  if (!binary) throw new Error('请先安装官方 Antigravity CLI（agy）');
  return binary;
}

function cliLaunch(binary: string, args: string[], root: string, isolated: boolean, env: NodeJS.ProcessEnv) {
  const fingerprint = cliFingerprint(binary);
  const launch = process.platform === 'win32' ? windowsUsageLaunch : macUsageLaunch;
  return { ...launch(binary, args, root, isolated, env), fingerprint };
}

/** The official CLI owns OAuth and file fallback; the child cannot reach the live login. */
export function isolatedCli(directory: string, args: string[], original?: Buffer, inheritedEnv = process.env) {
  const binary = officialCli();
  ensureDir(directory);
  const root = fs.realpathSync(directory);
  if (original) atomicWrite(cliTokenPath(root), original);
  return cliLaunch(binary, args, root, true, inheritedEnv);
}

export function startAcpLogin(directory: string, allowBrowser = true, original?: Buffer, inheritedEnv = process.env) {
  const windows = process.platform === 'win32';
  if (windows && allowBrowser) throw new Error('请在 Windows 官方客户端完成 Antigravity 登录后保存账号');
  const launch = isolatedCli(directory, ['acp'], original, inheritedEnv);
  const linkFile = path.join(directory, 'login-url');
  if (!windows) prepareMacLoginLink(directory);
  const child = withTemporaryProcess(directory, () => spawn(launch.command, launch.args, {
    ...launch.options, detached: !windows, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }));
  if (child.pid) isolatedCliPids.add(child.pid);
  let resolveLink!: (url: string) => void, rejectLink!: (error: Error) => void;
  let resolveDone!: (value: { plan?: string }) => void, rejectDone!: (error: Error) => void;
  const link = new Promise<string>((resolve, reject) => { resolveLink = resolve; rejectLink = reject; });
  const complete = new Promise<{ plan?: string }>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Callers may only need one promise (quota has no browser link).
  void link.catch(() => {}); void complete.catch(() => {});
  let result: { plan?: string } | undefined, failure: Error | undefined, ending = false;
  let terminate: NodeJS.Timeout | undefined, kill: NodeJS.Timeout | undefined;
  const stopped = new Promise<void>(resolve => child.once('close', code => {
    if (child.pid) isolatedCliPids.delete(child.pid);
    clearTimeout(terminate); clearTimeout(kill); clearTimeout(timer); clearInterval(poll);
    void drainTemporaryProcessGroup(child, 150).finally(() => {
      if (windows) {
        const drained = confirmWindowsQuotaExit(directory, child, code);
        if (drained && code === 124) failure = isolatedLaunchFailed();
        else if (!drained || code !== 0) failure ??= new Error('Windows 额度查询未正常结束，凭据写回尚未确认');
      }
      if (result && !failure) resolveDone(result);
      else { const error = failure || new Error('官方 CLI 未完成登录，请重试'); rejectLink(error); rejectDone(error); }
      resolve();
    });
  }));
  const loginTimedOut = () => { resultDiagnostic('timeout'); finish('Antigravity 登录超时，请重试'); };
  let timer = setTimeout(loginTimedOut, 45000);
  const poll: NodeJS.Timeout | undefined = windows ? undefined : setInterval(() => {
    if (ending || !fs.existsSync(linkFile)) return;
    const value = fs.readFileSync(linkFile, 'utf8'), url = URL.parse(value);
    if (!url || url.origin !== 'https://accounts.google.com' || !url.searchParams.get('state')) return finish('官方 CLI 返回的登录链接无效');
    if (!allowBrowser) {
      stepDiagnostic('query-login-prompt');
      return finish('官方 CLI 请求重新登录，未确认本次续期结果');
    }
    resolveLink(value);
    clearTimeout(timer);
    timer = setTimeout(loginTimedOut, 15 * 60000);
    clearInterval(poll);
  }, 100);
  function finish(reason?: string | Error) {
    if (ending) return;
    ending = true;
    clearTimeout(timer); clearInterval(poll);
    if (reason) { failure = typeof reason === 'string' ? new Error(reason) : reason; rejectLink(failure); }
    child.stdin.end();
    if (windows) {
      // Normal ACP completion lets the official client flush on EOF. A cancellation asks its supervisor to drain the Job.
      if (reason) stopWindowsQuota(directory, child);
      else terminate = setTimeout(() => stopWindowsQuota(directory, child), 8000);
      kill = setTimeout(() => stopTemporaryProcess(child, 'SIGKILL'), reason ? 8000 : 16000);
    } else {
      if (reason) stopTemporaryProcess(child);
      else terminate = setTimeout(() => stopTemporaryProcess(child), 150);
      kill = setTimeout(() => stopTemporaryProcess(child, 'SIGKILL'), 1500);
    }
  }
  const send = (message: object) => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
  child.on('error', () => finish('无法启动官方 Antigravity CLI'));
  child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') finish('Antigravity 登录连接已关闭'); });
  watchUnsupportedSyntax(child.stderr, launch.fingerprint, finish);
  createInterface({ input: child.stdout }).on('line', line => {
    if (ending) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id === 1) {
      if (!message.result) return finish('此版本的 agy 不支持浏览器登录，请运行 agy update 更新后重试');
      send({ id: 2, method: 'authenticate', params: { methodId: 'oauth-personal' } });
    } else if (message.id === 2) {
      if (message.error) {
        const errText = [message.error.code, message.error.message, typeof message.error.data === 'string' ? message.error.data : JSON.stringify(message.error.data ?? '')].join(' ');
        if (isAntigravityRestrictedError(errText)) {
          stepDiagnostic('query-restricted');
          return finish(new AntigravityAccessRestricted());
        }
        return finish(/invalid_grant|refresh token.*(?:expired|revoked|invalid)/i.test(message.error.message || '')
          ? new AntigravityLoginRequired() : '官方 Antigravity 认证失败，请重试或更新凭据');
      }
      result = { plan: antigravityPlan(message.result?._meta?.antigravity?.tier) };
      finish();
    }
  });
  send({ id: 1, method: 'initialize', params: { protocolVersion: 1,
    clientInfo: { name: 'AgentSwitcher', version: require('../package.json').version }, clientCapabilities: {} } });
  return { link, complete, stop: () => { finish('登录已取消'); return stopped; } };
}

type UsageLaunch = ReturnType<typeof cliLaunch>;

function runUsage(launch: UsageLaunch, isolatedDirectory?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const start = () => spawn(launch.command, launch.args, {
    ...launch.options, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const child = isolatedDirectory ? withTemporaryProcess(isolatedDirectory, start) : start();
  if (child.pid && isolatedDirectory) isolatedCliPids.add(child.pid);
  if (child.pid) stepDiagnostic('query-start');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [], errChunks: Buffer[] = [];
    let size = 0, errSize = 0, failure: Error | undefined, kill: NodeJS.Timeout | undefined;
    const stop = (message: string) => {
      if (failure) return;
      failure = new Error(message);
      const windows = process.platform === 'win32';
      if (windows) stopWindowsQuota(launch.options.cwd, child);
      else stopTemporaryProcess(child);
      kill = setTimeout(() => stopTemporaryProcess(child, 'SIGKILL'), windows ? 8000 : 1500);
    };
    const timeout = setTimeout(() => {
      if (!failure) resultDiagnostic('timeout');
      stop('Antigravity 额度查询超时，请稍后重试');
    }, 45000);
    child.on('error', () => { failure ??= new Error('无法启动官方 Antigravity CLI'); });
    watchUnsupportedSyntax(child.stderr, launch.fingerprint, stop);
    // Headless CLI can start an OAuth flow after a network failure. Match its prompt
    // at a line boundary so quoted text inside a successful JSON response is harmless.
    const loginPrompt = '\nAuthentication required. Please visit the URL to log in:';
    for (const stream of [child.stdout, child.stderr]) {
      let tail = '\n';
      stream.on('data', (chunk: Buffer) => {
        if (failure) return;
        size += chunk.length;
        if (size > 2 * 1024 * 1024) return stop('官方 Antigravity CLI 返回的数据过大');
        const text = tail + chunk.toString('utf8');
        if (text.includes(loginPrompt)) {
          stepDiagnostic('query-login-prompt');
          return stop('额度查询未完成，请在 Antigravity 中确认登录状态后重试');
        }
        tail = text.slice(1 - loginPrompt.length);
        if (stream === child.stdout) chunks.push(chunk);
        else if (errSize < 4096) { const part = chunk.subarray(0, 4096 - errSize); errChunks.push(part); errSize += part.length; }
      });
    }
    child.once('close', code => {
      clearTimeout(timeout); clearTimeout(kill);
      if (child.pid && isolatedDirectory) isolatedCliPids.delete(child.pid);
      if (child.pid) stepDiagnostic('query-end');
      void drainTemporaryProcessGroup(child, 150).finally(() => {
        if (process.platform === 'win32' && isolatedDirectory) {
          if (!confirmWindowsQuotaExit(isolatedDirectory, child, code)) failure ??= new Error('无法确认 Windows 额度子进程已退出');
          else if (code === 124) failure = isolatedLaunchFailed();
        }
        if (failure) reject(failure);
        else resolve({ stdout: Buffer.concat(chunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8'), code });
      });
    });
  });
}

const usageArgs = ['-p', '/usage', '--output-format', 'json'];

function classifyUsageError(raw: string): Error | undefined {
  const reason = raw.replace(/https?:\/\/[^\s"'<>]+/gi, '');
  if (/\b(?:429|RESOURCE_EXHAUSTED|too many requests|rate limit(?:ed| exceeded)?)\b/i.test(reason)) {
    stepDiagnostic('query-limited');
    return new Error('Antigravity 暂时限制了额度查询，请稍后重试');
  }
  if (/\b(?:50[0234]|service unavailable|bad gateway)\b/i.test(reason)) {
    stepDiagnostic('query-unavailable');
    return new Error('Antigravity 额度服务暂不可用，请稍后重试');
  }
  if (/(?:\b(?:connection refused|connection reset|no such host|network is unreachable|i\/o timeout|deadline exceeded|dial tcp|proxyconnect|temporary failure in name resolution|eof)\b|tls:)/i.test(reason)) {
    stepDiagnostic('query-network');
    return new Error('无法连接 Antigravity 额度服务，请检查网络后重试');
  }
}

async function readUsage(launch: UsageLaunch, isolatedDirectory?: string): Promise<UsageData> {
  const { stdout, stderr, code } = await runUsage(launch, isolatedDirectory);
  const failedFallback = () => new Error(typeof code === 'number' && code !== 0
    ? `官方 Antigravity CLI 额度查询失败（退出码 ${code}）` : '官方 Antigravity CLI 额度查询失败');
  let response;
  try { response = JSON.parse(stdout); }
  catch {
    if (code === 0) throw new Error('官方 CLI 额度格式无法识别');
    throw classifyUsageError(stderr) ?? failedFallback();
  }
  if (code !== 0 || response?.status === 'ERROR') {
    // CLI diagnostics can contain identifiers and URLs. Return only recognized categories.
    const raw = typeof response?.error === 'string' ? response.error : '';
    const reason = raw.replace(/https?:\/\/[^\s"'<>]+/gi, '');
    const classified = classifyUsageError(raw) ?? (code !== 0 ? classifyUsageError(stderr) : undefined);
    if (classified) throw classified;
    if (response?.status === 'ERROR' && isAntigravityRestrictedError(reason)) {
      stepDiagnostic('query-restricted');
      throw new AntigravityAccessRestricted();
    }
    if (response?.status === 'ERROR' && /\b(?:401|unauthenticated|invalid_token)\b/i.test(reason)) {
      stepDiagnostic('query-access-rejected');
      throw new AntigravityAccessRejected();
    }
    throw failedFallback();
  }
  if (response?.status !== 'SUCCESS' || response.command?.name !== 'usage') throw new Error('官方 CLI 未返回额度');
  return response.command.data || {};
}

function networkEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i.test(name)));
}

/** The official CLI uses its own login. The caller must bind quota to the selected account separately. */
export async function querySharedUsage(): Promise<UsageData> {
  const binary = officialCli();
  const windows = process.platform === 'win32';
  const cwd = windows ? createTemporaryCredentials('agy-quota') : fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ags-shared-usage-'));
  try {
    const args = [...usageArgs, '--settings', '{"disableSlashCommands":false}', '--log-file', windows ? 'NUL' : '/dev/null'];
    return await readUsage(cliLaunch(binary, args, cwd, false, networkEnvironment()));
  } finally {
    if (windows) releaseTemporaryCredentials(cwd);
    else fs.rmSync(cwd, { recursive: true, force: true });
  }
}

export async function queryAccessTokenUsage(email: string | undefined, accessToken: string, expiry?: string): Promise<UsageData> {
  const directory = createTemporaryCredentials('agy-quota');
  try {
    const token = { auth_method: 'consumer', id_token_email: email,
      token: { access_token: accessToken, token_type: 'Bearer', expiry } };
    // Keep network configuration while excluding alternate logins and client overrides.
    const launch = isolatedCli(directory, usageArgs, Buffer.from(JSON.stringify(token)), networkEnvironment());
    return await readUsage(launch, directory);
  } finally { releaseTemporaryCredentials(directory); }
}

export async function queryAccessTokenPlan(email: string | undefined, accessToken: string, expiry?: string): Promise<string | undefined> {
  const directory = createTemporaryCredentials('agy-quota');
  try {
    const token = { auth_method: 'consumer', id_token_email: email,
      token: { access_token: accessToken, token_type: 'Bearer', expiry } };
    return (await startAcpLogin(directory, false, Buffer.from(JSON.stringify(token)), networkEnvironment()).complete).plan;
  } finally { releaseTemporaryCredentials(directory); }
}

/** Verification seeds have no email and must obtain the requested identity from the official output. */
export function matchesQuotaIdentity(expected: string, input: NativeToken, output: NativeToken): boolean {
  const from = nativeTokenIdentity(input), to = nativeTokenIdentity(output);
  if (to === expected) return from === expected || !tokenEmail(input);
  return from === expected && input.token.refresh_token === output.token.refresh_token &&
    (!tokenEmail(input) || !tokenEmail(output));
}

export async function completeAntigravityImport(directory: string, token: string) {
  if (antigravityCliStatus().state !== 'ready') throw new Error('请安装或更新官方 agy CLI，或使用完整凭据 JSON。');
  atomicWrite(cliTokenPath(directory), JSON.stringify({
    auth_method: 'consumer', token: { refresh_token: token },
  }));
  return (await startAcpLogin(directory, false).complete).plan;
}

export async function queryIsolatedUsage(original: Buffer, identity: string, refreshToken?: string) {
  const directory = createTemporaryCredentials('agy-quota');
  try {
    markTemporaryCredentialsPending(directory, identity, refreshToken, original);
  } catch (error) {
    releaseTemporaryCredentials(directory);
    throw error;
  }
  try {
    let data: UsageData | undefined, plan: string | undefined, error: Error | undefined;
    try {
      atomicWrite(cliTokenPath(directory), original);
      const auth = startAcpLogin(directory, false);
      ({ plan } = await auth.complete);
    } catch (failure) { error = failure as Error; }
    const output = readDrainedAntigravityQuota(directory);
    const seed = parseNativeToken(original);
    let rotated = output ?? original;
    if (output && !output.equals(original)) {
      try { rotated = bindNativeTokenIdentity(output, seed); }
      catch { /* Preserve unrecognized output for the existing identity and recovery checks. */ }
    }
    const changed = !!output && !rotated.equals(original);
    if (changed) recordAntigravityQuotaOutput(directory, output, rotated);
    else releaseTemporaryCredentials(directory);
    if (!error) {
      try {
        const credential = parseNativeToken(rotated), email = tokenEmail(credential);
        if (!matchesQuotaIdentity(identity, seed, credential)) throw new Error('官方 CLI 返回的账号与查询目标不一致');
        const bearer = findQuotaBearer(credential);
        if (!bearer) throw new Error('官方 CLI 完成认证后未提供可用的访问令牌');
        // /usage cannot rotate again, even if the bearer expires or its response is lost.
        data = await queryAccessTokenUsage(email, bearer.accessToken, bearer.expiry);
      } catch (failure) { error = failure as Error; }
    }
    return { data, plan, error, rotated, temporaryDirectory: changed ? directory : undefined };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error('额度查询未完成');
    if (error instanceof PendingQuotaConflict) stepDiagnostic(error.diagnostic);
    failure.message += `；临时凭据已保留在 ${directory}`;
    throw failure;
  }
}
