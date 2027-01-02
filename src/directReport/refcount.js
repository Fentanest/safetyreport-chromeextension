import { SHOT_STATES, WRITING_ORPHAN_TTL_MS, isValidShotState } from './schema.js';

const ACTIVE_CLEANUP_STATES = new Set(['queued', 'paused', 'failed', 'unknown_result']);

export function shouldReleaseRefs(state) {
  return state === 'submitted' || state === 'deleted';
}

export function uniqueBlobIdsOfShot(shot) {
  const ids = new Set();
  for (const attachment of shot?.attachments || []) {
    if (attachment && typeof attachment.blobId === 'string' && attachment.blobId) ids.add(attachment.blobId);
  }
  return [...ids];
}

export function countsTowardReferenceRelease(shot) {
  return !!shot && shot.refsReleased !== true && shot.state !== 'submitted' && shot.state !== 'deleted';
}

export function referenceCountsByBlob(shots) {
  const counts = new Map();
  for (const shot of shots || []) {
    if (!countsTowardReferenceRelease(shot)) continue;
    for (const blobId of uniqueBlobIdsOfShot(shot)) {
      counts.set(blobId, (counts.get(blobId) || 0) + 1);
    }
  }
  return counts;
}

export function sharedRefCountForGroup(groupSize) {
  if (!Number.isInteger(groupSize) || groupSize < 1) throw new Error('INVALID_ARGUMENT');
  return groupSize;
}

export async function applyShotStateTransitionInTx(tx, shotId, nextState, options = {}) {
  if (typeof shotId !== 'string' || !shotId) throw new Error('INVALID_ARGUMENT');
  if (!isValidShotState(nextState)) throw new Error('INVALID_ARGUMENT');
  const shot = await tx.get('shots', shotId);
  if (!shot) throw new Error('SHOT_NOT_FOUND');
  const deleteBlobIds = [];
  if (shouldReleaseRefs(nextState) && shot.refsReleased === true && shot.state === nextState) {
    return { shot, deleteBlobIds, changed: false };
  }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (shot.state === nextState && shouldReleaseRefs(nextState) && shot.refsReleased === true) {
    return { shot, deleteBlobIds, changed: false };
  }
  shot.state = nextState;
  shot.updatedAtMs = nowMs;
  if (options.sttemntNo !== undefined) shot.sttemntNo = options.sttemntNo;
  if (shouldReleaseRefs(nextState) && shot.refsReleased !== true) {
    for (const blobId of uniqueBlobIdsOfShot(shot)) {
      const blob = await tx.get('blobs', blobId);
      if (!blob) continue;
      const current = Number.isInteger(blob.refCount) ? blob.refCount : 0;
      const nextCount = Math.max(0, current - 1);
      if (nextCount === 0) {
        await tx.delete('blobs', blobId);
        deleteBlobIds.push(blobId);
      } else {
        blob.refCount = nextCount;
        await tx.put('blobs', blob);
      }
    }
    shot.refsReleased = true;
  }
  await tx.put('shots', shot);
  return { shot, deleteBlobIds, changed: true };
}

async function removeBinaryQuietly(binaryBackend, blobId) {
  try {
    await binaryBackend.deleteBinary(blobId);
  } catch {
    // A leftover binary is removed by the next startup cleanup.
  }
}

