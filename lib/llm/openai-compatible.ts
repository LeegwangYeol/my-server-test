import type { LLMProvider, LLMStreamRequest } from "./types";

/**
 * Wraps any OpenAI-compatible Chat Completions endpoint as an LLMProvider.
 *
 * Covers, with zero per-vendor code:
 *   - OpenRouter     https://openrouter.ai/api/v1
 *   - OpenAI         https://api.openai.com/v1
 *   - Google Gemini  https://generativelanguage.googleapis.com/v1beta/openai
 *   - Groq           https://api.groq.com/openai/v1
 *   - Together       https://api.together.xyz/v1
 *   - DeepSeek       https://api.deepseek.com
 *   - Mistral        https://api.mistral.ai/v1
 *   - Fireworks      https://api.fireworks.ai/inference/v1
 *   - Self-hosted    Ollama (with `OPENAI_API_KEY=ollama`), LM Studio, vLLM, etc.
 *
 * Streams SSE chunks of the shape:
 *     data: {"choices":[{"delta":{"content":"…"}}]}
 *     ...
 *     data: [DONE]
 *
 * ── 429 / 5xx 자동 재시도 ─────────────────────────────────────────────
 * 무료 티어(예: Gemini 분당 15요청)에서는 순간 몰림으로 429 가 흔하다. 첫 응답이
 * 429/500/502/503/504 이면 스트리밍을 **시작하기 전에** 백오프 후 다시 요청한다.
 *   - 재시도는 오직 "첫 응답 헤더" 단계에서만 한다. 스트림이 시작된 뒤에는 절대
 *     재시도하지 않는다 — 이미 내보낸 토큰이 중복될 수 있기 때문.
 *   - 대기: 0.5s → 1s → 2s (±20% 지터). 서버가 Retry-After 를 주면 그 값을 따른다 (소수점 초 지원 및 ±20% 지터).
 *   - 한 번의 대기가 LLM_RETRY_MAX_WAIT_MS(기본 5s) 를 넘으면 기다리지 않고 바로
 *     실패시킨다 — Vercel Hobby 함수 제한(10s) 안에 답을 내야 하기 때문.
 *   - AbortSignal 이 오면 대기 중이라도 즉시 중단한다.
 *   - env: LLM_RETRY_MAX (기본 3, 0이면 끔), LLM_RETRY_MAX_WAIT_MS (기본 5000)
 * 이 재시도는 "몰림을 몇 초 펴주는" 완충이지 한도를 늘리는 게 아니다.
 */
export interface SingleKeyHandshakeResult {
  response: Response;
  cleanupAttempt: () => void;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly chunkTimeoutMs?: number;

