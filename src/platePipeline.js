// 원본 해상도 4-corner 번호판 탐지·보정·2줄 스티칭·CTC 인식·가중 투표 파이프라인입니다.
// plate_decoder_core.dart / plate_cropper.dart / plate_ocr.py 수학과 동일합니다.
import ortRuntime from './ortRuntime.js';
import {
  MOTO_KEYPOINT_EXPAND_FACTOR,
  MOTO_NEW_PLATE_REGEX,
  MOTO_REC_MODEL_PATH,
  MOTO_OLD_PLATE_REGEX,
  loadMotoConfig,
  normalizeMotoPlate,
  recognizeMotoCrop,
  selectBestPlateCandidate,
  shouldRunMotoRecognition,
} from './motoPipeline.js';

export const PLATE_DET_MODEL_PATH = 'models/plate_det_r6_fp32.onnx';
export const PLATE_REC_MODEL_PATH = 'models/plate_rec_hd_v8_fp32.onnx';

export const DET_INPUT_SIZE = 640;
export const DET_MULTISCALE_MAX_SIDE = 1280;
export const DET_MULTISCALE_MIN_PANEL_SIDE = 1000;
export const DET_STRIDES = [8, 16, 32];
export const DET_PAD_RGB = [114, 114, 114];
export const DET_CONF_TH = 0.20;
export const DET_IOU_TH = 0.45;
export const DET_MAX_DETECTIONS = 12;
export const TWO_LINE_ASPECT_FALLBACK = 0.38;
export const KEYPOINT_EXPAND_FACTOR = 1.07;

export const ONE_LINE_SIZE = [320, 64];
export const TWO_LINE_WARP_SIZE = [240, 120];
export const TWO_LINE_TOP_Y = [0.0, 0.46];
export const TWO_LINE_BOTTOM_Y = [0.42, 1.0];

export const REC_WIDTH = 320;
export const REC_HEIGHT = 64;
export const CTC_BLANK_INDEX = 0;

export const PLATE_CHARSET = [
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  '가', '나', '다', '라', '마', '거', '너', '더', '러', '머',
  '버', '서', '어', '저', '고', '노', '도', '로', '모', '보',
  '소', '오', '조', '구', '누', '두', '루', '무', '부', '수',
  '우', '주', '아', '바', '사', '자', '배', '하', '허', '호',
  '국', '합', '육', '해', '공', '임', '울', '산', '대', '인',
  '천', '광', '전', '세', '종', '경', '기', '강', '원', '충',
  '북', '남', '제',
];

const KOREAN_REGIONS = '서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주';
const KOREAN_USAGE = '가나다라마거너더러머버서어저고노도로모보소오조구누두루무부수우주아바사자배하허호국합육해공임';
export const KOREAN_PLATE_REGEX = new RegExp(
  `^(?:${KOREAN_REGIONS})?\\d{2,3}[${KOREAN_USAGE}]\\d{4}$`,
);

const DET_INPUT_NAME = 'images';
const DET_OUTPUT_NAME = 'detections';
const REC_INPUT_NAME = 'input';
const REC_OUTPUT_NAME = 'logits';
const REC_CLASSES = PLATE_CHARSET.length + 1;

function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const z = Math.exp(value);
  return z / (1 + z);
}

function iou(a, b) {
  const interW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const interH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (interW <= 0 || interH <= 0) return 0;
  const inter = interW * interH;
  const union = (a.right - a.left) * (a.bottom - a.top) + (b.right - b.left) * (b.bottom - b.top) - inter;
  return union > 0 ? inter / union : 0;
}

function nmsDetections(detections, iouTh = DET_IOU_TH, maxDetections = DET_MAX_DETECTIONS) {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const candidate of sorted) {
    if (kept.some(existing => iou(candidate, existing) > iouTh)) continue;
    kept.push(candidate);
    if (kept.length >= maxDetections) break;
  }
  return kept;
}

function subRgba(src, srcW, srcH, x, y, w, h) {
  const left = clamp(Math.round(x), 0, srcW - 1);
  const top = clamp(Math.round(y), 0, srcH - 1);
  const right = clamp(Math.round(x + w), left + 1, srcW);
  const bottom = clamp(Math.round(y + h), top + 1, srcH);
  const width = right - left;
  const height = bottom - top;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((top + row) * srcW + left) * 4;
    out.set(src.subarray(from, from + width * 4), row * width * 4);
  }
  return { rgba: out, width, height, x: left, y: top };
}

export function resizeRgbaBilinear(src, srcW, srcH, dstW, dstH) {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  for (let y = 0; y < dstH; y++) {
    const sy = clamp((y + 0.5) * srcH / dstH - 0.5, 0, maxY);
    const y0 = Math.floor(sy);
    const y1 = Math.min(maxY, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < dstW; x++) {
      const sx = clamp((x + 0.5) * srcW / dstW - 0.5, 0, maxX);
      const x0 = Math.floor(sx);
      const x1 = Math.min(maxX, x0 + 1);
      const fx = sx - x0;
      const p00 = (y0 * srcW + x0) * 4;
      const p10 = (y0 * srcW + x1) * 4;
      const p01 = (y1 * srcW + x0) * 4;
      const p11 = (y1 * srcW + x1) * 4;
      const at = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        out[at + c] = Math.round(
          (src[p00 + c] * (1 - fx) + src[p10 + c] * fx) * (1 - fy)
          + (src[p01 + c] * (1 - fx) + src[p11 + c] * fx) * fy,
        );
      }
    }
  }
  return out;
}

