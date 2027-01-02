// ORT 런타임 보안·캐시, 원본 해상도 4-corner 번호판 파이프라인, 숨김 화면 3단계 스트리밍 검증입니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ortRuntime, {
  ALLOWED_LOCAL_PREFIXES,
  createOrtRuntime,
  installSameOriginFetchGuard,
  resolveSameOriginUrl,
} from '../src/ortRuntime.js';
import {
  DET_CONF_TH,
  DET_INPUT_SIZE,
  DET_IOU_TH,
  DET_MAX_DETECTIONS,
  DET_MULTISCALE_MAX_SIDE,
  DET_MULTISCALE_MIN_PANEL_SIDE,
  DET_PAD_RGB,
  DET_STRIDES,
  KEYPOINT_EXPAND_FACTOR,
  ONE_LINE_SIZE,
  PLATE_CHARSET,
  PLATE_DET_MODEL_PATH,
  PLATE_REC_MODEL_PATH,
  REC_HEIGHT,
  REC_WIDTH,
  TWO_LINE_BOTTOM_Y,
  TWO_LINE_TOP_Y,
  TWO_LINE_WARP_SIZE,
  aggregatePlateCandidates,
  buildDynamicDetInputFromRgba,
  buildLetterboxFromRgba,
  ctcGreedyDecode,
  decodePlateDetections,
  detectAndRecognizePlates,
  detectCollagePanels,
  detectPlateObservationsInBitmap,
  detectPlatesInBitmap,
  normalizeKoreanPlate,
  rgbaToRecTensor,
  stitchTwoLineRgba,
  warpPlateCropRgba,
} from '../src/platePipeline.js';
import {
  MOTO_KEYPOINT_EXPAND_FACTOR,
  MOTO_REC_HEIGHT,
  MOTO_REC_MODEL_PATH,
  MOTO_REC_WIDTH,
} from '../src/motoPipeline.js';
import { OSD_DET_HEIGHT, OSD_DET_MODEL_PATH, OSD_DET_WIDTH, OSD_REC_HEIGHT, OSD_REC_MODEL_PATH, OSD_REC_WIDTH } from '../src/osdPipeline.js';

const SELF_BASE = 'chrome-extension://selfext/infer.html';
const SELF_ORIGIN = 'chrome-extension://selfext';
const sigmoidInv = p => Math.log(p / (1 - p));

function makeMockOrt({
  detResponses = [],
  recResponses = [],
  motoRecResponses = [],
  osdDetResponses = [],
  osdRecResponses = [],
  failOsdDet = false,
  onSessionCreate,
} = {}) {
  const calls = {
    create: [],
    detRuns: [],
    recRuns: [],
    motoRecRuns: [],
    osdDetRuns: [],
    osdRecRuns: [],
    released: 0,
  };
  const detQueue = [...detResponses];
  const recQueue = [...recResponses];
  const motoQueue = [...motoRecResponses];
  const osdDetQueue = [...osdDetResponses];
  const osdRecQueue = [...osdRecResponses];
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
        onSessionCreate?.(bytes, options);
        return {
          run: async feeds => {
            const tensor = feeds.images ?? feeds.input ?? Object.values(feeds)[0];
            if (feeds.images) {
              if (tensor.dims?.[2] === OSD_DET_HEIGHT && tensor.dims?.[3] === OSD_DET_WIDTH) {
                calls.osdDetRuns.push(tensor);
                if (failOsdDet) throw new Error('OSD_DET_FAILED');
                return osdDetQueue.shift() ?? { detections: new Float32Array(7) };
              }
              calls.detRuns.push(tensor);
              return detQueue.shift();
            }
            if (tensor.dims?.[2] === MOTO_REC_HEIGHT && tensor.dims?.[3] === MOTO_REC_WIDTH) {
              calls.motoRecRuns.push(tensor);
              return motoQueue.shift();
            }
            if (tensor.dims?.[2] === OSD_REC_HEIGHT && tensor.dims?.[3] === OSD_REC_WIDTH) {
              calls.osdRecRuns.push(tensor);
              return osdRecQueue.shift();
            }
            calls.recRuns.push(tensor);
            return recQueue.shift();
          },
          release: async () => { calls.released++; },
        };
      },
    },
  };
  return { ortImpl, calls };
}

const motoConfigBytes = new Uint8Array(readFileSync('models/moto_config.json'));
const motoCharset = JSON.parse(new TextDecoder().decode(motoConfigBytes)).chars;
const osdConfigBytes = new Uint8Array(readFileSync('models/osd_config.json'));
const osdCharset = JSON.parse(new TextDecoder().decode(osdConfigBytes)).chars;
const defaultLoadBytes = async url => (
  String(url).endsWith('/models/moto_config.json') ? motoConfigBytes
    : (String(url).endsWith('/models/osd_config.json') ? osdConfigBytes : new Uint8Array([1, 2, 3]))
);

function makeTestRuntime(mockOrt, loadBytes = defaultLoadBytes) {
  return createOrtRuntime({
    ortImpl: mockOrt.ortImpl,
    loadBytes,
    baseHref: SELF_BASE,
  });
}

function anchorsForInput(inputWidth = DET_INPUT_SIZE, inputHeight = DET_INPUT_SIZE) {
  return DET_STRIDES.reduce(
    (sum, stride) => sum + Math.floor(inputWidth / stride) * Math.floor(inputHeight / stride),
    0,
  );
}

function anchorIndexFor(stride, gx, gy, inputWidth = DET_INPUT_SIZE, inputHeight = DET_INPUT_SIZE) {
  let offset = 0;
  for (const s of DET_STRIDES) {
    const gridW = Math.floor(inputWidth / s);
    const gridH = Math.floor(inputHeight / s);
    if (s === stride) return offset + gy * gridW + gx;
    offset += gridW * gridH;
  }
  throw new Error(`unknown stride ${stride}`);
}

// 지정한 입력 좌표에 단일 앵커를 배치한 [1, N, 15] 디코더 출력을 만든다.
function makeDetOutput(specs, { totalAnchors, inputWidth = DET_INPUT_SIZE, inputHeight = DET_INPUT_SIZE } = {}) {
  const anchorCount = totalAnchors ?? anchorsForInput(inputWidth, inputHeight);
  const out = new Float32Array(anchorCount * 15);
  out.fill(-8); // obj=cls=0.0003 -> score < 0.20
  for (const spec of specs) {
    const stride = spec.stride ?? 8;
    const gx = spec.gx ?? 0;
    const gy = spec.gy ?? 0;
    const base = anchorIndexFor(stride, gx, gy, inputWidth, inputHeight) * 15;
    const obj = spec.obj ?? 0.95;
    const is2Line = Boolean(spec.is2Line);
    const cls0 = is2Line ? 0.02 : 0.95;
    const cls1 = is2Line ? 0.95 : 0.02;
    const cx = spec.cx ?? inputWidth / 2;
    const cy = spec.cy ?? inputHeight / 2;
    const w = spec.w ?? 100;
    const h = spec.h ?? 30;
    // 실제 ONNX 탐지 모델은 그리드·stride 복원과 exp를 이미 끝낸 letterbox 픽셀 좌표를 출력한다.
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

function makeRecLogits(text, { peak = 12, repeat = 2 } = {}) {
  const steps = Math.max(8, text.length * (repeat + 1) + 2);
  const classes = PLATE_CHARSET.length + 1;
  const logits = new Float32Array(steps * classes);
  [...text].forEach((ch, index) => {
    const id = PLATE_CHARSET.indexOf(ch) + 1;
    assert.ok(id >= 1, `charset missing ${ch}`);
    for (let r = 0; r < repeat; r++) {
      const t = 1 + index * (repeat + 1) + r;
      if (t < steps) logits[t * classes + id] = peak;
    }
  });
  return { logits };
}

function makeMotoRecLogits(text, { peak = 12, repeat = 2, steps = 96 } = {}) {
  const classes = motoCharset.length + 1;
  const logits = new Float32Array(steps * classes);
  [...text].forEach((ch, index) => {
    const id = motoCharset.indexOf(ch) + 1;
    assert.ok(id >= 1, `moto charset missing ${ch}`);
    for (let r = 0; r < repeat; r++) {
      const t = 1 + index * (repeat + 1) + r;
      if (t < steps) logits[t * classes + id] = peak;
    }
  });
  return { logits };
}

function makeOsdDetOutput(specs, totalAnchors = 16) {
  const sigmoidInv = p => Math.log(p / (1 - p));
  const out = new Float32Array(totalAnchors * 7);
  out.fill(-8);
  for (const spec of specs) {
    const base = (spec.anchor ?? 0) * 7;
    out[base] = spec.cx ?? 800;
    out[base + 1] = spec.cy ?? 96;
    out[base + 2] = spec.w ?? 400;
    out[base + 3] = spec.h ?? 60;
    out[base + 4] = sigmoidInv(spec.obj ?? 0.95);
    out[base + 5] = sigmoidInv(spec.cls0 ?? 0.95);
    out[base + 6] = sigmoidInv(spec.cls1 ?? 0.02);
  }
  return { detections: out };
}

function makeOsdRecLogits(text, { peak = 12, steps = 64 } = {}) {
  const classes = osdCharset.length + 1;
  const logits = new Float32Array(steps * classes);
  let cursor = 1;
  [...text].forEach(ch => {
    const id = osdCharset.indexOf(ch) + 1;
    assert.ok(id >= 1, `osd charset missing ${ch}`);
    for (let r = 0; r < 2; r++) {
      if (cursor < steps) logits[cursor * classes + id] = peak;
      cursor++;
    }
    cursor++;
  });
  return { logits };
}

function solidRgba(width, height, rgba = [120, 180, 220, 255]) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) out.set(rgba, i * 4);
  return out;
}

