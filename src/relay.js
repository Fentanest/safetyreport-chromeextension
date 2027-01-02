export const RELAY_VERSION = 1;

export const ALLOWED_RELAY_ORIGINS = Object.freeze(new Set([
  'https://safemap.worklazy.net',
  'https://safemap-dev.worklazy.net',
]));

export const RELAY_ALLOWED_STORE_METHODS = Object.freeze(new Set([
  'beginBlobWrite',
  'commitBlobWrite',
  'abortBlobWrite',
  'saveShotGroup',
  'deleteQueuedShot',
  'reorderQueuedShots',
]));

export const RELAY_ERROR_CODES = Object.freeze(new Set([
  'FORBIDDEN_METHOD',
  'FORBIDDEN_ORIGIN',
  'INVALID_PAYLOAD',
  'INVALID_MIME',
  'SIZE_LIMIT_EXCEEDED',
  'STORE_QUOTA_EXCEEDED',
  'BLOB_ALREADY_READY',
  'BLOB_NOT_FOUND',
  'BLOB_INCOMPLETE',
  'SHOT_LOCKED',
  'SHOT_NOT_FOUND',
  'INFER_UNAVAILABLE',
  'INFER_CANCELLED',
  'INFER_FAILED',
  'UNKNOWN_MESSAGE',
  'INTERNAL_ERROR',
]));

const RELAY_ERROR_CODE_MAP = Object.freeze(Object.assign(Object.create(null), {
  SHOT_NOT_QUEUED: 'SHOT_LOCKED',
  INVALID_ARGUMENT: 'INVALID_PAYLOAD',
  INVALID_SHOT: 'INVALID_PAYLOAD',
  INVALID_BLOB: 'INVALID_PAYLOAD',
  INVALID_ATTACHMENT: 'INVALID_PAYLOAD',
  INVALID_JOURNAL: 'INVALID_PAYLOAD',
  INVALID_LEASE: 'INVALID_PAYLOAD',
  INVALID_QUERY: 'INVALID_PAYLOAD',
  UNSUPPORTED_MEDIA_TYPE: 'INVALID_MIME',
  UNSUPPORTED_MIME_TYPE: 'INVALID_MIME',
  PAYLOAD_TOO_LARGE: 'SIZE_LIMIT_EXCEEDED',
  BLOB_SIZE_EXCEEDED: 'SIZE_LIMIT_EXCEEDED',
  SHOT_TOTAL_SIZE_EXCEEDED: 'SIZE_LIMIT_EXCEEDED',
  STORAGE_QUOTA_EXCEEDED: 'STORE_QUOTA_EXCEEDED',
  STORE_TOTAL_SIZE_EXCEEDED: 'STORE_QUOTA_EXCEEDED',
  BLOB_NOT_READY: 'BLOB_INCOMPLETE',
  MISSING_CHUNK: 'BLOB_INCOMPLETE',
  CHUNK_SIZE_MISMATCH: 'BLOB_INCOMPLETE',
  SHA256_MISMATCH: 'BLOB_INCOMPLETE',
  FORBIDDEN: 'FORBIDDEN_METHOD',
  INFER_FRAME_UNAVAILABLE: 'INFER_UNAVAILABLE',
}));

export function mapRelayErrorCode(rawCode) {
  if (typeof rawCode !== 'string' || !rawCode) return 'INTERNAL_ERROR';
  if (RELAY_ERROR_CODES.has(rawCode)) return rawCode;
  return RELAY_ERROR_CODE_MAP[rawCode] || 'INTERNAL_ERROR';
}

export function sanitizeSaveShotGroupWireResult(raw) {
  const sourceShots = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray(raw.shots) ? raw.shots : []);
  const existingSkipped = !Array.isArray(raw) && raw && typeof raw === 'object' && Array.isArray(raw.skippedShotIds)
    ? raw.skippedShotIds
    : [];
  const queuedShots = [];
  const skippedShotIds = [];
  const seenSkipped = new Set();
  const addSkipped = id => {
    if (typeof id !== 'string' || !id || seenSkipped.has(id)) return;
    seenSkipped.add(id);
    skippedShotIds.push(id);
  };
  for (const id of existingSkipped) addSkipped(id);
  for (const item of sourceShots) {
    if (!item || typeof item !== 'object') continue;
    if (item.state === 'queued') {
      const copy = { ...item };
      if (Array.isArray(item.attachments)) {
        copy.attachments = item.attachments.map(att => (att && typeof att === 'object' ? { ...att } : att));
      }
      if (copy.sttemntNo !== undefined && copy.sttemntNo !== null) {
        copy.sttemntNo = null;
      }
      queuedShots.push(copy);
    } else {
      addSkipped(item.shotId);
    }
  }
  return {
    shots: queuedShots,
    savedCount: queuedShots.length,
    skippedShotIds,
  };
}

