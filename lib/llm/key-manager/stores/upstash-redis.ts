/**
 * Upstash Redis REST Key Store with Inline Lua Execution & Fail-Open Resilience
 * Target: lib/llm/key-manager/stores/upstash-redis.ts
 */

import type {
  IKeyStore,
  KeyConfig,
  KeyMetrics,
  KeyReleaseOutcome,
  KeyReservationResult,
  KeyRuntimeState,
} from '../types';
import { MemoryKeyStore } from './memory';
import {
  RESERVE_KEY_LUA,
  ACKNOWLEDGE_HANDSHAKE_LUA,
  RELEASE_KEY_LUA,
} from '../lua/scripts';
import { redactSecrets, sliceWellFormedUtf16 } from '../../../url-guard';

export interface UpstashRedisOptions {
  timeoutMs?: number;
  breakerDurationMs?: number;
  defaultMaxConcurrency?: number;
  memoryFallback?: MemoryKeyStore;
}

export interface UpstashRedisConfig {
  restUrl: string;
  restToken: string;
  timeoutMs?: number;
  breakerDurationMs?: number;
  defaultMaxConcurrency?: number;
  memoryFallback?: MemoryKeyStore;
}

export class UpstashRedisKeyStore implements IKeyStore {
  private readonly restUrl: string;
  private readonly restToken: string;
  private readonly memoryFallback: MemoryKeyStore;
  private readonly timeoutMs: number;
  private readonly breakerDurationMs: number;
  private readonly defaultMaxConcurrency: number;

  // Storage circuit breaker state
  private redisConsecutiveFailures = 0;
  private storageBreakerOpenUntil = 0;
  private needsL1Reconcile = false;
  private inflightL1Reconcile: Promise<void> | null = null;
  private inflightExhaustionFlush: Promise<void> | null = null;
  private inflightSyncFlush: Promise<void> | null = null;
  private lastConfiguredKeys: KeyConfig[] = [];
  private pendingSyncKeys: KeyConfig[] | null = null;
  private readonly lastRedisAccountByKey = new Map<string, string | undefined>();
  /**
   * Permanent 402/401/403 exhaustions observed while Redis was unreachable / breaker-open,
   * flushed back to Redis upon recovery so bankrupt keys are never resurrected.
   */
  private readonly pendingPermanentExhaustions = new Map<
    string,
    { statusCode: number; errMsg: string }
  >();
  /**
   * Operator-triggered `resetKeyToActive` mutations observed while Redis was unreachable
   * or breaker-open, flushed upon recovery to prevent Redis EXHAUSTED / L1 ACTIVE split-brain deadlocks.
   */
  private readonly pendingActiveResets = new Map<
    string,
    { sibling402Ids: string[]; accountId?: string }
  >();
  /**
   * Temporary 429 / 5xx cooldowns recorded in L1 while Redis was unreachable or
   * breaker-open, reconciled via RELEASE_KEY_LUA upon recovery so Redis never
   * immediately re-hammers keys still inside an active Retry-After window.
   */
  private readonly pendingCooldownReconciliations = new Set<string>();
  /**
   * Key IDs that allocated an L1 lease directly via `memoryFallback.reserveKey`
   * during a Redis outage/breaker-open window (never set by `mirrorReservation`),
   * reconciled in the single `flushPendingExhaustionsToRedis` pipeline upon recovery.
   */
  private readonly pendingFailOpenLeaseKeys = new Set<string>();
  /**
   * Exact lease tokens issued by `memoryFallback.reserveKey` during a fail-open
   * window, retained across concurrent `flushPendingExhaustionsToRedis` runs until
   * `releaseKey` completes so in-flight canary handshakes never lose graduation provenance.
   */
  private readonly failOpenLeaseTokens = new Set<string>();
  /**
   * Lease tokens released in L1 while Redis was unreachable or breaker-open,
   * flushed as atomic `ZREM` commands upon recovery so Redis never retains ghost
   * ZSET leases for up to 45s after 200/499 completion.
   */
  private readonly pendingLeaseRemovals = new Map<string, Set<string>>();
  /**
   * Canary tokens that graduated `WARMUP -> ACTIVE` in L1 while Redis was unreachable
   * or breaker-open, reconciled via `ACKNOWLEDGE_HANDSHAKE_LUA` upon recovery.
   */
  private readonly pendingCanaryGraduations = new Map<string, string>();

  constructor(
    urlOrConfig: string | UpstashRedisConfig,
    token?: string,
    options?: UpstashRedisOptions
  ) {
    if (typeof urlOrConfig === 'object') {
      const defConc =
        typeof urlOrConfig.defaultMaxConcurrency === 'number' &&
        Number.isFinite(urlOrConfig.defaultMaxConcurrency) &&
        urlOrConfig.defaultMaxConcurrency >= 1
          ? Math.floor(urlOrConfig.defaultMaxConcurrency)
          : 5;
      this.restUrl = urlOrConfig.restUrl.replace(/\/$/, '');
      this.restToken = urlOrConfig.restToken;
      this.defaultMaxConcurrency = defConc;
      this.memoryFallback =
        urlOrConfig.memoryFallback ?? new MemoryKeyStore({ defaultMaxConcurrency: defConc });
      this.timeoutMs = urlOrConfig.timeoutMs ?? 500;
      this.breakerDurationMs = urlOrConfig.breakerDurationMs ?? 30_000;
    } else {
      const defConc =
        typeof options?.defaultMaxConcurrency === 'number' &&
        Number.isFinite(options.defaultMaxConcurrency) &&
        options.defaultMaxConcurrency >= 1
          ? Math.floor(options.defaultMaxConcurrency)
          : 5;
      this.restUrl = urlOrConfig.replace(/\/$/, '');
      this.restToken = token ?? '';
      this.defaultMaxConcurrency = defConc;
      this.memoryFallback =
        options?.memoryFallback ?? new MemoryKeyStore({ defaultMaxConcurrency: defConc });
      this.timeoutMs = options?.timeoutMs ?? 500;
      this.breakerDurationMs = options?.breakerDurationMs ?? 30_000;
    }
  }

