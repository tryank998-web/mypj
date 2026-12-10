# mypj — Vertex AI 로컬 프록시 & 로테이터 (Node.js)

Cloudflare Worker 기반의 Vertex AI 멀티 계정·멀티 리전 프록시를 **로컬 PC(Node.js 18+)**에서 외부 패키지 설치 없이 바로 실행하고, **콘솔·실시간 웹 대시보드·날짜별 로그 파일**로 모니터링할 수 있도록 구현한 프로젝트입니다.

## 주요 기능

- **활성 계정·리전 기준 캐시 유지 순환:** 마지막 성공 조합(`lastKey`)을 0순위로 유지하고, 오류 시 **현재 사용 중인 계정·리전의 나머지 프록시(성공률 높은 순) → 같은 리전의 다음 계정 → 다음 리전** 순으로 원형 순환하여 프롬프트 캐시와 OAuth 토큰 캐시 적중률을 최대한 보존합니다.
- **조합당 프록시 시도 상한 (`MAX_PROXIES_PER_COMBO`):** `MAX_ATTEMPTS=0`일 때 각 `(계정, 리전)` 조합마다 상위 N개 프록시만 시도하고 다음 계정·리전으로 빠르게 넘어가도록 제어할 수 있습니다. (`0`이면 전체 프록시 시도)
- **429 프록시 자동 쿨다운 (`PROXY_COOLDOWN_SEC`):** `429`가 발생한 프록시는 기본 45초 동안 일시적으로 후순위로 밀어, 방금 제한된 프록시를 반복 호출하며 지연을 쌓는 현상을 방지합니다.
- **프록시 성공률 자동 학습 (`state.json`):** 프록시별 성공·실패 횟수와 평균 지연을 로컬에 기록하고, 성공 기록이 있는 프록시를 성공률 높은 순으로 자동 우선 배치합니다.
- **기존 Worker와 동일한 전환 조건:** 토큰 발급 오류, 네트워크/타임아웃 오류, `RETRY_STATUS`(`[401, 403, 404, 429, 500, 502, 503, 504]`) 응답 시 다음 조합으로 자동 폴백합니다. (`401` 시 해당 계정 토큰 캐시 즉시 삭제)
- **콘솔 + 실시간 웹 대시보드 + 파일 로그 (`logs/`):**
  - 터미널 컬러 로그와 `http://127.0.0.1:8787/ui` SSE 실시간 대시보드를 제공합니다.
  - `logs/YYYY-MM-DD.log`(읽기용 텍스트)와 `logs/YYYY-MM-DD.jsonl`(구조화 로그)에 자동 기록되며, 서버를 재시작해도 웹 대시보드에서 이전 최근 로그(최대 200건)를 자동으로 불러옵니다.
- **외부 의존성 없음:** Node.js 18 이상 내장 API만 사용하므로 `npm install` 없이 바로 실행됩니다.

## 빠른 시작

1. **설정 파일 생성**
   ```bash
   cp .env.example .env
   ```
   `.env` 파일을 열어 `PROXY_KEY`, `PROXIES`, `LOCATIONS`, `PROXY_COOLDOWN_SEC`, `MAX_PROXIES_PER_COMBO`를 본인 환경에 맞게 수정하세요.
   - `PROXIES`에는 `proxy43.wsock77.workers.dev` 같은 리버스 프록시 워커 주소를 쉼표로 여러 개 넣을 수 있습니다.
   - 내 PC 직결도 후보에 넣으려면 목록에 `direct`를 추가하세요.

2. **서비스 계정 키 배치**
   - Google Cloud 서비스 계정 `.json` 키 파일들을 `accounts/` 폴더에 넣으면 서버 시작 시 자동으로 로드됩니다.
   - (기존처럼 `.env`에 `SA_1=...`, `SA_2=...` 형식으로 넣는 방식도 함께 지원합니다.)

3. **서버 실행**
   ```bash
   npm start
   ```

4. **로그 및 대시보드 확인**
   - 웹 대시보드: `http://127.0.0.1:8787/ui`
   - 파일 로그: `logs/YYYY-MM-DD.log`

## API 호출 예시

기존 Cloudflare Worker와 완전히 동일한 인증 방식을 지원합니다.

- 경로 첫 칸에 키 포함:
  `http://127.0.0.1:8787/<PROXY_KEY>/v1/models/gemini-2.5-flash:generateContent`
- 헤더(`x-proxy-key`, `x-goog-api-key`, `Authorization: Bearer`) 또는 쿼리(`?key=`) 사용:
  `http://127.0.0.1:8787/v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse`
