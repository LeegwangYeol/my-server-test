import { t } from "elysia";
import { supabaseClient } from "../../../lib/supabase/client";
import { createLLMProvider, type ChatMessage } from "../../../lib/llm";
import { createRotatingOrConfiguredProvider } from "../../../lib/llm/factory";
import { MIGRATIONS } from "../../generated-migrations";
import {
  appendMessage,
  createThread,
  getThread,
  listMessages,
  listThreads,
  listWidgets as listWidgetsByActivity,
  renameThread,
  toWidgetMessage,
  updateThreadPrompt,
} from "../../../lib/chat-store";
import {
  deleteWidget,
  getWidget,
  listWidgetsRegistered,
  upsertWidget,
  type WidgetRow,
} from "../../../lib/widget-store";
import {
  isValidWidgetBubbleSize,
  isValidWidgetIconUrl,
  redactSecrets,
  sliceWellFormedUtf16,
  toWellFormedUtf16,
} from "../../../lib/url-guard";
import {
  attachPostgrestHttpMeta,
  dbFallbackQueue,
  is429OrQuotaError,
} from "../../../lib/queue/fallback-queue";

const RAW_OBJECT_FIELD_SPANS = Symbol.for("tokki.rawObjectFieldSpans");
const IS_FORM_URLENCODED_BODY = Symbol.for("tokki.isFormUrlencodedBody");
const MAX_WIDGET_ID_CHARS = 100;
const VIEW_KNOWN_KEYS = new Set(["widgetId", "threadId"]);
const CREATE_THREAD_KNOWN_KEYS = new Set(["widgetId"]);
const ASK_KNOWN_KEYS = new Set([
  "widgetId",
  "message",
  "threadId",
  "browserInfo",
  "search",
  "accessToken",
]);

function checkUnknownFieldsLimit(
  body: unknown,
  allowedKeys: Set<string>,
  maxExtraChars = 2000,
  maxTotalKeys = 16,
): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const rawObjSpans = (body as any)[RAW_OBJECT_FIELD_SPANS] as
    | Record<string, number>
    | undefined;
  const keys = Object.keys(body as Record<string, unknown>);
  if (keys.length > maxTotalKeys) {
    return `request contains too many fields (${keys.length} > ${maxTotalKeys})`;
  }
  let extraChars = 0;
  for (const key of keys) {
    if (allowedKeys.has(key)) continue;
    extraChars += key.length;
    const val = (body as Record<string, unknown>)[key];
    if (typeof val === "string") {
      extraChars += val.length;
    } else if (val !== undefined && val !== null) {
      try {
        const serializedLen = (JSON.stringify(val) ?? "").length;
        extraChars += Math.max(serializedLen, rawObjSpans?.[key] ?? 0);
      } catch {
        return "malformed extra payload field";
      }
    }
    if (extraChars > maxExtraChars) {
      return `extra request fields too large (${extraChars} > ${maxExtraChars} chars)`;
    }
  }
  return null;
}

import crypto from "crypto";

/**
 * Constant-time string matching using crypto.timingSafeEqual on SHA-256 digests.
 * Avoids timing side-channel vulnerabilities across token comparison.
 */
