// 영상 프레임 차량 트랙 묶기·최선명 3배 크롭·OSD 3프레임 연속성 합의 검증입니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OSD_MAX_COORD_DIFF_METERS,
  TRACK_CENTER_DIST_FACTOR,
  TRACK_IOU_THRESHOLD,
  TRACK_MAX_CANDIDATES,
  TRACK_MAX_EDIT_DISTANCE,
  TRACK_MAX_SAMPLE_GAP,
  arePlatesCompatible,
  buildZoomCrop,
  clusterVehicleTracks,
  computeBoxCenterDistance,
  computeBoxIoU,
  computeLaplacianVariance,
  plateEditDistance,
  resolveOsdConsensus,
} from '../src/videoPlates.js';

function addSeconds(normTime, seconds) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(normTime);
  assert.ok(match, `invalid normTime ${normTime}`);
  const date = new Date(Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]) + seconds,
  ));
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
    + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function flatCrop(width, height, value = 120) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = value;
    out[i * 4 + 1] = value;
    out[i * 4 + 2] = value;
    out[i * 4 + 3] = 255;
  }
  return out;
}

function checkerCrop(width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = (x + y) % 2 === 0 ? 0 : 255;
      const at = (y * width + x) * 4;
      out[at] = value;
      out[at + 1] = value;
      out[at + 2] = value;
      out[at + 3] = 255;
    }
  }
  return out;
}

function makeObservation({
  plate,
  frameIndex,
  tMs,
  x,
  y = 100,
  width = 100,
  height = 30,
  detScore = 0.9,
  meanConf = 0.85,
  minConf = 0.8,
  plateType = 'car',
  cropRgba = null,
  cropWidth = 20,
  cropHeight = 10,
  sampleIndex,
  sharpness,
}) {
  const observation = {
    plate,
    frameId: `f${frameIndex}`,
    frameIndex,
    tMs,
    box: { x, y, width, height },
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    detScore,
    meanConf,
    minConf,
    plateType,
    cropRect: { x, y, width: cropWidth, height: cropHeight },
    cropRgba: cropRgba ?? flatCrop(cropWidth, cropHeight),
  };
  if (Number.isFinite(sampleIndex)) observation.sampleIndex = sampleIndex;
  if (Number.isFinite(sharpness)) observation.sharpness = sharpness;
  return observation;
}

test('기본 기하·선명도·편집 거리 함수와 상수', () => {
  assert.equal(TRACK_IOU_THRESHOLD, 0.30);
  assert.equal(TRACK_CENTER_DIST_FACTOR, 1.5);
  assert.equal(TRACK_MAX_SAMPLE_GAP, 2);
  assert.equal(TRACK_MAX_EDIT_DISTANCE, 1);
  assert.equal(TRACK_MAX_CANDIDATES, 4);
  assert.equal(OSD_MAX_COORD_DIFF_METERS, 200);

  assert.equal(computeLaplacianVariance(new Uint8ClampedArray(2 * 2 * 4), 2, 2), 0);
  assert.equal(computeLaplacianVariance(new Uint8ClampedArray(2 * 2 * 4), 4, 4), 0);
  assert.equal(computeLaplacianVariance(flatCrop(8, 6), 8, 6), 0);
  assert.ok(computeLaplacianVariance(checkerCrop(8, 6), 8, 6) > 0);

  const boxA = { x: 0, y: 0, width: 100, height: 40 };
  const boxB = { left: 50, top: 0, right: 150, bottom: 40 };
  assert.ok(Math.abs(computeBoxIoU(boxA, boxB) - 50 / 150) < 1e-9);
  assert.equal(computeBoxIoU(boxA, { x: 300, y: 0, width: 100, height: 40 }), 0);
  assert.equal(computeBoxCenterDistance(boxA, boxB), 50);
  assert.ok(Number.isFinite(computeBoxCenterDistance(boxA, boxA)));

  assert.equal(plateEditDistance('12가3456', '12가3456'), 0);
  assert.equal(plateEditDistance('12가3456', '12가3457'), 1);
  assert.equal(plateEditDistance('12가3456', '12가3478'), 2);
  assert.equal(arePlatesCompatible('12가3456', '12가3456'), true);
  assert.equal(arePlatesCompatible('12가3456', '12가3457'), true);
  assert.equal(arePlatesCompatible('12가3456', '12거3456'), true);
  assert.equal(arePlatesCompatible('12가3456', '12가3478'), false);
  assert.equal(arePlatesCompatible('12가3456', '', 1), false);
  assert.equal(arePlatesCompatible('12가3456', null, 1), false);

  const zoomObservation = makeObservation({
    plate: '12가3456',
    frameIndex: 2,
    tMs: 2000,
    x: 40,
    y: 20,
    width: 100,
    height: 30,
    detScore: 0.7,
    cropRgba: checkerCrop(20, 10),
    cropWidth: 20,
    cropHeight: 10,
  });
  const zoom = buildZoomCrop(zoomObservation);
  assert.equal(zoom.frameId, 'f2');
  assert.equal(zoom.frameIndex, 2);
  assert.equal(zoom.tMs, 2000);
  assert.equal(zoom.scale, 3);
  assert.deepEqual(zoom.box, { x: 40, y: 20, width: 100, height: 30 });
  assert.deepEqual(zoom.cropBox, { x: 40, y: 20, width: 20, height: 10 });
  assert.equal(zoom.width, 20);
  assert.equal(zoom.height, 10);
  assert.equal(zoom.targetWidth, 60);
  assert.equal(zoom.targetHeight, 30);
  assert.equal(zoom.rgba.length, 60 * 30 * 4);
  assert.ok(zoom.sharpness > 0);
  assert.equal(zoom.qualityScore, zoom.sharpness * 0.7);

  const directSharpness = buildZoomCrop({
    ...zoomObservation,
    sharpness: 12.5,
  });
  assert.equal(directSharpness.sharpness, 12.5);
  assert.equal(directSharpness.qualityScore, 12.5 * 0.7);
});

