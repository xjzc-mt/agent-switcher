import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { BaseAgent, StatusResult, Identity, type CredentialFiles, type CredentialQuery, type CredentialTracker } from './agents/base';
import { probeCodexRelay, readRelay, relayAuth, relayIdentity, relayName, relayStatus, type ProbeSnapshot, type RelayAuth, type RelayProtocol } from './codex-relay';
import { scanRelayUsage, scanRelayUsageCached, refreshRelayUsageAsync } from './codex-relay-usage';
import { scanClaudeRelayUsage, scanClaudeRelayUsageCached, refreshClaudeRelayUsageAsync } from './claude-relay-usage';
import { codexAgent, CodexAgent, liveAuthRejected } from './agents/codex';
import { claudeAgent, ClaudeAgent, runningClaudeCliSessions } from './agents/claude';
import { codexQuotaRecovery, RecoveredCodexIdentity } from './codex-quota-recovery';
import { antigravityAgent } from './agents/antigravity';
import { compareNativeSessionCopies, resolveSavedNativeIdentity, withNativeReadSnapshot } from './antigravity-native';
import { listProfiles, getActiveProfile, setActiveProfile, clearActiveProfile, getLiveSnapshot, setLiveSnapshot, STORE_DIR, profileDir, profileExists, readProfileMeta, writeProfileMeta, withStoreLock, validateName, sameProfileName, PENDING_RENAME_FILE, setInProcessRename, ProfileMeta, normalizeSubscription } from './store';
import { atomicWrite, replaceFiles, readBuffer, extractRefreshToken, fingerprint, differentEmail, parseJsonBytes, type CredentialWriter } from './utils';
import { readRegularFile, replacePrivateFile } from './private-files';
import { runningClients } from './clients';
import { logoutSupport, assertLogoutReady, clearClientCredentials } from './client-logout';
import { discardSupersededQuota, PendingQuotaConflict, ConsumedCodexRotation, recordCodexQuotaOutput, createTemporaryCredentials, releaseTemporaryCredentials, removeTemporaryCredentials } from './temporary-credentials';
import { MIN_REFRESH_INTERVAL_MS, manualRefreshCooldownMs, refreshPeriodMs, quotaRefreshTimes, spareQuotaActivity, isAccessRestricted } from './quota-refresh';
import { readRefreshIntervals } from './settings';
import { credentialState, credentialStateFromFiles, credentialOrder, snapshotForCredentials, CredentialChangedError, QuotaBearerRejected, LiveWriteDeferred } from './credential-state';
import { assertCredentialWriteReady, withCredentialWriteScope } from './credential-vault';
import { resultDiagnostic, runDiagnostic, stepDiagnostic } from './diagnostics';

export const ALL_AGENTS: BaseAgent[] = [codexAgent, antigravityAgent, claudeAgent];

type RelayAgent = CodexAgent | ClaudeAgent;
function asRelayAgent(agent: BaseAgent): RelayAgent | undefined {
  if (agent === codexAgent) return codexAgent;
  if (agent === claudeAgent) return claudeAgent;
  return undefined;
}
function resolveRelayAgent(agentId?: string): RelayAgent {
  if (!agentId || agentId === 'codex') return codexAgent;
  if (agentId === 'claude') return claudeAgent;
  throw new Error('该平台不支持 API 模式');
}
function relayProtocolFor(agent: BaseAgent): RelayProtocol {
  return agent.id === 'claude' ? 'anthropic' : 'openai';
}
function scanRelayFor(agent: RelayAgent) {
  return agent === claudeAgent ? scanClaudeRelayUsage(agent.homeDir) : scanRelayUsage(agent.homeDir);
}
export function resolveAgent(id: string): BaseAgent {
  const agent = ALL_AGENTS.find(a => a.id === id);
  if (!agent) throw new Error('未知平台');
  return agent;
}
const liveCache = new Map<string, { identity: string; status: StatusResult }>();
function readLiveCache(id: string) {
  if (!fs.existsSync(STORE_DIR)) liveCache.clear();
  return liveCache.get(id) ?? getLiveSnapshot(id);
}
function writeLiveCache(id: string, entry: { identity: string; status: StatusResult }): void {
  liveCache.set(id, entry);
  try { setLiveSnapshot(id, entry); liveCache.delete(id); } catch {}
}
function clearLiveCache(id: string): void {
  liveCache.delete(id);
  try { if (getLiveSnapshot(id)) setLiveSnapshot(id, undefined); } catch {}
}
const pendingQueries = new Map<string, Promise<StatusResult>>();
const refreshWriteFailures = new Map<string, { at: number; message: string }>();
const loginDirs = new Map<string, string>();
let criticalCommitTracker: CredentialTracker = work => work();
let sharedRenewalTracker = criticalCommitTracker;
export function setCriticalCommitTracker(commit: CredentialTracker, startSharedRenewal: CredentialTracker = commit): void {
  criticalCommitTracker = commit;
  sharedRenewalTracker = startSharedRenewal;
}

const legacyPendingFile = (agent: BaseAgent) => `${agent.authFiles[0]}.pending`;
const nativeSourcesUnknown = '无法确认 Antigravity 的全部登录来源，已暂停续期。请检查官方登录存储后重试';

function releaseLoginDirectory(agent: BaseAgent): void {
  const dir = loginDirs.get(agent.id);
  if (!dir) return;
  // Saving has already committed. A background plugin clone may still write
  // here after app-server exits; never turn cleanup into a failed account save.
  loginDirs.delete(agent.id);
  try { removeTemporaryCredentials(dir); }
  catch {
    console.warn('独立登录临时目录清理未完成；已保存的账号不受影响');
  }
}
function creditBalance(value?: string): number | undefined {
  if (!value) return undefined;
  const amount = Number(value.replace(/,/g, '').trim());
  return Number.isFinite(amount) ? amount : undefined;
}

export function isSameIdentity(
  a?: { id?: string; email?: string } | null,
  b?: { id?: string; email?: string } | null
): boolean {
  if (!a || !b) return false;
  // A single email may have separate personal and organization identities.
  // Never merge or synchronize credentials when their stable IDs disagree.
  if (a.id && b.id) return a.id === b.id;
  const email = a.email?.trim().toLowerCase();
  return !!email && email === b.email?.trim().toLowerCase();
}

function safeIdentity(agent: BaseAgent, dir?: string): Identity | undefined {
  try { return agent.identity(dir); } catch { return undefined; }
}

function conflictingQuotaEmail(registered?: string, observed?: string, status?: StatusResult): boolean {
  const reported = status?.account;
  return differentEmail(registered, observed) ||
    differentEmail(registered || observed, reported?.includes('@') ? reported : undefined);
}

function quotaSnapshot(agent: BaseAgent, revision?: string, registered?: string, observed?: string, stored?: StatusResult, localOnly = false): StatusResult | undefined {
  if (agent.bindsQuotaEmail && conflictingQuotaEmail(registered, observed, stored)) {
    const account = registered || observed;
    const checked = revision && stored?.credentialRevision === revision && stored.state === 'error' && account &&
      stored.account?.trim().toLowerCase() === account.trim().toLowerCase();
    return { available: true, account, state: 'error' as const, credentialRevision: revision,
      checkedAt: checked ? stored?.checkedAt : undefined, refreshFailures: checked ? stored?.refreshFailures : undefined,
      extra: '额度身份与账号记录不一致，请刷新核对' };
  }
  // Offline mode may retain a known plan as an account label across credential generations.
  const keepPlan = localOnly && !conflictingQuotaEmail(registered, observed, stored);
  const history = !keepPlan && stored?.plan && !stored.quota && (!revision || revision !== stored.credentialRevision)
    ? { ...stored, plan: undefined } : stored;
  const snapshot = snapshotForCredentials(history, revision);
  return snapshot && agent.sharedQuotaLogin ? agent.sharedQuotaLogin.normalizeQuotaHistory(snapshot) : snapshot;
}

const { confirmedPaidAt, latestPaidAt }: {
  confirmedPaidAt(status?: StatusResult): string | undefined;
  latestPaidAt(a?: StatusResult, b?: StatusResult): string | undefined;
} = require('../renderer/account-policy.js');

function reportedQuotaHistory(status?: StatusResult) {
  const paidAt = confirmedPaidAt(status);
  return {
    ...(status?.plan ? { plan: status.plan, ...(status.planCheckedAt ? { planCheckedAt: status.planCheckedAt } : {}) } : {}),
    ...((status?.planUnconfirmed || status?.state === 'unverified') && (status?.plan || status?.quota?.plan) ? { planUnconfirmed: true } : {}),
    ...(status?.quota ? { quota: status.quota, fetchedAt: status.fetchedAt } : {}),
    ...(paidAt ? { paidAt } : {}),
  };
}

function snapshotTimestamp(status?: StatusResult): number {
  return Date.parse(status?.checkedAt || '') || Date.parse(status?.fetchedAt || '') || 0;
}

function currentQuotaSnapshot(revision: string | undefined, saved?: StatusResult, live?: StatusResult, mergePaid = false) {
  let chosen = saved || live;
  if (live) {
    const liveMatches = Boolean(revision && live.credentialRevision === revision);
    const savedMatches = Boolean(revision && saved?.credentialRevision === revision);
    if (liveMatches && !savedMatches) chosen = live;
    else if (liveMatches && savedMatches) {
      if (live.refreshConsumed || (!saved!.refreshConsumed && snapshotTimestamp(live) > snapshotTimestamp(saved))) chosen = live;
    } else if (!savedMatches && (!saved || snapshotTimestamp(live) > snapshotTimestamp(saved))) {
      chosen = live;
    }
  }
  if (!mergePaid || !chosen) return chosen;
  const paidAt = latestPaidAt(saved, live);
  return paidAt && paidAt !== chosen.paidAt ? { ...chosen, paidAt } : chosen;
}

function liveSnapshotForSave(agent: BaseAgent, identity: Identity, registeredEmail: string | undefined, revision: string | undefined) {
  const live = readLiveCache(agent.id);
  if (!live || live.identity !== identity.id) return undefined;
  if (agent.bindsQuotaEmail && conflictingQuotaEmail(registeredEmail, identity.email, live.status)) return undefined;
  return snapshotForCredentials(live.status, revision);
}

export function getProfileIdentity(agent: BaseAgent, name: string): { id?: string; email?: string } | undefined {
  const dir = profileDir(agent.id, name);
  const idObj = safeIdentity(agent, dir);
  if (!idObj || idObj.email) return idObj;
  let meta: ProfileMeta = {};
  try { meta = readProfileMeta(agent.id, name); } catch {}
  return { id: idObj.id, email: idObj.email || meta.email };
}

export function findExistingProfile(
  agent: BaseAgent,
  identity: { id?: string; email?: string },
  excludeProfile?: string
): { name: string; email?: string } | undefined {
  for (const name of listProfiles(agent.id)) {
    if (name === excludeProfile || /^backup-\d+$/.test(name)) continue;
    const target = getProfileIdentity(agent, name);
    if (target && isSameIdentity(identity, target)) {
      return { name, email: target.email || identity.email };
    }
  }
  return undefined;
}

function matchingProfiles(agent: BaseAgent, identity: Identity, login?: CredentialFiles): string[] {
  const native = login && agent.sharedQuotaLogin;
  return listProfiles(agent.id).filter(name => {
    const dir = profileDir(agent.id, name);
    if (native) {
      const file = agent.authFiles[0];
      try { return agent.compareSessionCopies?.(login[file], agent.readCredentials(dir)[file]) !== undefined; }
      catch { return false; }
    }
    const target = safeIdentity(agent, dir);
    return target && isSameIdentity(identity, target);
  });
}

function nextBackupName(agentId: string): string {
  let timestamp = Date.now();
  while (profileExists(agentId, `backup-${timestamp}`)) timestamp++;
  return `backup-${timestamp}`;
}

function selectActiveProfile(
  agent: BaseAgent,
  candidates: Array<{ name: string; pendingLiveRevision?: string; revision?: string; bytes?: Buffer | null }>,
  liveRevision?: string,
  liveBytes?: Buffer | null,
): string | undefined {
  const livePending = Boolean(liveRevision && candidates.some(c => c.pendingLiveRevision === liveRevision && c.revision !== liveRevision));
  const anyPending = candidates.some(c => c.pendingLiveRevision && c.revision !== liveRevision);
  const sameSession = (c: { bytes?: Buffer | null }) =>
    Boolean(liveBytes && c.bytes && (agent.compareSessionCopies
      ? agent.compareSessionCopies(liveBytes, c.bytes) !== undefined
      : isSameLoginSession(agent, c.bytes, liveBytes)));
  const eligible = candidates.filter(c => {
    if (c.pendingLiveRevision && c.revision !== liveRevision) return false;
    if (livePending && c.revision !== liveRevision) return false;
    if (/^backup-\d+$/.test(c.name) && liveRevision && c.revision !== liveRevision &&
        !sameSession(c) && (agent.sharedQuotaLogin || anyPending)) {
      return false;
    }
    return true;
  });
  if (!eligible.length) return undefined;
  const sessionMatches = eligible.filter(sameSession);
  const narrowed = sessionMatches.length ? sessionMatches : eligible;
  const revisions = new Map(narrowed.map(c => [c.name, c.revision]));
  return preferredMatch(agent, narrowed.map(c => c.name), liveRevision, name => revisions.get(name));
}

function activeProfileCandidates(agent: BaseAgent, identity: Identity) {
  return matchingProfiles(agent, identity).map(name => {
    try {
      const dir = profileDir(agent.id, name);
      const files = agent.readCredentials(dir);
      return {
        name,
        pendingLiveRevision: readProfileMeta(agent.id, name).pendingLiveRevision,
        revision: credentialStateFromFiles(agent.id, Object.entries(files)).revision,
        bytes: files[agent.authFiles[0]],
      };
    } catch { return { name }; }
  });
}

export function activeProfile(agent: BaseAgent): string | undefined {
  let liveFiles: CredentialFiles;
  try { liveFiles = agent.readCredentials(); } catch { return undefined; }
  const identity = agent.identity(agent.homeDir, liveFiles);
  if (!identity) return undefined;
  const liveRevision = credentialStateFromFiles(agent.id, Object.entries(liveFiles)).revision;
  return selectActiveProfile(agent, activeProfileCandidates(agent, identity), liveRevision, liveFiles[agent.authFiles[0]]);
}