function makeFakeBitmap(width, height, rgba = solidRgba(width, height)) {
  return {
    width,
    height,
    rgba,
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

test('ORT WASM 설정·단일스레드·wasmPaths·세션 캐시와 Ext-1b 플러그인 세션 해제', async () => {
  const loaded = [];
  const mock = makeMockOrt();
  const runtime = makeTestRuntime(mock, async url => {
    loaded.push(url);
    return new Uint8Array([9, 9, 9]);
  });

  const first = await runtime.getOrCreateSession(PLATE_DET_MODEL_PATH);
  const cached = await runtime.getOrCreateSession(PLATE_DET_MODEL_PATH);
  assert.equal(first, cached);
  assert.equal(mock.calls.create.length, 1);
  assert.deepEqual(mock.calls.create[0].options, { executionProviders: ['wasm'] });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0], `${SELF_ORIGIN}/models/plate_det_r6_fp32.onnx`);

  assert.equal(mock.ortImpl.env.wasm.numThreads, 1);
  assert.equal(mock.ortImpl.env.wasm.simd, true);
  assert.equal(mock.ortImpl.env.wasm.proxy, false);
  assert.deepEqual(mock.ortImpl.env.wasm.wasmPaths, {
    wasm: `${SELF_ORIGIN}/ort/ort-wasm-simd-threaded.wasm`,
    mjs: `${SELF_ORIGIN}/ort/ort-wasm-simd-threaded.mjs`,
  });
  assert.deepEqual(ALLOWED_LOCAL_PREFIXES, ['/ort/', '/models/']);

  const osd = await runtime.getOrCreateSession('models/osd_det_v4_fp32.onnx');
  assert.equal(mock.calls.create.length, 2);
  assert.deepEqual(loaded[1], `${SELF_ORIGIN}/models/osd_det_v4_fp32.onnx`);
  assert.equal(runtime.getRuntimeStatus().sessionCount, 2);
  assert.equal(await runtime.releaseSession('models/osd_det_v4_fp32.onnx'), true);
  assert.equal(mock.calls.released, 1);
  assert.equal(runtime.getRuntimeStatus().sessionCount, 1);
  await runtime.disposeAllSessions();
  assert.equal(mock.calls.released, 2);
  assert.equal(runtime.getRuntimeStatus().sessionCount, 0);
  const tensor = runtime.createTensor('float32', new Float32Array([1, 2]), [1, 2]);
  assert.equal(tensor.dims[1], 2);
  void osd;
});

test('같은 origin의 /ort/·/models/ GET만 통과하고 나머지는 EXTERNAL_NETWORK_BLOCKED', async () => {
  const fakeGlobal = {
    location: { href: `${SELF_BASE}`, origin: SELF_ORIGIN, protocol: 'chrome-extension:' },
    fetch: async (input, init) => ({ ok: true, input, init }),
  };
  const guarded = installSameOriginFetchGuard(fakeGlobal);
  assert.equal(installSameOriginFetchGuard(fakeGlobal), guarded, '가드는 멱등해야 한다');

  const allowed = [
    `${SELF_ORIGIN}/ort/ort-wasm-simd-threaded.wasm`,
    `${SELF_ORIGIN}/models/plate_det_r6_fp32.onnx`,
    `${SELF_ORIGIN}/models/moto_config.json`,
    'ort/ort-wasm-simd-threaded.mjs',
    'models/moto_config.json',
  ];
  for (const url of allowed) {
    const response = await fakeGlobal.fetch(url);
    assert.equal(response.ok, true, url);
  }

  const blocked = [
    'https://example.com/ort/a.wasm',
    'http://localhost/models/a.onnx',
    'chrome-extension://other-ext/models/plate_det_r6_fp32.onnx',
    `${SELF_ORIGIN}/manifest.json`,
    `${SELF_ORIGIN}/infer.js`,
    'data:application/octet-stream;base64,AAAA',
    'ws://example.com/ort/a.wasm',
    `${SELF_ORIGIN}/ort/../models/a.onnx`,
  ];
  for (const url of blocked) {
    await assert.rejects(() => fakeGlobal.fetch(url), { name: 'TypeError', message: 'EXTERNAL_NETWORK_BLOCKED' }, url);
  }
  await assert.rejects(
    () => fakeGlobal.fetch(`${SELF_ORIGIN}/models/a.onnx`, { method: 'POST' }),
    { name: 'TypeError', message: 'EXTERNAL_NETWORK_BLOCKED' },
  );
  await assert.rejects(
    () => fakeGlobal.fetch({ url: `${SELF_ORIGIN}/models/a.onnx`, method: 'POST' }),
    { name: 'TypeError', message: 'EXTERNAL_NETWORK_BLOCKED' },
  );
  assert.equal(resolveSameOriginUrl('models/plate_det_r6_fp32.onnx', SELF_BASE), `${SELF_ORIGIN}/models/plate_det_r6_fp32.onnx`);
  assert.equal(resolveSameOriginUrl('models/moto_config.json', SELF_BASE), `${SELF_ORIGIN}/models/moto_config.json`);
  assert.equal(resolveSameOriginUrl(MOTO_REC_MODEL_PATH, SELF_BASE), `${SELF_ORIGIN}/${MOTO_REC_MODEL_PATH}`);
  assert.throws(() => resolveSameOriginUrl('../manifest.json', SELF_BASE), { message: 'EXTERNAL_NETWORK_BLOCKED' });
  assert.throws(() => resolveSameOriginUrl('models//a.onnx', SELF_BASE), { message: 'EXTERNAL_NETWORK_BLOCKED' });
  assert.throws(() => resolveSameOriginUrl('https://evil.test/models/a.onnx', SELF_BASE), { message: 'EXTERNAL_NETWORK_BLOCKED' });
});

test('4K 레터박스 전처리는 패딩 RGB 114, 비율 스케일, NCHW RGB/255.0을 따른다', () => {
  const width = 3840;
  const height = 2160;
  const rgba = solidRgba(width, height, [255, 0, 128, 255]);
  const lb = buildLetterboxFromRgba(rgba, width, height);
  const scale = 640 / width;
  const resizedW = Math.round(width * scale);
  const resizedH = Math.round(height * scale);
  const padX = Math.floor((640 - resizedW) / 2);
  const padY = Math.floor((640 - resizedH) / 2);
  assert.deepEqual(lb.dims, [1, 3, 640, 640]);
  assert.equal(lb.tensor.length, 3 * 640 * 640);
  assert.ok(Math.abs(lb.scale - 0.16666666666666666) < 1e-9);
  assert.equal(lb.padX, padX);
  assert.equal(lb.padY, padY);
  assert.equal(lb.sourceWidth, width);
  assert.equal(lb.sourceHeight, height);
  assert.deepEqual(DET_PAD_RGB, [114, 114, 114]);

  const area = 640 * 640;
  const padSample = 0 * 640 + 0;
  assert.ok(Math.abs(lb.tensor[padSample] - 114 / 255) < 1e-6);
  assert.ok(Math.abs(lb.tensor[area + padSample] - 114 / 255) < 1e-6);
  assert.ok(Math.abs(lb.tensor[2 * area + padSample] - 114 / 255) < 1e-6);
  const center = padY * 640 + padX + Math.floor(resizedW / 2);
  assert.ok(Math.abs(lb.tensor[center] - 1.0) < 1e-6);
  assert.equal(lb.tensor[area + center], 0);
  assert.ok(Math.abs(lb.tensor[2 * area + center] - 128 / 255) < 1e-6);

  // 원본 좌표 역변환: letterbox (padX + x*scale, padY + y*scale) -> (x, y)
  const letterboxX = padX + 1920 * lb.scale;
  const letterboxY = padY + 1080 * lb.scale;
  assert.ok(Math.abs((letterboxX - lb.padX) / lb.scale - 1920) < 1e-6);
  assert.ok(Math.abs((letterboxY - lb.padY) / lb.scale - 1080) < 1e-6);
});

