# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261207`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v8.5.0-DAILY-KO`
- **점검 일시**: 2026년 12월 7일 03:24 KST (`2026-12-07T03:24:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 금일 신규 적발된 `application/x-www-form-urlencoded` 9배 UTF-8 퍼센트 인코딩(`%EA%B0%80`) 원시 와이어 증폭 `HTTP 413` 우회 · `executeWithResilientFailover` HTTP 200 핸드셰이크 직후 `acknowledgeHandshake` 예외 격리 및 실시간 `clientSignal` 중단 전파 · `UpstashRedisKeyStore.flushPendingExhaustionsToRedis()` 만료 쿨다운 `ACTIVE` 카운터 동기화 시 `DISABLED`/`EXHAUSTED` 보존 및 `Math.max` 단조 병합 · 프런트엔드 `metadata.goog`/`kubernetes.default`/`local.gd`/`localhost.direct` SSRF 차단, OAuth/Supabase/GitHub 토큰 마스킹, `parseImage` `!cx-*` 폭 제한 보존 및 `mount()` `thread_id` 살균 총 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter/Gemini 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 엔진(`createApp(true)` 및 `lambda-src/handler.ts` 서버리스 어댑터 전 계층 실구동 + PostgREST/OpenRouter/Upstash 인메모리 에뮬레이터)으로 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 읽기 전용 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 주 키 `k1-dead-a` [Tier 0, Mock `402`] + 동일 계정 백업 형제 키 `k2-dead-b` [Tier 1], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Tier 1, Mock `200` 4청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 `AbortController` 강제 중단 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·전 채널 `429` 검증**, 그리고 **프리스트림/미드스트림 데드라인 중단 리스 회수 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`88.37 ms`**(`Min: 86.23 ms`, `p50: 86.56 ms`, `p95/Max: 87.99 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`60.81 ms`**(`Min: 59.82 ms`, `p50: 60.17 ms`, `p95/Max: 60.64 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.15% 이내**에 교착 상태(Deadlock)나 메모리 누수 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되었다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자(`DB 조회 0건`)/`message` 누락/CORS `text/plain`/0바이트 Chunked `text/plain`·`octet-stream`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`8KB` 초과 쿼리스트링 URI 폭탄·`80단계` 중첩 JSON 스택 폭탄·`\u0041` 6배 증폭·`x-www-form-urlencoded` `%EA%B0%80` 9배 퍼센트 인코딩 증폭(금일 신규 패치)·중복 루트/중첩 키 스머글링·`x-www-form-urlencoded` 미정의 필드·`>16KB text/plain` 플러딩·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **42개 핵심 실전 벡터 전량 통과(`42 / 42 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 퍼센트 인코딩 와이어 증폭 우회·HTTP 200 핸드셰이크 예외 격리·Upstash 쿨다운 복구 상태 보존·프런트엔드 클라우드 메타데이터/루프백 와일드카드 SSRF 및 쿼리 시크릿 마스킹 결함**을 즉시 전량 패치하고 영구 회귀 테스트로 고정했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **394 / 394 PASS** (`2,892` assertions) + 프런트엔드 `bun test` **58 / 58 PASS** (`530` assertions) = **총 452 / 452 테스트 100% 통과 (종료 코드 `0`)**.
   - 사전 빌드(`npx tsc --noEmit`, `npm run bundle:api` → `api/index.js` `27.1MB`, `npm run type-check`, `npm run build`, `npm run build:embed`, `npm run export-playground`) 전량 무오류 통과 및 `[skip ci]` 로컬 커밋 규칙을 준수했다.

---

## 2. R1: 경량 동시성 제어 및 429/402 페일오버 방어 실측 결과

### 2.1 테스트 토폴로지 (5-Key / 4-Account ZSET 세마포어 풀)

| 키 ID | 소속 계정 (`accountId`) | 티어 / 가중치 | 오류 주입 시나리오 | 1차 웨이브 호출 수 | 2차 웨이브 호출 수 | 종료 후 상태 / 서킷 | 최종 `ZCARD` (`inFlightRequests`) |
| :--- | :--- | :---: | :--- | :---: | :---: | :--- | :---: |
| `k1-dead-a` | `acc-bankrupt` | Tier 0 / `100` | Mock `HTTP 402` (계정 지갑 크레딧 고갈) | `7회` (초기 동시 진입분) | **`0회`** | `EXHAUSTED` / `OPEN` | **`0`** |
| `k2-dead-b` | `acc-bankrupt` (형제 키) | Tier 1 / `95` | 동일 계정 파산 즉시 전파 대상 | **`0회`** (Fast-Break) | **`0회`** | `EXHAUSTED` / `OPEN` | **`0`** |
| `k3-rl-delta` | `acc-ratelim-1` | Tier 0 / `85` | Mock `HTTP 429` (`Retry-After: 15`) | `6회` | **`0회`** | `RATE_LIMITED` / `OPEN` | **`0`** |
| `k4-rl-date` | `acc-ratelim-2` | Tier 0 / `75` | Mock `HTTP 429` (`Retry-After: HTTP-date +18s`) | `7회` | **`0회`** | `RATE_LIMITED` / `OPEN` | **`0`** |
| `k5-healthy` | `acc-healthy` | Tier 1 / `60` | 정상 `HTTP 200` 4청크 SSE 스트리밍 | `18회` (완주 16 + 중단 2) | **`12회`** (+ 게이트웨이 점검) | `ACTIVE` / `CLOSED` | **`0`** |

### 2.2 동시 요청 지연시간(Latency) · 페일오버 · 리소스 회수 지표

| 측정 항목 | 1차 콜드 페일오버 버스트 (동시 18건: 완주 16 + 중단 2) | 2차 웜 스테디스테이트 (동시 12건) | 허용 기준 (SLA) | 판정 |
| :--- | :---: | :---: | :---: | :---: |
| **총 동시 실행 Wall-Clock 시간** | **`88.37 ms`** | **`60.81 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `86.23 / 86.56 / 87.99 / 87.99 ms` | `59.82 / 60.17 / 60.64 / 60.64 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **`request.signal` 스트림 도중 중단 종료 지연** | **`0.05 ~ 0.20 ms`** (즉시 스트림 종료) | — | `ReadableStream` 영구 대기 교착 `0건` | **PASS** |
| **프리스트림 핸드셰이크 직후 중단 레이스 회수 지연** | **`0.09 ms`** (`ZCARD = 0` 즉시 반납) | — | 45초 ZSET 리스 누수 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 · 전 채널 `429`** | `200 OK` / 전 채널 `429 Retry-After: 5` | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **`RotatingLLMProvider` 미드스트림 데드라인·핸드셰이크 예외 격리** | `HTTP 504` (`DEADLINE_TIMEOUT`, `ZCARD = 0`) / 중복 과금 `0건` | — | 스트림 누수·중복 업스트림 호출 `0건` | **PASS** |
| **Upstash `flushPendingExhaustionsToRedis()` `DISABLED`/단조 카운터 보존** | `DISABLED`, 상위 카운터(`5`/`6`) 100% 보존 | — | 비활성 키 오염·카운터 역행 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`) / 힙 메모리 편차** | **`0`** (`Heap +3.61 MB` 안정 수렴) | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 읽기 전용 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 콜드 응답 `1,709.24 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `238.22 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `269.25 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-12-07) 적발 즉시 패치한 페이로드 증폭·페일오버·분산 정합성·SSRF 보안 취약점 (4건)

1. **[중대] `POST /v2/ask`, `POST /v2/widget/view`, `POST /v2/widget/create-thread`의 `application/x-www-form-urlencoded` 9배 퍼센트 인코딩(`%XX` / `%EA%B0%80`) 원시 와이어 증폭 우회 차단 (`my-server-test/src/app.ts`)**
   - **원인**: `application/json` 파서는 `\u0041` 6배 이스케이프 증폭 공격을 막기 위해 `inspectRootJsonObject()`로 필드별 원시 와이어 스팬(`widgetIdRawLimit`, `threadIdRawLimit`, `accessTokenRawLimit`, `auxRawLimit`, `totalAuxRawLimit`, `unknownRawLimit`, `protoLimit`)을 검증했으나, `application/x-www-form-urlencoded` 파서는 전체 `text.length`(`16,384B`)만 확인한 뒤 `new URLSearchParams(text)`로 디코딩된 문자열 길이만 비교했다. 그 결과 3바이트 UTF-8 퍼센트 인코딩(`%EA%B0%80` = 원시 와이어 `9바이트` → UTF-16 `1문자`)을 악용해 `browserInfo=${"%EA%B0%80".repeat(1700)}`(`15.3KB wire` > `3KB` 상한, 디코딩 후 `1,700자 <= 2,000자`)나 `threadId`/`accessToken`/미정의 필드/`__proto__` 증폭 본문이 `HTTP 413`을 우회할 수 있었다.
   - **패치**: `inspectFormUrlencodedBody()` 단일 패스 스캐너를 도입해 `&` 구분 원시 세그먼트의 키별 누적 와이어 길이를 측정하고 JSON과 동일한 필드별·누적 원시 상한을 강제하여 퍼센트 인코딩 증폭 폭탄을 `HTTP 413 Payload Too Large`로 즉시 차단했다.
2. **[중대] `executeWithResilientFailover()` HTTP 200 핸드셰이크 성립 후 `acknowledgeHandshake()` 예외 격리 및 실시간 `clientSignal` 중단 전파 (`my-server-test/lib/llm/key-manager/executor.ts`)**
   - **원인**: 업스트림으로부터 `HTTP 200 OK` 헤더를 수신한 직후 `cleanupSignal()`이 먼저 호출되어 `acknowledgeHandshake()` 대기 구간(최대 500ms) 동안 클라이언트 연결 해제 시그널이 `attemptSignal`로 즉시 전파되지 않았고, 만일 커스텀/일시 장애 `IKeyStore.acknowledgeHandshake()`가 예외를 던지면 이미 열린 `200 OK` 스트림(`response.body`)을 닫지 않은 채 `catch (networkErr)`로 빠져 정상 키에 실패 페널티를 부여하고 백업 키로 중복 유료 LLM 호출을 유발할 수 있었다.
   - **패치**: 헤더 수신 시 핸드셰이크 타이머(`clearAttemptTimer()`)만 먼저 해제하고 `clientSignal` 중단 리스너는 `acknowledgeHandshake()` 완료 시점까지 유지했으며, `acknowledgeHandshake()`를 비치명 `try/catch`로 격리해 성립된 `HTTP 200` 스트림 누수와 중복 과금을 원천 차단했다.
3. **`UpstashRedisKeyStore.flushPendingExhaustionsToRedis()` 만료 쿨다운 `ACTIVE` 카운터 동기화 시 `DISABLED`/`EXHAUSTED` 보존 및 단조 증가(`Math.max`) 병합 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`, `lib/url-guard.ts`)**
   - **원인**: 스토리지 서킷 브레이커 복구 시 `snapshotCooldowns` 내 `ACTIVE` 상태 키의 실패 카운터(`consecutiveFailures`, `consecutive429s`)를 사전 조회 없이 원시 `HSET`으로 기록해, Redis에서 운영자가 `DISABLED`로 잠갔거나 타 마이크로VM이 기록한 상위 실패 카운터(`5`, `6`)가 로컬 값(`1`, `0`)으로 역행 초기화될 수 있었다. 또한 `redactSecrets()`에 GitHub PAT(`ghp_*`, `github_pat_*`) 패턴이 누락되어 있었다.
   - **패치**: `HMGET` 사전 점검을 추가해 `DISABLED`/`EXHAUSTED`/`RATE_LIMITED`/`TRANSIENT_BACKOFF` 상태를 보호하고 `Math.max(local, remote)` 단조 병합을 적용했으며, `redactSecrets()`에 GitHub PAT 마스킹을 추가했다.
4. **프런트엔드 클라우드 메타데이터·루프백 와일드카드(`metadata.goog`/`kubernetes.default`/`local.gd`/`localhost.direct`) SSRF 차단, `getBrowserInfo()` OAuth/Supabase/GitHub 토큰 마스킹, `parseImage()` `!cx-*` 폭 제한 보존 및 `mount()` `thread_id` 살균 (`tokki-widget/lib/utils/sanitize-url.ts`, `lib/utils/get-browser-info.ts`, `lib/components/MarkdownPreview.tsx`, `lib/export.tsx`)**
   - **원인**: 프런트엔드 `isPrivateOrInternalHost()`에 백엔드가 차단하는 `metadata.goog`, `kubernetes.default`, `local.gd`, `localhost.direct` 도메인이 누락되어 있었고, `getBrowserInfo()`의 쿼리 값 내장 시크릿 정규식에 Google OAuth(`ya29.*`, `GOCSPX-*`, `1//*`), Supabase(`sb_secret_*`, `sbp_*`), GitHub PAT(`ghp_*`, `github_pat_*`) 패턴이 빠져 있었다. 또한 `MarkdownPreview`가 `parseImage()`의 이미지 폭 제한 클래스(`!cx-w-full`, `!cx-max-w-xs`)를 제거하고 `skew`/`rotate` 변형 클래스를 허용했으며, `mount()`가 서버 응답 `payload.thread_id`를 길이/제어문자 검증 없이 대입하고 있었다.
   - **패치**: 백엔드와 동일한 내부·와일드카드 루프백 SSRF 차단 목록 및 시크릿 마스킹 정규식을 동기화하고, `SAFE_IMPORTANT_IMAGE_CLASSES` 허용 및 `skew`/`rotate` 차단, `sanitizeMountIdentifier(payload.thread_id)` 검증을 적용했다.

### 3.2 적대적 보안 경계 실측 검증 로그 (42개 핵심 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.38 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.42 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.27 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (`DB 조회 0건` 선차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.21 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.22 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.09 ms` | **PASS** |
| `V07` | `POST /v2/ask` — 0바이트 Chunked `text/plain` 스트림 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.10 ms` | **PASS** |
| `V08` | `POST /v2/widget/create-thread` — 0바이트 Chunked `octet-stream` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `1.66 ms` | **PASS** |
| `V09` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.28 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.35 ms` | **PASS** |
| `V11` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.11 ms` | **PASS** |
| `V12` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.11 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.75 ms` | **PASS** |
| `V14` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.09 ms` | **PASS** |
| `V15` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` 허용 | `200` | **`200`** | `data: 토키%20 data: 정상%20 data: 응답%20 data: 완료 data: [DONE]` | `63.71 ms` | **PASS** |
| `V16` | `POST /v2/ask` — 경계 초과 `message` `4,001자` 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `0.42 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `1.11 ms` | **PASS** |
| `V18` | `POST /v2/ask` — `9KB` 쿼리스트링 URI 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `0.15 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `80단계` 중첩 JSON 브래킷 스택 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `1.06 ms` | **PASS** |
| `V20` | `POST /v2/widget/create-thread` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.62 ms` | **PASS** |
| `V21` | `POST /v2/widget/view` — 교차 필드 `\u0041` 증폭 (`4.2KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.50 ms` | **PASS** |
| `V22` | `POST /v2/widget/create-thread` — 교차 필드 `\u0041` 증폭 `accessToken` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.21 ms` | **PASS** |
| `V23` | `POST /v2/ask` — `\u0041` 6배 증폭 `threadId` (`4.8KB wire -> 800자`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.21 ms` | **PASS** |
| `V24` | `POST /v2/ask` — 다중 보조 필드(`threadId+browserInfo+search`) `\u0041` 합산 증폭 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.25 ms` | **PASS** |
| `V25` | `POST /v2/ask` — 중복 보조 필드(`browserInfo` x2) `\u0041` 누적 증폭 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.20 ms` | **PASS** |
| `V26` | `POST /v2/ask` — `x-www-form-urlencoded` `%EA%B0%80` 9배 인코딩 증폭 (`15.3KB wire`) 차단 (금일 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.38 ms` | **PASS** |
| `V27` | `POST /v2/ask` — `\u0041` 6배 증폭 `accessToken` (`9KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.21 ms` | **PASS** |
| `V28` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.17 ms` | **PASS** |
| `V29` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2416 > 2000 chars)"}` | `0.13 ms` | **PASS** |
| `V30` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `0.17 ms` | **PASS** |
| `V31` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.20 ms` | **PASS** |
| `V32` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB`) 헤더 선차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.14 ms` | **PASS** |
| `V33` | `POST /v2/ask` — Chunked `1.15MB` 스트림 절단 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.18 ms` | **PASS** |
| `V34` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `2.72 ms` | **PASS** |
| `V35` | `POST /v2/admin/widgets/upsert` — 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `2.06 ms` | **PASS** |
| `V36` | `POST /v2/admin/widgets/upsert` — ISATAP IPv6 `[2001:470::5efe:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `0.59 ms` | **PASS** |
| `V37` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `0.31 ms` | **PASS** |
| `V38` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `2.62 ms` | **PASS** |
| `V39` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`ghp_*`/`Access-Token` 마스킹 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], github [REDACTED], Access-Token: [REDACTED]..."}` | `1.16 ms` | **PASS** |
| `V40` | `POST /v2/ask` — 사전 중단된 `AbortSignal` 즉시 `499` 반환 및 `ZCARD=0` 보존 | `499` | **`499`** | `{"success":false,"error":"Client aborted request."}` | `0.13 ms` | **PASS** |
| `V41` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `0.88 ms` | **PASS** |
| `V42` | Serverless Node 어댑터 (`lambda-src/handler.ts`) — `>8KB` URI 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `7.46 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`394 PASS / 0 FAIL`** | `2,892`개 | `8.96s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`58 PASS / 0 FAIL`** | `530`개 | `0.25s` | `0` |
| **합계** | **16개 파일** | **`452 PASS / 0 FAIL` (100%)** | **`3,422`개** | **`9.21s`** | **`0`** |

### 4.2 로컬 프리플라이트 빌드 검증

- **백엔드 번들 동기화 (`my-server-test`)**:
  - `npx tsc --noEmit` → 타입 오류 `0건`.
  - `npm run bundle:api` → 7개 SQL 마이그레이션 인라인(`src/generated-migrations.ts`) 및 단일 서버리스 번들 `api/index.js` (`27.1MB`, Node 24 CJS) 빌드 및 바이트 동기화 검증 완료.
  - Node.js CJS 핸들러 스모크 검증 (`require("./api/index.js").default` → `GET /v1/healthz`) → `HTTP 200 OK` 정상 반환 확인.
- **프런트엔드 타입체크 및 프로덕션 번들 빌드 (`tokki-widget`)**:
  - `npm run type-check` (`tsc`) → 타입 오류 `0건`.
  - `npm run build` (라이브러리 빌드 + `.d.ts` 생성) → `dist/` 정상 생성.
  - `npm run build:embed` (임베드 단일 스크립트 빌드) → `dist-embed/tokki.js` (`2,162.13 kB`) 및 `public/embed/tokki.js` 동기화 완료.
  - `npm run export-playground` (플레이그라운드 번들 빌드) → `export-playground/main.js` (`2,210.54 kB`) 정상 생성.

---

## 5. 수락 기준(Acceptance Criteria) 최종 점검표

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`88.37 ms` / `60.81 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, HTTP 200 핸드셰이크 `acknowledgeHandshake` 예외 격리 및 Upstash `flushPendingExhaustionsToRedis` `DISABLED`/단조 카운터 보존 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **42개 실전 보안 벡터 전량 통과(`42 / 42 PASS`) 및 `x-www-form-urlencoded` 9배 퍼센트 인코딩 증폭 차단·프런트엔드 클라우드 메타데이터/와일드카드 루프백 SSRF·쿼리 시크릿 마스킹·`parseImage` 폭 제한 보존·`mount()` `thread_id` 살균 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`452 / 452 PASS` (`3,422` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
