/**
 * Rotating LLM Provider Implementation
 * Target: lib/llm/rotating-provider.ts
 */

import type { LLMProvider, LLMStreamRequest } from "./types";
import { extractChoiceText } from "./openai-compatible";
import type { IKeyStore, KeyConfig } from "./key-manager/types";
import {
  HealthAndCooldownEngine,
  type OpenRouterErrorPayload,
} from "./key-manager/engine";
import {
  executeWithResilientFailover,
  KeyManagerError,
  type HandshakeResult,
} from "./key-manager/executor";
import { redactSecrets } from "../url-guard";

const MAX_SSE_BUFFER_CHARS = 256_000;

export interface RotatingProviderOptions {
  /** Default model ID when request does not specify one */
  defaultModel?: string;
  /** Extra headers for OpenRouter traffic attribution */
  extraHeaders?: Record<string, string>;
  /** Maximum retry attempts across candidate keys (default: 3) */
  maxAttempts?: number;
  /** Per-attempt network timeout in milliseconds (default: 6000ms) */
  perAttemptTimeoutMs?: number;
  /** Per-chunk idle stall timeout during Phase-2 SSE streaming (default: 25000ms < 45s ZSET lease) */
  chunkTimeoutMs?: number;
}

export class RotatingLLMProvider implements LLMProvider {
  public readonly name = "openrouter-rotating";

  private readonly keyStore: IKeyStore;
  private readonly keyConfigMap: Map<string, KeyConfig>;
  private readonly defaultModel: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly maxAttempts: number;
  private readonly perAttemptTimeoutMs: number;
  private readonly chunkTimeoutMs: number;
  private syncPromise: Promise<void> | null = null;
  private readonly handshakeGuard = new WeakSet<object>();

