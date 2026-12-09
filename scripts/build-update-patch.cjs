'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ZipFile } = require('yazl');

const root = path.resolve(__dirname, '..');
const rawFs = (() => { try { return require('original-fs'); } catch { return fs; } })();
const WIN_HELPERS = ['AgySandbox.exe', 'AntigravityCredential.exe', 'DesktopWindows.exe'];
const FIXED_MTIME = new Date(0);

function normalizePlatform(value) {
  if (value === 'mac' || value === 'darwin') return 'darwin';
  if (value === 'win' || value === 'win32') return 'win32';
  throw new Error(`不支持的增量包目标平台: ${value}`);
}

function findMacApp(releaseDir, arch, version) {
  const candidates = [
    path.join(releaseDir, `mac-${arch}`, 'AgentSwitcher.app'),
    path.join(releaseDir, 'mac', 'AgentSwitcher.app'),
  ];
  const appDir = candidates.find(dir => rawFs.existsSync(path.join(dir, 'Contents', 'Info.plist')));
  if (!appDir) throw new Error(`未找到已打包的 macOS 应用目录 (${arch})`);
  const asar = path.join(appDir, 'Contents', 'Resources', 'app.asar');
  const plist = path.join(appDir, 'Contents', 'Info.plist');
  if (!rawFs.statSync(asar).isFile()) throw new Error(`缺少 app.asar: ${asar}`);
  const plistText = rawFs.readFileSync(plist, 'utf8');
  const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plistText);
  if (match?.[1]?.trim() !== version) throw new Error(`Info.plist 版本 (${match?.[1]}) 与预期版本 (${version}) 不符`);
  return [
    { entry: 'bundle.bin', file: asar },
    { entry: 'Info.plist', file: plist },
  ];
}

function findWindowsApp(releaseDir, arch) {
  const candidates = [
    path.join(releaseDir, 'win-unpacked'),
    path.join(releaseDir, `win-${arch}-unpacked`),
  ];
  const appDir = candidates.find(dir => rawFs.existsSync(path.join(dir, 'resources', 'app.asar')));
  if (!appDir) throw new Error(`未找到已打包的 Windows 应用目录 (${arch})`);
  const asar = path.join(appDir, 'resources', 'app.asar');
  if (!rawFs.statSync(asar).isFile()) throw new Error(`缺少 app.asar: ${asar}`);
  const helpersDir = path.join(appDir, 'resources', 'app.asar.unpacked', 'dist', 'windows-helpers');
  const entries = [{ entry: 'bundle.bin', file: asar }];
  for (const helper of WIN_HELPERS) {
    const file = path.join(helpersDir, helper);
    if (!rawFs.existsSync(file) || !rawFs.statSync(file).isFile()) throw new Error(`缺少 Windows 辅助程序: ${file}`);
    entries.push({ entry: `helpers/${helper}`, file });
  }
  return entries;
}

function buildUpdatePatch({ platform: rawPlatform, arch, releaseDir = path.join(root, 'release'), version } = {}) {
  const platform = normalizePlatform(rawPlatform);
  const pkgVersion = version || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const { releasePatchAssetName } = require('../dist/release-manifest');
  const patchName = releasePatchAssetName(pkgVersion, platform, arch);
  if (!patchName) throw new Error(`不支持的增量包目标架构: ${platform}/${arch}`);
  const entries = platform === 'darwin' ? findMacApp(releaseDir, arch, pkgVersion) : findWindowsApp(releaseDir, arch);
  const output = path.join(releaseDir, patchName);
  const temp = `${output}.tmp-${process.pid}`;
  return new Promise((resolve, reject) => {
    const zip = new ZipFile();
    const out = rawFs.createWriteStream(temp, { mode: 0o644 });
    const fail = error => {
      try { rawFs.rmSync(temp, { force: true }); } catch {}
      reject(error);
    };
    out.once('error', fail);
    out.once('close', () => {
      try { rawFs.renameSync(temp, output); resolve(output); } catch (error) { fail(error); }
    });
    zip.outputStream.once('error', fail).pipe(out);
    for (const item of entries) {
      zip.addBuffer(rawFs.readFileSync(item.file), item.entry, { mtime: FIXED_MTIME, mode: 0o100644, compress: true });
    }
    zip.end();
  });
}

module.exports = { buildUpdatePatch };
if (require.main === module) {
  const [platform, arch] = process.argv.slice(2);
  if (!platform || !arch) {
    console.error('用法: node scripts/build-update-patch.cjs <mac|win> <arm64|x64>');
    process.exit(1);
  }
  buildUpdatePatch({ platform, arch })
    .then(file => console.log(file))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