  /**
   * Idempotent initialization: seeds keys, hashes, and account groups in Redis.
   * Preserves `pendingSyncKeys` if Redis is unreachable or breaker-open so the next
   * healthy `reserveKey()` reconciles `openrouter:keys:list` instead of deadlocking on 429.
   */
  public async syncKeys(keys: KeyConfig[]): Promise<void> {
    const clonedKeys = keys.map((k) => ({ ...k }));
    this.lastConfiguredKeys = clonedKeys;
    this.pendingSyncKeys = clonedKeys;

    await this.memoryFallback.syncKeys(keys);

    if (this.isStorageBreakerOpen()) {
      this.needsL1Reconcile = true;
      return;
    }

    try {
      await this.flushPendingSyncToRedis();
      this.recordSuccess();
    } catch (err: any) {
      this.needsL1Reconcile = true;
      this.recordFailure(err);
      console.warn(
        '[KeyStore:Upstash] Redis syncKeys degraded to in-memory:',
        redactSecrets(err?.message || err),
      );
    }
  }

  /**
   * Atomically reserves the optimal key using RESERVE_KEY_LUA in Redis.
   * On failure or breaker-open, fails open to MemoryKeyStore.
   */
  public async reserveKey(
    modelOrExclude?: string | string[],
    maybeExclude?: string[]
  ): Promise<KeyReservationResult> {
    let excludeKeyIds: string[] = [];
    if (Array.isArray(modelOrExclude)) {
      excludeKeyIds = modelOrExclude;
    } else if (Array.isArray(maybeExclude)) {
      excludeKeyIds = maybeExclude;
    }

    if (this.isStorageBreakerOpen()) {
      this.needsL1Reconcile = true;
      const fbRes = await this.memoryFallback.reserveKey(modelOrExclude, maybeExclude);
      if (fbRes?.keyId && fbRes.leaseToken) {
        this.trackFailOpenLease(fbRes.keyId, fbRes.leaseToken);
      }
      return fbRes;
    }

    try {
      if (this.pendingSyncKeys !== null) {
        await this.flushPendingSyncToRedis();
        await this.reconcileL1StatesToRedis();
      }
      await this.flushPendingExhaustionsToRedis();

      // Client nonce for cryptographic entropy
      const clientNonce = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : '';
      let result = await this.evalLua(
        RESERVE_KEY_LUA,
        ['openrouter:keys:list'],
        [this.defaultMaxConcurrency, 45_000, excludeKeyIds.join(','), clientNonce]
      );

      // Self-heal if Redis evicted/flushed `openrouter:keys:list` while this container remained warm
      if (
        (!result || !result[0]) &&
        result?.[1] === 'ERR_NO_KEYS_CONFIGURED' &&
        this.lastConfiguredKeys.length > 0
      ) {
        this.pendingSyncKeys = this.lastConfiguredKeys;
        await this.flushPendingSyncToRedis();
        await this.reconcileL1StatesToRedis();
        await this.flushPendingExhaustionsToRedis();
        result = await this.evalLua(
          RESERVE_KEY_LUA,
          ['openrouter:keys:list'],
          [this.defaultMaxConcurrency, 45_000, excludeKeyIds.join(','), clientNonce]
        );
      }

      this.recordSuccess();

      if (!result || !result[0]) {
        return null;
      }

      const keyId = result[0];
      const leaseToken = result[1];

      // Mirror reservation into L1 memory store so WARMUP graduation, getAllStates(),
      // and mid-stream breaker fail-open stay synchronized with Redis ZSET leases.
      this.memoryFallback.mirrorReservation(keyId, leaseToken);

      return { keyId, leaseToken };
    } catch (err) {
      this.needsL1Reconcile = true;
      this.recordFailure(err);
      const fbRes = await this.memoryFallback.reserveKey(modelOrExclude, maybeExclude);
      if (fbRes?.keyId && fbRes.leaseToken) {
        this.trackFailOpenLease(fbRes.keyId, fbRes.leaseToken);
      }
      return fbRes;
    }
  }

  /**
   * Phase 1: Immediately graduates WARMUP keys to ACTIVE upon receiving HTTP 200 headers (<500ms).
   */
  public async acknowledgeHandshake(keyId: string, leaseToken: string): Promise<boolean> {
    if (this.isStorageBreakerOpen()) {
      this.needsL1Reconcile = true;
      const graduated = await this.memoryFallback.acknowledgeHandshake(keyId, leaseToken);
      if (graduated) {
        this.pendingCanaryGraduations.set(keyId, leaseToken);
      }
      return graduated;
    }

    let l1PreGraduated = false;
    try {
      const wasFailOpenLease =
        this.failOpenLeaseTokens.has(leaseToken) ||
        this.pendingFailOpenLeaseKeys.has(keyId);
      if (wasFailOpenLease) {
        l1PreGraduated = await this.memoryFallback.acknowledgeHandshake(keyId, leaseToken);
        await this.flushPendingExhaustionsToRedis();
      }
      const res = await this.evalLua(
        ACKNOWLEDGE_HANDSHAKE_LUA,
        [`openrouter:key:${keyId}`],
        [leaseToken, l1PreGraduated ? '1' : '0']
      );
      this.recordSuccess();
      this.pendingCanaryGraduations.delete(keyId);

      // Mirror graduation to memory fallback
      const l1Graduated = l1PreGraduated || (await this.memoryFallback.acknowledgeHandshake(keyId, leaseToken));
      return res === 'GRADUATED_ACTIVE' || l1Graduated;
    } catch (err) {
      this.needsL1Reconcile = true;
      this.recordFailure(err);
      const graduated = l1PreGraduated || (await this.memoryFallback.acknowledgeHandshake(keyId, leaseToken));
      if (graduated) {
        this.pendingCanaryGraduations.set(keyId, leaseToken);
      }
      return graduated;
    }
  }