export async function runStartupCleanup(optionsOrDriver, binaryBackendMaybe, nowMaybe) {
  let dbDriver;
  let binaryBackend;
  let now;
  if (optionsOrDriver && typeof optionsOrDriver === 'object'
    && (Object.hasOwn(optionsOrDriver, 'dbDriver') || Object.hasOwn(optionsOrDriver, 'binaryBackend'))) {
    dbDriver = optionsOrDriver.dbDriver;
    binaryBackend = optionsOrDriver.binaryBackend;
    now = optionsOrDriver.now || (() => Date.now());
  } else {
    dbDriver = optionsOrDriver;
    binaryBackend = binaryBackendMaybe;
    now = nowMaybe || (() => Date.now());
  }
  if (!dbDriver || !binaryBackend) throw new Error('INVALID_ARGUMENT');
  const nowMs = now();
  const summary = {
    deletedWritingBlobs: 0,
    deletedUnreferencedBlobs: 0,
    recalculatedBlobs: 0,
    deletedOrphanBinaries: 0,
    sourceLostShots: 0,
    deletedBlobIds: [],
    orphanBinaryIds: [],
    sourceLostShotIds: [],
  };

  // Step 1: remove writing blobs abandoned for more than an hour.
  const staleWriting = await dbDriver.transaction(['blobs'], 'readwrite', async tx => {
    const blobs = await tx.getAll('blobs');
    const stale = blobs.filter(blob => blob.state === 'writing'
      && nowMs - blob.createdAtMs > WRITING_ORPHAN_TTL_MS);
    for (const blob of stale) await tx.delete('blobs', blob.blobId);
    return stale.map(blob => blob.blobId);
  });
  for (const blobId of staleWriting) {
    await removeBinaryQuietly(binaryBackend, blobId);
    summary.deletedWritingBlobs += 1;
    summary.deletedBlobIds.push(blobId);
  }

  // Step 2: recount ready blobs from unreleased active shots; remove those with no references.
  const recount = await dbDriver.transaction(['blobs', 'shots'], 'readwrite', async tx => {
    const blobs = await tx.getAll('blobs');
    const shots = await tx.getAll('shots');
    const counts = referenceCountsByBlob(shots);
    const toDelete = [];
    let recalculated = 0;
    for (const blob of blobs) {
      if (blob.state !== 'ready') continue;
      const actual = counts.get(blob.blobId) || 0;
      if (actual === 0) {
        await tx.delete('blobs', blob.blobId);
        toDelete.push(blob.blobId);
      } else if (blob.refCount !== actual) {
        blob.refCount = actual;
        await tx.put('blobs', blob);
        recalculated += 1;
      }
    }
    return { toDelete, recalculated };
  });
  for (const blobId of recount.toDelete) {
    await removeBinaryQuietly(binaryBackend, blobId);
    summary.deletedUnreferencedBlobs += 1;
    summary.deletedBlobIds.push(blobId);
  }
  summary.recalculatedBlobs = recount.recalculated;

  // Step 3: remove binaries that have no blob record.
  const remainingBlobIds = await dbDriver.transaction(['blobs'], 'read', async tx => {
    const blobs = await tx.getAll('blobs');
    return new Set(blobs.map(blob => blob.blobId));
  });
  const binaryIds = typeof binaryBackend.listBinaryIds === 'function'
    ? await binaryBackend.listBinaryIds()
    : [];
  for (const blobId of binaryIds) {
    if (remainingBlobIds.has(blobId)) continue;
    await removeBinaryQuietly(binaryBackend, blobId);
    summary.deletedOrphanBinaries += 1;
    summary.orphanBinaryIds.push(blobId);
  }

  // Step 4: active shots whose binary disappeared become source_lost and leave a journal entry.
  const activeShots = await dbDriver.transaction(['shots'], 'read', async tx => {
    const shots = await tx.getAll('shots');
    return shots.filter(shot => ACTIVE_CLEANUP_STATES.has(shot.state));
  });
  for (const shot of activeShots) {
    const missingBlobIds = [];
    for (const blobId of uniqueBlobIdsOfShot(shot)) {
      let present = false;
      try {
        present = await binaryBackend.hasBinary(blobId);
      } catch {
        present = false;
      }
      if (!present) missingBlobIds.push(blobId);
    }
    if (missingBlobIds.length === 0) continue;
    await dbDriver.transaction(['shots', 'journal'], 'readwrite', async tx => {
      const current = await tx.get('shots', shot.shotId);
      if (!current || !ACTIVE_CLEANUP_STATES.has(current.state)) return;
      current.state = 'source_lost';
      current.updatedAtMs = nowMs;
      await tx.put('shots', current);
      await tx.add('journal', {
        shotId: current.shotId,
        attempt: 1,
        phase: 'source_lost',
        atWallMs: nowMs,
        detail: { missingBlobIds },
      });
    });
    summary.sourceLostShots += 1;
    summary.sourceLostShotIds.push(shot.shotId);
  }

  return summary;
}

export function isShotStateForRelease(state) {
  return SHOT_STATES.includes(state) && shouldReleaseRefs(state);
}