function preferredMatch(agent: BaseAgent, matching: string[], liveRevision?: string, profileRevision?: (name: string) => string | undefined) {
  if (matching.length <= 1) return matching[0];
  const revision = liveRevision ?? credentialState(agent).revision;
  const revisionOf = (name: string) => {
    if (profileRevision) return profileRevision(name);
    try { return credentialState(agent, profileDir(agent.id, name)).revision; }
    catch { return undefined; }
  };
  const exact = revision ? matching.filter(name => revisionOf(name) === revision) : [];
  const candidates = exact.length ? exact : matching;
  const preferred = getActiveProfile(agent.id);
  const nonBackup = candidates.find(m => !/^backup-\d+$/.test(m));
  if (preferred && candidates.includes(preferred)) {
    if (!nonBackup || !/^backup-\d+$/.test(preferred)) return preferred;
    if (agent.sharedQuotaLogin && revisionOf(preferred) === revision) return preferred;
  }
  return nonBackup || candidates[0];
}

export function clientSwitchRevision(agent: BaseAgent): string {
  return agent.switchFingerprint() || fileSwitchRevision(agent, agent.readSwitchableCredentials());
}

/** Keep the same lock order as quota refresh, including when a backup selects multiple accounts. */
export async function withProfileCredentialLocks<T>(
  profiles: { agent: BaseAgent; profile?: string; source?: string }[],
  work: (lockedIds: ReadonlySet<string>) => Promise<T>,
  inputIds: readonly string[] = [],
): Promise<T> {
  const observe = ({ agent, profile, source }: typeof profiles[number]) => {
    const dir = source ?? (profile === undefined ? agent.homeDir : profileDir(agent.id, profile));
    return safeIdentity(agent, dir)?.id ?? dir;
  };
  const { observed, ids } = withNativeReadSnapshot(() => {
    const observed = profiles.map(observe);
    const ids = new Set([...observed, ...inputIds]);
    for (const { agent, profile, source } of profiles) {
      if (!source && profile === undefined) {
        try { for (const aux of agent.auxiliaryCredentials()) ids.add(aux.identity.id); }
        catch { /* syncCurrent will require every source it modifies to be readable and locked. */ }
      }
    }
    return { observed, ids };
  });
  const locked = () => withStoreLock(() => withNativeReadSnapshot(() => {
    if (profiles.some((item, i) => observe(item) !== observed[i])) throw new CredentialChangedError();
    return work(ids);
  }));
  try {
    return await [...ids].sort().reduceRight<() => Promise<T>>((next, id) => () => withStoreLock(() => Promise.resolve().then(next), id), locked)();
  } catch (error) {
    if (error instanceof RecoveredCodexIdentity) return withProfileCredentialLocks(profiles, work, inputIds);
    throw error;
  }
}

/** Called under the selected identities' locks and the pool lock; never renews or writes to a client. */
export function preparedProfileCredentials(agent: BaseAgent, name: string, readCurrent?: (agent: BaseAgent) => Buffer | null, preview = false): CredentialFiles {
  const dir = profileDir(agent.id, name);
  try {
    const files = agent.credentials(dir);
    const shared = agent.sharedQuotaLogin;
    const file = agent.authFiles[0], original = files[file]!, identity = agent.identityFromBytes(original);
    if (!identity) throw new Error(`${agent.label} 没有可用的认证凭据`);
    if (identity.id.startsWith('relay:')) return files;
    if (!shared) {
      const recovery = codexQuotaRecovery(agent, dir, name, identity.id, original);
      return recovery ? { ...files, [file]: preview ? recovery.selected : recovery.apply() } : files;
    }
    const recovered = shared.recoverProfileCredential(dir, identity.id, original, preview);
    if (recovered.readOnly) throw new PendingQuotaConflict();
    // A saved active profile may lag an official refresh. Only the same login's
    // verifiably newer bearer may be copied; independent logins keep their own files.
    const preferred = getActiveProfile(agent.id) === name;
    let current: Buffer | null = null;
    try {
      current = readCurrent ? readCurrent(agent) : agent.readSwitchableCredentials().files[file];
    } catch (error) {
      if (preferred) throw error;
    }
    const superseded = readProfileMeta(agent.id, name).pendingLiveRevision;
    const selected = current && (!superseded || superseded !== credentialStateFromFiles(agent.id, [[file, current]]).revision) &&
      (agent.compareSessionCopies?.(current, recovered.bytes) ?? 0) > 0
      ? current : resolveSavedNativeIdentity(recovered.bytes, current);
    if (!preview && !selected.equals(recovered.bytes)) {
      if (!agent.readCredentials(dir)[file]?.equals(recovered.bytes)) throw new CredentialChangedError();
      agent.writeCredentials(dir, { [file]: selected });
      if (!agent.readCredentials(dir)[file]?.equals(selected)) throw new Error('未能确认当前登录已同步到账号池');
    }
    return { ...files, [file]: selected };
  } catch (error) {
    if (error instanceof RecoveredCodexIdentity) throw error;
    if (error instanceof Error && !error.message.startsWith(`「${name}」`)) {
      error.message = `「${name}」${error.message}`;
    }
    throw error;
  }
}

function clearPendingLiveRevision(agent: BaseAgent, name: string, warnings: string[]) {
  try {
    const meta = readProfileMeta(agent.id, name);
    if (meta.pendingLiveRevision) writeProfileMeta(agent.id, name, { ...meta, pendingLiveRevision: undefined });
  } catch { warnings.push('新登录已生效，待应用标记暂未清除'); }
}

function inspectSwitchTarget(agent: BaseAgent, name: string, expectedCurrentRevision?: string, preview = false) {
  return withNativeReadSnapshot(() => {
    const current = agent.readSwitchableCredentials();
    const target = preparedProfileCredentials(agent, name, a => current.files[a.authFiles[0]], preview);
    const bytes = target[agent.authFiles[0]], live = current.files[agent.authFiles[0]];
    const alreadySelected = !!bytes && !!live?.equals(bytes) && !current.corrupted && !agent.hasPendingSwitchCleanup() &&
      (!expectedCurrentRevision || clientSwitchRevision(agent) === expectedCurrentRevision);
    const warnings: string[] = [];
    if (alreadySelected && !preview) {
      setActiveProfile(agent.id, name);
      clearPendingLiveRevision(agent, name, warnings);
    }
    return { target, alreadySelected, warnings };
  });
}

const SWITCH_ACTIVITY_FILE = path.join(STORE_DIR, 'switch-activity.json');
export const FREQUENT_SWITCH_WINDOW_MS = 30 * 60 * 1000;

export function targetAccessRestriction(agent: BaseAgent, name: string, targetRevision?: string): '访问受限' | '订阅受限' | undefined {
  if (!profileExists(agent.id, name)) return undefined;
  const rev = targetRevision ?? (() => {
    try { return credentialState(agent, profileDir(agent.id, name)).revision; } catch { return undefined; }
  })();
  const snap = snapshotForCredentials(readProfileMeta(agent.id, name).snapshot, rev);
  if (!isAccessRestricted(snap)) return undefined;
  return agent.id === 'agy' ? '访问受限' : '订阅受限';
}

export function frequentSwitchMinutes(agent: BaseAgent, now = Date.now()): number | undefined {
  if (agent.id !== 'agy') return undefined;
  try {
    const raw = readRegularFile(SWITCH_ACTIVITY_FILE);
    if (!raw) return undefined;
    const data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const last = data?.[agent.id];
    if (typeof last !== 'number' || !Number.isFinite(last)) return undefined;
    const elapsed = now - last;
    if (elapsed >= 0 && elapsed < FREQUENT_SWITCH_WINDOW_MS) return Math.floor(elapsed / 60000);
  } catch { /* Non-blocking guardrail metadata. */ }
  return undefined;
}

function recordSwitchActivity(agentId: string, now = Date.now()): void {
  if (agentId !== 'agy') return;
  try {
    let current: Record<string, number> = {};
    const raw = readRegularFile(SWITCH_ACTIVITY_FILE);
    if (raw) {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, number>;
    }
    current[agentId] = now;
    replacePrivateFile(SWITCH_ACTIVITY_FILE, JSON.stringify(current));
  } catch { /* Never fail a completed credential switch on activity timestamp recording. */ }
}

/** Observe switch consent without applying quota recovery, updating aliases or selecting a profile. */
export async function previewTraySwitch(agent: BaseAgent, name: string) {
  const assertStableNames = () => {
    if (fs.existsSync(PENDING_RENAME_FILE)) throw new Error('账号正在重命名，请稍后重试');
  };
  assertStableNames();
  const dir = profileDir(agent.id, name), identity = agent.identity(dir)?.id;
  const observedAt = Date.now();
  const observe = () => withNativeReadSnapshot(() => {
    assertStableNames();
    const currentRevision = clientSwitchRevision(agent);
    const interrupted = agent.hasInterruptedSwitch?.() === true;
    // Partial desktop/CLI files can disagree until the verified switch journal is restored.
    const unsaved = interrupted ? undefined : switchBackupNotice(agent, name);
    const prepared = interrupted ? undefined : inspectSwitchTarget(agent, name, undefined, true);
    const target = prepared?.target ?? agent.credentials(dir);
    const targetRevision = credentialStateFromFiles(agent.id, Object.entries(target)).revision;
    const liveLogin = interrupted ? undefined : agent.readSwitchableCredentials();
    const liveIdentity = !liveLogin || liveLogin.corrupted ? undefined : agent.identityFromBytes(liveLogin.files[agent.authFiles[0]]);
    const liveRevision = !liveLogin || liveLogin.corrupted ? undefined : credentialStateFromFiles(agent.id, Object.entries(liveLogin.files)).revision;
    const targetIdentity = agent.identity(dir, target);
    const alreadySelected = (!!agent.sharedQuotaLogin && prepared?.alreadySelected === true) ||
      (!interrupted && !liveLogin?.corrupted && !liveIdentity?.id.startsWith('relay:') && isSameIdentity(liveIdentity, targetIdentity) && !agent.sharedQuotaLogin);
    const applying = !interrupted && !!liveRevision && readProfileMeta(agent.id, name).pendingLiveRevision === liveRevision && isSameIdentity(liveIdentity, targetIdentity);
    const migration = !interrupted && !alreadySelected && agent.needsFileMigration?.(target[agent.authFiles[0]]) === true;
    const restricted = !interrupted && !alreadySelected && !applying ? targetAccessRestriction(agent, name, targetRevision) : undefined;
    const frequentMinutes = !interrupted && !alreadySelected && !applying ? frequentSwitchMinutes(agent, observedAt) : undefined;
    return {
      currentRevision, targetRevision, interrupted, unsaved, migration, alreadySelected, recovery: agent.configRecovery?.(),
      ...(restricted && { restricted }), ...(frequentMinutes !== undefined && { frequentMinutes }),
    };
  });
  // A live quota writer can leave a temporarily incomplete recovery file. Wait for its identity lock.
  const state = await withStoreLock(async () => {
    if (agent.identity(dir)?.id !== identity) throw new CredentialChangedError();
    return observe();
  }, identity ?? dir);
  return { state, recheck() {
    if (!isDeepStrictEqual(observe(), state)) throw new CredentialChangedError();
  } };
}

export function prepareSwitchTarget(agent: BaseAgent, name: string, expectedCurrentRevision?: string) {
  return withProfileCredentialLocks([{ agent, profile: name }], async () => inspectSwitchTarget(agent, name, expectedCurrentRevision));
}

function fileSwitchRevision(agent: BaseAgent, { files, corrupted }: ReturnType<BaseAgent['readSwitchableCredentials']>): string {
  const primaryRev = corrupted ? 'corrupt' : credentialStateFromFiles(agent.id, Object.entries(files)).revision || 'none';
  const auxRevs = agent.auxiliaryCredentials().map(aux =>
    `${aux.identity.id}:${credentialStateFromFiles(agent.id, Object.entries(aux.files)).revision || ''}`).sort();
  return fingerprint(JSON.stringify([primaryRev, auxRevs]));
}

async function syncCurrent(agent: BaseAgent, saveUnmanaged = true, skipPrimary = false, lockedIds?: ReadonlySet<string>): Promise<Map<string, string | undefined>> {
  const [primaryFiles, auxiliaries] = withNativeReadSnapshot(() => [skipPrimary ? undefined : agent.readCredentials(), agent.auxiliaryCredentials()] as const);
  const primaryIdentity = primaryFiles && agent.identity(agent.homeDir, primaryFiles);
  if (agent.usesCredentialRevisions) {
    const allSources = [
      ...(primaryIdentity && primaryFiles ? [{ identity: primaryIdentity, files: primaryFiles }] : []),
      ...auxiliaries,
    ];
    if (lockedIds && agent.sharedQuotaLogin && allSources.some(source => !lockedIds.has(source.identity.id))) {
      throw new CredentialChangedError();
    }
    for (let i = 0; i < allSources.length; i++) {
      const stateA = credentialStateFromFiles(agent.id, Object.entries(allSources[i].files));
      for (let j = i + 1; j < allSources.length; j++) {
        if (!isSameIdentity(allSources[i].identity, allSources[j].identity)) continue;
        const stateB = credentialStateFromFiles(agent.id, Object.entries(allSources[j].files));
        const file = agent.authFiles[0];
        const independent = !!agent.sharedQuotaLogin &&
          extractRefreshToken(allSources[i].files[file]) !== extractRefreshToken(allSources[j].files[file]);
        if (independent || credentialOrder(stateA, stateB) === 'unknown') {
          stepDiagnostic('fallback-conflict');
          const label = allSources[i].identity.email || allSources[i].identity.id;
          throw new Error(`检测到账号「${label}」在客户端多处认证存储中存在无法确认新旧的独立凭据，已保留原凭据并取消操作`);
        }
      }
    }
  }
  if (primaryIdentity && primaryFiles) {
    const active = preferredMatch(agent, matchingProfiles(agent, primaryIdentity, primaryFiles));
    await syncCopies(agent, agent.homeDir, { files: primaryFiles, liveProfile: active });
    if (!active && saveUnmanaged) {
      const name = nextBackupName(agent.id);
      await agent.save(name, agent.homeDir, primaryFiles);
      const revision = credentialStateFromFiles(agent.id, Object.entries(primaryFiles)).revision;
      const snapshot = liveSnapshotForSave(agent, primaryIdentity, primaryIdentity.email, revision);
      writeProfileMeta(agent.id, name, { email: primaryIdentity.email, savedAt: new Date().toISOString(), ...(snapshot ? { snapshot } : {}) });
    }
  }
  const updated = new Map<string, string | undefined>();
  for (const aux of auxiliaries) {
    const matches = matchingProfiles(agent, aux.identity, aux.files);
    if (matches.length) {
      const auxState = credentialStateFromFiles(agent.id, Object.entries(aux.files));
      for (const name of matches) {
        const dest = profileDir(agent.id, name);
        const order = agent.usesCredentialRevisions ? poolCopyOrder(agent, aux.files, agent.readCredentials(dest)) : 'newer';
        if (order === 'unknown') {
          throw new Error(`「${name}」与客户端认证回退文件存在不同版本的凭据，无法确认新旧，已保留两份凭据并取消操作`);
        }
        if (order === 'newer') {
          agent.writeCredentials(dest, aux.files);
          updated.set(name, auxState.revision);
        }
      }
    } else if (saveUnmanaged) {
      const backup = nextBackupName(agent.id);
      agent.writeCredentials(profileDir(agent.id, backup), aux.files);
      writeProfileMeta(agent.id, backup, { email: aux.identity.email, savedAt: new Date().toISOString() });
    }
  }
  return updated;
}

