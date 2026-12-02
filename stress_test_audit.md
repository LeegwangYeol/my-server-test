# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261203`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v8.1.0-DAILY-KO`
- **점검 일시**: 2026년 12월 3일 03:25 KST (`2026-12-03T03:25:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 Upstash 부분 페일오픈 연속 실패 카운터(`consecutiveFailures < 3`) L1-L2 스플릿브레인 결함 · 단일키 `OpenAICompatibleProvider` 서버 데드라인 타임아웃(`TimeoutError`) `504` 분류 누락 · `onParse` 0바이트 Chunked 비-JSON 스트림 재소비 방어 및 `/v2/ask` 다중 보조 필드 `\uXXXX` 증폭 밀수 차단 · 프런트엔드 `MarkdownPreview` 컴파일 Tailwind 오버레이 클래스(`cx-fixed cx-inset-0`) 클릭재킹·CSS `image-set()`/`src()`/`var()`/`attr()`·독립 `ChatWindow` 색상/테마·쿼리 값 내장 토큰 마스킹 총 5건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 엔진(`createApp(true)` 및 `lambda-src/handler.ts` 서버리스 어댑터 전 계층 실구동 + PostgREST/OpenRouter/Upstash 인메모리 에뮬레이터)으로 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 읽기 전용 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 주 키 `k1-dead-a` [Tier 0, Mock `402`] + 동일 계정 백업 형제 키 `k2-dead-b` [Tier 1], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Tier 1, Mock `200` 4청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 `AbortController` 강제 중단 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·전 채널 `429`·로테이팅 및 단일키 서버 데드라인 타임아웃(`504`) 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`51.64 ms`**(`Min: 50.44 ms`, `p50: 50.63 ms`, `p95/Max: 51.48 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`41.10 ms`**(`Min: 40.51 ms`, `p50: 40.71 ms`, `p95/Max: 41.01 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.09% 이내**에 교착 상태(Deadlock)나 메모리 누수 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되었다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (5건 신규 보강)**:
   - 미등록/누락/SQLi/500자(`DB 조회 0건`)/`message` 누락/CORS `text/plain`/0바이트 Chunked `text/plain`·`octet-stream`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`8KB` 초과 쿼리스트링 URI 폭탄·`80단계` 중첩 JSON 스택 폭탄·`/v2/ask` `\u0041` 증폭 `threadId`(`4.8KB`) 및 다중 보조 필드 합산 증폭(`7.5KB`)·교차 필드 `\u0041` 증폭·중복 루트/중첩 키 스머글링·`x-www-form-urlencoded` 미정의 필드·`>16KB text/plain` 플러딩·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **40개 핵심 실전 벡터 전량 통과(`40 / 40 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **5건의 신규 동시성·타임아웃·파서·프런트엔드 클릭재킹/CSS 보안 결함**을 즉시 전량 패치하고 영구 회귀 테스트로 고정했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **383 / 383 PASS** (`2,746` assertions) + 프런트엔드 `bun test` **54 / 54 PASS** (`448` assertions) = **총 437 / 437 테스트 100% 통과 (종료 코드 `0`)**.
   - 사전 빌드(`npx tsc --noEmit`, `npm run bundle:api` → `api/index.js` `27.1MB`, `npm run type-check`, `npm run build`, `npm run build:embed`, `npm run export-playground`) 전량 무오류 통과 및 `[skip ci]` 로컬 커밋 규칙을 준수했다.

---

## 2. R1: 경량 동시성 제어 및 429/402 페일오버 방어 실측 결과

### 2.1 테스트 토폴로지 (5-Key / 4-Account ZSET 세마포어 풀)

| 키 ID | 소속 계정 (`accountId`) | 티어 / 가중치 | 오류 주입 시나리오 | 1차 웨이브 호출 수 | 2차 웨이브 호출 수 | 종료 후 상태 / 서킷 | 최종 `ZCARD` (`inFlightRequests`) |
| :--- | :--- | :---: | :--- | :---: | :---: | :--- | :---: |
| `k1-dead-a` | `acc-bankrupt` | Tier 0 / `100` | Mock `HTTP 402` (계정 지갑 크레딧 고갈) | `1회` | **`0회`** | `EXHAUSTED` / `OPEN` | **`0`** |
| `k2-dead-b` | `acc-bankrupt` (형제 키) | Tier 1 / `95` | 동일 계정 파산 즉시 전파 대상 | **`0회`** (Fast-Break) | **`0회`** | `EXHAUSTED` / `OPEN` | **`0`** |
| `k3-rl-delta` | `acc-ratelim-1` | Tier 0 / `85` | Mock `HTTP 429` (`Retry-After: 15`) | `2회` | **`0회`** | `RATE_LIMITED` / `OPEN` | **`0`** |
| `k4-rl-date` | `acc-ratelim-2` | Tier 0 / `75` | Mock `HTTP 429` (`Retry-After: HTTP-date +18s`) | `3회` | **`0회`** | `RATE_LIMITED` / `OPEN` | **`0`** |
| `k5-healthy` | `acc-healthy` | Tier 1 / `60` | 정상 `HTTP 200` 4청크 SSE 스트리밍 | `18회` (완주 16 + 중단 2) | **`12회`** (+ 게이트웨이 점검) | `ACTIVE` / `CLOSED` | **`0`** |

### 2.2 동시 요청 지연시간(Latency) · 페일오버 · 리소스 회수 지표

| 측정 항목 | 1차 콜드 페일오버 버스트 (동시 18건: 완주 16 + 중단 2) | 2차 웜 스테디스테이트 (동시 12건) | 허용 기준 (SLA) | 판정 |
| :--- | :---: | :---: | :---: | :---: |
| **총 동시 실행 Wall-Clock 시간** | **`51.64 ms`** | **`41.10 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `50.44 / 50.63 / 51.48 / 51.48 ms` | `40.51 / 40.71 / 41.01 / 41.01 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **`request.signal` 스트림 도중 중단 종료 지연** | **`0.90 ms`** (즉시 스트림 종료) | — | `ReadableStream` 영구 대기 교착 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 · `429` · 데드라인 `504`** | `200 OK` / 전 채널 `429 Retry-After: 5` / 로테이팅·단일키 데드라인 `504` | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 부분 페일오픈(`2회 503` → 복구 후 `3회째 503`) 동기화** | `ARGV[6] = "3"` 전달 및 `TRANSIENT_BACKOFF` 즉시 진입 | — | L1-L2 스플릿브레인 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`) / 힙 메모리 편차** | **`0`** (`Heap +3.64 MB` 안정 수렴) | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 읽기 전용 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 콜드 응답 `1,794.04 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","commitSha":"bb65823"}`, 웜 응답 `289.11 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","commitSha":"bb65823"}`, 웜 응답 `275.34 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-12-03) 적발 즉시 패치한 페일오버·파서·프런트엔드 보안 취약점 (5건)

