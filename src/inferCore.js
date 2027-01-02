// 첨부된 사진을 한 장씩 읽어 촬영 시각과 위치를 뽑아내는 순수 분석 인터페이스입니다.
import { parseExif } from './exifParser.js';
import ortRuntime from './ortRuntime.js';
import { detectPlateObservationsInBitmap } from './platePipeline.js';
import { detectOsdInBitmap } from './osdPipeline.js';
import { clusterVehicleTracks, resolveOsdConsensus } from './videoPlates.js';

const READ_LIMIT = 262144;

const PORTAL_ORIGIN = /^https?:\/\/(?:www\.)?safetyreport\.go\.kr$/;
const STUDIO_ORIGINS = new Set([
  'https://safemap.worklazy.net',
  'https://safemap-dev.worklazy.net',
]);
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-z0-9-]+$/i;

export function isAllowedInferOrigin(origin, selfOrigin) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  if (PORTAL_ORIGIN.test(origin)) return true;
  if (STUDIO_ORIGINS.has(origin)) return true;
  if (typeof selfOrigin === 'string'
    && EXTENSION_ORIGIN.test(selfOrigin)
    && EXTENSION_ORIGIN.test(origin)
    && origin === selfOrigin) return true;
  return false;
}

export async function analyzeFiles(files, options = {}) {
  const list = Array.isArray(files) ? files : [];
  const perFileResults = [];
  const attachOnlyFiles = [];
  let datetime = null;
  let location = null;

  for (let index = 0; index < list.length; index++) {
    const file = list[index];
    let parsed;
    try {
      const buf = file.slice
        ? await file.slice(0, READ_LIMIT).arrayBuffer()
        : await file.arrayBuffer();
      parsed = parseExif(buf, { fileName: file.name, mimeType: file.type, nowMs: options.nowMs });
    } catch {
      parsed = parseExif(new ArrayBuffer(0), { fileName: file?.name, mimeType: file?.type, nowMs: options.nowMs });
    }
    perFileResults.push({ index, name: file.name, ...parsed });
    if (parsed.supported === false) {
      attachOnlyFiles.push({
        index,
        name: file.name,
        format: parsed.format,
        reason: parsed.format === 'heic' ? 'UNSUPPORTED_IMAGE_FORMAT'
          : (parsed.format === 'video' ? 'VIDEO_ATTACH_ONLY' : 'UNSUPPORTED_FORMAT'),
      });
    }
    if (parsed.datetime && (datetime === null || parsed.datetime.timestampMs < datetime.timestampMs)) {
      datetime = { ...parsed.datetime, fileIndex: index, fileName: file.name };
    }
    if (!location && parsed.location) {
      location = { ...parsed.location, fileIndex: index, fileName: file.name };
    }
  }

  return {
    schemaVersion: 1,
    files: perFileResults,
    datetime,
    location,
    plateCandidates: [],
    cutCandidates: [],
    attachOnlyFiles,
  };
}

function clampNumber(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

function decodeBase64Bytes(base64) {
  const raw = String(base64);
  const commaIndex = raw.indexOf(',');
  const payload = (raw.startsWith('data:') && commaIndex >= 0 ? raw.slice(commaIndex + 1) : raw)
    .replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const binary = atob(payload);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(payload, 'base64'));
  throw new Error('BASE64_UNAVAILABLE');
}

function mimeFromDataBase64(frame) {
  if (typeof frame?.mime === 'string' && frame.mime) return frame.mime;
  if (typeof frame?.dataBase64 === 'string') {
    const match = /^data:([^;,]+)[;,]/.exec(frame.dataBase64);
    if (match) return match[1];
  }
  return 'image/png';
}

async function toBytes(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') return decodeBase64Bytes(value);
  if (typeof value.arrayBuffer === 'function') {
    return toBytes(await value.arrayBuffer());
  }
  return null;
}

async function resolveFrameBytes(frame) {
  if (!frame || typeof frame !== 'object') return null;
  if (frame.dataBase64) return decodeBase64Bytes(frame.dataBase64);
  if (frame.blob) return toBytes(frame.blob);
  if (frame.buffer) return toBytes(frame.buffer);
  if (frame.data) return toBytes(frame.data);
  if (frame.arrayBuffer) {
    if (typeof frame.arrayBuffer === 'function') return toBytes(await frame.arrayBuffer());
    return toBytes(frame.arrayBuffer);
  }
  if (frame.bytes) return toBytes(frame.bytes);
  return null;
}