function poolCopyOrder(agent: BaseAgent, source: CredentialFiles, target: CredentialFiles,
  order = credentialOrder(credentialStateFromFiles(agent.id, Object.entries(source)), credentialStateFromFiles(agent.id, Object.entries(target))),
  confirmedSuccessor = false) {
  if (!agent.compareSessionCopies) return order;
  const file = agent.authFiles[0], preference = agent.compareSessionCopies(source[file], target[file]);
  if (preference === undefined) return agent.usesCredentialRevisions && !confirmedSuccessor ? 'unknown' : order;
  if (preference > 0) return 'newer';
  if (preference < 0) return 'older';
  return order === 'unknown' ? 'same' : order;
}

async function syncCopies(
  agent: BaseAgent,
  source: string,
  options: { files?: CredentialFiles; previousRevision?: string; strict?: boolean; expectedRevision?: string; liveProfile?: string;
    upgradedFrom?: { id: string; revision?: string } } = {},
): Promise<void> {
  const { files = agent.readCredentials(source), previousRevision, strict = true, expectedRevision, upgradedFrom } = options;
  const identity = agent.identity(source, files);
  if (!identity) return;
  const sourceState = credentialStateFromFiles(agent.id, Object.entries(files));
  if (expectedRevision && sourceState.revision !== expectedRevision) throw new CredentialChangedError();
  // With no rotation or timestamp no other generation can be proven older.
  if (!strict && sourceState.updatedAt === undefined && previousRevision === sourceState.revision) return;
  const writes: Array<{ name: string; revision?: string }> = [];
  for (const name of listProfiles(agent.id)) {
    const dest = profileDir(agent.id, name);
    if (dest === source) continue;
    // Email metadata alone cannot authorize a credential write.
    let target: Identity | undefined;
    let targetState: ReturnType<typeof credentialState>;
    let copy: CredentialFiles;
    try {
      copy = agent.readCredentials(dest);
      target = agent.identity(dest, copy);
      targetState = credentialStateFromFiles(agent.id, Object.entries(copy));
    } catch { continue; }
    if (!target) continue;
    const sameAccount = target.id === identity.id ||
      Boolean(upgradedFrom?.revision && target.id === upgradedFrom.id && targetState.revision === upgradedFrom.revision);
    if (!sameAccount) continue;
    if (source === agent.homeDir && readProfileMeta(agent.id, name).pendingLiveRevision) continue;
    if (strict && agent.sharedQuotaLogin && name !== options.liveProfile) {
      const file = agent.authFiles[0];
      if (agent.compareSessionCopies?.(files[file], copy[file]) === undefined) continue;
    }
    // A background query may update other copies only from its exact previous generation.
    if (!strict && name !== options.liveProfile && targetState.revision !== previousRevision) continue;
    const successor = !!previousRevision && targetState.revision === previousRevision && sourceState.revision !== previousRevision;
    const order = agent.usesCredentialRevisions ? poolCopyOrder(agent, files, copy, credentialOrder(sourceState, targetState, previousRevision), successor) : 'newer';
    if (order === 'unknown' && strict) throw new Error(`「${name}」存在不同版本的凭据，无法确认新旧，已保留两份凭据并取消操作`);
    if (order === 'newer') {
      if (expectedRevision && agent.bindsQuotaEmail && differentEmail(readProfileMeta(agent.id, name).email, identity.email)) continue;
      writes.push({ name, revision: targetState.revision });
    }
  }
  if (!writes.length) return;
  withCredentialWriteScope(() => {
    for (const { name, revision } of writes) {
      if (credentialState(agent, source).revision !== sourceState.revision ||
          credentialState(agent, profileDir(agent.id, name)).revision !== revision) throw new CredentialChangedError();
      agent.saveCredentials(name, source, files);
    }
  });
}

function loginUpdateTarget(agent: BaseAgent, name: string, captured: CredentialFiles, isolated: boolean) {
  const order = agent.usesCredentialRevisions
    ? poolCopyOrder(agent, captured, agent.readCredentials(profileDir(agent.id, name))) : 'unknown';
  if (order === 'same' || order === 'older' || (!isolated && order !== 'newer')) return;
  return (isolated ? availableCredentialUpdateTarget(agent, name) : undefined)
    ?? availableCredentialUpdateTarget(agent, name, { allowHealthy: true });
}

export async function saveAccount(agent: BaseAgent, name: string, validateLogin?: () => void): Promise<{ ok: true; files: string[]; warnings: string[]; profile?: string; updated?: boolean }> {
  const isolatedSource = loginDirs.get(agent.id);
  const source = isolatedSource || agent.homeDir;
  return withProfileCredentialLocks([{ agent, source }], async lockedIds => {
    validateLogin?.();
    if (isolatedSource !== loginDirs.get(agent.id)) throw new CredentialChangedError();
    validateName(name);
    if (source === agent.homeDir && !agent.management().canSaveCurrent) throw new Error(agent.switchSupport() || '当前登录不支持保存为文件凭据');
    const captured = agent.readCredentials(source);
    const identity = agent.identity(source, captured);
    if (!identity) throw new Error('尚未检测到登录凭据，请完成登录后再保存');
    if (!lockedIds.has(identity.id)) throw new CredentialChangedError();
    const sourceState = credentialStateFromFiles(agent.id, Object.entries(captured));
    const finishSave = (profile: string) => {
      if (source !== agent.homeDir) releaseLoginDirectory(agent);
      else if (credentialState(agent).revision === sourceState.revision) setActiveProfile(agent.id, profile);
    };

    const existingProfile = findExistingProfile(agent, identity);
    const update = existingProfile && loginUpdateTarget(agent, existingProfile.name, captured, source !== agent.homeDir);
    if (update) {
      const files = Object.keys(captured);
      const { result } = await replaceAccountCredentialsLocked(update, source, { sourceFiles: captured });
      finishSave(update.profile);
      return { ok: true, files, warnings: result.warning ? [result.warning] : [], profile: update.profile, updated: true };
    }

    const duplicate = existingProfile?.name === name ? findExistingProfile(agent, identity, name) : existingProfile;
    if (duplicate) {
      const emailStr = identity.email ? `（${identity.email}）` : '';
      throw new Error(`该账号${emailStr}已存在于「${duplicate.name}」，无需重复添加`);
    }

    const destination = profileDir(agent.id, name);
    let unchanged = false;
    if (fs.existsSync(destination) && fs.readdirSync(destination).length) {
      const existing = getProfileIdentity(agent, name);
      if (!existing) throw new Error('无法确认同名账号的原凭据，已保留原件，请使用新名称');
      if (!isSameIdentity(existing, identity)) {
        throw new Error('该名称已属于另一个账号，请使用新名称');
      }
      if (agent.usesCredentialRevisions) {
        const order = poolCopyOrder(agent, captured, agent.readCredentials(destination));
        unchanged = order === 'same';
        if (order === 'older' || order === 'unknown') throw new Error('保存的凭据可能早于账号池中的版本，已取消覆盖');
      }
    }

    const isBackup = /^backup-\d+$/.test(name);
    if (isBackup) await syncCopies(agent, source, { files: captured });
    // Same-generation saves may finish metadata and backup cleanup, never rewrite the grant.
    const result = unchanged ? { ok: true, files: [], warnings: [] as string[] } : await agent.save(name, source, captured);
    try { fs.rmSync(path.join(destination, legacyPendingFile(agent)), { force: true }); } catch {}
    const saved = agent.credentials(destination);
    const meta = readProfileMeta(agent.id, name);
    const revision = credentialStateFromFiles(agent.id, Object.entries(saved)).revision;
    const liveSnapshot = source === agent.homeDir ? liveSnapshotForSave(agent, identity, meta.email || identity.email, revision) : undefined;
    const mergedSnapshot = currentQuotaSnapshot(revision, snapshotForCredentials(meta.snapshot, revision), liveSnapshot,
      agent.id === 'codex' && !conflictingQuotaEmail(meta.email, identity.email, meta.snapshot));
    writeProfileMeta(agent.id, name, { ...meta, pendingLiveRevision: unchanged ? meta.pendingLiveRevision : undefined, email: identity.email, savedAt: meta.savedAt || new Date().toISOString(),
      snapshot: mergedSnapshot });
    clearLiveCache(agent.id);
    finishSave(name);
    if (!isBackup) {
      // The named profile is durable. Only remove backups whose full credential bytes it preserves.
      for (const backup of listProfiles(agent.id).filter(p => /^backup-\d+$/.test(p) && !sameProfileName(p, name))) {
        try {
          const dir = profileDir(agent.id, backup);
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          if (entries.some(entry => !entry.isFile() || (entry.name !== '_meta.json' && !agent.authFiles.includes(entry.name)))) continue;
          const copy = agent.readCredentials(dir);
          if (!isDeepStrictEqual(saved, copy)) continue;
          for (const entry of entries) fs.unlinkSync(path.join(dir, entry.name));
          fs.rmdirSync(dir);
        } catch { result.warnings.push(`账号已保存，自动备份「${backup}」未完成清理`); }
      }
    }
    return { ...result, ok: true };
  });
}

/** Summarize only the local grants which would actually be displaced by this switch. */
export function switchBackupNotice(agent: BaseAgent, name: string) {
  const { files, corrupted } = agent.readSwitchableCredentials();
  const file = agent.authFiles[0];
  const live = corrupted ? undefined : agent.identityFromBytes(files[file]);
  const accepted = readProfileMeta(agent.id, name).pendingLiveRevision;
  const replacing = !!accepted && isSameIdentity(live, getProfileIdentity(agent, name)) &&
    accepted === credentialStateFromFiles(agent.id, Object.entries(files)).revision;
  const notes: string[] = [];
  let saveByDefault = false;
  function inspect(source: string, identity: Identity, copy: CredentialFiles) {
    if (matchingProfiles(agent, identity, copy).length) return;
    const saved = findExistingProfile(agent, identity);
    const login = identity.id.startsWith('relay:') ? '当前 API' : identity.email ? source + ' ' + identity.email : source + '（未提供邮箱）';
    notes.push(saved ? `${login} 与「${saved.name}」使用不同授权。` : `${login} 尚未保存。`);
    if (!saved) saveByDefault = true;
  }
  if (live && !replacing) inspect('当前登录', live, files);
  for (const aux of agent.auxiliaryCredentials()) {
    // An alternate may be a newer bearer from the very same primary grant.
    if (live && agent.compareSessionCopies?.(files[file], aux.files[file]) !== undefined) continue;
    inspect(aux.source, aux.identity, aux.files);
  }
  return notes.length ? { detail: notes.join('\n'), saveByDefault } : undefined;
}

