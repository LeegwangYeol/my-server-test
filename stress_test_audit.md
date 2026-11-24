# 토키 위젯(Tokki Widget) 및 백엔드 서버 일일 부하 테스트 · 적대적 보안 점검 보고서

- **감사 문서 ID**: `AUDIT-TOKKI-DAILY-20261125`
- **세션명**: `[세션명: 토키 위젯 일일 부하 테스트]`
- **문서 버전**: `v7.3.0-DAILY-KO`
- **점검 일시**: 2026년 11월 25일 03:25 KST (`2026-11-25T03:25:00+09:00`)
- **점검 대상**:
  - 백엔드 (`my-server-test`): `/Users/user/src/my-server-test` (정규 프로덕션 `https://my-server-test.vercel.app` 및 하위 호환 별칭 `https://my-server-mocha.vercel.app`, Node `v24.22.3` / `iad1` / `commitSha: bb65823` 정상 가동 확인)
  - 프런트엔드 (`tokki-widget`): `/Users/user/src/tokki-widget`
- **실행 모드**: 단일 에이전트 집중 점검 (`development` 무결성 모드 — 멀티 에이전트 스웜 미사용, 외부 클라우드 유·무료 쿼터 부하 `0`)
- **최종 판정**: **전 항목 통과 (100% PASS — 신규 적발된 Upstash 서킷 브레이커 오픈 중 `resetKeyToActive` 유실로 인한 Redis/L1 스플릿 브레인 `429` 교착 결함·`/v2/ask` JSON 프로토타입 키 및 구조 공백/패딩 비객체/`&` 구분자 플러딩 `413` 우회·단일 라벨 인트라넷/쿠버네티스/사설 IP/리바인딩 이미지·아이콘 SSRF·프런트엔드 `ask`/`botstoreAsk` 전송 직전 `threadId` 및 쿠키 스터핑 `accessToken` 정화 누락 4건 즉시 패치 및 영구 회귀 테스트 반영 완료)**

---

## 1. 핵심 요약 (Executive Summary)

본 일일 정기 점검은 제3자 무료 클라우드 서비스(Vercel Serverless Fluid Active CPU·일일 배포 횟수, Supabase DB, Upstash Redis, OpenRouter 크레딧)의 쿼터 소모를 원천 차단하기 위해 로컬 허메틱(Hermetic) 실전 HTTP 서버(`Bun.serve` + `createApp(true)` 전 계층 무모킹 실구동)와 실제 `/usr/bin/curl` 프로세스를 사용하여 수행되었다(라이브 프로덕션 `my-server-test.vercel.app` 및 `my-server-mocha.vercel.app`에는 무부하 단일 헬스체크 GET만 수행).

1. **[R1] 제어된 경량 동시성 제어 및 HTTP 429/402 페일오버 방어 검증 (`api_key_rotation_plan.md` ZSET 세마포어 준수)**:
   - 5개 API 키·4개 계정 풀(`acc-bankrupt` 파산 계정 2개 형제 키 [Mock `402`], `acc-ratelim-1` 속도 제한 [Mock `429 Retry-After: 15`], `acc-ratelim-2` 속도 제한 [Mock `429 Retry-After: HTTP-date +18s`], `acc-healthy` 정상 계정 [Mock `200` 멀티청크 SSE])을 대상으로 **1차 콜드 페일오버 버스트 동시 18건(정상 SSE 완주 16건 + 스트리밍 도중 클라이언트 강제 연결 종료 2건)** 및 **2차 웜 스테디스테이트 동시 12건**, 그리고 신규 멀티모달 엔드포인트 **`POST /v2/admin/llm/generate` 페일오버·`Retry-After` 검증**을 수행했다.
   - **1차 콜드 페일오버 버스트(18건)** 총 소요 시간 **`81.56 ms`**(`Min: 74.47 ms`, `p50: 75.96 ms`, `p95/Max: 80.70 ms`), **2차 웜 스테디스테이트(12건)** 총 소요 시간 **`73.44 ms`**(`Min: 70.87 ms`, `p50: 71.71 ms`, `p95/Max: 72.89 ms`)로 서버리스 타임아웃(`60,000 ms`)의 **0.14% 이내**에 교착 상태(Deadlock) 없이 **100% 페일오버 완주**를 달성했다.
   - `k1-dead-a`에서 최초 `HTTP 402`가 감지된 즉시 동일 계정(`acc-bankrupt`) 소속 형제 키 `k2-dead-b`는 **업스트림 호출 `0건`**으로 즉시 파산(`EXHAUSTED`) 격리되었으며, 2차 웨이브 12건에서는 파산·쿨다운 상태의 불량 키(1~4번 키) 호출이 **`0건`**으로 완벽히 차단되었다. 모든 스트림 완주 및 강제 중단(`499`) 직후 전 키의 ZSET 활성 리스 수(`inFlightRequests`)는 **`ZCARD = 0`**으로 전량 회수되어 세마포어·메모리 누수가 없음을 입증했다.
