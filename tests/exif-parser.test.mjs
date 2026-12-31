// 사진 파일 분석기 동작 검증: 시험용 바이너리를 코드 안에서 직접 만듭니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExif } from '../src/exifParser.js';

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();
const FILE_CAMERA = 'SafetyReport_20261220_CAMERA.jpg';

const enc = s => Uint8Array.from(Buffer.from(s, 'utf8'));
const concat = parts => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const w16 = (v, little) => Uint8Array.from(little ? [v & 255, (v >> 8) & 255] : [(v >> 8) & 255, v & 255]);
const w32 = (v, little) => {
  const u = v >>> 0;
  return Uint8Array.from(little
    ? [u & 255, (u >>> 8) & 255, (u >>> 16) & 255, (u >>> 24) & 255]
    : [(u >>> 24) & 255, (u >>> 16) & 255, (u >>> 8) & 255, u & 255]);
};
const entry = (tag, type, count, valueBytes) => ({ tag, type, count, valueBytes });
const shortE = (tag, v, little) => entry(tag, 3, 1, w16(v, little));
const longE = (tag, v, little) => entry(tag, 4, 1, w32(v, little));
const asciiE = (tag, text, little) => {
  const b = enc(text);
  return entry(tag, 2, b.length + 1, concat([b, new Uint8Array([0])]));
};
const ratE = (tag, pairs, little) => entry(tag, 5, pairs.length,
  concat(pairs.map(([n, d]) => concat([w32(n, little), w32(d, little)]))));
const undefE = (tag, value, little) => {
  const b = typeof value === 'string' ? enc(value) : value;
  return entry(tag, 7, b.length, b);
};

function buildTiff({ little = true, ifd0 = [], exif = null, gps = null, badIfd0Offset = null } = {}) {
  const sizeOf = entries => 2 + entries.length * 12 + 4;
  const ifd0Entries = [...ifd0];
  if (exif !== null) ifd0Entries.push(longE(0x8769, 0, little));
  if (gps !== null) ifd0Entries.push(longE(0x8825, 0, little));
  const off0 = 8;
  const offExif = off0 + sizeOf(ifd0Entries);
  const offGps = exif !== null ? offExif + sizeOf(exif) : offExif;
  const dataBase = gps !== null ? offGps + sizeOf(gps) : offGps;
  for (const e of ifd0Entries) {
    if (e.tag === 0x8769) e.valueBytes = w32(offExif, little);
    if (e.tag === 0x8825) e.valueBytes = w32(offGps, little);
  }
  const heap = [];
  let heapLen = 0;
  const serializeTable = entries => {
    const parts = [w16(entries.length, little)];
    for (const e of entries) {
      parts.push(w16(e.tag, little), w16(e.type, little), w32(e.count, little));
      if (e.valueBytes.length <= 4) {
        parts.push(concat([e.valueBytes, new Uint8Array(4 - e.valueBytes.length)]));
      } else {
        parts.push(w32(dataBase + heapLen, little));
        heap.push(e.valueBytes);
        heapLen += e.valueBytes.length;
      }
    }
    parts.push(w32(0, little));
    return concat(parts);
  };
  const bom = little ? enc('II') : enc('MM');
  return concat([
    bom, w16(42, little), w32(badIfd0Offset ?? off0, little),
    serializeTable(ifd0Entries),
    exif !== null ? serializeTable(exif) : new Uint8Array(0),
    gps !== null ? serializeTable(gps) : new Uint8Array(0),
    ...heap,
  ]);
}

function segment(marker, payload) {
  return concat([new Uint8Array([0xFF, marker]), w16(payload.length + 2, false), payload]);
}

function jpeg({ tiff = null, mpf = false, brokenSegment = false } = {}) {
  const parts = [new Uint8Array([0xFF, 0xD8])];
  if (brokenSegment) {
    parts.push(new Uint8Array([0xFF, 0xE1, 0xFF, 0xFF, 0x00]));
    return concat(parts);
  }
  if (tiff) parts.push(segment(0xE1, concat([enc('Exif\0\0'), tiff])));
  if (mpf) parts.push(segment(0xE2, concat([enc('MPF\0'), new Uint8Array(16)])));
  parts.push(new Uint8Array([0xFF, 0xD9]));
  return concat(parts);
}

