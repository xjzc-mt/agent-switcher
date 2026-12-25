import { replacePrivateFile } from './private-files';
import fs from 'fs';
import path from 'path';
import { createHash, KeyObject } from 'crypto';
import { session, shell, DownloadItem, Session } from 'electron';
import { pipeline } from 'node:stream/promises';
import {
  installMode, InvalidMacBundle, InvalidPatchBundle, MANAGED_UPDATE_ASSET_RE, patchableRuntimeId,
  prepareHandoff, privateInstallStage, pruneOrphanInstallStages, type InstallEnvironment, type UpdateHandoff,
} from './update-handoff';
import {
  manifestName, PatchReleaseManifest, releaseAssetName, releasePatchAssetName,
  ReleaseManifest, trustedReleaseKey, verifyPatchManifest, verifyReleaseManifest,
} from './release-manifest';

const REPO_PATH = '/xjzc-mt/agent-switcher';
const REPO = `https://github.com${REPO_PATH}`;
const LATEST = `${REPO}/releases/latest`;
const ATOM = `${REPO}/releases.atom`;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DIRECTORY_PREFIX = 'AgentSwitcher-update-';
const MANAGED_ASSET_RE = MANAGED_UPDATE_ASSET_RE;
const RETIRED_VERSIONS = new Set(['1.0.0', '1.0.1']);
const stableVersion = (value: unknown): value is string => typeof value === 'string' && value.length < 80 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
export function newerVersion(version: string, current: string): boolean {
  if (!stableVersion(version) || !stableVersion(current) || RETIRED_VERSIONS.has(version)) return false;
  const a = version.split('.').map(BigInt), b = current.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export interface UpdateRelease {
  version: string; name: string; size: number; url: string;
  notes: string; publishedAt: string; downloadable: boolean;
}
export interface UpdateState {
  currentVersion: string;
  status: 'idle' | 'checking' | 'available' | 'current' | 'unavailable' | 'error' | 'downloading' | 'verifying' | 'downloaded';
  errorStage?: 'check' | 'download';
  installMode: 'restart' | 'open';
  autoCheck: boolean; autoDownload: boolean; lastCheckedAt?: number;
  message?: string; progress?: number; release?: UpdateRelease;
}
interface FullAssetRecord { name: string; size: number; assetUrl: string; manifest?: ReleaseManifest }
interface PatchAssetRecord { name: string; size: number; assetUrl: string; manifest: PatchReleaseManifest }
interface ReleaseRecord {
  info: UpdateRelease; assetUrl: string; manifest?: ReleaseManifest;
  full?: FullAssetRecord; patch?: PatchAssetRecord; patchDisabled?: boolean; invalidBundle?: boolean;
}
interface Options extends InstallEnvironment {
  currentVersion: string; userDataDir: string; downloadsDir: string;
  legacyDownloadsDirs?: string[]; desktopDir?: string; deferMaintenance?: boolean;
  arch: string; autoDownload?: boolean; onChange: (state: UpdateState) => void;
}
interface ActiveDownload {
  record: ReleaseRecord; directory: string; partial: string; destination: string;
  receivedBytes: number; manual: boolean; item?: DownloadItem; timeout?: ReturnType<typeof setTimeout>;
}

function releaseUrl(tag: string) { return `${REPO}/releases/tag/${encodeURIComponent(tag)}`; }
function assetUrl(tag: string, name: string) { return `${REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`; }
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos|#39);/gi, (match, code: string) => {
    const lower = code.toLowerCase();
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'amp') return '&';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39') return "'";
    const cp = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
  });
}
function parseAtomRelease(xml: string, tagUrl: string): { notes: string; publishedAt: string } {
  for (const match of xml.matchAll(/<entry\b[\s\S]*?<\/entry>/g)) {
    const entry = match[0];
    const links = [...entry.matchAll(/<link\b[^>]*\bhref="([^"]+)"[^>]*\/?>/g)].map(item => decodeEntities(item[1]));
    if (!links.includes(tagUrl)) continue;
    const publishedAt = /<updated>([^<]+)<\/updated>/.exec(entry)?.[1]?.trim() || '';
    const rawContent = /<content\b[^>]*>([\s\S]*?)<\/content>/.exec(entry)?.[1] || '';
    const html = decodeEntities(rawContent);
    const notes = decodeEntities(
      html
        .replace(/<\/p>\s*<(?:ul|ol)\b[^>]*>\s*/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/li>\s*/gi, '\n')
        .replace(/<\/(?:p|div|h[1-6]|ul|ol|blockquote|pre)>\s*/gi, '\n\n')
        .replace(/<[^>]+>/g, '')
    ).replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 8000);
    return { notes, publishedAt };
  }
  return { notes: '', publishedAt: '' };
}
function releaseNotice(expectedName: string, hasAsset: boolean, hasManifest: boolean, invalidBundle?: boolean): string | undefined {
  if (invalidBundle) return InvalidMacBundle.messageForUser;
  if (!expectedName) return '请前往 GitHub 发布页查看适用于此系统的安装包';
  if (!hasAsset) return '此版本没有适用于当前系统和架构的安装包，可在 GitHub 项目页查看发布信息';
  if (!hasManifest) return '此版本缺少有效的发布者签名，可在 GitHub 项目页查看发布信息';
  return undefined;
}
async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