1. **[중대] Upstash 부분 페일오픈 중 임계치 미만(`consecutiveFailures < 3`) 연속 실패 누적 시 L1-L2 스플릿브레인 차단 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`, `memory.ts`)**
   - **원인**: Redis 서킷 오픈 중 특정 키가 1~2회 `503`을 반환하면 L1(`MemoryKeyStore`) 상태는 여전히 `ACTIVE`(`consecutiveFailures = 2`)로 남는데, Redis 복구 시 `flushPendingExhaustionsToRedis()`가 `ACTIVE` 키의 실패 카운터를 동기화하지 않았고 `UpstashRedisKeyStore.releaseKey()` 또한 `RELEASE_KEY_LUA`의 `ARGV[6]`(`min_consec_count`)을 생략했다. 그 결과 복구 직후 3번째 `503`에서 L1은 `TRANSIENT_BACKOFF`로 격리되는 반면 Redis는 `consecutive_failures = 1 (< 3)`로 `ACTIVE` 상태를 유지해 불량 키로 계속 트래픽을 라우팅했다.
   - **패치**: `releaseKey()`에서 L1의 직전 누적 실패/속도제한 카운터 기반 `minConsecCount`를 `ARGV[6]`로 전달하고, `reconcileL1StatesToRedis()` 및 `flushPendingExhaustionsToRedis()`가 `ACTIVE` 키의 비영(`> 0`) `consecutive_failures`·`consecutive_429s`도 원자적으로 동기화하도록 수정했으며, `MemoryKeyStore`의 만료된 `RATE_LIMITED` → `TRANSIENT_BACKOFF` 전이 조건을 Lua 스크립트와 100% 일치시켰다.
2. **단일키 `OpenAICompatibleProvider` 서버 데드라인 타임아웃(`TimeoutError`) 시 `499` 오분류 및 부분 스트림 절단 방지 (`my-server-test/lib/llm/openai-compatible.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: `OpenAICompatibleProvider`의 `fetchWithRetry()`, `sleep()`, `streamFromHandshake()`가 서버 데드라인(`TimeoutError`, 예: `/v2/admin/llm/generate`의 `llmDeadline.signal`) 만료 시에도 무조건 일반 `AbortError`를 던지거나 스트림 루프를 조용히 `break`하여 클라이언트의 자발적 연결 해제(`499`) 또는 부분 성공으로 오인될 수 있었다.
   - **패치**: `isDeadlineTimeoutSignal()` 및 `signalAbortError()`를 도입해 서버 데드라인 만료 시 `TimeoutError`(`statusCode: 504`, `code: "DEADLINE_TIMEOUT"`)를 정확히 발생시키고 `/v2/ask` 프리스트림 경계에서도 이를 `HTTP 504`로 일관 처리하도록 보강했다.