test('동일 차량 6프레임 이동은 칩 1개로 묶고 선명도×탐지 신뢰도 최선명 프레임 3배 크롭을 고른다', () => {
  const observations = [];
  for (let i = 0; i < 6; i++) {
    observations.push(makeObservation({
      plate: '12가3456',
      frameIndex: i,
      tMs: i * 1000,
      x: 100 + i * 15,
      detScore: i === 4 ? 0.99 : 0.85,
      meanConf: 0.9,
      cropRgba: i === 3 ? checkerCrop(20, 10) : flatCrop(20, 10),
    }));
  }
  const tracks = clusterVehicleTracks(observations);
  assert.equal(tracks.length, 1);
  const chip = tracks[0];
  assert.equal(chip.plate, '12가3456');
  assert.equal(chip.vehicleKind, 'car');
  assert.equal(chip.frameCount, 6);
  assert.deepEqual(chip.frameIndices, [0, 1, 2, 3, 4, 5]);
  assert.equal(chip.firstTMs, 0);
  assert.equal(chip.lastTMs, 5000);
  assert.equal(chip.observations.length, 6);
  assert.equal(chip.candidates.length, 1);
  assert.equal(chip.candidates[0].plate, '12가3456');
  assert.ok(chip.confidence > 0.8 && chip.confidence <= 1);
  assert.equal(chip.bestFrame.frameIndex, 3, '선명한 체커 프레임이 탐지점수 높은 평평한 프레임보다 우선');
  assert.equal(chip.bestFrame.frameId, 'f3');
  assert.equal(chip.bestCrop.frameIndex, 3);
  assert.equal(chip.bestCrop.scale, 3);
  assert.equal(chip.bestCrop.width, 20);
  assert.equal(chip.bestCrop.height, 10);
  assert.equal(chip.bestCrop.targetWidth, 60);
  assert.equal(chip.bestCrop.targetHeight, 30);
  assert.equal(chip.bestCrop.rgba.length, 60 * 30 * 4);
  assert.ok(chip.bestCrop.sharpness > 0);
  assert.equal(chip.bestCrop.qualityScore, chip.bestCrop.sharpness * chip.bestCrop.detScore);
});

test('한 구간에서 두 차량이 교차 주행해도 번호판과 일대일 매칭으로 칩 2개를 정확히 분리한다', () => {
  const observations = [];
  const plateA = '12가3456';
  const plateB = '34나5678';
  for (let i = 0; i < 6; i++) {
    observations.push(makeObservation({
      plate: plateA,
      frameIndex: i,
      tMs: i * 1000,
      x: 100 + i * 70,
      y: 100,
      detScore: 0.9,
      meanConf: 0.9,
    }));
    observations.push(makeObservation({
      plate: plateB,
      frameIndex: i,
      tMs: i * 1000,
      x: 450 - i * 70,
      y: 104,
      detScore: 0.9,
      meanConf: 0.9,
    }));
  }
  const tracks = clusterVehicleTracks(observations);
  assert.equal(tracks.length, 2);
  const plates = tracks.map(track => track.plate).sort();
  assert.deepEqual(plates, [plateA, plateB].sort());
  for (const track of tracks) {
    assert.equal(track.frameCount, 6);
    assert.deepEqual(track.frameIndices, [0, 1, 2, 3, 4, 5]);
    assert.equal(track.observations.length, 6);
    const observedPlates = new Set(track.observations.map(item => item.plate));
    assert.equal(observedPlates.size, 1, '두 차량 번호판이 한 트랙에 섞이지 않는다');
    assert.equal(observedPlates.has(track.plate), true);
  }
});