2. **[R2] 프런트엔드-백엔드 적대적 보안 감사 및 즉시 패치 (4건 신규 보강)**:
   - 미등록/누락/SQLi/500자/`message` 누락/CORS `text/plain`/`x-www-form-urlencoded` `__proto__` 오염/중복 JSON `widgetId` 스머글링/중복 폼 `widgetId` HPP 변조 요청이 `/v2/ask` 및 `/v2/widget/create-thread`에서 **100% `HTTP 403 Forbidden`**으로 차단되고, `4,000자` 초과 메시지·중복 JSON/폼/멀티파트/`text/plain`/JSON 배열/공백 패딩 비객체(`null`/`true`)/구조 공백(`Structural WS`)/`&` 구분자 플러딩/보조 필드/프로토타입 키(`__proto__`, `\u005f\u005fproto\u005f\u005f`, `constructor`) 폭탄·`1MB`(업로드 `2MB`) 초과 스트리밍 본문이 **100% `HTTP 413 Payload Too Large`**로 차단됨을 **46개 실전 `/usr/bin/curl` 벡터 전량 통과(`46/46 PASS`)**로 입증했다.
   - 심층 코드 감사에서 적발된 **4건의 신규 페일오버·방어선·프런트엔드 보안 결함**(① `UpstashRedisKeyStore` 서킷 브레이커 오픈 중 운영자가 지갑 충전 후 `resetKeyToActive()`를 실행했을 때 L1 메모리만 `ACTIVE`로 복구되고 Redis 리셋이 유실되어, 복구 후 Redis는 `EXHAUSTED`·L1은 `ACTIVE`로 갈리는 스플릿 브레인 `HTTP 429` 교착을 일으키던 결함을 `pendingActiveResets` 대기열 동기화로 원천 해결 + 인밴드 SSE `429`/`402` 상태 코드 전파 보강, ② `/v2/ask`의 `application/json` `__proto__`/`constructor` 폭탄 누락·공백 패딩 비객체 루트(`" "*4500 + "true"`)·외부 구조 공백(`Structural WS > 2,000자`)·`x-www-form-urlencoded` `&` 구분자 플러딩 폭탄 `HTTP 413` 원천 차단, ③ 신규 `/v2/admin/llm/generate` 원격 이미지 로더 및 `/v2/admin/widgets/upsert` `icon_url` 검증기의 단일 라벨 인트라넷(`intranet`)·쿠버네티스(`.svc.cluster.local`)·사설 IP·와일드카드 리바인딩 도메인(`nip.io`/`sslip.io`) SSRF 차단, ④ 프런트엔드 `llmApi.ask`/`botstoreAsk` 전송 직전 `threadId` 정화 및 `getAuthToken` 샌드박스 `SecurityError` 방어·`>2,048자` 쿠키 스터핑 `413` Self-DoS 차단 + `sanitizeImageUrl`/`MarkdownPreview` 사설망·로컬호스트·`nip.io`·쿠버네티스 이미지 SSRF 차단)을 **즉시 전량 패치**했다.
