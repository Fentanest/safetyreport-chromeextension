// OSD(촬영 시각·위치 문자) 2단 탐지·인식 파이프라인입니다.
// Python 기준(extract_strips_for_231.py, finetune_osd_231.py, train_osd_rec_v3_231.py)의
// 전처리·모델 입출력·후처리 수학을 그대로 옮겼습니다. 브라우저 전역·네트워크·저장소를
// 직접 쓰지 않고 주입된 ORT 런타임과 디코더만 사용합니다.
import ortRuntime from './ortRuntime.js';
import {
  checkNegativeText,
  normTimeToDatetime,
  parseOsd,
} from './osdParser.js';

export const OSD_CONFIG_PATH = 'models/osd_config.json';
export const OSD_DET_MODEL_PATH = 'models/osd_det_v4_fp32.onnx';
export const OSD_REC_MODEL_PATH = 'models/osd_rec_v3_fp32.onnx';

export const OSD_DET_WIDTH = 1600;
export const OSD_DET_HEIGHT = 192;
export const OSD_REC_HEIGHT = 48;
export const OSD_REC_WIDTH = 960;

export const OSD_DET_IOU_TH = 0.45;
export const OSD_DET_MAX_BOXES = 20;
export const OSD_MERGED_MAX_BOXES = 8;

export const OSD_WIDE_PAD_LEFT = 3.0;
export const OSD_WIDE_PAD_RIGHT = 0.45;
export const OSD_WIDE_MIN_CONF = 0.55;

const OSD_CONFIG_CACHE = new WeakMap();
const DET_INPUT_NAME = 'images';
const DET_OUTPUT_NAME = 'detections';
const REC_INPUT_NAME = 'input';
const REC_OUTPUT_NAME = 'logits';
const NEG_SKIP_KEYWORDS = ['촬영일시', '저장일시', '최초', '양도'];
const MAX_STRIP_WIDTH = 2560;
const CUT_LOCATION_MIN_DIFF_METERS = 50;

function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

function round4(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10000) / 10000;
}

function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const z = Math.exp(value);
  return z / (1 + z);
}

function validateOsdConfig(config) {
  const invalid = () => {
    throw new Error('OSD_CONFIG_INVALID');
  };
  if (!config || typeof config !== 'object') invalid();
  if (config.schema_version !== 1) invalid();
  if (config.ctc_blank_index !== 0) invalid();
  if (!Array.isArray(config.chars) || config.chars.length !== 97
    || !config.chars.every(ch => typeof ch === 'string')) invalid();
  if (!Array.isArray(config.det_input_size)
    || config.det_input_size.length !== 2
    || config.det_input_size[0] !== OSD_DET_WIDTH
    || config.det_input_size[1] !== OSD_DET_HEIGHT) invalid();
  if (config.rec_input_height !== OSD_REC_HEIGHT) invalid();
  if (config.rec_input_width !== OSD_REC_WIDTH) invalid();
  for (const key of [
    'det_conf_threshold',
    'min_rec_conf',
    'min_char_conf',
    'crop_pad_left',
    'crop_pad_right',
  ]) {
    if (typeof config[key] !== 'number' || !Number.isFinite(config[key])) invalid();
  }
  return config;
}

export async function loadOsdConfig(runtime) {
  if (!runtime || typeof runtime.loadSameOriginBytes !== 'function') {
    throw new Error('OSD_RUNTIME_INVALID');
  }
  if (OSD_CONFIG_CACHE.has(runtime)) return OSD_CONFIG_CACHE.get(runtime);
  const pending = (async () => {
    const bytes = await runtime.loadSameOriginBytes(OSD_CONFIG_PATH);
    const config = JSON.parse(new TextDecoder().decode(bytes));
    return validateOsdConfig(config);
  })().catch(error => {
    OSD_CONFIG_CACHE.delete(runtime);
    throw error;
  });
  OSD_CONFIG_CACHE.set(runtime, pending);
  return pending;
}

function subRgba(src, srcW, srcH, x, y, w, h) {
  const left = clamp(Math.round(x), 0, Math.max(0, srcW - 1));
  const top = clamp(Math.round(y), 0, Math.max(0, srcH - 1));
  const right = clamp(Math.round(x + w), left + 1, srcW);
  const bottom = clamp(Math.round(y + h), top + 1, srcH);
  const width = right - left;
  const height = bottom - top;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((top + row) * srcW + left) * 4;
    out.set(src.subarray(from, from + width * 4), row * width * 4);
  }
  return out;
}