test('편집 거리 1 오타 프레임은 흡수해 가중 투표하고 편집 거리 2 이상 동시 출현 차량은 분리한다', () => {
  const mainPlate = '12가3456';
  const otherPlate = '12가3478';
  assert.equal(plateEditDistance(mainPlate, otherPlate), 2);
  assert.equal(arePlatesCompatible(mainPlate, otherPlate), false);

  const observations = [];
  const typoPlates = [mainPlate, mainPlate, '12가3457', '12거3456'];
  const detScores = [0.9, 0.9, 0.5, 0.4];
  const meanConfs = [0.9, 0.9, 0.5, 0.4];
  for (let i = 0; i < 4; i++) {
    observations.push(makeObservation({
      plate: typoPlates[i],
      frameIndex: i,
      tMs: i * 1000,
      x: 100 + i * 12,
      detScore: detScores[i],
      meanConf: meanConfs[i],
    }));
    observations.push(makeObservation({
      plate: otherPlate,
      frameIndex: i,
      tMs: i * 1000,
      x: 650 + i * 10,
      detScore: 0.8,
      meanConf: 0.85,
    }));
  }
  const tracks = clusterVehicleTracks(observations);
  assert.equal(tracks.length, 2);
  const mainTrack = tracks.find(track => track.plate === mainPlate);
  const otherTrack = tracks.find(track => track.plate === otherPlate);
  assert.ok(mainTrack, '가중 투표 대표 번호판은 편집 거리 1 오타를 흡수한 주 번호판');
  assert.ok(otherTrack);
  assert.equal(mainTrack.observations.length, 4);
  assert.equal(otherTrack.observations.length, 4);
  assert.deepEqual(new Set(mainTrack.observations.map(item => item.plate)), new Set(typoPlates));
  assert.equal(new Set(otherTrack.observations.map(item => item.plate)).size, 1);
  assert.equal(mainTrack.candidates[0].plate, mainPlate);
  assert.ok(mainTrack.candidates.length <= TRACK_MAX_CANDIDATES);
  assert.equal(mainTrack.vehicleKind, 'car');
  assert.equal(otherTrack.candidates[0].plate, otherPlate);
});

test('이륜차 트랙 묶기와 최대 2표본 공백 허용·3표본 공백 분리 경계', () => {
  const motoPlate = '1라87720';
  const merged = clusterVehicleTracks([
    makeObservation({
      plate: motoPlate,
      frameIndex: 0,
      sampleIndex: 0,
      tMs: 0,
      x: 100,
      plateType: 'moto',
    }),
    makeObservation({
      plate: motoPlate,
      frameIndex: 1,
      sampleIndex: 1,
      tMs: 1000,
      x: 112,
      plateType: 'moto',
    }),
    makeObservation({
      plate: motoPlate,
      frameIndex: 4,
      sampleIndex: 4,
      tMs: 4000,
      x: 128,
      plateType: 'moto',
    }),
  ]);
  assert.equal(merged.length, 1, '표본 순번 차 3(2표본 공백)까지는 같은 트랙');
  assert.equal(merged[0].plate, motoPlate);
  assert.equal(merged[0].vehicleKind, 'moto');
  assert.equal(merged[0].frameCount, 3);
  assert.deepEqual(merged[0].frameIndices, [0, 1, 4]);

  const split = clusterVehicleTracks([
    makeObservation({
      plate: motoPlate,
      frameIndex: 0,
      sampleIndex: 0,
      tMs: 0,
      x: 100,
      plateType: 'moto',
    }),
    makeObservation({
      plate: motoPlate,
      frameIndex: 1,
      sampleIndex: 1,
      tMs: 1000,
      x: 110,
      plateType: 'moto',
    }),
    makeObservation({
      plate: motoPlate,
      frameIndex: 5,
      sampleIndex: 5,
      tMs: 5000,
      x: 120,
      plateType: 'moto',
    }),
  ]);
  assert.equal(split.length, 2, '동일 번호판이어도 표본 순번 차 4(3표본 공백)는 별도 트랙');
  const early = split.find(track => track.frameIndices.includes(0));
  const late = split.find(track => track.frameIndices.includes(5));
  assert.ok(early && late);
  assert.deepEqual(early.frameIndices, [0, 1]);
  assert.deepEqual(late.frameIndices, [5]);
  assert.equal(early.plate, motoPlate);
  assert.equal(late.plate, motoPlate);
  assert.equal(early.vehicleKind, 'moto');
  assert.equal(late.vehicleKind, 'moto');
});

