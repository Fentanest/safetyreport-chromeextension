import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createDirectReportStore,
  createMemoryDbDriver,
  createMemoryBinaryBackend,
} from '../src/directReport/store.js';
import { WRITING_ORPHAN_TTL_MS } from '../src/directReport/schema.js';

const enc = text => new TextEncoder().encode(text);

function wrapBackend(base, hooks = {}) {
  return {
    name: hooks.name ?? base.name ?? 'memory',
    resolveBackendForWrite: hooks.resolveBackendForWrite,
    writeChunk: (...args) => {
      hooks.onWrite?.(...args);
      return base.writeChunk(...args);
    },
    readChunk: (...args) => {
      hooks.onRead?.(...args);
      return base.readChunk(...args);
    },
    hasBinary: (...args) => {
      hooks.onHas?.(...args);
      return base.hasBinary(...args);
    },
    inspectChunks: (...args) => {
      hooks.onInspect?.(...args);
      return base.inspectChunks(...args);
    },
    listBinaryIds: (...args) => base.listBinaryIds(...args),
    deleteBinary: async (blobId, backendHint) => {
      if (hooks.beforeDelete) await hooks.beforeDelete(blobId, backendHint);
      return base.deleteBinary(blobId, backendHint);
    },
  };
}

async function makeStore({ initialNow = 1_800_000_000_000, backendHook } = {}) {
  let nowMs = initialNow;
  const dbDriver = createMemoryDbDriver();
  const baseBackend = createMemoryBinaryBackend();
  const binaryBackend = wrapBackend(baseBackend, backendHook);
  const store = createDirectReportStore({ dbDriver, binaryBackend, now: () => nowMs });
  await store.init();
  return {
    store,
    dbDriver,
    baseBackend,
    binaryBackend,
    now: () => nowMs,
    setNow: value => { nowMs = value; },
  };
}

async function saveBlob(store, { path = 'shots/video.mp4', mimeType = 'video/mp4', text = 'video-bytes', createdAtMs } = {}) {
  const data = enc(text);
  const meta = await store.beginBlobWrite({
    path,
    bytes: data.length,
    mimeType,
    createdAtMs,
  });
  await store.writeBlobChunk(meta.blobId, 0, data);
  await store.commitBlobWrite(meta.blobId);
  return store.getBlobMeta(meta.blobId);
}

function sharedShot(shotId, order, blob, extraAttachments = []) {
  const blobId = typeof blob === 'string' ? blob : blob.blobId;
  const bytes = typeof blob === 'object' && blob ? blob.bytes : 11;
  return {
    shotId,
    order,
    deadlineWallMs: 10_000 + order,
    plate: `12가345${order}`,
    attachments: [
      { blobId, role: 'video', name: `${shotId}.mp4`, mimeType: 'video/mp4', bytes, lastModifiedMs: 1000 },
      ...extraAttachments,
    ],
  };
}

for (const groupSize of [1, 2, 3]) {
  test(`shared blob refCount is assigned to groupSize=${groupSize} in the same transaction`, async () => {
    const { store } = await makeStore();
    const shared = await saveBlob(store, { text: `shared-${groupSize}`, mimeType: 'video/mp4' });
    const collages = [];
    for (let index = 0; index < groupSize; index += 1) {
      collages.push(await saveBlob(store, {
        path: `shots/c${index}.png`,
        mimeType: 'image/png',
        text: `collage-${index}`,
      }));
    }
    const drafts = [];
    for (let index = 0; index < groupSize; index += 1) {
      drafts.push(sharedShot(`shot-${index}`, index + 1, shared, [
        {
          blobId: collages[index].blobId,
          role: 'collage',
          name: `c${index}.png`,
          mimeType: 'image/png',
          bytes: collages[index].bytes,
          lastModifiedMs: 1000,
        },
      ]));
    }
    await store.saveShotGroup({ groupId: `group-${groupSize}`, groupSize, shots: drafts });
    assert.equal((await store.getBlobMeta(shared.blobId)).refCount, groupSize);
    for (const collage of collages) {
      assert.equal((await store.getBlobMeta(collage.blobId)).refCount, 1);
    }
  });
}

