# 다중 차량 번호판 판독 호출 규약 (`POST /functions/v1/plate-read`)

이 문서는 직접 신고의 다중 차량 트랙별 번호판 판독을 기존 `206` Edge 함수 `plate-read`에 호출하는 규약이다. `206`과 `207` 서버 코드·가중치 배포는 바꾸지 않는다. 모바일은 기존 서명 OTA `plate_det`으로 탐지한 크롭만 보내며 `plate_rec`/`moto_rec` 가중치를 번들·OTA로 받지 않는다.

## 요청

`POST /functions/v1/plate-read` (`Authorization: Bearer <사용자 세션 JWT>`, `Content-Type: application/json`)

```json
{
  "request_id": "0f9e7e0e-5d5c-5b0a-9a1e-2d0e5b0f1a2b",
  "crops": [
    {
      "image_b64": "<원본 크롭 이미지 바이트 base64>",
      "is_2line": false,
      "det_score": 0.97,
      "center_weight": 1.0,
      "photo_index": 0
    }
  ],
  "interactive": true
}
```

### 필드

| 필드 | 규칙 |
|---|---|
| `request_id` | 아래 결정적 UUIDv5. 같은 트랙·같은 크롭 집합이면 재시도에도 같은 값이어야 한다. |
| `crops` | 1~12장. 각 항목은 `image_b64`(서버는 구 `image_base64`도 받지만 정본은 `image_b64`), 선택 `is_2line`, `det_score`(0~10), `center_weight`(0~10), `photo_index`(정수 0~3). |
| `photo_index` | 트랙 안 대표 시점 순서 0..3. 명시하지 않으면 배열 위치를 쓰며, 유효 인덱스당 크롭은 6장 이하만 허용한다. |
| `interactive` | 직접 신고의 즉시 판독은 항상 `true`. |
| `dataset_key`, `source_report_key` | 직접 신고 발사에는 보내지 않는다(없거나 `null`). |

요청 본문은 1.5 MiB를 넘지 않는다. 서버는 512KB 초과~1.5MiB 이하 본문을 허용하므로 12장 크롭이 약 1 MiB가 되도록 크롭을 인코딩한다.

## 결정적 `request_id`

```
cropSetHash = sha256( concat( sha256(cropBytes) for crop in crops ordered by (photo_index, timeMs, cropId) ) )  # 소문자 hex 64자
namespace   = uuid5(NAMESPACE_URL, "https://safemap.worklazy.net/direct-report-v1/plate-read")
request_id  = uuid5(namespace, groupId + ":" + trackId + ":" + cropSetHash)
```

- `groupId`: 신고 묶음 UUID(Shot의 `groupId`와 같은 묶음 식별자)
- `trackId`: 시공간 트래커가 만든 물리 차량 트랙 식별 문자열(UUID 또는 안정 문자열)
- `cropSetHash`: 시간순 크롭 바이트 SHA-256 목록의 연결을 다시 SHA-256한 값
- 같은 트랙 크롭 집합을 재시도하면 같은 `request_id`를 보내 서버 중복 예약을 막는다. 크롭이 바뀌면 새 `request_id`다.

## 동시성·재시도·폴백

- 동시 요청은 차량 트랙당 최대 **2**개다(세마포어 2).
- `429`(일일 한도·레이트 리밋) 또는 `402`(Pro 필요) 응답을 받으면 자동 재호출을 멈추고 해당 트랙 칩을 **직접 입력** 상태로 전환해 사용자가 번호판을 고칠 수 있게 한다. 이미 판독된 다른 트랙은 유지한다.
- `409 request_in_progress`/`request_in_flight`는 같은 `request_id`로 짧게 백오프 후 다시 조회한다. `403 report_not_owned`·`400`은 그 트랙만 실패 표시한다.
- 응답 상태(`auto_apply`, `confirm_needed`, `user_confirmed`, `unreadable`, `official`)와 후보 최대 4개를 칩에 반영하고, `winner_crop_index`/`candidate_crop_indices`가 유효하면 대표 크롭 표시에 그대로 쓴다.
- 발사 중에는 네이티브 백그라운드 동기화를 보류해 같은 계정의 포털 `429`와 판독 `429`가 겹치지 않게 한다.
