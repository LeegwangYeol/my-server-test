/**
 * Multi-Attempt Resilient Failover Executor with Exclusion Tracking
 * Target: lib/llm/key-manager/executor.ts
 */

import type { IKeyStore, KeyConfig } from './types';
import { HealthAndCooldownEngine, type OpenRouterErrorPayload } from './engine';

export interface HandshakeResult {
  response: Response;
  keyId: string;
  leaseToken: string;
  cleanupAttempt?: () => Promise<void> | void;
}

export class KeyManagerError extends Error {
  public readonly code?: string;

  constructor(
    message: string,
    public readonly statusCode: number = 500,
    public readonly retryAfterSeconds?: number,
    code?: string
  ) {
    super(message);
    this.name = 'KeyManagerError';
    this.code = code;
  }
}

export class AllKeysRateLimitedError extends KeyManagerError {
  public override readonly code = 'ALL_KEYS_RATE_LIMITED';

  constructor(retryAfterSeconds: number = 5) {
    super(
      'ALL_KEYS_RATE_LIMITED: All API channels are currently busy.',
      429,
      retryAfterSeconds,
      'ALL_KEYS_RATE_LIMITED'
    );
    this.name = 'AllKeysRateLimitedError';
  }
}

export class AllAccountsExhaustedError extends KeyManagerError {
  public override readonly code = 'ALL_ACCOUNTS_EXHAUSTED';

  constructor() {
    super(
      'ALL_ACCOUNTS_EXHAUSTED: Service temporarily unavailable due to upstream provider credit exhaustion.',
      503,
      undefined,
      'ALL_ACCOUNTS_EXHAUSTED'
    );
    this.name = 'AllAccountsExhaustedError';
  }
}

export class AllKeysUnavailableError extends AllKeysRateLimitedError {
  constructor(retryAfterSeconds: number = 5) {
    super(retryAfterSeconds);
    this.name = 'AllKeysUnavailableError';
  }
}

export class UpstreamProviderOutageError extends KeyManagerError {
  public override readonly code = 'UPSTREAM_MODEL_OUTAGE';

  constructor(public readonly provider: string) {
    super(
      `UPSTREAM_MODEL_OUTAGE: ${provider} is experiencing an outage.`,
      503,
      undefined,
      'UPSTREAM_MODEL_OUTAGE'
    );
    this.name = 'UpstreamProviderOutageError';
  }
}

export class FailoverExhaustedError extends KeyManagerError {
  public override readonly code = 'FAILOVER_EXHAUSTED';

  constructor(public readonly attemptedKeyIds: string[]) {
    super(
      `FAILOVER_EXHAUSTED: Handshake failed across keys: [${attemptedKeyIds.join(', ')}]`,
      503,
      undefined,
      'FAILOVER_EXHAUSTED'
    );
    this.name = 'FailoverExhaustedError';
  }
}

const MAX_UPSTREAM_ERROR_BODY_BYTES = 8_192;

/**
 * Reads up to `maxBytes` of a non-2xx upstream error response in a single pass
 * (avoiding `response.clone()` ReadableStream tee memory leaks) while honoring
 * `attemptSignal` so stalled/tarpitted error bodies cannot hang past `perAttemptTimeoutMs`.
 */
async function readBoundedErrorBody(
  response: Response,
  maxBytes: number,
  attemptSignal?: AbortSignal
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let totalBytes = 0;

  const readChunkRace = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!attemptSignal) return reader.read();
    if (attemptSignal.aborted) {
      const reason = attemptSignal.reason;
      return Promise.reject(reason instanceof Error ? reason : new Error('ATTEMPT_TIMEOUT'));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const reason = attemptSignal.reason;
        void reader.cancel().catch(() => {});
        reject(reason instanceof Error ? reason : new Error('ATTEMPT_TIMEOUT'));
      };
      attemptSignal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (res) => {
          attemptSignal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          attemptSignal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  };

  try {
    while (true) {
      const { done, value } = await readChunkRace();
      if (done) {
        text += decoder.decode();
        break;
      }
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - totalBytes;
        if (value.byteLength >= remaining) {
          text += decoder.decode(value.subarray(0, remaining));
          void reader.cancel().catch(() => {});
          break;
        }
        totalBytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
      }
    }
  } finally {
    try {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } catch {
      /* noop */
    }
    void response.body.cancel().catch(() => {});
  }
  return text;
}

function isDeadlineTimeoutSignal(signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason;
  return Boolean(
    reason?.name === 'TimeoutError' ||
      (typeof reason?.message === 'string' &&
        (reason.message.includes('timed out') || reason.message.includes('DEADLINE_TIMEOUT')))
  );
}

