# Changelog

## 2026-12-18 — 1.4.1: 팝업 처분 분포 2열 정렬·즉시 테마 전환·주소 패널 배지 1줄 정리·스토어 안내/이미지 현행화

- 팝업 처분 분포 가독성 개선(`popup.js`, `popup.css`): 좁은 인라인 줄바꿈 대신 2열 정렬 그리드(우측 굵은 고정폭 숫자)로 개편하고, `불수용·처분불가 (처분불가 종결 N)`은 마지막 행 전체 폭 1줄로 정렬해 모든 행의 세로 간격을 균일하게 맞췄다. `감시`·`중복차량` 요약은 구분선과 칩으로 분리했다.
- 팝업 즉시 라이트/다크 전환 및 헤더 정리(`popup.html`, `popup.js`, `popup.css`, `shared-ui.js`, `options.js`): 팝업 상단에 달/해 토글 버튼(`#themeToggle`)을 추가해 설정 화면 이동 없이 즉시 테마를 전환·저장하고, 이미 열려 있는 설정 탭에도 실시간 동기화되도록 보강했다. 설정 아이콘은 해 아이콘과 구분되는 톱니바퀴로 교체하고, 팝업 헤더를 2줄로 정리해 계정 ID 칩·동기화 줄 잘림을 해소했다.
- 주소 패널 카드 배지 1줄 정렬(`shared-ui.js`, `ui-components.css`): `312px` 주소 패널에서도 차량번호·분류·상태·처분 배지가 한 줄에 깔끔하게 들어가도록 컴팩트 간격을 다듬고 `★ 감시` 표시는 하단 메타 줄로 옮겼다.
- 엔드유저 문서·실사용 화면·스토어 이미지 현행화(`README.md`, `docs/extension-privacy.md`, `docs/development.md`, `example.png`, `example-dark.png`, `docs/images/*`, `docs/store/*`, `docs/releases/v1.4.1.md`): 일반 사용자 관점으로 문서를 재작성하고 `1280×800` 실사용 예시와 스토어 프로모션 타일(`440×280`, `1400×560`, 24비트 RGB PNG)을 추가했다.

## 2026-12-18 — 1.4.0: 처리 중·6종 처분·2계층 법규 반영, 3개 박스 컴팩트 화면 개편, 팝업 정보 확장, 공식 아이콘 교체

- 계약·워커·DTO(`contracts/my-reports/*`, `src/myReportsClient.js`, `src/background.js`): `my-reports` v1.4.0 계약 사본을 바이트 일치 동기화하고 `include_active`/`status_scope` 요청 빌더 및 상태 8종(`수용`·`일부 수용`·`불수용`·`결과 미상`·`처리 중`·`보완 요청`·`이송`·`취하`)·6종 처분(`과태료`·`범칙금`·`경고·계도`·`시정·정비명령`·`현장 조치`·`불수용·처분불가`/`처분불가(종결)`·`조사·출석요구`)·2계층 추정 법규(`inferred_law`/`law_source`)·`fine_rate`·`active_counts`·`plate_stats`·`active_preview` DTO allowlist 검증과 구버전 서버 폴백을 추가했다.
- 계정 식별·격리(`src/background.js`, `options.*`, `popup.*`): 카카오 실명(`full_name`) 저장·표시를 전면 제거하고 기존 `srStatusCache.name`을 워커 기동 시 자동 정리한다. `trusted` 컨텍스트(팝업·옵션)에만 계정 ID(UUID)를 전달해 표시·복사를 제공하고, 안전신문고 페이지(`content`)에는 UUID를 전달하지 않는다.
- 3개 박스 컴팩트 화면(`ui-tokens.css`, `ui-components.css`, `shared-ui.js`, `content.js`, `popup.*`):
  - 차량 조회(`340px`, 최소 `256px`), 주소 조회(`312px`, 접힘 `188px`), 액션 팝업(`384×540px`)으로 슬림화하고 `ui-components.css` 하드코딩 폰트 픽셀을 `--sr-font-*` 변수 참조로 전면 전환했다.
  - 라이트·딥 다크 신규 상태 톤(`progress`·`order`·`remedy`·`inferred`)을 추가해 11종 배지 전수 WCAG AA `4.5:1` 이상 명도 대비를 확보했다.
  - 패널 상단 단일 요약 스트립(`[전체]`·`[처리 중]`·`[완료]` 탭 + 과태료율 3구간 신호등 색 + 6종 처분 막대·칩 + 접이식 상세), 차량 중복 주의 배너, 맥락 인지형 3줄 카드(주소 박스 반복 주소 생략, 차량 박스 완전 일치 번호판 생략, 점선 `추정` 법규 배지)를 구현했다.
  - 확장 팝업에 계정 UUID 축약 칩·동기화 시각, 4열 미니 KPI(`전체 신고`·`처리 중`·`과태료율`·`수용률`), 6종 처분 분포·확정 과태료·감시/중복 요약, `[최근 3일 답변]`/`[처리 중 대기]` 2탭 전환, 하단 3버튼(`안전신문고`·`내 현황·통계`·`커뮤니티 지도`)을 적용했다.
- 공식 아이콘 및 홍보 이미지(`icon.png`, `icons/icon{16,32,48,128}.png`, `manifest.json`, `scripts/build.mjs`, `example.png`): 모바일 공식 앱 아이콘으로 4종(`32px` HiDPI 포함) 세트를 교체하고, 익명 합성 데이터(`1280×800`) 기반 `example.png`로 교체했다.
- 안내·문서(`options.html`, `docs/extension-privacy.md`, `README.md`, `docs/releases/v1.4.0.md`): 사용자 노출 화면·문서에서 과거 표현을 정리하고 모바일 앱 커뮤니티 공유 연동 안내로 현행화했다.

## 1.2.6 — 2026-10-19: selfhost 담당자·신고 카드의 처리기관 현행명

- 같은 기관이 부서코드별 원문으로 내려와(예: `…서울강서경찰서`, `…경비교통과`, `…교통과`) 담당자별 목록에서 같은 담당자가 기관마다 따로 보이고, 카드에는 `경비교통과`까지 나오던 문제를 고쳤다.
- PC 서버가 `/vehicle`·`/address`·`/summary` 행에 하위호환 추가 필드 `agency_name_current`·`agency_key`를 보내면, `projectRecord`가 두 필드를 받는다. 담당자는 `agency_key`로 묶고, 담당자·신고 카드는 현행명을 보인다(원문이 다르면 기존 `당시 …` 보조 줄). 구버전 서버는 필드가 없으므로 예전처럼 원문 이름으로 묶는다.
- 시험: `tests/fine-rate.test.mjs`에 세 부서코드 묶음과 구버전 서버 경로 시험 1개를 추가했다(수정 전 코드에서 실패). `npm test` 146/146, `npm run test:contracts` 12/12 통과.

## 1.2.5 — 2026-10-15

- 주소 신고내역 패널의 외부 클릭·Escape 자동 닫힘 및 차량 패널 충돌에 따른 자동 접힘 제거.
- 주소 DOM 재연결과 사용자 표시 상태를 분리. 동일 주소 결과/접힘/스크롤 유지, 일시적 빈 값 유예, 늦은 응답 세대 차단, X 이후 자동 복구 방지.
- 데이터·계정·worker 알림은 열린 패널 안에서 갱신. 계정 변경은 이전 계정의 숨겨진 DOM까지 즉시 폐기.
- 실제 제공 HTML의 필요한 구조만 익명 fixture로 추출. closed ShadowRoot 본문·가림·위치와 실제 pointer down/move/up를 검사하는 cloud/selfhost 38개 회귀 테스트 추가.
- 버전·content.js 해시를 비교하는 실제 확장 로드 검사, 실제 서비스 워커 재시작 검사, 선택 실행용 실제 사이트 smoke 검사 추가.

## 2026-10-27 — 1.3.0: 셀프호스트(PC 앱) 삭제, 클라우드 전용

- 셀프호스트 클라이언트·호환성 검사·크롤링 폴링·시작/완료 알림·처리중 배지, 옵션의 모드 선택·서버 주소·API 키, 팝업 크롤링 조작, 셀프호스트 전용 표시(서버 상세 링크·서버 대시보드), `contracts/selfhost-compat`와 관련 시험을 삭제했다. PC 앱은 서비스 종료.
- 권한: `alarms`, optional `notifications`, optional host(`http://*/*`, `https://*/*`)를 manifest와 `scripts/build.mjs`(alarms를 다시 쓰던 부분 포함)에서 뺐다. 최종 권한은 `storage`·`identity`·`clipboardWrite`와 빌드한 Supabase origin, 안전신문고 content script. `tests/release-build.test.mjs`가 ZIP의 manifest로 확인한다.
- 이전: worker 최초 초기화에서 `src/migration.js`가 버전 있는 migration(`srMigration`)을 실행한다. PC 요청은 만들지 않고, alarm·크롤링 알림·배지를 정리하며(API가 있을 때만, 실패 무시), 받아 둔 PC 서버·알림 권한을 반납하고, 셀프호스트 저장 키(`local.selfhost`·legacy `serverUrl`/`apiKey`/`notifyCrawlDone`/`pollInterval`·`srCrawlState`·`selfhostBlocked`·`wasCrawling`·`backendMode`·`backendMigration`, sync의 같은 키)만 지운다. `storage.clear()`는 쓰지 않는다. 모든 단계가 재실행 가능하고 local(PC API 키 포함) → sync 순으로 지우고 마지막에 버전을 기록하며, 실패하면 `srMigrationError`에 단계·오류 이름·시각·횟수만 남긴다. 받아 둔 권한 반납은 시도하지만 실브라우저 회수는 미검증이다. 클라우드 세션은 보존하며 로그인은 사용자가 직접 한다.
- 메시지·상태: `SET_MODE`·`SAVE_SERVER`·`TEST_SERVER`·`GET_SETTINGS`·`OPEN_SERVER`·`CRAWL_*`를 없앴다. `STATUS` 결과에서 `backendMode`·`version`이 사라지고, `srStatusCache`는 `cloud:` identity만 복원한다.
- 옵션 화면에 "PC에만 있던 신고는 모바일 앱에서 가져와 공유해야 보인다"는 안내를 넣었다.
- 시험: 클라우드 worker 시험으로 `tests/backend-worker.test.mjs`를 정리하고 `tests/selfhost-removal.test.mjs`를 추가했다(1.2.6 네 상황별 PC 요청 0회·정리·세션 보존, 재실행, 중간 실패 후 재개, API 없는 환경, 권한 반납 실패). `scripts/check-backend-browser.mjs`는 같은 네 상황을 실제 Chromium·서비스 워커로 업데이트 시나리오 검증하도록 바꿨다.