test('IoU 0이어도 중심 거리 1.5×박스폭 이내면 잇고 넘으면 분리한다', () => {
  const base = {
    plate: '12가3456',
    y: 0,
    width: 100,
    height: 20,
    detScore: 0.9,
    meanConf: 0.9,
  };
  const first = makeObservation({ ...base, frameIndex: 0, tMs: 0, x: 0 });
  const fastNear = makeObservation({ ...base, frameIndex: 1, tMs: 1000, x: 140 });
  assert.equal(computeBoxIoU(first.box, fastNear.box), 0, '상자 겹침은 0');
  assert.equal(computeBoxCenterDistance(first.box, fastNear.box), 140);
  assert.ok(computeBoxCenterDistance(first.box, fastNear.box) <= 100 * 1.5);
  const merged = clusterVehicleTracks([first, fastNear]);
  assert.equal(merged.length, 1, 'IoU 0이어도 중심 거리 140 <= 150이면 같은 트랙');
  assert.equal(merged[0].frameCount, 2);

  const fastFar = makeObservation({ ...base, frameIndex: 1, tMs: 1000, x: 160 });
  assert.equal(computeBoxIoU(first.box, fastFar.box), 0);
  assert.equal(computeBoxCenterDistance(first.box, fastFar.box), 160);
  const separated = clusterVehicleTracks([first, fastFar]);
  assert.equal(separated.length, 2, 'IoU 0이고 중심 거리 160 > 150이면 별도 트랙');
});

test('자동차와 이륜차는 번호판 문자열이 편집 거리 1로 비슷해도 2단계에서 합치지 않는다', () => {
  const tracks = clusterVehicleTracks([
    makeObservation({
      plate: '12가3456',
      frameIndex: 0,
      tMs: 0,
      x: 100,
      y: 100,
      plateType: 'car',
    }),
    makeObservation({
      plate: '12가3457',
      frameIndex: 1,
      tMs: 1000,
      x: 105,
      y: 100,
      plateType: 'moto',
    }),
  ]);
  assert.equal(tracks.length, 2);
  const byKind = new Map(tracks.map(track => [track.vehicleKind, track]));
  assert.equal(byKind.get('car').plate, '12가3456');
  assert.equal(byKind.get('moto').plate, '12가3457');
  assert.equal(byKind.get('car').observations[0].plateType, 'car');
  assert.equal(byKind.get('moto').observations[0].plateType, 'moto');
});