3. **`onParse` 0바이트 Chunked 비-JSON 스트림 재소비 크래시 방지 및 `/v2/ask` 보조 필드 `\uXXXX` 합산 증폭 `HTTP 413` 차단 (`my-server-test/src/app.ts`)**
   - **원인**: `src/app.ts` `.onParse()`의 `text/plain` 및 기타 미디어 타입 분기에서 `readBoundedBodyText()`로 `request.body` 스트림을 소비한 뒤 빈 문자열일 때 `undefined`를 반환하여, Elysia 기본 파서가 이미 잠긴 스트림에 `request.text()`를 재호출하면서 0바이트 Chunked 요청이 `403` 대신 파서 오류를 유발할 수 있었다. 또한 `/v2/ask`에서 `threadId` 원시 한도가 `6,000B`로 넓고 `threadId + browserInfo + search` 합산 원시 길이를 검사하지 않아 다중 보조 필드 `\u0041` 증폭 우회가 가능했다.
   - **패치**: 스트림 소비 후 빈 본문을 `""`로 즉시 반환해 `/v2/ask` 및 `/v2/widget/create-thread`가 항상 `HTTP 403`을 반환하도록 수정하고, `inspectRootJsonObject()`에 `threadIdRawChars <= 2,500`, 개별 보조 필드 `<= 3,000`, 보조 필드 합산 `totalKnownAuxRawChars <= 6,500` 상한을 적용했다.
