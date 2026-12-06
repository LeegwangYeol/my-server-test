import { Elysia } from "elysia";
import { swagger } from "@elysiajs/swagger";
import { v1Endpoints } from "./endpoints/v1/v1-endpoints";
import {
  v2WidgetEndpoints,
  timingSafeMatch,
} from "./endpoints/v2/widget-endpoints";
import { v2MailEndpoints } from "./endpoints/v2/mail-endpoints";
import { v2SmsEndpoints } from "./endpoints/v2/sms-endpoints";
import { v2LlmEndpoints } from "./endpoints/v2/llm-endpoints";
import { healthzEndpoint } from "./endpoints/healthz";

import {
  checkRateLimit,
  resolvePolicy,
  extractClientIp,
} from "../lib/rate-limit";

const MAX_REQUEST_BODY_SIZE = 1024 * 1024; // 1MB
const MAX_UPLOAD_BODY_SIZE = 2 * 1024 * 1024; // 2MB

const ALLOWED_CORS_METHODS = "GET, POST, OPTIONS";
const ALLOWED_CORS_HEADERS =
  "content-type, authorization, x-admin-token, idempotency-key, x-idempotency-key, accept, x-requested-with, x-test-rate-limit";
const EXPOSED_CORS_HEADERS =
  "retry-after, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset";

/**
 * Validates and normalizes an HTTP Origin header per WHATWG Fetch / OWASP WSTG-CLNT-07.
 * Blocks `Origin: null` (sandboxed iframe / data: URI reflection), non-HTTP(S) schemes,
 * embedded credentials, path/query/hash smuggling, and control characters.
 */
