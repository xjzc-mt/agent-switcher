import { withStoreLock } from './store';
import { migrateCredentialPool, preloadPoolKeyForMaintenance } from './credential-vault';
import { initializeTemporaryBoot, reapTemporaryCredentials } from './temporary-credentials';

/** Run before GUI/CLI operations. A failed migration leaves each original intact. */
export async function maintainCredentialStorage() {
  await initializeTemporaryBoot();
  return withStoreLock(async () => {
    const temporary = reapTemporaryCredentials();
    const preloadedKey = await preloadPoolKeyForMaintenance();
    const { migrated, corrupted = [] } = migrateCredentialPool({ isolateFileErrors: true, preloadedKey });
    return { migrated, corrupted: corrupted.length, retainedTemporary: temporary.retained.length };
  });
}

/** Rejects dependent operations while maintenance fails, and coalesces concurrent explicit retries. */
export function createStorageGate(
  maintain: () => Promise<unknown>,
  onFirstError?: (error: Error) => void,
) {
  let inFlight: Promise<void> | undefined;
  let ready = false;
  let lastError: Error | undefined;
  let alerted = false;
  return {
    isReady: () => ready,
    ensure(retry = false): Promise<void> {
      if (ready) return Promise.resolve();
      if (inFlight) return inFlight;
      if (lastError && !retry) return Promise.reject(lastError);
      const shouldAlert = !alerted;
      alerted = true;
      const run = Promise.resolve().then(maintain).then(
        () => {
          ready = true;
          lastError = undefined;
        },
        error => {
          const err = error instanceof Error ? error : new Error(String(error));
          lastError = err;
          if (shouldAlert) onFirstError?.(err);
          throw err;
        },
      ).finally(() => {
        if (inFlight === run) inFlight = undefined;
      });
      inFlight = run;
      return run;
    },
  };
}