/** GitHub metadata and native downloads are isolated from account services and renderer URLs. */
export class AppUpdates {
  private state: UpdateState;
  private record?: ReleaseRecord;
  private downloadedPath?: string;
  private cancelledVersion?: string;
  private active?: ActiveDownload;
  private checking?: Promise<UpdateState>;
  private request?: AbortController;
  private nextAutomaticCheck = 0;
  private retryAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private maintenanceTimer?: ReturnType<typeof setTimeout>;
  private maintenanceStepTimer?: ReturnType<typeof setImmediate>;
  private maintenanceDone = false;
  private stopped = false;
  private desktopShortcutEnsured = false;
  private legacyDownloadsPruned = false;
  private readonly file: string;
  private readonly network: Session;
  private readonly onWillDownload = (event: Electron.Event, item: DownloadItem) => this.acceptDownload(event, item);

  constructor(private readonly options: Options, private readonly releaseKey: KeyObject | undefined = trustedReleaseKey()) {
    this.file = path.join(options.userDataDir, 'app-updates.json');
    this.state = {
      currentVersion: options.currentVersion, status: 'idle',
      autoCheck: true, autoDownload: options.autoDownload ?? true, installMode: installMode(options),
    };
    this.readCache();
    if (!options.deferMaintenance) {
      this.maintenanceDone = true;
      this.pruneOrphanDownloads();
      pruneOrphanInstallStages(options.platform);
      this.ensureDesktopShortcutOnce();
    }
    this.network = session.fromPartition('ags-app-updates');
    this.network.on('will-download', this.onWillDownload);
  }