  /**
   * Phase 2: Finalizes lease release on stream end, client abort (499), or error.
   */
  public async releaseKey(
    keyId: string,
    leaseToken: string,
    outcomeOrStatus: KeyReleaseOutcome | number,
    cooldownMs?: number,
    errorMessage?: string
  ): Promise<void> {
    const wasFailOpenLease = this.failOpenLeaseTokens.delete(leaseToken);
    let statusCode: number;
    let cooldown: number;
    let errMsg: string;

    if (typeof outcomeOrStatus === 'object') {
      statusCode = outcomeOrStatus.statusCode;
      cooldown = outcomeOrStatus.cooldownMs ?? 0;
      errMsg = outcomeOrStatus.errorMessage ?? '';
    } else {
      statusCode = outcomeOrStatus;
      cooldown = cooldownMs ?? 0;
      errMsg = errorMessage ?? '';
    }

    const clearPendingGraduationOnError = () => {
      if (
        statusCode === 429 ||
        statusCode === 402 ||
        statusCode === 401 ||
        statusCode === 403 ||
        statusCode >= 500 ||
        statusCode === 408 ||
        (statusCode === 0 && cooldown > 0)
      ) {
        this.pendingCanaryGraduations.delete(keyId);
      }
    };

    if (this.isStorageBreakerOpen()) {
      const preState = (await this.memoryFallback.getAllStates()).find((s) => s.id === keyId);
      const wasL1Canary =
        statusCode === 200 &&
        preState?.status === 'WARMUP' &&
        preState.canaryToken === leaseToken;
      await this.memoryFallback.releaseKey(keyId, leaseToken, statusCode, cooldown, errMsg);
      if (wasL1Canary) {
        this.pendingCanaryGraduations.set(keyId, leaseToken);
      }
      this.queueLeaseRemoval(keyId, leaseToken);
      clearPendingGraduationOnError();
      await this.queuePermanentExhaustionIfNeeded(keyId, statusCode, errMsg);
      this.queueCooldownReconciliationIfNeeded(keyId, statusCode, cooldown);
      return;
    }

    let l1CanaryGraduatedOnRelease = false;
    const hadPendingCanaryGrad =
      statusCode === 200 && this.pendingCanaryGraduations.get(keyId) === leaseToken;
    try {
      const preReleaseState = (await this.memoryFallback.getAllStates()).find(
        (s) => s.id === keyId
      );
      if (wasFailOpenLease && statusCode === 200) {
        l1CanaryGraduatedOnRelease = await this.memoryFallback.acknowledgeHandshake(
          keyId,
          leaseToken
        );
      }
      const allowFailOpenGrad = l1CanaryGraduatedOnRelease || hadPendingCanaryGrad;
      const safeStatus =
        typeof statusCode === 'number' && Number.isFinite(statusCode)
          ? Math.trunc(statusCode)
          : 0;
      const safeCooldown =
        typeof cooldown === 'number' && Number.isFinite(cooldown) && cooldown >= 0
          ? Math.floor(cooldown)
          : 0;
      const minConsecCount =
        safeStatus === 429
          ? Math.max(1, Math.floor((preReleaseState?.consecutive429s ?? 0) + 1))
          : safeStatus >= 500 ||
              safeStatus === 408 ||
              (safeStatus === 0 && safeCooldown > 0)
            ? Math.max(1, Math.floor((preReleaseState?.consecutiveFailures ?? 0) + 1))
            : 0;
      await this.evalLua(
        RELEASE_KEY_LUA,
        [`openrouter:key:${keyId}`],
        [
          leaseToken,
          safeStatus,
          safeCooldown,
          sliceWellFormedUtf16(errMsg, 200),
          allowFailOpenGrad ? '1' : '0',
          String(minConsecCount),
        ]
      );
      this.recordSuccess();
      if (allowFailOpenGrad) {
        this.pendingCanaryGraduations.delete(keyId);
      }
      clearPendingGraduationOnError();
      const remSet = this.pendingLeaseRemovals.get(keyId);
      if (remSet) {
        remSet.delete(leaseToken);
        if (remSet.size === 0) this.pendingLeaseRemovals.delete(keyId);
      }

      // Mirror release to memory fallback
      await this.memoryFallback.releaseKey(keyId, leaseToken, statusCode, cooldown, errMsg);
    } catch (err) {
      this.recordFailure(err);
      const preState = (await this.memoryFallback.getAllStates()).find((s) => s.id === keyId);
      const wasL1Canary =
        l1CanaryGraduatedOnRelease ||
        hadPendingCanaryGrad ||
        (statusCode === 200 &&
          preState?.status === 'WARMUP' &&
          preState.canaryToken === leaseToken);
      await this.memoryFallback.releaseKey(keyId, leaseToken, statusCode, cooldown, errMsg);
      if (wasL1Canary) {
        this.pendingCanaryGraduations.set(keyId, leaseToken);
      }
      this.queueLeaseRemoval(keyId, leaseToken);
      clearPendingGraduationOnError();
      await this.queuePermanentExhaustionIfNeeded(keyId, statusCode, errMsg);
      this.queueCooldownReconciliationIfNeeded(keyId, statusCode, cooldown);
    }
  }

  /**
   * Retrieves live active in-flight lease count from Redis via ZCARD.
   */
  public async getActiveLeaseCount(keyId: string): Promise<number> {
    if (this.isStorageBreakerOpen()) {
      return this.memoryFallback.getActiveLeaseCount(keyId);
    }

    try {
      if (this.pendingSyncKeys !== null) {
        await this.flushPendingSyncToRedis();
        await this.reconcileL1StatesToRedis();
      }
      if (this.pendingLeaseRemovals.has(keyId) || this.pendingFailOpenLeaseKeys.has(keyId)) {
        await this.flushPendingExhaustionsToRedis();
      }
      const now = Date.now();
      const zsetKey = `openrouter:key:${keyId}:leases`;
      const pipeline = [
        ['ZREMRANGEBYSCORE', zsetKey, '-inf', now.toString()],
        ['ZCARD', zsetKey],
      ];
      const res = await this.execPipeline(pipeline);
      this.recordSuccess();
      return typeof res[1]?.result === 'number' ? res[1].result : 0;
    } catch (err) {
      this.recordFailure(err);
      return this.memoryFallback.getActiveLeaseCount(keyId);
    }
  }