export function detectCollagePanels(rgba, width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];
  const ar = height / Math.max(1, width);
  if (ar >= 1.02) {
    let bestK = 1;
    let bestErr = 99.0;
    for (const k of [2, 3, 4]) {
      const par = (height / k) / width;
      if (0.42 <= par && par <= 0.85) {
        const err = Math.abs(par - 0.5625);
        if (err < bestErr) {
          bestErr = err;
          bestK = k;
        }
      }
    }
    if (bestK > 1) {
      const singlePanel = [{ x: 0, y: 0, width, height }];
      if (!rgba || rgba.length < width * height * 4) return singlePanel;
      const smallW = 320;
      const panelSmallH = 90;
      const smallH = bestK * panelSmallH;
      const small = resizeRgbaBilinear(rgba, width, height, smallW, smallH);
      const rowDiff = y => {
        let sum = 0;
        for (let x = 0; x < smallW; x++) {
          const cur = (y * smallW + x) * 4;
          const prev = ((y - 1) * smallW + x) * 4;
          for (let c = 0; c < 3; c++) sum += Math.abs(small[cur + c] - small[prev + c]);
        }
        return sum / (smallW * 3);
      };
      const rowHorizDiff = y => {
        let sum = 0;
        for (let x = 1; x < smallW; x++) {
          const cur = (y * smallW + x) * 4;
          const prev = (y * smallW + x - 1) * 4;
          for (let c = 0; c < 3; c++) sum += Math.abs(small[cur + c] - small[prev + c]);
        }
        return sum / ((smallW - 1) * 3);
      };
      let allSeamsPass = true;
      for (let i = 1; i < bestK; i++) {
        const seamY = i * panelSmallH;
        let hBgSum = 0;
        for (let y = seamY - 15; y <= seamY - 6; y++) hBgSum += rowDiff(y);
        for (let y = seamY + 6; y <= seamY + 15; y++) hBgSum += rowDiff(y);
        const hBg = hBgSum / 20;
        const threshold = Math.max(18.0, hBg * 2.2);
        const hSeam = rowDiff(seamY);
        const hasDirectEdge = hSeam > threshold;
        const hasDividerBand = rowHorizDiff(seamY - 1) < 3.0
          && rowHorizDiff(seamY) < 3.0
          && Math.max(rowDiff(seamY - 1), rowDiff(seamY - 2), rowDiff(seamY - 3)) > threshold
          && Math.max(rowDiff(seamY + 1), rowDiff(seamY + 2), rowDiff(seamY + 3)) > threshold;
        if (!hasDirectEdge && !hasDividerBand) {
          allSeamsPass = false;
          break;
        }
      }
      if (!allSeamsPass) return singlePanel;
      const step = height / bestK;
      const panels = [];
      for (let i = 0; i < bestK; i++) {
        const y0 = Math.round(i * step);
        const y1 = Math.round((i + 1) * step);
        panels.push({ x: 0, y: y0, width, height: Math.max(1, y1 - y0) });
      }
      return panels;
    }
  }
  if (width >= 1200 && height >= 700 && 0.45 <= ar && ar <= 0.90
    && rgba && rgba.length >= width * height * 4) {
    const small = resizeRgbaBilinear(rgba, width, height, 320, 180);
    const midY = 90;
    const midX = 160;
    let hSeamSum = 0;
    for (let x = 0; x < 320; x++) {
      const cur = (midY * 320 + x) * 4;
      const prev = ((midY - 1) * 320 + x) * 4;
      for (let c = 0; c < 3; c++) hSeamSum += Math.abs(small[cur + c] - small[prev + c]);
    }
    const hSeam = hSeamSum / (320 * 3);
    let hBgSum = 0;
    for (let y = midY - 15; y <= midY - 6; y++) {
      for (let x = 0; x < 320; x++) {
        const cur = (y * 320 + x) * 4;
        const prev = ((y - 1) * 320 + x) * 4;
        for (let c = 0; c < 3; c++) hBgSum += Math.abs(small[cur + c] - small[prev + c]);
      }
    }
    const hBg = hBgSum / (10 * 320 * 3);
    let vSeamSum = 0;
    for (let y = 0; y < 180; y++) {
      const cur = (y * 320 + midX) * 4;
      const prev = (y * 320 + midX - 1) * 4;
      for (let c = 0; c < 3; c++) vSeamSum += Math.abs(small[cur + c] - small[prev + c]);
    }
    const vSeam = vSeamSum / (180 * 3);
    let vBgSum = 0;
    for (let y = 0; y < 180; y++) {
      for (let x = midX - 15; x <= midX - 6; x++) {
        const cur = (y * 320 + x) * 4;
        const prev = (y * 320 + x - 1) * 4;
        for (let c = 0; c < 3; c++) vBgSum += Math.abs(small[cur + c] - small[prev + c]);
      }
    }
    const vBg = vBgSum / (180 * 10 * 3);
    if (hSeam > Math.max(18.0, hBg * 2.2) && vSeam > Math.max(18.0, vBg * 2.2)) {
      const mx = Math.floor(width / 2);
      const my = Math.floor(height / 2);
      return [
        { x: 0, y: 0, width: mx, height: my },
        { x: mx, y: 0, width: width - mx, height: my },
        { x: 0, y: my, width: mx, height: height - my },
        { x: mx, y: my, width: width - mx, height: height - my },
      ];
    }
  }
  return [{ x: 0, y: 0, width, height }];
}