const FORBIDDEN_RELAY_TYPES = Object.freeze(new Set([
  'SR_DR_LEASE_ACQUIRE',
  'SR_DR_LEASE_RELEASE',
  'SR_DR_LEASE_VERIFY',
  'SR_DR_BLOB_READ_CHUNK',
  'SR_DR_BLOB_META',
  'SR_DR_BLOB_HAS_BINARY',
]));

const LOCAL_RELAY_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::([1-9]\d{0,4}))?$/;

export function isAllowedRelayOrigin(origin) {
  if (typeof origin !== 'string') return false;
  if (ALLOWED_RELAY_ORIGINS.has(origin)) return true;
  const match = LOCAL_RELAY_ORIGIN_RE.exec(origin);
  if (!match) return false;
  if (match[1] === undefined) return true;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function forbiddenMethodError() {
  const error = new Error('FORBIDDEN_METHOD');
  error.code = 'FORBIDDEN_METHOD';
  return error;
}

function base64ToBytes(text) {
  if (typeof text !== 'string') throw new Error('INVALID_ARGUMENT');
  let binary;
  try {
    binary = globalThis.atob(text);
  } catch {
    throw new Error('INVALID_ARGUMENT');
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!Number.isInteger(item) || item < 0 || item > 255) throw new Error('INVALID_ARGUMENT');
    }
    return Uint8Array.from(value);
  }
  if (typeof value === 'string') return base64ToBytes(value);
  throw new Error('INVALID_ARGUMENT');
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    binary += String.fromCharCode.apply(null, chunk);
  }
  return globalThis.btoa(binary);
}

const INFER_FRAME_TIMEOUT_MS = 15000;

function addTransferableBuffer(target, value) {
  if (value === null || value === undefined) return;
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > 0) target.add(value);
    return;
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
    const buffer = value.buffer;
    if (buffer instanceof ArrayBuffer && value.byteLength > 0
      && value.byteOffset === 0 && value.byteLength === buffer.byteLength) {
      target.add(buffer);
    }
  }
}

function collectFrameTransferables(data) {
  const transferables = new Set();
  const frames = Array.isArray(data?.frames) ? data.frames : [];
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    if (typeof ImageBitmap !== 'undefined' && frame.bitmap instanceof ImageBitmap) {
      transferables.add(frame.bitmap);
    }
    addTransferableBuffer(transferables, frame.buffer);
    addTransferableBuffer(transferables, frame.data);
    addTransferableBuffer(transferables, frame.arrayBuffer);
    addTransferableBuffer(transferables, frame.bytes);
    addTransferableBuffer(transferables, frame.rgba);
  }
  return [...transferables];
}

function collectResultTransferables(data) {
  const transferables = new Set();
  const visited = new WeakSet();
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (value instanceof ArrayBuffer) {
      if (value.byteLength > 0) transferables.add(value);
      return;
    }
    if (typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap) {
      transferables.add(value);
      return;
    }
    if (ArrayBuffer.isView(value)) {
      addTransferableBuffer(transferables, value);
      return;
    }
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    for (const key of Object.keys(value)) visit(value[key]);
  };
  visit(data);
  return [...transferables];
}

