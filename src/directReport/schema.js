export const DB_NAME = 'sr-direct-report';
export const DB_VERSION = 1;
export const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
export const WRITING_ORPHAN_TTL_MS = 60 * 60 * 1000;
export const MAX_VIDEO_BYTES = 129_000_000;
export const MAX_IMAGE_BYTES = 28_000_000;
export const MAX_SHOT_TOTAL_BYTES = 178_000_000;
export const MAX_STORE_TOTAL_BYTES = 2_000_000_000;
export const ALLOWED_MEDIA_MIMES = Object.freeze(new Set(['video/mp4', 'image/png', 'image/jpeg']));
export const STORAGE_BACKENDS = Object.freeze(['opfs', 'idb', 'memory']);
export const SHOT_STATES = Object.freeze([
  'queued',
  'submitting',
  'submitted',
  'failed',
  'unknown_result',
  'paused',
  'source_lost',
  'deleted',
]);
export const BLOB_STATES = Object.freeze(['writing', 'ready']);
export const STORE_NAMES = Object.freeze(['blobs', 'shots', 'journal', 'meta']);

const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const isNonNegativeInteger = value => Number.isInteger(value) && value >= 0;

export function isValidShotState(state) {
  return typeof state === 'string' && SHOT_STATES.includes(state);
}

export function isValidBlobState(state) {
  return typeof state === 'string' && BLOB_STATES.includes(state);
}

export function validateBlobMeta(blob) {
  if (!blob || typeof blob !== 'object' || Array.isArray(blob)) throw new Error('INVALID_BLOB');
  if (!isNonEmptyString(blob.blobId)) throw new Error('INVALID_BLOB');
  if (typeof blob.path !== 'string') throw new Error('INVALID_BLOB');
  if (!isNonNegativeInteger(blob.bytes)) throw new Error('INVALID_BLOB');
  if (blob.totalBytes !== undefined && (!isNonNegativeInteger(blob.totalBytes) || blob.totalBytes !== blob.bytes)) {
    throw new Error('INVALID_BLOB');
  }
  if (!isNonNegativeInteger(blob.refCount)) throw new Error('INVALID_BLOB');
  if (!isValidBlobState(blob.state)) throw new Error('INVALID_BLOB');
  if (typeof blob.mimeType !== 'string') throw new Error('INVALID_BLOB');
  if (!(blob.sha256 === null || typeof blob.sha256 === 'string')) throw new Error('INVALID_BLOB');
  if (!isFiniteNumber(blob.createdAtMs)) throw new Error('INVALID_BLOB');
  if (blob.storageBackend !== undefined && blob.storageBackend !== null) {
    if (typeof blob.storageBackend !== 'string' || !STORAGE_BACKENDS.includes(blob.storageBackend)) {
      throw new Error('INVALID_BLOB');
    }
  }
  return blob;
}

export function validateAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) throw new Error('INVALID_ATTACHMENT');
  if (!isNonEmptyString(attachment.blobId)) throw new Error('INVALID_ATTACHMENT');
  if (typeof attachment.role !== 'string' || !attachment.role) throw new Error('INVALID_ATTACHMENT');
  if (typeof attachment.name !== 'string') throw new Error('INVALID_ATTACHMENT');
  if (typeof attachment.mimeType !== 'string') throw new Error('INVALID_ATTACHMENT');
  if (!isNonNegativeInteger(attachment.bytes)) throw new Error('INVALID_ATTACHMENT');
  if (!(attachment.lastModifiedMs === null || attachment.lastModifiedMs === undefined || isFiniteNumber(attachment.lastModifiedMs))) {
    throw new Error('INVALID_ATTACHMENT');
  }
  return attachment;
}

export function validateShot(shot) {
  if (!shot || typeof shot !== 'object' || Array.isArray(shot)) throw new Error('INVALID_SHOT');
  if (!isNonEmptyString(shot.shotId)) throw new Error('INVALID_SHOT');
  if (!isNonEmptyString(shot.groupId)) throw new Error('INVALID_SHOT');
  if (!Number.isInteger(shot.groupSize) || shot.groupSize < 1) throw new Error('INVALID_SHOT');
  if (!isFiniteNumber(shot.order)) throw new Error('INVALID_SHOT');
  if (!(shot.deadlineWallMs === null || shot.deadlineWallMs === undefined || isFiniteNumber(shot.deadlineWallMs))) {
    throw new Error('INVALID_SHOT');
  }
  if (!isFiniteNumber(shot.createdAtMs) || !isFiniteNumber(shot.updatedAtMs)) throw new Error('INVALID_SHOT');
  if (!isValidShotState(shot.state)) throw new Error('INVALID_SHOT');
  if (typeof shot.refsReleased !== 'boolean') throw new Error('INVALID_SHOT');
  if (!(shot.plate === null || shot.plate === undefined || typeof shot.plate === 'string')) throw new Error('INVALID_SHOT');
  if (!(shot.violationAtMs === null || shot.violationAtMs === undefined || isFiniteNumber(shot.violationAtMs))) {
    throw new Error('INVALID_SHOT');
  }
  if (typeof shot.title !== 'string' || typeof shot.body !== 'string') throw new Error('INVALID_SHOT');
  if (!Array.isArray(shot.attachments)) throw new Error('INVALID_SHOT');
  for (const attachment of shot.attachments) validateAttachment(attachment);
  if (!(shot.sttemntNo === null || shot.sttemntNo === undefined || typeof shot.sttemntNo === 'string')) {
    throw new Error('INVALID_SHOT');
  }
  return shot;
}

