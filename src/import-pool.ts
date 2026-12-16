import type { BaseAgent, Identity } from './agents/base';
import { availableCredentialUpdateTarget, codexLoginOwner, compareCredentialBytes, isSameIdentity, type CredentialUpdateTarget } from './accounts';
import { bindNativeTokenIdentity, compareNativeSessionCopies, parseNativeToken, tokenEmail } from './antigravity-native';
import { listProfiles, profileDir, profileNameKey, readProfileMeta } from './store';
import { differentEmail, extractRefreshToken, fingerprint, parseJsonBytes } from './utils';

export interface PoolEntry {
  key: string;
  profile: string;
  source: 'pool' | 'batch';
  identity: Identity;
  grant: string;
  bytes: Buffer;
}
export type ImportOrder = 'same' | 'newer' | 'older' | 'unknown';
export type ImportDecision =
  | { action: 'update'; target: CredentialUpdateTarget }
  | { action: 'skip'; reason: 'same' | 'older' | 'unknown' };

export interface PlanItemInput {
  key: string;
  agent: BaseAgent;
  profile: string;
  identity: Identity;
  bytes: Buffer;
}
export interface PlannedEntry {
  key: string;
  groupId: number;
  kind: 'update' | 'promote' | 'new' | 'duplicate';
  target?: CredentialUpdateTarget;
  poolProfile?: string;
  promoteGrant?: string;
  duplicate?: { key: string; profile: string; source: 'pool' | 'batch'; reason?: 'same' | 'older' };
  bytes: Buffer;
  identity: Identity;
}
export interface ImportPlan {
  entries: Map<string, PlannedEntry>;
  /** Initial pool profiles claimed by each source group (`agentId/profileKey -> groupId`). */
  poolAssignments: Map<string, number>;
  /** Source group index for every planned item key. */
  groupByKey: Map<string, number>;
}

export const isAutoBackup = (name: string) => /^backup-\d+$/.test(name);
export const compareImportedCredentials = compareCredentialBytes;

export function importGrant(agent: BaseAgent, identity: Identity, bytes: Buffer): string {
  if (agent.id === 'codex' && identity.id.startsWith('relay:')) return identity.id;
  const token = extractRefreshToken(bytes);
  const apiKey = !token && agent.id === 'codex' && parseJsonBytes<{ OPENAI_API_KEY?: string }>(bytes)?.OPENAI_API_KEY;
  // Codex members and workspaces remain distinct even when an input repeats a token.
  const scope = agent.id === 'agy' ? '' : identity.id + '/';
  if (typeof apiKey === 'string' && apiKey.trim()) return scope + identity.id;
  return scope + fingerprint(token ?? bytes.toString('base64'));
}

export function promotesBackup(entry: PoolEntry | undefined, name: string): boolean {
  return entry?.source === 'pool' && isAutoBackup(entry.profile) && !isAutoBackup(name);
}

/** Preserve an existing Antigravity card's registered email when an email-less CLI copy proves the same grant. */
export function normalizeSameGrantBytes(agent: BaseAgent, incoming: Buffer, existing: Buffer): Buffer {
  if (agent.id !== 'agy') return incoming;
  const existingIdentity = agent.identityFromBytes(existing);
  const incomingIdentity = agent.identityFromBytes(incoming);
  if (!existingIdentity?.email || incomingIdentity?.email) return incoming;
  if (compareNativeSessionCopies(incoming, existing) === undefined) return incoming;
  try { return bindNativeTokenIdentity(incoming, parseNativeToken(existing)); }
  catch { return incoming; }
}

/** Whether two imported credentials belong to the same source login session. */
export function sameSourceLogin(
  agent: BaseAgent,
  a: { identity: Identity; grant: string; bytes: Buffer },
  b: { identity: Identity; grant: string; bytes: Buffer },
): boolean {
  if (differentEmail(a.identity.email, b.identity.email)) return false;
  if (a.grant === b.grant) return true;
  if (agent.id === 'codex' && isSameIdentity(a.identity, b.identity)) {
    const ownerA = codexLoginOwner(a.bytes), ownerB = codexLoginOwner(b.bytes);
    return Boolean(ownerA && ownerB && ownerA === ownerB);
  }
  return false;
}