function makeImage({
  little = true, mpo = false, fileName = FILE_CAMERA, mimeType = 'image/jpeg',
  ifd0 = [], exif = [], gps = null,
  nowMs = NOW,
} = {}) {
  const bytes = jpeg({
    tiff: buildTiff({ little, ifd0, exif: exif.length ? exif : null, gps }),
    mpf: mpo,
  });
  return parseExif(bytes, { fileName, mimeType, nowMs });
}

const baseIfd0 = (little, over = {}) => {
  const { orientation = 1, make = 'Samsung', model = 'SM-G988N', software = null, datetime = null } = over;
  return [
    ...(make !== null ? [asciiE(0x010F, make, little)] : []),
    ...(model !== null ? [asciiE(0x0110, model, little)] : []),
    shortE(0x0112, orientation, little),
    ...(software !== null ? [asciiE(0x0131, software, little)] : []),
    ...(datetime !== null ? [asciiE(0x0132, datetime, little)] : []),
  ];
};
const baseExif = (little, over = {}) => {
  const { datetimeOriginal = '2026:12:20 10:30:15', userComment = null, offsetTime = null } = over;
  return [
    ...(datetimeOriginal !== null ? [asciiE(0x9003, datetimeOriginal, little)] : []),
    ...(offsetTime !== null ? [asciiE(0x9011, offsetTime, little)] : []),
    ...(userComment !== null ? [undefE(0x9286, `ASCII\0\0\0${userComment}`, little)] : []),
  ];
};
const SEOUL_LAT = [[37, 1], [33, 1], [594, 10]];
const SEOUL_LON = [[126, 1], [58, 1], [408, 10]];
const fullGps = (little, over = {}) => [
  asciiE(0x0001, over.latRef ?? 'N', little),
  ratE(0x0002, over.lat ?? SEOUL_LAT, little),
  asciiE(0x0003, over.lonRef ?? 'E', little),
  ratE(0x0004, over.lon ?? SEOUL_LON, little),
  ...(over.extra ?? []),
];

test('리틀 엔디언과 빅 엔디언 파일에서 방향·기기·촬영 시각·서울 좌표를 읽는다', () => {
  for (const little of [true, false]) {
    for (const orientation of [1, 6, 8]) {
      const parsed = makeImage({
        little,
        ifd0: baseIfd0(little, { orientation }),
        exif: baseExif(little, { offsetTime: '+09:00' }),
        gps: fullGps(little),
      });
      assert.equal(parsed.format, 'jpeg');
      assert.equal(parsed.supported, true);
      assert.equal(parsed.orientation, orientation);
      assert.equal(parsed.make, 'Samsung');
      assert.equal(parsed.model, 'SM-G988N');
      assert.equal(parsed.datetimeRejectedReason, null);
      assert.deepEqual(parsed.datetime, {
        year: 2026, month: 12, day: 20, hour: 10, minute: 30, second: 15,
        isoLocal: '2026-12-20T10:30:15',
        dateDots: '2026. 12. 20.',
        hh: '10', mm: '30',
        timestampMs: new Date(2026, 11, 20, 10, 30, 15).getTime(),
        source: 'exif',
      });
      assert.equal(parsed.locationRejectedReason, null);
      assert.equal(parsed.hasRawGpsTags, true);
      assert.ok(Math.abs(parsed.location.lat - 37.5665) < 1e-9);
      assert.ok(Math.abs(parsed.location.lon - 126.978) < 1e-9);
      assert.equal(parsed.location.source, 'exif');
    }
  }
});

test('입력 자료형과 잘못된 방향값도 안전하게 처리한다', () => {
  const bytes = jpeg({ tiff: buildTiff({ ifd0: baseIfd0(true, { orientation: 99 }), exif: baseExif(true) }) });
  for (const input of [bytes, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), Buffer.from(bytes)]) {
    const parsed = parseExif(input, { fileName: FILE_CAMERA, nowMs: NOW });
    assert.equal(parsed.orientation, 1);
    assert.equal(parsed.datetime.isoLocal, '2026-12-20T10:30:15');
  }
});

