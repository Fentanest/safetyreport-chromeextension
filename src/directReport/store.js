import {
  ALLOWED_MEDIA_MIMES,
  CHUNK_SIZE_BYTES,
  DB_NAME,
  DB_VERSION,
  MAX_IMAGE_BYTES,
  MAX_SHOT_TOTAL_BYTES,
  MAX_STORE_TOTAL_BYTES,
  MAX_VIDEO_BYTES,
  SHOT_STATES,
  sortShots,
  upgradeDirectReportDb,
  validateBlobMeta,
  validateJournalEntry,
  validateShot,
} from './schema.js';
import {
  applyShotStateTransitionInTx,
  runStartupCleanup as runCleanup,
} from './refcount.js';
import { isLeaseActive } from './lease.js';

const STORE_CONFIG = {
  blobs: { keyPath: 'blobId', autoIncrement: false },
  shots: { keyPath: 'shotId', autoIncrement: false },
  journal: { keyPath: 'id', autoIncrement: true },
  meta: { keyPath: 'key', autoIncrement: false },
};

const clone = value => (value === undefined ? undefined : structuredClone(value));

function toUint8Array(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new Error('INVALID_ARGUMENT');
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', bytes);
  return bytesToHex(digest);
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function makeMemoryStoreMap() {
  return {
    blobs: new Map(),
    shots: new Map(),
    journal: new Map(),
    meta: new Map(),
    nextJournalId: 1,
  };
}

function cloneMemoryState(source) {
  const target = { nextJournalId: source.nextJournalId };
  for (const name of Object.keys(STORE_CONFIG)) {
    target[name] = new Map();
    for (const [key, value] of source[name].entries()) target[name].set(key, clone(value));
  }
  return target;
}

function makeMemoryTx(working) {
  const storeMap = name => {
    if (!working[name]) throw new Error('INVALID_ARGUMENT');
    return working[name];
  };
  const assignKey = (name, value) => {
    const config = STORE_CONFIG[name];
    let key = value[config.keyPath];
    if ((key === undefined || key === null) && config.autoIncrement) {
      if (name === 'journal') key = working.nextJournalId++;
      value[config.keyPath] = key;
    }
    return key;
  };
  return {
    async get(name, key) {
      const value = storeMap(name).get(key);
      return value === undefined ? null : clone(value);
    },
    async getAll(name) {
      const values = [...storeMap(name).values()].map(clone);
      if (name === 'journal') values.sort((a, b) => a.id - b.id);
      return values;
    },
    async put(name, value) {
      const copy = clone(value);
      const key = assignKey(name, copy);
      if (key === undefined || key === null) throw new Error('INVALID_ARGUMENT');
      storeMap(name).set(key, copy);
      return key;
    },
    async add(name, value) {
      return this.put(name, value);
    },
    async delete(name, key) {
      storeMap(name).delete(key);
    },
    async clear(name) {
      storeMap(name).clear();
    },
  };
}

export function createMemoryDbDriver() {
  let state = makeMemoryStoreMap();
  let queue = Promise.resolve();
  const runExclusive = fn => {
    const result = queue.then(fn, fn);
    queue = result.then(() => {}, () => {});
    return result;
  };
  return {
    async open() {},
    async close() {},
    async transaction(storeNames, mode, fn) {
      if (typeof mode === 'function') {
        fn = mode;
        mode = 'readwrite';
      }
      return runExclusive(async () => {
        const working = cloneMemoryState(state);
        const tx = makeMemoryTx(working);
        const value = await fn(tx);
        if (mode === 'readwrite') state = working;
        return value;
      });
    },
    async get(name, key) {
      return this.transaction([name], 'read', tx => tx.get(name, key));
    },
    async getAll(name) {
      return this.transaction([name], 'read', tx => tx.getAll(name));
    },
    async put(name, value) {
      return this.transaction([name], 'readwrite', tx => tx.put(name, value));
    },
    async add(name, value) {
      return this.transaction([name], 'readwrite', tx => tx.add(name, value));
    },
    async delete(name, key) {
      return this.transaction([name], 'readwrite', tx => tx.delete(name, key));
    },
  };
}

export function createIndexedDbDriver(indexedDB, options = {}) {
  const name = options.name || DB_NAME;
  const version = options.version || DB_VERSION;
  let dbPromise = null;

  const openDb = () => {
    if (!indexedDB) return Promise.reject(new Error('INDEXEDDB_UNAVAILABLE'));
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(name, version);
        request.onupgradeneeded = event => {
          upgradeDirectReportDb(request.result, request.transaction || event.target?.transaction);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          dbPromise = null;
          reject(request.error || new Error('IDB_OPEN_FAILED'));
        };
        request.onblocked = () => {
          dbPromise = null;
          reject(new Error('IDB_OPEN_BLOCKED'));
        };
      });
    }
    return dbPromise;
  };

  const wrapRequest = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IDB_REQUEST_FAILED'));
  });

  return {
    name,
    version,
    open: openDb,
    close() {
      if (!dbPromise) return Promise.resolve();
      return dbPromise.then(db => db.close()).catch(() => {});
    },
    async transaction(storeNames, mode, fn) {
      if (typeof mode === 'function') {
        fn = mode;
        mode = 'readwrite';
      }
      const db = await openDb();
      const idbMode = mode === 'readwrite' ? 'readwrite' : 'readonly';
      return new Promise((resolve, reject) => {
        let settled = false;
        let taskDone = false;
        let txDone = false;
        let result;
        const maybeResolve = () => {
          if (!settled && taskDone && txDone) {
            settled = true;
            resolve(result);
          }
        };
        const finishError = error => {
          if (settled) return;
          settled = true;
          reject(error instanceof Error ? error : new Error(error?.message || 'IDB_TX_FAILED'));
        };
        let tx;
        try {
          tx = db.transaction(storeNames, idbMode);
        } catch (error) {
          finishError(error);
          return;
        }
        tx.oncomplete = () => {
          txDone = true;
          maybeResolve();
        };
        tx.onerror = () => finishError(tx.error || new Error('IDB_TX_FAILED'));
        tx.onabort = () => finishError(tx.error || new Error('IDB_TX_ABORTED'));
        const ctx = {
          get(store, key) {
            return wrapRequest(tx.objectStore(store).get(key));
          },
          getAll(store) {
            return wrapRequest(tx.objectStore(store).getAll());
          },
          put(store, value) {
            return wrapRequest(tx.objectStore(store).put(value));
          },
          add(store, value) {
            return wrapRequest(tx.objectStore(store).add(value));
          },
          delete(store, key) {
            return wrapRequest(tx.objectStore(store).delete(key));
          },
          clear(store) {
            return wrapRequest(tx.objectStore(store).clear());
          },
        };
        let started;
        try {
          started = Promise.resolve(fn(ctx));
        } catch (error) {
          finishError(error);
          try {
            tx.abort();
          } catch {
            // The transaction may already be settling.
          }
          return;
        }
        started.then(value => {
          result = value;
          taskDone = true;
          maybeResolve();
        }, error => {
          finishError(error);
          try {
            tx.abort();
          } catch {
            // The transaction may already be settling.
          }
        });
      });
    },
    async get(store, key) {
      return this.transaction([store], 'read', tx => tx.get(store, key));
    },
    async getAll(store) {
      return this.transaction([store], 'read', tx => tx.getAll(store));
    },
    async put(store, value) {
      return this.transaction([store], 'readwrite', tx => tx.put(store, value));
    },
    async add(store, value) {
      return this.transaction([store], 'readwrite', tx => tx.add(store, value));
    },
    async delete(store, key) {
      return this.transaction([store], 'readwrite', tx => tx.delete(store, key));
    },
  };
}

