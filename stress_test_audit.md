# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261127`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v7.5.0-DAILY-KO`
- **점검 일시**: 2026년 11월 27일 03:22 KST (`2026-11-27T03:22:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 Upstash 페일오픈 복구 시 활성 ZSET 리스(`ZADD`) 및 `429` 쿨다운 단일 파이프라인 동기화 누락·미인증 `/v2/admin/*` 프리파싱 CPU/힙 DoS 및 업스트림 LLM 에러 시크릿 노출·RFC 2765 SIIT IPv6(`[::ffff:0:127.0.0.1]`)/IPv4-호환 `[::0.0.0.2]`/`localho.st`/`lacolhost.com` SSRF·프런트엔드 `llmApi` 외톨이 UTF-16 서로게이트/컨테이너 ID/WebView `navigator` 방어 누락 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 HTTP 서버(`Bun.serve` + `createApp(true)` 전 계층 실구동)와 실제 `/usr/bin/curl` 프로세스를 사용하여 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 헬스체크 GET 3회만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 2개 형제 키 [Mock `402`], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Mock `200` 멀티청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 강제 연결 종료 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·`Retry-After` 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`72.09 ms`**(`Min: 71.79 ms`, `p50: 71.80 ms`, `p95/Max: 71.93 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`58.93 ms`**(`Min: 58.73 ms`, `p50: 58.74 ms`, `p95/Max: 58.80 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.12% 이내**에 교착 상태(Deadlock) 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단(`499`) 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되어 세마포어·메모리 누수가 없음을 입증했다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자/`message` 누락/CORS `text/plain`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP/깨진 단문 JSON 프로브 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·깨진 절단 JSON 폭탄·`\uXXXX` 6배 유니코드 이스케이프 증폭·`%XX` URL 인코딩 증폭·20KB 미정의 폼 패딩·중복 JSON/폼/멀티파트/`text/plain`/JSON 배열/공백 패딩 비객체(`null`/`true`)/구조 공백(`Structural WS`)/`&` 구분자 플러딩/보조 필드/프로토타입 키 폭탄·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **54개 실전 `/usr/bin/curl` 벡터 전량 통과(`54/54 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 페일오버·방어선·SSRF·프런트엔드 보안 결함**(① `UpstashRedisKeyStore`가 Redis 장애/서킷브레이커 오픈 구간에 `MemoryKeyStore`에서 발급된 활성 스트리밍 리스(`pendingFailOpenLeaseKeys`)와 `429`/`5xx` 쿨다운(`pendingCooldownReconciliations`) 및 `WARMUP` 카나리 상태를 복구 시 단일 파이프라인(`ZADD`) 및 `RELEASE_KEY_LUA`로 원자 동기화하여 `maxConcurrency` 초과 이중 할당 방지, ② 미인증 `/v2/admin/*` 요청에 대해 `1MB` 바디 한도(`413`) 확인 직후 `JSON.parse()`·`URLSearchParams` 파싱을 생략하고 즉시 `401`로 단락시켜 프리파싱 CPU/힙 DoS 차단 + `/v2/ask`·`/v2/admin/llm/generate` 업스트림 에러 메시지 및 서버 경고 로그 내 `Bearer`/`sk-*`/`AIza*`/쿼리 시크릿 자동 마스킹(`redactUpstreamLlmError`) + `/v2/admin/llm/generate` 외톨이 UTF-16 서로게이트 `.toWellFormed()` 정화, ③ 백엔드·프런트엔드 공통 RFC 2765 SIIT IPv4-변환 IPv6(`[::ffff:0:127.0.0.1]`, `[::ffff:0:169.254.169.254]`), IPv4-호환 `0.0.0.0/8`(`[::0.0.0.2]`), ORCHIDv2(`2001:20::/28`), 와일드카드 루프백 DNS(`localho.st`, `lacolhost.com`, `rbndr.us`, `1u.ms`) SSRF 원천 차단, ④ 프런트엔드 `llmApi.ask`/`botstoreAsk`/`reply` 외톨이 UTF-16 서로게이트 `.toWellFormed()` 정화, `export.tsx` `sanitizeContainerId()` 빈 공백/비정상 DOM ID 방어, `ChatWindow`/`ContactModal` 최소 WebView `navigator` 옵셔널 가드)을 **즉시 전량 패치**했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **368 / 368 PASS** (`2,478` assertions) + 프런트엔드 `bun test` **48 / 48 PASS** (`351` assertions) = **총 416 / 416 테스트 100% 통과 (`2,829` expect 단언문, 종료 코드 `0`)**.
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
| **총 동시 실행 Wall-Clock 시간** | **`72.09 ms`** | **`58.93 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `71.79 / 71.80 / 71.93 / 71.93 ms` | `58.73 / 58.74 / 58.80 / 58.80 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 및 전 채널 `429`** | `200 OK` 정상 페일오버 / 전 채널 한도 시 `429 Retry-After: 5` 반환 | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 페일오픈 중 활성 ZSET 리스(`ZADD`) 및 `429` 쿨다운 복구 동기화** | 단일 파이프라인 `ZADD` + `RELEASE_KEY_LUA` 복원 후 `maxConcurrency` 정합성 유지 | — | 동시성 상한 초과·쿨다운 유실 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`)** | **`0`** | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 응답 `263.56 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `212.46 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1"}`, 응답 `367.75 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-11-27) 적발 즉시 패치한 페일오버·방어선·SSRF·프런트엔드 보안 취약점 (4건)

1. **[중대] Upstash 페일오픈 복구 시 활성 스트리밍 ZSET 리스(`ZADD`) · `WARMUP` 카나리 · `429` 쿨다운 원자 동기화 (`my-server-test/lib/llm/key-manager/stores/{memory,upstash-redis}.ts`)**
   - **원인**: Redis 장애(서킷브레이커 오픈 또는 일시 타임아웃) 동안 `MemoryKeyStore`에서 발급되어 아직 스트리밍 중인 활성 리스(`inFlightRequests > 0`)가 Redis 복구 시 `openrouter:key:<id>:leases` ZSET에 반영되지 않아, Redis가 `ZCARD = 0`으로 오인하고 `maxConcurrency` 한도를 초과하여 동일 키에 추가 스트림을 이중 할당할 수 있었으며, 지연 `syncKeys` 직후 `reconcileL1StatesToRedis()`가 누락되어 L1의 `WARMUP`/`RATE_LIMITED` 상태가 유실될 수 있었다.
   - **패치**: `MemoryKeyStore.getActiveLeasesSnapshot()`을 추가하고, 페일오픈 중 발급된 리스 키(`pendingFailOpenLeaseKeys`)를 `flushPendingExhaustionsToRedis()`의 **단일 원자 파이프라인(`ZADD`)**에 병합하여 추가 네트워크 왕복 없이 복구 시 즉시 동기화했으며(정상 Redis 발급 리스의 미러링은 중복 전송 제외), 지연 `syncKeys` 직후 `reconcileL1StatesToRedis()`를 호출해 `EXHAUSTED`·`RATE_LIMITED`·`WARMUP`·활성 리스를 일괄 복원하도록 보강했다.
2. **미인증 `/v2/admin/*` 프리파싱 CPU/힙 DoS 차단 · 업스트림 LLM 에러 시크릿 마스킹 · 외톨이 UTF-16 서로게이트 정화 (`my-server-test/src/app.ts`, `src/endpoints/v2/{widget,llm}-endpoints.ts`)**
   - **원인**: `/v2/admin/widgets/upload-icon`과 달리 나머지 `/v2/admin/*` 엔드포인트는 `X-Admin-Token` 미인증 요청에도 최대 `1MB`의 JSON/폼 본문을 먼저 `JSON.parse()`·`URLSearchParams`로 파싱한 뒤 `401`을 반환해 불필요한 서버리스 CPU·힙 소모를 유발할 수 있었다. 또한 업스트림 게이트웨이/프록시 에러 문자열에 `Bearer sk-or-v1-...`·`AIza...`·`?api_key=...` 등이 포함될 경우 `/v2/ask`·`/v2/admin/llm/generate` 응답이나 서버 로그에 그대로 노출될 위험이 있었고, `/v2/admin/llm/generate`의 `prompt`/`system`에 외톨이 UTF-16 서로게이트 정화가 없었다.
   - **패치**: `src/app.ts`의 `onParse`에서 `1MB` 상한(`413`) 검증 직후 미인증 `/v2/admin/*` 요청은 파싱을 생략하고 즉시 `{}`를 반환하여 `0ms`에 `401`/`500`으로 단락시켰으며, `redactUpstreamLlmError()`를 도입해 응답 본문·SSE 에러 청크·서버 경고 로그 전반에서 API 키와 토큰을 `[REDACTED]`로 자동 마스킹하고 `/v2/admin/llm/generate` 입력에 `.toWellFormed()`를 적용했다.
3. **RFC 2765 SIIT IPv4-변환 IPv6(`[::ffff:0:127.0.0.1]`) · IPv4-호환 `0.0.0.0/8`(`[::0.0.0.2]`) · ORCHIDv2 · `localho.st`/`lacolhost.com` 와일드카드 루프백 DNS SSRF 차단 (`my-server-test/lib/url-guard.ts`, `src/endpoints/v2/llm-endpoints.ts`, `tokki-widget/lib/utils/sanitize-url.ts`)**
   - **원인**: 실증 프로브 결과 `https://[::ffff:0:127.0.0.1]/icon.png`(WHATWG 정규화 호스트 `[::ffff:0:7f00:1]`), `https://[::ffff:0:169.254.169.254]/icon.png`(`[::ffff:0:a9fe:a9fe]`), `https://[::0.0.0.2]/icon.png`(`[::2]`), 그리고 공인 DNS에서 `127.0.0.1`로 해석되는 와일드카드 루프백 도메인 `localho.st` / `*.localho.st` / `lacolhost.com` / `*.lacolhost.com`이 기존 호스트 필터를 우회할 수 있었다.
   - **패치**: 백엔드(`lib/url-guard.ts`, `llm-endpoints.ts`)와 프런트엔드(`sanitize-url.ts`) 양쪽 호스트 검증기 모두에서 SIIT IPv4-변환 프리픽스(`::ffff:0:`), 단일 헥스 그룹 IPv4-호환 `0.0.0.0/8`(`/^\:\:0*[0-9a-f]{1,4}$/`), ORCHIDv2(`2001:20::/28`), `localho.st`·`lacolhost.com` 루트 및 서브도메인을 전면 차단했다.
4. **프런트엔드 `llmApi` 와이어 UTF-16 정화, 안전한 컨테이너 ID 검증, 최소 WebView `navigator` 방어 (`tokki-widget/lib/api/llm.ts`, `lib/export.tsx`, `lib/components/{ChatWindow,ContactModal}.tsx`)**
   - **원인**: 이모지 슬라이싱·클립보드 붙여넣기 등으로 외톨이 UTF-16 서로게이트가 유입될 때 `llmApi.ask`/`botstoreAsk`/`reply`가 정화 없이 전송할 수 있었고, `mount({ container: "   " })`처럼 공백/특수문자 컨테이너 ID가 전달되면 `?? "cx-shell"` 폴백을 우회해 비정상 DOM ID를 생성할 수 있었으며, 제한된 WebView/헤드리스 환경에서 `navigator.userAgent` 또는 `navigator.languages` 미정의 시 `TypeError`가 발생할 수 있었다.
   - **패치**: `llmApi` 전송 직전 `toWellFormedWireText()`(길이 불변)를 적용하고, `export.tsx`에 `sanitizeContainerId()`(`^[A-Za-z0-9_:-]{1,100}$`, 위반 시 `"cx-shell"` 폴백)를 도입했으며, `ChatWindow.tsx`와 `ContactModal.tsx`에 안전한 `navigator` 옵셔널 가드를 추가했다.

### 3.2 실시간 `/usr/bin/curl` 적대적 보안 경계 검증 로그 (54개 공격·경계 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 (`/usr/bin/curl`) | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `12.52 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `10.33 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `8.56 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (DB 무조회 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `7.40 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.45 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.18 ms` | **PASS** |
| `V07` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `7.79 ms` | **PASS** |
| `V08` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.79 ms` | **PASS** |
| `V09` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.98 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.56 ms` | **PASS** |
| `V11` | `POST /v2/ask` — 깨진 단문 JSON 프로브 파서 노출 없이 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.08 ms` | **PASS** |
| `V12` | `POST /v2/widget/create-thread` — 깨진 단문 JSON 프로브 `403` 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `5.03 ms` | **PASS** |
| `V13` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` | `200` | **`200`** | `data: 토키%20 data: ZSET%20 data: 페일오버%20 data: 응답%20완료 data: [DONE]` | `63.28 ms` | **PASS** |
| `V14` | `POST /v2/ask` — 경계 초과 `message` `4,001자` | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `7.49 ms` | **PASS** |
| `V15` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `6.32 ms` | **PASS** |
| `V16` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `6.59 ms` | **PASS** |
| `V17` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `message` HPP 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4509 > 4000 chars)"}` | `5.59 ms` | **PASS** |
| `V18` | `POST /v2/ask` — 비업로드 `multipart/form-data` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `5.28 ms` | **PASS** |
| `V19` | `POST /v2/widget/view` — 공백 패딩 JSON `null` (`2,504자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.66 ms` | **PASS** |
| `V20` | `POST /v2/ask` — CORS `text/plain` `4,500자` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `5.02 ms` | **PASS** |
| `V21` | `POST /v2/ask` — JSON Array 루트 `["A"*4500]` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.07 ms` | **PASS** |
| `V22` | `POST /v2/ask` — 초장문 `widgetId` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"widgetId too large (4500 > 4000 chars)"}` | `5.03 ms` | **PASS** |
| `V23` | `POST /v2/ask` — 초장문 `accessToken` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"accessToken too large (4500 > 4000 chars)"}` | `4.79 ms` | **PASS** |
| `V24` | `POST /v2/widget/create-thread` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (5003 > 2000 chars)"}` | `4.71 ms` | **PASS** |
| `V25` | `POST /v2/widget/view` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.68 ms` | **PASS** |
| `V26` | `POST /v2/ask` — 비문자열 `message` 중첩 객체 밀수 (`4,500자`) | `413` | **`413`** | `{"success":false,"error":"message too long (4513 > 4000 chars)"}` | `4.71 ms` | **PASS** |
| `V27` | `POST /v2/ask` — `browserInfo` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2508 > 2000 chars)"}` | `4.64 ms` | **PASS** |
| `V28` | `POST /v2/ask` — `threadId` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"threadId too large (2500 > 2000 chars)"}` | `4.75 ms` | **PASS** |
| `V29` | `POST /v2/ask` — `search` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"search options too large (2500 > 2000 chars)"}` | `4.50 ms` | **PASS** |
| `V30` | `POST /v2/ask` — JSON 중복 `browserInfo` (`<4,000자`) 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `5.21 ms` | **PASS** |
| `V31` | `POST /v2/ask` — 유니코드 이스케이프 중복 `\u0073earch` 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2509 > 2000 chars)"}` | `5.58 ms` | **PASS** |
| `V32` | `POST /v2/ask` — JSON `\u005f\u005fproto__` + `constructor` 복합 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.29 ms` | **PASS** |
| `V33` | `POST /v2/ask` — 공백 패딩 JSON 비객체 루트 (`4,504자` `true`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.73 ms` | **PASS** |
| `V34` | `POST /v2/widget/view` — JSON 구조 공백(`Structural WS` `2,500자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.68 ms` | **PASS** |
| `V35` | `POST /v2/ask` — `x-www-form-urlencoded` `&` 구분자 플러딩(`5,000개`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.49 ms` | **PASS** |
| `V36` | `POST /v2/ask` — 깨진 절단 JSON `5,000자` 토큰 폭탄 `413` 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.15 ms` | **PASS** |
| `V37` | `POST /v2/ask` — `\u0041` 6배 증폭 유니코드 이스케이프 `message` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.73 ms` | **PASS** |
| `V38` | `POST /v2/widget/view` — `\u0041` 6배 증폭 유니코드 이스케이프 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.90 ms` | **PASS** |
| `V39` | `POST /v2/widget/view` — `%E2%82%AC` URL 인코딩 증폭 폼 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.96 ms` | **PASS** |
| `V40` | `POST /v2/ask` — `x-www-form-urlencoded` 20KB 미정의 폼 패딩 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.07 ms` | **PASS** |
| `V41` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB` 바디 선차단) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.05 ms` | **PASS** |
| `V42` | `POST /v2/ask` — Chunked + `APPLICATION/JSON ; charset=utf-8` `1.15MB` 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.75 ms` | **PASS** |
| `V43` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `8.36 ms` | **PASS** |
| `V44` | `POST /v2/admin/widgets/upsert` — 전체화면 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `6.94 ms` | **PASS** |
| `V45` | `POST /v2/admin/widgets/upsert` — IPv6 링크-로컬 `[fe90::1]` SSRF `icon_url` 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `5.36 ms` | **PASS** |
| `V46` | `POST /v2/admin/widgets/upsert` — IPv6 멀티캐스트 `[ff02::1]` SSRF `icon_url` 차단 | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.71 ms` | **PASS** |
| `V47` | `POST /v2/admin/llm/generate` — AWS 내부 도메인 `.ec2.internal` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.70 ms` | **PASS** |
| `V48` | `POST /v2/admin/llm/generate` — 루트 리바인딩 도메인 `nip.io` 이미지 SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `5.40 ms` | **PASS** |
| `V49` | `POST /v2/admin/widgets/upsert` — RFC 2765 SIIT IPv4-변환 `[::ffff:0:127.0.0.1]` SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.75 ms` | **PASS** |
| `V50` | `POST /v2/admin/widgets/upsert` — IPv4-호환 `0.0.0.0/8` `[::0.0.0.2]` 로컬망 SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.92 ms` | **PASS** |
| `V51` | `POST /v2/admin/llm/generate` — 와일드카드 루프백 DNS `localho.st` / `lacolhost.com` SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.82 ms` | **PASS** |
| `V52` | `POST /v2/admin/widgets/upsert` — 미인증 `50KB` 깨진 JSON 파싱 스킵 및 즉시 `401` 차단 (신규 패치) | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `6.75 ms` | **PASS** |
| `V53` | `POST /v2/ask` — 업스트림 `400` 에러 내 `Bearer`/`sk-or-v1` 시크릿 자동 마스킹 검증 (신규 패치) | `502` | **`502`** | `{"success":false,"error":"UPSTREAM_CLIENT_ERROR (400): ... Bearer [REDACTED] with ?api_key=[REDACTED]"}` | `5.55 ms` | **PASS** |
| `V54` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `5.04 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`368 PASS / 0 FAIL`** | `2,478`개 | `8.36s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`48 PASS / 0 FAIL`** | `351`개 | `0.25s` | `0` |
| **합계** | **16개 파일** | **`416 PASS / 0 FAIL` (100%)** | **`2,829`개** | **`8.61s`** | **`0`** |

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

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`72.09 ms` / `58.93 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, Upstash 페일오픈 활성 ZSET 리스·`429` 쿨다운 복구 동기화 및 `/v2/admin/llm/generate` 페일오버·`Retry-After` 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **54개 실전 `curl` 벡터 전량 통과(`54/54 PASS`) 및 4건의 신규 페일오버·어드민 프리파싱 DoS/시크릿 마스킹·SIIT IPv6/루프백 DNS SSRF·프런트엔드 와이어/컨테이너 보안 취약점 즉시 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`416 / 416 PASS` (`2,829` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