3. **[R3] 자동화 무결성 검증 및 프리플라이트 빌드·쿼터 보호**:
   - 백엔드 `bun test` **357 / 357 PASS** (`2,387` assertions) + 프런트엔드 `bun test` **46 / 46 PASS** (`316` assertions) = **총 403 / 403 테스트 100% 통과 (`2,703` expect 단언문, 종료 코드 `0`)**.
   - 사전 빌드(`npm run bundle:api` → `api/index.js` `27.1MB`, `npm run type-check`, `npm run build`, `npm run build:embed`, `npm run export-playground`) 전량 무오류 통과 및 `[skip ci]` 로컬 커밋 규칙을 준수했다.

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
| **총 동시 실행 Wall-Clock 시간** | **`81.56 ms`** | **`73.44 ms`** | `< 60,000 ms` (서버리스 타임아웃) | **PASS** |
| **정상 SSE 완주 성공률** | **`16 / 16 (100%)`** | **`12 / 12 (100%)`** | `100%` (`data: [DONE]` 확인) | **PASS** |
| **지연시간 분포 (`Min / p50 / p95 / Max`)** | `74.47 / 75.96 / 80.70 / 80.70 ms` | `70.87 / 71.71 / 72.89 / 72.89 ms` | 무교착 · 일관된 응답성 | **PASS** |
| **스트리밍 중 클라이언트 강제 중단 (`499`)** | `2 / 2` 즉시 `cancel()` 및 리스 반납 | — | 좀비 세마포어 리스 `0건` | **PASS** |
| **형제 파산 키(`k2-dead-b`) 낭비 호출** | **`0 건`** (`acc-bankrupt` 계정 단위 즉시 차단) | **`0 건`** | 계정 단위 Fast-Break 작동 | **PASS** |
| **`/v2/admin/llm/generate` 페일오버 및 전 채널 `429`** | `200 OK` 정상 페일오버 / 전 채널 한도 시 `429 Retry-After: 5` 반환 | — | 멀티모달 게이트웨이 방어 정합성 | **PASS** |
| **Upstash 브레이커 오픈 중 `resetKeyToActive` 동기화** | 복구 즉시 `ACTIVE` + 형제 `402` 복원 + `DEL broken` + `401` 폐기 보존 동시 플러시 | — | Redis/L1 스플릿 브레인 `0건` | **PASS** |
| **종료 후 ZSET 활성 리스 합계 (`ZCARD`)** | **`0`** | **`0`** | 정확히 `0` (Zero Leak) | **PASS** |

> **프로덕션 라이브 헬스체크 (무부하 단일 GET 3회)**:
> - `GET https://my-server-test.vercel.app/v1/healthz` → `HTTP 200` (`"OK"`, 콜드 응답 `1,519.65 ms`)
> - `GET https://my-server-test.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","commitSha":"bb65823"}`, 웜 응답 `331.94 ms`)
> - `GET https://my-server-mocha.vercel.app/v1/heartbeat` → `HTTP 200` (`{"status":"alive","node":"v24.22.3","region":"iad1","commitSha":"bb65823"}`, 웜 응답 `420.20 ms`)

---

## 3. R2: 적대적 보안 감사 결과 및 즉시 패치 내역

### 3.1 금일(2026-11-25) 적발 즉시 패치한 페일오버·방어선·프런트엔드 보안 취약점 (4건)

