// OSD 파이프라인 전처리·탐지·인식·부정 문맥·콜라주 컷 생성 검증입니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  OSD_CONFIG_PATH,
  OSD_DET_HEIGHT,
  OSD_DET_MODEL_PATH,
  OSD_DET_WIDTH,
  OSD_MERGED_MAX_BOXES,
  OSD_REC_HEIGHT,
  OSD_REC_MODEL_PATH,
  OSD_REC_WIDTH,
  OSD_WIDE_MIN_CONF,
  OSD_WIDE_PAD_LEFT,
  OSD_WIDE_PAD_RIGHT,
  ctcGreedyDecode,
  cropBoxNative,
  cropToRecTensor,
  decodeOsdDetections,
  detectAndReadOsd,
  detectCollagePanels,
  detectOsdInBitmap,
  extractPanelStrips,
  loadOsdConfig,
  mergeSameLineBoxes,
  stripToDetTensor,
  trimSolidLetterbox,
} from '../src/osdPipeline.js';

const osdConfigBytes = new Uint8Array(readFileSync('models/osd_config.json'));
const osdConfig = JSON.parse(new TextDecoder().decode(osdConfigBytes));

function solidRgba(width, height, [r, g, b, a = 255]) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
}

function fillRect(rgba, width, x0, y0, w, h, [r, g, b, a = 255]) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const at = (y * width + x) * 4;
      rgba[at] = r;
      rgba[at + 1] = g;
      rgba[at + 2] = b;
      rgba[at + 3] = a;
    }
  }
}

function makeHorizontalPanels(width, height, colors) {
  const out = new Uint8ClampedArray(width * height * 4);
  const panelH = Math.floor(height / colors.length);
  colors.forEach(([r, g, b], panelIndex) => {
    const row = new Uint8ClampedArray(width * 4);
    for (let x = 0; x < width; x++) {
      row[x * 4] = r;
      row[x * 4 + 1] = g;
      row[x * 4 + 2] = b;
      row[x * 4 + 3] = 255;
    }
    const start = panelIndex === 0 ? 0 : panelIndex * panelH;
    const end = panelIndex === colors.length - 1 ? height : (panelIndex + 1) * panelH;
    for (let y = start; y < end; y++) out.set(row, y * width * 4);
  });
  return out;
}

const sigmoidInv = p => Math.log(p / (1 - p));

function makeOsdDetOutput(specs, totalAnchors = 16) {
  const out = new Float32Array(totalAnchors * 7);
  out.fill(-8);
  for (const spec of specs) {
    const base = (spec.anchor ?? 0) * 7;
    const obj = spec.obj ?? 0.95;
    const cls0 = spec.cls0 ?? 0.95;
    const cls1 = spec.cls1 ?? 0.02;
    out[base] = spec.cx ?? 800;
    out[base + 1] = spec.cy ?? 96;
    out[base + 2] = spec.w ?? 400;
    out[base + 3] = spec.h ?? 60;
    out[base + 4] = sigmoidInv(obj);
    out[base + 5] = sigmoidInv(cls0);
    out[base + 6] = sigmoidInv(cls1);
  }
  return { detections: out };
}

function makeOsdRecLogits(text, options = {}) {
  const steps = options.steps ?? 240;
  const classes = osdConfig.chars.length + 1;
  const peak = options.peak ?? 12;
  const weakIndex = options.weakIndex ?? -1;
  const weakLogit = options.weakLogit ?? 4.3;
  const uniformLogit = options.uniformLogit ?? null;
  const logits = new Float32Array(steps * classes);
  let cursor = 1;
  [...text].forEach((ch, index) => {
    const id = osdConfig.chars.indexOf(ch) + 1;
    assert.ok(id >= 1, `charset missing ${ch}`);
    const value = uniformLogit !== null
      ? uniformLogit
      : (index === weakIndex ? weakLogit : peak);
    for (let repeat = 0; repeat < 2; repeat++) {
      if (cursor < steps) logits[cursor * classes + id] = value;
      cursor++;
    }
    cursor++;
  });
  return { logits: { data: logits, dims: [1, steps, classes] } };
}

