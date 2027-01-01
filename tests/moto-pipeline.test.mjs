// 이륜차 번호판 인식 모듈·자동차 2줄 경합·다중 사진 투표·실제 ONNX 모델 로드 검증입니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createOrtRuntime } from '../src/ortRuntime.js';
import {
  DET_INPUT_SIZE,
  DET_STRIDES,
  PLATE_CHARSET,
  aggregatePlateCandidates,
  ctcGreedyDecode as carCtcGreedyDecode,
  detectAndRecognizePlates,
} from '../src/platePipeline.js';
import {
  MOTO_CONFIG_PATH,
  MOTO_KEYPOINT_EXPAND_FACTOR,
  MOTO_MAX_ASPECT,
  MOTO_MIN_ASPECT,
  MOTO_NEW_PLATE_REGEX,
  MOTO_OLD_PLATE_REGEX,
  MOTO_REC_HEIGHT,
  MOTO_REC_MODEL_PATH,
  MOTO_REC_WIDTH,
  NEW_MOTO_HANGUL,
  NEW_MOTO_HANGUL_SET,
  OLD_MOTO_HANGUL,
  OLD_MOTO_HANGUL_SET,
  ctcPrefixBeamSearch,
  decodeMotoBeamWithDict,
  levenshteinDistance,
  loadMotoConfig,
  normalizeMotoPlate,
  postprocessMotoPlate,
  recognizeMotoCrop,
  rgbaToMotoRecTensor,
  selectBestPlateCandidate,
  shouldRunMotoRecognition,
  snapSigungu,
} from '../src/motoPipeline.js';

const SELF_BASE = 'chrome-extension://selfext/infer.html';
const SELF_ORIGIN = 'chrome-extension://selfext';
const motoConfigText = readFileSync('models/moto_config.json', 'utf8');
const motoConfig = JSON.parse(motoConfigText);
const motoConfigBytes = new Uint8Array(Buffer.from(motoConfigText, 'utf8'));
const motoCharset = motoConfig.chars;
const sigmoidInv = p => Math.log(p / (1 - p));

function makeMockOrt({ detResponses = [], carRecResponses = [], motoRecResponses = [] } = {}) {
  const calls = { create: [], detRuns: [], carRecRuns: [], motoRecRuns: [], released: 0 };
  const detQueue = [...detResponses];
  const carQueue = [...carRecResponses];
  const motoQueue = [...motoRecResponses];
  class Tensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }
  const ortImpl = {
    env: { wasm: {} },
    Tensor,
    InferenceSession: {
      create: async (bytes, options) => {
        calls.create.push({ bytes, options });
        return {
          run: async feeds => {
            const tensor = feeds.images ?? feeds.input ?? Object.values(feeds)[0];
            if (feeds.images) {
              calls.detRuns.push(tensor);
              return detQueue.shift();
            }
            if (tensor.dims?.[2] === MOTO_REC_HEIGHT && tensor.dims?.[3] === MOTO_REC_WIDTH) {
              calls.motoRecRuns.push(tensor);
              return motoQueue.shift();
            }
            calls.carRecRuns.push(tensor);
            return carQueue.shift();
          },
          release: async () => { calls.released++; },
        };
      },
    },
  };
  return { ortImpl, calls };
}

function makeTestRuntime(mockOrt, loaded = []) {
  return createOrtRuntime({
    ortImpl: mockOrt.ortImpl,
    loadBytes: async url => {
      loaded.push(url);
      return String(url).endsWith(`/${MOTO_CONFIG_PATH}`)
        ? motoConfigBytes
        : new Uint8Array([1, 2, 3]);
    },
    baseHref: SELF_BASE,
  });
}

function anchorIndexFor(stride, gx, gy) {
  const grid = DET_INPUT_SIZE / stride;
  let offset = 0;
  for (const s of DET_STRIDES) {
    if (s === stride) return offset + gy * grid + gx;
    offset += (DET_INPUT_SIZE / s) ** 2;
  }
  throw new Error(`unknown stride ${stride}`);
}

