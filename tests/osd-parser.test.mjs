// 결정적 OSD 파서 검증: 제조사·앱 포맷, 달력 경계, 부정어 거절, GPS, 날짜 객체 변환.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NEG_KEYWORDS,
  VALID_TIME_KEYWORDS,
  checkNegativeText,
  parseOsdTime,
  parseOsdGps,
  parseOsd,
  normTimeToDatetime,
} from '../src/osdParser.js';

test('제조사·앱 포맷 11종 이상을 정규 시각으로 파싱한다', () => {
  const formats = [
    ['FineVu 하이픈', '20260901-08h31m27s', '2026-09-01 08:31:27'],
    ['FineVu 밑줄', '20260901_08h31m27s', '2026-09-01 08:31:27'],
    ['VIOFO 유럽식 DD-MM-YYYY', '30-12-2026 07:28:01', '2026-12-30 07:28:01'],
    ['VIOFO 유럽식 DD/MM/YYYY', '30/12/2026 07:28:01', '2026-12-30 07:28:01'],
    ['VIOFO 표준 YMD', '2026-08-08 12:05:51', '2026-08-08 12:05:51'],
    ['GNET 콜론 없는 HH MM SSPM', '2026.09.01 08 31 27 PM', '2026-09-01 20:31:27'],
    ['2자리 연도 아이나비', '26.08.02 07:28:01', '2026-08-02 07:28:01'],
    ['아이나비 2자리 연도', '26.09.19 11:27:45', '2026-09-19 11:27:45'],
    ['만도·아이로드 슬래시', '2026/12/26 13:44:53', '2026-12-26 13:44:53'],
    ['파인드라이브 AM 접미', '2026.08.11 06:46:15AM', '2026-08-11 06:46:15'],
    ['파인드라이브 PM 접미', '2026.08.01 04:22:20PM', '2026-08-01 16:22:20'],
    ['빌트인캠 하이픈', '2026-09-19 16:48:42', '2026-09-19 16:48:42'],
    ['안전신문고 앱 한국어 오후', '2026년 10월 22일 오후 3:41:33', '2026-10-22 15:41:33'],
    ['타임스탬프 앱 2자리 연도 오후', '26. 10. 6. 오후 2:50:27', '2026-10-06 14:50:27'],
    ['타임스탬프 앱 초 생략', '2026. 10. 22. 오후 3:41', '2026-10-22 15:41:00'],
    ['한국어 시·분·초 표기', '2026. 10. 12. 8시 14분 24초', '2026-10-12 08:14:24'],
    ['요일 괄호 표기', '2026.10.22(목) 15:41:33', '2026-10-22 15:41:33'],
    ['요일 한글 표기', '2026. 10. 22. 목요일 15:41:33', '2026-10-22 15:41:33'],
    ['초 생략 콜론 시각', '26-10-24 11:13', '2026-10-24 11:13:00'],
  ];
  for (const [label, raw, expected] of formats) {
    assert.deepEqual(parseOsdTime(raw), { normTime: expected, rejectedReason: null }, label);
  }
});

test('멀티 컷·여러 후보 가운데 가장 이른 시각을 고른다', () => {
  assert.deepEqual(
    parseOsdTime('P1: 29-12-2026 17:47:56 | PN: 29-12-2026 17:48:14'),
    { normTime: '2026-12-29 17:47:56', rejectedReason: null },
  );
  assert.deepEqual(
    parseOsdTime('2026.10.22 15:41:33\n2026.10.22 09:12:00\n2026.10.22 12:00:00'),
    { normTime: '2026-10-22 09:12:00', rejectedReason: null },
  );
});

test('AM/PM·오전/오후 12시 경계와 잘못된 오전 시각을 처리한다', () => {
  assert.equal(parseOsdTime('2026.08.01 오전 12:05:00').normTime, '2026-08-01 00:05:00');
  assert.equal(parseOsdTime('2026.08.01 오후 12:05:00').normTime, '2026-08-01 12:05:00');
  assert.equal(parseOsdTime('30-12-2026 AM 12:05').normTime, '2026-12-30 00:05:00');
  assert.equal(parseOsdTime('30-12-2026 PM 12:05').normTime, '2026-12-30 12:05:00');
  assert.equal(parseOsdTime('2026.08.01 오전 13:05:00').normTime, null);
  assert.equal(parseOsdTime('2026.08.01 오후 13:05:00').normTime, '2026-08-01 13:05:00');
});