test('N=2 shared blob stays while one shot is submitted, then deletes only after the commit of the last release', async () => {
  const original = enc('shared-video-content-for-two-cars');
  const originalSha = createHash('sha256').update(original).digest('hex');
  const deletions = [];
  let storeRef = null;
  const context = await makeStore({
    backendHook: {
      name: 'opfs',
      beforeDelete: async (blobId, backendHint) => {
        const duringDelete = {
          blobId,
          backendHint,
          meta: await storeRef.getBlobMeta(blobId),
          shot1: await storeRef.getShot('shot-1'),
          shot2: await storeRef.getShot('shot-2'),
        };
        deletions.push(duringDelete);
      },
    },
  });
  const { store, baseBackend } = context;
  storeRef = store;

  const meta = await store.beginBlobWrite({ path: 'shots/shared.mp4', bytes: original.length, mimeType: 'video/mp4' });
  await store.writeBlobChunk(meta.blobId, 0, original);
  const ready = await store.commitBlobWrite(meta.blobId);
  assert.equal(ready.sha256, originalSha);
  assert.equal(ready.storageBackend, 'opfs');
  await store.saveShotGroup([
    sharedShot('shot-1', 1, ready),
    sharedShot('shot-2', 2, ready),
  ]);
  assert.equal((await store.getBlobMeta(meta.blobId)).refCount, 2);

  const first = await store.updateShotState('shot-1', 'submitted');
  assert.equal(first.state, 'submitted');
  assert.equal(first.refsReleased, true);
  assert.equal((await store.getBlobMeta(meta.blobId)).refCount, 1);
  assert.equal(await baseBackend.hasBinary(meta.blobId), true);
  assert.equal(deletions.length, 0);
  assert.deepEqual(await store.readBlobChunk(meta.blobId, 0), original);

  const duplicate = await store.updateShotState('shot-1', 'submitted');
  assert.equal(duplicate.refsReleased, true);
  assert.equal((await store.getBlobMeta(meta.blobId)).refCount, 1, 'duplicate submitted must not decrement twice');
  assert.equal(await baseBackend.hasBinary(meta.blobId), true);

  const second = await store.updateShotState('shot-2', 'submitted');
  assert.equal(second.state, 'submitted');
  assert.equal(second.refsReleased, true);
  assert.equal(await store.getBlobMeta(meta.blobId), null);
  assert.equal(await baseBackend.hasBinary(meta.blobId), false);
  assert.equal(await store.readBlobChunk(meta.blobId, 0), null);
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].blobId, meta.blobId);
  assert.equal(deletions[0].backendHint, 'opfs');
  assert.equal(deletions[0].meta, null, 'blob meta must already be deleted when the binary is removed');
  assert.equal(deletions[0].shot2.state, 'submitted', 'the releasing transition must be committed before binary deletion');
});

test('failed, unknown_result, paused, queued and submitting keep refCount and binary; deleted releases once', async () => {
  const { store, baseBackend } = await makeStore();
  const shared = await saveBlob(store, { text: 'retryable-video' });
  await store.saveShotGroup([
    sharedShot('shot-a', 1, shared),
    sharedShot('shot-b', 2, shared),
  ]);
  assert.equal((await store.getBlobMeta(shared.blobId)).refCount, 2);

  for (const state of ['failed', 'unknown_result', 'paused', 'queued', 'submitting']) {
    const updated = await store.updateShotState('shot-a', state);
    assert.equal(updated.state, state);
    assert.equal(updated.refsReleased, false);
    assert.equal((await store.getBlobMeta(shared.blobId)).refCount, 2, state);
    assert.equal(await baseBackend.hasBinary(shared.blobId), true, state);
  }

  const deleted = await store.deleteShot('shot-a');
  assert.equal(deleted.state, 'deleted');
  assert.equal(deleted.refsReleased, true);
  assert.equal((await store.getBlobMeta(shared.blobId)).refCount, 1);
  assert.equal(await baseBackend.hasBinary(shared.blobId), true);

  const deletedAgain = await store.deleteShot('shot-a');
  assert.equal(deletedAgain.state, 'deleted');
  assert.equal((await store.getBlobMeta(shared.blobId)).refCount, 1, 'duplicate delete is idempotent');
});