function makeOsdMockRuntime({
  configBytes = osdConfigBytes,
  detResponses = [],
  recResponses = [],
  onDetRun,
  onRecRun,
} = {}) {
  const calls = {
    configLoads: 0,
    sessionPaths: [],
    detRuns: [],
    recRuns: [],
  };
  const detQueue = [...detResponses];
  const recQueue = [...recResponses];
  const runtime = {
    async loadSameOriginBytes(path) {
      calls.configLoads++;
      assert.equal(path, OSD_CONFIG_PATH);
      return configBytes;
    },
    async getOrCreateSession(path) {
      calls.sessionPaths.push(path);
      if (path === OSD_DET_MODEL_PATH) {
        return {
          run: async feeds => {
            calls.detRuns.push(feeds.images);
            onDetRun?.(feeds.images);
            return detQueue.shift() ?? { detections: new Float32Array(7) };
          },
        };
      }
      if (path === OSD_REC_MODEL_PATH) {
        return {
          run: async feeds => {
            calls.recRuns.push(feeds.input);
            onRecRun?.(feeds.input);
            const next = recQueue.shift();
            if (!next) throw new Error('NO_REC_RESPONSE');
            return next;
          },
        };
      }
      throw new Error(`UNEXPECTED_MODEL:${path}`);
    },
    createTensor(type, data, dims) {
      return { type, data, dims };
    },
  };
  return { runtime, calls };
}