## 2026-10-13 — 1.2.4: 차량 부분 번호 검색·신고 내역 창 자동 열림 개선

### 2026-10-13 — 차량 4글자·주소 자동 열림 복구 (astra/auto-open, 버전 변경 없음)

- 원인: 기존 `content.js:290`의 정규화 차량 6글자 제한에 더해 `vehicleChanged()`가 `reopen=true`(focus/click/compositionend)일 때만 `show()`를 호출했다. 빈 칸에 포커스한 뒤 숫자를 입력하면 최초에 숨겨진 상태가 `input`만으로 회복되지 않았다. X로 닫고 다른 값을 입력해도 `dismissed=false`만 바뀌고 `open=false`에 막혔다. `4c87550` 최초 cloud 전환부터 존재하며 `2eeabb4`(1.2.1 조회 race 수정)에도 그대로 남은 누락이다. 최근 `3b8846e` 동시 표시·배치 수정이 새로 도입한 회귀로 볼 코드 근거는 없다.
- 주소: 기존 `addressChanged()`는 `#add1.textContent`만 읽고 텍스트 mutation/click/focus만 감시했다. input/textarea의 value, input/change, 이벤트 없이 실행한 `.value`/jQuery `.val()` 변경을 놓칠 수 있었다. 일반 요소의 텍스트 변경과 노드 교체는 이미 감지했으며, 실제 실패 화면에서 사용한 주소 노드 형태는 이번에 실사이트로 재확인하지 않았다. hash 재읽기는 차량이 activeElement일 때만 실행하는 제한도 있었다.
- 수정: 차량은 정규화 4글자부터 변경 즉시 패널을 열고 600ms 뒤 조회한다. 주소는 value 또는 textContent를 읽고 input/change/텍스트·value 속성 mutation을 감시하며 700ms 디바운스를 유지한다. 보이는 문서에서 300ms마다 두 노드 identity·값·차량번호 없음 체크를 비교해 silent value 대입도 감지한다. 초기/교체 노드와 hash 이동에서 포커스 없이 두 값을 읽는다. IME 조합 중 예약은 중단한다. 같은 정규화 값은 X/바깥 클릭/ESC 닫힘을 유지하고 기존 클릭/포커스 재열기를 보존하며, 값 변경은 두 패널 모두 다시 연다. 차량번호 없음 체크 시 숨김·예약 취소, 해제 시 재표시한다. 주소의 기존 5글자 최소 길이는 유지한다.
- 요청 억제: 값이 같으면 비교 루틴은 렌더·요청·디바운스 재설정을 하지 않는다. content 데이터 TTL 60초, loading guard, worker 양 모드의 60초 캐시(최대 50개)·같은 query/page/account의 flight 공유, 세대 검증, cloud 429 Retry-After 차단은 유지한다. 4글자로 검색 범위가 넓어지는 서버 비용 자체를 없애는 변경은 아니다.
- 6글자 제한의 문서 근거: 2026-09-30 변경 이력에 “6글자 차량 부분 검색”을 새 UI 계약으로 기록했고 map 정본 README §2 및 EXTENSION_HANDOFF §3이 6자 미만 요청 금지를 명시했다. **왜 하필 6자인지(개인정보/부하/남발 등) 명시한 근거는 찾지 못했다.** 2026-05-06 이력에는 중복 요청 억제 및 서버 부분 검색 전체 스캔 비용이 별도로 기록되어 있지만 6자 결정의 직접 사유로 단정하지 않는다.
- selfhost(읽기만 확인): PC `web/routers/api_route.py:116–121` → `services/report_query_service.py:242–255`의 `차량번호.contains(vehicle_number)` 부분 포함 검색이며 별도 6자 제한이 없다. **PC 서버 변경 불필요.** 확장 공통 `buildRequest()`의 6자 검증을 4~64자로 내려 worker 캐시 키 생성·selfhost client 검증·SEARCH/NUMBERS까지 통과하게 했다. 상한·제어문자·원문 길이·주소 검증은 유지한다.
- cloud(읽기만 확인): map `supabase/migrations/202610020100_my_reports.sql:217–223`의 `private.my_reports_matches()`는 정규화 차량 문자열에 `strpos(..., p_query)>0`인 문자 그대로 부분 포함 검색이다. **정확 일치 문제는 없지만 4~5자 지원에는 서버 변경이 필요하다.** 정본 `contracts/my-reports/types.ts:20`의 `vehicle_min:6`을 4로 변경하면 이를 사용하는 `server/myReports/handler.ts:97–99`의 Edge 검증이 따라 바뀐다. DB `private.my_reports_check_query()`(같은 SQL 파일 `:227–233`)의 `between 6 and 64`도 새 마이그레이션으로 4~64로 변경해야 한다. Edge와 DB 양쪽 적용이 필요하며 한쪽만 바꾸면 계속 오류다.
- cloud 후속 계약 영향: search와 numbers의 차량 길이 허용 범위를 확장하는 변경이고 DTO/커서/본인 범위·인증은 바꿀 필요 없다. 정본 README §2·HANDOFF, `tests/integration/my-reports-sql.test.ts:200–208`의 5자 거부 시험 및 3/4 경계·부분 번호·소유자 격리·numbers 시험을 갱신하고 MANIFEST 재생성 후 공식 sync 스크립트로 확장 계약 사본을 동기화해야 한다. 이번에는 다른 저장소·계약 사본을 수정하지 않았다. 확장은 4~5자도 POST하고 구 cloud가 `400 QUERY_LENGTH`를 반환하면 고정된 지원 제한 안내를 표시한다. 실제 성공 응답이 0건일 때만 기존 “이 차량으로 내 신고가 없습니다.”를 표시한다.
- 변경 파일: `content.js`, `src/myReportsClient.js`, `src/background.js`, `shared-ui.js`, `CLAUDE.md`, `README.md`, 이 이력, `tests/content-auto-open.test.mjs`(신규), `tests/backend-worker.test.mjs`, `tests/my-reports-client.test.mjs`, `tests/selfhost-client.test.mjs`, `tests/extension-browser.test.mjs`.
- 검증: 신규 content 순수 시험 **8/8**, worker 순수/mock 시험 **26/26** 통과(신규 4글자 cloud 오류/성공·flight/cache, selfhost 검증 경로 포함). `npm run test:contracts` 2개 파일 통과, `npm run build` 통과(cloud 공개 설정 없는 로컬 빌드), `git diff --check` 통과. 순수 시험은 3/4 정규화 경계·0건·차량번호 없음 체크/해제·X 뒤 같은 값 유지/변경 재표시·주소 text/value/input/change/silent 대입·hash/노드 교체·IME·늦은 응답 폐기를 확인한다.
- 전체 `npm test`는 **14개 파일 중 10개 통과, 4개 실패**로 전체 통과가 아니다. 브라우저 3개 파일(`extension-browser`, `fine-rate-browser`, `review-regressions`)은 Chrome `setsockopt: Operation not permitted`/SIGTRAP으로 **샌드박스 미실행**. `release-build`는 자식 프로세스 `spawnSync ... EPERM`으로 검증 불가(별도 직접 빌드는 통과). Opus의 샌드박스 밖 재검증이 남는다. 실행 로그는 `artifacts/auto-open/`의 `npm-test.log`, `content-test.log`, `worker-test.log`, `browser-launch.log`, `release-test.log`에 보존한다. 버전 변경·커밋·push·배포 없음. 운영 cloud/PC·실제 안전신문고 검증은 수행하지 않았다.

## 2026-10-13 — 1.2.3: 주소별 담당자 과태료처분율 표시

### 2026-10-13 — 주소별 담당자 과태료처분율 (sol/ext-fine-rate, 버전 변경 없음)

