/**
 * Naver SMTP mail sender.
 *
 * Sends through Naver's SMTP gateway (smtp.naver.com:465, implicit TLS)
 * with nodemailer. Credentials come from the environment:
 *
 *   NAVER_MAIL_USER      full Naver address used to authenticate AND as the
 *                        default From header (e.g. "yourid@naver.com")
 *   NAVER_MAIL_PASSWORD  the account password — Naver requires IMAP/SMTP to
 *                        be turned on under 메일 > 환경설정 > POP3/IMAP 설정
 *                        (and, if 2FA is on, an app password)
 *   NAVER_MAIL_FROM_NAME optional display name shown on the From header
 *
 * Fallback names (used when NAVER_MAIL_* are absent) — set by the "맥스"
 * job-search routine:
 *   NAVER_ID             the id before @naver.com (e.g. "qhek123"); the auth
 *                        user / From becomes `${NAVER_ID}@naver.com`
 *   NAVER_APP_PASSWORD   the app/login password
 *
 * The transporter is created lazily on first send, so importing this module
 * never throws — the widget app must still boot when mail isn't configured.
 */
import nodemailer, { type Transporter } from "nodemailer";

const SMTP_HOST = "smtp.naver.com";
const SMTP_PORT = 465; // implicit TLS
const SMTP_CONNECTION_TIMEOUT_MS = 5000;
const SMTP_GREETING_TIMEOUT_MS = 5000;
const SMTP_SOCKET_TIMEOUT_MS = 10000;

export const SMTP_TIMEOUTS = {
  connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
  greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
  socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
} as const;

let cached: Transporter | null = null;
let cachedSig: string | null = null;
const OPPORTUNISTIC_MAIL_DRAIN_BATCH = 5;

/**
 * Resolve SMTP credentials from either env naming scheme, so the server works
 * whether the operator set NAVER_MAIL_* (this module's original names) or
 * NAVER_ID / NAVER_APP_PASSWORD (the "맥스" routine setup).
 *   user ← NAVER_MAIL_USER, else `${NAVER_ID}@naver.com`
 *   pass ← NAVER_MAIL_PASSWORD, else NAVER_APP_PASSWORD
 */
function resolveCreds(): { user?: string; pass?: string } {
  const id = process.env.NAVER_ID?.trim();
  const user =
    process.env.NAVER_MAIL_USER?.trim() ||
    (id ? (id.includes("@") ? id : `${id}@naver.com`) : undefined);
  const pass =
    process.env.NAVER_MAIL_PASSWORD || process.env.NAVER_APP_PASSWORD;
  return { user, pass };
}

export function getTransporter(): Transporter {
  const { user, pass } = resolveCreds();
  const sig = user && pass ? `${user}\0${pass}` : null;
  if (cached && sig && cachedSig === sig) return cached;
  if (cached) {
    resetTransporterCache();
  }
  if (!user || !pass) {
    throw new Error(
      "네이버 SMTP 자격증명 미설정 — NAVER_ID+NAVER_APP_PASSWORD 또는 " +
        "NAVER_MAIL_USER+NAVER_MAIL_PASSWORD 가 필요합니다. " +
        "네이버 메일 > 환경설정 > POP3/IMAP 설정에서 'SMTP 사용'도 켜져 있어야 합니다.",
    );
  }
  const transport = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: true,
    auth: { user, pass },
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
  });

  // Attach error handler to prevent unhandled 'error' events on the EventEmitter
  // if the SMTP connection drops, resets, or emits an async error.
  transport.on("error", (err) => {
    console.error("[lib/mail/naver] Transporter background error:", err?.message || err);
    if (cached === transport) {
      cached = null;
      cachedSig = null;
    }
  });

  cached = transport;
  cachedSig = sig;
  return cached;
}

/** For testing or resetting transporter state */
export function resetTransporterCache(): void {
  if (cached) {
    try {
      cached.close();
    } catch {
      // ignore close errors during cache reset
    }
    cached = null;
  }
  cachedSig = null;
}

import {
  executeWithFallback,
  mailFallbackQueue,
  type FallbackJob,
} from "../queue/fallback-queue";

// INFO : nodemailer reports Naver's refusals as bare SMTP codes; this maps the common
//   ones to the account-side setting that fixes them and keeps the original text.
function explainSmtpError(err: unknown): Error {
  const e = err as {
    code?: string;
    responseCode?: number;
    status?: number;
    statusCode?: number;
    retryAfter?: string | number;
    message?: string;
  };
  const raw = e?.message ?? String(err);
  let hint = "";
  if (e?.code === "EAUTH" || e?.responseCode === 535) {
    hint =
      "네이버 로그인 거부 — 메일 > 환경설정 > POP3/IMAP 설정에서 'IMAP/SMTP 사용'을 켜고, " +
      "2단계 인증 계정이면 애플리케이션 비밀번호를 NAVER_MAIL_PASSWORD 에 넣으세요. " +
      "해외 서버(Vercel)에서 실패하면 해외 로그인 차단도 확인하세요.";
  } else if (
    e?.code === "ETIMEDOUT" ||
    e?.code === "ECONNECTION" ||
    e?.code === "ESOCKET"
  ) {
    hint = `${SMTP_HOST}:${SMTP_PORT} 연결 실패 — 네트워크 또는 465 포트 차단 확인.`;
  } else if (e?.responseCode === 553 || e?.responseCode === 554) {
    hint = "보낸 주소 거부 — from 주소는 NAVER_MAIL_USER 와 같아야 합니다.";
  }
  const explained = new Error(
    hint ? `${hint} (${raw})` : raw,
  ) as Error & Record<string, unknown>;
  if (e?.responseCode !== undefined) explained.responseCode = e.responseCode;
  if (e?.code !== undefined) explained.code = e.code;
  if (e?.status !== undefined) explained.status = e.status;
  if (e?.statusCode !== undefined) explained.statusCode = e.statusCode;
  if (e?.retryAfter !== undefined) explained.retryAfter = e.retryAfter;
  return explained;
}