function makeFakeBitmap(width, height, rgba) {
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

function makeSingleStripBitmap() {
  return makeFakeBitmap(100, 80, solidRgba(100, 80, [120, 180, 220]));
}

function countNonPaddingColumns(tensor) {
  let count = 0;
  for (let x = 0; x < OSD_REC_WIDTH; x++) {
    if (tensor.data[x] > -0.999) count++;
  }
  return count;
}

test('loadOsdConfig는 실제 설정을 검증하고 런타임별로 한 번만 읽는다', async () => {
  let loads = 0;
  const runtime = {
    async loadSameOriginBytes(path) {
      loads++;
      assert.equal(path, OSD_CONFIG_PATH);
      return osdConfigBytes;
    },
  };
  const first = await loadOsdConfig(runtime);
  const second = await loadOsdConfig(runtime);
  assert.equal(first, second);
  assert.equal(loads, 1);
  assert.equal(first.schema_version, 1);
  assert.equal(first.ctc_blank_index, 0);
  assert.equal(first.chars.length, 97);
  assert.deepEqual(first.det_input_size, [OSD_DET_WIDTH, OSD_DET_HEIGHT]);
  assert.equal(first.rec_input_height, OSD_REC_HEIGHT);
  assert.equal(first.rec_input_width, OSD_REC_WIDTH);
  assert.equal(first.det_conf_threshold, 0.28);
  assert.equal(first.min_rec_conf, 0.9);
  assert.equal(first.min_char_conf, 0.5);
  assert.equal(first.crop_pad_left, 0.65);
  assert.equal(first.crop_pad_right, 1.15);

  const invalidPatches = [
    { schema_version: 2 },
    { ctc_blank_index: 1 },
    { chars: osdConfig.chars.slice(0, 96) },
    { det_input_size: [1500, 192] },
    { rec_input_height: 50 },
    { rec_input_width: 512 },
    { det_conf_threshold: undefined },
    { min_rec_conf: 'high' },
    { min_char_conf: undefined },
    { crop_pad_left: undefined },
    { crop_pad_right: null },
  ];
  for (const patch of invalidPatches) {
    const badRuntime = {
      async loadSameOriginBytes() {
        return new TextEncoder().encode(JSON.stringify({ ...osdConfig, ...patch }));
      },
    };
    await assert.rejects(() => loadOsdConfig(badRuntime), /OSD_CONFIG_INVALID/);
  }

  let attempts = 0;
  const retryRuntime = {
    async loadSameOriginBytes() {
      attempts++;
      if (attempts === 1) return new TextEncoder().encode('{bad json');
      return osdConfigBytes;
    },
  };
  await assert.rejects(() => loadOsdConfig(retryRuntime));
  const recovered = await loadOsdConfig(retryRuntime);
  assert.equal(recovered.chars.length, 97);
  assert.equal(attempts, 2);
  await assert.rejects(() => loadOsdConfig(null), /OSD_RUNTIME_INVALID/);
});

test('trimSolidLetterbox는 상하 검정·흰색과 좌우 레터박스를 자르고 과도한 트림을 막는다', () => {
  const blackLetterbox = solidRgba(100, 100, [0, 0, 0]);
  fillRect(blackLetterbox, 100, 0, 20, 100, 60, [120, 180, 220]);
  const trimmedBlack = trimSolidLetterbox(blackLetterbox, 100, 100);
  assert.equal(trimmedBlack.width, 100);
  assert.equal(trimmedBlack.height, 64);
  assert.equal(trimmedBlack.x, 0);
  assert.equal(trimmedBlack.y, 18);
  assert.equal(trimmedBlack.rgba.length, 100 * 64 * 4);
  assert.equal(trimmedBlack.rgba[0], 0, '위쪽 2px 여유는 남긴다');
  const contentRow = (20 - trimmedBlack.y) * 100 * 4;
  assert.equal(trimmedBlack.rgba[contentRow], 120);

  const whiteLetterbox = solidRgba(100, 100, [246, 246, 246]);
  fillRect(whiteLetterbox, 100, 0, 20, 100, 60, [40, 80, 140]);
  const trimmedWhite = trimSolidLetterbox(whiteLetterbox, 100, 100);
  assert.equal(trimmedWhite.width, 100);
  assert.equal(trimmedWhite.height, 64);
  assert.equal(trimmedWhite.y, 18);

  const sideLetterbox = solidRgba(100, 100, [0, 0, 0]);
  fillRect(sideLetterbox, 100, 20, 0, 40, 100, [120, 180, 220]);
  const trimmedSides = trimSolidLetterbox(sideLetterbox, 100, 100);
  assert.equal(trimmedSides.y, 0);
  assert.equal(trimmedSides.height, 100);
  assert.equal(trimmedSides.x, 18);
  assert.equal(trimmedSides.width, 54);
  assert.equal(trimmedSides.width, 72 - 18);

  const tiny = solidRgba(40, 40, [10, 10, 10]);
  const tinyResult = trimSolidLetterbox(tiny, 40, 40);
  assert.equal(tinyResult.width, 40);
  assert.equal(tinyResult.height, 40);
  assert.equal(tinyResult.rgba, tiny);

  const allSolid = solidRgba(200, 200, [0, 0, 0]);
  const capped = trimSolidLetterbox(allSolid, 200, 200);
  assert.ok(capped.width >= Math.floor(200 * 0.25), '남은 폭은 25% 이상');
  assert.ok(capped.height >= Math.floor(200 * 0.20), '남은 높이는 20% 이상');
  assert.ok(capped.width < 200 && capped.height < 200);
});

test('detectCollagePanels는 앱 촬영본·작은 이미지를 제외하고 수평 seam을 분할한다', () => {
  const twoPanels = makeHorizontalPanels(1800, 1800, [[60, 60, 60], [140, 140, 140]]);
  assert.deepEqual(
    detectCollagePanels(twoPanels, 1800, 1800, 'SafetyReport_Android_2.0'),
    [[0, 1800]],
  );
  assert.deepEqual(detectCollagePanels(twoPanels, 1000, 1000), [[0, 1000]]);
  assert.deepEqual(detectCollagePanels(twoPanels, 2000, 1000), [[0, 1000]]);
  assert.deepEqual(detectCollagePanels(twoPanels, 1800, 1800), [[0, 900], [900, 1800]]);

  const fourPanels = makeHorizontalPanels(
    1800,
    1800,
    [[60, 60, 60], [140, 140, 140], [60, 60, 60], [140, 140, 140]],
  );
  assert.deepEqual(
    detectCollagePanels(fourPanels, 1800, 1800),
    [[0, 450], [450, 900], [900, 1350], [1350, 1800]],
  );
  assert.deepEqual(
    detectCollagePanels(fourPanels, 1800, 1800, 'SafetyReport_Android_1.1'),
    [[0, 1800]],
  );
});

test('extractPanelStrips는 패널 수 상한·첫/마지막 필수·2560 폭 축소를 지킨다', () => {
  const singleRgba = solidRgba(300, 1000, [50, 100, 150]);
  const single = extractPanelStrips(singleRgba, 300, 1000, [[0, 1000]]);
  assert.equal(single.length, 2);
  assert.equal(single[0].position, 'top');
  assert.equal(single[0].panelIndex, 0);
  assert.equal(single[0].y0, 0);
  assert.equal(single[0].y1, 220);
  assert.equal(single[0].height, 220);
  assert.equal(single[1].position, 'bottom');
  assert.equal(single[1].y0, 780);
  assert.equal(single[1].y1, 1000);

  const shortRgba = solidRgba(300, 50, [50, 100, 150]);
  const shortStrips = extractPanelStrips(shortRgba, 300, 50, [[0, 50]]);
  assert.equal(shortStrips.length, 1, '상단·하단 띠가 같은 영역이면 하나만 만든다');

  const sixPanels = [[0, 200], [200, 400], [400, 600], [600, 800], [800, 1000], [1000, 1200]];
  const sixRgba = solidRgba(100, 1200, [50, 100, 150]);
  const sixStrips = extractPanelStrips(sixRgba, 100, 1200, sixPanels);
  const selected = [...new Set(sixStrips.map(strip => strip.panelIndex))];
  assert.ok(selected.length <= 4);
  assert.equal(selected.length, 4);
  assert.equal(selected[0], 0, '첫 패널 필수');
  assert.equal(selected[selected.length - 1], 5, '마지막 패널 필수');
  assert.equal(sixStrips.length, 8);

  const fiveStrips = extractPanelStrips(
    solidRgba(100, 1000, [50, 100, 150]),
    100,
    1000,
    [[0, 200], [200, 400], [400, 600], [600, 800], [800, 1000]],
  );
  const fiveSelected = [...new Set(fiveStrips.map(strip => strip.panelIndex))];
  assert.equal(fiveSelected.length, 4);
  assert.equal(fiveSelected[0], 0);
  assert.equal(fiveSelected[fiveSelected.length - 1], 4);

  const wideRgba = solidRgba(3000, 200, [80, 120, 160]);
  const wideStrips = extractPanelStrips(wideRgba, 3000, 200, [[0, 200]]);
  assert.equal(wideStrips.length, 2);
  for (const strip of wideStrips) {
    assert.equal(strip.width, 2560);
    assert.equal(strip.height, Math.max(32, Math.round(96 * 2560 / 3000)));
    assert.equal(strip.rgba.length, strip.width * strip.height * 4);
  }
});

test('stripToDetTensor는 1600x192 NCHW RGB/255 텐서를 만든다', () => {
  const rgba = solidRgba(100, 60, [255, 128, 0]);
  const prepared = stripToDetTensor(rgba, 100, 60);
  assert.deepEqual(prepared.dims, [1, 3, OSD_DET_HEIGHT, OSD_DET_WIDTH]);
  assert.equal(prepared.tensor.length, 3 * OSD_DET_HEIGHT * OSD_DET_WIDTH);
  const plane = OSD_DET_HEIGHT * OSD_DET_WIDTH;
  assert.equal(prepared.tensor[0], 1);
  assert.ok(Math.abs(prepared.tensor[plane] - 128 / 255) < 1e-6);
  assert.equal(prepared.tensor[2 * plane], 0);
});

test('decodeOsdDetections는 sigmoid 점수·IoU NMS·최대 박스를 적용한다', () => {
  const dets = new Float32Array(8 * 7);
  dets.fill(-8);
  const put = (anchor, spec) => {
    const base = anchor * 7;
    dets[base] = spec.cx;
    dets[base + 1] = spec.cy;
    dets[base + 2] = spec.w;
    dets[base + 3] = spec.h;
    dets[base + 4] = sigmoidInv(spec.obj);
    dets[base + 5] = sigmoidInv(spec.cls0);
    dets[base + 6] = sigmoidInv(spec.cls1);
  };
  put(0, { cx: 100, cy: 50, w: 40, h: 20, obj: 0.95, cls0: 0.95, cls1: 0.02 });
  put(1, { cx: 102, cy: 50, w: 40, h: 20, obj: 0.80, cls0: 0.95, cls1: 0.02 });
  put(2, { cx: 300, cy: 50, w: 40, h: 20, obj: 0.10, cls0: 0.95, cls1: 0.02 });
  put(3, { cx: 400, cy: 50, w: 40, h: 20, obj: 0.90, cls0: 0.02, cls1: 0.95 });
  put(4, { cx: 600, cy: 50, w: -5, h: 20, obj: 0.95, cls0: 0.95, cls1: 0.02 });

  const boxes = decodeOsdDetections(dets);
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].x1, 80);
  assert.equal(boxes[0].y1, 40);
  assert.equal(boxes[0].x2, 120);
  assert.equal(boxes[0].y2, 60);
  assert.equal(boxes[0].classId, 0);
  assert.ok(Math.abs(boxes[0].score - 0.95 * 0.95) < 1e-6);
  assert.equal(boxes[1].classId, 1);
  assert.ok(Math.abs(boxes[1].score - 0.90 * 0.95) < 1e-6);
  assert.equal(decodeOsdDetections(dets, { confTh: 0.88 }).length, 1);
  assert.equal(decodeOsdDetections(dets, { maxBoxes: 1 }).length, 1);
});