- `shared-ui.js`: cloud/selfhost 담당자 행에 수용률·과태료처분율을 소수 첫째 자리와 원래 분자/분모로 표시한다. 일부 수용과 확정 과태료 금액은 보조 줄에 유지하고, 기존 과태료 건수는 비율의 분자로 함께 표시한다. 실제 0건/양수 분모는 `0.0%`, 분모 0·집계 미제공은 `—`다.
- cloud: `status.accepted / total`, `disposition.fine / total`. 해당 주소·기관·담당자의 고유 완료 신고 전체(결과 미상 포함)를 분모로 유지하며 페이지 길이·확정 금액 건수를 사용하지 않는다. 금액 없는 과태료도 포함한다. 기존 계약과 DTO에 필요한 필드가 이미 있어 계약 사본·API·DB는 변경하지 않았다.
- selfhost: 기존 `searchDto` 담당자 합계에 `fine_count`를 추가했다. PC `services/report_policy.py`의 `has_fine`과 동일하게 `범칙금_과태료`에서 투영된 `selfhost_disposition`의 “과태료” 포함 여부만 판정하며 본문·금액·상태로 추정하지 않는다. 기존 `person.total`(처리중 포함)을 유지하고 기관이 다른 동명이인은 기존 키로 구분한다. 담당자별 추가 요청은 없다.
- `ui-components.css`: 비율은 좁은 폭에서 줄바꿈하고 담당자 총건수는 한 줄을 유지한다. `README.md`에 두 모드의 모집단·분모·0/미제공 의미를 설명했다.
- 착수 확인(코드/로컬 git): 미커밋 변경 없음, `HEAD = dev = main = 6687012`, 브랜치 `sol/ext-fine-rate`. 확장 `CLAUDE.md`, 공통 요구사항의 착수 조건·3절·확장 완료 기준, PC 판정/검색 경로, cloud 계약 정의를 읽었다. 원격 최신 커밋을 fetch한 결과로 주장하지 않는다.
- 실행 검증: 변경 전 `npm test` 87/87건, 최종 변경 후 PTY에서 `npm test` 96/96건(기존 87 + 신규 9, 실패·skip 0). 신규 순수 시험 5건은 cloud/selfhost 분모 유지, 0/미제공, 금액 건수와 처분 건수 차이, 금액 없음, 일부 수용 제외, 처리중 포함, 동명이인, 반올림을 확인했다. 신규 Playwright 시험 4건은 두 모드의 364px 라이트/다크, 긴 이름·큰 건수, 신고/담당자 더 보기(cloud), 캐시 재열기·TTL·주소 변경·DATA_INVALIDATED와 요청 수를 확인했다. 최종 출력은 `artifacts/fine-rate/npm-test-pty-final.log`에 보존했다.
- `npm run test:contracts` 종료 코드 0(해당 별도 실행의 runner는 2개 파일 단위로 보고; 전체 `npm test`에서는 계약 관련 개별 시험 12건 확인), `npm run build` 통과(로컬 공개 cloud 설정 없는 빌드). `git diff --check` 통과. 일부 비PTY/직접 실행에서는 실행 환경의 Chrome `setsockopt: Operation not permitted`/SIGTRAP 및 `spawnSync EPERM`으로 실패했으며, 별도 로그를 `artifacts/fine-rate/sandbox-*.log`와 `browser-direct.log`에 보존했다. 최종 통과 결과와 구분한다.
- 캡처: 실제 `content.js` 주소 패널 + mock runtime/합성 DTO로 `artifacts/fine-rate/{cloud,selfhost}-364-{light,dark}.png` 4장 생성·시각 확인. 절대 경로는 `~/projects/worktree/ext-fine/artifacts/fine-rate/`다. 요청된 `~/projects/worktree/ext-fine-shots/`는 세션 쓰기 허용 범위 밖이라 이 작업 폴더 안에 저장했다. 산출물은 기존 `artifacts/` ignore 규칙을 따른다.
- 미실행: 설치한 확장의 `test:backend-browser`/`test:action-popup`, 실제 안전신문고·카카오 로그인·운영 cloud/PC 실데이터, 운영 반영. 코드 검토·mock 브라우저 검증을 실서버 실행 검증으로 보고하지 않는다. 버전 변경·커밋·push·배포 없음.

## 2026-10-13 — 1.2.2: 주소·차량 신고 내역 창 개선

### 2026-10-13 — GitHub Release 본문 자동 적용

- 릴리스 본문에 기존 버전·커밋·ZIP 설치 안내와 해당 버전의 `docs/releases/v<버전>.md`를 적용하고 자동 생성 노트를 끄며, 노트 파일이 없으면 Release 생성 전에 오류로 중단한다(dev 빌드 제외).

### 2026-10-13 — 주소·차량 패널 동시 표시, 내용 크기, 0건 간결화 (dev, 버전 변경 없음)

실제 신고서 작성 화면 스크린샷 기준 사용자 보고 2건을 고쳤다.

- `refreshVisibility()`가 차량 패널이 열리면 주소 패널을 강제로 숨기던 상호 배타 로직(`|| states.vehicle.open`)을
  제거했다. 두 패널은 이제 동시에 열려 있을 수 있다.