  /**
   * Retrieves operational metrics for a key.
   */
  public async getKeyMetrics(keyId: string): Promise<KeyMetrics> {
    if (this.isStorageBreakerOpen()) {
      return this.memoryFallback.getKeyMetrics(keyId);
    }

    try {
      if (this.pendingSyncKeys !== null) {
        await this.flushPendingSyncToRedis();
        await this.reconcileL1StatesToRedis();
      }
      if (
        this.pendingPermanentExhaustions.size > 0 ||
        this.pendingActiveResets.size > 0 ||
        this.pendingCooldownReconciliations.has(keyId) ||
        this.pendingLeaseRemovals.has(keyId) ||
        this.pendingFailOpenLeaseKeys.has(keyId) ||
        this.pendingCanaryGraduations.has(keyId)
      ) {
        await this.flushPendingExhaustionsToRedis();
      }
      const now = Date.now();
      const hashKey = `openrouter:key:${keyId}`;
      const zsetKey = `openrouter:key:${keyId}:leases`;

      const pipeline = [
        ['ZREMRANGEBYSCORE', zsetKey, '-inf', now.toString()],
        ['ZCARD', zsetKey],
        ['HMGET', hashKey, 'state', 'total_requests', 'consecutive_failures', 'consecutive_429s', 'last_used_at', 'cooldown_until'],
      ];

      const res = await this.execPipeline(pipeline);
      this.recordSuccess();

      const inFlight = typeof res[1]?.result === 'number' ? res[1].result : 0;
      const hmData = res[2]?.result || [];

      return {
        keyId,
        inFlightRequests: inFlight,
        totalRequests: parseInt(hmData[1] || '0', 10),
        consecutiveFailures: parseInt(hmData[2] || '0', 10),
        consecutive429s: parseInt(hmData[3] || '0', 10),
        lastUsedAt: parseInt(hmData[4] || '0', 10),
        cooldownUntil: parseInt(hmData[5] || '0', 10),
        state: hmData[0] || 'ACTIVE',
      };
    } catch (err) {
      this.recordFailure(err);
      return this.memoryFallback.getKeyMetrics(keyId);
    }
  }

  /**
   * Fast telemetry (0.02ms) via local memory fallback state.
   */
  public async getAllStates(): Promise<KeyRuntimeState[]> {
    return this.memoryFallback.getAllStates();
  }

  /**
   * Manually resets an exhausted or rate-limited key back to active.
   * Restores sibling keys in the same account that were bulk-exhausted by 402
   * while preserving 401/403 key-scoped revocations.
   */
  public async resetKeyToActive(keyId: string): Promise<void> {
    const statesBefore = await this.memoryFallback.getAllStates();
    const targetBefore = statesBefore.find((s) => s.id === keyId);
    if (targetBefore?.status === 'DISABLED') {
      return;
    }
    const accountId = targetBefore?.accountId;
    const sibling402Ids: string[] = [];
    this.pendingPermanentExhaustions.delete(keyId);
    this.pendingCooldownReconciliations.delete(keyId);
    this.pendingCanaryGraduations.delete(keyId);
    if (accountId) {
      for (const st of statesBefore) {
        if (st.accountId === accountId) {
          const pending = this.pendingPermanentExhaustions.get(st.id);
          if (!pending || pending.statusCode === 402) {
            this.pendingPermanentExhaustions.delete(st.id);
          }
          if (
            st.id !== keyId &&
            st.status === 'EXHAUSTED' &&
            st.lastStatusCode === 402
          ) {
            sibling402Ids.push(st.id);
            this.pendingCooldownReconciliations.delete(st.id);
            this.pendingCanaryGraduations.delete(st.id);
          }
        }
      }
    }
    await this.memoryFallback.resetKeyToActive(keyId);
    this.pendingActiveResets.set(keyId, { sibling402Ids, accountId });

    if (this.isStorageBreakerOpen()) return;

    try {
      await this.flushPendingExhaustionsToRedis();
      this.recordSuccess();
    } catch (err) {
      this.recordFailure(err);
    }
  }

  // --- Internal Fail-Open Circuit Breaker & HTTP Transport ---