test('YOLOX stride 8/16/32 그리드 디코딩, conf 0.20, IoU NMS 0.45, 클래스·종횡비 폴백', () => {
  assert.deepEqual(DET_STRIDES, [8, 16, 32]);
  assert.equal(DET_CONF_TH, 0.20);
  assert.equal(DET_IOU_TH, 0.45);
  assert.equal(DET_MAX_DETECTIONS, 12);
  const letterbox = { scale: 1, padX: 0, padY: 0, sourceWidth: 640, sourceHeight: 640 };
  const output = makeDetOutput([
    { stride: 8, gx: 10, gy: 10, cx: 84, cy: 84, w: 64, h: 20, is2Line: false, obj: 0.90 },
    { stride: 16, gx: 10, gy: 10, cx: 168, cy: 168, w: 80, h: 50, is2Line: false, obj: 0.88 },
    { stride: 32, gx: 10, gy: 10, cx: 336, cy: 336, w: 100, h: 60, is2Line: true, obj: 0.80 },
    { stride: 8, gx: 30, gy: 30, cx: 244, cy: 244, w: 60, h: 18, is2Line: false, obj: 0.20 },
  ]);
  const detections = decodePlateDetections(output.detections, letterbox);
  assert.equal(detections.length, 3);
  assert.equal(detections[0].classId, 0);
  assert.equal(detections[0].is2Line, false);
  assert.ok(Math.abs(detections[0].left - (84 - 32)) < 1e-3);
  assert.ok(Math.abs(detections[0].right - (84 + 32)) < 1e-3);
  assert.equal(detections[1].is2Line, true, 'boxH/boxW=0.625 >= 0.38 종횡비 폴백');
  assert.equal(detections[1].classId, 0);
  assert.equal(detections[2].classId, 1, '2줄 클래스');
  assert.equal(detections[2].is2Line, true);
  assert.equal(detections[2].keypoints.length, 4);

  // 동일 위치 중복 박스는 IoU NMS로 1건만 남는다.
  const overlap = makeDetOutput([
    { stride: 8, gx: 10, gy: 10, cx: 84, cy: 84, w: 64, h: 20, obj: 0.95 },
    { stride: 8, gx: 10, gy: 10, cx: 86, cy: 84, w: 64, h: 20, obj: 0.80 },
  ]);
  assert.equal(decodePlateDetections(overlap.detections, letterbox).length, 1);
});

function quadrantRgba(width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
  const mx = Math.floor(width / 2);
  const my = Math.floor(height / 2);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = colors[(y >= my ? 2 : 0) + (x >= mx ? 1 : 0)];
      const at = (y * width + x) * 4;
      out[at] = color[0];
      out[at + 1] = color[1];
      out[at + 2] = color[2];
      out[at + 3] = 255;
    }
  }
  return out;
}

function smoothRgba(width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      out[at] = Math.round(100 + 40 * x / width);
      out[at + 1] = Math.round(100 + 40 * y / height);
      out[at + 2] = 120;
      out[at + 3] = 255;
    }
  }
  return out;
}

// 세로 콜라주 합성: 단마다 색을 달리해 뚜렷한 경계선을 만들고, dividerHalf>0이면 단색 구분선 밴드를 넣는다.
// seams로 실제 경계선 위치를 고르면 일부 경계선만 있는 경우도 만들 수 있다.
function verticalCollageRgba(width, height, count, { dividerHalf = 0, seams = null } = {}) {
  const activeSeams = seams ?? Array.from({ length: count - 1 }, (_, i) => i + 1);
  const bounds = activeSeams.map(i => Math.round(i * height / count));
  const colors = [[40, 70, 190], [210, 65, 45], [35, 175, 85], [190, 150, 35], [110, 50, 180]];
  const texR = new Float32Array(width);
  const texG = new Float32Array(width);
  const texB = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    texR[x] = 6 * Math.sin(x / 53);
    texG[x] = 6 * Math.cos(x / 61);
    texB[x] = 4 * Math.sin(x / 47);
  }
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    let panel = 0;
    for (const by of bounds) if (y >= by) panel++;
    const base = colors[panel % colors.length];
    const lastBound = bounds[panel - 1] ?? 0;
    const shade = 0.04 * (y - lastBound);
    const isBand = dividerHalf > 0 && bounds.some(by => Math.abs(y - by) <= dividerHalf);
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (isBand) {
        out[at] = 250;
        out[at + 1] = 250;
        out[at + 2] = 250;
      } else {
        out[at] = Math.round(base[0] + shade + texR[x]);
        out[at + 1] = Math.round(base[1] + shade + texG[x]);
        out[at + 2] = Math.round(base[2] + shade + texB[x]);
      }
      out[at + 3] = 255;
    }
  }
  return out;
}

// 콜라주가 아닌 일반 세로 사진: 급격한 경계선 없이 완만한 그라데이션과 부드러운 텍스처만 있다.
function naturalPortraitRgba(width, height) {
  const texR = new Float32Array(width);
  const texG = new Float32Array(width);
  const texB = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    texR[x] = 6 * Math.sin(x / 60);
    texG[x] = 6 * Math.cos(x / 73);
    texB[x] = 4 * Math.sin(x / 50);
  }
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const t = y / height;
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      out[at] = Math.round(75 + 85 * t + texR[x]);
      out[at + 1] = Math.round(110 + 55 * t + texG[x]);
      out[at + 2] = Math.round(150 + 35 * t + texB[x]);
      out[at + 3] = 255;
    }
  }
  return out;
}

function makeEmptyDetForInput(inputWidth, inputHeight) {
  return makeDetOutput([], { inputWidth, inputHeight });
}

function emptyDetForRgba(rgba, width, height, maxSide) {
  const meta = buildDynamicDetInputFromRgba(rgba, width, height, maxSide);
  return makeEmptyDetForInput(meta.inputWidth, meta.inputHeight);
}

test('detectCollagePanels: 세로 2·3·4단 경계선 검사·단색 구분선, 2×2 격자, 일반 세로 사진은 단일 패널', () => {
  assert.equal(DET_MULTISCALE_MAX_SIDE, 1280);
  assert.equal(DET_MULTISCALE_MIN_PANEL_SIDE, 1000);
  assert.deepEqual(detectCollagePanels(null, 0, 100), []);
  assert.deepEqual(detectCollagePanels(null, 100, -1), []);

  const single1280x1440 = [{ x: 0, y: 0, width: 1280, height: 1440 }];
  assert.deepEqual(detectCollagePanels(null, 1280, 1440), single1280x1440, 'rgba가 없으면 단일 패널');
  assert.deepEqual(detectCollagePanels(new Uint8ClampedArray(16), 1280, 1440), single1280x1440, 'rgba가 짧으면 단일 패널');

  for (const dividerHalf of [0, 16]) {
    const v2 = detectCollagePanels(verticalCollageRgba(1280, 1440, 2, { dividerHalf }), 1280, 1440);
    assert.deepEqual(v2, [
      { x: 0, y: 0, width: 1280, height: 720 },
      { x: 0, y: 720, width: 1280, height: 720 },
    ]);
    const v3 = detectCollagePanels(verticalCollageRgba(1280, 2160, 3, { dividerHalf }), 1280, 2160);
    assert.deepEqual(v3.map(p => p.y), [0, 720, 1440]);
    assert.ok(v3.every(p => p.x === 0 && p.width === 1280 && p.height === 720));
    const v4 = detectCollagePanels(verticalCollageRgba(1280, 2880, 4, { dividerHalf }), 1280, 2880);
    assert.deepEqual(v4.map(p => p.y), [0, 720, 1440, 2160]);
    assert.ok(v4.every(p => p.x === 0 && p.width === 1280 && p.height === 720));
  }

  assert.deepEqual(
    detectCollagePanels(verticalCollageRgba(1280, 2160, 3, { seams: [1] }), 1280, 2160),
    [{ x: 0, y: 0, width: 1280, height: 2160 }],
    '내부 경계선 2개 중 1개만 있으면 분할하지 않는다',
  );

  for (const [width, height] of [[1080, 1440], [3024, 4032], [1080, 1920]]) {
    const rgba = naturalPortraitRgba(width, height);
    assert.deepEqual(
      detectCollagePanels(rgba, width, height),
      [{ x: 0, y: 0, width, height }],
      `${width}×${height} 일반 세로 사진은 분할하지 않는다`,
    );
  }

  assert.deepEqual(detectCollagePanels(quadrantRgba(1920, 1080), 1920, 1080), [
    { x: 0, y: 0, width: 960, height: 540 },
    { x: 960, y: 0, width: 960, height: 540 },
    { x: 0, y: 540, width: 960, height: 540 },
    { x: 960, y: 540, width: 960, height: 540 },
  ]);
  assert.deepEqual(detectCollagePanels(solidRgba(1920, 1080), 1920, 1080), [
    { x: 0, y: 0, width: 1920, height: 1080 },
  ]);
  assert.deepEqual(detectCollagePanels(smoothRgba(1920, 1080), 1920, 1080), [
    { x: 0, y: 0, width: 1920, height: 1080 },
  ]);
});

test('buildDynamicDetInputFromRgba: 비율유지 1280 리사이즈·32배수 패딩·확대 금지', () => {
  const wide = solidRgba(1920, 1080, [255, 0, 128, 255]);
  const meta = buildDynamicDetInputFromRgba(wide, 1920, 1080, 1280);
  assert.equal(meta.scale, 1280 / 1920);
  assert.deepEqual(meta.dims, [1, 3, 736, 1280]);
  assert.equal(meta.padX, 0);
  assert.equal(meta.padY, 0);
  assert.equal(meta.inputWidth, 1280);
  assert.equal(meta.inputHeight, 736);
  assert.equal(meta.sourceWidth, 1920);
  assert.equal(meta.sourceHeight, 1080);
  assert.equal(meta.tensor.length, 3 * 736 * 1280);
  const plane = 1280 * 736;
  assert.ok(Math.abs(meta.tensor[0] - 1.0) < 1e-6);
  assert.equal(meta.tensor[plane], 0);
  assert.ok(Math.abs(meta.tensor[2 * plane] - 128 / 255) < 1e-6);
  for (const y of [720, 721, 735]) {
    for (const x of [0, 640, 1279]) {
      const at = y * 1280 + x;
      assert.ok(Math.abs(meta.tensor[at] - DET_PAD_RGB[0] / 255) < 1e-6);
      assert.ok(Math.abs(meta.tensor[plane + at] - DET_PAD_RGB[1] / 255) < 1e-6);
      assert.ok(Math.abs(meta.tensor[2 * plane + at] - DET_PAD_RGB[2] / 255) < 1e-6);
    }
  }

  const small = solidRgba(500, 300, [255, 0, 128, 255]);
  const smallMeta = buildDynamicDetInputFromRgba(small, 500, 300);
  assert.equal(smallMeta.scale, 1.0, '작은 이미지는 확대하지 않는다');
  assert.deepEqual(smallMeta.dims, [1, 3, 320, 512]);
  const smallPlane = 512 * 320;
  assert.ok(Math.abs(smallMeta.tensor[0] - 1.0) < 1e-6);
  assert.ok(Math.abs(smallMeta.tensor[(300 * 512 + 500)] - DET_PAD_RGB[0] / 255) < 1e-6);
  assert.ok(Math.abs(smallMeta.tensor[smallPlane + 500] - DET_PAD_RGB[1] / 255) < 1e-6);
  assert.ok(Math.abs(smallMeta.tensor[2 * smallPlane + 300 * 512 + 499] - DET_PAD_RGB[2] / 255) < 1e-6);
});