  getState(): UpdateState {
    return { ...this.state, release: this.record ? { ...this.record.info } : undefined };
  }
  private changed(values: Partial<UpdateState>) {
    Object.assign(this.state, values);
    this.options.onChange(this.getState());
  }
  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    replacePrivateFile(this.file, JSON.stringify({
      autoCheck: this.state.autoCheck, autoDownload: this.state.autoDownload,
      ...(this.desktopShortcutEnsured ? { desktopShortcutEnsured: true } : {}),
      ...(this.legacyDownloadsPruned ? { legacyDownloadsPruned: true } : {}),
      lastCheckedAt: this.state.lastCheckedAt, nextAutomaticCheck: this.nextAutomaticCheck,
      retryAt: this.retryAt, record: this.record, downloadedPath: this.downloadedPath,
    }));
  }
  private activeLegacyRoots(): string[] {
    const legacy = (this.options.legacyDownloadsDirs || []).map(d => path.resolve(d));
    if (!this.legacyDownloadsPruned) return legacy;
    const keptRoot = this.downloadedPath ? path.resolve(path.dirname(path.dirname(this.downloadedPath))) : '';
    return legacy.filter(root => root === keptRoot);
  }
  private ownedRoots(): string[] {
    return [...new Set([path.resolve(this.options.downloadsDir), ...this.activeLegacyRoots()])];
  }
  private ownedFile(file: unknown, name: string): file is string {
    if (typeof file !== 'string' || path.basename(file) !== name) return false;
    const directory = path.dirname(file);
    if (!this.ownedRoots().includes(path.dirname(directory)) || !path.basename(directory).startsWith(DIRECTORY_PREFIX)) return false;
    try {
      const dirStat = fs.lstatSync(directory), fileStat = fs.lstatSync(file);
      return !dirStat.isSymbolicLink() && dirStat.isDirectory() && !fileStat.isSymbolicLink() && fileStat.isFile();
    } catch { return false; }
  }
  private pruneManagedFile(file: unknown) {
    if (typeof file !== 'string' || !MANAGED_ASSET_RE.test(path.basename(file)) || !this.ownedFile(file, path.basename(file))) return;
    try { fs.rmSync(file, { force: true }); fs.rmdirSync(path.dirname(file)); } catch { /* Leave non-empty directories intact. */ }
  }
  private pruneOrphanDownloads() {
    const keptDir = this.downloadedPath ? path.resolve(path.dirname(this.downloadedPath)) : undefined;
    const activeDir = this.active ? path.resolve(this.active.directory) : undefined;
    const legacySet = new Set((this.options.legacyDownloadsDirs || []).map(d => path.resolve(d)));
    let legacyRemaining = false;
    for (const root of this.ownedRoots()) {
      const isLegacy = legacySet.has(root);
      let entries: string[];
      try {
        const stat = fs.lstatSync(root, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
        entries = fs.readdirSync(root);
      } catch {
        if (isLegacy) legacyRemaining = true;
        continue;
      }
      for (const entry of entries) {
        if (!entry.startsWith(DIRECTORY_PREFIX)) continue;
        const dir = path.join(root, entry);
        const resolved = path.resolve(dir);
        if (resolved === keptDir || resolved === activeDir) { if (isLegacy) legacyRemaining = true; continue; }
        try {
          const stat = fs.lstatSync(dir);
          if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
          for (const child of fs.readdirSync(dir)) {
            const assetName = child.endsWith('.partial') ? child.slice(0, -8) : child;
            if (!MANAGED_ASSET_RE.test(assetName)) continue;
            const childPath = path.join(dir, child);
            const cStat = fs.lstatSync(childPath);
            if (!cStat.isSymbolicLink() && cStat.isFile()) fs.rmSync(childPath, { force: true });
          }
          fs.rmdirSync(dir);
        } catch { /* Preserve non-empty or busy directories. */ }
      }
    }
    if (legacySet.size > 0 && !this.legacyDownloadsPruned && !legacyRemaining) {
      this.legacyDownloadsPruned = true;
      try { this.save(); } catch { /* Best-effort one-time legacy sweep marker. */ }
    }
  }
  private ensureDesktopShortcutOnce() {
    if (this.options.platform !== 'win32' || !this.options.isPackaged || this.desktopShortcutEnsured) return;
    const desktop = this.options.desktopDir, target = this.options.execPath || process.execPath;
    if (!desktop || !target || !path.isAbsolute(target)) return;
    const shortcut = path.join(desktop, 'AgentSwitcher.lnk');
    try {
      const ok = fs.existsSync(shortcut) || (typeof shell?.writeShortcutLink === 'function' && shell.writeShortcutLink(shortcut, 'create', {
        target, cwd: path.dirname(target), appUserModelId: 'com.agent-switcher.app',
        description: 'Multi-account & quota manager for AI coding agents',
      }));
      if (ok) { this.desktopShortcutEnsured = true; this.save(); }
    } catch { /* Never block startup if Desktop is unavailable. */ }
  }
  private usingPatch(record = this.record): boolean {
    return !!record?.patch && !record.patchDisabled && record.info.name === record.patch.name;
  }
  private fallbackToFull(record: ReleaseRecord): boolean {
    const full = record.full;
    if (!full) return false;
    record.patchDisabled = true;
    record.info.name = full.name;
    record.info.size = full.size;
    record.assetUrl = full.assetUrl;
    record.manifest = verifyReleaseManifest(full.manifest, { version: record.info.version, name: full.name, size: full.size }, this.releaseKey)
      ? full.manifest : undefined;
    record.info.downloadable = !!record.manifest && !record.invalidBundle;
    return record.info.downloadable;
  }
  private readCache() {
    try {
      const cached = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.desktopShortcutEnsured = cached.desktopShortcutEnsured === true;
      this.legacyDownloadsPruned = cached.legacyDownloadsPruned === true;
      this.state.autoCheck = cached.autoCheck !== false;
      this.state.autoDownload = typeof cached.autoDownload === 'boolean' ? cached.autoDownload : (this.options.autoDownload ?? true);
      if (Number.isFinite(cached.lastCheckedAt)) this.state.lastCheckedAt = cached.lastCheckedAt;
      const now = Date.now();
      this.nextAutomaticCheck = Math.min(Number(cached.nextAutomaticCheck) || 0, now + DAY);
      this.retryAt = Math.min(Number(cached.retryAt) || 0, now + DAY);
      const record: ReleaseRecord = cached.record, info = record?.info;
      if (!info || typeof info.version !== 'string' || typeof info.name !== 'string') return;
      if (!newerVersion(info.version, this.options.currentVersion)) {
        if (cached.downloadedPath) {
          this.pruneManagedFile(cached.downloadedPath);
          try { this.save(); } catch { /* Ignore read-only cache cleanup failure. */ }
        }
        return;
      }
      const expectedFull = releaseAssetName(info.version, this.options.platform, this.options.arch) ?? '';
      const expectedPatch = releasePatchAssetName(info.version, this.options.platform, this.options.arch) ?? '';
      const tag = [`v${info.version}`, info.version].find(candidate => info.url === releaseUrl(candidate));
      if (!tag || !Number.isSafeInteger(info.size) || info.size < 0 ||
          typeof info.notes !== 'string' || typeof info.publishedAt !== 'string') return;

      let activePatch = false;
      if (expectedPatch && info.name === expectedPatch && record.patch) {
        const localRuntime = patchableRuntimeId(this.options);
        const validPatch = !record.patchDisabled && !!localRuntime &&
          record.patch.name === expectedPatch && info.size > 0 && info.size < 2 ** 31 &&
          record.assetUrl === assetUrl(tag, expectedPatch) &&
          verifyPatchManifest(record.patch.manifest, info, this.releaseKey) &&
          record.patch.manifest.runtimeId === localRuntime;
        if (validPatch) {
          record.manifest = record.patch.manifest;
          activePatch = true;
        } else if (record.full && record.full.name === expectedFull && record.full.assetUrl === assetUrl(tag, expectedFull)) {
          this.pruneManagedFile(cached.downloadedPath);
          cached.downloadedPath = undefined;
          this.fallbackToFull(record);
        } else {
          this.nextAutomaticCheck = 0;
          return;
        }
      }
      if (!activePatch) {
        if (info.name !== expectedFull) { this.nextAutomaticCheck = 0; return; }
        const hasAsset = !!expectedFull && record.assetUrl === assetUrl(tag, expectedFull);
        if (info.size >= 2 ** 31 || (!hasAsset && (record.assetUrl !== '' || info.size !== 0))) return;
        if (!hasAsset || info.size <= 0 || !verifyReleaseManifest(record.manifest, info, this.releaseKey)) record.manifest = undefined;
        info.downloadable = !!record.manifest && !record.invalidBundle;
        this.record = record;
        if (info.downloadable && this.ownedFile(cached.downloadedPath, info.name)) {
          this.downloadedPath = cached.downloadedPath;
          this.state.status = 'downloaded';
        } else {
          this.state.status = 'available';
          this.state.message = releaseNotice(expectedFull, hasAsset, !!record.manifest, record.invalidBundle);
        }
        return;
      }
      info.downloadable = !record.invalidBundle;
      this.record = record;
      if (info.downloadable && this.ownedFile(cached.downloadedPath, info.name)) {
        this.downloadedPath = cached.downloadedPath;
        this.state.status = 'downloaded';
      } else {
        this.state.status = 'available';
      }
    } catch { /* An absent or stale cache must not block the application. */ }
  }
  private maybeAutoDownload(manualCheck = false) {
    if (this.stopped || this.active || this.checking || this.downloadedPath) return;
    if (!this.state.autoDownload || (!manualCheck && !this.state.autoCheck)) return;
    if (this.state.status !== 'available' || !this.record?.info.downloadable) return;
    if (this.cancelledVersion === this.record.info.version) return;
    void this.download(false).catch(() => {});
  }
  private tick() {
    void this.check(false).then(() => {
      if (this.state.status === 'error' && this.state.errorStage === 'download' &&
          this.state.autoCheck && this.state.autoDownload && this.record?.info.downloadable &&
          this.cancelledVersion !== this.record.info.version && Date.now() >= this.retryAt) {
        void this.download(false).catch(() => {});
      } else {
        this.maybeAutoDownload(false);
      }
    });
  }
  scheduleMaintenance(delayMs = 0) {
    if (this.stopped || this.maintenanceDone || this.maintenanceStepTimer) return;
    if (this.maintenanceTimer) clearTimeout(this.maintenanceTimer);
    this.maintenanceTimer = setTimeout(() => {
      this.maintenanceTimer = undefined;
      if (this.stopped || this.maintenanceDone) return;
      this.maintenanceDone = true;
      const steps = [
        () => this.pruneOrphanDownloads(),
        () => pruneOrphanInstallStages(this.options.platform),
        () => this.ensureDesktopShortcutOnce(),
      ];
      const next = () => {
        this.maintenanceStepTimer = undefined;
        if (this.stopped) return;
        const step = steps.shift();
        if (!step) return;
        step();
        if (!this.stopped && steps.length) {
          this.maintenanceStepTimer = setImmediate(next);
          this.maintenanceStepTimer.unref?.();
        }
      };
      next();
    }, Math.max(0, delayMs));
    this.maintenanceTimer.unref?.();
  }
  start() {
    if (this.timer || this.stopped) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 60 * 60 * 1000);
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    if (this.maintenanceTimer) { clearTimeout(this.maintenanceTimer); this.maintenanceTimer = undefined; }
    if (this.maintenanceStepTimer) { clearImmediate(this.maintenanceStepTimer); this.maintenanceStepTimer = undefined; }
    clearInterval(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.cancel(false);
    this.network.removeListener?.('will-download', this.onWillDownload);
  }
  setAutoCheck(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('无效的更新检查设置');
    this.state.autoCheck = enabled;
    this.save();
    this.changed({});
    if (enabled) this.maybeAutoDownload(false);
  }
  setAutoDownload(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('无效的自动下载设置');
    this.state.autoDownload = enabled;
    if (enabled) this.cancelledVersion = undefined;
    this.save();
    this.changed({});
    if (enabled) this.maybeAutoDownload(true);
  }
  isDownloading() { return !!this.active; }
  isManualDownloading() { return !!this.active?.manual; }

  check(manual = true): Promise<UpdateState> {
    if (this.checking) return this.checking;
    if (this.stopped || this.active || (!manual && (!this.state.autoCheck || Date.now() < this.nextAutomaticCheck))) {
      return Promise.resolve(this.getState());
    }
    if (Date.now() < this.retryAt) {
      if (manual) {
        this.changed({
          status: this.downloadedPath ? 'downloaded' : 'error',
          message: 'GitHub 暂时限制检查频率，请稍后重试',
          errorStage: 'check',
        });
      }
      return Promise.resolve(this.getState());
    }
    this.checking = this.performCheck(manual)
      .finally(() => { this.checking = undefined; })
      .then(() => { this.maybeAutoDownload(manual); return this.getState(); });
    return this.checking;
  }
  private async fetchUrl(
    url: string,
    options: { method?: string; accept?: string; limit?: number; allowNotFound?: boolean; updateRetryAt?: boolean } = {},
  ): Promise<{ status: number; text: string }> {
    const controller = new AbortController();
    this.request = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await this.network.fetch(url, {
        method: options.method ?? 'GET',
        signal: controller.signal,
        credentials: 'omit',
        headers: {
          ...(options.accept ? { Accept: options.accept } : {}),
          'User-Agent': `AgentSwitcher/${this.options.currentVersion}`,
        },
      });
      if (response.status === 404) {
        if (options.allowNotFound) return { status: 404, text: '' };
        throw new Error('暂未取得可用版本：项目可能尚未公开或尚未发布 Release');
      }
      if (response.status === 403 || response.status === 429) {
        if (options.updateRetryAt !== false) {
          const retry = Number(response.headers.get('retry-after')) * 1000;
          const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
          this.retryAt = Math.max(Date.now() + (retry || 60000), reset || 0);
        }
        throw new Error('GitHub 暂时限制检查频率，请稍后重试');
      }
      if (!response.ok) throw new Error('暂时无法连接 GitHub，请稍后重试');
      if (options.method === 'HEAD') return { status: response.status, text: '' };
      const limit = options.limit ?? 1024 * 1024;
      const body = response.body?.getReader();
      if (!body) throw new Error('未收到发布信息');
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await body.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
          controller.abort();
          throw new Error('发布信息过大，无法读取');
        }
        chunks.push(Buffer.from(value));
      }
      return { status: response.status, text: Buffer.concat(chunks).toString('utf8') };
    } finally { clearTimeout(timeout); if (this.request === controller) this.request = undefined; }
  }
  private async performCheck(manual: boolean): Promise<UpdateState> {
    const previousStatus = this.state.status, previousMessage = this.state.message, previousErrorStage = this.state.errorStage;
    this.changed({ status: 'checking', message: undefined, progress: undefined, errorStage: undefined });
    try {
      const latest = JSON.parse((await this.fetchUrl(LATEST, { accept: 'application/json', limit: 64 * 1024 })).text);
      const tag = latest?.tag_name, version = typeof tag === 'string' ? tag.replace(/^v/, '') : '';
      if (latest?.draft || latest?.prerelease || !stableVersion(version) || RETIRED_VERSIONS.has(version) ||
          (tag !== `v${version}` && tag !== version) ||
          latest?.update_url !== `${REPO_PATH}/releases/tag/${encodeURIComponent(tag)}`) {
        throw new Error('暂未取得可用的正式版本');
      }
      if (!newerVersion(version, this.options.currentVersion)) {
        this.pruneManagedFile(this.downloadedPath);
        this.record = undefined; this.downloadedPath = undefined;
        const checkedAt = Date.now();
        this.state.lastCheckedAt = checkedAt;
        this.nextAutomaticCheck = checkedAt + DAY;
        this.changed({ status: 'current', message: '当前已是最新版本' });
      } else {
        const fullName = releaseAssetName(version, this.options.platform, this.options.arch) ?? '';
        const fullAssetUrl = fullName ? assetUrl(tag, fullName) : '';
        let hasAsset = false;
        let fullManifest: ReleaseManifest | undefined;
        if (fullName) {
          const manifestRes = await this.fetchUrl(assetUrl(tag, manifestName(fullName)), {
            accept: 'application/octet-stream', limit: 4096, allowNotFound: true,
          });
          if (manifestRes.status === 200) {
            hasAsset = true;
            if (this.releaseKey) {
              let parsed: any;
              try { parsed = JSON.parse(manifestRes.text); } catch { /* A malformed manifest cannot authorize a download. */ }
              const size = parsed?.size;
              if (Number.isSafeInteger(size) && size > 0 && size < 2 ** 31 &&
                  verifyReleaseManifest(parsed, { version, name: fullName, size }, this.releaseKey)) {
                fullManifest = parsed;
              }
            }
          } else {
            const assetHead = await this.fetchUrl(fullAssetUrl, { method: 'HEAD', allowNotFound: true });
            hasAsset = assetHead.status === 200;
          }
        }

        const localRuntime = fullManifest ? patchableRuntimeId(this.options) : undefined;
        const patchName = localRuntime ? (releasePatchAssetName(version, this.options.platform, this.options.arch) ?? '') : '';
        let patchRecord: PatchAssetRecord | undefined;
        if (localRuntime && patchName && this.releaseKey) {
          try {
            const patchRes = await this.fetchUrl(assetUrl(tag, manifestName(patchName)), {
              accept: 'application/octet-stream', limit: 4096, allowNotFound: true, updateRetryAt: false,
            });
            if (patchRes.status === 200) {
              const parsed = JSON.parse(patchRes.text);
              const size = parsed?.size;
              if (Number.isSafeInteger(size) && size > 0 && size < 2 ** 31 &&
                  verifyPatchManifest(parsed, { version, name: patchName, size }, this.releaseKey) &&
                  parsed.runtimeId === localRuntime) {
                patchRecord = { name: patchName, size, assetUrl: assetUrl(tag, patchName), manifest: parsed };
              }
            }
          } catch { /* A missing or unreadable patch manifest transparently falls back to the full installer. */ }
        }

        let notes = this.record?.info.version === version ? this.record.info.notes : '';
        let publishedAt = this.record?.info.version === version ? this.record.info.publishedAt : '';
        try {
          const atomRes = await this.fetchUrl(ATOM, {
            accept: 'application/atom+xml', limit: 256 * 1024, allowNotFound: true, updateRetryAt: false,
          });
          if (atomRes.status === 200) {
            const meta = parseAtomRelease(atomRes.text, releaseUrl(tag));
            if (meta.notes) notes = meta.notes;
            if (meta.publishedAt) publishedAt = meta.publishedAt;
          }
        } catch { /* Missing release notes must never block a verified update download. */ }

        const patchDisabled = !!(patchRecord && this.record?.patchDisabled && this.record.patch?.manifest.sha256 === patchRecord.manifest.sha256);
        const selectedPatch = patchRecord && !patchDisabled ? patchRecord : undefined;
        const activeName = selectedPatch ? selectedPatch.name : fullName;
        const activeSize = selectedPatch ? selectedPatch.size : (fullManifest?.size || 0);
        const activeUrl = selectedPatch ? selectedPatch.assetUrl : (hasAsset ? fullAssetUrl : '');
        const activeManifest = selectedPatch ? selectedPatch.manifest : fullManifest;

        if (!activeManifest || this.record?.info.version !== version || this.record.manifest?.sha256 !== activeManifest.sha256 ||
            !this.ownedFile(this.downloadedPath, activeName)) {
          this.pruneManagedFile(this.downloadedPath);
          this.downloadedPath = undefined;
        }
        const invalidBundle = this.record?.invalidBundle && !!fullManifest && (this.record.full?.manifest?.sha256 ?? this.record.manifest?.sha256) === fullManifest.sha256;
        const full: FullAssetRecord | undefined = hasAsset && fullName ? {
          name: fullName, size: fullManifest?.size || 0, assetUrl: fullAssetUrl, manifest: fullManifest,
        } : undefined;
        this.record = {
          info: {
            version, name: activeName, size: activeSize, url: releaseUrl(tag),
            notes, publishedAt, downloadable: !!activeManifest && !invalidBundle,
          },
          assetUrl: activeUrl, manifest: activeManifest, full, patch: patchRecord, patchDisabled, invalidBundle,
        };
        const message = releaseNotice(fullName, hasAsset, !!fullManifest, invalidBundle);
        const checkedAt = Date.now();
        this.state.lastCheckedAt = checkedAt;
        this.nextAutomaticCheck = checkedAt + DAY;
        this.changed({ status: this.downloadedPath ? 'downloaded' : 'available', message });
      }
      this.save();
    } catch (error) {
      if (!this.stopped) {
        const message = (error as Error).name === 'AbortError' ? '检查新版超时，请稍后重试' : (error as Error).message;
        const unavailable = message.startsWith('暂未取得');
        this.nextAutomaticCheck = unavailable ? Date.now() + DAY : Math.max(this.retryAt, Date.now() + HOUR);
        if (!manual && !unavailable) {
          const quietStatus = this.downloadedPath ? 'downloaded'
            : this.record ? (previousStatus === 'error' && previousErrorStage === 'download' ? 'error' : 'available')
            : 'idle';
          const quietMessage = quietStatus === 'error' ? previousMessage
            : quietStatus === 'available' && this.record
              ? releaseNotice(
                  releaseAssetName(this.record.info.version, this.options.platform, this.options.arch) ?? '',
                  !!this.record.full, !!this.record.full?.manifest, this.record.invalidBundle,
                )
              : undefined;
          this.changed({
            status: quietStatus,
            message: quietMessage,
            errorStage: quietStatus === 'error' ? 'download' : undefined,
          });
        } else {
          this.changed({
            status: this.downloadedPath ? 'downloaded' : unavailable ? 'unavailable' : 'error',
            message,
            errorStage: 'check',
          });
        }
        try { this.save(); } catch { /* Preserve the usable application if its update cache cannot be saved. */ }
      }
    }
    return this.getState();
  }

  private armDownloadTimeout(active: ActiveDownload, message: string, ms = 60000) {
    clearTimeout(active.timeout);
    active.timeout = setTimeout(() => this.failDownload(active, message), ms);
    active.timeout.unref?.();
  }
  async download(manual = true): Promise<UpdateState> {
    if (this.active) {
      if (manual) this.active.manual = true;
      return this.getState();
    }
    if (this.downloadedPath) return this.getState();
    if (this.stopped || this.checking || !this.record?.info.downloadable || !this.record.manifest) throw new Error('暂无可下载的已校验版本，请先检查新版');
    if (manual) this.cancelledVersion = undefined;
    fs.mkdirSync(this.options.downloadsDir, { recursive: true });
    const directory = fs.mkdtempSync(path.join(path.resolve(this.options.downloadsDir), DIRECTORY_PREFIX));
    const destination = path.join(directory, this.record.info.name);
    const active: ActiveDownload = { record: this.record, directory, destination, partial: `${destination}.partial`, receivedBytes: 0, manual };
    this.active = active;
    this.changed({ status: 'downloading', progress: 0, message: undefined, errorStage: undefined });
    this.armDownloadTimeout(active, '无法开始下载，请重试，或从 GitHub 项目页下载', 30000);
    try { this.network.downloadURL(active.record.assetUrl); }
    catch { this.failDownload(active, '无法开始下载，请重试，或从 GitHub 项目页下载'); }
    return this.getState();
  }
  private acceptDownload(event: Electron.Event, item: DownloadItem) {
    const active = this.active;
    if (!active || active.item || !item.getURLChain().includes(active.record.assetUrl)) { event.preventDefault(); return; }
    const expected = active.record.info.size, declared = item.getTotalBytes();
    const sizeError = '安装包大小与发布签名不符，已取消下载';
    if ((declared > 0 && declared !== expected) || item.getReceivedBytes() > expected) {
      event.preventDefault();
      this.failDownload(active, sizeError, true);
      return;
    }
    this.armDownloadTimeout(active, '下载超时，请重试，或从 GitHub 项目页下载');
    active.item = item;
    item.setSavePath(active.partial);
    item.on('updated', (_event, status) => {
      if (this.active !== active) return;
      if (status === 'interrupted') this.failDownload(active, '下载已中断，请重试，或从 GitHub 项目页下载');
      else {
        const received = item.getReceivedBytes();
        if (received > expected) return this.failDownload(active, sizeError, true);
        if (received > active.receivedBytes) {
          active.receivedBytes = received;
          this.armDownloadTimeout(active, '下载超时，请重试，或从 GitHub 项目页下载');
        }
        this.changed({ progress: Math.min(99, Math.floor(received / active.record.info.size * 100)) });
      }
    });
    item.once('done', (_event, status) => {
      if (this.active !== active) return;
      clearTimeout(active.timeout);
      if (status !== 'completed') this.failDownload(active, '下载未完成，请重试，或从 GitHub 项目页下载');
      else void this.finishDownload(active);
    });
  }
  private cleanup(active: ActiveDownload) {
    try { fs.rmSync(active.partial, { force: true }); fs.rmdirSync(active.directory); } catch { /* Never remove unrelated files. */ }
  }
  private failDownload(active: ActiveDownload, message: string, integrityFailure = false) {
    if (this.active !== active) return;
    this.active = undefined;
    clearTimeout(active.timeout);
    try { active.item?.cancel(); } catch { /* Electron may already have destroyed a completed or interrupted item. */ }
    this.cleanup(active);
    if (integrityFailure && this.record === active.record && this.usingPatch(active.record) && this.fallbackToFull(active.record)) {
      try { this.save(); } catch { /* Best-effort cache update before retrying full package. */ }
      void this.download(active.manual).catch(() => {});
      return;
    }
    this.changed({ status: 'error', progress: undefined, message, errorStage: 'download' });
  }
  private async finishDownload(active: ActiveDownload) {
    this.changed({ status: 'verifying', progress: 100 });
    try {
      const stat = fs.lstatSync(active.partial);
      if (!stat.isFile() || stat.size !== active.record.info.size || await sha256(active.partial) !== active.record.manifest?.sha256) throw new Error('安装包校验失败，请重新下载');
      if (this.active !== active) return;
      fs.renameSync(active.partial, active.destination);
      this.pruneManagedFile(this.downloadedPath);
      this.downloadedPath = active.destination;
      this.active = undefined;
      this.changed({ status: 'downloaded', progress: undefined, message: undefined });
      try { this.save(); }
      catch { this.changed({ message: '安装包已下载，可立即安装；下载记录未能保存，重启后需重新下载' }); }
    } catch (error) { this.failDownload(active, (error as Error).message, true); }
  }
  cancel(userInitiated = true) {
    const active = this.active;
    if (!active) return;
    if (userInitiated) this.cancelledVersion = active.record.info.version;
    this.failDownload(active, '已取消下载');
    this.changed({ status: 'available', message: undefined, errorStage: undefined });
  }
  async prepareInstall(): Promise<UpdateHandoff> {
    const file = this.downloadedPath, record = this.record, isPatch = this.usingPatch(record);
    const invalidate = (message: string): never => {
      if (this.record === record && this.downloadedPath === file) {
        this.downloadedPath = undefined;
        this.changed({ status: 'available', message, errorStage: undefined });
        try { this.save(); } catch { /* The invalid in-memory path is already cleared. */ }
      }
      throw new Error(message);
    };
    if (!record || !this.ownedFile(file, record.info.name)) return invalidate('安装包不存在，请重新下载');
    const manifest = record.manifest;
    const validSig = isPatch
      ? verifyPatchManifest(manifest, record.info, this.releaseKey) && manifest.runtimeId === patchableRuntimeId(this.options)
      : verifyReleaseManifest(manifest, record.info, this.releaseKey);
    if (!validSig || !manifest) {
      if (isPatch && this.record === record && this.fallbackToFull(record)) {
        this.pruneManagedFile(file);
        this.downloadedPath = undefined;
        this.changed({ status: 'available', message: '运行环境已变化，正在切换为完整安装包', errorStage: undefined });
        try { this.save(); } catch {}
        this.maybeAutoDownload(true);
        throw new Error('运行环境已变化，已自动切换为下载完整安装包');
      }
      return invalidate('安装包签名无效，请重新下载');
    }
    const stage = privateInstallStage(), image = path.join(stage, record.info.name);
    try {
      // Bind the download to one regular file; only the copy inside the private directory is ever handed off.
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      const input = await fs.promises.open(file, flags).catch(() => invalidate('安装包无法读取，请重新下载'));
      try {
        const stat = await input.stat();
        if (!stat.isFile() || stat.size !== manifest.size) return invalidate('安装包已改变，请重新下载');
        await pipeline(input.createReadStream({ end: manifest.size - 1 }),
          fs.createWriteStream(image, { flags: 'wx', mode: 0o600 }));
      } finally { await input.close(); }
      if (await sha256(image) !== manifest.sha256) return invalidate('安装包已改变，请重新下载');
    } catch (error) { await fs.promises.rm(stage, { recursive: true, force: true }); throw error; }
    const handoff = await prepareHandoff(image, this.options, isPatch ? record.info.version : undefined).catch(error => {
      if (error instanceof InvalidPatchBundle && this.record === record && this.fallbackToFull(record)) {
        this.pruneManagedFile(file);
        this.downloadedPath = undefined;
        this.changed({ status: 'available', message: error.message, errorStage: undefined });
        try { this.save(); } catch {}
        this.maybeAutoDownload(true);
        throw new Error(error.message);
      }
      if (error instanceof InvalidMacBundle && this.record === record) {
        record.invalidBundle = true;
        record.info.downloadable = false;
        return invalidate(error.message);
      }
      throw error;
    });
    if (this.record !== record || this.downloadedPath !== file) {
      await handoff.dispose();
      throw new Error('更新版本已变化，请重试');
    }
    if (this.state.installMode !== handoff.mode) {
      await handoff.dispose();
      this.changed({ installMode: handoff.mode });
      throw new Error('安装位置的权限已改变，请确认当前安装方式后重试');
    }
    return handoff;
  }
}