  private async reconcileL1StatesToRedis(): Promise<void> {
    if (this.inflightL1Reconcile) {
      return this.inflightL1Reconcile;
    }
    const runReconcile = (async () => {
      const now = Date.now();
      const states = await this.memoryFallback.getAllStates();
      const activeLeases = this.memoryFallback.getActiveLeasesSnapshot();
      const pipeline: any[][] = [];
      const brokenAccounts = new Set<string>();
      const precheckCandidates: KeyRuntimeState[] = [];
      const cooldownStatesToEval: KeyRuntimeState[] = [];
      const warmupStatesToEval: KeyRuntimeState[] = [];
      for (const st of states) {
        if (this.pendingPermanentExhaustions.has(st.id)) {
          // Will be flushed with full sibling handling in flushPendingExhaustionsToRedis()
          continue;
        }
        if (st.status === 'EXHAUSTED') {
          precheckCandidates.push(st);
        } else if (
          (st.status === 'RATE_LIMITED' || st.status === 'TRANSIENT_BACKOFF') &&
          Number.isFinite(st.cooldownUntil) &&
          st.cooldownUntil > now
        ) {
          if (!this.pendingCooldownReconciliations.has(st.id)) {
            cooldownStatesToEval.push(st);
          }
        } else if (st.status === 'WARMUP') {
          warmupStatesToEval.push(st);
        } else if (
          st.status === 'ACTIVE' &&
          ((st.consecutiveFailures || 0) > 0 || (st.consecutive429s || 0) > 0)
        ) {
          precheckCandidates.push(st);
        }
      }

      const remoteMetaById = new Map<
        string,
        { state: string; code: number; fails: number; c429: number }
      >();
      if (precheckCandidates.length > 0) {
        const hmgetPipeline = precheckCandidates.map((st) => [
          'HMGET',
          `openrouter:key:${st.id}`,
          'state',
          'last_error_code',
          'consecutive_failures',
          'consecutive_429s',
        ]);
        const hmRes = await this.execPipeline(hmgetPipeline);
        precheckCandidates.forEach((st, idx) => {
          const arr = hmRes?.[idx]?.result;
          if (Array.isArray(arr)) {
            remoteMetaById.set(st.id, {
              state: typeof arr[0] === 'string' ? arr[0] : '',
              code: Number(arr[1] ?? 0) || 0,
              fails: Number(arr[2] ?? 0) || 0,
              c429: Number(arr[3] ?? 0) || 0,
            });
          }
        });
      }

      for (const st of precheckCandidates) {
        const remote = remoteMetaById.get(st.id);
        if (remote?.state === 'DISABLED') {
          continue;
        }
        if (st.status === 'EXHAUSTED') {
          const peerRevoked =
            remote?.state === 'EXHAUSTED' && (remote.code === 401 || remote.code === 403);
          if (!peerRevoked) {
            pipeline.push([
              'HSET',
              `openrouter:key:${st.id}`,
              'state',
              'EXHAUSTED',
              'last_error_code',
              String(st.lastStatusCode ?? 402),
              'last_error_message',
              sliceWellFormedUtf16(st.lastErrorMessage ?? 'Exhausted', 200),
            ]);
          }
          if (st.lastStatusCode === 402 && st.accountId && !brokenAccounts.has(st.accountId)) {
            brokenAccounts.add(st.accountId);
            pipeline.push(['SET', `openrouter:account:${st.accountId}:broken`, '1', 'EX', '86400']);
          }
        } else if (st.status === 'ACTIVE') {
          if (remote?.state === 'EXHAUSTED') {
            continue;
          }
          const mergedFails = Math.max(
            0,
            Math.floor(st.consecutiveFailures || 0),
            Math.floor(remote?.fails || 0)
          );
          const merged429s = Math.max(
            0,
            Math.floor(st.consecutive429s || 0),
            Math.floor(remote?.c429 || 0)
          );
          pipeline.push([
            'HSET',
            `openrouter:key:${st.id}`,
            'consecutive_failures',
            String(mergedFails),
            'consecutive_429s',
            String(merged429s),
          ]);
        }
      }
      for (const [keyId, entries] of activeLeases.entries()) {
        const zaddArgs: Array<string | number> = [];
        for (const entry of entries) {
          if (entry.expireAt > now) {
            zaddArgs.push(Math.floor(entry.expireAt), entry.token);
          }
        }
        if (zaddArgs.length > 0) {
          pipeline.push(['ZADD', `openrouter:key:${keyId}:leases`, ...zaddArgs]);
        }
      }
      if (pipeline.length > 0) {
        await this.execPipeline(pipeline);
      }
      // Atomically guard RATE_LIMITED / TRANSIENT_BACKOFF / WARMUP L1 reconciliations so
      // an EXHAUSTED (402/401) or DISABLED key written in Redis by a peer microVM is NEVER resurrected.
      for (const st of cooldownStatesToEval) {
        const remainMs = Math.max(1000, Math.floor(st.cooldownUntil - Date.now()));
        const syncStatus = st.status === 'RATE_LIMITED' ? 429 : (st.lastStatusCode ?? 503);
        const minConsecCount =
          st.status === 'TRANSIENT_BACKOFF'
            ? Math.max(3, Math.floor(st.consecutiveFailures || 3))
            : Math.max(1, Math.floor(st.consecutive429s || 1));
        await this.evalLua(
          RELEASE_KEY_LUA,
          [`openrouter:key:${st.id}`],
          [
            `reconcile:${st.id}:${now}`,
            syncStatus,
            remainMs,
            sliceWellFormedUtf16(st.lastErrorMessage ?? 'Reconciled L1 state', 200),
            '0',
            String(minConsecCount),
          ]
        );
      }
      for (const st of warmupStatesToEval) {
        const warmupLua = `
local cur = redis.call('HGET', KEYS[1], 'state') or 'ACTIVE'
if cur ~= 'EXHAUSTED' and cur ~= 'DISABLED' then
  redis.call('HSET', KEYS[1], 'state', 'WARMUP')
  if ARGV[1] ~= '' then
    redis.call('HSET', KEYS[1], 'canary_token', ARGV[1])
  end
end
return 'OK'`;
        await this.evalLua(warmupLua, [`openrouter:key:${st.id}`], [st.canaryToken ?? '']);
      }
      this.needsL1Reconcile = false;
    })().finally(() => {
      if (this.inflightL1Reconcile === runReconcile) {
        this.inflightL1Reconcile = null;
      }
    });
    this.inflightL1Reconcile = runReconcile;
    return runReconcile;
  }

  private async reconcileLiveLeasesToRedis(): Promise<void> {
    const now = Date.now();
    const activeLeases = this.memoryFallback.getActiveLeasesSnapshot();
    const pipeline: any[][] = [];
    for (const [keyId, entries] of activeLeases.entries()) {
      const zaddArgs: Array<string | number> = [];
      for (const entry of entries) {
        if (entry.expireAt > now) {
          zaddArgs.push(Math.floor(entry.expireAt), entry.token);
        }
      }
      if (zaddArgs.length > 0) {
        pipeline.push(['ZADD', `openrouter:key:${keyId}:leases`, ...zaddArgs]);
      }
    }
    if (pipeline.length > 0) {
      await this.execPipeline(pipeline);
    }
    this.needsL1Reconcile = false;
  }