test('decodePlateDetections: 비정사각 1280×736 우하단 귀퉁이 복원 + 정사각 640×640 호환', () => {
  const inputWidth = 1280;
  const inputHeight = 736;
  const scale = 1280 / 1920;
  const meta = {
    inputWidth,
    inputHeight,
    scale,
    padX: 0,
    padY: 0,
    sourceWidth: 1920,
    sourceHeight: 1080,
  };
  assert.equal(anchorsForInput(inputWidth, inputHeight), 19320);
  const cx = 1200;
  const cy = 680;
  const w = 80;
  const h = 24;
  const output = makeDetOutput([{ stride: 8, gx: 149, gy: 85, cx, cy, w, h }], { inputWidth, inputHeight });
  assert.equal(output.detections.length, 19320 * 15);
  const decoded = decodePlateDetections(output.detections, meta);
  assert.equal(decoded.length, 1);
  assert.deepEqual(decodePlateDetections(output.detections.slice(0, 15), meta), [], '출력이 짧으면 안전 종료');
  assert.equal(decodePlateDetections(output.detections.slice(0, 13750 * 15), meta).length, 1);
  assert.ok(Math.abs(decoded[0].left - (cx - w / 2) / scale) < 1e-3);
  assert.ok(Math.abs(decoded[0].top - (cy - h / 2) / scale) < 1e-3);
  assert.ok(Math.abs(decoded[0].right - (cx + w / 2) / scale) < 1e-3);
  assert.ok(Math.abs(decoded[0].bottom - (cy + h / 2) / scale) < 1e-3);
  assert.ok(Math.abs(decoded[0].keypoints[0].x - (cx - w / 2) / scale) < 1e-3);
  assert.ok(Math.abs(decoded[0].keypoints[2].y - (cy + h / 2) / scale) < 1e-3);

  // 기존 정사각 640×640 letterbox 입력과 100% 호환
  const square = decodePlateDetections(
    makeDetOutput([{ stride: 8, gx: 10, gy: 10, cx: 84, cy: 84, w: 64, h: 20 }]).detections,
    { scale: 1, padX: 0, padY: 0, sourceWidth: 640, sourceHeight: 640 },
  );
  assert.equal(square.length, 1);
  assert.ok(Math.abs(square[0].left - 52) < 1e-3);
  assert.ok(Math.abs(square[0].right - 116) < 1e-3);
});

test('detectPlatesInBitmap: 2단 콜라주 패널별 640+1280 + 전체 화면 640 병행, 1280 전용 귀퉁이 좌표 시프트·병합', async () => {
  const width = 1280;
  const height = 1440;
  const rgba = verticalCollageRgba(width, height, 2);
  const bitmap = makeFakeBitmap(width, height, rgba);
  const pass640 = { inputWidth: 640, inputHeight: 384 };
  const pass1280 = { inputWidth: 1280, inputHeight: 736 };
  const full640 = { inputWidth: 576, inputHeight: 640 };
  const nearLeft = makeDetOutput([{
    stride: 8, gx: 12, gy: 12, cx: 100, cy: 100, w: 40, h: 12,
  }], pass640);
  const corner = makeDetOutput([{
    stride: 8, gx: 149, gy: 85, cx: 1200, cy: 680, w: 80, h: 24,
  }], pass1280);
  const empty1280 = makeEmptyDetForInput(pass1280.inputWidth, pass1280.inputHeight);
  const emptyFull = makeEmptyDetForInput(full640.inputWidth, full640.inputHeight);
  const mock = makeMockOrt({
    detResponses: [nearLeft, empty1280, nearLeft, corner, emptyFull],
  });
  const result = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(mock),
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.equal(mock.calls.detRuns.length, 5);
  assert.deepEqual(mock.calls.detRuns.map(t => t.dims), [
    [1, 3, 384, 640],
    [1, 3, 736, 1280],
    [1, 3, 384, 640],
    [1, 3, 736, 1280],
    [1, 3, 640, 576],
  ]);
  assert.equal(result.usedSecondPass, true);
  assert.equal(result.roi, null);
  assert.equal(result.panelCount, 2);
  assert.equal(result.detections.length, 3);
  const cornerDet = result.detections.find(d => d.left > 1000);
  assert.ok(cornerDet, '1280 패스에서만 잡힌 우하단 귀퉁이 번호판');
  assert.ok(Math.abs(cornerDet.left - 1160) < 1e-3);
  assert.ok(Math.abs(cornerDet.top - 1388) < 1e-3);
  assert.ok(Math.abs(cornerDet.right - 1240) < 1e-3);
  assert.ok(Math.abs(cornerDet.bottom - 1412) < 1e-3);
  assert.ok(Math.abs(cornerDet.keypoints[0].x - 1160) < 1e-3);
  assert.ok(Math.abs(cornerDet.keypoints[0].y - 1388) < 1e-3);
  const topPanel = result.detections.filter(d => d.top < 720);
  const bottomPanel = result.detections.filter(d => d.top >= 720);
  assert.equal(topPanel.length, 1);
  assert.equal(bottomPanel.length, 2);
  assert.ok(Math.abs(topPanel[0].left - 160) < 1e-3 && Math.abs(topPanel[0].top - 188) < 1e-3);
  const nearLeftBottom = bottomPanel.find(d => d.left < 500);
  assert.ok(Math.abs(nearLeftBottom.left - 160) < 1e-3 && Math.abs(nearLeftBottom.top - 908) < 1e-3);
});

test('detectPlatesInBitmap: 2단 콜라주 경계선(y=720)에 걸친 번호판은 전체 화면 640 패스로 온전히 검출·NMS 병합', async () => {
  const width = 1280;
  const height = 1440;
  const rgba = verticalCollageRgba(width, height, 2);
  const bitmap = makeFakeBitmap(width, height, rgba);
  const panel640 = { inputWidth: 640, inputHeight: 384 };
  const panel1280 = { inputWidth: 1280, inputHeight: 736 };
  const full640 = { inputWidth: 576, inputHeight: 640 };
  const panelPlate = makeDetOutput([{
    stride: 8, gx: 12, gy: 12, cx: 90, cy: 97, w: 20, h: 6,
  }], panel640);
  const empty1280 = makeEmptyDetForInput(panel1280.inputWidth, panel1280.inputHeight);
  // 전체 화면 640 좌표는 scale = 640/1440 = 4/9.
  const fullPass = makeDetOutput([
    // 패널 패스와 같은 번호판 A(원본 160,188)-(200,200) -> NMS로 1건 병합
    { stride: 8, gx: 0, gy: 0, cx: 80, cy: 86.2222, w: 17.7778, h: 5.3333 },
    // 패널 패스가 놓친 경계선 걸친 번호판 C(원본 460,700)-(560,740)
    { stride: 8, gx: 1, gy: 0, cx: 226.6667, cy: 320, w: 44.4444, h: 17.7778 },
    // 패널 패스와 같은 번호판 B(원본 160,908)-(200,920) -> NMS로 1건 병합
    { stride: 8, gx: 2, gy: 0, cx: 80, cy: 406.2222, w: 17.7778, h: 5.3333 },
  ], full640);
  const mock = makeMockOrt({
    detResponses: [panelPlate, empty1280, panelPlate, empty1280, fullPass],
  });
  const result = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(mock),
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.equal(mock.calls.detRuns.length, 5);
  assert.equal(result.panelCount, 2);
  assert.equal(result.detections.length, 3, '패널·전체 화면 중복 2건은 NMS로 병합되고 경계선 번호판 1건이 추가된다');
  const straddling = result.detections.filter(d => d.top < 720 && d.bottom > 720);
  assert.equal(straddling.length, 1, '경계선에 걸친 번호판이 온전히 검출된다');
  assert.ok(Math.abs(straddling[0].left - 460) < 1e-2);
  assert.ok(Math.abs(straddling[0].top - 700) < 1e-2);
  assert.ok(Math.abs(straddling[0].right - 560) < 1e-2);
  assert.ok(Math.abs(straddling[0].bottom - 740) < 1e-2);
  assert.deepEqual(
    result.detections.filter(d => d.left < 300).map(d => Math.round(d.top)),
    [188, 908],
    '패널과 전체 화면에서 중복 검출된 번호판은 각각 1건으로 병합된다',
  );
});