4. **프런트엔드 `MarkdownPreview` 컴파일 Tailwind 오버레이 클래스(`cx-fixed cx-inset-0`) 클릭재킹 차단 및 CSS 함수·독립 `ChatWindow`·쿼리 값 내장 토큰 살균 (`tokki-widget/lib/components/MarkdownPreview.tsx`, `ChatWindow.tsx`, `ChatWidget.tsx`, `lib/utils/sanitize-css.ts`, `lib/utils/get-browser-info.ts`)**
   - **원인**: 위젯이 호스트 DOM에 직접 마운트되면서 `cx-fixed`, `cx-inset-0`, `cx-z-[2147483011]` 등 Tailwind 유틸리티 클래스가 번들에 포함되는데, `MarkdownPreview.tsx`가 `style`만 제거하고 `className` 토큰은 필터링하지 않아 프롬프트 인젝션된 `<a class="cx-fixed cx-inset-0 cx-z-[2147483011]">`가 호스트 전체 화면을 덮는 클릭재킹 위험이 있었다. 또한 CSS 살균기가 `image-set()`/`src()`/`var()`/`attr()`를 차단하지 않았고, 단독 임포트된 `ChatWindow`의 색상/테마 검증 및 `getBrowserInfo()`의 일반 키(`?redirect=...`) 내부 중첩 토큰 마스킹이 누락되어 있었다.
   - **패치**: `sanitizeHastClassProp()`으로 모든 위치 고정·뷰포트·오버레이·임의 대괄호(`[...]`) 클래스를 제거하고(코드 하이라이팅 `language-*` 등은 보존), `sanitize-css.ts`에서 `image-set`/`-webkit-image-set`/`src`/`var`/`attr` 함수를 전면 차단했으며, `ChatWidget`·`ChatWindow` 테마 프로토타입 키 방어 및 `getBrowserInfo()` 중첩 `Bearer`/`sk-*`/JWT 마스킹을 적용했다.
5. **`HTTP_PROXY` 환경 허메틱 테스트 보강 (`my-server-test/test/empirical-challenger-m1.test.ts`)**
   - **원인**: `Invariant 4` 테스트가 로컬 TCP 소켓(`Bun.serve({ port: 0 })`)에 `http://localhost:<port>` 요청을 보내 아웃바운드 프록시 강제 환경에서 `HTTP 403`으로 실패하고 `MemoryKeyStore` 페일오픈으로 우회되는 비결정성이 있었다.
   - **패치**: 인메모리 `globalThis.fetch` 인터셉터로 `/pipeline`(`ZREMRANGEBYSCORE` + `ZCARD`) 및 `/eval` 프로토콜 검증을 100% 무소켓 허메틱 구조로 전환했다.