function createDeadlineTimeoutError(message: string): KeyManagerError {
  const err = new KeyManagerError(message, 504, undefined, 'DEADLINE_TIMEOUT');
  err.name = 'TimeoutError';
  return err;
}

/**
 * Creates an attempt signal combining an attempt timeout with the client's abort signal.
 * Ensures proper cleanup of timers and event listeners to prevent resource leaks.
 */
function createAttemptSignal(
  timeoutMs: number,
  clientSignal?: AbortSignal
): { signal: AbortSignal; clearTimer: () => void; cleanup: () => void } {
  const controller = new AbortController();
  let timerCleared = false;
  const timeoutId = setTimeout(() => {
    timerCleared = true;
    controller.abort(new Error('ATTEMPT_TIMEOUT'));
  }, timeoutMs);

  const onClientAbort = () => {
    controller.abort(clientSignal?.reason || new Error('CLIENT_ABORTED'));
  };

  if (clientSignal) {
    if (clientSignal.aborted) {
      clearTimeout(timeoutId);
      timerCleared = true;
      controller.abort(clientSignal.reason);
    } else {
      clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }

  const clearTimer = () => {
    if (!timerCleared) {
      clearTimeout(timeoutId);
      timerCleared = true;
    }
  };

  const cleanup = () => {
    clearTimer();
    if (clientSignal) {
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  };

  return { signal: controller.signal, clearTimer, cleanup };
}

/**
 * Executes an HTTP handshake across available API keys with up to `maxAttempts` retries.
 * 
 * Invariants:
 * 1. Exclusion Tracking: Every attempted key is added to `attemptedKeyIds` and excluded
 *    from subsequent reservations, preventing self-inflicted 429 penalties.
 * 2. Provider Outage Discrimination: Upstream provider outages (e.g., Anthropic/OpenAI)
 *    release the key with status 0 / cooldown 0 and trip model fallback without penalizing the key.
 * 3. Fast-Break: Keys in bankrupt accounts are immediately bypassed in <5ms.
 * 4. Phase-1 Canary Graduation: HTTP 200 OK immediately calls acknowledgeHandshake(<500ms).
 */
export async function executeWithResilientFailover(
  keyStore: IKeyStore,
  keyConfigMap: Map<string, KeyConfig>,
  requestFactory: (apiKey: string, signal?: AbortSignal) => Promise<Response>,
  maxAttempts: number = 3,
  clientSignal?: AbortSignal,
  perAttemptTimeoutMs: number = 6000
): Promise<HandshakeResult> {
  const attemptedKeyIds: string[] = [];
  const brokenAccountIds = new Set<string>();
  let attempt = 0;
  let loopGuard = 0;
  const maxLoopIterations = Math.max(maxAttempts * 3, keyConfigMap.size + 4);
  let lastStatusCode: number | null = null;
  let stoppedOnNullReservation = false;

  while (attempt < maxAttempts && loopGuard < maxLoopIterations) {
    loopGuard++;
    if (clientSignal?.aborted) {
      if (isDeadlineTimeoutSignal(clientSignal)) {
        throw createDeadlineTimeoutError(
          'DEADLINE_TIMEOUT: Server deadline timed out before handshake completed.'
        );
      }
      throw new KeyManagerError(
        'CLIENT_ABORTED: Client disconnected before handshake completed.',
        499,
        undefined,
        'CLIENT_ABORTED'
      );
    }

    // Step 1: Reserve next eligible key, strictly excluding previously attempted keys
    const reservation = await keyStore.reserveKey(attemptedKeyIds);
    if (!reservation) {
      if (attemptedKeyIds.length > 0) {
        stoppedOnNullReservation = true;
        break;
      }
      const allStates = await keyStore.getAllStates().catch(() => []);
      const enabledStates = allStates.filter((s) => s.status !== 'DISABLED');
      if (enabledStates.length > 0 && enabledStates.every((s) => s.status === 'EXHAUSTED')) {
        throw new AllAccountsExhaustedError();
      }
      throw new AllKeysRateLimitedError(5);
    }

    const { keyId, leaseToken } = reservation;
    attemptedKeyIds.push(keyId);

    const config = keyConfigMap.get(keyId);
    if (!config) {
      await keyStore.releaseKey(keyId, leaseToken, 500, 0, 'Missing key configuration');
      continue;
    }

    // Step 2: Fast-break: If key belongs to an account confirmed exhausted, release and bypass
    // without consuming a network retry attempt so healthy backup accounts are never starved
    if (config.accountId && brokenAccountIds.has(config.accountId)) {
      lastStatusCode = 402;
      await keyStore.releaseKey(
        keyId,
        leaseToken,
        402,
        Infinity,
        'Shared account balance exhausted'
      );
      continue;
    }

    attempt++;

    // Step 3: Enforce strict execution budget per attempt (default 6000ms)
    const {
      signal: attemptSignal,
      clearTimer: clearAttemptTimer,
      cleanup: cleanupSignal,
    } = createAttemptSignal(perAttemptTimeoutMs, clientSignal);

    try {
      const response = await requestFactory(config.apiKey, attemptSignal);

      // --- CASE 1: SUCCESS (200 OK) ---
      if (response.ok) {
        // Stop handshake deadline timer now that HTTP 200 headers arrived, while keeping
        // clientSignal abort relay active across acknowledgeHandshake()
        clearAttemptTimer();
        if (clientSignal?.aborted) {
          cleanupSignal();
          void response.body?.cancel().catch(() => {});
          if (isDeadlineTimeoutSignal(clientSignal)) {
            await keyStore.releaseKey(keyId, leaseToken, 504, 2000, 'Server deadline timed out');
            throw createDeadlineTimeoutError(
              'DEADLINE_TIMEOUT: Server deadline timed out during handshake.'
            );
          }
          await keyStore.releaseKey(keyId, leaseToken, 499, 0, 'Client stream aborted');
          throw new KeyManagerError(
            'CLIENT_ABORTED: Client disconnected during handshake.',
            499,
            undefined,
            'CLIENT_ABORTED'
          );
        }
        // Phase 1: Immediately graduate WARMUP keys to ACTIVE (<500ms).
        // Never allow a store graduation telemetry exception to leak a live HTTP 200 stream
        // or trigger duplicate billing on a fallback key!
        try {
          await keyStore.acknowledgeHandshake(keyId, leaseToken);
        } catch (ackErr) {
          console.warn('[Executor] acknowledgeHandshake degraded non-fatally:', ackErr);
        }
        cleanupSignal();
        if (clientSignal?.aborted) {
          void response.body?.cancel().catch(() => {});
          if (isDeadlineTimeoutSignal(clientSignal)) {
            await keyStore.releaseKey(keyId, leaseToken, 504, 2000, 'Server deadline timed out');
            throw createDeadlineTimeoutError(
              'DEADLINE_TIMEOUT: Server deadline timed out during handshake.'
            );
          }
          await keyStore.releaseKey(keyId, leaseToken, 499, 0, 'Client stream aborted');
          throw new KeyManagerError(
            'CLIENT_ABORTED: Client disconnected during handshake.',
            499,
            undefined,
            'CLIENT_ABORTED'
          );
        }
        return { response, keyId, leaseToken };
      }

      // Read bounded structured error payload in a single pass under attemptSignal deadline
      const rawErrBody = await readBoundedErrorBody(
        response,
        MAX_UPSTREAM_ERROR_BODY_BYTES,
        attemptSignal
      );
      cleanupSignal();

      let errJson: OpenRouterErrorPayload = {};
      if (rawErrBody.trim().startsWith('{')) {
        try {
          errJson = JSON.parse(rawErrBody) as OpenRouterErrorPayload;
        } catch {
          errJson = {};
        }
      }
      const errText = errJson?.error ? JSON.stringify(errJson) : rawErrBody;

      // --- CASE 2: UPSTREAM PROVIDER / MODEL OUTAGE DISCRIMINATION ---
      const outageCheck = HealthAndCooldownEngine.isUpstreamProviderOutage(errJson);
      if (outageCheck.isOutage && (response.status === 429 || response.status === 503)) {
        // Do NOT penalize the API key; release with zero cooldown
        await keyStore.releaseKey(
          keyId,
          leaseToken,
          0,
          0,
          `Provider outage: ${outageCheck.provider}`
        );
        throw new UpstreamProviderOutageError(outageCheck.provider || 'UpstreamProvider');
      }

      // --- CASE 3: PERMANENT ACCOUNT FINANCIAL EXHAUSTION (402) ---
      if (response.status === 402) {
        lastStatusCode = 402;
        if (config.accountId) {
          brokenAccountIds.add(config.accountId);
        }
        // Invalidate key and all linked keys in shared account in <5ms
        await keyStore.releaseKey(keyId, leaseToken, 402, Infinity, errText);
        continue;
      }

      // --- CASE 3b: KEY-SCOPED AUTH / SPENDING LIMIT FAILURE (401 or non-moderation 403) ---
      // Isolates blast radius strictly to this individual key so healthy sibling keys
      // in the same organization/account remain eligible for immediate failover!
      if (
        response.status === 401 ||
        (response.status === 403 && !HealthAndCooldownEngine.isPromptModerationError(errJson))
      ) {
        lastStatusCode = response.status;
        await keyStore.releaseKey(keyId, leaseToken, response.status, Infinity, errText);
        continue;
      }

      // --- CASE 4: RATE LIMITED (429) ---
      if (response.status === 429) {
        lastStatusCode = 429;
        const states = await keyStore.getAllStates().catch(() => []);
        const currentState = states.find((s) => s.id === keyId);
        const consecutive429s = (currentState?.consecutive429s || 0) + 1;
        const cooldownMs = HealthAndCooldownEngine.calculate429Cooldown(
          response.headers,
          consecutive429s
        );

        await keyStore.releaseKey(keyId, leaseToken, 429, cooldownMs, errText);
        continue;
      }

      // --- CASE 5: TRANSIENT SERVER / GATEWAY TIMEOUT ERROR (408, 500, 502, 503, 504) ---
      if (response.status >= 500 || response.status === 408) {
        lastStatusCode = response.status;
        await keyStore.releaseKey(keyId, leaseToken, response.status, 2500, errText);
        continue;
      }

      // --- CASE 6: CLIENT / PROMPT MODERATION ERROR (400, 404, 413, 422, or Moderation 403) ---
      // Not a key-specific failure; reclaim lease with status 0 / cooldown 0 (zero key penalty)
      // and return reconstructed response directly to caller without rotating
      await keyStore.releaseKey(
        keyId,
        leaseToken,
        0,
        0,
        `Client error (${response.status})`
      );
      const clientErrResponse = new Response(rawErrBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      return { response: clientErrResponse, keyId, leaseToken };

    } catch (networkErr: any) {
      cleanupSignal();

      if (
        networkErr?.code === 'DEADLINE_TIMEOUT' ||
        networkErr?.code === 'CLIENT_ABORTED'
      ) {
        throw networkErr;
      }

      if (isDeadlineTimeoutSignal(clientSignal)) {
        await keyStore.releaseKey(
          keyId,
          leaseToken,
          504,
          2000,
          'Server deadline timed out'
        );
        throw createDeadlineTimeoutError(
          'DEADLINE_TIMEOUT: Server deadline timed out during handshake.'
        );
      }

      // If client aborted, release lease with status 499 (0 cooldown) and immediately rethrow
      const isClientAbort = clientSignal?.aborted;
      if (isClientAbort) {
        await keyStore.releaseKey(keyId, leaseToken, 499, 0, 'Client stream aborted');
        throw new KeyManagerError(
          'CLIENT_ABORTED: Client disconnected during handshake.',
          499,
          undefined,
          'CLIENT_ABORTED'
        );
      }

      // Outage error was thrown intentionally in Case 2; rethrow
      if (networkErr instanceof UpstreamProviderOutageError) {
        throw networkErr;
      }

      // Network drop or attempt timeout
      const isTimeout = networkErr?.message === 'ATTEMPT_TIMEOUT';
      const status = isTimeout ? 504 : 0;
      lastStatusCode = status;
      const cooldownMs = 2000;
      await keyStore.releaseKey(
        keyId,
        leaseToken,
        status,
        cooldownMs,
        networkErr?.message || 'Handshake network error'
      );
      continue;
    }
  }

  // Terminal error classification after exhausting retry attempts:
  const allStates = await keyStore.getAllStates().catch(() => []);
  const enabledStates = allStates.filter((s) => s.status !== 'DISABLED');
  const attemptedSet = new Set(attemptedKeyIds);
  const attemptedStates = enabledStates.filter((s) => attemptedSet.has(s.id));
  const unattemptedEnabled = enabledStates.filter((s) => !attemptedSet.has(s.id));

  // If all enabled accounts/keys are exhausted (402 credits drained)
  if (
    (enabledStates.length > 0 && enabledStates.every((s) => s.status === 'EXHAUSTED')) ||
    (attemptedStates.length > 0 && attemptedStates.every((s) => s.status === 'EXHAUSTED'))
  ) {
    throw new AllAccountsExhaustedError();
  }

  // If all attempted keys are in RATE_LIMITED state (or last error was 429),
  // or reserveKey stopped early because remaining enabled keys are in cooldown / saturated
  const allAttemptedRateLimited =
    attemptedStates.length > 0 &&
    attemptedStates.every((s) => s.status === 'RATE_LIMITED' || s.status === 'EXHAUSTED');

  if (
    allAttemptedRateLimited ||
    lastStatusCode === 429 ||
    (stoppedOnNullReservation && unattemptedEnabled.length > 0)
  ) {
    throw new AllKeysRateLimitedError(5);
  }

  throw new FailoverExhaustedError(attemptedKeyIds);
}