test('mergeSameLineBoxes는 수직 겹침 0.42·간격 1.15로 병합하고 상위 8개만 남긴다', () => {
  const boxes = [
    { x1: 0, y1: 0, x2: 40, y2: 20, score: 0.9, classId: 0 },
    { x1: 50, y1: 1, x2: 90, y2: 21, score: 0.8, classId: 0 },
    { x1: 95, y1: 0, x2: 120, y2: 20, score: 0.7, classId: 0 },
    { x1: 0, y1: 100, x2: 40, y2: 120, score: 0.6, classId: 1 },
    { x1: 70, y1: 100, x2: 110, y2: 120, score: 0.5, classId: 1 },
  ];
  const merged = mergeSameLineBoxes(boxes, 8);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0], {
    x1: 0, y1: 0, x2: 120, y2: 21, score: 0.9, classId: 0,
  });
  assert.equal(merged[1].x1, 0);
  assert.equal(merged[1].y1, 100);
  assert.equal(merged[1].classId, 1);
  assert.equal(merged[2].x1, 70);

  const noVerticalOverlap = mergeSameLineBoxes([
    { x1: 0, y1: 0, x2: 40, y2: 20, score: 0.9, classId: 0 },
    { x1: 45, y1: 15, x2: 85, y2: 35, score: 0.8, classId: 0 },
  ]);
  assert.equal(noVerticalOverlap.length, 2, '겹침 비율이 0.42 미만이면 합치지 않는다');

  const many = [];
  for (let i = 0; i < 10; i++) {
    many.push({
      x1: 0,
      y1: i * 100,
      x2: 20,
      y2: i * 100 + 10,
      score: (i + 1) / 10,
      classId: 0,
    });
  }
  const top = mergeSameLineBoxes(many, OSD_MERGED_MAX_BOXES);
  assert.equal(top.length, OSD_MERGED_MAX_BOXES);
  assert.equal(top.length, 8);
  assert.deepEqual(top.map(box => box.score), [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3]);
});