export async function useAccount(agent: BaseAgent, name: string, options: { restoreConfig?: boolean; saveUnmanaged?: boolean; expectedCurrentRevision?: string; allowFileMigration?: boolean; allowRestricted?: boolean; expectedBackupNotice?: ReturnType<typeof switchBackupNotice>; recheckConfirmation?: () => void } = {}) {
  return withProfileCredentialLocks([{ agent, profile: name }, { agent }], async lockedIds => {
    const unsupported = agent.switchSupport();
    if (unsupported) throw new Error(unsupported);
    const recovery = agent.configRecovery?.();
    if (recovery) {
      stepDiagnostic('config-recovery');
      if (!options.restoreConfig) throw new Error(recovery + ' 请使用 --restore-config 确认恢复配置。');
    }
    const target = profileDir(agent.id, name);
    options.recheckConfirmation?.();
    if (agent.hasInterruptedSwitch?.()) await agent.recoverInterruptedSwitch?.();
    const prepared = agent.sharedQuotaLogin ? inspectSwitchTarget(agent, name, options.expectedCurrentRevision) : undefined;
    if (prepared?.alreadySelected) {
      return { ok: true, files: [], warnings: prepared.warnings };
    }
    await agent.assertSwitchSessions?.();
    const clients = await runningClients(agent.id, { failClosed: !!agent.compareSessionCopies && options.allowFileMigration === true });
    if (clients.length) {
      stepDiagnostic('client-busy');
      throw new Error(`请先退出 ${clients.join('、')}，完成切换后重新打开`);
    }
    if (agent.canRecoverQuotaRotation) preparedProfileCredentials(agent, name);
    const { initialSwitchRev, targetRevision, alreadySelected, acceptingUpdate, syncing } = withNativeReadSnapshot(() => {
      const targetIdentity = getProfileIdentity(agent, name);
      const nativeFingerprint = agent.switchFingerprint();
      const currentLogin = agent.readSwitchableCredentials();
      const initialSwitchRev = nativeFingerprint || fileSwitchRevision(agent, currentLogin);
      const { files: liveFiles, corrupted: liveCorrupted } = currentLogin;
      const liveIdentity = liveCorrupted ? undefined : agent.identityFromBytes(liveFiles[agent.authFiles[0]]);
      const liveRevision = liveCorrupted ? undefined : credentialStateFromFiles(agent.id, Object.entries(liveFiles)).revision;
      if (options.expectedCurrentRevision && initialSwitchRev !== options.expectedCurrentRevision &&
          (nativeFingerprint || liveRevision !== options.expectedCurrentRevision)) {
        throw new Error('确认期间当前凭据已变化，未执行切换，请重新核对');
      }
      const targetRevision = credentialState(agent, target).revision;
      const native = agent.sharedQuotaLogin;
      const alreadySelected = !liveCorrupted && !liveIdentity?.id.startsWith('relay:') && isSameIdentity(liveIdentity, targetIdentity) &&
        (!native || agent.compareSessionCopies?.(liveFiles[agent.authFiles[0]], agent.readCredentials(target)[agent.authFiles[0]]) !== undefined);
      const notice = switchBackupNotice(agent, name);
      if (options.expectedBackupNotice && !isDeepStrictEqual(notice, options.expectedBackupNotice)) throw new CredentialChangedError();
      if (notice && typeof options.saveUnmanaged !== 'boolean') {
        throw new Error(notice.detail + '\n请明确选择保存后切换或不保存并切换（CLI：--save-current / --discard-current）');
      }
      const acceptingUpdate = !!liveRevision && readProfileMeta(agent.id, name).pendingLiveRevision === liveRevision && isSameIdentity(liveIdentity, targetIdentity);
      const syncing = syncCurrent(agent, options.saveUnmanaged !== false, liveCorrupted === true || acceptingUpdate, lockedIds);
      return { initialSwitchRev, targetRevision, alreadySelected, acceptingUpdate, syncing };
    });
    const syncedAuxiliary = await syncing;
    if (options.recheckConfirmation) {
      const reopened = await runningClients(agent.id, { failClosed: !!agent.sharedQuotaLogin });
      if (reopened.length) throw new Error(`${reopened.join('、')} 已重新打开，请重新确认切换`);
    }
    if (clientSwitchRevision(agent) !== initialSwitchRev) throw new CredentialChangedError();
    const expectedTargetRevision = syncedAuxiliary.has(name) ? syncedAuxiliary.get(name) : targetRevision;
    if (!alreadySelected && credentialState(agent, target).revision !== expectedTargetRevision) throw new CredentialChangedError();
    if (!alreadySelected && !acceptingUpdate && !options.allowRestricted) {
      const restricted = targetAccessRestriction(agent, name, expectedTargetRevision);
      if (restricted) throw new Error(`「${name}」当前${restricted}，建议确认恢复后再切换（CLI 仍要切换请加 --allow-restricted）`);
    }
    if (alreadySelected && !acceptingUpdate) {
      const order = poolCopyOrder(agent, agent.readCredentials(target), agent.readCredentials());
      if (order === 'unknown') throw new Error('当前登录与账号池凭据版本不同，无法确认新旧，已取消覆盖');
      if (order !== 'newer' && !agent.hasPendingSwitchCleanup()) {
        const warnings: string[] = [];
        setActiveProfile(agent.id, name);
        clearPendingLiveRevision(agent, name, warnings);
        return { ok: true, files: [], warnings };
      }
    }
    const appliedRevision = credentialState(agent, target).revision;
    const journal = agent.createMutationJournal(!!recovery);
    let undoPreference: (() => void) | undefined;
    try {
      const result = await agent.use(name, { expectedSwitchFingerprint: initialSwitchRev, allowFileMigration: options.allowFileMigration, journal });
      if (journal.commitPrepared) {
        // Retire the old Keychain entry only once the selected profile is durable.
        const previous = getActiveProfile(agent.id);
        setActiveProfile(agent.id, name);
        undoPreference = () => previous === undefined ? clearActiveProfile(agent.id) : setActiveProfile(agent.id, previous);
        journal.commitPrepared();
        undoPreference = undefined;
      } else {
        if (credentialState(agent).revision !== appliedRevision) throw new CredentialChangedError();
        setActiveProfile(agent.id, name);
      }
      clearLiveCache(agent.id);
      clearPendingLiveRevision(agent, name, result.warnings);
      if (!alreadySelected && !acceptingUpdate) recordSwitchActivity(agent.id);
      try { journal.finish?.(); }
      catch { result.warnings.push('账号已切换，下次切换时将核对并清理恢复记录'); }
      return result;
    } catch (error) {
      let preferenceError = '';
      if (undoPreference) {
        try { undoPreference(); }
        catch { preferenceError = '；未能恢复原活动账号标记'; }
      }
      if (journal.hasMutations()) {
        try {
          journal.restore();
        } catch (rollbackError) {
          const baseMsg = (error as Error).message;
          const restoreMsg = (rollbackError as Error).message;
          if (!baseMsg.includes('恢复原登录状态未完成')) {
            throw new Error(`${baseMsg}；且恢复原登录状态未完成：${restoreMsg}${preferenceError}`);
          }
        }
      }
      if (preferenceError) throw new Error(`${(error as Error).message}${preferenceError}`);
      throw error;
    }
  });
}

export interface RemovalPreview {
  agent: string; profile: string; profiles: string[]; current: boolean; logoutUnsupported?: string;
  identity?: string; signature: string; liveRevision?: string;
}

function safeProfileRevision(agent: BaseAgent, dir: string): string {
  try {
    const files = agent.readCredentials(dir), identity = agent.identity(dir, files);
    // Independent Antigravity authorizations can have the same account ID.
    const grant = agent.sharedQuotaLogin && extractRefreshToken(files[agent.authFiles[0]]);
    return grant ? fingerprint(JSON.stringify([identity?.id, grant])) : identity?.id || credentialState(agent, dir).revision || 'empty';
  }
  catch {
    const raw = agent.authFiles.map(f => {
      const p = path.join(dir, f);
      try { return fs.existsSync(p) && fs.lstatSync(p).isFile() ? fs.readFileSync(p).toString('base64') : ''; } catch { return 'err'; }
    });
    return `corrupt:${fingerprint(JSON.stringify(raw))}`;
  }
}

function hasRetainedCopy(agent: BaseAgent, name: string, id: string, originals: (Buffer | null)[]) {
  for (const other of listProfiles(agent.id, { includeInvalid: true })) {
    if (other === name) continue;
    try {
      const dir = profileDir(agent.id, other), files = agent.readCredentials(dir);
      const identity = agent.identity(dir, files);
      if (!identity || identity.id === id) return true;
      if (agent.sharedQuotaLogin && originals.some(original => agent.compareSessionCopies?.(original, files[agent.authFiles[0]]) !== undefined)) return true;
    } catch { return true; } // An unreadable copy may still need this login's recovery data.
  }
  return false;
}

function removalPreview(agent: BaseAgent, name: string): RemovalPreview {
  if (!profileExists(agent.id, name)) throw new Error('账号不存在');
  const dir = profileDir(agent.id, name), stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('账号目录无效');
  const allowed = [...agent.authFiles, legacyPendingFile(agent), '_meta.json', 'config.toml', 'settings.json', 'settings.local.json', '.DS_Store', 'Thumbs.db', 'desktop.ini'];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!allowed.includes(entry.name) || !entry.isFile()) throw new Error(`「${name}」含非账号管理文件，已保留，请先核对`);
  }
  const signature = fingerprint(JSON.stringify([name, stat.dev, stat.ino, stat.birthtimeMs, safeProfileRevision(agent, dir)]));
  const identity = safeIdentity(agent, dir);
  let current = false, unsupported: string | undefined;
  try {
    if (identity && agent.identity()?.id === identity.id) {
      const bytes = agent.readCredentials(dir)[agent.authFiles[0]];
      const sameLogin = !agent.sharedQuotaLogin || agent.compareSessionCopies?.(bytes, agent.readCredentials()[agent.authFiles[0]]) !== undefined;
      current = sameLogin && !hasRetainedCopy(agent, name, identity.id, [bytes]);
      if (current) unsupported = logoutSupport(agent);
    }
  } catch { unsupported = '无法可靠确认客户端登录，请在官方客户端退出'; }
  return { agent: agent.id, profile: name, profiles: [name], identity: identity?.id, signature, current, logoutUnsupported: unsupported,
    liveRevision: current ? credentialState(agent).revision : undefined };
}

export async function previewRemoveAccount(agent: BaseAgent, name: string): Promise<RemovalPreview> {
  return withStoreLock(async () => removalPreview(agent, name));
}

export async function removeAccount(agent: BaseAgent, name: string, options: { preview?: RemovalPreview; logout?: boolean } = {}) {
  const expected = options.preview || await previewRemoveAccount(agent, name);
  if (expected.agent !== agent.id || expected.profile !== name) throw new Error('删除范围已变化，请重新核对');
  return withProfileCredentialLocks([{ agent, profile: name }], async () => {
    if (options.logout) await assertLogoutReady(agent);
    const latest = removalPreview(agent, name);
    if (latest.signature !== expected.signature || latest.identity !== expected.identity) throw new Error('账号或备份范围已变化，请重新核对后删除');
    if (options.logout && (!expected.current || !latest.current || latest.liveRevision !== expected.liveRevision || latest.logoutUnsupported)) {
      throw new Error(latest.logoutUnsupported || '客户端当前账号已变化，未退出或删除，请重新核对');
    }
    if (options.logout) clearClientCredentials(agent, latest.identity!, expected.liveRevision);
    const dir = profileDir(agent.id, name);
    let originals: (Buffer | null)[] = [];
    try { originals = [agent.readCredentials(dir)[agent.authFiles[0]]]; }
    catch { /* A damaged selected card can still be removed. */ }
    const selected = getActiveProfile(agent.id) === name;
    try {
      if (selected) clearActiveProfile(agent.id);
      fs.rmSync(dir, { recursive: true });
    } catch {
      if (selected && fs.existsSync(dir)) {
        try { setActiveProfile(agent.id, name); } catch { /* The next dashboard resolves the active login again. */ }
      }
      throw new Error(`${options.logout ? '客户端已退出。' : ''}未能完整移除「${name}」，请重新核对后重试`);
    }
    const lastCopyRemoved = !!latest.identity && discardUnusedQuota(agent, latest.identity, originals);
    if (lastCopyRemoved && readLiveCache(agent.id)?.identity === latest.identity) clearLiveCache(agent.id);
    return { ok: true, removed: [name], loggedOut: options.logout === true, lastCopyRemoved };
  });
}

export async function setAccountSubscription(agent: BaseAgent, name: string, subscription: unknown) {
  return withStoreLock(async () => {
    if (!profileExists(agent.id, name)) throw new Error('账号不存在');
    const normalized = subscription === null ? undefined : normalizeSubscription(subscription);
    if (subscription !== null && !normalized) throw new Error('请选择有效的到期日期');
    const meta = readProfileMeta(agent.id, name);
    writeProfileMeta(agent.id, name, { ...meta, subscription: normalized });
    return { ok: true, subscription: normalized };
  });
}

export async function renameAccount(agent: BaseAgent, oldName: string, newName: string) {
  return withStoreLock(async () => renameAccountLocked(agent, oldName, newName));
}

export function renameAccountLocked(agent: BaseAgent, oldName: string, newName: string) {
  validateName(newName);
  const existingProfiles = listProfiles(agent.id);
  if (!existingProfiles.includes(oldName)) throw new Error('账号不存在');
  if (oldName === newName) return { ok: true, name: newName };
  if (existingProfiles.some(p => p !== oldName && sameProfileName(p, newName))) throw new Error('该名称已被使用');
  const source = profileDir(agent.id, oldName);
  const destination = profileDir(agent.id, newName);
  const meta = readProfileMeta(agent.id, oldName);
  const wasPreferred = getActiveProfile(agent.id) === oldName;
  const isCaseOnly = sameProfileName(oldName, newName);
  const hop = isCaseOnly ? path.join(path.dirname(source), `.rename-${randomUUID()}`) : undefined;
  setInProcessRename(isCaseOnly);
  try {
    const move = (from: string, to: string, recordPending = false) => {
      if (!hop) { fs.renameSync(from, to); return; }
      if (recordPending) {
        atomicWrite(PENDING_RENAME_FILE, JSON.stringify({
          agentId: agent.id,
          oldName,
          newName,
          hopName: path.basename(hop),
          wasPreferred,
          hadLabel: Boolean(meta.label),
          oldLabel: meta.label,
        }));
      }
      try {
        fs.renameSync(from, hop);
      } catch (error) {
        if (recordPending) fs.rmSync(PENDING_RENAME_FILE, { force: true });
        throw error;
      }
      try {
        fs.renameSync(hop, to);
      } catch (error) {
        try {
          fs.renameSync(hop, from);
          if (recordPending) fs.rmSync(PENDING_RENAME_FILE, { force: true });
        } catch {
          throw new Error(`${(error as Error).message}；且原目录名恢复未完成（临时目录：${path.basename(hop)}）`);
        }
        throw error;
      }
    };
    move(source, destination, true);
    try {
      if (meta.label) writeProfileMeta(agent.id, newName, { ...meta, label: newName });
      if (wasPreferred) setActiveProfile(agent.id, newName);
      if (isCaseOnly) fs.rmSync(PENDING_RENAME_FILE, { force: true });
    } catch (error) {
      move(destination, source, false);
      if (meta.label) writeProfileMeta(agent.id, oldName, meta);
      if (wasPreferred && getActiveProfile(agent.id) !== oldName) setActiveProfile(agent.id, oldName);
      if (isCaseOnly) fs.rmSync(PENDING_RENAME_FILE, { force: true });
      throw error;
    }
    return { ok: true, name: newName };
  } finally {
    if (isCaseOnly) setInProcessRename(false);
  }
}

export function compareCredentialBytes(agent: BaseAgent, incoming: Buffer, existing: Buffer): 'same' | 'newer' | 'older' | 'unknown' {
  const source = credentialStateFromFiles(agent.id, [[agent.authFiles[0], incoming]]);
  const target = credentialStateFromFiles(agent.id, [[agent.authFiles[0], existing]]);
  const order = credentialOrder(source, target);
  if (order === 'same' && asRelayAgent(agent) && readRelay(incoming) && !isDeepStrictEqual(readRelay(incoming), readRelay(existing))) return 'unknown';
  if (order === 'same') return 'same';
  if (agent.id === 'agy') {
    const native = compareNativeSessionCopies(incoming, existing);
    if (native !== undefined && native !== 0) return native > 0 ? 'newer' : 'older';
  }
  return order;
}