### 3.2 적대적 보안 경계 실측 검증 로그 (40개 핵심 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `7.62 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `2.53 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.17 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (`DB 조회 0건` 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.12 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.12 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.06 ms` | **PASS** |
| `V07` | `POST /v2/ask` — 0바이트 Chunked `text/plain` 스트림 `Body` 재사용 크래시 방지 (신규 패치) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.05 ms` | **PASS** |
| `V08` | `POST /v2/widget/create-thread` — 0바이트 Chunked `octet-stream` 차단 (신규 패치) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.28 ms` | **PASS** |
| `V09` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.16 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.14 ms` | **PASS** |
| `V11` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.08 ms` | **PASS** |
| `V12` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.07 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.32 ms` | **PASS** |
| `V14` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.06 ms` | **PASS** |
| `V15` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` 허용 | `200` | **`200`** | `data: 토키%20정상%20페일오버%20응답 data: [DONE]` | `2.99 ms` | **PASS** |
| `V16` | `POST /v2/ask` — 경계 초과 `message` `4,001자` 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `0.13 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `0.42 ms` | **PASS** |
| `V18` | `POST /v2/ask` — `9KB` 쿼리스트링 URI 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `0.04 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `80단계` 중첩 JSON 브래킷 스택 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.35 ms` | **PASS** |
| `V20` | `POST /v2/widget/create-thread` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.06 ms` | **PASS** |
| `V21` | `POST /v2/widget/view` — 교차 필드 `\u0041` 증폭 `message+accessToken` (`3.9KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.23 ms` | **PASS** |
| `V22` | `POST /v2/widget/create-thread` — 교차 필드 `\u0041` 증폭 `accessToken` (`4.2KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.11 ms` | **PASS** |
| `V23` | `POST /v2/ask` — `\u0041` 6배 증폭 `threadId` (`4.8KB wire -> 800자`) 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.09 ms` | **PASS** |
| `V24` | `POST /v2/ask` — 다중 보조 필드(`threadId+browserInfo+search`) `\u0041` 합산 증폭 (`7.5KB wire`) 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.12 ms` | **PASS** |
| `V25` | `POST /v2/ask` — `\u0041` 6배 증폭 `accessToken` (`9KB wire -> 1,500자`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.09 ms` | **PASS** |
| `V26` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.33 ms` | **PASS** |
| `V27` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2517 > 2000 chars)"}` | `0.08 ms` | **PASS** |
| `V28` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `0.10 ms` | **PASS** |
| `V29` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.09 ms` | **PASS** |
| `V30` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB`) 헤더 선차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.05 ms` | **PASS** |
| `V31` | `POST /v2/ask` — Chunked `1.15MB` 스트림 절단 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.16 ms` | **PASS** |
| `V32` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `1.69 ms` | **PASS** |
| `V33` | `POST /v2/admin/widgets/upsert` — 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `1.51 ms` | **PASS** |
| `V34` | `POST /v2/admin/widgets/upsert` — 비표준 IPv6 `[0::ffff:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `0.35 ms` | **PASS** |
| `V35` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `1.30 ms` | **PASS** |
| `V36` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 즉시 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `1.29 ms` | **PASS** |
| `V37` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`Access-Token` 마스킹 검증 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], Access-Token: [REDACTED]..."}` | `0.84 ms` | **PASS** |
| `V38` | `POST /v2/admin/llm/generate` — 단일키 프로바이더 데드라인 타임아웃 `504` 반환 (신규 패치) | `504` | **`504`** | `{"success":false,"error":"STREAM_TIMEOUT: Server deadline timed out during handshake"}` | `63.29 ms` | **PASS** |
| `V39` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `1.21 ms` | **PASS** |
| `V40` | Serverless Node 어댑터 (`lambda-src/handler.ts`) — `>8KB` URI 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `4.28 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`383 PASS / 0 FAIL`** | `2,746`개 | `8.12s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`54 PASS / 0 FAIL`** | `448`개 | `0.24s` | `0` |
| **합계** | **16개 파일** | **`437 PASS / 0 FAIL` (100%)** | **`3,194`개** | **`8.36s`** | **`0`** |

### 4.2 로컬 프리플라이트 빌드 검증

- **백엔드 번들 동기화 (`my-server-test`)**:
  - `npx tsc --noEmit` → 타입 오류 `0건`.
  - `npm run bundle:api` → 7개 SQL 마이그레이션 인라인(`src/generated-migrations.ts`) 및 단일 서버리스 번들 `api/index.js` (`27.1MB`, Node 24 CJS) 빌드 성공.
  - Node.js CJS 핸들러 스모크 검증 (`require("./api/index.js").default` → `GET /v1/healthz`) → `HTTP 200 OK` 정상 반환 확인.
- **프런트엔드 타입체크 및 프로덕션 번들 빌드 (`tokki-widget`)**:
  - `npm run type-check` (`tsc`) → 타입 오류 `0건`.
  - `npm run build` (라이브러리 빌드 + `.d.ts` 생성) → `dist/` 정상 생성.
  - `npm run build:embed` (임베드 단일 스크립트 빌드) → `dist-embed/tokki.js` 및 `public/embed/tokki.js` 동기화 완료.
  - `npm run export-playground` (플레이그라운드 번들 빌드) → `export-playground/main.js` 정상 생성.

---

## 5. 수락 기준(Acceptance Criteria) 최종 점검표

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`51.64 ms` / `41.10 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, 단일키·로테이팅 데드라인 타임아웃 `504` 분류 및 Upstash 부분 페일오픈 `ARGV[6]` 동기화 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **40개 실전 보안 벡터 전량 통과(`40 / 40 PASS`) 및 0바이트 Chunked 비-JSON `403` 방어·`/v2/ask` 보조 필드 `\u0041` 증폭 `413` 차단·프런트엔드 `MarkdownPreview` 오버레이 클래스 클릭재킹 차단 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`437 / 437 PASS` (`3,194` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