export function timingSafeMatch(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Redacts upstream API keys / Bearer tokens / query credentials from error messages
 * before surfacing diagnostics to clients or SSE streams.
 */
export function redactUpstreamLlmError(raw: unknown, maxChars = 300): string {
  return redactSecrets(raw, maxChars);
}

/** Headers bag as Elysia hands it to a POST handler. */
type AdminHeaders = Record<string, string | undefined>;

/**
 * Gate for every /admin/* endpoint. Returns an error payload to `return`
 * when the `x-admin-token` header doesn't match the server's ADMIN_TOKEN,
 * or null when the caller is authorized. The token is the single shared
 * secret held in the ADMIN_TOKEN env var (Vercel + local .env) — the admin
 * playground sends it on every call; without it these endpoints used to be
 * wide open to anyone who knew the URL.
 */
function requireAdmin(
  headers: AdminHeaders,
  set?: { status?: number | string },
): { success: false; error: string } | null {
  const expected = process.env.ADMIN_TOKEN?.trim();
  if (!expected) {
    // 서버 설정 오류 — 클라이언트 잘못이 아니므로 500.
    if (set) set.status = 500;
    return { success: false, error: "ADMIN_TOKEN env var not set on server" };
  }
  const token = (headers?.["x-admin-token"] || "").trim();
  if (!timingSafeMatch(token, expected)) {
    if (set) set.status = 401;
    return { success: false, error: "unauthorized" };
  }
  return null;
}

/**
 * v2 widget endpoints — backend for the embeddable chat widget.
 *
 *   POST /v2/widget/view          → tenant config + restored messages
 *   POST /v2/widget/create-thread → fresh thread id (UUID, persisted)
 *   POST /v2/ask                  → SSE stream + persist user + assistant
 *
 * Conversation memory:
 *   - The widget keeps a thread_id in localStorage.
 *   - On every mount it POSTs to /v2/widget/view with that thread_id, and we
 *     reply with the full message history so the panel rehydrates.
 *   - /v2/ask: persists the user message, fetches prior history, hands it to
 *     the LLM as conversation context, streams the reply, then persists the
 *     assistant message at the end.
 */
export const v2WidgetEndpoints = async (app: any) => {
  app.group("/v2", (app: any) => {
    // ──────────────────────────────────────────────────────────────────
    // POST /v2/widget/view
    // ──────────────────────────────────────────────────────────────────
    app.post(
      "/widget/view",
      async ({
        body,
        set,
      }: {
        body?: any;
        set: { status?: number | string };
      }) => {
        const MAX_VIEW_AUX_CHARS = 2000;
        if (
          body !== undefined &&
          body !== null &&
          (typeof body !== "object" || Array.isArray(body))
        ) {
          let rawBody = "";
          try {
            rawBody = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
          } catch {
            set.status = 400;
            return { success: false, error: "malformed request body" };
          }
          if (rawBody.length > MAX_VIEW_AUX_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `request body too large (${rawBody.length} > ${MAX_VIEW_AUX_CHARS} chars)`,
            };
          }
          set.status = 400;
          return { success: false, error: "request body must be a JSON object" };
        }

        const viewObjSpans =
          body && typeof body === "object"
            ? ((body as any)[RAW_OBJECT_FIELD_SPANS] as Record<string, number> | undefined)
            : undefined;
        const rawWidgetId = body?.widgetId;
        const rawThreadId = body?.threadId;

        if (rawWidgetId !== undefined && rawWidgetId !== null) {
          if (typeof rawWidgetId === "string") {
            if (rawWidgetId.length > MAX_VIEW_AUX_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `widgetId too large (${rawWidgetId.length} > ${MAX_VIEW_AUX_CHARS} chars)`,
              };
            }
          } else {
            let raw = "";
            try {
              raw = JSON.stringify(rawWidgetId) ?? "";
            } catch {
              set.status = 400;
              return { success: false, error: "malformed widgetId payload" };
            }
            const widLen = Math.max(raw.length, viewObjSpans?.widgetId ?? 0);
            if (widLen > MAX_VIEW_AUX_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `widgetId too large (${widLen} > ${MAX_VIEW_AUX_CHARS} chars)`,
              };
            }
            set.status = 400;
            return { success: false, error: "widgetId must be a string" };
          }
        }

        if (rawThreadId !== undefined && rawThreadId !== null) {
          if (typeof rawThreadId === "string") {
            if (rawThreadId.length > MAX_VIEW_AUX_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `threadId too large (${rawThreadId.length} > ${MAX_VIEW_AUX_CHARS} chars)`,
              };
            }
          } else {
            let raw = "";
            try {
              raw = JSON.stringify(rawThreadId) ?? "";
            } catch {
              set.status = 400;
              return { success: false, error: "malformed threadId payload" };
            }
            const tidLen = Math.max(raw.length, viewObjSpans?.threadId ?? 0);
            if (tidLen > MAX_VIEW_AUX_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `threadId too large (${tidLen} > ${MAX_VIEW_AUX_CHARS} chars)`,
              };
            }
            set.status = 400;
            return { success: false, error: "threadId must be a string" };
          }
        }

        const viewExtraErr = checkUnknownFieldsLimit(
          body,
          VIEW_KNOWN_KEYS,
          MAX_VIEW_AUX_CHARS,
          12,
        );
        if (viewExtraErr) {
          set.status = 413;
          return { success: false, error: viewExtraErr };
        }

        const widgetId = (typeof rawWidgetId === "string" ? rawWidgetId : "").trim();

        // Pull persona from the widget master table if it exists; otherwise
        // fall back to the hardcoded default so unregistered embeds keep
        // working WITHOUT inserting orphan rows into chat_thread.
        let master = null;
        try {
          master =
            widgetId && widgetId.length <= 100
              ? await getWidget(widgetId)
              : null;
        } catch {
          master = null;
        }

        // Resolve thread ONLY when widgetId is registered in widget_master.
        let threadId = "";
        let messages: { role: string; content: string }[] = [];

        if (master) {
          const candidateThreadId = (typeof rawThreadId === "string" ? rawThreadId : "").trim();
          threadId = candidateThreadId.length <= 100 ? candidateThreadId : "";
          if (threadId) {
            const existing = await getThread(threadId, widgetId);
            if (existing) {
              threadId = existing.id;
              const rows = await listMessages(threadId);
              messages = rows.map(toWidgetMessage);
            } else {
              // The id the widget held is gone (table wiped, expired, etc.) —
              // start over so we don't keep handing out a dangling reference.
              threadId = "";
            }
          }
          if (!threadId) {
            threadId = (await createThread(widgetId)) ?? "";
          }
        }

        const persona = renderPersona(master, widgetId.slice(0, 100));

        return {
          success: true,
          thread_id: threadId,
          remain_limit: 999,
          messages, // ← widget will hydrate state.messages from this
          widget: persona,
        };
      },
      {
        body: t.Optional(t.Any()),
        detail: {
          tags: ["API"],
          description: "Widget config + restored thread messages",
        },
      },
    );

    // ──────────────────────────────────────────────────────────────────
    // POST /v2/widget/create-thread
    // ──────────────────────────────────────────────────────────────────
    app.post(
      "/widget/create-thread",
      async ({
        body,
        set,
      }: {
        body?: any;
        set: { status?: number | string };
      }) => {
        const MAX_CREATE_THREAD_CHARS = 4000;
        if (
          body !== undefined &&
          body !== null &&
          (typeof body !== "object" || Array.isArray(body))
        ) {
          let rawBody = "";
          try {
            rawBody = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
          } catch {
            set.status = 403;
            return { success: false, error: "unregistered widget_id" };
          }
          if (rawBody.length > MAX_CREATE_THREAD_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `payload too large (${rawBody.length} > ${MAX_CREATE_THREAD_CHARS} chars)`,
            };
          }
          set.status = 403;
          return { success: false, error: "unregistered widget_id" };
        }

        const ctObjSpans =
          body && typeof body === "object"
            ? ((body as any)[RAW_OBJECT_FIELD_SPANS] as Record<string, number> | undefined)
            : undefined;
        const rawWidgetId = body?.widgetId;
        if (rawWidgetId !== undefined && rawWidgetId !== null) {
          if (typeof rawWidgetId === "string") {
            if (rawWidgetId.length > MAX_CREATE_THREAD_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `widgetId too large (${rawWidgetId.length} > ${MAX_CREATE_THREAD_CHARS} chars)`,
              };
            }
          } else {
            let serializedWid = "";
            try {
              serializedWid = JSON.stringify(rawWidgetId) ?? "";
            } catch {
              set.status = 403;
              return { success: false, error: "unregistered widget_id" };
            }
            const widLen = Math.max(serializedWid.length, ctObjSpans?.widgetId ?? 0);
            if (widLen > MAX_CREATE_THREAD_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `widgetId too large (${widLen} > ${MAX_CREATE_THREAD_CHARS} chars)`,
              };
            }
          }
        }
        const createThreadExtraErr = checkUnknownFieldsLimit(
          body,
          CREATE_THREAD_KNOWN_KEYS,
          2000,
          12,
        );
        if (createThreadExtraErr) {
          set.status = 413;
          return { success: false, error: createThreadExtraErr };
        }
        const widgetId = (typeof rawWidgetId === "string" ? rawWidgetId : "").trim();
        let widgetMaster = null;
        try {
          widgetMaster =
            widgetId && widgetId.length <= 100
              ? await getWidget(widgetId)
              : null;
        } catch {
          widgetMaster = null;
        }
        if (!widgetMaster) {
          set.status = 403;
          return { success: false, error: "unregistered widget_id" };
        }
        let threadId: string | null = null;
        try {
          threadId = await createThread(widgetId);
        } catch (err) {
          console.error(
            "[v2/widget/create-thread] createThread failed:",
            redactUpstreamLlmError(err instanceof Error ? err.message : String(err)),
          );
          set.status = 500;
          return { success: false, error: "Failed to create thread" };
        }
        if (!threadId) {
          set.status = 500;
          return { success: false, error: "Failed to create thread" };
        }
        return { success: true, threadId, thread_id: threadId };
      },
      {
        body: t.Optional(t.Any()),
        detail: {
          tags: ["API"],
          description: "Allocate a new persisted thread id",
        },
      },
    );

    // ──────────────────────────────────────────────────────────────────
    // POST /v2/ask  — LLM stream with persistent history
    // ──────────────────────────────────────────────────────────────────
    app.post(
      "/ask",
      async ({ body, set, request }: any) => {
        const MAX_MESSAGE_CHARS = 4000;
        if (
          body !== undefined &&
          body !== null &&
          (typeof body !== "object" || Array.isArray(body))
        ) {
          let rawBody = "";
          try {
            rawBody = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
          } catch {
            set.status = 403;
            return {
              success: false,
              error:
                "unregistered widget_id — register it via /v2/admin/widgets/upsert first",
            };
          }
          if (rawBody.length > MAX_MESSAGE_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `message too long (${rawBody.length} > ${MAX_MESSAGE_CHARS} chars)`,
            };
          }
          set.status = 403;
          return {
            success: false,
            error:
              "unregistered widget_id — register it via /v2/admin/widgets/upsert first",
          };
        }

        const rawObjSpans =
          body && typeof body === "object"
            ? ((body as any)[RAW_OBJECT_FIELD_SPANS] as Record<string, number> | undefined)
            : undefined;

        const rawWidgetId = body?.widgetId;
        if (rawWidgetId !== undefined && rawWidgetId !== null) {
          if (typeof rawWidgetId === "string") {
            if (rawWidgetId.length > MAX_MESSAGE_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `widgetId too large (${rawWidgetId.length} > ${MAX_MESSAGE_CHARS} chars)`,
              };
            }
          } else {
            let serializedWid = "";
            try {
              serializedWid = JSON.stringify(rawWidgetId) ?? "";
            } catch {
              set.status = 403;
              return {
                success: false,
                error:
                  "unregistered widget_id — register it via /v2/admin/widgets/upsert first",
              };
            }
            const widLen = Math.max(serializedWid.length, rawObjSpans?.widgetId ?? 0);
            if (widLen > MAX_MESSAGE_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `widgetId too large (${widLen} > ${MAX_MESSAGE_CHARS} chars)`,
              };
            }
          }
        }
        const widgetId: string = (typeof rawWidgetId === "string" ? rawWidgetId : "").trim();
        const rawMessage = body?.message;
        let userMessage = "";
        let hasNonStringMessage = false;
        const rawThreadId = body?.threadId;
        let threadId = "";

        // ── Guard 1: 요청당 메시지 길이 상한 — 단일 요청 토큰 폭탄 및 비문자열 밀수 방어 ──
        if (typeof rawMessage === "string") {
          userMessage = rawMessage;
          if (userMessage.length > MAX_MESSAGE_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `message too long (${userMessage.length} > ${MAX_MESSAGE_CHARS} chars)`,
            };
          }
        } else if (rawMessage !== undefined && rawMessage !== null) {
          let serializedMsg = "";
          try {
            serializedMsg = JSON.stringify(rawMessage) ?? "";
          } catch {
            set.status = 400;
            return { success: false, error: "malformed message payload" };
          }
          const msgLen = Math.max(serializedMsg.length, rawObjSpans?.message ?? 0);
          if (msgLen > MAX_MESSAGE_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `message too long (${msgLen} > ${MAX_MESSAGE_CHARS} chars)`,
            };
          }
          hasNonStringMessage = true;
        }

        // ── Guard 1b: 보조 필드(threadId, browserInfo, search) 페이로드 스머글링 방어 ──
        const MAX_AUX_CHARS = 2000;
        if (rawThreadId !== undefined && rawThreadId !== null) {
          if (typeof rawThreadId === "string") {
            if (rawThreadId.length > MAX_AUX_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `threadId too large (${rawThreadId.length} > ${MAX_AUX_CHARS} chars)`,
              };
            }
            threadId = rawThreadId.trim();
          } else {
            let raw = "";
            try {
              raw = JSON.stringify(rawThreadId) ?? "";
            } catch {
              set.status = 400;
              return { success: false, error: "malformed threadId payload" };
            }
            const tidLen = Math.max(raw.length, rawObjSpans?.threadId ?? 0);
            if (tidLen > MAX_AUX_CHARS) {
              set.status = 413;
              return {
                success: false,
                error: `threadId too large (${tidLen} > ${MAX_AUX_CHARS} chars)`,
              };
            }
            set.status = 400;
            return { success: false, error: "threadId must be a string" };
          }
        }
        if (body?.browserInfo) {
          let raw = "";
          try {
            raw =
              typeof body.browserInfo === "string"
                ? body.browserInfo
                : JSON.stringify(body.browserInfo);
          } catch {
            set.status = 400;
            return { success: false, error: "malformed browserInfo payload" };
          }
          const biLen =
            typeof body.browserInfo === "string"
              ? raw.length
              : Math.max(raw.length, rawObjSpans?.browserInfo ?? 0);
          if (biLen > MAX_AUX_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `browserInfo too large (${biLen} > ${MAX_AUX_CHARS} chars)`,
            };
          }
        }
        if (body?.search) {
          let raw = "";
          try {
            raw =
              typeof body.search === "string"
                ? body.search
                : JSON.stringify(body.search);
          } catch {
            set.status = 400;
            return { success: false, error: "malformed search payload" };
          }
          const searchLen =
            typeof body.search === "string"
              ? raw.length
              : Math.max(raw.length, rawObjSpans?.search ?? 0);
          if (searchLen > MAX_AUX_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `search options too large (${searchLen} > ${MAX_AUX_CHARS} chars)`,
            };
          }
        }
        if (body?.accessToken !== undefined && body?.accessToken !== null) {
          let rawTok = "";
          try {
            rawTok =
              typeof body.accessToken === "string"
                ? body.accessToken
                : (JSON.stringify(body.accessToken) ?? "");
          } catch {
            set.status = 400;
            return { success: false, error: "malformed accessToken payload" };
          }
          const tokLen =
            typeof body.accessToken === "string"
              ? rawTok.length
              : Math.max(rawTok.length, rawObjSpans?.accessToken ?? 0);
          if (tokLen > MAX_MESSAGE_CHARS) {
            set.status = 413;
            return {
              success: false,
              error: `accessToken too large (${tokLen} > ${MAX_MESSAGE_CHARS} chars)`,
            };
          }
        }
        if (body && typeof body === "object" && !Array.isArray(body)) {
          const askKeys = Object.keys(body);
          if (askKeys.length > 32) {
            set.status = 413;
            return {
              success: false,
              error: `request contains too many fields (${askKeys.length} > 32)`,
            };
          }
          if ((body as any)[IS_FORM_URLENCODED_BODY]) {
            const formExtraErr = checkUnknownFieldsLimit(
              body,
              ASK_KNOWN_KEYS,
              MAX_AUX_CHARS,
              32,
            );
            if (formExtraErr) {
              set.status = 413;
              return {
                success: false,
                error: formExtraErr,
              };
            }
          }
          // Evict unrecognized fields immediately so <1MB padding cannot stay pinned in heap during 60s SSE streams
          for (const k of askKeys) {
            if (!ASK_KNOWN_KEYS.has(k)) {
              delete body[k];
            }
          }
        }

        // ── Guard 2: 등록 위젯 화이트리스트 ──
        // widget master 테이블에 등록된 widget_id 만 /ask 를 호출할 수 있다.
        // 빈/미등록 id 는 거부 — 인증 없는 공개 엔드포인트가 무제한 LLM
        // 비용에 노출되는 것을 막는다. 운영자는 /v2/admin/widgets/upsert 로
        // 위젯을 먼저 등록해야 한다.
        let widgetMaster = null;
        try {
          widgetMaster =
            widgetId && widgetId.length <= 100
              ? await getWidget(widgetId)
              : null;
        } catch {
          widgetMaster = null;
        }
        if (!widgetMaster) {
          set.status = 403;
          return {
            success: false,
            error:
              "unregistered widget_id — register it via /v2/admin/widgets/upsert first",
          };
        }

        // ── Guard 2b: 비문자열/빈/공백/NUL 전용 메시지 차단 (불필요한 DB 행 생성, Postgres 22P05 및 LLM 쿼터 소모 방지) ──
        if (hasNonStringMessage) {
          set.status = 400;
          return {
            success: false,
            error: "message must be a string",
          };
        }
        const maybeWellFormed = (userMessage as unknown as { toWellFormed?: () => string })
          .toWellFormed;
        userMessage = (
          typeof maybeWellFormed === "function"
            ? maybeWellFormed.call(userMessage)
            : userMessage
        ).replace(/\x00+/g, "");
        if (!userMessage.trim()) {
          set.status = 400;
          return {
            success: false,
            error: "message required",
          };
        }

        // ── Guard 2c: 클라이언트 연결 해제 및 LLM 설정 사전 검증 (DB 고아 스레드/메시지 생성 원천 방지) ──
        if (request?.signal?.aborted) {
          set.status = 499;
          return { success: false, error: "Client aborted request." };
        }

        // Instantiate provider BEFORE touching chat_thread / chat_message (reuses warm cached RotatingLLMProvider singleton)
        let provider;
        try {
          if (process.env.OPENROUTER_API_KEYS?.trim()) {
            provider = createRotatingOrConfiguredProvider();
          } else {
            provider = createLLMProvider();
          }
        } catch (err) {
          const msg = redactUpstreamLlmError(
            err instanceof Error ? err.message : String(err),
          );
          set.status = 500;
          return {
            success: false,
            error: `[LLM configuration error] ${msg}`,
          };
        }

        // ── Guard 3: 대화 기록 상한 — 다회차(multi-turn) 토큰 폭탄 방어 ──
        const MAX_HISTORY_MESSAGES = 10;
        const MAX_HISTORY_CHARS = 16000;

        // Make sure we have a thread on file before persisting anything.
        let existingThread = null;
        let createdFreshThread = false;
        if (threadId) {
          existingThread = await getThread(threadId, widgetId);
          if (existingThread) {
            threadId = existingThread.id;
          } else {
            threadId = "";
          }
        }
        if (request?.signal?.aborted) {
          set.status = 499;
          return { success: false, error: "Client aborted request." };
        }
        if (!threadId) {
          const allocated = await createThread(widgetId);
          threadId = allocated ?? "";
          if (threadId) {
            createdFreshThread = true;
          }
        }
        if (request?.signal?.aborted) {
          set.status = 499;
          return { success: false, error: "Client aborted request." };
        }

        // Persist the incoming user message and capture history up to this
        // point. We log the user message first so it shows up in subsequent
        // history fetches even if the LLM call below crashes.
        let persistedUser = false;
        if (threadId && userMessage) {
          const appendRes = await appendMessage(threadId, "user", userMessage);
          persistedUser = appendRes !== false;
        }

        // Optimization: skip redundant DB SELECT RTT on brand-new threads
        // (guaranteed zero prior DB rows even when dbFallbackQueue holds pending turns).
        const rawHistory = !threadId
          ? []
          : createdFreshThread && persistedUser
            ? [
                {
                  id: 1,
                  thread_id: threadId,
                  role: "user" as const,
                  content: userMessage,
                  created_at: new Date().toISOString(),
                },
              ]
            : await listMessages(threadId, MAX_HISTORY_MESSAGES);
        const lastHist = rawHistory[rawHistory.length - 1];
        const history =
          !lastHist || lastHist.role !== "user" || lastHist.content !== userMessage
            ? [
                ...rawHistory,
                {
                  id: 0,
                  thread_id: threadId,
                  role: "user" as const,
                  content: userMessage,
                  created_at: new Date().toISOString(),
                },
              ]
            : rawHistory;

        const candidateHistory = history.slice(-MAX_HISTORY_MESSAGES);
        const boundedHistory: typeof history = [];
        let totalChars = 0;

        for (let i = candidateHistory.length - 1; i >= 0; i--) {
          const msg = candidateHistory[i];
          const len = (msg.content || "").length;
          if (
            boundedHistory.length === 0 ||
            totalChars + len <= MAX_HISTORY_CHARS
          ) {
            boundedHistory.unshift(msg);
            totalChars += len;
          } else {
            break;
          }
        }

        // Prepare context & messages (reuse existingThread to avoid duplicate DB RTT)
        const threadRow = existingThread;
        const rawSystemContent =
          threadRow?.system_prompt?.trim() ||
          widgetMaster?.system_prompt?.trim() ||
          process.env.LLM_SYSTEM_PROMPT ||
          [
            "You are a helpful assistant embedded in a website.",
            "Reply in the user's language.",
            "Keep every answer to 1–2 short sentences. Never use bullet lists, headings, or long explanations unless the user explicitly asks for detail.",
            "If you don't know, say so in one sentence — do not guess.",
          ].join(" ");
        const systemContent = sliceWellFormedUtf16(rawSystemContent, 20000);

        const refText = threadRow?.context_text?.trim();

        const messages: ChatMessage[] = [
          { role: "system", content: systemContent },
          ...(refText
            ? [
                {
                  role: "system" as const,
                  content:
                    "다음은 이 세션 전용 참고 자료입니다. " +
                    "사용자 질문에 답할 때 이 자료를 최우선 근거로 활용하고, " +
                    "자료에 없는 내용은 추측하지 말고 모른다고 답하세요.\n\n" +
                    "─── 참고 자료 ───\n" +
                    sliceWellFormedUtf16(refText, 20000) +
                    "\n─── 참고 자료 끝 ───",
                },
              ]
            : []),
          ...boundedHistory.map((m) => ({
            role: m.role as any,
            content: m.content,
          })),
        ];

        const maxTokensRaw = Number.parseInt(
          process.env.LLM_MAX_TOKENS ?? "512",
          10,
        );
        const maxTokens = Number.isFinite(maxTokensRaw)
          ? Math.min(4096, Math.max(1, maxTokensRaw))
          : 512;

        // Setup double-wired abort controller with deterministic listener detachment
        const abortController = new AbortController();
        const onRequestAbort = () => abortController.abort();
        let requestAbortAttached = false;
        const detachRequestAbort = () => {
          if (requestAbortAttached && request?.signal) {
            request.signal.removeEventListener("abort", onRequestAbort);
            requestAbortAttached = false;
          }
        };
        if (request?.signal) {
          if (request.signal.aborted) {
            abortController.abort();
          } else {
            request.signal.addEventListener("abort", onRequestAbort, {
              once: true,
            });
            requestAbortAttached = true;
          }
        }

        // Canned reply fallback when no LLM API key is configured
        if (!provider) {
          if (abortController.signal.aborted) {
            detachRequestAbort();
            set.status = 499;
            return { success: false, error: "Client aborted request." };
          }
          set.headers["Content-Type"] = "text/event-stream";
          set.headers["Cache-Control"] = "no-cache, no-transform";
          set.headers["Connection"] = "keep-alive";

          const enc = new TextEncoder();
          const fallback = pickReply(userMessage);
          const stream = new ReadableStream({
            async start(controller) {
              const enqueueSafe = (chunk: Uint8Array): boolean => {
                try {
                  controller.enqueue(chunk);
                  return true;
                } catch {
                  abortController.abort();
                  return false;
                }
              };
              try {
                for (const tk of chunkText(fallback)) {
                  if (abortController.signal.aborted) break;
                  const safe = tk
                    .replace(/%/g, "%25")
                    .replace(/ /g, "%20")
                    .replace(/\n/g, "%0a")
                    .replace(/\r/g, "%0d");
                  if (!enqueueSafe(enc.encode(`data: ${safe}\n\n`))) break;
                  await sleep(40);
                }
              } finally {
                detachRequestAbort();
                if (threadId && fallback.trim()) {
                  try {
                    await appendMessage(threadId, "assistant", fallback);
                  } catch (e: any) {
                    console.error(
                      "[v2/ask] persist assistant failed (demo mode):",
                      redactUpstreamLlmError(e?.message || e),
                    );
                  }
                }
                if (!abortController.signal.aborted) {
                  enqueueSafe(enc.encode(`data: [DONE]\n\n`));
                }
                try {
                  controller.close();
                } catch {
                  /* already closed or cancelled */
                }
              }
            },
            cancel(reason) {
              console.log("[v2/ask] Client disconnected (demo mode), cancelling stream:", reason);
              abortController.abort(reason);
              detachRequestAbort();
            },
          });
          return new Response(stream);
        }

        // ── PRE-STREAM ERROR BOUNDARY ────────────────────────────────────
        // Execute handshake & key reservation BEFORE committing 200 SSE headers!
        let handshakeResult: any = null;
        if (typeof (provider as any).preStreamHandshake === "function") {
          try {
            handshakeResult = await (provider as any).preStreamHandshake(
              { messages, maxTokens },
              abortController.signal,
            );
          } catch (err: any) {
            detachRequestAbort();
            console.warn(
              "[v2/ask] Pre-stream handshake failed:",
              redactUpstreamLlmError(err?.message),
            );

            // 1. Upstream Provider / Model Outage
            // Check FIRST so it is not shadowed by generic 503 checks
            if (
              err?.code === "UPSTREAM_MODEL_OUTAGE" ||
              err?.name === "UpstreamProviderOutageError"
            ) {
              set.status = 503;
              return {
                success: false,
                error:
                  redactUpstreamLlmError(err?.message) ||
                  "Upstream AI model is currently unavailable.",
                code: "UPSTREAM_MODEL_OUTAGE",
              };
            }

            // 2. All Keys Rate Limited
            // Returns HTTP 429 with explicit Retry-After header
            if (
              err?.code === "ALL_KEYS_RATE_LIMITED" ||
              err?.statusCode === 429 ||
              err?.status === 429 ||
              err?.name === "AllKeysRateLimitedError"
            ) {
              set.status = 429;
              const retryAfter = err?.retryAfterSeconds ?? 5;
              set.headers["Retry-After"] = String(retryAfter);
              return {
                success: false,
                error: "All AI channels are currently busy. Please wait a moment.",
                code: "ALL_KEYS_RATE_LIMITED",
              };
            }

            // 3. All Accounts Exhausted (credit balance exhaustion)
            // Strictly check error code/name - DO NOT catch generic 503s!
            if (
              err?.code === "ALL_ACCOUNTS_EXHAUSTED" ||
              err?.name === "AllAccountsExhaustedError"
            ) {
              set.status = 503;
              return {
                success: false,
                error:
                  "Service temporarily unavailable due to upstream provider credit exhaustion.",
                code: "ALL_ACCOUNTS_EXHAUSTED",
              };
            }

            // 4. Failover Exhausted
            // Clean 503 response when retry loop exhausted across candidate keys
            if (
              err?.code === "FAILOVER_EXHAUSTED" ||
              err?.name === "FailoverExhaustedError"
            ) {
              set.status = 503;
              return {
                success: false,
                error:
                  "Service temporarily unavailable. Handshake failed across all available keys.",
                code: "FAILOVER_EXHAUSTED",
              };
            }

            // 4b. Server Deadline / Upstream Handshake Timeout
            if (
              !request?.signal?.aborted &&
              (err?.code === "DEADLINE_TIMEOUT" ||
                err?.statusCode === 504 ||
                err?.name === "TimeoutError")
            ) {
              set.status = 504;
              return {
                success: false,
                error:
                  redactUpstreamLlmError(err?.message) ||
                  "Upstream AI connection timed out.",
                code: "DEADLINE_TIMEOUT",
              };
            }

            // 5. Client Abort / Disconnect
            if (
              err?.name === "AbortError" ||
              abortController.signal.aborted ||
              err?.statusCode === 499 ||
              err?.code === "CLIENT_ABORTED"
            ) {
              set.status = 499;
              return { success: false, error: "Client aborted request." };
            }

            // 6. Upstream Non-Retryable Client Rejection (e.g., 400 / 413 context overflow)
            if (err?.code === "UPSTREAM_CLIENT_ERROR") {
              set.status = err?.statusCode === 413 ? 413 : 502;
              return {
                success: false,
                error:
                  redactUpstreamLlmError(err?.message) ||
                  "Upstream AI provider rejected the request payload.",
                code: "UPSTREAM_CLIENT_ERROR",
              };
            }

            // 7. Generic Internal Fallback
            set.status = 500;
            return {
              success: false,
              error:
                redactUpstreamLlmError(err?.message) ||
                "Failed to establish AI upstream connection.",
              code: "HANDSHAKE_FAILED",
            };
          }
        }

        // ── COMMIT HTTP 200 SSE STREAM ──────────────────────────────────
        if (abortController.signal.aborted) {
          detachRequestAbort();
          if (handshakeResult) {
            await Promise.resolve(handshakeResult.cleanupAttempt?.()).catch(() => {});
            void handshakeResult.response?.body?.cancel?.().catch(() => {});
          }
          set.status = 499;
          return { success: false, error: "Client aborted request." };
        }
        let streamEntered = false;
        try {
          set.headers = set.headers || {};
          set.headers["Content-Type"] = "text/event-stream";
          set.headers["Cache-Control"] = "no-cache, no-transform";
          set.headers["Connection"] = "keep-alive";

          const enc = new TextEncoder();
          const sendChunk = (controller: any, text: string) => {
            const safe = text
              .replace(/%/g, "%25")
              .replace(/ /g, "%20")
              .replace(/\n/g, "%0a")
              .replace(/\r/g, "%0d");
            try {
              controller.enqueue(enc.encode(`data: ${safe}\n\n`));
            } catch {
              abortController.abort();
            }
          };

          const MAX_ASSISTANT_RESPONSE_CHARS = 100_000;
          let assistantBuffer = "";
          const stream = new ReadableStream({
            async start(controller) {
              streamEntered = true;
              try {
                const tokenStream: AsyncIterable<string> = handshakeResult
                  ? (provider as any).streamFromHandshake(
                      handshakeResult,
                      abortController.signal,
                    )
                  : provider.stream(
                      { messages, maxTokens },
                      abortController.signal,
                    );

                for await (const token of tokenStream) {
                  if (abortController.signal.aborted) break;
                  if (assistantBuffer.length < MAX_ASSISTANT_RESPONSE_CHARS) {
                    const remain =
                      MAX_ASSISTANT_RESPONSE_CHARS - assistantBuffer.length;
                    assistantBuffer +=
                      token.length <= remain
                        ? token
                        : sliceWellFormedUtf16(token, remain);
                  }
                  sendChunk(controller, token);
                }
              } catch (err: any) {
                if (!abortController.signal.aborted) {
                  const msg = redactUpstreamLlmError(
                    err instanceof Error ? err.message : String(err),
                  );
                  sendChunk(controller, `\n[LLM error] ${msg}`);
                }
              } finally {
                detachRequestAbort();
                if (threadId && assistantBuffer.trim()) {
                  try {
                    await appendMessage(threadId, "assistant", assistantBuffer);
                  } catch (e: any) {
                    console.error(
                      "[v2/ask] persist assistant failed:",
                      redactUpstreamLlmError(e?.message || e),
                    );
                  }
                }
                if (!abortController.signal.aborted) {
                  try {
                    controller.enqueue(enc.encode(`data: [DONE]\n\n`));
                  } catch {
                    /* stream already closed */
                  }
                }
                try {
                  controller.close();
                } catch {
                  /* already closed or cancelled */
                }
              }
            },
            cancel(reason) {
              console.log("[v2/ask] Client disconnected, cancelling stream:", reason);
              abortController.abort(reason);
              detachRequestAbort();
            },
          });

          return new Response(stream);
        } catch (setupErr) {
          detachRequestAbort();
          if (!streamEntered && handshakeResult) {
            await Promise.resolve(handshakeResult.cleanupAttempt?.()).catch(() => {});
            void handshakeResult.response?.body?.cancel?.().catch(() => {});
            try {
              const iter = (provider as any).streamFromHandshake?.(
                handshakeResult,
                AbortSignal.abort(),
              );
              await iter?.[Symbol.asyncIterator]?.().next?.().catch(() => {});
            } catch {
              /* noop */
            }
          }
          throw setupErr;
        }
      },
      {
        body: t.Optional(t.Any()),
        detail: {
          tags: ["API"],
          description: "Stream a chat reply (SSE) + persist both turns",
        },
      },
    );

    // ──────────────────────────────────────────────────────────────────
    // POST /v2/admin/threads — list sessions for a widget
    // POST /v2/admin/messages — list messages for one thread
    //
    // Read-only sessions panel for the dev playground. UUID-based
    // identification only; do not surface in production hosts until a
    // proper admin auth layer is added.
    // ──────────────────────────────────────────────────────────────────
    /**
     * Returns both registered widgets (widget master rows) and unregistered
     * widget_ids that exist only as activity in chat_thread, so the admin
     * panel can show everything in one list with a `registered` flag.
     */
    app.post(
      "/admin/widgets",
      async ({ headers, set }: { headers: AdminHeaders; set: any }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const [registered, byActivity] = await Promise.all([
          listWidgetsRegistered(),
          listWidgetsByActivity(),
        ]);

        const registeredMap = new Map<string, WidgetRow>();
        for (const w of registered) registeredMap.set(w.id, w);

        const activityMap = new Map<string, (typeof byActivity)[number]>();
        for (const w of byActivity) activityMap.set(w.widget_id, w);

        const ids = new Set<string>([
          ...registeredMap.keys(),
          ...activityMap.keys(),
        ]);

        const widgets = Array.from(ids).map((id) => {
          const reg = registeredMap.get(id);
          const act = activityMap.get(id);
          return {
            widget_id: id,
            registered: !!reg,
            name: reg?.name ?? null,
            theme: reg?.theme ?? null,
            description: reg?.description ?? null,
            welcome_message: reg?.welcome_message ?? null,
            system_prompt: reg?.system_prompt ?? null,
            suggested_questions: reg?.suggested_questions ?? null,
            icon_url:
              reg?.icon_url && isValidWidgetIconUrl(reg.icon_url)
                ? reg.icon_url.trim()
                : null,
            chat_bubble_size:
              reg?.chat_bubble_size && isValidWidgetBubbleSize(reg.chat_bubble_size)
                ? reg.chat_bubble_size.trim()
                : null,
            thread_count: act?.thread_count ?? 0,
            latest_updated_at:
              act?.latest_updated_at ??
              reg?.updated_at ??
              new Date(0).toISOString(),
          };
        });

        // Newest activity (or creation) first.
        widgets.sort((a, b) =>
          b.latest_updated_at.localeCompare(a.latest_updated_at),
        );

        return { success: true, widgets };
      },
      {
        detail: {
          tags: ["API"],
          description: "Widget master rows + chat_thread activity",
        },
      },
    );

    app.post(
      "/admin/widgets/upsert",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: any;
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const id = (body?.id ?? "").trim();
        if (!id) {
          set.status = 400;
          return { success: false, error: "id required" };
        }
        if (id.length > MAX_WIDGET_ID_CHARS || /[\x00-\x1f\x7f]/.test(id)) {
          set.status = 400;
          return {
            success: false,
            error:
              id.length > MAX_WIDGET_ID_CHARS
                ? `id exceeds maximum length of ${MAX_WIDGET_ID_CHARS} characters`
                : "invalid id (control characters prohibited)",
          };
        }
        if (
          typeof body?.name === "string" &&
          (body.name.length > 200 || body.name.includes("\x00"))
        ) {
          set.status = 400;
          return {
            success: false,
            error: body.name.includes("\x00")
              ? "invalid name (null bytes prohibited)"
              : "name exceeds maximum length of 200 characters",
          };
        }
        if (
          typeof body?.theme === "string" &&
          (body.theme.length > 64 || /[\x00-\x1f\x7f]/.test(body.theme))
        ) {
          set.status = 400;
          return {
            success: false,
            error: "invalid theme (must be <= 64 characters without control chars)",
          };
        }
        if (
          typeof body?.description === "string" &&
          (body.description.length > 1000 || body.description.includes("\x00"))
        ) {
          set.status = 400;
          return {
            success: false,
            error: body.description.includes("\x00")
              ? "invalid description (null bytes prohibited)"
              : "description exceeds maximum length of 1000 characters",
          };
        }
        if (
          typeof body?.welcome_message === "string" &&
          (body.welcome_message.length > 2000 || body.welcome_message.includes("\x00"))
        ) {
          set.status = 400;
          return {
            success: false,
            error: body.welcome_message.includes("\x00")
              ? "invalid welcome_message (null bytes prohibited)"
              : "welcome_message exceeds maximum length of 2000 characters",
          };
        }
        if (
          typeof body?.system_prompt === "string" &&
          (body.system_prompt.length > 20000 || body.system_prompt.includes("\x00"))
        ) {
          set.status = 400;
          return {
            success: false,
            error: body.system_prompt.includes("\x00")
              ? "invalid system_prompt (null bytes prohibited)"
              : "system_prompt exceeds maximum length of 20000 characters",
          };
        }
        if (Array.isArray(body?.suggested_questions)) {
          if (body.suggested_questions.length > 20) {
            set.status = 400;
            return {
              success: false,
              error: "suggested_questions exceeds maximum of 20 items",
            };
          }
          if (
            body.suggested_questions.some(
              (q: unknown) =>
                typeof q !== "string" || q.length > 300 || q.includes("\x00"),
            )
          ) {
            set.status = 400;
            return {
              success: false,
              error:
                "suggested_questions item invalid (must be <= 300 chars without null bytes)",
            };
          }
        }
        if (typeof body?.icon_url === "string") {
          const trimmedIconUrl = body.icon_url.trim();
          if (trimmedIconUrl.length > 0 && !isValidWidgetIconUrl(trimmedIconUrl)) {
            set.status = 400;
            return {
              success: false,
              error: "invalid icon_url (must be http(s):// or relative / path)",
            };
          }
        }
        if (typeof body?.chat_bubble_size === "string") {
          const trimmedBubbleSize = body.chat_bubble_size.trim();
          if (
            trimmedBubbleSize.length > 0 &&
            !isValidWidgetBubbleSize(trimmedBubbleSize)
          ) {
            set.status = 400;
            return {
              success: false,
              error:
                "invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')",
            };
          }
        }
        const result = await upsertWidget({
          id,
          name: typeof body?.name === "string" ? body.name : undefined,
          theme: typeof body?.theme === "string" ? body.theme : undefined,
          description:
            typeof body?.description === "string" ? body.description : undefined,
          welcome_message:
            typeof body?.welcome_message === "string"
              ? body.welcome_message
              : undefined,
          system_prompt: body?.system_prompt,
          suggested_questions: Array.isArray(body?.suggested_questions)
            ? body.suggested_questions
            : undefined,
          icon_url: body?.icon_url,
          chat_bubble_size: body?.chat_bubble_size,
        });
        if (!result.row) {
          set.status =
            result.error?.startsWith("invalid ") ||
            result.error?.includes("required") ||
            result.error?.includes("maximum length")
              ? 400
              : 500;
        }
        return {
          success: !!result.row,
          widget: result.row,
          error:
            result.error !== undefined
              ? redactUpstreamLlmError(result.error)
              : undefined,
        };
      },
      {
        body: t.Object({
          id: t.String(),
          name: t.Optional(t.Union([t.String(), t.Null()])),
          theme: t.Optional(t.Union([t.String(), t.Null()])),
          description: t.Optional(t.Union([t.String(), t.Null()])),
          welcome_message: t.Optional(t.Union([t.String(), t.Null()])),
          system_prompt: t.Optional(t.Union([t.String(), t.Null()])),
          suggested_questions: t.Optional(
            t.Union([t.Array(t.String()), t.Null()]),
          ),
          icon_url: t.Optional(t.Union([t.String(), t.Null()])),
          chat_bubble_size: t.Optional(t.Union([t.String(), t.Null()])),
        }),
        detail: { tags: ["API"], description: "Create or update a widget" },
      },
    );

    /**
     * POST /v2/admin/db/migrate
     *
     * Applies every supabase/migrations/*.sql file that isn't already
     * recorded in public._migration_history (in lexicographic order).
     * Each file is executed atomically; on the first failure we stop and
     * return what succeeded plus the failing entry.
     *
     * Auth: pass the shared secret via the `X-Admin-Token` header
     * matching the ADMIN_TOKEN env var. If ADMIN_TOKEN is unset the
     * endpoint refuses to run (fail-closed).
     *
     * Body (all optional):
     *   { dryRun?: boolean }  — only report what would run; doesn't mutate
     */
    app.post(
      "/admin/db/migrate",
      async ({
        headers,
        body,
        set,
      }: {
        headers: Record<string, string | undefined>;
        body: { dryRun?: boolean } | undefined;
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;

        if (body !== undefined) {
          if (body === null || typeof body !== "object" || Array.isArray(body)) {
            set.status = 400;
            return { success: false, error: "request body must be a JSON object" };
          }
          const unknownKeys = Object.keys(body).filter((k) => k !== "dryRun");
          if (unknownKeys.length > 0) {
            set.status = 400;
            return {
              success: false,
              error: `unknown field '${unknownKeys[0]}' in /v2/admin/db/migrate (use 'dryRun')`,
            };
          }
          if (
            body.dryRun !== undefined &&
            typeof body.dryRun !== "boolean"
          ) {
            set.status = 400;
            return { success: false, error: "dryRun must be a boolean" };
          }
        }

        try {
          // Read history (with single bounded retry on transient 429)
          let appliedRows: any = null;
          let histErr: any = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            const res = await (supabaseClient as any)
              .from("_migration_history")
              .select("name");
            appliedRows = res.data;
            histErr = attachPostgrestHttpMeta(res.error, res.status, res.statusText);
            if (!histErr || attempt > 0 || !is429OrQuotaError(histErr)) break;
            await sleep(40 + Math.floor(Math.random() * 80));
          }
          if (histErr) {
            set.status = 500;
            return {
              success: false,
              error: `read history failed: ${redactUpstreamLlmError(histErr.message)}`,
            };
          }
          const appliedSet = new Set(
            ((appliedRows as { name: string }[]) ?? []).map((r) => r.name),
          );
          const pending = MIGRATIONS.filter((m) => !appliedSet.has(m.name));

          if (body?.dryRun) {
            return {
              success: true,
              dryRun: true,
              applied: appliedRows ?? [],
              pending: pending.map((m) => m.name),
            };
          }

          const results: { name: string; ok: boolean; error?: string }[] = [];
          for (const m of pending) {
            const { error: execErr } = await supabaseClient.rpc(
              "admin_exec_sql" as never,
              { sql: m.content } as never,
            );
            if (execErr) {
              results.push({
                name: m.name,
                ok: false,
                error: redactUpstreamLlmError(execErr.message),
              });
              break;
            }
            const { error: trackErr } = await (supabaseClient as any)
              .from("_migration_history")
              .upsert({ name: m.name }, { onConflict: "name" });
            if (trackErr) {
              results.push({
                name: m.name,
                ok: false,
                error: `applied but history insert failed: ${redactUpstreamLlmError(trackErr.message)}`,
              });
              break;
            }
            results.push({ name: m.name, ok: true });
          }

          const allOk = results.every((r) => r.ok);
          const pendingNotRun = pending.slice(results.length).map((m) => m.name);
          if (!allOk) {
            set.status = 500;
          }
          return {
            success: allOk,
            ran: results,
            remaining: pendingNotRun,
            totalPending: pending.length,
          };
        } catch (err: any) {
          set.status = 500;
          return {
            success: false,
            error: redactUpstreamLlmError(
              err instanceof Error ? err.message : String(err),
            ),
          };
        }
      },
      {
        body: t.Optional(t.Any()),
        detail: {
          tags: ["API"],
          description: "Auto-apply pending Supabase migrations",
        },
      },
    );

    /**
     * POST /v2/admin/widgets/upload-icon
     *
     * Multipart upload — accepts a single image file under `file` plus
     * the target `widgetId`. Stores the object under
     *   widget-icons/<widgetId>/<timestamp>-<random>.<ext>
     * and returns its public URL. The caller is expected to follow up
     * with /admin/widgets/upsert{ icon_url } to persist the link.
     *
     * Service-role client (SUPABASE_SERVICE_KEY) is used so the upload
     * bypasses RLS. The bucket itself is public-read.
     */
    app.post(
      "/admin/widgets/upload-icon",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: { widgetId: string; file: File };
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const widgetId = (body?.widgetId ?? "").trim();
        const file = body?.file;
        if (!widgetId) {
          set.status = 400;
          return { success: false, error: "widgetId required" };
        }
        if (
          widgetId.length > MAX_WIDGET_ID_CHARS ||
          /[\x00-\x1f\x7f]/.test(widgetId)
        ) {
          set.status = 400;
          return {
            success: false,
            error:
              widgetId.length > MAX_WIDGET_ID_CHARS
                ? `widgetId exceeds maximum length of ${MAX_WIDGET_ID_CHARS} characters`
                : "invalid widgetId (control characters prohibited)",
          };
        }
        if (!file) {
          set.status = 400;
          return { success: false, error: "file required" };
        }
        const ALLOWED_MIME: Record<string, string> = {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/webp": "webp",
          "image/gif": "gif",
        };
        const mime = (file.type ?? "").toLowerCase().trim();
        const ext = Object.prototype.hasOwnProperty.call(ALLOWED_MIME, mime)
          ? ALLOWED_MIME[mime]
          : undefined;
        if (!ext) {
          set.status = 400;
          return {
            success: false,
            error: "Only PNG, JPEG, WEBP, and GIF images are permitted",
          };
        }
        // Hard cap to avoid abuse — anything past 2 MiB likely needs a
        // CDN-resized variant anyway.
        const MAX = 2 * 1024 * 1024;
        if (file.size > MAX) {
          set.status = 413;
          return { success: false, error: `file too large (>${MAX} bytes)` };
        }

        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const detectedMime = detectImageMime(bytes);
        if (!detectedMime || detectedMime !== mime) {
          set.status = 400;
          return {
            success: false,
            error: "Invalid or spoofed image binary signature",
          };
        }

        const safeWid = widgetId.replace(/[^a-zA-Z0-9_-]/g, "_");
        const rand = Math.random().toString(36).slice(2, 8);
        const path = `${safeWid}/${Date.now()}-${rand}.${ext}`;

        try {
          const { error } = await supabaseClient.storage
            .from("widget-icons")
            .upload(path, bytes, {
              contentType: detectedMime,
              upsert: false,
            });
          if (error) {
            console.error(
              "[upload-icon] failed:",
              redactUpstreamLlmError(error.message),
            );
            set.status = 502;
            return {
              success: false,
              error: redactUpstreamLlmError(error.message),
            };
          }
          const { data } = supabaseClient.storage
            .from("widget-icons")
            .getPublicUrl(path);
          return { success: true, icon_url: data.publicUrl, path };
        } catch (err: any) {
          set.status = 500;
          return {
            success: false,
            error: redactUpstreamLlmError(
              err instanceof Error ? err.message : String(err),
            ),
          };
        }
      },
      {
        body: t.Object({
          widgetId: t.String(),
          file: t.File(),
        }),
        detail: { tags: ["API"], description: "Upload a launcher icon" },
      },
    );

    app.post(
      "/admin/widgets/delete",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: { id?: string };
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const id = (body?.id ?? "").trim();
        if (!id || id.length > MAX_WIDGET_ID_CHARS || /[\x00-\x1f\x7f]/.test(id)) {
          set.status = 400;
          return {
            success: false,
            error: !id
              ? "id required"
              : `invalid id (must be 1..${MAX_WIDGET_ID_CHARS} chars without control chars)`,
          };
        }
        const ok = await deleteWidget(id);
        if (!ok) {
          set.status = 500;
        }
        return { success: ok };
      },
      {
        body: t.Object({ id: t.String() }),
        detail: { tags: ["API"], description: "Soft-delete a widget" },
      },
    );

    app.post(
      "/admin/threads",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: { widgetId?: string };
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const widgetId = body?.widgetId?.trim() ?? "";
        if (!widgetId) return { success: false, threads: [] };
        if (
          widgetId.length > MAX_WIDGET_ID_CHARS ||
          /[\x00-\x1f\x7f]/.test(widgetId)
        ) {
          set.status = 400;
          return {
            success: false,
            error: `invalid widgetId (must be <= ${MAX_WIDGET_ID_CHARS} chars without control chars)`,
            threads: [],
          };
        }
        const threads = await listThreads(widgetId);
        return { success: true, threads };
      },
      {
        body: t.Object({ widgetId: t.Optional(t.Union([t.String(), t.Null()])) }),
        detail: { tags: ["API"], description: "Sessions for a widget" },
      },
    );

    /**
     * POST /v2/admin/threads/update
     *
     * Patch the prompt-tuning fields on a single thread. Used by the
     * playground "tune this session" form. Fields you don't pass are
     * left alone (so the title rename + this can co-exist). Pass empty
     * strings to clear back to "inherit / no extra context".
     */
    app.post(
      "/admin/threads/update",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: {
          widgetId?: string;
          threadId?: string;
          system_prompt?: string | null;
          context_text?: string | null;
        };
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const widgetId = body?.widgetId?.trim() ?? "";
        const threadId = body?.threadId?.trim() ?? "";
        if (!widgetId || !threadId) {
          set.status = 400;
          return {
            success: false,
            error: "widgetId+threadId required",
            reason: "widgetId+threadId required",
          };
        }
        if (
          widgetId.length > MAX_WIDGET_ID_CHARS ||
          threadId.length > MAX_WIDGET_ID_CHARS ||
          /[\x00-\x1f\x7f]/.test(widgetId) ||
          /[\x00-\x1f\x7f]/.test(threadId)
        ) {
          set.status = 400;
          return {
            success: false,
            error: `widgetId and threadId must be <= ${MAX_WIDGET_ID_CHARS} characters without control chars`,
          };
        }
        if (
          typeof body?.system_prompt === "string" &&
          (body.system_prompt.length > 20000 || body.system_prompt.includes("\x00"))
        ) {
          set.status = 400;
          return {
            success: false,
            error: body.system_prompt.includes("\x00")
              ? "invalid system_prompt (null bytes prohibited)"
              : "system_prompt exceeds maximum length of 20000 characters",
          };
        }
        if (
          typeof body?.context_text === "string" &&
          (body.context_text.length > 20000 || body.context_text.includes("\x00"))
        ) {
          set.status = 400;
          return {
            success: false,
            error: body.context_text.includes("\x00")
              ? "invalid context_text (null bytes prohibited)"
              : "context_text exceeds maximum length of 20000 characters",
          };
        }
        const ok = await updateThreadPrompt(threadId, widgetId, {
          system_prompt: body.system_prompt,
          context_text: body.context_text,
        });
        if (!ok) {
          set.status = 500;
        }
        return { success: ok };
      },
      {
        body: t.Object({
          widgetId: t.String(),
          threadId: t.String(),
          system_prompt: t.Optional(t.Union([t.String(), t.Null()])),
          context_text: t.Optional(t.Union([t.String(), t.Null()])),
        }),
        detail: {
          tags: ["API"],
          description: "Tune a session's system_prompt + context_text",
        },
      },
    );

    /**
     * POST /v2/admin/threads/rename
     *
     * Set or clear the human-readable title shown in the admin sessions
     * panel. Pass an empty string (or omit `title`) to revert to "untitled".
     * widgetId is required so a leaked thread UUID can't be relabeled
     * by another tenant.
     */
    app.post(
      "/admin/threads/rename",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: { widgetId?: string; threadId?: string; title?: string | null };
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const widgetId = body?.widgetId?.trim() ?? "";
        const threadId = body?.threadId?.trim() ?? "";
        if (!widgetId || !threadId) {
          set.status = 400;
          return {
            success: false,
            error: "widgetId+threadId required",
            reason: "widgetId+threadId required",
          };
        }
        if (
          widgetId.length > MAX_WIDGET_ID_CHARS ||
          threadId.length > MAX_WIDGET_ID_CHARS ||
          /[\x00-\x1f\x7f]/.test(widgetId) ||
          /[\x00-\x1f\x7f]/.test(threadId)
        ) {
          set.status = 400;
          return {
            success: false,
            error: `widgetId and threadId must be <= ${MAX_WIDGET_ID_CHARS} characters without control chars`,
          };
        }
        if (
          typeof body?.title === "string" &&
          (body.title.length > 200 || /[\x00-\x1f\x7f]/.test(body.title))
        ) {
          set.status = 400;
          return {
            success: false,
            error: "invalid title (must be <= 200 characters without control chars)",
          };
        }
        const ok = await renameThread(
          threadId,
          widgetId,
          (body?.title ?? null) as string | null,
        );
        if (!ok) {
          set.status = 500;
        }
        return { success: ok };
      },
      {
        body: t.Object({
          widgetId: t.String(),
          threadId: t.String(),
          title: t.Optional(t.Union([t.String(), t.Null()])),
        }),
        detail: { tags: ["API"], description: "Rename a session" },
      },
    );

    app.post(
      "/admin/messages",
      async ({
        headers,
        body,
        set,
      }: {
        headers: AdminHeaders;
        body: { widgetId?: string; threadId?: string };
        set: any;
      }) => {
        const deny = requireAdmin(headers, set);
        if (deny) return deny;
        const widgetId = body?.widgetId?.trim() ?? "";
        const threadId = body?.threadId?.trim() ?? "";
        if (!widgetId || !threadId) {
          return { success: false, messages: [] };
        }
        if (
          widgetId.length > MAX_WIDGET_ID_CHARS ||
          threadId.length > MAX_WIDGET_ID_CHARS ||
          /[\x00-\x1f\x7f]/.test(widgetId) ||
          /[\x00-\x1f\x7f]/.test(threadId)
        ) {
          set.status = 400;
          return {
            success: false,
            error: `widgetId and threadId must be <= ${MAX_WIDGET_ID_CHARS} characters without control chars`,
            messages: [],
          };
        }
        const thread = await getThread(threadId, widgetId);
        if (!thread) return { success: false, messages: [] };
        const rows = await listMessages(threadId, 500);
        return {
          success: true,
          thread: {
            id: thread.id,
            widget_id: thread.widget_id,
            created_at: thread.created_at,
            updated_at: thread.updated_at,
          },
          messages: rows.map((r) => ({
            role: r.role,
            content: r.content,
            created_at: r.created_at,
          })),
        };
      },
      {
        body: t.Object({
          widgetId: t.Optional(t.Union([t.String(), t.Null()])),
          threadId: t.Optional(t.Union([t.String(), t.Null()])),
        }),
        detail: { tags: ["API"], description: "Messages for a thread" },
      },
    );

    return app;
  });
};