test('다중 사진 묶음과 확장자 표시에서 촬영 정보를 같이 읽는다', () => {
  for (const opts of [{ mpo: true }, { fileName: 'SafetyReport_20261220_CAMERA.mpo' }]) {
    const parsed = makeImage({
      ...opts,
      ifd0: baseIfd0(true),
      exif: baseExif(true),
      gps: fullGps(true),
    });
    assert.equal(parsed.format, 'mpo');
    assert.equal(parsed.supported, true);
    assert.ok(parsed.datetime);
    assert.ok(parsed.location);
  }
});

test('날짜만 있는 부분 위치 정보는 기각하고 원본 태그가 있음을 표시한다', () => {
  const stamp = [
    asciiE(0x001D, '2026:12:20', true),
    ratE(0x0007, [[10, 1], [30, 1], [15, 1]], true),
  ];
  for (const gps of [stamp, fullGps(true, { extra: [] }).filter(e => e.tag !== 0x0001)]) {
    const parsed = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true), gps });
    assert.equal(parsed.location, null);
    assert.equal(parsed.locationRejectedReason, 'PARTIAL_GPS_IFD');
    assert.equal(parsed.hasRawGpsTags, true);
    assert.ok(parsed.datetime);
  }
});

test('원점 좌표와 한국 밖 좌표를 기각한다', () => {
  const zero = makeImage({
    ifd0: baseIfd0(true), exif: baseExif(true),
    gps: fullGps(true, { lat: [[0, 1], [0, 1], [0, 1]], lon: [[0, 1], [0, 1], [0, 1]] }),
  });
  assert.equal(zero.location, null);
  assert.equal(zero.locationRejectedReason, 'ZERO_COORDINATE');
  assert.equal(zero.hasRawGpsTags, true);

  const tokyo = makeImage({
    ifd0: baseIfd0(true), exif: baseExif(true),
    gps: fullGps(true, { lat: [[35, 1], [40, 1], [3432, 100]], lon: [[139, 1], [39, 1], [108, 100]] }),
  });
  assert.equal(tokyo.location, null);
  assert.equal(tokyo.locationRejectedReason, 'OUT_OF_KOREA_BOUNDS');

  const south = makeImage({
    ifd0: baseIfd0(true), exif: baseExif(true),
    gps: fullGps(true, { latRef: 'S', lat: [[37, 1], [30, 1], [0, 1]], lon: [[127, 1], [0, 1], [0, 1]] }),
  });
  assert.equal(south.location, null);
  assert.equal(south.locationRejectedReason, 'OUT_OF_KOREA_BOUNDS');
});

test('원본 촬영 시각이 없거나 보정·캡처 흔적이 있으면 시각을 기각한다', () => {
  const onlyModified = makeImage({
    ifd0: baseIfd0(true, { datetime: '2026:12:20 10:30:15' }),
    exif: [],
  });
  assert.equal(onlyModified.datetime, null);
  assert.equal(onlyModified.datetimeRejectedReason, 'NO_DATETIME_ORIGINAL');

  for (const software of ['Adobe Photoshop', 'Screenshot']) {
    const parsed = makeImage({ ifd0: baseIfd0(true, { software }), exif: baseExif(true) });
    assert.equal(parsed.datetime, null);
    assert.equal(parsed.datetimeRejectedReason, 'EDITED_OR_SCREENSHOT', software);
  }
  const byName = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true), fileName: 'Screenshot_2026-12-20.jpg' });
  assert.equal(byName.datetime, null);
  assert.equal(byName.datetimeRejectedReason, 'EDITED_OR_SCREENSHOT');

  const byComment = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true, { userComment: 'snapseed 보정' }) });
  assert.equal(byComment.datetime, null);
  assert.equal(byComment.datetimeRejectedReason, 'EDITED_OR_SCREENSHOT');
});