test('cropBoxNative와 cropToRecTensor는 원본 좌표 크롭과 960x48 왼쪽 패딩을 만든다', () => {
  const stripRgba = solidRgba(1600, 192, [10, 20, 30]);
  const normal = cropBoxNative(stripRgba, 1600, 192, { x1: 100, y1: 50, x2: 300, y2: 70 });
  assert.equal(normal.x, 87);
  assert.equal(normal.y, 45);
  assert.equal(normal.width, 236);
  assert.equal(normal.height, 30);
  assert.equal(normal.rgba.length, normal.width * normal.height * 4);

  const wide = cropBoxNative(
    stripRgba,
    1600,
    192,
    [100, 50, 300, 70],
    OSD_WIDE_PAD_LEFT,
    OSD_WIDE_PAD_RIGHT,
  );
  assert.equal(wide.x, 40);
  assert.equal(wide.y, 45);
  assert.equal(wide.width, 269);
  assert.equal(wide.height, 30);

  const scaled = cropBoxNative(
    solidRgba(3200, 384, [10, 20, 30]),
    3200,
    384,
    { x1: 800, y1: 96, x2: 1000, y2: 120 },
  );
  assert.equal(scaled.x, 1569);
  assert.equal(scaled.y, 180);
  assert.equal(scaled.width, 486);
  assert.equal(scaled.height, 72);

  const crop = solidRgba(100, 30, [255, 128, 0]);
  const prepared = cropToRecTensor(crop, 100, 30);
  assert.deepEqual(prepared.dims, [1, 3, 48, 960]);
  assert.equal(prepared.resizedWidth, 160);
  const plane = 48 * 960;
  assert.equal(prepared.tensor.length, 3 * plane);
  assert.equal(prepared.tensor[0], 1);
  assert.ok(Math.abs(prepared.tensor[plane] - ((128 / 255 - 0.5) / 0.5)) < 1e-6);
  assert.equal(prepared.tensor[2 * plane], -1);
  assert.ok(prepared.tensor[159] > 0.99, '왼쪽 160열까지 내용이 채워진다');
  assert.equal(prepared.tensor[160], -1.0, '오른쪽 검정 패딩 첫 열은 정확히 -1.0');
  assert.equal(prepared.tensor[plane + 200], -1.0);
  assert.equal(prepared.tensor[2 * plane + 959], -1.0);
  assert.equal(prepared.tensor[(47 * 960) + 959], -1.0);

  const narrow = cropToRecTensor(solidRgba(2, 200, [255, 255, 255]), 2, 200);
  assert.equal(narrow.resizedWidth, 8);
  assert.equal(narrow.tensor[7], 1);
  assert.equal(narrow.tensor[8], -1.0);

  const fullWidth = cropToRecTensor(solidRgba(4000, 10, [255, 255, 255]), 4000, 10);
  assert.equal(fullWidth.resizedWidth, 960);
  assert.equal(fullWidth.tensor[959], 1, '아주 넓은 크롭은 960열을 꽉 채운다');
});

