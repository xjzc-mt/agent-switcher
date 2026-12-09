import { createPublicKey, KeyObject, verify } from 'crypto';
import fs from 'fs';
import path from 'path';

export interface ReleaseAsset { version: string; name: string; size: number }
export interface ReleaseManifest extends ReleaseAsset { sha256: string; signature: string }
export interface PatchReleaseManifest extends ReleaseManifest { runtimeId: string }
export interface RuntimeMeta { electron: string; runtimeId: string }
export const manifestName = (assetName: string) => `${assetName}.signed.json`;

export function releaseAssetName(version: string, platform: string, arch: string): string | undefined {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return `AgentSwitcher-${version}-${arch}.dmg`;
  if (platform === 'win32' && arch === 'x64') return `AgentSwitcher-Setup-${version}-x64.exe`;
}

export function releasePatchAssetName(version: string, platform: string, arch: string): string | undefined {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return `AgentSwitcher-Patch-${version}-${arch}.zip`;
  if (platform === 'win32' && arch === 'x64') return `AgentSwitcher-Patch-${version}-win-x64.zip`;
}

export function currentRuntimeMeta(): RuntimeMeta | undefined {
  try {
    const meta = require('./runtime-meta') as Partial<RuntimeMeta>;
    if (typeof meta?.electron === 'string' && meta.electron.length > 0 &&
        typeof meta?.runtimeId === 'string' && /^[a-f0-9]{64}$/.test(meta.runtimeId)) {
      return { electron: meta.electron, runtimeId: meta.runtimeId };
    }
  } catch { /* Missing runtime metadata safely falls back to full installers. */ }
}

export function trustedReleaseKey(): KeyObject | undefined {
  try {
    const key = createPublicKey(fs.readFileSync(path.join(__dirname, '../assets/release-signing-public.pem')));
    if (key.asymmetricKeyType === 'ed25519') return key;
  } catch { /* Releases can still be viewed if the installed trust anchor is unavailable. */ }
}

/** A fixed field order and domain bind the signed bytes independently of JSON formatting. */
export function releaseSigningBytes(asset: ReleaseAsset, sha256: string): Buffer {
  return Buffer.from(JSON.stringify(['com.agent-switcher.app/release/v1', asset.version, asset.name, asset.size, sha256]));
}

export function patchSigningBytes(asset: ReleaseAsset, sha256: string, runtimeId: string): Buffer {
  return Buffer.from(JSON.stringify(['com.agent-switcher.app/release/patch-v1', asset.version, asset.name, asset.size, sha256, runtimeId]));
}

function validSignature(signature: unknown, message: Buffer, key: KeyObject | undefined): signature is string {
  if (!key || key.asymmetricKeyType !== 'ed25519' || typeof signature !== 'string' || signature.length !== 88) return false;
  const bytes = Buffer.from(signature, 'base64');
  return bytes.length === 64 && bytes.toString('base64') === signature && verify(null, message, key, bytes);
}

export function verifyReleaseManifest(manifest: unknown, asset: ReleaseAsset, key: KeyObject | undefined): manifest is ReleaseManifest {
  if (!manifest || typeof manifest !== 'object') return false;
  const m = manifest as Partial<ReleaseManifest>;
  return m.version === asset.version && m.name === asset.name && m.size === asset.size &&
    typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/.test(m.sha256) &&
    validSignature(m.signature, releaseSigningBytes(asset, m.sha256), key);
}

export function verifyPatchManifest(manifest: unknown, asset: ReleaseAsset, key: KeyObject | undefined): manifest is PatchReleaseManifest {
  if (!manifest || typeof manifest !== 'object') return false;
  const m = manifest as Partial<PatchReleaseManifest>;
  return m.version === asset.version && m.name === asset.name && m.size === asset.size &&
    typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/.test(m.sha256) &&
    typeof m.runtimeId === 'string' && /^[a-f0-9]{64}$/.test(m.runtimeId) &&
    validSignature(m.signature, patchSigningBytes(asset, m.sha256, m.runtimeId), key);
}
