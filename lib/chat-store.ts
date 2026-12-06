/**
 * Thin Supabase wrapper for chat thread / message persistence.
 *
 * Backed by the chat_thread + chat_message tables created in
 * supabase/migrations/2026_05_22__chat_history.sql.
 *
 * All access goes through the service-role client (lib/supabase/client.ts)
 * so this module ONLY runs on the server.
 */

import { supabaseUntyped } from "./supabase/client";
import { redactSecrets, sliceWellFormedUtf16, toWellFormedUtf16 } from "./url-guard";

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessageRow {
  id: number;
  thread_id: string;
  role: ChatRole;
  content: string;
  created_at: string;
}

export interface ChatThreadRow {
  id: string;
  widget_id: string;
  is_deleted: boolean;
  created_at: string;
  updated_at: string;
  /** Optional operator-set label. Falls back to UUID prefix in the UI. */
  title: string | null;
  /**
   * Optional thread-level system prompt. When set, overrides the widget's
   * default system_prompt for this session only.
   */
  system_prompt: string | null;
  /**
   * Optional reference knowledge prepended as a 2nd system message at
   * /v2/ask time. Used for per-session RAG-style grounding.
   */
  context_text: string | null;
}

/* ─── threads ──────────────────────────────────────────────────────── */

const MAX_STORE_ID_CHARS = 100;
const OPPORTUNISTIC_DB_DRAIN_BATCH = 10;

function normalizeStoreId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_STORE_ID_CHARS ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

const jitterSleep429 = () =>
  new Promise<void>((resolve) =>
    setTimeout(resolve, 40 + Math.floor(Math.random() * 80)),
  );

export async function createThread(widgetId: string): Promise<string | null> {
  const wid = normalizeStoreId(widgetId);
  if (!wid) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data, error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .insert({ widget_id: wid })
        .select("id")
        .single();
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] createThread failed:",
          redactSecrets(error.message),
        );
        return null;
      }
      return (data as { id: string } | null)?.id ?? null;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] createThread database query failed or skipped:",
        redactSecrets(err?.message || err),
      );
      return null;
    }
  }
  return null;
}

/**
 * Look up a thread strictly scoped to widgetId.
 * widgetId is strictly required to enforce tenant ownership and guarantee
 * no fail-open query drops the tenant ownership filter.
 * Returns null if parameters are invalid or thread does not match.
 */
export async function getThread(
  threadId: string,
  widgetId: string,
): Promise<ChatThreadRow | null> {
  const wid = normalizeStoreId(widgetId);
  const tid = normalizeStoreId(threadId);
  if (!wid || !tid) {
    return null;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data, error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .select("*")
        .eq("id", tid)
        .eq("widget_id", wid)
        .eq("is_deleted", false)
        .maybeSingle();
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] getThread failed:",
          redactSecrets(error.message),
        );
        return null;
      }
      return (data as ChatThreadRow | null) ?? null;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] getThread database query skipped:",
        redactSecrets(err?.message || err),
      );
      return null;
    }
  }
  return null;
}

/**
 * Soft-delete a thread (sets is_deleted = true).
 * widgetId is strictly required to enforce tenant ownership and guarantee
 * no fail-open delete drops the tenant ownership filter.
 * Returns false if parameters are invalid or operation fails.
 */
export async function deleteThread(
  threadId: string,
  widgetId: string,
): Promise<boolean> {
  const wid = normalizeStoreId(widgetId);
  const tid = normalizeStoreId(threadId);
  if (!wid || !tid) {
    return false;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .update({ is_deleted: true })
        .eq("id", tid)
        .eq("widget_id", wid);
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] deleteThread failed:",
          redactSecrets(error.message),
        );
        return false;
      }
      return true;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] deleteThread skipped:",
        redactSecrets(err?.message || err),
      );
      return false;
    }
  }
  return false;
}

/**
 * Compensating rollback for a failed thread creation / initial message persistence saga.
 * Soft-deletes the thread so callers can clean up orphan threads when initial message persistence fails.
 */
export async function rollbackThread(threadId: string): Promise<boolean> {
  const tid = normalizeStoreId(threadId);
  if (!tid) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .update({ is_deleted: true })
        .eq("id", tid);
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] rollbackThread failed:",
          redactSecrets(error.message),
        );
        return false;
      }
      return true;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] rollbackThread skipped:",
        redactSecrets(err?.message || err),
      );
      return false;
    }
  }
  return false;
}

import {
  attachPostgrestHttpMeta,
  executeWithFallback,
  dbFallbackQueue,
  is429OrQuotaError,
  getQueuedMessagesForThread,
  getQueuedMessagesForThreads,
  QUEUED_JOB_PROCESSING_SYM,
  registerDefaultDbHandler,
  type FallbackJob,
} from "./queue/fallback-queue";