/**
 * Build the `widget` block of the /v2/widget/view payload.
 *
 * When a master row exists we use those fields; missing fields and the
 * unregistered case both fall through to a single hardcoded default so
 * old embedded sites keep working.
 */
export function renderPersona(master: WidgetRow | null, widgetId: string) {
  const DEFAULT_NAME = "AI 도우미";
  const DEFAULT_THEME = "noir";
  const DEFAULT_DESCRIPTION = "온라인 · 보통 몇 초 안에 답해요";
  const DEFAULT_WELCOME = "안녕하세요! 무엇이든 편하게 물어봐 주세요.";
  const DEFAULT_QUESTIONS = [
    "어떤 기능을 쓸 수 있나요?",
    "지금 인기 있는 추천을 알려주세요",
    "방금 답변, 좀 더 자세히 설명해주세요",
    "다른 예시도 보여주세요",
  ];

  return {
    name: master?.name?.trim() || DEFAULT_NAME,
    theme: master?.theme || DEFAULT_THEME,
    animation_theme: null,
    welcome_message: master?.welcome_message?.trim() || DEFAULT_WELCOME,
    description: master?.description?.trim() || DEFAULT_DESCRIPTION,
    questions:
      master && master.suggested_questions.length > 0
        ? master.suggested_questions
        : DEFAULT_QUESTIONS,
    widget_message_title: null,
    widget_message_content: null,
    widget_margin_bottom: 24,
    widget_margin_right: 24,
    // Operator-set launcher size (CSS string, e.g. "48px"). NULL lets
    // the widget bundle fall back to its own default. Re-validated on read
    // so legacy/direct-SQL rows cannot serve 100vw clickjacking sizes.
    widget_bubble_size:
      master?.chat_bubble_size && isValidWidgetBubbleSize(master.chat_bubble_size)
        ? master.chat_bubble_size.trim()
        : null,
    widget_auto_open: false,
    payment_type: "",
    font_family: null,
    // Custom launcher icon (the floating bubble). When NULL the widget
    // bundle falls back to its built-in chat-glyph SVG. Re-validated on read
    // so legacy/direct-SQL rows cannot emit javascript:/data:/protocol-relative URLs.
    icon:
      master?.icon_url && isValidWidgetIconUrl(master.icon_url)
        ? master.icon_url.trim()
        : null,
    accept_contact: false,
    avatar_src: null,
    widget_id: widgetId,
  };
}