function resizeRgba(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return new Uint8ClampedArray(src);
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

function grayFromRgba(rgba, width, height) {
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const at = i * 4;
    gray[i] = Math.round(
      0.299 * rgba[at] + 0.587 * rgba[at + 1] + 0.114 * rgba[at + 2],
    );
  }
  return gray;
}

export function trimSolidLetterbox(rgba, width, height) {
  const original = { rgba, width, height, x: 0, y: 0 };
  if (!(width >= 64 && height >= 64)) return original;
  const sw = Math.min(240, width);
  const sh = Math.min(240, height);
  const small = resizeRgba(rgba, width, height, sw, sh);
  const gray = grayFromRgba(small, sw, sh);

  const rowIsSolid = y => {
    let mn = 255;
    let mx = 0;
    let sum = 0;
    let count = 0;
    for (let x = 0; x < sw; x += 2) {
      const v = gray[y * sw + x];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v;
      count++;
    }
    if (count === 0 || mx - mn > 14) return false;
    const mean = sum / count;
    return mean < 20 || mean > 240;
  };

  const colIsSolid = (x, y0s, y1s) => {
    let mn = 255;
    let mx = 0;
    let sum = 0;
    let count = 0;
    for (let y = y0s; y < y1s; y += 2) {
      const v = gray[y * sw + x];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v;
      count++;
    }
    if (count === 0 || mx - mn > 14) return false;
    const mean = sum / count;
    return mean < 20 || mean > 240;
  };

  let top = 0;
  const topLimit = Math.floor(sh * 0.40);
  while (top < topLimit && rowIsSolid(top)) top++;
  let bot = sh;
  const botLimit = Math.floor(sh * 0.60);
  while (bot > botLimit && rowIsSolid(bot - 1)) bot--;
  let left = 0;
  const leftLimit = Math.floor(sw * 0.30);
  while (left < leftLimit && colIsSolid(left, top, bot)) left++;
  let right = sw;
  const rightLimit = Math.floor(sw * 0.70);
  while (right > rightLimit && colIsSolid(right - 1, top, bot)) right--;

  const x0 = Math.max(0, Math.floor(left * width / sw) - 2);
  const y0 = Math.max(0, Math.floor(top * height / sh) - 2);
  const x1 = Math.min(width, Math.floor(right * width / sw) + 2);
  const y1 = Math.min(height, Math.floor(bot * height / sh) + 2);
  if ((x1 - x0) < Math.floor(width * 0.25)
    || (y1 - y0) < Math.floor(height * 0.20)) return original;
  if (x0 === 0 && y0 === 0 && x1 === width && y1 === height) return original;
  const out = subRgba(rgba, width, height, x0, y0, x1 - x0, y1 - y0);
  return { rgba: out, width: x1 - x0, height: y1 - y0, x: x0, y: y0 };
}

export function detectCollagePanels(rgba, width, height, exifSoftware = '') {
  const whole = [[0, height]];
  if (typeof exifSoftware === 'string' && exifSoftware.includes('SafetyReport_Android_')) {
    return whole;
  }
  if (!(width > 0) || !(height > 0)) return whole;
  if (width < 1800 || height / Math.max(1, width) < 0.85) return whole;
  const small = resizeRgba(rgba, width, height, 240, height);
  const gray = grayFromRgba(small, 240, height);
  const diffs = [];
  for (let y = 1; y < height; y++) {
    let s = 0;
    let jumpCols = 0;
    for (let x = 0; x < 240; x += 3) {
      const d = Math.abs(gray[y * 240 + x] - gray[(y - 1) * 240 + x]);
      s += d;
      if (d >= 18) jumpCols++;
    }
    if (jumpCols >= 48) diffs.push({ score: s / 80.0, y });
  }
  diffs.sort((a, b) => (b.score - a.score) || (b.y - a.y));
  const seams = [];
  const minGap = Math.floor(height * 0.12);
  for (const { score, y } of diffs) {
    if (score < 24) break;
    if (y < minGap || y > height - minGap) continue;
    if (seams.every(sy => Math.abs(y - sy) > minGap)) seams.push(y);
    if (seams.length >= 5) break;
  }
  if (seams.length === 0) return whole;
  const points = [0, ...seams, height].sort((a, b) => a - b);
  const panels = [];
  for (let i = 0; i < points.length - 1; i++) panels.push([points[i], points[i + 1]]);
  return panels;
}

function selectPanelIndices(panels) {
  const count = panels.length;
  if (count <= 4) return panels.map((_, index) => index);
  const indices = new Set([0, count - 1]);
  for (let step = 1; step <= 2; step++) {
    const index = Math.round(step * (count - 1) / 3);
    if (index > 0 && index < count - 1) indices.add(index);
  }
  return [...indices].sort((a, b) => a - b).slice(0, 4);
}

