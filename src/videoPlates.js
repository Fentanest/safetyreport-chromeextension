// 영상 프레임 사이에서 차량 번호판 관측치를 묶어 차량 트랙으로 만들고
// 선명한 크롭과 OSD 3프레임 연속성을 판정하는 순수 계산 모듈입니다.
import { levenshteinDistance } from './motoPipeline.js';
import { normTimeToDatetime, parseOsd } from './osdParser.js';

export const TRACK_IOU_THRESHOLD = 0.30;
export const TRACK_CENTER_DIST_FACTOR = 1.5;
export const TRACK_MAX_SAMPLE_GAP = 2;
export const TRACK_MAX_EDIT_DISTANCE = 1;
export const TRACK_MAX_CANDIDATES = 4;
export const OSD_MAX_COORD_DIFF_METERS = 200;

const CONFUSION_GROUPS = [
  '0OQD', '0689', '1IL7', '17', '2Z', '3E', '38', '5S', '56', '6G', '8B',
  '가거고구', '나너노누', '다더도두', '라러로루', '마머모무',
  '바버보부', '사서소수', '아어오우', '자저조주', '하허호',
];

function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

function round4(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10000) / 10000;
}

function round6(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000000) / 1000000;
}

function normalizeBox(value) {
  if (!value || typeof value !== 'object') return null;
  if (Number.isFinite(value.left) && Number.isFinite(value.top)
    && Number.isFinite(value.right) && Number.isFinite(value.bottom)) {
    return {
      x: value.left,
      y: value.top,
      width: value.right - value.left,
      height: value.bottom - value.top,
    };
  }
  if (Number.isFinite(value.x) && Number.isFinite(value.y)
    && Number.isFinite(value.width) && Number.isFinite(value.height)) {
    return { x: value.x, y: value.y, width: value.width, height: value.height };
  }
  if (value.box && typeof value.box === 'object') return normalizeBox(value.box);
  return null;
}

function observationBox(observation) {
  return normalizeBox(observation?.box) ?? normalizeBox(observation);
}

function observationCropBox(observation) {
  return normalizeBox(observation?.cropRect)
    ?? normalizeBox(observation?.cropBox);
}

function normalizePlateText(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/\s+/g, '');
  return cleaned.length > 0 ? cleaned : null;
}

export function computeLaplacianVariance(rgba, width, height) {
  if (!rgba || !Number.isFinite(width) || !Number.isFinite(height)
    || width < 3 || height < 3) return 0;
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w < 3 || h < 3 || rgba.length < w * h * 4) return 0;
  const gray = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const at = i * 4;
    gray[i] = 0.299 * rgba[at] + 0.587 * rgba[at + 1] + 0.114 * rgba[at + 2];
  }
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const at = y * w + x;
      const lap = gray[at - w] + gray[at + w] + gray[at - 1] + gray[at + 1] - 4 * gray[at];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  const variance = sumSq / count - mean * mean;
  return variance > 0 ? variance : 0;
}

export function computeBoxIoU(a, b) {
  const boxA = normalizeBox(a?.box ?? a);
  const boxB = normalizeBox(b?.box ?? b);
  if (!boxA || !boxB) return 0;
  if (boxA.width <= 0 || boxA.height <= 0 || boxB.width <= 0 || boxB.height <= 0) return 0;
  const ix1 = Math.max(boxA.x, boxB.x);
  const iy1 = Math.max(boxA.y, boxB.y);
  const ix2 = Math.min(boxA.x + boxA.width, boxB.x + boxB.width);
  const iy2 = Math.min(boxA.y + boxA.height, boxB.y + boxB.height);
  if (ix2 <= ix1 || iy2 <= iy1) return 0;
  const intersection = (ix2 - ix1) * (iy2 - iy1);
  const union = boxA.width * boxA.height + boxB.width * boxB.height - intersection;
  return union > 0 ? intersection / union : 0;
}

export function computeBoxCenterDistance(a, b) {
  const boxA = normalizeBox(a?.box ?? a);
  const boxB = normalizeBox(b?.box ?? b);
  if (!boxA || !boxB) return Infinity;
  const ax = boxA.x + boxA.width / 2;
  const ay = boxA.y + boxA.height / 2;
  const bx = boxB.x + boxB.width / 2;
  const by = boxB.y + boxB.height / 2;
  return Math.hypot(ax - bx, ay - by);
}

