const TOKEN_MAX_AGE_MS = 60 * 60 * 1000;
const BACKOFF_SCHEDULE_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const BACKOFF_CEILING_MS = 30_000;

const FINAL_CODES = new Set([
  'wrong_client',
  'account_deleted',
  'no_organization',
  'forbidden',
  'invalid_client_build',
  'update_required',
]);

export interface WebClaimDeps {
  claim(claimToken: string): Promise<boolean>;
  isSignedIn(): boolean;
  isAccountReady(): boolean;
  onSessionChanged(listener: () => void): () => void;
  now(): number;
  schedule(delayMs: number, fn: () => void): { cancel(): void };
}

type ClaimPhase = 'idle' | 'claiming' | 'done';

export function createWebClaimHandler(deps: WebClaimDeps) {
  let claimToken: string | undefined;
  let receivedAt: number | undefined;
  let phase: ClaimPhase = 'idle';
  let attempt = 0;
  let pending: { cancel(): void } | undefined;
  let unsubscribe: (() => void) | undefined;
  let disposed = false;

  function expired(): boolean {
    return receivedAt !== undefined && deps.now() - receivedAt >= TOKEN_MAX_AGE_MS;
  }

  function clearPending(): void {
    pending?.cancel();
    pending = undefined;
  }

  function finish(): void {
    phase = 'done';
    claimToken = undefined;
    clearPending();
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function backoffMs(): number {
    if (attempt < BACKOFF_SCHEDULE_MS.length) return BACKOFF_SCHEDULE_MS[attempt]!;
    return BACKOFF_CEILING_MS;
  }

  function scheduleRetry(): void {
    if (disposed || expired()) { finish(); return; }
    clearPending();
    const delay = backoffMs();
    attempt += 1;
    pending = deps.schedule(delay, () => { pending = undefined; void tryClaim(); });
  }

  async function tryClaim(): Promise<void> {
    if (disposed || phase === 'done' || claimToken === undefined || expired()) { finish(); return; }
    if (!deps.isSignedIn()) return;
    phase = 'claiming';
    try {
      await deps.claim(claimToken);
      if (disposed) return;
      finish();
    } catch (error: unknown) {
      if (disposed) return;
      phase = 'idle';
      const code = extractErrorCode(error);
      if (code !== undefined && FINAL_CODES.has(code)) {
        finish();
        return;
      }
      scheduleRetry();
    }
  }

  function onSessionChange(): void {
    if (disposed || phase === 'done' || phase === 'claiming') return;
    if (!deps.isSignedIn()) return;
    if (claimToken !== undefined) {
      void tryClaim();
    }
  }

  return {
    receive(incoming: string): void {
      if (disposed || phase === 'done') return;
      if (claimToken === incoming) return;
      if (claimToken !== undefined) return;
      claimToken = incoming;
      receivedAt = deps.now();
      unsubscribe = deps.onSessionChanged(onSessionChange);
      if (deps.isSignedIn()) {
        void tryClaim();
      }
    },

    notifySignOut(): void {
      if (disposed) return;
      claimToken = undefined;
      clearPending();
      phase = 'idle';
    },

    dispose(): void {
      disposed = true;
      finish();
    },

    _phase: () => phase,
    _claimToken: () => claimToken,
    _attempt: () => attempt,
  };
}

function extractErrorCode(error: unknown): string | undefined {
  if (error === null || error === undefined || typeof error !== 'object') return undefined;
  const data = (error as { data?: unknown }).data;
  if (data !== null && data !== undefined && typeof data === 'object') {
    const code = (data as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}