export interface CredentialUpdateTarget { agent: string; profile: string; identity: Identity; revision?: string; allowHealthy?: boolean }
export function credentialUpdateTarget(agent: BaseAgent, name: string, options: { allowHealthy?: boolean } = {}): CredentialUpdateTarget {
  if (!profileExists(agent.id, name)) throw new Error('账号不存在，请重新选择');
  const dir = profileDir(agent.id, name);
  const identity = agent.identity(dir);
  if (!identity) throw new Error('无法确认原账号身份，不能替换凭据');
  const revision = credentialState(agent, dir).revision;
  if (options.allowHealthy) return { agent: agent.id, profile: name, identity, revision, allowHealthy: true };
  const live = readLiveCache(agent.id);
  const status = live?.identity === identity.id && live.status.credentialRevision === revision &&
    isSameIdentity(safeIdentity(agent), identity) && live.status.credentialRevision === credentialState(agent).revision
    ? live.status : readProfileMeta(agent.id, name).snapshot;
  if (status?.credentialRevision && status.credentialRevision !== revision) throw new Error('账号凭据已变化，请刷新后重试');
  const authUnresolved = status?.state === 'error' && ['authentication-rejected', 'account-unavailable', 'quota-recovery-required'].includes(status.authFailure || '');
  if (!status?.authExpired && status?.state !== 'expired' && !authUnresolved) throw new Error('此账号当前未标记为认证异常，请刷新后重试');
  return { agent: agent.id, profile: name, identity, revision };
}

export function availableCredentialUpdateTarget(agent: BaseAgent, name: string, options: { allowHealthy?: boolean } = {}): CredentialUpdateTarget | undefined {
  try { return credentialUpdateTarget(agent, name, options); }
  catch { return undefined; }
}

export async function updateAccountCredentials(
  target: CredentialUpdateTarget,
  source: string | CredentialFiles,
  validateLogin?: () => void,
) {
  const agent = resolveAgent(target.agent);
  return withProfileCredentialLocks([{ agent, profile: target.profile }], async () => {
    validateLogin?.();
    return (await replaceAccountCredentialsLocked(target, source)).result;
  });
}

/**
 * Caller holds the identity lock followed by the store lock.
 * Validates local identity, email, and internal token-claim consistency before replacing the
 * pool credential atomically. Live client and sibling-copy syncs respect running sessions
 * and keep independent login replacements isolated to the selected card.
 */
export async function replaceAccountCredentialsLocked(
  target: CredentialUpdateTarget,
  source: string | CredentialFiles,
  options: { importWriter?: CredentialWriter; sourceFiles?: CredentialFiles; allowHealthy?: boolean } = {},
) {
  const agent = resolveAgent(target.agent);
  const current = credentialUpdateTarget(agent, target.profile, {
    allowHealthy: options.allowHealthy === true || target.allowHealthy === true,
  });
  if (!isSameIdentity(current.identity, target.identity)) throw new Error('原账号已变化，请重新选择');
  if (current.revision !== target.revision) throw new Error('原账号凭据已变化，请重新选择');
  const files = typeof source === 'string' ? options.sourceFiles ?? agent.readCredentials(source) : source;
  const incoming = typeof source === 'string' ? agent.identity(source, files) : agent.identityFromBytes(files[agent.authFiles[0]]);
  if (!incoming) throw new Error(`${agent.label} 没有可用的认证凭据`);
  if (!isSameIdentity(current.identity, incoming)) throw new Error('凭据不属于此账号或工作区，未进行更新');
  const dir = profileDir(agent.id, target.profile);
  const originalBytes = agent.readCredentials(dir)[agent.authFiles[0]];
  const incomingBytes = files[agent.authFiles[0]];
  const meta = readProfileMeta(agent.id, target.profile);
  if (agent.bindsQuotaEmail && differentEmail(meta.email, incoming.email)) {
    throw new Error('凭据与原账号登记的邮箱不符，已保留原凭据');
  }
  const validationError = agent.validateReplacement?.(files);
  if (validationError) throw new Error(validationError);
  const originalSnapshot = quotaSnapshot(agent, current.revision, meta.email, current.identity.email, meta.snapshot);
  const consumed = consumedLogin(meta.snapshot, incomingBytes, current.revision) ||
    (consumedLogin(meta.snapshot, originalBytes, current.revision) && extractRefreshToken(incomingBytes) === extractRefreshToken(originalBytes));
  if (consumed) {
    throw new Error('此续期凭据已被消耗，请重新授权后使用新的凭据');
  }

  const sameLogin = isSameLoginSession(agent, originalBytes, incomingBytes);
  const newRevision = credentialStateFromFiles(agent.id, Object.entries(files)).revision;
  const liveRevision = agent.management().canSaveCurrent && isSameIdentity(safeIdentity(agent), current.identity)
    ? credentialState(agent).revision : undefined;
  const relayUpdate = !!asRelayAgent(agent) && !!readRelay(incomingBytes);
  const expectedLiveRevision = liveRevision && (liveRevision !== newRevision || relayUpdate) &&
    (meta.pendingLiveRevision === liveRevision || (liveRevision === current.revision && (sameLogin || activeProfile(agent) === target.profile)))
    ? liveRevision : undefined;
  const isLive = Boolean(expectedLiveRevision);
  const hasPlan = Boolean(originalSnapshot?.plan || originalSnapshot?.quota?.plan);
  const snapshot: StatusResult = {
    ...originalSnapshot, available: true, account: incoming.email || meta.email,
    state: 'unverified', authExpired: false, accessRestricted: undefined, unverifiedReason: undefined, extra: undefined, checkedAt: undefined,
    refreshFailures: undefined, creditActivity: undefined, spareActivity: undefined,
    ...(newRevision !== current.revision && hasPlan ? { planUnconfirmed: true } : {}),
    credentialRevision: newRevision, authFailure: undefined,
    refreshConsumed: undefined, consumedRefreshFingerprint: undefined,
  };
  const authPath = path.join(dir, agent.authFiles[0]);
  const metaPath = path.join(dir, '_meta.json');
  const rawOriginalAuth = readRegularFile(authPath);
  const previousMeta = readRegularFile(metaPath);
  const savedMeta: ProfileMeta = { ...meta, pendingLiveRevision: expectedLiveRevision, email: incoming.email || meta.email, snapshot };
  delete (savedMeta as Record<string, unknown>).stagedCheck;
  delete (savedMeta as Record<string, unknown>).stagedOriginalSnapshot;
  replaceFiles(dir, { ...files, '_meta.json': Buffer.from(JSON.stringify(savedMeta, null, 2)) }, options.importWriter);
  const rollback = () => {
    if (rawOriginalAuth === null) fs.rmSync(authPath, { force: true });
    else replacePrivateFile(authPath, rawOriginalAuth);
    if (previousMeta === null) fs.rmSync(metaPath, { force: true });
    else replacePrivateFile(metaPath, previousMeta);
  };
  const syncLiveAndCopies = async (throwOnFileFailure: boolean): Promise<string | undefined> => {
    let warning: string | undefined;
    if (isLive) {
      const liveBusy = (relayUpdate && agent.auxiliaryCredentials().length > 0) || await hasRunningLiveSession(agent);
      if (liveBusy) {
        warning = pendingClientSync;
      } else {
        try { warning = await applyVerifiedLiveCredential(agent, files, expectedLiveRevision, target.profile); }
        catch (error) {
          if (throwOnFileFailure && !agent.writeRenewedCredentials && credentialState(agent).revision === expectedLiveRevision) {
            rollback();
            throw error;
          }
          warning = pendingClientSync;
        }
      }
      if (!warning) {
        try { writeProfileMeta(agent.id, target.profile, { ...savedMeta, pendingLiveRevision: undefined }); }
        catch { warning = '新登录已生效，待应用标记暂未清除'; }
      }
      clearLiveCache(agent.id);
    }
    if (sameLogin) {
      try {
        await syncCopies(agent, dir, { previousRevision: current.revision, strict: false, expectedRevision: newRevision,
          upgradedFrom: { id: current.identity.id, revision: current.revision } });
      } catch {}
    }
    try { fs.rmSync(path.join(dir, legacyPendingFile(agent)), { force: true }); } catch {}
    discardUnusedQuota(agent, current.identity.id, [originalBytes], target.profile, extractRefreshToken(incomingBytes));
    return warning;
  };
  if (options.importWriter) {
    return {
      result: { ok: true, agent: agent.id, profile: target.profile },
      rollback,
      syncAfterCommit: () => syncLiveAndCopies(false),
    };
  }
  const warning = await syncLiveAndCopies(true);
  return { result: { ok: true, agent: agent.id, profile: target.profile, warning }, rollback };
}

const pendingClientSync = '新凭据已保存，客户端当前仍在使用旧登录；请点击「应用新凭据」或切换到此账号使其生效。';
async function applyVerifiedLiveCredential(agent: BaseAgent, files: CredentialFiles, expected?: string, profile?: string) {
  if (!expected || credentialState(agent).revision !== expected) return pendingClientSync;
  if (agent.writeRenewedCredentials) await agent.writeRenewedCredentials(files, expected);
  else agent.writeCredentials(agent.homeDir, files, profile);
}

function discardUnusedQuota(agent: BaseAgent, id: string, originals: (Buffer | null)[], replaced?: string, currentToken?: string) {
  try {
    if (hasRetainedCopy(agent, replaced || '', id, originals)) return false;
    discardSupersededQuota(agent.id, id, originals.map(extractRefreshToken), replaced !== undefined, currentToken);
    return true;
  } catch { stepDiagnostic('storage-unavailable'); return false; }
}

type RelayInput = Partial<RelayAuth> & { agent?: string; name?: string; revision?: string };
const relayProbes = new Map<string, ProbeSnapshot>();
const probeCacheKey = (agentId: string, id: string) => `${agentId}:${id}`;

export function probeRelayDraft(input: RelayInput) {
  const target = resolveRelayAgent(input.agent);
  const protocol = relayProtocolFor(target);
  return runDiagnostic('refresh', target.id, 'manual', undefined, async () => {
    const auth = relayAuth(input), id = relayIdentity(auth), key = probeCacheKey(target.id, id);
    const { models, ok, ...snapshot } = await probeCodexRelay(auth.base_url, auth.api_key, {
      previous: relayProbes.get(key), checkBalance: false, protocol,
    });
    relayProbes.set(key, snapshot);
    if (!ok) resultDiagnostic('failed');
    return { ...snapshot, models, ok };
  });
}

export async function saveCurrentRelay(revision: string, agentId = 'codex') {
  const target = resolveRelayAgent(agentId);
  const current = target.currentRelay();
  if (!current || !revision || target.switchSupport()) throw new CredentialChangedError();
  return addRelayAccount({ ...current.auth, agent: target.id }, revision);
}

export async function addRelayAccount(input: RelayInput, expectedLive?: string) {
  const target = resolveRelayAgent(input.agent);
  const auth = relayAuth(input), id = relayIdentity(auth);
  return withProfileCredentialLocks([], async () => {
    if (expectedLive && (fingerprint(JSON.stringify(auth)) !== expectedLive ||
        !isDeepStrictEqual(auth, target.currentRelay()?.auth))) throw new CredentialChangedError();
    const duplicate = findExistingProfile(target, { id });
    if (duplicate) throw new Error(`该 API 已存在于「${duplicate.name}」`);
    const base = relayName(auth.base_url);
    let profile = input.name?.trim() || base;
    if (!input.name?.trim()) {
      for (let i = 2; profileExists(target.id, profile); i++) profile = base.slice(0, 90) + ' (' + i + ')';
    }
    validateName(profile);
    const dir = profileDir(target.id, profile);
    if (fs.existsSync(dir)) throw new Error('该名称已被使用，请更换名称');
    const meta = { savedAt: new Date().toISOString(), relayProbe: relayProbes.get(probeCacheKey(target.id, id)) };
    try {
      replaceFiles(dir, { 'auth.json': Buffer.from(JSON.stringify(auth)), '_meta.json': Buffer.from(JSON.stringify(meta)) });
    } catch (error) {
      try { fs.rmdirSync(dir); } catch {}
      throw error;
    }
    return { ok: true, profile };
  }, [id]);
}

function savedRelay(agent: RelayAgent, profile: string) {
  const auth = readRelay(agent.credentials(profileDir(agent.id, profile))['auth.json']);
  if (!auth) throw new Error('未找到该 API 配置，请刷新后重试');
  return auth;
}

export async function editRelayAccount(profile: string, input: RelayInput, agentId?: string) {
  const agent = resolveRelayAgent(agentId ?? input.agent), dir = profileDir(agent.id, profile);
  const before = savedRelay(agent, profile);
  if (input.revision !== fingerprint(JSON.stringify(before))) throw new CredentialChangedError();
  const nextClaudeModels = Object.prototype.hasOwnProperty.call(input, 'claude_models') ? input.claude_models : before.claude_models;
  const auth = relayAuth({
    ...before,
    base_url: input.base_url ?? before.base_url,
    api_key: input.api_key?.trim() || before.api_key,
    starred_models: input.starred_models ?? before.starred_models,
    claude_models: nextClaudeModels,
  });
  const id = relayIdentity(auth), changed = id !== relayIdentity(before);
  if (changed) delete auth.catalog_models;
  return withProfileCredentialLocks([{ agent, profile }], async () => {
    if (!isDeepStrictEqual(before, savedRelay(agent, profile))) throw new CredentialChangedError();
    if (findExistingProfile(agent, { id }, profile)) throw new Error('该地址与密钥已属于其他 API');
    const meta = readProfileMeta(agent.id, profile);
    const active = agent.identity()?.id === relayIdentity(before);
    const expected = active && agent.switchFingerprint();
    const protectedLogin = active && agent.auxiliaryCredentials().length > 0;
    if (active && expected !== agent.switchFingerprint()) throw new CredentialChangedError();
    if (changed) meta.relayProbe = undefined;
    const files = { 'auth.json': Buffer.from(JSON.stringify(auth)) };
    const journal = agent.createMutationJournal();
    try {
      if (active && !protectedLogin) agent.writeCredentials(agent.homeDir, files, profile, journal);
      replaceFiles(dir, { ...files, '_meta.json': Buffer.from(JSON.stringify(meta)) });
    } catch (error) {
      journal.restore();
      throw error;
    }
    const result = { ok: true, revision: fingerprint(JSON.stringify(auth)) };
    if (!active) return result;
    if (protectedLogin) return { ...result, warning: pendingClientSync };
    if (agent === claudeAgent) {
      const cliRunning = (await runningClaudeCliSessions()).length > 0;
      const message = changed ? 'API 配置已更新' : '模型槽位已更新';
      return {
        ...result,
        notice: cliRunning ? message + '，运行中的终端会话重开后生效' : changed ? message : undefined,
      };
    }
    // Relay keys don't rotate. Running clients only affect when they reload the files.
    const running = await hasRunningLiveSession(agent);
    const message = changed ? 'API 配置已更新' : '可见模型已更新';
    return {
      ...result,
      notice: running ? message + '，重启客户端后生效' : changed ? message : undefined,
      ...(running ? { restartAgent: 'codex' as const } : {}),
    };
  }, [id]);
}