  constructor(opts: {
    name: string;
    baseUrl: string;
    apiKey: string;
    defaultModel: string;
    extraHeaders?: Record<string, string>;
    chunkTimeoutMs?: number;
  }) {
    this.name = opts.name;
    const trimmedBase = String(opts.baseUrl ?? "").trim().replace(/\/+$/, "");
    let parsedBase: URL;
    try {
      parsedBase = new URL(trimmedBase);
    } catch {
      throw new Error(`[${opts.name}] invalid baseUrl: "${trimmedBase.slice(0, 100)}"`);
    }
    if (
      (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") ||
      !parsedBase.hostname ||
      parsedBase.username ||
      parsedBase.password ||
      parsedBase.search ||
      parsedBase.hash
    ) {
      throw new Error(
        `[${opts.name}] baseUrl must use http:// or https:// without embedded credentials, query, or hash`,
      );
    }
    this.baseUrl = trimmedBase;
    const normalizedKey = String(opts.apiKey ?? "")
      .trim()
      .replace(/^bearer\s+/i, "")
      .trim();
    if (
      !normalizedKey ||
      /[\s\x00-\x1f\x7f]/.test(normalizedKey) ||
      Array.from(normalizedKey).some((ch) => (ch.codePointAt(0) ?? 0) > 0xff)
    ) {
      throw new Error(
        `[${opts.name}] invalid API key format (must be non-empty ASCII ByteString without whitespace or control characters)`,
      );
    }
    this.apiKey = normalizedKey;
    this.defaultModel = opts.defaultModel;
    const sanitizedExtra: Record<string, string> = {};
    if (opts.extraHeaders) {
      for (const [k, v] of Object.entries(opts.extraHeaders)) {
        const cleanVal = String(v ?? "").replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
        let byteSafe = "";
        for (const ch of cleanVal) {
          byteSafe += (ch.codePointAt(0) ?? 0) > 0xff ? encodeURIComponent(ch) : ch;
        }
        sanitizedExtra[k] = byteSafe;
      }
    }
    this.extraHeaders = sanitizedExtra;
    this.chunkTimeoutMs = opts.chunkTimeoutMs;
  }

  /**
   * Phase 1: Pre-Stream Handshake
   * Establishes upstream connection (with bounded 429/5xx retries) BEFORE `/v2/ask`
   * commits HTTP 200 SSE headers, allowing clean HTTP 429 + Retry-After / 503 / 502 / 413 / 499 responses.
   */
  public async preStreamHandshake(
    req: LLMStreamRequest,
    signal?: AbortSignal,
  ): Promise<SingleKeyHandshakeResult> {
    const { resp, cleanupAttempt } = await this.fetchWithRetry(req, signal);
    return { response: resp, cleanupAttempt };
  }

  /**
   * Phase 2: Stream Consumption
   * Reads SSE frames from an established upstream response with per-chunk stall watchdog.
   */
  public async *streamFromHandshake(
    handshake: SingleKeyHandshakeResult,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    const { response: resp, cleanupAttempt } = handshake;

    if (!resp.body) {
      cleanupAttempt();
      throw new Error(`[${this.name}] empty response body`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawDataFrame = false;
    let rawNonSseFallback = "";
    const MAX_RAW_FALLBACK_CHARS = 8_192;
    const MAX_SSE_BUFFER_CHARS = 256_000;
    const effectiveChunkTimeoutMs =
      this.chunkTimeoutMs ?? envInt("LLM_CHUNK_TIMEOUT_MS", 25_000, 50, 55_000);

    const onClientAbort = () => {
      void reader.cancel().catch(() => {});
    };
    if (signal) {
      if (signal.aborted) {
        onClientAbort();
      } else {
        signal.addEventListener("abort", onClientAbort, { once: true });
      }
    }

    const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (!Number.isFinite(effectiveChunkTimeoutMs) || effectiveChunkTimeoutMs <= 0) {
        return reader.read();
      }
      let chunkTimer: ReturnType<typeof setTimeout> | undefined;
      let timedOutErr: Error | null = null;
      try {
        const res = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            chunkTimer = setTimeout(() => {
              timedOutErr = Object.assign(
                new Error(
                  `[${this.name}] STREAM_TIMEOUT: SSE stalled for ${effectiveChunkTimeoutMs}ms`,
                ),
                { name: "TimeoutError", statusCode: 504, code: "DEADLINE_TIMEOUT" },
              );
              reject(timedOutErr);
              void reader.cancel("STREAM_TIMEOUT").catch(() => {});
            }, effectiveChunkTimeoutMs);
          }),
        ]);
        if (timedOutErr) throw timedOutErr;
        return res;
      } finally {
        if (chunkTimer !== undefined) clearTimeout(chunkTimer);
      }
    };

    const buildInBandError = (errVal: any): Error => {
      const errMsg =
        typeof errVal === "string"
          ? errVal
          : errVal?.message || JSON.stringify(errVal);
      const rawStatus = Number(errVal?.code ?? errVal?.status);
      const rawType = String(errVal?.type ?? errVal?.code ?? "").toLowerCase();
      let status = Number.isFinite(rawStatus) && rawStatus >= 400 ? rawStatus : 0;
      if (!status) {
        if (rawType.includes("rate_limit")) status = 429;
        else if (rawType.includes("insufficient_quota") || rawType.includes("billing")) status = 402;
        else if (rawType.includes("authentication") || rawType.includes("invalid_api_key")) status = 401;
      }
      const err = new Error(`[${this.name}] SSE error: ${errMsg}`) as Error & {
        status?: number;
        statusCode?: number;
        code?: string;
        retryAfterSeconds?: number;
      };
      if (status === 429) {
        err.status = 429;
        err.statusCode = 429;
        err.code = "ALL_KEYS_RATE_LIMITED";
        err.retryAfterSeconds = 5;
      } else if (
        status === 402 ||
        status === 401 ||
        (status === 403 && !/moderation|flagged/i.test(errMsg))
      ) {
        err.status = 503;
        err.statusCode = 503;
        err.code = "ALL_ACCOUNTS_EXHAUSTED";
      } else if (status >= 500 || status === 408) {
        err.status = status;
        err.statusCode = status;
        err.code = "UPSTREAM_MODEL_OUTAGE";
      } else if (status >= 400) {
        err.status = status;
        err.statusCode = status;
        err.code = "UPSTREAM_CLIENT_ERROR";
      }
      return err;
    };

    try {
      while (true) {
        if (signal?.aborted) {
          if (isDeadlineTimeoutSignal(signal)) {
            throw signalAbortError(signal, "SSE stream");
          }
          break;
        }
        const { value, done } = await readChunkWithTimeout();
        if (done) {
          if (signal?.aborted && isDeadlineTimeoutSignal(signal)) {
            throw signalAbortError(signal, "SSE stream");
          }
          buffer += decoder.decode();
          if (buffer.trim()) {
            const tailLine = buffer.trim();
            if (tailLine.startsWith("data:")) {
              sawDataFrame = true;
              rawNonSseFallback = "";
              const payload = tailLine.slice(5).trim();
              if (payload === "[DONE]") return;
              let inBandErr: Error | null = null;
              let delta: string | undefined;
              try {
                const json = JSON.parse(payload);
                if (json?.error) {
                  inBandErr = buildInBandError(json.error);
                } else {
                  delta = extractChoiceText(json?.choices?.[0]?.delta?.content);
                }
              } catch {
                /* Skip malformed/keep-alive frames silently. */
              }
              if (inBandErr) throw inBandErr;
              if (delta) yield delta;
            } else if (!sawDataFrame && !tailLine.startsWith(":")) {
              const remain = MAX_RAW_FALLBACK_CHARS - rawNonSseFallback.length;
              if (remain > 0) {
                rawNonSseFallback += tailLine.slice(0, remain);
              }
            }
          }
          if (!sawDataFrame && rawNonSseFallback.trim().startsWith("{")) {
            let rawErr: Error | null = null;
            let rawContent: string | undefined;
            try {
              const rawJson = JSON.parse(rawNonSseFallback.trim());
              if (rawJson?.error) {
                rawErr = buildInBandError(rawJson.error);
              } else {
                rawContent = extractChoiceText(
                  rawJson?.choices?.[0]?.delta?.content ??
                    rawJson?.choices?.[0]?.message?.content,
                );
              }
            } catch {
              /* Ignore non-JSON bodies */
            }
            if (rawErr) throw rawErr;
            if (rawContent) yield rawContent;
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new Error(`[${this.name}] SSE frame exceeded buffer limit`);
        }

        // Process complete SSE events (separated by \n\n or \n).
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) {
            if (!sawDataFrame && line && !line.startsWith(":")) {
              const remain = MAX_RAW_FALLBACK_CHARS - rawNonSseFallback.length;
              if (remain > 0) {
                rawNonSseFallback += (rawNonSseFallback ? "\n" : "") + line.slice(0, remain);
              }
            }
            continue;
          }
          sawDataFrame = true;
          rawNonSseFallback = "";
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") return;
          let inBandErr: Error | null = null;
          let delta: string | undefined;
          try {
            const json = JSON.parse(payload);
            if (json?.error) {
              inBandErr = buildInBandError(json.error);
            } else {
              delta = extractChoiceText(json?.choices?.[0]?.delta?.content);
            }
          } catch {
            /* Skip malformed/keep-alive frames silently. */
          }
          if (inBandErr) throw inBandErr;
          if (delta) yield delta;
        }
      }
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onClientAbort);
      }
      cleanupAttempt();
      try {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      } catch {
        /* noop */
      }
    }
  }

  async *stream(
    req: LLMStreamRequest,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    const handshake = await this.preStreamHandshake(req, signal);
    yield* this.streamFromHandshake(handshake, signal);
  }

  /**
   * POST the chat request; on 429/5xx (or a network error) back off and retry
   * a bounded number of times. Resolves only with an `ok` response.
   * 실패 시 던지는 에러 문구는 기존 형식 `[name] status statusText: body` 를 유지한다
   * (/v2/ask 의 에러 처리 경로가 그 형식에 의존).
   */
  private async fetchWithRetry(
    req: LLMStreamRequest,
    signal?: AbortSignal,
  ): Promise<{ resp: Response; cleanupAttempt: () => void }> {
    const maxRetries = envInt("LLM_RETRY_MAX", 3, 0, 5);
    const maxWaitMs = envInt("LLM_RETRY_MAX_WAIT_MS", 5000, 0, 8000);
    const handshakeTimeoutMs = envInt("LLM_HANDSHAKE_TIMEOUT_MS", 15000, 50, 55000);
    const body = JSON.stringify({
      model: req.model ?? this.defaultModel,
      messages: req.messages,
      stream: true,
      temperature: req.temperature ?? 0.7,
      max_tokens: req.maxTokens ?? envInt("LLM_MAX_TOKENS", 512, 1, 4096),
    });

    for (let attempt = 0; ; attempt++) {
      const attemptCtrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        attemptCtrl.abort(new Error("LLM_HANDSHAKE_TIMEOUT"));
      }, handshakeTimeoutMs);
      const onClientAbort = () => attemptCtrl.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          throw signalAbortError(signal, "handshake");
        }
        signal.addEventListener("abort", onClientAbort, { once: true });
      }
      const cleanupAttempt = () => {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onClientAbort);
        }
      };

      let resp: Response;
      try {
        resp = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          signal: attemptCtrl.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            ...this.extraHeaders,
          },
          body,
        });
        // Clear handshake timeout once headers arrive so long SSE streams can run freely
        clearTimeout(timer);
      } catch (err) {
        cleanupAttempt();
        // 취소 또는 서버 데드라인 만료는 재시도 대상이 아니다. 네트워크 오류 또는 핸드셰이크 타임아웃만 한정 재시도.
        if (signal?.aborted) {
          throw signalAbortError(signal, "handshake");
        }
        if (!timedOut && isAbortError(err)) {
          throw err;
        }
        if (attempt >= maxRetries) {
          const outErr =
            err instanceof Error
              ? err
              : new Error(`[${this.name}] ${String(err)}`);
          Object.assign(outErr, {
            statusCode: 503,
            code: "UPSTREAM_MODEL_OUTAGE",
          });
          throw outErr;
        }
        const wait = backoffMs(attempt);
        console.warn(
          `[${this.name}] ${timedOut ? "handshake timeout" : "network error"} → retry ${attempt + 1}/${maxRetries} in ${wait}ms`,
        );
        await sleep(wait, signal);
        continue;
      }

      if (resp.ok) {
        if (signal?.aborted) {
          cleanupAttempt();
          void resp.body?.cancel().catch(() => {});
          throw signalAbortError(signal, "handshake");
        }
        return { resp, cleanupAttempt };
      }
      cleanupAttempt();

      const retryable = RETRYABLE_STATUS.has(resp.status);
      if (retryable && attempt < maxRetries) {
        const wait =
          parseRetryAfterMs(
            resp.headers.get("retry-after"),
            resp.headers.get("date"),
          ) ?? backoffMs(attempt);
        if (wait <= maxWaitMs) {
          // 본문은 안 읽고 커넥션만 정리한 뒤 다시 시도.
          void resp.body?.cancel().catch(() => {});
          console.warn(
            `[${this.name}] ${resp.status} → retry ${attempt + 1}/${maxRetries} in ${wait}ms`,
          );
          await sleep(wait, signal);
          continue;
        }
        // Retry-After 가 서버리스 예산보다 길면 기다리지 않고 바로 실패시킨다.
      }

      const text = await safeText(resp, 8_192, 3_000, signal);
      const httpErr: Error & {
        status?: number;
        statusCode?: number;
        retryAfterSeconds?: number;
        code?: string;
      } = new Error(
        `[${this.name}] ${resp.status} ${resp.statusText}: ${text.slice(0, 300)}`,
      );
      httpErr.status = resp.status;
      httpErr.statusCode = resp.status;
      if (resp.status === 429) {
        httpErr.code = "ALL_KEYS_RATE_LIMITED";
        httpErr.retryAfterSeconds =
          parseExactRetryAfterSec(
            resp.headers.get("retry-after"),
            resp.headers.get("date"),
          ) ?? 5;
      } else if (
        resp.status === 402 ||
        resp.status === 401 ||
        (resp.status === 403 && !/moderation|flagged/i.test(text))
      ) {
        httpErr.code = "ALL_ACCOUNTS_EXHAUSTED";
      } else if (resp.status >= 500 || resp.status === 408) {
        httpErr.code = "UPSTREAM_MODEL_OUTAGE";
      } else {
        httpErr.code = "UPSTREAM_CLIENT_ERROR";
      }
      throw httpErr;
    }
  }
}

