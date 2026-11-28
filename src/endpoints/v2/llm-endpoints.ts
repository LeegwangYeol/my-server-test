import { t } from "elysia";
import net from "net";
import type { ChatContentPart, ChatMessage } from "../../../lib/llm";
import { createRotatingOrConfiguredProvider } from "../../../lib/llm/factory";
import { sliceWellFormedUtf16, toWellFormedUtf16 } from "../../../lib/url-guard";
import { redactUpstreamLlmError, timingSafeMatch } from "./widget-endpoints";

const toWellFormedString = toWellFormedUtf16;

const MAX_SYSTEM_CHARS = 20_000;
const MAX_PROMPT_CHARS = 30_000;
const MAX_GENERATED_TEXT_CHARS = 200_000;
const MAX_IMAGES = 5;
const MAX_REMOTE_IMAGE_BYTES = 6 * 1024 * 1024; // 6MB per remote image
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024; // 12MB aggregate cap across all images
const MAX_DATA_URI_CHARS = 950_000; // Fits safely inside 1MB JSON body guard

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "lvh.me",
  "localtest.me",
  "vcap.me",
  "traefik.me",
  "localho.st",
  "lacolhost.com",
  "nip.io",
  "sslip.io",
  "xip.io",
  "rbndr.us",
  "1u.ms",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".corp",
  ".lan",
  ".home",
  ".home.arpa",
  ".intranet",
  ".private",
  ".svc",
  ".cluster.local",
  ".compute.internal",
  ".ec2.internal",
  ".internal.cloudapp.net",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".lvh.me",
  ".localtest.me",
  ".vcap.me",
  ".traefik.me",
  ".localho.st",
  ".lacolhost.com",
  ".rbndr.us",
  ".1u.ms",
  ".onion",
  ".alt",
  ".invalid",
  ".in-addr.arpa",
  ".ip6.arpa",
];

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isBlockedRemoteImageHost(rawHost: string): boolean {
  const strippedBrackets = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%(?:25)?[^/]+$/, "");
  // Strip trailing DNS root dots so `localhost.` or `metadata.google.internal.` cannot bypass SSRF guards
  const host = strippedBrackets.replace(/\.+$/, "");
  if (!host || host.includes("..")) return true;
  if (!host.includes(".") && !host.includes(":")) return true;
  if (BLOCKED_EXACT_HOSTS.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((sfx) => host.endsWith(sfx))) {
    return true;
  }
  // Block shorthand/hex/octal numeric hostnames (single or dotted)
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i.test(host)) {
    return net.isIPv4(host) ? isPrivateOrReservedIpv4(host) : true;
  }
  if (/^[0-9.]+$/.test(host)) {
    return net.isIPv4(host) ? isPrivateOrReservedIpv4(host) : true;
  }
  if (host.includes(":") || net.isIPv6(host)) {
    // Reject all IPv6 literals for remote image fetches
    return true;
  }
  return false;
}

function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

interface ImageResolveResult {
  ok: boolean;
  dataUri?: string;
  byteLength?: number;
  fatal?: boolean;
  error?: string;
}

function createCombinedDeadlineSignal(
  timeoutMs: number,
  clientSignal?: AbortSignal,
): { signal: AbortSignal; isTimedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      Object.assign(new Error(`Operation timed out after ${timeoutMs}ms`), {
        name: "TimeoutError",
      }),
    );
  }, timeoutMs);

  const onClientAbort = () => {
    controller.abort(
      clientSignal?.reason ??
        Object.assign(new Error("Client aborted request"), { name: "AbortError" }),
    );
  };

  if (clientSignal) {
    if (clientSignal.aborted) {
      clearTimeout(timer);
      onClientAbort();
    } else {
      clientSignal.addEventListener("abort", onClientAbort, { once: true });
    }
  }

  const cleanup = () => {
    clearTimeout(timer);
    if (clientSignal) {
      clientSignal.removeEventListener("abort", onClientAbort);
    }
  };

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup,
  };
}

function validateRemoteImageUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s<>"'`\\\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;
  if (isBlockedRemoteImageHost(parsed.hostname)) return null;
  return parsed;
}

interface PrevalidatedImage {
  ok: boolean;
  inlineDataUri?: string;
  inlineBytes?: number;
  remoteUrl?: string;
  error?: string;
}

interface SharedImageBudget {
  totalBytes: number;
  exceeded: boolean;
  abortAll: () => void;
  signal: AbortSignal;
}

function prevalidateImageEntry(item: unknown): PrevalidatedImage {
  if (typeof item !== "string") {
    return { ok: false, error: "imageUrls items must be strings" };
  }
  const trimmed = item.trim();
  if (!trimmed) {
    return { ok: false, error: "empty imageUrl entry" };
  }
  if (/^data:/i.test(trimmed)) {
    if (trimmed.length > MAX_DATA_URI_CHARS) {
      return { ok: false, error: "data URI image exceeds maximum allowed size" };
    }
    const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
    if (!m) {
      return { ok: false, error: "invalid data URI format (must be base64 jpeg/png/webp/gif)" };
    }
    const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
    if (buf.byteLength > MAX_REMOTE_IMAGE_BYTES) {
      return { ok: false, error: "data URI image exceeds 6MB limit" };
    }
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      return { ok: false, error: "data URI payload is not a valid image binary" };
    }
    return {
      ok: true,
      inlineDataUri: `data:${sniffed};base64,${buf.toString("base64")}`,
      inlineBytes: buf.byteLength,
    };
  }
  const validUrl = validateRemoteImageUrl(trimmed);
  if (!validUrl) {
    return {
      ok: false,
      error: "disallowed imageUrl (must be public HTTPS port 443 URL without private/IP literals)",
    };
  }
  return { ok: true, remoteUrl: validUrl.toString() };
}