function makeDetOutput(specs) {
  const totalAnchors = DET_STRIDES.reduce((sum, stride) => sum + (DET_INPUT_SIZE / stride) ** 2, 0);
  const out = new Float32Array(totalAnchors * 15);
  out.fill(-8);
  for (const spec of specs) {
    const stride = spec.stride ?? 8;
    const gx = spec.gx ?? 0;
    const gy = spec.gy ?? 0;
    const base = anchorIndexFor(stride, gx, gy) * 15;
    const obj = spec.obj ?? 0.95;
    const is2Line = Boolean(spec.is2Line);
    const cls0 = is2Line ? 0.02 : 0.95;
    const cls1 = is2Line ? 0.95 : 0.02;
    const cx = spec.cx ?? 320;
    const cy = spec.cy ?? 320;
    const w = spec.w ?? 160;
    const h = spec.h ?? 100;
    out[base] = cx;
    out[base + 1] = cy;
    out[base + 2] = w;
    out[base + 3] = h;
    out[base + 4] = sigmoidInv(obj);
    out[base + 5] = sigmoidInv(cls0);
    out[base + 6] = sigmoidInv(cls1);
    const kps = spec.keypoints ?? [
      { x: cx - w / 2, y: cy - h / 2 },
      { x: cx + w / 2, y: cy - h / 2 },
      { x: cx + w / 2, y: cy + h / 2 },
      { x: cx - w / 2, y: cy + h / 2 },
    ];
    for (let k = 0; k < 4; k++) {
      out[base + 7 + k * 2] = kps[k].x;
      out[base + 8 + k * 2] = kps[k].y;
    }
  }
  return { detections: out };
}

function makeRecLogits(text, charset, { peak = 12, repeat = 2, steps = 96 } = {}) {
  const classes = charset.length + 1;
  const logits = new Float32Array(steps * classes);
  [...text].forEach((ch, index) => {
    const id = charset.indexOf(ch) + 1;
    assert.ok(id >= 1, `charset missing ${ch}`);
    for (let r = 0; r < repeat; r++) {
      const t = 1 + index * (repeat + 1) + r;
      if (t < steps) logits[t * classes + id] = peak;
    }
  });
  return { logits };
}

function makeBlankLogits(charset, steps = 96) {
  return { logits: new Float32Array(steps * (charset.length + 1)) };
}

function solidRgba(width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) out.set([120, 180, 220, 255], i * 4);
  return out;
}

function makeFakeBitmap(width = 640, height = 640) {
  return {
    width,
    height,
    rgba: solidRgba(width, height),
    closed: false,
    close() { this.closed = true; },
  };
}

function readFakeBitmapRgba(bitmap, sx, sy, sw, sh) {
  const x = Math.max(0, Math.min(bitmap.width - 1, Math.round(sx)));
  const y = Math.max(0, Math.min(bitmap.height - 1, Math.round(sy)));
  const width = Math.max(1, Math.min(bitmap.width - x, Math.round(sw)));
  const height = Math.max(1, Math.min(bitmap.height - y, Math.round(sh)));
  const out = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((y + row) * bitmap.width + x) * 4;
    out.set(bitmap.rgba.subarray(from, from + width * 4), row * width * 4);
  }
  return out;
}

function motoDetectionSpec() {
  return { stride: 16, gx: 0, gy: 0, cx: 320, cy: 320, w: 160, h: 100, is2Line: true };
}

test('실제 moto_config.json 스키마, 런타임별 1회 캐시, same-origin 바이트 로드, 텐서 정규화', async () => {
  assert.equal(motoConfig.schema_version, 1);
  assert.equal(motoConfig.ctc_blank_index, 0);
  assert.equal(motoConfig.chars.length, 167);
  assert.ok(motoConfig.sigungu_dict.length >= 229);
  assert.deepEqual(motoConfig.input_size, [256, 128]);
  assert.deepEqual(motoConfig.normalize, {
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
  });

  const loaded = [];
  const runtime = makeTestRuntime(makeMockOrt(), loaded);
  const first = await loadMotoConfig(runtime);
  const second = await loadMotoConfig(runtime);
  assert.equal(first, second);
  assert.deepEqual(first, motoConfig);
  assert.deepEqual(loaded, [`${SELF_ORIGIN}/${MOTO_CONFIG_PATH}`]);

  const otherLoaded = [];
  const other = makeTestRuntime(makeMockOrt(), otherLoaded);
  assert.deepEqual(await loadMotoConfig(other), motoConfig);
  assert.deepEqual(otherLoaded, [`${SELF_ORIGIN}/${MOTO_CONFIG_PATH}`]);

  const tensor = rgbaToMotoRecTensor(new Uint8ClampedArray([255, 0, 128, 255]));
  assert.equal(tensor.length, 3 * MOTO_REC_HEIGHT * MOTO_REC_WIDTH);
  assert.ok(Math.abs(tensor[0] - 1) < 1e-6);
  assert.ok(Math.abs(tensor[MOTO_REC_HEIGHT * MOTO_REC_WIDTH] + 1) < 1e-6);
  assert.ok(Math.abs(tensor[2 * MOTO_REC_HEIGHT * MOTO_REC_WIDTH] - (128 / 255 - 0.5) / 0.5) < 1e-6);
});