export function createMemoryBinaryBackend() {
  const chunks = new Map();
  const readBlob = blobId => {
    const map = chunks.get(blobId);
    if (!map) return null;
    const indexes = [...map.keys()].sort((a, b) => a - b);
    const parts = indexes.map(index => map.get(index));
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
  return {
    name: 'memory',
    async writeChunk(blobId, index, bytes) {
      const data = toUint8Array(bytes);
      let map = chunks.get(blobId);
      if (!map) {
        map = new Map();
        chunks.set(blobId, map);
      }
      map.set(index, data);
      return { blobId, index, bytes: data.length };
    },
    async readChunk(blobId, index) {
      const map = chunks.get(blobId);
      const chunk = map?.get(index);
      return chunk ? new Uint8Array(chunk) : null;
    },
    async hasBinary(blobId) {
      const map = chunks.get(blobId);
      return !!map && map.size > 0;
    },
    async inspectChunks(blobId) {
      const map = chunks.get(blobId);
      if (!map) return { indices: [], totalBytes: 0 };
      const indices = [...map.keys()].sort((a, b) => a - b);
      let totalBytes = 0;
      for (const index of indices) {
        totalBytes += map.get(index)?.byteLength ?? 0;
      }
      return { indices, totalBytes };
    },
    async listBinaryIds() {
      return [...chunks.keys()];
    },
    async deleteBinary(blobId) {
      return chunks.delete(blobId);
    },
    async readAll(blobId) {
      return readBlob(blobId);
    },
  };
}

export function createHybridBinaryBackend({ openOpfs, openIdb } = {}) {
  if (typeof openIdb !== 'function') throw new Error('INVALID_ARGUMENT');
  let opfsBackend = null;
  let opfsInitFlight = null;
  let idbBackend = null;

  const getIdb = async () => {
    if (!idbBackend) idbBackend = await openIdb();
    if (!idbBackend) throw new Error('STORE_UNAVAILABLE');
    return idbBackend;
  };

  const getOpfsOrThrow = async () => {
    if (opfsBackend) return opfsBackend;
    if (!opfsInitFlight) {
      opfsInitFlight = Promise.resolve()
        .then(() => (typeof openOpfs === 'function' ? openOpfs() : null))
        .then(backend => {
          if (!backend) throw new Error('STORE_UNAVAILABLE');
          opfsBackend = backend;
          return backend;
        })
        .finally(() => {
          opfsInitFlight = null;
        });
    }
    try {
      return await opfsInitFlight;
    } catch (error) {
      opfsBackend = null;
      if (error?.message === 'INVALID_ARGUMENT') throw error;
      throw new Error('STORE_UNAVAILABLE');
    }
  };

  const tryGetOpfs = async () => {
    try {
      return await getOpfsOrThrow();
    } catch {
      return null;
    }
  };

  const runOpfsOnly = async fn => {
    const opfs = await getOpfsOrThrow();
    try {
      return await fn(opfs);
    } catch (error) {
      if (error?.message === 'INVALID_ARGUMENT') throw error;
      opfsBackend = null;
      throw new Error('STORE_UNAVAILABLE');
    }
  };

  return {
    name: 'hybrid',
    async resolveBackendForWrite() {
      const opfs = await tryGetOpfs();
      return opfs ? 'opfs' : 'idb';
    },
    async writeChunk(blobId, index, bytes, backendHint) {
      if (backendHint === 'opfs') return runOpfsOnly(opfs => opfs.writeChunk(blobId, index, bytes));
      if (backendHint === 'idb') return (await getIdb()).writeChunk(blobId, index, bytes);
      const chosen = await this.resolveBackendForWrite();
      if (chosen === 'opfs') return runOpfsOnly(opfs => opfs.writeChunk(blobId, index, bytes));
      return (await getIdb()).writeChunk(blobId, index, bytes);
    },
    async readChunk(blobId, index, backendHint) {
      if (backendHint === 'opfs') return runOpfsOnly(opfs => opfs.readChunk(blobId, index));
      if (backendHint === 'idb') return (await getIdb()).readChunk(blobId, index);
      const opfs = await tryGetOpfs();
      if (opfs) {
        try {
          const chunk = await opfs.readChunk(blobId, index);
          if (chunk) return chunk;
        } catch (error) {
          if (error?.message === 'INVALID_ARGUMENT') throw error;
          opfsBackend = null;
        }
      }
      return (await getIdb()).readChunk(blobId, index);
    },
    async hasBinary(blobId, backendHint) {
      if (backendHint === 'opfs') return runOpfsOnly(opfs => opfs.hasBinary(blobId));
      if (backendHint === 'idb') return Boolean(await (await getIdb()).hasBinary(blobId));
      const opfs = await tryGetOpfs();
      if (opfs) {
        try {
          if (await opfs.hasBinary(blobId)) return true;
        } catch (error) {
          if (error?.message === 'INVALID_ARGUMENT') throw error;
          opfsBackend = null;
        }
      }
      return Boolean(await (await getIdb()).hasBinary(blobId));
    },
    async inspectChunks(blobId, backendHint) {
      if (backendHint === 'opfs') return runOpfsOnly(opfs => opfs.inspectChunks(blobId));
      if (backendHint === 'idb') return (await getIdb()).inspectChunks(blobId);
      const opfs = await tryGetOpfs();
      if (opfs) {
        try {
          const inspected = await opfs.inspectChunks(blobId);
          if (inspected && Array.isArray(inspected.indices) && inspected.indices.length > 0) return inspected;
        } catch (error) {
          if (error?.message === 'INVALID_ARGUMENT') throw error;
          opfsBackend = null;
        }
      }
      return (await getIdb()).inspectChunks(blobId);
    },
    async listBinaryIds() {
      const ids = new Set();
      const opfs = await tryGetOpfs();
      if (opfs) {
        try {
          for (const id of await opfs.listBinaryIds()) ids.add(id);
        } catch {
          opfsBackend = null;
        }
      }
      for (const id of await (await getIdb()).listBinaryIds()) ids.add(id);
      return [...ids];
    },
    async deleteBinary(blobId, backendHint) {
      if (backendHint === 'opfs') return runOpfsOnly(opfs => opfs.deleteBinary(blobId));
      if (backendHint === 'idb') return Boolean(await (await getIdb()).deleteBinary(blobId));
      let removedOpfs = false;
      const opfs = await tryGetOpfs();
      if (opfs) {
        try {
          removedOpfs = Boolean(await opfs.deleteBinary(blobId));
        } catch (error) {
          if (error?.message === 'INVALID_ARGUMENT') throw error;
          opfsBackend = null;
        }
      }
      const removedIdb = Boolean(await (await getIdb()).deleteBinary(blobId));
      return removedOpfs || removedIdb;
    },
  };
}

const PROTECTED_SHOT_STATES = new Set(['submitting', 'submitted', 'unknown_result']);
const SHA_VERIFY_LIMIT_BYTES = 64 * 1024 * 1024;

function isWebpFileName(value) {
  return typeof value === 'string' && /\.webp$/i.test(value.trim());
}

function validateMediaSpec(mimeType, nameOrPath, bytes) {
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0) {
    throw new Error('INVALID_ARGUMENT');
  }
  if (typeof mimeType !== 'string' || !ALLOWED_MEDIA_MIMES.has(mimeType) || isWebpFileName(nameOrPath)) {
    throw new Error('UNSUPPORTED_MEDIA_TYPE');
  }
  if (mimeType === 'video/mp4' && bytes > MAX_VIDEO_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  if ((mimeType === 'image/png' || mimeType === 'image/jpeg') && bytes > MAX_IMAGE_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
}

function validateShotAttachmentBudget(shot) {
  let totalBytes = 0;
  for (const attachment of shot.attachments) {
    validateMediaSpec(attachment.mimeType, attachment.name, attachment.bytes);
    totalBytes += attachment.bytes;
  }
  if (totalBytes > MAX_SHOT_TOTAL_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
}

function assertChunkIndex(index) {
  if (!Number.isInteger(index) || index < 0) throw new Error('INVALID_ARGUMENT');
}

function normalizeShotDraft(draft, index, defaults, nowMs) {
  const input = draft && typeof draft === 'object' ? draft : {};
  const order = Number.isFinite(input.order) ? input.order : index + 1;
  const createdAtMs = Number.isFinite(input.createdAtMs) ? input.createdAtMs : nowMs;
  const updatedAtMs = Number.isFinite(input.updatedAtMs) ? input.updatedAtMs : createdAtMs;
  const groupSize = Number.isInteger(input.groupSize) ? input.groupSize : defaults.groupSize;
  const state = typeof input.state === 'string' ? input.state : 'queued';
  const attachments = (Array.isArray(input.attachments) ? input.attachments : []).map(attachment => ({
    blobId: attachment?.blobId,
    role: attachment?.role ?? 'video',
    name: attachment?.name ?? '',
    mimeType: attachment?.mimeType ?? '',
    bytes: attachment?.bytes ?? 0,
    lastModifiedMs: attachment?.lastModifiedMs ?? null,
  }));
  return {
    ...input,
    shotId: typeof input.shotId === 'string' && input.shotId ? input.shotId : `shot-${randomId()}`,
    groupId: typeof input.groupId === 'string' && input.groupId ? input.groupId : defaults.groupId,
    groupSize,
    order,
    deadlineWallMs: input.deadlineWallMs === undefined ? null : input.deadlineWallMs,
    createdAtMs,
    updatedAtMs,
    state,
    refsReleased: false,
    plate: input.plate ?? null,
    violationAtMs: input.violationAtMs ?? null,
    title: typeof input.title === 'string' ? input.title : '',
    body: typeof input.body === 'string' ? input.body : '',
    attachments,
    sttemntNo: input.sttemntNo ?? null,
  };
}

export function createDirectReportStore({
  dbDriver,
  binaryBackend,
  now = () => Date.now(),
  estimateStorage = (typeof navigator !== 'undefined'
    && navigator.storage
    && typeof navigator.storage.estimate === 'function')
    ? () => navigator.storage.estimate()
    : null,
} = {}) {
  if (!dbDriver) throw new Error('INVALID_ARGUMENT');
  if (!binaryBackend) throw new Error('INVALID_ARGUMENT');
  let initialized = false;
  let initPromise = null;

  async function ensureInit() {
    if (initialized) return;
    if (!initPromise) {
      initPromise = (async () => {
        if (typeof dbDriver.open === 'function') await dbDriver.open();
        initialized = true;
      })().catch(error => {
        initPromise = null;
        throw error;
      });
    }
    await initPromise;
  }

  async function computeSha256ForBlob(meta) {
    if (meta.bytes > SHA_VERIFY_LIMIT_BYTES) return meta.sha256 ?? null;
    const chunkCount = meta.bytes === 0 ? 0 : Math.ceil(meta.bytes / CHUNK_SIZE_BYTES);
    const parts = [];
    let total = 0;
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = await binaryBackend.readChunk(meta.blobId, index, meta.storageBackend);
      if (!chunk) throw new Error('BLOB_INCOMPLETE');
      const bytes = toUint8Array(chunk);
      if (bytes.length <= 0 || bytes.length > CHUNK_SIZE_BYTES) throw new Error('BLOB_INCOMPLETE');
      parts.push(bytes);
      total += bytes.length;
    }
    if (total !== meta.bytes) throw new Error('BLOB_INCOMPLETE');
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      combined.set(part, offset);
      offset += part.length;
    }
    return sha256Hex(combined);
  }

  async function verifyBlobChunksComplete(meta) {
    if (!Number.isInteger(meta.bytes) || meta.bytes <= 0) throw new Error('BLOB_INCOMPLETE');
    const expectedChunks = Math.ceil(meta.bytes / CHUNK_SIZE_BYTES);
    if (typeof binaryBackend.inspectChunks === 'function') {
      const inspection = await binaryBackend.inspectChunks(meta.blobId, meta.storageBackend);
      const indices = Array.isArray(inspection?.indices)
        ? [...inspection.indices].sort((a, b) => a - b)
        : [];
      if (indices.length !== expectedChunks || inspection?.totalBytes !== meta.bytes) {
        throw new Error('BLOB_INCOMPLETE');
      }
      for (let index = 0; index < expectedChunks; index += 1) {
        if (indices[index] !== index) throw new Error('BLOB_INCOMPLETE');
      }
      return;
    }
    let totalBytes = 0;
    for (let index = 0; index < expectedChunks; index += 1) {
      const chunk = await binaryBackend.readChunk(meta.blobId, index, meta.storageBackend);
      if (!chunk) throw new Error('BLOB_INCOMPLETE');
      const bytes = toUint8Array(chunk);
      if (bytes.length <= 0 || bytes.length > CHUNK_SIZE_BYTES) throw new Error('BLOB_INCOMPLETE');
      if (index * CHUNK_SIZE_BYTES + bytes.length > meta.bytes) throw new Error('BLOB_INCOMPLETE');
      totalBytes += bytes.length;
    }
    const extra = await binaryBackend.readChunk(meta.blobId, expectedChunks, meta.storageBackend);
    if (extra) throw new Error('BLOB_INCOMPLETE');
    if (totalBytes !== meta.bytes) throw new Error('BLOB_INCOMPLETE');
  }

  async function deleteReleasedBlobs(deleteBlobs) {
    for (const item of deleteBlobs || []) {
      try {
        await binaryBackend.deleteBinary(item.blobId, item.storageBackend);
      } catch {
        // Startup cleanup removes any binary left behind.
      }
    }
  }

  const store = {
    async init() {
      await ensureInit();
      return { dbName: DB_NAME, dbVersion: DB_VERSION };
    },

    async runStartupCleanup() {
      await ensureInit();
      return runCleanup({ dbDriver, binaryBackend, now });
    },

    async beginBlobWrite(input = {}) {
      await ensureInit();
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_ARGUMENT');
      if (input.bytes !== undefined && input.totalBytes !== undefined && input.bytes !== input.totalBytes) {
        throw new Error('INVALID_ARGUMENT');
      }
      const rawBytes = input.bytes !== undefined ? input.bytes : input.totalBytes;
      const path = typeof input.path === 'string' ? input.path : '';
      validateMediaSpec(input.mimeType, path, rawBytes);
      const bytes = rawBytes;
      const createdAtMs = Number.isFinite(input.createdAtMs) ? input.createdAtMs : now();
      const rawBackend = typeof binaryBackend.resolveBackendForWrite === 'function'
        ? await binaryBackend.resolveBackendForWrite()
        : (binaryBackend.name || null);
      const storageBackend = rawBackend === 'opfs' || rawBackend === 'idb' ? rawBackend : null;
      const meta = {
        blobId: typeof input.blobId === 'string' && input.blobId ? input.blobId : `blob-${randomId()}`,
        path,
        bytes,
        totalBytes: bytes,
        refCount: 0,
        state: 'writing',
        mimeType: input.mimeType,
        sha256: typeof input.sha256 === 'string' ? input.sha256 : null,
        createdAtMs,
        storageBackend,
      };
      validateBlobMeta(meta);
      let availableBytes = null;
      if (typeof estimateStorage === 'function') {
        try {
          const estimate = await estimateStorage();
          const quota = estimate?.quota;
          const usage = estimate?.usage;
          if (Number.isFinite(quota) && Number.isFinite(usage) && quota >= 0 && usage >= 0) {
            availableBytes = Math.max(0, quota - usage);
          }
        } catch {
          availableBytes = null;
        }
      }
      let previousWriting = null;
      await dbDriver.transaction(['blobs'], 'readwrite', async tx => {
        const existing = await tx.get('blobs', meta.blobId);
        if (existing && existing.state === 'ready') {
          throw new Error('BLOB_ALREADY_READY');
        }
        const reclaimableBytes = existing && existing.state === 'writing' && Number.isFinite(existing.bytes)
          ? existing.bytes
          : 0;
        if (availableBytes !== null && bytes > availableBytes + reclaimableBytes) {
          throw new Error('STORAGE_QUOTA_EXCEEDED');
        }
        const allBlobs = await tx.getAll('blobs');
        let usedBytes = 0;
        for (const blob of allBlobs) {
          if (blob.blobId === meta.blobId) continue;
          if (Number.isFinite(blob.bytes) && blob.bytes > 0) usedBytes += blob.bytes;
        }
        if (usedBytes + bytes > MAX_STORE_TOTAL_BYTES) {
          throw new Error('STORAGE_QUOTA_EXCEEDED');
        }
        if (existing && existing.state === 'writing') {
          previousWriting = existing;
        }
        await tx.put('blobs', meta);
      });
      if (previousWriting) {
        await binaryBackend.deleteBinary(meta.blobId, previousWriting.storageBackend);
      }
      return clone(meta);
    },

    async writeBlobChunk(blobIdOrInput, indexMaybe, bytesMaybe) {
      await ensureInit();
      let blobId;
      let index;
      let rawBytes;
      if (blobIdOrInput && typeof blobIdOrInput === 'object' && !(blobIdOrInput instanceof Uint8Array) && !(blobIdOrInput instanceof ArrayBuffer)) {
        blobId = blobIdOrInput.blobId;
        index = blobIdOrInput.index ?? blobIdOrInput.chunkIndex;
        rawBytes = blobIdOrInput.bytes ?? blobIdOrInput.data ?? blobIdOrInput.chunk;
      } else {
        blobId = blobIdOrInput;
        index = indexMaybe;
        rawBytes = bytesMaybe;
      }
      if (typeof blobId !== 'string' || !blobId) throw new Error('INVALID_ARGUMENT');
      assertChunkIndex(index);
      const bytes = toUint8Array(rawBytes);
      if (bytes.length <= 0 || bytes.length > CHUNK_SIZE_BYTES) throw new Error('INVALID_ARGUMENT');
      const meta = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      if (!meta) throw new Error('BLOB_NOT_FOUND');
      if (meta.state !== 'writing') throw new Error('BLOB_NOT_READY');
      if (index * CHUNK_SIZE_BYTES + bytes.length > meta.bytes) throw new Error('INVALID_ARGUMENT');
      await binaryBackend.writeChunk(blobId, index, bytes, meta.storageBackend);
      return { blobId, index, bytes: bytes.length };
    },

    async abortBlobWrite(blobIdOrInput) {
      await ensureInit();
      const blobId = typeof blobIdOrInput === 'object' && blobIdOrInput ? blobIdOrInput.blobId : blobIdOrInput;
      if (typeof blobId !== 'string' || !blobId) throw new Error('INVALID_ARGUMENT');
      const removed = await dbDriver.transaction(['blobs'], 'readwrite', async tx => {
        const existing = await tx.get('blobs', blobId);
        if (!existing) return null;
        if (existing.state === 'ready') throw new Error('BLOB_ALREADY_READY');
        await tx.delete('blobs', blobId);
        return existing;
      });
      if (!removed) return { blobId, aborted: false };
      await binaryBackend.deleteBinary(blobId, removed.storageBackend);
      return { blobId, aborted: true };
    },

    async commitBlobWrite(blobIdOrInput, shaMaybe) {
      await ensureInit();
      let blobId;
      let providedSha;
      if (typeof blobIdOrInput === 'string') {
        blobId = blobIdOrInput;
        providedSha = shaMaybe;
      } else if (blobIdOrInput && typeof blobIdOrInput === 'object') {
        blobId = blobIdOrInput.blobId;
        providedSha = blobIdOrInput.sha256;
      }
      if (typeof blobId !== 'string' || !blobId) throw new Error('INVALID_ARGUMENT');
      if (providedSha !== undefined && providedSha !== null && typeof providedSha !== 'string') {
        throw new Error('INVALID_ARGUMENT');
      }
      const existing = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      if (!existing) throw new Error('BLOB_NOT_FOUND');
      if (existing.state === 'ready') return clone(existing);
      await verifyBlobChunksComplete(existing);

      const normalizedProvided = typeof providedSha === 'string' && providedSha ? providedSha.toLowerCase() : null;
      const normalizedExisting = typeof existing.sha256 === 'string' && existing.sha256 ? existing.sha256.toLowerCase() : null;
      if (normalizedProvided && normalizedExisting && normalizedProvided !== normalizedExisting) {
        throw new Error('BLOB_INCOMPLETE');
      }
      let sha256 = normalizedProvided || normalizedExisting || null;
      if (existing.bytes <= SHA_VERIFY_LIMIT_BYTES) {
        const computedSha = await computeSha256ForBlob(existing);
        if (computedSha !== null) {
          if (normalizedProvided && normalizedProvided !== computedSha) throw new Error('BLOB_INCOMPLETE');
          if (normalizedExisting && normalizedExisting !== computedSha) throw new Error('BLOB_INCOMPLETE');
          sha256 = computedSha;
        }
      }

      const updated = {
        ...existing,
        state: 'ready',
        sha256,
      };
      validateBlobMeta(updated);
      const saved = await dbDriver.transaction(['blobs'], 'readwrite', async tx => {
        const current = await tx.get('blobs', blobId);
        if (!current) throw new Error('BLOB_NOT_FOUND');
        if (current.state === 'ready') return current;
        const next = { ...current, state: 'ready', sha256: updated.sha256 };
        await tx.put('blobs', next);
        return next;
      });
      return clone(saved);
    },

    async readBlobChunk(blobIdOrInput, indexMaybe) {
      await ensureInit();
      let blobId;
      let index;
      if (blobIdOrInput && typeof blobIdOrInput === 'object') {
        blobId = blobIdOrInput.blobId;
        index = blobIdOrInput.index ?? blobIdOrInput.chunkIndex;
      } else {
        blobId = blobIdOrInput;
        index = indexMaybe;
      }
      if (typeof blobId !== 'string' || !blobId) throw new Error('INVALID_ARGUMENT');
      assertChunkIndex(index);
      const meta = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      if (!meta) return null;
      const chunk = await binaryBackend.readChunk(blobId, index, meta.storageBackend);
      return chunk ? toUint8Array(chunk) : null;
    },

    async getBlobMeta(blobIdOrInput) {
      await ensureInit();
      const blobId = typeof blobIdOrInput === 'object' && blobIdOrInput ? blobIdOrInput.blobId : blobIdOrInput;
      if (typeof blobId !== 'string' || !blobId) throw new Error('INVALID_ARGUMENT');
      const meta = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      return meta ? clone(meta) : null;
    },

    async hasBlobBinary(blobIdOrInput) {
      await ensureInit();
      const blobId = typeof blobIdOrInput === 'object' && blobIdOrInput ? blobIdOrInput.blobId : blobIdOrInput;
      if (typeof blobId !== 'string' || !blobId) throw new Error('INVALID_ARGUMENT');
      if (typeof binaryBackend.hasBinary !== 'function') return false;
      const meta = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      return Boolean(await binaryBackend.hasBinary(blobId, meta?.storageBackend));
    },

    async saveShotGroup(input, maybeOptions = {}) {
      await ensureInit();
      let drafts;
      let groupOptions = maybeOptions || {};
      if (Array.isArray(input)) {
        drafts = input;
      } else if (input && typeof input === 'object' && Array.isArray(input.shots)) {
        drafts = input.shots;
        groupOptions = input;
      } else if (input && typeof input === 'object') {
        drafts = [input];
      } else {
        throw new Error('INVALID_ARGUMENT');
      }
      if (drafts.length === 0) throw new Error('INVALID_ARGUMENT');
      const groupId = typeof groupOptions.groupId === 'string' && groupOptions.groupId
        ? groupOptions.groupId
        : (typeof drafts.find(item => item?.groupId)?.groupId === 'string' ? drafts.find(item => item?.groupId).groupId : `group-${randomId()}`);
      const groupSize = Number.isInteger(groupOptions.groupSize)
        ? groupOptions.groupSize
        : (Number.isInteger(drafts[0]?.groupSize) ? drafts[0].groupSize : drafts.length);
      if (groupSize < 1) throw new Error('INVALID_ARGUMENT');
      const nowMs = now();
      const entries = drafts.map((draft, index) => ({
        draft,
        shot: normalizeShotDraft(draft, index, { groupId, groupSize }, nowMs),
      }));
      for (const { shot } of entries) {
        if (!SHOT_STATES.includes(shot.state)) throw new Error('INVALID_SHOT');
        validateShot(shot);
      }
      const saved = await dbDriver.transaction(['blobs', 'shots'], 'readwrite', async tx => {
        const existingShots = await tx.getAll('shots');
        const existingById = new Map(existingShots.map(item => [item.shotId, item]));
        let maxExistingOrder = -Infinity;
        for (const item of existingShots) {
          if (Number.isFinite(item?.order) && item.order > maxExistingOrder) {
            maxExistingOrder = item.order;
          }
        }
        if (!Number.isFinite(maxExistingOrder)) {
          maxExistingOrder = 0;
        }

        const preparedEntries = entries.map(({ draft, shot }) => ({
          draft,
          shot: clone(shot),
          existing: existingById.get(shot.shotId) ?? null,
        }));

        if (existingShots.length > 0) {
          const newEntries = preparedEntries.filter(entry => !entry.existing);
          const shouldAppendNewOrders = newEntries.some(
            entry => !Number.isFinite(entry.draft?.order) || entry.shot.order <= maxExistingOrder,
          );
          if (shouldAppendNewOrders) {
            for (let newIdx = 0; newIdx < newEntries.length; newIdx += 1) {
              newEntries[newIdx].shot.order = maxExistingOrder + 1 + newIdx;
              validateShot(newEntries[newIdx].shot);
            }
          }
        }

        const resultShots = [];
        const writableShots = [];
        const previousBlobIds = new Set();
        for (const { shot, existing } of preparedEntries) {
          if (existing && PROTECTED_SHOT_STATES.has(existing.state)) {
            resultShots.push(existing);
            continue;
          }
          validateShotAttachmentBudget(shot);
          for (const attachment of shot.attachments) {
            const meta = await tx.get('blobs', attachment.blobId);
            if (!meta) throw new Error('BLOB_NOT_FOUND');
            if (meta.state !== 'ready') throw new Error('BLOB_NOT_READY');
            if (meta.bytes !== attachment.bytes) throw new Error('INVALID_ATTACHMENT');
          }
          if (existing) {
            for (const attachment of existing.attachments || []) {
              if (attachment?.blobId) previousBlobIds.add(attachment.blobId);
            }
          }
          writableShots.push(shot);
          resultShots.push(shot);
        }
        if (writableShots.length === 0) return resultShots;

        for (const shot of writableShots) await tx.put('shots', shot);
        const allShots = await tx.getAll('shots');
        const counts = new Map();
        for (const candidate of allShots) {
          if (candidate.refsReleased === true || candidate.state === 'submitted' || candidate.state === 'deleted') continue;
          const blobIds = new Set((candidate.attachments || []).map(attachment => attachment?.blobId).filter(Boolean));
          for (const blobId of blobIds) counts.set(blobId, (counts.get(blobId) || 0) + 1);
        }
        const activeTouch = new Set(writableShots.flatMap(shot => shot.attachments.map(attachment => attachment.blobId)));
        for (const blobId of activeTouch) {
          const meta = await tx.get('blobs', blobId);
          if (!meta) throw new Error('BLOB_NOT_FOUND');
          if (meta.state !== 'ready') throw new Error('BLOB_NOT_READY');
          meta.refCount = counts.get(blobId) || 0;
          validateBlobMeta(meta);
          await tx.put('blobs', meta);
        }
        for (const blobId of previousBlobIds) {
          if (activeTouch.has(blobId)) continue;
          const meta = await tx.get('blobs', blobId);
          if (!meta || meta.state !== 'ready') continue;
          meta.refCount = counts.get(blobId) || 0;
          validateBlobMeta(meta);
          await tx.put('blobs', meta);
        }
        return resultShots;
      });
      return saved.map(clone);
    },

    async listShots(options = {}) {
      await ensureInit();
      const opts = typeof options === 'string' ? { sort: options } : (options || {});
      const sort = opts.sort === 'order' ? 'order' : 'deadline';
      const shots = await dbDriver.transaction(['shots'], 'read', tx => tx.getAll('shots'));
      const visible = opts.includeDeleted === true ? shots : shots.filter(shot => shot.state !== 'deleted');
      return sortShots(visible, sort).map(clone);
    },

    async getShot(shotIdOrInput) {
      await ensureInit();
      const shotId = typeof shotIdOrInput === 'object' && shotIdOrInput ? shotIdOrInput.shotId : shotIdOrInput;
      if (typeof shotId !== 'string' || !shotId) throw new Error('INVALID_ARGUMENT');
      const shot = await dbDriver.transaction(['shots'], 'read', tx => tx.get('shots', shotId));
      return shot ? clone(shot) : null;
    },

    async updateShotState(shotIdOrInput, nextStateMaybe, optionsMaybe = {}) {
      await ensureInit();
      let shotId;
      let nextState;
      let options = optionsMaybe || {};
      if (shotIdOrInput && typeof shotIdOrInput === 'object') {
        shotId = shotIdOrInput.shotId;
        nextState = shotIdOrInput.nextState ?? shotIdOrInput.state;
        options = shotIdOrInput;
      } else {
        shotId = shotIdOrInput;
        nextState = nextStateMaybe;
      }
      if (typeof shotId !== 'string' || !shotId) throw new Error('INVALID_ARGUMENT');
      if (typeof nextState !== 'string' || !SHOT_STATES.includes(nextState)) throw new Error('INVALID_ARGUMENT');
      const transition = await dbDriver.transaction(['shots', 'blobs'], 'readwrite', tx => (
        applyShotStateTransitionInTx(tx, shotId, nextState, {
          nowMs: Number.isFinite(options.updatedAtMs) ? options.updatedAtMs : now(),
          sttemntNo: options.sttemntNo,
        })
      ));
      await deleteReleasedBlobs(transition.deleteBlobs);
      return clone(transition.shot);
    },

    async deleteShot(shotIdOrInput) {
      const shotId = typeof shotIdOrInput === 'object' && shotIdOrInput ? shotIdOrInput.shotId : shotIdOrInput;
      return this.updateShotState(shotId, 'deleted');
    },

    async deleteQueuedShot(shotIdOrInput) {
      await ensureInit();
      const shotId = typeof shotIdOrInput === 'object' && shotIdOrInput ? shotIdOrInput.shotId : shotIdOrInput;
      if (typeof shotId !== 'string' || !shotId) throw new Error('INVALID_ARGUMENT');
      const transition = await dbDriver.transaction(['shots', 'blobs'], 'readwrite', async tx => {
        const existing = await tx.get('shots', shotId);
        if (!existing) throw new Error('SHOT_NOT_FOUND');
        if (existing.state !== 'queued') throw new Error('SHOT_NOT_QUEUED');
        return applyShotStateTransitionInTx(tx, shotId, 'deleted', { nowMs: now() });
      });
      await deleteReleasedBlobs(transition.deleteBlobs);
      return {
        shotId,
        deleted: true,
        releasedBlobIds: [...(transition.deleteBlobIds || [])],
      };
    },

    async reorderQueuedShots(shotIdsOrInput) {
      await ensureInit();
      const shotIds = Array.isArray(shotIdsOrInput)
        ? shotIdsOrInput
        : (shotIdsOrInput && typeof shotIdsOrInput === 'object' ? shotIdsOrInput.shotIds : null);
      if (!Array.isArray(shotIds)) throw new Error('INVALID_ARGUMENT');
      const seen = new Set();
      for (const id of shotIds) {
        if (typeof id !== 'string' || !id) throw new Error('INVALID_ARGUMENT');
        if (seen.has(id)) throw new Error('INVALID_ARGUMENT');
        seen.add(id);
      }
      const nowMs = now();
      return dbDriver.transaction(['shots'], 'readwrite', async tx => {
        const allShots = await tx.getAll('shots');
        const byId = new Map(allShots.map(shot => [shot.shotId, shot]));
        const specified = [];
        const specifiedIds = new Set();
        for (const id of shotIds) {
          const shot = byId.get(id);
          if (!shot || shot.state !== 'queued') {
            continue;
          }
          specified.push(shot);
          specifiedIds.add(id);
        }
        const remaining = sortShots(
          allShots.filter(shot => shot.state === 'queued' && !specifiedIds.has(shot.shotId)),
          'order',
        );
        const orderedQueued = [...specified, ...remaining];
        for (let index = 0; index < orderedQueued.length; index += 1) {
          const current = orderedQueued[index];
          const nextOrder = index + 1;
          if (current.order !== nextOrder) {
            const next = { ...current, order: nextOrder, updatedAtMs: nowMs };
            validateShot(next);
            await tx.put('shots', next);
          }
        }
        return {
          reordered: true,
          shotIds: orderedQueued.map(shot => shot.shotId),
        };
      });
    },

    async appendJournal(entry = {}) {
      await ensureInit();
      const record = {
        shotId: typeof entry.shotId === 'string' ? entry.shotId : null,
        attempt: Number.isInteger(entry.attempt) ? entry.attempt : 1,
        phase: typeof entry.phase === 'string' && entry.phase ? entry.phase : 'unknown',
        atWallMs: Number.isFinite(entry.atWallMs) ? entry.atWallMs : now(),
        detail: entry.detail ?? null,
      };
      validateJournalEntry(record);
      const id = await dbDriver.transaction(['journal'], 'readwrite', tx => tx.add('journal', record));
      return clone({ id, ...record });
    },

    async listJournal(options = {}) {
      await ensureInit();
      let shotId = null;
      if (typeof options === 'string') shotId = options;
      else if (options && typeof options === 'object') shotId = options.shotId ?? null;
      const entries = await dbDriver.transaction(['journal'], 'read', tx => tx.getAll('journal'));
      const filtered = shotId ? entries.filter(entry => entry.shotId === shotId) : entries;
      return filtered.sort((a, b) => (a.id ?? 0) - (b.id ?? 0)).map(clone);
    },

    async getMeta(keyOrInput) {
      await ensureInit();
      const key = typeof keyOrInput === 'object' && keyOrInput ? keyOrInput.key : keyOrInput;
      if (typeof key !== 'string' || !key) throw new Error('INVALID_ARGUMENT');
      const record = await dbDriver.transaction(['meta'], 'read', tx => tx.get('meta', key));
      return record ? clone(record.value) : null;
    },

    async setMeta(keyOrInput, valueMaybe) {
      await ensureInit();
      let key;
      let value;
      if (keyOrInput && typeof keyOrInput === 'object') {
        key = keyOrInput.key;
        value = keyOrInput.value;
      } else {
        key = keyOrInput;
        value = valueMaybe;
      }
      if (typeof key !== 'string' || !key) throw new Error('INVALID_ARGUMENT');
      await dbDriver.transaction(['meta'], 'readwrite', async tx => {
        await tx.put('meta', { key, value: value ?? null });
      });
      return clone(value ?? null);
    },

    async getStatusSummary() {
      await ensureInit();
      const nowMs = now();
      const snapshot = await dbDriver.transaction(['shots', 'blobs', 'meta'], 'read', async tx => ({
        shots: await tx.getAll('shots'),
        blobs: await tx.getAll('blobs'),
        meta: await tx.getAll('meta'),
      }));
      const shotsByState = Object.fromEntries(SHOT_STATES.map(state => [state, 0]));
      for (const shot of snapshot.shots) {
        shotsByState[shot.state] = (shotsByState[shot.state] || 0) + 1;
      }
      const activeShots = snapshot.shots.filter(shot => shot.state !== 'submitted' && shot.state !== 'deleted').length;
      const readyBlobs = snapshot.blobs.filter(blob => blob.state === 'ready');
      const writingBlobs = snapshot.blobs.filter(blob => blob.state === 'writing');
      const totalBlobBytes = snapshot.blobs.reduce((sum, blob) => sum + (Number.isFinite(blob.bytes) ? blob.bytes : 0), 0);
      const readyBlobBytes = readyBlobs.reduce((sum, blob) => sum + (Number.isFinite(blob.bytes) ? blob.bytes : 0), 0);
      const meta = Object.fromEntries(snapshot.meta.map(record => [record.key, record.value]));
      const lease = meta.lease ?? null;
      const cooldownUntilWallMs = Number.isFinite(meta.cooldownUntilWallMs) ? meta.cooldownUntilWallMs : null;
      return {
        nowMs,
        totalShots: snapshot.shots.length,
        activeShots,
        pendingShots: activeShots,
        shotsByState,
        stateCounts: shotsByState,
        totalBlobs: snapshot.blobs.length,
        readyBlobs: readyBlobs.length,
        writingBlobs: writingBlobs.length,
        totalBlobBytes,
        readyBlobBytes,
        cooldownUntilWallMs,
        lease,
        leaseActive: isLeaseActive(lease, nowMs),
      };
    },

    async close() {
      if (typeof dbDriver.close === 'function') await dbDriver.close();
      initialized = false;
      initPromise = null;
    },
  };

  return store;
}
