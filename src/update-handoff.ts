import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { shell } from 'electron';
import unzipper from 'unzipper';
import { createPrivateWindowsDirectory } from './private-files';
import { currentRuntimeMeta } from './release-manifest';

const exec = promisify(execFile);
const rawFs: typeof fs = (() => { try { return require('original-fs'); } catch { return fs; } })();
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
const WIN_HELPERS = ['AgySandbox', 'AntigravityCredential', 'DesktopWindows'] as const;
export const MANAGED_UPDATE_ASSET_RE = /^AgentSwitcher-(?:Patch-|Setup-)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(?:arm64|x64|win-x64)\.(?:dmg|exe|zip)$/;
const INSTALL_STAGE_RE = /^ags-install-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PAYLOAD_FILES = new Set(['bundle.bin', 'Info.plist']);
const HELPER_FILES = new Set<string>(WIN_HELPERS.map(name => `${name}.exe`));
const adhocCache = new Map<string, boolean>();

export class InvalidMacBundle extends Error {
  static readonly messageForUser = '此版本的安装包缺少完整的 AgentSwitcher.app，请稍后检查新版或查看 GitHub 项目页';
  constructor() { super(InvalidMacBundle.messageForUser); }
}
export class InvalidPatchBundle extends Error {
  constructor(cause?: unknown, message = '增量更新包校验未通过，已切换为完整安装包') {
    super(message, cause !== undefined ? { cause } : undefined);
  }
}
export interface UpdateHandoff { launch(): Promise<void>; dispose(): Promise<void> }
export interface InstallEnvironment {
  platform: string; isPackaged?: boolean; execPath?: string; electronVersion?: string; runtimeId?: string;
}