  private async flushPendingSyncToRedis(): Promise<void> {
    if (this.pendingSyncKeys === null) {
      return;
    }
    if (this.inflightSyncFlush) {
      return this.inflightSyncFlush;
    }

    const runSync = (async () => {
      const targetKeys = this.pendingSyncKeys;
      if (targetKeys === null) return;

      const nextIds = new Set(targetKeys.map((k) => k.id));
      const pipeline: any[] = [['DEL', 'openrouter:keys:list']];
      const keyIds = targetKeys.map((k) => k.id);
      if (keyIds.length > 0) {
        pipeline.push(['SADD', 'openrouter:keys:list', ...keyIds]);
      }

      for (const [prevId, prevAcc] of this.lastRedisAccountByKey.entries()) {
        if (prevAcc && !nextIds.has(prevId)) {
          pipeline.push(['SREM', `openrouter:account:${prevAcc}:keys`, prevId]);
        }
      }

      for (const k of targetKeys) {
        const prevAcc = this.lastRedisAccountByKey.get(k.id);
        if (prevAcc && prevAcc !== k.accountId) {
          pipeline.push(['SREM', `openrouter:account:${prevAcc}:keys`, k.id]);
        }
        const hashKey = `openrouter:key:${k.id}`;
        pipeline.push([
          'HSET',
          hashKey,
          'tier',
          k.tier.toString(),
          'weight',
          k.weight.toString(),
          'max_concurrency',
          k.maxConcurrency.toString(),
          'account_id',
          k.accountId || '',
        ]);
        pipeline.push(['HSETNX', hashKey, 'state', 'ACTIVE']);
        pipeline.push(['HSETNX', hashKey, 'total_requests', '0']);
        if (k.accountId) {
          pipeline.push(['SADD', `openrouter:account:${k.accountId}:keys`, k.id]);
        }
      }

      await this.execPipeline(pipeline);

      this.lastRedisAccountByKey.clear();
      for (const k of targetKeys) {
        this.lastRedisAccountByKey.set(k.id, k.accountId);
      }
      if (this.pendingSyncKeys === targetKeys) {
        this.pendingSyncKeys = null;
      }
    })().finally(() => {
      if (this.inflightSyncFlush === runSync) {
        this.inflightSyncFlush = null;
      }
    });

    this.inflightSyncFlush = runSync;
    return runSync;
  }

  private trackFailOpenLease(keyId: string, leaseToken: string): void {
    this.pendingFailOpenLeaseKeys.add(keyId);
    if (this.failOpenLeaseTokens.size >= 5000) {
      const oldest = this.failOpenLeaseTokens.values().next().value;
      if (oldest !== undefined) {
        this.failOpenLeaseTokens.delete(oldest);
      }
    }
    this.failOpenLeaseTokens.add(leaseToken);
  }

  private queueLeaseRemoval(keyId: string, leaseToken: string): void {
    if (!keyId || !leaseToken) return;
    let set = this.pendingLeaseRemovals.get(keyId);
    if (!set) {
      set = new Set<string>();
      this.pendingLeaseRemovals.set(keyId, set);
    }
    set.add(leaseToken);
  }

  private queueCooldownReconciliationIfNeeded(
    keyId: string,
    statusCode: number,
    cooldown = 0
  ): void {
    if (
      statusCode === 429 ||
      statusCode >= 500 ||
      statusCode === 408 ||
      (statusCode === 0 && cooldown > 0)
    ) {
      this.pendingCooldownReconciliations.add(keyId);
    }
  }

  private async queuePermanentExhaustionIfNeeded(
    keyId: string,
    statusCode: number,
    errMsg: string
  ): Promise<void> {
    if (statusCode !== 402 && statusCode !== 401 && statusCode !== 403) {
      return;
    }
    this.pendingActiveResets.delete(keyId);
    this.pendingCooldownReconciliations.delete(keyId);
    const states = await this.memoryFallback.getAllStates();
    const memState = states.find((s) => s.id === keyId);
    if (statusCode === 402 && memState?.accountId) {
      for (const [resetId, resetInfo] of this.pendingActiveResets.entries()) {
        if (resetInfo.accountId === memState.accountId) {
          this.pendingActiveResets.delete(resetId);
        }
      }
    }
    if (statusCode === 402) {
      const existingPending = this.pendingPermanentExhaustions.get(keyId);
      if (
        existingPending &&
        (existingPending.statusCode === 401 || existingPending.statusCode === 403)
      ) {
        return;
      }
      if (
        memState?.status === 'EXHAUSTED' &&
        (memState.lastStatusCode === 401 || memState.lastStatusCode === 403)
      ) {
        return;
      }
    }
    this.pendingPermanentExhaustions.set(keyId, {
      statusCode,
      errMsg: sliceWellFormedUtf16(errMsg, 200),
    });
  }