export interface SendMailInput {
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  /** Override the From header. Defaults to NAVER_MAIL_USER (+ optional name). */
  from?: string;
}

export interface SendMailResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
  queued?: boolean;
  jobId?: string;
}

/** True when the required Naver mail env vars are present. */
export function isNaverMailConfigured(): boolean {
  const { user, pass } = resolveCreds();
  return Boolean(user && pass);
}

export async function sendNaverMail(
  input: SendMailInput,
  options?: { maxRetries?: number; allowQueue?: boolean; idempotencyKey?: string },
): Promise<SendMailResult> {
  if (!input.text && !input.html) {
    throw new Error("text 또는 html 중 하나는 반드시 포함해야 합니다.");
  }

  const transporter = getTransporter();
  const user = resolveCreds().user!;
  const rawFromName = process.env.NAVER_MAIL_FROM_NAME
    ?.replace(/[\r\n\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const safeFromName = rawFromName
    ? /[",;<>@()[\]\\:]/.test(rawFromName)
      ? `"${rawFromName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
      : rawFromName
    : "";
  // Naver rejects a From that doesn't match the authenticated account, so we
  // only ever vary the display name — the address stays NAVER_MAIL_USER.
  const defaultFrom = safeFromName ? `${safeFromName} <${user}>` : user;
  const safeSubject = String(input.subject ?? "")
    .replace(/[\r\n\x00-\x1f\x7f]+/g, " ")
    .trim();
  const safeCustomFrom = input.from
    ? input.from.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim()
    : "";

  const allowQueue = options?.allowQueue !== false;
  const maxRetries = options?.maxRetries ?? 3;

  try {
    const execRes = await executeWithFallback(
      async () => {
        const info = await transporter.sendMail({
          from: safeCustomFrom || defaultFrom,
          to: Array.isArray(input.to) ? input.to.join(", ") : input.to,
          subject: safeSubject,
          text: input.text,
          html: input.html,
        });

        return {
          messageId: info.messageId,
          accepted: (info.accepted ?? []).map(String),
          rejected: (info.rejected ?? []).map(String),
        };
      },
      {
        queue: allowQueue ? mailFallbackQueue : undefined,
        fallbackPayload: input,
        type: "mail",
        idempotencyKey: options?.idempotencyKey,
        maxRetries,
        baseDelayMs: 200,
        maxDelayMs: 5000,
        operationName: "sendNaverMail",
      },
    );

    if (execRes.queued && execRes.job) {
      return {
        messageId: `queued-${execRes.job.id}`,
        accepted: Array.isArray(input.to) ? input.to : [input.to],
        rejected: [],
        queued: true,
        jobId: execRes.job.id,
      };
    }

    if (execRes.result) {
      if (allowQueue) {
        if (mailFallbackQueue.hasReadyJobs()) {
          await processMailQueue(OPPORTUNISTIC_MAIL_DRAIN_BATCH).catch((drainErr) => {
            console.warn(
              "[lib/mail/naver] opportunistic processMailQueue drain warning:",
              drainErr?.message || drainErr,
            );
          });
        }
        if (mailFallbackQueue.size > 100) {
          mailFallbackQueue.prune();
        }
      }
      return execRes.result;
    }

    throw execRes.error || new Error("Failed to send mail");
  } catch (err: unknown) {
    resetTransporterCache();
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeLogMsg = rawMsg
      .replace(
        /(\b(?:https?|smtps?|postgres(?:ql)?|rediss?):\/\/[^/\s:@]+:)[^@\s/]+(@)/gi,
        "$1[REDACTED]$2",
      )
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
      .slice(0, 300);
    console.error("[lib/mail/naver] sendNaverMail error:", safeLogMsg);
    throw explainSmtpError(err);
  }
}

/**
 * Replays and processes pending emails stored in the mail fallback queue.
 */
export async function processMailQueue(maxBatchSize?: number): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
}> {
  return mailFallbackQueue.processPending(
    async (job: FallbackJob<SendMailInput>) => {
      const res = await sendNaverMail(job.payload, {
        allowQueue: false,
        maxRetries: 0,
      });
      return res.rejected.length === 0;
    },
    Date.now(),
    maxBatchSize,
  );
}