export function validateJournalEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('INVALID_JOURNAL');
  if (!(entry.shotId === null || entry.shotId === undefined || typeof entry.shotId === 'string')) {
    throw new Error('INVALID_JOURNAL');
  }
  if (!Number.isInteger(entry.attempt) || entry.attempt < 0) throw new Error('INVALID_JOURNAL');
  if (!isNonEmptyString(entry.phase)) throw new Error('INVALID_JOURNAL');
  if (!isFiniteNumber(entry.atWallMs)) throw new Error('INVALID_JOURNAL');
  return entry;
}

export function validateLease(lease) {
  if (lease === null || lease === undefined) return lease;
  if (typeof lease !== 'object' || Array.isArray(lease)) throw new Error('INVALID_LEASE');
  if (!isNonEmptyString(lease.ownerId)) throw new Error('INVALID_LEASE');
  if (!(lease.tabId === null || lease.tabId === undefined || (typeof lease.tabId === 'number' && Number.isInteger(lease.tabId)))) {
    throw new Error('INVALID_LEASE');
  }
  if (!Number.isInteger(lease.fencingToken) || lease.fencingToken < 1) throw new Error('INVALID_LEASE');
  if (!isFiniteNumber(lease.expiresAtMs)) throw new Error('INVALID_LEASE');
  return lease;
}

const compareNumbersWithNullLast = (a, b) => {
  const aMissing = a === null || a === undefined || !Number.isFinite(a);
  const bMissing = b === null || b === undefined || !Number.isFinite(b);
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return a - b;
};

export function sortShots(shots, mode = 'deadline') {
  const list = Array.isArray(shots) ? [...shots] : [];
  if (mode === 'order') {
    return list.sort((a, b) => {
      const byOrder = compareNumbersWithNullLast(a.order, b.order);
      if (byOrder !== 0) return byOrder;
      return compareNumbersWithNullLast(a.createdAtMs, b.createdAtMs);
    });
  }
  return list.sort((a, b) => {
    const byDeadline = compareNumbersWithNullLast(a.deadlineWallMs, b.deadlineWallMs);
    if (byDeadline !== 0) return byDeadline;
    const byOrder = compareNumbersWithNullLast(a.order, b.order);
    if (byOrder !== 0) return byOrder;
    return compareNumbersWithNullLast(a.createdAtMs, b.createdAtMs);
  });
}

function hasStore(db, name) {
  const names = db && db.objectStoreNames;
  if (!names) return false;
  if (typeof names.contains === 'function') return names.contains(name);
  if (typeof names.includes === 'function') return names.includes(name);
  if (typeof names.has === 'function') return names.has(name);
  return false;
}

export function upgradeDirectReportDb(db, upgradeTransaction = null) {
  const existingStore = name => {
    if (upgradeTransaction && typeof upgradeTransaction.objectStore === 'function') {
      return upgradeTransaction.objectStore(name);
    }
    if (db && typeof db.transaction === 'function') {
      try {
        return db.transaction(name, 'versionchange').objectStore(name);
      } catch {
        return null;
      }
    }
    return null;
  };
  const ensureStore = (name, options, indexes) => {
    const store = hasStore(db, name) ? existingStore(name) : db.createObjectStore(name, options);
    if (!store) return;
    for (const [indexName, keyPath] of indexes) {
      const names = store.indexNames;
      if (names && typeof names.contains === 'function' && names.contains(indexName)) continue;
      try {
        store.createIndex(indexName, keyPath, { unique: false });
      } catch (error) {
        if (error?.name !== 'ConstraintError') throw error;
      }
    }
  };
  ensureStore('blobs', { keyPath: 'blobId' }, [['byState', 'state']]);
  ensureStore('shots', { keyPath: 'shotId' }, [
    ['byState', 'state'],
    ['byOrder', 'order'],
    ['byDeadline', 'deadlineWallMs'],
  ]);
  ensureStore('journal', { keyPath: 'id', autoIncrement: true }, [
    ['byShotId', 'shotId'],
    ['byAtWallMs', 'atWallMs'],
  ]);
  ensureStore('meta', { keyPath: 'key' }, []);
  return db;
}