  private async flushPendingExhaustionsToRedis(): Promise<void> {
    if (
      this.pendingPermanentExhaustions.size === 0 &&
      this.pendingActiveResets.size === 0 &&
      this.pendingCooldownReconciliations.size === 0 &&
      this.pendingFailOpenLeaseKeys.size === 0 &&
      this.pendingLeaseRemovals.size === 0 &&
      this.pendingCanaryGraduations.size === 0
    ) {
      return;
    }
    if (this.inflightExhaustionFlush) {
      return this.inflightExhaustionFlush;
    }

    const runFlush = (async () => {
      const snapshotResets = new Map(this.pendingActiveResets);
      const snapshot = new Map(this.pendingPermanentExhaustions);
      const snapshotCooldowns = new Set(this.pendingCooldownReconciliations);
      const snapshotLeaseKeys = new Set(this.pendingFailOpenLeaseKeys);
      const snapshotRemovals = new Map<string, Set<string>>();
      for (const [remKeyId, remSet] of this.pendingLeaseRemovals.entries()) {
        if (remSet.size > 0) {
          snapshotRemovals.set(remKeyId, new Set(remSet));
        }
      }
      const snapshotGraduations = new Map(this.pendingCanaryGraduations);
      if (
        snapshot.size === 0 &&
        snapshotResets.size === 0 &&
        snapshotCooldowns.size === 0 &&
        snapshotLeaseKeys.size === 0 &&
        snapshotRemovals.size === 0 &&
        snapshotGraduations.size === 0
      ) {
        return;
      }

      const states = await this.memoryFallback.getAllStates();
      const stateMap = new Map(states.map((s) => [s.id, s]));
      const pipeline: any[][] = [];

      if (snapshotLeaseKeys.size > 0 || snapshotRemovals.size > 0) {
        const nowLeaseMs = Date.now();
        const activeLeases = this.memoryFallback.getActiveLeasesSnapshot();
        for (const [remKeyId, remTokens] of snapshotRemovals.entries()) {
          const liveTokens = new Set((activeLeases.get(remKeyId) ?? []).map((e) => e.token));
          const zremTokens = Array.from(remTokens).filter((t) => !liveTokens.has(t));
          if (zremTokens.length > 0) {
            pipeline.push(['ZREM', `openrouter:key:${remKeyId}:leases`, ...zremTokens]);
          }
        }
        for (const leaseKeyId of snapshotLeaseKeys) {
          const entries = activeLeases.get(leaseKeyId);
          if (!entries || entries.length === 0) continue;
          const zaddArgs: Array<string | number> = [];
          for (const entry of entries) {
            if (entry.expireAt > nowLeaseMs) {
              zaddArgs.push(Math.floor(entry.expireAt), entry.token);
            }
          }
          if (zaddArgs.length > 0) {
            pipeline.push(['ZADD', `openrouter:key:${leaseKeyId}:leases`, ...zaddArgs]);
          }
        }
      }

      // 1. Flush pending operator resets for keys that remain non-EXHAUSTED in L1
      const clearedAccounts = new Set<string>();
      for (const [resetKeyId, resetInfo] of snapshotResets.entries()) {
        for (const targetId of [resetKeyId, ...resetInfo.sibling402Ids]) {
          const cur = stateMap.get(targetId);
          if (cur && (cur.status === 'EXHAUSTED' || cur.status === 'DISABLED')) {
            continue;
          }
          const hashKey = `openrouter:key:${targetId}`;
          pipeline.push([
            'HSET',
            hashKey,
            'state',
            'ACTIVE',
            'cooldown_until',
            '0',
            'consecutive_429s',
            '0',
            'consecutive_failures',
            '0',
          ]);
          pipeline.push([
            'HDEL',
            hashKey,
            'canary_token',
            'last_error_code',
            'last_error_message',
          ]);
        }
        if (resetInfo.accountId && !clearedAccounts.has(resetInfo.accountId)) {
          const stillBroken402 = states.some(
            (s) =>
              s.accountId === resetInfo.accountId &&
              s.status === 'EXHAUSTED' &&
              s.lastStatusCode === 402
          );
          if (!stillBroken402) {
            clearedAccounts.add(resetInfo.accountId);
            pipeline.push(['DEL', `openrouter:account:${resetInfo.accountId}:broken`]);
          }
        }
      }

      // 2. Flush authoritative permanent 402/401/403 exhaustions
      for (const [keyId, info] of snapshot.entries()) {
        const st = stateMap.get(keyId);
        if (st && st.status !== 'EXHAUSTED') {
          continue;
        }
        const hashKey = `openrouter:key:${keyId}`;
        pipeline.push([
          'HSET',
          hashKey,
          'state',
          'EXHAUSTED',
          'last_error_code',
          String(info.statusCode),
          'last_error_message',
          info.errMsg,
        ]);
        pipeline.push(['HDEL', hashKey, 'canary_token']);

        if (info.statusCode === 402 && st?.accountId) {
          pipeline.push([
            'SET',
            `openrouter:account:${st.accountId}:broken`,
            '1',
            'EX',
            '86400',
          ]);
          for (const sib of states) {
            if (sib.accountId === st.accountId && sib.id !== keyId) {
              if (
                sib.status === 'DISABLED' ||
                (sib.status === 'EXHAUSTED' &&
                  (sib.lastStatusCode === 401 || sib.lastStatusCode === 403))
              ) {
                continue;
              }
              const sibHash = `openrouter:key:${sib.id}`;
              pipeline.push([
                'HSET',
                sibHash,
                'state',
                'EXHAUSTED',
                'last_error_code',
                '402',
                'last_error_message',
                'Account credit balance exhausted',
              ]);
              pipeline.push(['HDEL', sibHash, 'canary_token']);
            }
          }
        }
      }

      if (pipeline.length > 0) {
        await this.execPipeline(pipeline);
      }

      // 3. Reconcile unexpired L1 429 / 5xx cooldowns via RELEASE_KEY_LUA so EXHAUSTED/DISABLED keys in Redis are never overwritten
      const nowMs = Date.now();
      for (const cdKeyId of snapshotCooldowns) {
        const st = stateMap.get(cdKeyId);
        if (
          st &&
          (st.status === 'RATE_LIMITED' || st.status === 'TRANSIENT_BACKOFF') &&
          Number.isFinite(st.cooldownUntil) &&
          st.cooldownUntil > nowMs
        ) {
          const remainMs = Math.max(1000, Math.floor(st.cooldownUntil - nowMs));
          const syncStatus = st.status === 'RATE_LIMITED' ? 429 : (st.lastStatusCode ?? 503);
          const minConsecCount =
            st.status === 'TRANSIENT_BACKOFF'
              ? Math.max(3, Math.floor(st.consecutiveFailures || 3))
              : Math.max(1, Math.floor(st.consecutive429s || 1));
          await this.evalLua(
            RELEASE_KEY_LUA,
            [`openrouter:key:${cdKeyId}`],
            [
              `reconcile:${cdKeyId}:${nowMs}`,
              syncStatus,
              remainMs,
              sliceWellFormedUtf16(st.lastErrorMessage ?? 'Reconciled L1 cooldown', 200),
              '0',
              String(minConsecCount),
            ]
          );
        } else if (
          st &&
          st.status === 'ACTIVE' &&
          ((st.consecutiveFailures || 0) > 0 || (st.consecutive429s || 0) > 0)
        ) {
          const preHm = await this.execPipeline([
            [
              'HMGET',
              `openrouter:key:${cdKeyId}`,
              'state',
              'consecutive_failures',
              'consecutive_429s',
            ],
          ]);
          const remArr = preHm?.[0]?.result;
          const remState =
            Array.isArray(remArr) && typeof remArr[0] === 'string' ? remArr[0] : '';
          if (
            remState !== 'EXHAUSTED' &&
            remState !== 'DISABLED' &&
            remState !== 'RATE_LIMITED' &&
            remState !== 'TRANSIENT_BACKOFF'
          ) {
            const remFails = Array.isArray(remArr) ? Number(remArr[1] ?? 0) || 0 : 0;
            const rem429s = Array.isArray(remArr) ? Number(remArr[2] ?? 0) || 0 : 0;
            const mergedFails = Math.max(
              0,
              Math.floor(st.consecutiveFailures || 0),
              Math.floor(remFails)
            );
            const merged429s = Math.max(
              0,
              Math.floor(st.consecutive429s || 0),
              Math.floor(rem429s)
            );
            await this.execPipeline([
              [
                'HSET',
                `openrouter:key:${cdKeyId}`,
                'consecutive_failures',
                String(mergedFails),
                'consecutive_429s',
                String(merged429s),
              ],
            ]);
          }
        }
        this.pendingCooldownReconciliations.delete(cdKeyId);
      }

      // 4. Reconcile canary graduations (WARMUP -> ACTIVE) that occurred in L1 while Redis was unavailable
      for (const [gradKeyId, canaryToken] of snapshotGraduations.entries()) {
        const st = stateMap.get(gradKeyId);
        if (
          st &&
          st.status === 'ACTIVE' &&
          !snapshot.has(gradKeyId) &&
          !snapshotCooldowns.has(gradKeyId)
        ) {
          await this.evalLua(
            ACKNOWLEDGE_HANDSHAKE_LUA,
            [`openrouter:key:${gradKeyId}`],
            [canaryToken, '1']
          );
        }
        if (this.pendingCanaryGraduations.get(gradKeyId) === canaryToken) {
          this.pendingCanaryGraduations.delete(gradKeyId);
        }
      }

      // Only delete entries whose exact reference was included in this snapshot,
      // preserving any new resets or permanent revocations/402s queued concurrently mid-flight.
      for (const [resetKeyId, flushedReset] of snapshotResets.entries()) {
        if (this.pendingActiveResets.get(resetKeyId) === flushedReset) {
          this.pendingActiveResets.delete(resetKeyId);
        }
      }
      for (const [keyId, flushedInfo] of snapshot.entries()) {
        if (this.pendingPermanentExhaustions.get(keyId) === flushedInfo) {
          this.pendingPermanentExhaustions.delete(keyId);
        }
      }
      for (const leaseKeyId of snapshotLeaseKeys) {
        this.pendingFailOpenLeaseKeys.delete(leaseKeyId);
      }
      for (const [remKeyId, flushedTokens] of snapshotRemovals.entries()) {
        const liveSet = this.pendingLeaseRemovals.get(remKeyId);
        if (liveSet) {
          for (const tok of flushedTokens) {
            liveSet.delete(tok);
          }
          if (liveSet.size === 0) {
            this.pendingLeaseRemovals.delete(remKeyId);
          }
        }
      }
      this.needsL1Reconcile = false;
    })().finally(() => {
      if (this.inflightExhaustionFlush === runFlush) {
        this.inflightExhaustionFlush = null;
      }
    });

    this.inflightExhaustionFlush = runFlush;
    return runFlush;
  }

