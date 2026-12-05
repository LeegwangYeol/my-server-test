import { describe, expect, it, beforeAll } from "bun:test";
import { createApp } from "../src/app";

type App = Awaited<ReturnType<typeof createApp>>;

describe("Sequential 28 Endpoints Full Verification Suite", () => {
  let app: App;

  beforeAll(async () => {
    process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || "test-admin-secret-token";
    process.env.MAIL_SEND_TOKEN = process.env.MAIL_SEND_TOKEN || "test-mail-token";
    app = await createApp(true);
  });

  const req = (path: string, init?: RequestInit) =>
    new Request(`http://localhost${path}`, init);

  const jsonPost = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    req(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  // ==========================================
  // Section 1: Public & Documentation (4 endpoints)
  // ==========================================
  describe("Category 1: Public & Core Documentation", () => {
    it("[01/28] GET / -> 200 OK (Swagger UI / Scalar API Reference)", async () => {
      const res = await app.handle(req("/"));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("API Reference");
    });

    it("[02/28] GET /json -> 200 OK (OpenAPI 3.0.3 Spec JSON)", async () => {
      const res = await app.handle(req("/json"));
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.openapi).toBe("3.0.3");
      expect(data.info.title).toBe("API Documentation");
      expect(data.paths).toBeDefined();
    });

    it("[03/28] GET /v1/healthz -> 200 OK ('OK' Liveness probe)", async () => {
      const res = await app.handle(req("/v1/healthz"));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("OK");
    });

    it("[04/28] GET /v1/heartbeat -> 200 OK (Diagnostic JSON)", async () => {
      const res = await app.handle(req("/v1/heartbeat"));
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.status).toBe("alive");
      expect(data.timestamp).toBeDefined();
      expect(typeof data.uptimeMs).toBe("number");
      expect(typeof data.node).toBe("string");
    });
  });

  // ==========================================
  // Section 2: YouTube API (9 endpoints)
  // ==========================================
  describe("Category 2: YouTube OAuth & Management API", () => {
    it("[05/28] POST /v1/youtube/auth/create -> 200 OK (OAuth URL generation & validation)", async () => {
      // 1. Valid payload
      const validRes = await app.handle(
        jsonPost("/v1/youtube/auth/create", {
          clientId: "123456789-abcdefg.apps.googleusercontent.com",
          clientSecret: "GOCSPX-abcdef123456",
          redirectUri: "https://example.com/oauth/callback",
        }),
      );
      expect(validRes.status).toBe(200);
      const data = (await validRes.json()) as any;
      expect(data.success).toBe(true);
      expect(data.data.url).toContain("accounts.google.com");

      // 2. Schema validation check (Invalid clientId pattern) -> 422
      const invalidRes = await app.handle(
        jsonPost("/v1/youtube/auth/create", {
          clientId: "invalid-client-id",
          clientSecret: "GOCSPX-123",
          redirectUri: "https://example.com",
        }),
      );
      expect(invalidRes.status).toBe(422);
    });

    it("[06/28] GET /v1/youtube/auth/confirm -> 400 Bad Request (OAuth token exchange guard)", async () => {
      // Missing query params -> 400
      const res1 = await app.handle(req("/v1/youtube/auth/confirm"));
      expect(res1.status).toBe(400);
      const data1 = (await res1.json()) as any;
      expect(data1.success).toBe(false);

      // Malformed state -> 400
      const res2 = await app.handle(
        req("/v1/youtube/auth/confirm?code=mock_code&state=not-valid-base64-json"),
      );
      expect(res2.status).toBe(400);
      const data2 = (await res2.json()) as any;
      expect(data2.success).toBe(false);
    });

    it("[07/28] POST /v1/youtube/channel/info -> 400 / 422 (Channel metadata retrieval)", async () => {
      // Missing accessToken -> 422
      const missingRes = await app.handle(jsonPost("/v1/youtube/channel/info", {}));
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/channel/info", { accessToken: "mock-token-xyz" }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    it("[08/28] POST /v1/youtube/video/list -> 400 / 422 (Channel video listing)", async () => {
      // Missing body fields -> 422
      const missingRes = await app.handle(jsonPost("/v1/youtube/video/list", {}));
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/video/list", {
          handle: "test_handle",
          accessToken: "mock-token-xyz",
        }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    it("[09/28] POST /v1/youtube/comment/list -> 400 / 422 (Video comment threads)", async () => {
      // Missing videoId -> 422
      const missingRes = await app.handle(jsonPost("/v1/youtube/comment/list", {}));
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/comment/list", {
          videoId: "mock_vid",
          accessToken: "mock-token-xyz",
        }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    it("[10/28] POST /v1/youtube/comment -> 400 / 422 (Add video comment)", async () => {
      // Missing commentText -> 422
      const missingRes = await app.handle(
        jsonPost("/v1/youtube/comment", { videoId: "mock_vid", accessToken: "tok" }),
      );
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/comment", {
          videoId: "mock_vid",
          commentText: "Test comment",
          accessToken: "mock-token-xyz",
        }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    it("[11/28] POST /v1/youtube/comment/delete -> 400 / 422 (Delete comment)", async () => {
      // Missing commentId -> 422
      const missingRes = await app.handle(jsonPost("/v1/youtube/comment/delete", {}));
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/comment/delete", {
          commentId: "c_123",
          accessToken: "mock-token-xyz",
        }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    it("[12/28] POST /v1/youtube/reply/list -> 400 / 422 (Reply listing for comment)", async () => {
      // Missing parentId -> 422
      const missingRes = await app.handle(jsonPost("/v1/youtube/reply/list", {}));
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/reply/list", {
          parentId: "p_123",
          accessToken: "mock-token-xyz",
        }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });

    it("[13/28] POST /v1/youtube/reply -> 400 / 422 (Post reply to comment)", async () => {
      // Missing text -> 422
      const missingRes = await app.handle(
        jsonPost("/v1/youtube/reply", { parentId: "p_123", accessToken: "tok" }),
      );
      expect(missingRes.status).toBe(422);

      // Invalid token -> 400 handled error
      const res = await app.handle(
        jsonPost("/v1/youtube/reply", {
          parentId: "p_123",
          text: "Test reply",
          accessToken: "mock-token-xyz",
        }),
      );
      expect(res.status).toBe(400);
      const data = (await res.json()) as any;
      expect(data.success).toBe(false);
    });
  });

  // ==========================================
  // Section 3: Widget Client Endpoints (3 endpoints)
  // ==========================================
  describe("Category 3: Widget Core Client API", () => {
    it("[14/28] POST /v2/widget/view -> Tenant config & messages hydration", async () => {
      const res = await app.handle(
        jsonPost("/v2/widget/view", { widgetId: "muryen" }),
      );
      // Locally without live DB, returns either 200 or handled 500 DB proxy error
      expect([200, 500]).toContain(res.status);
      if (res.status === 200) {
        const data = (await res.json()) as any;
        expect(data.success).toBe(true);
        expect(data.widget).toBeDefined();
      }
    });

    it("[15/28] POST /v2/widget/create-thread -> Whitelist Guard (403 unregistered)", async () => {
      // 1. Unregistered widgetId -> 403 Forbidden (Guard 2 Enforcement)
      const resUnregistered = await app.handle(
        jsonPost("/v2/widget/create-thread", { widgetId: "unregistered_tenant_123" }),
      );
      expect(resUnregistered.status).toBe(403);
      const unregData = (await resUnregistered.json()) as any;
      expect(unregData.success).toBe(false);
      expect(unregData.error).toBe("unregistered widget_id");

      // 2. Empty widgetId -> 403 Forbidden
      const resEmpty = await app.handle(
        jsonPost("/v2/widget/create-thread", { widgetId: "" }),
      );
      expect(resEmpty.status).toBe(403);
    });

    it("[16/28] POST /v2/ask -> Whitelist Guard & Payload Limits", async () => {
      // 1. Unregistered widgetId -> 403 Forbidden
      const resUnreg = await app.handle(
        jsonPost("/v2/ask", {
          widgetId: "unregistered_uuid",
          message: "안녕하세요",
        }),
      );
      expect(resUnreg.status).toBe(403);

      // 2. Message length > 4000 chars -> 413 Payload Too Large
      const resTooLong = await app.handle(
        jsonPost("/v2/ask", {
          widgetId: "muryen",
          message: "A".repeat(4001),
        }),
      );
      expect(resTooLong.status).toBe(413);
    });
  });

  // ==========================================
  // Section 4: Admin Core Endpoints (11 endpoints)
  // ==========================================
  describe("Category 4: Admin Core Management API (Fail-Closed 401 Guard)", () => {
    it("[17/28] POST /v2/admin/widgets -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(jsonPost("/v2/admin/widgets", {}));
      expect(resNoAuth.status).toBe(401);

      const resWrongAuth = await app.handle(
        jsonPost("/v2/admin/widgets", {}, { "x-admin-token": "wrong-secret" }),
      );
      expect(resWrongAuth.status).toBe(401);
    });

    it("[18/28] POST /v2/admin/widgets/upsert -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/widgets/upsert", { id: "test-widget" }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[19/28] POST /v2/admin/widgets/delete -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/widgets/delete", { id: "test-widget" }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[20/28] POST /v2/admin/widgets/upload-icon -> 401 without valid token", async () => {
      const form = new FormData();
      form.append("widgetId", "test");
      form.append(
        "file",
        new File([new Uint8Array([1, 2, 3])], "icon.png", { type: "image/png" }),
      );
      const resNoAuth = await app.handle(
        new Request("http://localhost/v2/admin/widgets/upload-icon", {
          method: "POST",
          body: form,
        }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[21/28] POST /v2/admin/threads -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/threads", { widgetId: "test" }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[22/28] POST /v2/admin/threads/rename -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/threads/rename", {
          widgetId: "test",
          threadId: "uuid",
          title: "New Title",
        }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[23/28] POST /v2/admin/threads/update -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/threads/update", {
          widgetId: "test",
          threadId: "uuid",
          system_prompt: "test",
        }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[24/28] POST /v2/admin/messages -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/messages", {
          widgetId: "test",
          threadId: "uuid",
        }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[25/28] POST /v2/admin/db/migrate -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/db/migrate", { dryRun: true }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[26/28] POST /v2/admin/mail/send -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/mail/send", {
          to: "test@example.com",
          subject: "Test",
          text: "Test content",
        }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[27/29] POST /v2/admin/sms/send -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/sms/send", {
          to: "01012345678",
          text: "Test SMS",
        }),
      );
      expect(resNoAuth.status).toBe(401);
    });

    it("[28/29] POST /v2/admin/llm/generate -> 401 without valid token", async () => {
      const resNoAuth = await app.handle(
        jsonPost("/v2/admin/llm/generate", {
          prompt: "Test generation",
        }),
      );
      expect(resNoAuth.status).toBe(401);

      const resWrongAuth = await app.handle(
        jsonPost(
          "/v2/admin/llm/generate",
          { prompt: "Test generation" },
          { "x-admin-token": "wrong-secret" },
        ),
      );
      expect(resWrongAuth.status).toBe(401);
    });
  });

  // ==========================================
  // Section 5: Serverless Platform Sanity (1 endpoint)
  // ==========================================
  describe("Category 5: Serverless Infra & Parity", () => {
    it("[29/29] GET /api/hello -> 200 OK (Platform Health & Sanity)", async () => {
      const res = await app.handle(req("/api/hello"));
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.ok).toBe(true);
      expect(data.message).toBe("hello from vercel");
      expect(data.ts).toBeDefined();
    });
  });

  // ==========================================
  // Section 6: 2026-11-30 Daily Diagnostics Regressions
  // ==========================================
  describe("Category 6: 2026-11-30 Daily Diagnostics Auto-Remediation Guards", () => {
    it("drains unauthenticated /v2/admin/* chunked bodies without buffering while enforcing 1MB/2MB 413 limits", async () => {
      // <= 1MB chunked JSON without token -> 401
      const smallStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"prompt":"hello"}'));
          c.close();
        },
      });
      const r401 = await app.handle(
        new Request("http://localhost/v2/admin/llm/generate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: smallStream,
          // @ts-ignore
          duplex: "half",
        }),
      );
      expect(r401.status).toBe(401);

      // > 1MB chunked x-www-form-urlencoded without token -> 413
      const chunk512k = new Uint8Array(512 * 1024).fill(0x61);
      let n = 0;
      const hugeFormStream = new ReadableStream<Uint8Array>({
        pull(c) {
          if (n < 3) {
            n++;
            c.enqueue(chunk512k);
          } else {
            c.close();
          }
        },
      });
      const r413 = await app.handle(
        new Request("http://localhost/v2/admin/widgets/upsert", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: hugeFormStream,
          // @ts-ignore
          duplex: "half",
        }),
      );
      expect(r413.status).toBe(413);
    });

    it("redacts Pushbullet tokens, Supabase sb_secret/JWT keys, and strips raw upstream payloads on /v2/admin/sms/send 502 errors", async () => {
      const { redactUpstreamLlmError } = await import(
        "../src/endpoints/v2/widget-endpoints"
      );
      const sampleJwt =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJvbGUiOiJzZXJ2aWNlX3JvbGUifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
      const scrubbed = redactUpstreamLlmError(
        `Auth failed: pb=o.PushbulletSecretToken123456 supa=sb_secret_abcdef1234567890abcdef jwt=${sampleJwt} apikey: mySuperSecretApiKey999`,
      );
      expect(scrubbed).not.toContain("o.PushbulletSecretToken123456");
      expect(scrubbed).not.toContain("sb_secret_abcdef1234567890abcdef");
      expect(scrubbed).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
      expect(scrubbed).not.toContain("mySuperSecretApiKey999");
      expect(scrubbed).toContain("[REDACTED]");

      const origFetch = globalThis.fetch;
      const prevPbTok = process.env.PUSHBULLET_ACCESS_TOKEN;
      const prevPbIden = process.env.PUSHBULLET_DEVICE_IDEN;
      const prevSmsProv = process.env.SMS_PROVIDER;
      try {
        process.env.SMS_PROVIDER = "pushbullet";
        process.env.PUSHBULLET_ACCESS_TOKEN = "o.LivePushbulletToken9876543210";
        process.env.PUSHBULLET_DEVICE_IDEN = "ujpah72o0sjAoRtnM0jc";
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              error: {
                message:
                  "Access-Token o.LivePushbulletToken9876543210 rejected by upstream",
              },
              debugSecret: "o.LivePushbulletToken9876543210",
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          )) as any;

        const adminToken = process.env.ADMIN_TOKEN || "test-admin-secret-token";
        const smsRes = await app.handle(
          jsonPost(
            "/v2/admin/sms/send",
            { to: "01012345678", text: "진단 테스트" },
            { "x-admin-token": adminToken },
          ),
        );
        expect(smsRes.status).toBe(502);
        const smsText = await smsRes.text();
        expect(smsText).not.toContain("o.LivePushbulletToken9876543210");
        const smsJson = JSON.parse(smsText);
        expect(smsJson.success).toBe(false);
        expect(smsJson.detail?.raw).toBeUndefined();
      } finally {
        globalThis.fetch = origFetch;
        if (prevPbTok === undefined) delete process.env.PUSHBULLET_ACCESS_TOKEN;
        else process.env.PUSHBULLET_ACCESS_TOKEN = prevPbTok;
        if (prevPbIden === undefined) delete process.env.PUSHBULLET_DEVICE_IDEN;
        else process.env.PUSHBULLET_DEVICE_IDEN = prevPbIden;
        if (prevSmsProv === undefined) delete process.env.SMS_PROVIDER;
        else process.env.SMS_PROVIDER = prevSmsProv;
      }
    });

    it("cancels locked ReadableStream cleanly on RotatingLLMProvider early break and enforces unified SSRF host guard", async () => {
      const { MemoryKeyStore } = await import(
        "../lib/llm/key-manager/stores/memory"
      );
      const { RotatingLLMProvider } = await import(
        "../lib/llm/rotating-provider"
      );
      const { isBlockedRemoteImageHost } = await import(
        "../src/endpoints/v2/llm-endpoints"
      );

      expect(isBlockedRemoteImageHost("evil..com")).toBe(true);
      expect(isBlockedRemoteImageHost("100.64.0.1")).toBe(true);
      expect(isBlockedRemoteImageHost("127.0.0.1.rbndr.us")).toBe(true);
      expect(isBlockedRemoteImageHost("images.unsplash.com")).toBe(false);

      let streamCancelled = false;
      const sseStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"first"}}]}\n\n',
            ),
          );
        },
        cancel() {
          streamCancelled = true;
        },
      });

      const store = new MemoryKeyStore();
      const keyMap = new Map<string, any>([
        ["k1", { id: "k1", apiKey: "sk-1", maxConcurrency: 5, weight: 10 }],
      ]);
      const provider = new RotatingLLMProvider(store, keyMap);
      await provider.ensureSynced();
      const lease = await store.reserveKey();
      const hs = {
        response: new Response(sseStream, { status: 200 }),
        keyId: lease!.keyId,
        leaseToken: lease!.leaseToken,
      };

      const received: string[] = [];
      for await (const tok of provider.streamFromHandshake(hs)) {
        received.push(tok);
        break; // Break early while upstream stream remains open
      }
      expect(received).toEqual(["first"]);
      expect(streamCancelled).toBe(true);
      expect(await store.getActiveLeaseCount("k1")).toBe(0);
    });
  });

  // ==========================================
  // Section 7: 2026-12-05 Daily Diagnostics Regressions
  // ==========================================
  describe("Category 7: 2026-12-05 Daily Diagnostics Auto-Remediation Guards", () => {
    it("preserves PostgREST outer HTTP 429/502 status on empty-body gateway errors for zero-loss DB queueing & replay", async () => {
      const { appendMessage, processDbQueue }: any = await import(
        "../lib/chat-store?real-20261205" as any
      );
      const {
        dbFallbackQueue,
        FallbackQueue,
        is429OrQuotaError,
      } = await import("../lib/queue/fallback-queue");

      expect(is429OrQuotaError({ error_code: "over_request_rate_limit" })).toBe(true);
      expect(is429OrQuotaError({ details: "Upstream 429 rate limit" })).toBe(true);

      // Verify FallbackQueue scrubs credentials/tokens in job.lastError
      const q = new FallbackQueue("secret-scrub-check", 10);
      const j = q.enqueue(
        { ok: true },
        {
          initialDelayMs: 0,
          lastError:
            "SMTP smtps://user:MySmtpSecretPass@smtp.naver.com failed pb=o.SecretPushbulletToken123456",
        },
      );
      expect(j.lastError).not.toContain("MySmtpSecretPass");
      expect(j.lastError).not.toContain("o.SecretPushbulletToken123456");
      expect(j.lastError).toContain("[REDACTED]");

      q.markFailed(
        j.id,
        new Error("Auth Bearer sk-liveSecretOpenRouterKey1234567890 supa=sb_secret_abcdef1234567890abcdef"),
      );
      expect(q.get(j.id)?.lastError).not.toContain("sk-liveSecretOpenRouterKey1234567890");
      expect(q.get(j.id)?.lastError).not.toContain("sb_secret_abcdef1234567890abcdef");
      expect(q.get(j.id)?.lastError).toContain("[REDACTED]");

      // Verify real postgrest-js empty-body 429 enqueues to dbFallbackQueue & empty-body 502 retains job on replay
      const origFetch = globalThis.fetch;
      const prevUrl = process.env.SUPABASE_URL;
      const prevKey = process.env.SUPABASE_SERVICE_KEY;
      try {
        process.env.SUPABASE_URL = "https://mock-postgrest-429.local";
        process.env.SUPABASE_SERVICE_KEY = "mock-service-key-20261205";
        dbFallbackQueue.clear();

        let mode: "empty_429" | "html_502" | "ok" = "empty_429";
        let persistedCount = 0;
        globalThis.fetch = (async (input: any) => {
          const u = new URL(typeof input === "string" ? input : input.url);
          if (u.hostname === "mock-postgrest-429.local") {
            if (mode === "empty_429") {
              return new Response("", { status: 429 });
            }
            if (mode === "html_502") {
              return new Response("<html><body><h1>502</h1></body></html>", {
                status: 502,
                headers: { "content-type": "text/html" },
              });
            }
            persistedCount++;
            return new Response("[]", {
              status: 201,
              headers: { "content-type": "application/json" },
            });
          }
          return origFetch(input);
        }) as any;

        const saved = await appendMessage(
          "thread-empty-429-test",
          "user",
          "빈 바디 429 메시지 보존 검증",
          { maxRetries: 1 },
        );
        expect(saved).toBe(true);
        expect(dbFallbackQueue.size).toBe(1);

        const queuedId = dbFallbackQueue.getAllJobs()[0]!.id;
        (dbFallbackQueue.get(queuedId) as any).nextRetryAt = 0;

        // Upstream gateway returns HTML 502 without "bad gateway" text -> must NOT discard job
        mode = "html_502";
        const drain502 = await processDbQueue(undefined, 5);
        expect(drain502.failed).toBe(1);
        expect(drain502.succeeded).toBe(0);
        expect(dbFallbackQueue.size).toBe(1);

        // Upstream recovers -> replays cleanly with zero message loss
        mode = "ok";
        (dbFallbackQueue.get(queuedId) as any).nextRetryAt = 0;
        const drainOk = await processDbQueue(undefined, 5);
        expect(drainOk.succeeded).toBe(1);
        expect(persistedCount).toBe(1);
        expect(dbFallbackQueue.size).toBe(0);
      } finally {
        dbFallbackQueue.clear();
        globalThis.fetch = origFetch;
        if (prevUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevUrl;
        if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_KEY;
        else process.env.SUPABASE_SERVICE_KEY = prevKey;
      }
    });

    it("resolves scripts/send-mail.ts cleanly under native Node ESM without ERR_MODULE_NOT_FOUND", async () => {
      const { spawnSync } = await import("node:child_process");
      const proc = spawnSync(
        "node",
        ["--no-warnings", "scripts/send-mail.ts"],
        {
          cwd: process.cwd(),
          env: { PATH: process.env.PATH ?? "" },
          encoding: "utf8",
          timeout: 8000,
        },
      );
      expect(proc.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
      const parsed = JSON.parse(proc.stdout.trim());
      expect(parsed.success).toBe(false);
      expect(parsed.error).toContain("네이버 SMTP 미설정");
    });
  });

  // ==========================================
  // Section 8: 2026-12-06 Daily Diagnostics Regressions
  // ==========================================
  describe("Category 8: 2026-12-06 Daily Diagnostics Auto-Remediation Guards", () => {
    it("deduplicates mid-replay processing jobs in listMessages and listThreads once committed to Postgres without hiding uncommitted jobs", async () => {
      const { listMessages, listThreads }: any = await import(
        "../lib/chat-store?real-20261206" as any
      );
      const { dbFallbackQueue } = await import("../lib/queue/fallback-queue");

      const origFetch = globalThis.fetch;
      const prevUrl = process.env.SUPABASE_URL;
      const prevKey = process.env.SUPABASE_SERVICE_KEY;
      try {
        process.env.SUPABASE_URL = "https://mock-replay-dedup.local";
        process.env.SUPABASE_SERVICE_KEY = "mock-service-key-20261206";
        dbFallbackQueue.clear();

        const tsIso = "2026-12-06T03:00:00.123Z";
        const tsPg = "2026-12-06T03:00:00.123+00:00";

        // Enqueue two jobs: j1 (processing, already committed to DB) and j2 (processing, not yet committed)
        const j1 = dbFallbackQueue.enqueue(
          {
            threadId: "tid-dedup-1",
            role: "user",
            content: "동시 리플레이 중복 방지 검증",
            createdAt: tsIso,
          },
          { type: "db_chat_message", initialDelayMs: 0 },
        );
        const j2 = dbFallbackQueue.enqueue(
          {
            threadId: "tid-dedup-1",
            role: "assistant",
            content: "아직 커밋 전인 응답",
            createdAt: "2026-12-06T03:00:01.000Z",
          },
          { type: "db_chat_message", initialDelayMs: 0 },
        );
        dbFallbackQueue.markProcessing(j1.id);
        dbFallbackQueue.markProcessing(j2.id);

        globalThis.fetch = (async (input: any) => {
          const u = new URL(typeof input === "string" ? input : input.url);
          if (u.hostname === "mock-replay-dedup.local") {
            if (u.pathname.endsWith("/chat_thread")) {
              return new Response(
                JSON.stringify([
                  {
                    id: "tid-dedup-1",
                    widget_id: "wid-dedup",
                    is_deleted: false,
                    created_at: tsPg,
                    updated_at: tsPg,
                  },
                ]),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (u.pathname.endsWith("/chat_message")) {
              return new Response(
                JSON.stringify([
                  {
                    id: 77,
                    thread_id: "tid-dedup-1",
                    role: "user",
                    content: "동시 리플레이 중복 방지 검증",
                    created_at: tsPg,
                  },
                ]),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
          }
          return origFetch(input);
        }) as any;

        const msgs = await listMessages("tid-dedup-1", 50);
        expect(msgs.length).toBe(2);
        expect(msgs[0]?.id).toBe(77);
        expect(msgs[0]?.content).toBe("동시 리플레이 중복 방지 검증");
        expect(msgs[1]?.content).toBe("아직 커밋 전인 응답");

        const threads = await listThreads("wid-dedup", 10);
        expect(threads.length).toBe(1);
        expect(threads[0]?.message_count).toBe(2);
      } finally {
        dbFallbackQueue.clear();
        globalThis.fetch = origFetch;
        if (prevUrl === undefined) delete process.env.SUPABASE_URL;
        else process.env.SUPABASE_URL = prevUrl;
        if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_KEY;
        else process.env.SUPABASE_SERVICE_KEY = prevKey;
      }
    });

    it("blocks GCE metadata.goog, kubernetes.default, and local.gd/localhost.direct SSRF hosts plus dot-only OAuth redirectUris", async () => {
      const { isBlockedPrivateOrInternalHost, isValidWidgetIconUrl } =
        await import("../lib/url-guard");

      for (const blockedHost of [
        "metadata.goog",
        "internal.metadata.goog.",
        "kubernetes.default",
        "local.gd",
        "app.local.gd",
        "localhost.direct",
        "sub.localhost.direct",
      ]) {
        expect(isBlockedPrivateOrInternalHost(blockedHost)).toBe(true);
        expect(isValidWidgetIconUrl(`https://${blockedHost}/icon.png`)).toBe(
          false,
        );
      }

      const badOauthRes = await app.handle(
        jsonPost("/v1/youtube/auth/create", {
          clientId: "123456789-abcdefg.apps.googleusercontent.com",
          clientSecret: "GOCSPX-abcdef123456",
          redirectUri: "https://.../oauth/callback",
        }),
      );
      expect(badOauthRes.status).toBe(400);

      const doubleDotOauthRes = await app.handle(
        jsonPost("/v1/youtube/auth/create", {
          clientId: "123456789-abcdefg.apps.googleusercontent.com",
          clientSecret: "GOCSPX-abcdef123456",
          redirectUri: "https://evil..example.com/oauth/callback",
        }),
      );
      expect(doubleDotOauthRes.status).toBe(400);
    });

    it("falls back to gpt-4o-mini when LLM_PROVIDER=custom has whitespace-only LLM_MODEL", async () => {
      const { createRotatingOrConfiguredProvider } = await import(
        "../lib/llm/factory"
      );
      const prevProv = process.env.LLM_PROVIDER;
      const prevKey = process.env.LLM_API_KEY;
      const prevBase = process.env.LLM_BASE_URL;
      const prevModel = process.env.LLM_MODEL;
      const prevOrKeys = process.env.OPENROUTER_API_KEYS;
      const origFetch = globalThis.fetch;
      try {
        delete process.env.OPENROUTER_API_KEYS;
        process.env.LLM_PROVIDER = "custom";
        process.env.LLM_API_KEY = "sk-custom-test-key-12345";
        process.env.LLM_BASE_URL = "https://llm-gateway.example.com/v1";
        process.env.LLM_MODEL = "   ";

        let capturedModel = "";
        globalThis.fetch = (async (_input: any, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          capturedModel = parsed.model;
          return new Response(
            'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }) as any;

        const provider = createRotatingOrConfiguredProvider();
        expect(provider).not.toBeNull();
        const out: string[] = [];
        for await (const tok of provider!.stream({
          messages: [{ role: "user", content: "ping" }],
        })) {
          out.push(tok);
        }
        expect(out.join("")).toBe("ok");
        expect(capturedModel).toBe("gpt-4o-mini");
      } finally {
        globalThis.fetch = origFetch;
        if (prevProv === undefined) delete process.env.LLM_PROVIDER;
        else process.env.LLM_PROVIDER = prevProv;
        if (prevKey === undefined) delete process.env.LLM_API_KEY;
        else process.env.LLM_API_KEY = prevKey;
        if (prevBase === undefined) delete process.env.LLM_BASE_URL;
        else process.env.LLM_BASE_URL = prevBase;
        if (prevModel === undefined) delete process.env.LLM_MODEL;
        else process.env.LLM_MODEL = prevModel;
        if (prevOrKeys === undefined) delete process.env.OPENROUTER_API_KEYS;
        else process.env.OPENROUTER_API_KEYS = prevOrKeys;
      }
    });
  });
});