test('인식 신뢰도는 평균 0.90과 최소 문자 0.50을 모두 통과해야 한다', async () => {
  const validText = '2026.12.30 07:28:01';
  const weakLogits = makeOsdRecLogits(validText, { weakIndex: 5, weakLogit: 4.3 });
  const weakDecoded = ctcGreedyDecode(weakLogits.logits.data, osdConfig.chars, 0);
  assert.equal(weakDecoded.text, validText);
  assert.ok(weakDecoded.meanConf >= osdConfig.min_rec_conf);
  assert.ok(weakDecoded.minConf < osdConfig.min_char_conf);

  {
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [weakLogits],
    });
    const bitmap = makeSingleStripBitmap();
    const result = await detectAndReadOsd([{ name: 'weak-min.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => bitmap,
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.datetime, null);
    assert.equal(result.location, null);
    assert.equal(calls.recRuns.length, 1);
    assert.equal(bitmap.closed, true);
  }

  const lowMeanLogits = makeOsdRecLogits(validText, { uniformLogit: 4.85 });
  const lowMeanDecoded = ctcGreedyDecode(lowMeanLogits.logits.data, osdConfig.chars, 0);
  assert.equal(lowMeanDecoded.text, validText);
  assert.ok(lowMeanDecoded.minConf >= osdConfig.min_char_conf);
  assert.ok(lowMeanDecoded.meanConf < osdConfig.min_rec_conf);

  {
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [lowMeanLogits],
    });
    const result = await detectAndReadOsd([{ name: 'low-mean.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => makeSingleStripBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.datetime, null);
    assert.equal(calls.recRuns.length, 1, '평균 신뢰도에서 거절되면 확장 크롭을 돌리지 않는다');
  }

  {
    const highLogits = makeOsdRecLogits(validText);
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [highLogits, makeOsdRecLogits(validText)],
    });
    const result = await detectAndReadOsd([{ name: 'ok.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => makeSingleStripBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.datetime.isoLocal, '2026-12-30T07:28:01');
    assert.equal(result.datetime.source, 'osd');
    assert.equal(result.rejectedReasons.length, 0);
    assert.equal(calls.detRuns.length, 1);
    assert.equal(calls.recRuns.length, 2);
  }
});

test('좌측 확장 부정 문맥 검사는 pad_l 3.0·pad_r 0.45와 wideConf 0.55 문턱을 쓴다', async () => {
  const validText = '2026.12.30 07:28:01';
  const savedText = '저장일시: 2026.12.30 07:28:01';
  assert.equal(OSD_WIDE_PAD_LEFT, 3.0);
  assert.equal(OSD_WIDE_PAD_RIGHT, 0.45);
  assert.equal(OSD_WIDE_MIN_CONF, 0.55);

  {
    const normal = makeOsdRecLogits(validText);
    const wideReject = makeOsdRecLogits(savedText);
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [normal, wideReject],
    });
    const result = await detectAndReadOsd([{ name: 'saved.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => makeSingleStripBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.datetime, null);
    assert.deepEqual(result.rejectedReasons, ['saved_time']);
    assert.equal(calls.recRuns.length, 2);
    assert.equal(countNonPaddingColumns(calls.recRuns[0]), 91);
    assert.equal(countNonPaddingColumns(calls.recRuns[1]), 96, '넓은 크롭은 좌측 패딩이 커진다');
  }

  {
    const wideLow = makeOsdRecLogits(savedText, { uniformLogit: 4.2 });
    const wideLowDecoded = ctcGreedyDecode(wideLow.logits.data, osdConfig.chars, 0);
    assert.equal(wideLowDecoded.text, savedText);
    assert.ok(wideLowDecoded.meanConf < OSD_WIDE_MIN_CONF);

    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [makeOsdRecLogits(validText), wideLow],
    });
    const result = await detectAndReadOsd([{ name: 'wide-low.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => makeSingleStripBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.datetime.isoLocal, '2026-12-30T07:28:01');
    assert.deepEqual(result.rejectedReasons, []);
    assert.equal(calls.recRuns.length, 2);
  }

  {
    const keywordText = '촬영일시: 2026.12.30 07:28:01';
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [makeOsdRecLogits(keywordText)],
    });
    const result = await detectAndReadOsd([{ name: 'keyword.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => makeSingleStripBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.datetime.isoLocal, '2026-12-30T07:28:01');
    assert.equal(calls.recRuns.length, 1, '촬영일시 키워드가 있으면 확장 크롭을 생략한다');
  }
});

test('멀티 패널 콜라주는 시간순 cutCandidates를 만들고 자동 적용은 가장 이른 시각이다', async () => {
  const image = makeHorizontalPanels(
    1800,
    1800,
    [[60, 60, 60], [140, 140, 140], [60, 60, 60], [140, 140, 140]],
  );
  const emptyDet = makeOsdDetOutput([]);
  const hit = makeOsdDetOutput([{ anchor: 0 }]);
  const detResponses = [
    hit,
    emptyDet,
    emptyDet,
    emptyDet,
    emptyDet,
    emptyDet,
    hit,
    emptyDet,
  ];
  const earlyText = '2026.12.30 07:28:01';
  const lateText = '2026.12.30 07:29:15';
  const recResponses = [
    makeOsdRecLogits(earlyText),
    makeOsdRecLogits(earlyText),
    makeOsdRecLogits(lateText),
    makeOsdRecLogits(lateText),
  ];
  const { runtime, calls } = makeOsdMockRuntime({ detResponses, recResponses });
  const bitmap = makeFakeBitmap(1800, 1800, image);
  const result = await detectAndReadOsd([{ name: 'collage.jpg' }], {
    ortRuntime: runtime,
    exifFiles: [{ index: 0, software: null }],
    decodeImage: async () => bitmap,
    readBitmapRgba: readFakeBitmapRgba,
  });

  assert.equal(calls.detRuns.length, 8, '4패널 × 상·하 띠');
  assert.equal(calls.recRuns.length, 4);
  assert.equal(bitmap.closed, true);
  assert.equal(result.datetime.isoLocal, '2026-12-30T07:28:01');
  assert.equal(result.cutCandidates.length, 2);
  assert.deepEqual(
    result.cutCandidates.map(cut => cut.label),
    ['1컷 07:28', '4컷 07:29'],
  );
  assert.equal(result.cutCandidates[0].panelIndex, 0);
  assert.equal(result.cutCandidates[0].datetime.isoLocal, '2026-12-30T07:28:01');
  assert.equal(result.cutCandidates[1].panelIndex, 3);
  assert.equal(result.cutCandidates[1].datetime.isoLocal, '2026-12-30T07:29:15');
  assert.equal(result.datetime.timestampMs, result.cutCandidates[0].datetime.timestampMs);
});

test('다중 파일 컷 라벨은 사진 번호와 시각을 붙인다', async () => {
  const { runtime, calls } = makeOsdMockRuntime({
    detResponses: [
      makeOsdDetOutput([{ anchor: 0 }]),
      makeOsdDetOutput([{ anchor: 0 }]),
    ],
    recResponses: [
      makeOsdRecLogits('2026.12.30 07:28:01'),
      makeOsdRecLogits('2026.12.30 07:28:01'),
      makeOsdRecLogits('2026.12.30 07:29:10'),
      makeOsdRecLogits('2026.12.30 07:29:10'),
    ],
  });
  const result = await detectAndReadOsd(
    [{ name: 'a.jpg' }, { name: 'b.jpg' }],
    {
      ortRuntime: runtime,
      decodeImage: async () => makeSingleStripBitmap(),
      readBitmapRgba: readFakeBitmapRgba,
    },
  );
  assert.equal(calls.detRuns.length, 2);
  assert.equal(result.datetime.isoLocal, '2026-12-30T07:28:01');
  assert.deepEqual(
    result.cutCandidates.map(cut => cut.label),
    ['사진 1 · 07:28', '사진 2 · 07:29'],
  );
  assert.deepEqual(result.cutCandidates.map(cut => cut.fileIndex), [0, 1]);
});

test('shouldAbort는 시작·파일·추론 경계에서 즉시 중단한다', async () => {
  {
    let decodes = 0;
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [makeOsdRecLogits('2026.12.30 07:28:01')],
    });
    const result = await detectAndReadOsd([{ name: 'a.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => {
        decodes++;
        return makeSingleStripBitmap();
      },
      readBitmapRgba: readFakeBitmapRgba,
      shouldAbort: () => true,
    });
    assert.deepEqual(result, {
      datetime: null,
      location: null,
      cutCandidates: [],
      rejectedReasons: [],
    });
    assert.equal(decodes, 0);
    assert.equal(calls.configLoads, 0);
    assert.equal(calls.sessionPaths.length, 0);
    assert.equal(calls.detRuns.length, 0);
  }

  {
    let decodes = 0;
    let abort = false;
    const bitmaps = [];
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }]), makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [],
    });
    const result = await detectAndReadOsd([{ name: 'a.jpg' }, { name: 'b.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => {
        decodes++;
        const bitmap = makeSingleStripBitmap();
        bitmaps.push(bitmap);
        abort = true;
        return bitmap;
      },
      readBitmapRgba: readFakeBitmapRgba,
      shouldAbort: () => abort,
    });
    assert.equal(result.datetime, null);
    assert.equal(decodes, 1, '첫 파일 중단 뒤 다음 파일을 디코딩하지 않는다');
    assert.equal(bitmaps[0].closed, true);
    assert.equal(calls.detRuns.length, 0);
  }

  {
    let abort = false;
    const bitmap = makeFakeBitmap(100, 100, solidRgba(100, 100, [120, 180, 220]));
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }]), makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [makeOsdRecLogits('2026.12.30 07:28:01')],
      onDetRun: () => { abort = true; },
    });
    const result = await detectAndReadOsd([{ name: 'a.jpg' }], {
      ortRuntime: runtime,
      decodeImage: async () => bitmap,
      readBitmapRgba: readFakeBitmapRgba,
      shouldAbort: () => abort,
    });
    assert.equal(result.datetime, null);
    assert.equal(calls.detRuns.length, 1, '첫 띠 추론 경계에서 멈춘다');
    assert.equal(calls.recRuns.length, 0);
    assert.equal(bitmap.closed, true);
  }
});