test('startup cleanup performs all four steps and forwards storageBackend hints consistently', async () => {
  const t0 = 1_800_000_000_000;
  let currentWriteBackend = 'idb';
  const deleteCalls = [];
  const hasCalls = [];
  const { store, dbDriver, baseBackend, setNow } = await makeStore({
    initialNow: t0,
    backendHook: {
      resolveBackendForWrite: async () => currentWriteBackend,
      onHas: (blobId, hint) => { hasCalls.push({ blobId, hint }); },
      beforeDelete: async (blobId, hint) => { deleteCalls.push({ blobId, hint }); },
    },
  });

  const staleWriting = await store.beginBlobWrite({
    path: 'shots/stale.mp4',
    bytes: 5,
    mimeType: 'video/mp4',
    createdAtMs: t0 - WRITING_ORPHAN_TTL_MS - 1,
  });
  await store.writeBlobChunk(staleWriting.blobId, 0, enc('stale'));

  currentWriteBackend = 'opfs';
  const freshWriting = await store.beginBlobWrite({
    path: 'shots/fresh.mp4',
    bytes: 5,
    mimeType: 'video/mp4',
    createdAtMs: t0 - 1000,
  });
  await store.writeBlobChunk(freshWriting.blobId, 0, enc('fresh'));

  const unreferenced = await saveBlob(store, { path: 'shots/unref.mp4', text: 'unreferenced', createdAtMs: t0 });
  currentWriteBackend = 'idb';
  const activeVideo = await saveBlob(store, { path: 'shots/active.mp4', text: 'active-video', createdAtMs: t0 });
  await store.saveShotGroup([sharedShot('shot-active', 1, activeVideo)]);

  currentWriteBackend = 'opfs';
  const lostVideo = await saveBlob(store, { path: 'shots/lost.mp4', text: 'lost-video', createdAtMs: t0 });
  await store.saveShotGroup([{
    ...sharedShot('shot-lost', 2, lostVideo),
    state: 'failed',
  }]);
  await baseBackend.deleteBinary(lostVideo.blobId);

  await baseBackend.writeChunk('orphan-binary-id', 0, enc('orphan'));

  await dbDriver.transaction(['blobs'], 'readwrite', async tx => {
    const blob = await tx.get('blobs', activeVideo.blobId);
    blob.refCount = 99;
    await tx.put('blobs', blob);
  });
  assert.equal((await store.getBlobMeta(activeVideo.blobId)).refCount, 99);
  assert.equal((await store.getBlobMeta(unreferenced.blobId)).refCount, 0);

  setNow(t0 + 10);
  const summary = await store.runStartupCleanup();

  assert.equal(await store.getBlobMeta(staleWriting.blobId), null);
  assert.equal(await baseBackend.hasBinary(staleWriting.blobId), false);
  assert.equal((await store.getBlobMeta(freshWriting.blobId)).state, 'writing');
  assert.equal(await baseBackend.hasBinary(freshWriting.blobId), true);

  assert.equal(await store.getBlobMeta(unreferenced.blobId), null);
  assert.equal(await baseBackend.hasBinary(unreferenced.blobId), false);
  assert.equal((await store.getBlobMeta(activeVideo.blobId)).refCount, 1);
  assert.equal(await baseBackend.hasBinary(activeVideo.blobId), true);
  assert.equal((await store.getShot('shot-active')).state, 'queued');

  assert.equal(await baseBackend.hasBinary('orphan-binary-id'), false);
  assert.ok(summary.orphanBinaryIds.includes('orphan-binary-id'));

  const lostShot = await store.getShot('shot-lost');
  assert.equal(lostShot.state, 'source_lost');
  assert.equal(lostShot.refsReleased, false);
  const journal = await store.listJournal('shot-lost');
  assert.equal(journal.length, 1);
  assert.equal(journal[0].phase, 'source_lost');
  assert.equal(journal[0].atWallMs, t0 + 10);
  assert.deepEqual(journal[0].detail.missingBlobIds, [lostVideo.blobId]);

  assert.deepEqual(deleteCalls, [
    { blobId: staleWriting.blobId, hint: 'idb' },
    { blobId: unreferenced.blobId, hint: 'opfs' },
    { blobId: 'orphan-binary-id', hint: undefined },
  ]);
  assert.deepEqual(hasCalls, [
    { blobId: activeVideo.blobId, hint: 'idb' },
    { blobId: lostVideo.blobId, hint: 'opfs' },
  ]);

  assert.equal(summary.deletedWritingBlobs, 1);
  assert.ok(summary.deletedBlobIds.includes(staleWriting.blobId));
  assert.ok(summary.deletedUnreferencedBlobs >= 1);
  assert.equal(summary.recalculatedBlobs, 1);
  assert.equal(summary.deletedOrphanBinaries >= 1, true);
  assert.equal(summary.sourceLostShots, 1);
  assert.deepEqual(summary.sourceLostShotIds, ['shot-lost']);
});

