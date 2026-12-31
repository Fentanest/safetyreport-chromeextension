// 여러 첨부 파일의 분석 집계와 숨김 화면 진입점 정적 규칙을 검증합니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeFiles } from '../src/inferCore.js';

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();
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
const e = (tag, type, count, valueBytes) => ({ tag, type, count, valueBytes });
const shortE = (tag, v, little) => e(tag, 3, 1, w16(v, little));
const asciiE = (tag, text, little) => {
  const b = enc(text);
  return e(tag, 2, b.length + 1, concat([b, new Uint8Array([0])]));
};
const ratE = (tag, pairs, little) => e(tag, 5, pairs.length,
  concat(pairs.map(([n, d]) => concat([w32(n, little), w32(d, little)]))));

function makePhotoBytes({ date = '2026:12:20 10:30:15', gps = null, little = true } = {}) {
  const ifd0 = [
    asciiE(0x010F, 'Samsung', little),
    asciiE(0x0110, 'SM-G988N', little),
    shortE(0x0112, 1, little),
    e(0x8769, 4, 1, w32(0, little)),
    ...(gps ? [e(0x8825, 4, 1, w32(0, little))] : []),
  ];
  const exif = [asciiE(0x9003, date, little)];
  const size = list => 2 + list.length * 12 + 4;
  const offExif = 8 + size(ifd0);
  const offGps = offExif + size(exif);
  const dataBase = gps ? offGps + size(gps) : offGps;
  for (const item of ifd0) {
    if (item.tag === 0x8769) item.valueBytes = w32(offExif, little);
    if (item.tag === 0x8825) item.valueBytes = w32(offGps, little);
  }
  const heap = [];
  let heapLen = 0;
  const table = list => {
    const parts = [w16(list.length, little)];
    for (const item of list) {
      parts.push(w16(item.tag, little), w16(item.type, little), w32(item.count, little));
      if (item.valueBytes.length <= 4) parts.push(concat([item.valueBytes, new Uint8Array(4 - item.valueBytes.length)]));
      else {
        parts.push(w32(dataBase + heapLen, little));
        heap.push(item.valueBytes);
        heapLen += item.valueBytes.length;
      }
    }
    parts.push(w32(0, little));
    return concat(parts);
  };
  const tiff = concat([
    little ? enc('II') : enc('MM'), w16(42, little), w32(8, little),
    table(ifd0), table(exif), gps ? table(gps) : new Uint8Array(0), ...heap,
  ]);
  const payload = concat([enc('Exif\0\0'), tiff]);
  return concat([
    new Uint8Array([0xFF, 0xD8]),
    new Uint8Array([0xFF, 0xE1]), w16(payload.length + 2, false), payload,
    new Uint8Array([0xFF, 0xD9]),
  ]);
}

const seoulGps = little => [
  asciiE(0x0001, 'N', little),
  ratE(0x0002, [[37, 1], [33, 1], [594, 10]], little),
  asciiE(0x0003, 'E', little),
  ratE(0x0004, [[126, 1], [58, 1], [408, 10]], little),
];
const busanGps = little => [
  asciiE(0x0001, 'N', little),
  ratE(0x0002, [[35, 1], [10, 1], [0, 1]], little),
  asciiE(0x0003, 'E', little),
  ratE(0x0004, [[129, 1], [2, 1], [0, 1]], little),
];

const asFile = (name, type, bytes, extra = {}) => ({
  name, type, size: bytes.length, lastModified: NOW,
  arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  ...extra,
});

test('여러 사진에서 가장 이른 시각과 첫 위치를 고르고 확장 인터페이스를 유지한다', async () => {
  const late = asFile('late.jpg', 'image/jpeg', makePhotoBytes({ date: '2026:12:20 15:20:00', gps: busanGps(true) }));
  const early = asFile('early.jpg', 'image/jpeg', makePhotoBytes({ date: '2026:12:19 08:05:00', gps: seoulGps(true) }));
  const result = await analyzeFiles([late, early], { nowMs: NOW });
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.files.length, 2);
  assert.deepEqual(result.plateCandidates, []);
  assert.deepEqual(result.cutCandidates, []);
  assert.deepEqual(result.attachOnlyFiles, []);
  assert.equal(result.datetime.isoLocal, '2026-12-19T08:05:00');
  assert.equal(result.datetime.fileIndex, 1);
  assert.equal(result.datetime.fileName, 'early.jpg');
  assert.equal(result.location.fileIndex, 0);
  assert.equal(result.location.fileName, 'late.jpg');
  assert.ok(Math.abs(result.location.lat - 35.1666667) < 1e-6);
  assert.ok(Math.abs(result.location.lon - 129.0333333) < 1e-6);
});

test('지원하지 않는 형식은 첨부만 목록에 모으고 나머지 사진 정보는 살린다', async () => {
  const heicBox = concat([w32(24, false), enc('ftyp'), enc('heic'), w32(0, false), enc('heic'), enc('mif1')]);
  const mp4Box = concat([w32(24, false), enc('ftyp'), enc('isom'), w32(0, false), enc('isom'), enc('mp42')]);
  const files = [
    asFile('photo.heic', 'image/heic', heicBox),
    asFile('clip.mp4', 'video/mp4', mp4Box),
    asFile('note.txt', 'text/plain', enc('plain')),
    asFile('proof.jpg', 'image/jpeg', makePhotoBytes({ date: '2026:12:20 10:30:15', gps: seoulGps(true) })),
  ];
  const result = await analyzeFiles(files, { nowMs: NOW });
  assert.deepEqual(result.attachOnlyFiles, [
    { index: 0, name: 'photo.heic', format: 'heic', reason: 'UNSUPPORTED_IMAGE_FORMAT' },
    { index: 1, name: 'clip.mp4', format: 'video', reason: 'VIDEO_ATTACH_ONLY' },
    { index: 2, name: 'note.txt', format: 'other', reason: 'UNSUPPORTED_FORMAT' },
  ]);
  assert.equal(result.datetime.isoLocal, '2026-12-20T10:30:15');
  assert.equal(result.datetime.fileIndex, 3);
  assert.ok(result.location);
});

test('큰 파일은 앞부분만 잘라 순서대로 읽는다', async () => {
  const photo = makePhotoBytes({ date: '2026:12:20 10:30:15', gps: seoulGps(true) });
  const calls = [];
  const big = {
    name: 'big.jpg', type: 'image/jpeg', size: 1024 * 1024, lastModified: NOW,
    slice: (start, end) => {
      calls.push([start, end]);
      return { arrayBuffer: async () => photo.buffer.slice(photo.byteOffset, photo.byteOffset + photo.byteLength) };
    },
  };
  const result = await analyzeFiles([big], { nowMs: NOW });
  assert.deepEqual(calls, [[0, 262144]]);
  assert.equal(result.files.length, 1);
  assert.equal(result.datetime.isoLocal, '2026-12-20T10:30:15');
  assert.ok(result.location);
});

test('숨김 화면 진입점은 외부 저장소·통신 기능을 쓰지 않는다', () => {
  const source = readFileSync('src/infer.js', 'utf8');
  for (const forbidden of ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'fetch(', 'XMLHttpRequest']) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  assert.match(source, /\^https\?:\\\/\\\/\(\?:www\\\.\)\?safetyreport\\\.go\\\.kr\$/);
  const html = readFileSync('infer.html', 'utf8');
  assert.match(html, /<script src="infer\.js"><\/script>/);
  assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false);
});