export function plateEditDistance(a, b) {
  const left = typeof a === 'string' ? a.trim().replace(/\s+/g, '') : '';
  const right = typeof b === 'string' ? b.trim().replace(/\s+/g, '') : '';
  return levenshteinDistance(left, right);
}

export function arePlatesCompatible(a, b, maxEditDistance = TRACK_MAX_EDIT_DISTANCE) {
  const left = normalizePlateText(a);
  const right = normalizePlateText(b);
  if (!left || !right) return false;
  const limit = Number.isFinite(maxEditDistance) ? maxEditDistance : TRACK_MAX_EDIT_DISTANCE;
  return levenshteinDistance(left, right) <= limit;
}

function confusionBonus(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  if (left.length !== right.length) return 0;
  let bonus = 0;
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) continue;
    const pair = `${left[i].toUpperCase()}${right[i].toUpperCase()}`;
    if (CONFUSION_GROUPS.some(group => group.includes(pair[0]) && group.includes(pair[1]))) {
      bonus += 0.25;
    }
  }
  return bonus;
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

function observationCropGeometry(observation) {
  const box = observationBox(observation);
  const cropRect = observationCropBox(observation);
  const cropRgba = observation?.cropRgba ?? observation?.rgba ?? null;
  let width = cropRect && cropRect.width > 0 ? cropRect.width : null;
  let height = cropRect && cropRect.height > 0 ? cropRect.height : null;
  if ((!width || !height) && Number.isFinite(observation?.cropWidth)
    && Number.isFinite(observation?.cropHeight)
    && observation.cropWidth > 0 && observation.cropHeight > 0) {
    width = observation.cropWidth;
    height = observation.cropHeight;
  }
  if ((!width || !height) && cropRgba && Number.isFinite(observation?.width)
    && Number.isFinite(observation?.height)
    && observation.width > 0 && observation.height > 0
    && cropRgba.length >= observation.width * observation.height * 4) {
    width = observation.width;
    height = observation.height;
  }
  if (!width || !height) {
    width = Math.max(1, box?.width ?? 1);
    height = Math.max(1, box?.height ?? 1);
  }
  const cropBox = cropRect
    ? { ...cropRect }
    : { x: box?.x ?? 0, y: box?.y ?? 0, width, height };
  return { box, cropRect, cropRgba, width, height, cropBox };
}

function observationSharpness(observation) {
  if (Number.isFinite(observation?.sharpness)) return observation.sharpness;
  const { cropRgba, width, height } = observationCropGeometry(observation);
  if (!cropRgba || cropRgba.length < width * height * 4) return 0;
  return computeLaplacianVariance(cropRgba, width, height);
}

function observationDetScore(observation) {
  if (Number.isFinite(observation?.detScore)) return observation.detScore;
  if (Number.isFinite(observation?.score)) return observation.score;
  return 0;
}

function observationTimeMs(observation) {
  if (Number.isFinite(observation?.tMs)) return observation.tMs;
  if (Number.isFinite(observation?.timeMs)) return observation.timeMs;
  return null;
}

export function buildZoomCrop(observation, options = {}) {
  const scale = Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 3;
  const geometry = observationCropGeometry(observation);
  const width = Math.max(0, Math.round(geometry.width));
  const height = Math.max(0, Math.round(geometry.height));
  const { box, cropBox, cropRgba } = geometry;
  const sharpness = observationSharpness(observation);
  const detScore = observationDetScore(observation);
  const qualityScore = sharpness * detScore;
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  let rgba = null;
  if (width > 0 && height > 0 && cropRgba && cropRgba.length >= width * height * 4) {
    const source = cropRgba instanceof Uint8ClampedArray
      ? cropRgba
      : new Uint8ClampedArray(cropRgba.buffer, cropRgba.byteOffset ?? 0, cropRgba.byteLength ?? cropRgba.length);
    const usable = source.length >= width * height * 4
      ? source.subarray(0, width * height * 4)
      : source;
    rgba = resizeRgba(usable, width, height, targetWidth, targetHeight);
  }
  const rawFrameIndex = Number.isFinite(observation?.frameIndex)
    ? observation.frameIndex
    : (Number.isFinite(observation?.sampleIndex) ? observation.sampleIndex : 0);
  const frameIndex = Math.max(0, Math.round(rawFrameIndex));
  const frameId = observation?.frameId != null
    ? String(observation.frameId)
    : `frame-${frameIndex}`;
  const rawTMs = observationTimeMs(observation);
  const tMs = Number.isFinite(rawTMs) ? Math.max(0, rawTMs) : 0;
  return {
    frameId,
    frameIndex,
    tMs,
    box: box ? { ...box } : { x: 0, y: 0, width: 0, height: 0 },
    cropBox,
    scale,
    width,
    height,
    targetWidth,
    targetHeight,
    sharpness,
    detScore,
    qualityScore,
    rgba,
  };
}