test('detectOsdInBitmap: 단일 프레임 OSD 추출·확장 크롭 부정어 거부', async () => {
  const validText = '2026.12.30 07:28:01';
  {
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [makeOsdRecLogits(validText), makeOsdRecLogits(validText)],
    });
    const bitmap = makeSingleStripBitmap();
    const result = await detectOsdInBitmap(bitmap, {
      ortRuntime: runtime,
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.normTime, '2026-12-30 07:28:01');
    assert.equal(result.datetime.isoLocal, '2026-12-30T07:28:01');
    assert.equal(result.lat, null);
    assert.equal(result.lon, null);
    assert.ok(result.confidence > 0.5);
    assert.equal(result.rejectedReason, null);
    assert.deepEqual(result.rejectedReasons, []);
    assert.equal(calls.detRuns.length, 1);
    assert.equal(calls.recRuns.length, 2);
    assert.equal(bitmap.closed, false, '호출자가 맡긴 비트맵은 닫지 않는다');
  }
  {
    const savedText = '저장일시: 2026.12.30 07:28:01';
    const { runtime, calls } = makeOsdMockRuntime({
      detResponses: [makeOsdDetOutput([{ anchor: 0 }])],
      recResponses: [makeOsdRecLogits(savedText)],
    });
    const result = await detectOsdInBitmap(makeSingleStripBitmap(), {
      ortRuntime: runtime,
      readBitmapRgba: readFakeBitmapRgba,
    });
    assert.equal(result.normTime, null);
    assert.equal(result.datetime, null);
    assert.equal(result.rejectedReason, 'saved_time');
    assert.deepEqual(result.rejectedReasons, ['saved_time']);
    assert.equal(calls.recRuns.length, 1);
  }
  {
    const aborted = await detectOsdInBitmap(makeSingleStripBitmap(), {
      ortRuntime: makeOsdMockRuntime().runtime,
      readBitmapRgba: readFakeBitmapRgba,
      shouldAbort: () => true,
    });
    assert.deepEqual(aborted, {
      normTime: null,
      datetime: null,
      lat: null,
      lon: null,
      confidence: 0,
      rejectedReason: null,
      rejectedReasons: [],
    });
  }
});

test('osdPipeline.js에 브라우저·네트워크·저장소 접근이 없다', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/osdPipeline.js', import.meta.url)), 'utf8');
  const forbidden = ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'fetch(', 'XMLHttpRequest'];
  for (const token of forbidden) {
    assert.equal(source.includes(token), false, `금지 토큰 발견: ${token}`);
  }
});
