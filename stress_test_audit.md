# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261126`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v7.4.0-DAILY-KO`
- **점검 일시**: 2026년 11월 26일 03:17 KST (`2026-11-26T03:17:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` / `commitSha: bb65823` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 Upstash `syncKeys` 유실·키 퇴출(`ERR_NO_KEYS_CONFIGURED`) 시 `EXHAUSTED` 상태 보존 자가 치유 누락·비정상 절단 JSON 및 `\uXXXX`/`%XX` 증폭 폭탄 `413`/`403` 우회·IPv6 링크-로컬(`fe80::/10`)/멀티캐스트(`ff00::/8`)/Teredo/클라우드 내부 도메인 SSRF·프런트엔드 `llmApi.widgetId`/`baseUrl` 런타임 변조 Self-DoS 및 직접 마운트/클립보드 방어 누락 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 HTTP 서버(`Bun.serve` + `createApp(true)` 전 계층 실구동)와 실제 `/usr/bin/curl` 프로세스를 사용하여 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 2개 형제 키 [Mock `402`], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Mock `200` 멀티청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 강제 연결 종료 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·`Retry-After` 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`81.35 ms`**(`Min: 80.95 ms`, `p50: 80.97 ms`, `p95/Max: 81.09 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`64.75 ms`**(`Min: 64.59 ms`, `p50: 64.60 ms`, `p95/Max: 64.69 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.14% 이내**에 교착 상태(Deadlock) 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단(`499`) 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되어 세마포어·메모리 누수가 없음을 입증했다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자/`message` 누락/CORS `text/plain`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·깨진 절단 JSON 폭탄·`\uXXXX` 6배 유니코드 이스케이프 증폭·`%XX` URL 인코딩 증폭·20KB 미정의 폼 패딩·중복 JSON/폼/멀티파트/`text/plain`/JSON 배열/공백 패딩 비객체(`null`/`true`)/구조 공백(`Structural WS`)/`&` 구분자 플러딩/보조 필드/프로토타입 키 폭탄·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **50개 실전 `/usr/bin/curl` 벡터 전량 통과(`50/50 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 페일오버·방어선·프런트엔드 보안 결함**(① `UpstashRedisKeyStore` 초기 `syncKeys` 실패·브레이커 오픈 또는 운영 중 Redis 키 목록 퇴출(`ERR_NO_KEYS_CONFIGURED`) 발생 시 `pendingSyncKeys` 재시도 및 `reconcileL1StatesToRedis()` 동기화를 통해 L1 `EXHAUSTED` 파산 상태를 부활시키지 않고 `429` 영구 교착을 자가 치유, ② 깨진 절단 JSON 대용량 폭탄의 `HTTP 400` 우회를 `HTTP 413`으로 원천 차단하고 단문 깨진 JSON 프로브를 `HTTP 403` 화이트리스트 가드로 수렴 + `\uXXXX` 6배 유니코드 이스케이프 및 `%XX` 폼 인코딩 증폭 폭탄 `HTTP 413` 차단 + 외톨이 UTF-16 서로게이트 `toWellFormed()` 정화, ③ 백엔드·프런트엔드 공통 IPv6 링크-로컬 전체 대역(`fe80::/10`)·멀티캐스트(`ff00::/8`)·사이트-로컬(`fec0::/10`)·Teredo(`2001::/32`)·클라우드 내부 도메인(`.ec2.internal`, `.compute.internal`, `.internal.cloudapp.net`, 루트 `nip.io`) 및 사설 `blob:` URL SSRF 차단, ④ 프런트엔드 `llmApi` 호출 시점 `widgetId`/`baseUrl` 재정화로 상태 변조 `413` Self-DoS 및 위험 스킴 차단 + 직접 `mount()`/`data-suggested-questions` 속성 정화 + 비보안 컨텍스트 클립보드 예외 격리)을 **즉시 전량 패치**했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **362 / 362 PASS** (`2,432` assertions) + 프런트엔드 `bun test` **47 / 47 PASS** (`337` assertions) = **총 409 / 409 테스트 100% 통과 (`2,769` expect 단언문, 종료 코드 `0`)**.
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
| `k5-healthy` | `acc-healthy` | Tier 1 / `60` | 정상 `HTTP 200` 4청크 SSE 스트리밍 | `18회` (완주 16 + 중단 2) | **`12회`** | `ACTIVE` / `CLOSED` | **`0`** |

### 2.2 동시 요청 지연시간(Latency) · 페일오버 · 리소스 회수 지표

| 측정 항목 | 1차 콜드 페일오버 버스트 (동시 18건: 완주 16 + 중단 2) | 2차 웜 스테디스테이트 (동시 12건) | 허용 기준 (SLA) | 판정 |
| :--- | :---: | :---: | :---: | :---: |
| **총 동시 실행 Wall-Clock 시간** | **`81.35 ms`** | **`64.75 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `80.95 / 80.97 / 81.09 / 81.09 ms` | `64.59 / 64.60 / 64.69 / 64.69 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 및 전 채널 `429`** | `200 OK` 정상 페일오버 / 전 채널 한도 시 `429 Retry-After: 5` 반환 | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash `syncKeys` 유실 및 `ERR_NO_KEYS_CONFIGURED` 자가 치유** | 재시드 + L1 `EXHAUSTED` 보존(`reconcileL1StatesToRedis`) 후 즉시 정상 리스 발급 | — | 미시드 Redis `429` 영구 교착 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`)** | **`0`** | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 콜드 응답 `1,468.11 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","commitSha":"bb65823"}`, 웜 응답 `322.73 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","commitSha":"bb65823"}`, 웜 응답 `356.43 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-11-26) 적발 즉시 패치한 페일오버·방어선·프런트엔드 보안 취약점 (4건)

1. **[중대] Upstash 초기 `syncKeys` 장애·키 퇴출(`ERR_NO_KEYS_CONFIGURED`) 복구 시 `EXHAUSTED` 상태 부활 방지 및 자가 치유 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`)**
   - **원인**: 콜드 스타트 시점에 Upstash 일시 타임아웃이 발생하면 `RotatingLLMProvider.syncPromise`가 인메모리 폴백 상태로 캐시된 채 영구 고정되고, 이후 Redis 복구 또는 운영 중 키 퇴출(`ERR_NO_KEYS_CONFIGURED`) 발생 시 `openrouter:keys:list`가 비어 모든 요청이 `HTTP 429`로 교착되거나, 재시드 시 `HSETNX state ACTIVE`만 실행되어 기존 L1에 격리되어 있던 `EXHAUSTED`(`402`/`401`/`403`) 파산·폐기 키가 Redis에서 `ACTIVE`로 되살아날 위험이 있었다.
   - **패치**: `pendingSyncKeys` 지연 동기화와 함께 `ERR_NO_KEYS_CONFIGURED` 감지 시 `flushPendingSyncToRedis()` 직후 `reconcileL1StatesToRedis()`를 실행하여 L1 메모리의 `EXHAUSTED`(`broken` 계정 플래그 포함) 및 활성 쿨다운 상태를 Redis에 먼저 복원한 뒤 리스를 재시도하도록 보강했다.
2. **백엔드 절단/비정상 JSON 폭탄(`413`) · 단문 비정상 JSON 프로브(`403`) · `\uXXXX` / `%XX` 인코딩 증폭 폭탄 차단 (`my-server-test/src/app.ts`, `src/endpoints/v2/widget-endpoints.ts`)**
   - **원인**: `onParse`의 `application/json` 경로에서 `JSON.parse(text)`가 길이 검사보다 먼저 실행되어, 닫는 따옴표가 없는 `5,000~900,000자` 절단 JSON 폭탄이 `HTTP 413` 대신 `400` 파서 오류로 빠졌고, 단문 깨진 JSON(`{broken`) 프로브가 `/v2/ask`·`/v2/widget/create-thread`의 `HTTP 403` 화이트리스트 가드 전에 파서 에러를 노출했다. 또한 `\u0041` 6배 유니코드 이스케이프(`3,800자` 디코딩 = `22,800B` 원문)나 `%E2%82%AC` 9배 URL 인코딩 폼 본문이 디코딩 후 글자 수만 검사하는 가드를 우회할 수 있었다.
   - **패치**: 위젯 공개 경로에서 `JSON.parse` 예외 발생 시 크기 한도 초과 본문은 즉시 `PAYLOAD_TOO_LARGE`(`HTTP 413`)를 던지고 단문 본문은 핸들러로 전달해 `/v2/ask`·`/v2/widget/create-thread`에서 일관되게 `HTTP 403`을 반환하도록 통일했다. 아울러 필수·보조 필드의 원시 JSON 슬라이스 상한(`16,000B` / `6,000B`)과 `x-www-form-urlencoded` 원시 본문 상한(`2,500B` / `4,500B` / `16,384B`)을 적용하고, `/v2/ask`의 `userMessage`에 `.toWellFormed()`를 적용해 깨진 UTF-16 서로게이트로 인한 업스트림 JSON 오류를 차단했다.
3. **백엔드·프런트엔드 IPv6 링크-로컬(`fe80::/10`) · 멀티캐스트(`ff00::/8`) · 사이트-로컬 · Teredo · 클라우드 내부 호스트 및 `blob:` SSRF 차단 (`my-server-test/lib/url-guard.ts`, `src/endpoints/v2/llm-endpoints.ts`, `tokki-widget/lib/utils/sanitize-url.ts`)**
   - **원인**: 기존 IPv6 필터가 `fe80:` 접두어만 검사하여 `fe81::`~`febf::`(`fe80::/10` 링크-로컬), `ff02::1`(`ff00::/8` LAN 멀티캐스트), `fec0::/10`(사이트-로컬), `2001::/32`(RFC 4380 Teredo 터널링), `2001:0db8::` 비정규 표기, 클라우드 내부 접미사(`.ec2.internal`, `.compute.internal`, `.internal.cloudapp.net`), 루트 도메인(`nip.io`, `sslip.io`, `xip.io`, `traefik.me`) 및 사설 오리진 `blob:http://127.0.0.1/...` 이미지 URL이 허용될 수 있었다.
   - **패치**: 백엔드(`url-guard.ts`, `llm-endpoints.ts`)와 프런트엔드(`sanitize-url.ts`) 전반에서 해당 IPv6 예약·터널링·멀티캐스트 대역과 클라우드 내부 호스트, 루트 리바인딩 도메인, 사설/자격증명 포함 `blob:` 이미지 URL을 전면 차단했다.
4. **프런트엔드 `llmApi` 호출 시점 `widgetId`/`baseUrl` 재정화, 직접 `mount()` 입력 상한, 비보안 컨텍스트 클립보드 예외 격리 (`tokki-widget/lib/api/llm.ts`, `lib/export.tsx`, `lib/components/ChatWindow.tsx`, `lib/components/ChatMessage.tsx`)**
   - **원인**: 호스트 스크립트나 외부 코드가 `llmApi.widgetId` 또는 `llmApi.baseUrl` 프로퍼티를 직접 변경할 경우 `createThread`/`ask`/`botstoreAsk`가 `>100자` 식별자나 `javascript:`/후행 슬래시 URL을 그대로 전송해 `HTTP 413` Self-DoS 또는 비정상 요청을 유발할 수 있었고, `mount({ assistant })` 직접 호출 및 `data-suggested-questions` 경로에서 질문 개수·길이·아바타 URL 정화가 일관되지 않았으며, HTTP/샌드박스 WebView에서 복사 버튼 클릭 시 `navigator.clipboard` 미정의 `TypeError`가 발생할 수 있었다.
   - **패치**: `llmApi` 전 메서드 호출 시점에 `sanitizeWireIdentifier(llmApi.widgetId)` 및 `resolveSafeBaseUrl(llmApi.baseUrl)`을 강제하고, `flattenForWidget`/`configFromDataset`에 `sanitizeSuggestedQuestions`(`<=20개`, `<=4,000자`)·`sanitizeImageUrl`·`sanitizeCssBubbleSize`를 일괄 적용했으며, `ChatWindow`/`ChatMessage` 클립보드 복사에 안전한 옵셔널 가드 및 Promise `.catch()` 격리를 추가했다.

### 3.2 실시간 `/usr/bin/curl` 적대적 보안 경계 검증 로그 (50개 공격·경계 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 (`/usr/bin/curl`) | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `12.78 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `7.68 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.74 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (DB 무조회 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.36 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.46 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.69 ms` | **PASS** |
| `V07` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `6.35 ms` | **PASS** |
| `V08` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.53 ms` | **PASS** |
| `V09` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.15 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.54 ms` | **PASS** |
| `V11` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 (신규 패치) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.36 ms` | **PASS** |
| `V12` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 (신규 패치) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `4.95 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` | `200` | **`200`** | `data: 토키%20 data: ZSET%20 data: 페일오버%20 data: 응답%20완료 data: [DONE]` | `69.45 ms` | **PASS** |
| `V14` | `POST /v2/ask` — 경계 초과 `message` `4,001자` | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `8.06 ms` | **PASS** |
| `V15` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `6.42 ms` | **PASS** |
| `V16` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `6.38 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `message` HPP 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4509 > 4000 chars)"}` | `5.87 ms` | **PASS** |
| `V18` | `POST /v2/ask` — 비업로드 `multipart/form-data` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `5.37 ms` | **PASS** |
| `V19` | `POST /v2/widget/view` — 공백 패딩 JSON `null` (`2,504자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.65 ms` | **PASS** |
| `V20` | `POST /v2/ask` — CORS `text/plain` `4,500자` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `5.19 ms` | **PASS** |
| `V21` | `POST /v2/ask` — JSON Array 루트 `["A"*4500]` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.32 ms` | **PASS** |
| `V22` | `POST /v2/ask` — 초장문 `widgetId` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"widgetId too large (4500 > 4000 chars)"}` | `5.28 ms` | **PASS** |
| `V23` | `POST /v2/ask` — 초장문 `accessToken` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"accessToken too large (4500 > 4000 chars)"}` | `4.70 ms` | **PASS** |
| `V24` | `POST /v2/widget/create-thread` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (5004 > 2000 chars)"}` | `4.76 ms` | **PASS** |
| `V25` | `POST /v2/widget/view` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.89 ms` | **PASS** |
| `V26` | `POST /v2/ask` — 비문자열 `message` 중첩 객체 밀수 (`4,500자`) | `413` | **`413`** | `{"success":false,"error":"message too long (4513 > 4000 chars)"}` | `4.66 ms` | **PASS** |
| `V27` | `POST /v2/ask` — `browserInfo` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2508 > 2000 chars)"}` | `4.59 ms` | **PASS** |
| `V28` | `POST /v2/ask` — `threadId` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"threadId too large (2500 > 2000 chars)"}` | `4.44 ms` | **PASS** |
| `V29` | `POST /v2/ask` — `search` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"search options too large (2500 > 2000 chars)"}` | `4.87 ms` | **PASS** |
| `V30` | `POST /v2/ask` — JSON 중복 `browserInfo` (`<4,000자`) 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `4.46 ms` | **PASS** |
| `V31` | `POST /v2/ask` — 유니코드 이스케이프 중복 `\u0073earch` 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2509 > 2000 chars)"}` | `4.45 ms` | **PASS** |
| `V32` | `POST /v2/ask` — JSON `\u005f\u005fproto` + `constructor` 복합 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.51 ms` | **PASS** |
| `V33` | `POST /v2/ask` — 공백 패딩 JSON 비객체 루트 (`4,504자` `true`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.57 ms` | **PASS** |
| `V34` | `POST /v2/widget/view` — JSON 구조 공백(`Structural WS` `2,500자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.25 ms` | **PASS** |
| `V35` | `POST /v2/ask` — `x-www-form-urlencoded` `&` 구분자 플러딩(`5,000개`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.94 ms` | **PASS** |
| `V36` | `POST /v2/ask` — 깨진 절단 JSON `5,000자` 토큰 폭탄 `413` 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.15 ms` | **PASS** |
| `V37` | `POST /v2/ask` — `\u0041` 6배 증폭 유니코드 이스케이프 `message` 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.84 ms` | **PASS** |
| `V38` | `POST /v2/widget/view` — `\u0041` 6배 증폭 유니코드 이스케이프 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.07 ms` | **PASS** |
| `V39` | `POST /v2/widget/view` — `%E2%82%AC` URL 인코딩 증폭 폼 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.04 ms` | **PASS** |
| `V40` | `POST /v2/ask` — `x-www-form-urlencoded` 20KB 미정의 폼 패딩 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.74 ms` | **PASS** |
| `V41` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB` 바디 선차단) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.87 ms` | **PASS** |
| `V42` | `POST /v2/ask` — Chunked + `APPLICATION/JSON ; charset=utf-8` `1.15MB` 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.70 ms` | **PASS** |
| `V43` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `7.03 ms` | **PASS** |
| `V44` | `POST /v2/admin/widgets/upsert` — 전체화면 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `5.95 ms` | **PASS** |
| `V45` | `POST /v2/admin/widgets/upsert` — IPv6 링크-로컬 `[fe90::1]` SSRF `icon_url` 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `5.79 ms` | **PASS** |
| `V46` | `POST /v2/admin/widgets/upsert` — IPv6 멀티캐스트 `[ff02::1]` SSRF `icon_url` 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.91 ms` | **PASS** |
| `V47` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.87 ms` | **PASS** |
| `V48` | `POST /v2/admin/llm/generate` — 루트 리바인딩 도메인 `nip.io` 이미지 SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.91 ms` | **PASS** |
| `V49` | `POST /v2/admin/llm/generate` — 인증 토큰 누락 시 Fail-Closed `401` 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `7.70 ms` | **PASS** |
| `V50` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `4.50 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`362 PASS / 0 FAIL`** | `2,432`개 | `7.53s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`47 PASS / 0 FAIL`** | `337`개 | `0.24s` | `0` |
| **합계** | **16개 파일** | **`409 PASS / 0 FAIL` (100%)** | **`2,769`개** | **`7.77s`** | **`0`** |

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

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`81.35 ms` / `64.75 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, Upstash `syncKeys` 유실·키 퇴출 자가 치유 및 `/v2/admin/llm/generate` 페일오버·`Retry-After` 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **50개 실전 `curl` 벡터 전량 통과(`50/50 PASS`) 및 4건의 신규 페일오버·인코딩 증폭·SSRF·식별자/마운트 보안 취약점 즉시 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`409 / 409 PASS` (`2,769` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