export function extractChoiceText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content.length > 0 ? content : undefined;
  }
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (typeof part === "string") {
        out += part;
      } else if (part && typeof part === "object" && typeof (part as any).text === "string") {
        out += (part as any).text;
      }
    }
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function isRfcOrIsoDateHeader(v: string): boolean {
  return (
    Number.isNaN(Number(v)) &&
    !/^[\d.+-]+$/.test(v) &&
    (/[a-zA-Z]{3}/.test(v) || /^\d{4}-\d{2}-\d{2}[T\s]/i.test(v))
  );
}

function parseExactRetryAfterSec(
  header: string | null,
  dateHeader?: string | null,
): number | undefined {
  if (!header) return undefined;
  const v = header.trim();
  if (!v) return undefined;
  if (/^(?:\d+(?:\.\d*)?|\.\d+)s?$/i.test(v)) {
    const sec = parseFloat(v);
    if (!Number.isNaN(sec) && Number.isFinite(sec) && sec > 0) {
      return Math.max(1, Math.min(3600, Math.ceil(sec)));
    }
    return undefined;
  }
  if (!isRfcOrIsoDateHeader(v)) return undefined;
  const at = Date.parse(v);
  if (!Number.isNaN(at)) {
    let skew = 0;
    if (dateHeader) {
      const serverTime = Date.parse(dateHeader);
      if (!Number.isNaN(serverTime)) skew = serverTime - Date.now();
    }
    const diff = at - (Date.now() + skew);
    if (diff > 0) return Math.max(1, Math.min(3600, Math.ceil(diff / 1000)));
  }
  return undefined;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_HEADER_MS = 3_600_000;

/** 0.5s → 1s → 2s … (2s 에서 정지), ±20% 지터. */
export function backoffMs(attempt: number): number {
  const base = Math.min(500 * 2 ** attempt, 2000);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/**
 * `Retry-After: 3` (초), 소수점 초 (예: `1.5`), 또는 HTTP-date 를 ms 로 파싱.
 * RFC 9110 준수 및 동시 요청 몰림(thundering herd) 방지를 위해 ±20% 지터를 가산한다.
 * 해석 불가면 undefined 반환.
 */
export function parseRetryAfterMs(
  header: string | null,
  dateHeader?: string | null,
): number | undefined {
  if (!header) return undefined;
  const v = header.trim();
  if (!v) return undefined;

  // 1. Delta-seconds: 정수("3") 또는 소수점("1.5", "0.8"), 선택적 's' 접미사
  if (/^(?:\d+(?:\.\d*)?|\.\d+)s?$/i.test(v)) {
    const sec = parseFloat(v);
    if (!Number.isNaN(sec) && Number.isFinite(sec) && sec >= 0) {
      const baseMs = Math.min(MAX_RETRY_AFTER_HEADER_MS, sec * 1000);
      if (baseMs === 0) return 0;
      // ±20% 랜덤 지터 (0.8 ~ 1.2 배)
      const jitter = 0.8 + Math.random() * 0.4;
      return Math.min(MAX_RETRY_AFTER_HEADER_MS, Math.max(0, Math.round(baseMs * jitter)));
    }
    return undefined;
  }

  // 음수 또는 순수 숫자/점 표기(예: "-1", "12.31.2099")는 HTTP-date 로 취급하지 않음
  if (!isRfcOrIsoDateHeader(v)) {
    return undefined;
  }

  // 2. RFC 9110 HTTP-date (예: "Wed, 21 Oct 2026 07:28:00 GMT")
  const at = Date.parse(v);
  if (!Number.isNaN(at)) {
    let skew = 0;
    if (dateHeader) {
      const serverTime = Date.parse(dateHeader);
      if (!Number.isNaN(serverTime)) {
        skew = serverTime - Date.now();
      }
    }
    const diff = Math.min(MAX_RETRY_AFTER_HEADER_MS, at - (Date.now() + skew));
    if (diff <= 0) return 0;
    // ±20% 랜덤 지터 (0.8 ~ 1.2 배)
    const jitter = 0.8 + Math.random() * 0.4;
    return Math.min(MAX_RETRY_AFTER_HEADER_MS, Math.max(0, Math.round(diff * jitter)));
  }

  return undefined;
}

function envInt(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: string }).name === "AbortError"
  );
}

