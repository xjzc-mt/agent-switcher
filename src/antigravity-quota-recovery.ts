import { matchesQuotaIdentity } from './antigravity-cli';
import { bindNativeTokenIdentity, compareNativeSessionCopies, findQuotaBearer, parseNativeToken } from './antigravity-native';
import { stepDiagnostic } from './diagnostics';
import { pendingAntigravityQuota, PendingQuotaConflict } from './temporary-credentials';

/** Only for credentials owned by AGS, while holding the identity and store locks. */
export function recoverAntigravityQuota(identity: string, original: Buffer, storage: {
  preview?: boolean; read: () => Buffer | null; write: (bytes: Buffer) => void;
  confirmCopies?: (output: Buffer, matchesInput: (bytes: Buffer) => boolean) => void;
}): { bytes: Buffer; pending: boolean; readOnly: boolean } {
  const input = parseNativeToken(original);
  try {
    const pending = pendingAntigravityQuota(identity, input.token.refresh_token, original, storage.preview);
    if (!pending) return { bytes: original, pending: false, readOnly: false };
    stepDiagnostic('recovery-found');
    let selected = original;
    if (pending.alreadyStored) stepDiagnostic('recovery-stored');
    else {
      try {
        selected = bindNativeTokenIdentity(pending.output, input);
        if (!selected.equals(original)) {
          const next = parseNativeToken(selected);
          if (!matchesQuotaIdentity(identity, input, next) ||
              (next.token.refresh_token === input.token.refresh_token &&
               (!next.token.access_token || next.token.access_token === input.token.access_token ||
                (compareNativeSessionCopies(selected, original) ?? 0) < 0))) throw new PendingQuotaConflict();
        }
      } catch { throw new PendingQuotaConflict(); }
      if (selected.equals(original)) {
        if (!storage.preview) pending.finish();
        return { bytes: original, pending: false, readOnly: false };
      }
    }
    if (!storage.read()?.equals(original)) throw new Error('账号凭据已变化，已保留恢复副本');
    if (storage.preview) return { bytes: selected, pending: true, readOnly: false };
    if (selected !== original) {
      pending.beforeStore(selected);
      try {
        storage.write(selected);
        if (!storage.read()?.equals(selected)) throw new Error('未能确认账号凭据已安全写回，已保留恢复副本');
      } catch (error) { stepDiagnostic('storage-unavailable'); throw error; }
    }
    if (pending.alreadyStored || selected !== original) {
      const successor = parseNativeToken(selected).token.refresh_token;
      storage.confirmCopies?.(selected, bytes => {
        let copy;
        try { copy = parseNativeToken(bytes); } catch { return false; }
        if (!matchesQuotaIdentity(identity, input, copy)) return false;
        const token = copy.token.refresh_token;
        // Even differently formatted copies of a consumed grant must advance together.
        // A bearer-only update can only replace the exact input copy.
        return pending.matchesInput(bytes, token !== successor ? token : undefined);
      });
    }
    pending.finish();
    stepDiagnostic('recovery-complete');
    return { bytes: selected, pending: true, readOnly: false };
  } catch (error) {
    if (!(error instanceof PendingQuotaConflict)) throw error;
    stepDiagnostic('recovery-found');
    stepDiagnostic(error.diagnostic);
    // A valid bearer can still query quota without consuming the unconfirmed grant.
    if (findQuotaBearer(input, [], false)) return { bytes: original, pending: true, readOnly: true };
    throw error;
  }
}