test('detectPlatesInBitmap: 2×2 격자 4패널은 장변 1000 미만이면 패널 640 + 전체 화면 640 1패스씩 실행', async () => {
  const width = 1920;
  const height = 1080;
  const rgba = quadrantRgba(width, height);
  const bitmap = { ...makeFakeBitmap(width, height, rgba), rgba };
  const pass640 = { inputWidth: 640, inputHeight: 384 };
  const plate = makeDetOutput([{
    stride: 8, gx: 12, gy: 12, cx: 100, cy: 100, w: 40, h: 12,
  }], pass640);
  const empty640 = makeEmptyDetForInput(pass640.inputWidth, pass640.inputHeight);
  const mock = makeMockOrt({ detResponses: [plate, plate, plate, plate, empty640] });
  const result = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(mock),
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.equal(mock.calls.detRuns.length, 5);
  assert.ok(mock.calls.detRuns.every(t => t.dims[2] === 384 && t.dims[3] === 640));
  assert.equal(result.usedSecondPass, false);
  assert.equal(result.roi, null);
  assert.equal(result.panelCount, 4);
  assert.equal(result.detections.length, 4);
  assert.deepEqual(result.detections.map(d => [Math.round(d.left), Math.round(d.top)]), [
    [120, 141], [1080, 141], [120, 681], [1080, 681],
  ]);
});

test('detectPlatesInBitmap: 일반 세로 사진은 분할 없이 640+1280 2패스만 실행', async () => {
  for (const [width, height] of [[1080, 1440], [3024, 4032], [1080, 1920]]) {
    const rgba = naturalPortraitRgba(width, height);
    const bitmap = makeFakeBitmap(width, height, rgba);
    const mock = makeMockOrt({
      detResponses: [
        emptyDetForRgba(rgba, width, height, DET_INPUT_SIZE),
        emptyDetForRgba(rgba, width, height, DET_MULTISCALE_MAX_SIDE),
      ],
    });
    const result = await detectPlatesInBitmap(bitmap, {
      ortRuntime: makeTestRuntime(mock),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.panelCount, 1, `${width}×${height} 일반 세로 사진은 1패널`);
    assert.equal(mock.calls.detRuns.length, 2, `${width}×${height} 640+1280 2패스`);
    assert.equal(result.usedSecondPass, true);
    assert.deepEqual(result.detections, []);
  }
});

test('detectPlatesInBitmap: 시작·세션 생성 직후·패널/패스 사이·전체 화면 패스 직전 shouldAbort 즉시 중단', async () => {
  const rgba = verticalCollageRgba(1280, 1440, 2);
  const bitmap = makeFakeBitmap(1280, 1440, rgba);
  const pass640 = { inputWidth: 640, inputHeight: 384 };
  const pass1280 = { inputWidth: 1280, inputHeight: 736 };
  const full640 = { inputWidth: 576, inputHeight: 640 };
  const empty640 = makeEmptyDetForInput(pass640.inputWidth, pass640.inputHeight);
  const empty1280 = makeEmptyDetForInput(pass1280.inputWidth, pass1280.inputHeight);
  const emptyFull = makeEmptyDetForInput(full640.inputWidth, full640.inputHeight);
  const responses = [empty640, empty1280, empty640, empty1280, emptyFull];

  const startMock = makeMockOrt({ detResponses: [...responses] });
  assert.deepEqual(await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(startMock),
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => true,
  }), { detections: [], usedSecondPass: false, roi: null, panelCount: 0 });
  assert.equal(startMock.calls.create.length, 0);

  let aborted = false;
  const sessionMock = makeMockOrt({
    detResponses: [...responses],
    onSessionCreate: () => { aborted = true; },
  });
  const afterSession = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(sessionMock),
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => aborted,
  });
  assert.deepEqual(afterSession, { detections: [], usedSecondPass: false, roi: null, panelCount: 0 });
  assert.equal(sessionMock.calls.detRuns.length, 0);

  const passMock = makeMockOrt({ detResponses: [...responses] });
  const afterPass = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(passMock),
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => passMock.calls.detRuns.length >= 1,
  });
  assert.deepEqual(afterPass, { detections: [], usedSecondPass: false, roi: null, panelCount: 2 });
  assert.equal(passMock.calls.detRuns.length, 1);

  const panelMock = makeMockOrt({ detResponses: [...responses] });
  const afterPanel = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(panelMock),
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => panelMock.calls.detRuns.length >= 3,
  });
  assert.deepEqual(afterPanel, { detections: [], usedSecondPass: true, roi: null, panelCount: 2 });
  assert.equal(panelMock.calls.detRuns.length, 3);

  const beforeFullMock = makeMockOrt({ detResponses: [...responses] });
  const beforeFull = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(beforeFullMock),
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => beforeFullMock.calls.detRuns.length >= 4,
  });
  assert.deepEqual(beforeFull, { detections: [], usedSecondPass: true, roi: null, panelCount: 2 });
  assert.equal(beforeFullMock.calls.detRuns.length, 4, '전체 화면 패스 직전에 중단한다');

  const duringFullMock = makeMockOrt({ detResponses: [...responses] });
  const duringFull = await detectPlatesInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(duringFullMock),
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => duringFullMock.calls.detRuns.length >= 5,
  });
  assert.deepEqual(duringFull, { detections: [], usedSecondPass: true, roi: null, panelCount: 2 });
  assert.equal(duringFullMock.calls.detRuns.length, 5);
});

test('4-corner 1.07 확장 + 호모그래피 원근 보정(반시계 정규화) + 퇴화 사각형 bbox 폴백', () => {
  assert.equal(KEYPOINT_EXPAND_FACTOR, 1.07);
  assert.deepEqual(ONE_LINE_SIZE, [320, 64]);
  assert.deepEqual(TWO_LINE_WARP_SIZE, [240, 120]);
  const w = 400;
  const h = 200;
  const rgba = solidRgba(w, h, [200, 100, 50, 255]);
  const quad = [
    { x: 80, y: 50 },
    { x: 320, y: 60 },
    { x: 310, y: 150 },
    { x: 90, y: 140 },
  ];
  const warped = warpPlateCropRgba(rgba, w, h, {
    left: 80, top: 50, right: 320, bottom: 150,
    is2Line: false, keypoints: quad,
  });
  assert.equal(warped.usedKeypoints, true);
  assert.equal(warped.width, 320);
  assert.equal(warped.height, 64);
  assert.deepEqual([...warped.rgba.subarray(0, 4)], [200, 100, 50, 255]);

  // 반시계 입력도 같은 방향으로 정규화되어 동일한 결과를 낸다.
  const reversed = warpPlateCropRgba(rgba, w, h, {
    left: 80, top: 50, right: 320, bottom: 150,
    is2Line: false, keypoints: [quad[0], quad[3], quad[2], quad[1]],
  });
  assert.equal(reversed.usedKeypoints, true);
  assert.deepEqual([...reversed.rgba.subarray(0, 4)], [200, 100, 50, 255]);

  // 퇴화(모든 점이 동일)하면 bbox 크롭 bilinear 리사이즈로 폴백한다.
  const degenerate = warpPlateCropRgba(rgba, w, h, {
    left: 100, top: 40, right: 300, bottom: 160,
    is2Line: false,
    keypoints: [quad[0], quad[0], quad[0], quad[0]],
  });
  assert.equal(degenerate.usedKeypoints, false);
  assert.equal(degenerate.width, 320);
  assert.equal(degenerate.height, 64);
  assert.deepEqual([...degenerate.rgba.subarray(0, 4)], [200, 100, 50, 255]);
});

test('2줄 번호판 스티칭: 상단 0..0.46h 좌측 160x64, 하단 0.42h..h 우측 160x64, (RGB/127.5)-1.0', () => {
  assert.deepEqual(TWO_LINE_TOP_Y, [0.0, 0.46]);
  assert.deepEqual(TWO_LINE_BOTTOM_Y, [0.42, 1.0]);
  const w = 240;
  const h = 120;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = (y * w + x) * 4;
      rgba[at] = x < w / 2 ? 255 : 0;
      rgba[at + 1] = y < 55 ? 255 : 0;
      rgba[at + 2] = 128;
      rgba[at + 3] = 255;
    }
  }
  const stitched = stitchTwoLineRgba(rgba, w, h);
  assert.equal(stitched.width, REC_WIDTH);
  assert.equal(stitched.height, REC_HEIGHT);
  const leftTop = (10 * 320 + 20) * 4;
  const rightTop = (10 * 320 + 300) * 4;
  const leftBottom = (50 * 320 + 20) * 4;
  const rightBottom = (50 * 320 + 300) * 4;
  assert.equal(stitched.rgba[leftTop], 255, '상단은 좌측 160px에 배치');
  assert.equal(stitched.rgba[rightTop], 0);
  assert.equal(stitched.rgba[leftBottom], 255, '상단 y 0..0.46h(0..55)의 초록 성분');
  assert.equal(stitched.rgba[rightBottom], 0, '우측은 하단 y 0.42h..h(50..120)');

  const tensor = rgbaToRecTensor(stitched.rgba, stitched.width, stitched.height);
  assert.equal(tensor.length, 3 * REC_HEIGHT * REC_WIDTH);
  const plane = REC_HEIGHT * REC_WIDTH;
  assert.ok(Math.abs(tensor[leftTop / 4] - (255 / 127.5 - 1)) < 1e-5);
  assert.ok(Math.abs(tensor[plane + leftTop / 4] - (255 / 127.5 - 1)) < 1e-5);
  assert.ok(Math.abs(tensor[2 * plane + leftTop / 4] - (128 / 127.5 - 1)) < 1e-5);
});

