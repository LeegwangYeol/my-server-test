# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261128`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v7.6.0-DAILY-KO`
- **점검 일시**: 2026년 11월 28일 03:12 KST (`2026-11-28T03:12:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 Upstash 페일오픈 반납 리스(`ZREM`) 유령 잠금 및 `WARMUP->ACTIVE` 카나리 졸업 복구 동기화 누락·비인증 `/v2/admin/*`의 `text/plain`·`multipart`·비표준 MIME 프리파싱 차단 및 Groq/Fireworks/URL 자격증명 마스킹·RFC 9637 `[3fff::1]`/로컬 NAT64 `[64:ff9b:1::1]`/`rbndr.us`/`1u.ms` SSRF·프런트엔드 `localStorage` `profileImageUrl` 오염 및 `FunctionCall`/`read-link` URL 방어 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 HTTP 서버(`Bun.serve` + `createApp(true)` 전 계층 실구동)와 실제 `/usr/bin/curl` 프로세스를 사용하여 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 2개 형제 키 [Mock `402`], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Mock `200` 멀티청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 강제 연결 종료 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·`Retry-After` 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`57.57 ms`**(`Min: 49.16 ms`, `p50: 52.36 ms`, `p95/Max: 53.49 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`36.80 ms`**(`Min: 33.86 ms`, `p50: 35.06 ms`, `p95/Max: 36.26 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.10% 이내**에 교착 상태(Deadlock) 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단(`499`) 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되어 세마포어·메모리 누수가 없음을 입증했다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자/`message` 누락/CORS `text/plain`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·깨진 절단 JSON 폭탄·`\uXXXX` 6배 유니코드 이스케이프 증폭·`%XX` URL 인코딩 증폭·20KB 미정의 폼 패딩·중복 JSON/폼/멀티파트/`text/plain`/JSON 배열/공백 패딩 비객체(`null`/`true`)/구조 공백(`Structural WS`)/`&` 구분자 플러딩/보조 필드/프로토타입 키 폭탄·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **56개 실전 `/usr/bin/curl` 벡터 전량 통과(`56/56 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 페일오버·어드민·SSRF·프런트엔드 보안 결함**(① `UpstashRedisKeyStore`가 일시 타임아웃/브레이커 오픈 중 반납된 리스 토큰(`pendingLeaseRemovals`)을 복구 시 단일 파이프라인 `ZREM`으로 즉시 소거해 45초 유령 ZSET 슬롯 잠금을 제거하고, `WARMUP -> ACTIVE` 카나리 조기 졸업(`pendingCanaryGraduations`)을 `ACKNOWLEDGE_HANDSHAKE_LUA`로 원자 복원하며, `RotatingLLMProvider.safeRelease()`가 `finally` 블록 내에서 예외를 절대 전파하지 않도록 강화, ② 미인증 `/v2/admin/*` 요청에 대해 JSON/폼뿐 아니라 `text/plain`·`multipart/form-data`·비표준 MIME에서도 `1MB` 상한(`413`) 확인 직후 UTF-8 문자열 디코딩 및 TypeBox 스키마 검증을 생략하고 즉시 `401`로 단락 + `redactUpstreamLlmError()`에서 Groq(`gsk_*`), Fireworks(`fw_*`), `x-api-key`, URL 내장 자격증명(`https://user:pass@host`)까지 자동 마스킹, ③ 백엔드(`lib/url-guard.ts`)·프런트엔드(`sanitize-url.ts`) 공통 RFC 9637 문서화 IPv6 프리픽스(`[3fff::/20]`) 및 선행 0 포함 로컬 NAT64(`[0064:ff9b::/64:ff9b:1::]`) 차단 + 프런트엔드 `rbndr.us`·`1u.ms` DNS 리바인딩 도메인 차단 동기화, ④ 프런트엔드 `chat.tsx` `localStorage` 복원 시 악성 `profileImageUrl`(`javascript:`·사설 IP) 정화 및 루트 배열 방어, `FunctionCall.tsx` 파비콘 비콘 폭주 상한(`20개`), `ChatMessage.tsx` `read-link` `sanitizeHttpUrl()` 정화)을 **즉시 전량 패치**했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **371 / 371 PASS** (`2,519` assertions) + 프런트엔드 `bun test` **49 / 49 PASS** (`366` assertions) = **총 420 / 420 테스트 100% 통과 (`2,885` expect 단언문, 종료 코드 `0`)**.
   - 사전 빌드(`npx tsc --noEmit`, `npm run bundle:api` → `api/index.js` `27.1MB`, `npm run type-check`, `npm run build`, `npm run build:embed`, `npm run export-playground`) 전량 무오류 통과 및 `[skip ci]` 로컬 커밋 규칙을 준수했다.

---

## 2. R1: 경량 동시성 제어 및 429/402 페일오버 방어 실측 결과

### 2.1 테스트 토폴로지 (5-Key / 4-Account ZSET 세마포어 풀)

| 키 ID | 소속 계정 (`accountId`) | 티어 / 가중치 | 오류 주입 시나리오 | 1차 웨이브 호출 수 | 2차 웨이브 호출 수 | 종료 후 상태 / 서킷 | 최종 `ZCARD` (`inFlightRequests`) |
| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :---: |
| `k1-dead-a` | `acc-bankrupt` | Tier 0 / `100` | Mock `HTTP 402` (계정 지갑 크레딧 고갈) | `1회` | **`0회`** | `EXHAUSTED` / `OPEN` | **`0`** |
| `k2-dead-b` | `acc-bankrupt` (형제 키) | Tier 0 / `95` | 동일 계정 파산 즉시 전파 대상 | **`0회`** (Fast-Break) | **`0회`** | `EXHAUSTED` / `OPEN` | **`0`** |
| `k3-rl-delta` | `acc-ratelim-1` | Tier 0 / `85` | Mock `HTTP 429` (`Retry-After: 15`) | `1회` | **`0회`** | `RATE_LIMITED` / `OPEN` | **`0`** |
| `k4-rl-date` | `acc-ratelim-2` | Tier 0 / `75` | Mock `HTTP 429` (`Retry-After: HTTP-date +18s`) | `1회` | **`0회`** | `RATE_LIMITED` / `OPEN` | **`0`** |
| `k5-healthy` | `acc-healthy` | Tier 1 / `60` | 정상 `HTTP 200` 4청크 SSE 스트리밍 | `18회` (완주 16 + 중단 2) | **`12회`** (+ 게이트웨이 점검) | `ACTIVE` / `CLOSED` | **`0`** |

### 2.2 동시 요청 지연시간(Latency) · 페일오버 · 리소스 회수 지표

| 측정 항목 | 1차 콜드 페일오버 버스트 (동시 18건: 완주 16 + 중단 2) | 2차 웜 스테디스테이트 (동시 12건) | 허용 기준 (SLA) | 판정 |
| :--- | :---: | :---: | :---: | :---: |
| **총 동시 실행 Wall-Clock 시간** | **`57.57 ms`** | **`36.80 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `49.16 / 52.36 / 53.49 / 53.49 ms` | `33.86 / 35.06 / 36.26 / 36.26 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 및 전 채널 `429`** | `200 OK` 정상 페일오버 / 전 채널 한도 시 `429 Retry-After: 5` 반환 | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 페일오픈 반납 리스(`ZREM`) · 카나리 졸업(`ACKNOWLEDGE_HANDSHAKE_LUA`) 복구 동기화** | 단일 파이프라인 `ZREM` 소거 및 카나리 `ACTIVE` 졸업 복원 완료 | — | 45초 유령 리스 잠금·슬롯 고갈 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`)** | **`0`** | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 응답 `282.14 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `270.71 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `305.92 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-11-28) 적발 즉시 패치한 페일오버·방어선·SSRF·프런트엔드 보안 취약점 (4건)

1. **[중대] Upstash 페일오픈 중 리스 반납(`ZREM`) 유령 잠금 제거 · `WARMUP -> ACTIVE` 카나리 졸업 복구 동기화 · `safeRelease` 예외 격리 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`, `lib/llm/rotating-provider.ts`)**
   - **원인**: Redis가 정상 상태에서 발급한 ZSET 리스(`openrouter:key:<id>:leases`)가 스트림 종료(`200`) 또는 클라이언트 중단(`499`) 시점의 일시 Upstash 장애/서킷브레이커 오픈으로 L1(`MemoryKeyStore`)에서만 제거될 경우, 복구 후에도 Redis ZSET에 만료 시각(`45,000 ms`)까지 유령 리스로 남아 슬롯을 잠글 수 있었다. 또한 핸드셰이크 직후 `acknowledgeHandshake()`에서 일시 Redis 장애가 발생하면 L1만 `ACTIVE`로 졸업하고 Redis는 `WARMUP`(단일 슬롯 잠금)에 머물러 동시 트래픽이 병목될 수 있었으며, `RotatingLLMProvider.safeRelease()`의 보조 시그니처 폴백 호출에 예외 가드가 빠져 있었다.
   - **패치**: `pendingLeaseRemovals`를 도입해 페일오픈 중 반납된 토큰을 복구 시 `flushPendingExhaustionsToRedis()`의 **단일 원자 파이프라인(`ZREM`)**으로 추가 RTT 없이 즉시 소거하고(`getActiveLeaseCount` 호출 시에도 즉시 반영), `pendingCanaryGraduations`를 통해 L1에서 졸업한 카나리 키를 복구 시 `ACKNOWLEDGE_HANDSHAKE_LUA`로 안전하게 `ACTIVE` 전환했으며, `safeRelease()`의 이중 예외 격리를 완성했다.
2. **미인증 `/v2/admin/*`의 `text/plain` · `multipart` · 비표준 MIME 프리파싱 CPU/힙 DoS 차단 및 확장 시크릿 마스킹 (`my-server-test/src/app.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: JSON/폼과 달리 `text/plain`, 비업로드 `multipart/form-data`, 또는 커스텀 MIME(`application/xml` 등)으로 전송된 미인증 `/v2/admin/*` 요청은 최대 `1MB` 바이트를 UTF-8 문자열로 디코딩하여 TypeBox 검증기까지 전달한 뒤 `401`을 반환해 불필요한 문자열·검증 에러 할당을 유발할 수 있었다. 또한 `redactUpstreamLlmError()`에서 Groq(`gsk_*`), Fireworks(`fw_*`), `x-api-key` 헤더/필드, URL 내장 자격증명(`https://user:pass@host`) 패턴이 마스킹 대상에서 빠져 있었다.
   - **패치**: `src/app.ts` `onParse`의 모든 비업로드 미디어 타입에서 미인증 `/v2/admin/*` 요청은 `1MB` 바이트 상한(`413`)만 확인한 뒤 UTF-8 디코딩 없이 즉시 `{}`로 단락시켜 `401`을 반환하도록 통일하고, `redactUpstreamLlmError()`에 `gsk_*`, `fw_*`, `x-api-key`, 자격증명 URL 마스킹 정규식을 추가했다.
3. **RFC 9637 문서화 IPv6(`[3fff::/20]`) · 로컬 NAT64(`[0064:ff9b::]` / `[64:ff9b:1::]`) 및 프런트엔드 `rbndr.us` · `1u.ms` DNS 리바인딩 SSRF 차단 동기화 (`my-server-test/lib/url-guard.ts`, `tokki-widget/lib/utils/sanitize-url.ts`)**
   - **원인**: 백엔드에 반영된 DNS 리바인딩 도메인 `rbndr.us` / `1u.ms` 차단이 프런트엔드 `sanitize-url.ts`에는 누락되어 마크다운 이미지·파비콘·브라우저 컨텍스트 필터에서 우회될 수 있었으며, 양쪽 호스트 검증기에서 RFC 9637 신규 IPv6 문서화 대역(`3fff::/20`) 및 선행 `0`이 포함된 NAT64(`0064:ff9b::...`) 표기가 차단되지 않았다.
   - **패치**: 프런트엔드 `sanitize-url.ts`에 `rbndr.us`·`1u.ms` 루트 및 서브도메인 차단을 추가하여 백엔드와 100% 동기화하고, 양쪽 모두에서 `3fff::/20` 및 `/^0*64:ff9b:/i` 대역을 원천 차단했다.
4. **프런트엔드 `localStorage` `profileImageUrl` 오염·배열 루트 방어 및 `FunctionCall` / `read-link` URL 정화 (`tokki-widget/lib/state/chat.tsx`, `lib/components/{FunctionCall,ChatMessage}.tsx`)**
   - **원인**: `localStorage` 세션 캐시 복원 시 `_sanitizeStoredMessages()`가 `profileImageUrl`에 대해 길이만 자르고 스킴/사설망 검증(`sanitizeImageUrl`)을 수행하지 않아 오염된 URL이 상태 객체에 잔류할 수 있었고, 루트 JSON이 배열(`[...]`)일 때 객체로 통과할 수 있었으며, `[[FUNCTION-CALL]]` 블록에 수백 줄의 URL이 주입될 경우 무제한 파비콘 `<img>` 요청이 발생하거나 `read-link` 인자에 비안전 스킴이 남을 수 있었다.
   - **패치**: `_sanitizeStoredMessages()`에서 `sanitizeImageUrl()` 검증 통과 URL만 복원하고 `_getStorageData()`에서 `Array.isArray(parsed)`를 차단했으며, `FunctionCall.tsx`의 웹사이트 알약 렌더링을 최대 `20개`로 제한하고 `ChatMessage.tsx`의 `read-link` 인자에 `sanitizeHttpUrl()` 및 클릭 타깃 옵셔널 가드를 적용했다.

### 3.2 실시간 `/usr/bin/curl` 적대적 보안 경계 검증 로그 (56개 공격·경계 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 (`/usr/bin/curl`) | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.29 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.21 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.69 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (DB 무조회 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.30 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.47 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.12 ms` | **PASS** |
| `V07` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `5.68 ms` | **PASS** |
| `V08` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.24 ms` | **PASS** |
| `V09` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.90 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.91 ms` | **PASS** |
| `V11` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.58 ms` | **PASS** |
| `V12` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `4.44 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` | `200` | **`200`** | `data: 토키%20 data: ZSET%20 data: 페일오버%20 data: 응답%20완료 data: [DONE]` | `25.03 ms` | **PASS** |
| `V14` | `POST /v2/ask` — 경계 초과 `message` `4,001자` | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `4.98 ms` | **PASS** |
| `V15` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `5.01 ms` | **PASS** |
| `V16` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.59 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `message` HPP 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4509 > 4000 chars)"}` | `4.87 ms` | **PASS** |
| `V18` | `POST /v2/ask` — 비업로드 `multipart/form-data` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4781 > 4000 chars)"}` | `4.64 ms` | **PASS** |
| `V19` | `POST /v2/widget/view` — 공백 패딩 JSON `null` (`2,504자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.55 ms` | **PASS** |
| `V20` | `POST /v2/ask` — CORS `text/plain` `4,500자` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `4.32 ms` | **PASS** |
| `V21` | `POST /v2/ask` — JSON Array 루트 `["A"*4500]` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.11 ms` | **PASS** |
| `V22` | `POST /v2/ask` — 초장문 `widgetId` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"widgetId too large (4500 > 4000 chars)"}` | `4.50 ms` | **PASS** |
| `V23` | `POST /v2/ask` — 초장문 `accessToken` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"accessToken too large (4500 > 4000 chars)"}` | `4.49 ms` | **PASS** |
| `V24` | `POST /v2/widget/create-thread` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (5005 > 2000 chars)"}` | `4.60 ms` | **PASS** |
| `V25` | `POST /v2/widget/view` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.94 ms` | **PASS** |
| `V26` | `POST /v2/ask` — 비문자열 `message` 중첩 객체 밀수 (`4,500자`) | `413` | **`413`** | `{"success":false,"error":"message too long (4513 > 4000 chars)"}` | `4.52 ms` | **PASS** |
| `V27` | `POST /v2/ask` — `browserInfo` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2508 > 2000 chars)"}` | `4.93 ms` | **PASS** |
| `V28` | `POST /v2/ask` — `threadId` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"threadId too large (2500 > 2000 chars)"}` | `4.49 ms` | **PASS** |
| `V29` | `POST /v2/ask` — `search` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"search options too large (2500 > 2000 chars)"}` | `4.70 ms` | **PASS** |
| `V30` | `POST /v2/ask` — JSON 중복 `browserInfo` (`<4,000자`) 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `4.87 ms` | **PASS** |
| `V31` | `POST /v2/ask` — 유니코드 이스케이프 중복 `\u0073earch` 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2509 > 2000 chars)"}` | `4.59 ms` | **PASS** |
| `V32` | `POST /v2/ask` — JSON `\u005f\u005fproto__` + `constructor` 복합 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.70 ms` | **PASS** |
| `V33` | `POST /v2/ask` — 공백 패딩 JSON 비객체 루트 (`4,504자` `true`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.43 ms` | **PASS** |
| `V34` | `POST /v2/widget/view` — JSON 구조 공백(`Structural WS` `2,500자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.39 ms` | **PASS** |
| `V35` | `POST /v2/ask` — `x-www-form-urlencoded` `&` 구분자 플러딩(`5,000개`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.29 ms` | **PASS** |
| `V36` | `POST /v2/ask` — 깨진 절단 JSON `5,000자` 토큰 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.63 ms` | **PASS** |
| `V37` | `POST /v2/ask` — `\u0041` 6배 증폭 유니코드 이스케이프 `message` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.55 ms` | **PASS** |
| `V38` | `POST /v2/widget/view` — `\u0041` 6배 증폭 유니코드 이스케이프 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.31 ms` | **PASS** |
| `V39` | `POST /v2/widget/view` — `%E2%82%AC` URL 인코딩 증폭 폼 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.09 ms` | **PASS** |
| `V40` | `POST /v2/ask` — `x-www-form-urlencoded` 20KB 미정의 폼 패딩 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.59 ms` | **PASS** |
| `V41` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB` 바디 선차단) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.63 ms` | **PASS** |
| `V42` | `POST /v2/ask` — Chunked + `APPLICATION/JSON ; charset=utf-8` `1.15MB` 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.23 ms` | **PASS** |
| `V43` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `6.82 ms` | **PASS** |
| `V44` | `POST /v2/admin/widgets/upsert` — 전체화면 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `5.95 ms` | **PASS** |
| `V45` | `POST /v2/admin/widgets/upsert` — IPv6 링크-로컬 `[fe90::1]` SSRF `icon_url` 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.76 ms` | **PASS** |
| `V46` | `POST /v2/admin/widgets/upsert` — IPv6 멀티캐스트 `[ff02::1]` SSRF `icon_url` 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.55 ms` | **PASS** |
| `V47` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.72 ms` | **PASS** |
| `V48` | `POST /v2/admin/llm/generate` — 리바인딩 도메인 `nip.io` / `rbndr.us` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.93 ms` | **PASS** |
| `V49` | `POST /v2/admin/widgets/upsert` — RFC 2765 SIIT `[::ffff:0:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.65 ms` | **PASS** |
| `V50` | `POST /v2/admin/widgets/upsert` — IPv4-호환 `[::0.0.0.2]` 로컬망 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.41 ms` | **PASS** |
| `V51` | `POST /v2/admin/llm/generate` — 와일드카드 루프백 DNS `localho.st` / `lacolhost.com` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.57 ms` | **PASS** |
| `V52` | `POST /v2/admin/widgets/upsert` — RFC 9637 문서화 프리픽스 `[3fff::1]` & 로컬 NAT64 SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.36 ms` | **PASS** |
| `V53` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 파싱 스킵 및 즉시 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `8.35 ms` | **PASS** |
| `V54` | `POST /v2/admin/widgets/upsert` — 미인증 `900KB text/plain` 디코딩·스키마 스킵 및 즉시 `401` 차단 (신규 패치) | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `5.38 ms` | **PASS** |
| `V55` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/URL 자격증명/`api_key` 자동 마스킹 검증 (신규 보강) | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], url https://svc:[REDACTED]@gw..."}` | `5.29 ms` | **PASS** |
| `V56` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `5.15 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`371 PASS / 0 FAIL`** | `2,519`개 | `7.65s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`49 PASS / 0 FAIL`** | `366`개 | `0.25s` | `0` |
| **합계** | **16개 파일** | **`420 PASS / 0 FAIL` (100%)** | **`2,885`개** | **`7.90s`** | **`0`** |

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

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`57.57 ms` / `36.80 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, Upstash 페일오픈 반납 리스(`ZREM`)·카나리 졸업 복구 동기화 및 `/v2/admin/llm/generate` 페일오버·`Retry-After` 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **56개 실전 `curl` 벡터 전량 통과(`56/56 PASS`) 및 4건의 신규 페일오버·어드민 MIME 단락/시크릿 마스킹·RFC 9637/`rbndr.us`/`1u.ms` SSRF·프런트엔드 `localStorage`/`FunctionCall` 보안 취약점 즉시 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`420 / 420 PASS` (`2,885` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