export function buildDynamicDetInputFromRgba(rgba, width, height, maxSide = DET_INPUT_SIZE, options = {}) {
  const scale = Math.min(maxSide / Math.max(1, width), maxSide / Math.max(1, height), 1.0);
  const rw = Math.max(1, Math.round(width * scale));
  const rh = Math.max(1, Math.round(height * scale));
  const pw = Math.ceil(rw / 32) * 32;
  const ph = Math.ceil(rh / 32) * 32;
  const padRGB = options.padRgb ?? DET_PAD_RGB;
  const pixels = rw === width && rh === height
    ? rgba
    : resizeRgbaBilinear(rgba, width, height, rw, rh);
  const plane = pw * ph;
  const tensor = new Float32Array(3 * plane);
  tensor.fill(padRGB[0] / 255.0, 0, plane);
  tensor.fill(padRGB[1] / 255.0, plane, 2 * plane);
  tensor.fill(padRGB[2] / 255.0, 2 * plane, 3 * plane);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const p = (y * rw + x) * 4;
      const index = y * pw + x;
      tensor[index] = pixels[p] / 255.0;
      tensor[plane + index] = pixels[p + 1] / 255.0;
      tensor[2 * plane + index] = pixels[p + 2] / 255.0;
    }
  }
  return {
    tensor,
    dims: [1, 3, ph, pw],
    scale,
    padX: 0,
    padY: 0,
    inputWidth: pw,
    inputHeight: ph,
    sourceWidth: width,
    sourceHeight: height,
  };
}

export function buildLetterboxFromRgba(rgba, srcW, srcH, options = {}) {
  const size = options.inputSize ?? DET_INPUT_SIZE;
  const padRGB = options.padRgb ?? DET_PAD_RGB;
  const scale = Math.min(size / srcW, size / srcH);
  const resizedW = Math.max(1, Math.round(srcW * scale));
  const resizedH = Math.max(1, Math.round(srcH * scale));
  const padX = Math.floor((size - resizedW) / 2);
  const padY = Math.floor((size - resizedH) / 2);
  const resized = resizeRgbaBilinear(rgba, srcW, srcH, resizedW, resizedH);
  const area = size * size;
  const tensor = new Float32Array(3 * area);
  for (let y = 0; y < size; y++) {
    const ry = y - padY;
    const insideY = ry >= 0 && ry < resizedH;
    for (let x = 0; x < size; x++) {
      const rx = x - padX;
      const index = y * size + x;
      if (insideY && rx >= 0 && rx < resizedW) {
        const p = (ry * resizedW + rx) * 4;
        tensor[index] = resized[p] / 255.0;
        tensor[area + index] = resized[p + 1] / 255.0;
        tensor[2 * area + index] = resized[p + 2] / 255.0;
      } else {
        tensor[index] = padRGB[0] / 255.0;
        tensor[area + index] = padRGB[1] / 255.0;
        tensor[2 * area + index] = padRGB[2] / 255.0;
      }
    }
  }
  return {
    tensor,
    dims: [1, 3, size, size],
    scale,
    padX,
    padY,
    sourceWidth: srcW,
    sourceHeight: srcH,
  };
}

function defaultExtractBitmapRegionRgba(bitmap, sx, sy, sw, sh) {
  const width = Math.max(1, Math.round(sw));
  const height = Math.max(1, Math.round(sh));
  let canvas;
  if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(width, height);
  } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
  } else {
    throw new Error('IMAGE_CANVAS_UNAVAILABLE');
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, sx, sy, width, height, 0, 0, width, height);
  return new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data);
}

export function buildLetterboxFromBitmap(bitmap, options = {}) {
  const readRgba = options.readBitmapRgba ?? defaultExtractBitmapRegionRgba;
  const rgba = readRgba(bitmap, 0, 0, bitmap.width, bitmap.height);
  return buildLetterboxFromRgba(rgba, bitmap.width, bitmap.height, options);
}