test('73자 charset과 PP-OCRv4 HD CTC greedy 디코딩(blank 제거·연속 병합·신뢰도)', () => {
  assert.equal(PLATE_REC_MODEL_PATH, 'models/plate_rec_hd_v8_fp32.onnx');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(motoConfigBytes)).input_size, [MOTO_REC_WIDTH, MOTO_REC_HEIGHT]);
  assert.equal(MOTO_KEYPOINT_EXPAND_FACTOR, 1.09);
  assert.equal(PLATE_CHARSET.length, 73);
  assert.equal(new Set(PLATE_CHARSET).size, 73);
  assert.equal(PLATE_CHARSET[0], '0');
  assert.equal(PLATE_CHARSET[72], '제');
  const plate = '12가3456';
  const { logits } = makeRecLogits(plate);
  const decoded = ctcGreedyDecode(logits);
  assert.equal(decoded.text, plate);
  assert.ok(decoded.meanConf > 0.99);
  assert.ok(decoded.minConf > 0.99);
  assert.equal(ctcGreedyDecode(new Float32Array(80 * 74)).text, '');
  assert.equal(ctcGreedyDecode(new Float32Array(80 * 74)).meanConf, 0);

  // 선택 blankIndex: 마지막 클래스를 blank로 쓰는 2자 charset에서도 동일하게 디코딩한다.
  const customCharset = ['가', '나', '다'];
  const customBlankIndex = 3;
  const customLogits = new Float32Array(4 * 4);
  customLogits[0 * 4 + 3] = 10;
  customLogits[1 * 4 + 1] = 10;
  customLogits[2 * 4 + 2] = 12;
  customLogits[3 * 4 + 3] = 10;
  assert.equal(ctcGreedyDecode(customLogits, customCharset, customBlankIndex).text, '가나');
});

test('한국 번호판 정규식과 다중 사진 중복 제거·가중 투표·정렬·최대 4개', () => {
  for (const valid of ['12가3456', '123가4567', '서울12가3456', '경기123아4567', '서울123호7890', '제주12배3456']) {
    assert.equal(normalizeKoreanPlate(valid), valid, valid);
  }
  for (const invalid of ['12가345', '12가34567', '서울1234가4567', '12A3456', '12가345a', '서울12가345', '']) {
    assert.equal(normalizeKoreanPlate(invalid), null, invalid);
  }
  const observations = [
    { plate: '12가3456', meanConf: 0.90, minConf: 0.80, detScore: 0.9, fileIndex: 0, centerWeight: 1.0 },
    { plate: '12가3456', meanConf: 0.50, minConf: 0.40, detScore: 0.5, fileIndex: 0, centerWeight: 0.25 },
    { plate: '12가3456', meanConf: 0.80, minConf: 0.70, detScore: 0.8, fileIndex: 1, centerWeight: 0.5 },
    { plate: '34나5678', meanConf: 0.99, minConf: 0.95, detScore: 0.95, fileIndex: 0, centerWeight: 1.0 },
    { plate: '34나5678', meanConf: 0.99, minConf: 0.95, detScore: 0.95, fileIndex: 1, centerWeight: 1.0 },
    { plate: '34나5678', meanConf: 0.99, minConf: 0.95, detScore: 0.95, fileIndex: 2, centerWeight: 1.0 },
    { plate: '56다7890', meanConf: 0.70, minConf: 0.60, detScore: 0.7, fileIndex: 2, centerWeight: 1.0 },
    { plate: '78라9012', meanConf: 0.70, minConf: 0.60, detScore: 0.7, fileIndex: 3, centerWeight: 1.0 },
    { plate: '90마1234', meanConf: 0.70, minConf: 0.60, detScore: 0.7, fileIndex: 4, centerWeight: 1.0 },
    { plate: '11가1111', meanConf: 0.70, minConf: 0.60, detScore: 0.7, fileIndex: 5, centerWeight: 1.0 },
    { plate: 'bad', meanConf: 1, detScore: 1, fileIndex: 6 },
  ];
  const ranked = aggregatePlateCandidates(observations);
  assert.equal(ranked.length, 4);
  assert.equal(ranked[0].plate, '34나5678');
  assert.equal(ranked[0].matchedPhotos, 3);
  assert.equal(ranked[0].confidence, 0.99);
  assert.equal(ranked[0].percent, 99);
  assert.deepEqual(ranked[0].fileIndices, [0, 1, 2]);
  assert.equal(ranked[1].plate, '12가3456');
  assert.equal(ranked[1].matchedPhotos, 2, '같은 사진의 중복 박스는 1표만 집계');
  assert.deepEqual(ranked[1].fileIndices, [0, 1]);
  assert.ok(Math.abs(ranked[1].confidence - (0.90 * 0.9 + 0.80 * 0.4) / (0.9 + 0.4)) < 0.0001);
  assert.equal(ranked[1].minConfidence, 0.7);
  assert.equal(ranked[1].detScore, 0.9);
  assert.ok(ranked.slice(2).every(c => c.matchedPhotos === 1));
  assert.deepEqual(ranked.slice(2).map(c => c.plate), ['11가1111', '56다7890'], '동점은 번호판 사전순');
});