function initRelay() {
  if (window.__srRelayV1Active) return;
  window.__srRelayV1Active = true;

  let port = null;
  let portSeq = 0;
  const pendingPort = new Map();

  let inferFrame = null;
  let inferReadyPromise = null;
  let inferReadyResolve = null;
  let inferReadyReject = null;
  let inferReadyTimer = null;
  let inferPingSeq = 0;
  const inferRoutes = new Map();
  const inferPingRoutes = new Map();

  const postToParent = (origin, payload, transfer = []) => {
    if (!isAllowedRelayOrigin(origin)) return;
    const parent = window.parent;
    if (!parent || typeof parent.postMessage !== 'function') return;
    if (transfer && transfer.length > 0) parent.postMessage(payload, origin, transfer);
    else parent.postMessage(payload, origin);
  };

  const sendRuntimeMessage = payload => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    try {
      chrome.runtime.sendMessage(payload, response => {
        const lastError = chrome.runtime.lastError;
        if (lastError || !response) {
          finish(reject, new Error('EXTENSION_UNAVAILABLE'));
          return;
        }
        if (response.error) {
          const error = new Error(response.error);
          error.code = response.error;
          finish(reject, error);
          return;
        }
        finish(resolve, response.data);
      });
    } catch {
      finish(reject, new Error('EXTENSION_UNAVAILABLE'));
    }
  });

  const rejectPendingPort = error => {
    for (const pending of pendingPort.values()) pending.reject(error);
    pendingPort.clear();
  };

  const ensurePort = () => {
    if (port) return port;
    let connected;
    try {
      connected = chrome.runtime.connect({ name: 'sr-dr-blob-stream' });
    } catch {
      throw new Error('EXTENSION_UNAVAILABLE');
    }
    port = connected;
    port.onMessage.addListener(message => {
      if (!message || typeof message.id !== 'number') return;
      const pending = pendingPort.get(message.id);
      if (!pending) return;
      pendingPort.delete(message.id);
      if (message.ok) pending.resolve(message);
      else {
        const error = new Error(message.error || 'REQUEST_FAILED');
        error.code = message.error || 'REQUEST_FAILED';
        pending.reject(error);
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      rejectPendingPort(new Error('EXTENSION_UNAVAILABLE'));
    });
    return port;
  };

  const portRequest = payload => new Promise((resolve, reject) => {
    let connected;
    try {
      connected = ensurePort();
    } catch (error) {
      reject(error);
      return;
    }
    const id = ++portSeq;
    pendingPort.set(id, { resolve, reject });
    try {
      connected.postMessage({ id, ...payload });
    } catch {
      pendingPort.delete(id);
      reject(new Error('EXTENSION_UNAVAILABLE'));
    }
  });

  const postSuccess = (origin, type, requestId, data, transfer = []) => {
    postToParent(origin, { type: `${type}_RESULT`, requestId, ok: true, data }, transfer);
  };

  const postError = (origin, type, requestId, error) => {
    const rawCode = error?.code || error?.message || 'REQUEST_FAILED';
    postToParent(origin, {
      type: `${type}_RESULT`,
      requestId,
      ok: false,
      error: rawCode,
      errorCode: mapRelayErrorCode(rawCode),
    });
  };

  const removeInferRoute = record => {
    if (!record) return;
    for (const key of record.keys) {
      if (inferRoutes.get(key) === record) inferRoutes.delete(key);
    }
  };

  const registerInferRoute = (origin, requestId, jobId) => {
    const record = { origin, requestId, jobId, keys: [], settled: false };
    if (requestId !== null && requestId !== undefined) {
      const key = `r:${String(requestId)}`;
      record.keys.push(key);
      inferRoutes.set(key, record);
    }
    if (jobId !== null && jobId !== undefined) {
      const key = `j:${String(jobId)}`;
      if (!record.keys.includes(key)) {
        record.keys.push(key);
        inferRoutes.set(key, record);
      }
    }
    return record;
  };

  const clearMatchingInferRoutes = (cancelRequestId, cancelJobId) => {
    const hasRequestId = cancelRequestId !== null && cancelRequestId !== undefined;
    const hasJobId = cancelJobId !== null && cancelJobId !== undefined;
    if (!hasRequestId && !hasJobId) {
      for (const record of new Set(inferRoutes.values())) {
        record.settled = true;
      }
      inferRoutes.clear();
      return;
    }
    const reqKey = hasRequestId ? String(cancelRequestId) : null;
    const jobKey = hasJobId ? String(cancelJobId) : null;
    const matched = new Set();
    if (reqKey !== null) {
      const byReq = inferRoutes.get(`r:${reqKey}`);
      if (byReq) matched.add(byReq);
    }
    if (jobKey !== null) {
      const byJob = inferRoutes.get(`j:${jobKey}`);
      if (byJob) matched.add(byJob);
    }
    for (const record of inferRoutes.values()) {
      if (reqKey !== null && record.requestId !== null && record.requestId !== undefined
        && String(record.requestId) === reqKey) {
        matched.add(record);
      }
      if (jobKey !== null && record.jobId !== null && record.jobId !== undefined
        && String(record.jobId) === jobKey) {
        matched.add(record);
      }
    }
    for (const record of matched) {
      record.settled = true;
      removeInferRoute(record);
    }
  };

  const failVideoRoute = record => {
    if (!record || record.settled) return;
    record.settled = true;
    removeInferRoute(record);
    postToParent(record.origin, {
      type: 'SR_INFER_VIDEO_RESULT',
      requestId: record.requestId,
      jobId: record.jobId,
      ok: false,
      done: true,
      errorCode: 'INFER_FRAME_UNAVAILABLE',
      results: [],
      tracks: [],
      resolvedOsd: null,
      elapsedMs: 0,
    });
  };

  const registerInferPingRoute = (origin, requestId) => {
    const originalRequestId = requestId ?? null;
    const rawKey = originalRequestId !== null ? String(originalRequestId) : '';
    const pingKey = rawKey && !inferPingRoutes.has(rawKey)
      ? rawKey
      : `sr-infer-ping-${++inferPingSeq}`;
    const record = { origin, originalRequestId, pingKey, settled: false };
    inferPingRoutes.set(pingKey, record);
    return record;
  };

  const removeInferPingRoute = record => {
    if (!record) return;
    if (inferPingRoutes.get(record.pingKey) === record) {
      inferPingRoutes.delete(record.pingKey);
    }
  };

  const failPingRoute = record => {
    if (!record || record.settled) return;
    record.settled = true;
    removeInferPingRoute(record);
    postToParent(record.origin, {
      type: 'SR_INFER_PONG',
      requestId: record.originalRequestId,
      ok: false,
      wasmReady: false,
      errorCode: 'INFER_FRAME_UNAVAILABLE',
    });
  };

  const resetInferFrame = () => {
    if (inferReadyTimer !== null) {
      clearTimeout(inferReadyTimer);
      inferReadyTimer = null;
    }
    const frame = inferFrame;
    inferFrame = null;
    inferReadyPromise = null;
    inferReadyResolve = null;
    inferReadyReject = null;
    if (frame) {
      try {
        frame.remove();
      } catch {
        // 문서에서 이미 빠졌으면 더 지울 것이 없다.
      }
    }
  };

  const failInferFrame = () => {
    const reject = inferReadyReject;
    const pendingVideoRoutes = [...new Set(inferRoutes.values())];
    const pendingPingRoutes = [...inferPingRoutes.values()];
    inferRoutes.clear();
    inferPingRoutes.clear();
    resetInferFrame();
    if (typeof reject === 'function') {
      const error = new Error('INFER_FRAME_UNAVAILABLE');
      error.code = 'INFER_FRAME_UNAVAILABLE';
      reject(error);
    }
    for (const record of pendingVideoRoutes) failVideoRoute(record);
    for (const record of pendingPingRoutes) failPingRoute(record);
  };

  const ensureInferFrame = () => {
    if (inferFrame && inferReadyPromise) return inferReadyPromise;
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      const error = new Error('INFER_FRAME_UNAVAILABLE');
      error.code = 'INFER_FRAME_UNAVAILABLE';
      return Promise.reject(error);
    }
    let inferUrl = 'infer.html';
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
        const resolved = chrome.runtime.getURL('infer.html');
        if (typeof resolved === 'string' && resolved) inferUrl = resolved;
      }
    } catch {
      // 확장 런타임 주소를 만들 수 없으면 상대 경로로 시도한다.
    }
    const iframe = document.createElement('iframe');
    iframe.setAttribute('src', inferUrl);
    iframe.setAttribute('data-sr-infer-frame', '1');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.display = 'none';
    const readyPromise = new Promise((resolve, reject) => {
      inferReadyResolve = resolve;
      inferReadyReject = reject;
    });
    readyPromise.catch(() => {});
    inferFrame = iframe;
    inferReadyPromise = readyPromise;
    inferReadyTimer = setTimeout(() => {
      inferReadyTimer = null;
      failInferFrame();
    }, INFER_FRAME_TIMEOUT_MS);
    iframe.addEventListener('error', () => {
      if (inferFrame === iframe) failInferFrame();
    });
    const host = document.body || document.documentElement;
    if (!host) {
      failInferFrame();
      return readyPromise;
    }
    host.appendChild(iframe);
    return readyPromise;
  };

  const markInferFrameReady = () => {
    if (inferReadyTimer !== null) {
      clearTimeout(inferReadyTimer);
      inferReadyTimer = null;
    }
    const resolve = inferReadyResolve;
    inferReadyResolve = null;
    inferReadyReject = null;
    if (typeof resolve === 'function') resolve(inferFrame?.contentWindow || null);
  };

  const handleInferMessage = event => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'SR_INFER_READY') {
      markInferFrameReady();
      return;
    }
    if (data.type === 'SR_INFER_PONG') {
      if (data.requestId === null || data.requestId === undefined) return;
      const key = String(data.requestId);
      const record = inferPingRoutes.get(key) || null;
      if (!record) return;
      inferPingRoutes.delete(key);
      record.settled = true;
      if (!isAllowedRelayOrigin(record.origin)) return;
      postToParent(record.origin, { ...data, requestId: record.originalRequestId });
      return;
    }
    if (data.type !== 'SR_INFER_VIDEO_RESULT' && data.type !== 'SR_INFER_VIDEO_FRAMES_RESULT') return;
    const requestId = data.requestId ?? null;
    const jobId = data.jobId ?? null;
    let record = null;
    if (requestId !== null) record = inferRoutes.get(`r:${String(requestId)}`) || null;
    if (!record && jobId !== null) record = inferRoutes.get(`j:${String(jobId)}`) || null;
    if (!record) return;
    if (!isAllowedRelayOrigin(record.origin)) {
      record.settled = true;
      removeInferRoute(record);
      return;
    }
    const transfer = collectResultTransferables(data);
    try {
      postToParent(record.origin, data, transfer);
    } catch {
      try {
        postToParent(record.origin, data);
      } catch {
        // 결과를 전달할 수 없으면 더 시도하지 않는다.
      }
    }
    if (data.done === true || data.cancelled === true) {
      record.settled = true;
      removeInferRoute(record);
    }
  };

  const storeRpc = async (method, params) => {
    const payload = { type: 'DR_STORE_RPC', method };
    if (Array.isArray(params)) payload.args = params;
    else if (params !== undefined) payload.params = params;
    return sendRuntimeMessage(payload);
  };

  const handleRequest = async (origin, data) => {
    const type = data.type;
    const requestId = data.requestId ?? null;
    if (typeof type !== 'string' || (!type.startsWith('SR_') && type !== 'OPEN_PORTAL_TAB')) return;

    if (type === 'SR_RELAY_PING') {
      postToParent(origin, { type: 'SR_RELAY_PONG', version: RELAY_VERSION, requestId });
      return;
    }

    if (type === 'SR_INFER_PING') {
      const record = registerInferPingRoute(origin, requestId);
      try {
        const target = await ensureInferFrame();
        if (!target || !inferFrame || inferFrame.contentWindow !== target) {
          failPingRoute(record);
          return;
        }
        try {
          target.postMessage({ ...data, type: 'SR_INFER_PING', requestId: record.pingKey }, window.location.origin);
        } catch {
          failPingRoute(record);
        }
      } catch {
        failPingRoute(record);
      }
      return;
    }

    if (type === 'SR_INFER_VIDEO_FRAMES') {
      const jobId = data.jobId ?? null;
      const record = registerInferRoute(origin, requestId, jobId);
      try {
        const target = await ensureInferFrame();
        if (!target || !inferFrame || inferFrame.contentWindow !== target) {
          failVideoRoute(record);
          return;
        }
        const transfer = collectFrameTransferables(data);
        try {
          target.postMessage({ ...data }, window.location.origin, transfer);
        } catch {
          failVideoRoute(record);
        }
      } catch {
        failVideoRoute(record);
      }
      return;
    }

    if (type === 'SR_INFER_CANCEL') {
      const jobId = data.jobId ?? null;
      if (!inferFrame && !inferReadyPromise) {
        clearMatchingInferRoutes(requestId, jobId);
        return;
      }
      try {
        const target = await ensureInferFrame();
        if (!target || !inferFrame || inferFrame.contentWindow !== target) {
          clearMatchingInferRoutes(requestId, jobId);
          return;
        }
        target.postMessage({ ...data }, window.location.origin);
      } catch {
        clearMatchingInferRoutes(requestId, jobId);
      }
      return;
    }

    try {
      if (FORBIDDEN_RELAY_TYPES.has(type)) {
        throw forbiddenMethodError();
      }
      if (type === 'SR_DR_STATUS') {
        const dataResult = await sendRuntimeMessage({ type: 'DR_STATUS' });
        postSuccess(origin, type, requestId, dataResult);
        return;
      }
      if (type === 'SR_DR_PLATE_DUPLICATE_COUNT' || type === 'SR_QUERY_PLATE_DUPLICATE') {
        const result = await sendRuntimeMessage({
          type: 'DR_PLATE_DUPLICATE_COUNT',
          plate: data.plate ?? data.query,
        });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'OPEN_PORTAL_TAB' || type === 'SR_OPEN_PORTAL_TAB' || type === 'SR_DR_OPEN_PORTAL_TAB') {
        const result = await sendRuntimeMessage({ type: 'DR_OPEN_PORTAL_TAB' });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_STORE_RPC') {
        if (typeof data.method !== 'string' || !RELAY_ALLOWED_STORE_METHODS.has(data.method)) {
          throw forbiddenMethodError();
        }
        const params = Array.isArray(data.args) ? data.args : data.params;
        const rawResult = await storeRpc(data.method, params);
        const result = data.method === 'saveShotGroup'
          ? sanitizeSaveShotGroupWireResult(rawResult)
          : rawResult;
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_BEGIN') {
        const source = data.params && typeof data.params === 'object' ? data.params : data;
        const params = {
          blobId: source.blobId ?? data.blobId,
          path: source.path ?? data.path,
          bytes: source.bytes ?? data.bytes,
          totalBytes: source.totalBytes ?? data.totalBytes,
          mimeType: source.mimeType ?? data.mimeType,
          sha256: source.sha256 ?? data.sha256,
          createdAtMs: source.createdAtMs ?? data.createdAtMs,
        };
        const result = await storeRpc('beginBlobWrite', params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_CHUNK_WRITE') {
        const blobId = data.blobId;
        const index = data.index ?? data.chunkIndex;
        const hasRawData = data.data !== undefined || data.bytes !== undefined;
        const rawValue = data.data !== undefined
          ? data.data
          : (data.bytes !== undefined ? data.bytes : data.dataBase64);
        const bytes = toBytes(rawValue);
        const dataBase64 = !hasRawData && typeof data.dataBase64 === 'string'
          ? data.dataBase64
          : bytesToBase64(bytes);
        const reply = await portRequest({
          op: 'writeChunk',
          blobId,
          index,
          dataBase64,
        });
        postSuccess(origin, type, requestId, { blobId, index, bytes: bytes.byteLength, ack: reply.ok === true });
        return;
      }
      if (type === 'SR_DR_BLOB_COMMIT') {
        const params = data.params && typeof data.params === 'object' ? data.params : {
          blobId: data.blobId,
          sha256: data.sha256,
        };
        const result = await storeRpc('commitBlobWrite', params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_ABORT') {
        const params = data.params && typeof data.params === 'object' ? data.params : {
          blobId: data.blobId,
        };
        const result = await storeRpc('abortBlobWrite', params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_DELETE_QUEUED_SHOT') {
        const params = data.params && typeof data.params === 'object' ? data.params : {
          shotId: data.shotId,
        };
        const result = await storeRpc('deleteQueuedShot', params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_REORDER_QUEUED_SHOTS') {
        const params = data.params && typeof data.params === 'object' ? data.params : {
          shotIds: data.shotIds,
        };
        const result = await storeRpc('reorderQueuedShots', params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      postError(origin, type, requestId, new Error('UNKNOWN_MESSAGE'));
    } catch (error) {
      postError(origin, type, requestId, error);
    }
  };

  window.addEventListener('message', event => {
    const childWindow = inferFrame?.contentWindow || null;
    if (childWindow && event.source === childWindow && event.origin === window.location.origin) {
      handleInferMessage(event);
      return;
    }
    if (event.source !== window.parent) return;
    if (!isAllowedRelayOrigin(event.origin)) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    void handleRequest(event.origin, data);
  });

  const announceReady = () => {
    if (window.parent === window) return;
    let referrerOrigin = null;
    try {
      if (document.referrer) referrerOrigin = new URL(document.referrer).origin;
    } catch {
      referrerOrigin = null;
    }
    if (!isAllowedRelayOrigin(referrerOrigin)) return;
    postToParent(referrerOrigin, { type: 'SR_RELAY_READY', version: RELAY_VERSION });
  };
  announceReady();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') initRelay();