export function decodePlateDetections(detections, inputMeta, options = {}) {
  const strides = options.strides ?? DET_STRIDES;
  const inputWidth = options.inputWidth ?? inputMeta?.inputWidth ?? inputMeta?.size ?? options.inputSize ?? DET_INPUT_SIZE;
  const inputHeight = options.inputHeight ?? inputMeta?.inputHeight ?? inputMeta?.size ?? options.inputSize ?? DET_INPUT_SIZE;
  const confTh = options.confTh ?? DET_CONF_TH;
  const iouTh = options.iouTh ?? DET_IOU_TH;
  const maxDetections = options.maxDetections ?? DET_MAX_DETECTIONS;
  const aspectFallback = options.twoLineAspectFallback ?? TWO_LINE_ASPECT_FALLBACK;
  const imageWidth = options.imageWidth ?? inputMeta?.sourceWidth ?? inputWidth;
  const imageHeight = options.imageHeight ?? inputMeta?.sourceHeight ?? inputHeight;
  const scale = inputMeta?.scale ?? 1;
  const padX = inputMeta?.padX ?? 0;
  const padY = inputMeta?.padY ?? 0;
  const toSourceX = x => clamp((x - padX) / scale, 0, imageWidth);
  const toSourceY = y => clamp((y - padY) / scale, 0, imageHeight);
  if (!detections || detections.length < 15) return [];

  const valuesPerAnchor = 15;
  const decoded = [];
  let anchorIndex = 0;
  for (const stride of strides) {
    const gridW = Math.floor(inputWidth / stride);
    const gridH = Math.floor(inputHeight / stride);
    for (let gy = 0; gy < gridH; gy++) {
      for (let gx = 0; gx < gridW; gx++) {
        const base = anchorIndex * valuesPerAnchor;
        if (base + valuesPerAnchor > detections.length) return nmsDetections(decoded, iouTh, maxDetections);
        anchorIndex++;
        const cls0 = sigmoid(detections[base + 5]);
        const cls1 = sigmoid(detections[base + 6]);
        const obj = sigmoid(detections[base + 4]);
        const classId = cls1 > cls0 ? 1 : 0;
        const score = obj * (classId === 1 ? cls1 : cls0);
        if (!Number.isFinite(score) || score < confTh) continue;

        // 플레이트 탐지 모델의 detections 출력은 이미 그리드·stride 복원과 exp를 끝낸
        // 입력(letterbox) 픽셀 좌표 [cx, cy, w, h, ...4 keypoints]를 담는다.
        const cx = detections[base];
        const cy = detections[base + 1];
        const w = detections[base + 2];
        const h = detections[base + 3];
        if (!Number.isFinite(cx) || !Number.isFinite(cy)
          || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue;

        const leftInput = cx - w / 2;
        const topInput = cy - h / 2;
        const keypoints = [];
        for (let k = 0; k < 4; k++) {
          const kx = detections[base + 7 + k * 2];
          const ky = detections[base + 8 + k * 2];
          keypoints.push({ x: toSourceX(kx), y: toSourceY(ky) });
        }
        const left = toSourceX(leftInput);
        const top = toSourceY(topInput);
        const right = toSourceX(leftInput + w);
        const bottom = toSourceY(topInput + h);
        if (right <= left || bottom <= top) continue;
        const boxW = right - left;
        const boxH = bottom - top;
        const is2Line = classId === 1 || (aspectFallback > 0 && boxH / boxW >= aspectFallback);
        decoded.push({ left, top, right, bottom, score, classId, keypoints, is2Line });
      }
    }
  }
  return nmsDetections(decoded, iouTh, maxDetections);
}

function firstTensor(feeds, expectedName) {
  if (feeds && expectedName in feeds) return feeds[expectedName];
  if (Array.isArray(feeds)) return feeds[0];
  if (feeds && typeof feeds === 'object') return Object.values(feeds)[0];
  return feeds;
}

function firstOutput(outputs, expectedName) {
  if (outputs && expectedName in outputs) return outputs[expectedName];
  if (Array.isArray(outputs)) return outputs[0];
  if (outputs && typeof outputs === 'object') return Object.values(outputs)[0];
  return outputs;
}

function outputData(value) {
  if (value && typeof value === 'object' && 'data' in value) return value.data;
  return value;
}

function shiftDetection(detection, dx, dy) {
  return {
    ...detection,
    left: detection.left + dx,
    top: detection.top + dy,
    right: detection.right + dx,
    bottom: detection.bottom + dy,
    keypoints: detection.keypoints.map(point => ({ x: point.x + dx, y: point.y + dy })),
  };
}

export async function detectPlatesInBitmap(bitmap, options = {}) {
  const runtime = options.ortRuntime ?? ortRuntime;
  const readRgba = options.readBitmapRgba ?? defaultExtractBitmapRegionRgba;
  const shouldAbort = options.shouldAbort ?? (() => false);
  if (shouldAbort()) return { detections: [], usedSecondPass: false, roi: null, panelCount: 0 };

  const session = await runtime.getOrCreateSession(PLATE_DET_MODEL_PATH);
  if (shouldAbort()) return { detections: [], usedSecondPass: false, roi: null, panelCount: 0 };

  const fullRgba = readRgba(bitmap, 0, 0, bitmap.width, bitmap.height);
  const panels = detectCollagePanels(fullRgba, bitmap.width, bitmap.height);
  const allDetections = [];
  let usedSecondPass = false;

  const runPass = async (panelRgba, panel, maxSide) => {
    const inputMeta = buildDynamicDetInputFromRgba(panelRgba, panel.width, panel.height, maxSide);
    const inputTensor = runtime.createTensor('float32', inputMeta.tensor, inputMeta.dims);
    const out = await session.run({ [DET_INPUT_NAME]: inputTensor });
    if (shouldAbort()) return null;
    const data = outputData(firstOutput(out, DET_OUTPUT_NAME));
    return decodePlateDetections(data, inputMeta, {
      imageWidth: panel.width,
      imageHeight: panel.height,
    }).map(detection => shiftDetection(detection, panel.x, panel.y));
  };

  for (const panel of panels) {
    if (shouldAbort()) return { detections: [], usedSecondPass, roi: null, panelCount: panels.length };
    const isFullPanel = panels.length === 1
      && panel.x === 0 && panel.y === 0
      && panel.width === bitmap.width && panel.height === bitmap.height;
    const panelRgba = isFullPanel
      ? fullRgba
      : subRgba(fullRgba, bitmap.width, bitmap.height, panel.x, panel.y, panel.width, panel.height).rgba;
    const firstPass = await runPass(panelRgba, panel, DET_INPUT_SIZE);
    if (firstPass === null) return { detections: [], usedSecondPass, roi: null, panelCount: panels.length };
    allDetections.push(...firstPass);
    if (Math.max(panel.width, panel.height) >= DET_MULTISCALE_MIN_PANEL_SIDE) {
      if (shouldAbort()) return { detections: [], usedSecondPass, roi: null, panelCount: panels.length };
      usedSecondPass = true;
      const secondPass = await runPass(panelRgba, panel, DET_MULTISCALE_MAX_SIDE);
      if (secondPass === null) return { detections: [], usedSecondPass, roi: null, panelCount: panels.length };
      allDetections.push(...secondPass);
    }
  }
  if (panels.length > 1) {
    if (shouldAbort()) return { detections: [], usedSecondPass, roi: null, panelCount: panels.length };
    const fullPanel = { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
    const fullPass = await runPass(fullRgba, fullPanel, DET_INPUT_SIZE);
    if (fullPass === null) return { detections: [], usedSecondPass, roi: null, panelCount: panels.length };
    allDetections.push(...fullPass);
  }
  return {
    detections: nmsDetections(allDetections, DET_IOU_TH, DET_MAX_DETECTIONS),
    usedSecondPass,
    roi: null,
    panelCount: panels.length,
  };
}

function expandQuad(keypoints, factor = KEYPOINT_EXPAND_FACTOR) {
  if (!Array.isArray(keypoints) || keypoints.length !== 4) return null;
  const cx = keypoints.reduce((sum, p) => sum + p.x, 0) / 4;
  const cy = keypoints.reduce((sum, p) => sum + p.y, 0) / 4;
  const expand = factor > 0 && Number.isFinite(factor) ? factor : 1.0;
  return keypoints.map(p => ({
    x: cx + (p.x - cx) * expand,
    y: cy + (p.y - cy) * expand,
  }));
}

function isUsableQuad(quad, srcW, srcH) {
  const epsilon = 1e-6;
  for (const point of quad) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    if (point.x < -1 || point.y < -1 || point.x > srcW + 1 || point.y > srcH + 1) return false;
  }
  let positive = 0;
  let negative = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross > epsilon) positive++;
    if (cross < -epsilon) negative++;
  }
  if (positive !== 4 && negative !== 4) return false;
  let area2 = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    area2 += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area2) / 2 >= 4.0;
}