async function fetchRemoteImageDataUri(
  remoteUrl: string,
  clientSignal?: AbortSignal,
  sharedBudget?: SharedImageBudget,
): Promise<ImageResolveResult> {
  if (clientSignal?.aborted) {
    return { ok: false, fatal: false, error: "client aborted request" };
  }
  if (sharedBudget?.exceeded) {
    return { ok: false, fatal: true, error: "combined image payload exceeds 12MB limit" };
  }

  const deadline = createCombinedDeadlineSignal(8_000, clientSignal);
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let accountedBytes = 0;
  const rollbackAccountedBytes = () => {
    if (sharedBudget && accountedBytes > 0 && !sharedBudget.exceeded) {
      sharedBudget.totalBytes = Math.max(0, sharedBudget.totalBytes - accountedBytes);
      accountedBytes = 0;
    }
  };
  const onAbortCancelReader = () => {
    void activeReader?.cancel().catch(() => {});
  };
  deadline.signal.addEventListener("abort", onAbortCancelReader, { once: true });
  if (sharedBudget) {
    sharedBudget.signal.addEventListener("abort", onAbortCancelReader, { once: true });
  }
  try {
    const anySignalFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    const fetchSig =
      sharedBudget && typeof anySignalFn === "function"
        ? anySignalFn([deadline.signal, sharedBudget.signal])
        : deadline.signal;
    const resp = await fetch(remoteUrl, {
      method: "GET",
      redirect: "error",
      signal: fetchSig,
    });
    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
      return { ok: false, fatal: false, error: `upstream image HTTP ${resp.status}` };
    }
    const cl = Number(resp.headers.get("content-length") ?? "0");
    if (Number.isFinite(cl) && cl > MAX_REMOTE_IMAGE_BYTES) {
      void resp.body?.cancel().catch(() => {});
      return { ok: false, fatal: false, error: "remote image exceeds 6MB limit" };
    }
    if (!resp.body) {
      return { ok: false, fatal: false, error: "empty image body" };
    }
    const reader = resp.body.getReader();
    activeReader = reader;
    if (deadline.signal.aborted || sharedBudget?.signal.aborted) {
      onAbortCancelReader();
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    let headerChecked = false;
    try {
      while (true) {
        if (sharedBudget?.exceeded) {
          await reader.cancel().catch(() => {});
          return { ok: false, fatal: true, error: "combined image payload exceeds 12MB limit" };
        }
        if (deadline.signal.aborted) {
          rollbackAccountedBytes();
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            fatal: false,
            error: deadline.isTimedOut()
              ? "remote image timed out after 8000ms"
              : "client aborted request",
          };
        }
        const { done, value } = await reader.read();
        if (done) {
          if (sharedBudget?.exceeded) {
            return { ok: false, fatal: true, error: "combined image payload exceeds 12MB limit" };
          }
          if (deadline.signal.aborted) {
            rollbackAccountedBytes();
            return {
              ok: false,
              fatal: false,
              error: deadline.isTimedOut()
                ? "remote image timed out after 8000ms"
                : "client aborted request",
            };
          }
          break;
        }
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > MAX_REMOTE_IMAGE_BYTES) {
            rollbackAccountedBytes();
            await reader.cancel().catch(() => {});
            return { ok: false, fatal: false, error: "remote image stream exceeded 6MB limit" };
          }
          if (sharedBudget) {
            sharedBudget.totalBytes += value.byteLength;
            accountedBytes += value.byteLength;
            if (sharedBudget.totalBytes > MAX_TOTAL_IMAGE_BYTES) {
              sharedBudget.exceeded = true;
              sharedBudget.abortAll();
              await reader.cancel().catch(() => {});
              return {
                ok: false,
                fatal: true,
                error: "combined image payload exceeds 12MB limit",
              };
            }
          }
          chunks.push(value);
          // Early magic-byte check as soon as >= 12 bytes arrive so HTML/JSON/video streams abort before buffering 6MB
          if (!headerChecked && total >= 12) {
            headerChecked = true;
            const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            if (!sniffImageMime(head)) {
              rollbackAccountedBytes();
              await reader.cancel().catch(() => {});
              return {
                ok: false,
                fatal: false,
                error: "remote file is not a supported image (jpeg/png/webp/gif)",
              };
            }
          }
        }
      }
    } finally {
      activeReader = null;
      try {
        reader.releaseLock();
      } catch {
        /* noop */
      }
    }
    const merged = Buffer.concat(chunks);
    const mime = sniffImageMime(merged);
    if (!mime) {
      rollbackAccountedBytes();
      return { ok: false, fatal: false, error: "remote file is not a supported image (jpeg/png/webp/gif)" };
    }
    return {
      ok: true,
      dataUri: `data:${mime};base64,${merged.toString("base64")}`,
      byteLength: merged.byteLength,
    };
  } catch (err) {
    if (sharedBudget?.exceeded) {
      return { ok: false, fatal: true, error: "combined image payload exceeds 12MB limit" };
    }
    rollbackAccountedBytes();
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, fatal: false, error: msg };
  } finally {
    deadline.signal.removeEventListener("abort", onAbortCancelReader);
    if (sharedBudget) {
      sharedBudget.signal.removeEventListener("abort", onAbortCancelReader);
    }
    deadline.cleanup();
  }
}

function extractAdminCandidate(headers: Record<string, string | undefined>): string {
  const xToken = (headers["x-admin-token"] || "").trim();
  if (xToken) return xToken;
  const auth = (headers["authorization"] || "").trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : "";
}

/**
 * v2 stateless multimodal LLM generation endpoint for internal/first-party services.
 *
 *   POST /v2/admin/llm/generate
 *
 * Centralizes Gemini / multi-key LLM calls on `my-server-test.vercel.app` without
 * polluting widget chat threads or scattering API keys across downstream apps.
 */