test('전체 파이프라인: 1줄·2줄·다중 사진, 중단, 디코딩 불가 파일 스킵, bitmap.close 보장', async () => {
  const plate1 = '12가3456';
  const plate2 = '서울34나5678';
  const detOneLine = makeDetOutput([{
    stride: 8, gx: 0, gy: 0, cx: 320, cy: 320, w: 200, h: 60,
  }]);
  const detTwoLine = makeDetOutput([{
    stride: 16, gx: 0, gy: 0, cx: 320, cy: 320, w: 160, h: 100, is2Line: true,
  }]);
  const loaded = [];
  const mock = makeMockOrt({
    detResponses: [detOneLine, detTwoLine],
    recResponses: [makeRecLogits(plate2), makeRecLogits(plate2)],
    motoRecResponses: [makeMotoRecLogits('1라87720', { peak: 2 })],
  });
  const runtime = makeTestRuntime(mock, async url => {
    loaded.push(url);
    return defaultLoadBytes(url);
  });
  const bitmaps = [];
  const decodeImage = async file => {
    if (file.unsupported) throw new Error('decode failed');
    const bitmap = makeFakeBitmap(640, 640);
    bitmaps.push(bitmap);
    return bitmap;
  };
  const files = [{ name: 'a.jpg' }, { name: 'clip.mp4', unsupported: true }, { name: 'b.jpg' }];
  const result = await detectAndRecognizePlates(files, {
    ortRuntime: runtime,
    decodeImage,
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.equal(bitmaps.length, 2);
  assert.ok(bitmaps.every(b => b.closed), '모든 ImageBitmap은 finally에서 닫혀야 한다');
  assert.equal(result.length, 1);
  assert.equal(result[0].plate, plate2, '2장 모두에서 나온 번호판이 우선');
  assert.equal(result[0].matchedPhotos, 2);
  assert.deepEqual(result[0].fileIndices, [0, 2]);
  assert.equal(mock.calls.recRuns.length, 2, '1줄·2줄 크롭 모두 인식');
  assert.ok(mock.calls.recRuns.every(tensor => tensor.dims[1] === 3 && tensor.dims[2] === 64 && tensor.dims[3] === 320));
  assert.equal(mock.calls.motoRecRuns.length, 1, '2줄(classId 1) 탐지에서만 이륜차 인식 실행');
  assert.ok(mock.calls.motoRecRuns.every(tensor => tensor.dims[1] === 3 && tensor.dims[2] === MOTO_REC_HEIGHT && tensor.dims[3] === MOTO_REC_WIDTH));
  assert.equal(mock.calls.create.length, 3, 'det·자동차 rec·이륜차 rec 세션 각 1회');
  assert.ok(mock.calls.create.every(c => c.options.executionProviders[0] === 'wasm'));
  assert.ok(loaded.includes(`${SELF_ORIGIN}/models/moto_config.json`));
  assert.ok(loaded.includes(`${SELF_ORIGIN}/${MOTO_REC_MODEL_PATH}`));

  const oneLineLoaded = [];
  const oneLineMock = makeMockOrt({
    detResponses: [detOneLine],
    recResponses: [makeRecLogits(plate1)],
  });
  const oneLineResult = await detectAndRecognizePlates([{ name: 'one.jpg' }], {
    ortRuntime: makeTestRuntime(oneLineMock, async url => {
      oneLineLoaded.push(url);
      return defaultLoadBytes(url);
    }),
    decodeImage,
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.equal(oneLineResult.length, 1);
  assert.equal(oneLineResult[0].plate, plate1);
  assert.equal(oneLineResult[0].is2Line, false);
  assert.equal(oneLineResult[0].matchedPhotos, 1);
  assert.equal(oneLineMock.calls.motoRecRuns.length, 0, '1줄 승용차는 이륜차 인식을 실행하지 않는다');
  assert.equal(oneLineLoaded.some(url => url.includes('moto_')), false, '1줄 승용차는 이륜차 모델·설정을 로드하지 않는다');

  // shouldAbort가 참이면 다음 단계로 진입하지 않고 []를 반환한다.
  const beforeAbort = bitmaps.length;
  assert.deepEqual(await detectAndRecognizePlates(files, {
    ortRuntime: makeTestRuntime(makeMockOrt({ detResponses: [detOneLine, detTwoLine] })),
    decodeImage,
    readBitmapRgba: readFakeBitmapRgba,
    shouldAbort: () => true,
  }), []);
  assert.equal(bitmaps.length, beforeAbort, '시작 전 중단 시 새 디코딩을 시작하지 않는다');
  assert.deepEqual(await detectAndRecognizePlates(files, {
    decodeImage,
    shouldAbort: () => bitmaps.length >= beforeAbort + 1,
  }), []);
  assert.equal(bitmaps.length, beforeAbort + 1, '파일 중간 중단 시 다음 파일을 디코딩하지 않는다');
});

test('전체 파이프라인 1280 2패스: 탐지는 640+1280, OCR 크롭은 원본 고해상도 ImageBitmap에서 수행', async () => {
  const plate = '12가3456';
  const pass640 = { inputWidth: 640, inputHeight: 384 };
  const pass1280 = { inputWidth: 1280, inputHeight: 736 };
  const corner = makeDetOutput([{
    stride: 8, gx: 75, gy: 37, cx: 600, cy: 300, w: 200, h: 60,
  }], pass1280);
  const mock = makeMockOrt({
    detResponses: [makeDetOutput([], pass640), corner],
    recResponses: [makeRecLogits(plate)],
  });
  const crops = [];
  const readBitmapRgba = (bitmap, sx, sy, sw, sh) => {
    crops.push({ sx, sy, sw, sh, bitmapWidth: bitmap.width, bitmapHeight: bitmap.height });
    return readFakeBitmapRgba(bitmap, sx, sy, sw, sh);
  };
  const result = await detectAndRecognizePlates([{ name: 'hi.jpg' }], {
    ortRuntime: makeTestRuntime(mock),
    decodeImage: async () => makeFakeBitmap(1280, 720),
    readBitmapRgba,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].plate, plate);
  assert.deepEqual(mock.calls.detRuns.map(t => t.dims), [[1, 3, 384, 640], [1, 3, 736, 1280]]);
  assert.equal(mock.calls.recRuns.length, 1);
  const ocrCrop = crops.find(c => c.bitmapWidth === 1280 && c.sx > 0);
  assert.ok(ocrCrop, '원본 1280×720 비트맵에서 OCR 영역을 읽는다');
  assert.ok(ocrCrop.sx >= 490 && ocrCrop.sx <= 495);
  assert.ok(ocrCrop.sw >= 210 && ocrCrop.sw <= 216);
  assert.ok(ocrCrop.sy >= 265 && ocrCrop.sy <= 270);
});

test('infer.js 3단계 스트리밍: 1단계 즉시 응답 후 OSD·번호판 순서로 최신 요청만 결과 푸시', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    ortGetSession: ortRuntime.getOrCreateSession,
    ortCreateTensor: ortRuntime.createTensor,
    ortLoadBytes: ortRuntime.loadSameOriginBytes,
  };
  const messages = [];
  const listeners = [];
  const source = { postMessage: (payload, origin) => messages.push({ payload, origin }) };
  globalThis.location = { href: SELF_BASE, origin: SELF_ORIGIN, protocol: 'chrome-extension:' };
  globalThis.window = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    parent: { postMessage: () => {} },
  };
  let drawn = null;
  globalThis.document = {
    referrer: '',
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: (bitmap, sx, sy, width, height) => { drawn = { bitmap, sx, sy, width, height }; },
        getImageData: () => ({
          data: readFakeBitmapRgba(drawn.bitmap, drawn.sx, drawn.sy, drawn.width, drawn.height),
        }),
      }),
    }),
  };

  const osdTimeText = '2026.12.30 07:28:01';
  const mock = makeMockOrt({
    detResponses: [makeDetOutput([{ stride: 8, gx: 0, gy: 0, cx: 320, cy: 320, w: 200, h: 60 }])],
    recResponses: [makeRecLogits('12가3456')],
    osdDetResponses: [
      makeOsdDetOutput([{ anchor: 0 }]),
      makeOsdDetOutput([]),
    ],
    osdRecResponses: [
      makeOsdRecLogits(osdTimeText),
      makeOsdRecLogits(osdTimeText),
    ],
  });
  const runtime = makeTestRuntime(mock);
  ortRuntime.getOrCreateSession = (...args) => runtime.getOrCreateSession(...args);
  ortRuntime.createTensor = (...args) => runtime.createTensor(...args);
  ortRuntime.loadSameOriginBytes = async path => (
    path === 'models/osd_config.json' ? osdConfigBytes : new Uint8Array([1, 2, 3])
  );
  globalThis.createImageBitmap = async () => makeFakeBitmap(640, 640);

  try {
    await import('../src/infer.js?stream=1');
    const emit = data => Promise.all(listeners.map(fn => fn({
      origin: 'https://safetyreport.go.kr',
      source,
      data,
    })));
    await emit({ type: 'SR_INFER_PING', requestId: 'ping' });
    const pong = messages.find(m => m.payload.type === 'SR_INFER_PONG');
    assert.equal(pong.payload.ok, true);
    assert.equal(pong.payload.wasmReady, true);

    const platesDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SR_INFER_PLATES_RESULT timeout')), 3000);
      source.postMessage = (payload, origin) => {
        messages.push({ payload, origin });
        if (payload.type === 'SR_INFER_PLATES_RESULT') { clearTimeout(timer); resolve(); }
      };
    });
    const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]);
    await emit({
      type: 'SR_INFER_ANALYZE',
      requestId: 'req-1',
      generation: 1,
      files: [{
        name: 'a.jpg',
        type: 'image/jpeg',
        arrayBuffer: async () => jpegBytes.buffer,
      }],
    });
    const first = messages.find(m => m.payload.type === 'SR_INFER_RESULT');
    assert.ok(first, '1단계 응답은 2·3단계 완료를 기다리지 않는다');
    assert.equal(first.payload.requestId, 'req-1');
    assert.equal(first.payload.generation, 1);
    assert.equal(first.payload.osdPending, true);
    assert.equal(first.payload.platesPending, true);
    await platesDone;

    const types = messages.map(m => m.payload.type);
    const resultIndex = types.indexOf('SR_INFER_RESULT');
    const osdIndex = types.indexOf('SR_INFER_OSD_RESULT');
    const platesIndex = types.indexOf('SR_INFER_PLATES_RESULT');
    assert.ok(resultIndex >= 0 && osdIndex > resultIndex, 'SR_INFER_RESULT 다음에 OSD 결과');
    assert.ok(platesIndex > osdIndex, 'OSD 결과 다음에 번호판 결과');

    const osd = messages.find(m => m.payload.type === 'SR_INFER_OSD_RESULT');
    assert.equal(osd.payload.ok, true);
    assert.equal(osd.payload.datetime.isoLocal, '2026-12-30T07:28:01');
    assert.equal(osd.payload.location, null);
    assert.deepEqual(osd.payload.cutCandidates, []);
    assert.equal(osd.origin, 'https://safetyreport.go.kr');

    const second = messages.find(m => m.payload.type === 'SR_INFER_PLATES_RESULT');
    assert.equal(second.payload.ok, true);
    assert.equal(second.payload.plateCandidates[0].plate, '12가3456');
    assert.equal(second.origin, 'https://safetyreport.go.kr');
    assert.equal(mock.calls.osdDetRuns.length, 2);
    assert.equal(mock.calls.detRuns.length, 1);
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.location = saved.location;
    globalThis.fetch = saved.fetch;
    globalThis.createImageBitmap = saved.createImageBitmap;
    ortRuntime.getOrCreateSession = saved.ortGetSession;
    ortRuntime.createTensor = saved.ortCreateTensor;
    ortRuntime.loadSameOriginBytes = saved.ortLoadBytes;
  }
});