function polygonOrientation(quad) {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum;
}

function solveHomography(dst, src) {
  const matrix = Array.from({ length: 8 }, () => new Float64Array(9));
  for (let i = 0; i < 4; i++) {
    const { x, y } = dst[i];
    const { x: u, y: v } = src[i];
    const rowX = i * 2;
    const rowY = i * 2 + 1;
    matrix[rowX][0] = x; matrix[rowX][1] = y; matrix[rowX][2] = 1;
    matrix[rowX][6] = -x * u; matrix[rowX][7] = -y * u; matrix[rowX][8] = u;
    matrix[rowY][3] = x; matrix[rowY][4] = y; matrix[rowY][5] = 1;
    matrix[rowY][6] = -x * v; matrix[rowY][7] = -y * v; matrix[rowY][8] = v;
  }
  for (let col = 0; col < 8; col++) {
    let pivotRow = col;
    let pivotValue = Math.abs(matrix[col][col]);
    for (let row = col + 1; row < 8; row++) {
      const value = Math.abs(matrix[row][col]);
      if (value > pivotValue) { pivotValue = value; pivotRow = row; }
    }
    if (pivotValue < 1e-12) return null;
    if (pivotRow !== col) {
      const temp = matrix[col];
      matrix[col] = matrix[pivotRow];
      matrix[pivotRow] = temp;
    }
    const pivot = matrix[col][col];
    for (let j = col; j <= 8; j++) matrix[col][j] /= pivot;
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const factor = matrix[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= 8; j++) matrix[row][j] -= factor * matrix[col][j];
    }
  }
  return [matrix[0][8], matrix[1][8], matrix[2][8], matrix[3][8],
    matrix[4][8], matrix[5][8], matrix[6][8], matrix[7][8], 1.0];
}

function sampleBilinearRgba(src, srcW, srcH, srcX, srcY, out, at) {
  const sx = clamp(srcX, 0, srcW - 1);
  const sy = clamp(srcY, 0, srcH - 1);
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(srcW - 1, x0 + 1);
  const y1 = Math.min(srcH - 1, y0 + 1);
  const fx = sx - x0;
  const fy = sy - y0;
  const p00 = (y0 * srcW + x0) * 4;
  const p10 = (y0 * srcW + x1) * 4;
  const p01 = (y1 * srcW + x0) * 4;
  const p11 = (y1 * srcW + x1) * 4;
  const blend = (a, b, c, d) =>
    (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  for (let channel = 0; channel < 4; channel++) {
    out[at + channel] = Math.round(clamp(blend(
      src[p00 + channel], src[p10 + channel], src[p01 + channel], src[p11 + channel],
    ), 0, 255));
  }
}

function clampedDetectionRect(srcW, srcH, detection) {
  const left = clamp(Math.round(detection.left), 0, srcW - 1);
  const top = clamp(Math.round(detection.top), 0, srcH - 1);
  const right = clamp(Math.ceil(detection.right), left + 1, srcW);
  const bottom = clamp(Math.ceil(detection.bottom), top + 1, srcH);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function cropRectAndResize(src, srcW, srcH, rect, dstW, dstH) {
  const cropped = subRgba(src, srcW, srcH, rect.x, rect.y, rect.width, rect.height);
  return resizeRgbaBilinear(cropped.rgba, cropped.width, cropped.height, dstW, dstH);
}

export function warpPlateCropRgba(sourceRgba, srcW, srcH, detection, options = {}) {
  const is2Line = Boolean(options.is2Line ?? detection.is2Line);
  const outW = options.outWidth ?? (is2Line ? TWO_LINE_WARP_SIZE[0] : ONE_LINE_SIZE[0]);
  const outH = options.outHeight ?? (is2Line ? TWO_LINE_WARP_SIZE[1] : ONE_LINE_SIZE[1]);
  const quad = expandQuad(detection.keypoints, options.expandFactor ?? KEYPOINT_EXPAND_FACTOR);
  const usable = quad && isUsableQuad(quad, srcW, srcH);

  if (usable) {
    const ordered = polygonOrientation(quad) < 0
      ? [quad[0], quad[3], quad[2], quad[1]]
      : quad;
    const dst = [
      { x: 0, y: 0 },
      { x: outW - 1, y: 0 },
      { x: outW - 1, y: outH - 1 },
      { x: 0, y: outH - 1 },
    ];
    const homography = solveHomography(dst, ordered);
    if (homography) {
      const out = new Uint8ClampedArray(outW * outH * 4);
      for (let y = 0; y < outH; y++) {
        for (let x = 0; x < outW; x++) {
          const denominator = homography[6] * x + homography[7] * y + homography[8];
          const at = (y * outW + x) * 4;
          if (Math.abs(denominator) < 1e-12) continue;
          const srcX = (homography[0] * x + homography[1] * y + homography[2]) / denominator;
          const srcY = (homography[3] * x + homography[4] * y + homography[5]) / denominator;
          sampleBilinearRgba(sourceRgba, srcW, srcH, srcX, srcY, out, at);
        }
      }
      return { rgba: out, width: outW, height: outH, usedKeypoints: true };
    }
  }
  const rect = clampedDetectionRect(srcW, srcH, detection);
  return {
    rgba: cropRectAndResize(sourceRgba, srcW, srcH, rect, outW, outH),
    width: outW,
    height: outH,
    usedKeypoints: false,
  };
}

export function stitchTwoLineRgba(rgba, width, height, options = {}) {
  const outW = options.outWidth ?? REC_WIDTH;
  const outH = options.outHeight ?? REC_HEIGHT;
  const topY = options.topY ?? TWO_LINE_TOP_Y;
  const bottomY = options.bottomY ?? TWO_LINE_BOTTOM_Y;
  const halfW = Math.floor(outW / 2);
  const topEnd = Math.max(1, Math.floor(height * topY[1]));
  const bottomStart = Math.min(Math.max(0, height - 1), Math.floor(height * bottomY[0]));
  const bottomEnd = Math.floor(height * bottomY[1]);
  const topSrc = subRgba(rgba, width, height, 0, Math.floor(height * topY[0]), width, topEnd);
  const bottomSrc = subRgba(rgba, width, height, 0, bottomStart, width, bottomEnd - bottomStart);
  const top = resizeRgbaBilinear(topSrc.rgba, topSrc.width, topSrc.height, halfW, outH);
  const bottom = resizeRgbaBilinear(bottomSrc.rgba, bottomSrc.width, bottomSrc.height, outW - halfW, outH);
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    out.set(top.subarray(y * halfW * 4, (y + 1) * halfW * 4), y * outW * 4);
    out.set(
      bottom.subarray(y * (outW - halfW) * 4, (y + 1) * (outW - halfW) * 4),
      y * outW * 4 + halfW * 4,
    );
  }
  return { rgba: out, width: outW, height: outH };
}

export function rgbaToRecTensor(rgba, width = REC_WIDTH, height = REC_HEIGHT) {
  const plane = width * height;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const at = i * 4;
    tensor[i] = (rgba[at] / 127.5) - 1.0;
    tensor[plane + i] = (rgba[at + 1] / 127.5) - 1.0;
    tensor[2 * plane + i] = (rgba[at + 2] / 127.5) - 1.0;
  }
  return tensor;
}