test('OSD 3프레임 연속성 합의·좌표 200m 기준·vectors/osd-text.json 전 케이스 일치', () => {
  const vectors = JSON.parse(readFileSync('contracts/direct-report-v1/vectors/osd-text.json', 'utf8'));
  for (const item of vectors.timestampCases) {
    const result = resolveOsdConsensus([
      { tMs: 0, rawText: item.raw },
      { tMs: 1000, normTime: addSeconds(item.expected, 1) },
      { tMs: 2000, normTime: addSeconds(item.expected, 2) },
    ]);
    assert.equal(result.accepted, true, `timestamp ${item.id}`);
    assert.equal(result.normTime, item.expected, `timestamp ${item.id}`);
  }
  for (const item of vectors.coordinateCases) {
    const base = '2026-09-01 08:31:27';
    const result = resolveOsdConsensus([
      { tMs: 0, rawText: `${base} ${item.raw}` },
      { tMs: 1000, normTime: addSeconds(base, 1), lat: item.expected.lat, lon: item.expected.lon },
      { tMs: 2000, normTime: addSeconds(base, 2), lat: item.expected.lat, lon: item.expected.lon },
    ]);
    assert.equal(result.accepted, true, `coord ${item.id}`);
    assert.equal(result.location.lat, item.expected.lat, `coord lat ${item.id}`);
    assert.equal(result.location.lon, item.expected.lon, `coord lon ${item.id}`);
  }
  for (const item of vectors.negativeCases) {
    if (item.expected.normTime) {
      const result = resolveOsdConsensus([
        { tMs: 0, rawText: item.raw },
        { tMs: 1000, normTime: addSeconds(item.expected.normTime, 1) },
        { tMs: 2000, normTime: addSeconds(item.expected.normTime, 2) },
      ]);
      assert.equal(result.accepted, true, `negative rescue ${item.id}`);
      assert.equal(result.normTime, item.expected.normTime, `negative rescue ${item.id}`);
    } else {
      const result = resolveOsdConsensus([
        { tMs: 0, rawText: item.raw },
        { tMs: 1000, normTime: '2026-09-01 08:31:28' },
        { tMs: 2000, normTime: '2026-09-01 08:31:29' },
      ]);
      assert.equal(result.accepted, false, `negative rejected ${item.id}`);
      assert.equal(result.reason, 'CONTINUITY_UNREADABLE', `negative reason state ${item.id}`);
      assert.equal(result.rejectedReason, item.expected.rejectedReason, `negative reason ${item.id}`);
    }
  }
  for (const item of vectors.continuityCases) {
    const frames = item.frameTimesMs.map((tMs, index) => ({
      tMs,
      rawText: item.ocrTimes[index],
    }));
    const result = resolveOsdConsensus(frames);
    assert.equal(result.accepted, item.expected.accepted, `continuity accepted ${item.id}`);
    assert.equal(result.normTime, item.expected.normTime, `continuity normTime ${item.id}`);
    if (item.expected.accepted) {
      assert.deepEqual(result.deltasSec, item.expected.deltasSec, `continuity deltas ${item.id}`);
      assert.equal(result.frameCount, 3);
      assert.ok(result.datetime);
      assert.equal(result.datetime.isoLocal, '2026-09-01T08:31:27');
      assert.equal(result.maxDistanceMeters, 0);
    } else if (item.expected.reason) {
      assert.equal(result.reason, item.expected.reason, `continuity reason ${item.id}`);
    }
  }

  const eventFrames = [
    { tMs: 0, rawText: '2026-09-01 08:31:27' },
    { tMs: 1000, rawText: '2026-09-01 08:31:28' },
    { tMs: 2000, rawText: '2026-09-01 08:31:29' },
  ];
  const withEvent = resolveOsdConsensus(eventFrames, { tEventMs: 1000 });
  assert.equal(withEvent.accepted, true);
  assert.equal(withEvent.normTime, '2026-09-01 08:31:28', 'tEventMs 프레임 시각을 대표로 쓴다');
  assert.deepEqual(withEvent.deltasSec, [1, 1]);

  const nearLocation = resolveOsdConsensus([
    { tMs: 0, normTime: '2026-09-01 08:31:27', lat: 37.5665, lon: 126.9780, confidence: 0.95 },
    { tMs: 1000, normTime: '2026-09-01 08:31:28', lat: 37.5668, lon: 126.9782, confidence: 0.96 },
    { tMs: 2000, normTime: '2026-09-01 08:31:29', lat: 37.5670, lon: 126.9784, confidence: 0.94 },
  ]);
  assert.equal(nearLocation.accepted, true);
  assert.equal(nearLocation.frameCount, 3);
  assert.ok(nearLocation.maxDistanceMeters > 0 && nearLocation.maxDistanceMeters < 200);
  assert.ok(nearLocation.location);
  assert.ok(Math.abs(nearLocation.location.lat - 37.5668) < 1e-6);
  assert.ok(nearLocation.confidence > 0.9);

  const farLocation = resolveOsdConsensus([
    { tMs: 0, normTime: '2026-09-01 08:31:27', lat: 37.5665, lon: 126.9780 },
    { tMs: 1000, normTime: '2026-09-01 08:31:28', lat: 37.5665, lon: 126.9780 },
    { tMs: 2000, normTime: '2026-09-01 08:31:29', lat: 37.5765, lon: 126.9880 },
  ]);
  assert.equal(farLocation.accepted, false);
  assert.equal(farLocation.reason, 'LOCATION_MISMATCH');
  assert.ok(farLocation.maxDistanceMeters > 200);
  assert.deepEqual(farLocation.deltasSec, [1, 1]);

  const negativeFrame = resolveOsdConsensus([
    { tMs: 0, rawText: '2026-09-01 08:31:27' },
    { tMs: 1000, rawText: '저장일시 2026-09-01 08:31:28' },
    { tMs: 2000, rawText: '2026-09-01 08:31:29' },
  ]);
  assert.equal(negativeFrame.accepted, false);
  assert.equal(negativeFrame.reason, 'CONTINUITY_UNREADABLE');
  assert.equal(negativeFrame.rejectedReason, 'saved_time');

  const fewer = resolveOsdConsensus([{ tMs: 0, rawText: '2026-09-01 08:31:27' }]);
  assert.equal(fewer.accepted, false);
  assert.equal(fewer.reason, 'CONTINUITY_UNREADABLE');
  assert.equal(fewer.deltasSec, null);
});