test('infer.js 새 분석 요청은 이전 세대 OSD·번호판 결과를 모두 푸시하지 않는다', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    ortGetSession: ortRuntime.getOrCreateSession,
    ortCreateTensor: ortRuntime.createTensor,
    ortLoadBytes: ortRuntime.loadSameOriginBytes,
  };
  const messages = [];
  const listeners = [];
  const source = { postMessage: (payload, origin) => messages.push({ payload, origin }) };
  let gateResolve = null;
  const gate = new Promise(resolve => { gateResolve = resolve; });
  globalThis.location = { href: SELF_BASE, origin: SELF_ORIGIN, protocol: 'chrome-extension:' };
  globalThis.createImageBitmap = async () => makeFakeBitmap(640, 640);
  let drawn = null;
  globalThis.document = {
    referrer: '',
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        drawImage: (bitmap, sx, sy, width, height) => { drawn = { bitmap, sx, sy, width, height }; },
        getImageData: () => ({
          data: readFakeBitmapRgba(drawn.bitmap, drawn.sx, drawn.sy, drawn.width, drawn.height),
        }),
      }),
    }),
  };
  globalThis.window = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    parent: { postMessage: () => {} },
  };

  const det = makeDetOutput([{ stride: 8, gx: 0, gy: 0, cx: 320, cy: 320, w: 200, h: 60 }]);
  let slow = false;
  const mock = makeMockOrt({
    detResponses: [det, det],
    recResponses: [makeRecLogits('12가3456')],
  });
  const runtime = makeTestRuntime(mock);
  ortRuntime.getOrCreateSession = async path => {
    const session = await runtime.getOrCreateSession(path);
    if (!slow || path !== OSD_DET_MODEL_PATH) return session;
    return { run: async feeds => { await gate; return session.run(feeds); } };
  };
  ortRuntime.createTensor = (...args) => runtime.createTensor(...args);
  ortRuntime.loadSameOriginBytes = async path => (
    path === 'models/osd_config.json' ? osdConfigBytes : new Uint8Array([1, 2, 3])
  );

  try {
    await import('../src/infer.js?stream=cancel');
    const emit = data => Promise.all(listeners.map(fn => fn({
      origin: 'https://safetyreport.go.kr',
      source,
      data,
    })));
    const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]);
    const file = { name: 'a.jpg', type: 'image/jpeg', arrayBuffer: async () => jpegBytes.buffer };
    const doneGen3 = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('generation 3 timeout')), 3000);
      source.postMessage = (payload, origin) => {
        messages.push({ payload, origin });
        if (payload.type === 'SR_INFER_PLATES_RESULT' && payload.generation === 3) {
          clearTimeout(timer);
          resolve();
        }
      };
    });

    slow = true;
    await emit({ type: 'SR_INFER_ANALYZE', requestId: 'r2', generation: 2, files: [file] });
    slow = false;
    await emit({ type: 'SR_INFER_ANALYZE', requestId: 'r3', generation: 3, files: [file] });
    await doneGen3;
    gateResolve();
    await new Promise(resolve => setImmediate(resolve));

    const gen2Osd = messages.filter(m => m.payload.type === 'SR_INFER_OSD_RESULT' && m.payload.generation === 2);
    const gen2Plates = messages.filter(m => m.payload.type === 'SR_INFER_PLATES_RESULT' && m.payload.generation === 2);
    assert.equal(gen2Osd.length, 0, '취소된 세대 2의 OSD 결과는 푸시되지 않는다');
    assert.equal(gen2Plates.length, 0, '취소된 세대 2의 번호판 결과는 푸시되지 않는다');

    const gen3Types = messages
      .filter(m => m.payload.generation === 3)
      .map(m => m.payload.type);
    assert.deepEqual(gen3Types, [
      'SR_INFER_RESULT',
      'SR_INFER_OSD_RESULT',
      'SR_INFER_PLATES_RESULT',
    ]);
    const osdResults = messages.filter(m => m.payload.type === 'SR_INFER_OSD_RESULT');
    assert.equal(osdResults.length, 1);
    assert.equal(osdResults[0].payload.generation, 3);
    assert.equal(osdResults[0].payload.ok, true);
    const platesResults = messages.filter(m => m.payload.type === 'SR_INFER_PLATES_RESULT');
    assert.equal(platesResults.length, 1, '취소된 세대 2의 결과는 푸시되지 않는다');
    assert.equal(platesResults[0].payload.generation, 3);
    assert.equal(platesResults[0].payload.plateCandidates[0].plate, '12가3456');
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.location = saved.location;
    globalThis.fetch = saved.fetch;
    globalThis.createImageBitmap = saved.createImageBitmap;
    ortRuntime.getOrCreateSession = saved.ortGetSession;
    ortRuntime.createTensor = saved.ortCreateTensor;
    ortRuntime.loadSameOriginBytes = saved.ortLoadBytes;
  }
});

test('infer.js OSD 단계가 실패해도 번호판 단계는 계속 진행한다', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    ortGetSession: ortRuntime.getOrCreateSession,
    ortCreateTensor: ortRuntime.createTensor,
    ortLoadBytes: ortRuntime.loadSameOriginBytes,
  };
  const messages = [];
  const listeners = [];
  const source = { postMessage: (payload, origin) => messages.push({ payload, origin }) };
  globalThis.location = { href: SELF_BASE, origin: SELF_ORIGIN, protocol: 'chrome-extension:' };
  globalThis.createImageBitmap = async () => makeFakeBitmap(640, 640);
  let drawn = null;
  globalThis.document = {
    referrer: '',
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        drawImage: (bitmap, sx, sy, width, height) => { drawn = { bitmap, sx, sy, width, height }; },
        getImageData: () => ({
          data: readFakeBitmapRgba(drawn.bitmap, drawn.sx, drawn.sy, drawn.width, drawn.height),
        }),
      }),
    }),
  };
  globalThis.window = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    parent: { postMessage: () => {} },
  };

  const mock = makeMockOrt({
    detResponses: [makeDetOutput([{ stride: 8, gx: 0, gy: 0, cx: 320, cy: 320, w: 200, h: 60 }])],
    recResponses: [makeRecLogits('12가3456')],
    failOsdDet: true,
  });
  const runtime = makeTestRuntime(mock);
  ortRuntime.getOrCreateSession = (...args) => runtime.getOrCreateSession(...args);
  ortRuntime.createTensor = (...args) => runtime.createTensor(...args);
  ortRuntime.loadSameOriginBytes = async path => (
    path === 'models/osd_config.json' ? osdConfigBytes : new Uint8Array([1, 2, 3])
  );

  try {
    await import('../src/infer.js?stream=osdfail');
    const emit = data => Promise.all(listeners.map(fn => fn({
      origin: 'https://safetyreport.go.kr',
      source,
      data,
    })));
    const platesDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SR_INFER_PLATES_RESULT timeout')), 3000);
      source.postMessage = (payload, origin) => {
        messages.push({ payload, origin });
        if (payload.type === 'SR_INFER_PLATES_RESULT') { clearTimeout(timer); resolve(); }
      };
    });
    const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]);
    await emit({
      type: 'SR_INFER_ANALYZE',
      requestId: 'req-fail',
      generation: 1,
      files: [{ name: 'a.jpg', type: 'image/jpeg', arrayBuffer: async () => jpegBytes.buffer }],
    });
    await platesDone;
    const osdIndex = messages.findIndex(m => m.payload.type === 'SR_INFER_OSD_RESULT');
    const platesIndex = messages.findIndex(m => m.payload.type === 'SR_INFER_PLATES_RESULT');
    assert.ok(osdIndex >= 0 && platesIndex > osdIndex);
    const osd = messages[osdIndex].payload;
    assert.equal(osd.ok, false);
    assert.equal(osd.errorCode, 'OSD_INFER_FAILED');
    assert.equal(osd.datetime, null);
    assert.equal(osd.location, null);
    assert.deepEqual(osd.cutCandidates, []);
    const plates = messages[platesIndex].payload;
    assert.equal(plates.ok, true);
    assert.equal(plates.plateCandidates[0].plate, '12가3456');
    assert.equal(mock.calls.detRuns.length, 1);
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.location = saved.location;
    globalThis.fetch = saved.fetch;
    globalThis.createImageBitmap = saved.createImageBitmap;
    ortRuntime.getOrCreateSession = saved.ortGetSession;
    ortRuntime.createTensor = saved.ortCreateTensor;
    ortRuntime.loadSameOriginBytes = saved.ortLoadBytes;
  }
});

test('detectPlateObservationsInBitmap: 단일 프레임 관측치에 상자·크롭·원문을 담고 비트맵을 닫지 않는다', async () => {
  const plate = '12가3456';
  const mock = makeMockOrt({
    detResponses: [makeDetOutput([{ stride: 8, gx: 0, gy: 0, cx: 320, cy: 320, w: 200, h: 60 }])],
    recResponses: [makeRecLogits(plate)],
  });
  const bitmap = makeFakeBitmap(640, 640);
  const observations = await detectPlateObservationsInBitmap(bitmap, {
    ortRuntime: makeTestRuntime(mock),
    readBitmapRgba: readFakeBitmapRgba,
  });
  assert.equal(observations.length, 1);
  const observation = observations[0];
  assert.equal(observation.plate, plate);
  assert.equal(observation.rawText, plate);
  assert.equal(observation.plateType, 'car');
  assert.equal(observation.is2Line, false);
  assert.ok(observation.detScore > 0.8);
  assert.ok(observation.meanConf > 0.9);
  assert.equal(observation.imageWidth, 640);
  assert.equal(observation.imageHeight, 640);
  assert.ok(observation.right > observation.left);
  assert.ok(observation.bottom > observation.top);
  assert.deepEqual(observation.box, {
    x: observation.left,
    y: observation.top,
    width: observation.right - observation.left,
    height: observation.bottom - observation.top,
  });
  assert.equal(observation.keypoints.length, 4);
  assert.ok(observation.cropRect.width > 0 && observation.cropRect.height > 0);
  assert.equal(
    observation.cropRgba.length,
    observation.cropRect.width * observation.cropRect.height * 4,
  );
  assert.equal(bitmap.closed, false, '호출자가 맡긴 비트맵은 닫지 않는다');
});

test('정적 보안 검사: 금지 토큰 0건', () => {
  const forbidden = ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'fetch(', 'XMLHttpRequest'];
  for (const path of ['src/infer.js', 'src/osdParser.js', 'src/osdPipeline.js', 'src/platePipeline.js', 'src/motoPipeline.js']) {
    const source = readFileSync(path, 'utf8');
    for (const token of forbidden) assert.equal(source.includes(token), false, `${path}: ${token}`);
  }
  const ortSource = readFileSync('src/ortRuntime.js', 'utf8');
  for (const token of forbidden.filter(t => t !== 'fetch(')) {
    assert.equal(ortSource.includes(token), false, `src/ortRuntime.js: ${token}`);
  }
});