export function ctcGreedyDecode(logits, charset = PLATE_CHARSET, blankIndex = CTC_BLANK_INDEX) {
  const values = logits && typeof logits === 'object' && 'data' in logits ? logits.data : logits;
  if (!values || values.length === 0) return { text: '', meanConf: 0, minConf: 0 };
  const classes = charset.length + 1;
  const totalSteps = Math.floor(values.length / classes);
  if (totalSteps <= 0) return { text: '', meanConf: 0, minConf: 0 };
  const predIds = new Int32Array(totalSteps);
  const predProbs = new Float64Array(totalSteps);
  for (let t = 0; t < totalSteps; t++) {
    const base = t * classes;
    let maxLogit = -Infinity;
    for (let c = 0; c < classes; c++) {
      if (values[base + c] > maxLogit) maxLogit = values[base + c];
    }
    let sumExp = 0;
    let predId = 0;
    let maxExp = -Infinity;
    for (let c = 0; c < classes; c++) {
      const e = Math.exp(values[base + c] - maxLogit);
      sumExp += e;
      if (e > maxExp) { maxExp = e; predId = c; }
    }
    predIds[t] = predId;
    predProbs[t] = sumExp > 0 ? maxExp / sumExp : 0;
  }
  const chars = [];
  const probs = [];
  let prev = blankIndex;
  for (let t = 0; t < totalSteps; t++) {
    const idx = predIds[t];
    if (idx !== blankIndex && idx !== prev && idx >= 1 && idx <= charset.length) {
      chars.push(charset[idx - 1]);
      probs.push(predProbs[t]);
      prev = idx;
    } else {
      prev = idx;
    }
  }
  if (probs.length === 0) return { text: '', meanConf: 0, minConf: 0 };
  const meanConf = probs.reduce((s, p) => s + p, 0) / probs.length;
  return { text: chars.join(''), meanConf, minConf: Math.min(...probs) };
}

export function normalizeKoreanPlate(text) {
  if (typeof text !== 'string') return null;
  const normalized = text.trim();
  return KOREAN_PLATE_REGEX.test(normalized) ? normalized : null;
}

function computeCenterWeight(observation) {
  if (Number.isFinite(observation.centerWeight)) return clamp(observation.centerWeight, 0.25, 1.0);
  const imageW = observation.imageWidth;
  const imageH = observation.imageHeight;
  const cx = observation.centerX
    ?? (Number.isFinite(observation.left) && Number.isFinite(observation.right) ? (observation.left + observation.right) / 2 : null);
  const cy = observation.centerY
    ?? (Number.isFinite(observation.top) && Number.isFinite(observation.bottom) ? (observation.top + observation.bottom) / 2 : null);
  if (!Number.isFinite(imageW) || !Number.isFinite(imageH) || imageW <= 0 || imageH <= 0
    || !Number.isFinite(cx) || !Number.isFinite(cy)) return 1.0;
  const normDist = Math.min(1.5, Math.hypot(
    (cx - imageW / 2) / (imageW / 2),
    (cy - imageH / 2) / (imageH / 2),
  ));
  return Math.max(0.25, 1.0 - 0.5 * normDist);
}