  private isStorageBreakerOpen(): boolean {
    return Date.now() < this.storageBreakerOpenUntil;
  }

  private recordSuccess(): void {
    this.redisConsecutiveFailures = 0;
  }

  private recordFailure(err: any): void {
    this.redisConsecutiveFailures++;
    console.warn(`[KeyStore:Upstash] Request failed (${this.redisConsecutiveFailures}/3):`, err?.message || err);
    if (this.redisConsecutiveFailures >= 3) {
      this.storageBreakerOpenUntil = Date.now() + this.breakerDurationMs;
      console.error(
        `[KeyStore:StorageBreaker] TRIPPED OPEN. Failing open to MemoryKeyStore for ${this.breakerDurationMs / 1000}s.`
      );
    }
  }

  private async evalLua(script: string, keys: string[], args: any[]): Promise<any> {
    const safeArgs = args.map((a) => {
      if (a === null || a === undefined) return '';
      if (typeof a === 'number') return Number.isFinite(a) ? a : 0;
      return a;
    });
    const res = await fetch(`${this.restUrl}/eval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([script, keys.length, ...keys, ...safeArgs]),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`Upstash HTTP ${res.status}: ${res.statusText}`);
    }

    const data = (await res.json()) as { result?: any; error?: string };
    if (data.error) {
      throw new Error(`Upstash Lua Error: ${data.error}`);
    }
    return data.result;
  }

  private async execCommand(...cmd: any[]): Promise<any> {
    const res = await fetch(`${this.restUrl}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`Upstash HTTP ${res.status}: ${res.statusText}`);
    }

    const data = (await res.json()) as { result?: any; error?: string };
    if (data.error) {
      throw new Error(`Upstash Command Error: ${data.error}`);
    }
    return data.result;
  }

  private async execPipeline(commands: any[][]): Promise<any[]> {
    const pipelineTimeoutMs = Math.min(1000, Math.max(25, this.timeoutMs * 2));
    const res = await fetch(`${this.restUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(pipelineTimeoutMs),
    });

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`Upstash HTTP ${res.status}: ${res.statusText}`);
    }

    const data = (await res.json()) as any[];
    if (Array.isArray(data)) {
      const cmdErr = data.find((entry) => entry && typeof entry === 'object' && entry.error);
      if (cmdErr) {
        throw new Error(`Upstash Pipeline Command Error: ${cmdErr.error}`);
      }
    }
    return data;
  }
}