function deduplicateProcessingRows(
  dbRows: ChatMessageRow[],
  queuedRows: ChatMessageRow[],
): ChatMessageRow[] {
  if (dbRows.length === 0 || queuedRows.length === 0) return queuedRows;
  const hasProcessing = queuedRows.some(
    (q) => Boolean((q as any)[QUEUED_JOB_PROCESSING_SYM]),
  );
  if (!hasProcessing) return queuedRows;

  const sigKey = (r: ChatMessageRow) =>
    `${r.thread_id}\0${r.role}\0${new Date(r.created_at).getTime()}\0${r.content}`;
  const persistedCounts = new Map<string, number>();
  for (const r of dbRows) {
    const k = sigKey(r);
    persistedCounts.set(k, (persistedCounts.get(k) ?? 0) + 1);
  }
  return queuedRows.filter((q) => {
    if (!(q as any)[QUEUED_JOB_PROCESSING_SYM]) return true;
    const k = sigKey(q);
    const remaining = persistedCounts.get(k) ?? 0;
    if (remaining > 0) {
      persistedCounts.set(k, remaining - 1);
      return false;
    }
    return true;
  });
}

/* ─── messages ─────────────────────────────────────────────────────── */

export async function listMessages(
  threadId: string,
  limit = 50,
): Promise<ChatMessageRow[]> {
  const tid = normalizeStoreId(threadId);
  if (!tid) return [];
  const safeLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), 1000)
      : 50;
  let rows: ChatMessageRow[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Query newest `safeLimit` rows first (DESC) so threads > 50 turns never
      // drop recent messages, then reverse into chronological ascending order.
      const { data, error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_message")
        .select("*")
        .eq("thread_id", tid)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(safeLimit);
      const error = attachPostgrestHttpMeta(rawError, status, statusText);

      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] listMessages failed:",
          redactSecrets(error.message),
        );
      } else if (data) {
        rows = (data as ChatMessageRow[]).slice().reverse();
      }
      break;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] listMessages database query failed or skipped:",
        redactSecrets(err?.message || err),
      );
      break;
    }
  }

  // Merge any pending unpersisted messages in dbFallbackQueue for this thread
  const rawQueuedRows = getQueuedMessagesForThread(tid) as ChatMessageRow[];
  const queuedRows = deduplicateProcessingRows(rows, rawQueuedRows);
  if (queuedRows.length > 0) {
    rows = [...rows, ...queuedRows];
    rows.sort((a, b) => {
      const dt =
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      if (dt !== 0) return dt;
      // Same-millisecond tie-breaker: persisted DB rows (id >= 0) precede queued rows (id < 0),
      // and within each group preserve insertion order.
      const aQueued = a.id < 0;
      const bQueued = b.id < 0;
      if (aQueued !== bQueued) return aQueued ? 1 : -1;
      return aQueued ? Math.abs(a.id) - Math.abs(b.id) : a.id - b.id;
    });
    if (rows.length > safeLimit) {
      rows = rows.slice(-safeLimit);
    }
  }

  return rows;
}