async function defaultDecodeBytes(bytes, mime) {
  if (typeof globalThis.createImageBitmap !== 'function') {
    throw new Error('IMAGE_DECODE_UNAVAILABLE');
  }
  const blob = new Blob([bytes], { type: mime || 'image/png' });
  return globalThis.createImageBitmap(blob);
}

function makeRawRgbaBitmap(rgbaInput, width, height) {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (!(w > 0 && h > 0)) throw new Error('INVALID_FRAME_DIMENSIONS');
  let data;
  if (rgbaInput instanceof Uint8ClampedArray) {
    data = rgbaInput;
  } else if (rgbaInput instanceof ArrayBuffer) {
    data = new Uint8ClampedArray(rgbaInput);
  } else if (ArrayBuffer.isView(rgbaInput)) {
    data = new Uint8ClampedArray(rgbaInput.buffer, rgbaInput.byteOffset, rgbaInput.byteLength);
  } else if (Array.isArray(rgbaInput)) {
    data = Uint8ClampedArray.from(rgbaInput);
  } else {
    throw new Error('INVALID_FRAME_RGBA');
  }
  if (data.length < w * h * 4) throw new Error('INVALID_FRAME_RGBA');
  const read = (bitmap, sx, sy, sw, sh) => {
    const x = clampNumber(Math.round(sx), 0, w - 1);
    const y = clampNumber(Math.round(sy), 0, h - 1);
    const outW = clampNumber(Math.round(sw), 1, w - x);
    const outH = clampNumber(Math.round(sh), 1, h - y);
    const out = new Uint8ClampedArray(outW * outH * 4);
    for (let row = 0; row < outH; row++) {
      const from = ((y + row) * w + x) * 4;
      out.set(data.subarray(from, from + outW * 4), row * outW * 4);
    }
    return out;
  };
  return { width: w, height: h, read };
}

async function resolveFrameBitmap(frame, deps) {
  if (frame?.bitmap && typeof frame.bitmap === 'object'
    && Number.isFinite(frame.bitmap.width) && Number.isFinite(frame.bitmap.height)
    && frame.bitmap.width > 0 && frame.bitmap.height > 0) {
    return { bitmap: frame.bitmap, owned: false, readRgba: deps.readBitmapRgba };
  }
  if (frame?.rgba && Number.isFinite(frame.width) && Number.isFinite(frame.height)) {
    const raw = makeRawRgbaBitmap(frame.rgba, frame.width, frame.height);
    const fakeBitmap = {
      width: raw.width,
      height: raw.height,
      close() {},
    };
    return {
      bitmap: fakeBitmap,
      owned: true,
      readRgba: (bitmap, sx, sy, sw, sh) => raw.read(bitmap, sx, sy, sw, sh),
    };
  }
  const bytes = await resolveFrameBytes(frame);
  if (!bytes) return { bitmap: null, owned: false, readRgba: deps.readBitmapRgba };
  const decode = typeof deps.decodeImage === 'function'
    ? deps.decodeImage
    : value => defaultDecodeBytes(value, mimeFromDataBase64(frame));
  const decoded = await decode(bytes, frame);
  if (!decoded || !Number.isFinite(decoded.width) || !Number.isFinite(decoded.height)
    || decoded.width <= 0 || decoded.height <= 0) {
    return { bitmap: null, owned: false, readRgba: deps.readBitmapRgba };
  }
  return { bitmap: decoded, owned: true, readRgba: deps.readBitmapRgba };
}