test('구형 이륜차 시군구 정확 일치', () => {
  for (const plate of ['서울강남너6284', '충남천안바7188', '세종가1234']) {
    const result = postprocessMotoPlate(plate, motoConfig.sigungu_dict);
    assert.equal(result.plate, plate);
    assert.equal(result.format, 'moto_old');
    assert.equal(result.snapped, false);
    assert.equal(result.distance, 0);
    assert.equal(normalizeMotoPlate(plate, motoConfig.sigungu_dict), plate);
  }
});

test('구형 이륜차 시군구 편집거리 1 스냅', () => {
  const cases = [
    ['서울강낭너6284', '서울강남너6284'],
    ['충남천암바7188', '충남천안바7188'],
    ['인천미추올가1234', '인천미추홀가1234'],
  ];
  assert.equal(levenshteinDistance('kitten', 'sitting'), 3);
  assert.equal(levenshteinDistance('', ''), 0);
  assert.equal(snapSigungu('서울강남', motoConfig.sigungu_dict).snapped, false);
  for (const [raw, expected] of cases) {
    const result = postprocessMotoPlate(raw, motoConfig.sigungu_dict);
    assert.equal(result.plate, expected);
    assert.equal(result.format, 'moto_old');
    assert.equal(result.snapped, true);
    assert.equal(result.distance, 1);
    assert.equal(normalizeMotoPlate(raw, motoConfig.sigungu_dict), expected);
  }
});

test('구형 이륜차 시군구 편집거리 2 이상 기각', () => {
  assert.equal(snapSigungu('완전오류', motoConfig.sigungu_dict), null);
  for (const raw of ['완전오류너6284', '서울가나바1234', '가나다라아9999']) {
    assert.equal(postprocessMotoPlate(raw, motoConfig.sigungu_dict), null, raw);
    assert.equal(normalizeMotoPlate(raw, motoConfig.sigungu_dict), null, raw);
  }
  assert.equal(postprocessMotoPlate(null, motoConfig.sigungu_dict), null);
  assert.equal(postprocessMotoPlate('  서울강남너6284  ', motoConfig.sigungu_dict).plate, '서울강남너6284');
});

test('2026 신형 전국번호판 정규식 통과와 경계 기각', () => {
  assert.equal(MOTO_NEW_PLATE_REGEX.test('1라87720'), true);
  assert.equal(MOTO_NEW_PLATE_REGEX.test('1너84040'), true);
  assert.equal(MOTO_OLD_PLATE_REGEX.test('서울강남너6284'), true);
  for (const invalid of ['12라87720', '1라8772', '1라877200', '가나12345']) {
    assert.equal(MOTO_NEW_PLATE_REGEX.test(invalid), false, invalid);
    assert.equal(postprocessMotoPlate(invalid, motoConfig.sigungu_dict), null, invalid);
  }
  const newPlate = postprocessMotoPlate('1라87720', motoConfig.sigungu_dict);
  assert.deepEqual(newPlate, {
    plate: '1라87720',
    format: 'moto_new',
    snapped: false,
    distance: 0,
  });
});