export function extractPanelStrips(trimmedRgba, tw, th, panels) {
  if (!Array.isArray(panels) || panels.length === 0) return [];
  const selected = selectPanelIndices(panels);
  const strips = [];
  for (const panelIndex of selected) {
    const panel = panels[panelIndex];
    if (!Array.isArray(panel) || panel.length < 2) continue;
    const py0 = Math.max(0, Math.min(th, panel[0]));
    const py1 = Math.max(0, Math.min(th, panel[1]));
    const panelH = py1 - py0;
    if (panelH <= 0) continue;
    const bandH = Math.min(panelH, clamp(Math.round(panelH * 0.22), 96, 480));
    const topY0 = py0;
    const topY1 = Math.min(py1, py0 + bandH);
    const bottomY0 = Math.max(py0, py1 - bandH);
    const bottomY1 = py1;
    const regions = [{ position: 'top', y0: topY0, y1: topY1 }];
    if (!(topY0 === bottomY0 && topY1 === bottomY1)) {
      regions.push({ position: 'bottom', y0: bottomY0, y1: bottomY1 });
    }
    for (const region of regions) {
      const regionH = region.y1 - region.y0;
      if (regionH <= 0) continue;
      let stripRgba = subRgba(trimmedRgba, tw, th, 0, region.y0, tw, regionH);
      let outW = tw;
      let outH = regionH;
      if (tw > MAX_STRIP_WIDTH) {
        outW = MAX_STRIP_WIDTH;
        outH = Math.max(32, Math.round(regionH * MAX_STRIP_WIDTH / tw));
        stripRgba = resizeRgba(stripRgba, tw, regionH, outW, outH);
      }
      strips.push({
        rgba: stripRgba,
        width: outW,
        height: outH,
        panelIndex,
        panelCount: panels.length,
        position: region.position,
        y0: region.y0,
        y1: region.y1,
      });
    }
  }
  return strips;
}

export function stripToDetTensor(
  rgba,
  width,
  height,
  detW = OSD_DET_WIDTH,
  detH = OSD_DET_HEIGHT,
) {
  const resized = resizeRgba(rgba, width, height, detW, detH);
  const plane = detW * detH;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const at = i * 4;
    tensor[i] = resized[at] / 255.0;
    tensor[plane + i] = resized[at + 1] / 255.0;
    tensor[2 * plane + i] = resized[at + 2] / 255.0;
  }
  return { tensor, dims: [1, 3, detH, detW] };
}

function bboxIou(a, b) {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const denom = areaA + areaB - inter + 1e-6;
  return denom > 0 ? inter / denom : 0;
}

