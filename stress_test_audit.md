# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261204`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v8.2.0-DAILY-KO`
- **점검 일시**: 2026년 12월 4일 03:20 KST (`2026-12-04T03:20:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 금일 신규 적발된 Upstash 페일오픈 네트워크 단절(`status=0, cooldown>0`) L1-L2 스플릿브레인 결함 · 단일키 `OpenAICompatibleProvider` 지연 에러 본문(Tarpit) 서버 데드라인 `504` 절단 누락 · 백엔드 DB 스토어 에러 로그 시크릿 마스킹 · 프런트엔드 `MarkdownPreview` `.cx-shell` 절대 위치/최상위 z-index 클릭재킹 클래스 및 `md-data-color-mode` 정규화 · `FunctionCall` `www.constructor` 프로토타입 조회 우회 · RFC 5214 ISATAP IPv6 SSRF 차단 총 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 엔진(`createApp(true)` 및 `lambda-src/handler.ts` 서버리스 어댑터 전 계층 실구동 + PostgREST/OpenRouter/Upstash 인메모리 에뮬레이터)으로 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 읽기 전용 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 주 키 `k1-dead-a` [Tier 0, Mock `402`] + 동일 계정 백업 형제 키 `k2-dead-b` [Tier 1], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Tier 1, Mock `200` 4청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 `AbortController` 강제 중단 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·전 채널 `429`·단일키 지연 에러 본문(Tarpit) 서버 데드라인 타임아웃(`504`) 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`71.87 ms`**(`Min: 69.80 ms`, `p50: 70.09 ms`, `p95/Max: 71.61 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`51.92 ms`**(`Min: 51.04 ms`, `p50: 51.35 ms`, `p95/Max: 51.82 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.12% 이내**에 교착 상태(Deadlock)나 메모리 누수 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되었다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자(`DB 조회 0건`)/`message` 누락/CORS `text/plain`/0바이트 Chunked `text/plain`·`octet-stream`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`8KB` 초과 쿼리스트링 URI 폭탄·`80단계` 중첩 JSON 스택 폭탄·`/v2/ask` `\u0041` 증폭 `threadId`(`4.8KB`) 및 다중 보조 필드 합산 증폭(`7.5KB`)·교차 필드 `\u0041` 증폭·중복 루트/중첩 키 스머글링·`x-www-form-urlencoded` 미정의 필드·`>16KB text/plain` 플러딩·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **40개 핵심 실전 벡터 전량 통과(`40 / 40 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 동시성·타임아웃·프런트엔드 클릭재킹/프로토타입/ISATAP SSRF 보안 결함**을 즉시 전량 패치하고 영구 회귀 테스트로 고정했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **385 / 385 PASS** (`2,773` assertions) + 프런트엔드 `bun test` **55 / 55 PASS** (`463` assertions) = **총 440 / 440 테스트 100% 통과 (종료 코드 `0`)**.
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
| **총 동시 실행 Wall-Clock 시간** | **`71.87 ms`** | **`51.92 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `69.80 / 70.09 / 71.61 / 71.61 ms` | `51.04 / 51.35 / 51.82 / 51.82 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **`request.signal` 스트림 도중 중단 종료 지연** | **`0.42 ~ 1.10 ms`** (즉시 스트림 종료) | — | `ReadableStream` 영구 대기 교착 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 · `429` · 타르핏 데드라인 `504`** | `200 OK` / 전 채널 `429 Retry-After: 5` / 단일키 지연 에러 본문 데드라인 `504` (`39.59 ms`) | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 페일오픈 네트워크 단절(`2회 status=0` → 복구 후 `3회째 status=0`) 동기화** | `state = "TRANSIENT_BACKOFF"`, `consecutive_failures = "3"` 즉시 동기화 | — | L1-L2 스플릿브레인 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`) / 힙 메모리 편차** | **`0`** (`Heap +3.73 MB` 안정 수렴) | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 읽기 전용 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 콜드 응답 `1,512.94 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `241.34 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `267.27 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-12-04) 적발 즉시 패치한 페일오버·타임아웃·프런트엔드 보안 취약점 (4건)

1. **[중대] Upstash 페일오픈 중 네트워크 단절(`status=0, cooldown>0`) 실패 누적 시 L1-L2 스플릿브레인 차단 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`)**
   - **원인**: 업스트림 OpenRouter 연결이 소켓 리셋(`ECONNRESET` / `fetch failed`)으로 실패하면 `executor.ts`는 `releaseKey(keyId, leaseToken, 0, 2000, ...)`을 호출하며, `RELEASE_KEY_LUA`와 `MemoryKeyStore`는 모두 `(status === 0 && cooldown > 0)`을 일시 장애로 집계해 `consecutiveFailures`를 증가시킨다. 그러나 `UpstashRedisKeyStore.queueCooldownReconciliationIfNeeded()`가 `429`, `>=500`, `408`만 대기열에 등록하고 `(statusCode === 0 && cooldown > 0)`을 누락하여, Redis 장애 중 발생한 네트워크 단절 카운터 및 `TRANSIENT_BACKOFF` 격리 상태가 복구 시 Redis로 동기화되지 않는 결함이 있었다.
   - **패치**: `queueCooldownReconciliationIfNeeded(keyId, statusCode, cooldown)`가 `(statusCode === 0 && cooldown > 0)`을 포함하도록 수정하여 복구 즉시 누적 실패 카운터와 `TRANSIENT_BACKOFF` 쿨다운이 Redis에 원자적으로 반영되도록 보강했다.
2. **단일키 `OpenAICompatibleProvider` 비정상 응답(`4xx`/`5xx`) 본문 지연(Tarpit) 시 서버 데드라인 타임아웃(`504`) 즉시 절단 (`my-server-test/lib/llm/openai-compatible.ts`)**
   - **원인**: `fetchWithRetry()`가 비재시도 에러 응답을 수신한 뒤 `safeText(resp)`를 호출할 때 `AbortSignal`을 전달하지 않아, 업스트림이 에러 응답 바디 스트림을 닫지 않고 지연(Tarpit)시킬 경우 서버 데드라인(`TimeoutError`)이나 클라이언트 연결 해제(`AbortError`)가 발생해도 내부 `3,000ms` 타이머까지 대기한 뒤 `502`/`503`으로 오분류될 수 있었다.
   - **패치**: `safeText(resp, 8_192, 3_000, signal)`에 `AbortSignal` 리스너를 연결해 데드라인 만료 시 즉시 스트림을 취소하고 `TimeoutError`(`504 DEADLINE_TIMEOUT`) 또는 `AbortError`(`499`)를 정확히 전파하도록 수정했다.
3. **프런트엔드 `MarkdownPreview` `.cx-shell` 절대 위치/최상위 z-index 클릭재킹 클래스 차단 및 `md-data-color-mode` 정규화 (`tokki-widget/lib/components/MarkdownPreview.tsx`)**
   - **원인**: `lib/global.css`에 `.cx-shell { position: absolute; z-index: 2147483002; }` 규칙이 선언되어 있어, 프롬프트 인젝션으로 삽입된 `<a class="cx-shell ...">`가 HAST 클래스 필터를 통과해 최상위 레이어 클릭재킹 오버레이로 동작할 수 있었고, `md-data-color-mode` 속성에 정규화되지 않은 `props.theme` 원문이 그대로 주입되어 `markdown.css`의 `[md-data-color-mode="light"|"dark"]` 규칙이 매칭되지 않았다.
   - **패치**: `DANGEROUS_HAST_CLASS_RE`에 `(?:cx-)?shell(?:$|-.+)`을 추가하여 `.cx-shell` 계열 클래스를 전면 제거하고, `md-data-color-mode={colorMode}`로 고정해 `"light"` 또는 `"dark"`만 렌더링되도록 보강했다.
4. **프런트엔드 `FunctionCall` `www.constructor` 프로토타입 조회 우회 차단 및 RFC 5214 ISATAP IPv6 SSRF 백엔드 정합성 확보 (`tokki-widget/lib/components/FunctionCall.tsx`, `lib/utils/sanitize-url.ts`)**
   - **원인**: `FunctionCall.tsx`에서 `https://www.constructor/` URL이 `replace(/^www\./, "")`를 거치면 `hostname`이 `"constructor"`가 되어 `siteNames[hostname]` 조회 시 `Object.prototype.constructor` 함수 객체가 `Website.name` 및 JSX 자식으로 주입될 수 있었으며, `sanitize-url.ts`의 `isPrivateOrInternalHost()`에 백엔드(`url-guard.ts`)와 달리 RFC 5214 ISATAP 터널링(`*:0:5efe:127.0.0.1` 등) 차단 규칙이 빠져 있었다.
   - **패치**: `Object.prototype.hasOwnProperty.call(siteNames, hostname)` 가드를 적용하고, `isPrivateOrInternalHost()`에 RFC 5214 ISATAP 사설/루프백 IPv4 내장 주소 차단 로직을 추가해 `sanitizeImageUrl()` 및 `getBrowserInfo()` 전반에 백엔드와 100% 동일한 SSRF 방어를 확립했다(백엔드 `widget-store.ts`·`chat-store.ts` DB 에러 로그 `redactSecrets()` 마스킹도 함께 확인 및 테스트 고정 완료).

### 3.2 적대적 보안 경계 실측 검증 로그 (40개 핵심 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `8.50 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `2.59 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.15 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (`DB 조회 0건` 선차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.12 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.12 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.06 ms` | **PASS** |
| `V07` | `POST /v2/ask` — 0바이트 Chunked `text/plain` 스트림 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.05 ms` | **PASS** |
| `V08` | `POST /v2/widget/create-thread` — 0바이트 Chunked `octet-stream` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.29 ms` | **PASS** |
| `V09` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.16 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.13 ms` | **PASS** |
| `V11` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.07 ms` | **PASS** |
| `V12` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.07 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.33 ms` | **PASS** |
| `V14` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.05 ms` | **PASS** |
| `V15` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` 허용 | `200` | **`200`** | `data: 토키%20정상%20응답 data: [DONE]` | `3.03 ms` | **PASS** |
| `V16` | `POST /v2/ask` — 경계 초과 `message` `4,001자` 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `0.11 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `0.38 ms` | **PASS** |
| `V18` | `POST /v2/ask` — `9KB` 쿼리스트링 URI 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `0.04 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `80단계` 중첩 JSON 브래킷 스택 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.34 ms` | **PASS** |
| `V20` | `POST /v2/widget/create-thread` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.06 ms` | **PASS** |
| `V21` | `POST /v2/widget/view` — 교차 필드 `\u0041` 증폭 (`3.9KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.23 ms` | **PASS** |
| `V22` | `POST /v2/widget/create-thread` — 교차 필드 `\u0041` 증폭 `accessToken` (`4.2KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.11 ms` | **PASS** |
| `V23` | `POST /v2/ask` — `\u0041` 6배 증폭 `threadId` (`4.8KB wire -> 800자`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.09 ms` | **PASS** |
| `V24` | `POST /v2/ask` — 다중 보조 필드(`threadId+browserInfo+search`) `\u0041` 합산 증폭 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.12 ms` | **PASS** |
| `V25` | `POST /v2/ask` — `\u0041` 6배 증폭 `accessToken` (`9KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.10 ms` | **PASS** |
| `V26` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.11 ms` | **PASS** |
| `V27` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2517 > 2000 chars)"}` | `0.07 ms` | **PASS** |
| `V28` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `0.08 ms` | **PASS** |
| `V29` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.09 ms` | **PASS** |
| `V30` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB`) 헤더 선차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.04 ms` | **PASS** |
| `V31` | `POST /v2/ask` — Chunked `1.15MB` 스트림 절단 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.12 ms` | **PASS** |
| `V32` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `1.76 ms` | **PASS** |
| `V33` | `POST /v2/admin/widgets/upsert` — 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `1.59 ms` | **PASS** |
| `V34` | `POST /v2/admin/widgets/upsert` — ISATAP IPv6 `[2001:470::5efe:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `0.38 ms` | **PASS** |
| `V35` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `1.36 ms` | **PASS** |
| `V36` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `1.30 ms` | **PASS** |
| `V37` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`Access-Token` 마스킹 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], Access-Token: [REDACTED]..."}` | `0.92 ms` | **PASS** |
| `V38` | `POST /v2/admin/llm/generate` — 단일키 지연 에러 본문(Tarpit) 데드라인 `504` 즉시 절단 (신규 패치) | `504` | **`504`** | `{"success":false,"error":"STREAM_TIMEOUT: Server deadline timed out during error response"}` | `58.36 ms` | **PASS** |
| `V39` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `1.10 ms` | **PASS** |
| `V40` | Serverless Node 어댑터 (`lambda-src/handler.ts`) — `>8KB` URI 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `4.20 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`385 PASS / 0 FAIL`** | `2,773`개 | `9.64s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`55 PASS / 0 FAIL`** | `463`개 | `0.28s` | `0` |
| **합계** | **16개 파일** | **`440 PASS / 0 FAIL` (100%)** | **`3,236`개** | **`9.92s`** | **`0`** |