function isDeadlineTimeoutSignal(signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason;
  return Boolean(
    reason?.name === "TimeoutError" ||
      (typeof reason?.message === "string" &&
        (reason.message.includes("timed out") ||
          reason.message.includes("DEADLINE_TIMEOUT"))),
  );
}

function signalAbortError(signal?: AbortSignal, phase = "handshake"): Error {
  if (isDeadlineTimeoutSignal(signal)) {
    return Object.assign(
      new Error(`STREAM_TIMEOUT: Server deadline timed out during ${phase}`),
      { name: "TimeoutError", statusCode: 504, code: "DEADLINE_TIMEOUT" },
    );
  }
  return abortError();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signalAbortError(signal, "retry backoff"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signalAbortError(signal, "retry backoff"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  try {
    return new DOMException("The operation was aborted.", "AbortError");
  } catch {
    return Object.assign(new Error("The operation was aborted."), {
      name: "AbortError",
    });
  }
}

async function safeText(
  resp: Response,
  maxBytes = 8_192,
  timeoutMs = 3_000,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    void resp.body?.cancel().catch(() => {});
    throw signalAbortError(signal, "error response");
  }
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const readDeadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void reader.cancel().catch(() => {});
        reject(new Error("ERROR_BODY_TIMEOUT"));
      }, timeoutMs);
      if (signal) {
        onAbort = () => {
          void reader.cancel().catch(() => {});
          reject(signalAbortError(signal, "error response"));
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });

    while (true) {
      const { done, value } = await Promise.race([reader.read(), readDeadline]);
      if (done) {
        if (signal?.aborted) {
          throw signalAbortError(signal, "error response");
        }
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
    return text;
  } catch (err) {
    if (signal?.aborted) {
      throw signalAbortError(signal, "error response");
    }
    if (isAbortError(err) || (err as { code?: string })?.code === "DEADLINE_TIMEOUT") {
      throw err;
    }
    return text || "<unreadable body>";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } catch {
      /* noop */
    }
    void resp.body.cancel().catch(() => {});
  }
}
