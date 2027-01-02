import {
  CHUNK_SIZE_BYTES,
  DB_NAME,
  DB_VERSION,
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
        let result;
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
          if (settled) return;
          settled = true;
          resolve(result);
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
        Promise.resolve()
          .then(() => fn(ctx))
          .then(value => {
            result = value;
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

export function createDirectReportStore({ dbDriver, binaryBackend, now = () => Date.now() } = {}) {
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
    if (meta.bytes > 64 * 1024 * 1024) return meta.sha256 ?? null;
    const chunkCount = meta.bytes === 0 ? 0 : Math.ceil(meta.bytes / CHUNK_SIZE_BYTES);
    const parts = [];
    let total = 0;
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = await binaryBackend.readChunk(meta.blobId, index);
      if (!chunk) throw new Error('BLOB_INCOMPLETE');
      const bytes = toUint8Array(chunk);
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
      const bytes = Number(input.bytes);
      if (!Number.isInteger(bytes) || bytes < 0) throw new Error('INVALID_ARGUMENT');
      const createdAtMs = Number.isFinite(input.createdAtMs) ? input.createdAtMs : now();
      const meta = {
        blobId: typeof input.blobId === 'string' && input.blobId ? input.blobId : `blob-${randomId()}`,
        path: typeof input.path === 'string' ? input.path : '',
        bytes,
        refCount: 0,
        state: 'writing',
        mimeType: typeof input.mimeType === 'string' ? input.mimeType : 'application/octet-stream',
        sha256: typeof input.sha256 === 'string' ? input.sha256 : null,
        createdAtMs,
      };
      validateBlobMeta(meta);
      await dbDriver.transaction(['blobs'], 'readwrite', async tx => {
        await tx.put('blobs', meta);
      });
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
      if (bytes.length > CHUNK_SIZE_BYTES) throw new Error('INVALID_ARGUMENT');
      const meta = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      if (!meta) throw new Error('BLOB_NOT_FOUND');
      if (meta.state !== 'writing') throw new Error('BLOB_NOT_READY');
      if (meta.bytes > 0 && index * CHUNK_SIZE_BYTES >= meta.bytes) throw new Error('INVALID_ARGUMENT');
      await binaryBackend.writeChunk(blobId, index, bytes);
      return { blobId, index, bytes: bytes.length };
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
      const existing = await dbDriver.transaction(['blobs'], 'read', tx => tx.get('blobs', blobId));
      if (!existing) throw new Error('BLOB_NOT_FOUND');
      if (existing.state === 'ready') return clone(existing);
      let sha256 = typeof providedSha === 'string' && providedSha
        ? providedSha
        : (existing.sha256 || await computeSha256ForBlob(existing));
      const updated = {
        ...existing,
        state: 'ready',
        sha256: sha256 ?? null,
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
      const chunk = await binaryBackend.readChunk(blobId, index);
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
      return Boolean(await binaryBackend.hasBinary(blobId));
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
      const shots = drafts.map((draft, index) => normalizeShotDraft(draft, index, { groupId, groupSize }, nowMs));
      for (const shot of shots) {
        if (!SHOT_STATES.includes(shot.state)) throw new Error('INVALID_SHOT');
        validateShot(shot);
      }
      const saved = await dbDriver.transaction(['blobs', 'shots'], 'readwrite', async tx => {
        for (const shot of shots) await tx.put('shots', shot);
        const allShots = await tx.getAll('shots');
        const counts = new Map();
        for (const candidate of allShots) {
          if (candidate.refsReleased === true || candidate.state === 'submitted' || candidate.state === 'deleted') continue;
          const blobIds = new Set((candidate.attachments || []).map(attachment => attachment?.blobId).filter(Boolean));
          for (const blobId of blobIds) counts.set(blobId, (counts.get(blobId) || 0) + 1);
        }
        const touched = new Set(shots.flatMap(shot => shot.attachments.map(attachment => attachment.blobId)));
        for (const blobId of touched) {
          const meta = await tx.get('blobs', blobId);
          if (!meta) throw new Error('BLOB_NOT_FOUND');
          if (meta.state !== 'ready') throw new Error('BLOB_NOT_READY');
          meta.refCount = counts.get(blobId) || 0;
          validateBlobMeta(meta);
          await tx.put('blobs', meta);
        }
        return shots;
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
      for (const blobId of transition.deleteBlobIds || []) {
        try {
          await binaryBackend.deleteBinary(blobId);
        } catch {
          // Startup cleanup removes any binary left behind.
        }
      }
      return clone(transition.shot);
    },

    async deleteShot(shotIdOrInput) {
      const shotId = typeof shotIdOrInput === 'object' && shotIdOrInput ? shotIdOrInput.shotId : shotIdOrInput;
      return this.updateShotState(shotId, 'deleted');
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
