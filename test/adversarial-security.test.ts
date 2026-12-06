/**
 * Adversarial Security & Boundary Penetration Test Suite (Requirement R2)
 * Target: my-server-test/test/adversarial-security.test.ts
 *
 * Verifies:
 * 1. Whitelist guard (HTTP 403) on /v2/ask and /v2/widget/create-thread against tampering, omissions, and injections.
 * 2. Token bomb defenses (HTTP 413) on message length > 4,000 characters and global raw body payloads > 1MB.
 * 3. Multi-turn conversation context bounding to prevent context token bombs.
 */

import { beforeAll, describe, expect, test, mock } from "bun:test";

// ── Hermetic Mocking Setup ──────────────────────────────────────────
const VALID_WIDGET_ID = "registered-valid-widget";
const registeredWidgets = new Map<string, any>([
  [
    VALID_WIDGET_ID,
    {
      id: VALID_WIDGET_ID,
      name: "Valid Production Widget",
      theme: "noir",
      description: "Test Widget",
      welcome_message: "Hello!",
      system_prompt: "You are a test assistant.",
      suggested_questions: [],
      icon_url: null,
      chat_bubble_size: null,
      is_deleted: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ],
]);

mock.module("../lib/widget-store", () => ({
  getWidget: async (id: string) => {
    if (!id || typeof id !== "string") return null;
    return registeredWidgets.get(id.trim()) ?? null;
  },
  listWidgetsRegistered: async () => Array.from(registeredWidgets.values()),
  upsertWidget: async (w: any) => w,
  deleteWidget: async () => true,
}));

let mockMessages: Array<{ id: number; thread_id: string; role: string; content: string; created_at: string }> = [];
let createThreadCalls = 0;

mock.module("../lib/chat-store", () => ({
  createThread: async (widgetId: string) => {
    createThreadCalls++;
    return `thread-${widgetId}-${Date.now()}`;
  },
  getThread: async (threadId: string, widgetId?: string) => ({
    id: threadId,
    widget_id: widgetId ?? VALID_WIDGET_ID,
    system_prompt: null,
    context_text: null,
  }),
  listMessages: async () => mockMessages,
  appendMessage: async (threadId: string, role: string, content: string) => {
    mockMessages.push({
      id: mockMessages.length + 1,
      thread_id: threadId,
      role,
      content,
      created_at: new Date().toISOString(),
    });
  },
  toWidgetMessage: (m: any) => ({ role: m.role, content: m.content }),
  listThreads: async () => [],
  listWidgets: async () => [],
  renameThread: async () => {},
  updateThreadPrompt: async () => {},
}));

const { createApp } = await import("../src/app");

type App = Awaited<ReturnType<typeof createApp>>;

const postJson = (app: App, path: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("Adversarial Security Test Suite (Requirement R2)", () => {
  let app: App;

  beforeAll(async () => {
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_API_KEYS;
    delete process.env.OPENROUTER_API_KEYS;
    app = await createApp(true);
  });

  // ─── 1. Unauthorized widgetId Tampering Attacks (HTTP 403) ────────
  describe("1. Unauthorized widgetId Whitelist Guards (HTTP 403)", () => {
    describe("1.1 POST /v2/widget/create-thread", () => {
      test("rejects missing widgetId property with HTTP 403", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", {});
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("unregistered");
      });

      test("rejects empty string widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", { widgetId: "" });
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
      });

      test("rejects whitespace-only widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", { widgetId: "   " });
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
      });

      test("rejects unregistered arbitrary widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", {
          widgetId: "attacker-forged-tenant-666",
        });
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
      });

      test("rejects SQL injection payload in widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", {
          widgetId: "' OR '1'='1",
        });
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
      });

      test("rejects path traversal payload in widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", {
          widgetId: "../../../etc/passwd",
        });
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
      });

      test("accepts valid registered widgetId with HTTP 200", async () => {
        const res = await postJson(app, "/v2/widget/create-thread", {
          widgetId: VALID_WIDGET_ID,
        });
        expect(res.status).toBe(200);
        const data = (await res.json()) as any;
        expect(data.success).toBe(true);
        expect(typeof data.threadId).toBe("string");
        expect(data.threadId.length).toBeGreaterThan(0);
      });
    });

    describe("1.2 POST /v2/ask", () => {
      test("rejects missing widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/ask", { message: "Hello assistant" });
        expect(res.status).toBe(403);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("unregistered");
      });

      test("rejects empty string widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/ask", { widgetId: "", message: "Hello" });
        expect(res.status).toBe(403);
      });

      test("rejects unregistered widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: "nonexistent-widget",
          message: "Hello",
        });
        expect(res.status).toBe(403);
      });

      test("rejects XSS script injection widgetId with HTTP 403", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: "<script>alert('pwned')</script>",
          message: "Hello",
        });
        expect(res.status).toBe(403);
      });

      test("allows valid registered widgetId to pass authorization guard", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "What is your return policy?",
        });
        // Should NOT be 403 Forbidden
        expect(res.status).not.toBe(403);
      });
    });
  });

  // ─── 2. Token Bomb Payload & Body Size Attacks (HTTP 413) ────────
  describe("2. Token Bomb & Payload Guard Verification (HTTP 413)", () => {
    describe("2.1 Message Length Boundary Checks (/v2/ask)", () => {
      test("accepts message of exactly 4,000 ASCII characters", async () => {
        const exact4000 = "A".repeat(4000);
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: exact4000,
        });
        expect(res.status).not.toBe(413);
      });

      test("rejects message of 4,001 ASCII characters with HTTP 413", async () => {
        const overflow4001 = "A".repeat(4001);
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: overflow4001,
        });
        expect(res.status).toBe(413);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("message too long (4001 > 4000 chars)");
      });

      test("rejects massive 50,000 character token bomb with HTTP 413", async () => {
        const bomb = "B".repeat(50000);
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: bomb,
        });
        expect(res.status).toBe(413);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("message too long");
      });

      test("rejects multi-byte Unicode string exceeding 4,000 code points with HTTP 413", async () => {
        const koreanBomb = "가".repeat(4001);
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: koreanBomb,
        });
        expect(res.status).toBe(413);
      });
    });

    describe("2.2 Global HTTP Body Size Limit (1MB Ceiling)", () => {
      test("permits legitimate 500KB JSON payload", async () => {
        const safePayload = JSON.stringify({
          widgetId: VALID_WIDGET_ID,
          message: "Small message",
          extraNotes: "X".repeat(500_000),
        });
        const res = await postJson(app, "/v2/ask", safePayload);
        expect(res.status).not.toBe(413);
      });

      test("rejects giant 1.2MB JSON payload with HTTP 413", async () => {
        const giantPayload = JSON.stringify({
          widgetId: VALID_WIDGET_ID,
          message: "Small message",
          padding: "Z".repeat(1_200_000), // > 1MB
        });
        const res = await postJson(app, "/v2/ask", giantPayload);
        expect(res.status).toBe(413);
      });

      test("rejects request advertising Content-Length > 1MB with HTTP 413", async () => {
        const res = await postJson(
          app,
          "/v2/ask",
          JSON.stringify({ widgetId: VALID_WIDGET_ID, message: "hi" }),
          { "content-length": "2097152" }, // 2MB
        );
        expect(res.status).toBe(413);
      });

      test("rejects multi-byte UTF-8 (>1MB bytes, <1M chars) chunked JSON with charset param with HTTP 413", async () => {
        const multiBytePayload = JSON.stringify({
          widgetId: VALID_WIDGET_ID,
          message: "hi",
          padding: "가".repeat(500_000), // 500k UTF-16 code units, ~1.5MB UTF-8 bytes
        });
        const res = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: multiBytePayload,
          }),
        );
        expect(res.status).toBe(413);
      });
    });

    describe("2.3 Context History Token Bounding", () => {
      test("bounds accumulated multi-turn conversation history sent to LLM", async () => {
        mockMessages = [];
        // Simulate a thread with 25 long past messages (25 x 800 chars = 20,000 chars)
        for (let i = 0; i < 25; i++) {
          mockMessages.push({
            id: i + 1,
            thread_id: "thread-history-bomb",
            role: i % 2 === 0 ? "user" : "assistant",
            content: `Message ${i}: ` + "H".repeat(800),
            created_at: new Date().toISOString(),
          });
        }

        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          threadId: "thread-history-bomb",
          message: "Latest question",
        });

        // Request must be processed safely without blowing memory or token limits
        expect(res.status).not.toBe(500);
      });
    });

    describe("2.4 Auxiliary Field Payload Smuggling Checks (HTTP 413)", () => {
      test("rejects browserInfo exceeding 2,000 characters with HTTP 413", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "Safe message",
          browserInfo: {
            userAgent: "Mozilla/5.0",
            smuggledData: "X".repeat(2500),
          },
        });
        expect(res.status).toBe(413);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("browserInfo too large");
      });

      test("rejects search options exceeding 2,000 characters with HTTP 413", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "Safe message",
          search: "Y".repeat(2500),
        });
        expect(res.status).toBe(413);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("search options too large");
      });

      test("rejects threadId smuggling exceeding 2,000 characters with HTTP 413", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          threadId: "T".repeat(2500),
          message: "Safe message",
        });
        expect(res.status).toBe(413);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("threadId too large");
      });

      test("rejects oversized widgetId (>256 chars) with HTTP 403", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: "W".repeat(1000),
          message: "Safe message",
        });
        expect(res.status).toBe(403);
      });

      test("accepts browserInfo and search within 2,000 character limit", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "Safe message",
          browserInfo: { userAgent: "Mozilla/5.0", platform: "MacIntel" },
          search: { mode: "semantic" },
        });
        expect(res.status).not.toBe(413);
      });

      test("rejects non-string threadId object exceeding 2,000 serialized chars with HTTP 413", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          threadId: { smuggled: "T".repeat(2500) },
          message: "Safe message",
        });
        expect(res.status).toBe(413);
        const data = (await res.json()) as any;
        expect(data.success).toBe(false);
        expect(data.error).toContain("threadId too large");
      });

      test("returns HTTP 403 (not 422) when unregistered widget sends threadId: null", async () => {
        const res = await postJson(app, "/v2/ask", {
          widgetId: "unregistered-null-thread-client",
          threadId: null,
          message: "Hello",
        });
        expect(res.status).toBe(403);
      });
    });

    describe("2.5 Content-Type Normalization & Upload Bypass Hardening (HTTP 413)", () => {
      test("rejects uppercase APPLICATION/JSON >1MB chunked body with HTTP 413", async () => {
        const payload = JSON.stringify({
          widgetId: VALID_WIDGET_ID,
          message: "hi",
          pad: "U".repeat(1_150_000),
        });
        const res = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "APPLICATION/JSON" },
            body: payload,
          }),
        );
        expect(res.status).toBe(413);
      });

      test("rejects RFC 9110 OWS 'application/json ; charset=utf-8' >1MB body with HTTP 413", async () => {
        const payload = JSON.stringify({
          widgetId: VALID_WIDGET_ID,
          message: "hi",
          pad: "S".repeat(1_150_000),
        });
        const res = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/json ; charset=utf-8" },
            body: payload,
          }),
        );
        expect(res.status).toBe(413);
      });

      test("rejects structured +json ('application/problem+json') >1MB body with HTTP 413", async () => {
        const payload = JSON.stringify({
          widgetId: VALID_WIDGET_ID,
          message: "hi",
          pad: "P".repeat(1_150_000),
        });
        const res = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/problem+json" },
            body: payload,
          }),
        );
        expect(res.status).toBe(413);
      });

      test("rejects multipart/form-data parameter spoofing on /v2/ask (>1MB Content-Length) with HTTP 413", async () => {
        const res = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: {
              "content-type": "application/json; x=multipart/form-data",
              "content-length": "1800000",
            },
            body: JSON.stringify({ widgetId: VALID_WIDGET_ID, message: "hi" }),
          }),
        );
        expect(res.status).toBe(413);
      });
    });

    describe("2.6 Orphan Thread Spam Defense on /v2/widget/view & 5-Key Pool Failover", () => {
      test("does NOT insert orphan chat_thread rows when /v2/widget/view receives unregistered or empty widgetId", async () => {
        const beforeCalls = createThreadCalls;

        const resUnreg = await postJson(app, "/v2/widget/view", {
          widgetId: "unregistered-scraper-bot",
        });
        expect(resUnreg.status).toBe(200);
        const bodyUnreg = (await resUnreg.json()) as any;
        expect(bodyUnreg.thread_id).toBe("");
        expect(createThreadCalls).toBe(beforeCalls);

        const resEmpty = await postJson(app, "/v2/widget/view", { widgetId: "" });
        expect(resEmpty.status).toBe(200);
        const bodyEmpty = (await resEmpty.json()) as any;
        expect(bodyEmpty.thread_id).toBe("");
        expect(createThreadCalls).toBe(beforeCalls);

        // Registered widget MUST still allocate a valid thread when threadId is empty
        const resValid = await postJson(app, "/v2/widget/view", {
          widgetId: VALID_WIDGET_ID,
        });
        expect(resValid.status).toBe(200);
        const bodyValid = (await resValid.json()) as any;
        expect(bodyValid.thread_id).toContain(`thread-${VALID_WIDGET_ID}-`);
        expect(createThreadCalls).toBe(beforeCalls + 1);
      });

      test("RotatingLLMProvider auto-scales maxAttempts across 5-key pool and forwards perAttemptTimeoutMs", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");

        const store = new MemoryKeyStore();
        const keyMap = new Map<string, any>([
          ["k1", { id: "k1", apiKey: "sk-1", accountId: "acc-dead", maxConcurrency: 5, weight: 100 }],
          ["k2", { id: "k2", apiKey: "sk-2", accountId: "acc-rl1", maxConcurrency: 5, weight: 90 }],
          ["k3", { id: "k3", apiKey: "sk-3", accountId: "acc-rl2", maxConcurrency: 5, weight: 80 }],
          ["k4", { id: "k4", apiKey: "sk-4", accountId: "acc-good", maxConcurrency: 5, weight: 70 }],
          ["k5", { id: "k5", apiKey: "sk-5", accountId: "acc-good", maxConcurrency: 5, weight: 60 }],
        ]);

        const provider = new RotatingLLMProvider(store, keyMap, {
          perAttemptTimeoutMs: 80,
        });

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async (_input: any, init?: RequestInit) => {
            const auth = String((init?.headers as any)?.Authorization ?? "");
            if (auth.includes("sk-1")) {
              return new Response(JSON.stringify({ error: { message: "Insufficient credits", code: 402 } }), {
                status: 402,
                headers: { "content-type": "application/json" },
              });
            }
            if (auth.includes("sk-2")) {
              return new Response(JSON.stringify({ error: { message: "Rate limit", code: 429 } }), {
                status: 429,
                headers: { "content-type": "application/json", "retry-after": "5" },
              });
            }
            if (auth.includes("sk-3")) {
              // Simulate hung upstream > 80ms to verify perAttemptTimeoutMs is wired!
              await new Promise((_, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  reject(init.signal?.reason || new Error("ATTEMPT_TIMEOUT"));
                });
              });
            }
            return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n", {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }) as any;

          const t0 = performance.now();
          const hs = await provider.preStreamHandshake({
            messages: [{ role: "user", content: "ping" }],
          });
          const elapsed = performance.now() - t0;
          expect(["k4", "k5"]).toContain(hs.keyId);
          expect(elapsed).toBeLessThan(1500); // Proves 80ms timeout fired instead of hardcoded 6000ms!

          let out = "";
          for await (const chunk of provider.streamFromHandshake(hs)) {
            out += chunk;
          }
          expect(out).toBe("OK");
          const states = await store.getAllStates();
          expect(states.length).toBe(5);
          for (const st of states) {
            expect(st.inFlightRequests).toBe(0);
          }
        } finally {
          globalThis.fetch = originalFetch;
        }
      });
    });

    describe("2.7 2026-11-16 Hardening Regressions (Header Smuggling, Chunked Upload, Upstream 4xx, Reset Recovery)", () => {
      test("rejects Content-Length comma-smuggling ('10, 2097152') with HTTP 413 and conflicting values ('10, 20') with HTTP 400", async () => {
        const resSmuggled413 = await postJson(
          app,
          "/v2/ask",
          { widgetId: VALID_WIDGET_ID, message: "hi" },
          { "content-length": "10, 2097152" },
        );
        expect(resSmuggled413.status).toBe(413);

        const resConflict400 = await postJson(
          app,
          "/v2/ask",
          { widgetId: VALID_WIDGET_ID, message: "hi" },
          { "content-length": "10, 20" },
        );
        expect(resConflict400.status).toBe(400);

        const resNegative400 = await postJson(
          app,
          "/v2/ask",
          { widgetId: VALID_WIDGET_ID, message: "hi" },
          { "content-length": "-5" },
        );
        expect(resNegative400.status).toBe(400);
      });

      test("rejects chunked >2MB multipart/form-data stream on /v2/admin/widgets/upload-icon with HTTP 413", async () => {
        const boundary = "----TokkiChunkedBoundary9912";
        const headerBytes = new TextEncoder().encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.png"\r\nContent-Type: image/png\r\n\r\n`,
        );
        const tailBytes = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
        const chunk256k = new Uint8Array(256 * 1024).fill(0x41);

        let sentChunks = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sentChunks === 0) {
              controller.enqueue(headerBytes);
              sentChunks++;
              return;
            }
            // 9 * 256KB = 2.25MB > 2MB limit
            if (sentChunks <= 9) {
              controller.enqueue(chunk256k);
              sentChunks++;
              return;
            }
            controller.enqueue(tailBytes);
            controller.close();
          },
        });

        const res = await app.handle(
          new Request("http://localhost/v2/admin/widgets/upload-icon", {
            method: "POST",
            headers: {
              "content-type": `multipart/form-data; boundary=${boundary}`,
            },
            body: stream,
            // @ts-ignore - Bun/Undici streaming request body
            duplex: "half",
          }),
        );
        expect(res.status).toBe(413);
        const body = (await res.json()) as any;
        expect(body.success).toBe(false);
        expect(body.error).toContain("2MB");
      });

      test("accepts widgetId: null and threadId: null on /v2/widget/view without 422 validation error", async () => {
        const res = await postJson(app, "/v2/widget/view", {
          widgetId: null,
          threadId: null,
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        expect(body.thread_id).toBe("");
      });

      test("RotatingLLMProvider.preStreamHandshake throws UPSTREAM_CLIENT_ERROR on non-200 upstream 4xx instead of silent empty 200", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");
        const { KeyManagerError } = await import("../lib/llm/key-manager");

        const store = new MemoryKeyStore();
        const keyMap = new Map<string, any>([
          ["k1", { id: "k1", apiKey: "sk-1", accountId: "acc-1", maxConcurrency: 5, weight: 100 }],
        ]);
        const provider = new RotatingLLMProvider(store, keyMap);

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async () =>
            new Response(
              JSON.stringify({ error: { message: "Context length exceeded", code: 400 } }),
              { status: 400, headers: { "content-type": "application/json" } },
            )) as any;

          let caught: any = null;
          try {
            await provider.preStreamHandshake({
              messages: [{ role: "user", content: "bad request test" }],
            });
          } catch (err) {
            caught = err;
          }

          expect(caught).toBeInstanceOf(KeyManagerError);
          expect(caught.code).toBe("UPSTREAM_CLIENT_ERROR");
          expect(caught.statusCode).toBe(400);

          const states = await store.getAllStates();
          expect(states[0].inFlightRequests).toBe(0);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("MemoryKeyStore.resetKeyToActive clears brokenAccounts after 402 exhaustion so key is immediately selectable", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");

        const store = new MemoryKeyStore();
        await store.syncKeys([
          { id: "k-402", apiKey: "sk-402", accountId: "acc-topped-up", maxConcurrency: 5, weight: 100 },
        ]);

        const firstLease = await store.reserveKey();
        expect(firstLease?.keyId).toBe("k-402");

        await store.releaseKey(firstLease!.keyId, firstLease!.leaseToken, 402, 0, "Insufficient credits");

        // While broken, reserveKey returns null
        const blockedLease = await store.reserveKey();
        expect(blockedLease).toBeNull();

        // Operator tops up credits and resets key -> account-level broken flag MUST also clear
        await store.resetKeyToActive("k-402");
        const recoveredLease = await store.reserveKey();
        expect(recoveredLease).not.toBeNull();
        expect(recoveredLease?.keyId).toBe("k-402");

        await store.releaseKey(recoveredLease!.keyId, recoveredLease!.leaseToken, 200);
      });
    });

    describe("2.8 2026-11-17 Hardening Regressions (icon_url Bypass, Upstash L1/L2 Mirror Sync, 408 Failover, Sync Recovery)", () => {
      test("isValidWidgetIconUrl blocks protocol-relative (//evil), backslash (/\\evil), empty host, and credentialed URLs while allowing valid paths", async () => {
        const { isValidWidgetIconUrl } = await import("../lib/url-guard");

        expect(isValidWidgetIconUrl("//evil.attacker.com/icon.svg")).toBe(false);
        expect(isValidWidgetIconUrl("/\\evil.attacker.com/icon.svg")).toBe(false);
        expect(isValidWidgetIconUrl("https:///")).toBe(false);
        expect(isValidWidgetIconUrl("https://admin:secret@evil.com/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("javascript:alert(1)")).toBe(false);
        expect(isValidWidgetIconUrl("data:image/svg+xml,<svg/>")).toBe(false);

        expect(isValidWidgetIconUrl("/icons/widget-launcher.png")).toBe(true);
        expect(isValidWidgetIconUrl("https://cdn.tokki.app/icons/bot.webp")).toBe(true);

        const prevAdminToken = process.env.ADMIN_TOKEN;
        process.env.ADMIN_TOKEN = "test-admin-secret-20261117";
        try {
          const resProtoRel = await postJson(
            app,
            "/v2/admin/widgets/upsert",
            { id: VALID_WIDGET_ID, icon_url: "//evil.attacker.com/phish.svg" },
            { "x-admin-token": "test-admin-secret-20261117" },
          );
          expect(resProtoRel.status).toBe(400);

          const resBackslash = await postJson(
            app,
            "/v2/admin/widgets/upsert",
            { id: VALID_WIDGET_ID, icon_url: "/\\evil.attacker.com/phish.svg" },
            { "x-admin-token": "test-admin-secret-20261117" },
          );
          expect(resBackslash.status).toBe(400);
        } finally {
          if (prevAdminToken === undefined) {
            delete process.env.ADMIN_TOKEN;
          } else {
            process.env.ADMIN_TOKEN = prevAdminToken;
          }
        }
      });

      test("UpstashRedisKeyStore mirrors Redis reservations into L1 MemoryKeyStore so WARMUP canary graduation and getAllStates stay synchronized", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import("../lib/llm/key-manager/stores/upstash-redis");

        let nowMs = 1_700_000_000_000;
        const memoryFallback = new MemoryKeyStore({ clock: () => nowMs });
        const store = new UpstashRedisKeyStore("https://mock-upstash.local", "mock-token", {
          memoryFallback,
        });

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith("/pipeline")) {
              return new Response(JSON.stringify([{ result: 1 }, { result: 1 }]), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (url.endsWith("/eval")) {
              const body = JSON.parse(String(init?.body ?? "[]"));
              const script = String(body[0] ?? "");
              if (script.includes("ERR_NO_ELIGIBLE_KEYS")) {
                return new Response(
                  JSON.stringify({ result: ["k-redis-1", `k-redis-1:${nowMs}:canary-1`] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (script.includes("GRADUATED_ACTIVE")) {
                return new Response(
                  JSON.stringify({ result: "GRADUATED_ACTIVE" }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              return new Response(JSON.stringify({ result: "OK" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
          }) as any;

          await store.syncKeys([
            { id: "k-redis-1", apiKey: "sk-r1", tier: 0, weight: 100, maxConcurrency: 5 },
          ]);

          // Step 1: Key hits 429 cooldown for 1000ms
          await store.releaseKey("k-redis-1", "initial-lease", 429, 1000, "Rate limit");
          let states = await store.getAllStates();
          expect(states[0].status).toBe("RATE_LIMITED");
          expect(states[0].consecutive429s).toBe(1);

          // Step 2: Advance clock past cooldown; Redis issues WARMUP canary reservation
          nowMs += 1500;
          const res = await store.reserveKey();
          expect(res?.keyId).toBe("k-redis-1");

          states = await store.getAllStates();
          expect(states[0].status).toBe("WARMUP");
          expect(states[0].inFlightRequests).toBe(1);

          // Step 3: HTTP 200 headers arrive -> acknowledgeHandshake graduates BOTH Redis & L1 MemoryKeyStore!
          const graduated = await store.acknowledgeHandshake(res!.keyId, res!.leaseToken);
          expect(graduated).toBe(true);

          states = await store.getAllStates();
          expect(states[0].status).toBe("ACTIVE");
          expect(states[0].consecutive429s).toBe(0);
          expect(states[0].inFlightRequests).toBe(1);

          // Step 4: Stream completes -> ZSET lease drops to 0 in L1 as well
          await store.releaseKey(res!.keyId, res!.leaseToken, 200, 0);
          states = await store.getAllStates();
          expect(states[0].inFlightRequests).toBe(0);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("executor rotates past upstream HTTP 408 Request Timeout and RotatingLLMProvider recovers after transient syncKeys rejection", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");

        const store = new MemoryKeyStore();
        let failSyncOnce = true;
        const origSync = store.syncKeys.bind(store);
        store.syncKeys = async (keys) => {
          if (failSyncOnce) {
            failSyncOnce = false;
            throw new Error("Transient syncKeys failure");
          }
          return origSync(keys);
        };

        const keyMap = new Map<string, any>([
          ["k-timeout", { id: "k-timeout", apiKey: "sk-408", tier: 0, weight: 100, maxConcurrency: 5 }],
          ["k-good", { id: "k-good", apiKey: "sk-200", tier: 0, weight: 80, maxConcurrency: 5 }],
        ]);
        const provider = new RotatingLLMProvider(store, keyMap);

        // First call rejects due to transient syncKeys error, clearing syncPromise
        let firstErr: any = null;
        try {
          await provider.ensureSynced();
        } catch (e) {
          firstErr = e;
        }
        expect(firstErr).not.toBeNull();

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async (_input: any, init?: RequestInit) => {
            const auth = String((init?.headers as any)?.Authorization ?? "");
            if (auth.includes("sk-408")) {
              return new Response("Request Timeout", { status: 408 });
            }
            return new Response(
              'data: {"choices":[{"delta":{"content":"RECOVERED"}}]}\n\ndata: [DONE]\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }) as any;

          // Second call succeeds in syncing AND fails over cleanly past HTTP 408 -> k-good!
          const hs = await provider.preStreamHandshake({
            messages: [{ role: "user", content: "test 408 failover" }],
          });
          expect(hs.keyId).toBe("k-good");

          let output = "";
          for await (const tok of provider.streamFromHandshake(hs)) {
            output += tok;
          }
          expect(output).toBe("RECOVERED");

          const states = await store.getAllStates();
          for (const st of states) {
            expect(st.inFlightRequests).toBe(0);
          }
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("POST /v2/ask rejects empty or whitespace-only message with HTTP 400 without creating orphan threads", async () => {
        const beforeCalls = createThreadCalls;
        const beforeMsgs = mockMessages.length;

        const resEmpty = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "",
        });
        expect(resEmpty.status).toBe(400);
        const bodyEmpty = (await resEmpty.json()) as any;
        expect(bodyEmpty.success).toBe(false);
        expect(bodyEmpty.error).toContain("message required");

        const resWhitespace = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "   \t\n\r  ",
        });
        expect(resWhitespace.status).toBe(400);
        expect(createThreadCalls).toBe(beforeCalls);
        expect(mockMessages.length).toBe(beforeMsgs);
      });
    });

    describe("2.9 2026-11-18 Hardening Regressions (Key-Scoped 401/403 Failover vs Account-Wide 402 & Moderation 403 Discrimination)", () => {
      test("rotates past per-key HTTP 403 spending cap and HTTP 401 revoked key WITHOUT poisoning healthy sibling keys in the same accountId", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");
        const { RELEASE_KEY_LUA } = await import("../lib/llm/key-manager/lua/scripts");

        // Verify Lua parity: 402 bulk-invalidates account siblings while 401/403 isolate single key
        expect(RELEASE_KEY_LUA).toContain("elseif status == 402 then");
        expect(RELEASE_KEY_LUA).toContain("elseif status == 401 or status == 403 then");

        const store = new MemoryKeyStore();
        const keyMap = new Map<string, any>([
          ["k-cap-403", { id: "k-cap-403", apiKey: "sk-cap-403", accountId: "acc-shared-org", tier: 0, weight: 100, maxConcurrency: 5 }],
          ["k-rev-401", { id: "k-rev-401", apiKey: "sk-rev-401", accountId: "acc-shared-org", tier: 0, weight: 90, maxConcurrency: 5 }],
          ["k-sib-ok", { id: "k-sib-ok", apiKey: "sk-sib-ok", accountId: "acc-shared-org", tier: 0, weight: 80, maxConcurrency: 5 }],
        ]);
        const provider = new RotatingLLMProvider(store, keyMap);

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async (_input: any, init?: RequestInit) => {
            const auth = String((init?.headers as any)?.Authorization ?? "");
            if (auth.includes("sk-cap-403")) {
              return new Response(
                JSON.stringify({ error: { code: 403, message: "Key limit exceeded ($10 monthly cap)" } }),
                { status: 403, headers: { "content-type": "application/json" } },
              );
            }
            if (auth.includes("sk-rev-401")) {
              return new Response(
                JSON.stringify({ error: { code: 401, message: "Invalid or revoked API key" } }),
                { status: 401, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              'data: {"choices":[{"delta":{"content":"SIBLING_FAILOVER_OK"}}]}\n\ndata: [DONE]\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }) as any;

          const hs = await provider.preStreamHandshake({
            messages: [{ role: "user", content: "test key-scoped 403/401 isolation" }],
          });
          expect(hs.keyId).toBe("k-sib-ok");

          let text = "";
          for await (const tok of provider.streamFromHandshake(hs)) {
            text += tok;
          }
          expect(text).toBe("SIBLING_FAILOVER_OK");

          const states = await store.getAllStates();
          const st403 = states.find((s) => s.id === "k-cap-403")!;
          const st401 = states.find((s) => s.id === "k-rev-401")!;
          const stOk = states.find((s) => s.id === "k-sib-ok")!;

          expect(st403.status).toBe("EXHAUSTED");
          expect(st403.lastStatusCode).toBe(403);
          expect(st401.status).toBe("EXHAUSTED");
          expect(st401.lastStatusCode).toBe(401);
          expect(stOk.status).toBe("ACTIVE");
          expect(states.every((s) => s.inFlightRequests === 0)).toBe(true);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("does NOT exhaust healthy API key when upstream HTTP 403 is a prompt content moderation rejection", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");
        const { KeyManagerError } = await import("../lib/llm/key-manager");

        const store = new MemoryKeyStore();
        const keyMap = new Map<string, any>([
          ["k-mod-1", { id: "k-mod-1", apiKey: "sk-mod-1", accountId: "acc-mod", tier: 0, weight: 100, maxConcurrency: 5 }],
          ["k-mod-2", { id: "k-mod-2", apiKey: "sk-mod-2", accountId: "acc-mod", tier: 0, weight: 80, maxConcurrency: 5 }],
        ]);
        const provider = new RotatingLLMProvider(store, keyMap);

        let calls = 0;
        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async () => {
            calls++;
            return new Response(
              JSON.stringify({
                error: {
                  code: 403,
                  message: "Input flagged by content moderation",
                  metadata: { reasons: ["violence"] },
                },
              }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }) as any;

          let caught: any = null;
          try {
            await provider.preStreamHandshake({
              messages: [{ role: "user", content: "flagged prompt" }],
            });
          } catch (e) {
            caught = e;
          }

          expect(calls).toBe(1);
          expect(caught).toBeInstanceOf(KeyManagerError);
          expect(caught.code).toBe("UPSTREAM_CLIENT_ERROR");

          const states = await store.getAllStates();
          expect(states[0].status).toBe("ACTIVE");
          expect(states[1].status).toBe("ACTIVE");
          expect(states.every((s) => s.inFlightRequests === 0)).toBe(true);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("2026-11-19 Hardening: quarantines mid-stream in-band OpenRouter SSE 402/429 errors and aborts stalled SSE streams with ZCARD == 0", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");

        const store = new MemoryKeyStore();
        const keyMap = new Map<string, any>([
          ["k-inband-a", { id: "k-inband-a", apiKey: "sk-inband-a", accountId: "acc-inband", tier: 0, weight: 100, maxConcurrency: 5 }],
          ["k-inband-b", { id: "k-inband-b", apiKey: "sk-inband-b", accountId: "acc-inband", tier: 0, weight: 90, maxConcurrency: 5 }],
          ["k-inband-rl", { id: "k-inband-rl", apiKey: "sk-inband-rl", accountId: "acc-rl", tier: 1, weight: 80, maxConcurrency: 5 }],
          ["k-stall-1", { id: "k-stall-1", apiKey: "sk-stall-1", accountId: "acc-stall", tier: 2, weight: 70, maxConcurrency: 5 }],
        ]);
        const provider = new RotatingLLMProvider(store, keyMap, { chunkTimeoutMs: 50 });

        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async (_url: any, init: any) => {
            const auth = new Headers(init?.headers).get("authorization") || "";
            const enc = new TextEncoder();
            if (auth.includes("sk-inband-a")) {
              return new Response(
                new ReadableStream({
                  start(c) {
                    c.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
                    c.enqueue(
                      enc.encode(
                        `data: ${JSON.stringify({ error: { code: 402, message: "Insufficient credits mid-stream" } })}\n\n`,
                      ),
                    );
                    c.close();
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            if (auth.includes("sk-inband-rl")) {
              return new Response(
                new ReadableStream({
                  start(c) {
                    c.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
                    c.enqueue(
                      enc.encode(
                        `data: ${JSON.stringify({ error: { code: 429, message: "Key rate limited mid-stream" } })}\n\n`,
                      ),
                    );
                    c.close();
                  },
                }),
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
                  // Hang indefinitely without closing to test chunkTimeoutMs watchdog
                },
              }),
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }) as any;

          // 1. Mid-stream 402 must throw and bulk-exhaust acc-inband (both k-inband-a and sibling k-inband-b)
          let err1: any = null;
          try {
            for await (const _ of provider.stream({ messages: [{ role: "user", content: "q1" }] })) {}
          } catch (e) {
            err1 = e;
          }
          expect(String(err1?.message)).toContain("402");

          // 2. Next request skips both k-inband-a & k-inband-b, hits k-inband-rl -> mid-stream 429 marks RATE_LIMITED
          let err2: any = null;
          try {
            for await (const _ of provider.stream({ messages: [{ role: "user", content: "q2" }] })) {}
          } catch (e) {
            err2 = e;
          }
          expect(String(err2?.message)).toContain("429");

          // 3. Next request hits k-stall-1 -> chunkTimeoutMs (50ms) aborts cleanly with STREAM_TIMEOUT
          let err3: any = null;
          try {
            for await (const _ of provider.stream({ messages: [{ role: "user", content: "q3" }] })) {}
          } catch (e) {
            err3 = e;
          }
          expect(String(err3?.message)).toContain("STREAM_TIMEOUT");

          const states = await store.getAllStates();
          expect(states.find((s) => s.id === "k-inband-a")?.status).toBe("EXHAUSTED");
          expect(states.find((s) => s.id === "k-inband-b")?.status).toBe("EXHAUSTED");
          expect(states.find((s) => s.id === "k-inband-rl")?.status).toBe("RATE_LIMITED");
          expect(states.every((s) => s.inFlightRequests === 0)).toBe(true);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("2026-11-19 Hardening: blocks non-string message smuggling (413/400), missing-message 422 leaks (403), and /v2/widget/view aux bombs (413)", async () => {
        // 1. Missing message with unregistered widgetId -> 403 Forbidden (not 422 TypeBox leak)
        const resUnregNoMsg = await postJson(app, "/v2/ask", {
          widgetId: "unregistered-no-msg-probe",
        });
        expect(resUnregNoMsg.status).toBe(403);

        // 2. Non-string message object > 4,000 serialized chars -> 413 Payload Too Large (not 422)
        const resSmuggledMsg = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: { nestedBomb: "M".repeat(4500) },
        });
        expect(resSmuggledMsg.status).toBe(413);

        // 3. Small non-string message with registered widgetId -> 400 Bad Request
        const resNonStrSmall = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: { text: "short" },
        });
        expect(resNonStrSmall.status).toBe(400);

        // 4. /v2/widget/view oversized threadId (> 2,000 chars) -> 413 Payload Too Large
        const resViewBomb = await postJson(app, "/v2/widget/view", {
          widgetId: VALID_WIDGET_ID,
          threadId: "V".repeat(2500),
        });
        expect(resViewBomb.status).toBe(413);

        // 5. /v2/widget/view 150-char stale threadId -> graceful 200 OK fresh thread (not 422)
        const resViewStale = await postJson(app, "/v2/widget/view", {
          widgetId: VALID_WIDGET_ID,
          threadId: "s".repeat(150),
        });
        expect(resViewStale.status).toBe(200);
      });

      test("2026-11-20 Hardening: fails over past tarpitted/stalled upstream 502/429 error bodies without deadlocking, and reconciles Upstash 402 exhaustions after Redis fail-open recovery", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import("../lib/llm/key-manager/stores/upstash-redis");
        const { executeWithResilientFailover } = await import("../lib/llm/key-manager/executor");
        const { OpenAICompatibleProvider } = await import("../lib/llm/openai-compatible");

        // 1. Stalled/tarpitted 502 error body must abort within perAttemptTimeoutMs (60ms) and fail over to k-fast-ok
        const memStore = new MemoryKeyStore();
        const keyMap = new Map<string, any>([
          ["k-tarpit-502", { id: "k-tarpit-502", apiKey: "sk-tarpit", tier: 0, weight: 100, maxConcurrency: 5 }],
          ["k-fast-ok", { id: "k-fast-ok", apiKey: "sk-fast", tier: 0, weight: 80, maxConcurrency: 5 }],
        ]);
        await memStore.syncKeys(Array.from(keyMap.values()));

        const t0 = performance.now();
        const hs = await executeWithResilientFailover(
          memStore,
          keyMap,
          async (apiKey) => {
            if (apiKey === "sk-tarpit") {
              // Returns 502 headers immediately, then hangs body stream forever
              return new Response(
                new ReadableStream({
                  start() {
                    /* tarpit: never close or enqueue */
                  },
                }),
                { status: 502, headers: { "content-type": "text/html" } },
              );
            }
            return new Response("data: [DONE]\n\n", {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          },
          3,
          undefined,
          60, // 60ms per-attempt deadline
        );
        const elapsedMs = performance.now() - t0;
        expect(hs.keyId).toBe("k-fast-ok");
        expect(elapsedMs).toBeLessThan(500);
        await memStore.releaseKey(hs.keyId, hs.leaseToken, 200, 0);
        expect(await memStore.getActiveLeaseCount("k-tarpit-502")).toBe(0);
        expect(await memStore.getActiveLeaseCount("k-fast-ok")).toBe(0);

        // 2. UpstashRedisKeyStore reconciles 402 account-wide exhaustion back to Redis upon breaker recovery
        const originalFetch = globalThis.fetch;
        try {
          let redisDown = true;
          const redisPipelines: any[][][] = [];
          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const url = String(input);
            if (url.includes("upstash.mock")) {
              if (redisDown) {
                throw new Error("Simulated Upstash outage");
              }
              if (url.endsWith("/pipeline")) {
                const cmds = JSON.parse(String(init?.body ?? "[]"));
                redisPipelines.push(cmds);
                return new Response(JSON.stringify(cmds.map(() => ({ result: "OK" }))), { status: 200 });
              }
              if (url.endsWith("/eval")) {
                return new Response(JSON.stringify({ result: ["k-backup-ok", "k-backup-ok:1:nonce"] }), {
                  status: 200,
                });
              }
            }
            return originalFetch(input, init);
          }) as any;

          const fallbackMem = new MemoryKeyStore();
          const redisStore = new UpstashRedisKeyStore("https://upstash.mock", "tok", {
            breakerDurationMs: 40,
            memoryFallback: fallbackMem,
          });
          await redisStore.syncKeys([
            { id: "k-outage-a", apiKey: "sk-oa", accountId: "acc-outage-402", tier: 0, weight: 100, maxConcurrency: 5 },
            { id: "k-outage-b", apiKey: "sk-ob", accountId: "acc-outage-402", tier: 0, weight: 90, maxConcurrency: 5 },
            { id: "k-backup-ok", apiKey: "sk-ok", accountId: "acc-ok", tier: 1, weight: 80, maxConcurrency: 5 },
          ]);

          // Trip storage breaker (3 failures) and record HTTP 402 while breaker is OPEN
          await redisStore.reserveKey();
          await redisStore.reserveKey();
          const rOpen = await redisStore.reserveKey(); // 3rd failure trips breaker OPEN
          expect(rOpen).not.toBeNull();
          await redisStore.releaseKey("k-outage-a", rOpen!.leaseToken, 402, Infinity, "Wallet empty during Redis outage");

          // Wait for breaker window (40ms) to expire and bring Redis back online
          await new Promise((r) => setTimeout(r, 55));
          redisDown = false;

          const rRecovered = await redisStore.reserveKey();
          expect(rRecovered?.keyId).toBe("k-backup-ok");
          // Pipeline must have flushed EXHAUSTED for both k-outage-a & sibling k-outage-b + broken account flag!
          const flatCmds = JSON.stringify(redisPipelines);
          expect(flatCmds).toContain("openrouter:key:k-outage-a");
          expect(flatCmds).toContain("openrouter:key:k-outage-b");
          expect(flatCmds).toContain("openrouter:account:acc-outage-402:broken");
          await redisStore.releaseKey(rRecovered!.keyId, rRecovered!.leaseToken, 200, 0);

          // 3. OpenAICompatibleProvider enforces chunkTimeoutMs stall watchdog
          globalThis.fetch = (async () =>
            new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(new TextEncoder().encode(": keepalive\n\n"));
                },
              }),
              { status: 200, headers: { "content-type": "text/event-stream" } },
            )) as any;

          const singleProvider = new OpenAICompatibleProvider({
            name: "single-stall-test",
            baseUrl: "https://mock-llm.local/v1",
            apiKey: "sk-single",
            defaultModel: "gpt-4o-mini",
            chunkTimeoutMs: 50,
          });
          let stallErr: any = null;
          try {
            for await (const _ of singleProvider.stream({ messages: [{ role: "user", content: "hi" }] })) {}
          } catch (e) {
            stallErr = e;
          }
          expect(String(stallErr?.message)).toContain("STREAM_TIMEOUT");
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      test("2026-11-20 Hardening: blocks CORS text/plain & JSON null/Array schema-leak bypasses (403/413) across /v2/ask, /v2/widget/create-thread, and /v2/widget/view", async () => {
        // 1. CORS simple-request text/plain probe on /v2/ask -> 403 Forbidden (NOT 422 TypeBox schema dump)
        const resPlainAsk = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: '{"widgetId":"spoof","message":"hello"}',
          }),
        );
        expect(resPlainAsk.status).toBe(403);

        // 2. CORS simple-request >4,000-char text/plain bomb on /v2/ask -> 413 Payload Too Large
        const resPlainAskBomb = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: "B".repeat(4500),
          }),
        );
        expect(resPlainAskBomb.status).toBe(413);

        // 3. JSON null and JSON Array root on /v2/ask & /v2/widget/create-thread -> 403 Forbidden (NOT 422)
        const resNullAsk = await postJson(app, "/v2/ask", "null");
        expect(resNullAsk.status).toBe(403);

        const resArrAsk = await postJson(app, "/v2/ask", ["spoof"]);
        expect(resArrAsk.status).toBe(403);

        const resNullThread = await postJson(app, "/v2/widget/create-thread", "null");
        expect(resNullThread.status).toBe(403);

        const resArrThread = await postJson(app, "/v2/widget/create-thread", ["spoof"]);
        expect(resArrThread.status).toBe(403);

        // 4. Oversized widgetId object (>4,000 chars) on /v2/widget/create-thread -> 413 Payload Too Large
        const resThreadBomb = await postJson(app, "/v2/widget/create-thread", {
          widgetId: { nestedBomb: "W".repeat(4500) },
        });
        expect(resThreadBomb.status).toBe(413);

        // 5. JSON null/Array on /v2/widget/view -> graceful 200 OK default persona (no 422 leak); oversized text/plain -> 413
        const resNullView = await postJson(app, "/v2/widget/view", "null");
        expect(resNullView.status).toBe(200);

        const resPlainViewBomb = await app.handle(
          new Request("http://localhost/v2/widget/view", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: "V".repeat(2500),
          }),
        );
        expect(resPlainViewBomb.status).toBe(413);
      });

      test("2026-11-21 Hardening: demotes failed WARMUP canary probes to TRANSIENT_BACKOFF (preventing 0ms spin loops), protects EXHAUSTED from 5xx overwrite, and deduplicates OpenRouter fallback models", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { RELEASE_KEY_LUA } = await import("../lib/llm/key-manager/lua/scripts");
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");
        const {
          AllAccountsExhaustedError,
          executeWithResilientFailover,
        } = await import("../lib/llm/key-manager/executor");

        let fakeNow = 1_700_000_000_000;
        const memStore = new MemoryKeyStore({ clock: () => fakeNow });
        const keys = [
          { id: "k-canary", apiKey: "sk-canary", tier: 0, weight: 100, maxConcurrency: 5 },
          { id: "k-backup", apiKey: "sk-backup", tier: 1, weight: 50, maxConcurrency: 5 },
        ];
        await memStore.syncKeys(keys);

        // 1. Put k-canary into RATE_LIMITED for 1,000ms, then advance clock so it becomes WARMUP
        const r0 = await memStore.reserveKey();
        expect(r0?.keyId).toBe("k-canary");
        await memStore.releaseKey("k-canary", r0!.leaseToken, 429, 1000, "Rate limit");
        fakeNow += 1200;

        const rCanary = await memStore.reserveKey();
        expect(rCanary?.keyId).toBe("k-canary");
        expect((await memStore.getKeyMetrics("k-canary")).state).toBe("WARMUP");

        // 2. WARMUP canary fails with 502: must immediately enter TRANSIENT_BACKOFF (NOT spin in WARMUP at 0ms!)
        await memStore.releaseKey("k-canary", rCanary!.leaseToken, 502, 2500, "Bad Gateway");
        const canaryMetrics = await memStore.getKeyMetrics("k-canary");
        expect(canaryMetrics.state).toBe("TRANSIENT_BACKOFF");
        expect(canaryMetrics.cooldownUntil).toBe(fakeNow + 2500);

        // Immediate next reservation must route to k-backup instead of re-spinning k-canary!
        const rNext = await memStore.reserveKey();
        expect(rNext?.keyId).toBe("k-backup");
        await memStore.releaseKey("k-backup", rNext!.leaseToken, 200, 0);

        // 3. EXHAUSTED (402) key must NEVER be overwritten to TRANSIENT_BACKOFF by a late 502 release
        await memStore.releaseKey("k-canary", "late-402", 402, Infinity, "Wallet empty");
        await memStore.releaseKey("k-canary", "late-502-1", 502, 2500, "Late 502");
        await memStore.releaseKey("k-canary", "late-502-2", 502, 2500, "Late 502");
        await memStore.releaseKey("k-canary", "late-502-3", 502, 2500, "Late 502");
        expect((await memStore.getKeyMetrics("k-canary")).state).toBe("EXHAUSTED");

        // Lua parity check: RELEASE_KEY_LUA handles WARMUP -> TRANSIENT_BACKOFF and clears canary_token
        expect(RELEASE_KEY_LUA).toContain("current_state == 'WARMUP'");
        expect(RELEASE_KEY_LUA).toContain("'canary_token'");

        // 4. Pool with EXHAUSTED + DISABLED keys throws AllAccountsExhaustedError (503, not false 429)
        const mixedStore = new MemoryKeyStore();
        await mixedStore.syncKeys([
          { id: "k-ex", apiKey: "sk-ex", tier: 0, weight: 10, maxConcurrency: 5 },
        ]);
        await mixedStore.releaseKey("k-ex", "init", 402, Infinity, "Empty");
        const origGetStates = mixedStore.getAllStates.bind(mixedStore);
        mixedStore.getAllStates = async () => [
          ...(await origGetStates()),
          {
            id: "k-dis",
            status: "DISABLED",
            circuitState: "OPEN",
            inFlightRequests: 0,
            consecutiveFailures: 0,
            consecutive429s: 0,
            cooldownUntil: 0,
            healthScore: 0,
            lastUsedAt: 0,
            totalRequests: 0,
            lastStatusCode: null,
            lastErrorMessage: null,
          },
        ];
        let mixedErr: any = null;
        try {
          await executeWithResilientFailover(
            mixedStore,
            new Map([["k-ex", { id: "k-ex", apiKey: "sk-ex", tier: 0, weight: 10, maxConcurrency: 5 }]]),
            async () => new Response("ok", { status: 200 }),
            3,
          );
        } catch (e) {
          mixedErr = e;
        }
        expect(mixedErr instanceof AllAccountsExhaustedError).toBe(true);

        // 5. RotatingLLMProvider sends distinct non-duplicate fallback models
        const origFetch = globalThis.fetch;
        try {
          let sentModels: string[] = [];
          globalThis.fetch = (async (_url: any, init?: RequestInit) => {
            const parsed = JSON.parse(String(init?.body ?? "{}"));
            sentModels = parsed.models ?? [];
            return new Response("data: [DONE]\n\n", { status: 200 });
          }) as any;
          const okStore = new MemoryKeyStore();
          const cfg = { id: "k-ok", apiKey: "sk-ok", tier: 0, weight: 10, maxConcurrency: 5 };
          await okStore.syncKeys([cfg]);
          const provider = new RotatingLLMProvider(okStore, new Map([["k-ok", cfg]]));
          for await (const _ of provider.stream({ messages: [{ role: "user", content: "hi" }] })) {}
          expect(sentModels.length).toBe(2);
          expect(new Set(sentModels).size).toBe(2);
        } finally {
          globalThis.fetch = origFetch;
        }
      });

      test("2026-11-21 Hardening: blocks JSON Array/String >4,000-char bombs, /v2/ask oversized widgetId, unknown-property heap-pinning smuggling (413), and form __proto__ pollution", async () => {
        // 1. JSON Array & JSON String root >4,000-char token bombs -> HTTP 413 (NOT swallowed into {})
        const resJsonArrBomb = await postJson(app, "/v2/ask", ["A".repeat(4500)]);
        expect(resJsonArrBomb.status).toBe(413);

        const resJsonStrBomb = await postJson(
          app,
          "/v2/ask",
          JSON.stringify("S".repeat(4500)),
        );
        expect(resJsonStrBomb.status).toBe(413);

        const resThreadArrBomb = await postJson(app, "/v2/widget/create-thread", [
          "T".repeat(4500),
        ]);
        expect(resThreadArrBomb.status).toBe(413);

        const resViewArrBomb = await postJson(app, "/v2/widget/view", [
          "V".repeat(2500),
        ]);
        expect(resViewArrBomb.status).toBe(413);

        // 2. Oversized widgetId (>4,000 chars string or nested object) on /v2/ask -> HTTP 413
        const resAskWidBomb = await postJson(app, "/v2/ask", {
          widgetId: "W".repeat(4500),
          message: "안녕",
        });
        expect(resAskWidBomb.status).toBe(413);

        const resAskWidObjBomb = await postJson(app, "/v2/ask", {
          widgetId: { nested: "W".repeat(4500) },
          message: "안녕",
        });
        expect(resAskWidObjBomb.status).toBe(413);

        // 3. Oversized accessToken (>4,000 chars) & key-flooding (>32 keys) on /v2/ask, plus unknown-property smuggling on /v2/widget/create-thread & /v2/widget/view -> HTTP 413
        const resAskTokenBomb = await postJson(app, "/v2/ask", {
          widgetId: VALID_WIDGET_ID,
          message: "안녕",
          accessToken: "T".repeat(4500),
        });
        expect(resAskTokenBomb.status).toBe(413);

        const floodedBody: Record<string, string> = {
          widgetId: VALID_WIDGET_ID,
          message: "안녕",
        };
        for (let i = 0; i < 40; i++) floodedBody[`extra_${i}`] = "1";
        const resAskKeyFlood = await postJson(app, "/v2/ask", floodedBody);
        expect(resAskKeyFlood.status).toBe(413);

        const resCreateExtraBomb = await postJson(app, "/v2/widget/create-thread", {
          widgetId: VALID_WIDGET_ID,
          smuggledHeapBomb: "X".repeat(5000),
        });
        expect(resCreateExtraBomb.status).toBe(413);

        const resViewExtraBomb = await postJson(app, "/v2/widget/view", {
          widgetId: VALID_WIDGET_ID,
          smuggledHeapBomb: "X".repeat(5000),
        });
        expect(resViewExtraBomb.status).toBe(413);

        // 4. application/x-www-form-urlencoded __proto__ pollution attempt is safely stripped
        const resFormProto = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: "__proto__=polluted&constructor=bad&widgetId=unreg&message=hi",
          }),
        );
        expect(resFormProto.status).toBe(403);
        expect(({} as any).polluted).toBeUndefined();
      });

      test("2026-11-22 Hardening: preserves 401/403 revoked siblings across 402 account exhaustion & reset, prevents <=0 maxConcurrency / >=999 tier deadlocks, and blocks duplicate-key / HPP / multipart / padded-null 413 & 403 bypasses", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );
        const { RELEASE_KEY_LUA, RESERVE_KEY_LUA } = await import(
          "../lib/llm/key-manager/lua/scripts"
        );

        // 1. 402 account bulk-invalidation must NOT overwrite 401/403 revoked sibling status or resurrect revoked keys on resetKeyToActive
        const now = 1_750_000_000_000;
        const store = new MemoryKeyStore({ clock: () => now });
        await store.syncKeys([
          { id: "k-wallet", apiKey: "sk-w", accountId: "acc-mix", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "k-revoked", apiKey: "sk-r", accountId: "acc-mix", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "k-sib-ok", apiKey: "sk-s", accountId: "acc-mix", tier: 0, weight: 10, maxConcurrency: 5 },
        ]);
        // Revoke k-revoked with HTTP 401 first
        await store.releaseKey("k-revoked", "init-401", 401, Infinity, "Invalid API key");
        // Now k-wallet hits HTTP 402 (shared account wallet empty)
        await store.releaseKey("k-wallet", "init-402", 402, Infinity, "Insufficient credits");

        const statesDuring402 = await store.getAllStates();
        expect(statesDuring402.find((s) => s.id === "k-revoked")?.lastStatusCode).toBe(401);
        expect(statesDuring402.find((s) => s.id === "k-sib-ok")?.lastStatusCode).toBe(402);

        // Operator tops up account and calls resetKeyToActive("k-wallet"):
        // k-wallet and k-sib-ok must become ACTIVE, while k-revoked (401) MUST remain EXHAUSTED!
        await store.resetKeyToActive("k-wallet");
        const statesAfterTopUp = await store.getAllStates();
        expect(statesAfterTopUp.find((s) => s.id === "k-wallet")?.status).toBe("ACTIVE");
        expect(statesAfterTopUp.find((s) => s.id === "k-sib-ok")?.status).toBe("ACTIVE");
        expect(statesAfterTopUp.find((s) => s.id === "k-revoked")?.status).toBe("EXHAUSTED");
        expect(statesAfterTopUp.find((s) => s.id === "k-revoked")?.lastStatusCode).toBe(401);

        // Verify Lua & Upstash parity
        expect(RELEASE_KEY_LUA).toContain("lcode == 401 or lcode == 403");
        expect(RESERVE_KEY_LUA).toContain("math.huge");
        const upstashFallback = new MemoryKeyStore({ clock: () => now });
        const upstashStore = new UpstashRedisKeyStore("http://127.0.0.1:1", "tok", {
          timeoutMs: 10,
          breakerDurationMs: 60_000,
          memoryFallback: upstashFallback,
        });
        await upstashStore.syncKeys([
          { id: "u-wallet", apiKey: "sk-uw", accountId: "acc-u", tier: 0, weight: 10, maxConcurrency: 0 },
          { id: "u-revoked", apiKey: "sk-ur", accountId: "acc-u", tier: 1500, weight: 0, maxConcurrency: -5 },
        ]);
        // Non-positive maxConcurrency (0 / -5) and high backup tier (1500) must NOT deadlock reservation!
        const r1 = await upstashFallback.reserveKey();
        expect(r1?.keyId).toBe("u-wallet");
        const r2 = await upstashFallback.reserveKey(["u-wallet"]);
        expect(r2?.keyId).toBe("u-revoked");
        await upstashFallback.releaseKey("u-wallet", r1!.leaseToken, 429, 0, "Zero-cooldown 429 guard");
        await upstashFallback.releaseKey("u-revoked", r2!.leaseToken, 200, 0);
        // 429 with cooldown <= 0 enforces >= 1000ms floor so key cannot spin at 0ms
        const mWallet = await upstashFallback.getKeyMetrics("u-wallet");
        expect(mWallet.cooldownUntil).toBeGreaterThanOrEqual(now + 1000);

        // 2. Duplicate JSON key token-bomb (`{"message":"<5000>","message":"hi"}` and Unicode-escaped `\u006dessage`) -> HTTP 413
        const dupMsgBombJson = `{"widgetId":"${VALID_WIDGET_ID}","message":"${"A".repeat(4500)}","message":"hi"}`;
        const resDupJsonBomb = await postJson(app, "/v2/ask", dupMsgBombJson);
        expect(resDupJsonBomb.status).toBe(413);

        const dupEscapedBombJson = `{"widgetId":"${VALID_WIDGET_ID}","\\u006dessage":"${"B".repeat(4500)}","message":"hi"}`;
        const resDupEscapedBomb = await postJson(app, "/v2/ask", dupEscapedBombJson);
        expect(resDupEscapedBomb.status).toBe(413);

        // 3. Duplicate JSON `widgetId` WAF/proxy smuggling (`{"widgetId":"evil","widgetId":"registered"}`) -> HTTP 403
        const dupWidSmuggleJson = `{"widgetId":"evil-unreg","widgetId":"${VALID_WIDGET_ID}","message":"hi"}`;
        const resDupWidAsk = await postJson(app, "/v2/ask", dupWidSmuggleJson);
        expect(resDupWidAsk.status).toBe(403);
        const resDupWidThread = await postJson(
          app,
          "/v2/widget/create-thread",
          `{"widgetId":"evil-unreg","widgetId":"${VALID_WIDGET_ID}"}`,
        );
        expect(resDupWidThread.status).toBe(403);

        // 4. x-www-form-urlencoded HTTP Parameter Pollution token bomb (`message=<4500>&message=hi`) -> HTTP 413, duplicate widgetId -> HTTP 403
        const resFormHppBomb = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=${VALID_WIDGET_ID}&message=${"F".repeat(4500)}&message=hi`,
          }),
        );
        expect(resFormHppBomb.status).toBe(413);

        const resFormHppWid = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=evil-unreg&widgetId=${VALID_WIDGET_ID}&message=hi`,
          }),
        );
        expect(resFormHppWid.status).toBe(403);

        // 5. Non-upload multipart/form-data bomb & whitespace-padded JSON `null` bomb -> HTTP 413
        const resMpAskBomb = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "multipart/form-data; boundary=---b" },
            body: "M".repeat(4500),
          }),
        );
        expect(resMpAskBomb.status).toBe(413);

        const resNullPaddedBomb = await postJson(
          app,
          "/v2/widget/view",
          `${" ".repeat(2500)}null`,
        );
        expect(resNullPaddedBomb.status).toBe(413);
      });

      test("2026-11-23 Hardening: protects 401/403/402 EXHAUSTED states from concurrent 499/0 lease clobbering, syncs defaultMaxConcurrency, and blocks <4000-char duplicate-key aux/extra & form-pair 413 bypasses", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );
        const { RELEASE_KEY_LUA } = await import(
          "../lib/llm/key-manager/lua/scripts"
        );

        // 1. Concurrent in-flight 499 (abort) or 0 (outage/client bypass) MUST NOT clobber EXHAUSTED 401/402 lastStatusCode
        const now = 1_760_000_000_000;
        const store = new MemoryKeyStore({ clock: () => now, defaultMaxConcurrency: 8 });
        await store.syncKeys([
          { id: "k1-rev", apiKey: "sk-1", accountId: "acc-shared", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "k2-wal", apiKey: "sk-2", accountId: "acc-shared", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "k3-sib", apiKey: "sk-3", accountId: "acc-shared", tier: 0, weight: 10, maxConcurrency: 5 },
        ]);
        const leaseA = await store.reserveKey(["k2-wal", "k3-sib"]);
        const leaseB = await store.reserveKey(["k2-wal", "k3-sib"]);
        const leaseC = await store.reserveKey(["k2-wal", "k3-sib"]);
        // leaseA hits 401 (key permanently revoked)
        await store.releaseKey("k1-rev", leaseA!.leaseToken, 401, Infinity, "Key revoked");
        // Concurrent in-flight leaseB aborts (499) and leaseC hits client/outage bypass (0, 0)
        await store.releaseKey("k1-rev", leaseB!.leaseToken, 499, 0, "Client aborted");
        await store.releaseKey("k1-rev", leaseC!.leaseToken, 0, 0, "Provider outage");
        // Now k2-wal hits 402 (shared account wallet empty) while k3-sib also has an in-flight abort
        const leaseWal = await store.reserveKey(["k3-sib"]);
        const leaseSibAbort = await store.reserveKey(["k2-wal"]);
        await store.releaseKey("k2-wal", leaseWal!.leaseToken, 402, Infinity, "Credits depleted");
        await store.releaseKey("k3-sib", leaseSibAbort!.leaseToken, 499, 0, "Client aborted");

        const duringExhaustion = await store.getAllStates();
        expect(duringExhaustion.find((s) => s.id === "k1-rev")?.lastStatusCode).toBe(401);
        expect(duringExhaustion.find((s) => s.id === "k2-wal")?.lastStatusCode).toBe(402);
        expect(duringExhaustion.find((s) => s.id === "k3-sib")?.lastStatusCode).toBe(402);

        // Operator tops up wallet via resetKeyToActive("k2-wal"):
        // k2-wal AND k3-sib (402) recover to ACTIVE, while k1-rev (401) MUST stay EXHAUSTED!
        await store.resetKeyToActive("k2-wal");
        const afterReset = await store.getAllStates();
        expect(afterReset.find((s) => s.id === "k2-wal")?.status).toBe("ACTIVE");
        expect(afterReset.find((s) => s.id === "k3-sib")?.status).toBe("ACTIVE");
        expect(afterReset.find((s) => s.id === "k1-rev")?.status).toBe("EXHAUSTED");
        expect(afterReset.find((s) => s.id === "k1-rev")?.lastStatusCode).toBe(401);

        // Verify Redis Lua script parity and Upstash defaultMaxConcurrency propagation
        expect(RELEASE_KEY_LUA).toContain(
          "elseif status == 499 then\n    -- Client stream abort: slot already reclaimed by ZREM, no error penalty applied (preserve EXHAUSTED/DISABLED)",
        );
        const upstashStore = new UpstashRedisKeyStore("http://127.0.0.1:1", "tok", {
          timeoutMs: 10,
          defaultMaxConcurrency: 7,
        });
        expect((upstashStore as any).defaultMaxConcurrency).toBe(7);

        // 2. Duplicate JSON auxiliary keys (<4,000 total chars) on /v2/ask (`browserInfo` / `search`) -> HTTP 413 (NOT overwritten by trailing short value)
        const dupBrowserInfoJson = `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","browserInfo":"${"B".repeat(2500)}","browserInfo":"ok"}`;
        const resDupBrowser = await postJson(app, "/v2/ask", dupBrowserInfoJson);
        expect(resDupBrowser.status).toBe(413);

        const dupSearchJson = `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","\\u0073earch":"${"S".repeat(2500)}","search":"ok"}`;
        const resDupSearch = await postJson(app, "/v2/ask", dupSearchJson);
        expect(resDupSearch.status).toBe(413);

        // 3. Duplicate JSON unknown extra field (<4,000 total chars) on /v2/widget/create-thread & /v2/widget/view -> HTTP 413
        const dupCreateJunk = `{"widgetId":"${VALID_WIDGET_ID}","junk":"${"J".repeat(2500)}","junk":"1"}`;
        const resDupCreateJunk = await postJson(
          app,
          "/v2/widget/create-thread",
          dupCreateJunk,
        );
        expect(resDupCreateJunk.status).toBe(413);

        // 4. Duplicate root JSON property flooding (>32 repeated identical keys on /v2/ask) & form pair flooding (>32 pairs) -> HTTP 413
        const repeatedJsonProps = Array.from({ length: 35 }, () => `"dup":1`).join(",");
        const resJsonPropFlood = await postJson(
          app,
          "/v2/ask",
          `{"widgetId":"${VALID_WIDGET_ID}","message":"hi",${repeatedJsonProps}}`,
        );
        expect(resJsonPropFlood.status).toBe(413);

        const repeatedFormPairs = Array.from({ length: 35 }, () => "dup=1").join("&");
        const resFormPairFlood = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=${VALID_WIDGET_ID}&message=hi&${repeatedFormPairs}`,
          }),
        );
        expect(resFormPairFlood.status).toBe(413);
      });

      test("2026-11-24 Hardening: preserves pending 401/403 revocations during Upstash breaker-open 402s, preserves maxAttempts across local fast-breaks, and blocks __proto__/constructor JSON & form 413 bombs", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );
        const { executeWithResilientFailover } = await import(
          "../lib/llm/key-manager/executor"
        );

        // 1. UpstashRedisKeyStore breaker-open pending 401/403 revocations must NEVER be clobbered by 402 or wiped by resetKeyToActive
        const mem = new MemoryKeyStore();
        const upstash = new UpstashRedisKeyStore("http://127.0.0.1:1", "tok", {
          timeoutMs: 10,
          breakerDurationMs: 60_000,
          memoryFallback: mem,
        });
        await upstash.syncKeys([
          { id: "u-rev-401", apiKey: "sk-1", accountId: "acc-mix-u", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "u-wal-402", apiKey: "sk-2", accountId: "acc-mix-u", tier: 0, weight: 10, maxConcurrency: 5 },
        ]);
        await upstash.releaseKey("u-rev-401", "lt-1", 401, Infinity, "Revoked key");
        await upstash.releaseKey("u-rev-401", "lt-2", 402, Infinity, "Shared wallet empty");
        await upstash.releaseKey("u-wal-402", "lt-3", 402, Infinity, "Shared wallet empty");
        await upstash.resetKeyToActive("u-wal-402");
        const pendingMap = (upstash as any).pendingPermanentExhaustions as Map<string, any>;
        expect(pendingMap.get("u-rev-401")?.statusCode).toBe(401);
        expect(pendingMap.has("u-wal-402")).toBe(false);

        // 2. executeWithResilientFailover local brokenAccountIds fast-break must NOT starve maxAttempts for healthy backup accounts
        const poolCfg = [
          { id: "b1", apiKey: "sk-b1", accountId: "acc-dead", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "b2", apiKey: "sk-b2", accountId: "acc-dead", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "b3", apiKey: "sk-b3", accountId: "acc-dead", tier: 0, weight: 10, maxConcurrency: 5 },
          { id: "ok4", apiKey: "sk-ok4", accountId: "acc-live", tier: 1, weight: 10, maxConcurrency: 5 },
        ];
        const naiveStore = {
          syncKeys: async () => {},
          getAllStates: async () => [],
          acknowledgeHandshake: async () => {},
          releaseKey: async () => {},
          resetKeyToActive: async () => {},
          reserveKey: async (exclude: string[] = []) => {
            const found = poolCfg.find((c) => !exclude.includes(c.id));
            return found ? { keyId: found.id, leaseToken: `t-${found.id}` } : null;
          },
        };
        let outboundCalls = 0;
        const hs = await executeWithResilientFailover(
          naiveStore as any,
          new Map(poolCfg.map((c) => [c.id, c])),
          async (apiKey) => {
            outboundCalls++;
            if (apiKey !== "sk-ok4") {
              return new Response('{"error":{"message":"Out of credits"}}', { status: 402 });
            }
            return new Response("OK", { status: 200 });
          },
          3,
        );
        expect(hs.keyId).toBe("ok4");
        expect(outboundCalls).toBe(2);

        // 3. JSON __proto__ / Unicode-escaped __proto__ / duplicate constructor payload bombs -> HTTP 413
        const resViewProtoBomb = await postJson(
          app,
          "/v2/widget/view",
          `{"widgetId":"${VALID_WIDGET_ID}","__proto__":"${"P".repeat(2500)}"}`,
        );
        expect(resViewProtoBomb.status).toBe(413);

        const resCreateProtoSplitBomb = await postJson(
          app,
          "/v2/widget/create-thread",
          `{"widgetId":"${VALID_WIDGET_ID}","\\u005f\\u005fproto\\u005f\\u005f":"${"P".repeat(1200)}","constructor":"${"C".repeat(1200)}","constructor":"1"}`,
        );
        expect(resCreateProtoSplitBomb.status).toBe(413);

        // 4. x-www-form-urlencoded __proto__ / constructor payload bombs -> HTTP 413 across /v2/widget/view, /v2/widget/create-thread, and /v2/ask
        const resFormViewProtoBomb = await app.handle(
          new Request("http://localhost/v2/widget/view", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=${VALID_WIDGET_ID}&__proto__=${"P".repeat(2500)}`,
          }),
        );
        expect(resFormViewProtoBomb.status).toBe(413);

        const resFormAskProtoBomb = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=${VALID_WIDGET_ID}&message=hi&__proto__=${"P".repeat(4500)}`,
          }),
        );
        expect(resFormAskProtoBomb.status).toBe(413);
      });

      test("2026-11-25 Hardening: flushes breaker-open resetKeyToActive to Redis preventing split-brain 429 deadlocks, blocks /v2/ask JSON __proto__ & structural-ws / padded-primitive / ampersand-flood 413 bombs, and blocks intranet/k8s/private-IP icon & image SSRF", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );
        const { isBlockedRemoteImageHost } = await import(
          "../src/endpoints/v2/llm-endpoints"
        );
        const { isValidWidgetIconUrl } = await import("../lib/url-guard");

        // 1. UpstashRedisKeyStore breaker-open resetKeyToActive queues pendingActiveResets & flushes to Redis on recovery (preventing EXHAUSTED/ACTIVE split-brain)
        const origFetch = globalThis.fetch;
        try {
          let redisHealthy = false;
          const flushedPipelines: any[][][] = [];
          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.url;
            if (url.startsWith("https://mock-upstash-20261125.local")) {
              if (!redisHealthy) {
                return new Response("Service Unavailable", { status: 503 });
              }
              if (url.endsWith("/pipeline")) {
                const cmds = JSON.parse(String(init?.body ?? "[]"));
                flushedPipelines.push(cmds);
                return new Response(
                  JSON.stringify(cmds.map(() => ({ result: "OK" }))),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (url.endsWith("/eval")) {
                return new Response(
                  JSON.stringify({ result: ["u-wal-1", "u-wal-1:1000:nonce"] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
            }
            return origFetch(input, init);
          }) as any;

          const mem = new MemoryKeyStore();
          const upstash = new UpstashRedisKeyStore(
            "https://mock-upstash-20261125.local",
            "tok",
            { timeoutMs: 50, breakerDurationMs: 60_000, memoryFallback: mem },
          );
          await upstash.syncKeys([
            { id: "u-wal-1", apiKey: "sk-1", accountId: "acc-split", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "u-sib-2", apiKey: "sk-2", accountId: "acc-split", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "u-rev-3", apiKey: "sk-3", accountId: "acc-split", tier: 0, weight: 10, maxConcurrency: 5 },
          ]);
          // Trip breaker open while recording 401 on u-rev-3 and 402 on u-wal-1
          await upstash.releaseKey("u-rev-3", "lt-r", 401, Infinity, "Revoked");
          await upstash.releaseKey("u-wal-1", "lt-w", 402, Infinity, "No credits");
          // Operator tops up wallet while breaker is OPEN
          await upstash.resetKeyToActive("u-wal-1");
          expect(((upstash as any).pendingActiveResets as Map<string, any>).has("u-wal-1")).toBe(true);

          // Simulate Redis recovery & breaker expiry: next reserveKey flushes BOTH reset (u-wal-1, u-sib-2, DEL broken) AND 401 (u-rev-3)
          redisHealthy = true;
          (upstash as any).storageBreakerOpenUntil = 0;
          const reserved = await upstash.reserveKey();
          expect(reserved?.keyId).toBe("u-wal-1");
          expect(((upstash as any).pendingActiveResets as Map<string, any>).size).toBe(0);
          expect(((upstash as any).pendingPermanentExhaustions as Map<string, any>).size).toBe(0);

          const flatCmds = flushedPipelines.flat();
          expect(
            flatCmds.some(
              (c) => c[0] === "HSET" && c[1] === "openrouter:key:u-wal-1" && c[3] === "ACTIVE",
            ),
          ).toBe(true);
          expect(
            flatCmds.some(
              (c) => c[0] === "HSET" && c[1] === "openrouter:key:u-sib-2" && c[3] === "ACTIVE",
            ),
          ).toBe(true);
          expect(
            flatCmds.some(
              (c) => c[0] === "DEL" && c[1] === "openrouter:account:acc-split:broken",
            ),
          ).toBe(true);
          expect(
            flatCmds.some(
              (c) =>
                c[0] === "HSET" &&
                c[1] === "openrouter:key:u-rev-3" &&
                c[3] === "EXHAUSTED" &&
                c[5] === "401",
            ),
          ).toBe(true);
        } finally {
          globalThis.fetch = origFetch;
        }

        // 2. /v2/ask JSON __proto__ & constructor bombs (>4,000 chars), padded JSON non-object roots, structural whitespace bombs, and form '&' floods -> HTTP 413
        const resAskJsonProtoBomb = await postJson(
          app,
          "/v2/ask",
          `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","__proto__":"${"P".repeat(4500)}"}`,
        );
        expect(resAskJsonProtoBomb.status).toBe(413);

        const resAskJsonCtorBomb = await postJson(
          app,
          "/v2/ask",
          `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","\\u005f\\u005fproto\\u005f\\u005f":"${"P".repeat(2200)}","constructor":"${"C".repeat(2200)}"}`,
        );
        expect(resAskJsonCtorBomb.status).toBe(413);

        const resPaddedTrueAsk = await postJson(app, "/v2/ask", `${" ".repeat(4500)}true`);
        expect(resPaddedTrueAsk.status).toBe(413);

        const resPaddedBoolView = await postJson(app, "/v2/widget/view", `${" ".repeat(2500)}false`);
        expect(resPaddedBoolView.status).toBe(413);

        const resWsObjView = await postJson(
          app,
          "/v2/widget/view",
          `${" ".repeat(2500)}{"widgetId":"${VALID_WIDGET_ID}"}`,
        );
        expect(resWsObjView.status).toBe(413);

        const resAmpFloodAsk = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `${"&".repeat(5000)}widgetId=${VALID_WIDGET_ID}&message=hi`,
          }),
        );
        expect(resAmpFloodAsk.status).toBe(413);

        const resAmpFloodView = await app.handle(
          new Request("http://localhost/v2/widget/view", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `${"&".repeat(500)}widgetId=${VALID_WIDGET_ID}`,
          }),
        );
        expect(resAmpFloodView.status).toBe(413);

        // 3. Single-label intranet/k8s hosts & private/rebinding icon_url / remote image SSRF blocked
        expect(isBlockedRemoteImageHost("intranet")).toBe(true);
        expect(isBlockedRemoteImageHost("jenkins.")).toBe(true);
        expect(isBlockedRemoteImageHost("api.default.svc.cluster.local")).toBe(true);
        expect(isBlockedRemoteImageHost("cdn.example.com")).toBe(false);

        expect(isValidWidgetIconUrl("http://127.0.0.1:8080/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("http://169.254.169.254/latest/meta-data/")).toBe(false);
        expect(isValidWidgetIconUrl("https://intranet/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("https://127.0.0.1.nip.io/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("https://cdn.tokki.app/icons/bot.webp")).toBe(true);
      });

      test("2026-11-26 Hardening: self-heals Upstash ERR_NO_KEYS_CONFIGURED & degraded syncKeys while preserving L1 EXHAUSTED states, blocks malformed JSON / \\uXXXX escape / %XX form bombs (413 & 403), and blocks IPv6 link-local/multicast/Teredo/cloud SSRF", async () => {
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );
        const { isBlockedRemoteImageHost } = await import(
          "../src/endpoints/v2/llm-endpoints"
        );
        const { isValidWidgetIconUrl } = await import("../lib/url-guard");

        // 1. UpstashRedisKeyStore reconciles deferred syncKeys AND self-heals mid-flight ERR_NO_KEYS_CONFIGURED without resurrecting L1 EXHAUSTED keys
        const origFetch = globalThis.fetch;
        try {
          let phase: "down" | "evicted" | "healthy" = "down";
          let evalCount = 0;
          const pipelines: any[][][] = [];

          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.url;
            if (url.startsWith("https://mock-upstash-20261126.local")) {
              if (phase === "down") {
                return new Response("Timeout", { status: 504 });
              }
              if (url.endsWith("/pipeline")) {
                const cmds = JSON.parse(String(init?.body ?? "[]"));
                pipelines.push(cmds);
                return new Response(
                  JSON.stringify(cmds.map(() => ({ result: "OK" }))),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (url.endsWith("/eval")) {
                evalCount++;
                if (phase === "evicted" && evalCount === 1) {
                  phase = "healthy";
                  return new Response(
                    JSON.stringify({ result: [null, "ERR_NO_KEYS_CONFIGURED"] }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }
                return new Response(
                  JSON.stringify({ result: ["k-good", "k-good:2000:nonce"] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
            }
            return origFetch(input, init);
          }) as any;

          const mem = new MemoryKeyStore();
          const upstash = new UpstashRedisKeyStore(
            "https://mock-upstash-20261126.local",
            "tok",
            { timeoutMs: 50, breakerDurationMs: 60_000, memoryFallback: mem },
          );
          await upstash.syncKeys([
            { id: "k-dead", apiKey: "sk-1", accountId: "acc-dead", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "k-good", apiKey: "sk-2", accountId: "acc-good", tier: 0, weight: 10, maxConcurrency: 5 },
          ]);
          // Exhaust k-dead in L1 (simulating an earlier 402 that was already flushed before Redis eviction)
          await mem.releaseKey("k-dead", "init-402", 402, Infinity, "Bankrupt");

          // Redis recovers from cold-start timeout, then reports ERR_NO_KEYS_CONFIGURED on first eval (simulated eviction)
          phase = "evicted";
          const resLease = await upstash.reserveKey();
          expect(resLease?.keyId).toBe("k-good");
          expect(evalCount).toBe(2);
          const allCmds = pipelines.flat();
          expect(
            allCmds.some(
              (c) => c[0] === "SADD" && c[1] === "openrouter:keys:list",
            ),
          ).toBe(true);
          expect(
            allCmds.some(
              (c) =>
                c[0] === "HSET" &&
                c[1] === "openrouter:key:k-dead" &&
                c[3] === "EXHAUSTED",
            ),
          ).toBe(true);
        } finally {
          globalThis.fetch = origFetch;
        }

        // 2. Malformed JSON oversized bombs -> HTTP 413, small malformed JSON on /v2/ask & /v2/widget/create-thread -> HTTP 403
        const resMalformedBombAsk = await postJson(
          app,
          "/v2/ask",
          `{"widgetId":"unreg","message":"${"M".repeat(5000)}`,
        );
        expect(resMalformedBombAsk.status).toBe(413);

        const resMalformedBombView = await postJson(
          app,
          "/v2/widget/view",
          `{"widgetId":"${"V".repeat(2500)}`,
        );
        expect(resMalformedBombView.status).toBe(413);

        const resMalformedSmallAsk = await postJson(app, "/v2/ask", `{broken-json`);
        expect(resMalformedSmallAsk.status).toBe(403);

        const resMalformedSmallThread = await postJson(
          app,
          "/v2/widget/create-thread",
          `{broken-json`,
        );
        expect(resMalformedSmallThread.status).toBe(403);

        // 3. \uXXXX 6x JSON escape-amplification & %XX URL-encoded form amplification -> HTTP 413
        const unicodeEscapedView = `{"widgetId":"${"\\u0041".repeat(1900)}"}`;
        const resUnicodeView = await postJson(app, "/v2/widget/view", unicodeEscapedView);
        expect(resUnicodeView.status).toBe(413);

        const unicodeEscapedAskMsg = `{"widgetId":"${VALID_WIDGET_ID}","message":"${"\\u0041".repeat(3800)}"}`;
        const resUnicodeAsk = await postJson(app, "/v2/ask", unicodeEscapedAskMsg);
        expect(resUnicodeAsk.status).toBe(413);

        const unicodeEscapedAux = `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","browserInfo":{"x":"${"\\u0041".repeat(1800)}"}}`;
        const resUnicodeAux = await postJson(app, "/v2/ask", unicodeEscapedAux);
        expect(resUnicodeAux.status).toBe(413);

        const resFormUrlEncodedBomb = await app.handle(
          new Request("http://localhost/v2/widget/view", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=${"%E2%82%AC".repeat(1500)}`,
          }),
        );
        expect(resFormUrlEncodedBomb.status).toBe(413);

        const resFormAskExtraBomb = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `widgetId=${VALID_WIDGET_ID}&message=hi&junk=${"X".repeat(20_000)}`,
          }),
        );
        expect(resFormAskExtraBomb.status).toBe(413);

        // 4. IPv6 Link-Local fe80::/10 (fe90::1), Multicast ff00::/8 (ff02::1), Site-Local fec0::1, Teredo 2001::1, & cloud internal suffixes blocked
        expect(isValidWidgetIconUrl("http://[fe90::1]/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("http://[ff02::1]/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("http://[fec0::1]/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("http://[2001::1]/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("https://ip-10-0-0-1.ec2.internal/icon.png")).toBe(false);
        expect(isValidWidgetIconUrl("https://nip.io/icon.png")).toBe(false);

        expect(isBlockedRemoteImageHost("ip-10-0-0-1.ec2.internal")).toBe(true);
        expect(isBlockedRemoteImageHost("vm.internal.cloudapp.net")).toBe(true);
        expect(isBlockedRemoteImageHost("nip.io")).toBe(true);
      });

      test("2026-12-03 Hardening: syncs sub-threshold fail-open consecutiveFailures via ARGV[6], classifies single-key OpenAICompatibleProvider deadline timeouts as 504, guards 0-byte chunked non-JSON streams with 403, and blocks multi-field \\uXXXX aux amplification with 413", async () => {
        const { OpenAICompatibleProvider } = await import("../lib/llm/openai-compatible");
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import("../lib/llm/key-manager/stores/upstash-redis");

        // 1. Upstash partial fail-open (2 x 503 while Redis down -> 3rd 503 on live Redis) passes ARGV[6]="3" & syncs ACTIVE consecutive_failures
        const origFetch = globalThis.fetch;
        try {
          let redisDown = false;
          const evalCalls: any[][] = [];
          const pipelineCmds: any[][][] = [];
          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(String(input), init);
            const url = new URL(req.url);
            if (url.origin === "https://mock-upstash-20261203.local") {
              if (redisDown) throw new Error("Upstash unreachable");
              if (url.pathname === "/pipeline") {
                const cmds = (await req.json()) as any[][];
                pipelineCmds.push(cmds);
                return Response.json(cmds.map(() => ({ result: "OK" })));
              }
              if (url.pathname === "/eval") {
                const body = (await req.json()) as any[];
                evalCalls.push(body);
                const script = String(body[0] ?? "");
                if (script.includes("ZREMRANGEBYSCORE")) {
                  return Response.json({ result: ["k-sub", `k-sub:${Date.now()}:n`] });
                }
                return Response.json({ result: "OK" });
              }
            }
            return origFetch(input, init);
          }) as any;

          const mem = new MemoryKeyStore();
          const upstash = new UpstashRedisKeyStore(
            "https://mock-upstash-20261203.local",
            "tok",
            { timeoutMs: 50, breakerDurationMs: 40, memoryFallback: mem },
          );
          await upstash.syncKeys([
            { id: "k-sub", apiKey: "sk-sub", tier: 0, weight: 10, maxConcurrency: 5 },
          ]);

          redisDown = true;
          const r1 = await upstash.reserveKey();
          await upstash.releaseKey("k-sub", r1!.leaseToken, 503, 2500, "503 #1");
          const r2 = await upstash.reserveKey();
          await upstash.releaseKey("k-sub", r2!.leaseToken, 503, 2500, "503 #2");

          await new Promise((r) => setTimeout(r, 55));
          redisDown = false;
          const r3 = await upstash.reserveKey();
          await upstash.releaseKey("k-sub", r3!.leaseToken, 503, 2500, "503 #3");

          const states = await upstash.getAllStates();
          expect(states[0]?.status).toBe("TRANSIENT_BACKOFF");
          const lastEval = evalCalls[evalCalls.length - 1];
          expect(lastEval?.[8]).toBe("3");
          expect(
            pipelineCmds
              .flat()
              .some((c) => c[0] === "HSET" && c.includes("consecutive_failures") && c.includes("2")),
          ).toBe(true);
        } finally {
          globalThis.fetch = origFetch;
        }

        // 2. Single-key OpenAICompatibleProvider throws TimeoutError (504 DEADLINE_TIMEOUT) instead of AbortError / silent truncation
        const origFetch2 = globalThis.fetch;
        try {
          globalThis.fetch = (async (_input: any, init?: RequestInit) => {
            await new Promise<void>((_, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
            return new Response("OK");
          }) as any;

          const singleProvider = new OpenAICompatibleProvider({
            name: "single-timeout-test",
            baseUrl: "https://mock-single-20261203.local",
            apiKey: "sk-test-single-123456",
            defaultModel: "gpt-4o-mini",
          });

          const deadlineCtrl = new AbortController();
          setTimeout(() => {
            deadlineCtrl.abort(
              Object.assign(new Error("Operation timed out after 30ms"), { name: "TimeoutError" }),
            );
          }, 30);

          let caught: any = null;
          try {
            for await (const _tk of singleProvider.stream(
              { messages: [{ role: "user", content: "hi" }] },
              deadlineCtrl.signal,
            )) {
              /* unreachable */
            }
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeTruthy();
          expect(caught.name).toBe("TimeoutError");
          expect(caught.statusCode).toBe(504);
          expect(caught.code).toBe("DEADLINE_TIMEOUT");
        } finally {
          globalThis.fetch = origFetch2;
        }

        // 3. 0-byte chunked text/plain & octet-stream requests return clean HTTP 403 without Body-already-used crash
        const makeZeroByteStream = () =>
          new ReadableStream<Uint8Array>({
            start(c) {
              c.close();
            },
          });

        const zeroPlainAsk = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: makeZeroByteStream(),
            duplex: "half",
          } as any),
        );
        expect(zeroPlainAsk.status).toBe(403);

        const zeroOctetThread = await app.handle(
          new Request("http://localhost/v2/widget/create-thread", {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: makeZeroByteStream(),
            duplex: "half",
          } as any),
        );
        expect(zeroOctetThread.status).toBe(403);

        // 4. \uXXXX escape-amplified threadId & combined aux fields on /v2/ask return HTTP 413
        const resThreadEscapeBomb = await postJson(
          app,
          "/v2/ask",
          `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","threadId":"${"\\u0041".repeat(800)}"}`,
        );
        expect(resThreadEscapeBomb.status).toBe(413);

        const resMultiAuxEscapeBomb = await postJson(
          app,
          "/v2/ask",
          `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","threadId":"${"\\u0041".repeat(380)}","browserInfo":"${"\\u0042".repeat(450)}","search":"${"\\u0043".repeat(450)}"}`,
        );
        expect(resMultiAuxEscapeBomb.status).toBe(413);
      });

      test("2026-12-04 Hardening: reconciles Upstash fail-open network drops (status=0, cooldown>0), aborts single-key tarpitted error bodies on deadline (504), and redacts DB store log secrets", async () => {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );
        const { OpenAICompatibleProvider } = await import(
          "../lib/llm/openai-compatible"
        );

        // 1. Upstash fail-open status=0 network-drop reconciliation (2 drops offline + 3rd drop on recovery -> TRANSIENT_BACKOFF in Redis)
        const redisHashes = new Map<string, Record<string, string>>();
        let redisDown = false;
        const origFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const url = String(input);
            if (redisDown) {
              throw new TypeError("fetch failed: Upstash offline");
            }
            const body = JSON.parse(String(init?.body || "[]"));
            if (url.endsWith("/pipeline")) {
              return new Response(
                JSON.stringify(
                  body.map((cmd: string[]) => {
                    const op = cmd[0]?.toUpperCase();
                    if (op === "HSET") {
                      const key = cmd[1];
                      const h = redisHashes.get(key) || {};
                      for (let i = 2; i < cmd.length; i += 2) {
                        h[cmd[i]] = String(cmd[i + 1]);
                      }
                      redisHashes.set(key, h);
                      return { result: 1 };
                    }
                    if (op === "HSETNX") {
                      const key = cmd[1];
                      const h = redisHashes.get(key) || {};
                      if (!(cmd[2] in h)) h[cmd[2]] = String(cmd[3]);
                      redisHashes.set(key, h);
                      return { result: 1 };
                    }
                    return { result: "OK" };
                  }),
                ),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.endsWith("/eval")) {
              const [_script, _numKeys, keyArg, ...argv] = body;
              if (argv.length === 4) {
                return new Response(
                  JSON.stringify({ result: ["k-nd", "k-nd:1:tok"] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              const hashKey = String(keyArg).startsWith("openrouter:key:")
                ? String(keyArg)
                : `openrouter:key:${keyArg}`;
              const status = Number(argv[1] ?? 0);
              const cd = Number(argv[2] ?? 0);
              const minConsec = Number(argv[5] ?? 0);
              const h = redisHashes.get(hashKey) || {
                state: "ACTIVE",
                consecutive_failures: "0",
              };
              if (status >= 500 || (status === 0 && cd > 0) || status === 408) {
                let fails = Number(h.consecutive_failures || "0") + 1;
                if (minConsec > fails) fails = minConsec;
                h.consecutive_failures = String(fails);
                if (fails >= 3) {
                  h.state = "TRANSIENT_BACKOFF";
                  h.cooldown_until = String(Date.now() + cd);
                }
                h.last_error_code = String(status);
                redisHashes.set(hashKey, h);
              }
              return new Response(JSON.stringify({ result: "OK" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
          }) as any;

          const store = new UpstashRedisKeyStore(
            "https://mock-upstash-20261204.local",
            "tok",
            { breakerDurationMs: 35 },
          );
          await store.syncKeys([
            { id: "k-nd", apiKey: "sk-nd", tier: 0, weight: 10, maxConcurrency: 5 },
          ]);

          redisDown = true;
          const l1a = await store.reserveKey();
          await store.releaseKey(l1a!.keyId, l1a!.leaseToken, 0, 2000, "ECONNRESET #1");
          const l1b = await store.reserveKey();
          await store.releaseKey(l1b!.keyId, l1b!.leaseToken, 0, 2000, "ECONNRESET #2");

          await new Promise((r) => setTimeout(r, 45));
          redisDown = false;

          const l2c = await store.reserveKey();
          await store.releaseKey(l2c!.keyId, l2c!.leaseToken, 0, 2000, "ECONNRESET #3");

          const redisState = redisHashes.get("openrouter:key:k-nd");
          expect(redisState?.state).toBe("TRANSIENT_BACKOFF");
          expect(redisState?.consecutive_failures).toBe("3");
          expect(redisState?.last_error_code).toBe("0");
        } finally {
          globalThis.fetch = origFetch;
        }

        // 2. Single-key OpenAICompatibleProvider aborts stalled non-2xx error body immediately on deadline TimeoutError (504)
        const origFetchTarpit = globalThis.fetch;
        try {
          globalThis.fetch = (async () => {
            const stalledBody = new ReadableStream<Uint8Array>({ start() {} });
            return new Response(stalledBody, { status: 400, statusText: "Bad Request" });
          }) as any;

          const prov = new OpenAICompatibleProvider({
            name: "single-err-tarpit",
            baseUrl: "https://mock-tarpit-20261204.local",
            apiKey: "sk-test-tarpit-123456",
            defaultModel: "gpt-4o-mini",
          });
          const ctrl = new AbortController();
          const t0 = Date.now();
          setTimeout(() => {
            ctrl.abort(
              Object.assign(new Error("Operation timed out after 30ms"), {
                name: "TimeoutError",
              }),
            );
          }, 30);

          let errCaught: any = null;
          try {
            await prov.preStreamHandshake(
              { messages: [{ role: "user", content: "probe" }] },
              ctrl.signal,
            );
          } catch (e) {
            errCaught = e;
          }
          const elapsed = Date.now() - t0;
          expect(errCaught).toBeTruthy();
          expect(errCaught.name).toBe("TimeoutError");
          expect(errCaught.statusCode).toBe(504);
          expect(errCaught.code).toBe("DEADLINE_TIMEOUT");
          expect(elapsed).toBeLessThan(500);
        } finally {
          globalThis.fetch = origFetchTarpit;
        }

        // 3. widget-store.ts & chat-store.ts redact database error logs against DSN / sb_secret_* leaks
        const widgetStoreSrc = fs.readFileSync(
          path.resolve(__dirname, "../lib/widget-store.ts"),
          "utf-8",
        );
        const chatStoreSrc = fs.readFileSync(
          path.resolve(__dirname, "../lib/chat-store.ts"),
          "utf-8",
        );
        expect(widgetStoreSrc).not.toContain("error.message,\n        );");
        expect(chatStoreSrc).not.toContain("error.message);");
        expect(chatStoreSrc).toContain("redactSecrets(error.message)");
      });

      test("2026-12-05 Hardening: reclaims ZSET lease (ZCARD == 0) on pre-stream handshake abort race in /v2/ask and protects Redis EXHAUSTED/DISABLED keys during reconcileL1StatesToRedis()", async () => {
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");
        const { MemoryKeyStore } = await import(
          "../lib/llm/key-manager/stores/memory"
        );
        const {
          getKeyStore,
          resetCachedProviderForTesting,
        } = await import("../lib/llm/factory");
        const { UpstashRedisKeyStore } = await import(
          "../lib/llm/key-manager/stores/upstash-redis"
        );

        // 1. Pre-stream abort race between preStreamHandshake() completion and ReadableStream entry MUST reclaim ZSET lease (ZCARD == 0)
        const origFetchRace = globalThis.fetch;
        const prevOrKeys = process.env.OPENROUTER_API_KEYS;
        const raceCtrl = new AbortController();
        try {
          process.env.OPENROUTER_API_KEYS = JSON.stringify([
            { id: "k-race-1", apiKey: "sk-or-race-123456", accountId: "acc-race", tier: 0, weight: 10, maxConcurrency: 5 },
          ]);
          resetCachedProviderForTesting();
          const store = getKeyStore();

          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.url;
            if (String(url).includes("openrouter.ai")) {
              // Schedule client abort on microtask right after upstream 200 OK headers resolve
              // so acknowledgeHandshake() completes and abort fires right before /v2/ask enters streamFromHandshake()
              setTimeout(() => raceCtrl.abort(), 0);
              const sseStream = new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(
                    new TextEncoder().encode(
                      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
                    ),
                  );
                },
              });
              return new Response(sseStream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            return origFetchRace(input, init);
          }) as any;

          // Also directly verify RotatingLLMProvider.preStreamHandshake cleanupAttempt contract
          const directMem = new MemoryKeyStore();
          const cfgMap = new Map([
            [
              "k-direct",
              { id: "k-direct", apiKey: "sk-or-direct-123456", tier: 0, weight: 10, maxConcurrency: 3 },
            ],
          ]);
          await directMem.syncKeys(Array.from(cfgMap.values()));
          const directProv = new RotatingLLMProvider(directMem, cfgMap);
          const hs = await directProv.preStreamHandshake({
            messages: [{ role: "user", content: "probe" }],
          });
          expect(await directMem.getActiveLeaseCount("k-direct")).toBe(1);
          expect(typeof hs.cleanupAttempt).toBe("function");
          await hs.cleanupAttempt?.();
          expect(await directMem.getActiveLeaseCount("k-direct")).toBe(0);
          const directState = (await directMem.getAllStates()).find(
            (s) => s.id === "k-direct",
          );
          expect(directState?.lastStatusCode).toBe(499);

          // Full /v2/ask endpoint race verification
          const askRes = await app.handle(
            new Request("http://localhost/v2/ask", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                widgetId: VALID_WIDGET_ID,
                message: "Pre-stream abort race test",
              }),
              signal: raceCtrl.signal,
            }),
          );
          if (askRes.body) {
            await askRes.body.cancel().catch(() => {});
          }
          expect([200, 499]).toContain(askRes.status);
          await new Promise((r) => setTimeout(r, 15));
          expect(await store.getActiveLeaseCount("k-race-1")).toBe(0);
        } finally {
          globalThis.fetch = origFetchRace;
          if (prevOrKeys === undefined) delete process.env.OPENROUTER_API_KEYS;
          else process.env.OPENROUTER_API_KEYS = prevOrKeys;
          resetCachedProviderForTesting();
        }

        // 2. UpstashRedisKeyStore.reconcileL1StatesToRedis() NEVER overwrites peer-microVM EXHAUSTED / DISABLED states in Redis
        const origFetchSync = globalThis.fetch;
        try {
          let redisAvailable = false;
          const redisStore = new Map<string, Record<string, string>>([
            [
              "openrouter:key:k-peer-402",
              { state: "EXHAUSTED", last_error_code: "402", last_error_message: "Peer microVM wallet empty" },
            ],
            [
              "openrouter:key:k-peer-disabled",
              { state: "DISABLED", last_error_code: "0", last_error_message: "Operator disabled" },
            ],
          ]);

          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const u = String(typeof input === "string" ? input : input.url);
            if (!u.includes("mock-upstash-20261205.local")) {
              return origFetchSync(input, init);
            }
            if (!redisAvailable) {
              return new Response("Cold start timeout", { status: 504 });
            }
            const parsed = JSON.parse(String(init?.body ?? "[]"));
            if (u.endsWith("/pipeline")) {
              const out = parsed.map((cmd: string[]) => {
                const op = String(cmd[0] ?? "").toUpperCase();
                if (op === "HSET") {
                  const hk = cmd[1];
                  const cur = redisStore.get(hk) || {};
                  for (let i = 2; i < cmd.length; i += 2) {
                    cur[cmd[i]] = String(cmd[i + 1]);
                  }
                  redisStore.set(hk, cur);
                } else if (op === "HSETNX") {
                  const hk = cmd[1];
                  const cur = redisStore.get(hk) || {};
                  if (!(cmd[2] in cur)) cur[cmd[2]] = String(cmd[3]);
                  redisStore.set(hk, cur);
                }
                return { result: "OK" };
              });
              return new Response(JSON.stringify(out), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (u.endsWith("/eval")) {
              const script = String(parsed[0] ?? "");
              if (script.includes("ERR_NO_KEYS_CONFIGURED")) {
                return new Response(
                  JSON.stringify({ result: ["k-healthy-peer", "k-healthy-peer:1:tok"] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              const hkRaw = String(parsed[2] ?? "");
              const hk = hkRaw.startsWith("openrouter:key:")
                ? hkRaw
                : `openrouter:key:${hkRaw}`;
              const cur = redisStore.get(hk) || { state: "ACTIVE" };
              // Simulate RELEASE_KEY_LUA & warmupLua guard: preserve EXHAUSTED / DISABLED
              if (cur.state !== "EXHAUSTED" && cur.state !== "DISABLED") {
                if (script.includes("ALREADY_RELEASED")) {
                  const stCode = Number(parsed[4] ?? 0);
                  if (stCode === 429) cur.state = "RATE_LIMITED";
                  else if (stCode >= 500) cur.state = "TRANSIENT_BACKOFF";
                } else if (script.includes("WARMUP")) {
                  cur.state = "WARMUP";
                }
                redisStore.set(hk, cur);
              }
              return new Response(JSON.stringify({ result: "OK" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
          }) as any;

          const memL1 = new MemoryKeyStore();
          const upstash = new UpstashRedisKeyStore(
            "https://mock-upstash-20261205.local",
            "tok",
            { timeoutMs: 50, memoryFallback: memL1 },
          );

          // Cold-start syncKeys fails -> pendingSyncKeys retained
          await upstash.syncKeys([
            { id: "k-peer-402", apiKey: "sk-1", accountId: "acc-1", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "k-peer-disabled", apiKey: "sk-2", accountId: "acc-2", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "k-healthy-peer", apiKey: "sk-3", accountId: "acc-3", tier: 1, weight: 10, maxConcurrency: 5 },
          ]);

          // Local L1 puts k-peer-402 into RATE_LIMITED and k-peer-disabled into WARMUP
          await memL1.releaseKey("k-peer-402", "local-rl", 429, 20_000, "Local 429");
          await memL1.releaseKey("k-peer-disabled", "local-rl2", 429, 1_000, "Local 429");
          (memL1 as any).records.get("k-peer-disabled").state = "WARMUP";

          // Redis comes back online -> reserveKey flushes pendingSyncKeys + reconcileL1StatesToRedis
          redisAvailable = true;
          const got = await upstash.reserveKey();
          expect(got?.keyId).toBe("k-healthy-peer");
          expect(redisStore.get("openrouter:key:k-peer-402")?.state).toBe("EXHAUSTED");
          expect(redisStore.get("openrouter:key:k-peer-disabled")?.state).toBe("DISABLED");
        } finally {
          globalThis.fetch = origFetchSync;
        }
      });

      test("2026-12-06 Hardening: surfaces 504 DEADLINE_TIMEOUT on RotatingLLMProvider mid-stream deadline cancel & chunk stalls, guards Upstash reconcileL1StatesToRedis against clobbering DISABLED/401/monotonic counters, and blocks duplicate-key \\uXXXX aux amplification with 413", async () => {
        const { RotatingLLMProvider } = await import("../lib/llm/rotating-provider");
        const { OpenAICompatibleProvider } = await import("../lib/llm/openai-compatible");
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import("../lib/llm/key-manager/stores/upstash-redis");

        // 1a. RotatingLLMProvider mid-stream deadline cancellation (reader.cancel -> done:true) throws 504 DEADLINE_TIMEOUT instead of silently resolving partial text, while reclaiming ZSET lease
        const origFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async () => {
            const enc = new TextEncoder();
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(
                  enc.encode('data: {"choices":[{"delta":{"content":"Partial "}}]}\n\n'),
                );
                // Hang indefinitely without sending [DONE]
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }) as any;

          const mem = new MemoryKeyStore();
          const cfgMap = new Map([
            [
              "k-deadline",
              { id: "k-deadline", apiKey: "sk-or-dl-123456", tier: 0, weight: 10, maxConcurrency: 3 },
            ],
          ]);
          await mem.syncKeys(Array.from(cfgMap.values()));
          const rot = new RotatingLLMProvider(mem, cfgMap, { chunkTimeoutMs: 25_000 });

          const deadlineCtrl = new AbortController();
          setTimeout(() => {
            deadlineCtrl.abort(
              Object.assign(new Error("Operation timed out after 30ms"), { name: "TimeoutError" }),
            );
          }, 30);

          let caughtErr: any = null;
          const yielded: string[] = [];
          try {
            for await (const tok of rot.stream(
              { messages: [{ role: "user", content: "test" }] },
              deadlineCtrl.signal,
            )) {
              yielded.push(tok);
            }
          } catch (err) {
            caughtErr = err;
          }
          expect(yielded).toEqual(["Partial "]);
          expect(caughtErr).toBeTruthy();
          expect(caughtErr.statusCode).toBe(504);
          expect(caughtErr.code).toBe("DEADLINE_TIMEOUT");
          expect(await mem.getActiveLeaseCount("k-deadline")).toBe(0);
          const dlState = (await mem.getAllStates()).find((s) => s.id === "k-deadline");
          expect(dlState?.lastStatusCode).toBe(504);
          expect(dlState?.consecutiveFailures).toBe(1);

          // 1b. Chunk stall timeout attaches statusCode=504 & code=DEADLINE_TIMEOUT on both providers
          const rotStall = new RotatingLLMProvider(mem, cfgMap, { chunkTimeoutMs: 50 });
          let stallErr: any = null;
          try {
            for await (const _t of rotStall.stream({ messages: [{ role: "user", content: "stall" }] })) {
              // consume first chunk then stall
            }
          } catch (err) {
            stallErr = err;
          }
          expect(stallErr?.statusCode).toBe(504);
          expect(stallErr?.code).toBe("DEADLINE_TIMEOUT");
          expect(await mem.getActiveLeaseCount("k-deadline")).toBe(0);

          const singleStall = new OpenAICompatibleProvider({
            name: "single-stall",
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: "sk-single-stall-123456",
            defaultModel: "openai/gpt-4o-mini",
            chunkTimeoutMs: 50,
          });
          let singleStallErr: any = null;
          try {
            for await (const _t of singleStall.stream({ messages: [{ role: "user", content: "stall" }] })) {
              // consume first chunk then stall
            }
          } catch (err) {
            singleStallErr = err;
          }
          expect(singleStallErr?.statusCode).toBe(504);
          expect(singleStallErr?.code).toBe("DEADLINE_TIMEOUT");
        } finally {
          globalThis.fetch = origFetch;
        }

        // 2. UpstashRedisKeyStore.reconcileL1StatesToRedis() preserves DISABLED / 401 revocations and monotonic higher failure counters in Redis
        const origFetchRedis = globalThis.fetch;
        try {
          let redisReady = false;
          const redisHashes = new Map<string, Record<string, string>>([
            [
              "openrouter:key:k-op-disabled",
              { state: "DISABLED", last_error_code: "0", consecutive_failures: "0", consecutive_429s: "0" },
            ],
            [
              "openrouter:key:k-peer-401",
              { state: "EXHAUSTED", last_error_code: "401", consecutive_failures: "0", consecutive_429s: "0" },
            ],
            [
              "openrouter:key:k-peer-high-cnt",
              { state: "ACTIVE", consecutive_failures: "4", consecutive_429s: "5" },
            ],
          ]);

          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const u = String(typeof input === "string" ? input : input.url);
            if (!u.includes("mock-upstash-20261206.local")) {
              return origFetchRedis(input, init);
            }
            if (!redisReady) {
              return new Response("Cold start unavailable", { status: 503 });
            }
            const parsed = JSON.parse(String(init?.body ?? "[]"));
            if (u.endsWith("/pipeline")) {
              const out = parsed.map((cmd: string[]) => {
                const op = String(cmd[0] ?? "").toUpperCase();
                if (op === "HMGET") {
                  const hk = cmd[1];
                  const cur = redisHashes.get(hk) || {};
                  return {
                    result: cmd.slice(2).map((field) => (field in cur ? cur[field] : null)),
                  };
                }
                if (op === "HSET") {
                  const hk = cmd[1];
                  const cur = redisHashes.get(hk) || {};
                  for (let i = 2; i < cmd.length; i += 2) {
                    cur[cmd[i]] = String(cmd[i + 1]);
                  }
                  redisHashes.set(hk, cur);
                } else if (op === "HSETNX") {
                  const hk = cmd[1];
                  const cur = redisHashes.get(hk) || {};
                  if (!(cmd[2] in cur)) cur[cmd[2]] = String(cmd[3]);
                  redisHashes.set(hk, cur);
                }
                return { result: "OK" };
              });
              return new Response(JSON.stringify(out), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (u.endsWith("/eval")) {
              const script = String(parsed[0] ?? "");
              if (script.includes("ERR_NO_KEYS_CONFIGURED")) {
                return new Response(
                  JSON.stringify({ result: ["k-peer-high-cnt", "k-peer-high-cnt:1:tok"] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              const hkRaw = String(parsed[2] ?? "");
              const hk = hkRaw.startsWith("openrouter:key:") ? hkRaw : `openrouter:key:${hkRaw}`;
              const cur = redisHashes.get(hk) || { state: "ACTIVE" };
              if (script.includes("ALREADY_RELEASED")) {
                const stCode = Number(parsed[4] ?? 0);
                if (stCode === 402 && cur.state !== "DISABLED") {
                  const prevCode = Number(cur.last_error_code ?? 0);
                  if (!(cur.state === "EXHAUSTED" && (prevCode === 401 || prevCode === 403))) {
                    cur.state = "EXHAUSTED";
                    cur.last_error_code = "402";
                  }
                }
                redisHashes.set(hk, cur);
              } else if (script.includes("min_f > cur_f")) {
                if (cur.state !== "EXHAUSTED" && cur.state !== "DISABLED") {
                  const minF = Number(parsed[3] ?? 0);
                  const min429 = Number(parsed[4] ?? 0);
                  if (minF > Number(cur.consecutive_failures ?? 0)) {
                    cur.consecutive_failures = String(minF);
                  }
                  if (min429 > Number(cur.consecutive_429s ?? 0)) {
                    cur.consecutive_429s = String(min429);
                  }
                  redisHashes.set(hk, cur);
                }
              }
              return new Response(JSON.stringify({ result: "OK" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
          }) as any;

          const memL1 = new MemoryKeyStore();
          const upstash = new UpstashRedisKeyStore(
            "https://mock-upstash-20261206.local",
            "tok",
            { timeoutMs: 50, memoryFallback: memL1 },
          );
          await upstash.syncKeys([
            { id: "k-op-disabled", apiKey: "sk-1", accountId: "acc-a", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "k-peer-401", apiKey: "sk-2", accountId: "acc-b", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "k-peer-high-cnt", apiKey: "sk-3", accountId: "acc-c", tier: 1, weight: 10, maxConcurrency: 5 },
          ]);

          // Simulate L1 having 402 EXHAUSTED on k-op-disabled & k-peer-401, and smaller counters (1, 0) on k-peer-high-cnt
          await memL1.releaseKey("k-op-disabled", "l1-402a", 402, Infinity, "Wallet empty");
          await memL1.releaseKey("k-peer-401", "l1-402b", 402, Infinity, "Wallet empty");
          await memL1.releaseKey("k-peer-high-cnt", "l1-503", 503, 2000, "Single 503");

          redisReady = true;
          const reserved = await upstash.reserveKey();
          expect(reserved?.keyId).toBe("k-peer-high-cnt");
          expect(redisHashes.get("openrouter:key:k-op-disabled")?.state).toBe("DISABLED");
          expect(redisHashes.get("openrouter:key:k-peer-401")?.last_error_code).toBe("401");
          expect(redisHashes.get("openrouter:key:k-peer-high-cnt")?.consecutive_failures).toBe("4");
          expect(redisHashes.get("openrouter:key:k-peer-high-cnt")?.consecutive_429s).toBe("5");
        } finally {
          globalThis.fetch = origFetchRedis;
        }

        // 3. Duplicate-key \uXXXX escape amplification across browserInfo/search on /v2/ask is blocked with HTTP 413
        const esc260 = "\\u0041".repeat(260); // 1,560 raw wire chars -> 260 parsed chars
        const dupEscAskBody =
          `{"widgetId":"${VALID_WIDGET_ID}","message":"hi","browserInfo":"${esc260}","browserInfo":"${esc260}"}`;
        expect(dupEscAskBody.length).toBeLessThan(4000);
        const dupRes = await app.handle(
          new Request("http://localhost/v2/ask", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: dupEscAskBody,
          }),
        );
        expect(dupRes.status).toBe(413);
      });

      test("2026-12-07 Hardening: blocks x-www-form-urlencoded %XX wire-amplification bombs (413), isolates non-fatal acknowledgeHandshake errors without leaking HTTP 200 streams, preserves Redis DISABLED/EXHAUSTED/monotonic counters in flushPendingExhaustionsToRedis, and redacts GitHub PATs", async () => {
        const { executeWithResilientFailover } = await import("../lib/llm/key-manager/executor");
        const { MemoryKeyStore } = await import("../lib/llm/key-manager/stores/memory");
        const { UpstashRedisKeyStore } = await import("../lib/llm/key-manager/stores/upstash-redis");
        const { redactSecrets } = await import("../lib/url-guard");

        // 1. x-www-form-urlencoded 9x UTF-8 percent-encoding (%EA%B0%80 -> '가') wire-amplification blocked with HTTP 413
        const pctAmp1700 = "%EA%B0%80".repeat(1700); // 15,300 wire chars -> 1,700 decoded chars (<= 2,000)
        for (const formBody of [
          `widgetId=${VALID_WIDGET_ID}&message=hi&browserInfo=${pctAmp1700}`,
          `widgetId=${VALID_WIDGET_ID}&message=hi&threadId=${pctAmp1700}`,
          `widgetId=${VALID_WIDGET_ID}&message=hi&accessToken=${pctAmp1700}`,
          `widgetId=${VALID_WIDGET_ID}&message=hi&junk=${pctAmp1700}`,
          `widgetId=${VALID_WIDGET_ID}&message=hi&__proto__=${pctAmp1700}`,
          `widgetId=${pctAmp1700}&message=hi`,
          `widgetId=${VALID_WIDGET_ID}&message=hi&browserInfo=${"%EA%B0%80".repeat(380)}&browserInfo=${"%EA%B0%80".repeat(380)}`,
        ]) {
          const resAskForm = await app.handle(
            new Request("http://localhost/v2/ask", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: formBody,
            }),
          );
          expect(resAskForm.status).toBe(413);
        }

        const pctAmp420 = "%EA%B0%80".repeat(420); // 3,780 wire chars (> 2,100) -> 420 decoded chars (<= 2,000)
        for (const ctFormBody of [
          `widgetId=${VALID_WIDGET_ID}&junk=${pctAmp420}`,
          `widgetId=${VALID_WIDGET_ID}&__proto__=${pctAmp420}`,
        ]) {
          const resCtForm = await app.handle(
            new Request("http://localhost/v2/widget/create-thread", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: ctFormBody,
            }),
          );
          expect(resCtForm.status).toBe(413);
        }

        // 2. executeWithResilientFailover does not leak established HTTP 200 stream or double-bill on non-fatal acknowledgeHandshake throw
        const memAck = new MemoryKeyStore();
        const cfgMap = new Map([
          ["k-primary", { id: "k-primary", apiKey: "sk-1", tier: 0, weight: 10, maxConcurrency: 5 }],
          ["k-backup", { id: "k-backup", apiKey: "sk-2", tier: 1, weight: 10, maxConcurrency: 5 }],
        ]);
        await memAck.syncKeys(Array.from(cfgMap.values()));
        let upstreamDispatches = 0;
        const faultyAckStore = new Proxy(memAck, {
          get(target, prop, receiver) {
            if (prop === "acknowledgeHandshake") {
              return async () => {
                throw new Error("Simulated transient telemetry error");
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const hs = await executeWithResilientFailover(
          faultyAckStore,
          cfgMap,
          async () => {
            upstreamDispatches++;
            return new Response("data: [DONE]\n\n", { status: 200 });
          },
          3,
        );
        expect(upstreamDispatches).toBe(1);
        expect(hs.keyId).toBe("k-primary");
        await memAck.releaseKey(hs.keyId, hs.leaseToken, 200, 0);
        expect(await memAck.getActiveLeaseCount("k-primary")).toBe(0);

        // 3. flushPendingExhaustionsToRedis preserves DISABLED / EXHAUSTED states and merges higher remote consecutive counters on ACTIVE cooldown sync
        const origFetch = globalThis.fetch;
        try {
          let down = false;
          const remoteHashes = new Map<string, Record<string, string>>([
            ["openrouter:key:k-disabled-cd", { state: "DISABLED", consecutive_failures: "0", consecutive_429s: "0" }],
            ["openrouter:key:k-mono-cd", { state: "ACTIVE", consecutive_failures: "5", consecutive_429s: "6" }],
          ]);
          globalThis.fetch = (async (input: any, init?: RequestInit) => {
            const u = typeof input === "string" ? input : input.url;
            if (!u.startsWith("https://mock-upstash-20261207.local")) {
              return origFetch(input, init);
            }
            if (down) return new Response("Unavailable", { status: 503 });
            if (u.endsWith("/pipeline")) {
              const cmds = JSON.parse(String(init?.body ?? "[]")) as any[][];
              const results = cmds.map((cmd) => {
                const op = String(cmd[0] ?? "").toUpperCase();
                if (op === "HMGET") {
                  const rec = remoteHashes.get(String(cmd[1])) || {};
                  return { result: cmd.slice(2).map((f: string) => rec[f] ?? null) };
                }
                if (op === "HSET") {
                  const hk = String(cmd[1]);
                  const rec = remoteHashes.get(hk) || {};
                  for (let idx = 2; idx + 1 < cmd.length; idx += 2) {
                    rec[String(cmd[idx])] = String(cmd[idx + 1]);
                  }
                  remoteHashes.set(hk, rec);
                }
                return { result: "OK" };
              });
              return Response.json(results);
            }
            if (u.endsWith("/eval")) {
              return Response.json({ result: ["k-mono-cd", "k-mono-cd:1:n"] });
            }
            return Response.json({ result: "OK" });
          }) as any;

          const mem = new MemoryKeyStore();
          const upstash = new UpstashRedisKeyStore(
            "https://mock-upstash-20261207.local",
            "tok",
            { timeoutMs: 50, breakerDurationMs: 40, memoryFallback: mem },
          );
          await upstash.syncKeys([
            { id: "k-disabled-cd", apiKey: "sk-d", tier: 0, weight: 10, maxConcurrency: 5 },
            { id: "k-mono-cd", apiKey: "sk-m", tier: 0, weight: 10, maxConcurrency: 5 },
          ]);

          down = true;
          const rA = await upstash.reserveKey();
          await upstash.releaseKey("k-disabled-cd", rA?.leaseToken ?? "l-a", 503, 2000, " single 503");
          await upstash.releaseKey("k-mono-cd", "l-m", 503, 2000, "single 503");

          await new Promise((r) => setTimeout(r, 50));
          down = false;
          await upstash.reserveKey();

          expect(remoteHashes.get("openrouter:key:k-disabled-cd")?.state).toBe("DISABLED");
          expect(remoteHashes.get("openrouter:key:k-disabled-cd")?.consecutive_failures).toBe("0");
          expect(remoteHashes.get("openrouter:key:k-mono-cd")?.consecutive_failures).toBe("5");
          expect(remoteHashes.get("openrouter:key:k-mono-cd")?.consecutive_429s).toBe("6");
        } finally {
          globalThis.fetch = origFetch;
        }

        // 4. redactSecrets scrubs GitHub classic & fine-grained PATs
        const scrubbed = redactSecrets(
          "Upstream leaked ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 and github_pat_11ABCDEFG01234567890_secretXYZ",
        );
        expect(scrubbed).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");
        expect(scrubbed).not.toContain("github_pat_11ABCDEFG01234567890_secretXYZ");
        expect(scrubbed).toContain("[REDACTED]");
      });
    });
  });
});
