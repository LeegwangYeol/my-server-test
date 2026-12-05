# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261206`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v8.4.0-DAILY-KO`
- **점검 일시**: 2026년 12월 6일 03:20 KST (`2026-12-06T03:20:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 금일 신규 적발된 `RotatingLLMProvider` SSE 스트리밍 중 서버 데드라인 취소(`reader.cancel -> done:true`) 시 `HTTP 504 DEADLINE_TIMEOUT` 전파 누락 · `UpstashRedisKeyStore.reconcileL1StatesToRedis()` 실행 시 운영자 비활성(`DISABLED`)/키 단위 폐기(`401`)/피어 누적 실패 카운터 덮어쓰기 결함 · `/v2/ask` 중복 보조 필드(`browserInfo` x2) `\uXXXX` 누적 이스케이프 증폭 우회 · 프런트엔드 `MarkdownPreview` 음수 프리픽스 Tailwind 오버레이 클래스(`cx--*`) 우회·단독 인라인 스타일 주입 및 `llmApi.createThread()` 비정상 응답 검증 누락 총 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter/Gemini 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 엔진(`createApp(true)` 및 `lambda-src/handler.ts` 서버리스 어댑터 전 계층 실구동 + PostgREST/OpenRouter/Upstash 인메모리 에뮬레이터)으로 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 읽기 전용 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 주 키 `k1-dead-a` [Tier 0, Mock `402`] + 동일 계정 백업 형제 키 `k2-dead-b` [Tier 1], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Tier 1, Mock `200` 4청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 `AbortController` 강제 중단 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·전 채널 `429` 검증**, 그리고 **프리스트림/미드스트림 데드라인 중단 리스 회수 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`74.98 ms`**(`Min: 74.08 ms`, `p50: 74.18 ms`, `p95/Max: 74.87 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`59.59 ms`**(`Min: 59.14 ms`, `p50: 59.24 ms`, `p95/Max: 59.49 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.12% 이내**에 교착 상태(Deadlock)나 메모리 누수 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되었다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자(`DB 조회 0건`)/`message` 누락/CORS `text/plain`/0바이트 Chunked `text/plain`·`octet-stream`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`8KB` 초과 쿼리스트링 URI 폭탄·`80단계` 중첩 JSON 스택 폭탄·`\u0041` 증폭(`widgetId`/`threadId`/`accessToken`/교차 필드/다중 보조 필드/중복 보조 필드 합산)·중복 루트/중첩 키 스머글링·`x-www-form-urlencoded` 미정의 필드·`>16KB text/plain` 플러딩·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **41개 핵심 실전 벡터 전량 통과(`41 / 41 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 SSE 데드라인 전파·분산 Upstash 상태/카운터 보존·중복 키 이스케이프 증폭 차단·DOM 오버레이 클래스/인라인 스타일/스레드 할당 방어 결함**을 즉시 전량 패치하고 영구 회귀 테스트로 고정했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **392 / 392 PASS** (`2,845` assertions) + 프런트엔드 `bun test` **57 / 57 PASS** (`502` assertions) = **총 449 / 449 테스트 100% 통과 (종료 코드 `0`)**.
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
| **총 동시 실행 Wall-Clock 시간** | **`74.98 ms`** | **`59.59 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `74.08 / 74.18 / 74.87 / 74.87 ms` | `59.14 / 59.24 / 59.49 / 59.49 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **`request.signal` 스트림 도중 중단 종료 지연** | **`0.03 ~ 0.17 ms`** (즉시 스트림 종료) | — | `ReadableStream` 영구 대기 교착 `0건` | **PASS** |
| **프리스트림 핸드셰이크 직후 중단 레이스 회수 지연** | **`0.10 ms`** (`ZCARD = 0` 즉시 반납) | — | 45초 ZSET 리스 누수 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 · 전 채널 `429`** | `200 OK` / 전 채널 `429 Retry-After: 5` | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **`RotatingLLMProvider` 미드스트림 데드라인·청크 스톨 분류** | `HTTP 504` (`code: "DEADLINE_TIMEOUT"`, `ZCARD = 0`) | — | 불완전 응답 무음 정상화 `0건` | **PASS** |
| **Upstash `reconcileL1StatesToRedis()` `DISABLED`/`401`/단조 카운터 보존** | `DISABLED`, `401`, 상위 카운터(`4`/`5`) 100% 보존 | — | 폐기 키 오복원·카운터 역행 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`) / 힙 메모리 편차** | **`0`** (`Heap +3.26 MB` 안정 수렴) | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 읽기 전용 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 웜 응답 `255.19 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `239.30 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","env":"production"}`, 웜 응답 `255.27 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-12-06) 적발 즉시 패치한 타임아웃·분산 정합성·페이로드·DOM 보안 취약점 (4건)

1. **[중대] `RotatingLLMProvider.streamFromHandshake()` 미드스트림 서버 데드라인 취소(`reader.cancel -> done:true`) 및 청크 스톨 시 `HTTP 504 DEADLINE_TIMEOUT` 전파 정합성 보강 (`my-server-test/lib/llm/rotating-provider.ts`, `lib/llm/openai-compatible.ts`)**
   - **원인**: `RotatingLLMProvider.streamFromHandshake()`가 `reader.read()` 대기 중 서버 데드라인 `TimeoutError` 시그널을 수신하면 `onAbort`가 `reader.cancel()`을 호출하는데, WHATWG Streams 명세상 `reader.cancel()`은 대기 중인 `reader.read()`를 에러로 거부하지 않고 `{ done: true, value: undefined }`로 이행(resolve)시킨다. 단일키 프로바이더(`OpenAICompatibleProvider`)와 달리 `RotatingLLMProvider`는 `if (done)` 분기에서 `clientSignal?.aborted && isDeadlineTimeout()`을 재확인하지 않아, 루프를 정상 종료(`break`)하면서 불완전하게 잘린 응답을 정상 완료(`200 OK`)로 오인 처리하고 있었다. 또한 `chunkTimeoutMs` 스톨 에러 객체에 `statusCode: 504` 및 `code: "DEADLINE_TIMEOUT"` 메타데이터가 누락되어 있었다.
   - **패치**: `if (done)` 진입 즉시 데드라인 타임아웃 여부를 검증해 `TimeoutError` (`statusCode: 504`, `code: "DEADLINE_TIMEOUT"`)를 던지도록 수정하고(`finally`에서 ZSET 리스는 `504`·`2000ms` 백오프로 즉시 회수), 양쪽 프로바이더의 청크 스톨 에러에도 동일한 `504 DEADLINE_TIMEOUT` 메타데이터를 부착했다.
2. **[중대] `UpstashRedisKeyStore.reconcileL1StatesToRedis()` 실행 시 운영자 `DISABLED`·피어 `401`/`403` 키 폐기 상태 및 상위 누적 실패 카운터 덮어쓰기 방지 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`)**
   - **원인**: 콜드스타트 지연 동기화 또는 `ERR_NO_KEYS_CONFIGURED` 복구 시 실행되는 `reconcileL1StatesToRedis()`에서 로컬 L1의 `EXHAUSTED`(`402`) 및 `ACTIVE` 실패 카운터(`consecutiveFailures`, `consecutive429s`)를 사전 조회 없이 원시 `HSET` 파이프라인으로 기록하고 있었다. 이로 인해 Redis에서 운영자가 `DISABLED`로 잠근 키가 `EXHAUSTED`로 덮어써지거나, 타 마이크로VM이 기록한 키 단위 영구 폐기(`last_error_code = 401`)가 `402`로 덮어써져 향후 크레딧 충전(`resetKeyToActive`) 시 폐기된 키까지 부활될 수 있었으며, 피어 인스턴스가 누적한 더 높은 실패 카운터(`4`, `5`)가 로컬의 낮은 값(`1`, `0`)으로 역행 초기화될 수 있었다.
   - **패치**: `reconcileL1StatesToRedis()`에서 대상 키들에 대해 단일 배치 `HMGET` 파이프라인 사전 점검을 수행하여 Redis의 `DISABLED` 상태와 `401`/`403` 폐기 코드를 철저히 보존하고, `ACTIVE` 카운터 동기화 시 `Math.max(local, remote)` 단조 증가(Monotonic Max) 병합을 적용했다.
3. **`POST /v2/ask` 등 위젯 공개 경로의 중복 키 `\uXXXX` 누적 이스케이프 증폭 우회 차단 (`my-server-test/src/app.ts`)**
   - **원인**: `inspectRootJsonObject()`가 `widgetIdRawChars`, `messageRawChars`, `accessTokenRawChars`, `threadIdRawChars`, `maxKnownAuxRawChars` 산출 시 단일 속성의 최댓값만 비교하고 중복 문자열 키의 누적 원시 길이를 `objectFieldSpans`에 기록하지 않았다. 그 결과 `{"browserInfo":"\u0041...(260회)","browserInfo":"\u0041...(260회)"}`처럼 개별 속성은 `1,560자`(`< 3,000자`), 전체 본문은 `< 4,000자`, 파싱 후 직렬화 길이는 `< 600자`이지만 실제 보조 필드 원시 페이로드 합계가 `3,120자`(`> 3,000자`)에 달하는 증폭 공격이 `413` 가드를 통과할 수 있었다.
   - **패치**: `perKeyRawChars` 누적 맵을 도입해 동일 루트 키가 중복 등장할 때 원시 바이트/문자 스팬을 합산하고 `objectFieldSpans`에도 반영함으로써 중복 키 `\uXXXX` 증폭 밀수를 `HTTP 413 Payload Too Large`로 즉시 차단했다.
4. **프런트엔드 `MarkdownPreview` 음수 프리픽스 Tailwind 오버레이 클래스(`cx--*`) 제거·단독 인라인 스타일 살균 및 `llmApi.createThread()` 응답 검증 강화 (`tokki-widget/lib/components/MarkdownPreview.tsx`, `lib/api/llm.ts`)**
   - **원인**: `tailwind.config.js`의 `prefix: "cx-"` 설정으로 인해 Tailwind v3 음수 유틸리티 클래스는 `cx--inset-0`, `cx--top-96`, `cx--z-50`, `cx--mt-96`처럼 `cx-` 뒤에 하이픈이 붙어 생성되나, `DANGEROUS_HAST_CLASS_RE`는 `cx-` 앞의 음수 부호만 검사하여 해당 오버레이/배치 이탈 클래스와 `cx-translate-*`/`cx-scale-*` 변형 클래스가 통과될 수 있었다. 또한 `MarkdownPreviewComponent` 단독 렌더링 시 `props.style`의 `backgroundImage: url(...)` 등이 살균 없이 전달되었고, `llmApi.createThread()`가 `200 OK` 비-JSON(캡티브 포털 등) 응답에서 `undefined`를 반환해 매 질문마다 고아 스레드가 생성될 수 있었다.
   - **패치**: `DANGEROUS_HAST_CLASS_RE`를 확장해 `cx--*` 음수 배치·음수 마진·`translate`·`scale` 클래스를 제거하되 정상 이미지 여백(`cx-mt-2`, `cx-mb-2`)은 보존하고, `sanitizeMarkdownContainerStyle()`로 허용된 색상·테두리·그림자 속성만 통과시켰으며, `llmApi.createThread()`가 유효한 스레드 식별자(`threadId` / `thread_id`) 부재 시 즉시 `status: 502` 예외를 발생시키도록 강화했다.

### 3.2 적대적 보안 경계 실측 검증 로그 (41개 핵심 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.19 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.42 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.26 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (`DB 조회 0건` 선차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.17 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.26 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.09 ms` | **PASS** |
| `V07` | `POST /v2/ask` — 0바이트 Chunked `text/plain` 스트림 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.09 ms` | **PASS** |
| `V08` | `POST /v2/widget/create-thread` — 0바이트 Chunked `octet-stream` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.79 ms` | **PASS** |
| `V09` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.29 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.28 ms` | **PASS** |
| `V11` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.09 ms` | **PASS** |
| `V12` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.09 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `0.76 ms` | **PASS** |
| `V14` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `0.08 ms` | **PASS** |
| `V15` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` 허용 | `200` | **`200`** | `data: 토키%20 data: 정상%20 data: 응답%20 data: 완료 data: [DONE]` | `61.08 ms` | **PASS** |
| `V16` | `POST /v2/ask` — 경계 초과 `message` `4,001자` 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `0.77 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `1.91 ms` | **PASS** |
| `V18` | `POST /v2/ask` — `9KB` 쿼리스트링 URI 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `0.21 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `80단계` 중첩 JSON 브래킷 스택 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `1.35 ms` | **PASS** |
| `V20` | `POST /v2/widget/create-thread` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.25 ms` | **PASS** |
| `V21` | `POST /v2/widget/view` — 교차 필드 `\u0041` 증폭 (`4.2KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.98 ms` | **PASS** |
| `V22` | `POST /v2/widget/create-thread` — 교차 필드 `\u0041` 증폭 `accessToken` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.18 ms` | **PASS** |
| `V23` | `POST /v2/ask` — `\u0041` 6배 증폭 `threadId` (`4.8KB wire -> 800자`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.40 ms` | **PASS** |
| `V24` | `POST /v2/ask` — 다중 보조 필드(`threadId+browserInfo+search`) `\u0041` 합산 증폭 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.34 ms` | **PASS** |
| `V25` | `POST /v2/ask` — 중복 보조 필드(`browserInfo` x2) `\u0041` 누적 증폭 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.22 ms` | **PASS** |
| `V26` | `POST /v2/ask` — `\u0041` 6배 증폭 `accessToken` (`9KB wire`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.34 ms` | **PASS** |
| `V27` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.23 ms` | **PASS** |
| `V28` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2417 > 2000 chars)"}` | `0.18 ms` | **PASS** |
| `V29` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `0.19 ms` | **PASS** |
| `V30` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.19 ms` | **PASS** |
| `V31` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB`) 헤더 선차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.11 ms` | **PASS** |
| `V32` | `POST /v2/ask` — Chunked `1.15MB` 스트림 절단 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `0.20 ms` | **PASS** |
| `V33` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `1.98 ms` | **PASS** |
| `V34` | `POST /v2/admin/widgets/upsert` — 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `2.52 ms` | **PASS** |
| `V35` | `POST /v2/admin/widgets/upsert` — ISATAP IPv6 `[2001:470::5efe:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `0.82 ms` | **PASS** |
| `V36` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `0.36 ms` | **PASS** |
| `V37` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `3.18 ms` | **PASS** |
| `V38` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`Access-Token` 마스킹 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], Access-Token: [REDACTED]..."}` | `1.17 ms` | **PASS** |
| `V39` | `POST /v2/ask` — 사전 중단된 `AbortSignal` 즉시 `499` 반환 및 `ZCARD=0` 보존 | `499` | **`499`** | `{"success":false,"error":"Client aborted request."}` | `0.10 ms` | **PASS** |
| `V40` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `0.94 ms` | **PASS** |
| `V41` | Serverless Node 어댑터 (`lambda-src/handler.ts`) — `>8KB` URI 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `6.76 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`392 PASS / 0 FAIL`** | `2,845`개 | `8.58s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`57 PASS / 0 FAIL`** | `502`개 | `0.28s` | `0` |
| **합계** | **16개 파일** | **`449 PASS / 0 FAIL` (100%)** | **`3,347`개** | **`8.86s`** | **`0`** |

### 4.2 로컬 프리플라이트 빌드 검증

- **백엔드 번들 동기화 (`my-server-test`)**:
  - `npx tsc --noEmit` → 타입 오류 `0건`.
  - `npm run bundle:api` → 7개 SQL 마이그레이션 인라인(`src/generated-migrations.ts`) 및 단일 서버리스 번들 `api/index.js` (`27.1MB`, Node 24 CJS) 빌드 및 바이트 동기화 검증 완료.
  - Node.js CJS 핸들러 스모크 검증 (`require("./api/index.js").default` → `GET /v1/healthz`) → `HTTP 200 OK` 정상 반환 확인.
- **프런트엔드 타입체크 및 프로덕션 번들 빌드 (`tokki-widget`)**:
  - `npm run type-check` (`tsc`) → 타입 오류 `0건`.
  - `npm run build` (라이브러리 빌드 + `.d.ts` 생성) → `dist/` 정상 생성.
  - `npm run build:embed` (임베드 단일 스크립트 빌드) → `dist-embed/tokki.js` (`2,161.58 kB`) 및 `public/embed/tokki.js` 동기화 완료.
  - `npm run export-playground` (플레이그라운드 번들 빌드) → `export-playground/main.js` (`2,209.99 kB`) 정상 생성.

---

## 5. 수락 기준(Acceptance Criteria) 최종 점검표

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`74.98 ms` / `59.59 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, 미드스트림 데드라인 취소 `504 DEADLINE_TIMEOUT` 전파 및 Upstash `reconcileL1StatesToRedis` `DISABLED`/`401`/단조 카운터 보존 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **41개 실전 보안 벡터 전량 통과(`41 / 41 PASS`) 및 중복 키 `\uXXXX` 증폭 차단·`MarkdownPreview` 음수 프리픽스(`cx--*`) 오버레이 클래스/인라인 스타일 살균·`llmApi.createThread()` 스레드 할당 검증 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`449 / 449 PASS` (`3,347` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