export const v2LlmEndpoints = async (app: any) => {
  app.group("/v2", (app: any) => {
    app.post(
      "/admin/llm/generate",
      async ({
        headers,
        body,
        set,
        request,
      }: {
        headers: Record<string, string | undefined>;
        set: { status?: number | string; headers?: Record<string, string> };
        request?: Request;
        body: {
          system?: string;
          prompt: string;
          imageUrls?: string[];
          maxTokens?: number;
          temperature?: number;
          model?: string;
        };
      }) => {
        const genToken = process.env.LLM_GENERATE_TOKEN?.trim();
        const adminToken = process.env.ADMIN_TOKEN?.trim();
        if (!genToken && !adminToken) {
          set.status = 500;
          return {
            success: false,
            error: "neither LLM_GENERATE_TOKEN nor ADMIN_TOKEN is set on server",
          };
        }
        const token = extractAdminCandidate(headers);
        const authorized =
          (!!genToken && timingSafeMatch(token, genToken)) ||
          (!!adminToken && timingSafeMatch(token, adminToken));
        if (!authorized) {
          set.status = 401;
          return { success: false, error: "unauthorized" };
        }

        const prompt =
          typeof body?.prompt === "string"
            ? toWellFormedString(body.prompt).replace(/\x00+/g, "").trim()
            : "";
        if (!prompt) {
          set.status = 400;
          return { success: false, error: "prompt required" };
        }
        if (prompt.length > MAX_PROMPT_CHARS) {
          set.status = 400;
          return { success: false, error: `prompt exceeds maximum length of ${MAX_PROMPT_CHARS} characters` };
        }

        const system =
          typeof body?.system === "string"
            ? toWellFormedString(body.system).replace(/\x00+/g, "").trim()
            : "";
        if (system.length > MAX_SYSTEM_CHARS) {
          set.status = 400;
          return { success: false, error: `system exceeds maximum length of ${MAX_SYSTEM_CHARS} characters` };
        }

        const rawImages = Array.isArray(body?.imageUrls) ? body.imageUrls : [];
        if (rawImages.length > MAX_IMAGES) {
          set.status = 400;
          return { success: false, error: `too many images (maximum ${MAX_IMAGES})` };
        }

        const prevalidatedImages: Array<{
          inlineDataUri?: string;
          inlineBytes?: number;
          remoteUrl?: string;
        }> = [];
        for (const item of rawImages) {
          const pre = prevalidateImageEntry(item);
          if (!pre.ok) {
            set.status = 400;
            return { success: false, error: pre.error || "invalid imageUrl" };
          }
          prevalidatedImages.push(pre);
        }

        const modelOverride = typeof body?.model === "string" ? body.model.trim() : undefined;
        if (
          modelOverride &&
          (modelOverride.length > 120 || /[\s\x00-\x1f\x7f]/.test(modelOverride))
        ) {
          set.status = 400;
          return { success: false, error: "invalid model identifier" };
        }

        const maxTokens =
          typeof body?.maxTokens === "number" && Number.isFinite(body.maxTokens)
            ? Math.max(1, Math.min(4096, Math.floor(body.maxTokens)))
            : 1600;
        const temperature =
          typeof body?.temperature === "number" && Number.isFinite(body.temperature)
            ? Math.max(0, Math.min(2, body.temperature))
            : 0.4;

        if (request?.signal?.aborted) {
          set.status = 499;
          return { success: false, error: "Client aborted request." };
        }

        let provider;
        try {
          provider = createRotatingOrConfiguredProvider();
        } catch (cfgErr) {
          const msg = redactUpstreamLlmError(
            cfgErr instanceof Error ? cfgErr.message : String(cfgErr),
          );
          set.status = 500;
          return { success: false, error: `[LLM configuration error] ${msg}` };
        }
        if (!provider) {
          set.status = 503;
          return { success: false, error: "LLM provider is not configured on server" };
        }

        const resolvedParts: ChatContentPart[] = [];
        let loadedImages = 0;
        let totalImageBytes = 0;
        if (prevalidatedImages.length > 0) {
          let inlineBytesTotal = 0;
          for (const entry of prevalidatedImages) {
            if (entry.inlineBytes) {
              inlineBytesTotal += entry.inlineBytes;
            }
          }
          if (inlineBytesTotal > MAX_TOTAL_IMAGE_BYTES) {
            set.status = 413;
            return {
              success: false,
              error: `combined image payload exceeds ${Math.floor(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))}MB limit`,
            };
          }

          const budgetCtrl = new AbortController();
          const sharedBudget: SharedImageBudget = {
            totalBytes: inlineBytesTotal,
            exceeded: false,
            abortAll: () => budgetCtrl.abort(),
            signal: budgetCtrl.signal,
          };

          const results = await Promise.all(
            prevalidatedImages.map((entry) =>
              entry.inlineDataUri
                ? Promise.resolve<ImageResolveResult>({
                    ok: true,
                    dataUri: entry.inlineDataUri,
                    byteLength: entry.inlineBytes ?? 0,
                  })
                : fetchRemoteImageDataUri(
                    entry.remoteUrl!,
                    request?.signal,
                    sharedBudget,
                  ),
            ),
          );

          if (sharedBudget.exceeded || results.some((r) => r.fatal)) {
            set.status = 413;
            return {
              success: false,
              error: `combined image payload exceeds ${Math.floor(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))}MB limit`,
            };
          }

          for (const res of results) {
            if (!res.ok || !res.dataUri) {
              console.warn("[v2/admin/llm/generate] skipped unreachable image:", res.error);
              continue;
            }
            const nextBytes = res.byteLength ?? 0;
            if (totalImageBytes + nextBytes > MAX_TOTAL_IMAGE_BYTES) {
              set.status = 413;
              return {
                success: false,
                error: `combined image payload exceeds ${Math.floor(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))}MB limit`,
              };
            }
            totalImageBytes += nextBytes;
            resolvedParts.push({ type: "image_url", image_url: { url: res.dataUri } });
            loadedImages++;
          }
        }

        if (request?.signal?.aborted) {
          set.status = 499;
          return { success: false, error: "Client aborted request." };
        }

        const messages: ChatMessage[] = [];
        if (system) {
          messages.push({ role: "system", content: system });
        }
        if (resolvedParts.length > 0) {
          messages.push({
            role: "user",
            content: [{ type: "text", text: prompt }, ...resolvedParts],
          });
        } else {
          messages.push({ role: "user", content: prompt });
        }

        const rawGenTimeout = Number.parseInt(
          process.env.LLM_GENERATE_TIMEOUT_MS?.trim() ?? "35000",
          10,
        );
        const llmTimeoutMs =
          Number.isInteger(rawGenTimeout) && rawGenTimeout >= 50 && rawGenTimeout <= 55_000
            ? rawGenTimeout
            : 35_000;
        const llmDeadline = createCombinedDeadlineSignal(llmTimeoutMs, request?.signal);
        try {
          const chunks: string[] = [];
          let totalChars = 0;
          for await (const chunk of provider.stream(
            {
              messages,
              model: modelOverride || undefined,
              maxTokens,
              temperature,
            },
            llmDeadline.signal,
          )) {
            if (typeof chunk === "string" && chunk.length > 0) {
              const remain = MAX_GENERATED_TEXT_CHARS - totalChars;
              if (remain <= 0) break;
              const slice =
                chunk.length <= remain
                  ? chunk
                  : sliceWellFormedUtf16(chunk, remain);
              if (slice.length > 0) {
                chunks.push(slice);
                totalChars += slice.length;
              }
              if (totalChars >= MAX_GENERATED_TEXT_CHARS) break;
            }
          }
          if (request?.signal?.aborted) {
            set.status = 499;
            return { success: false, error: "Client aborted request." };
          }
          if (llmDeadline.isTimedOut()) {
            set.status = 504;
            return {
              success: false,
              error: `LLM generation timed out after ${llmTimeoutMs}ms`,
            };
          }
          const text = toWellFormedString(chunks.join("")).trim();
          if (!text) {
            set.status = 502;
            return { success: false, error: "LLM returned empty text" };
          }
          return {
            success: true,
            text,
            provider: provider.name,
            imagesUsed: loadedImages,
          };
        } catch (err: any) {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = redactUpstreamLlmError(rawMessage);

          if (
            request?.signal?.aborted ||
            err?.statusCode === 499 ||
            err?.code === "CLIENT_ABORTED" ||
            (!llmDeadline.isTimedOut() && err?.name === "AbortError")
          ) {
            set.status = 499;
            return { success: false, error: "Client aborted request." };
          }

          console.error("[v2/admin/llm/generate] failed:", message);

          if (
            err?.code === "ALL_KEYS_RATE_LIMITED" ||
            err?.status === 429 ||
            err?.statusCode === 429
          ) {
            set.status = 429;
            const retrySec =
              typeof err?.retryAfterSeconds === "number" && err.retryAfterSeconds > 0
                ? Math.max(1, Math.min(3600, Math.ceil(err.retryAfterSeconds)))
                : 5;
            set.headers = set.headers || {};
            set.headers["retry-after"] = String(retrySec);
            return {
              success: false,
              error: message,
              code: err?.code ?? "ALL_KEYS_RATE_LIMITED",
            };
          }

          if (
            err?.code === "ALL_ACCOUNTS_EXHAUSTED" ||
            err?.code === "UPSTREAM_MODEL_OUTAGE" ||
            err?.code === "FAILOVER_EXHAUSTED" ||
            err?.statusCode === 503
          ) {
            set.status = 503;
            return {
              success: false,
              error: message,
              ...(err?.code ? { code: err.code } : {}),
            };
          }

          if (err?.code === "UPSTREAM_CLIENT_ERROR") {
            set.status = err?.statusCode === 413 ? 413 : 502;
            return {
              success: false,
              error: message,
              code: "UPSTREAM_CLIENT_ERROR",
            };
          }

          if (
            llmDeadline.isTimedOut() ||
            err?.name === "TimeoutError" ||
            rawMessage.includes("STREAM_TIMEOUT")
          ) {
            set.status = 504;
            return { success: false, error: message };
          }

          set.status = 502;
          return { success: false, error: message };
        } finally {
          llmDeadline.cleanup();
        }
      },
      {
        body: t.Object(
          {
            system: t.Optional(
              t.Union([t.String({ description: "시스템 프롬프트 (선택)" }), t.Null()]),
            ),
            prompt: t.String({ description: "사용자 프롬프트 (필수)" }),
            imageUrls: t.Optional(
              t.Union([
                t.Array(t.String(), {
                  description: "멀티모달 이미지 HTTPS URL 또는 base64 data URI 배열 (최대 5장)",
                }),
                t.Null(),
              ]),
            ),
            maxTokens: t.Optional(
              t.Union([
                t.Number({ description: "최대 출력 토큰 수 (기본 1600, 최대 4096)" }),
                t.Null(),
              ]),
            ),
            temperature: t.Optional(
              t.Union([
                t.Number({ description: "샘플링 온도 0~2 (기본 0.4)" }),
                t.Null(),
              ]),
            ),
            model: t.Optional(
              t.Union([
                t.String({ description: "모델 오버라이드 (생략 시 서버 LLM_MODEL 사용)" }),
                t.Null(),
              ]),
            ),
          },
          {
            examples: [
              {
                system: "정중한 합니다체 전문가 작업 기록을 작성하십시오.",
                prompt: "메모: 광주시 경안동 4층 상가 외벽 코킹 작업",
                imageUrls: [],
                maxTokens: 1200,
              },
            ],
          },
        ),
        detail: {
          tags: ["API"],
          description:
            "공통 멀티모달 LLM 텍스트 생성 API (스레드 비저장). X-Admin-Token 헤더 필수 (LLM_GENERATE_TOKEN 또는 ADMIN_TOKEN).",
          parameters: [
            {
              name: "X-Admin-Token",
              in: "header",
              required: true,
              description: "인증 토큰 — 서버의 LLM_GENERATE_TOKEN 또는 ADMIN_TOKEN과 일치해야 합니다.",
              schema: { type: "string" },
            },
          ],
        },
      },
    );

    return app;
  });
};