async function refreshRelay(agent: RelayAgent, auth: RelayAuth, profile: string | undefined, manual: boolean, recheckUnsupported = false) {
  const id = relayIdentity(auth), cacheKey = probeCacheKey(agent.id, id), protocol = relayProtocolFor(agent);
  const name = profile || findExistingProfile(agent, { id })?.name;
  const previous = name ? readProfileMeta(agent.id, name).relayProbe : relayProbes.get(cacheKey);
  const status = (value: RelayAuth, probe?: ProbeSnapshot) => {
    const current = !agent.switchSupport() && agent.currentRelay();
    const live = current && relayIdentity(current.auth) === id ? current : undefined;
    return relayStatus(value, scanRelayFor(agent), probe, live, protocol);
  };
  if (!manual) return name ? status(savedRelay(agent, name), previous) : status(auth, previous);
  const { models, ok, ...snapshot } = await probeCodexRelay(auth.base_url, auth.api_key, {
    previous, skipKnownUnsupportedBalance: !recheckUnsupported, protocol,
  });
  if (!name) {
    if (agent.identity()?.id !== id) throw new CredentialChangedError();
    relayProbes.set(cacheKey, snapshot);
    return status(auth, snapshot);
  }
  return criticalCommitTracker(() => withProfileCredentialLocks([{ agent, profile: name }], async () => {
    const current = savedRelay(agent, name);
    if (relayIdentity(current) !== id) throw new CredentialChangedError();
    const meta = { ...readProfileMeta(agent.id, name), relayProbe: snapshot };
    if (ok && models.length && !isDeepStrictEqual(current.catalog_models, models)) {
      current.catalog_models = models;
      replaceFiles(profileDir(agent.id, name), {
        'auth.json': Buffer.from(JSON.stringify(current)), '_meta.json': Buffer.from(JSON.stringify(meta)),
      });
    } else writeProfileMeta(agent.id, name, meta);
    return status(current, snapshot);
  }, [id]));
}

export function dashboard(options?: { allowCachedUsage?: boolean; onRelayUsageUpdated?: () => void }) {
  const usageByAgent = new Map<string, ReturnType<typeof scanRelayUsage>>();
  const scanFor = (agent: RelayAgent) => {
    const cached = usageByAgent.get(agent.id);
    if (cached) return cached;
    if (options?.allowCachedUsage) {
      const fast = agent === claudeAgent ? scanClaudeRelayUsageCached(agent.homeDir) : scanRelayUsageCached(agent.homeDir);
      usageByAgent.set(agent.id, fast);
      const refreshPromise = agent === claudeAgent
        ? refreshClaudeRelayUsageAsync(agent.homeDir)
        : refreshRelayUsageAsync(agent.homeDir);
      void refreshPromise.then(({ changed }) => {
        if (changed) options.onRelayUsageUpdated?.();
      }).catch(() => {});
      return fast;
    }
    const full = scanRelayFor(agent);
    usageByAgent.set(agent.id, full);
    return full;
  };
  const now = Date.now();
  const intervals = readRefreshIntervals();
  return ALL_AGENTS.map(agent => {
    const management = agent.management();
    const versioned = agent.usesCredentialRevisions;
    const billingFields = (billing?: ReturnType<NonNullable<BaseAgent['subscriptionBilling']>>) => billing ? {
      ...(billing.expiresAt ? { officialExpiresAt: billing.expiresAt } : {}),
      ...(billing.monthly ? { officialMonthly: true } : {}),
      ...(billing.anchorDay ? { officialAnchorDay: billing.anchorDay } : {}),
      ...(billing.plan ? { officialPlan: billing.plan } : {}),
    } : {};
    const profiles = listProfiles(agent.id, { includeInvalid: true }).map(name => {
      let meta: ProfileMeta = {};
      try { meta = readProfileMeta(agent.id, name); } catch {}
      const stored = meta.snapshot;
      let saved: Identity | undefined, savedRevision: string | undefined, savedBytes: Buffer | null | undefined, snapshot: StatusResult | undefined, officialBilling: ReturnType<NonNullable<BaseAgent['subscriptionBilling']>>;
      try {
        const dir = profileDir(agent.id, name);
        if (versioned) {
          const bytes = agent.readCredentials(dir)[agent.authFiles[0]];
          saved = agent.identityFromBytes(bytes);
          if (!saved) throw new Error('账号池凭据缺失或格式异常，请检查文件或从备份恢复');
          officialBilling = agent.subscriptionBilling?.(bytes);
          const revision = credentialStateFromFiles(agent.id, [[agent.authFiles[0], bytes]]).revision;
          savedRevision = revision;
          savedBytes = bytes;
          const relayCapable = asRelayAgent(agent);
          const relay = relayCapable && readRelay(bytes);
          snapshot = relay && relayCapable ? relayStatus(relay, scanFor(relayCapable), meta.relayProbe, undefined, relayProtocolFor(agent)) : quotaSnapshot(agent, revision, meta.email, saved.email, stored, !management.quota);
        } else {
          saved = agent.identity(dir);
          snapshot = agent.credentialStatus(dir);
        }
      } catch (error) {
        const plan = conflictingQuotaEmail(meta.email, saved?.email, stored) ? undefined : stored?.plan || stored?.quota?.plan;
        snapshot = { available: false, account: meta.email, plan, state: 'error', extra: (error as Error).message };
      }
      return { name, meta: { ...meta, email: meta.email || saved?.email, snapshot }, stored, saved, savedRevision, savedBytes, officialBilling };
    });
    const switchUnsupported = agent.switchSupport();
    let active: string | undefined, pendingSyncProfile: string | undefined, liveId: string | undefined, status: StatusResult, officialBilling: ReturnType<NonNullable<BaseAgent['subscriptionBilling']>>;
    try {
      const desktop = agent.sharedQuotaLogin?.desktopLogin();
      const liveFiles = desktop ? { [agent.authFiles[0]]: desktop } : versioned ? agent.readCredentials() : undefined;
      const identity = agent.identity(agent.homeDir, liveFiles);
      liveId = identity?.id;
      officialBilling = identity && liveFiles ? agent.subscriptionBilling?.(liveFiles[agent.authFiles[0]]) : undefined;
      const revision = identity && liveFiles && credentialStateFromFiles(agent.id, Object.entries(liveFiles)).revision;
      const sameIdentity = profiles.filter(p => isSameIdentity(identity, p.saved));
      if (management.canSaveCurrent && !switchUnsupported && sameIdentity.length) {
        active = selectActiveProfile(agent, sameIdentity.map(p => ({
          name: p.name, pendingLiveRevision: p.meta.pendingLiveRevision, revision: p.savedRevision, bytes: p.savedBytes,
        })), revision, liveFiles?.[agent.authFiles[0]]);
      }
      if (!active && revision) {
        pendingSyncProfile = sameIdentity.find(p => p.meta.pendingLiveRevision === revision && p.savedRevision !== revision)?.name;
      }
      const relayCapable = asRelayAgent(agent);
      const current = relayCapable && !switchUnsupported && relayCapable.currentRelay();
      if (current && relayCapable) {
        const entry = profiles.find(p => p.name === active);
        const relay = entry?.savedBytes && readRelay(entry.savedBytes);
        status = relayStatus(relay || current.auth, scanFor(relayCapable), entry?.meta.relayProbe ?? (identity && relayProbes.get(probeCacheKey(agent.id, identity.id))), current, relayProtocolFor(agent));
      } else if (agent === claudeAgent) {
        status = { available: false, state: 'signed-out', ...(switchUnsupported ? { extra: switchUnsupported } : {}) };
      } else if (versioned) {
        const live = readLiveCache(agent.id);
        const activeProfileEntry = profiles.find(p => p.name === active);
        const savedStored = activeProfileEntry?.stored;
        const liveStored = live && identity?.id === live.identity ? live.status : undefined;
        const registered = activeProfileEntry?.meta.email;
        const canMergePaid = agent.id === 'codex' && !conflictingQuotaEmail(registered, identity?.email, savedStored) &&
          !conflictingQuotaEmail(registered, identity?.email, liveStored);
        const cached = currentQuotaSnapshot(revision, savedStored, liveStored, canMergePaid);
        let history = cached;
        if (desktop && cached?.credentialRevision !== revision) {
          const plan = cached?.plan || cached?.quota?.plan;
          history = !management.quota && plan && !conflictingQuotaEmail(registered, identity?.email, cached)
            ? { available: true, account: identity?.email, plan } : undefined;
        }
        status = (identity && quotaSnapshot(agent, revision, registered, identity.email, history, !management.quota)) || {
            available: !!identity, account: identity?.email, state: identity ? 'unverified' : 'signed-out', extra: switchUnsupported,
          };
      } else {
        status = agent.credentialStatus();
      }
    } catch (error) { status = { available: false, state: 'error', extra: (error as Error).message }; }
    return {
      id: agent.id, label: agent.label, active, pendingSyncProfile, status, management, switchUnsupported,
      ...billingFields(officialBilling),
      refreshPeriods: { live: refreshPeriodMs(intervals.live), spare: refreshPeriodMs(intervals.spare) },
      ...quotaRefreshTimes(status, intervals.live, liveId || agent.id, false, now),
      profiles: profiles.map(({ name, meta, saved, officialBilling: profileBilling }) => ({ name, meta, isActive: name === active,
        ...billingFields(profileBilling),
        ...quotaRefreshTimes(meta.snapshot, name === active ? intervals.live : intervals.spare, saved?.id || name, name !== active, now) })),
    };
  });
}

async function hasRunningLiveSession(agent: BaseAgent): Promise<boolean | 'unknown'> {
  try {
    const busy = (await runningClients(agent.id, { failClosed: true })).length > 0 || !!(await agent.sharedSessionIssue());
    if (busy) stepDiagnostic('live-session');
    return busy;
  } catch {
    stepDiagnostic('process-unknown');
    return 'unknown'; // Protect the login without starting another shared client.
  }
}

function appendRecoveryNotice(base: string | undefined, dirs: string[]): string {
  const missing = dirs.filter(d => !base?.includes(d));
  if (!missing.length) return base || '';
  const notice = `未写回的凭据已保留在 ${missing.join('、')}，恢复前请勿清理该目录`;
  return base ? `${base}；${notice}` : notice;
}

// A failed commit cannot advance checkedAt on disk. Retain its actual error for
// the minimum query interval, including manual requests for the same generation.
function checkRefreshWriteFailure(agent: BaseAgent, identity: Identity | undefined, revision?: string, email?: string, verifyFrom?: string): string {
  const now = Date.now();
  for (const [key, failure] of refreshWriteFailures) {
    if (now - failure.at >= MIN_REFRESH_INTERVAL_MS) refreshWriteFailures.delete(key);
  }
  const key = JSON.stringify([agent.id, identity?.id, revision, email ?? identity?.email, verifyFrom]);
  const failure = refreshWriteFailures.get(key);
  if (failure) {
    stepDiagnostic('cooldown');
    throw new Error(failure.message);
  }
  return key;
}

function rememberRefreshWriteFailure(key: string, error: unknown): void {
  if (error instanceof Error) refreshWriteFailures.set(key, { at: Date.now(), message: error.message });
}

function consumedLogin(status: StatusResult | undefined, bytes: Buffer | null, revision?: string): StatusResult | undefined {
  if (!status?.refreshConsumed || !revision) return;
  const token = extractRefreshToken(bytes);
  if (!token) return;
  const digest = fingerprint(token);
  const matches = status.consumedRefreshFingerprint ? status.consumedRefreshFingerprint === digest :
    status.state === 'expired' && status.credentialRevision === revision;
  if (!matches) return;
  return { ...status, state: 'expired', authExpired: true, credentialRevision: revision, consumedRefreshFingerprint: digest };
}

function clientCredentialMatch(agent: BaseAgent, credentials: Array<Buffer | null>, quotaCopies?: Buffer[]): 'shared' | 'other-login' | 'unknown' | undefined {
  const management = agent.management();
  if (!management.canSaveCurrent && management.storage !== 'file') return;
  try {
    const copies = agent.readClientCopies();
    let match: 'shared' | 'other-login' | undefined;
    for (const bytes of credentials) {
      const identity = agent.identityFromBytes(bytes);
      const token = extractRefreshToken(bytes);
      for (const copy of copies) {
        const sameIdentity = isSameIdentity(identity, agent.identityFromBytes(copy));
        const sameToken = token && token === extractRefreshToken(copy);
        if (!sameToken && !sameIdentity) continue;
        if (!sameToken && agent.sharedQuotaLogin) {
          match ??= 'other-login';
          continue;
        }
        if (!quotaCopies) return 'shared';
        match = 'shared';
        if (sameIdentity && sameToken && copy) quotaCopies.push(copy);
      }
    }
    return match;
  } catch {
    return agent.sharedQuotaLogin ? 'unknown' : 'shared';
  }
}

export function codexLoginOwner(bytes: Buffer | null): string | undefined {
  const owner = parseJsonBytes<{ tokens?: { login_owner_id?: unknown } }>(bytes)?.tokens?.login_owner_id;
  return typeof owner === 'string' && owner.trim() ? owner.trim() : undefined;
}

function isSameLoginSession(agent: BaseAgent, original: Buffer | null, incoming: Buffer | null): boolean {
  if (!original || !incoming) return false;
  if (agent.sharedQuotaLogin) {
    return Boolean(extractRefreshToken(original) && extractRefreshToken(original) === extractRefreshToken(incoming) &&
      compareNativeSessionCopies(incoming, original) !== undefined);
  }
  const origToken = extractRefreshToken(original), incomingToken = extractRefreshToken(incoming);
  const origOwner = agent.id === 'codex' ? codexLoginOwner(original) : undefined;
  const candOwner = agent.id === 'codex' ? codexLoginOwner(incoming) : undefined;
  if (origOwner && candOwner) return origOwner === candOwner;
  return Boolean(origToken && incomingToken && origToken === incomingToken);
}

function assertRefreshWriteReady(file: string): void {
  try { assertCredentialWriteReady(file); }
  catch (error) { stepDiagnostic('storage-unavailable'); throw error; }
}

type RefreshSource = 'automatic' | 'on-open' | 'detail' | 'manual' | 'tray';