function maxWeightAssignment(weights) {
  const rows = weights.length;
  const cols = rows > 0 ? weights[0].length : 0;
  if (rows === 0 || cols === 0) return Array(rows).fill(-1);
  const totalCols = cols + rows;
  const cost = Array.from({ length: rows + 1 }, () => new Float64Array(totalCols + 1));
  for (let i = 1; i <= rows; i++) {
    for (let j = 1; j <= cols; j++) {
      const weight = weights[i - 1][j - 1];
      cost[i][j] = (weight === null || weight === undefined || !Number.isFinite(weight))
        ? 1e9
        : -weight;
    }
    for (let j = cols + 1; j <= totalCols; j++) cost[i][j] = 0;
  }
  const u = new Float64Array(rows + 1);
  const v = new Float64Array(totalCols + 1);
  const p = new Int32Array(totalCols + 1);
  const way = new Int32Array(totalCols + 1);
  for (let i = 1; i <= rows; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(totalCols + 1);
    minv.fill(Infinity);
    const used = new Uint8Array(totalCols + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= totalCols; j++) {
        if (used[j]) continue;
        const cur = cost[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= totalCols; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else if (j > 0) {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const assignment = Array(rows).fill(-1);
  for (let j = 1; j <= totalCols; j++) {
    if (p[j] === 0) continue;
    const row = p[j] - 1;
    const col = j - 1;
    if (col < cols && weights[row][col] !== null && weights[row][col] !== undefined
      && Number.isFinite(weights[row][col])) {
      assignment[row] = col;
    }
  }
  return assignment;
}

function compareFrameValue(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function sortFrameList(values) {
  return values.sort(compareFrameValue);
}

function buildRecords(observations) {
  const list = Array.isArray(observations) ? observations : [];
  const keyed = [];
  const keySortValue = new Map();
  list.forEach((raw, index) => {
    let key;
    let sortValue;
    if (raw && Number.isFinite(raw.frameIndex)) {
      key = `n:${raw.frameIndex}`;
      sortValue = raw.frameIndex;
    } else if (raw && raw.frameId != null) {
      key = `s:${String(raw.frameId)}`;
      sortValue = Number.isFinite(raw.tMs) ? raw.tMs : (Number.isFinite(raw.timeMs) ? raw.timeMs : index);
    } else if (raw && Number.isFinite(raw.tMs)) {
      key = `t:${raw.tMs}`;
      sortValue = raw.tMs;
    } else if (raw && Number.isFinite(raw.timeMs)) {
      key = `t:${raw.timeMs}`;
      sortValue = raw.timeMs;
    } else {
      key = `i:${index}`;
      sortValue = index;
    }
    if (!keySortValue.has(key)) keySortValue.set(key, sortValue);
    keyed.push({ raw, index, key });
  });
  const sortedKeys = [...keySortValue.entries()]
    .sort((a, b) => (a[1] - b[1]) || (a[0] < b[0] ? -1 : 1))
    .map(([key]) => key);
  const ordinalByKey = new Map(sortedKeys.map((key, ordinal) => [key, ordinal]));

  return keyed.map(({ raw, index, key }) => {
    const ordinal = ordinalByKey.get(key);
    const explicitSample = raw && Number.isFinite(raw.sampleIndex) ? raw.sampleIndex : null;
    const sampleIndex = explicitSample !== null ? explicitSample : ordinal;
    const rawFrameIndex = raw && raw.frameIndex !== undefined && raw.frameIndex !== null
      ? raw.frameIndex
      : (explicitSample !== null ? explicitSample : ordinal);
    const frameIndexValue = Number.isFinite(rawFrameIndex)
      ? Math.max(0, Math.round(rawFrameIndex))
      : Math.max(0, Math.round(ordinal));
    const plateType = raw?.plateType === 'moto' || raw?.vehicleKind === 'moto'
      ? 'moto'
      : (raw?.plateType === 'car' || raw?.vehicleKind === 'car' ? 'car' : null);
    const detScore = Number.isFinite(raw?.detScore)
      ? clamp(raw.detScore, 0, 1)
      : (Number.isFinite(raw?.score) ? clamp(raw.score, 0, 1) : 0);
    const meanConf = Number.isFinite(raw?.meanConf)
      ? clamp(raw.meanConf, 0, 1)
      : (Number.isFinite(raw?.confidence) ? clamp(raw.confidence, 0, 1) : 0);
    return {
      raw,
      index,
      frameKey: key,
      sampleIndex,
      frameIndex: frameIndexValue,
      frameId: raw?.frameId != null ? String(raw.frameId) : `frame-${frameIndexValue}`,
      tMs: observationTimeMs(raw),
      box: observationBox(raw),
      plate: normalizePlateText(raw?.plate ?? raw?.text),
      plateType,
      detScore,
      meanConf,
    };
  });
}

function voteWeight(record) {
  const weight = record.detScore * record.meanConf;
  return weight > 0 ? weight : 1e-9;
}

function summarizeRecords(records, options = {}) {
  const maxCandidates = Number.isFinite(options.maxCandidates)
    ? Math.max(1, Math.floor(options.maxCandidates))
    : TRACK_MAX_CANDIDATES;
  const groups = new Map();
  const kindWeights = { car: 0, moto: 0 };
  for (const record of records) {
    const weight = voteWeight(record);
    if (record.plateType) kindWeights[record.plateType] += weight;
    if (!record.plate) continue;
    let group = groups.get(record.plate);
    if (!group) {
      group = {
        plate: record.plate,
        weight: 0,
        confWeighted: 0,
        votes: 0,
        frameSet: new Set(),
      };
      groups.set(record.plate, group);
    }
    group.weight += weight;
    group.confWeighted += weight * record.meanConf;
    group.votes += 1;
    group.frameSet.add(record.frameIndex);
  }
  const candidates = [...groups.values()].map(group => ({
    plate: group.plate,
    confidence: round4(group.weight > 0 ? group.confWeighted / group.weight : 0),
    weight: round6(group.weight),
    votes: group.votes,
    frameIndices: sortFrameList([...group.frameSet]),
  }));
  candidates.sort((a, b) => (b.weight - a.weight)
    || (b.confidence - a.confidence)
    || (b.votes - a.votes)
    || (a.plate < b.plate ? -1 : a.plate > b.plate ? 1 : 0));
  const trimmed = candidates.slice(0, maxCandidates);
  const vehicleKind = kindWeights.moto > kindWeights.car ? 'moto' : 'car';
  return {
    plate: trimmed.length > 0 ? trimmed[0].plate : null,
    candidates: trimmed,
    confidence: trimmed.length > 0 ? trimmed[0].confidence : 0,
    vehicleKind,
  };
}

function recentTrackPlate(track) {
  for (let i = track.records.length - 1; i >= 0; i--) {
    if (track.records[i].plate) return track.records[i].plate;
  }
  return null;
}

function trackVehicleKind(track) {
  const summary = summarizeRecords(track.records);
  const hasKnown = track.records.some(record => record.plateType);
  return hasKnown ? summary.vehicleKind : null;
}

function spatialLinkAllowed(recordBox, trackBox, boxForDistance, options) {
  if (!recordBox || !trackBox) return { allowed: false, iou: 0, distance: Infinity, maxDistance: 0 };
  const iouTh = Number.isFinite(options.iouThreshold) ? options.iouThreshold : TRACK_IOU_THRESHOLD;
  const distFactor = Number.isFinite(options.centerDistanceFactor)
    ? options.centerDistanceFactor
    : TRACK_CENTER_DIST_FACTOR;
  const iou = computeBoxIoU(recordBox, trackBox);
  const distance = computeBoxCenterDistance(recordBox, trackBox);
  const baseWidth = boxForDistance.width > 0 ? boxForDistance.width : trackBox.width;
  const maxDistance = Math.max(0, baseWidth) * distFactor;
  return {
    allowed: iou >= iouTh || (maxDistance > 0 && distance <= maxDistance),
    iou,
    distance,
    maxDistance,
  };
}

function linkScore(record, track, options) {
  const maxGap = Number.isFinite(options.maxSampleGap) ? options.maxSampleGap : TRACK_MAX_SAMPLE_GAP;
  const maxEdit = Number.isFinite(options.maxEditDistance) ? options.maxEditDistance : TRACK_MAX_EDIT_DISTANCE;
  const lastRecord = track.records[track.records.length - 1];
  if (!lastRecord) return null;
  const sampleDiff = record.sampleIndex - lastRecord.sampleIndex;
  if (!(sampleDiff > 0) || sampleDiff > 1 + maxGap) return null;

  const recentPlate = recentTrackPlate(track);
  let plateScore = 0;
  if (record.plate && recentPlate) {
    const distance = plateEditDistance(record.plate, recentPlate);
    if (distance > maxEdit) return null;
    if (distance === 0) plateScore = 10;
    else plateScore = 6 + confusionBonus(record.plate, recentPlate) * 0.1;
  }
  const trackKind = trackVehicleKind(track);
  if (record.plateType && trackKind && record.plateType !== trackKind) return null;

  const spatial = spatialLinkAllowed(record.box, lastRecord.box, record.box ?? lastRecord.box, options);
  if (!spatial.allowed) return null;

  let score = 0.5 + spatial.iou * 1.5 + plateScore;
  if (Number.isFinite(spatial.distance) && spatial.maxDistance > 0 && spatial.distance <= spatial.maxDistance) {
    score += (1 - spatial.distance / spatial.maxDistance) * 0.8;
  }
  score -= 0.05 * Math.max(0, sampleDiff - 1);
  return score;
}

function tracksCoexistConflict(trackA, trackB, iouTh) {
  for (const a of trackA.records) {
    for (const b of trackB.records) {
      if (a.frameKey !== b.frameKey && a.sampleIndex !== b.sampleIndex) continue;
      const iou = a.box && b.box ? computeBoxIoU(a.box, b.box) : 0;
      if (iou < iouTh) return true;
    }
  }
  return false;
}

function tracksSpatiallyTemporallyClose(trackA, trackB, options) {
  const maxGap = Number.isFinite(options.maxSampleGap) ? options.maxSampleGap : TRACK_MAX_SAMPLE_GAP;
  const iouTh = Number.isFinite(options.iouThreshold) ? options.iouThreshold : TRACK_IOU_THRESHOLD;
  for (const a of trackA.records) {
    for (const b of trackB.records) {
      const sampleDiff = Math.abs(a.sampleIndex - b.sampleIndex);
      if (sampleDiff === 0) {
        const iou = a.box && b.box ? computeBoxIoU(a.box, b.box) : 0;
        if (iou >= iouTh) return true;
        continue;
      }
      if (sampleDiff > 1 + maxGap) continue;
      const spatial = spatialLinkAllowed(a.box, b.box, b.box ?? a.box, options);
      if (spatial.allowed) return true;
    }
  }
  return false;
}

export function clusterVehicleTracks(observations, options = {}) {
  const records = buildRecords(observations);
  if (records.length === 0) return [];
  const maxGap = Number.isFinite(options.maxSampleGap) ? options.maxSampleGap : TRACK_MAX_SAMPLE_GAP;
  const maxEdit = Number.isFinite(options.maxEditDistance) ? options.maxEditDistance : TRACK_MAX_EDIT_DISTANCE;

  const bySample = new Map();
  for (const record of records) {
    if (!bySample.has(record.sampleIndex)) bySample.set(record.sampleIndex, []);
    bySample.get(record.sampleIndex).push(record);
  }
  for (const list of bySample.values()) {
    list.sort((a, b) => {
      const ax = a.box ? a.box.x : 0;
      const bx = b.box ? b.box.x : 0;
      if (ax !== bx) return ax - bx;
      const ap = a.plate ?? '';
      const bp = b.plate ?? '';
      return ap < bp ? -1 : (ap > bp ? 1 : (a.index - b.index));
    });
  }
  const sampleKeys = [...bySample.keys()].sort((a, b) => a - b);
  let tracks = [];

  for (const sampleIndex of sampleKeys) {
    const frameRecords = bySample.get(sampleIndex);
    const active = tracks.filter(track => {
      const last = track.records[track.records.length - 1];
      const diff = sampleIndex - last.sampleIndex;
      return diff > 0 && diff <= 1 + maxGap;
    });
    const weights = frameRecords.map(record => active.map(track => linkScore(record, track, options)));
    const assignment = maxWeightAssignment(weights);
    for (let row = 0; row < frameRecords.length; row++) {
      const record = frameRecords[row];
      const col = assignment[row];
      if (col >= 0 && col < active.length && weights[row][col] !== null) {
        active[col].records.push(record);
      } else {
        tracks.push({ records: [record] });
      }
    }
  }

  const mergeIouThreshold = Number.isFinite(options.iouThreshold)
    ? options.iouThreshold
    : TRACK_IOU_THRESHOLD;
  let changed = true;
  while (changed) {
    changed = false;
    const summaries = tracks.map(track => summarizeRecords(track.records, options));
    let bestPair = null;
    for (let i = 0; i < tracks.length; i++) {
      for (let j = i + 1; j < tracks.length; j++) {
        const plateA = summaries[i].plate;
        const plateB = summaries[j].plate;
        if (!plateA || !plateB) continue;
        const distance = plateEditDistance(plateA, plateB);
        if (distance > maxEdit) continue;
        const kindA = trackVehicleKind(tracks[i]);
        const kindB = trackVehicleKind(tracks[j]);
        if (kindA && kindB && kindA !== kindB) continue;
        if (tracksCoexistConflict(tracks[i], tracks[j], mergeIouThreshold)) continue;
        if (!tracksSpatiallyTemporallyClose(tracks[i], tracks[j], options)) continue;
        const mergeScore = distance === 0
          ? 1000 - Math.abs(tracks[i].records[0].sampleIndex - tracks[j].records[0].sampleIndex) * 0.001
          : 100 + confusionBonus(plateA, plateB) * 10 - distance;
        if (!bestPair || mergeScore > bestPair.mergeScore) {
          bestPair = { i, j, mergeScore };
        }
      }
    }
    if (bestPair) {
      const merged = {
        records: [...tracks[bestPair.i].records, ...tracks[bestPair.j].records]
          .sort((a, b) => (a.sampleIndex - b.sampleIndex) || (a.index - b.index)),
      };
      tracks[bestPair.i] = merged;
      tracks.splice(bestPair.j, 1);
      changed = true;
    }
  }

  tracks = tracks.map(track => ({
    ...track,
    records: [...track.records].sort((a, b) => (a.sampleIndex - b.sampleIndex) || (a.index - b.index)),
  }));
  tracks.sort((a, b) => {
    const aFirst = a.records[0];
    const bFirst = b.records[0];
    if (aFirst.sampleIndex !== bFirst.sampleIndex) return aFirst.sampleIndex - bFirst.sampleIndex;
    const ai = aFirst.frameIndex;
    const bi = bFirst.frameIndex;
    const frameCmp = compareFrameValue(ai, bi);
    if (frameCmp !== 0) return frameCmp;
    return aFirst.index - bFirst.index;
  });

  return tracks.map((track, trackIndex) => {
    const summary = summarizeRecords(track.records, options);
    const frameIndices = sortFrameList([...new Set(track.records.map(record => record.frameIndex))]);
    const times = track.records
      .map(record => record.tMs)
      .filter(value => Number.isFinite(value));
    const firstTMs = times.length > 0 ? Math.min(...times) : null;
    const lastTMs = times.length > 0 ? Math.max(...times) : null;

    let bestRecord = track.records[0];
    let bestQuality = -Infinity;
    for (const record of track.records) {
      const sharpness = observationSharpness(record.raw);
      const detScore = Number.isFinite(record.raw?.detScore)
        ? record.raw.detScore
        : record.detScore;
      const quality = sharpness * detScore;
      if (quality > bestQuality
        || (quality === bestQuality && bestRecord
          && record.detScore > bestRecord.detScore)) {
        bestQuality = quality;
        bestRecord = record;
      }
    }
    const bestSharpness = observationSharpness(bestRecord.raw);
    const bestDetScore = Number.isFinite(bestRecord.raw?.detScore)
      ? bestRecord.raw.detScore
      : bestRecord.detScore;
    const bestFrame = {
      frameId: bestRecord.frameId,
      frameIndex: bestRecord.frameIndex,
      tMs: bestRecord.tMs ?? 0,
      box: bestRecord.box ? { ...bestRecord.box } : null,
      sharpness: bestSharpness,
      detScore: bestDetScore,
      qualityScore: bestSharpness * bestDetScore,
    };
    const zoomSource = {
      ...(bestRecord.raw || {}),
      frameId: bestRecord.frameId,
      frameIndex: bestRecord.frameIndex,
      tMs: bestRecord.tMs ?? 0,
      box: bestRecord.box ?? bestRecord.raw?.box,
      detScore: bestDetScore,
      sharpness: bestSharpness,
    };
    const bestCrop = buildZoomCrop(zoomSource, options);

    return {
      trackId: `track-${trackIndex + 1}`,
      plate: summary.plate,
      candidates: summary.candidates,
      vehicleKind: summary.vehicleKind,
      confidence: summary.confidence,
      frameCount: frameIndices.length,
      frameIndices,
      firstTMs,
      lastTMs,
      bestFrame,
      bestCrop,
      observations: track.records.map(record => record.raw),
    };
  });
}

function osdFrameTime(frame) {
  if (Number.isFinite(frame?.tMs)) return frame.tMs;
  if (Number.isFinite(frame?.timeMs)) return frame.timeMs;
  return null;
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

function normTimeEpochSeconds(normTime) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(normTime);
  if (!match) return null;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  ) / 1000;
}

function normalizeKoreanTimeText(raw) {
  if (typeof raw !== 'string') return raw;
  return raw
    .replace(/(\d{1,2})\s*시\s*(\d)(?!\d)\s*분/g, '$1시 0$2분')
    .replace(/(\d{1,2})\s*분\s*(\d)(?!\d)\s*초/g, '$1분 0$2초');
}

function parseConsensusFrame(frame) {
  const providedRejected = typeof frame?.rejectedReason === 'string' && frame.rejectedReason.length > 0
    ? frame.rejectedReason
    : null;
  if (providedRejected) {
    return { ok: false, rejectedReason: providedRejected };
  }
  const rawTime = typeof frame?.rawTime === 'string'
    ? frame.rawTime
    : (typeof frame?.rawText === 'string'
      ? frame.rawText
      : (typeof frame?.text === 'string' ? frame.text : null));
  const rawGps = typeof frame?.rawGps === 'string'
    ? frame.rawGps
    : (typeof frame?.rawText === 'string'
      ? frame.rawText
      : (typeof frame?.text === 'string' ? frame.text : null));
  let normTime = null;
  let lat = Number.isFinite(frame?.lat) ? frame.lat : null;
  let lon = Number.isFinite(frame?.lon) ? frame.lon : null;
  let rejectedReason = null;
  if (rawTime !== null && rawTime.trim().length > 0) {
    const parsed = parseOsd(normalizeKoreanTimeText(rawTime), normalizeKoreanTimeText(rawGps));
    if (parsed.rejectedReason) {
      return { ok: false, rejectedReason: parsed.rejectedReason };
    }
    if (!parsed.normTime) return { ok: false, rejectedReason: null };
    normTime = parsed.normTime;
    if (parsed.lat !== null && parsed.lon !== null) {
      lat = parsed.lat;
      lon = parsed.lon;
    }
  } else {
    normTime = typeof frame?.normTime === 'string' ? frame.normTime : null;
  }
  if (!normTime || normTimeToDatetime(normTime) === null) {
    return { ok: false, rejectedReason };
  }
  return {
    ok: true,
    normTime,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    confidence: Number.isFinite(frame?.confidence) ? clamp(frame.confidence, 0, 1) : null,
    rejectedReason: null,
  };
}

const EMPTY_CONSENSUS_OSD = {
  accepted: false,
  normTime: null,
  datetime: null,
  location: null,
  reason: 'CONTINUITY_UNREADABLE',
  rejectedReason: null,
  deltasSec: null,
};

export function resolveOsdConsensus(frameOsdList, options = {}) {
  const frames = Array.isArray(frameOsdList)
    ? frameOsdList.filter(frame => frame && typeof frame === 'object')
    : [];
  if (frames.length < 3) {
    let rejectedReason = null;
    for (const frame of frames) {
      const parsed = parseConsensusFrame(frame);
      if (!parsed.ok) {
        rejectedReason = parsed.rejectedReason;
        break;
      }
    }
    return { ...EMPTY_CONSENSUS_OSD, rejectedReason };
  }

  let selected = null;
  if (Number.isFinite(options.tEventMs)) {
    const eventMs = options.tEventMs;
    const targets = [eventMs - 1000, eventMs, eventMs + 1000];
    const tolerance = Number.isFinite(options.frameToleranceMs)
      ? Math.max(0, options.frameToleranceMs)
      : 500;
    const used = new Set();
    selected = [];
    for (const target of targets) {
      let bestIndex = -1;
      let bestDiff = Infinity;
      for (let i = 0; i < frames.length; i++) {
        if (used.has(i)) continue;
        const time = osdFrameTime(frames[i]);
        if (time === null) continue;
        const diff = Math.abs(time - target);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIndex = i;
        }
      }
      if (bestIndex < 0 || bestDiff > tolerance) {
        selected = null;
        break;
      }
      used.add(bestIndex);
      selected.push(frames[bestIndex]);
    }
  } else {
    const sorted = [...frames].sort((a, b) => {
      const ta = osdFrameTime(a);
      const tb = osdFrameTime(b);
      return (ta ?? 0) - (tb ?? 0);
    });
    selected = sorted.slice(0, 3);
  }
  if (!selected || selected.length < 3) {
    return { ...EMPTY_CONSENSUS_OSD };
  }

  const parsedFrames = [];
  let rejectedReason = null;
  for (const frame of selected) {
    const parsed = parseConsensusFrame(frame);
    if (!parsed.ok) {
      if (rejectedReason === null) rejectedReason = parsed.rejectedReason;
      return { ...EMPTY_CONSENSUS_OSD, rejectedReason };
    }
    parsedFrames.push(parsed);
  }

  const epochs = parsedFrames.map(parsed => normTimeEpochSeconds(parsed.normTime));
  if (epochs.some(value => value === null)) {
    return { ...EMPTY_CONSENSUS_OSD };
  }
  const deltasSec = [epochs[1] - epochs[0], epochs[2] - epochs[1]];
  if (!(deltasSec[0] === 1 && deltasSec[1] === 1)) {
    return {
      accepted: false,
      normTime: null,
      datetime: null,
      location: null,
      reason: 'CONTINUITY_MISMATCH',
      deltasSec,
    };
  }

  const maxCoordDiff = Number.isFinite(options.maxCoordDiffMeters)
    ? options.maxCoordDiffMeters
    : OSD_MAX_COORD_DIFF_METERS;
  const located = parsedFrames.filter(frame => Number.isFinite(frame.lat) && Number.isFinite(frame.lon));
  let maxDistanceMeters = 0;
  for (let i = 0; i < located.length; i++) {
    for (let j = i + 1; j < located.length; j++) {
      const distance = haversineMeters(
        located[i].lat,
        located[i].lon,
        located[j].lat,
        located[j].lon,
      );
      if (distance > maxDistanceMeters) maxDistanceMeters = distance;
    }
  }
  const roundedMaxDistance = Math.round(maxDistanceMeters * 1000) / 1000;
  if (located.length >= 2 && maxDistanceMeters > maxCoordDiff) {
    return {
      accepted: false,
      normTime: null,
      datetime: null,
      location: null,
      reason: 'LOCATION_MISMATCH',
      maxDistanceMeters: roundedMaxDistance,
      deltasSec,
    };
  }

  const confidences = parsedFrames
    .map(frame => frame.confidence)
    .filter(value => Number.isFinite(value));
  const confidence = confidences.length > 0
    ? round4(confidences.reduce((sum, value) => sum + value, 0) / confidences.length)
    : 0.9;
  const resultNormTime = Number.isFinite(options.tEventMs)
    ? parsedFrames[1].normTime
    : parsedFrames[0].normTime;
  let location = null;
  if (located.length > 0) {
    let chosen = located[0];
    for (const candidate of located) {
      if ((candidate.confidence ?? 0) > (chosen.confidence ?? 0)) chosen = candidate;
    }
    location = { lat: chosen.lat, lon: chosen.lon };
  }
  return {
    accepted: true,
    normTime: resultNormTime,
    datetime: normTimeToDatetime(resultNormTime, { confidence }),
    location,
    deltasSec,
    confidence,
    maxDistanceMeters: roundedMaxDistance,
    frameCount: 3,
  };
}
