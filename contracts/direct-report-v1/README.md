# direct-report-v1 — 안전신문고 직접 신고 공유 계약

이 폴더는 웹 스튜디오(`safetyreport-community-map`), 크롬 확장(`safetyreport-chromeextension`), 모바일 앱(`safetyreport`)이 바이트 단위로 같은 내용을 쓰는 정본이다. 계약 버전은 `direct-report-v1`이며, 구현·배포 완료를 뜻하지 않는다.

## 구성

| 경로 | 내용 |
|---|---|
| `schema/shot.schema.json` | 신고 1건(`Shot`)의 폐쇄 JSON Schema(draft 2020-12). 용량 하드캡·파일 시각 불변식은 `x-invariants`와 시험으로 강제한다. |
| `schema/relay-message.schema.json` | 스튜디오 ↔ 확장 `relay.html`/`infer.html` 메시지 11종의 폐쇄 스키마. |
| `schema/portal-bridge.schema.json` | 포털 브리지 명령·응답·이벤트, 일시정지 사유 코드, 허용 대화상자 접두어(`dialogs`). |
| `portal-bridge/portal-bridge-core.js` | 전송 계층과 무관한 순수 포털 조작 코어. `createPortalBridgeCore(win, options)` 팩토리. |
| `portal-bridge/fixture/portal.html`, `portal-fixture.js` | 외부 네트워크 없이 `safeReport3.js`의 파일 읽기·발생일시·`RAONKUPLOAD`·제출 응답을 재현하는 시험용 모의 포털. |
| `holidays-kr.json` | 2026~2030 대한민국 관공서 공휴일(대체공휴일·선거일 포함). `through` 필드로 데이터 범위를 알린다. |
| `plate-read-usage.md` | 다중 차량 트랙별 `POST /functions/v1/plate-read` 호출 규약. |
| `vectors/*.json` | 웹·확장·모바일이 함께 검증하는 교차 언어 벡터 9종. |

## 용량·시각 불변식

- 단일 영상 `<= 129,000,000` bytes, 단일 사진(콜라주) `<= 28,000,000` bytes, 첨부 전체 합계 `<= 178,000,000` bytes.
- 첨부 파일은 최대 4개이며 `webp` 확장자·`image/webp` MIME은 허용하지 않는다.
- 모든 `files[].lastModifiedMs`는 `event.tEventMs`와 같아야 한다. JSON Schema만으로 표현할 수 없는 이 불변식은 `shot.schema.json`의 `x-invariants.allFilesMatchEventTime` 및 각 언어 시험에서 확인한다.
- `groupSize >= 2`이면 `report.bodyPrefix`는 비어 있지 않은 문자열이어야 한다.

## 판올림 규칙

1. 기존 필드의 의미·형·필수 여부를 바꾸거나 필수 필드를 새로 넣으면 폴더 버전을 올린다(`direct-report-v2`). 같은 이름의 폴더 안에서 호환되지 않는 변경을 하지 않는다.
2. 선택 필드를 뒤에 추가하거나 문서·벡터만 보강하는 호환 변경은 `direct-report-v1` 안에서 할 수 있지만, 소비 레포의 사본을 반드시 바이트 동기화하고 매니페스트를 갱신한다.
3. 스키마·벡터·코어·모의 포털·공휴일 파일을 바꾼 뒤에는 아래 명령으로 `MANIFEST.sha256`을 다시 쓴다.

## 바이트 동기화

정본은 이 저장소의 `contracts/direct-report-v1`뿐이다. 소비 레포의 사본을 직접 고치지 않는다.

```sh
# 정본 폴더의 MANIFEST.sha256 다시 쓰기
python3 scripts/integration/sync_contract_copy.py --manifest direct-report-v1

# 소비 레포로 바이트 복사
python3 scripts/integration/sync_contract_copy.py --contract direct-report-v1 --to <repo root>

# 기존 사본 검증만 수행
python3 scripts/integration/sync_contract_copy.py --contract direct-report-v1 --to <repo root> --check

# 매니페스트 일괄 검사
python3 scripts/check_contract_manifests.py
```

## 스키마 검증

- 모든 스키마는 JSON Schema draft 2020-12이며 객체 수준 `additionalProperties: false`를 사용한다.
- `relay-message.schema.json`은 `shot.schema.json`을 상대 `$ref`로 참조한다. 검증기는 두 문서의 `$id` 기준 URI를 함께 등록해야 한다.
- `portal-bridge.schema.json`의 `dialogs`, `pauseReasonCodes`, `commands`, `eventTypes`는 문서화용 주석 키워드이며, 메시지 검증은 루트 `oneOf`(명령·응답·이벤트)가 담당한다.

## 시험 명령

```sh
python3 -m unittest tests/product/test_direct_report_contract.py -v
node scripts/integration/run_stack_suite.mjs --file tests/product/directReportVectors.test.ts
```