export function importUpdateDecision(
  agent: BaseAgent,
  entry: PoolEntry,
  incoming: Buffer,
  allowUnknown: boolean,
): ImportDecision {
  const order = compareImportedCredentials(agent, incoming, entry.bytes);
  if (order === 'same') return { action: 'skip', reason: 'same' };
  const invalid = availableCredentialUpdateTarget(agent, entry.profile);
  if (invalid) return { action: 'update', target: invalid };
  if (order === 'older') return { action: 'skip', reason: 'older' };
  if (order === 'newer' || (allowUnknown && order === 'unknown')) {
    const target = availableCredentialUpdateTarget(agent, entry.profile, { allowHealthy: true });
    if (target) return { action: 'update', target };
  }
  return { action: 'skip', reason: 'unknown' };
}

export class Pool {
  readonly names = new Set<string>();
  readonly byProfile = new Map<string, PoolEntry>();
  readonly formalEntries: PoolEntry[] = [];
  readonly backupEntries: PoolEntry[] = [];

  constructor(agent: BaseAgent) {
    for (const profile of listProfiles(agent.id).sort((a, b) => Number(isAutoBackup(a)) - Number(isAutoBackup(b)))) {
      this.names.add(profileNameKey(profile));
      try {
        const bytes = agent.readCredentials(profileDir(agent.id, profile))[agent.authFiles[0]];
        const identity = agent.identityFromBytes(bytes);
        if (!identity || !bytes) continue;
        const email = identity.email || readProfileMeta(agent.id, profile).email;
        const entry: PoolEntry = { key: agent.id + '/' + profile, profile, source: 'pool',
          identity: { ...identity, email }, grant: importGrant(agent, identity, bytes), bytes };
        this.byProfile.set(profile, entry);
        if (isAutoBackup(profile)) this.backupEntries.push(entry);
        else this.formalEntries.push(entry);
      } catch { /* A damaged profile still reserves its name. */ }
    }
  }
}

/** Preview and installation each observe the pool once, installation under the store lock. */
export function importPool() {
  const pools = new Map<string, Pool>();
  return (agent: BaseAgent) => {
    let pool = pools.get(agent.id);
    if (!pool) { pool = new Pool(agent); pools.set(agent.id, pool); }
    return pool;
  };
}

interface PreparedItem extends PlanItemInput {
  grant: string;
  orderIndex: number;
}

interface SourceGroup {
  id: number;
  agent: BaseAgent;
  members: PreparedItem[];
  identity: Identity;
  grants: Set<string>;
  isBackupOnly: boolean;
  anchor?: string;
  emailDonor?: Buffer;
  assigned?: { type: 'formal'; entry: PoolEntry } | { type: 'promote'; entry: PoolEntry };
}

function compatibleGroupEmail(group: SourceGroup, email: string | undefined): boolean {
  return group.members.every(member => !differentEmail(member.identity.email, email));
}