function normalizeObservationBox(observation) {
  const box = observation?.box;
  if (box && typeof box === 'object') {
    const x = Number.isFinite(box.x) ? box.x : 0;
    const y = Number.isFinite(box.y) ? box.y : 0;
    const width = Number.isFinite(box.width) ? box.width : 0;
    const height = Number.isFinite(box.height) ? box.height : 0;
    return { x, y, width: Math.max(0, width), height: Math.max(0, height) };
  }
  const left = Number.isFinite(observation?.left) ? observation.left : 0;
  const top = Number.isFinite(observation?.top) ? observation.top : 0;
  const right = Number.isFinite(observation?.right) ? observation.right : left;
  const bottom = Number.isFinite(observation?.bottom) ? observation.bottom : top;
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function frameTimeMs(frame) {
  if (Number.isFinite(frame?.tMs)) return frame.tMs;
  if (Number.isFinite(frame?.timeMs)) return frame.timeMs;
  return 0;
}

export async function inferVideoFramesBatch(request = {}, deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const onProgress = typeof deps.onProgress === 'function' ? deps.onProgress : () => {};
  const shouldAbort = typeof deps.shouldAbort === 'function' ? deps.shouldAbort : () => false;
  const detectPlates = typeof deps.detectPlates === 'function'
    ? deps.detectPlates
    : detectPlateObservationsInBitmap;
  const detectOsd = typeof deps.detectOsd === 'function'
    ? deps.detectOsd
    : detectOsdInBitmap;
  const clusterTracks = typeof deps.clusterTracks === 'function'
    ? deps.clusterTracks
    : clusterVehicleTracks;
  const resolveOsd = typeof deps.resolveOsd === 'function'
    ? deps.resolveOsd
    : resolveOsdConsensus;
  const runtime = deps.ortRuntime ?? ortRuntime;
  const startedAt = now();
  const requestId = request?.requestId ?? null;
  const jobId = request?.jobId ?? null;
  const mode = request?.mode === 'plates' || request?.mode === 'osd' ? request.mode : 'both';
  const rawFrames = Array.isArray(request?.frames) ? request.frames : [];

  const cancelPayload = () => ({
    type: 'SR_INFER_VIDEO_RESULT',
    requestId,
    jobId,
    ok: false,
    done: true,
    cancelled: true,
    errorCode: 'CANCELLED',
    results: [],
    tracks: [],
    resolvedOsd: null,
    elapsedMs: Math.max(0, Math.round(now() - startedAt)),
  });

  if (shouldAbort()) {
    const cancelled = cancelPayload();
    onProgress(cancelled);
    return cancelled;
  }

  const frames = rawFrames.map((frame, index) => {
    const tMs = Math.max(0, Math.round(frameTimeMs(frame)));
    const rawFrameIndex = Number.isFinite(frame?.frameIndex) ? frame.frameIndex : index;
    const frameIndex = Math.max(0, Math.round(rawFrameIndex));
    const frameIdRaw = frame?.frameId;
    const frameId = frameIdRaw !== undefined && frameIdRaw !== null && String(frameIdRaw).length > 0
      ? String(frameIdRaw)
      : String(frameIndex);
    return { frame, index, frameIndex, frameId, tMs };
  });

  if (frames.length === 0) {
    const empty = {
      type: 'SR_INFER_VIDEO_RESULT',
      requestId,
      jobId,
      ok: false,
      done: true,
      errorCode: 'NO_FRAMES',
      results: [],
      tracks: [],
      resolvedOsd: null,
      elapsedMs: Math.max(0, Math.round(now() - startedAt)),
    };
    onProgress(empty);
    return empty;
  }

  let priorityTMs = Number.isFinite(request?.priorityTMs) ? request.priorityTMs : null;
  if (priorityTMs === null) {
    const reference = rawFrames.find(frame => frame?.isReference === true);
    if (reference) priorityTMs = frameTimeMs(reference);
  }
  if (priorityTMs === null) {
    const times = frames.map(entry => entry.tMs).sort((a, b) => a - b);
    priorityTMs = times[Math.floor((times.length - 1) / 2)];
  }

  const ordered = [...frames].sort((a, b) =>
    (Math.abs(a.tMs - priorityTMs) - Math.abs(b.tMs - priorityTMs)) || (a.index - b.index));

  const results = [];
  const observations = [];
  const osdFrames = [];
  let lastPayload = null;

  for (let position = 0; position < ordered.length; position++) {
    if (shouldAbort()) {
      const cancelled = cancelPayload();
      onProgress(cancelled);
      return cancelled;
    }
    const entry = ordered[position];
    const frame = entry.frame || {};
    let resolved = { bitmap: null, owned: false, readRgba: deps.readBitmapRgba };
    try {
      resolved = await resolveFrameBitmap(frame, deps);
      if (shouldAbort()) {
        const cancelled = cancelPayload();
        onProgress(cancelled);
        return cancelled;
      }
      const plates = [];
      let osdResult = { normTime: null, lat: null, lon: null, rejectedReason: null };
      if (resolved.bitmap && (mode === 'plates' || mode === 'both')) {
        const plateObservations = await detectPlates(resolved.bitmap, {
          ortRuntime: runtime,
          readBitmapRgba: resolved.readRgba,
          shouldAbort,
          frameIndex: entry.frameIndex,
        });
        if (shouldAbort()) {
          const cancelled = cancelPayload();
          onProgress(cancelled);
          return cancelled;
        }
        for (const observation of plateObservations ?? []) {
          if (!observation) continue;
          const augmented = {
            ...observation,
            frameId: entry.frameId,
            frameIndex: entry.frameIndex,
            tMs: entry.tMs,
            timeMs: entry.tMs,
          };
          observations.push(augmented);
          const confidenceValue = Number.isFinite(observation.meanConf)
            ? observation.meanConf
            : (Number.isFinite(observation.detScore) ? observation.detScore : 0);
          plates.push({
            text: String(observation.plate ?? observation.rawText ?? ''),
            confidence: clampNumber(confidenceValue, 0, 1),
            box: normalizeObservationBox(observation),
            vehicleKind: observation.plateType === 'moto' || observation.vehicleKind === 'moto'
              ? 'moto'
              : 'car',
          });
        }
      }
      if (resolved.bitmap && (mode === 'osd' || mode === 'both')) {
        const osd = await detectOsd(resolved.bitmap, {
          ortRuntime: runtime,
          readBitmapRgba: resolved.readRgba,
          shouldAbort,
        });
        if (shouldAbort()) {
          const cancelled = cancelPayload();
          onProgress(cancelled);
          return cancelled;
        }
        const safe = osd ?? {};
        const lat = Number.isFinite(safe.lat) ? safe.lat : null;
        const lon = Number.isFinite(safe.lon) ? safe.lon : null;
        osdResult = {
          normTime: typeof safe.normTime === 'string' ? safe.normTime : null,
          lat,
          lon,
          rejectedReason: typeof safe.rejectedReason === 'string' ? safe.rejectedReason : null,
        };
        osdFrames.push({
          frameId: entry.frameId,
          frameIndex: entry.frameIndex,
          tMs: entry.tMs,
          timeMs: entry.tMs,
          normTime: osdResult.normTime,
          lat,
          lon,
          confidence: Number.isFinite(safe.confidence) ? safe.confidence : null,
          rejectedReason: osdResult.rejectedReason,
          rejectedReasons: Array.isArray(safe.rejectedReasons) ? safe.rejectedReasons : [],
        });
      }
      results.push({
        frameId: entry.frameId,
        timeMs: entry.tMs,
        plates,
        osd: osdResult,
      });
    } catch {
      if (shouldAbort()) {
        const cancelled = cancelPayload();
        onProgress(cancelled);
        return cancelled;
      }
      results.push({
        frameId: entry.frameId,
        timeMs: entry.tMs,
        plates: [],
        osd: { normTime: null, lat: null, lon: null, rejectedReason: 'FRAME_INFERENCE_FAILED' },
      });
    } finally {
      if (resolved.owned) {
        try { resolved.bitmap?.close?.(); } catch { /* 닫기 실패는 무시한다. */ }
      }
    }

    if (shouldAbort()) {
      const cancelled = cancelPayload();
      onProgress(cancelled);
      return cancelled;
    }

    const processedFrames = results.length;
    const done = position === ordered.length - 1;
    let tracks = [];
    try {
      tracks = clusterTracks(observations, deps.clusterOptions ?? {});
    } catch {
      tracks = [];
    }
    let resolvedOsd = null;
    if (mode === 'osd' || mode === 'both') {
      try {
        const osdOptions = {};
        if (Number.isFinite(priorityTMs)) osdOptions.tEventMs = priorityTMs;
        resolvedOsd = resolveOsd(osdFrames, osdOptions);
      } catch {
        resolvedOsd = null;
      }
    }
    const payload = {
      type: 'SR_INFER_VIDEO_RESULT',
      requestId,
      jobId,
      ok: true,
      done,
      progress: processedFrames / ordered.length,
      processedFrames,
      totalFrames: ordered.length,
      latestFrame: results[results.length - 1],
      results: [...results],
      tracks,
      resolvedOsd,
      elapsedMs: Math.max(0, Math.round(now() - startedAt)),
      errorCode: null,
    };
    lastPayload = payload;
    onProgress(payload);
  }
  return lastPayload;
}