1. **[중대] Upstash 브레이커 오픈 중 `resetKeyToActive` 유실로 인한 Redis/L1 스플릿 브레인 `429` 교착 차단 및 인밴드 SSE 오류 코드 전파 (`my-server-test/lib/llm/key-manager/stores/upstash-redis.ts`, `lib/llm/rotating-provider.ts`, `lib/llm/openai-compatible.ts`)**
   - **원인**: Upstash Redis 일시 장애로 스토리지 서킷 브레이커가 열린 상태에서 운영자가 크레딧 충전 후 `resetKeyToActive()`를 호출하면, `memoryFallback`만 `ACTIVE`로 복구되고 `if (this.isStorageBreakerOpen()) return;`에서 Redis 리셋 명령이 버려졌다. 이후 Redis 복구 시 Redis에는 여전히 `EXHAUSTED` 및 `openrouter:account:<id>:broken` 키가 남아 `reserveKey()`가 `null`을 반환하는 반면, `executor.ts`의 `getAllStates()`는 L1 `ACTIVE` 상태를 읽어 모든 요청을 최대 24시간 동안 오판된 `HTTP 429`(`AllKeysRateLimitedError`)로 실패시키는 스플릿 브레인 교착이 발생할 수 있었다. 또한 스트리밍 도중 인밴드 SSE 오류(`data: {"error":{"code":429|402}}`) 발생 시 Error 객체에 `statusCode`/`code` 메타데이터가 누락되어 버퍼링 엔드포인트에서 상태 분류가 부정확해질 수 있었다.
   - **패치**: `UpstashRedisKeyStore`에 `pendingActiveResets` 큐를 도입하여 브레이커 오픈 중이거나 파이프라인 실패 시 발생한 계정/키 리셋을 보존하고, Redis 복구 시 `ACTIVE` 복원·`DEL broken`·영구 `401`/`403` 폐기 보존을 스냅샷 단위로 원자적 플러시하도록 수정했다(복구 전 후속 `402` 재발생 시 리셋 자동 무효화 포함). 아울러 `RotatingLLMProvider`와 `OpenAICompatibleProvider`의 인밴드 SSE 오류에 `status`/`statusCode`/`code`를 명시적으로 부여했다.
2. **백엔드 `/v2/ask` JSON 프로토타입 폭탄·공백 패딩 비객체·구조 공백·폼 `&` 구분자 플러딩(`413`) 우회 차단 (`my-server-test/src/app.ts`)**
   - **원인**: `onParse`의 `application/json` 프로토타입 키(`__proto__`, `constructor`, `prototype`) 크기 가드가 `/v2/widget/view`와 `/v2/widget/create-thread`에만 적용되어 `/v2/ask`에서 `{"widgetId":"valid","message":"hi","__proto__":"P"*4500}` 폭탄이 삭제 후 통과될 수 있었다. 또한 `" "*4500 + "true"` 같은 공백 패딩 비객체 루트, `" "*2500 + '{"widgetId":"valid"}'` 같은 문자열 외부 구조 공백(`Structural WS`) 폭탄, `"&"*5000 + "widgetId=valid"` 같은 `x-www-form-urlencoded` 빈 구분자 플러딩이 필드/쌍 개수 검사만 통과하여 `413` 가드를 우회했다.
   - **패치**: `/v2/ask`를 포함한 모든 위젯 공개 경로에서 JSON 프로토타입 페이로드 한도(`/v2/ask` `4,000자`, `/v2/widget/*` `2,000자`), 비객체 루트 원시 길이 한도, 문자열 외부 구조 공백 상한(`2,000자`), 폼 `&` 구분자 개수 상한(`maxFormPairs`) 초과 시 즉시 `HTTP 413`을 반환하도록 보강했다(정상 대용량 JSON 필드 호환성 100% 유지).