function pickGroupWinner(agent: BaseAgent, members: PreparedItem[], preferredProfile?: string): PreparedItem {
  const preferredKey = preferredProfile ? profileNameKey(preferredProfile) : undefined;
  const maximal = members.filter(candidate =>
    !members.some(other => other !== candidate && compareCredentialBytes(agent, other.bytes, candidate.bytes) === 'newer'));
  const pool = maximal.length ? maximal : members;
  return [...pool].sort((a, b) => {
    if (preferredKey) {
      const aMatch = Number(!isAutoBackup(a.profile) && profileNameKey(a.profile) === preferredKey);
      const bMatch = Number(!isAutoBackup(b.profile) && profileNameKey(b.profile) === preferredKey);
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    const aBackup = Number(isAutoBackup(a.profile)), bBackup = Number(isAutoBackup(b.profile));
    if (aBackup !== bBackup) return aBackup - bBackup;
    return a.orderIndex - b.orderIndex;
  })[0];
}

function resolveMemberCredentials(agent: BaseAgent, member: PreparedItem, poolEntry?: PoolEntry, emailDonor?: Buffer): { bytes: Buffer; identity: Identity } {
  let bytes = poolEntry ? normalizeSameGrantBytes(agent, member.bytes, poolEntry.bytes) : member.bytes;
  if (bytes === member.bytes && emailDonor && agent.id === 'agy' && (!poolEntry || poolEntry.identity.email)) {
    bytes = normalizeSameGrantBytes(agent, member.bytes, emailDonor);
  }
  if (bytes === member.bytes) return { bytes, identity: member.identity };
  const parsed = agent.identityFromBytes(bytes);
  return { bytes, identity: parsed ? { ...parsed, email: parsed.email || member.identity.email } : member.identity };
}

/**
 * Deterministic batch planner shared by preview and installation.
 * 1. Groups source items belonging to the same source login.
 * 2. Allocates pool targets across 3 strict passes (exact name -> same grant -> sole formal / auto-backup)
 *    so each pool card is claimed by at most one source group and never leaked across independent logins.
 * 3. Evaluates per-item actions consistently for both archive and JSON batch imports.
 */
export function planImport(
  items: PlanItemInput[],
  getPool: (agent: BaseAgent) => Pool,
  options: {
    archive: boolean;
    allowUnknown: boolean;
    /** Prior preview plan (used during commit so unchecked groups keep their pool reservations). */
    previewPlan?: ImportPlan;
    /** Explicit update targets chosen during preview (Pass 0). */
    expectedTargets?: ReadonlyMap<string, CredentialUpdateTarget>;
  },
): ImportPlan {
  const entries = new Map<string, PlannedEntry>();
  const poolAssignments = new Map<string, number>();
  const groupByKey = new Map<string, number>();
  const byAgent = new Map<string, { agent: BaseAgent; items: PreparedItem[] }>();
  items.forEach((item, orderIndex) => {
    let bucket = byAgent.get(item.agent.id);
    if (!bucket) { bucket = { agent: item.agent, items: [] }; byAgent.set(item.agent.id, bucket); }
    bucket.items.push({ ...item, grant: importGrant(item.agent, item.identity, item.bytes), orderIndex });
  });

  let nextGroupId = 1;
  const selectedPreviewGroups = new Set<number>();
  if (options.previewPlan) {
    for (const item of items) {
      const gid = options.previewPlan.groupByKey.get(item.key);
      if (gid !== undefined) selectedPreviewGroups.add(gid);
    }
  }

  for (const { agent, items: agentItems } of byAgent.values()) {
    const pool = getPool(agent);
    const explicitFormalAnchor = (member: PreparedItem): string | undefined => {
      if (isAutoBackup(member.profile)) return undefined;
      const targetKey = profileNameKey(member.profile);
      return pool.formalEntries.find(p =>
        profileNameKey(p.profile) === targetKey &&
        isSameIdentity(p.identity, member.identity) &&
        !differentEmail(p.identity.email, member.identity.email))?.profile;
    };
    const groups: SourceGroup[] = [];
    for (const member of agentItems) {
      const memberAnchor = explicitFormalAnchor(member);
      const targetGroup = groups.find(group => {
        if (!compatibleGroupEmail(group, member.identity.email)) return false;
        if (group.anchor && memberAnchor && group.anchor !== memberAnchor) return false;
        if (group.members.some(existing => sameSourceLogin(agent, existing, member))) return true;
        if (options.archive) return false;
        if (!group.members.some(existing => isSameIdentity(existing.identity, member.identity))) return false;
        const sameIdCount = pool.formalEntries.filter(p => isSameIdentity(p.identity, member.identity)).length;
        return sameIdCount <= 1 || (group.anchor !== undefined && group.anchor === memberAnchor);
      });
      if (targetGroup) {
        targetGroup.members.push(member);
        targetGroup.grants.add(member.grant);
        if (!targetGroup.anchor && memberAnchor) targetGroup.anchor = memberAnchor;
        if (!targetGroup.identity.email && member.identity.email) targetGroup.identity = member.identity;
        if (!isAutoBackup(member.profile)) targetGroup.isBackupOnly = false;
      } else {
        groups.push({
          id: nextGroupId++,
          agent,
          members: [member],
          identity: member.identity,
          grants: new Set([member.grant]),
          isBackupOnly: isAutoBackup(member.profile),
          anchor: memberAnchor,
        });
      }
    }
    for (const group of groups) {
      if (agent.id === 'agy') {
        for (const m of group.members) {
          try { if (tokenEmail(parseNativeToken(m.bytes))) { group.emailDonor = m.bytes; break; } } catch {}
        }
        if (group.emailDonor) {
          const donorIdentity = agent.identityFromBytes(group.emailDonor);
          if (donorIdentity) group.identity = { ...donorIdentity, email: donorIdentity.email || group.identity.email };
        }
      }
      for (const m of group.members) groupByKey.set(m.key, group.id);
    }

    const assigned = new Set<string>();
    const preReserved = new Set<string>();
    if (options.previewPlan) {
      const prefix = agent.id + '/';
      for (const [poolKey, previewGroupId] of options.previewPlan.poolAssignments) {
        if (poolKey.startsWith(prefix) && !selectedPreviewGroups.has(previewGroupId)) {
          preReserved.add(poolKey.slice(prefix.length));
        }
      }
    }
    const claim = (group: SourceGroup, type: 'formal' | 'promote', entry: PoolEntry) => {
      group.assigned = { type, entry };
      const key = profileNameKey(entry.profile);
      assigned.add(key);
      poolAssignments.set(`${agent.id}/${key}`, group.id);
    };

    // Pass 0: Honor explicit update or formal pool targets locked in during preview (e.g. when only an archive backup-1 member is submitted).
    if (options.expectedTargets || options.previewPlan) {
      for (const group of groups) {
        const expected = group.members.map(m => options.expectedTargets?.get(m.key)).find(Boolean);
        let profile = expected && expected.agent === agent.id ? expected.profile : undefined;
        if (!profile && options.previewPlan) {
          const previewed = group.members.map(m => options.previewPlan!.entries.get(m.key))
            .find(entry => entry && (entry.kind === 'update' || entry.kind === 'duplicate') && entry.poolProfile);
          profile = previewed?.poolProfile;
        }
        if (!profile) continue;
        const match = pool.byProfile.get(profile);
        if (match && !assigned.has(profileNameKey(match.profile))) {
          claim(group, isAutoBackup(match.profile) && !group.isBackupOnly ? 'promote' : 'formal', match);
        }
      }
    }

    // Pass 1: Exact-name formal pool card (highest priority; immune to input order).
    for (const group of groups) {
      if (group.assigned || group.isBackupOnly) continue;
      const formalNames = new Set(group.members.filter(m => !isAutoBackup(m.profile)).map(m => profileNameKey(m.profile)));
      const match = pool.formalEntries.find(p =>
        !assigned.has(profileNameKey(p.profile)) &&
        formalNames.has(profileNameKey(p.profile)) &&
        isSameIdentity(p.identity, group.identity) &&
        compatibleGroupEmail(group, p.identity.email));
      if (match) claim(group, 'formal', match);
    }

    // Pass 2: Same-grant formal pool card (excludes cards already claimed in Pass 1 or reserved by unchecked groups).
    for (const group of groups) {
      if (group.assigned) continue;
      const match = pool.formalEntries.find(p =>
        !assigned.has(profileNameKey(p.profile)) &&
        !preReserved.has(profileNameKey(p.profile)) &&
        group.grants.has(p.grant) &&
        compatibleGroupEmail(group, p.identity.email));
      if (match) claim(group, 'formal', match);
    }

    // Pass 3a: Sole same-identity formal pool card fallback.
    for (const group of groups) {
      if (group.assigned || group.isBackupOnly) continue;
      const sameId = pool.formalEntries.filter(p => isSameIdentity(p.identity, group.identity));
      if (sameId.length === 1) {
        const sole = sameId[0];
        const key = profileNameKey(sole.profile);
        if (!assigned.has(key) && !preReserved.has(key) && compatibleGroupEmail(group, sole.identity.email)) {
          claim(group, 'formal', sole);
        }
      }
    }

    // Pass 3b: Auto-backup promotion (same grant first, then sole same-identity backup when no formal card exists).
    for (const group of groups) {
      if (group.assigned || group.isBackupOnly) continue;
      const sameGrant = pool.backupEntries.find(bk =>
        !assigned.has(profileNameKey(bk.profile)) &&
        !preReserved.has(profileNameKey(bk.profile)) &&
        group.grants.has(bk.grant) &&
        compatibleGroupEmail(group, bk.identity.email));
      if (sameGrant) { claim(group, 'promote', sameGrant); continue; }
      const hasFormal = pool.formalEntries.some(p => isSameIdentity(p.identity, group.identity));
      if (!hasFormal) {
        const sameIdBackups = pool.backupEntries.filter(bk => isSameIdentity(bk.identity, group.identity));
        if (sameIdBackups.length === 1) {
          const soleBk = sameIdBackups[0];
          const key = profileNameKey(soleBk.profile);
          if (!assigned.has(key) && !preReserved.has(key) && compatibleGroupEmail(group, soleBk.identity.email)) {
            claim(group, 'promote', soleBk);
          }
        }
      }
    }

    // Pass 3c: Backup-only archive group matching an existing same-grant auto-backup in pool.
    for (const group of groups) {
      if (group.assigned || !group.isBackupOnly) continue;
      const sameGrant = pool.backupEntries.find(bk =>
        !assigned.has(profileNameKey(bk.profile)) &&
        !preReserved.has(profileNameKey(bk.profile)) &&
        group.grants.has(bk.grant) &&
        compatibleGroupEmail(group, bk.identity.email));
      if (sameGrant) claim(group, 'formal', sameGrant);
    }

    // Emit per-item decisions for each source group.
    for (const group of groups) {
      const assignedPool = group.assigned;
      const winner = pickGroupWinner(agent, group.members, assignedPool?.type === 'formal' ? assignedPool.entry.profile : undefined);

      const evaluateAgainstPool = (targetEntry: PoolEntry, member: PreparedItem): PlannedEntry => {
        const previewEntry = options.previewPlan?.entries.get(member.key);
        const { bytes, identity } = resolveMemberCredentials(agent, member, targetEntry, group.emailDonor ?? previewEntry?.bytes);
        const expectedTarget = options.expectedTargets?.get(member.key);
        const allowUnknown = options.allowUnknown || Boolean(expectedTarget?.allowHealthy);
        const sameId = isSameIdentity(targetEntry.identity, identity) && !differentEmail(targetEntry.identity.email, identity.email);
        const decision = sameId ? importUpdateDecision(agent, targetEntry, bytes, allowUnknown) : undefined;
        if (decision?.action === 'update') {
          return { key: member.key, groupId: group.id, kind: 'update', target: decision.target, poolProfile: targetEntry.profile, bytes, identity };
        }
        return {
          key: member.key, groupId: group.id, kind: 'duplicate', poolProfile: targetEntry.profile, bytes, identity,
          duplicate: {
            key: targetEntry.key, profile: targetEntry.profile, source: 'pool',
            ...(decision?.action === 'skip' && decision.reason === 'older' ? { reason: 'older' } : {}),
          },
        };
      };

      if (assignedPool?.type === 'formal') {
        const targetEntry = assignedPool.entry;
        if (options.archive) {
          for (const member of group.members) entries.set(member.key, evaluateAgainstPool(targetEntry, member));
        } else {
          const winnerPlan = evaluateAgainstPool(targetEntry, winner);
          entries.set(winner.key, winnerPlan);
          for (const member of group.members) {
            if (member === winner) continue;
            if (winnerPlan.kind === 'update') {
              const { bytes, identity } = resolveMemberCredentials(agent, member, targetEntry, group.emailDonor);
              entries.set(member.key, {
                key: member.key, groupId: group.id, kind: 'duplicate', bytes, identity,
                duplicate: { key: winner.key, profile: targetEntry.profile, source: 'batch' },
              });
            } else {
              entries.set(member.key, evaluateAgainstPool(targetEntry, member));
            }
          }
        }
        continue;
      }

      if (assignedPool?.type === 'promote') {
        const bk = assignedPool.entry;
        if (options.archive) {
          for (const member of group.members) {
            if (isAutoBackup(member.profile)) {
              entries.set(member.key, evaluateAgainstPool(bk, member));
              continue;
            }
            const { bytes, identity } = resolveMemberCredentials(agent, member, undefined, group.emailDonor);
            entries.set(member.key, {
              key: member.key, groupId: group.id, kind: 'promote',
              poolProfile: bk.profile, promoteGrant: bk.grant, bytes, identity,
            });
          }
        } else {
          const { bytes, identity } = resolveMemberCredentials(agent, winner, undefined, group.emailDonor);
          entries.set(winner.key, {
            key: winner.key, groupId: group.id, kind: 'promote',
            poolProfile: bk.profile, promoteGrant: bk.grant, bytes, identity,
          });
          for (const member of group.members) {
            if (member === winner) continue;
            const resolved = resolveMemberCredentials(agent, member, undefined, group.emailDonor);
            entries.set(member.key, {
              key: member.key, groupId: group.id, kind: 'duplicate', ...resolved,
              duplicate: { key: winner.key, profile: winner.profile, source: 'batch' },
            });
          }
        }
        continue;
      }

      // Independent new card(s).
      if (options.archive) {
        for (const member of group.members) {
          const { bytes, identity } = resolveMemberCredentials(agent, member, undefined, group.emailDonor);
          entries.set(member.key, { key: member.key, groupId: group.id, kind: 'new', bytes, identity });
        }
      } else {
        const winnerResolved = resolveMemberCredentials(agent, winner, undefined, group.emailDonor);
        entries.set(winner.key, { key: winner.key, groupId: group.id, kind: 'new', ...winnerResolved });
        for (const member of group.members) {
          if (member === winner) continue;
          const resolved = resolveMemberCredentials(agent, member, undefined, group.emailDonor);
          entries.set(member.key, {
            key: member.key, groupId: group.id, kind: 'duplicate', ...resolved,
            duplicate: { key: winner.key, profile: winner.profile, source: 'batch' },
          });
        }
      }
    }
  }

  return { entries, poolAssignments, groupByKey };
}
