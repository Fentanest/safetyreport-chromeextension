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

function initRelay() {
  if (window.__srRelayV1Active) return;
  window.__srRelayV1Active = true;

  const defaultOwnerId = relayOwnerId();
  let port = null;
  let portSeq = 0;
  const pendingPort = new Map();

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