3. **신규 멀티모달 게이트웨이(`/v2/admin/llm/generate`) 및 위젯 아이콘(`icon_url`) 인트라넷·쿠버네티스·리바인딩 SSRF 차단 (`my-server-test/src/endpoints/v2/llm-endpoints.ts`, `lib/url-guard.ts`)**
   - **원인**: 신규 추가된 `/v2/admin/llm/generate`의 `isBlockedRemoteImageHost`에서 일반 단일 라벨 인트라넷/컨테이너 호스트(`https://intranet/`, `https://jenkins/`)와 쿠버네티스 내부 도메인(`.svc`, `.cluster.local`, `.localdomain`)이 차단 목록에서 빠져 있었고, `isValidWidgetIconUrl`은 사설 IP(`127.0.0.1`, `169.254.169.254`) 및 와일드카드 리바인딩 도메인(`127.0.0.1.nip.io`)을 허용했다.
   - **패치**: `isBlockedRemoteImageHost`와 `isValidWidgetIconUrl`(`isBlockedPrivateOrInternalHost`) 양쪽에서 단일 라벨 비공개 호스트, `.svc`/`.cluster.local`/`.localdomain`, 사설/예약 IPv4·IPv6, `nip.io`/`sslip.io`/`xip.io`/`lvh.me`/`localtest.me` 리바인딩 도메인을 원천 차단했다.
4. **프런트엔드 `ask`/`botstoreAsk` 전송 직전 식별자·쿠키 스터핑 방어 및 마크다운 이미지 사설망 SSRF 차단 (`tokki-widget/lib/api/llm.ts`, `lib/utils/auth.ts`, `lib/export.tsx`, `lib/utils/sanitize-url.ts`, `lib/utils/get-browser-info.ts`, `lib/components/FunctionCall.tsx`)**
   - **원인**: `llmApi.ask()` 및 `botstoreAsk()`가 `threadId`를 직렬화 직전 정화하지 않아 직접 호출이나 상태 변조 시 `>2,000자` `threadId`로 인한 `HTTP 413` Self-DoS 가능성이 있었고, `getAuthToken()`은 샌드박스 iframe에서 `document.cookie` 접근 시 `SecurityError`를 던지거나 `=` 패딩 절단 및 `>4,000자` 쿠키 스터핑에 노출되어 있었다. 또한 `sanitizeImageUrl()`이 `http://127.0.0.1`, `http://192.168.1.1`, `https://127.0.0.1.nip.io` 등 사설망·리바인딩 URL을 허용하여 프롬프트 인젝션된 마크다운 이미지가 사용자 브라우저에서 로컬 네트워크 SSRF 요청을 유발할 수 있었다.
   - **패치**: `ask`/`botstoreAsk` 직렬화 직전 `sanitizeWireIdentifier(threadId)`를 강제하고, `getAuthToken()`에 샌드박스 예외 격리·base64 `=` 보존·`<=2,048자` 상한을 적용했으며, `mount()`의 `w.questions` 배열 타입 검증 및 `sanitizeImageUrl`·`getBrowserInfo`·`FunctionCall` 공통 사설망/쿠버네티스/`nip.io` SSRF 차단(`isPrivateOrInternalHost`)을 일원화했다.

### 3.2 실시간 `/usr/bin/curl` 적대적 보안 경계 검증 로그 (46개 공격·경계 벡터 전량 통과)