test('촬영 기기 근거·연도·미래 시각·달력 날짜를 검사한다', () => {
  const noProvenance = makeImage({
    ifd0: baseIfd0(true, { make: null, model: null }),
    exif: baseExif(true),
    fileName: 'IMG_1234.jpg',
  });
  assert.equal(noProvenance.datetime, null);
  assert.equal(noProvenance.datetimeRejectedReason, 'NO_CAMERA_PROVENANCE');

  const namedCamera = makeImage({
    ifd0: baseIfd0(true, { make: null, model: null }),
    exif: baseExif(true),
    fileName: FILE_CAMERA,
  });
  assert.equal(namedCamera.datetime.isoLocal, '2026-12-20T10:30:15');

  const future = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true, { datetimeOriginal: '2027:01:02 00:00:00' }) });
  assert.equal(future.datetime, null);
  assert.equal(future.datetimeRejectedReason, 'FUTURE_DATETIME');

  const old = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true, { datetimeOriginal: '1999:12:31 23:59:59' }) });
  assert.equal(old.datetime, null);
  assert.equal(old.datetimeRejectedReason, 'INVALID_YEAR');

  const impossible = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true, { datetimeOriginal: '2026:02:30 10:00:00' }) });
  assert.equal(impossible.datetime, null);
  assert.equal(impossible.datetimeRejectedReason, 'INVALID_DATETIME');

  const leap = makeImage({ ifd0: baseIfd0(true), exif: baseExif(true, { datetimeOriginal: '2024:02:29 23:59:59' }) });
  assert.equal(leap.datetime.isoLocal, '2024-02-29T23:59:59');
});

test('지원하지 않는 사진 형식과 영상은 첨부만 가능으로 표시한다', () => {
  const heicBox = concat([
    w32(24, false), enc('ftyp'), enc('heic'), w32(0, false), enc('heic'), enc('mif1'),
  ]);
  const heic = parseExif(heicBox, { fileName: 'photo.heic', nowMs: NOW });
  assert.equal(heic.format, 'heic');
  assert.equal(heic.supported, false);
  assert.equal(heic.datetime, null);
  assert.equal(heic.location, null);

  const mp4Box = concat([
    w32(24, false), enc('ftyp'), enc('isom'), w32(0, false), enc('isom'), enc('mp42'),
  ]);
  const video = parseExif(mp4Box, { fileName: 'clip.mp4', mimeType: 'video/mp4', nowMs: NOW });
  assert.equal(video.format, 'video');
  assert.equal(video.supported, false);

  for (const [bytes, format, fileName] of [
    [new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), 'png', 'a.png'],
    [concat([enc('RIFF'), w32(4, true), enc('WEBP')]), 'webp', 'a.webp'],
    [enc('GIF89a'), 'gif', 'a.gif'],
    [enc('BM'), 'bmp', 'a.bmp'],
  ]) {
    const parsed = parseExif(bytes, { fileName, nowMs: NOW });
    assert.equal(parsed.format, format);
    assert.equal(parsed.supported, true);
    assert.equal(parsed.datetime, null);
    assert.equal(parsed.location, null);
  }

  const other = parseExif(enc('unknown-data'), { fileName: 'a.txt', nowMs: NOW });
  assert.equal(other.format, 'other');
  assert.equal(other.supported, false);
});

test('잘린·손상된·순환 정보를 만나도 예외 없이 안전하게 끝난다', () => {
  const good = buildTiff({ little: true, ifd0: baseIfd0(true), exif: baseExif(true), gps: fullGps(true) });
  const cyclic = concat([
    enc('II'), w16(42, true), w32(8, true),
    w16(1, true), w16(0x8769, true), w16(4, true), w32(1, true), w32(8, true), w32(8, true),
  ]);
  const corruptBom = concat([enc('XX'), good.subarray(2)]);
  const badOffset = buildTiff({ ifd0: baseIfd0(true), exif: baseExif(true), badIfd0Offset: 999999 });
  const samples = [
    jpeg({ tiff: good.subarray(0, 18) }),
    jpeg({ tiff: cyclic }),
    jpeg({ tiff: corruptBom }),
    jpeg({ tiff: badOffset }),
    jpeg({ brokenSegment: true }),
    new Uint8Array([0xFF, 0xD8, 0xFF]),
    new Uint8Array(0),
  ];
  for (const bytes of samples) {
    const parsed = parseExif(bytes, { fileName: FILE_CAMERA, nowMs: NOW });
    assert.equal(typeof parsed.format, 'string');
    assert.equal(typeof parsed.supported, 'boolean');
    assert.equal(typeof parsed.orientation, 'number');
    assert.equal(parsed.datetime, null);
    assert.equal(parsed.location, null);
  }
});