test('연도 범위와 실존 달력 날짜만 허용한다', () => {
  assert.equal(parseOsdTime('2019-05-05 10:00:00').normTime, null);
  assert.equal(parseOsdTime('2030-05-05 10:00:00').normTime, null);
  assert.equal(parseOsdTime('2026-02-29 10:00:00').normTime, null);
  assert.equal(parseOsdTime('2026-02-30 10:00:00').normTime, null);
  assert.equal(parseOsdTime('2026-04-31 10:00:00').normTime, null);
  assert.equal(parseOsdTime('2024-02-29 10:00:00').normTime, '2024-02-29 10:00:00');
  assert.equal(parseOsdTime('2026-12-31 23:59:59').normTime, '2026-12-31 23:59:59');
  assert.equal(parseOsdTime('').normTime, null);
  assert.equal(parseOsdTime(null).normTime, null);
});

test('부정어 거절 사유를 정확히 분류한다', () => {
  const cases = [
    ['저장일시: 2026/12/03 07:25:39', 'saved_time'],
    ['저장시간: 2026/12/03 07:25:39', 'saved_time'],
    ['저장 일시 2026/12/03 07:25:39', 'saved_time'],
    ['저장R 2026-08-07 17:02:19', 'saved_time'],
    ['저장R시R 2026-08-07 17:02:19', 'saved_time'],
    ['최초 등록일: 2020-07-16', 'car365'],
    ['최초등록일: 2020-07-16', 'car365'],
    ['양도연월일: 2021-05-21', 'car365'],
    ['자동차365 최초등록일 2023-02-23', 'car365'],
    ['등록일 2023-02-23', 'car365'],
    ['로드뷰 2026.11.11. 17:02', 'roadview'],
    ['거리뷰 2026.11.11. 17:02', 'roadview'],
    ['카카오맵 2026.11.11. 17:02', 'roadview'],
    ['2026년 8월 촬영', 'roadview'],
    ['2026년 3월 촬영(최신)', 'roadview'],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(checkNegativeText(raw), expected, raw);
    assert.deepEqual(parseOsdTime(raw), { normTime: null, rejectedReason: expected }, raw);
  }
});

test('부정 세그먼트와 정상 세그먼트가 함께 있으면 정상 세그먼트만 쓴다', () => {
  assert.deepEqual(
    parseOsdTime('저장일시: 2026/12/03 07:25:39 | 촬영일시: 2026/12/03 07:20:10'),
    { normTime: '2026-12-03 07:20:10', rejectedReason: null },
  );
  assert.equal(checkNegativeText('저장일시: 2026/12/03 07:25:39 | 촬영일시: 2026/12/03 07:20:10'), null);
  assert.equal(
    parseOsdTime('촬영일시: 2026/10/22 07:55:15 저장일시: 2026/10/22 08:00:00').normTime,
    '2026-10-22 07:55:15',
  );
  assert.deepEqual(
    parseOsdTime('저장일시: 2026/12/03 07:25:39 | 저장시간: 2026/12/03 07:20:10'),
    { normTime: null, rejectedReason: 'saved_time' },
  );
});

test('내보낸 부정 키워드와 유효 시각 키워드가 기준표와 같다', () => {
  assert.deepEqual(NEG_KEYWORDS, [
    ['saved_time', ['저장일시', '저장시간', '저장 일시', '저장']],
    ['car365', ['최초 등록일', '최초등록일', '양도연월일', '자동차365', '등록일']],
    ['roadview', ['로드뷰', '거리뷰', '카카오맵']],
  ]);
  assert.deepEqual(VALID_TIME_KEYWORDS, ['촬영일시', '촬영시간', '촬영 일시']);
});

