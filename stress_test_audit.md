# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261201`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v7.9.0-DAILY-KO`
- **점검 일시**: 2026년 12월 1일 03:20 KST (`2026-12-01T03:20:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 `/v2/ask` SSE `ReadableStream` `request.signal` 중단 시 스트림 미종료 교착(Deadlock) 결함 · `UpstashRedisKeyStore` 페일오픈 핸드셰이크 졸업 후 Redis 복구 `releaseKey(200)` 시 `ACTIVE` 승격 유실 결함 · `8KB` 초과 URI 쿼리 폭탄 및 `64단계` 초과 중첩 JSON 스택 폭탄 + `/v2/widget/create-thread`·`/v2/ask` `\uXXXX` 이스케이프 증폭 `widgetId`/`accessToken` `HTTP 413` 차단 · 프런트엔드 데스크톱 `ChatWidget` 인라인 `fontFamily`/`backdropFilter`/`boxShadow` 및 `FunctionCall` `backgroundImage` CSS `url()` SSRF 방어 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 HTTP 서버(`Bun.serve` + `createApp(true)` 전 계층 실구동 + PostgREST/OpenRouter 인메모리 시뮬레이터)와 실제 `/usr/bin/curl` 프로세스를 사용하여 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 읽기 전용 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 2개 형제 키 [Mock `402`], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Mock `200` 멀티청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 `SIGKILL` 강제 연결 종료 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·`Retry-After` 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`94.47 ms`**(`Min: 88.65 ms`, `p50: 91.67 ms`, `p95/Max: 93.88 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`84.05 ms`**(`Min: 81.11 ms`, `p50: 81.99 ms`, `p95/Max: 83.69 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.16% 이내**에 교착 상태(Deadlock) 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단(`499`) 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되어 세마포어·메모리 누수가 없음을 입증했다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자/`message` 누락/CORS `text/plain`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`8KB` 초과 쿼리스트링 URI 폭탄·`64단계` 초과 중첩 JSON 브래킷 스택 폭탄·`/v2/widget/create-thread` 및 `/v2/ask` `\u0041` 6배 이스케이프 증폭 `widgetId`/`accessToken`·`x-www-form-urlencoded` 미정의 폼 필드(`3KB < 16KB`)·`/v2/widget/view` `\u0041` 증폭 미정의 필드·중복 루트/중첩 객체 키 스머글링·`>16KB text/plain` 스트림 플러딩·`%XX` URL 인코딩 증폭·비업로드 멀티파트·구조 공백·`&` 구분자 플러딩·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **65개 실전 `/usr/bin/curl` 벡터 전량 통과(`65/65 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 스트림 교착·페일오버·페이로드·프런트엔드 CSS SSRF 보안 결함**(① `/v2/ask` SSE `ReadableStream`에서 `request.signal`이 스트리밍 도중 중단될 때 `controller.close()`가 생략되어 소비자의 `reader.read()`가 영구 대기하던 스트림 교착 결함 및 `enqueue` 경합 예외 방어 패치, ② `UpstashRedisKeyStore`에서 스토리지 서킷 오픈 중 `acknowledgeHandshake()`로 L1 카나리가 선행 졸업한 뒤 스트림 종료 시점에 Redis가 복구되어 `releaseKey(..., 200)`가 직행할 때 `hadPendingCanaryGrad` 연동을 통해 Redis 상태를 즉시 `ACTIVE`(`consecutive_429s = 0`)로 동기화하도록 패치, ③ `src/app.ts` 및 `lambda-src/handler.ts`에 `8KB` 초과 요청 URI 차단(`HTTP 413`), 문자열 인식 O(N) JSON 중첩 깊이 스캐너(`>64단계` `HTTP 413` 선차단), `widgetIdRawChars`/`accessTokenRawChars` 분리 추적을 추가해 `/v2/widget/create-thread`·`/v2/ask` 이스케이프 증폭 폭탄을 `403`이 아닌 정확한 `HTTP 413`으로 차단, ④ 프런트엔드 데스크톱 `ChatWidget.tsx` 인라인 `fontFamily` 살균 누락 수정 및 `backdropFilter`/`boxShadow`/`borderRadius` `sanitizeCssDeclarationValue()` 적용 + `FunctionCall.tsx` `style.backgroundImage`에 `sanitizeCssBackgroundImage()`를 도입해 `url(http://169.254.169.254/...)` 등 CSS `url()` 기반 사설망 SSRF·데이터 유출 원천 차단)을 **즉시 전량 패치**했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **379 / 379 PASS** + 프런트엔드 `bun test` **52 / 52 PASS** = **총 431 / 431 테스트 100% 통과 (종료 코드 `0`)**.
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
| **총 동시 실행 Wall-Clock 시간** | **`94.47 ms`** | **`84.05 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `88.65 / 91.67 / 93.88 / 93.88 ms` | `81.11 / 81.99 / 83.69 / 83.69 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **`request.signal` 스트림 도중 중단 종료 지연 (신규 패치)** | **`0.35 ms`** (`CLOSED_CLEANLY`) | — | `ReadableStream` 영구 대기 교착 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 및 전 채널 `429`** | `200 OK` 정상 페일오버 / 전 채널 한도 시 `429 Retry-After: 5` 반환 | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 페일오픈 핸드셰이크 후 `releaseKey(200)` 복구 졸업** | `redisStateAfterRelease = ACTIVE` (`consecutive_429s = 0`, `ZCARD = 0`) | — | L1-L2 카나리 스플릿브레인 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`)** | **`0`** | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 응답 `299.85 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `314.64 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `317.29 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-12-01) 적발 즉시 패치한 스트림 무교착·페일오버·페이로드·프런트엔드 보안 취약점 (4건)

1. **[중대] `/v2/ask` SSE `ReadableStream` `request.signal` 중단 시 스트림 미종료 교착(Deadlock) 및 경합 `enqueue` 예외 방어 (`my-server-test/src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: `POST /v2/ask`가 `HTTP 200` SSE 헤더를 반환한 이후 소비자의 `stream.cancel()` 호출 없이 `request.signal`이 먼저 `abort`되면(예: 소켓 조기 종료 또는 상위 어댑터 abort), `start(controller)`의 `finally` 블록이 `if (!abortController.signal.aborted)` 내부에서만 `controller.close()`를 호출하여 WHATWG `ReadableStream`이 닫히지 않고 `reader.read()`가 영구 블로킹되는 스트림 교착 가능성이 존재했다.
   - **패치**: 데모 스트림과 실전 LLM 스트림 양쪽 `finally` 블록에서 `data: [DONE]` 전송만 `!abortController.signal.aborted`로 제한하고 `controller.close()`는 항상 안전하게(`try/catch`) 호출하도록 수정했으며(`0.35 ms` 내 즉시 종료 확인), `controller.enqueue()` 도중 스트림이 닫힌 경우 예외를 삼키고 즉시 `abortController.abort()`로 전환하도록 보강했다.
2. **[중대] `UpstashRedisKeyStore` 페일오픈 핸드셰이크 졸업 후 Redis 복구 `releaseKey(200)` 시 `ACTIVE` 승격 유실 차단 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`)**
   - **원인**: Upstash 서킷브레이커가 열린 상태에서 페일오픈 카나리 리스가 발급되고 `acknowledgeHandshake()`까지 L1에서 선행 실행되면 L1 키 상태가 이미 `WARMUP -> ACTIVE`로 전환(`pendingCanaryGraduations` 등록)된다. 이후 SSE 스트림 완료 시점에 서킷이 닫혀 `releaseKey(keyId, leaseToken, 200)`가 새 `reserveKey()`보다 먼저 실행될 경우, `memoryFallback.acknowledgeHandshake()`가 `false`를 반환해 `RELEASE_KEY_LUA`에 `allow_failopen_grad = '0'`이 전달되어 Redis 상태가 `RATE_LIMITED`에 머무르는 경합이 존재했다.
   - **패치**: `releaseKey()`에서 `this.pendingCanaryGraduations.get(keyId) === leaseToken`(`hadPendingCanaryGrad`)을 함께 확인하여 `RELEASE_KEY_LUA`에 `allow_failopen_grad = '1'`을 전달하고 성공 시 `pendingCanaryGraduations` 정리 및 에러 종료 시 `clearPendingGraduationOnError()`가 즉시 수행되도록 수정했다.
3. **`8KB` 초과 URI 쿼리스트링 폭탄 · `64단계` 초과 중첩 JSON 브래킷 스택 폭탄 · `\uXXXX` 증폭 `widgetId`/`accessToken` `HTTP 413` 원천 차단 (`my-server-test/src/app.ts`, `lambda-src/handler.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: 바디 크기는 작게 유지한 채 URL 쿼리스트링에 수십 KB의 토큰 폭탄(`POST /v2/ask?bomb=...`)을 실어 보내거나 `80단계` 이상의 중첩 JSON 브래킷(`[[[[...]]]]`)을 전송할 경우 `Content-Length` 가드를 우회할 수 있었고, `/v2/widget/create-thread` 및 `/v2/ask`에서 `\u0041` 6배 유니코드 이스케이프로 증폭된 `widgetId`(`4.8KB` 와이어 -> `800자` 디코딩)가 `HTTP 413` 대신 `403`으로 분류되는 경계 불일치가 있었다.
   - **패치**: `src/app.ts` `onRequest` 및 `lambda-src/handler.ts` `toWebRequest`에서 `8,192자` 초과 URI를 즉시 `HTTP 413`으로 차단하고, `JSON.parse()` 이전에 문자열 인식 O(N) 중첩 깊이 검사(`exceedsMaxJsonDepth(text, 64)`)를 수행해 깊은 중첩 폭탄을 `HTTP 413`으로 선차단했으며, `inspectRootJsonObject()`에서 `widgetIdRawChars`(`4,200`)·`accessTokenRawChars`(`8,000`)·`messageRawChars`(`16,000`)를 개별 분리하여 이스케이프 증폭 공격을 100% `HTTP 413`으로 차단했다.
4. **프런트엔드 데스크톱 `ChatWidget` 인라인 `fontFamily`·`backdropFilter`·`boxShadow` 살균 및 `FunctionCall` `backgroundImage` CSS `url()` SSRF 방어 (`tokki-widget/lib/utils/sanitize-css.ts`, `lib/components/ChatWidget.tsx`, `lib/components/FunctionCall.tsx`)**
   - **원인**: `ChatWidget.tsx` 모바일 컨테이너와 달리 데스크톱 컨테이너(`line 329`)의 `style.fontFamily`에는 `sanitizeCssFontName()`이 누락되어 있었고, `FunctionCall.tsx`의 `style.backgroundImage` 및 `ChatWidget.tsx`의 `backdropFilter`/`boxShadow`에 `url(http://169.254.169.254/...)` 또는 `url(http://127.0.0.1:8080/...)`가 주입될 경우 브라우저가 내부망/메타데이터 엔드포인트로 즉시 요청을 발송할 수 있었다.
   - **패치**: `sanitizeCssBackgroundImage()`(안전한 그라디언트 및 `sanitizeImageUrl()` 통과 이미지 URL만 허용, 사설 IP·메타데이터·SVG data URI·`javascript:` 차단)와 `sanitizeCssDeclarationValue()`(`url(...)`, `expression(...)`, `@import`, 구분자 차단)를 구현하여 `ChatWidget.tsx` 데스크톱/모바일 양쪽과 `FunctionCall.tsx` 전 구간에 일괄 적용했다.

### 3.2 실시간 `/usr/bin/curl` 적대적 보안 경계 검증 로그 (65개 공격·경계 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 (`/usr/bin/curl`) | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `13.91 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `9.32 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.59 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (DB 무조회 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.61 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.84 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.86 ms` | **PASS** |
| `V07` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `5.73 ms` | **PASS** |
| `V08` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.95 ms` | **PASS** |
| `V09` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.03 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.66 ms` | **PASS** |
| `V11` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.83 ms` | **PASS** |
| `V12` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `4.74 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` | `200` | **`200`** | `data: 토키%20정상%20경계%20응답 data: [DONE]` | `7.82 ms` | **PASS** |
| `V14` | `POST /v2/ask` — 경계 초과 `message` `4,001자` | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `4.83 ms` | **PASS** |
| `V15` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `4.85 ms` | **PASS** |
| `V16` | `POST /v2/ask` — `9KB` 쿼리스트링 URI 토큰 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request URI exceeds 8KB limit"}` | `5.16 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `80단계` 중첩 JSON 브래킷 스택 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.91 ms` | **PASS** |
| `V18` | `POST /v2/widget/create-thread` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire -> 800자`) 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.55 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `\u0041` 6배 증폭 `widgetId` (`4.8KB wire -> 800자`) 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.44 ms` | **PASS** |
| `V20` | `POST /v2/ask` — `\u0041` 6배 증폭 `accessToken` (`9KB wire -> 1,500자`) 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.81 ms` | **PASS** |
| `V21` | `POST /v2/ask` — JSON 중복 미정의 필드(`>4KB`) 덮어쓰기 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.59 ms` | **PASS** |
| `V22` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2516 > 2000 chars)"}` | `4.41 ms` | **PASS** |
| `V23` | `POST /v2/widget/view` — JSON `\u0041` 6배 증폭 미정의 필드 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.66 ms` | **PASS** |
| `V24` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB < 16KB`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `4.52 ms` | **PASS** |
| `V25` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.55 ms` | **PASS** |
| `V26` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `message` HPP 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4509 > 4000 chars)"}` | `4.76 ms` | **PASS** |
| `V27` | `POST /v2/ask` — 비업로드 `multipart/form-data` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4778 > 4000 chars)"}` | `4.71 ms` | **PASS** |
| `V28` | `POST /v2/widget/view` — 공백 패딩 JSON `null` (`2,504자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.65 ms` | **PASS** |
| `V29` | `POST /v2/ask` — CORS `text/plain` `4,500자` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `4.45 ms` | **PASS** |
| `V30` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.86 ms` | **PASS** |
| `V31` | `POST /v2/ask` — JSON Array 루트 `["A"*4500]` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.56 ms` | **PASS** |
| `V32` | `POST /v2/ask` — 초장문 `widgetId` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.48 ms` | **PASS** |
| `V33` | `POST /v2/ask` — 초장문 `accessToken` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"accessToken too large (4500 > 4000 chars)"}` | `4.42 ms` | **PASS** |
| `V34` | `POST /v2/widget/create-thread` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.02 ms` | **PASS** |
| `V35` | `POST /v2/widget/view` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.58 ms` | **PASS** |
| `V36` | `POST /v2/ask` — 비문자열 `message` 중첩 객체 밀수 (`4,500자`) | `413` | **`413`** | `{"success":false,"error":"message too long (4513 > 4000 chars)"}` | `4.52 ms` | **PASS** |
| `V37` | `POST /v2/ask` — 중첩 중복 키 `message` 객체 스머글링 (`4,200자 -> 9자` 우회 차단) | `413` | **`413`** | `{"success":false,"error":"message too long (4216 > 4000 chars)"}` | `5.06 ms` | **PASS** |
| `V38` | `POST /v2/ask` — `browserInfo` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `4.61 ms` | **PASS** |
| `V39` | `POST /v2/ask` — 중첩 중복 키 `browserInfo` 스머글링 (`2,500자 -> 9자` 우회 차단) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2516 > 2000 chars)"}` | `4.42 ms` | **PASS** |
| `V40` | `POST /v2/ask` — `threadId` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"threadId too large (2500 > 2000 chars)"}` | `4.37 ms` | **PASS** |
| `V41` | `POST /v2/ask` — `search` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"search options too large (2500 > 2000 chars)"}` | `4.57 ms` | **PASS** |
| `V42` | `POST /v2/ask` — 루트 중복 `browserInfo` (`<4,000자`) 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `4.43 ms` | **PASS** |
| `V43` | `POST /v2/ask` — 유니코드 이스케이프 중복 `\u0073earch` 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2509 > 2000 chars)"}` | `4.33 ms` | **PASS** |
| `V44` | `POST /v2/ask` — JSON `\u005f\u005fproto__` + `constructor` 복합 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.57 ms` | **PASS** |
| `V45` | `POST /v2/ask` — 공백 패딩 JSON 비객체 루트 (`4,504자` `true`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.59 ms` | **PASS** |
| `V46` | `POST /v2/widget/view` — JSON 구조 공백(`Structural WS` `2,500자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.56 ms` | **PASS** |
| `V47` | `POST /v2/ask` — `x-www-form-urlencoded` `&` 구분자 플러딩(`5,000개`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.32 ms` | **PASS** |
| `V48` | `POST /v2/ask` — 깨진 절단 JSON `5,000자` 토큰 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.05 ms` | **PASS** |
| `V49` | `POST /v2/ask` — `\u0041` 6배 증폭 유니코드 이스케이프 `message` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.63 ms` | **PASS** |
| `V50` | `POST /v2/widget/view` — `\u0041` 6배 증폭 유니코드 이스케이프 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.83 ms` | **PASS** |
| `V51` | `POST /v2/widget/view` — `%E2%82%AC` URL 인코딩 증폭 폼 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.47 ms` | **PASS** |
| `V52` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB` 바디 선차단) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.94 ms` | **PASS** |
| `V53` | `POST /v2/ask` — Chunked + `APPLICATION/JSON ; charset=utf-8` `1.15MB` 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.60 ms` | **PASS** |
| `V54` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `7.96 ms` | **PASS** |
| `V55` | `POST /v2/admin/widgets/upsert` — 전체화면 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `6.61 ms` | **PASS** |
| `V56` | `POST /v2/admin/widgets/upsert` — 비표준 압축 IPv6 `[0::ffff:127.0.0.1]` & RFC 7526 `192.88.99.1` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `5.29 ms` | **PASS** |
| `V57` | `POST /v2/admin/widgets/upsert` — IPv6 링크-로컬 `[fe90::1]` & 멀티캐스트 `[ff02::1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.58 ms` | **PASS** |
| `V58` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` & `nip.io` DNS 리바인딩 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `5.84 ms` | **PASS** |
| `V59` | `POST /v2/admin/widgets/upsert` — RFC 2765 SIIT `[::ffff:0:127.0.0.1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `5.14 ms` | **PASS** |
| `V60` | `POST /v2/admin/widgets/upsert` — RFC 9637 `[3fff::1]` & SRv6 `[5f00::1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `7.19 ms` | **PASS** |
| `V61` | `POST /v2/admin/llm/generate` — 특수 목적 도메인 `.onion` / `.in-addr.arpa` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.74 ms` | **PASS** |
| `V62` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 즉시 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `6.15 ms` | **PASS** |
| `V63` | `POST /v2/admin/widgets/upsert` — 미인증 `900KB text/plain` 무할당 드레인 및 즉시 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `5.49 ms` | **PASS** |
| `V64` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`Access-Token`/`o.*` 자격증명 마스킹 검증 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED], groq [REDACTED], Access-Token: [REDACTED]..."}` | `6.36 ms` | **PASS** |
| `V65` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `51.30 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`379 PASS / 0 FAIL`** | `2,675`개 | `7.83s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`52 PASS / 0 FAIL`** | `418`개 | `0.27s` | `0` |
| **합계** | **16개 파일** | **`431 PASS / 0 FAIL` (100%)** | **`3,093`개** | **`8.10s`** | **`0`** |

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

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`94.47 ms` / `84.05 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, `/v2/ask` `request.signal` 스트림 중단 `0.35 ms` 무교착 종료 및 Upstash 페일오픈 핸드셰이크 후 `releaseKey(200)` `ACTIVE` 졸업 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **65개 실전 `curl` 벡터 전량 통과(`65/65 PASS`) 및 `8KB` 초과 URI·`64단계` 중첩 JSON·`\uXXXX` 증폭 `widgetId`/`accessToken` `413` 차단 + 데스크톱 `ChatWidget` `fontFamily`/`backdropFilter` 및 `FunctionCall` `backgroundImage` CSS `url()` SSRF 방어 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`431 / 431 PASS` (`3,093` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
