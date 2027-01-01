// 이륜차 번호판 인식(2줄 자동차 판과 경합 판별·시군구 폐쇄사전 보정) 순수 모듈입니다.
// 브라우저 전역·네트워크에 직접 접근하지 않고 주입된 ORT 런타임만 사용합니다.

export const MOTO_REC_MODEL_PATH = 'models/moto_rec_v5_fp32.onnx';
export const MOTO_CONFIG_PATH = 'models/moto_config.json';
export const MOTO_REC_WIDTH = 192;
export const MOTO_REC_HEIGHT = 96;
export const MOTO_KEYPOINT_EXPAND_FACTOR = 1.09;
export const MOTO_MIN_ASPECT = 1.10;
export const MOTO_MAX_ASPECT = 2.35;
export const MOTO_NEW_PLATE_REGEX = /^\d[가-힣]\d{5}$/;
export const MOTO_OLD_PLATE_REGEX = /^([가-힣]{2,6})([가-힣])(\d{4})$/;

const DEFAULT_NORMALIZE = { mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] };
const configCache = new WeakMap();

function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

export function shouldRunMotoRecognition(detection) {
  if (!detection) return false;
  if (detection.classId === 1) return true;
  const bw = detection.right - detection.left;
  const bh = detection.bottom - detection.top;
  if (!(bw > 0 && bh > 0)) return false;
  const aspect = bw / bh;
  return aspect >= MOTO_MIN_ASPECT && aspect <= MOTO_MAX_ASPECT;
}

function validateMotoConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('MOTO_CONFIG_INVALID');
  if (config.schema_version !== 1) throw new Error('MOTO_CONFIG_INVALID');
  if (config.ctc_blank_index !== 0) throw new Error('MOTO_CONFIG_INVALID');
  if (!Array.isArray(config.chars) || config.chars.length !== 167) throw new Error('MOTO_CONFIG_INVALID');
  if (!Array.isArray(config.sigungu_dict) || config.sigungu_dict.length < 229) throw new Error('MOTO_CONFIG_INVALID');
  if (!Array.isArray(config.input_size)
    || config.input_size[0] !== MOTO_REC_WIDTH || config.input_size[1] !== MOTO_REC_HEIGHT) {
    throw new Error('MOTO_CONFIG_INVALID');
  }
  const { mean, std } = config.normalize ?? {};
  if (!Array.isArray(mean) || mean.length !== 3 || !Array.isArray(std) || std.length !== 3
    || ![...mean, ...std].every(v => Number.isFinite(v) && v > 0)) {
    throw new Error('MOTO_CONFIG_INVALID');
  }
  return config;
}

export async function loadMotoConfig(runtime) {
  if (!runtime || typeof runtime.loadSameOriginBytes !== 'function') {
    throw new Error('MOTO_RUNTIME_INVALID');
  }
  if (configCache.has(runtime)) return configCache.get(runtime);
  const pending = (async () => {
    const bytes = await runtime.loadSameOriginBytes(MOTO_CONFIG_PATH);
    const config = JSON.parse(new TextDecoder().decode(bytes));
    return validateMotoConfig(config);
  })().catch(error => {
    configCache.delete(runtime);
    throw error;
  });
  configCache.set(runtime, pending);
  return pending;
}

export function rgbaToMotoRecTensor(
  rgba,
  width = MOTO_REC_WIDTH,
  height = MOTO_REC_HEIGHT,
  normalize = DEFAULT_NORMALIZE,
) {
  const plane = width * height;
  const tensor = new Float32Array(3 * plane);
  const mean = normalize?.mean ?? DEFAULT_NORMALIZE.mean;
  const std = normalize?.std ?? DEFAULT_NORMALIZE.std;
  for (let i = 0; i < plane; i++) {
    const at = i * 4;
    for (let c = 0; c < 3; c++) {
      tensor[c * plane + i] = (rgba[at + c] / 255.0 - mean[c]) / std[c];
    }
  }
  return tensor;
}