test('GPS는 N/E·E/N 역순·숫자 쌍을 인식하고 소수 6자리로 반올림한다', () => {
  assert.deepEqual(parseOsdGps('N:37.4915 E:127.0269'), { lat: 37.4915, lon: 127.0269 });
  assert.deepEqual(parseOsdGps('N37.491532 E127.026912'), { lat: 37.491532, lon: 127.026912 });
  assert.deepEqual(parseOsdGps('E:127.026912 N:37.491532'), { lat: 37.491532, lon: 127.026912 });
  assert.deepEqual(parseOsdGps('37.49153, 127.02691'), { lat: 37.49153, lon: 127.02691 });
  assert.deepEqual(parseOsdGps('37.4915328 127.0269125'), { lat: 37.491533, lon: 127.026912 });
  assert.deepEqual(parseOsdGps('37.4915325 127.0269125'), { lat: 37.491532, lon: 127.026912 });
  assert.deepEqual(parseOsdGps('N:37.4915 E:127.0269 | N:37.4916 E:127.0270'), { lat: 37.4915, lon: 127.0269 });
});

test('GPS 한국 영역 경계 안쪽만 허용한다', () => {
  assert.deepEqual(parseOsdGps('N:33.0000 E:124.0000'), { lat: 33, lon: 124 });
  assert.deepEqual(parseOsdGps('N:39.0000 E:132.0000'), { lat: 39, lon: 132 });
  assert.equal(parseOsdGps('N:32.9999 E:127.0269'), null);
  assert.equal(parseOsdGps('N:39.0001 E:127.0269'), null);
  assert.equal(parseOsdGps('N:37.4915 E:123.9999'), null);
  assert.equal(parseOsdGps('N:37.4915 E:132.0001'), null);
  assert.equal(parseOsdGps(''), null);
  assert.equal(parseOsdGps(null), null);
});

test('parseOsd는 시각·GPS·거절 사유를 함께 반환하고 거절 시 시각 내 GPS를 쓰지 않는다', () => {
  assert.deepEqual(
    parseOsd('2026-10-22 07:55:15', 'N:37.4915 E:127.0269'),
    { normTime: '2026-10-22 07:55:15', lat: 37.4915, lon: 127.0269, rejectedReason: null },
  );
  assert.deepEqual(
    parseOsd('2026-10-22 07:55:15 N:37.4915 E:127.0269'),
    { normTime: '2026-10-22 07:55:15', lat: 37.4915, lon: 127.0269, rejectedReason: null },
  );
  assert.deepEqual(
    parseOsd('저장일시: 2026/12/03 07:25:39 N:37.4915 E:127.0269'),
    { normTime: null, lat: null, lon: null, rejectedReason: 'saved_time' },
  );
  assert.deepEqual(parseOsd(null, null), { normTime: null, lat: null, lon: null, rejectedReason: null });
});

test('normTimeToDatetime은 exifParser와 같은 필드 구조로 변환한다', () => {
  const dt = normTimeToDatetime('2026-10-22 07:55:15', { confidence: 0.9 });
  assert.deepEqual(dt, {
    year: 2026, month: 10, day: 22, hour: 7, minute: 55, second: 15,
    isoLocal: '2026-10-22T07:55:15',
    dateDots: '2026. 10. 22.',
    hh: '07',
    mm: '55',
    timestampMs: new Date(2026, 9, 22, 7, 55, 15).getTime(),
    source: 'osd',
    confidence: 0.9,
  });
  assert.equal(normTimeToDatetime('2026-02-30 07:55:15'), null);
  assert.equal(normTimeToDatetime('2026-10-22 24:00:00'), null);
  assert.equal(normTimeToDatetime('bad'), null);
  assert.equal(normTimeToDatetime(null), null);
});

test('osdParser.js에 브라우저·네트워크·저장소 접근이 없다', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/osdParser.js', import.meta.url)), 'utf8');
  const forbidden = ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'fetch(', 'XMLHttpRequest'];
  for (const token of forbidden) {
    assert.equal(source.includes(token), false, `금지 토큰 발견: ${token}`);
  }
});