export function sanitizeCorsOrigin(rawOrigin?: string | null): string | null {
  if (!rawOrigin) return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null" || trimmed.length > 512) {
    return null;
  }
  if (/[\s\x00-\x1f\x7f\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizePathname(rawPathname: string): string {
  let p = (rawPathname || "/").trim().replace(/\/+/g, "/");
  if (p.toLowerCase().startsWith("/api/")) {
    p = p.slice(4);
  }
  if (p.length > 1) {
    p = p.replace(/\/+$/, "");
  }
  return p;
}

function extractMediaType(rawContentType?: string | null): string {
  return String(rawContentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

function isAuthorizedAdminRequest(normPath: string, request: Request): boolean {
  const xAdminToken = (request.headers.get("x-admin-token") || "").trim();
  const rawBearer = (request.headers.get("authorization") || "").trim();
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(rawBearer);
  const token =
    normPath === "/v2/admin/llm/generate"
      ? xAdminToken || (bearerMatch ? bearerMatch[1].trim() : "")
      : xAdminToken;
  if (!token) return false;

  if (normPath === "/v2/admin/mail/send") {
    const mailToken = process.env.MAIL_SEND_TOKEN?.trim();
    const adminToken = process.env.ADMIN_TOKEN?.trim();
    return (
      (!!mailToken && timingSafeMatch(token, mailToken)) ||
      (!!adminToken && timingSafeMatch(token, adminToken))
    );
  }
  if (normPath === "/v2/admin/llm/generate") {
    const genToken = process.env.LLM_GENERATE_TOKEN?.trim();
    const adminToken = process.env.ADMIN_TOKEN?.trim();
    return (
      (!!genToken && timingSafeMatch(token, genToken)) ||
      (!!adminToken && timingSafeMatch(token, adminToken))
    );
  }
  const adminToken = process.env.ADMIN_TOKEN?.trim();
  return !!adminToken && timingSafeMatch(token, adminToken);
}

async function drainBoundedBodyStream(
  request: Request,
  maxBytes: number,
  errToken = "PAYLOAD_TOO_LARGE",
): Promise<void> {
  if (!request.body) return;
  const reader = request.body.getReader();
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel(errToken).catch(() => {});
          throw new Error(errToken);
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number,
  errToken = "PAYLOAD_TOO_LARGE",
): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel(errToken).catch(() => {});
          throw new Error(errToken);
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBoundedBodyText(
  request: Request,
  maxBytes: number,
): Promise<string> {
  const bytes = await readBoundedBodyBytes(request, maxBytes, "PAYLOAD_TOO_LARGE");
  if (bytes.byteLength === 0) return "";
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Single-pass RFC 8259 scanner inspecting root-level JSON object properties
 * (including Unicode-escaped variants like `\u006dessage`) after `JSON.parse` succeeds.
 * Tracks total root property count and preserves all values for duplicated root keys
 * so duplicate-key overwrites (`{"browserInfo":"<2500>","browserInfo":"ok"}`,
 * `{"junk":"<2500>","junk":"1"}`, `{"message":"<50KB>","message":"hi"}`,
 * `{"widgetId":"unreg","widgetId":"reg"}`) cannot bypass 413/403 guards.
 */
export const RAW_OBJECT_FIELD_SPANS = Symbol.for("tokki.rawObjectFieldSpans");
export const IS_FORM_URLENCODED_BODY = Symbol.for("tokki.isFormUrlencodedBody");

function exceedsMaxJsonDepth(text: string, maxDepth = 64): boolean {
  let depth = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      i++;
      while (i < len) {
        const sc = text.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === 34) break;
        i++;
      }
      continue;
    }
    if (c === 123 || c === 91) {
      depth++;
      if (depth > maxDepth) return true;
    } else if (c === 125 || c === 93) {
      if (depth > 0) depth--;
    }
  }
  return false;
}

function inspectRootJsonObject(
  text: string,
  reqPath = "/v2/ask",
): {
  rootPropCount: number;
  protoPayloadChars: number;
  structuralWsChars: number;
  messageRawChars: number;
  widgetIdRawChars: number;
  threadIdRawChars: number;
  accessTokenRawChars: number;
  maxKnownAuxRawChars: number;
  totalKnownAuxRawChars: number;
  unknownRawChars: number;
  duplicateValues: Map<string, unknown[]>;
  objectFieldSpans: Record<string, number>;
} {
  const isAsk = reqPath === "/v2/ask";
  const isView = reqPath === "/v2/widget/view";
  const firstSlice = new Map<string, [number, number]>();
  const duplicateValues = new Map<string, unknown[]>();
  const objectFieldSpans: Record<string, number> = Object.create(null);
  const perKeyRawChars = new Map<string, number>();
  let rootPropCount = 0;
  let protoPayloadChars = 0;
  let structuralWsChars = 0;
  let messageRawChars = 0;
  let widgetIdRawChars = 0;
  let threadIdRawChars = 0;
  let accessTokenRawChars = 0;
  let maxKnownAuxRawChars = 0;
  let totalKnownAuxRawChars = 0;
  let unknownRawChars = 0;
  const len = text.length;
  let i = 0;

  const skipWs = () => {
    while (i < len) {
      const ws = text.charCodeAt(i);
      if (ws === 32 || ws === 9 || ws === 10 || ws === 13) {
        structuralWsChars++;
        i++;
      } else break;
    }
  };

  const skipJsonString = () => {
    i++; // skip opening '"'
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 92) {
        i += 2;
        continue;
      }
      if (c === 34) {
        i++;
        return;
      }
      i++;
    }
  };

  skipWs();
  if (i >= len || text.charCodeAt(i) !== 123) {
    return {
      rootPropCount: 0,
      protoPayloadChars: 0,
      structuralWsChars,
      messageRawChars: 0,
      widgetIdRawChars: 0,
      threadIdRawChars: 0,
      accessTokenRawChars: 0,
      maxKnownAuxRawChars: 0,
      totalKnownAuxRawChars: 0,
      unknownRawChars: 0,
      duplicateValues,
      objectFieldSpans,
    };
  }
  i++; // enter root '{'

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = text.charCodeAt(i);
    if (ch === 125) {
      i++;
      skipWs();
      break; // closing root '}'
    }
    if (ch === 44) {
      i++;
      continue;
    }
    if (ch !== 34) break;

    const keyStart = i;
    skipJsonString();
    const keyEnd = i;
    rootPropCount++;

    skipWs();
    if (i >= len || text.charCodeAt(i) !== 58) break;
    i++; // skip ':'
    skipWs();

    const valStart = i;
    const firstValChar = i < len ? text.charCodeAt(i) : 0;
    const wsBeforeVal = structuralWsChars;
    let nested = 0;
    while (i < len) {
      const vc = text.charCodeAt(i);
      if (vc === 34) {
        skipJsonString();
        continue;
      }
      if (vc === 32 || vc === 9 || vc === 10 || vc === 13) {
        structuralWsChars++;
        i++;
        continue;
      }
      if (vc === 123 || vc === 91) {
        nested++;
        i++;
        continue;
      }
      if (vc === 125 || vc === 93) {
        if (nested === 0 && vc === 125) break;
        nested--;
        i++;
        continue;
      }
      if (nested === 0 && vc === 44) break;
      i++;
    }
    const valEnd = i;
    const rawValSpan = valEnd - valStart;
    const valNonWsSpan = Math.max(0, rawValSpan - (structuralWsChars - wsBeforeVal));

    let keyName: unknown;
    try {
      keyName = JSON.parse(text.slice(keyStart, keyEnd));
    } catch {
      continue;
    }
    if (typeof keyName !== "string") continue;

    const cumulativeKeyRaw = (perKeyRawChars.get(keyName) ?? 0) + valNonWsSpan;
    perKeyRawChars.set(keyName, cumulativeKeyRaw);

    if (firstValChar === 123 || firstValChar === 91) {
      const prevSpan = objectFieldSpans[keyName] ?? 0;
      if (cumulativeKeyRaw > prevSpan) {
        objectFieldSpans[keyName] = cumulativeKeyRaw;
      }
    }

    if (
      keyName === "__proto__" ||
      keyName === "constructor" ||
      keyName === "prototype"
    ) {
      protoPayloadChars += keyEnd - keyStart + rawValSpan;
    } else if (keyName === "widgetId") {
      if (cumulativeKeyRaw > widgetIdRawChars) {
        widgetIdRawChars = cumulativeKeyRaw;
      }
    } else if (isAsk && keyName === "message") {
      if (cumulativeKeyRaw > messageRawChars) {
        messageRawChars = cumulativeKeyRaw;
      }
    } else if (isAsk && keyName === "accessToken") {
      if (cumulativeKeyRaw > accessTokenRawChars) {
        accessTokenRawChars = cumulativeKeyRaw;
      }
    } else if ((isView || isAsk) && keyName === "threadId") {
      if (cumulativeKeyRaw > threadIdRawChars) {
        threadIdRawChars = cumulativeKeyRaw;
      }
      totalKnownAuxRawChars += rawValSpan;
    } else if (
      isAsk &&
      (keyName === "browserInfo" || keyName === "search")
    ) {
      if (cumulativeKeyRaw > maxKnownAuxRawChars) {
        maxKnownAuxRawChars = cumulativeKeyRaw;
      }
      totalKnownAuxRawChars += rawValSpan;
    } else {
      unknownRawChars += keyEnd - keyStart + valNonWsSpan;
    }

    const prevSlice = firstSlice.get(keyName);
    if (!prevSlice) {
      firstSlice.set(keyName, [valStart, valEnd]);
    } else {
      objectFieldSpans[keyName] = Math.max(
        objectFieldSpans[keyName] ?? 0,
        cumulativeKeyRaw,
      );
      let arr = duplicateValues.get(keyName);
      if (!arr) {
        try {
          arr = [JSON.parse(text.slice(prevSlice[0], prevSlice[1]))];
        } catch {
          arr = [null];
        }
        duplicateValues.set(keyName, arr);
      }
      try {
        arr.push(JSON.parse(text.slice(valStart, valEnd)));
      } catch {
        arr.push(null);
      }
    }
  }

  return {
    rootPropCount,
    protoPayloadChars,
    structuralWsChars,
    messageRawChars,
    widgetIdRawChars,
    threadIdRawChars,
    accessTokenRawChars,
    maxKnownAuxRawChars,
    totalKnownAuxRawChars,
    unknownRawChars,
    duplicateValues,
    objectFieldSpans,
  };
}

function decodeFormKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, " "));
  } catch {
    return rawKey;
  }
}

function inspectFormUrlencodedBody(
  text: string,
  reqPath: string,
): {
  protoPayloadChars: number;
  messageRawChars: number;
  widgetIdRawChars: number;
  threadIdRawChars: number;
  accessTokenRawChars: number;
  maxKnownAuxRawChars: number;
  totalKnownAuxRawChars: number;
  unknownRawChars: number;
} {
  const isAsk = reqPath === "/v2/ask";
  const isView = reqPath === "/v2/widget/view";
  const perKeyRawChars = new Map<string, number>();
  let protoPayloadChars = 0;
  let messageRawChars = 0;
  let widgetIdRawChars = 0;
  let threadIdRawChars = 0;
  let accessTokenRawChars = 0;
  let maxKnownAuxRawChars = 0;
  let totalKnownAuxRawChars = 0;
  let unknownRawChars = 0;

  let start = 0;
  const len = text.length;
  while (start <= len) {
    let ampIdx = text.indexOf("&", start);
    if (ampIdx === -1) ampIdx = len;
    if (ampIdx > start) {
      const seg = text.slice(start, ampIdx);
      const eqIdx = seg.indexOf("=");
      const rawK = eqIdx === -1 ? seg : seg.slice(0, eqIdx);
      const rawVLen = eqIdx === -1 ? 0 : seg.length - eqIdx - 1;
      const keyName = decodeFormKey(rawK);
      const cumulativeValRaw = (perKeyRawChars.get(keyName) ?? 0) + rawVLen;
      perKeyRawChars.set(keyName, cumulativeValRaw);

      if (
        keyName === "__proto__" ||
        keyName === "constructor" ||
        keyName === "prototype"
      ) {
        protoPayloadChars += rawK.length + rawVLen;
      } else if (keyName === "widgetId") {
        if (cumulativeValRaw > widgetIdRawChars) {
          widgetIdRawChars = cumulativeValRaw;
        }
      } else if (isAsk && keyName === "message") {
        if (cumulativeValRaw > messageRawChars) {
          messageRawChars = cumulativeValRaw;
        }
      } else if (isAsk && keyName === "accessToken") {
        if (cumulativeValRaw > accessTokenRawChars) {
          accessTokenRawChars = cumulativeValRaw;
        }
      } else if ((isView || isAsk) && keyName === "threadId") {
        if (cumulativeValRaw > threadIdRawChars) {
          threadIdRawChars = cumulativeValRaw;
        }
        totalKnownAuxRawChars += rawVLen;
      } else if (isAsk && (keyName === "browserInfo" || keyName === "search")) {
        if (cumulativeValRaw > maxKnownAuxRawChars) {
          maxKnownAuxRawChars = cumulativeValRaw;
        }
        totalKnownAuxRawChars += rawVLen;
      } else {
        unknownRawChars += rawK.length + rawVLen;
      }
    }
    if (ampIdx === len) break;
    start = ampIdx + 1;
  }

  return {
    protoPayloadChars,
    messageRawChars,
    widgetIdRawChars,
    threadIdRawChars,
    accessTokenRawChars,
    maxKnownAuxRawChars,
    totalKnownAuxRawChars,
    unknownRawChars,
  };
}