- 바깥 클릭으로 패널을 닫는 `pointerdown` 처리기도 함께 고쳤다 — 기존에는 차량 입력칸을 클릭하는 것 자체가 열려 있던
  주소 패널 입장에서 "바깥 클릭"으로 잡혀 패널이 닫혔다(반대도 마찬가지). 이제 두 추적 입력칸(#VHRNO/#add1)과 두 패널
  중 하나라도 클릭 경로에 있으면 아무 것도 닫지 않고, 정말 그 넷 모두의 바깥을 클릭했을 때만 열린 패널을 닫는다.
- `position()`을 다시 썼다: 주소 700×고정, 차량 640×520 고정 박스 대신 내용 높이에 맞추고(`max-height`만 주고
  `height`는 쓰지 않음, 내부는 grid의 `minmax(0,1fr)` 행 + 기존 `.sr-panel-content{overflow-y:auto}` 단일 스크롤
  로 자연히 해결) 화면을 넘으면 그 안에서만 스크롤한다. 폭도 줄였다 — 주소 364px, 차량 420px(둘 다 결과 보고 조정).
- 두 패널이 겹칠 수 있는 자리면: 먼저 차량 패널을 주소 패널 왼쪽으로 밀거나 폭을 줄여 피하고, 그래도 자리가 없으면
  주소 패널을 헤더만 남기고 접는다(폭도 220px로 함께 줄여 가로 공간도 돌려준다). 접힌 패널 헤더의 새 버튼
  (`data-action="toggle-collapse"`, 아이콘 `chevronUp`/`chevronDown`)으로 사용자가 언제든 펴고 다시 접을 수 있다
  (자동 접힘은 상태를 건드리지 않고, 사용자가 직접 펴면 그 뒤로는 공간이 부족해도 자동으로 다시 접지 않는다 — 대신
  차량 패널 쪽을 가능한 만큼 더 줄여서 완전히 가리는 것만은 피한다). 닫기(dismiss)는 패널별로 그대로 유지되고,
  닫았다 다시 열면 접힘 상태는 초기화된다.
- 조회 결과가 총 0건이면 처리 결과/처분 타일, 담당자 목록, 빈 신고 목록 상자 대신 "이 주소로 내 신고가
  없습니다."/"이 차량으로 내 신고가 없습니다." 한 줄만 보여준다. 이 분기는 `content.js`의 `render()` 안에서만
  처리했고, `shared-ui.js`의 `summary()`/`records()`는 건드리지 않아 팝업·옵션 화면은 그대로다(결과가 있을 때의
  표시도 그대로).
- 패널 밀도를 한 단계 줄였다 — 글자 크기(본문 14→13px, 보조 13→12px, 제목 16→15px), 줄 간격, 헤더·섹션·타일·카드
  패딩, 버튼/뱃지 높이를 전반적으로 좁혔다(본문 최소 12px 유지). 이 조정은 `content.js`가 패널마다 여는 closed
  ShadowRoot 안에 직접 넣는 `<style>`(기존에도 있던, 패널 전용 오버라이드 블록)에만 추가했다 — `ui-tokens.css`/
  `ui-components.css` 원본은 바꾸지 않았으므로 같은 파일을 light DOM에서 그대로 쓰는 popup.html/options.html의
  크기·밀도는 전혀 바뀌지 않는다.
- 시험: `tests/extension-browser.test.mjs`에 새 시나리오 3건 추가 — 1366/1920px에서 두 패널 동시 표시(겹침 없음,
  화면 안에 들어옴), 600px 좁은 화면에서 주소 패널이 접혀서 차량 패널과 겹치지 않고 접기 버튼으로 다시 펼 수 있음,
  주소·차량 모두 0건일 때 타일/담당자 섹션/목록 상자가 하나도 없이 한 줄 안내만 뜸. 기존 시험 중 고정 크기·상호
  숨김을 단정한 것은 없어 수정은 불필요했다(모두 그대로 통과).
- 검증: `npm test` 87건(기존 84 + 신규 3) 통과, `npm run test:contracts` 12건 통과, `npm run build` 통과.
  `SR_CHROMIUM_PATH=/usr/bin/google-chrome npm run test:action-popup`은 이 변경과 무관하게 수정 전 원본 레포
  (`~/projects/safetyreport-chromeextension`)에서도 동일하게 `serviceworker` 타임아웃으로 실패해
  로컬 환경 제약으로 보고 실행하지 않았다(미실행). 빌드한 확장을 mock 페이지(`tests/fixture.html`)에 띄운
  Playwright(Google Chrome, `/usr/bin/google-chrome`) 스크린샷을 1366/1920px × 라이트/다크 × 데이터 있음/0건
  조합 8장과 600px 접힘 시나리오 2장, 총 10장을 `~/projects/worktree/ext-panels-shots/`에 저장했다.
  커밋·push·VERSION/manifest 버전 변경 없음.

## 2026-10-13 — 1.2.1: 팝업·연결 상태·화면 개선

### 2026-10-13 — 릴리스 검수 P2 결함 4건 수정

- `TEST_SERVER`가 성공한 뒤 저장소 정리 중 모드·서버가 바뀌면 이전 결과를 `STALE_SESSION`으로 폐기한다. 시작 당시 서버 identity와 요청 세대를 유지하고 캐시 저장 전 비동기 경계마다 재검증하여 다른 모드/서버의 연결 성공 캐시를 만들지 않는다.
- `STATUS` 요청 공유 조건에 세대를 포함한다. `cloud → selfhost → cloud` 왕복 후에는 새 세션을 조회하고, 이전 요청의 완료가 새 요청의 flight를 지우지 않는다.
- 설정 화면이 `STATUS_CHANGED`와 `srStatusCache` 변경을 받아 연결 실패·복구를 반영한다. 연결 상태 갱신은 입력 편집값과 진행 중/완료된 서버·클라우드 테스트를 보존하며, 진행 중인 설정 로딩과 겹쳐도 저장된 서버 입력값을 누락하지 않는다.
- `cws-publish`가 `build`와 `release` 모두의 성공에 의존하도록 변경했다. 기존 태그가 다른 커밋을 가리켜 release가 실패하면 스토어 업로드·검토 제출도 실행하지 않는다.
- 회귀 시험: 검수 결함 재현 8건은 수정 전 모두 실패·수정 후 모두 통과. 설정 로딩과 상태 알림의 교차 시험 1건도 추가했다. workflow 시험은 실제 태그 검사 셸을 가짜 git 응답(태그 없음/같은 커밋/충돌)으로 실행하며 원격 게시를 수행하지 않는다.
- 검증: `npm test` 84건, `npm run test:contracts` 12건, `npm run build` 통과. 로컬 기본 빌드는 공개 클라우드 설정 미주입 상태이며, 전체 시험의 release-build fixture에서 공개 테스트 설정을 넣은 빌드·패키징도 검증한다. 운영 로그인·GitHub Actions 원격 실행·실제 스토어 제출은 수행하지 않았다. 커밋·push·VERSION/manifest 버전 변경 없음.

### 2026-10-13 — Chrome Web Store 자동 업로드·검토 제출 workflow 추가 (브랜치 sonnet/cws-upload)

`.github/workflows/build.yml`에 비밀값을 받지 않는 기존 `build`(self-hosted) job 과 분리된
`cws-publish`(`ubuntu-latest`, `environment: cws`, main 에서 실행된 `workflow_dispatch`에서만) job 을
추가했다. `release`(GitHub Release) job 과 마찬가지로 `build`가 테스트·계약 테스트·빌드·패키징까지 거친
ZIP artifact 를 받는다. push·릴리스·VERSION 변경 없음 — 워크플로·스크립트만 추가.

- `scripts/cws-auth.mjs`: 서비스 계정 JSON(`secrets.CWS_SERVICE_ACCOUNT_JSON`)으로 RS256 JWT를 만들어
  `https://oauth2.googleapis.com/token`(scope `https://www.googleapis.com/auth/chromewebstore`)과
  직접 교환해 access_token 을 받는다. 외부 action 을 쓰지 않고 Node 내장 `crypto`/`fetch`만 쓴다.
- `scripts/cws-client.mjs`: Chrome Web Store API v2 호출 — `POST .../upload/v2/publishers/{id}/items/{id}:upload`
  (zip 바이트를 그대로 본문으로), `GET .../v2/.../items/{id}:fetchStatus`(업로드 처리 상태 폴링, 시간 제한),
  `POST .../v2/.../items/{id}:publish`(검토 제출, 기본값은 `publishType` 기본값 DEFAULT_PUBLISH — 승인되면
  자동 게시, `skipReview`는 켜지 않음). 엔드포인트·필드명은 공식 문서(`developer.chrome.com/docs/webstore/using-api`,
  `/service-accounts`, `/api/reference/rest`)와 실제 discovery 문서(`$discovery/rest?version=v2`)로 확인했다.
- `scripts/cws-publish.mjs`: 위 둘을 묶는 CLI(`node scripts/cws-publish.mjs <zip 경로>`, 필요 환경변수
  `CWS_SERVICE_ACCOUNT_JSON`/`CWS_PUBLISHER_ID`/`CWS_EXTENSION_ID`). 발급받은 토큰은 받는 즉시
  `::add-mask::`로 로그에서 가린다. Chrome Web Store API 오류 응답은 상태코드·본문을 그대로 노출한다
  (토큰 제외) — 같은 버전을 다시 올리는 등의 오류 메시지를 가리거나 바꾸지 않는다.
- Chrome Web Store API v2 에는 버전별 "새 소식"(release notes) 입력 필드가 없다(discovery 문서의
  `PublishItemRequest`/업로드 요청 스키마 확인) — 그래서 모바일(Play)과 달리 출시 노트 생성·업로드를
  추가하지 않았다. 설명(description) 문구도 바꾸지 않았다.
- 단위 시험(가짜 RSA 키·가짜 fetch, 실제 네트워크 없음): `tests/cws-auth.test.mjs`(JWT 헤더·claim·서명
  검증, 토큰 교환 성공/실패), `tests/cws-client.test.mjs`(URL·헤더·본문 구성, 오류 전달, fetchStatus
  폴링의 성공/실패/시간초과), `tests/cws-publish.test.mjs`(CLI 전체 흐름 — 업로드 즉시 성공/폴링 뒤 성공/
  업로드 실패 시 publish 미호출/필수 환경값 누락/JSON 파싱 오류). 모두 `tests/*.test.mjs` 로 `npm test`에
  자동 포함됨.
- 검증: `npm test` 75건(기존 57건 + 신규 18건) 통과, `npm run test:contracts` 12건 통과,
  `SR_SUPABASE_URL`/`SR_SUPABASE_PUBLISHABLE_KEY` 고정값으로 `npm run build` 통과.
  `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/build.yml` —
  기존에도 있던 self-hosted 커스텀 라벨("235") 경고 2건만 남고(수정 전 원본에도 동일 — `build`/`release`
  job) 새로 추가한 `cws-publish` job 에는 오류 없음.

---

### 2026-10-12 — 팝업 즉시 표시 + 안전신문고 사이트 적용 범위 보정

- 확장 아이콘을 눌러 팝업을 열 때마다 서버 연결을 처음부터 다시 확인하느라 화면이 잠깐씩 막히던 문제를 고쳤습니다. 이제 팝업을 열면 마지막으로 확인된 연결 상태를 바로 보여주고, 실제 확인은 화면 뒤에서 필요할 때만(설정을 바꾼 직후, 이전 확인이 실패한 뒤, 또는 시간이 꽤 지났을 때) 다시 하며 결과가 바뀐 경우에만 화면을 새로 고칩니다. 팝업의 새로고침 버튼을 누르면 예전처럼 그 자리에서 실시간으로 다시 확인합니다.
- 서버가 끊기거나 지원하지 않는 버전으로 바뀐 것을 백그라운드 확인이 먼저 알아채면, 다음에 팝업을 열 때까지 기다리지 않고 바로 반영합니다.
- 실제 안전신문고 사이트는 `www.safetyreport.go.kr`뿐 아니라 `www`가 없는 `safetyreport.go.kr` 주소에서도 같은 화면을 보여줍니다. 지금까지는 이 주소에서 확장 패널이 뜨지 않았는데, 이제 두 주소 모두에서 뜨도록 적용 범위를 넓혔습니다. 기존 `www` 주소의 동작은 그대로입니다.
- 검증: `npm test` 57건, `npm run test:contracts` 12건, `npm run build`, `SR_CHROMIUM_PATH=.../chromium-1243/chrome-linux64/chrome npm run test:backend-browser`(팝업 재오픈이 느린 서버 응답을 기다리지 않고 즉시 표시되는지, 새로고침 버튼은 여전히 실시간으로 확인하는지 포함), `npm run test:action-popup` 모두 통과. `git log`/`VERSION`/릴리스는 변경하지 않았다.

---

## 2026-10-12 — 1.2.0: 5분류·화면 개선

- 제품 버전 1.2.0(`VERSION`, `manifest.json`). 안전신고·생활불편을 포함한 5분류와 차량·주소 패널, 팝업·옵션 화면 개선을 dev/main 에 통합했다.
- 빌드 워크플로가 GitHub Variables `LOCAL_SUPABASE_URL`·`LOCAL_SUPABASE_PUBLISHABLE_KEY`(셀프호스트 커뮤니티 서버)를 읽는다 — 다른 레포와 같은 이름. 이전 `SR_*` 변수(클라우드)는 더 쓰지 않는다.
- 검증: npm test 54건과 npm run test:contracts 12건 통과.

---

작업, 버그 수정, 세션 기록용 문서.

- 구조/운영 컨텍스트는 `CLAUDE.md`에 유지
- 2026-05-06에 기존 `CLAUDE.md`의 작업 로그를 이 파일로 이관

---

## 2026-10-11 · 신고 5분류 반영과 패널·팝업·옵션 디자인 정리

- 신고 분류가 traffic/parking/other 3분류에서 traffic(교통위반)·parking(주정차위반)·safety(안전신고)·living(생활불편)·other(기타) 5분류로 바뀐 map 정본 my-reports 계약을 `python3 scripts/integration/sync_contract_copy.py --contract my-reports --to <이 레포>`로 다시 받았다. `contracts/my-reports/` 사본은 직접 고치지 않았다.
- `src/myReportsClient.js`의 `summaryDto`가 traffic/parking/other 세 필드는 그대로 필수로 요구하고, safety/living은 있으면 그대로 통과시키되 없어도(구버전 서버) 실패시키지 않는다. 신고 행의 `category`는 이미 임의 문자열을 허용하던 그대로다.
- `src/selfhostClient.js`가 매 실제 요청에 `X-SR-Taxonomy: 5` 헤더를 추가했다. PC 서버가 이 헤더를 모르면(구버전) safety/living을 other로 접어 돌려주지만 통신 자체는 그대로 동작한다. 헤더 전송과 구버전 서버 호환을 검사하는 테스트를 추가했다.
- `shared-ui.js`에 5분류 한글 라벨을 추가하고, 신고 카드 첫 줄에 작은 분류 칩을 붙였다. category가 없는 행(셀프호스팅 응답 등)은 칩을 만들지 않는다(없는 값을 꾸미지 않는 기존 원칙 유지).
- 사용자 피드백("디자인이 깔끔해진 건 좋은데 백지에 글만 나열된 느낌이다")에 따라 차량·주소 패널, 팝업, 옵션 페이지를 다시 다듬었다. `shared-ui.js`에 장식용 inline SVG 아이콘 helper 하나를 추가했다(외부 폰트·CDN 없음, `aria-hidden`). 패널 헤더는 차량/주소 아이콘 뱃지 + 제목 + 건수 알약으로, 차량 query는 번호판 뱃지로, 주소 query는 핀 아이콘 + 말줄임(title 툴팁)으로 바꿨다.
- 처리 결과·처분 요약을 얇은 분포 막대 + 점·건수 범례가 있는 "타일" 카드로 바꿨다(합계가 0이면 막대 없이 범례만 — 없는 값을 0으로 꾸미지 않는 기존 규칙 유지). 신고 카드는 결과 톤의 왼쪽 악센트 선, 번호판 뱃지·분류 칩·결과 칩·처분 칩 한 줄, 날짜·별점 아이콘이 있는 메타 줄, 건물 아이콘의 담당기관 줄, 핀 아이콘의 주소 줄로 다시 짰다.
- 팝업·옵션 헤더에 앱 마크 뱃지·모드 뱃지(셀프호스팅/클라우드)·연결 상태 점을 추가하고, 옵션의 각 섹션 제목과 저장·연결 테스트·로그아웃·팝업의 크롤링 시작/중지 버튼에 아이콘을 붙였다. `.sr-record-key`, `.sr-record-agency`(14px 유지), `.sr-plain-count`, `.sr-total strong` 등 기존 테스트가 참조하는 DOM 클래스·id는 그대로 유지했다.
- 라이트·다크 모두 기존 PC 토큰만 사용했다. 작은 글자(11px) 모드 뱃지(셀프호스팅) 텍스트는 라이트 테마에서 기존 `--sr-primary`가 4.5:1을 넘지 못해(3.93:1) 텍스트 전용으로 더 진한 파랑을 추가했다(배경·테두리는 토큰 그대로, 다크는 기존 `--sr-primary` 유지로 충분).

검증:
- `npm test`: 54개 통과(기존 52개 + 5분류 계약 테스트 1개 + selfhost 헤더 테스트 1개).
- `npm run test:contracts`: 12개 통과.
- `npm run build` 통과.
- `SR_CHROMIUM_PATH=.../chromium-1243/chrome-linux64/chrome npm run test:backend-browser`: 실제 unpacked 확장 + 실제 service worker/content script + closed Shadow DOM + 로컬 mock 서버로 통과(요청 99건). 라이트/다크 옵션·팝업, HTTP 차량 패널, 다크 주소 패널을 캡처했다.
- `SR_CHROMIUM_PATH=... npm run test:action-popup`: 460×510, footer 509, 본문 가로 overflow 없음.
- 실제 my-reports-v1 fixture(5분류 포함 실제 응답)로 차량·주소 패널과 팝업(셀프호스팅/클라우드 양쪽)의 라이트·다크 캡처를 추가로 떴다. 새 디자인은 `artifacts/design-2026-10-11/`, 이전 UI 비교본은 같은 폴더의 `before/`에 두었다(둘 다 `.gitignore`의 `artifacts/` 범위).
- 분류 칩·모드 뱃지·범례 텍스트의 라이트/다크 대비를 직접 계산해 모두 4.5:1 이상을 확인했다. 기존 `sr-badge` 6종 톤(결과·처분)의 자동 대비 테스트는 그대로 통과한다.

실제 카카오 OAuth·운영 Supabase/PC 서버·실제 Chrome 웹 스토어 설치 화면은 검증하지 않았으며 mock/Chromium 결과와 구분한다. 다른 저장소·운영 설정·배포·스토어 제출·`VERSION`은 변경하지 않았다.

---

## 2026-10-03 · main 수동 릴리스와 dev artifact 빌드 분리

- safetyreport 빌드·릴리스 흐름을 참고해 `.github/workflows/build.yml`의 main push 트리거를 제거했다. dev/main의 `workflow_dispatch`만 빌드하며 다른 브랜치·태그는 실행 대상에서 제외한다.
- 빌드 작업은 읽기 권한으로 테스트·계약 검사·공개 설정 빌드·ZIP 패키징을 실행하고, 브랜치·버전·실행 ID·재실행 번호가 포함된 artifact를 1일 보관한다. dev는 태그·Release를 생성하지 않으며 기존 릴리스 태그에 영향을 받지 않는다.
- main 전용 릴리스 작업에만 쓰기 권한을 부여했다. 검증된 artifact를 내려받아 실행 커밋의 `v<VERSION>` 태그·Release·ZIP 첨부·자동 릴리스 노트를 생성한다. 다른 커밋의 기존 태그는 거부하고 같은 브랜치의 실행은 직렬화한다. Release 첨부 ZIP은 artifact의 1일 보관 기간과 별도로 유지한다.
- README·CLAUDE의 실행 방법과 권한·보관 안내를 갱신했다. VERSION과 제품 코드는 변경하지 않았다.
- 검증: CI와 같은 Chromium 140/CHROME_PATH로 `npm test` 52개, 계약 테스트 10개 통과. configured 빌드·ZIP 통합 검사도 포함한다. actionlint 1.7.12 통과(사용자 정의 `235` 라벨 진단만 제외). 모든 run step의 bash 문법, 이벤트·브랜치별 실행 조건, 권한·보관 기간·릴리스 설정, dev/main 메타데이터를 검사했고 임시 Git 저장소에서 태그 없음·동일 커밋·annotated tag·다른 커밋 충돌을 실행 검증했다.
- 실제 GitHub Actions 실행·원격 push·태그 생성·Release 게시·스토어 제출은 수행하지 않았다.

---

## 2026-10-03 · 1.1.0 제품 버전 표기 확정 및 dev 병합

- 사용자 지시에 따라 `VERSION`, source manifest, 현재 구조 문서의 제품 버전을 1.1.0으로 통일했다. 아래 작업 기록의 1.2.0~1.2.2는 미배포 로컬 작업 당시의 임시 표기이며 최종 배포 버전이 아니다. 셀프호스팅·클라우드 구현, 수정 사항과 빌드·릴리스 workflow는 보존한다.
- origin/dev를 fetch하여 로컬 dev와 동일한 `b0127dc`임을 확인했다. 버전 정정 커밋과 기존 작업 커밋을 로컬 dev에 병합하고 병합된 feature 브랜치를 삭제한다. 추가 worktree는 없으며 현재 저장소 폴더와 브라우저 검증 기록은 유지한다. 원격 push·Release 실행·스토어 제출은 하지 않는다.
- 검증: `npm test` 52개·계약 테스트 10개 통과. 기본 selfhost 빌드 후 VERSION/source/build manifest가 모두 1.1.0임을 확인했다. 별도 unpacked Chromium의 실제 action popup 검사도 460×510·footer 509·가로 overflow 없음으로 통과했다. 클라우드 mock 공개 설정의 빌드·ZIP 검사는 통합 테스트로 검증했으며 실제 운영 로그인을 수행하지 않았다.

---

## 2026-10-03 · VERSION 기반 GitHub 빌드·릴리스 workflow

- `.github/workflows/build.yml`을 `main` push 또는 dev/main 수동 실행의 빌드·릴리스 workflow로 갱신했다. safetyreport의 기존 흐름을 참고했으며 `[self-hosted, Linux, X64, "235"]` 러너만 사용한다. GitHub API 읽기로 확장 저장소에도 `235` 라벨 러너가 등록되어 있음을 확인했고 러너 서비스·다른 저장소는 변경하지 않았다.
- `VERSION`을 검증해 빌드 manifest·`v<VERSION>` 태그·버전별 ZIP을 맞춘다. 빌드는 실행 커밋 SHA를 checkout하고, 기존 태그가 다른 커밋을 가리키면 중단한다. 같은 커밋 재실행의 릴리스 자산 업로드를 허용하고 릴리스 workflow의 동시 실행을 제한한다.
- GitHub Variables의 `SR_SUPABASE_URL`, `SR_SUPABASE_PUBLISHABLE_KEY`를 필수로 확인하고 빌드에 주입한다. Node 22·프로젝트에 고정된 Playwright Chromium을 준비해 테스트와 계약 검사를 실행한 후 정확한 버전 ZIP만 artifact와 GitHub Release에 올린다. 브라우저 준비는 시스템 패키지를 설치하지 않으며 공용 캐시의 다른 브라우저를 자동 정리하지 않도록 설정했다.
- 패키징은 VERSION과 다른 오래된 빌드를 거부한다. 기존 ZIP을 먼저 제거하여 같은 이름으로 다시 패키징할 때 삭제된 파일이 남지 않게 했다. 공개 설정 없는 로컬 selfhost 빌드는 계속 허용하며 릴리스 패키징은 거부한다. 제품 버전은 1.2.2를 유지한다.
- 검증: `npm test` 52개·계약 테스트 10개 통과. 실제 configured 빌드/ZIP 통합 검사는 source manifest와 다른 VERSION 적용, 번들의 mock 공개 설정과 정확한 host permission, ZIP 루트 manifest, 삭제 파일 미포함, 오래된 버전·미설정 빌드 거부를 확인했다. CI와 같은 Chromium 140.0.7339.186 및 CHROME_PATH로 52개 테스트도 통과했다.
- actionlint 1.7.12 통과(사용자 정의 `235` 라벨 진단만 제외). 모든 run step의 bash 문법, VERSION outputs, 태그 없음·동일/다른 커밋·annotated tag의 충돌 검사를 임시 저장소에서 실행하여 통과했다. README·CLAUDE에 실행·설치·러너 준비 방법을 기록했다.
- 실제 GitHub Actions 실행·태그 생성·Release 게시·push·스토어 제출은 하지 않았다. workflow와 스크립트만 로컬 커밋으로 정리한다.

---

## 2026-10-03 · 1.2.2 안전신문고 HTTP/HTTPS 페이지 범위와 클라우드 접근 권한 확인

- 기존 HTTPS에 더해 `http://www.safetyreport.go.kr/*`를 content script와 Shadow DOM 스타일 WAR의 정확한 주입 범위에 추가했다. worker는 같은 정확한 HTTP/HTTPS www 호스트의 최상위 페이지·확장 ID만 content 역할로 허용한다. content에는 조회/번호/상태만 허용하며 설정·로그인·크롤링 제어는 계속 거부한다.
- Supabase `host_permissions`는 기존 빌드 로직이 프로젝트 HTTPS origin 하나를 자동 추가함을 확인했다. 등록된 실제 GitHub 공개 설정으로 임시 빌드하고 unpacked Chromium에서 `chrome.permissions.contains`가 true임을 확인했다. 설정 값은 출력하지 않았으며 cloud 네트워크 요청은 0건이었다. 기존 로컬 build와 운영 설정은 변경하지 않는 임시 검증이었다.
- `npm test`: 50개 통과. HTTP/HTTPS에서 두 백엔드 조회, 비밀키/제어 접근 거부, 위장 도메인·다른 scheme·다른 포트·하위 frame·타 확장 ID 거부 및 manifest 주입/스타일 범위 일치를 추가 검사했다.
- 계약 테스트 10개, 기본 빌드, 실제 action popup 경계 검사 통과. 기존 PC/map 계약 사본·전체 권한 grant·CSP는 변경하지 않았다.
- 별도 Chromium 153.0.8010.12 + 로컬 mock: 실제 HTTP 문서 URL을 유지한 상태에서 closed Shadow DOM 자동 주입·조회·14px 스타일 적용을 확인했고 기존 HTTPS 흐름·복사·노드 교체·모드별 통신·재시작도 통과했다. 결과에 `httpAndHttpsContentScripts`, `httpShadowStyles`를 기록했다.
- 실제 운영 페이지의 로그인/입력 흐름과 카카오 OAuth·운영 API 호출·권한 다이얼로그는 별도 검증이다. 로컬 커밋만 작성하며 push·배포 없음.

---

## 2026-10-03 · GitHub 빌드의 Supabase 공개키 변수 참조 수정

- GitHub 저장소 Variables에는 `SR_SUPABASE_URL`, `SR_SUPABASE_PUBLISHABLE_KEY`가 등록되어 있으나 workflow가 공개키를 `vars.PUBLISHABLE_KEY`로 참조하던 오류를 수정했다. 이름 확인과 읽기만 수행했으며 GitHub 설정은 변경하지 않았다.
- Actions 빌드는 두 공개 설정을 번들에 포함한다. 로컬 빌드는 GitHub Variables를 자동으로 읽지 않는다는 차이를 README에 명시했다.
- 등록된 실제 GitHub Variables를 출력하지 않고 임시 디렉터리의 빌드 환경에 전달하여 빌드 성공·번들의 두 값 포함·정확한 Supabase host permission을 확인했다. mock 값 빌드도 통과했다. 임시 파일은 제거하고 기존 로컬 build는 보존했다.
- 카카오 로그인·운영 API 호출·실제 Actions 실행은 하지 않았다. 제품 코드는 변경하지 않아 제품 버전은 1.2.1을 유지한다. 로컬 커밋만 작성하며 push·배포 없음.

---

## 2026-10-03 · 1.2.1 최근 변경 검토의 버그·UI 개선

수정:
- 신고·담당자 동시 페이지 요청은 각각 현재 누적 목록에 병합한다. 목록별 중복 요청을 막고 실패 안내와 재시도 버튼을 유지한다.
- 차량·주소 패널 화면 데이터에 60초 유효기간을 적용한다. 같은 검색어를 다시 열 때 만료된 결과를 재조회하고, hash 이동 후 같은 DOM 노드의 현재 값을 다시 읽는다. 닫은 주소 패널은 주소 클릭/포커스로 다시 연다.
- 옵션 runtime/storage 알림을 묶어 외부 모드·계정·서버 변경을 반영하고 편집 중인 입력값을 보존한다. 선택된 모드를 빈 안내 항목으로 바꿀 수 없게 한다.
- URL·키·알림·확인 주기 수정과 모드 전환은 이전 입력값 테스트를 무효화한다. 권한 요청 전부터 작업을 식별해 늦은 권한 승인·테스트 응답도 적용하지 않는다.
- 저장 결과·저장된 서버 연결 상태·현재 입력값 테스트를 분리한다. 저장 후 실제 연결을 확인하고, URL·키를 정규화해도 저장 완료 안내를 유지한다. 로그인/로그아웃 실패는 별도 오류 영역에 유지한다.
- 알림이 허용된 selfhost 폴링은 실행 상태 전환과 별도로 `/crawl/done/ext` 완료 기록을 읽으며 done=true일 때만 완료 알림을 만든다. 알림 미사용·권한 없음·cloud에서는 소비하지 않는다. 시작/완료 알림 ID를 분리한다. 기존 서버의 마지막 기록을 읽고 제거하는 계약은 그대로이며 서버가 제공하지 않는 기기별 큐를 가정하지 않는다.
- 처리중 배지의 마지막 정상 확인 건수를 서버 origin·키 SHA-256 지문에 묶어 저장하고 worker/브라우저 재시작 때 복원한다. 복원 자체는 통신하지 않으며 cloud·다른 서버/키·차단·폴링 실패에는 이전 건수를 표시하지 않는다.
- selfhost 크롤링 상태·시작/중지 메뉴를 팝업 상단으로 옮겨 최대 200개 최근 답변 앞에서 접근할 수 있게 한다. 디자인 토큰·closed Shadow DOM·원본 이벤트 전파와 모드별 통신 분리는 유지한다.

검증:
- `npm test`: 48개 통과. 추가 회귀 14개는 동시 페이지 응답 순서 양쪽·중복 클릭, 화면 캐시 만료, 같은 노드의 페이지 이동·주소 재열기, 모드 동기화·편집 보존·빈 선택, 늦은 테스트/권한 응답·모드 왕복·중간 화면 없는 외부 왕복, 같은 계정 토큰 갱신과 계정 변경 구분, 저장/연결 분리, 로그인/로그아웃 오류 유지, 200건 앞 크롤링 메뉴, 짧은 완료 기록 소비·중복 방지·비활성 미소비, 배지 복원 범위·실패를 검사한다.
- `npm run test:contracts`: 10개 통과. PC/map 정본 계약 사본은 변경하지 않았다.
- `npm run build`: 1.2.1 기본 selfhost 빌드 통과. cloud 공개 설정 없는 빌드를 운영 cloud 검증으로 부르지 않는다.
- 별도 unpacked Chromium 153.0.8010.12 + 로컬 mock 서버: 옵션 두 탭 모드 동기화, closed Shadow DOM·같은 주소 노드 hash 이동, 실제 alarm dispatch의 폴링 사이 완료 알림, worker CDP 중단 및 브라우저 재시작 뒤 배지 복원 통과. 기존 설치/마이그레이션·크롤링 제어·복사·입력 교체·focus·모드별 통신·버전/인증/오프라인 검사도 통과.
- 실제 action popup 경계 검사 통과: 460×510, footer 509, 본문 가로 overflow 없음. 라이트/다크 옵션·팝업 캡처를 검수했다. 결과는 `artifacts/backend-browser/`.
- 실제 카카오 OAuth·운영 Supabase/PC 서버·실제 OS Alt-Tab·설치 권한 다이얼로그는 미검증이며 mock/SDK/Chromium 결과와 구분한다.

다른 저장소·운영 설정은 변경하지 않았으며 로컬 커밋만 작성한다. push·배포·스토어 제출 없음.

---

## 2026-10-03 · 1.2.0 셀프호스팅 / 클라우드 실제 백엔드 분리

최신 확장 dev `b0127dc`를 fast-forward한 뒤 `feat/backend-modes-20261003`에서 작업. 최초 미커밋 변경 없음. 로컬 구현·커밋이며 push·배포·스토어 제출 없음.

변경:
- 옵션 상단에 `backendMode: selfhost | cloud`와 명시 선택 대기를 추가. 과거 서버 주소·API 키·연결 테스트·알림·확인 주기를 복구하고 각 모드 설정을 따로 보존한다. 저장과 입력값 연결 테스트를 구분한다.
- worker adapter가 실제 PC REST와 Supabase my-reports POST를 분기한다. 차량·주소·요약·최근 답변·번호 복사·공식 원문/내 서버 상세·서버 관리·크롤링 제어·알림·배지를 복구/유지한다. 모드별 기능표는 README.
- selfhost 인증·동의는 서버가 결정하며 확장 Supabase 로그인은 불필요. cloud에는 서버 키·호환 헤더·크롤링 메뉴·폴링·처리중 배지를 보내거나 표시하지 않는다. 실패 시 다른 백엔드로 전환하지 않는다.
- explicit 선택 > legacy 단일 설정 추론, 양쪽 설정/신규 설치는 선택 UI. legacy sync 서버 설정을 TRUSTED_CONTEXTS local에 먼저 옮기고 비밀키 사본만 제거. worker·브라우저 재시작에도 선택 유지.
- 모드/서버/계정 변경 때 AbortController·세대 검증·backend/서버 origin 또는 Supabase 계정/조회 조건 캐시 폐기. SDK의 이전 refresh 재시도도 원래 client 세대에 묶어 빠른 모드 왕복 후 추가 통신을 막는다. 명시 로그아웃은 오프라인에서도 자기 local 세션을 제거한다.
- PC 정본 `contracts/selfhost-compat/README.md`, `vectors.json`을 바이트 복사. PC dev `a35b7d2` 기반 `fix/v3-user-reports-20261003` 작업 트리에 생성된 정본을 사용했다(당시 원격 dev에는 아직 없음). README SHA-256 `e316079f01cbcb2a2f4b37d0be732b198587b9c36ca7a5abe5b4cb9ded428a24`, vectors `c618527719c7a54790b051a632a2093e697499596742fe5028f94b149e85bd6f`. map my-reports 사본은 수정하지 않았다.
- 인증된 버전 probe의 실제 서버 major >=3 및 최상위 protocol 지원 필드를 매 실제 요청 전에 검사. 4자리/dev/product 1.x를 올바르게 처리. 연결 테스트는 실제 상태 API·동의 게이트까지 확인. 409 호환 거부는 알람을 중단하고 수동 연결 테스트로 재개. 기존 구현처럼 REST만 사용하며 WS/4406 경로는 없음.
- 필수 host permission은 Supabase origin 하나, selfhost는 optional HTTP/HTTPS 선언에서 입력 origin 하나만 요청. 알림도 선택 권한. CSP 변경 없음. DTO를 worker에서 투영하고 원문 오류는 코드 allowlist로만 전달한다.
- 기존 디자인 토큰·13~16px 글자·결과/처분 색상·closed Shadow DOM·원본 입력/클릭 전파 유지. worker 재시작은 열린 패널을 닫지 않고 캐시를 버려 재조회한다.

자동 검증:
- `npm test`: 34개 통과 (Node 22, 실제 Chrome UI fixture 테스트 포함).
- `npm run test:contracts`: 10개 통과. map MANIFEST, PC 계약 스냅샷 및 공유 벡터, 헤더/오류/DTO 검사.
- worker/adapter: 신규·legacy 서버만·cloud 세션만·양쪽·명시 모드·재시작, selfhost→cloud→selfhost의 늦은 응답·서버/계정 변경, 중복 poll/알림/배지, 업데이트 거부 지속 중단, 오프라인 로그아웃을 검사했다.
- 실제 Supabase JS SDK + mock HTTP로 만료 세션·모드 왕복 중 refresh를 검사. selfhost의 cloud 요청 0건, cloud의 자기 서버 요청 0건. 갱신을 중단한 뒤 SDK가 내부 재시도를 마칠 때까지 기다려 실제 추가 네트워크 0건과 토큰 보존을 확인했다.
- `npm run build`: 제품 1.2.0, 기본 selfhost 가능 / cloud 공개 설정 없는 빌드 통과.

별도 실제 브라우저 검증:
- `SR_CHROMIUM_PATH=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome npm run test:backend-browser`: Chromium 153.0.8010.12 unpacked 확장, 실제 service worker와 closed Shadow DOM content script, 로컬 mock 서버로 통과.
- 옵션·팝업·차량/주소 패널, 라이트/다크, 서버 키 마스킹, 실제 번호 복사, 서버 크롤링 시작/중지, 모드 변경 뒤 서버 요청 0건, node 교체·tab 전환·blur/focus·Alt-Tab 키 조합·클릭 버튼 release 뒤 패널 유지, 원래 페이지 click/input 이벤트 전달을 검사했다.
- 새 설치와 legacy/cloud/양쪽/명시 선택의 cold-start 마이그레이션을 각각 브라우저 프로필에 저장한 후 재시작해 확인. CDP로 worker를 실제 중단한 뒤 전역 marker 소멸 및 첫 검색 정상 유지를 확인. 서버 2.x·protocol 미지원·401·오프라인 안내를 구분했다.
- `npm run test:action-popup`: 실제 action popup 460px, 단일 스크롤·footer/viewport 경계 통과.
- 캡처와 결과는 `artifacts/backend-browser/`, 기존 cloud fixture 캡처는 `artifacts/ui-review/`. 이미지의 폰트·상태톤·마스킹·모드별 메뉴를 별도로 검수했다.

검증 한계:
- 실제 카카오 OAuth, 운영 Supabase/my-reports/PC 서버, 실데이터 A/B 권한, 로그인된 안전신문고 원문 링크의 실제 열람은 검증하지 않았다. SDK·mock·브라우저 통과와 구분한다.
- 실제 OS 창 전환 Alt-Tab은 headless 환경에서 미검증. 키 조합·실제 브라우저 tab 이동·blur/focus 회귀를 검사했다.
- 브라우저 테스트 사본 manifest에 해당 mock origin/알림만 미리 허용했다. 운영 설치의 Chrome 권한 허용 다이얼로그는 미검증.
- 다른 저장소 코드는 변경하지 않았다. 사용자 후속 지시로 PC 저장소에 `pull --ff-only`만 수행했으며 로컬 수정은 보존했다. 운영 설정은 변경하지 않았다.

---

## 2026-09-30 · my-reports-v1 계약으로 전환

- map 정본 계약 `contracts/my-reports/`(v1)를 사본으로 추가하고 MANIFEST 검사 테스트를 둔다.
- offset/limit/expected_version 초안 대신 서명 커서(`next_cursor`)로 목록·담당자·최근 3일·번호 페이지를 넘긴다. 담당자는 100명 제한 없이 `담당자 더 보기`.
- 번호 복사는 500개 페이지를 끝까지 모은 뒤에만 클립보드에 쓰고, 페이지 사이 자료 변경·불완전 목록·상한 초과는 복사하지 않는다.
- 요약은 v1 중첩 필드(status/disposition/fine_amount)와 서버 `accept_rate`를 쓰고 확정 금액이 없으면 0원이 아니라 “확인된 금액 없음”으로 표시.
- 원문 링크는 서버 `official_url`을 공식 접두사로 다시 확인해서만 사용. 팝업은 서버가 정한 최근 기간(`recent_start~recent_end`)을 표시.
- 오류: 401 refresh 1회, 403 접근 불가, 409/`INVALID_CURSOR` 첫 페이지부터 1회 재조회, 429 `Retry-After` 동안 요청 중단, 비계약 응답은 실패로 처리.
- 테스트 fixture를 계약 fixture(로컬 스택 실제 응답)로 교체. 운영 DB·Edge 배포와 실제 확장 설치 검증은 별도.

---

## 2026-09-30 · 1.1.0 로컬 구현 후보

- 서버 주소/API 키·크롤링 제어·주기 알림·처리중 배지를 제거하고 worker 소유 Kakao PKCE 로그인 및 본인 완료 신고 조회 API로 전환.
- 원본 차량번호·공식 신고 상세 링크·6글자 차량 부분 검색·주소/담당자 요약과 번호 복사를 새 UI 계약으로 구성.
- Shadow DOM 패널, DOM 교체 감시, 단일 전역 이벤트 controller, 비동기 세대 검증으로 입력 클릭 직후 닫힘과 오래된 응답 문제 수정.
- PC 토큰 기반 라이트/딥 다크, 460×570 팝업, 13~16px 정보 밀도와 단일 본문 스크롤 적용.
- 로컬 빌드/모의 테스트 완료 여부는 최종 검증 결과로 따로 기록. 운영 DB·Edge·스토어 배포는 이 이력만으로 완료가 아니다.

---

## 2026-05-06

### 중복 신고 변경도 크롤링 완료 알림으로 표시

상태: 완료

변경:
- `background.js`
  - `/api/v1/crawl/done/ext` 응답의 `notification_kind=duplicate` 항목을 인식하도록 확장
  - 일반 신고 변경과 중복 신고 변경을 다른 문구로 렌더링
  - 알림 제목도 `신고 N건, 중복 N건` 형태로 요약되도록 조정

검증:
- `node --check background.js`

비고:
- 중복 신고 변경은 현재 `신규 중복군`, `멤버 변경`, `대표건 변경` 세 종류를 구분해서 알림 줄을 만든다.

### 차량번호/주소 패널 중복 조회 억제 + stale 응답 무시

상태: 완료

변경:
- `background.js`
  - `FETCH_VEHICLE`, `FETCH_ADDRESS` 에 대해 동일 URL 기준 in-flight Promise dedupe 추가
  - 같은 요청이 동시에 들어오면 하나의 fetch 결과를 공유하고, 완료 후 map에서 제거
- `content.js`
  - 차량번호 패널: `vehicleInFlightValue`, `vehicleRequestSeq`, `lastData` 기반 중복 요청 억제
  - 주소 패널: `addrInFlightValue`, `addrRequestSeq`, `lastAddrData` 기반 중복 요청 억제
  - 이미 로딩 중인 값에 대한 `focus`/`click`/MutationObserver 재호출 방지
  - 늦게 도착한 stale 응답이 새 패널 상태를 덮어쓰지 않도록 sequence guard 추가
  - `hashchange` 시 차량/주소 in-flight 상태도 함께 초기화

검증:
- `node --check background.js`
- `node --check content.js`
- 실제 서버 로그 기준으로 같은 차량번호/주소가 짧은 시간에 반복 호출되던 패턴을 코드 경로와 대조해 원인 확인

비고:
- 이 수정은 확장 쪽 중복 호출과 UI race를 줄이는 1차 대응이다.
- 서버 `/api/v1/vehicle`, `/api/v1/address` 는 여전히 부분일치 전체 스캔 성격이라,
  DB가 커지면 서버 최적화가 추가로 필요할 수 있다.
- 서버 파서 회귀 확인과 fixture 검증은 `safetyreport` 레포 CHANGELOG에 기록한다.

### 문서 역할 분리

상태: 완료

변경:
- `CHANGELOG.md` 신설
- `CLAUDE.md` 를 구조/작동 방식/주의점 중심 문서로 재작성
- 기존 `CLAUDE.md` 작업 로그를 `CHANGELOG.md` 로 이관
- `.gitignore` 에서 `CLAUDE.md` 제외 규칙 제거

---

## 2026-04-22

### 신고 페이지 우측 주소별 신고 패널 추가

상태: 완료

변경:
- `content.js`
  - `#add1` span 감시(MutationObserver) → 주소 변경 시 자동 조회 + 패널 표시
- `content.css`
  - `#sr-address-panel` — `position: fixed; right: 10px` 우측 고정 패널
  - 패널 구조: 상단 통계(처리상태별 건수/비중, 과태료/범칙금 비중, 담당자별 막대 그래프)
    + 하단 스크롤 목록 (VHRNO 패널과 동일한 카드 형식)
- 서버: `search_by_address()` 함수 추가 (위반장소 부분 일치 검색, exclude_withdraw 반영)
- 서버: `GET /api/v1/address?q=주소` 엔드포인트 추가
- `background.js`
  - `FETCH_ADDRESS` 메시지 핸들러 추가 (FETCH_VEHICLE과 통합)
- `hashchange`
  - 주소 패널도 초기화

비고:
- 취하 데이터 숨기기 설정이 VHRNO 패널에도 반영되도록 `search_by_vehicle()`에 `exclude_withdraw` 필터 추가

---

## 2026-04-18

### 팝업 UI 개선

상태: 완료

변경:
- 팝업 가로 360px → 380px
- 최근 3일 답변 목록 최대 높이 120px → 200px
- 최근 3일 답변 클릭 시 안전신문고 공식 사이트 대신 웹앱 `/data/all?open=신고번호`로 이동
  - `popup.js`: ID 기반 → 신고번호 기반 클릭 링크 변경
  - 서버 `data_table.html`: `?open=신고번호` URL 파라미터 자동 감지 → 검색 + 상세 모달 자동 오픈

---

## 2026-04-17

### SPA 해시 이동 대응 + 완료 알림 개선

상태: 완료

변경:
- SPA 해시 이동 시 차량번호 패널 미표시 수정
  - `hashchange` 이벤트 감지 → 상태 초기화 후 300ms 대기 후 재초기화
  - `attachedInput` 추적으로 동일 요소 중복 이벤트 등록 방지
- 크롤링 완료 알림 미발송 문제 수정
  - 원인: `/crawl/done` 파일이 WS 브로드캐스트 시 이미 소비됨
  - 수정1: `background.js` — `wasCrawling→!isRunning` 전환 자체를 완료 신호로 사용
  - 수정2: 서버에 `crawl_done_ext.json` (크롬 확장 전용) 추가
    - `save_crawl_done_ext()` / `get_and_clear_crawl_done_ext()` / `GET /api/v1/crawl/done/ext`
    - 완료 핸들러 3곳에서 저장
  - 알림 내용: 신고번호 + 신고명 (최대 3건, 초과 시 `외 N건`)
- 팝업 연결 상태 옆 서버 버전 표시
  - `GET /api/v1/server/version` 엔드포인트 추가 (updater.py 활용, GitHub 최신 버전 비교)
  - 최신: `v2.1.4 ✓`
  - 구버전: `v2.1.3 → 2.1.4`
  - 확인불가: `v2.1.4`

---

## 2026-04-16

### 권한/스토어 대응 수정

상태: 완료

변경:
- 스토어 재설치 후 권한 없이 fetch 시도하는 문제 수정 (1.0.2)
  - 원인: `chrome.storage.sync`는 유지되지만 `optional_host_permissions`은 재허용 필요
  - 수정: `popup.js load()`에서 `chrome.permissions.contains()` 로 권한 사전 확인
  - 권한 없으면 "권한 필요" 상태 표시 + "권한 허용" 버튼 노출
- `options.js` 연결 테스트 버튼도 권한 요청 추가
- 스토어 심사 대응 (1.0.3)
  - `manifest.json`: `clipboardWrite` 권한 추가
  - `content.js`: `vehicleNumber`, `err.message` 삽입 시 `esc()` 적용
  - 개인정보처리방침 URL 필요

---

## 2026-04-15

### 저장 시 권한 요청 컨텍스트 수정

상태: 완료

변경:
- 스토어 버전에서 `Failed to Fetch` 문제 수정 (1.0.1)
  - 원인: `chrome.permissions.request()`를 `storage.sync.set()` 콜백 내부에서 호출해 사용자 제스처 컨텍스트 만료
  - 수정: `options.js` 저장 버튼 핸들러에서 권한 요청을 첫 번째 호출로 이동
  - 권한 거부 시 저장도 중단

---

## 2026-04-14

### Chrome 웹 스토어 권한 심사 대응

상태: 완료

변경:
- `manifest.json`
  - `host_permissions: ["<all_urls>"]` → `optional_host_permissions: ["<all_urls>"]`
- `options.js`
  - 서버 URL 저장 시 해당 origin에 대한 호스트 권한 런타임 요청 추가

---

## 2026-04-10

### 초기 버그 수정과 패널 개선

상태: 완료

변경:
- 아이콘: 서버 이미지 기반 16/48/128 리사이즈
- `popup.js`
  - API 응답 필드명 camelCase로 수정
- `popup.html/css`
  - 일부수용 카드 추가 (5열 그리드)
- `content.js`
  - 차량번호 fetch → background SW 경유 (Mixed Content 우회)
  - `#VHRNO` MutationObserver 대기 추가 (동적 로드 대응)
  - focus 이벤트 추가
  - 카드 필드 확장: 신고번호, 차량번호, 처리기관, 담당자, 신고내용
  - 헤더 "신고번호 복사" 버튼 추가
  - `lastData` 캐시 도입: focus/click 시 캐시 결과 즉시 재표시
  - 패널 요약 2그룹 개편
  - 카드 클릭 → 안전신문고 신고 상세 새 탭
- `background.js`
  - `FETCH_VEHICLE` 메시지 핸들러 추가
- 팝업 교통위반 요약: 범칙금 → 경고/범칙금
- 크롤링 알림: `wasCrawling`을 `storage.local`에 저장
- 배지 필드명 수정: `processing_count` → `processingCount`
- 최근 3일 답변 확장: 신고번호, 차량번호, 과태료, 담당자 추가 / 클릭 → 안전신문고 새 탭
- 팝업 너비 320 → 360px
- `VERSION` 파일 + `set_version.py` 추가

비고:
- "연결중인 기기" 미표시는 정상 — 크롬 확장은 REST API만 사용, WebSocket 미연결

---

## 2026-04-09

### 초기 구조 생성

상태: 완료

변경:
- 크롬 확장 초기 구조 생성
  - `manifest.json`
  - `popup`
  - `options`
  - `background`
  - `content`
- 서버에 `GET /api/v1/vehicle/{vehicle_number}` 엔드포인트 추가
  - 서버 `search_by_vehicle()` 함수 추가
- `content.js`
  - 안전신문고 신고 페이지 `#VHRNO` 입력 감지 → 이전 신고 내역 플로팅 패널 표시
- `main` / `dev` 브랜치 생성, 초기 커밋


## 2026-10-14 — 이슈 대응 로컬 수정

- 최상위 CLAUDE.md 규칙에 AI 내부 번호의 GitHub 자동참조 방지 지침 추가.