export function refreshAccount(agent: BaseAgent, name?: string, force = false, source?: RefreshSource): Promise<StatusResult> {
  const requested = name ? profileDir(agent.id, name) : agent.homeDir;
  let relay: RelayAuth | undefined;
  const relayCapable = asRelayAgent(agent);
  if (relayCapable) {
    if (!name && !agent.switchSupport()) {
      const current = relayCapable.currentRelay();
      if (current && !current.auth.api_key) return Promise.resolve(relayStatus(current.auth, scanRelayFor(relayCapable), undefined, current, relayProtocolFor(agent)));
    }
    relay = readRelay(agent.readCredentials(requested)['auth.json']);
    // Scanning local rollouts must not create a diagnostic record or evict a real probe.
    if (relay && source !== 'manual' && source !== 'detail' && source !== 'tray') return refreshRelay(relayCapable, relay, name, false);
  }
  if (!relay && agent === claudeAgent) {
    if (name && !profileExists(agent.id, name)) return Promise.reject(new Error('账号不存在'));
    return Promise.resolve({ available: false, state: 'signed-out' });
  }
  const query = () => relay && relayCapable ? refreshRelay(relayCapable, relay, name, true, source === 'detail') : refreshQuota(agent, requested, name, force, source);
  if (!source) return query();
  const trigger = source === 'tray' ? 'tray' : source === 'manual' || source === 'detail' ? 'manual' : 'automatic';
  return runDiagnostic('refresh', agent.id, trigger, name, async () => {
    const result: StatusResult = await query();
    if (result.authFailure) stepDiagnostic(result.authFailure);
    const outcome = result.relay?.probeError ? 'failed' : result.state === 'ok' ? 'ok' : result.state === 'unsupported' ? 'unsupported' :
      result.state === 'expired' ? 'expired' : result.state === 'unverified' ? 'waiting' : 'failed';
    resultDiagnostic(outcome, result.fetchedAt);
    return result;
  });
}

function refreshQuota(agent: BaseAgent, requested: string, name: string | undefined, force: boolean, source?: RefreshSource): Promise<StatusResult> {
  if (!agent.management().quota) {
    if (name && !profileExists(agent.id, name)) return Promise.reject(new Error('账号不存在'));
    return Promise.resolve().then(() => agent.credentialStatus(requested));
  }
  const shared = agent.sharedQuotaLogin;
  const desktop = shared?.desktopLogin();
  const file = agent.authFiles[0];
  // A file-only observation is scoped to this refresh. Mutations still read the complete native login.
  const readView = (dir: string, quotaCopies?: Buffer[]): CredentialFiles | undefined => {
    if (desktop && shared && dir === agent.homeDir) return { [file]: shared.confirmDesktopLogin(desktop, quotaCopies) };
  };
  const identityAt = (dir: string) => {
    const view = readView(dir);
    return view ? agent.identity(dir, view) : safeIdentity(agent, dir);
  };
  const revisionAt = (dir: string) => {
    const view = readView(dir);
    return (view ? credentialStateFromFiles(agent.id, Object.entries(view)) : credentialState(agent, dir)).revision;
  };
  const identity = agent.identity(requested, desktop && !name ? { [file]: desktop } : undefined);
  const usesLiveLogin = () => {
    if (!name) return true;
    if (!identity) return false;
    let liveFiles: CredentialFiles;
    try { liveFiles = readView(agent.homeDir) ?? agent.readCredentials(); } catch { return false; }
    if (agent.identity(agent.homeDir, liveFiles)?.id !== identity.id) return false;
    const liveRev = credentialStateFromFiles(agent.id, Object.entries(liveFiles)).revision;
    if (liveRev === credentialState(agent, requested).revision) return true;
    return !readProfileMeta(agent.id, name).pendingLiveRevision &&
      name === selectActiveProfile(agent, activeProfileCandidates(agent, identity), liveRev, liveFiles[agent.authFiles[0]]);
  };
  const isLive = usesLiveLogin();
  const dir = isLive ? agent.homeDir : requested;
  const dedupRev = revisionAt(dir);
  const fileOnly = Boolean(desktop && isLive);
  const automatic = source === 'automatic' || source === 'on-open' ? source : undefined;
  const includePlan = source === 'detail' && !!shared;
  const key = JSON.stringify([agent.id, name, dir, dedupRev, fileOnly, automatic, force, includePlan]);
  const pending = pendingQueries.get(key);
  if (pending) return pending;
  const supersededEntries: Array<{ dir: string; rotatedRevision?: string; rotatedToken?: string }> = [];
  const reconcileSuperseded = (persistedRevision: string | undefined, persistedFreshRotation: boolean, retryInput?: string): string[] => {
    const retained: typeof supersededEntries = [];
    for (const entry of supersededEntries) {
      const successor = persistedFreshRotation && (!shared || Boolean(entry.rotatedToken && entry.rotatedToken === retryInput));
      if (successor || (entry.rotatedRevision && persistedRevision === entry.rotatedRevision)) {
        releaseTemporaryCredentials(entry.dir);
      } else {
        retained.push(entry);
      }
    }
    supersededEntries.length = 0;
    supersededEntries.push(...retained);
    return retained.map(entry => entry.dir);
  };
  const persistNotice = async (profile: string | undefined, status: StatusResult) => {
    await withStoreLock(async () => {
      if (profile && profileExists(agent.id, profile)) {
        const meta = readProfileMeta(agent.id, profile);
        writeProfileMeta(agent.id, profile, { ...meta, snapshot: status });
      }
      if (isLive && identity) writeLiveCache(agent.id, { identity: identity.id, status });
    });
  };
  const run = async () => {
    const intervals = readRefreshIntervals();
    const interval = isLive ? intervals.live : intervals.spare;
    const onOpen = automatic === 'on-open';
    const dueAt = (cached?: StatusResult) => {
      if (force && !onOpen) {
        if (includePlan && cached?.state === 'ok') return Date.parse(cached.planCheckedAt || '') + MIN_REFRESH_INTERVAL_MS;
        return Date.parse(cached?.checkedAt || '') + (automatic ? MIN_REFRESH_INTERVAL_MS : manualRefreshCooldownMs(cached));
      }
      const times = quotaRefreshTimes(cached, interval, identity?.id || name || agent.id, !isLive);
      return onOpen ? times.hotRefreshAt : times.refreshAt;
    };
    if (interval === 'manual' && (!force || automatic)) {
      const live = isLive && readLiveCache(agent.id);
      const meta = name ? readProfileMeta(agent.id, name) : undefined;
      const cached = currentQuotaSnapshot(dedupRev, meta?.snapshot, live && live.identity === identity?.id ? live.status : undefined);
      const status: StatusResult = { available: !!identity, account: identity?.email, state: identity ? 'unverified' : 'signed-out' };
      return quotaSnapshot(agent, dedupRev, meta?.email, identity?.email, cached) ?? status;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        const snapshot = await withStoreLock(async () => {
          if (name && !profileExists(agent.id, name)) throw new Error('账号不存在');
          if (identityAt(requested)?.id !== identity?.id || usesLiveLogin() !== isLive) throw new CredentialChangedError();
          const profile = name || (fileOnly && identity
            ? selectActiveProfile(agent, activeProfileCandidates(agent, identity), revisionAt(agent.homeDir), desktop) : activeProfile(agent));
          if (isLive && identity && !fileOnly && shared) {
            await syncCopies(agent, agent.homeDir, { strict: false, liveProfile: profile });
          }
          const quotaCopies: Buffer[] = [];
          let original = (readView(dir, quotaCopies) ?? (agent.readCredentials(dir, quotaCopies)))[file];
          if (agent.identityFromBytes(original, isLive)?.id !== identity?.id) throw new CredentialChangedError();
          let pendingQuota = false;
          let recoveryReadOnly = false;
          let codexRecovered = false;
          if (original && identity && (agent.canRecoverQuotaRotation || (shared && !isLive && name))) {
            try {
              if (shared) {
                const recovered = shared.recoverProfileCredential(dir, identity.id, original);
                pendingQuota = recovered.pending;
                recoveryReadOnly = recovered.readOnly;
                original = recovered.bytes;
              } else {
                const plan = codexQuotaRecovery(agent, dir, profile, identity.id, original);
                if (plan) {
                  if (isLive && plan.changed && await hasRunningLiveSession(agent)) {
                    const busy = new PendingQuotaConflict(false);
                    busy.message = '客户端正在使用此登录，已保留上次续期结果；请在客户端续期或关闭后刷新';
                    throw busy;
                  }
                  original = plan.apply();
                  codexRecovered = true;
                }
              }
            } catch (error) {
              if (!(error instanceof PendingQuotaConflict)) throw error;
              const revision = credentialStateFromFiles(agent.id, [[file, original]]).revision;
              const saved = profile ? readProfileMeta(agent.id, profile).snapshot : undefined;
              const live = isLive ? readLiveCache(agent.id) : undefined;
              const consumed = consumedLogin(saved, original, revision) ||
                (live?.identity === identity.id ? consumedLogin(live.status, original, revision) : undefined);
              if (consumed) return { blocked: consumed };
              const cached = quotaSnapshot(agent, revision, identity.email, identity.email, saved);
              if (cached?.extra === error.message && dueAt(cached) > Date.now()) {
                stepDiagnostic('cached'); resultDiagnostic('cached', cached.fetchedAt);
                return { blocked: cached };
              }
              const status: StatusResult = { available: true, account: identity.email, credentialRevision: revision, extra: error.message,
                state: error.needsAuthorization ? 'error' : 'unverified', authFailure: error.needsAuthorization ? 'quota-recovery-required' : undefined };
              if (error instanceof ConsumedCodexRotation) Object.assign(status, { state: 'expired', authExpired: true,
                refreshConsumed: true, consumedRefreshFingerprint: fingerprint(extractRefreshToken(original)!) });
              return { blocked: await recordRefresh(agent, dir, profile, isLive, identity, identity, revision, cached, status) };
            }
          }
          const profileFiles = isLive && profile ? agent.readCredentials(profileDir(agent.id, profile)) : undefined;
          const profileState = profileFiles && credentialStateFromFiles(agent.id, Object.entries(profileFiles));
          const sourceState = credentialStateFromFiles(agent.id, [[agent.authFiles[0], original]]);
          const { revision } = sourceState;
          const saved = profileFiles?.[file];
          let separateLogin = !!profileState && ['older', 'unknown'].includes(credentialOrder(sourceState, profileState));
          if (shared && saved && identity) {
            separateLogin = agent.identityFromBytes(saved)?.id !== identity.id || extractRefreshToken(original) !== extractRefreshToken(saved);
          }
          const live = readLiveCache(agent.id);
          const meta = profile ? readProfileMeta(agent.id, profile) : undefined;
          const liveStatus = isLive && live?.identity === identity?.id ? live?.status : undefined;
          const canMergePaid = agent.id === 'codex' && !conflictingQuotaEmail(meta?.email, identity?.email, meta?.snapshot) &&
            !conflictingQuotaEmail(meta?.email, identity?.email, liveStatus);
          const stored = currentQuotaSnapshot(revision, meta?.snapshot, liveStatus, canMergePaid);
          const consumed = consumedLogin(stored, original, revision) ||
            (isLive && live?.identity === identity?.id ? consumedLogin(live?.status, original, revision) : undefined);
          const history = fileOnly && stored?.credentialRevision !== revision ? undefined : stored;
          const cached = consumed || quotaSnapshot(agent, revision, meta?.email, identity?.email, history);
          if (shared && saved && original && !original.equals(saved)) quotaCopies.push(saved);
          return { profile, profileRevision: profileState?.revision, separateLogin, original, revision, expectedEmail: meta?.email, cached, quotaCopies, pendingQuota, recoveryReadOnly, codexRecovered };
        });
        if (snapshot.blocked) return snapshot.blocked;
        const { profile, original, revision, cached } = snapshot;
        const failureKey = checkRefreshWriteFailure(agent, identity, revision, snapshot.expectedEmail);
        const clearedRecovery = snapshot.codexRecovered && (cached?.authFailure === 'quota-recovery-required' || cached?.state === 'unverified');
        if (cached && (cached.refreshConsumed || (!clearedRecovery && dueAt(cached) > Date.now()))) {
          stepDiagnostic('cached');
          resultDiagnostic(cached.refreshConsumed ? 'expired' : 'cached', cached.fetchedAt);
          if (supersededEntries.length) {
            const retained = reconcileSuperseded(revision, false);
            if (!retained.length) return cached;
            const noticed = { ...cached, extra: appendRecoveryNotice(cached.extra, retained) };
            await persistNotice(profile, noticed);
            return noticed;
          }
          return cached;
        }
        // A rotation could give an independent older login a newer timestamp than the saved card.
        const copies = shared ? snapshot.quotaCopies : undefined;
        const validSpareBearer = !isLive && original && shared?.quotaBearer(original, [], false);
        const spareBearer = (cached?.plan || snapshot.pendingQuota) && validSpareBearer;
        const independentRead = snapshot.recoveryReadOnly || Boolean(spareBearer) || snapshot.separateLogin;
        const followsCurrent = isLive && !!shared;
        const sharesLogin = desktop ? 'unknown' : followsCurrent ? 'shared' :
          !independentRead && (isLive ? 'shared' : clientCredentialMatch(agent, [original], copies));
        // A separate grant for the same named account can use its own bearer while the client is open.
        const preferBearer = sharesLogin === 'other-login' && !!validSpareBearer;
        const liveSession = sharesLogin === 'unknown' ? 'unknown' : (sharesLogin === 'shared' || preferBearer) && await hasRunningLiveSession(agent);
        // Let the official Windows client persist its own renewal, including transitions beyond WinCred's blob limit.
        const officialRenewal = shared?.clientOwnsRenewal === true && followsCurrent && liveSession !== 'unknown' && !snapshot.separateLogin;
        let readOnly = independentRead || Boolean(liveSession) || officialRenewal;
        if (readOnly) stepDiagnostic('read-only');
        const readOnlyUsage = readOnly && !!shared;
        const poolFile = profile && path.join(profileDir(agent.id, profile), file);
        if (poolFile && !readOnly) assertRefreshWriteReady(poolFile);
        const separateBearer = followsCurrent && snapshot.separateLogin && liveSession === true && original
          ? shared?.quotaBearer(original, copies) : undefined;
        const retryRejected = (!!spareBearer || (preferBearer && readOnly) || (!!agent.canRecoverQuotaRotation && !readOnly)) && !snapshot.recoveryReadOnly && !snapshot.separateLogin && !desktop;
        const options = { allowRefresh: !readOnly, includePlan, reportRejectedBearer: retryRejected, expectedEmail: snapshot.expectedEmail,
          withSharedRenewal: isLive && (liveSession === true || officialRenewal) && attempt === 0 ? sharedRenewalTracker : undefined,
          quotaCopies: snapshot.quotaCopies, allowUndatedBearer: !fileOnly && (!snapshot.separateLogin ||
            Boolean(separateBearer && !separateBearer.expiry && original && shared?.ownsQuotaLogin(original))) };
        let query: CredentialQuery;
        try {
          query = await agent.queryCredential!(original, options);
        } catch (error) {
          if (!(error instanceof QuotaBearerRejected) || !retryRejected) throw error;
          // The bearer was read-only. Before consuming its grant, recheck every live source and the saved generation.
          const sharing = clientCredentialMatch(agent, [original]);
          if (sharing === 'unknown' || (sharing === 'shared' && await hasRunningLiveSession(agent))) {
            query = { status: { available: true, account: identity?.email, state: 'error',
              ...(agent.id === 'codex' && sharing === 'shared'
                ? { authFailure: 'authentication-rejected', extra: liveAuthRejected } : { extra: error.message }) } };
          } else {
            if (revisionAt(dir) !== revision || usesLiveLogin() !== isLive || (profile && isLive &&
                credentialState(agent, profileDir(agent.id, profile)).revision !== snapshot.profileRevision) ||
                (profile && agent.bindsQuotaEmail && readProfileMeta(agent.id, profile).email !== snapshot.expectedEmail)) throw new CredentialChangedError();
            if (poolFile) assertRefreshWriteReady(poolFile);
            readOnly = false;
            query = await agent.queryCredential!(original, { ...options, allowRefresh: true, renewRejectedBearer: true });
          }
        }
        const waiting = query.waitingForClient && !snapshot.recoveryReadOnly && sharesLogin !== 'unknown';
        if (query.waitingForClient && snapshot.recoveryReadOnly) {
          query.status = { ...query.status, state: 'error', unverifiedReason: undefined, authFailure: 'quota-recovery-required', extra: new PendingQuotaConflict().message };
        } else if (query.waitingForClient && sharesLogin === 'unknown') {
          query.status = { ...query.status, unverifiedReason: 'sources-unknown', extra: nativeSourcesUnknown };
        } else if (waiting) {
          query.status = { ...query.status, unverifiedReason: 'client-renewal' };
        }
        if (waiting) resultDiagnostic('waiting', cached?.fetchedAt);
        if (snapshot.separateLogin && (waiting || query.status.unverifiedReason === 'client-renewal')) {
          query.status = { ...query.status, unverifiedReason: 'client-renewal', extra: '当前登录与保存的凭据版本不同，已保留两份凭据；请在官方客户端更新登录状态后刷新额度' };
        }
        try {
          const nextRefreshToken = extractRefreshToken(query.rotated ?? null);
          const persistedFreshRotation = Boolean(!readOnly && nextRefreshToken && nextRefreshToken !== extractRefreshToken(original));
          if (persistedFreshRotation) stepDiagnostic('rotation');
          if (query.temporaryDirectory) {
            stepDiagnostic('pending-commit');
            if (agent.canRecoverQuotaRotation && query.rotated) recordCodexQuotaOutput(query.temporaryDirectory, revision, query.rotated);
          }
          const commitWork = () => withStoreLock(async () => {
            if (name && (!profileExists(agent.id, name) || safeIdentity(agent, profileDir(agent.id, name))?.id !== identity?.id)) throw new CredentialChangedError();
            if (identityAt(dir)?.id !== identity?.id || usesLiveLogin() !== isLive ||
                (isLive && profile && credentialState(agent, profileDir(agent.id, profile)).revision !== snapshot.profileRevision)) throw new CredentialChangedError();
            if (agent.bindsQuotaEmail && profile && readProfileMeta(agent.id, profile).email !== snapshot.expectedEmail) throw new CredentialChangedError();
            let status: StatusResult;
            if (readOnly) {
              if (!query.rotated && query.temporaryDirectory) releaseTemporaryCredentials(query.temporaryDirectory);
              status = { ...query.status, credentialRevision: (readOnlyUsage && query.status.credentialRevision) || revision };
              // /usage can return current quota without a new subscription tier.
              if (readOnlyUsage) {
                if (!status.plan) status.plan = cached?.plan;
                if (!status.planCheckedAt && cached?.planCheckedAt && status.plan === cached.plan) status.planCheckedAt = cached.planCheckedAt;
              }
            } else {
              if (query.rotated && (!original || !query.rotated.equals(original))) stepDiagnostic('credential-write');
              if (isLive && agent.writeRenewedCredentials && query.rotated) {
                try { await agent.writeRenewedCredentials({ [file]: query.rotated }, revision); }
                catch (error) {
                  // If a client reopened, persist the official successor against the exact saved input.
                  if (!profile || !(error instanceof LiveWriteDeferred) || snapshot.profileRevision !== revision) throw error;
                  const savedDir = profileDir(agent.id, profile);
                  status = agent.commitQuery(savedDir, revision, { ...query, temporaryDirectory: undefined });
                  const meta = readProfileMeta(agent.id, profile);
                  writeProfileMeta(agent.id, profile, { ...meta, pendingLiveRevision: revision });
                  return recordRefresh(agent, savedDir, profile, false, identity, identity, revision, cached,
                    { ...status, state: 'unverified', unverifiedReason: 'pending-apply', extra: error.message }, persistedFreshRotation);
                }
                status = { ...query.status, credentialRevision: credentialStateFromFiles(agent.id, [[file, query.rotated]]).revision };
              } else status = agent.commitQuery(dir, revision, { ...query, temporaryDirectory: undefined });
            }
            if (status.refreshConsumed) {
              const token = extractRefreshToken(original);
              if (token) status.consumedRefreshFingerprint = fingerprint(token);
            }
            const postIdentity = identityAt(dir) || identity;
            return recordRefresh(agent, dir, profile, isLive, postIdentity, identity, revision, cached, status, persistedFreshRotation,
              fileOnly ? () => revisionAt(dir) : undefined);
          });
          let committed = query.rotated || query.temporaryDirectory ? await criticalCommitTracker(commitWork) : await commitWork();
          if (!readOnly && query.temporaryDirectory) releaseTemporaryCredentials(query.temporaryDirectory);
          if (supersededEntries.length) {
            const retained = reconcileSuperseded(committed.credentialRevision, persistedFreshRotation, extractRefreshToken(original));
            if (retained.length) {
              committed = { ...committed, extra: appendRecoveryNotice(committed.extra, retained) };
              await persistNotice(profile, committed);
            }
          }
          return committed;
        } catch (error) {
          // Retry once only for a newer generation of the originally requested account.
          if (!(error instanceof CredentialChangedError) || attempt || !identity ||
              identityAt(dir)?.id !== identity.id || revisionAt(dir) === revision) {
            if (error instanceof CredentialChangedError && error.message === '当前凭据状态已变化，请重试') {
              error.message = '查询期间登录凭据已更新，请重试';
            }
            if (query.temporaryDirectory && fs.existsSync(query.temporaryDirectory) && error instanceof Error && !error.message.includes(query.temporaryDirectory)) {
              error.message = appendRecoveryNotice(error.message, [query.temporaryDirectory]);
            }
            rememberRefreshWriteFailure(failureKey, error);
            throw error;
          }
          if (query.temporaryDirectory) {
            const rotatedRevision = query.rotated
              ? credentialStateFromFiles(agent.id, [[agent.authFiles[0], query.rotated]]).revision
              : undefined;
            supersededEntries.push({ dir: query.temporaryDirectory, rotatedRevision, rotatedToken: extractRefreshToken(query.rotated ?? null) });
          }
        }
      }
    } catch (error) {
      if (error instanceof CredentialChangedError && error.message === '当前凭据状态已变化，请重试') {
        error.message = '查询期间登录凭据已更新，请重试';
      }
      if (supersededEntries.length && error instanceof Error) {
        error.message = appendRecoveryNotice(error.message, supersededEntries.map(entry => entry.dir));
      }
      throw error;
    }
  };
  const query = withStoreLock(run, identity?.id || dir).catch(error => {
    if (error instanceof RecoveredCodexIdentity) return refreshQuota(agent, requested, name, force, source);
    throw error;
  }).finally(() => pendingQueries.delete(key));
  pendingQueries.set(key, query);
  return query;
}