export async function appendMessage(
  threadId: string,
  role: ChatRole,
  content: string,
  options?: {
    allowQueue?: boolean;
    maxRetries?: number;
    idempotencyKey?: string;
  },
): Promise<boolean> {
  const tid = (threadId ?? "").trim();
  if (!tid || tid.length > MAX_STORE_ID_CHARS || /[\x00-\x1f\x7f]/.test(tid)) {
    return false;
  }
  const safeContent = toWellFormedUtf16(String(content ?? "")).replace(/\x00+/g, "");
  if (!safeContent.trim()) {
    return false;
  }

  const allowQueue = options?.allowQueue !== false;
  const maxRetries = options?.maxRetries ?? 3;
  const idempotencyKey =
    options?.idempotencyKey ??
    `${tid}:${role}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;

  try {
    const execRes = await executeWithFallback(
      async () => {
        const { error: rawError, status, statusText } = await supabaseUntyped
          .from("chat_message")
          .insert({ thread_id: tid, role, content: safeContent });
        const error = attachPostgrestHttpMeta(rawError, status, statusText);
        if (error) {
          throw error;
        }
        return true;
      },
      {
        queue: allowQueue ? dbFallbackQueue : undefined,
        fallbackPayload: {
          threadId: tid,
          role,
          content: safeContent,
          createdAt: new Date().toISOString(),
        },
        type: "db_chat_message",
        idempotencyKey,
        maxRetries,
        baseDelayMs: 200,
        maxDelayMs: 5000,
        operationName: "appendMessage",
      },
    );

    if (execRes.queued) {
      console.warn(
        `[chat-store] appendMessage queued due to DB 429 quota (thread: ${threadId})`,
      );
      return true;
    }

    if (execRes.success && allowQueue) {
      if (dbFallbackQueue.hasReadyJobs()) {
        await processDbQueue(undefined, OPPORTUNISTIC_DB_DRAIN_BATCH).catch((drainErr) => {
          console.warn(
            "[chat-store] opportunistic processDbQueue drain warning:",
            redactSecrets(drainErr?.message || drainErr),
          );
        });
      }
      if (dbFallbackQueue.size > 100) {
        dbFallbackQueue.prune();
      }
    }

    return execRes.success;
  } catch (err: any) {
    console.error(
      "[chat-store] appendMessage failed:",
      redactSecrets(err?.message || err),
    );
    return false;
  }
}

function isTransientDbReplayError(err: unknown): boolean {
  if (!err) return false;
  if (is429OrQuotaError(err)) return true;
  if (typeof err === "object") {
    const anyErr = err as Record<string, any>;
    const rawStatus = Number(
      anyErr.status ??
        anyErr.statusCode ??
        anyErr.response?.status ??
        anyErr.response?.statusCode,
    );
    if (Number.isFinite(rawStatus) && (rawStatus >= 500 || rawStatus === 408)) {
      return true;
    }
    const code = String(anyErr.code ?? anyErr.error?.code ?? "").toUpperCase();
    if (
      /^PGRST00[0-3]$/.test(code) ||
      /^08[0-9A-Z]{3}$/.test(code) ||
      /^57P0[1-3]$/.test(code) ||
      code === "53300" ||
      code === "ETIMEDOUT" ||
      code === "ECONNRESET" ||
      code === "ECONNREFUSED" ||
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      code === "UND_ERR_SOCKET"
    ) {
      return true;
    }
    const name = String(anyErr.name ?? "");
    if (name === "AbortError" || name === "TimeoutError") {
      return true;
    }
  }
  const msg = [
    err instanceof Error ? err.message : String(err),
    typeof err === "object" && err !== null ? (err as any).details : "",
    typeof err === "object" && err !== null ? (err as any).statusText : "",
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return (
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("gateway timeout")
  );
}

const defaultDbInsert = async (payload: {
  threadId: string;
  role: ChatRole;
  content: string;
  createdAt?: string;
}): Promise<boolean> => {
  try {
    const insertData: Record<string, any> = {
      thread_id: payload.threadId,
      role: payload.role,
      content: payload.content,
    };
    if (payload.createdAt) {
      insertData.created_at = payload.createdAt;
    }
    const { error: rawError, status, statusText } = await supabaseUntyped
      .from("chat_message")
      .insert(insertData);
    const error = attachPostgrestHttpMeta(rawError, status, statusText);

    if (error) {
      if (isTransientDbReplayError(error)) {
        throw error; // throw so processPending/markFailed retains the job and backs off
      }
      console.error(
        "[chat-store] processDbQueue permanent non-retriable error:",
        redactSecrets(error.message),
      );
      return true; // discard permanent 4xx/FK schema error to prevent queue clog
    }
    return true;
  } catch (err: any) {
    if (isTransientDbReplayError(err)) {
      throw err;
    }
    console.error(
      "[chat-store] processDbQueue permanent error:",
      redactSecrets(err?.message || err),
    );
    return true;
  }
};

registerDefaultDbHandler(defaultDbInsert);

/**
 * Replays and processes pending DB writes stored in the db fallback queue.
 */
export async function processDbQueue(
  insertFn?: (payload: {
    threadId: string;
    role: ChatRole;
    content: string;
  }) => Promise<boolean>,
  maxBatchSize?: number,
): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
}> {
  return dbFallbackQueue.processPending(
    async (
      job: FallbackJob<{ threadId: string; role: ChatRole; content: string }>,
    ) => {
      const payload = job.payload;
      if (insertFn) {
        return await insertFn(payload);
      }
      return await defaultDbInsert(payload);
    },
    Date.now(),
    maxBatchSize,
  );
}

/* ─── admin / sessions panel ───────────────────────────────────────── */

export interface WidgetSummary {
  widget_id: string;
  thread_count: number;
  latest_updated_at: string;
}

/**
 * Distinct widget_ids that have at least one thread, newest activity first.
 *
 * supabase-js doesn't support GROUP BY directly without a SQL view or RPC,
 * so we pull recent thread rows (capped) and aggregate in JS. Good enough
 * for an admin panel; switch to a Postgres view if you ever hit thousands
 * of widgets.
 */
export async function listWidgets(limit = 1000): Promise<WidgetSummary[]> {
  const safeLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), 2000)
      : 1000;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data, error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .select("widget_id, updated_at")
        .eq("is_deleted", false)
        .order("updated_at", { ascending: false })
        .limit(safeLimit);
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] listWidgets failed:",
          redactSecrets(error.message),
        );
        return [];
      }
      const rows = (data as { widget_id: string; updated_at: string }[]) ?? [];

      const byWidget = new Map<string, WidgetSummary>();
      for (const r of rows) {
        const key = (r.widget_id ?? "").trim();
        if (!key) continue;
        const entry =
          byWidget.get(key) ??
          ({
            widget_id: key,
            thread_count: 0,
            latest_updated_at: r.updated_at,
          } as WidgetSummary);
        entry.thread_count += 1;
        if (r.updated_at > entry.latest_updated_at) {
          entry.latest_updated_at = r.updated_at;
        }
        byWidget.set(key, entry);
      }
      return Array.from(byWidget.values()).sort((a, b) =>
        b.latest_updated_at.localeCompare(a.latest_updated_at),
      );
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] listWidgets skipped:",
        redactSecrets(err?.message || err),
      );
      return [];
    }
  }
  return [];
}

export interface ThreadSummary {
  id: string;
  widget_id: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  last_user_message: string | null;
  /** Operator-set label, NULL = "untitled". */
  title: string | null;
  /** Thread-level system prompt override (NULL = inherit widget's). */
  system_prompt: string | null;
  /** Reference knowledge for this session, prepended to the LLM prompt. */
  context_text: string | null;
}

/**
 * Threads for a given widget, newest-updated first. Adds a derived
 * message_count + a peek at the latest user turn for previews in a
 * sessions panel.
 */
export async function listThreads(
  widgetId: string,
  limit = 100,
): Promise<ThreadSummary[]> {
  const wid = normalizeStoreId(widgetId);
  if (!wid) return [];
  const safeLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), 500)
      : 100;
  // NOTE: select("*") so this keeps working both before and after the
  // `title` column migration lands. Once title is everywhere we can
  // tighten this back to an explicit column list.
  try {
    let threads: any = null;
    let error: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await supabaseUntyped
        .from("chat_thread")
        .select("*")
        .eq("widget_id", wid)
        .eq("is_deleted", false)
        .order("updated_at", { ascending: false })
        .limit(safeLimit);
      threads = res.data;
      error = attachPostgrestHttpMeta(res.error, res.status, res.statusText);
      if (!error || attempt > 0 || !is429OrQuotaError(error)) break;
      await jitterSleep429();
    }
    if (error) {
      console.error(
        "[chat-store] listThreads failed:",
        redactSecrets(error.message),
      );
      return [];
    }
    const rows = (threads as ChatThreadRow[]) ?? [];
    if (rows.length === 0) return [];

    // Fetch counts + last user message per thread in a single round trip (with single 429 retry).
    const ids = rows.map((r) => r.id);
    let msgs: any = null;
    let msgErr: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await supabaseUntyped
        .from("chat_message")
        .select("thread_id, role, content, created_at")
        .in("thread_id", ids)
        .order("created_at", { ascending: false })
        .limit(5000);
      msgs = res.data;
      msgErr = attachPostgrestHttpMeta(res.error, res.status, res.statusText);
      if (!msgErr || attempt > 0 || !is429OrQuotaError(msgErr)) break;
      await jitterSleep429();
    }
    if (msgErr) {
      console.error(
        "[chat-store] listThreads messages query failed:",
        redactSecrets(msgErr.message),
      );
    }

    const byThread = new Map<
      string,
      { count: number; lastUser: string | null }
    >();
    const dbMsgs = (msgs as ChatMessageRow[]) ?? [];
    let combinedMsgs: ChatMessageRow[] = dbMsgs;
    if (dbFallbackQueue.size > 0) {
      const rawQueued = getQueuedMessagesForThreads(new Set(ids)) as ChatMessageRow[];
      const queued = deduplicateProcessingRows(dbMsgs, rawQueued);
      if (queued.length > 0) {
        combinedMsgs = [...dbMsgs, ...queued];
        combinedMsgs.sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        );
      }
    }

    for (const m of combinedMsgs) {
      const entry = byThread.get(m.thread_id) ?? { count: 0, lastUser: null };
      entry.count += 1;
      if (m.role === "user" && entry.lastUser === null) {
        entry.lastUser = m.content;
      }
      byThread.set(m.thread_id, entry);
    }

    return rows.map((r) => {
      const entry = byThread.get(r.id);
      // post-migration columns — coerce undefined → null for pre-migration rows
      const extra = r as unknown as {
        title?: string | null;
        system_prompt?: string | null;
        context_text?: string | null;
      };
      return {
        id: r.id,
        widget_id: r.widget_id,
        created_at: r.created_at,
        updated_at: r.updated_at,
        message_count: entry?.count ?? 0,
        last_user_message: entry?.lastUser ?? null,
        title: extra.title ?? null,
        system_prompt: extra.system_prompt ?? null,
        context_text: extra.context_text ?? null,
      };
    });
  } catch (err: any) {
    console.warn(
      "[chat-store] listThreads skipped:",
      redactSecrets(err?.message || err),
    );
    return [];
  }
}

/**
 * Set or clear the operator-visible title for a session. Pass title=null
 * (or empty string) to revert to "untitled". widgetId guards against
 * cross-tenant renames if a UUID happens to leak.
 */
export async function renameThread(
  threadId: string,
  widgetId: string,
  title: string | null,
): Promise<boolean> {
  const tid = normalizeStoreId(threadId);
  const wid = normalizeStoreId(widgetId);
  if (!tid || !wid) {
    return false;
  }
  const cleanTitle =
    typeof title === "string"
      ? toWellFormedUtf16(title).replace(/[\x00-\x1f\x7f]+/g, "").trim()
      : "";
  const normalized =
    cleanTitle.length > 0 ? sliceWellFormedUtf16(cleanTitle, 200) : null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .update({ title: normalized })
        .eq("id", tid)
        .eq("widget_id", wid)
        .eq("is_deleted", false);
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] renameThread failed:",
          redactSecrets(error.message),
        );
        return false;
      }
      return true;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] renameThread skipped:",
        redactSecrets(err?.message || err),
      );
      return false;
    }
  }
  return false;
}

/**
 * Patch the prompt-tuning fields for one thread. Only the fields that
 * are passed (i.e. `!== undefined`) are touched, so the playground can
 * save just the system_prompt without nuking the context_text and vice
 * versa. Empty strings → null (= "inherit / no extra context").
 */
export async function updateThreadPrompt(
  threadId: string,
  widgetId: string,
  patch: {
    system_prompt?: string | null;
    context_text?: string | null;
  },
): Promise<boolean> {
  const tid = normalizeStoreId(threadId);
  const wid = normalizeStoreId(widgetId);
  if (!tid || !wid) {
    return false;
  }
  const update: Record<string, unknown> = {};
  if (patch.system_prompt !== undefined) {
    const v = toWellFormedUtf16(patch.system_prompt ?? "")
      .replace(/\x00+/g, "")
      .trim();
    // Hard cap matching context_text so oversized prompts cannot blow up LLM context window.
    update.system_prompt = v.length > 0 ? sliceWellFormedUtf16(v, 20000) : null;
  }
  if (patch.context_text !== undefined) {
    const v = toWellFormedUtf16(patch.context_text ?? "")
      .replace(/\x00+/g, "")
      .trim();
    // Hard cap so a copy-pasted novel doesn't blow up the LLM context window.
    update.context_text = v.length > 0 ? sliceWellFormedUtf16(v, 20000) : null;
  }
  if (Object.keys(update).length === 0) return true;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { error: rawError, status, statusText } = await supabaseUntyped
        .from("chat_thread")
        .update(update)
        .eq("id", tid)
        .eq("widget_id", wid)
        .eq("is_deleted", false);
      const error = attachPostgrestHttpMeta(rawError, status, statusText);
      if (error) {
        if (attempt === 0 && is429OrQuotaError(error)) {
          await jitterSleep429();
          continue;
        }
        console.error(
          "[chat-store] updateThreadPrompt failed:",
          redactSecrets(error.message),
        );
        return false;
      }
      return true;
    } catch (err: any) {
      if (attempt === 0 && is429OrQuotaError(err)) {
        await jitterSleep429();
        continue;
      }
      console.warn(
        "[chat-store] updateThreadPrompt skipped:",
        redactSecrets(err?.message || err),
      );
      return false;
    }
  }
  return false;
}

/* ─── widget-facing message shape ──────────────────────────────────── */

/**
 * Shape returned to the widget — keeps the wire format small and
 * decoupled from DB columns. The widget consumes
 *   { role, content }[]
 * to rebuild its state on mount.
 */
export interface WidgetMessage {
  role: ChatRole;
  content: string;
}

export function toWidgetMessage(row: ChatMessageRow): WidgetMessage {
  return { role: row.role, content: row.content };
}
