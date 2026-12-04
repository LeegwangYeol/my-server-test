# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261205`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v8.3.0-DAILY-KO`
- **점검 일시**: 2026년 12월 5일 03:20 KST (`2026-12-05T03:20:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 금일 신규 적발된 `/v2/ask` 프리스트림 핸드셰이크 완료 직후 `AbortSignal` 레이스 시 ZSET 리스 미회수(`45s` 잔류) 결함 · `UpstashRedisKeyStore.reconcileL1StatesToRedis()` 실행 시 타 마이크로VM 파산(`EXHAUSTED`)/비활성(`DISABLED`) 키 덮어쓰기 부활 결함 · 프런트엔드 `HTTP 504 DEADLINE_TIMEOUT` 맹목적 자동 재시도 차단 누락 · `MarkdownPreview` 테이블 `colSpan`/`rowSpan` 레이아웃 폭탄 클램핑 및 `ContactModal`/`LoginModal`/`UserSection` 단독 렌더링 CSS 인젝션 차단 총 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter/Gemini 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 엔진(`createApp(true)` 및 `lambda-src/handler.ts` 서버리스 어댑터 전 계층 실구동 + PostgREST/OpenRouter/Upstash 인메모리 에뮬레이터)으로 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 읽기 전용 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 주 키 `k1-dead-a` [Tier 0, Mock `402`] + 동일 계정 백업 형제 키 `k2-dead-b` [Tier 1], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Tier 1, Mock `200` 4청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 `AbortController` 강제 중단 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·전 채널 `429` 검증**과 **프리스트림 핸드셰이크 직후 중단 레이스 리스 회수 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`82.78 ms`**(`Min: 80.93 ms`, `p50: 81.23 ms`, `p95/Max: 82.54 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`58.02 ms`**(`Min: 57.05 ms`, `p50: 57.36 ms`, `p95/Max: 57.89 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.14% 이내**에 교착 상태(Deadlock)나 메모리 누수 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되었다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자(`DB 조회 0건`)/`message` 누락/CORS `text/plain`/0바이트 Chunked `text/plain`·`octet-stream`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`8KB` 초과 쿼리스트링 URI 폭탄·`80단계` 중첩 JSON 스택 폭탄·`/v2/ask` `\u0041` 증폭 `threadId`(`4.8KB`) 및 다중 보조 필드 합산 증폭·교차 필드 `\u0041` 증폭·중복 루트/중첩 키 스머글링·`x-www-form-urlencoded` 미정의 필드·`>16KB text/plain` 플러딩·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **40개 핵심 실전 벡터 전량 통과(`40 / 40 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 ZSET 리스 회수 레이스·분산 Upstash 파산 키 보호·프런트엔드 `504` 재시도 억제·DOM 테이블 폭탄/인라인 스타일 CSS 보안 결함**을 즉시 전량 패치하고 영구 회귀 테스트로 고정했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **388 / 388 PASS** (`2,801` assertions) + 프런트엔드 `bun test` **56 / 56 PASS** (`484` assertions) = **총 444 / 444 테스트 100% 통과 (종료 코드 `0`)**.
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
| **총 동시 실행 Wall-Clock 시간** | **`82.78 ms`** | **`58.02 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `80.93 / 81.23 / 82.54 / 82.54 ms` | `57.05 / 57.36 / 57.89 / 57.89 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **`request.signal` 스트림 도중 중단 종료 지연** | **`0.05 ~ 1.20 ms`** (즉시 스트림 종료) | — | `ReadableStream` 영구 대기 교착 `0건` | **PASS** |
| **프리스트림 핸드셰이크 직후 중단 레이스 회수 지연** | **`0.16 ms`** (`ZCARD = 0` 즉시 반납) | — | 45초 ZSET 리스 누수 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 · 전 채널 `429`** | `200 OK` / 전 채널 `429 Retry-After: 5` | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash `reconcileL1StatesToRedis()` 타 컨테이너 `EXHAUSTED`/`DISABLED` 보존** | `k-peer-402 = "EXHAUSTED"`, `k-peer-disabled = "DISABLED"` 100% 보존 | — | 파산/비활성 키 부활 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`) / 힙 메모리 편차** | **`0`** (`Heap +5.50 MB` 안정 수렴) | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 읽기 전용 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 콜드 응답 `1,609.24 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `469.60 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `278.86 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-12-05) 적발 즉시 패치한 세마포어 회수·분산 정합성·프런트엔드 보안 취약점 (4건)

1. **[중대] `/v2/ask` 프리스트림 핸드셰이크 완료 직후 클라이언트 연결 해제 레이스 시 ZSET 세마포어 누수 차단 (`my-server-test/lib/llm/rotating-provider.ts`, `lib/llm/key-manager/executor.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: `RotatingLLMProvider.preStreamHandshake()`가 업스트림 `HTTP 200 OK` 수신 및 `acknowledgeHandshake()` 완료 후 활성 ZSET 리스(`keyId`, `leaseToken`)를 보유한 `HandshakeResult`를 반환할 때, 단일키 프로바이더(`OpenAICompatibleProvider`)와 달리 `cleanupAttempt` 콜백이 정의되어 있지 않았다. 이로 인해 `preStreamHandshake()` 반환 마이크로태스크와 `/v2/ask`의 `ReadableStream` 진입(`streamFromHandshake`) 사이의 경계에서 클라이언트가 연결을 끊어 `abortController.signal.aborted === true`가 되면 `/v2/ask`가 `499`로 조기 반환하면서 `releaseKey()`가 호출되지 않아 해당 리스가 최대 `45,000ms` 동안 `ZCARD = 1` 상태로 잔류할 수 있었다(또한 단독 `bun test test/adversarial-security.test.ts` 실행 시 로컬 `.env`의 `LLM_API_KEY`가 유입되어 외부 무료 LLM 쿼터를 호출하던 비허메틱 누수도 함께 격리).
   - **패치**: `HandshakeResult`에 `WeakSet` 상호배제 가드가 결합된 멱등 `cleanupAttempt` 콜백을 연결하여 `streamFromHandshake()` 진입 전 조기 중단 시 즉시 `response.body.cancel()` 및 `safeRelease(keyId, leaseToken, 499, 0)`을 수행하도록 수정하고, `widget-endpoints.ts`에서 이를 `await`하여 `0.16ms` 내에 `ZCARD = 0`으로 회수되도록 보강했다.
2. **[중대] `UpstashRedisKeyStore.reconcileL1StatesToRedis()` 실행 시 타 마이크로VM이 기록한 `EXHAUSTED` / `DISABLED` 상태 덮어쓰기 방지 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`)**
   - **원인**: 콜드스타트 중 `syncKeys()`가 일시 장애로 지연되거나 Redis에서 `openrouter:keys:list`가 축출되어 `reconcileL1StatesToRedis()`가 실행될 때, 로컬 L1 메모리에 `RATE_LIMITED`, `TRANSIENT_BACKOFF`, `WARMUP` 상태로 남아 있는 키에 대해 무조건적인 파이프라인 `HSET openrouter:key:<id> state ...` 명령을 전송하고 있었다. 만약 그 사이 다른 서버리스 인스턴스가 동일 키에서 `HTTP 402`(지갑 파산) 또는 `HTTP 401`(키 폐기)을 수신해 Redis에 `EXHAUSTED`(또는 운영자 `DISABLED`)를 기록했더라도 원시 `HSET`이 이를 `RATE_LIMITED`/`WARMUP`으로 덮어써 파산 키를 부활시킬 수 있었다.
   - **패치**: `reconcileL1StatesToRedis()`에서 `RATE_LIMITED`/`TRANSIENT_BACKOFF` 동기화를 `RELEASE_KEY_LUA` 원자적 스크립트로 위임하고 `WARMUP` 전이 역시 Redis `state ~= 'EXHAUSTED' and state ~= 'DISABLED'` 조건부 Lua로 보호했으며, `clearPendingGraduationOnError()`에도 소켓 리셋(`statusCode === 0 && cooldown > 0`) 조건을 추가했다.
3. **프런트엔드 `HTTP 504 DEADLINE_TIMEOUT` 수신 시 맹목적 재시도(서버리스 CPU 이중 소모 및 중복 질문 적재) 억제 (`tokki-widget/lib/state/chat.tsx`)**
   - **원인**: 백엔드 `/v2/ask`가 지연(Tarpit) 업스트림을 서버 데드라인으로 절단할 때 `HTTP 504` 및 `code: "DEADLINE_TIMEOUT"`을 반환하지만, 프런트엔드 `chat.tsx`의 `isTerminalGatewayError()`는 `4xx` 및 `502`/`503`만 검사하고 `504`와 `"DEADLINE_TIMEOUT"`을 누락하여 `startQuestion()` 및 `startVoiceQuestion()`이 즉시 2차 자동 재시도를 발사(서버리스 실행 시간 2배 소모 및 동일 사용자 질문 DB 중복 저장)하고 있었다.
   - **패치**: `TERMINAL_GATEWAY_CODES`에 `"DEADLINE_TIMEOUT"`을 추가하고 `status === 504`를 종단 게이트웨이 오류로 분류해 단 1회 호출로 즉시 안전 종료하도록 수정했다.
4. **프런트엔드 `MarkdownPreview` HTML 테이블 `colSpan`/`rowSpan` 레이아웃 폭탄 클램핑 및 단독 모달 컴포넌트 인라인 색상 CSS 인젝션 차단 (`tokki-widget/lib/components/MarkdownPreview.tsx`, `ContactModal.tsx`, `LoginModal.tsx`, `UserSection.tsx`)**
   - **원인**: `MarkdownPreview.tsx`의 `SAFE_HAST_PROPS`가 원시 HTML `<td>`/`<th>`의 `colSpan`·`rowSpan` 속성을 범위 제한 없이 허용해 프롬프트 인젝션으로 `<td colspan="1000" rowspan="65534">`(`6,553만` 가상 셀 할당) 브라우저 레이아웃 프리징(DoS)을 유발할 수 있었고, `ContactModal`·`LoginModal`·`UserSection`을 단독 렌더링할 때 색상 prop들이 `sanitizeCssColorValue()` 없이 인라인 `style`에 전달되고 있었다.
   - **패치**: `clampHastTableSpan()`을 도입해 `colSpan`/`rowSpan`을 양의 정수 `[1, 20]` 범위로 엄격히 클램핑(비정상 값 즉시 제거)하고, `ContactModal`·`LoginModal`·`UserSection`의 모든 인라인 색상 속성에 `sanitizeCssColorValue()`를 일괄 적용했다.

### 3.2 적대적 보안 경계 실측 검증 로그 (40개 핵심 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.44 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.70 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.45 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (`DB 조회 0건` 선차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.18 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.38 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.17 ms` | **PASS** |
| `V07` | `POST /v2/ask` — 0바이트 Chunked `text/plain` 스트림 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.16 ms` | **PASS** |
| `V08` | `POST /v2/widget/create-thread` — 0바이트 Chunked `octet-stream` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `1.15 ms` | **PASS** |
| `V09` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.45 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.29 ms` | **PASS** |
| `V11` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.11 ms` | **PASS** |
| `V12` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.14 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.78 ms` | **PASS** |
| `V14` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.09 ms` | **PASS** |
| `V15` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` 허용 | `200` | **`200`** | `data: 토키%20 data: 정상%20 data: 응답%20 data: 완료 data: [DONE]` | `79.37 ms` | **PASS** |
| `V16` | `POST /v2/ask` — 경계 초과 `message` `4,001자` 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `0.45 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `1.37 ms` | **PASS** |
| `V18` | `POST /v2/ask` — `9KB` 쿼리스트링 URI 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `0.23 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `80단계` 중첩 JSON 브래킷 스택 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `1.14 ms` | **PASS** |
| `V20` | `POST /v2/widget/create-thread` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.17 ms` | **PASS** |
| `V21` | `POST /v2/widget/view` — 교차 필드 `\u0041` 증폭 (`4.2KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.57 ms` | **PASS** |
| `V22` | `POST /v2/widget/create-thread` — 교차 필드 `\u0041` 증폭 `accessToken` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.14 ms` | **PASS** |
| `V23` | `POST /v2/ask` — `\u0041` 6배 증폭 `threadId` (`4.8KB wire -> 800자`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.29 ms` | **PASS** |
| `V24` | `POST /v2/ask` — 다중 보조 필드(`threadId+browserInfo+search`) `\u0041` 합산 증폭 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.37 ms` | **PASS** |
| `V25` | `POST /v2/ask` — `\u0041` 6배 증폭 `accessToken` (`9KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.36 ms` | **PASS** |
| `V26` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.26 ms` | **PASS** |
| `V27` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2517 > 2000 chars)"}` | `0.21 ms` | **PASS** |
| `V28` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `0.19 ms` | **PASS** |
| `V29` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.20 ms` | **PASS** |
| `V30` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB`) 헤더 선차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.13 ms` | **PASS** |
| `V31` | `POST /v2/ask` — Chunked `1.15MB` 스트림 절단 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.26 ms` | **PASS** |
| `V32` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `2.08 ms` | **PASS** |
| `V33` | `POST /v2/admin/widgets/upsert` — 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `2.64 ms` | **PASS** |
| `V34` | `POST /v2/admin/widgets/upsert` — ISATAP IPv6 `[2001:470::5efe:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `0.87 ms` | **PASS** |
| `V35` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `0.53 ms` | **PASS** |
| `V36` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `2.96 ms` | **PASS** |
| `V37` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`Access-Token` 마스킹 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], Access-Token: [REDACTED]..."}` | `1.22 ms` | **PASS** |
| `V38` | `POST /v2/ask` — 프리스트림 `AbortSignal` 레이스 즉시 `499` 반환 및 `ZCARD=0` 회수 (신규 패치) | `499` | **`499`** | `{"success":false,"error":"Client aborted request."}` | `0.13 ms` | **PASS** |
| `V39` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `0.98 ms` | **PASS** |
| `V40` | Serverless Node 어댑터 (`lambda-src/handler.ts`) — `>8KB` URI 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `6.65 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`388 PASS / 0 FAIL`** | `2,801`개 | `7.05s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`56 PASS / 0 FAIL`** | `484`개 | `0.25s` | `0` |
| **합계** | **16개 파일** | **`444 PASS / 0 FAIL` (100%)** | **`3,285`개** | **`7.30s`** | **`0`** |

### 4.2 로컬 프리플라이트 빌드 검증

- **백엔드 번들 동기화 (`my-server-test`)**:
  - `npx tsc --noEmit` → 타입 오류 `0건`.
  - `npm run bundle:api` → 7개 SQL 마이그레이션 인라인(`src/generated-migrations.ts`) 및 단일 서버리스 번들 `api/index.js` (`27.1MB`, Node 24 CJS) 빌드 및 바이트 동기화 검증 완료.
  - Node.js CJS 핸들러 스모크 검증 (`require("./api/index.js").default` → `GET /v1/healthz`) → `HTTP 200 OK` 정상 반환 확인.
- **프런트엔드 타입체크 및 프로덕션 번들 빌드 (`tokki-widget`)**:
  - `npm run type-check` (`tsc`) → 타입 오류 `0건`.
  - `npm run build` (라이브러리 빌드 + `.d.ts` 생성) → `dist/` 정상 생성.
  - `npm run build:embed` (임베드 단일 스크립트 빌드) → `dist-embed/tokki.js` (`2,160.16 kB`) 및 `public/embed/tokki.js` 동기화 완료.
  - `npm run export-playground` (플레이그라운드 번들 빌드) → `export-playground/main.js` (`2,208.58 kB`) 정상 생성.

---

## 5. 수락 기준(Acceptance Criteria) 최종 점검표

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`82.78 ms` / `58.02 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, 프리스트림 중단 레이스 `0.16 ms` 리스 반납 및 Upstash `reconcileL1StatesToRedis` 타 컨테이너 `EXHAUSTED` 보존 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **40개 실전 보안 벡터 전량 통과(`40 / 40 PASS`) 및 프런트엔드 `504 DEADLINE_TIMEOUT` 재시도 억제·`MarkdownPreview` 테이블 `colSpan`/`rowSpan` 클램핑·단독 모달 인라인 스타일 CSS 인젝션 차단 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`444 / 444 PASS` (`3,285` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