test('shouldRunMotoRecognition 종횡비와 classId 조건', () => {
  assert.equal(MOTO_MIN_ASPECT, 1.10);
  assert.equal(MOTO_MAX_ASPECT, 2.35);
  assert.equal(MOTO_KEYPOINT_EXPAND_FACTOR, 1.09);
  const box = aspect => ({ left: 0, top: 0, right: aspect * 100, bottom: 100 });
  assert.equal(shouldRunMotoRecognition({ ...box(4.3), classId: 0 }), false, '1줄 승용차 미실행');
  assert.equal(shouldRunMotoRecognition({ ...box(4.3), classId: 1 }), true, 'classId 1 강제 실행');
  assert.equal(shouldRunMotoRecognition(box(1.10)), true);
  assert.equal(shouldRunMotoRecognition(box(2.35)), true);
  assert.equal(shouldRunMotoRecognition(box(1.09)), false);
  assert.equal(shouldRunMotoRecognition(box(2.36)), false);
  assert.equal(shouldRunMotoRecognition({ left: 0, top: 0, right: 0, bottom: 100 }), false);
  assert.equal(shouldRunMotoRecognition(null), false);
});

test('2줄 트럭 vs 이륜차 경합: 자동차·이륜차 확신도 비교와 단독 유효 채택', async () => {
  const car = { plate: '전남70자2779', meanConf: 0.9, minConf: 0.8, plateType: 'car' };
  const moto = { plate: '서울강남너6284', meanConf: 0.7, minConf: 0.6, plateType: 'moto' };
  assert.equal(selectBestPlateCandidate(car, moto).plate, '전남70자2779');
  assert.equal(selectBestPlateCandidate(car, { ...moto, meanConf: 0.95 }).plate, '서울강남너6284');
  assert.equal(selectBestPlateCandidate(car, { ...moto, meanConf: 0.9, minConf: 0.85 }).plate, '서울강남너6284');
  assert.equal(selectBestPlateCandidate(car, { ...moto, meanConf: 0.9, minConf: 0.8 }).plate, '전남70자2779', '동률은 자동차 우선');
  assert.equal(selectBestPlateCandidate(car, null).plateType, 'car');
  assert.equal(selectBestPlateCandidate(null, moto).plateType, 'moto');
  assert.equal(selectBestPlateCandidate(null, null), null);

  const det = makeDetOutput([motoDetectionSpec()]);
  const cases = [
    { name: '자동차 확신도 우세', carText: '전남70자2779', carPeak: 12, motoText: '서울강남너6284', motoPeak: 2, expected: '전남70자2779' },
    { name: '이륜차 확신도 우세', carText: '전남70자2779', carPeak: 2, motoText: '1너84040', motoPeak: 12, expected: '1너84040' },
    { name: '이륜차만 유효', carText: null, carPeak: 0, motoText: '서울강남너6284', motoPeak: 12, expected: '서울강남너6284' },
    { name: '자동차만 유효', carText: '전남70자2779', carPeak: 12, motoText: null, motoPeak: 0, expected: '전남70자2779' },
  ];
  for (const entry of cases) {
    const mock = makeMockOrt({
      detResponses: [det],
      carRecResponses: [entry.carText ? makeRecLogits(entry.carText, PLATE_CHARSET, { peak: entry.carPeak }) : makeBlankLogits(PLATE_CHARSET)],
      motoRecResponses: [entry.motoText ? makeRecLogits(entry.motoText, motoCharset, { peak: entry.motoPeak }) : makeBlankLogits(motoCharset)],
    });
    const result = await detectAndRecognizePlates([{ name: 'comp.jpg' }], {
      ortRuntime: makeTestRuntime(mock),
      decodeImage: async () => makeFakeBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.length, 1, entry.name);
    assert.equal(result[0].plate, entry.expected, entry.name);
    assert.equal(mock.calls.detRuns.length, 1, entry.name);
    assert.equal(mock.calls.carRecRuns.length, 1, entry.name);
    assert.equal(mock.calls.motoRecRuns.length, 1, entry.name);
    assert.deepEqual(mock.calls.motoRecRuns[0].dims, [1, 3, MOTO_REC_HEIGHT, MOTO_REC_WIDTH]);
  }
});

test('detectAndRecognizePlates 다중 사진 투표로 구형 스냅·2026 신형 이륜차 후보 집계', async () => {
  const det = makeDetOutput([motoDetectionSpec()]);
  const mock = makeMockOrt({
    detResponses: [det, det, det],
    carRecResponses: [makeBlankLogits(PLATE_CHARSET), makeBlankLogits(PLATE_CHARSET), makeBlankLogits(PLATE_CHARSET)],
    motoRecResponses: [
      makeRecLogits('충남천암바7188', motoCharset),
      makeRecLogits('충남천안바7188', motoCharset),
      makeRecLogits('1너84040', motoCharset),
    ],
  });
  const loaded = [];
  const result = await detectAndRecognizePlates([{ name: 'a.jpg' }, { name: 'b.jpg' }, { name: 'c.jpg' }], {
    ortRuntime: makeTestRuntime(mock, loaded),
    decodeImage: async () => makeFakeBitmap(),
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.deepEqual(result.map(c => c.plate), ['충남천안바7188', '1너84040']);
  assert.equal(result[0].matchedPhotos, 2, '구형 스냅 결과는 2장에서 투표로 집계');
  assert.deepEqual(result[0].fileIndices, [0, 1]);
  assert.equal(result[1].matchedPhotos, 1);
  assert.deepEqual(result[1].fileIndices, [2]);
  assert.ok(loaded.includes(`${SELF_ORIGIN}/${MOTO_CONFIG_PATH}`));
  assert.ok(loaded.includes(`${SELF_ORIGIN}/${MOTO_REC_MODEL_PATH}`));
  assert.equal(mock.calls.motoRecRuns.length, 3);

  // sigunguDict 없이 집계할 때는 신형만 허용하고 구형·무효 문자열은 기각한다.
  const withoutDict = aggregatePlateCandidates([
    { plate: '1너84040', plateType: 'moto', meanConf: 0.9, detScore: 0.9, fileIndex: 0 },
    { plate: '서울강남너6284', plateType: 'car', meanConf: 0.9, detScore: 0.9, fileIndex: 1 },
    { plate: 'bad', plateType: 'moto', meanConf: 1, detScore: 1, fileIndex: 2 },
  ]);
  assert.deepEqual(withoutDict.map(c => c.plate), ['1너84040']);
});

test('실제 ONNX 모델 로드: models/moto_rec_v6_fp32.onnx 더미 추론 logits shape [1, 128, 168]', async () => {
  // Node ESM의 onnxruntime-web/wasm은 file:// wasm을 fetch하지 못하므로 로컬 패키지의 CJS 진입점으로 로드한다.
  const ort = createRequire(resolve('package.json'))('onnxruntime-web/wasm');
  const bytes = readFileSync('models/moto_rec_v6_fp32.onnx');
  const session = await ort.InferenceSession.create(bytes);
  try {
    const plane = MOTO_REC_HEIGHT * MOTO_REC_WIDTH;
    const tensor = new ort.Tensor('float32', new Float32Array(3 * plane), [1, 3, MOTO_REC_HEIGHT, MOTO_REC_WIDTH]);
    const out = await session.run({ input: tensor });
    assert.deepEqual(out.logits.dims, [1, 128, motoCharset.length + 1]);
    assert.equal(out.logits.data.length, 128 * 168);
  } finally {
    await session.release();
  }
});

function makeStepLogits(charset, steps, entries) {
  const classes = charset.length + 1;
  const data = new Float32Array(steps * classes);
  for (let t = 0; t < steps; t++) data[t * classes] = 8;
  for (const entry of entries) {
    for (const [ch, peak] of Object.entries(entry.scores)) {
      const id = charset.indexOf(ch) + 1;
      assert.ok(id >= 1, `charset missing ${ch}`);
      data[entry.t * classes + id] = peak;
    }
  }
  return data;
}

function makeSequentialLogits(text, charset, { steps = 32, peak = 12 } = {}) {
  const entries = [];
  [...text].forEach((ch, index) => {
    entries.push({ t: index + 1, scores: { [ch]: peak } });
  });
  return { logits: makeStepLogits(charset, steps, entries), steps };
}

test('OLD/NEW 용도 한글 집합이 train_moto_rec.py 정의와 일치', () => {
  assert.equal(OLD_MOTO_HANGUL.length, 25);
  assert.equal(NEW_MOTO_HANGUL.length, 40);
  assert.equal(OLD_MOTO_HANGUL_SET.size, 25);
  assert.equal(NEW_MOTO_HANGUL_SET.size, 40);
  for (const ch of OLD_MOTO_HANGUL) assert.ok(OLD_MOTO_HANGUL_SET.has(ch), ch);
  for (const ch of NEW_MOTO_HANGUL) assert.ok(NEW_MOTO_HANGUL_SET.has(ch), ch);
  assert.ok(OLD_MOTO_HANGUL_SET.has('임'));
  assert.equal(OLD_MOTO_HANGUL_SET.has('고'), false);
  assert.ok(NEW_MOTO_HANGUL_SET.has('고'));
  assert.equal(NEW_MOTO_HANGUL_SET.has('차'), false);
});

test('ctcPrefixBeamSearch: 타임스텝 확률 합산 상위 빔 정렬과 빠른 실행', () => {
  const { logits, steps } = makeSequentialLogits('1너84040', motoCharset);
  const classes = motoCharset.length + 1;
  const start = performance.now();
  const beams = ctcPrefixBeamSearch(logits, steps, classes, motoCharset);
  const elapsed = performance.now() - start;
  assert.ok(beams.length > 0 && beams.length <= 10);
  assert.equal(beams[0].text, '1너84040');
  assert.ok(Number.isFinite(beams[0].logScore));
  for (let i = 1; i < beams.length; i++) {
    assert.ok(beams[i - 1].logScore >= beams[i].logScore, 'logScore 내림차순 정렬');
  }
  assert.ok(elapsed < 100, `beam search took ${elapsed}ms`);

  // 전체 128 타임스텝 성능(실모델 출력 크기)도 1회 수 ms 수준으로 유지한다.
  const full = makeStepLogits(motoCharset, 128, [
    { t: 2, scores: { '서': 12 } }, { t: 4, scores: { '울': 12 } }, { t: 6, scores: { '강': 12 } },
    { t: 8, scores: { '남': 12 } }, { t: 10, scores: { '바': 12 } }, { t: 12, scores: { '1': 12 } },
    { t: 14, scores: { '2': 12 } }, { t: 16, scores: { '3': 12 } }, { t: 18, scores: { '4': 12 } },
  ]);
  const t0 = performance.now();
  const fullBeams = ctcPrefixBeamSearch(full, 128, classes, motoCharset);
  const fullElapsed = performance.now() - t0;
  assert.equal(fullBeams[0].text, '서울강남바1234');
  assert.ok(fullElapsed < 100, `128-step beam search took ${fullElapsed}ms`);

  assert.deepEqual(ctcPrefixBeamSearch(logits, 0, classes, motoCharset), []);
  assert.deepEqual(ctcPrefixBeamSearch(logits, steps, 0, motoCharset), []);
  assert.deepEqual(ctcPrefixBeamSearch(new Float32Array(4), 2, classes, motoCharset), []);
  assert.deepEqual(ctcPrefixBeamSearch(null, 2, classes, motoCharset), []);
});

test('decodeMotoBeamWithDict: greedy 1글자 오타를 2순위 시군구 빔으로 교정', () => {
  const steps = 24;
  const entries = [];
  [...'서울강암바1234'].forEach((ch, index) => {
    entries.push({ t: index + 1, scores: { [ch]: 12 } });
  });
  // 4번째 글자 타임스텝에서 '암'(greedy 1순위, 사전 없음)과 '동'(2순위 빔, 사전 정확 일치)을 경합시킨다.
  entries[3].scores = { '암': 12, '동': 11.95 };
  const logits = makeStepLogits(motoCharset, steps, entries);
  const classes = motoCharset.length + 1;
  const decoded = decodeMotoBeamWithDict(logits, steps, classes, motoConfig);
  assert.equal(decoded.rawText, '서울강암바1234');
  assert.equal(decoded.plate, '서울강동바1234', '정확 사전 빔(+0.15)이 스냅 빔(-1.35)보다 우선');
  assert.equal(decoded.format, 'moto_old');
  assert.equal(decoded.snapped, false);
  assert.equal(decoded.distance, 0);
  assert.notEqual(decoded.plate, postprocessMotoPlate(decoded.rawText, motoConfig.sigungu_dict).plate);
  assert.equal(postprocessMotoPlate(decoded.rawText, motoConfig.sigungu_dict).plate, '서울강남바1234');

  const greedy = carCtcGreedyDecode(logits, motoCharset, 0);
  assert.equal(decoded.meanConf, greedy.meanConf, 'meanConf는 greedy 평균 확신도 유지');
  assert.equal(decoded.minConf, greedy.minConf);
  assert.ok(decoded.meanConf > 0 && decoded.meanConf < 1);
});

test('decodeMotoBeamWithDict: 2026 신형 빔 매칭, 무효 용도 한글 기각, 확신도 주입 유지', () => {
  const classes = motoCharset.length + 1;
  const newLogits = makeSequentialLogits('1너84040', motoCharset);
  const newDecoded = decodeMotoBeamWithDict(newLogits.logits, newLogits.steps, classes, motoConfig);
  assert.equal(newDecoded.plate, '1너84040');
  assert.equal(newDecoded.rawText, '1너84040');
  assert.equal(newDecoded.format, 'moto_new');
  assert.equal(newDecoded.snapped, false);
  assert.equal(newDecoded.distance, 0);
  assert.equal(newDecoded.meanConf, carCtcGreedyDecode(newLogits.logits, motoCharset, 0).meanConf);

  // 빈도 높은 '바'가 2순위 빔으로 남아 있고 greedy 1순위 '고'는 구형 용도 한글 집합에 없어 기각된다.
  const steps = 24;
  const entries = [];
  [...'서울강남고1234'].forEach((ch, index) => {
    entries.push({ t: index + 1, scores: { [ch]: 12 } });
  });
  entries[4].scores = { '고': 12, '바': 11.95 };
  const invalidUsageLogits = makeStepLogits(motoCharset, steps, entries);
  const fixed = decodeMotoBeamWithDict(invalidUsageLogits, steps, classes, motoConfig);
  assert.equal(fixed.rawText, '서울강남고1234');
  assert.equal(fixed.plate, '서울강남바1234');
  assert.equal(fixed.format, 'moto_old');

  // 유효한 빔이 하나도 없고 폴백도 실패하면 null.
  const invalid = makeSequentialLogits('가나다라고1234', motoCharset);
  assert.equal(decodeMotoBeamWithDict(invalid.logits, invalid.steps, classes, motoConfig), null);

  const stubGreedy = { text: '서울강남바1234', meanConf: 0.4321, minConf: 0.1234 };
  const withStub = decodeMotoBeamWithDict(newLogits.logits, newLogits.steps, classes, motoConfig, {
    ctcGreedyDecode: () => stubGreedy,
  });
  assert.equal(withStub.plate, '1너84040');
  assert.equal(withStub.rawText, '서울강남바1234');
  assert.equal(withStub.meanConf, 0.4321);
  assert.equal(withStub.minConf, 0.1234);
});

test('recognizeMotoCrop이 실제 beam 경로로 greedy 오타를 2순위 빔 시군구로 교정', async () => {
  const steps = 24;
  const entries = [];
  [...'서울강암바1234'].forEach((ch, index) => {
    entries.push({ t: index + 1, scores: { [ch]: 12 } });
  });
  entries[3].scores = { '암': 12, '동': 11.95 };
  const logits = makeStepLogits(motoCharset, steps, entries);
  let capturedDims = null;
  const motoSession = {
    run: async feeds => {
      capturedDims = feeds.input.dims;
      return { logits: { data: logits, dims: [1, steps, motoCharset.length + 1] } };
    },
  };
  const result = await recognizeMotoCrop(new Uint8ClampedArray(640 * 640 * 4), 640, 640, {
    left: 100, top: 100, right: 300, bottom: 240,
  }, {
    warpPlateCropRgba: () => ({
      rgba: new Uint8ClampedArray(MOTO_REC_WIDTH * MOTO_REC_HEIGHT * 4),
      width: MOTO_REC_WIDTH,
      height: MOTO_REC_HEIGHT,
    }),
    ctcGreedyDecode: carCtcGreedyDecode,
    motoSession,
    config: motoConfig,
  });
  assert.deepEqual(capturedDims, [1, 3, MOTO_REC_HEIGHT, MOTO_REC_WIDTH]);
  assert.equal(result.plate, '서울강동바1234');
  assert.equal(result.rawText, '서울강암바1234');
  assert.equal(result.format, 'moto_old');
  assert.equal(result.snapped, false);
  assert.equal(result.distance, 0);
  assert.equal(result.plateType, 'moto');
  assert.equal(result.meanConf, carCtcGreedyDecode(logits, motoCharset, 0).meanConf);
});