export function aggregatePlateCandidates(observations, options = {}) {
  const maxCandidates = options.maxCandidates ?? 4;
  const bestPerPhoto = new Map();
  for (const raw of Array.isArray(observations) ? observations : []) {
    const rawPlate = raw.plate ?? raw.text;
    const trimmed = typeof rawPlate === 'string' ? rawPlate.trim() : '';
    let plate = null;
    if (raw.plateType === 'moto') {
      plate = options.sigunguDict
        ? normalizeMotoPlate(rawPlate, options.sigunguDict)
        : (MOTO_NEW_PLATE_REGEX.test(trimmed) || MOTO_OLD_PLATE_REGEX.test(trimmed) ? trimmed : null);
    } else {
      plate = normalizeKoreanPlate(rawPlate);
      if (!plate && options.sigunguDict) plate = normalizeMotoPlate(rawPlate, options.sigunguDict);
      else if (!plate && MOTO_NEW_PLATE_REGEX.test(trimmed)) plate = trimmed;
    }
    if (!plate) continue;
    const detScore = Number.isFinite(raw.detScore) ? clamp(raw.detScore, 0, 1) : 0;
    const meanConf = Number.isFinite(raw.meanConf) ? clamp(raw.meanConf, 0, 1) : 0;
    const minConf = Number.isFinite(raw.minConf) ? clamp(raw.minConf, 0, 1) : meanConf;
    const centerWeight = computeCenterWeight(raw);
    const weight = detScore * centerWeight;
    const fileIndex = Number.isFinite(raw.fileIndex) ? raw.fileIndex : 0;
    const entry = {
      plate,
      meanConf,
      minConf,
      detScore,
      weight,
      is2Line: Boolean(raw.is2Line),
      fileIndex,
    };
    const key = `${fileIndex}\u0000${plate}`;
    const existing = bestPerPhoto.get(key);
    if (!existing || entry.weight > existing.weight
      || (entry.weight === existing.weight && entry.meanConf > existing.meanConf)) {
      bestPerPhoto.set(key, entry);
    }
  }

  const groups = new Map();
  for (const entry of bestPerPhoto.values()) {
    if (!groups.has(entry.plate)) groups.set(entry.plate, []);
    groups.get(entry.plate).push(entry);
  }

  const candidates = [];
  for (const [plate, members] of groups.entries()) {
    const totalWeight = members.reduce((sum, m) => sum + m.weight, 0);
    const confidence = totalWeight > 0
      ? members.reduce((sum, m) => sum + m.meanConf * m.weight, 0) / totalWeight
      : members.reduce((sum, m) => sum + m.meanConf, 0) / members.length;
    const roundedConfidence = Math.round(confidence * 10000) / 10000;
    const bestMember = members.reduce((best, m) => (m.weight > best.weight ? m : best), members[0]);
    candidates.push({
      plate,
      matchedPhotos: members.length,
      confidence: roundedConfidence,
      percent: Math.round(roundedConfidence * 100),
      minConfidence: Math.min(...members.map(m => m.minConf)),
      detScore: Math.max(...members.map(m => m.detScore)),
      is2Line: bestMember.is2Line,
      fileIndices: [...new Set(members.map(m => m.fileIndex))].sort((a, b) => a - b),
    });
  }
  candidates.sort((a, b) => b.matchedPhotos - a.matchedPhotos
    || b.confidence - a.confidence
    || b.detScore - a.detScore
    || (a.plate < b.plate ? -1 : a.plate > b.plate ? 1 : 0));
  return candidates.slice(0, maxCandidates);
}

async function runRecognition(session, runtime, recTensor, shouldAbort) {
  if (shouldAbort()) return null;
  const out = await session.run({ [REC_INPUT_NAME]: recTensor });
  if (shouldAbort()) return null;
  const logits = outputData(firstOutput(out, REC_OUTPUT_NAME));
  return ctcGreedyDecode(logits);
}