function writableBundle(environment: InstallEnvironment): string | undefined {
  if (!environment.isPackaged || environment.platform !== 'darwin') return;
  const exe = environment.execPath ?? process.execPath, bundle = path.resolve(exe, '../../..');
  if (path.basename(bundle) !== 'AgentSwitcher.app' || exe !== path.join(bundle, 'Contents/MacOS/AgentSwitcher')) return;
  try {
    const target = fs.realpathSync(bundle);
    if (target !== bundle || /^\/Volumes\/|\/AppTranslocation\//i.test(target)) return;
    for (const dir of [target, path.dirname(target)]) fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return target;
  } catch { return; }
}

function isAdhocMacBundle(target: string): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    const stat = fs.statSync(target);
    const key = `${target}:${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
    const cached = adhocCache.get(key);
    if (cached !== undefined) return cached;
    const res = spawnSync('/usr/bin/codesign', ['-dv', target], { encoding: 'utf8', timeout: 5000 });
    const adhoc = res.status === 0 && /^Signature=adhoc$/m.test(res.stderr || '');
    if (adhocCache.size > 16) adhocCache.clear();
    adhocCache.set(key, adhoc);
    return adhoc;
  } catch { return false; }
}

function writableWindowsResources(environment: InstallEnvironment): string | undefined {
  if (!environment.isPackaged || environment.platform !== 'win32') return;
  const exe = environment.execPath ?? process.execPath;
  if (!exe || !path.isAbsolute(exe)) return;
  const resources = path.join(path.dirname(exe), 'resources');
  try {
    if (!rawFs.lstatSync(exe, { throwIfNoEntry: false })?.isFile() ||
        !rawFs.lstatSync(path.join(resources, 'app.asar'), { throwIfNoEntry: false })?.isFile()) return;
    fs.accessSync(resources, fs.constants.W_OK | fs.constants.X_OK);
    const helpers = path.join(resources, 'app.asar.unpacked', 'dist', 'windows-helpers');
    if (fs.existsSync(helpers)) fs.accessSync(helpers, fs.constants.W_OK | fs.constants.X_OK);
    return resources;
  } catch { return; }
}

export function patchableRuntimeId(environment: InstallEnvironment): string | undefined {
  if (!environment.isPackaged) return;
  let runtimeId = environment.runtimeId;
  if (runtimeId !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(runtimeId)) return;
  } else {
    const meta = currentRuntimeMeta();
    if (!meta || (environment.electronVersion ?? process.versions.electron) !== meta.electron) return;
    runtimeId = meta.runtimeId;
  }
  if (environment.platform === 'darwin') {
    const target = writableBundle(environment);
    if (!target ||
        !rawFs.lstatSync(path.join(target, 'Contents/Resources/app.asar'), { throwIfNoEntry: false })?.isFile() ||
        !rawFs.lstatSync(path.join(target, 'Contents/Info.plist'), { throwIfNoEntry: false })?.isFile() ||
        !isAdhocMacBundle(target)) return;
    return runtimeId;
  }
  if (environment.platform === 'win32' && writableWindowsResources(environment)) return runtimeId;
}

export function installMode(environment: InstallEnvironment): 'open' | 'restart' {
  return environment.platform === 'win32' || writableBundle(environment) ? 'restart' : 'open';
}

export function privateInstallStage(): string {
  const local = process.platform === 'win32' && process.env.LOCALAPPDATA;
  const root = local && path.isAbsolute(local) && fs.existsSync(local)
    ? fs.realpathSync(local) : fs.realpathSync(os.tmpdir());
  if (process.platform === 'win32') {
    const base = path.join(root, 'AGS-Temp');
    const dir = path.join(base, 'ags-install-' + randomUUID());
    createPrivateWindowsDirectory(dir, [base], '安装暂存目录，请检查本地应用数据目录权限，或从下载目录手动运行安装包');
    return dir;
  }
  const dir = path.join(root, 'ags-install-' + randomUUID());
  const parent = fs.statSync(root);
  if ((parent.uid !== process.getuid!() && parent.uid !== 0) || ((parent.mode & 0o022) && !(parent.mode & 0o1000)))
    throw new Error('暂存目录权限不安全，无法准备安装');
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

function pruneManagedPayload(payloadDir: string): boolean {
  const stat = fs.lstatSync(payloadDir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  const entries = fs.readdirSync(payloadDir);
  if (entries.some(name => name !== 'helpers' && !PAYLOAD_FILES.has(name))) return false;
  if (entries.includes('helpers')) {
    const helpersDir = path.join(payloadDir, 'helpers');
    const hStat = fs.lstatSync(helpersDir, { throwIfNoEntry: false });
    if (!hStat || hStat.isSymbolicLink() || !hStat.isDirectory()) return false;
    const helpers = fs.readdirSync(helpersDir);
    if (helpers.some(name => !HELPER_FILES.has(name) || !fs.lstatSync(path.join(helpersDir, name)).isFile())) return false;
    for (const name of helpers) fs.rmSync(path.join(helpersDir, name), { force: true });
    fs.rmdirSync(helpersDir);
  }
  for (const name of entries.filter(n => n !== 'helpers')) {
    const file = path.join(payloadDir, name);
    if (!fs.lstatSync(file).isFile()) return false;
    fs.rmSync(file, { force: true });
  }
  fs.rmdirSync(payloadDir);
  return true;
}

export function pruneOrphanInstallStages(platform: string = process.platform, now = Date.now()): void {
  const win = platform === 'win32';
  const minAge = win ? 60_000 : 3600_000;
  const roots = new Set<string>();
  try {
    const local = win && process.env.LOCALAPPDATA;
    if (local && path.isAbsolute(local) && fs.existsSync(local)) roots.add(path.join(fs.realpathSync(local), 'AGS-Temp'));
    const tmp = fs.realpathSync(os.tmpdir());
    roots.add(win ? path.join(tmp, 'AGS-Temp') : tmp);
  } catch { /* Best-effort orphan stage discovery. */ }
  for (const root of roots) {
    let names: string[];
    try {
      if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
      names = fs.readdirSync(root);
    } catch { continue; }
    for (const name of names) {
      if (!INSTALL_STAGE_RE.test(name)) continue;
      const stage = path.join(root, name);
      try {
        const stat = fs.lstatSync(stage);
        if (stat.isSymbolicLink() || !stat.isDirectory() || now - stat.mtimeMs < minAge) continue;
        if (!win && typeof process.getuid === 'function' && stat.uid !== process.getuid()) continue;
        const items = fs.readdirSync(stage);
        if (items.some(item => item !== 'payload' && !MANAGED_UPDATE_ASSET_RE.test(item))) continue;
        if (items.includes('payload') && !pruneManagedPayload(path.join(stage, 'payload'))) continue;
        for (const item of items.filter(i => i !== 'payload')) {
          const file = path.join(stage, item);
          if (!fs.lstatSync(file).isFile()) continue;
          fs.rmSync(file, { force: true });
        }
        fs.rmdirSync(stage);
      } catch { /* Busy or modified directories remain untouched until a later launch. */ }
    }
  }
}

function detached(file: string, args: string[], env = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, env, cwd: os.tmpdir() });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function readAsarJson(bundle: Buffer, segments: readonly string[]): any {
  if (bundle.length < 20 || bundle.readUInt32LE(0) !== 4) throw new InvalidPatchBundle();
  const headerPayload = bundle.readUInt32LE(4), jsonLen = bundle.readUInt32LE(12), dataOffset = 8 + headerPayload;
  if (headerPayload < 12 || dataOffset > bundle.length || 16 + jsonLen > dataOffset) throw new InvalidPatchBundle();
  let node: any;
  try { node = JSON.parse(bundle.subarray(16, 16 + jsonLen).toString('utf8')); } catch { throw new InvalidPatchBundle(); }
  for (const seg of segments) node = node?.files?.[seg];
  const offset = Number(node?.offset), size = Number(node?.size);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size <= 0 ||
      node?.unpacked || dataOffset + offset + size > bundle.length) throw new InvalidPatchBundle();
  try { return JSON.parse(bundle.subarray(dataOffset + offset, dataOffset + offset + size).toString('utf8')); }
  catch { throw new InvalidPatchBundle(); }
}

async function extractVerifiedPatch(image: string, payloadDir: string, platform: string, version: string): Promise<void> {
  const expected = platform === 'darwin'
    ? new Set(['bundle.bin', 'Info.plist'])
    : new Set(['bundle.bin', ...WIN_HELPERS.map(name => `helpers/${name}.exe`)]);
  let zip: unzipper.CentralDirectory;
  try {
    const stat = await rawFs.promises.lstat(image);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PATCH_BYTES) throw new InvalidPatchBundle('patch-stat');
    zip = await unzipper.Open.buffer(await rawFs.promises.readFile(image));
  } catch (error) {
    throw error instanceof InvalidPatchBundle ? error : new InvalidPatchBundle(error);
  }
  if (zip.files.length > 16) throw new InvalidPatchBundle();
  const extracted = new Map<string, Buffer>();
  let total = 0;
  for (const entry of zip.files) {
    if (entry.type === 'Directory') continue;
    const mode = entry.externalFileAttributes >>> 16;
    if ((mode & 0o170000) === 0o120000 || !expected.has(entry.path) || extracted.has(entry.path) ||
        entry.uncompressedSize > MAX_PATCH_BYTES) throw new InvalidPatchBundle();
    const chunks: Buffer[] = [];
    for await (const chunk of entry.stream()) {
      total += chunk.length;
      if (total > MAX_PATCH_BYTES) throw new InvalidPatchBundle();
      chunks.push(chunk);
    }
    extracted.set(entry.path, Buffer.concat(chunks));
  }
  if (extracted.size !== expected.size) throw new InvalidPatchBundle();
  const bundle = extracted.get('bundle.bin')!;
  if (readAsarJson(bundle, ['package.json'])?.version !== version) throw new InvalidPatchBundle();
  if (platform === 'darwin') {
    const plist = extracted.get('Info.plist')!.toString('utf8');
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    if (match?.[1]?.trim() !== version) throw new InvalidPatchBundle();
  } else {
    const manifest = readAsarJson(bundle, ['dist', 'windows-helpers', 'sha256.json']);
    for (const name of WIN_HELPERS) {
      const digest = createHash('sha256').update(extracted.get(`helpers/${name}.exe`)!).digest('hex');
      if (typeof manifest?.[name] !== 'string' || manifest[name] !== digest) throw new InvalidPatchBundle();
    }
  }
  rawFs.mkdirSync(payloadDir, { recursive: true, mode: 0o700 });
  for (const [rel, bytes] of extracted) {
    const dest = path.join(payloadDir, rel);
    rawFs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    rawFs.writeFileSync(dest, bytes, { mode: 0o600 });
  }
}

// NSIS's --force-run starts the installed application even for a silent update.
const windowsInstall = `
$ErrorActionPreference = 'Stop'
Wait-Process -Id ([int]$env:AGS_UPDATE_PARENT) -ErrorAction SilentlyContinue
try {
  # Process.Start retains the native handle even if the installer exits immediately.
  $installer = [Diagnostics.Process]::Start($env:AGS_UPDATE_FILE, '/S --updated --force-run')
  if ($null -eq $installer) { throw 'Installer did not start' }
  $installer.WaitForExit()
  if ($installer.ExitCode -ne 0) { throw 'Installation failed' }
} catch {
  if ($env:AGS_ORIGINAL_APP) { Start-Process -FilePath $env:AGS_ORIGINAL_APP }
} finally {
  if ($null -ne $installer) { $installer.Dispose() }
  $stage = Split-Path -Parent $env:AGS_UPDATE_FILE
  for ($attempt = 1; $attempt -le 20; $attempt++) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    if ($attempt -eq 20 -or !(Test-Path -LiteralPath $stage -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
}`;

const windowsPatchInstall = `
$ErrorActionPreference = 'Stop'
Wait-Process -Id ([int]$env:AGS_UPDATE_PARENT) -ErrorAction SilentlyContinue
$stage = Split-Path -Parent $env:AGS_UPDATE_PAYLOAD
$res = Join-Path (Split-Path -Parent $env:AGS_ORIGINAL_APP) 'resources'
$asar = Join-Path $res 'app.asar'
$asarNew = Join-Path $res 'app.asar.ags-new'
$asarBak = Join-Path $res 'app.asar.ags-bak'
$distDir = Join-Path $res 'app.asar.unpacked\\dist'
$helpersDir = Join-Path $distDir 'windows-helpers'
$helpersNew = Join-Path $distDir 'windows-helpers.ags-new'
$helpersBak = Join-Path $distDir 'windows-helpers.ags-bak'
$movedAsar = $false
$movedHelpers = $false
try {
  Remove-Item -LiteralPath $asarNew, $asarBak, $helpersNew, $helpersBak -Recurse -Force -ErrorAction SilentlyContinue
  [IO.Directory]::CreateDirectory($distDir) | Out-Null
  Copy-Item -LiteralPath (Join-Path $env:AGS_UPDATE_PAYLOAD 'bundle.bin') -Destination $asarNew -Force
  Copy-Item -LiteralPath (Join-Path $env:AGS_UPDATE_PAYLOAD 'helpers') -Destination $helpersNew -Recurse -Force
  for ($i = 1; ; $i++) {
    try { Move-Item -LiteralPath $asar -Destination $asarBak -Force; $movedAsar = $true; break }
    catch { if ($i -ge 20) { throw }; Start-Sleep -Milliseconds 150 }
  }
  Move-Item -LiteralPath $asarNew -Destination $asar -Force
  if (Test-Path -LiteralPath $helpersDir) {
    for ($i = 1; ; $i++) {
      try { Move-Item -LiteralPath $helpersDir -Destination $helpersBak -Force; $movedHelpers = $true; break }
      catch { if ($i -ge 20) { throw }; Start-Sleep -Milliseconds 150 }
    }
  }
  Move-Item -LiteralPath $helpersNew -Destination $helpersDir -Force
  if ($env:AGS_ORIGINAL_APP) {
    $proc = Start-Process -FilePath $env:AGS_ORIGINAL_APP -PassThru
    if ($null -eq $proc) { throw 'Application did not restart' }
  }
  Remove-Item -LiteralPath $asarBak, $helpersBak -Recurse -Force -ErrorAction SilentlyContinue
} catch {
  if ($movedHelpers) {
    Remove-Item -LiteralPath $helpersDir -Recurse -Force -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $helpersBak -Destination $helpersDir -Force -ErrorAction SilentlyContinue
  }
  if ($movedAsar) {
    Remove-Item -LiteralPath $asar -Force -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $asarBak -Destination $asar -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $asarNew, $helpersNew -Recurse -Force -ErrorAction SilentlyContinue
  if ($env:AGS_ORIGINAL_APP) { Start-Process -FilePath $env:AGS_ORIGINAL_APP -ErrorAction SilentlyContinue }
  exit 1
} finally {
  for ($attempt = 1; $attempt -le 20; $attempt++) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    if ($attempt -eq 20 -or !(Test-Path -LiteralPath $stage -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
}`;

// Both the cancellation path and the detached installer release the same private,
// read-only mount. Retry an ordinary eject before forcing only this mount point.
const macDetach = `
detachImage() {
  /usr/bin/hdiutil detach "$1" || { /bin/sleep 0.4; /usr/bin/hdiutil detach "$1"; } || /usr/bin/hdiutil detach -force "$1"
}`;

const macSwapFns = `
originalPresent() { [ "$(/usr/bin/stat -f '%d:%i' "$target")" = "$original" ]; }
swap() {
  /usr/bin/osascript -l JavaScript -e 'ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]); function run(a) { if ($.renamex_np(a[0], a[1], 2) !== 0) throw Error("swap failed"); }' "$1" "$2"
}`;

const macInstall = macDetach + macSwapFns + `
pid=$1; image=$2; mount=$3; target=$4; original=$5; work=
stage=$(/usr/bin/dirname "$image")
cleanup() {
  if [ -n "$work" ]; then /bin/rm -rf "$work"; fi
  if detachImage "$mount"; then /bin/rmdir "$mount"; /bin/rm -f "$image"; /bin/rmdir "$stage"; fi
}
trap cleanup EXIT
while /bin/kill -0 "$pid" 2>/dev/null; do /bin/sleep 0.2; done
work=$(/usr/bin/mktemp -d "$(/usr/bin/dirname "$target")/.ags-install.XXXXXX") &&
  /usr/bin/ditto --noqtn "$mount/AgentSwitcher.app" "$work/AgentSwitcher.app" &&
  originalPresent && swap "$work/AgentSwitcher.app" "$target" || { originalPresent && /usr/bin/open "$target"; exit 1; }
if ! /usr/bin/open "$target"; then
  if swap "$work/AgentSwitcher.app" "$target"; then /usr/bin/open "$target"; else work=''; fi
  exit 1
fi`;

const macPatchInstall = macSwapFns + `
pid=$1; payload=$2; target=$3; original=$4; work=
stage=$(/usr/bin/dirname "$payload")
cleanup() {
  if [ -n "$work" ]; then /bin/rm -rf "$work"; fi
  /bin/rm -rf "$stage"
}
trap cleanup EXIT
while /bin/kill -0 "$pid" 2>/dev/null; do /bin/sleep 0.2; done
work=$(/usr/bin/mktemp -d "$(/usr/bin/dirname "$target")/.ags-install.XXXXXX") &&
  originalPresent &&
  /usr/bin/ditto --noqtn "$target" "$work/AgentSwitcher.app" &&
  /bin/cp -f "$payload/bundle.bin" "$work/AgentSwitcher.app/Contents/Resources/app.asar" &&
  /bin/cp -f "$payload/Info.plist" "$work/AgentSwitcher.app/Contents/Info.plist" &&
  /usr/bin/codesign --force --sign - "$work/AgentSwitcher.app" &&
  /usr/bin/codesign --verify --deep --strict "$work/AgentSwitcher.app" &&
  originalPresent && swap "$work/AgentSwitcher.app" "$target" || { originalPresent && /usr/bin/open "$target"; exit 1; }
if ! /usr/bin/open "$target"; then
  if swap "$work/AgentSwitcher.app" "$target"; then /usr/bin/open "$target"; else work=''; fi
  exit 1
fi`;

/** Called only with a private copy whose signed hash has just been checked. */
export async function prepareHandoff(image: string, environment: InstallEnvironment, patchVersion?: string): Promise<UpdateHandoff & { mode: 'open' | 'restart' }> {
  const stage = path.dirname(image);
  if (patchVersion) {
    const payload = path.join(stage, 'payload');
    const disposePatch = async () => { await rawFs.promises.rm(stage, { recursive: true, force: true }); };
    try {
      if (!patchableRuntimeId(environment)) throw new InvalidPatchBundle();
      await extractVerifiedPatch(image, payload, environment.platform, patchVersion);
      await rawFs.promises.rm(image, { force: true });
      const target = writableBundle(environment);
      const original = target ? (() => { const s = fs.statSync(target, { bigint: true }); return `${s.dev}:${s.ino}`; })() : '';
      return { mode: 'restart', dispose: disposePatch, async launch() {
        if (target) return detached('/bin/sh', ['-c', macPatchInstall, 'ags-patch', String(process.pid), payload, target, original]);
        const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
        return detached(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsPatchInstall], {
          ...process.env, AGS_UPDATE_PAYLOAD: payload, AGS_UPDATE_PARENT: String(process.pid),
          AGS_ORIGINAL_APP: environment.execPath ?? process.execPath,
        });
      } };
    } catch (error) { await disposePatch(); throw error; }
  }
  const target = writableBundle(environment);
  const mount = path.join(stage, 'volume');
  let mounted = false;
  const dispose = async () => {
    if (mounted) {
      await exec('/bin/sh', ['-c', macDetach + '\ndetachImage "$1"', 'ags-detach', mount], { timeout: 60000 });
      mounted = false;
    }
    // Never recurse into a mount that may still be active.
    await fs.promises.rmdir(mount).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await fs.promises.rm(image, { force: true });
    await fs.promises.rmdir(stage);
  };
  try {
    let original = '';
    if (target) {
      const stat = fs.statSync(target, { bigint: true });
      original = stat.dev + ':' + stat.ino;
      fs.mkdirSync(mount, { mode: 0o700 });
      await exec('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, image], { timeout: 60000 });
      mounted = true;
      const source = path.join(mount, 'AgentSwitcher.app');
      if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory() ||
          !fs.statSync(path.join(source, 'Contents/MacOS/AgentSwitcher'), { throwIfNoEntry: false })?.isFile())
        throw new InvalidMacBundle();
    }
    return { mode: target || environment.platform === 'win32' ? 'restart' : 'open', dispose, async launch() {
      if (target) return detached('/bin/sh', ['-c', macInstall, 'ags-update', String(process.pid), image, mount, target, original]);
      if (environment.platform === 'win32') {
        const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
        return detached(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsInstall], {
          ...process.env, AGS_UPDATE_FILE: image, AGS_UPDATE_PARENT: String(process.pid),
          AGS_ORIGINAL_APP: environment.isPackaged ? environment.execPath ?? process.execPath : '',
        });
      }
      // The disk image launcher may open its backing file asynchronously. Leave this
      // private system-temporary copy available to macOS after the application exits.
      if (await shell.openPath(image)) throw new Error('无法打开已校验的安装包，请重试');
    } };
  } catch (error) { await dispose(); throw error; }
}
