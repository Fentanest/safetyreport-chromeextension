export const RELAY_VERSION = 1;

export const ALLOWED_RELAY_ORIGINS = Object.freeze(new Set([
  'https://safemap.worklazy.net',
  'https://safemap-dev.worklazy.net',
  'http://www.safetyreport.go.kr',
  'https://www.safetyreport.go.kr',
  'http://safetyreport.go.kr',
  'https://safetyreport.go.kr',
]));

export function isAllowedRelayOrigin(origin) {
  return typeof origin === 'string' && ALLOWED_RELAY_ORIGINS.has(origin);
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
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

function base64ToBytes(text) {
  const binary = globalThis.atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function relayOwnerId() {
  if (globalThis.crypto?.randomUUID) return `relay-${globalThis.crypto.randomUUID()}`;
  return `relay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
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

  const defaultOwnerId = relayOwnerId();
  let port = null;
  let portSeq = 0;
  const pendingPort = new Map();

  let inferFrame = null;
  let inferReadyPromise = null;
  let inferReadyResolve = null;
  let inferReadyReject = null;
  let inferReadyTimer = null;
  const inferRoutes = new Map();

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
    const code = error?.code || error?.message || 'REQUEST_FAILED';
    postToParent(origin, { type: `${type}_RESULT`, requestId, ok: false, error: code });
  };

  const removeInferRoute = record => {
    if (!record) return;
    for (const key of record.keys) {
      if (inferRoutes.get(key) === record) inferRoutes.delete(key);
    }
  };

  const registerInferRoute = (origin, requestId, jobId) => {
    const record = { origin, requestId, jobId, keys: [] };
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
    resetInferFrame();
    if (typeof reject === 'function') {
      const error = new Error('INFER_FRAME_UNAVAILABLE');
      error.code = 'INFER_FRAME_UNAVAILABLE';
      reject(error);
    }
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
    iframe.addEventListener('error', () => failInferFrame());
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
    if (data.type !== 'SR_INFER_VIDEO_RESULT' && data.type !== 'SR_INFER_VIDEO_FRAMES_RESULT') return;
    const requestId = data.requestId ?? null;
    const jobId = data.jobId ?? null;
    let record = null;
    if (jobId !== null) record = inferRoutes.get(`j:${String(jobId)}`) || null;
    if (!record && requestId !== null) record = inferRoutes.get(`r:${String(requestId)}`) || null;
    if (!record) return;
    if (!isAllowedRelayOrigin(record.origin)) {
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
    if (data.done === true || data.cancelled === true) removeInferRoute(record);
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
    if (typeof type !== 'string' || !type.startsWith('SR_')) return;

    if (type === 'SR_RELAY_PING') {
      postToParent(origin, { type: 'SR_RELAY_PONG', version: RELAY_VERSION, requestId });
      return;
    }

    if (type === 'SR_INFER_VIDEO_FRAMES') {
      const jobId = data.jobId ?? null;
      const record = registerInferRoute(origin, requestId, jobId);
      const failUnavailable = () => {
        removeInferRoute(record);
        postToParent(origin, {
          type: 'SR_INFER_VIDEO_RESULT',
          requestId,
          jobId,
          ok: false,
          done: true,
          errorCode: 'INFER_FRAME_UNAVAILABLE',
          results: [],
          tracks: [],
          resolvedOsd: null,
          elapsedMs: 0,
        });
      };
      try {
        const target = await ensureInferFrame();
        if (!target || !inferFrame || inferFrame.contentWindow !== target) {
          failUnavailable();
          return;
        }
        const transfer = collectFrameTransferables(data);
        try {
          target.postMessage({ ...data }, window.location.origin, transfer);
        } catch {
          failUnavailable();
        }
      } catch {
        failUnavailable();
      }
      return;
    }

    if (type === 'SR_INFER_CANCEL') {
      if (!inferFrame && !inferReadyPromise) return;
      try {
        const target = await ensureInferFrame();
        if (!target || !inferFrame || inferFrame.contentWindow !== target) return;
        target.postMessage({ ...data }, window.location.origin);
      } catch {
        // 추론 프레임이 준비되지 않으면 취소할 작업도 없다.
      }
      return;
    }

    try {
      if (type === 'SR_DR_STATUS') {
        const dataResult = await sendRuntimeMessage({ type: 'DR_STATUS' });
        postSuccess(origin, type, requestId, dataResult);
        return;
      }
      if (type === 'SR_DR_LEASE_ACQUIRE') {
        const result = await sendRuntimeMessage({
          type: 'DR_LEASE_ACQUIRE',
          ownerId: typeof data.ownerId === 'string' && data.ownerId ? data.ownerId : defaultOwnerId,
          tabId: Number.isInteger(data.tabId) ? data.tabId : null,
        });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_LEASE_RELEASE') {
        const result = await sendRuntimeMessage({
          type: 'DR_LEASE_RELEASE',
          ownerId: typeof data.ownerId === 'string' && data.ownerId ? data.ownerId : defaultOwnerId,
        });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_PLATE_DUPLICATE_COUNT') {
        const result = await sendRuntimeMessage({
          type: 'DR_PLATE_DUPLICATE_COUNT',
          plate: data.plate ?? data.query,
        });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_STORE_RPC') {
        const params = Array.isArray(data.args) ? data.args : data.params;
        const result = await storeRpc(data.method, params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_BEGIN') {
        const params = data.params && typeof data.params === 'object' ? data.params : {
          path: data.path,
          bytes: data.bytes,
          mimeType: data.mimeType,
          sha256: data.sha256,
          createdAtMs: data.createdAtMs,
        };
        const result = await storeRpc('beginBlobWrite', params);
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_CHUNK_WRITE') {
        const blobId = data.blobId;
        const index = data.index;
        const bytes = toBytes(data.data ?? data.bytes);
        const reply = await portRequest({
          op: 'writeChunk',
          blobId,
          index,
          dataBase64: bytesToBase64(bytes),
        });
        postSuccess(origin, type, requestId, { blobId, index, bytes: bytes.byteLength, ack: reply.ok === true });
        return;
      }
      if (type === 'SR_DR_BLOB_COMMIT') {
        const result = await storeRpc('commitBlobWrite', {
          blobId: data.blobId,
          sha256: data.sha256,
        });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_META') {
        const result = await storeRpc('getBlobMeta', { blobId: data.blobId });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_HAS_BINARY') {
        const result = await storeRpc('hasBlobBinary', { blobId: data.blobId });
        postSuccess(origin, type, requestId, result);
        return;
      }
      if (type === 'SR_DR_BLOB_READ_CHUNK') {
        const reply = await portRequest({
          op: 'readChunk',
          blobId: data.blobId,
          index: data.index,
        });
        if (!reply.dataBase64) {
          postSuccess(origin, type, requestId, null);
          return;
        }
        const bytes = base64ToBytes(reply.dataBase64);
        postSuccess(origin, type, requestId, bytes, [bytes.buffer]);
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