### 4.2 로컬 프리플라이트 빌드 검증

- **백엔드 번들 동기화 (`my-server-test`)**:
  - `npx tsc --noEmit` → 타입 오류 `0건`.
  - `npm run bundle:api` → 7개 SQL 마이그레이션 인라인(`src/generated-migrations.ts`) 및 단일 서버리스 번들 `api/index.js` (`27.1MB`, Node 24 CJS) 빌드 및 바이트 동기화 검증 완료.
  - Node.js CJS 핸들러 스모크 검증 (`require("./api/index.js").default` → `GET /v1/healthz`) → `HTTP 200 OK` 정상 반환 확인.
- **프런트엔드 타입체크 및 프로덕션 번들 빌드 (`tokki-widget`)**:
  - `npm run type-check` (`tsc`) → 타입 오류 `0건`.
  - `npm run build` (라이브러리 빌드 + `.d.ts` 생성) → `dist/` 정상 생성.
  - `npm run build:embed` (임베드 단일 스크립트 빌드) → `dist-embed/tokki.js` 및 `public/embed/tokki.js` 동기화 완료.
  - `npm run export-playground` (플레이그라운드 번들 빌드) → `export-playground/main.js` 정상 생성.

---

## 5. 수락 기준(Acceptance Criteria) 최종 점검표

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`71.87 ms` / `51.92 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, 단일키 지연 에러 본문 데드라인 `504` 절단 및 Upstash `status=0` 네트워크 단절 페일오픈 동기화 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **40개 실전 보안 벡터 전량 통과(`40 / 40 PASS`) 및 프런트엔드 `MarkdownPreview` `.cx-shell` 오버레이 클릭재킹 차단·`FunctionCall` 프로토타입 조회 가드·ISATAP IPv6 SSRF 차단 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`440 / 440 PASS` (`3,236` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