  constructor(
    keyStore: IKeyStore,
    keyConfigMap: Map<string, KeyConfig>,
    options?: RotatingProviderOptions
  ) {
    this.keyStore = keyStore;
    this.keyConfigMap = keyConfigMap;
    this.defaultModel = options?.defaultModel ?? "openai/gpt-4o-mini";
    const rawExtra = options?.extraHeaders ?? {
      "HTTP-Referer": "https://tokki.app",
      "X-Title": "Tokki AI",
    };
    const safeExtra: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawExtra)) {
      const cleanVal = String(v ?? "").replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
      let byteSafe = "";
      for (const ch of cleanVal) {
        byteSafe += (ch.codePointAt(0) ?? 0) > 0xff ? encodeURIComponent(ch) : ch;
      }
      safeExtra[k] = byteSafe;
    }
    this.extraHeaders = safeExtra;
    this.maxAttempts =
      options?.maxAttempts ?? Math.max(3, Math.min(keyConfigMap.size, 5));
    this.perAttemptTimeoutMs = options?.perAttemptTimeoutMs ?? 6000;
    this.chunkTimeoutMs = options?.chunkTimeoutMs ?? 25_000;
  }

  /**
   * Idempotently seeds keys, weights, and account metadata in the store.
   * Cached to run only once per provider instance across warm serverless requests.
   */
  public async ensureSynced(): Promise<void> {
    if (!this.syncPromise) {
      this.syncPromise = this.keyStore
        .syncKeys(Array.from(this.keyConfigMap.values()))
        .catch((err) => {
          this.syncPromise = null;
          throw err;
        });
    }
    await this.syncPromise;
  }

  /**
   * Phase 1: Pre-Stream Handshake
   * Executes multi-attempt key selection and HTTP handshake with upstream OpenRouter.
   * 
   * On HTTP 200 OK headers from upstream:
   *   - Acknowledges handshake (<500ms), graduating WARMUP keys to ACTIVE.
   *   - Returns HandshakeResult containing the live response body and lease credentials.
   * On failure (all keys rate-limited or exhausted):
   *   - Throws typed KeyManagerError before any response is committed to the client.
   */
  public async preStreamHandshake(
    req: LLMStreamRequest,
    clientSignal?: AbortSignal
  ): Promise<HandshakeResult> {
    await this.ensureSynced();

    const primaryModel = req.model || this.defaultModel;
    const fallbackModel =
      primaryModel === "openai/gpt-4o-mini"
        ? "google/gemini-2.0-flash-lite-001"
        : "openai/gpt-4o-mini";
    const models =
      primaryModel === fallbackModel
        ? [primaryModel]
        : [primaryModel, fallbackModel];
    // Serialize payload once before failover loop so multi-MB multimodal prompts are not re-serialized per attempt
    const serializedBody = JSON.stringify({
      model: primaryModel,
      models,
      messages: req.messages,
      max_tokens: req.maxTokens ?? 512,
      temperature: req.temperature ?? 0.7,
      stream: true,
    });

    const handshake = await executeWithResilientFailover(
      this.keyStore,
      this.keyConfigMap,
      async (apiKey: string, attemptSignal?: AbortSignal) => {
        return fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            ...this.extraHeaders,
          },
          body: serializedBody,
          signal: attemptSignal,
        });
      },
      this.maxAttempts,
      clientSignal,
      this.perAttemptTimeoutMs
    );

    if (!handshake.response.ok) {
      const errBody = await handshake.response.text().catch(() => "");
      throw new KeyManagerError(
        `UPSTREAM_CLIENT_ERROR (${handshake.response.status}): ${errBody.slice(0, 200) || handshake.response.statusText}`,
        handshake.response.status,
        undefined,
        "UPSTREAM_CLIENT_ERROR"
      );
    }

    handshake.cleanupAttempt = async () => {
      if (this.handshakeGuard.has(handshake)) return;
      this.handshakeGuard.add(handshake);
      void handshake.response.body?.cancel?.().catch(() => {});
      await this.safeRelease(
        handshake.keyId,
        handshake.leaseToken,
        499,
        0,
        "Client disconnected"
      );
    };

    return handshake;
  }

  /**
   * Phase 2: Stream Consumption
   * Consumes SSE chunks from an established upstream HandshakeResult.
   * Guarantees that the concurrency lease is released in the finally block.
   */
  public async *streamFromHandshake(
    handshake: HandshakeResult,
    clientSignal?: AbortSignal
  ): AsyncIterable<string> {
    this.handshakeGuard.add(handshake);
    const { response, keyId, leaseToken } = handshake;

    if (!response.body) {
      await this.safeRelease(keyId, leaseToken, 500, 2000, "Empty response body");
      throw new Error("STREAM_ERROR: Response body is null.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawDataFrame = false;
    let rawNonSseFallback = "";
    const MAX_RAW_FALLBACK_CHARS = 8_192;
    let streamStatusCode = 200;
    let streamCooldownMs = 0;
    let streamErrorMessage = "";

    const classifyInBandError = (json: OpenRouterErrorPayload & { error?: any }): Error => {
      const errObj = json?.error;
      const rawCode = Number(errObj?.code ?? errObj?.status);
      const rawStrCode =
        typeof errObj?.code === "string" ? errObj.code.trim().toLowerCase() : "";
      const rawStrType =
        typeof errObj?.type === "string" ? errObj.type.trim().toLowerCase() : "";
      let code = Number.isFinite(rawCode) && rawCode > 0 ? rawCode : 0;
      if (!code) {
        if (
          rawStrCode.includes("rate_limit") ||
          rawStrType.includes("rate_limit")
        ) {
          code = 429;
        } else if (
          rawStrCode === "insufficient_quota" ||
          rawStrType === "insufficient_quota" ||
          rawStrCode.includes("billing")
        ) {
          code = 402;
        } else if (
          rawStrCode === "invalid_api_key" ||
          rawStrType === "authentication_error"
        ) {
          code = 401;
        } else {
          code = 502;
        }
      }
      const errMsg =
        typeof errObj === "string" && errObj.trim()
          ? errObj.trim()
          : typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : `Upstream SSE error (${code})`;

      const outage = HealthAndCooldownEngine.isUpstreamProviderOutage(json);
      if (outage.isOutage && (code === 429 || code === 503)) {
        streamStatusCode = 0;
        streamCooldownMs = 0;
        streamErrorMessage = `Provider outage: ${outage.provider || "UpstreamProvider"}`;
      } else if (code === 402) {
        streamStatusCode = 402;
        streamCooldownMs = Infinity;
        streamErrorMessage = errMsg;
      } else if (
        code === 401 ||
        (code === 403 && !HealthAndCooldownEngine.isPromptModerationError(json))
      ) {
        streamStatusCode = code;
        streamCooldownMs = Infinity;
        streamErrorMessage = errMsg;
      } else if (code === 403) {
        streamStatusCode = 0;
        streamCooldownMs = 0;
        streamErrorMessage = errMsg;
      } else if (code === 429) {
        streamStatusCode = 429;
        streamCooldownMs = HealthAndCooldownEngine.calculate429Cooldown({}, 1);
        streamErrorMessage = errMsg;
      } else {
        streamStatusCode = code >= 500 || code === 408 ? code : 502;
        streamCooldownMs = 2000;
        streamErrorMessage = errMsg;
      }
      const sseErr = new Error(`UPSTREAM_SSE_ERROR (${code}): ${errMsg}`) as Error & {
        status?: number;
        statusCode?: number;
        code?: string;
        retryAfterSeconds?: number;
      };
      if (outage.isOutage && (code === 429 || code === 503)) {
        sseErr.status = 503;
        sseErr.statusCode = 503;
        sseErr.code = "UPSTREAM_MODEL_OUTAGE";
      } else if (code === 429) {
        sseErr.status = 429;
        sseErr.statusCode = 429;
        sseErr.code = "ALL_KEYS_RATE_LIMITED";
        sseErr.retryAfterSeconds = 5;
      } else if (
        code === 402 ||
        code === 401 ||
        (code === 403 && streamCooldownMs === Infinity)
      ) {
        sseErr.status = 503;
        sseErr.statusCode = 503;
        sseErr.code = "ALL_ACCOUNTS_EXHAUSTED";
      } else if (code === 403) {
        sseErr.status = 403;
        sseErr.statusCode = 403;
        sseErr.code = "UPSTREAM_CLIENT_ERROR";
      } else {
        const mapped = streamStatusCode || 502;
        sseErr.status = mapped;
        sseErr.statusCode = mapped;
      }
      return sseErr;
    };

    const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (!Number.isFinite(this.chunkTimeoutMs) || this.chunkTimeoutMs <= 0) {
        return reader.read();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOutError: Error | null = null;
      try {
        const res = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              streamStatusCode = 504;
              streamCooldownMs = 2000;
              streamErrorMessage = `SSE stream stalled > ${this.chunkTimeoutMs}ms`;
              timedOutError = Object.assign(
                new Error(
                  `STREAM_TIMEOUT: Upstream SSE stalled for ${this.chunkTimeoutMs}ms`,
                ),
                { name: "TimeoutError", statusCode: 504, code: "DEADLINE_TIMEOUT" },
              );
              reject(timedOutError);
              void reader.cancel("STREAM_TIMEOUT").catch(() => {});
            }, this.chunkTimeoutMs);
          }),
        ]);
        if (timedOutError) throw timedOutError;
        return res;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const isDeadlineTimeout = (): boolean => {
      if (!clientSignal?.aborted) return false;
      const reason = clientSignal.reason;
      return Boolean(
        reason?.name === "TimeoutError" ||
          (typeof reason?.message === "string" &&
            (reason.message.includes("timed out") ||
              reason.message.includes("DEADLINE_TIMEOUT"))),
      );
    };

    const onAbort = () => {
      if (isDeadlineTimeout()) {
        streamStatusCode = 504;
        streamCooldownMs = 2000;
        streamErrorMessage = "Server deadline timed out";
      } else {
        streamStatusCode = 499;
        streamCooldownMs = 0;
        streamErrorMessage = "Client disconnected";
      }
      void reader.cancel().catch(() => {});
    };

    if (clientSignal) {
      if (clientSignal.aborted) {
        onAbort();
      } else {
        clientSignal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      while (true) {
        if (clientSignal?.aborted) {
          if (isDeadlineTimeout()) {
            streamStatusCode = 504;
            streamCooldownMs = 2000;
            streamErrorMessage = "Server deadline timed out";
            throw Object.assign(
              new Error("STREAM_TIMEOUT: Server deadline timed out during SSE stream"),
              { name: "TimeoutError", statusCode: 504, code: "DEADLINE_TIMEOUT" },
            );
          }
          streamStatusCode = 499;
          streamCooldownMs = 0;
          streamErrorMessage = "Client disconnected";
          break;
        }

        const { done, value } = await readChunkWithTimeout();
        if (done) {
          if (clientSignal?.aborted && isDeadlineTimeout()) {
            streamStatusCode = 504;
            streamCooldownMs = 2000;
            streamErrorMessage = "Server deadline timed out";
            throw Object.assign(
              new Error("STREAM_TIMEOUT: Server deadline timed out during SSE stream"),
              { name: "TimeoutError", statusCode: 504, code: "DEADLINE_TIMEOUT" },
            );
          }
          buffer += decoder.decode();
          if (buffer.trim()) {
            const tailLine = buffer.trim();
            if (tailLine.startsWith("data:")) {
              sawDataFrame = true;
              rawNonSseFallback = "";
              const payload = tailLine.slice(5).trim();
              if (payload === "[DONE]") return;
              let parsedErr: Error | null = null;
              let token: string | undefined;
              try {
                const json = JSON.parse(payload);
                if (json?.error) {
                  parsedErr = classifyInBandError(json);
                } else {
                  token = extractChoiceText(json?.choices?.[0]?.delta?.content);
                }
              } catch {
                // Ignore partial or unparseable SSE frame
              }
              if (parsedErr) throw parsedErr;
              if (token) yield token;
            } else if (!sawDataFrame && !tailLine.startsWith(":")) {
              const remain = MAX_RAW_FALLBACK_CHARS - rawNonSseFallback.length;
              if (remain > 0) {
                rawNonSseFallback += tailLine.slice(0, remain);
              }
            }
          }
          if (!sawDataFrame && rawNonSseFallback.trim().startsWith("{")) {
            let rawErr: Error | null = null;
            let rawToken: string | undefined;
            try {
              const rawJson = JSON.parse(rawNonSseFallback.trim());
              if (rawJson?.error) {
                rawErr = classifyInBandError(rawJson);
              } else {
                rawToken = extractChoiceText(
                  rawJson?.choices?.[0]?.delta?.content ??
                    rawJson?.choices?.[0]?.message?.content,
                );
              }
            } catch {
              // Ignore non-JSON bodies
            }
            if (rawErr) throw rawErr;
            if (rawToken) yield rawToken;
          }
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          streamStatusCode = 502;
          streamCooldownMs = 2000;
          streamErrorMessage = "Upstream SSE frame exceeded buffer limit";
          throw new Error("STREAM_ERROR: Upstream SSE frame exceeded buffer limit");
        }
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);

          if (!line || line.startsWith(":")) continue;

          if (line.startsWith("data:")) {
            sawDataFrame = true;
            rawNonSseFallback = "";
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") return;
            let parsedErr: Error | null = null;
            let token: string | undefined;
            try {
              const json = JSON.parse(payload);
              if (json?.error) {
                parsedErr = classifyInBandError(json);
              } else {
                token = extractChoiceText(json?.choices?.[0]?.delta?.content);
              }
            } catch {
              // Ignore partial or unparseable SSE frame
            }
            if (parsedErr) throw parsedErr;
            if (token) yield token;
          } else if (!sawDataFrame) {
            const remain = MAX_RAW_FALLBACK_CHARS - rawNonSseFallback.length;
            if (remain > 0) {
              rawNonSseFallback += (rawNonSseFallback ? "\n" : "") + line.slice(0, remain);
            }
          }
        }
      }
    } catch (streamErr: any) {
      if ((clientSignal?.aborted && !isDeadlineTimeout()) || streamStatusCode === 499) {
        streamStatusCode = 499;
        streamCooldownMs = 0;
        streamErrorMessage = "Client disconnected";
      } else {
        if (isDeadlineTimeout() || streamStatusCode === 504) {
          streamStatusCode = 504;
          streamCooldownMs = 2000;
          if (!streamErrorMessage) {
            streamErrorMessage = "Server deadline timed out";
          }
          if (streamErr && typeof streamErr === "object") {
            streamErr.name = "TimeoutError";
            streamErr.statusCode = 504;
            streamErr.code = "DEADLINE_TIMEOUT";
          }
          if (!streamErr || !String(streamErr?.message ?? "").includes("STREAM_TIMEOUT")) {
            throw Object.assign(
              new Error("STREAM_TIMEOUT: Server deadline timed out during SSE stream"),
              { name: "TimeoutError", statusCode: 504, code: "DEADLINE_TIMEOUT" },
            );
          }
        } else if (streamStatusCode === 200) {
          streamStatusCode = 500;
          streamCooldownMs = 2000;
        }
        if (!streamErrorMessage) {
          streamErrorMessage = streamErr?.message || "Stream read error";
        }
        throw streamErr;
      }
    } finally {
      if (clientSignal) {
        clientSignal.removeEventListener("abort", onAbort);
      }
      try {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      } catch {
        /* noop */
      }
      // Cancel upstream response stream to stop further token generation
      void response.body.cancel().catch(() => {});

      // Phase 2: Guaranteed slot reclamation
      let effectiveCooldownMs =
        streamStatusCode === 200 || streamStatusCode === 499 || streamStatusCode === 0
          ? 0
          : streamCooldownMs || 2000;
      if (streamStatusCode === 429 && streamCooldownMs !== Infinity) {
        const allStates = await this.keyStore.getAllStates().catch(() => []);
        const cur = allStates.find((s) => s.id === keyId);
        const next429Count = (cur?.consecutive429s || 0) + 1;
        effectiveCooldownMs = HealthAndCooldownEngine.calculate429Cooldown(
          {},
          next429Count,
        );
      }
      await this.safeRelease(
        keyId,
        leaseToken,
        streamStatusCode,
        effectiveCooldownMs,
        streamErrorMessage
      );
    }
  }

  /**
   * Drop-in LLMProvider stream interface.
   * Chains preStreamHandshake and streamFromHandshake seamlessly.
   */
  public async *stream(
    req: LLMStreamRequest,
    clientSignal?: AbortSignal
  ): AsyncIterable<string> {
    const handshake = await this.preStreamHandshake(req, clientSignal);
    yield* this.streamFromHandshake(handshake, clientSignal);
  }

  /**
   * Polymorphic helper supporting both positional arguments and KeyReleaseOutcome objects.
   */
  private async safeRelease(
    keyId: string,
    leaseToken: string,
    statusCode: number,
    cooldownMs: number,
    errorMessage?: string
  ): Promise<void> {
    const store = this.keyStore as any;
    try {
      if (typeof store.releaseKey === "function") {
        await store.releaseKey(keyId, leaseToken, {
          statusCode,
          cooldownMs,
          errorMessage: errorMessage || "",
        });
      }
    } catch {
      try {
        await store.releaseKey(keyId, leaseToken, statusCode, cooldownMs, errorMessage);
      } catch (releaseErr: any) {
        console.warn(
          "[RotatingLLMProvider] safeRelease failed:",
          redactSecrets(releaseErr?.message || releaseErr),
        );
      }
    }
  }
}

// Aliases for drop-in flexibility
export { RotatingLLMProvider as RotatingProvider };
export type ILlmProvider = LLMProvider;
export { MemoryKeyStore } from "./key-manager/stores/memory";