test('startup cleanup propagates a temporary hasBinary failure and preserves the queued shot', async () => {
  let unavailable = true;
  const { store, binaryBackend } = await makeStore({
    backendHook: {
      onHas: () => {
        if (unavailable) throw new Error('STORE_UNAVAILABLE');
      },
    },
  });
  const original = enc('queued-video-still-present');
  const meta = await store.beginBlobWrite({
    path: 'shots/queued.mp4',
    bytes: original.length,
    mimeType: 'video/mp4',
  });
  await store.writeBlobChunk(meta.blobId, 0, original);
  const ready = await store.commitBlobWrite(meta.blobId);
  await store.saveShotGroup([sharedShot('shot-queued', 1, ready)]);

  await assert.rejects(store.runStartupCleanup(), /STORE_UNAVAILABLE/);

  const afterFailure = await store.getShot('shot-queued');
  assert.equal(afterFailure.state, 'queued');
  assert.equal(afterFailure.refsReleased, false);
  assert.equal((await store.getBlobMeta(meta.blobId)).state, 'ready');
  assert.equal((await store.listJournal('shot-queued')).some(entry => entry.phase === 'source_lost'), false);

  unavailable = false;
  const listed = await store.listShots();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].shotId, 'shot-queued');
  assert.equal(listed[0].state, 'queued');
  assert.equal((await store.getShot('shot-queued')).refsReleased, false);
  assert.deepEqual(await store.readBlobChunk(meta.blobId, 0), original);
});

test('startup cleanup marks a shot source_lost and journals it only when hasBinary explicitly returns false', async () => {
  const { store, baseBackend } = await makeStore();
  const original = enc('queued-video-missing');
  const meta = await store.beginBlobWrite({
    path: 'shots/missing.mp4',
    bytes: original.length,
    mimeType: 'video/mp4',
  });
  await store.writeBlobChunk(meta.blobId, 0, original);
  const ready = await store.commitBlobWrite(meta.blobId);
  await store.saveShotGroup([sharedShot('shot-gone', 1, ready)]);
  await baseBackend.deleteBinary(meta.blobId);

  const summary = await store.runStartupCleanup();
  assert.equal(summary.sourceLostShots, 1);
  assert.deepEqual(summary.sourceLostShotIds, ['shot-gone']);

  const shot = await store.getShot('shot-gone');
  assert.equal(shot.state, 'source_lost');
  assert.equal(shot.refsReleased, false);
  const journal = await store.listJournal('shot-gone');
  assert.equal(journal.length, 1);
  assert.equal(journal[0].phase, 'source_lost');
  assert.deepEqual(journal[0].detail.missingBlobIds, [meta.blobId]);
});