async function recordRefresh(
  agent: BaseAgent,
  dir: string,
  profile: string | undefined,
  isLive: boolean,
  identity: Identity | undefined,
  preIdentity: Identity | undefined,
  previousRevision: string | undefined,
  cached: StatusResult | undefined,
  status: StatusResult,
  rotated = false,
  observedRevision?: () => string | undefined,
) {
  if (status.state === 'error' || status.state === 'expired' || status.state === 'unverified') {
    const keepRestricted = (status.state === 'error' || (status.state === 'unverified' && !status.quota)) &&
      !status.authExpired && !status.authFailure && isAccessRestricted(cached);
    const extra = keepRestricted && !isAccessRestricted(status) && status.extra
      ? `${status.extra}（尚未确认限制解除，仍暂停自动刷新）` : status.extra;
    status = { ...status, ...(keepRestricted ? { accessRestricted: true, extra } : {}), ...reportedQuotaHistory(cached) };
  }
  const paidAt = agent.id === 'codex' ? latestPaidAt(cached, status) : undefined;
  if (paidAt && paidAt !== status.paidAt) status = { ...status, paidAt };
  if (status.state === 'ok') {
    if (!isLive) status.spareActivity = spareQuotaActivity(cached, status);
    const previous = cached?.quota?.credits?.balance;
    const current = status.quota?.credits?.balance;
    const previousAmount = creditBalance(previous);
    const currentAmount = creditBalance(current);
    if (previousAmount !== undefined && currentAmount !== undefined && currentAmount < previousAmount) {
      status.creditActivity = { lastDecreaseAt: new Date().toISOString(), previousBalance: previous!, currentBalance: current! };
    } else if (previousAmount !== undefined && currentAmount === previousAmount && cached?.creditActivity && Date.now() - Date.parse(cached.creditActivity.lastDecreaseAt) < 300000) {
      status.creditActivity = cached.creditActivity;
    }
  }
  status.checkedAt = new Date().toISOString();
  if (status.state === 'error') status.refreshFailures = (cached?.refreshFailures || 0) + 1;
  // An old imported alias may contain a revoked refresh token. Never spread
  // failed credentials back to other copies of an otherwise healthy account.
  const upgradedFrom = preIdentity && identity && preIdentity.id !== identity.id
    ? { id: preIdentity.id, revision: previousRevision }
    : undefined;
  if (!observedRevision && identity && (status.state === 'ok' || rotated)) {
    await syncCopies(agent, dir, { previousRevision, strict: false, expectedRevision: status.credentialRevision, upgradedFrom,
      liveProfile: isLive ? profile : undefined });
  }
  if ((observedRevision ? observedRevision() : credentialState(agent, dir).revision) !== status.credentialRevision) throw new CredentialChangedError();
  if (isLive && identity) writeLiveCache(agent.id, { identity: identity.id, status });
  // Old imported aliases share a result only for the same identity and exact
  // credential generation. Their labels and other metadata remain independent.
  for (const name of listProfiles(agent.id)) {
    const target = profileDir(agent.id, name);
    if (name !== profile && (!identity || safeIdentity(agent, target)?.id !== identity.id)) continue;
    let targetRevision: string | undefined;
    try { targetRevision = credentialState(agent, target).revision; } catch { continue; }
    if (targetRevision !== status.credentialRevision) continue;
    const meta = readProfileMeta(agent.id, name);
    if (name !== profile && agent.bindsQuotaEmail && differentEmail(meta.email, identity?.email)) {
      if (status.refreshConsumed) writeProfileMeta(agent.id, name, { ...meta,
        snapshot: { ...status, account: meta.email, quota: undefined, plan: undefined, fetchedAt: undefined, paidAt: undefined } });
      continue;
    }
    const email = agent.bindsQuotaEmail && status.state !== 'ok' ? meta.email : identity?.email || meta.email;
    const profilePaidAt = agent.id === 'codex' && !conflictingQuotaEmail(meta.email, identity?.email, meta.snapshot)
      ? latestPaidAt(meta.snapshot, status) : undefined;
    const nextSnapshot = profilePaidAt && profilePaidAt !== status.paidAt ? { ...status, paidAt: profilePaidAt } : status;
    writeProfileMeta(agent.id, name, { ...meta, email, snapshot: nextSnapshot });
  }
  return status;
}

export async function prepareLogin(agent: BaseAgent): Promise<string | undefined> {
  return withStoreLock(async () => {
    if (!agent.management().isolatedLogin) {
      if (agent.management().canSaveCurrent) {
        if (agent.identity() && !activeProfile(agent)) throw new Error('当前账号未保存在 AGS，请先明确保存或在官方客户端退出，再开始新登录');
        await syncCurrent(agent, false);
      }
      return undefined;
    }
    const existing = loginDirs.get(agent.id);
    if (existing) return existing;
    const dir = createTemporaryCredentials('login');
    loginDirs.set(agent.id, dir);
    return dir;
  });
}
export function loginStatus(agent: BaseAgent) {
  const dir = loginDirs.get(agent.id) || agent.homeDir;
  const canSave = dir !== agent.homeDir || agent.management().canSaveCurrent;
  const captured = canSave ? agent.readCredentials(dir) : undefined;
  const identity = captured ? agent.identity(dir, captured) : undefined;
  const duplicate = identity ? findExistingProfile(agent, identity) : undefined;
  return {
    ...(identity?.id.startsWith('relay:') && asRelayAgent(agent) ? { suggestedName: relayName(asRelayAgent(agent)!.currentRelay()!.auth.base_url) } : {}),
    account: canSave ? identity?.email || (identity ? '已检测到凭据' : undefined) : agent.credentialStatus().account,
    email: identity?.email,
    ready: !!identity && canSave,
    isolated: dir !== agent.homeDir,
    existingProfile: duplicate?.name,
    existingProfileUpdatable: !!duplicate && !!captured && !!loginUpdateTarget(agent, duplicate.name, captured, dir !== agent.homeDir),
  };
}

export function cancelLogin(agent?: BaseAgent): void {
  const agents = agent ? [agent] : ALL_AGENTS;
  for (const a of agents) releaseLoginDirectory(a);
}
