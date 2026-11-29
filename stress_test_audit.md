# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261130`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v7.8.0-DAILY-KO`
- **점검 일시**: 2026년 11월 30일 03:30 KST (`2026-11-30T03:30:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 Upstash 인플라이트 페일오픈 카나리 리스(`failOpenLeaseTokens`) 동시 플래시 시 `ACTIVE` 졸업 누락 및 `RELEASE_KEY_LUA` 직접 반환 시 카나리 졸업 동기화 · `/v2/ask` `x-www-form-urlencoded` 미정의 추가 필드(`3KB < 16KB`) 및 `/v2/widget/view` `\uXXXX` 증폭 미정의 필드 `HTTP 413` 차단 · 프런트엔드 비표준 압축 IPv6(`0::1`, `0::ffff:127.0.0.1`) 정규화 및 `fc*`/`fd*` 정상 도메인(`fda.gov` 등) 오차단 해제 + RFC 7526 `192.88.99.0/24` SSRF 차단 · 사용자 버블 `[[FUNCTION-CALL]]` 스푸핑 차단 및 `fontFamily`·`userApi`/`workspaceApi`/`contact` BaseURL 보강 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 HTTP 서버(`Bun.serve` + `createApp(true)` 전 계층 실구동)와 실제 `/usr/bin/curl` 프로세스를 사용하여 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 2개 형제 키 [Mock `402`], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Mock `200` 멀티청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 강제 연결 종료 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·`Retry-After` 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`77.13 ms`**(`Min: 72.04 ms`, `p50: 73.89 ms`, `p95/Max: 76.39 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`75.10 ms`**(`Min: 72.46 ms`, `p50: 73.42 ms`, `p95/Max: 75.01 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.13% 이내**에 교착 상태(Deadlock) 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단(`499`) 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되어 세마포어·메모리 누수가 없음을 입증했다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자/`message` 누락/CORS `text/plain`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·`x-www-form-urlencoded` 미정의 폼 필드(`3KB < 16KB`)·`/v2/widget/view` `\u0041` 6배 이스케이프 증폭 미정의 필드·`/v2/ask` 중복 미정의 필드 덮어쓰기(`>4KB`)·중첩 객체 중복 키(`browserInfo`/`search`/`message`) 스머글링·`>16KB text/plain` 스트림 플러딩·깨진 절단 JSON 폭탄·`\uXXXX` 유니코드 이스케이프 증폭·`%XX` URL 인코딩 증폭·비업로드 멀티파트·JSON 배열·공백 패딩 비객체(`null`/`true`)·구조 공백(`Structural WS`)·`&` 구분자 플러딩·보조 필드·프로토타입 키 폭탄·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **60개 실전 `/usr/bin/curl` 벡터 전량 통과(`60/60 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 페일오버·페이로드·SSRF·프런트엔드 보안 결함**(① `UpstashRedisKeyStore`에서 페일오픈 카나리 요청이 인플라이트 상태일 때 동시 `reserveKey()`가 `pendingFailOpenLeaseKeys`를 먼저 비우더라도 리스 토큰 단위 추적(`failOpenLeaseTokens`) 및 `RELEASE_KEY_LUA` `allow_failopen_grad` 지원으로 Redis `ACTIVE` 졸업·`consecutive_429s = 0` 초기화를 보장하고 `getKeyMetrics()`/`getActiveLeaseCount()` 지연 `syncKeys` 플래시 및 핸드셰이크 직후 클라이언트 중단(`499`) 즉시 종료 보강, ② `src/app.ts` `inspectRootJsonObject()` `unknownRawChars` 추적 및 `IS_FORM_URLENCODED_BODY` 심볼 연동으로 M2/M3 `1MB` 미만 JSON 패딩 힙 즉시 제거 규격을 유지하면서 `/v2/ask` 폼 미정의 필드(`>2,000자`)와 `/v2/widget/view` `\uXXXX` 증폭 미정의 필드를 `HTTP 413`으로 원천 차단, ③ 프런트엔드 `isPrivateOrInternalHost()`에 WHATWG RFC 5952 IPv6 정규화(`new URL("http://[" + h + "]/")`) 및 빈 DNS 라벨(`..`)·RFC 7526 `192.88.99.0/24` 차단을 백엔드 `url-guard.ts`와 100% 동기화하고 `fc*`/`fd*` 시작 정상 도메인(`fda.gov`, `fcbarcelona.com` 등) 오차단 버그 수정, ④ 프런트엔드 `ChatMessage.tsx`에서 사용자 메시지(`isOwnMessage === true`)의 `[[FUNCTION-CALL]]` 스푸핑 차단, `ChatWidget`/`export.tsx` 인라인 `fontFamily` CSS 살균, `userApi`·`workspaceApi`·`createThreadContact` `sanitizeBaseUrl()` 및 UTF-16 서로게이트/비-JSON 에러 방어 적용)을 **즉시 전량 패치**했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **377 / 377 PASS** (`2,633` assertions) + 프런트엔드 `bun test` **51 / 51 PASS** (`402` assertions) = **총 428 / 428 테스트 100% 통과 (`3,035` expect 단언문, 종료 코드 `0`)**.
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
| **총 동시 실행 Wall-Clock 시간** | **`77.13 ms`** | **`75.10 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `72.04 / 73.89 / 76.39 / 76.39 ms` | `72.46 / 73.42 / 75.01 / 75.01 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 및 전 채널 `429`** | `200 OK` 정상 페일오버 / 전 채널 한도 시 `429 Retry-After: 5` 반환 | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 동시 페일오픈 카나리 졸업(`failOpenLeaseTokens`) & `ZCARD` 회수** | 동시 `reserveKey` 플래시 이후에도 `ACTIVE` 원자 전환(`consecutive_429s = 0`, `ZCARD = 0`) 확인 | — | 인플라이트 스플릿브레인 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`)** | **`0`** | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 응답 `277.82 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `302.63 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `252.56 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-11-30) 적발 즉시 패치한 페일오버·페이로드·SSRF·프런트엔드 보안 취약점 (4건)

1. **[중대] Upstash 인플라이트 페일오픈 카나리 리스(`failOpenLeaseTokens`) 동시 플래시 시 `ACTIVE` 졸업 유실 차단 및 `RELEASE_KEY_LUA` 직접 졸업 동기화 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`, `lib/llm/key-manager/lua/scripts.ts`, `lib/llm/openai-compatible.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: 쿨다운이 만료된 `RATE_LIMITED`/`TRANSIENT_BACKOFF` 키가 일시적 Upstash 장애 중 `memoryFallback.reserveKey()`로 할당된 뒤 업스트림 HTTP 핸드셰이크가 진행 중인 상태에서 Redis가 복구되어 다른 동시 요청이 `reserveKey()`를 호출하면, `flushPendingExhaustionsToRedis()`가 `pendingFailOpenLeaseKeys`에서 해당 키 ID를 즉시 삭제했다. 그 결과 직후 도착한 카나리 요청의 `acknowledgeHandshake()`(또는 직접 `releaseKey(..., 200)`)가 `wasFailOpenLease == false`로 판단해 Redis 상태를 `ACTIVE`로 졸업시키지 못하는 스플릿브레인 경합이 존재했다.
   - **패치**: 페일오픈으로 발급된 정확한 리스 토큰을 `failOpenLeaseTokens`에 `releaseKey()` 완료 시점까지 보존하고, `RELEASE_KEY_LUA`에도 `ARGV[5]`(`allow_failopen_grad`)를 추가하여 `acknowledgeHandshake()` 없이 `releaseKey(..., 200)`만 호출되는 경로와 서킷브레이커 오픈 중 직접 `200` 반환 경로 모두 Redis `ACTIVE` 졸업(`consecutive_429s = 0`)이 보장되도록 수정했다. 또한 `getKeyMetrics()`/`getActiveLeaseCount()`에서 보류 중인 `pendingSyncKeys`를 선행 플래시하고, 단일 키 핸드셰이크 및 데모 모드 진입 직전 `signal.aborted` 시 즉시 `499`로 단락시켰다.
2. **`/v2/ask` `x-www-form-urlencoded` 미정의 필드(`>2,000자`) 및 `/v2/widget/view` `\uXXXX` 증폭 미정의 필드 `HTTP 413` 차단 (`my-server-test/src/app.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: `/v2/ask`에 `application/x-www-form-urlencoded`로 `16KB` 미만의 미정의 추가 필드(`widgetId=...&message=hi&junk=X*3000`)를 전송할 경우 `maxRawFormChars`(`16,384`) 아래에서 `checkUnknownFieldsLimit()` 검증 없이 통과되었으며, `/v2/widget/view`에서 `\u0041` 6배 유니코드 이스케이프로 증폭된 미정의 필드가 `JSON.parse()` 이후 축소되어 원시 와이어 크기 한도를 우회할 수 있었다.
   - **패치**: `inspectRootJsonObject()`에 `unknownRawChars` 추적을 추가하여 비-`/v2/ask` 공개 위젯 경로의 이스케이프 증폭 미정의 필드를 파싱 단계에서 `HTTP 413`으로 차단하고(M2/M3 `1MB` 미만 `/v2/ask` JSON 미정의 필드 즉시 힙 제거 규격 100% 보존), `IS_FORM_URLENCODED_BODY` 심볼로 `/v2/ask` 폼 요청의 미정의 추가 필드(`>2,000자`)를 `HTTP 413`으로 정확히 차단했다.
3. **프런트엔드 WHATWG RFC 5952 IPv6 정규화(`0::1`, `0::ffff:127.0.0.1`) · `fc*`/`fd*` 공개 도메인 오차단 해제 · RFC 7526 `192.88.99.0/24` SSRF 동기화 (`my-server-test/lib/url-guard.ts`, `tokki-widget/lib/utils/sanitize-url.ts`)**
   - **원인**: 프런트엔드 `isPrivateOrInternalHost()`에서 `h.startsWith("fc") || h.startsWith("fd")` 조건이 IPv6 콜론(`:`) 분기 바깥에 위치해 `fda.gov`, `fcc.gov`, `fcbarcelona.com` 등 정상 공개 도메인이 사설 IPv6(`fc00::/7`)로 오판되어 이미지·파비콘·브라우저 컨텍스트에서 차단되었고, 반대로 비표준 압축 IPv6 문자열(`0::1`, `0100::1`, `0::ffff:127.0.0.1`, `0:0::ffff:169.254.169.254`) 및 빈 DNS 라벨(`evil..com`) 직접 호출 시 차단을 우회할 수 있었다.
   - **패치**: 프런트엔드 IPv6 판별 전체를 `if (h.includes(":"))` 내부로 격리하고 `new URL("http://[" + h + "]/")` RFC 5952 정규화 및 `h.includes("..")` 차단을 적용해 정상 `fc*`/`fd*` 도메인 오차단을 해소함과 동시에 모든 압축 IPv6 우회를 봉쇄했으며, 백엔드·프런트엔드 양쪽에 RFC 7526 폐기 6to4 릴레이 애니캐스트 대역(`192.88.99.0/24`) 차단을 동기화했다.
4. **프런트엔드 사용자 버블 `[[FUNCTION-CALL]]` 스푸핑 차단 · 인라인 `fontFamily` 살균 · 레거시 API BaseURL 및 연락처 입력 무결성 보강 (`tokki-widget/lib/components/ChatMessage.tsx`, `lib/components/ChatWidget.tsx`, `lib/export.tsx`, `lib/api/{user,workspace}.ts`, `lib/utils/contact.ts`)**
   - **원인**: `ChatMessage.tsx`가 사용자 메시지(`isOwnMessage === true`)에도 `[[FUNCTION-CALL]]` 정규식을 실행하여 사용자가 입력한 문구로 AI 도구 실행 카드 및 외부 파비콘 요청을 위조할 수 있었고, `export.tsx` `flattenForWidget()`와 `ChatWidget.tsx`의 인라인 `style.fontFamily`에 `sanitizeCssFontName()`이 누락되어 있었으며, `userApi`·`workspaceApi`·`createThreadContact`의 `baseUrl` 검증 및 디버그 `console.log` 제거가 필요했다.
   - **패치**: `ChatMessage.tsx`에서 `isOwnMessage`일 때 `[[FUNCTION-CALL]]` 파싱을 원천 비활성화하고, `export.tsx`·`ChatWidget.tsx` 인라인 `fontFamily`에 `sanitizeCssFontName()`을 일괄 적용했으며, `userApi`·`workspaceApi`·`createThreadContact` 전 구간에 `sanitizeBaseUrl()`, `sliceWellFormedUtf16()`, 비-JSON 에러 응답 안전 처리를 적용하고 디버그 응답 로그 출력을 제거했다.

### 3.2 실시간 `/usr/bin/curl` 적대적 보안 경계 검증 로그 (60개 공격·경계 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 (`/usr/bin/curl`) | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `15.08 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `8.86 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.15 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (DB 무조회 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.70 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.54 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.34 ms` | **PASS** |
| `V07` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `5.18 ms` | **PASS** |
| `V08` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.61 ms` | **PASS** |
| `V09` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.41 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.20 ms` | **PASS** |
| `V11` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.37 ms` | **PASS** |
| `V12` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `4.68 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` | `200` | **`200`** | `data: 토키%20정상%20경계%20응답 data: [DONE]` | `7.40 ms` | **PASS** |
| `V14` | `POST /v2/ask` — 경계 초과 `message` `4,001자` | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `4.65 ms` | **PASS** |
| `V15` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `4.68 ms` | **PASS** |
| `V16` | `POST /v2/ask` — JSON 중복 미정의 필드(`>4KB`) 덮어쓰기 스머글링 차단 (신규 검증) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.30 ms` | **PASS** |
| `V17` | `POST /v2/ask` — 중첩 중복 키 `search` 객체 스머글링 (`2,500자 -> 9자` 우회 차단) | `413` | **`413`** | `{"success":false,"error":"search options too large (2516 > 2000 chars)"}` | `4.66 ms` | **PASS** |
| `V18` | `POST /v2/widget/view` — JSON `\u0041` 6배 증폭 미정의 필드(`3.6KB wire -> 600자`) 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.59 ms` | **PASS** |
| `V19` | `POST /v2/ask` — `x-www-form-urlencoded` 미정의 필드(`3KB < 16KB`) 밀수 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (3004 > 2000 chars)"}` | `4.54 ms` | **PASS** |
| `V20` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.61 ms` | **PASS** |
| `V21` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `message` HPP 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4509 > 4000 chars)"}` | `4.44 ms` | **PASS** |
| `V22` | `POST /v2/ask` — 비업로드 `multipart/form-data` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4781 > 4000 chars)"}` | `4.16 ms` | **PASS** |
| `V23` | `POST /v2/widget/view` — 공백 패딩 JSON `null` (`2,504자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.67 ms` | **PASS** |
| `V24` | `POST /v2/ask` — CORS `text/plain` `4,500자` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `4.33 ms` | **PASS** |
| `V25` | `POST /v2/ask` — CORS `text/plain` `25KB` 스트림 조기 절단(`16KB` 상한) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.32 ms` | **PASS** |
| `V26` | `POST /v2/ask` — JSON Array 루트 `["A"*4500]` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.27 ms` | **PASS** |
| `V27` | `POST /v2/ask` — 초장문 `widgetId` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"widgetId too large (4500 > 4000 chars)"}` | `4.28 ms` | **PASS** |
| `V28` | `POST /v2/ask` — 초장문 `accessToken` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"accessToken too large (4500 > 4000 chars)"}` | `4.23 ms` | **PASS** |
| `V29` | `POST /v2/widget/create-thread` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (5005 > 2000 chars)"}` | `4.44 ms` | **PASS** |
| `V30` | `POST /v2/widget/view` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.28 ms` | **PASS** |
| `V31` | `POST /v2/ask` — 비문자열 `message` 중첩 객체 밀수 (`4,500자`) | `413` | **`413`** | `{"success":false,"error":"message too long (4513 > 4000 chars)"}` | `4.25 ms` | **PASS** |
| `V32` | `POST /v2/ask` — 중첩 중복 키 `message` 객체 스머글링 (`4,200자 -> 9자` 우회 차단) | `413` | **`413`** | `{"success":false,"error":"message too long (4216 > 4000 chars)"}` | `4.23 ms` | **PASS** |
| `V33` | `POST /v2/ask` — `browserInfo` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `4.22 ms` | **PASS** |
| `V34` | `POST /v2/ask` — 중첩 중복 키 `browserInfo` 스머글링 (`2,500자 -> 9자` 우회 차단) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2516 > 2000 chars)"}` | `4.94 ms` | **PASS** |
| `V35` | `POST /v2/ask` — `threadId` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"threadId too large (2500 > 2000 chars)"}` | `5.55 ms` | **PASS** |
| `V36` | `POST /v2/ask` — `search` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"search options too large (2500 > 2000 chars)"}` | `5.13 ms` | **PASS** |
| `V37` | `POST /v2/ask` — 루트 중복 `browserInfo` (`<4,000자`) 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `5.44 ms` | **PASS** |
| `V38` | `POST /v2/ask` — 유니코드 이스케이프 중복 `\u0073earch` 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2509 > 2000 chars)"}` | `4.54 ms` | **PASS** |
| `V39` | `POST /v2/ask` — JSON `\u005f\u005fproto__` + `constructor` 복합 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.40 ms` | **PASS** |
| `V40` | `POST /v2/ask` — 공백 패딩 JSON 비객체 루트 (`4,504자` `true`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.40 ms` | **PASS** |
| `V41` | `POST /v2/widget/view` — JSON 구조 공백(`Structural WS` `2,500자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.52 ms` | **PASS** |
| `V42` | `POST /v2/ask` — `x-www-form-urlencoded` `&` 구분자 플러딩(`5,000개`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.32 ms` | **PASS** |
| `V43` | `POST /v2/ask` — 깨진 절단 JSON `5,000자` 토큰 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.23 ms` | **PASS** |
| `V44` | `POST /v2/ask` — `\u0041` 6배 증폭 유니코드 이스케이프 `message` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.61 ms` | **PASS** |
| `V45` | `POST /v2/widget/view` — `\u0041` 6배 증폭 유니코드 이스케이프 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.25 ms` | **PASS** |
| `V46` | `POST /v2/widget/view` — `%E2%82%AC` URL 인코딩 증폭 폼 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.63 ms` | **PASS** |
| `V47` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB` 바디 선차단) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.82 ms` | **PASS** |
| `V48` | `POST /v2/ask` — Chunked + `APPLICATION/JSON ; charset=utf-8` `1.15MB` 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.85 ms` | **PASS** |
| `V49` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `8.12 ms` | **PASS** |
| `V50` | `POST /v2/admin/widgets/upsert` — 전체화면 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `6.58 ms` | **PASS** |
| `V51` | `POST /v2/admin/widgets/upsert` — 비표준 압축 IPv6 `[0::ffff:127.0.0.1]` & RFC 7526 `192.88.99.1` SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.98 ms` | **PASS** |
| `V52` | `POST /v2/admin/widgets/upsert` — IPv6 링크-로컬 `[fe90::1]` & 멀티캐스트 `[ff02::1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `5.00 ms` | **PASS** |
| `V53` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` & `nip.io` DNS 리바인딩 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `6.02 ms` | **PASS** |
| `V54` | `POST /v2/admin/widgets/upsert` — RFC 2765 SIIT `[::ffff:0:127.0.0.1]` & `[::0.0.0.2]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.80 ms` | **PASS** |
| `V55` | `POST /v2/admin/widgets/upsert` — RFC 9637 `[3fff::1]`, NAT64 `[64:ff9b:1::1]`, SRv6 `[5f00::1]`, ORCHID `[2001:10::1]` SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.63 ms` | **PASS** |
| `V56` | `POST /v2/admin/llm/generate` — 특수 목적 도메인 `.onion` / `.in-addr.arpa` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.67 ms` | **PASS** |
| `V57` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 무할당 드레인 및 즉시 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `5.86 ms` | **PASS** |
| `V58` | `POST /v2/admin/widgets/upsert` — 미인증 `900KB text/plain` 무할당 드레인 및 즉시 `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `5.00 ms` | **PASS** |
| `V59` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-*`/`gsk_*`/`Access-Token`/`o.*`/URL 자격증명 마스킹 검증 | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): Bad Request from Bearer [REDACTED], groq [REDACTED], Access-Token: [REDACTED]..."}` | `5.53 ms` | **PASS** |
| `V60` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청 `429` 차단) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `5.11 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`377 PASS / 0 FAIL`** | `2,633`개 | `6.99s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`51 PASS / 0 FAIL`** | `402`개 | `0.28s` | `0` |
| **합계** | **16개 파일** | **`428 PASS / 0 FAIL` (100%)** | **`3,035`개** | **`7.27s`** | **`0`** |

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

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`77.13 ms` / `75.10 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, Upstash 인플라이트 동시 페일오픈 카나리 졸업(`failOpenLeaseTokens`)·`RELEASE_KEY_LUA` 동기화 및 `/v2/admin/llm/generate` 페일오버·`Retry-After` 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **60개 실전 `curl` 벡터 전량 통과(`60/60 PASS`) 및 4건의 신규 페일오버·폼/이스케이프 미정의 필드 `413` 스머글링·압축 IPv6/`fc*`/`fd*` 도메인/RFC 7526 SSRF·사용자 버블 `[[FUNCTION-CALL]]` 스푸핑 및 인라인 `fontFamily` 살균 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`428 / 428 PASS` (`3,035` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