async function collectPlateObservationsFromBitmap(bitmap, options, state, fileIndex = 0) {
  const runtime = options.ortRuntime ?? ortRuntime;
  const readBitmapRgba = options.readBitmapRgba ?? defaultExtractBitmapRegionRgba;
  const shouldAbort = options.shouldAbort ?? (() => false);
  const observations = [];
  if (shouldAbort()) return observations;

  const detectionSet = await detectPlatesInBitmap(bitmap, {
    ...options,
    ortRuntime: runtime,
    readBitmapRgba,
  });
  for (const detection of detectionSet.detections) {
    if (shouldAbort()) return [];
    const runMoto = shouldRunMotoRecognition(detection);
    const carExpandFactor = options.expandFactor ?? KEYPOINT_EXPAND_FACTOR;
    const regionExpandFactor = runMoto
      ? Math.max(carExpandFactor, MOTO_KEYPOINT_EXPAND_FACTOR)
      : carExpandFactor;
    const expanded = expandQuad(detection.keypoints, regionExpandFactor);
    const bounds = expanded && isUsableQuad(expanded, bitmap.width, bitmap.height)
      ? expanded
      : [
        { x: detection.left, y: detection.top },
        { x: detection.right, y: detection.top },
        { x: detection.right, y: detection.bottom },
        { x: detection.left, y: detection.bottom },
      ];
    const minX = Math.min(...bounds.map(p => p.x));
    const minY = Math.min(...bounds.map(p => p.y));
    const maxX = Math.max(...bounds.map(p => p.x));
    const maxY = Math.max(...bounds.map(p => p.y));
    const subX = clamp(Math.floor(minX), 0, bitmap.width - 1);
    const subY = clamp(Math.floor(minY), 0, bitmap.height - 1);
    const subW = clamp(Math.ceil(maxX) - subX, 1, bitmap.width - subX);
    const subH = clamp(Math.ceil(maxY) - subY, 1, bitmap.height - subY);
    const regionRgba = readBitmapRgba(bitmap, subX, subY, subW, subH);
    const shiftedDetection = shiftDetection(detection, -subX, -subY);

    let carCandidate = null;
    let carRawText = null;
    let warped = warpPlateCropRgba(regionRgba, subW, subH, shiftedDetection, {
      is2Line: detection.is2Line,
      expandFactor: carExpandFactor,
    });
    if (detection.is2Line) warped = stitchTwoLineRgba(warped.rgba, warped.width, warped.height);
    const recTensorValue = rgbaToRecTensor(warped.rgba, warped.width, warped.height);
    const recTensor = runtime.createTensor('float32', recTensorValue, [1, 3, REC_HEIGHT, REC_WIDTH]);
    if (!state.recSession) state.recSession = await runtime.getOrCreateSession(PLATE_REC_MODEL_PATH);
    const decoded = await runRecognition(state.recSession, runtime, recTensor, shouldAbort);
    if (!decoded) return [];
    carRawText = decoded.text;
    const carPlate = normalizeKoreanPlate(decoded.text);
    if (carPlate) {
      carCandidate = {
        plate: carPlate,
        rawText: decoded.text,
        meanConf: decoded.meanConf,
        minConf: decoded.minConf,
        detScore: detection.score,
        is2Line: detection.is2Line,
        plateType: 'car',
      };
    }

    let motoCandidate = null;
    if (runMoto) {
      if (!state.motoConfig) state.motoConfig = await loadMotoConfig(runtime);
      if (!state.motoSession) state.motoSession = await runtime.getOrCreateSession(MOTO_REC_MODEL_PATH);
      motoCandidate = await recognizeMotoCrop(regionRgba, subW, subH, shiftedDetection, {
        warpPlateCropRgba,
        ctcGreedyDecode,
        runtime,
        motoSession: state.motoSession,
        config: state.motoConfig,
        shouldAbort,
      });
    }
    if (shouldAbort()) return [];
    const chosen = selectBestPlateCandidate(carCandidate, motoCandidate);
    if (!chosen) continue;
    const left = detection.left;
    const top = detection.top;
    const right = detection.right;
    const bottom = detection.bottom;
    observations.push({
      plate: chosen.plate,
      rawText: chosen.rawText ?? carRawText ?? chosen.plate,
      plateType: chosen.plateType,
      detScore: detection.score,
      meanConf: chosen.meanConf,
      minConf: chosen.minConf,
      is2Line: detection.is2Line,
      left,
      top,
      right,
      bottom,
      box: { x: left, y: top, width: right - left, height: bottom - top },
      keypoints: Array.isArray(detection.keypoints)
        ? detection.keypoints.map(point => ({ x: point.x, y: point.y }))
        : [],
      imageWidth: bitmap.width,
      imageHeight: bitmap.height,
      cropRect: { x: subX, y: subY, width: subW, height: subH },
      cropRgba: regionRgba,
      fileIndex,
      centerX: (left + right) / 2,
      centerY: (top + bottom) / 2,
    });
  }
  return observations;
}

export async function detectPlateObservationsInBitmap(bitmap, options = {}) {
  if (!bitmap || !Number.isFinite(bitmap.width) || !Number.isFinite(bitmap.height)
    || bitmap.width <= 0 || bitmap.height <= 0) return [];
  const state = { recSession: null, motoSession: null, motoConfig: null };
  const observations = await collectPlateObservationsFromBitmap(
    bitmap,
    options,
    state,
    Number.isFinite(options.fileIndex) ? options.fileIndex : 0,
  );
  const shouldAbort = options.shouldAbort ?? (() => false);
  if (shouldAbort()) return [];
  return observations;
}

export async function detectAndRecognizePlates(files, options = {}) {
  const runtime = options.ortRuntime ?? ortRuntime;
  const decodeImage = options.decodeImage
    ?? (typeof globalThis.createImageBitmap === 'function'
      ? file => globalThis.createImageBitmap(file)
      : null);
  const readBitmapRgba = options.readBitmapRgba ?? defaultExtractBitmapRegionRgba;
  const shouldAbort = options.shouldAbort ?? (() => false);
  if (shouldAbort() || !Array.isArray(files)) return [];

  const observations = [];
  const state = { recSession: null, motoSession: null, motoConfig: null };

  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    if (shouldAbort()) return [];
    const file = files[fileIndex];
    let bitmap = null;
    try {
      if (!decodeImage) continue;
      bitmap = await decodeImage(file);
      if (!bitmap || !Number.isFinite(bitmap.width) || !Number.isFinite(bitmap.height)
        || bitmap.width <= 0 || bitmap.height <= 0) continue;
    } catch {
      continue;
    }

    try {
      if (shouldAbort()) return [];
      const collected = await collectPlateObservationsFromBitmap(
        bitmap,
        { ...options, ortRuntime: runtime, readBitmapRgba },
        state,
        fileIndex,
      );
      if (shouldAbort()) return [];
      for (const observation of collected) {
        observations.push({
          plate: observation.plate,
          meanConf: observation.meanConf,
          minConf: observation.minConf,
          detScore: observation.detScore,
          is2Line: observation.is2Line,
          plateType: observation.plateType,
          fileIndex,
          imageWidth: observation.imageWidth,
          imageHeight: observation.imageHeight,
          centerX: observation.centerX,
          centerY: observation.centerY,
        });
      }
    } finally {
      try { bitmap.close?.(); } catch { /* 닫기 실패는 무시한다. */ }
    }
  }
  if (shouldAbort()) return [];
  return aggregatePlateCandidates(observations, { sigunguDict: state.motoConfig?.sigungu_dict });
}