export function decodeOsdDetections(detections, options = {}) {
  const values = detections && typeof detections === 'object' && 'data' in detections
    ? detections.data
    : detections;
  const confTh = options.confTh ?? 0.28;
  const iouTh = options.iouTh ?? OSD_DET_IOU_TH;
  const maxBoxes = options.maxBoxes ?? OSD_DET_MAX_BOXES;
  if (!values || typeof values.length !== 'number' || values.length < 7) return [];
  const anchors = Math.floor(values.length / 7);
  const candidates = [];
  for (let i = 0; i < anchors; i++) {
    const base = i * 7;
    const obj = sigmoid(clamp(values[base + 4], -20, 20));
    const cls0 = sigmoid(clamp(values[base + 5], -20, 20));
    const cls1 = sigmoid(clamp(values[base + 6], -20, 20));
    const classId = cls1 > cls0 ? 1 : 0;
    const clsP = cls1 > cls0 ? cls1 : cls0;
    const score = obj * clsP;
    if (!Number.isFinite(score) || score < confTh) continue;
    const cx = values[base];
    const cy = values[base + 1];
    const w = values[base + 2];
    const h = values[base + 3];
    if (!Number.isFinite(cx) || !Number.isFinite(cy)
      || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue;
    candidates.push({
      x1: cx - w / 2,
      y1: cy - h / 2,
      x2: cx + w / 2,
      y2: cy + h / 2,
      score,
      classId,
    });
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const candidate of candidates) {
    if (kept.length >= maxBoxes) break;
    if (kept.some(existing => bboxIou(candidate, existing) > iouTh)) continue;
    kept.push(candidate);
  }
  return kept;
}

export function mergeSameLineBoxes(boxes, maxBoxes = OSD_MERGED_MAX_BOXES) {
  if (!Array.isArray(boxes) || boxes.length === 0) return [];
  let work = boxes.map(box => ({ ...box }));
  let changed = true;
  while (changed) {
    changed = false;
    work.sort((a, b) => (a.y1 - b.y1) || (a.x1 - b.x1));
    const merged = [];
    const used = new Array(work.length).fill(false);
    for (let i = 0; i < work.length; i++) {
      if (used[i]) continue;
      let current = { ...work[i] };
      used[i] = true;
      for (let j = i + 1; j < work.length; j++) {
        if (used[j]) continue;
        const other = work[j];
        const currentH = current.y2 - current.y1;
        const otherH = other.y2 - other.y1;
        const oy = Math.max(0, Math.min(current.y2, other.y2) - Math.max(current.y1, other.y1));
        const minH = Math.max(1.0, Math.min(currentH, otherH));
        const maxH = Math.max(currentH, otherH);
        if (oy / minH < 0.42) continue;
        const gap = Math.max(other.x1 - current.x2, current.x1 - other.x2);
        if (gap <= maxH * 1.15) {
          current = {
            x1: Math.min(current.x1, other.x1),
            y1: Math.min(current.y1, other.y1),
            x2: Math.max(current.x2, other.x2),
            y2: Math.max(current.y2, other.y2),
            score: Math.max(current.score, other.score),
            classId: current.classId,
          };
          used[j] = true;
          changed = true;
        }
      }
      merged.push(current);
    }
    work = merged;
  }
  work.sort((a, b) => b.score - a.score);
  return work.slice(0, maxBoxes);
}

function boxCoordinates(box) {
  if (Array.isArray(box)) return [box[0], box[1], box[2], box[3]];
  return [box.x1, box.y1, box.x2, box.y2];
}

export function cropBoxNative(stripRgba, sw, sh, box, padL = 0.65, padR = 1.15) {
  const [bx1, by1, bx2, by2] = boxCoordinates(box);
  const sx = sw / OSD_DET_WIDTH;
  const sy = sh / OSD_DET_HEIGHT;
  const x1 = bx1 * sx;
  const y1 = by1 * sy;
  const x2 = bx2 * sx;
  const y2 = by2 * sy;
  const bh = Math.max(6.0, y2 - y1);
  const cx1 = Math.max(0, Math.round(x1 - Math.max(6.0, bh * padL)));
  const cy1 = Math.max(0, Math.round(y1 - Math.max(3.0, bh * 0.24)));
  const cx2 = Math.min(sw, Math.round(x2 + Math.max(6.0, bh * padR)));
  const cy2 = Math.min(sh, Math.round(y2 + Math.max(3.0, bh * 0.24)));
  if (cx2 - cx1 < 8 || cy2 - cy1 < 6) {
    const width = Math.max(1, Math.min(sw, 64));
    const height = Math.max(1, Math.min(sh, 32));
    const fallback = subRgba(stripRgba, sw, sh, 0, 0, width, height);
    return { rgba: fallback, width, height, x: 0, y: 0 };
  }
  const out = subRgba(stripRgba, sw, sh, cx1, cy1, cx2 - cx1, cy2 - cy1);
  return { rgba: out, width: cx2 - cx1, height: cy2 - cy1, x: cx1, y: cy1 };
}

export function cropToRecTensor(
  cropRgba,
  cropW,
  cropH,
  targetH = OSD_REC_HEIGHT,
  targetW = OSD_REC_WIDTH,
) {
  const nw = clamp(Math.round(cropW * targetH / Math.max(1, cropH)), 8, targetW);
  const resized = resizeRgba(cropRgba, cropW, cropH, nw, targetH);
  const plane = targetW * targetH;
  const tensor = new Float32Array(3 * plane);
  tensor.fill(-1.0);
  for (let y = 0; y < targetH; y++) {
    for (let x = 0; x < nw; x++) {
      const src = (y * nw + x) * 4;
      const dst = y * targetW + x;
      tensor[dst] = (resized[src] / 255.0 - 0.5) / 0.5;
      tensor[plane + dst] = (resized[src + 1] / 255.0 - 0.5) / 0.5;
      tensor[2 * plane + dst] = (resized[src + 2] / 255.0 - 0.5) / 0.5;
    }
  }
  return { tensor, dims: [1, 3, targetH, targetW], resizedWidth: nw };
}

export function ctcGreedyDecode(logits, charset = [], blankIndex = 0) {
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
      if (e > maxExp) {
        maxExp = e;
        predId = c;
      }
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
  const meanConf = probs.reduce((sum, p) => sum + p, 0) / probs.length;
  return { text: chars.join(''), meanConf, minConf: Math.min(...probs) };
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

async function defaultDecodeImage(file) {
  if (typeof globalThis.createImageBitmap !== 'function') return null;
  try {
    return await globalThis.createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return await globalThis.createImageBitmap(file);
  }
}

async function recognizeCrop(runtime, recSession, crop, config, shouldAbort) {
  if (shouldAbort()) return null;
  const prepared = cropToRecTensor(
    crop.rgba,
    crop.width,
    crop.height,
    OSD_REC_HEIGHT,
    OSD_REC_WIDTH,
  );
  const tensor = runtime.createTensor('float32', prepared.tensor, prepared.dims);
  const outputs = await recSession.run({ [REC_INPUT_NAME]: tensor });
  if (shouldAbort()) return null;
  const logits = outputData(firstOutput(outputs, REC_OUTPUT_NAME));
  return ctcGreedyDecode(logits, config.chars, config.ctc_blank_index ?? 0);
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const radius = 6371000.0;
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dp = (lat2 - lat1) * toRad;
  const dl = (lon2 - lon1) * toRad;
  const a = Math.sin(dp / 2) ** 2
    + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2.0 * radius * Math.asin(Math.sqrt(a));
}

function makeCutLabel({ multiFile, fileIndex, panelIndex, panelCount, datetime }) {
  const time = datetime ? `${datetime.hh}:${datetime.mm}` : null;
  if (!multiFile) {
    return time ? `${panelIndex + 1}컷 ${time}` : `${panelIndex + 1}컷`;
  }
  if (panelCount > 1) {
    return time
      ? `사진 ${fileIndex + 1}-${panelIndex + 1}컷 ${time}`
      : `사진 ${fileIndex + 1}-${panelIndex + 1}컷`;
  }
  return time ? `사진 ${fileIndex + 1} · ${time}` : `사진 ${fileIndex + 1}`;
}

function emptyOsdResult() {
  return { datetime: null, location: null, cutCandidates: [], rejectedReasons: [] };
}

function normalizeKoreanTimeText(raw) {
  if (typeof raw !== 'string') return raw;
  return raw
    .replace(/(\d{1,2})\s*시\s*(\d)(?!\d)\s*분/g, '$1시 0$2분')
    .replace(/(\d{1,2})\s*분\s*(\d)(?!\d)\s*초/g, '$1분 0$2초');
}

function emptyBitmapOsdResult() {
  return {
    normTime: null,
    datetime: null,
    lat: null,
    lon: null,
    confidence: 0,
    rejectedReason: null,
    rejectedReasons: [],
  };
}

export async function detectOsdInBitmap(bitmap, options = {}) {
  const runtime = options.ortRuntime ?? ortRuntime;
  const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : () => false;
  const readBitmapRgba = options.readBitmapRgba ?? defaultExtractBitmapRegionRgba;
  const result = emptyBitmapOsdResult();
  if (shouldAbort() || !bitmap || !Number.isFinite(bitmap.width) || !Number.isFinite(bitmap.height)
    || bitmap.width <= 0 || bitmap.height <= 0) return result;

  const width = Math.round(bitmap.width);
  const height = Math.round(bitmap.height);
  const rawRgba = readBitmapRgba(bitmap, 0, 0, width, height);
  if (!rawRgba || rawRgba.length < width * height * 4) return result;
  const fullRgba = rawRgba instanceof Uint8ClampedArray ? rawRgba : new Uint8ClampedArray(rawRgba);

  const config = await loadOsdConfig(runtime);
  if (shouldAbort()) return emptyBitmapOsdResult();

  const trimmed = trimSolidLetterbox(fullRgba, width, height);
  const panels = Array.isArray(options.panels) && options.panels.length > 0
    ? options.panels
    : [[0, trimmed.height]];
  const strips = extractPanelStrips(trimmed.rgba, trimmed.width, trimmed.height, panels);
  if (strips.length === 0) return result;

  let detSession = null;
  let recSession = null;
  let bestDatetime = null;
  let bestNormTime = null;
  let bestLocation = null;
  let bestLocationScore = -Infinity;
  let bestAcceptedScore = 0;
  const addRejected = reason => {
    if (typeof reason === 'string' && reason && !result.rejectedReasons.includes(reason)) {
      result.rejectedReasons.push(reason);
    }
  };

  for (const strip of strips) {
    if (shouldAbort()) return emptyBitmapOsdResult();
    if (!detSession) {
      detSession = await runtime.getOrCreateSession(OSD_DET_MODEL_PATH);
      if (shouldAbort()) return emptyBitmapOsdResult();
    }
    if (!recSession) {
      recSession = await runtime.getOrCreateSession(OSD_REC_MODEL_PATH);
      if (shouldAbort()) return emptyBitmapOsdResult();
    }
    const detPrepared = stripToDetTensor(
      strip.rgba,
      strip.width,
      strip.height,
      OSD_DET_WIDTH,
      OSD_DET_HEIGHT,
    );
    const detInput = runtime.createTensor('float32', detPrepared.tensor, detPrepared.dims);
    const detOutputs = await detSession.run({ [DET_INPUT_NAME]: detInput });
    if (shouldAbort()) return emptyBitmapOsdResult();
    const rawDetections = outputData(firstOutput(detOutputs, DET_OUTPUT_NAME));
    const boxes = decodeOsdDetections(rawDetections, {
      confTh: config.det_conf_threshold,
      iouTh: OSD_DET_IOU_TH,
      maxBoxes: OSD_DET_MAX_BOXES,
    });
    const mergedBoxes = mergeSameLineBoxes(boxes, OSD_MERGED_MAX_BOXES);
    for (const box of mergedBoxes) {
      if (shouldAbort()) return emptyBitmapOsdResult();
      const crop = cropBoxNative(
        strip.rgba,
        strip.width,
        strip.height,
        box,
        config.crop_pad_left,
        config.crop_pad_right,
      );
      const decoded = await recognizeCrop(runtime, recSession, crop, config, shouldAbort);
      if (!decoded) {
        if (shouldAbort()) return emptyBitmapOsdResult();
        continue;
      }
      if (!(decoded.meanConf >= config.min_rec_conf
        && decoded.minConf >= config.min_char_conf)) continue;

      const normalizedText = normalizeKoreanTimeText(decoded.text);
      const parsed = parseOsd(normalizedText, normalizedText);
      if (parsed.rejectedReason) {
        addRejected(parsed.rejectedReason);
        continue;
      }

      const hasSkipKeyword = NEG_SKIP_KEYWORDS.some(keyword => decoded.text.includes(keyword));
      if (parsed.normTime && !hasSkipKeyword) {
        const wideCrop = cropBoxNative(
          strip.rgba,
          strip.width,
          strip.height,
          box,
          OSD_WIDE_PAD_LEFT,
          OSD_WIDE_PAD_RIGHT,
        );
        const wideDecoded = await recognizeCrop(
          runtime,
          recSession,
          wideCrop,
          config,
          shouldAbort,
        );
        if (!wideDecoded) {
          if (shouldAbort()) return emptyBitmapOsdResult();
        } else if (wideDecoded.meanConf >= OSD_WIDE_MIN_CONF) {
          const negative = checkNegativeText(wideDecoded.text);
          if (negative !== null) {
            addRejected(negative);
            continue;
          }
        }
      }

      const boxScore = Number.isFinite(box.score) ? box.score : 0;
      const recScore = Number.isFinite(decoded.meanConf) ? decoded.meanConf : 0;
      const score = boxScore * recScore;

      if (parsed.normTime) {
        const datetime = normTimeToDatetime(parsed.normTime, { confidence: round4(score) });
        if (datetime) {
          if (!bestDatetime || datetime.timestampMs < bestDatetime.timestampMs
            || (datetime.timestampMs === bestDatetime.timestampMs && score > bestAcceptedScore)) {
            bestDatetime = datetime;
            bestNormTime = parsed.normTime;
          }
          if (score > bestAcceptedScore) bestAcceptedScore = score;
        }
      }

      if (parsed.lat !== null && parsed.lon !== null) {
        const location = { lat: parsed.lat, lon: parsed.lon };
        if (!bestLocation || score > bestLocationScore) {
          bestLocation = location;
          bestLocationScore = score;
        }
        if (score > bestAcceptedScore) bestAcceptedScore = score;
      }
    }
  }

  if (shouldAbort()) return emptyBitmapOsdResult();
  if (bestDatetime || bestLocation) {
    result.normTime = bestNormTime;
    result.datetime = bestDatetime;
    result.lat = bestLocation ? bestLocation.lat : null;
    result.lon = bestLocation ? bestLocation.lon : null;
    result.confidence = round4(bestAcceptedScore);
    result.rejectedReason = null;
  } else {
    result.rejectedReason = result.rejectedReasons[0] ?? null;
  }
  return result;
}

export async function detectAndReadOsd(files, options = {}) {
  const runtime = options.ortRuntime ?? ortRuntime;
  const shouldAbort = typeof options.shouldAbort === 'function'
    ? options.shouldAbort
    : () => false;
  const decodeImage = options.decodeImage ?? defaultDecodeImage;
  const readBitmapRgba = options.readBitmapRgba ?? defaultExtractBitmapRegionRgba;
  const result = emptyOsdResult();
  if (shouldAbort() || !Array.isArray(files) || files.length === 0) return result;

  const config = await loadOsdConfig(runtime);
  if (shouldAbort()) return emptyOsdResult();

  const exifSource = options.exifFiles;
  const exifList = Array.isArray(exifSource)
    ? exifSource
    : (Array.isArray(exifSource?.files) ? exifSource.files : []);

  const cutMap = new Map();
  const filePanelCounts = new Map();
  const addRejected = reason => {
    if (typeof reason === 'string' && reason && !result.rejectedReasons.includes(reason)) {
      result.rejectedReasons.push(reason);
    }
  };
  const getCut = (fileIndex, panelIndex) => {
    const key = `${fileIndex}:${panelIndex}`;
    let cut = cutMap.get(key);
    if (!cut) {
      cut = {
        fileIndex,
        panelIndex,
        datetime: null,
        location: null,
        locationScore: -Infinity,
      };
      cutMap.set(key, cut);
    }
    return cut;
  };

  let detSession = null;
  let recSession = null;
  let bestDatetime = null;
  let bestLocation = null;
  let bestLocationScore = -Infinity;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    if (shouldAbort()) return emptyOsdResult();
    const file = files[fileIndex];
    let bitmap = null;
    try {
      if (!decodeImage) continue;
      bitmap = await decodeImage(file);
    } catch {
      continue;
    }
    if (!bitmap) continue;

    try {
      if (shouldAbort()) return emptyOsdResult();
      if (!Number.isFinite(bitmap.width) || !Number.isFinite(bitmap.height)
        || bitmap.width <= 0 || bitmap.height <= 0) continue;
      const width = Math.round(bitmap.width);
      const height = Math.round(bitmap.height);
      const rawRgba = readBitmapRgba(bitmap, 0, 0, width, height);
      if (!rawRgba || rawRgba.length < width * height * 4) continue;
      const fullRgba = rawRgba instanceof Uint8ClampedArray
        ? rawRgba
        : new Uint8ClampedArray(rawRgba);

      const trimmed = trimSolidLetterbox(fullRgba, width, height);
      const exifEntry = exifList[fileIndex]
        ?? exifList.find(entry => entry && entry.index === fileIndex);
      const exifSoftware = typeof exifEntry?.software === 'string' ? exifEntry.software : '';
      const panels = detectCollagePanels(
        trimmed.rgba,
        trimmed.width,
        trimmed.height,
        exifSoftware,
      );
      filePanelCounts.set(fileIndex, panels.length);
      const strips = extractPanelStrips(trimmed.rgba, trimmed.width, trimmed.height, panels);

      if (strips.length > 0) {
        if (!detSession) {
          detSession = await runtime.getOrCreateSession(OSD_DET_MODEL_PATH);
          if (shouldAbort()) return emptyOsdResult();
        }
        if (!recSession) {
          recSession = await runtime.getOrCreateSession(OSD_REC_MODEL_PATH);
          if (shouldAbort()) return emptyOsdResult();
        }
      }

      for (const strip of strips) {
        if (shouldAbort()) return emptyOsdResult();
        const detPrepared = stripToDetTensor(
          strip.rgba,
          strip.width,
          strip.height,
          OSD_DET_WIDTH,
          OSD_DET_HEIGHT,
        );
        const detInput = runtime.createTensor('float32', detPrepared.tensor, detPrepared.dims);
        const detOutputs = await detSession.run({ [DET_INPUT_NAME]: detInput });
        if (shouldAbort()) return emptyOsdResult();
        const rawDetections = outputData(firstOutput(detOutputs, DET_OUTPUT_NAME));
        const boxes = decodeOsdDetections(rawDetections, {
          confTh: config.det_conf_threshold,
          iouTh: OSD_DET_IOU_TH,
          maxBoxes: OSD_DET_MAX_BOXES,
        });
        const mergedBoxes = mergeSameLineBoxes(boxes, OSD_MERGED_MAX_BOXES);

        for (const box of mergedBoxes) {
          if (shouldAbort()) return emptyOsdResult();
          const crop = cropBoxNative(
            strip.rgba,
            strip.width,
            strip.height,
            box,
            config.crop_pad_left,
            config.crop_pad_right,
          );
          const decoded = await recognizeCrop(runtime, recSession, crop, config, shouldAbort);
          if (!decoded) {
            if (shouldAbort()) return emptyOsdResult();
            continue;
          }
          if (!(decoded.meanConf >= config.min_rec_conf
            && decoded.minConf >= config.min_char_conf)) continue;

          const parsed = parseOsd(decoded.text, decoded.text);
          if (parsed.rejectedReason) {
            addRejected(parsed.rejectedReason);
            continue;
          }

          const hasSkipKeyword = NEG_SKIP_KEYWORDS.some(keyword => decoded.text.includes(keyword));
          if (parsed.normTime && !hasSkipKeyword) {
            const wideCrop = cropBoxNative(
              strip.rgba,
              strip.width,
              strip.height,
              box,
              OSD_WIDE_PAD_LEFT,
              OSD_WIDE_PAD_RIGHT,
            );
            const wideDecoded = await recognizeCrop(
              runtime,
              recSession,
              wideCrop,
              config,
              shouldAbort,
            );
            if (!wideDecoded) {
              if (shouldAbort()) return emptyOsdResult();
            } else if (wideDecoded.meanConf >= OSD_WIDE_MIN_CONF) {
              const negative = checkNegativeText(wideDecoded.text);
              if (negative !== null) {
                addRejected(negative);
                continue;
              }
            }
          }

          const boxScore = Number.isFinite(box.score) ? box.score : 0;
          const recScore = Number.isFinite(decoded.meanConf) ? decoded.meanConf : 0;
          const score = boxScore * recScore;
          const cut = getCut(fileIndex, strip.panelIndex);

          if (parsed.normTime) {
            const datetime = normTimeToDatetime(parsed.normTime, {
              confidence: round4(score),
              fileIndex,
              panelIndex: strip.panelIndex,
            });
            if (datetime) {
              if (!cut.datetime || datetime.timestampMs < cut.datetime.timestampMs) {
                cut.datetime = datetime;
              }
              if (!bestDatetime || datetime.timestampMs < bestDatetime.timestampMs) {
                bestDatetime = datetime;
              }
            }
          }

          if (parsed.lat !== null && parsed.lon !== null) {
            const location = {
              lat: parsed.lat,
              lon: parsed.lon,
              source: 'osd',
              confidence: round4(score),
              fileIndex,
              panelIndex: strip.panelIndex,
            };
            if (!cut.location || score > cut.locationScore) {
              cut.location = location;
              cut.locationScore = score;
            }
            if (score > bestLocationScore) {
              bestLocation = location;
              bestLocationScore = score;
            }
          }
        }
      }
    } finally {
      try { bitmap.close?.(); } catch { /* 닫기 실패는 무시한다. */ }
    }
  }

  if (shouldAbort()) return emptyOsdResult();
  result.datetime = bestDatetime;
  result.location = bestLocation;

  const cuts = [...cutMap.values()].filter(cut => cut.datetime || cut.location);
  if (cuts.length >= 2) {
    const minuteKeys = new Set();
    for (const cut of cuts) {
      if (cut.datetime) {
        minuteKeys.add(`${cut.datetime.dateDots} ${cut.datetime.hh}:${cut.datetime.mm}`);
      }
    }
    let locationDiffers = false;
    const located = cuts.filter(cut => cut.location);
    for (let i = 0; i < located.length && !locationDiffers; i++) {
      for (let j = i + 1; j < located.length; j++) {
        if (haversineMeters(
          located[i].location.lat,
          located[i].location.lon,
          located[j].location.lat,
          located[j].location.lon,
        ) >= CUT_LOCATION_MIN_DIFF_METERS) {
          locationDiffers = true;
          break;
        }
      }
    }
    if (minuteKeys.size >= 2 || locationDiffers) {
      cuts.sort((a, b) => {
        const ta = a.datetime ? a.datetime.timestampMs : Infinity;
        const tb = b.datetime ? b.datetime.timestampMs : Infinity;
        if (ta !== tb) return ta - tb;
        if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex;
        return a.panelIndex - b.panelIndex;
      });
      const multiFile = files.length > 1;
      result.cutCandidates = cuts.map(cut => {
        const panelCount = filePanelCounts.get(cut.fileIndex) ?? 1;
        return {
          label: makeCutLabel({
            multiFile,
            fileIndex: cut.fileIndex,
            panelIndex: cut.panelIndex,
            panelCount,
            datetime: cut.datetime,
          }),
          datetime: cut.datetime,
          location: cut.location,
          fileIndex: cut.fileIndex,
          panelIndex: cut.panelIndex,
        };
      });
    }
  }

  return result;
}