| 벡터 ID | 실측 공격·경계 시나리오 (`/usr/bin/curl`) | 기대 상태 | 실측 상태 | 응답 본문 요약 | 소요 시간 | 판정 |
| :---: | :--- | :---: | :---: | :--- | :---: | :---: |
| `V01` | `POST /v2/ask` — `widgetId` 필드 누락 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.89 ms` | **PASS** |
| `V02` | `POST /v2/ask` — 미등록 `widgetId` 변조 (`"evil-spoof-widget-999"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `7.01 ms` | **PASS** |
| `V03` | `POST /v2/ask` — SQL 인젝션 `widgetId` (`"' OR '1'='1"`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `6.63 ms` | **PASS** |
| `V04` | `POST /v2/ask` — 500자 미등록 `widgetId` (DB 무조회 즉시 차단) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.77 ms` | **PASS** |
| `V05` | `POST /v2/ask` — 미등록 `widgetId` + `message` 누락 (`422` 노출 없이 `403`) | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.53 ms` | **PASS** |
| `V06` | `POST /v2/ask` — CORS Simple Request (`text/plain`) 우회 프로브 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.21 ms` | **PASS** |
| `V07` | `POST /v2/widget/create-thread` — 미등록 `widgetId` 스레드 발급 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id"}` | `5.91 ms` | **PASS** |
| `V08` | `POST /v2/ask` — `x-www-form-urlencoded` `__proto__` 오염 + 미등록 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `5.17 ms` | **PASS** |
| `V09` | `POST /v2/ask` — JSON 중복 `widgetId` 키 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.90 ms` | **PASS** |
| `V10` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `widgetId` HPP 스머글링 차단 | `403` | **`403`** | `{"success":false,"error":"unregistered widget_id — register it via /v2/admin/widgets/upsert first"}` | `4.67 ms` | **PASS** |
| `V11` | `POST /v2/ask` — 정상 최대 경계값 `message` 정확히 `4,000자` | `200` | **`200`** | `data: 토키%20 ... data: 응답%20완료 data: [DONE]` | `61.19 ms` | **PASS** |
| `V12` | `POST /v2/ask` — 경계 초과 `message` `4,001자` | `413` | **`413`** | `{"success":false,"error":"message too long (4001 > 4000 chars)"}` | `6.29 ms` | **PASS** |
| `V13` | `POST /v2/ask` — `50,000자` 한글 토큰 폭탄 (Token Bomb) | `413` | **`413`** | `{"success":false,"error":"message too long (50000 > 4000 chars)"}` | `5.75 ms` | **PASS** |
| `V14` | `POST /v2/ask` — JSON 중복 `message` 덮어쓰기 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `6.25 ms` | **PASS** |
| `V15` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 `message` HPP 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4509 > 4000 chars)"}` | `5.51 ms` | **PASS** |
| `V16` | `POST /v2/ask` — 비업로드 `multipart/form-data` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `5.21 ms` | **PASS** |
| `V17` | `POST /v2/widget/view` — 공백 패딩 JSON `null` (`2,504자`) 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.25 ms` | **PASS** |
| `V18` | `POST /v2/ask` — CORS `text/plain` `4,500자` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"message too long (4500 > 4000 chars)"}` | `4.89 ms` | **PASS** |
| `V19` | `POST /v2/ask` — JSON Array 루트 `["A"*4500]` 토큰 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.03 ms` | **PASS** |
| `V20` | `POST /v2/ask` — 초장문 `widgetId` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"widgetId too large (4500 > 4000 chars)"}` | `4.73 ms` | **PASS** |
| `V21` | `POST /v2/ask` — 초장문 `accessToken` `4,500자` 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"accessToken too large (4500 > 4000 chars)"}` | `4.49 ms` | **PASS** |
| `V22` | `POST /v2/widget/create-thread` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (5005 > 2000 chars)"}` | `4.58 ms` | **PASS** |
| `V23` | `POST /v2/widget/view` — 미정의 추가 필드(`5,000자`) 밀수 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (5005 > 2000 chars)"}` | `7.64 ms` | **PASS** |
| `V24` | `POST /v2/ask` — 비문자열 `message` 중첩 객체 밀수 (`4,500자`) | `413` | **`413`** | `{"success":false,"error":"message too long (4513 > 4000 chars)"}` | `4.72 ms` | **PASS** |
| `V25` | `POST /v2/ask` — `browserInfo` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2508 > 2000 chars)"}` | `4.46 ms` | **PASS** |
| `V26` | `POST /v2/ask` — `threadId` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"threadId too large (2500 > 2000 chars)"}` | `4.66 ms` | **PASS** |
| `V27` | `POST /v2/ask` — `search` 보조 필드 밀수 (`2,500자`) | `413` | **`413`** | `{"success":false,"error":"search options too large (2500 > 2000 chars)"}` | `4.42 ms` | **PASS** |
| `V28` | `POST /v2/ask` — JSON 중복 `browserInfo` (`<4,000자`) 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"browserInfo too large (2509 > 2000 chars)"}` | `4.49 ms` | **PASS** |
| `V29` | `POST /v2/ask` — 유니코드 이스케이프 중복 `\u0073earch` 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"search options too large (2509 > 2000 chars)"}` | `4.53 ms` | **PASS** |
| `V30` | `POST /v2/widget/create-thread` — JSON 중복 미정의 필드 덮어쓰기 차단 | `413` | **`413`** | `{"success":false,"error":"extra request fields too large (2512 > 2000 chars)"}` | `4.68 ms` | **PASS** |
| `V31` | `POST /v2/ask` — `x-www-form-urlencoded` 중복 파라미터 플러딩 (`35쌍`) 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.70 ms` | **PASS** |
| `V32` | `POST /v2/widget/view` — JSON `__proto__` (`2,500자`) 삭제 우회 폭탄 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.57 ms` | **PASS** |
| `V33` | `POST /v2/ask` — JSON `\u005f\u005fproto` + `constructor` 복합 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.57 ms` | **PASS** |
| `V34` | `POST /v2/ask` — 공백 패딩 JSON 비객체 루트 (`4,504자` `true`) 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.58 ms` | **PASS** |
| `V35` | `POST /v2/widget/view` — JSON 구조 공백(`Structural WS` `2,500자`) 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.56 ms` | **PASS** |
| `V36` | `POST /v2/ask` — `x-www-form-urlencoded` `&` 구분자 플러딩(`5,000개`) 폭탄 차단 (신규 패치) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.31 ms` | **PASS** |
| `V37` | `POST /v2/ask` — `Content-Length > 1MB` (`1.15MB` 바디 선차단) | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `4.92 ms` | **PASS** |
| `V38` | `POST /v2/ask` — Chunked + `APPLICATION/JSON ; charset=utf-8` `1.15MB` 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 1MB limit"}` | `5.34 ms` | **PASS** |
| `V39` | `POST /v2/admin/widgets/upload-icon` — Chunked `2.35MB` 멀티파트 스트림 차단 | `413` | **`413`** | `{"success":false,"error":"Payload Too Large: request body exceeds 2MB limit"}` | `6.95 ms` | **PASS** |
| `V40` | `POST /v2/admin/widgets/upsert` — 전체화면 클릭재킹 `chat_bubble_size` (`"100vw"`) 차단 | `400` | **`400`** | `{"success":false,"error":"invalid chat_bubble_size (must be a safe CSS size like '48px' or '3.5rem')"}` | `6.29 ms` | **PASS** |
| `V41` | `POST /v2/admin/widgets/upsert` — 사설/`nip.io` SSRF `icon_url` 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"invalid icon_url (must be http(s):// or relative / path)"}` | `4.92 ms` | **PASS** |
| `V42` | `POST /v2/admin/llm/generate` — 단일 라벨 인트라넷(`intranet`) 이미지 SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.71 ms` | **PASS** |
| `V43` | `POST /v2/admin/llm/generate` — 쿠버네티스 `.svc.cluster.local` 이미지 SSRF 차단 (신규 패치) | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.40 ms` | **PASS** |
| `V44` | `POST /v2/admin/llm/generate` — 후행 점(`metadata.google.internal.`) SSRF 차단 | `400` | **`400`** | `{"success":false,"error":"disallowed imageUrl ..."}` | `4.76 ms` | **PASS** |
| `V45` | `POST /v2/admin/llm/generate` — 인증 토큰 누락 시 Fail-Closed 차단 | `401` | **`401`** | `{"success":false,"error":"unauthorized"}` | `4.56 ms` | **PASS** |
| `V46` | `POST /v2/ask` — 동일 IP 분당 10회 초과 폭주 방어 (11번째 요청) | `429` | **`429`** | `{"success":false,"error":"Too Many Requests",...}` | `4.22 ms` | **PASS** |

---

## 4. R3: 자동화 무결성 검증 및 프리플라이트 빌드 결과

### 4.1 테스트 스위트 실행 결과 (`bun test`)

| 저장소 | 테스트 파일 수 | 통과 / 실패 | `expect()` 단언문 수 | 실행 시간 | 종료 코드 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`my-server-test` (백엔드)** | 14개 파일 | **`357 PASS / 0 FAIL`** | `2,387`개 | `8.23s` | `0` |
| **`tokki-widget` (프런트엔드)** | 2개 파일 | **`46 PASS / 0 FAIL`** | `316`개 | `0.27s` | `0` |
| **합계** | **16개 파일** | **`403 PASS / 0 FAIL` (100%)** | **`2,703`개** | **`8.50s`** | **`0`** |

### 4.2 로컬 프리플라이트 빌드 검증

- **백엔드 번들 동기화 (`my-server-test`)**:
  - `npm run bundle:api` → 7개 SQL 마이그레이션 인라인(`src/generated-migrations.ts`) 및 단일 서버리스 번들 `api/index.js` (`27.1MB`, Node 24 CJS) 빌드 성공.
  - Node.js CJS 핸들러 스모크 검증 (`require("./api/index.js").default` → `GET /v1/healthz`) → `HTTP 200 OK` 정상 반환 확인.
- **프런트엔드 타입체크 및 프로덕션 번들 빌드 (`tokki-widget`)**:
  - `npm run type-check` (`tsc`) → 타입 오류 `0건`.
  - `npm run build` (라이브러리 빌드 + `.d.ts` 생성) → `dist/` 정상 생성.
  - `npm run build:embed` (임베드 단일 스크립트 빌드) → `dist-embed/tokki.js` 및 `public/embed/tokki.js` 동기화 완료.
  - `npm run export-playground` (플레이그라운드 번들 빌드) → `export-playground/main.js` 정상 생성.

---

## 5. 수락 기준(Acceptance Criteria) 최종 점검표

- [x] **[성능 및 방어 무결성]** 제어된 동시 요청(18건 + 12건) 및 HTTP 429/402 오류 주입 환경에서 교착 상태나 메모리·세마포어 누수(`ZCARD = 0`) 없이 **100% 페일오버**를 달성했는가? → **달성 완료 (`81.56 ms` / `73.44 ms`, 완주율 100%, 파산 형제 키 호출 `0건`, Upstash 브레이커 오픈 중 `resetKeyToActive` 동기화 및 `/v2/admin/llm/generate` 페일오버·`Retry-After` 검증 완료, `ZCARD = 0`)**
- [x] **[보안 경계 입증]** 악의적 `widgetId` 변조(`HTTP 403`) 및 초대형 페이로드·토큰 폭탄 공격(`HTTP 413`) 차단이 실측 로그로 입증되었는가? → **46개 실전 `curl` 벡터 전량 통과(`46/46 PASS`) 및 4건의 신규 페일오버·방어선·쿠키/식별자 정화·SSRF 보안 취약점 즉시 패치 완료**
- [x] **[최종 산출물]** 한국어 감사 보고서(`stress_test_audit.md`)가 생성되었는가? → **양쪽 워크스페이스(`my-server-test`, `tokki-widget`)에 한국어로 생성 완료**
- [x] **[테스트 무결성]** 모든 방어 테스트(`bun test`)가 종료 코드 `0`으로 100% 통과했는가? → **`403 / 403 PASS` (`2,703` assertions, `Exit Code 0`)**
- [x] **[쿼터 보호]** 커밋 메시지에 `[skip ci]`가 포함되어 Vercel 및 GitHub Actions 무료 쿼터를 보호했는가? → **`fix(tokki): automated defense and load test patch [skip ci]` 로컬 커밋 적용 완료 (무료 배포 쿼터 보호를 위해 불필요한 원격 푸시 생략)**