/* ─── canned-reply fallback (used when LLM_API_KEY is missing) ───────── */

function pickReply(message: string): string {
  if (/안녕|hi|hello/i.test(message)) return "안녕하세요! 무엇을 도와드릴까요?";
  if (/기능|뭐 해|뭐할/.test(message))
    return "텍스트로 자유롭게 질문하시면 답변해 드려요. (지금은 LLM이 연결되지 않은 데모 응답이에요.)";
  if (/추천/.test(message))
    return "어떤 분야의 추천을 원하시나요? 좀 더 구체적으로 알려주시면 더 잘 도와드릴 수 있어요.";
  return `"${sliceWellFormedUtf16(message, 40)}" 에 대해 답변드릴게요. (LLM_API_KEY 미설정 — .env에 키를 추가하면 진짜 LLM 응답으로 전환됩니다.)`;
}

function chunkText(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const len = 2 + Math.floor(Math.random() * 3);
    out.push(text.slice(i, i + len));
    i += len;
  }
  return out;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length < 12) {
    // GIF can be >= 6 bytes, JPEG >= 3 bytes, PNG >= 8 bytes
    if (
      bytes.length >= 8 &&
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
    if (
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    ) {
      return "image/jpeg";
    }
    if (
      bytes.length >= 6 &&
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return "image/gif";
    }
    return null;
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

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF87a / GIF89a: 47 49 46 38 (37|39) 61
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

  // WEBP: "RIFF" .... "WEBP"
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