export const createApp = async (serverless = false) => {
  const app = new Elysia({
    serve: {
      maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    },
  });

  app
    .onRequest(({ request, set }) => {
      set.headers = set.headers || {};
      set.headers["x-content-type-options"] = "nosniff";

      const safeOrigin = sanitizeCorsOrigin(request.headers.get("origin"));
      const applyCorsHeaders = () => {
        set.headers = set.headers || {};
        set.headers["x-content-type-options"] = "nosniff";
        if (safeOrigin) {
          set.headers["access-control-allow-origin"] = safeOrigin;
          set.headers["access-control-allow-credentials"] = "true";
          set.headers["access-control-expose-headers"] = EXPOSED_CORS_HEADERS;
          set.headers["vary"] = "Origin";
        }
      };

      // Attach validated CORS headers for all legitimate cross-origin requests
      applyCorsHeaders();

      if (request.url && request.url.length > 8192) {
        set.status = 413;
        applyCorsHeaders();
        return {
          success: false,
          error: "Payload Too Large: request URI exceeds 8KB limit",
        };
      }

      let pathname = "/";
      try {
        const url = new URL(request.url, "http://localhost");
        pathname = url.pathname;
      } catch {
        pathname = "/";
      }
      const normPath = normalizePathname(pathname);
      const mediaType = extractMediaType(request.headers.get("content-type"));
      const isUpload =
        mediaType === "multipart/form-data" &&
        normPath === "/v2/admin/widgets/upload-icon";

      const contentLength = request.headers.get("content-length");
      if (contentLength !== null) {
        const limit = isUpload ? MAX_UPLOAD_BODY_SIZE : MAX_REQUEST_BODY_SIZE;
        const parts = contentLength.split(",").map((s) => s.trim());
        if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) {
          set.status = 400;
          applyCorsHeaders();
          return {
            success: false,
            error: "Bad Request: invalid Content-Length header",
          };
        }
        const sizes = parts.map((p) => Number(p));
        if (sizes.some((sz) => !Number.isSafeInteger(sz) || sz > limit)) {
          set.status = 413;
          applyCorsHeaders();
          return {
            success: false,
            error: `Payload Too Large: request body exceeds ${isUpload ? "2MB" : "1MB"} limit`,
          };
        }
        if (new Set(sizes).size > 1) {
          set.status = 400;
          applyCorsHeaders();
          return {
            success: false,
            error: "Bad Request: conflicting Content-Length header values",
          };
        }
      }

      // Handle CORS preflight (bypass rate limit; never echo internal proxy headers)
      if (request.method === "OPTIONS") {
        const preflightHeaders = new Headers({
          "x-content-type-options": "nosniff",
        });
        if (safeOrigin) {
          preflightHeaders.set("access-control-allow-origin", safeOrigin);
          preflightHeaders.set("access-control-allow-credentials", "true");
          preflightHeaders.set("access-control-allow-methods", ALLOWED_CORS_METHODS);
          preflightHeaders.set("access-control-allow-headers", ALLOWED_CORS_HEADERS);
          preflightHeaders.set("access-control-max-age", "600");
          preflightHeaders.set("vary", "Origin");
        } else if (request.headers.has("origin")) {
          preflightHeaders.set("vary", "Origin");
        }
        return new Response(null, { status: 204, headers: preflightHeaders });
      }

      // Endpoint Rate Limiting
      const policy = resolvePolicy(pathname, request.method);
      const clientIp = extractClientIp(request);
      const rateLimitKey = `${clientIp}:${policy.tier}`;

      const rateLimitRes = checkRateLimit(
        rateLimitKey,
        policy.limit,
        policy.windowMs,
        request,
      );

      if (!rateLimitRes.allowed) {
        set.status = 429;
        const retryAfterSec = Math.max(1, Math.ceil(rateLimitRes.resetMs / 1000));
        set.headers = set.headers || {};
        set.headers["retry-after"] = String(retryAfterSec);
        set.headers["x-ratelimit-limit"] = String(policy.limit);
        set.headers["x-ratelimit-remaining"] = "0";
        set.headers["x-ratelimit-reset"] = String(rateLimitRes.resetEpochSec);
        set.headers["access-control-expose-headers"] = EXPOSED_CORS_HEADERS;
        applyCorsHeaders();
        return {
          success: false,
          error: "Too Many Requests",
          message: `Rate limit exceeded for tier '${policy.tier}'. Please retry after ${retryAfterSec} seconds.`,
          retryAfter: retryAfterSec,
        };
      }

      set.headers = set.headers || {};
      set.headers["x-ratelimit-limit"] = String(policy.limit);
      set.headers["x-ratelimit-remaining"] = String(rateLimitRes.remaining);
      set.headers["x-ratelimit-reset"] = String(rateLimitRes.resetEpochSec);
      set.headers["access-control-expose-headers"] = EXPOSED_CORS_HEADERS;
    })
    .onError(({ request, error, code, set }: any) => {
      const safeOrigin = sanitizeCorsOrigin(request?.headers?.get?.("origin"));
      const attachOriginCors = () => {
        set.headers = set.headers || {};
        set.headers["x-content-type-options"] = "nosniff";
        if (safeOrigin) {
          set.headers["access-control-allow-origin"] = safeOrigin;
          set.headers["access-control-allow-credentials"] = "true";
          set.headers["access-control-expose-headers"] = EXPOSED_CORS_HEADERS;
          set.headers["vary"] = "Origin";
        }
      };

      const errStr = [
        error?.message,
        (error as any)?.cause?.message,
        String(error),
      ]
        .filter(Boolean)
        .join(" ");

      if (
        (code === "PARSE" || errStr.includes("PAYLOAD_TOO_LARGE")) &&
        errStr.includes("PAYLOAD_TOO_LARGE")
      ) {
        const is2Mb = errStr.includes("PAYLOAD_TOO_LARGE_2MB");
        set.status = 413;
        attachOriginCors();
        return {
          success: false,
          error: `Payload Too Large: request body exceeds ${is2Mb ? "2MB" : "1MB"} limit`,
        };
      }

      if (errStr.includes("INVALID_MULTIPART_FORM")) {
        set.status = 400;
        attachOriginCors();
        return {
          success: false,
          error: "Bad Request: invalid multipart/form-data payload",
        };
      }

      if (code === "VALIDATION" || code === "PARSE") {
        let errPath = "/";
        try {
          errPath = normalizePathname(
            new URL(request?.url ?? "/", "http://localhost").pathname,
          );
        } catch {
          errPath = "/";
        }
        if (errPath.startsWith("/v2/admin/")) {
          const xAdminToken = (request?.headers?.get?.("x-admin-token") || "").trim();
          const rawBearer = (request?.headers?.get?.("authorization") || "").trim();
          const bearerMatch = /^Bearer\s+(.+)$/i.exec(rawBearer);
          const token =
            errPath === "/v2/admin/llm/generate"
              ? xAdminToken || (bearerMatch ? bearerMatch[1].trim() : "")
              : xAdminToken;

          if (errPath === "/v2/admin/mail/send") {
            const mailToken = process.env.MAIL_SEND_TOKEN?.trim();
            const adminToken = process.env.ADMIN_TOKEN?.trim();
            if (!mailToken && !adminToken) {
              set.status = 500;
              attachOriginCors();
              return {
                success: false,
                error: "neither MAIL_SEND_TOKEN nor ADMIN_TOKEN is set on server",
              };
            }
            const ok =
              (!!mailToken && timingSafeMatch(token, mailToken)) ||
              (!!adminToken && timingSafeMatch(token, adminToken));
            if (!ok) {
              set.status = 401;
              attachOriginCors();
              return { success: false, error: "unauthorized" };
            }
          } else if (errPath === "/v2/admin/llm/generate") {
            const genToken = process.env.LLM_GENERATE_TOKEN?.trim();
            const adminToken = process.env.ADMIN_TOKEN?.trim();
            if (!genToken && !adminToken) {
              set.status = 500;
              attachOriginCors();
              return {
                success: false,
                error: "neither LLM_GENERATE_TOKEN nor ADMIN_TOKEN is set on server",
              };
            }
            const ok =
              (!!genToken && timingSafeMatch(token, genToken)) ||
              (!!adminToken && timingSafeMatch(token, adminToken));
            if (!ok) {
              set.status = 401;
              attachOriginCors();
              return { success: false, error: "unauthorized" };
            }
          } else {
            const adminToken = process.env.ADMIN_TOKEN?.trim();
            if (!adminToken) {
              set.status = 500;
              attachOriginCors();
              return {
                success: false,
                error: "ADMIN_TOKEN env var not set on server",
              };
            }
            if (!timingSafeMatch(token, adminToken)) {
              set.status = 401;
              attachOriginCors();
              return { success: false, error: "unauthorized" };
            }
          }
        }
        attachOriginCors();
        return;
      }

      if (code === "NOT_FOUND") {
        attachOriginCors();
        return;
      }

      const isProd =
        process.env.NODE_ENV === "production" ||
        process.env.VERCEL_ENV === "production";

      set.status =
        typeof set.status === "number" && set.status >= 400
          ? set.status
          : 500;
      attachOriginCors();
      return {
        success: false,
        error: isProd
          ? "Internal Server Error"
          : (error?.message ?? "Internal Server Error"),
      };
    })
    .onParse(async ({ request, contentType }) => {
      const mediaType = extractMediaType(
        typeof contentType === "string" && contentType.length > 0
          ? contentType
          : request.headers.get("content-type"),
      );

      if (mediaType === "multipart/form-data") {
        let pathname = "/";
        try {
          pathname = new URL(request.url, "http://localhost").pathname;
        } catch {
          pathname = "/";
        }
        if (normalizePathname(pathname) === "/v2/admin/widgets/upload-icon") {
          const adminToken = process.env.ADMIN_TOKEN?.trim();
          const reqToken = (request.headers.get("x-admin-token") || "").trim();
          if (!adminToken || !timingSafeMatch(reqToken, adminToken)) {
            await drainBoundedBodyStream(
              request,
              MAX_UPLOAD_BODY_SIZE,
              "PAYLOAD_TOO_LARGE_2MB",
            );
            return {};
          }
          const rawCt =
            request.headers.get("content-type") || "multipart/form-data";
          const bytes = await readBoundedBodyBytes(
            request,
            MAX_UPLOAD_BODY_SIZE,
            "PAYLOAD_TOO_LARGE_2MB",
          );
          if (bytes.byteLength === 0) return {};
          let fd: FormData;
          try {
            fd = await new Response(bytes as unknown as BodyInit, {
              headers: { "content-type": rawCt },
            }).formData();
          } catch {
            throw new Error("INVALID_MULTIPART_FORM");
          }
          const parsed: Record<string, unknown> = {};
          let multipartFieldCount = 0;
          fd.forEach((value, key) => {
            multipartFieldCount++;
            if (multipartFieldCount > 32) {
              throw new Error("PAYLOAD_TOO_LARGE_2MB");
            }
            if (
              key === "__proto__" ||
              key === "constructor" ||
              key === "prototype"
            ) {
              return;
            }
            if (Object.prototype.hasOwnProperty.call(parsed, key)) {
              const prev = parsed[key];
              if (Array.isArray(prev)) {
                prev.push(value);
              } else {
                parsed[key] = [prev, value];
              }
            } else {
              parsed[key] = value;
            }
          });
          return parsed;
        }
        // Non-upload routes must never buffer >1MB multipart streams (and public widget routes cap non-JSON streams at 16KB)
        const normMpPath = normalizePathname(pathname);
        if (
          normMpPath.startsWith("/v2/admin/") &&
          !isAuthorizedAdminRequest(normMpPath, request)
        ) {
          await drainBoundedBodyStream(request, MAX_REQUEST_BODY_SIZE);
          return {};
        }
        const isPublicWidgetMp =
          normMpPath === "/v2/ask" ||
          normMpPath === "/v2/widget/create-thread" ||
          normMpPath === "/v2/widget/view";
        const mpText = await readBoundedBodyText(
          request,
          isPublicWidgetMp ? 16_384 : MAX_REQUEST_BODY_SIZE,
        );
        if (normMpPath === "/v2/admin/db/migrate") {
          return mpText || "multipart/form-data";
        }
        if (mpText.length > 0) {
          return mpText;
        }
        return {};
      }

      if (mediaType === "application/json" || mediaType.endsWith("+json")) {
        let reqPath = "/";
        try {
          reqPath = normalizePathname(
            new URL(request.url, "http://localhost").pathname,
          );
        } catch {
          reqPath = "/";
        }
        // Enforce 1MB byte ceiling with zero heap buffering on unauthenticated /v2/admin/* requests
        if (
          reqPath.startsWith("/v2/admin/") &&
          !isAuthorizedAdminRequest(reqPath, request)
        ) {
          await drainBoundedBodyStream(request, MAX_REQUEST_BODY_SIZE);
          return {};
        }
        const text = await readBoundedBodyText(request, MAX_REQUEST_BODY_SIZE);
        if (!text) return {};
        const isWidgetPublicRoute =
          reqPath === "/v2/ask" ||
          reqPath === "/v2/widget/create-thread" ||
          reqPath === "/v2/widget/view";

        // Enforce raw wire size bounds on /v2/widget/view & /v2/widget/create-thread
        // BEFORE JSON.parse to block \uXXXX 6x escape-amplification & malformed JSON bombs
        if (reqPath === "/v2/widget/view" && text.length > 4000) {
          throw new Error("PAYLOAD_TOO_LARGE");
        }
        if (reqPath === "/v2/widget/create-thread" && text.length > 4500) {
          throw new Error("PAYLOAD_TOO_LARGE");
        }
        if (exceedsMaxJsonDepth(text, 64)) {
          throw new Error("PAYLOAD_TOO_LARGE");
        }

        let parsed: any;
        try {
          parsed = JSON.parse(text);
        } catch (parseErr) {
          if (isWidgetPublicRoute) {
            const nonObjLimit = reqPath === "/v2/widget/view" ? 2000 : 4000;
            if (text.length > nonObjLimit) {
              throw new Error("PAYLOAD_TOO_LARGE");
            }
            // Forward small malformed payload as raw string so /v2/ask & /v2/widget/create-thread
            // enforce HTTP 403 whitelist guard (and /v2/widget/view returns 400) uniformly
            return text;
          }
          throw parseErr;
        }

        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          const nonObjLimit = reqPath === "/v2/widget/view" ? 2000 : 4000;
          if (isWidgetPublicRoute && text.length > nonObjLimit) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
          if (parsed === null) {
            if (reqPath === "/v2/admin/db/migrate") {
              return "null";
            }
            return {};
          }
          return parsed;
        }
        const protoLimit = reqPath === "/v2/ask" ? 4000 : 2000;
        if (Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
          if (isWidgetPublicRoute) {
            let protoRaw = "";
            try {
              const pv = (parsed as Record<string, unknown>)["__proto__"];
              protoRaw = typeof pv === "string" ? pv : (JSON.stringify(pv) ?? "");
            } catch {
              throw new Error("PAYLOAD_TOO_LARGE");
            }
            if ("__proto__".length + protoRaw.length > protoLimit) {
              throw new Error("PAYLOAD_TOO_LARGE");
            }
          }
          delete (parsed as Record<string, unknown>)["__proto__"];
        }
        if (isWidgetPublicRoute) {
          const {
            rootPropCount,
            protoPayloadChars,
            structuralWsChars,
            messageRawChars,
            widgetIdRawChars,
            threadIdRawChars,
            accessTokenRawChars,
            maxKnownAuxRawChars,
            totalKnownAuxRawChars,
            unknownRawChars,
            duplicateValues,
            objectFieldSpans,
          } = inspectRootJsonObject(text, reqPath);
          const maxRootProps = reqPath === "/v2/ask" ? 32 : 12;
          const messageRawLimit = reqPath === "/v2/widget/view" ? 2500 : 16_000;
          const widgetIdRawLimit = reqPath === "/v2/widget/view" ? 2500 : 4_200;
          const threadIdRawLimit = 2_500;
          const accessTokenRawLimit = reqPath === "/v2/widget/view" ? 2500 : 8_000;
          const auxRawLimit = reqPath === "/v2/widget/view" ? 2500 : 3_000;
          const totalAuxRawLimit = reqPath === "/v2/widget/view" ? 2500 : 6_500;
          const unknownRawLimit = 2_100;
          const recObj = parsed as Record<string, unknown>;
          const askMsgHandlesLimit =
            reqPath === "/v2/ask" &&
            typeof recObj.message === "string" &&
            (recObj.message as string).length > 4000;
          const threadIdHandlesLimit =
            recObj.threadId !== undefined &&
            recObj.threadId !== null &&
            (typeof recObj.threadId === "string"
              ? recObj.threadId.length > 2000
              : (objectFieldSpans.threadId ?? 0) > 2000);
          const askAuxHandlesLimit =
            reqPath === "/v2/ask" &&
            ((typeof recObj.browserInfo === "string" &&
              recObj.browserInfo.length > 2000) ||
              (typeof recObj.browserInfo === "object" &&
                recObj.browserInfo !== null &&
                (objectFieldSpans.browserInfo ?? 0) > 2000) ||
              (typeof recObj.search === "string" &&
                recObj.search.length > 2000) ||
              (typeof recObj.search === "object" &&
                recObj.search !== null &&
                (objectFieldSpans.search ?? 0) > 2000));
          if (
            rootPropCount > maxRootProps ||
            protoPayloadChars > protoLimit ||
            structuralWsChars > 2000 ||
            widgetIdRawChars > widgetIdRawLimit ||
            (!threadIdHandlesLimit && threadIdRawChars > threadIdRawLimit) ||
            accessTokenRawChars > accessTokenRawLimit ||
            (!askMsgHandlesLimit && messageRawChars > messageRawLimit) ||
            (!askAuxHandlesLimit && maxKnownAuxRawChars > auxRawLimit) ||
            (!threadIdHandlesLimit &&
              !askAuxHandlesLimit &&
              totalKnownAuxRawChars > totalAuxRawLimit) ||
            (reqPath !== "/v2/ask" && unknownRawChars > unknownRawLimit)
          ) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
          for (const spanKey of Object.keys(objectFieldSpans)) {
            Object.defineProperty(parsed, RAW_OBJECT_FIELD_SPANS, {
              value: objectFieldSpans,
              enumerable: false,
              configurable: true,
            });
            break;
          }
          if (duplicateValues.size > 0) {
            const dupCharLimit = reqPath === "/v2/widget/view" ? 2000 : 4000;
            if (text.length > dupCharLimit) {
              throw new Error("PAYLOAD_TOO_LARGE");
            }
            const rec = parsed as Record<string, unknown>;
            for (const [dupKey, vals] of duplicateValues.entries()) {
              if (
                dupKey === "__proto__" ||
                dupKey === "constructor" ||
                dupKey === "prototype"
              ) {
                let rawDanger = "";
                try {
                  rawDanger = JSON.stringify(vals) ?? "";
                } catch {
                  throw new Error("PAYLOAD_TOO_LARGE");
                }
                if (dupKey.length + rawDanger.length > protoLimit) {
                  throw new Error("PAYLOAD_TOO_LARGE");
                }
                continue;
              }
              rec[dupKey] = vals;
            }
          }
        } else if (reqPath === "/v2/admin/db/migrate") {
          if (text.length > 4000) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
          const { protoPayloadChars, duplicateValues } = inspectRootJsonObject(
            text,
            reqPath,
          );
          if (protoPayloadChars > 0) {
            return "__proto__";
          }
          if (duplicateValues.size > 0) {
            const rec = parsed as Record<string, unknown>;
            for (const [dupKey, vals] of duplicateValues.entries()) {
              if (
                dupKey === "__proto__" ||
                dupKey === "constructor" ||
                dupKey === "prototype"
              ) {
                continue;
              }
              rec[dupKey] = vals;
            }
          }
        }
        return parsed;
      }

      if (mediaType === "text/plain") {
        let reqPlainPath = "/";
        try {
          reqPlainPath = normalizePathname(
            new URL(request.url, "http://localhost").pathname,
          );
        } catch {
          reqPlainPath = "/";
        }
        if (
          reqPlainPath.startsWith("/v2/admin/") &&
          !isAuthorizedAdminRequest(reqPlainPath, request)
        ) {
          await drainBoundedBodyStream(request, MAX_REQUEST_BODY_SIZE);
          return {};
        }
        const isPublicWidgetPlain =
          reqPlainPath === "/v2/ask" ||
          reqPlainPath === "/v2/widget/create-thread" ||
          reqPlainPath === "/v2/widget/view";
        const text = await readBoundedBodyText(
          request,
          isPublicWidgetPlain ? 16_384 : MAX_REQUEST_BODY_SIZE,
        );
        return text;
      }

      if (mediaType === "application/x-www-form-urlencoded") {
        let reqFormPath = "/";
        try {
          reqFormPath = normalizePathname(
            new URL(request.url, "http://localhost").pathname,
          );
        } catch {
          reqFormPath = "/";
        }
        if (
          reqFormPath.startsWith("/v2/admin/") &&
          !isAuthorizedAdminRequest(reqFormPath, request)
        ) {
          await drainBoundedBodyStream(request, MAX_REQUEST_BODY_SIZE);
          return {};
        }
        const text = await readBoundedBodyText(request, MAX_REQUEST_BODY_SIZE);
        if (reqFormPath === "/v2/admin/db/migrate") {
          if (text.length > 4000) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
          return "application/x-www-form-urlencoded";
        }
        const isPublicWidgetForm =
          reqFormPath === "/v2/ask" ||
          reqFormPath === "/v2/widget/create-thread" ||
          reqFormPath === "/v2/widget/view";
        const maxFormPairs = isPublicWidgetForm
          ? reqFormPath === "/v2/ask"
            ? 32
            : 12
          : 256;
        if (isPublicWidgetForm) {
          const maxRawFormChars =
            reqFormPath === "/v2/widget/view"
              ? 2500
              : reqFormPath === "/v2/widget/create-thread"
                ? 4500
                : 16_384;
          if (text.length > maxRawFormChars) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
        }
        let ampersands = 0;
        for (let idx = 0; idx < text.length; idx++) {
          if (text.charCodeAt(idx) === 38) {
            ampersands++;
            if (ampersands > maxFormPairs) {
              throw new Error("PAYLOAD_TOO_LARGE");
            }
          }
        }
        let pairCount = 0;
        let strippedDangerChars = 0;
        const safeObj: Record<string, string | string[]> = {};
        for (const [k, v] of new URLSearchParams(text)) {
          pairCount++;
          if (pairCount > maxFormPairs) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
          if (k === "__proto__" || k === "constructor" || k === "prototype") {
            if (isPublicWidgetForm) {
              strippedDangerChars += k.length + v.length;
              const dangerLimit = reqFormPath === "/v2/ask" ? 4000 : 2000;
              if (strippedDangerChars > dangerLimit) {
                throw new Error("PAYLOAD_TOO_LARGE");
              }
            }
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(safeObj, k)) {
            const prev = safeObj[k];
            if (Array.isArray(prev)) {
              prev.push(v);
            } else {
              safeObj[k] = [prev, v];
            }
          } else {
            safeObj[k] = v;
          }
        }
        if (isPublicWidgetForm) {
          const {
            protoPayloadChars,
            messageRawChars,
            widgetIdRawChars,
            threadIdRawChars,
            accessTokenRawChars,
            maxKnownAuxRawChars,
            totalKnownAuxRawChars,
            unknownRawChars,
          } = inspectFormUrlencodedBody(text, reqFormPath);
          const protoLimit = reqFormPath === "/v2/ask" ? 4000 : 2000;
          const messageRawLimit = reqFormPath === "/v2/widget/view" ? 2500 : 16_000;
          const widgetIdRawLimit = reqFormPath === "/v2/widget/view" ? 2500 : 4_200;
          const threadIdRawLimit = 2_500;
          const accessTokenRawLimit = reqFormPath === "/v2/widget/view" ? 2500 : 8_000;
          const auxRawLimit = reqFormPath === "/v2/widget/view" ? 2500 : 3_000;
          const totalAuxRawLimit = reqFormPath === "/v2/widget/view" ? 2500 : 6_500;
          const unknownRawLimit = 2_100;

          const decodedLen = (val: string | string[] | undefined): number => {
            if (typeof val === "string") return val.length;
            if (Array.isArray(val)) return (JSON.stringify(val) ?? "").length;
            return 0;
          };
          const widLimit = reqFormPath === "/v2/widget/view" ? 2000 : 4000;
          const widHandlesLimit = decodedLen(safeObj.widgetId) > widLimit;
          const msgHandlesLimit =
            reqFormPath === "/v2/ask" && decodedLen(safeObj.message) > 4000;
          const tidHandlesLimit =
            (reqFormPath === "/v2/ask" || reqFormPath === "/v2/widget/view") &&
            decodedLen(safeObj.threadId) > 2000;
          const auxHandlesLimit =
            reqFormPath === "/v2/ask" &&
            (decodedLen(safeObj.browserInfo) > 2000 ||
              decodedLen(safeObj.search) > 2000);
          let decodedUnknownChars = 0;
          const knownSet =
            reqFormPath === "/v2/ask"
              ? new Set([
                  "widgetId",
                  "message",
                  "threadId",
                  "browserInfo",
                  "search",
                  "accessToken",
                ])
              : reqFormPath === "/v2/widget/view"
                ? new Set(["widgetId", "threadId"])
                : new Set(["widgetId"]);
          for (const fk of Object.keys(safeObj)) {
            if (!knownSet.has(fk)) {
              decodedUnknownChars += fk.length + decodedLen(safeObj[fk]);
            }
          }
          const unknownHandlesLimit = decodedUnknownChars > 2000;

          if (
            protoPayloadChars > protoLimit ||
            (!widHandlesLimit && widgetIdRawChars > widgetIdRawLimit) ||
            (!tidHandlesLimit && threadIdRawChars > threadIdRawLimit) ||
            accessTokenRawChars > accessTokenRawLimit ||
            (!msgHandlesLimit && messageRawChars > messageRawLimit) ||
            (!auxHandlesLimit && maxKnownAuxRawChars > auxRawLimit) ||
            (!tidHandlesLimit &&
              !auxHandlesLimit &&
              totalKnownAuxRawChars > totalAuxRawLimit) ||
            (!unknownHandlesLimit && unknownRawChars > unknownRawLimit)
          ) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }

          Object.defineProperty(safeObj, IS_FORM_URLENCODED_BODY, {
            value: true,
            enumerable: false,
            configurable: true,
          });
        }
        return safeObj;
      }

      if (request.body || mediaType) {
        let reqOtherPath = "/";
        try {
          reqOtherPath = normalizePathname(
            new URL(request.url, "http://localhost").pathname,
          );
        } catch {
          reqOtherPath = "/";
        }
        if (
          reqOtherPath.startsWith("/v2/admin/") &&
          !isAuthorizedAdminRequest(reqOtherPath, request)
        ) {
          await drainBoundedBodyStream(request, MAX_REQUEST_BODY_SIZE);
          return {};
        }
        if (!request.body) {
          if (reqOtherPath === "/v2/admin/db/migrate") {
            return mediaType;
          }
          return undefined;
        }
        const isPublicWidgetOther =
          reqOtherPath === "/v2/ask" ||
          reqOtherPath === "/v2/widget/create-thread" ||
          reqOtherPath === "/v2/widget/view";
        const text = await readBoundedBodyText(
          request,
          isPublicWidgetOther ? 16_384 : MAX_REQUEST_BODY_SIZE,
        );
        if (reqOtherPath === "/v2/admin/db/migrate") {
          if (text.length > 4000) {
            throw new Error("PAYLOAD_TOO_LARGE");
          }
          return text || mediaType || "non-json";
        }
        return text;
      }
    })
    .use(
      swagger({
        path: "/",
        scalarCDN:
          "https://unpkg.com/@scalar/api-reference@1.25.52/dist/browser/standalone.js",
        documentation: {
          info: {
            title: "API Documentation",
            description: "API documentation",
            version: "1.0.0",
          },
          tags: [
            { name: "API", description: "API endpoints" },
            { name: "Health", description: "Health check endpoints" },
          ],
        },
      }),
    );

  await v1Endpoints(app);
  await v2WidgetEndpoints(app);
  await v2MailEndpoints(app);
  await v2SmsEndpoints(app);
  await v2LlmEndpoints(app);
  await healthzEndpoint(app);

  // Platform sanity stub for local parity with Vercel api/hello.js
  app.get("/api/hello", ({ request }) => ({
    ok: true,
    message: "hello from vercel",
    ts: new Date().toISOString(),
    url: request.url,
    method: request.method,
  }));

  // Recompile router so all asynchronously mounted routes are indexed
  app.compile();

  // 서버리스 모드가 아닌 경우에만 listen 호출 및 graceful shutdown 리스너 등록
  if (!serverless) {
    app.listen(process.env.PORT ?? 3000);

    const shutdown = async (signal: string) => {
      console.log(`Received ${signal}, shutting down gracefully...`);
      try {
        await app.stop();
      } catch (err) {
        console.error("Error during graceful shutdown:", err);
      }
      process.exit(0);
    };

    process.once("SIGTERM", () => {
      void shutdown("SIGTERM");
    });
    process.once("SIGINT", () => {
      void shutdown("SIGINT");
    });
  }

  return app;
};