export function levenshteinDistance(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  const rows = left.length + 1;
  const cols = right.length + 1;
  let prev = new Int32Array(cols);
  let curr = new Int32Array(cols);
  for (let j = 0; j < cols; j++) prev[j] = j;
  for (let i = 1; i < rows; i++) {
    curr[0] = i;
    for (let j = 1; j < cols; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[cols - 1];
}

export function snapSigungu(rawSigungu, sigunguDict) {
  if (typeof rawSigungu !== 'string' || !Array.isArray(sigunguDict)) return null;
  if (sigunguDict.includes(rawSigungu)) {
    return { sigungu: rawSigungu, distance: 0, snapped: false };
  }
  let best = null;
  let bestDist = Infinity;
  for (const entry of sigunguDict) {
    if (typeof entry !== 'string') continue;
    const distance = levenshteinDistance(rawSigungu, entry);
    if (distance < bestDist) {
      bestDist = distance;
      best = entry;
    }
  }
  if (!best || bestDist > 1) return null;
  return { sigungu: best, distance: bestDist, snapped: true };
}

export function postprocessMotoPlate(text, sigunguDict) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (MOTO_NEW_PLATE_REGEX.test(trimmed)) {
    return { plate: trimmed, format: 'moto_new', snapped: false, distance: 0 };
  }
  const match = MOTO_OLD_PLATE_REGEX.exec(trimmed);
  if (!match) return null;
  const [, rawSigungu, usage, digits] = match;
  const snapped = snapSigungu(rawSigungu, sigunguDict);
  if (!snapped) return null;
  return {
    plate: `${snapped.sigungu}${usage}${digits}`,
    format: 'moto_old',
    snapped: snapped.snapped,
    distance: snapped.distance,
  };
}

export function normalizeMotoPlate(text, sigunguDict) {
  return postprocessMotoPlate(text, sigunguDict)?.plate ?? null;
}

export function selectBestPlateCandidate(carCandidate, motoCandidate) {
  if (!carCandidate && !motoCandidate) return null;
  if (!carCandidate) return { ...motoCandidate, plateType: 'moto' };
  if (!motoCandidate) return { ...carCandidate, plateType: 'car' };
  const carMean = Number.isFinite(carCandidate.meanConf) ? carCandidate.meanConf : 0;
  const motoMean = Number.isFinite(motoCandidate.meanConf) ? motoCandidate.meanConf : 0;
  const motoWins = motoMean > carMean
    || (motoMean === carMean
      && (Number.isFinite(motoCandidate.minConf) ? motoCandidate.minConf : 0)
        > (Number.isFinite(carCandidate.minConf) ? carCandidate.minConf : 0));
  return motoWins
    ? { ...motoCandidate, plateType: 'moto' }
    : { ...carCandidate, plateType: 'car' };
}

function fallbackBboxCrop(rgba, srcW, srcH, detection) {
  const left = clamp(Math.round(detection?.left ?? 0), 0, Math.max(0, srcW - 1));
  const top = clamp(Math.round(detection?.top ?? 0), 0, Math.max(0, srcH - 1));
  const right = clamp(Math.ceil(detection?.right ?? srcW), left + 1, srcW);
  const bottom = clamp(Math.ceil(detection?.bottom ?? srcH), top + 1, srcH);
  const cropW = right - left;
  const cropH = bottom - top;
  const out = new Uint8ClampedArray(MOTO_REC_WIDTH * MOTO_REC_HEIGHT * 4);
  for (let y = 0; y < MOTO_REC_HEIGHT; y++) {
    const sy = clamp((y + 0.5) * cropH / MOTO_REC_HEIGHT - 0.5, 0, cropH - 1);
    const y0 = Math.floor(sy);
    const y1 = Math.min(cropH - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < MOTO_REC_WIDTH; x++) {
      const sx = clamp((x + 0.5) * cropW / MOTO_REC_WIDTH - 0.5, 0, cropW - 1);
      const x0 = Math.floor(sx);
      const x1 = Math.min(cropW - 1, x0 + 1);
      const fx = sx - x0;
      const at = (y * MOTO_REC_WIDTH + x) * 4;
      const p00 = ((top + y0) * srcW + left + x0) * 4;
      const p10 = ((top + y0) * srcW + left + x1) * 4;
      const p01 = ((top + y1) * srcW + left + x0) * 4;
      const p11 = ((top + y1) * srcW + left + x1) * 4;
      for (let c = 0; c < 4; c++) {
        out[at + c] = Math.round(
          (rgba[p00 + c] * (1 - fx) + rgba[p10 + c] * fx) * (1 - fy)
          + (rgba[p01 + c] * (1 - fx) + rgba[p11 + c] * fx) * fy,
        );
      }
    }
  }
  return { rgba: out, width: MOTO_REC_WIDTH, height: MOTO_REC_HEIGHT, usedKeypoints: false };
}

export async function recognizeMotoCrop(regionRgba, subW, subH, shiftedDetection, options = {}) {
  const {
    warpPlateCropRgba,
    ctcGreedyDecode,
    runtime,
    motoSession,
    config,
    motoExpandFactor = MOTO_KEYPOINT_EXPAND_FACTOR,
    shouldAbort = () => false,
  } = options;
  if (typeof warpPlateCropRgba !== 'function' || typeof ctcGreedyDecode !== 'function') {
    throw new Error('MOTO_DEPS_MISSING');
  }
  if (shouldAbort()) return null;
  const motoConfig = config ?? (runtime ? await loadMotoConfig(runtime) : null);
  if (!motoConfig) throw new Error('MOTO_CONFIG_MISSING');

  let warped = null;
  try {
    warped = warpPlateCropRgba(regionRgba, subW, subH, shiftedDetection, {
      is2Line: false,
      outWidth: MOTO_REC_WIDTH,
      outHeight: MOTO_REC_HEIGHT,
      expandFactor: motoExpandFactor ?? MOTO_KEYPOINT_EXPAND_FACTOR,
    });
  } catch {
    warped = null;
  }
  if (!warped || warped.width !== MOTO_REC_WIDTH || warped.height !== MOTO_REC_HEIGHT
    || !(warped.rgba instanceof Uint8ClampedArray)) {
    warped = fallbackBboxCrop(regionRgba, subW, subH, shiftedDetection);
  }

  const tensorData = rgbaToMotoRecTensor(
    warped.rgba,
    warped.width,
    warped.height,
    motoConfig.normalize,
  );
  const session = motoSession ?? (runtime ? await runtime.getOrCreateSession(MOTO_REC_MODEL_PATH) : null);
  if (!session) throw new Error('MOTO_SESSION_MISSING');
  const tensor = runtime?.createTensor
    ? runtime.createTensor('float32', tensorData, [1, 3, warped.height, warped.width])
    : { type: 'float32', data: tensorData, dims: [1, 3, warped.height, warped.width] };
  const out = await session.run({ input: tensor });
  if (shouldAbort()) return null;
  const rawLogits = out?.logits ?? Object.values(out ?? {})[0];
  const logits = rawLogits && typeof rawLogits === 'object' && 'data' in rawLogits ? rawLogits.data : rawLogits;
  const decoded = ctcGreedyDecode(logits, motoConfig.chars, motoConfig.ctc_blank_index ?? 0);
  const post = postprocessMotoPlate(decoded.text, motoConfig.sigungu_dict);
  if (!post) return null;
  return {
    plate: post.plate,
    rawText: decoded.text,
    format: post.format,
    snapped: post.snapped,
    distance: post.distance,
    meanConf: decoded.meanConf,
    minConf: decoded.minConf,
    plateType: 'moto',
  };
}
