import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createDirectReportStore,
  createHybridBinaryBackend,
  createMemoryDbDriver,
  createMemoryBinaryBackend,
} from '../src/directReport/store.js';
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
  STORAGE_BACKENDS,
  WRITING_ORPHAN_TTL_MS,
  sortShots,
  validateBlobMeta,
} from '../src/directReport/schema.js';
import {
  DEFAULT_LEASE_TTL_MS,
  acquireLeaseInState,
  expiresAtMs,
  fencingToken,
  isLeaseActive,
  ownerId,
  releaseLeaseInState,
  tabId,
  verifyLeaseOwnership,
} from '../src/directReport/lease.js';
import {
  RELAY_ERROR_CODES,
  isAllowedRelayOrigin,
  mapRelayErrorCode,
  sanitizeSaveShotGroupWireResult,
} from '../src/relay.js';

const enc = text => new TextEncoder().encode(text);

async function makeStore(initialNow = 1_800_000_000_000, customBinaryBackend = null, estimateStorage = undefined) {
  let nowMs = initialNow;
  const dbDriver = createMemoryDbDriver();
  const binaryBackend = customBinaryBackend || createMemoryBinaryBackend();
  const store = createDirectReportStore({ dbDriver, binaryBackend, now: () => nowMs, estimateStorage });
  await store.init();
  return {
    store,
    dbDriver,
    binaryBackend,
    now: () => nowMs,
    setNow: value => { nowMs = value; },
  };
}

async function saveBlob(store, { blobId, path = 'shots/video.mp4', mimeType = 'video/mp4', bytes, sha256, createdAtMs } = {}) {
  const data = bytes || enc('default-video-bytes');
  const meta = await store.beginBlobWrite({
    blobId,
    path,
    bytes: data.length,
    mimeType,
    sha256,
    createdAtMs,
  });
  const chunkSize = CHUNK_SIZE_BYTES;
  for (let index = 0, offset = 0; offset < data.length; index += 1, offset += chunkSize) {
    const chunk = data.subarray(offset, Math.min(data.length, offset + chunkSize));
    await store.writeBlobChunk(meta.blobId, index, chunk);
  }
  return store.commitBlobWrite({ blobId: meta.blobId, sha256 });
}

test('schema constants, media caps, storageBackend validation and sortShots deadlines/order', async () => {
  assert.equal(DB_NAME, 'sr-direct-report');
  assert.equal(DB_VERSION, 1);
  assert.equal(CHUNK_SIZE_BYTES, 4 * 1024 * 1024);
  assert.equal(WRITING_ORPHAN_TTL_MS, 60 * 60 * 1000);
  assert.equal(MAX_VIDEO_BYTES, 129_000_000);
  assert.equal(MAX_IMAGE_BYTES, 28_000_000);
  assert.equal(MAX_SHOT_TOTAL_BYTES, 178_000_000);
  assert.equal(MAX_STORE_TOTAL_BYTES, 2_000_000_000);
  assert.deepEqual([...ALLOWED_MEDIA_MIMES].sort(), ['image/jpeg', 'image/png', 'video/mp4']);
  assert.deepEqual(STORAGE_BACKENDS, ['opfs', 'idb', 'memory']);
  assert.deepEqual(SHOT_STATES, ['queued', 'submitting', 'submitted', 'failed', 'unknown_result', 'paused', 'source_lost', 'deleted']);

  for (const backend of ['opfs', 'idb', 'memory', undefined]) {
    assert.doesNotThrow(() => validateBlobMeta({
      blobId: 'b1',
      path: 'shots/a.mp4',
      bytes: 10,
      refCount: 0,
      state: 'ready',
      mimeType: 'video/mp4',
      sha256: null,
      createdAtMs: 1,
      storageBackend: backend,
    }));
  }
  assert.throws(() => validateBlobMeta({
    blobId: 'b1',
    path: 'shots/a.mp4',
    bytes: 10,
    refCount: 0,
    state: 'ready',
    mimeType: 'video/mp4',
    sha256: null,
    createdAtMs: 1,
    storageBackend: 's3',
  }), /INVALID_BLOB/);

  const shots = [
    { shotId: 'd-null', deadlineWallMs: null, order: 1, createdAtMs: 10 },
    { shotId: 'd-late', deadlineWallMs: 500, order: 2, createdAtMs: 10 },
    { shotId: 'd-early-b', deadlineWallMs: 100, order: 3, createdAtMs: 20 },
    { shotId: 'd-early-a', deadlineWallMs: 100, order: 2, createdAtMs: 30 },
    { shotId: 'd-early-created', deadlineWallMs: 100, order: 2, createdAtMs: 10 },
  ];
  assert.deepEqual(sortShots(shots, 'deadline').map(shot => shot.shotId),
    ['d-early-created', 'd-early-a', 'd-early-b', 'd-late', 'd-null']);
  assert.deepEqual(sortShots(shots, 'order').map(shot => shot.shotId),
    ['d-null', 'd-late', 'd-early-created', 'd-early-a', 'd-early-b']);
  assert.deepEqual(shots.map(shot => shot.shotId),
    ['d-null', 'd-late', 'd-early-b', 'd-early-a', 'd-early-created'], 'sortShots must not mutate input');
});

test('blob CRUD, chunk reads, shot group CRUD, deadline/order listing, journal and meta', async () => {
  const { store } = await makeStore();

  const data = enc('hello-direct-report-blob');
  const blob = await saveBlob(store, { bytes: data, path: 'shots/a.mp4', mimeType: 'video/mp4' });
  assert.equal(blob.state, 'ready');
  assert.equal(blob.bytes, data.length);
  assert.equal(blob.totalBytes, data.length);
  assert.equal(blob.refCount, 0);
  assert.equal(blob.storageBackend, null);
  assert.equal(typeof blob.sha256, 'string');
  assert.equal(blob.sha256.length, 64);
  assert.deepEqual(await store.readBlobChunk(blob.blobId, 0), data);
  assert.equal(await store.hasBlobBinary(blob.blobId), true);
  assert.equal((await store.getBlobMeta(blob.blobId)).path, 'shots/a.mp4');

  const collage = await saveBlob(store, { bytes: enc('collage'), path: 'shots/a.png', mimeType: 'image/png' });

  const shots = await store.saveShotGroup({
    groupId: 'group-1',
    groupSize: 2,
    shots: [
      {
        shotId: 'shot-late', order: 1, deadlineWallMs: 9000, plate: '12가3456',
        title: '제목1', body: '본문1', violationAtMs: 500,
        attachments: [
          { blobId: blob.blobId, role: 'video', name: 'a.mp4', mimeType: 'video/mp4', bytes: data.length, lastModifiedMs: 500 },
          { blobId: collage.blobId, role: 'collage', name: 'a.png', mimeType: 'image/png', bytes: 7, lastModifiedMs: 500 },
        ],
      },
      {
        shotId: 'shot-early', order: 2, deadlineWallMs: 1000, plate: '34나5678',
        title: '제목2', body: '본문2', violationAtMs: 500,
        attachments: [
          { blobId: blob.blobId, role: 'video', name: 'a.mp4', mimeType: 'video/mp4', bytes: data.length, lastModifiedMs: 500 },
        ],
      },
    ],
  });
  assert.deepEqual(shots.map(shot => shot.shotId), ['shot-late', 'shot-early']);
  assert.equal((await store.getBlobMeta(blob.blobId)).refCount, 2);
  assert.equal((await store.getBlobMeta(collage.blobId)).refCount, 1);

  assert.deepEqual((await store.listShots({ sort: 'deadline' })).map(shot => shot.shotId), ['shot-early', 'shot-late']);
  assert.deepEqual((await store.listShots({ sort: 'order' })).map(shot => shot.shotId), ['shot-late', 'shot-early']);
  assert.equal((await store.getShot('shot-late')).plate, '12가3456');

  const failed = await store.updateShotState('shot-late', 'failed');
  assert.equal(failed.state, 'failed');
  assert.equal((await store.getBlobMeta(blob.blobId)).refCount, 2);

  const journal = await store.appendJournal({ shotId: 'shot-late', attempt: 1, phase: 'submit_failed', detail: { code: 'NETWORK' } });
  assert.equal(journal.id, 1);
  await store.appendJournal({ shotId: 'shot-early', attempt: 2, phase: 'submitted', atWallMs: 12345 });
  assert.equal((await store.listJournal()).length, 2);
  assert.equal((await store.listJournal('shot-late'))[0].phase, 'submit_failed');
  assert.equal((await store.listJournal({ shotId: 'shot-early' }))[0].attempt, 2);

  await store.setMeta('cooldownUntilWallMs', 123456);
  await store.setMeta({ key: 'lease', value: { ownerId: 'tab-a', tabId: 7, fencingToken: 3, expiresAtMs: 99_999 } });
  assert.equal(await store.getMeta('cooldownUntilWallMs'), 123456);
  const lease = await store.getMeta('lease');
  assert.equal(lease.ownerId, 'tab-a');
  assert.equal(lease.fencingToken, 3);
  assert.equal(await store.getMeta('missing-key'), null);

  const summary = await store.getStatusSummary();
  assert.equal(summary.totalShots, 2);
  assert.equal(summary.shotsByState.queued, 1);
  assert.equal(summary.shotsByState.failed, 1);
  assert.equal(summary.totalBlobs, 2);
  assert.equal(summary.readyBlobs, 2);
  assert.equal(summary.cooldownUntilWallMs, 123456);
  assert.equal(summary.lease.ownerId, 'tab-a');

  await store.deleteShot('shot-early');
  assert.equal((await store.getShot('shot-early')).state, 'deleted');
  assert.deepEqual((await store.listShots()).map(shot => shot.shotId), ['shot-late']);
});

test('single tab lease state machine and verifyLeaseOwnership: renew, conflict, expiry, fencing token and ownership', () => {
  assert.equal(DEFAULT_LEASE_TTL_MS, 90_000);
  const t0 = 1_000_000;
  const first = acquireLeaseInState({ lease: null }, { ownerId: 'tab-a', tabId: 11, nowMs: t0 });
  assert.equal(first.acquired, true);
  assert.equal(ownerId(first.lease), 'tab-a');
  assert.equal(tabId(first.lease), 11);
  assert.equal(fencingToken(first.lease), 1);
  assert.equal(expiresAtMs(first.lease), t0 + DEFAULT_LEASE_TTL_MS);
  assert.equal(isLeaseActive(first.lease, t0 + 1), true);

  assert.deepEqual(
    verifyLeaseOwnership(null, { ownerId: 'tab-a', fencingToken: 1, nowMs: t0 }),
    { valid: false, reason: 'NO_LEASE', lease: null },
  );
  assert.deepEqual(
    verifyLeaseOwnership(first.lease, { ownerId: 'tab-a', fencingToken: 1, nowMs: t0 + 100 }),
    { valid: true, reason: null, lease: first.lease },
  );
  assert.deepEqual(
    verifyLeaseOwnership(first.lease, { ownerId: 'tab-b', fencingToken: 1, nowMs: t0 + 100 }),
    { valid: false, reason: 'LEASE_OWNER_MISMATCH', lease: first.lease },
  );
  assert.deepEqual(
    verifyLeaseOwnership(first.lease, { ownerId: 'tab-a', fencingToken: 2, nowMs: t0 + 100 }),
    { valid: false, reason: 'FENCING_TOKEN_MISMATCH', lease: first.lease },
  );
  assert.deepEqual(
    verifyLeaseOwnership(first.lease, { ownerId: 'tab-a', fencingToken: '1', nowMs: t0 + 100 }),
    { valid: false, reason: 'FENCING_TOKEN_MISMATCH', lease: first.lease },
  );
  assert.deepEqual(
    verifyLeaseOwnership(first.lease, { ownerId: 'tab-a', fencingToken: 1, nowMs: first.lease.expiresAtMs }),
    { valid: false, reason: 'LEASE_EXPIRED', lease: first.lease },
  );

  const renewed = acquireLeaseInState(
    { lease: first.lease },
    { ownerId: 'tab-a', tabId: 11, expectedFencingToken: 1, nowMs: t0 + 10_000, ttlMs: 5000 },
  );
  assert.equal(renewed.acquired, true);
  assert.equal(renewed.lease.fencingToken, 1);
  assert.equal(renewed.lease.expiresAtMs, t0 + 15_000);

  const wrongExpectedToken = acquireLeaseInState(
    { lease: renewed.lease },
    { ownerId: 'tab-a', tabId: 11, expectedFencingToken: 99, nowMs: t0 + 11_000 },
  );
  assert.deepEqual(wrongExpectedToken, {
    acquired: false,
    reason: 'FENCING_TOKEN_MISMATCH',
    lease: renewed.lease,
  });

  const conflict = acquireLeaseInState({ lease: renewed.lease }, { ownerId: 'tab-b', tabId: 12, nowMs: t0 + 11_000 });
  assert.deepEqual(conflict, { acquired: false, reason: 'LEASE_HELD', lease: renewed.lease });

  const afterExpiry = acquireLeaseInState({ lease: renewed.lease }, { ownerId: 'tab-b', tabId: 12, nowMs: t0 + 15_001 });
  assert.equal(afterExpiry.acquired, true);
  assert.equal(afterExpiry.lease.ownerId, 'tab-b');
  assert.equal(afterExpiry.lease.fencingToken, 2);

  assert.deepEqual(releaseLeaseInState({ lease: afterExpiry.lease }, { ownerId: 'tab-a' }),
    { released: false, reason: 'NOT_LEASE_OWNER' });
  assert.deepEqual(releaseLeaseInState({ lease: afterExpiry.lease }, { ownerId: 'tab-b' }),
    { released: true, lease: null });
  assert.deepEqual(releaseLeaseInState({ lease: null }, { ownerId: 'tab-b' }),
    { released: false, reason: 'NO_LEASE' });
});

test('isAllowedRelayOrigin allows only studio and local HTTP origins and rejects all safetyreport.go.kr and remote HTTP origins', () => {
  const allowed = [
    'https://safemap.worklazy.net',
    'https://safemap-dev.worklazy.net',
    'http://localhost',
    'http://127.0.0.1',
    'http://localhost:1',
    'http://localhost:5173',
    'http://127.0.0.1:4173',
    'http://127.0.0.1:65535',
  ];
  for (const origin of allowed) assert.equal(isAllowedRelayOrigin(origin), true, origin);

  const rejected = [
    '', null, undefined, '*', 'null',
    'http://www.safetyreport.go.kr',
    'https://www.safetyreport.go.kr',
    'http://safetyreport.go.kr',
    'https://safetyreport.go.kr',
    'http://safemap.worklazy.net',
    'http://safemap-dev.worklazy.net',
    'https://safemap.worklazy.net/',
    'https://safemap.worklazy.net:443',
    'https://sub.safemap.worklazy.net',
    'https://safemap.worklazy.net.evil.example',
    'https://safemap-dev.worklazy.net.evil.example',
    'https://evil.example',
    'http://evil.example',
    'https://localhost:5173',
    'https://127.0.0.1:5173',
    'http://localhost:0',
    'http://localhost:05173',
    'http://localhost:65536',
    'http://localhost:',
    'http://localhost/',
    'http://localhost:5173/',
    'http://localhost:5173/studio',
    'http://user@localhost:5173',
    'http://127.0.0.2:5173',
    'http://0.0.0.0:5173',
    'http://LOCALHOST:5173',
    'https://SAFEMAP.worklazy.net',
    'ftp://www.safetyreport.go.kr',
  ];
  for (const origin of rejected) assert.equal(isAllowedRelayOrigin(origin), false, String(origin));
});

test('saveShotGroup refuses to overwrite submitting, submitted and unknown_result shots while updating queued shots', async () => {
  const { store } = await makeStore();
  const videoSubmitted = await saveBlob(store, { bytes: enc('video-submitted'), path: 'shots/sub.mp4' });
  const videoSubmitting = await saveBlob(store, { bytes: enc('video-submitting'), path: 'shots/ing.mp4' });
  const videoUnknown = await saveBlob(store, { bytes: enc('video-unknown'), path: 'shots/unk.mp4' });
  const videoQueued = await saveBlob(store, { bytes: enc('video-queued'), path: 'shots/que.mp4' });

  await store.saveShotGroup([
    {
      shotId: 's-submitted',
      order: 1,
      plate: '11가1111',
      title: '원본 제출됨',
      body: '본문',
      attachments: [{ blobId: videoSubmitted.blobId, role: 'video', name: 'sub.mp4', mimeType: 'video/mp4', bytes: 15 }],
    },
    {
      shotId: 's-submitting',
      order: 2,
      plate: '22나2222',
      title: '원본 제출중',
      body: '본문',
      attachments: [{ blobId: videoSubmitting.blobId, role: 'video', name: 'ing.mp4', mimeType: 'video/mp4', bytes: 16 }],
    },
    {
      shotId: 's-unknown',
      order: 3,
      plate: '33다3333',
      title: '원본 미확정',
      body: '본문',
      attachments: [{ blobId: videoUnknown.blobId, role: 'video', name: 'unk.mp4', mimeType: 'video/mp4', bytes: 13 }],
    },
    {
      shotId: 's-queued',
      order: 4,
      plate: '44라4444',
      title: '원본 대기',
      body: '본문',
      attachments: [{ blobId: videoQueued.blobId, role: 'video', name: 'que.mp4', mimeType: 'video/mp4', bytes: 12 }],
    },
  ]);

  await store.updateShotState({ shotId: 's-submitted', state: 'submitted', sttemntNo: 'ST-777' });
  await store.updateShotState('s-submitting', 'submitting');
  await store.updateShotState('s-unknown', 'unknown_result');
  assert.equal(await store.getBlobMeta(videoSubmitted.blobId), null, 'submitted shot blob is already deleted');

  const replacement = await saveBlob(store, { bytes: enc('replacement-bytes'), path: 'shots/new.mp4' });
  const saved = await store.saveShotGroup([
    {
      shotId: 's-submitted',
      order: 10,
      plate: '99하9999',
      title: '덮어쓰기 시도 1',
      body: '덮어쓰기',
      attachments: [{ blobId: replacement.blobId, role: 'video', name: 'new.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 's-submitting',
      order: 11,
      plate: '99하9998',
      title: '덮어쓰기 시도 2',
      body: '덮어쓰기',
      attachments: [{ blobId: replacement.blobId, role: 'video', name: 'new.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 's-unknown',
      order: 12,
      plate: '99하9997',
      title: '덮어쓰기 시도 3',
      body: '덮어쓰기',
      attachments: [{ blobId: replacement.blobId, role: 'video', name: 'new.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 's-queued',
      order: 13,
      plate: '55마5555',
      title: '갱신된 대기',
      body: '본문 갱신',
      attachments: [{ blobId: replacement.blobId, role: 'video', name: 'new.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
  ]);

  assert.equal(saved[0].state, 'submitted');
  assert.equal(saved[0].sttemntNo, 'ST-777');
  assert.equal(saved[0].refsReleased, true);
  assert.equal(saved[0].plate, '11가1111');
  assert.equal(saved[1].state, 'submitting');
  assert.equal(saved[1].plate, '22나2222');
  assert.equal(saved[2].state, 'unknown_result');
  assert.equal(saved[2].plate, '33다3333');
  assert.equal(saved[3].state, 'queued');
  assert.equal(saved[3].plate, '55마5555');

  assert.equal((await store.getShot('s-submitted')).sttemntNo, 'ST-777');
  assert.equal((await store.getShot('s-submitting')).state, 'submitting');
  assert.equal((await store.getShot('s-unknown')).state, 'unknown_result');
  assert.equal((await store.getBlobMeta(replacement.blobId)).refCount, 1, 'protected shots must not increment replacement blob refCount');
  assert.equal((await store.getBlobMeta(videoQueued.blobId)).refCount, 0, 'replaced queued shot decrements old blob refCount');
});

test('beginBlobWrite blocks overwriting ready blobId and abortBlobWrite cleans up writing blobs only', async () => {
  const { store, binaryBackend } = await makeStore();
  const original = enc('immutable-ready-video');
  const ready = await saveBlob(store, { blobId: 'blob-fixed', bytes: original });
  assert.equal(ready.state, 'ready');

  await assert.rejects(
    store.beginBlobWrite({
      blobId: 'blob-fixed',
      path: 'shots/overwrite.mp4',
      bytes: 10,
      mimeType: 'video/mp4',
    }),
    /BLOB_ALREADY_READY/,
  );
  await assert.rejects(store.abortBlobWrite('blob-fixed'), /BLOB_ALREADY_READY/);
  assert.deepEqual(await store.readBlobChunk('blob-fixed', 0), original);

  const writing = await store.beginBlobWrite({
    blobId: 'blob-temp',
    path: 'shots/temp.mp4',
    totalBytes: 8,
    mimeType: 'video/mp4',
  });
  assert.equal(writing.bytes, 8);
  assert.equal(writing.totalBytes, 8);
  await store.writeBlobChunk(writing.blobId, 0, enc('tempdata'));
  assert.equal(await binaryBackend.hasBinary('blob-temp'), true);

  const aborted = await store.abortBlobWrite({ blobId: 'blob-temp' });
  assert.deepEqual(aborted, { blobId: 'blob-temp', aborted: true });
  assert.equal(await store.getBlobMeta('blob-temp'), null);
  assert.equal(await binaryBackend.hasBinary('blob-temp'), false);
  assert.deepEqual(await store.abortBlobWrite('blob-nonexistent'), { blobId: 'blob-nonexistent', aborted: false });
});

test('deleteQueuedShot and reorderQueuedShots operate strictly on queued shots and release refCount immediately', async () => {
  const { store, binaryBackend, setNow } = await makeStore();
  const shared = await saveBlob(store, { bytes: enc('shared-video-data') });
  const solo = await saveBlob(store, { bytes: enc('solo-video-data') });

  await store.saveShotGroup([
    {
      shotId: 'q-1',
      order: 1,
      plate: '11가1111',
      attachments: [{ blobId: shared.blobId, role: 'video', name: '1.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 'q-2',
      order: 2,
      plate: '22나2222',
      attachments: [{ blobId: shared.blobId, role: 'video', name: '2.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 'q-3',
      order: 3,
      plate: '33다3333',
      attachments: [{ blobId: solo.blobId, role: 'video', name: '3.mp4', mimeType: 'video/mp4', bytes: 15 }],
    },
    {
      shotId: 'q-4',
      order: 4,
      plate: '44라4444',
      attachments: [{ blobId: shared.blobId, role: 'video', name: '4.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
  ]);

  const reordered = await store.reorderQueuedShots(['q-3', 'q-1']);
  assert.deepEqual(reordered, { reordered: true, shotIds: ['q-3', 'q-1', 'q-2', 'q-4'] });
  const listedAfterReorder = await store.listShots({ sort: 'order' });
  assert.deepEqual(listedAfterReorder.map(shot => [shot.shotId, shot.order]), [
    ['q-3', 1],
    ['q-1', 2],
    ['q-2', 3],
    ['q-4', 4],
  ]);

  await assert.rejects(store.reorderQueuedShots(['q-1', 'q-1']), /INVALID_ARGUMENT/);
  await assert.rejects(store.reorderQueuedShots(['']), /INVALID_ARGUMENT/);
  await assert.rejects(store.reorderQueuedShots(null), /INVALID_ARGUMENT/);

  const missingSkip = await store.reorderQueuedShots(['missing-shot']);
  assert.deepEqual(missingSkip, { reordered: true, shotIds: ['q-3', 'q-1', 'q-2', 'q-4'] });
  assert.deepEqual((await store.listShots({ sort: 'order' })).map(shot => [shot.shotId, shot.order]), [
    ['q-3', 1],
    ['q-1', 2],
    ['q-2', 3],
    ['q-4', 4],
  ]);

  const deletedSolo = await store.deleteQueuedShot('q-3');
  assert.deepEqual(deletedSolo, {
    shotId: 'q-3',
    deleted: true,
    releasedBlobIds: [solo.blobId],
  });
  const deletedSoloShot = await store.getShot('q-3');
  assert.equal(deletedSoloShot.state, 'deleted');
  assert.equal(deletedSoloShot.refsReleased, true);
  assert.equal(await store.getBlobMeta(solo.blobId), null);
  assert.equal(await binaryBackend.hasBinary(solo.blobId), false);

  const deletedSharedOne = await store.deleteQueuedShot({ shotId: 'q-1' });
  assert.deepEqual(deletedSharedOne, {
    shotId: 'q-1',
    deleted: true,
    releasedBlobIds: [],
  });
  const deletedSharedShot = await store.getShot('q-1');
  assert.equal(deletedSharedShot.state, 'deleted');
  assert.equal(deletedSharedShot.refsReleased, true);
  assert.equal((await store.getBlobMeta(shared.blobId)).refCount, 2);
  assert.equal(await binaryBackend.hasBinary(shared.blobId), true);

  await assert.rejects(store.deleteQueuedShot('missing-shot'), /SHOT_NOT_FOUND/);
  await assert.rejects(store.deleteQueuedShot('q-3'), /SHOT_NOT_QUEUED/);

  let stepMs = 1_800_000_005_000;
  for (const nonQueuedState of ['paused', 'failed', 'source_lost', 'submitting', 'unknown_result', 'submitted']) {
    setNow(stepMs);
    stepMs += 1_000;
    await store.updateShotState('q-2', nonQueuedState);
    const snapshotQ2 = await store.getShot('q-2');
    await assert.rejects(store.deleteQueuedShot('q-2'), /SHOT_NOT_QUEUED/, nonQueuedState);

    setNow(stepMs);
    stepMs += 1_000;
    const skipRes = await store.reorderQueuedShots(['q-2', 'q-4', 'q-3', 'missing-shot']);
    assert.deepEqual(skipRes, { reordered: true, shotIds: ['q-4'] }, nonQueuedState);
    assert.deepEqual(await store.getShot('q-2'), snapshotQ2, `${nonQueuedState} shot must not be modified by reorderQueuedShots`);
    assert.equal((await store.getShot('q-4')).order, 1);
  }
});

test('saveShotGroup appends new order-0 or omitted-order shots behind existing shots and reorderQueuedShots skips submitted or deleted IDs without mutating them', async () => {
  const { store, setNow } = await makeStore(1_800_000_000_000);
  const firstVideo = await saveBlob(store, { bytes: enc('video-shot-1'), path: 'shots/1.mp4' });
  const sharedVideo = await saveBlob(store, { bytes: enc('video-queued-rest'), path: 'shots/rest.mp4' });

  // 1. Load 3 initial shots (shot-1, shot-2, shot-3), then transition shot-1 to submitted.
  await store.saveShotGroup([
    {
      shotId: 'shot-1',
      order: 1,
      plate: '11가1111',
      title: '1번 탄',
      body: '본문 1',
      attachments: [{ blobId: firstVideo.blobId, role: 'video', name: '1.mp4', mimeType: 'video/mp4', bytes: 12 }],
    },
    {
      shotId: 'shot-2',
      order: 2,
      plate: '22나2222',
      title: '2번 탄',
      body: '본문 2',
      attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '2.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 'shot-3',
      order: 3,
      plate: '33다3333',
      title: '3번 탄',
      body: '본문 3',
      attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '3.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
  ]);

  setNow(1_800_000_010_000);
  await store.updateShotState({ shotId: 'shot-1', state: 'submitted', sttemntNo: '1270000001' });
  const shot1SubmittedSnapshot = await store.getShot('shot-1');
  assert.equal(shot1SubmittedSnapshot.state, 'submitted');
  assert.equal(shot1SubmittedSnapshot.sttemntNo, '1270000001');
  assert.equal(shot1SubmittedSnapshot.refsReleased, true);
  assert.equal(shot1SubmittedSnapshot.order, 1);
  assert.equal(shot1SubmittedSnapshot.updatedAtMs, 1_800_000_010_000);

  // 2. Add shot-4 with order: 0 and shot-5 with order omitted; verify both append behind existing queued shots.
  setNow(1_800_000_020_000);
  const saved4 = await store.saveShotGroup([{
    shotId: 'shot-4',
    order: 0,
    plate: '44라4444',
    title: '4번 탄',
    body: '본문 4',
    attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '4.mp4', mimeType: 'video/mp4', bytes: 17 }],
  }]);
  assert.equal(saved4[0].order, 4);

  setNow(1_800_000_030_000);
  const saved5 = await store.saveShotGroup([{
    shotId: 'shot-5',
    plate: '55마5555',
    title: '5번 탄',
    body: '본문 5',
    attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '5.mp4', mimeType: 'video/mp4', bytes: 17 }],
  }]);
  assert.equal(saved5[0].order, 5);

  const queuedBeforeReorder = (await store.listShots({ sort: 'order' })).filter(shot => shot.state === 'queued');
  assert.deepEqual(
    queuedBeforeReorder.map(shot => [shot.shotId, shot.order]),
    [
      ['shot-2', 2],
      ['shot-3', 3],
      ['shot-4', 4],
      ['shot-5', 5],
    ],
  );
  assert.deepEqual(await store.getShot('shot-1'), shot1SubmittedSnapshot);

  // 3. Reorder with submitted shot-1 included (and shot-5 omitted to verify remaining queued order preservation).
  setNow(1_800_000_040_000);
  const reorderRes1 = await store.reorderQueuedShots(['shot-1', 'shot-4', 'shot-3', 'shot-2']);
  assert.deepEqual(reorderRes1, {
    reordered: true,
    shotIds: ['shot-4', 'shot-3', 'shot-2', 'shot-5'],
  });

  const queuedAfterReorder1 = (await store.listShots({ sort: 'order' })).filter(shot => shot.state === 'queued');
  assert.deepEqual(
    queuedAfterReorder1.map(shot => [shot.shotId, shot.order]),
    [
      ['shot-4', 1],
      ['shot-3', 2],
      ['shot-2', 3],
      ['shot-5', 4],
    ],
  );
  assert.deepEqual(await store.getShot('shot-1'), shot1SubmittedSnapshot);

  // Delete shot-5 on portal side, then reorder passing submitted shot-1, deleted shot-5, and a nonexistent ID.
  setNow(1_800_000_050_000);
  const deleted5 = await store.deleteQueuedShot('shot-5');
  assert.deepEqual(deleted5, {
    shotId: 'shot-5',
    deleted: true,
    releasedBlobIds: [],
  });
  const shot5DeletedSnapshot = await store.getShot('shot-5');
  assert.equal(shot5DeletedSnapshot.state, 'deleted');
  assert.equal(shot5DeletedSnapshot.refsReleased, true);
  const shot3BeforeSecondReorder = await store.getShot('shot-3');

  setNow(1_800_000_060_000);
  const reorderRes2 = await store.reorderQueuedShots({
    shotIds: ['shot-1', 'shot-5', 'missing-from-store', 'shot-2', 'shot-3', 'shot-4'],
  });
  assert.deepEqual(reorderRes2, {
    reordered: true,
    shotIds: ['shot-2', 'shot-3', 'shot-4'],
  });

  const queuedAfterReorder2 = (await store.listShots({ sort: 'order' })).filter(shot => shot.state === 'queued');
  assert.deepEqual(
    queuedAfterReorder2.map(shot => [shot.shotId, shot.order]),
    [
      ['shot-2', 1],
      ['shot-3', 2],
      ['shot-4', 3],
    ],
  );
  assert.equal((await store.getShot('shot-3')).updatedAtMs, shot3BeforeSecondReorder.updatedAtMs, 'unchanged order must not rewrite updatedAtMs');
  assert.equal((await store.getShot('shot-2')).updatedAtMs, 1_800_000_060_000);
  assert.equal((await store.getShot('shot-4')).updatedAtMs, 1_800_000_060_000);
  assert.deepEqual(await store.getShot('shot-1'), shot1SubmittedSnapshot);
  assert.deepEqual(await store.getShot('shot-5'), shot5DeletedSnapshot);

  // Explicit order > maxExistingOrder on a new shot and order: 0 on an empty store keep existing behavior.
  const explicitHigh = await store.saveShotGroup([{
    shotId: 'shot-explicit-10',
    order: 10,
    plate: '66바6666',
    attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '10.mp4', mimeType: 'video/mp4', bytes: 17 }],
  }]);
  assert.equal(explicitHigh[0].order, 10);

  // Mixed batch (submitted protected + existing queued update + two new shots with order: 0 and omitted order).
  const mixedSaved = await store.saveShotGroup([
    {
      shotId: 'shot-1',
      order: 0,
      plate: '99하9999',
      title: '덮어쓰기 차단 확인',
      attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '1.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 'shot-2',
      order: 1,
      plate: '22나2222',
      title: '2번 탄 수정',
      attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '2.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 'shot-6',
      order: 0,
      plate: '60거6060',
      attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '6.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
    {
      shotId: 'shot-7',
      plate: '70너7070',
      attachments: [{ blobId: sharedVideo.blobId, role: 'video', name: '7.mp4', mimeType: 'video/mp4', bytes: 17 }],
    },
  ]);
  assert.deepEqual(mixedSaved[0], shot1SubmittedSnapshot);
  assert.equal(mixedSaved[1].order, 1);
  assert.equal(mixedSaved[1].title, '2번 탄 수정');
  assert.equal(mixedSaved[2].order, 11);
  assert.equal(mixedSaved[3].order, 12);

  const { store: emptyStore } = await makeStore();
  const emptyBlob = await saveBlob(emptyStore, { bytes: enc('empty-store-video') });
  const emptySaved = await emptyStore.saveShotGroup([{
    shotId: 'empty-zero',
    order: 0,
    plate: '77사7777',
    attachments: [{ blobId: emptyBlob.blobId, role: 'video', name: '0.mp4', mimeType: 'video/mp4', bytes: 17 }],
  }]);
  assert.equal(emptySaved[0].order, 0);
});

test('media MIME allowlist, .webp rejection, byte caps and store quota enforcement', async () => {
  const { store } = await makeStore();

  for (const badBytes of [0, -1, 1.5, '10', null]) {
    await assert.rejects(
      store.beginBlobWrite({ path: 'shots/a.mp4', bytes: badBytes, mimeType: 'video/mp4' }),
      /INVALID_ARGUMENT/,
    );
  }
  for (const badMime of ['image/webp', 'application/octet-stream', 'video/webm', 'text/plain', '']) {
    await assert.rejects(
      store.beginBlobWrite({ path: 'shots/a.bin', bytes: 100, mimeType: badMime }),
      /UNSUPPORTED_MEDIA_TYPE/,
    );
  }
  for (const webpPath of ['shots/a.webp', 'shots/A.WEBP', 'shots/collage.WebP ']) {
    await assert.rejects(
      store.beginBlobWrite({ path: webpPath, bytes: 100, mimeType: 'image/png' }),
      /UNSUPPORTED_MEDIA_TYPE/,
    );
  }

  await assert.rejects(
    store.beginBlobWrite({ path: 'shots/over.mp4', bytes: 129_000_001, mimeType: 'video/mp4' }),
    /PAYLOAD_TOO_LARGE/,
  );
  await assert.rejects(
    store.beginBlobWrite({ path: 'shots/over.png', bytes: 28_000_001, mimeType: 'image/png' }),
    /PAYLOAD_TOO_LARGE/,
  );
  await assert.rejects(
    store.beginBlobWrite({ path: 'shots/over.jpg', bytes: 28_000_001, mimeType: 'image/jpeg' }),
    /PAYLOAD_TOO_LARGE/,
  );

  // Store total quota: 15 * 129,000,000 + 28,000,000 + 28,000,000 = 1,991,000,000 of 2,000,000,000 used.
  const quotaBlobs = [];
  for (let index = 0; index < 15; index += 1) {
    quotaBlobs.push(await store.beginBlobWrite({
      blobId: `q-v${index}`,
      path: `shots/v${index}.mp4`,
      bytes: 129_000_000,
      mimeType: 'video/mp4',
    }));
  }
  quotaBlobs.push(await store.beginBlobWrite({ blobId: 'q-i1', path: 'shots/i1.png', bytes: 28_000_000, mimeType: 'image/png' }));
  quotaBlobs.push(await store.beginBlobWrite({ blobId: 'q-i2', path: 'shots/i2.jpg', bytes: 28_000_000, mimeType: 'image/jpeg' }));
  await assert.rejects(
    store.beginBlobWrite({ blobId: 'q-last-over', path: 'shots/last.jpg', bytes: 9_000_001, mimeType: 'image/jpeg' }),
    /STORAGE_QUOTA_EXCEEDED/,
  );
  const qLast = await store.beginBlobWrite({ blobId: 'q-last-exact', path: 'shots/last.jpg', bytes: 9_000_000, mimeType: 'image/jpeg' });
  assert.equal(qLast.bytes, 9_000_000);
  quotaBlobs.push(qLast);
  // Retrying the same writing blobId excludes its existing bytes from the 2,000,000,000 cap.
  const retriedLast = await store.beginBlobWrite({ blobId: 'q-last-exact', path: 'shots/last.jpg', bytes: 9_000_000, mimeType: 'image/jpeg' });
  assert.equal(retriedLast.blobId, 'q-last-exact');
  for (const blob of quotaBlobs) await store.abortBlobWrite(blob.blobId);

  // writeBlobChunk bounds and SHA-256 verification on <= 64 MiB blobs.
  const small = await store.beginBlobWrite({ path: 'shots/small.mp4', bytes: 5, mimeType: 'video/mp4' });
  await assert.rejects(store.writeBlobChunk(small.blobId, 0, new Uint8Array(0)), /INVALID_ARGUMENT/);
  await assert.rejects(store.writeBlobChunk(small.blobId, 0, enc('123456')), /INVALID_ARGUMENT/);
  await assert.rejects(store.writeBlobChunk(small.blobId, 1, enc('1')), /INVALID_ARGUMENT/);
  await assert.rejects(store.commitBlobWrite({ blobId: small.blobId, sha256: '0'.repeat(64) }), /BLOB_INCOMPLETE/);
  await store.writeBlobChunk(small.blobId, 0, enc('12345'));
  await assert.rejects(store.commitBlobWrite({ blobId: small.blobId, sha256: '0'.repeat(64) }), /BLOB_INCOMPLETE/);
  const committedSmall = await store.commitBlobWrite(small.blobId);
  assert.equal(committedSmall.state, 'ready');

  // saveShotGroup attachment media/cap checks (including shot total 178,000,001 B).
  await assert.rejects(
    store.saveShotGroup([{
      shotId: 'bad-zero',
      attachments: [{ blobId: committedSmall.blobId, role: 'video', name: 'a.mp4', mimeType: 'video/mp4', bytes: 0 }],
    }]),
    /INVALID_ARGUMENT/,
  );
  await assert.rejects(
    store.saveShotGroup([{
      shotId: 'bad-webp-mime',
      attachments: [{ blobId: committedSmall.blobId, role: 'collage', name: 'a.png', mimeType: 'image/webp', bytes: 5 }],
    }]),
    /UNSUPPORTED_MEDIA_TYPE/,
  );
  await assert.rejects(
    store.saveShotGroup([{
      shotId: 'bad-webp-ext',
      attachments: [{ blobId: committedSmall.blobId, role: 'collage', name: 'a.webp', mimeType: 'image/png', bytes: 5 }],
    }]),
    /UNSUPPORTED_MEDIA_TYPE/,
  );
  await assert.rejects(
    store.saveShotGroup([{
      shotId: 'bad-mismatch-bytes',
      attachments: [{ blobId: committedSmall.blobId, role: 'video', name: 'a.mp4', mimeType: 'video/mp4', bytes: 4 }],
    }]),
    /INVALID_ATTACHMENT/,
  );
  await assert.rejects(
    store.saveShotGroup([{
      shotId: 'bad-shot-total',
      attachments: [
        { blobId: committedSmall.blobId, role: 'video', name: 'v1.mp4', mimeType: 'video/mp4', bytes: 129_000_000 },
        { blobId: committedSmall.blobId, role: 'collage', name: 'c1.png', mimeType: 'image/png', bytes: 28_000_000 },
        { blobId: committedSmall.blobId, role: 'collage', name: 'c2.jpg', mimeType: 'image/jpeg', bytes: 21_000_001 },
      ],
    }]),
    /PAYLOAD_TOO_LARGE/,
  );
});

test('commitBlobWrite validates every chunk for blobs larger than 64 MiB (68 MiB virtual chunk backend)', async () => {
  const virtualChunks = new Map();
  const virtualBackend = {
    name: 'opfs',
    async writeChunk(blobId, index, bytes) {
      let map = virtualChunks.get(blobId);
      if (!map) {
        map = new Map();
        virtualChunks.set(blobId, map);
      }
      map.set(index, bytes.byteLength);
      return { blobId, index, bytes: bytes.byteLength };
    },
    async inspectChunks(blobId) {
      const map = virtualChunks.get(blobId);
      if (!map) return { indices: [], totalBytes: 0 };
      const indices = [...map.keys()].sort((a, b) => a - b);
      let totalBytes = 0;
      for (const index of indices) totalBytes += map.get(index);
      return { indices, totalBytes };
    },
    async hasBinary(blobId) {
      return (virtualChunks.get(blobId)?.size ?? 0) > 0;
    },
    async deleteBinary(blobId) {
      return virtualChunks.delete(blobId);
    },
  };

  const { store } = await makeStore(1_800_000_000_000, virtualBackend);
  const total68MiB = 68 * 1024 * 1024; // 17 chunks of 4 MiB
  const chunkCount = 17;
  const meta = await store.beginBlobWrite({
    blobId: 'blob-68m',
    path: 'shots/large.mp4',
    bytes: total68MiB,
    mimeType: 'video/mp4',
    sha256: 'a'.repeat(64),
  });

  // Populate 16 of 17 chunks (chunk 8 missing).
  const byBlob = new Map();
  for (let index = 0; index < chunkCount; index += 1) {
    if (index !== 8) byBlob.set(index, CHUNK_SIZE_BYTES);
  }
  virtualChunks.set(meta.blobId, byBlob);
  await assert.rejects(store.commitBlobWrite(meta.blobId), /BLOB_INCOMPLETE/);

  // All 17 indices present, but chunk 8 is 1 byte short.
  byBlob.set(8, CHUNK_SIZE_BYTES - 1);
  await assert.rejects(store.commitBlobWrite(meta.blobId), /BLOB_INCOMPLETE/);

  // Restore exact size on chunk 8, add unexpected extra chunk 17.
  byBlob.set(8, CHUNK_SIZE_BYTES);
  byBlob.set(17, 10);
  await assert.rejects(store.commitBlobWrite(meta.blobId), /BLOB_INCOMPLETE/);

  // Exact 17 chunks summing to 68 MiB succeeds.
  byBlob.delete(17);
  const ready = await store.commitBlobWrite(meta.blobId);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.bytes, total68MiB);
  assert.equal(ready.storageBackend, 'opfs');
});

test('dual backend (opfs + idb): idb blob stays readable, preserved and deletable after opfs comes online, and opfs errors never silently fall back', async () => {
  let opfsOnline = false;
  const opfsMem = createMemoryBinaryBackend();
  const idbMem = createMemoryBinaryBackend();
  const hybrid = createHybridBinaryBackend({
    openOpfs: async () => {
      if (!opfsOnline) throw new Error('STORE_UNAVAILABLE');
      return {
        ...opfsMem,
        name: 'opfs',
        readChunk: async (blobId, index) => {
          if (!opfsOnline) throw new Error('STORE_UNAVAILABLE');
          return opfsMem.readChunk(blobId, index);
        },
        hasBinary: async blobId => {
          if (!opfsOnline) throw new Error('STORE_UNAVAILABLE');
          return opfsMem.hasBinary(blobId);
        },
        inspectChunks: async blobId => {
          if (!opfsOnline) throw new Error('STORE_UNAVAILABLE');
          return opfsMem.inspectChunks(blobId);
        },
        deleteBinary: async blobId => {
          if (!opfsOnline) throw new Error('STORE_UNAVAILABLE');
          return opfsMem.deleteBinary(blobId);
        },
      };
    },
    openIdb: async () => ({ ...idbMem, name: 'idb' }),
  });

  const { store } = await makeStore(1_800_000_000_000, hybrid);

  // 1. OPFS offline -> blob saved to IDB.
  const idbData = enc('saved-while-opfs-offline');
  const idbBlob = await saveBlob(store, { blobId: 'blob-in-idb', bytes: idbData });
  assert.equal(idbBlob.storageBackend, 'idb');
  assert.equal(await idbMem.hasBinary('blob-in-idb'), true);
  assert.equal(await opfsMem.hasBinary('blob-in-idb'), false);

  await store.saveShotGroup([{
    shotId: 'shot-idb',
    order: 1,
    plate: '12가3456',
    attachments: [{ blobId: idbBlob.blobId, role: 'video', name: 'idb.mp4', mimeType: 'video/mp4', bytes: idbData.length }],
  }]);

  // 2. OPFS comes online -> new blob saved to OPFS, while IDB blob remains fully accessible and survives cleanup.
  opfsOnline = true;
  const opfsData = enc('saved-after-opfs-online');
  const opfsBlob = await saveBlob(store, { blobId: 'blob-in-opfs', bytes: opfsData });
  assert.equal(opfsBlob.storageBackend, 'opfs');
  assert.equal(await opfsMem.hasBinary('blob-in-opfs'), true);
  assert.equal(await idbMem.hasBinary('blob-in-opfs'), false);

  await store.saveShotGroup([{
    shotId: 'shot-opfs',
    order: 2,
    plate: '34나5678',
    attachments: [{ blobId: opfsBlob.blobId, role: 'video', name: 'opfs.mp4', mimeType: 'video/mp4', bytes: opfsData.length }],
  }]);

  assert.deepEqual(await store.readBlobChunk('blob-in-idb', 0), idbData);
  assert.equal(await store.hasBlobBinary('blob-in-idb'), true);
  const cleanup = await store.runStartupCleanup();
  assert.equal(cleanup.sourceLostShots, 0);
  assert.equal((await store.getShot('shot-idb')).state, 'queued');
  assert.equal(await idbMem.hasBinary('blob-in-idb'), true);

  // OPFS becomes temporarily unavailable during startup cleanup: queued OPFS shot must stay queued and cleanup must propagate the error.
  opfsOnline = false;
  await assert.rejects(store.runStartupCleanup(), /STORE_UNAVAILABLE/);
  const opfsShotAfterError = await store.getShot('shot-opfs');
  assert.equal(opfsShotAfterError.state, 'queued');
  assert.equal(opfsShotAfterError.refsReleased, false);
  assert.equal((await store.listJournal('shot-opfs')).some(entry => entry.phase === 'source_lost'), false);

  opfsOnline = true;
  assert.equal((await store.getShot('shot-opfs')).state, 'queued');
  assert.deepEqual(await store.readBlobChunk('blob-in-opfs', 0), opfsData);
  assert.equal((await store.listShots()).some(shot => shot.shotId === 'shot-opfs' && shot.state === 'queued'), true);

  assert.deepEqual(await store.deleteQueuedShot('shot-idb'), {
    shotId: 'shot-idb',
    deleted: true,
    releasedBlobIds: ['blob-in-idb'],
  });
  assert.equal(await store.getBlobMeta('blob-in-idb'), null);
  assert.equal(await idbMem.hasBinary('blob-in-idb'), false);

  // 3. If OPFS goes offline later, reading an 'opfs' blob must throw STORE_UNAVAILABLE (never fall back to empty IDB).
  opfsOnline = false;
  await assert.rejects(store.readBlobChunk('blob-in-opfs', 0), /STORE_UNAVAILABLE/);
});

function loadRelayMessageSchema() {
  return JSON.parse(readFileSync('contracts/direct-report-v1/schema/relay-message.schema.json', 'utf8'));
}

function resolveSchemaRef(rootSchema, ref) {
  if (typeof ref !== 'string') throw new Error(`Invalid $ref: ${String(ref)}`);
  if (!ref.startsWith('#/')) {
    return JSON.parse(readFileSync(`contracts/direct-report-v1/schema/${ref}`, 'utf8'));
  }
  const parts = ref.slice(2).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let node = rootSchema;
  for (const part of parts) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, part)) {
      throw new Error(`Unresolved schema $ref: ${ref}`);
    }
    node = node[part];
  }
  return node;
}

function matchesSchemaType(value, expectedType) {
  if (expectedType === 'null') return value === null;
  if (expectedType === 'boolean') return typeof value === 'boolean';
  if (expectedType === 'string') return typeof value === 'string';
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return false;
}

function validateJsonSchema(rootSchema, subSchema, value, path = '$') {
  if (subSchema.$ref) {
    const resolved = resolveSchemaRef(rootSchema, subSchema.$ref);
    const nextRoot = subSchema.$ref.startsWith('#/') ? rootSchema : resolved;
    return validateJsonSchema(nextRoot, resolved, value, path);
  }
  const errors = [];
  if (subSchema.type !== undefined) {
    const types = Array.isArray(subSchema.type) ? subSchema.type : [subSchema.type];
    if (!types.some(t => matchesSchemaType(value, t))) {
      errors.push(`${path}: expected type ${JSON.stringify(subSchema.type)}, got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }
  if (Object.hasOwn(subSchema, 'const') && !Object.is(value, subSchema.const)) {
    errors.push(`${path}: expected const ${JSON.stringify(subSchema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(subSchema.enum) && !subSchema.enum.some(item => Object.is(item, value))) {
    errors.push(`${path}: ${JSON.stringify(value)} not in enum ${JSON.stringify(subSchema.enum)}`);
  }
  if (typeof value === 'string') {
    const len = [...value].length;
    if (typeof subSchema.minLength === 'number' && len < subSchema.minLength) {
      errors.push(`${path}: length ${len} < minLength ${subSchema.minLength}`);
    }
    if (typeof subSchema.maxLength === 'number' && len > subSchema.maxLength) {
      errors.push(`${path}: length ${len} > maxLength ${subSchema.maxLength}`);
    }
    if (typeof subSchema.pattern === 'string' && !(new RegExp(subSchema.pattern).test(value))) {
      errors.push(`${path}: ${JSON.stringify(value)} failed pattern ${subSchema.pattern}`);
    }
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof subSchema.minimum === 'number' && value < subSchema.minimum) {
      errors.push(`${path}: ${value} < minimum ${subSchema.minimum}`);
    }
    if (typeof subSchema.maximum === 'number' && value > subSchema.maximum) {
      errors.push(`${path}: ${value} > maximum ${subSchema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof subSchema.minItems === 'number' && value.length < subSchema.minItems) {
      errors.push(`${path}: length ${value.length} < minItems ${subSchema.minItems}`);
    }
    if (typeof subSchema.maxItems === 'number' && value.length > subSchema.maxItems) {
      errors.push(`${path}: length ${value.length} > maxItems ${subSchema.maxItems}`);
    }
    if (subSchema.uniqueItems === true) {
      const seen = new Set();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) {
          errors.push(`${path}: duplicate item ${key}`);
          break;
        }
        seen.add(key);
      }
    }
    if (subSchema.items && typeof subSchema.items === 'object') {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(...validateJsonSchema(rootSchema, subSchema.items, value[i], `${path}[${i}]`));
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(subSchema.required)) {
      for (const reqKey of subSchema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${path}: missing required key ${JSON.stringify(reqKey)}`);
        }
      }
    }
    const props = subSchema.properties || {};
    if (subSchema.additionalProperties === false) {
      const allowed = new Set(Object.keys(props));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
          errors.push(`${path}: additional property ${JSON.stringify(key)} is not allowed`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) {
        errors.push(...validateJsonSchema(rootSchema, propSchema, value[key], `${path}.${key}`));
      }
    }
  }
  if (Array.isArray(subSchema.oneOf)) {
    const matched = [];
    const details = [];
    for (let i = 0; i < subSchema.oneOf.length; i += 1) {
      const branchErrors = validateJsonSchema(rootSchema, subSchema.oneOf[i], value, `${path}.oneOf[${i}]`);
      if (branchErrors.length === 0) matched.push(i);
      else details.push(`[${i}] ${branchErrors.join('; ')}`);
    }
    if (matched.length !== 1) {
      errors.push(`${path}: expected 1 oneOf match, got ${matched.length} (${matched.join(',') || details.join(' | ')})`);
    }
  }
  if (Array.isArray(subSchema.allOf)) {
    for (let i = 0; i < subSchema.allOf.length; i += 1) {
      errors.push(...validateJsonSchema(rootSchema, subSchema.allOf[i], value, `${path}.allOf[${i}]`));
    }
  }
  if (Array.isArray(subSchema.anyOf)) {
    const ok = subSchema.anyOf.some((branch, i) => validateJsonSchema(rootSchema, branch, value, `${path}.anyOf[${i}]`).length === 0);
    if (!ok) errors.push(`${path}: matched 0 anyOf branches`);
  }
  if (subSchema.not && validateJsonSchema(rootSchema, subSchema.not, value, `${path}.not`).length === 0) {
    errors.push(`${path}: matched forbidden not-schema`);
  }
  if (subSchema.if) {
    const condOk = validateJsonSchema(rootSchema, subSchema.if, value, `${path}.if`).length === 0;
    if (condOk && subSchema.then) {
      errors.push(...validateJsonSchema(rootSchema, subSchema.then, value, `${path}.then`));
    } else if (!condOk && subSchema.else) {
      errors.push(...validateJsonSchema(rootSchema, subSchema.else, value, `${path}.else`));
    }
  }
  return errors;
}

function assertValidStoreRpcResultEnvelope(relaySchema, envelope, label = '') {
  const defErrors = validateJsonSchema(relaySchema, relaySchema.$defs.SR_DR_STORE_RPC_RESULT, envelope, 'SR_DR_STORE_RPC_RESULT');
  assert.deepEqual(defErrors, [], `${label} SR_DR_STORE_RPC_RESULT schema violation: ${defErrors.join('\n')}`);
  const rootErrors = validateJsonSchema(relaySchema, relaySchema, envelope, 'relayMessage');
  assert.deepEqual(rootErrors, [], `${label} root relay-message.schema.json violation: ${rootErrors.join('\n')}`);
}

test('SR_DR_STORE_RPC_RESULT wire schema conformance: sanitizeSaveShotGroupWireResult, deleteQueuedShot, reorderQueuedShots and mapRelayErrorCode', async () => {
  const relaySchema = loadRelayMessageSchema();

  // Sanity check that the schema validator catches legacy/non-conforming payloads and additionalProperties violations.
  assert.ok(
    validateJsonSchema(relaySchema, relaySchema.$defs.SR_DR_STORE_RPC_RESULT, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: 'req-legacy-reorder',
      ok: true,
      data: { reordered: true, queuedCount: 2, skippedNonQueuedCount: 1 },
    }).length > 0,
    'legacy reorderQueuedShots shape must be rejected by SR_DR_STORE_RPC_RESULT',
  );
  assert.ok(
    validateJsonSchema(relaySchema, relaySchema.$defs.SR_DR_STORE_RPC_RESULT, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: 'req-legacy-delete',
      ok: true,
      data: { shotId: 'q-1', state: 'deleted', refsReleased: true },
    }).length > 0,
    'legacy deleteQueuedShot record shape must be rejected by SR_DR_STORE_RPC_RESULT',
  );
  assert.ok(
    validateJsonSchema(relaySchema, relaySchema.$defs.SR_DR_STORE_RPC_RESULT, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: 'req-bad-errcode',
      ok: false,
      error: 'SHOT_NOT_QUEUED',
      errorCode: 'SHOT_NOT_QUEUED',
    }).length > 0,
    'unmapped errorCode SHOT_NOT_QUEUED must be rejected by nullableErrorCode.enum',
  );
  assert.ok(
    validateJsonSchema(relaySchema, relaySchema.$defs.SR_DR_STORE_RPC_RESULT, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: 'req-extra-top',
      ok: true,
      data: { reordered: true, shotIds: ['q-1'] },
      extra: true,
    }).length > 0,
    'unexpected top-level property must be rejected by additionalProperties: false',
  );
  assert.ok(
    validateJsonSchema(relaySchema, relaySchema.$defs.SR_DR_STORE_RPC_RESULT, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: 'req-bad-safeid',
      ok: true,
      data: { reordered: true, shotIds: ['..'] },
    }).length > 0,
    'unsafe shotId ".." must be rejected by safeId pattern',
  );

  // Verify RELAY_ERROR_CODES and mapRelayErrorCode complete mapping table.
  const schemaErrorCodes = relaySchema.$defs.nullableErrorCode.enum.filter(code => code !== null);
  assert.deepEqual([...RELAY_ERROR_CODES].sort(), [...schemaErrorCodes].sort());
  assert.equal(RELAY_ERROR_CODES.size, 16);

  for (const canonical of schemaErrorCodes) {
    assert.equal(mapRelayErrorCode(canonical), canonical, canonical);
  }
  const expectedAliases = [
    ['SHOT_NOT_QUEUED', 'SHOT_LOCKED'],
    ['INVALID_ARGUMENT', 'INVALID_PAYLOAD'],
    ['INVALID_SHOT', 'INVALID_PAYLOAD'],
    ['INVALID_BLOB', 'INVALID_PAYLOAD'],
    ['INVALID_ATTACHMENT', 'INVALID_PAYLOAD'],
    ['INVALID_JOURNAL', 'INVALID_PAYLOAD'],
    ['INVALID_LEASE', 'INVALID_PAYLOAD'],
    ['INVALID_QUERY', 'INVALID_PAYLOAD'],
    ['UNSUPPORTED_MEDIA_TYPE', 'INVALID_MIME'],
    ['UNSUPPORTED_MIME_TYPE', 'INVALID_MIME'],
    ['PAYLOAD_TOO_LARGE', 'SIZE_LIMIT_EXCEEDED'],
    ['BLOB_SIZE_EXCEEDED', 'SIZE_LIMIT_EXCEEDED'],
    ['SHOT_TOTAL_SIZE_EXCEEDED', 'SIZE_LIMIT_EXCEEDED'],
    ['STORAGE_QUOTA_EXCEEDED', 'STORE_QUOTA_EXCEEDED'],
    ['STORE_TOTAL_SIZE_EXCEEDED', 'STORE_QUOTA_EXCEEDED'],
    ['BLOB_NOT_READY', 'BLOB_INCOMPLETE'],
    ['MISSING_CHUNK', 'BLOB_INCOMPLETE'],
    ['CHUNK_SIZE_MISMATCH', 'BLOB_INCOMPLETE'],
    ['SHA256_MISMATCH', 'BLOB_INCOMPLETE'],
    ['FORBIDDEN', 'FORBIDDEN_METHOD'],
    ['INFER_FRAME_UNAVAILABLE', 'INFER_UNAVAILABLE'],
    ['REQUEST_FAILED', 'INTERNAL_ERROR'],
    ['EXTENSION_UNAVAILABLE', 'INTERNAL_ERROR'],
    ['STORE_UNAVAILABLE', 'INTERNAL_ERROR'],
    ['UNCLASSIFIED_CUSTOM_ERROR', 'INTERNAL_ERROR'],
    ['toString', 'INTERNAL_ERROR'],
  ];
  for (const [rawCode, expectedMapped] of expectedAliases) {
    const mapped = mapRelayErrorCode(rawCode);
    assert.equal(mapped, expectedMapped, `${rawCode} -> ${expectedMapped}`);
    assertValidStoreRpcResultEnvelope(relaySchema, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: `req-err-${rawCode}`,
      ok: false,
      error: rawCode,
      errorCode: mapped,
    }, rawCode);
  }
  for (const emptyInput of ['', null, undefined, 123, {}]) {
    assert.equal(mapRelayErrorCode(emptyInput), 'INTERNAL_ERROR');
  }

  // Verify real store outputs for saveShotGroup (sanitized), reorderQueuedShots, and deleteQueuedShot against schema.
  const { store } = await makeStore();
  const sharedBlob = await saveBlob(store, { blobId: 'blob-shared-1', bytes: enc('shared-wire-video') });
  const soloBlob = await saveBlob(store, { blobId: 'blob-solo-1', bytes: enc('solo-wire-video') });

  const initialRaw = await store.saveShotGroup({
    groupId: 'wire-group-1',
    groupSize: 4,
    shots: [
      {
        shotId: 'wire-sub',
        order: 1,
        plate: '11가1111',
        title: '제출 완료 탄',
        body: '제출 완료 본문',
        attachments: [{ blobId: sharedBlob.blobId, role: 'video', name: '1.mp4', mimeType: 'video/mp4', bytes: 17 }],
      },
      {
        shotId: 'wire-ing',
        order: 2,
        plate: '22나2222',
        title: '제출 진행 탄',
        body: '제출 진행 본문',
        attachments: [{ blobId: sharedBlob.blobId, role: 'video', name: '2.mp4', mimeType: 'video/mp4', bytes: 17 }],
      },
      {
        shotId: 'wire-unk',
        order: 3,
        plate: '33다3333',
        title: '미확정 탄',
        body: '미확정 본문',
        attachments: [{ blobId: sharedBlob.blobId, role: 'video', name: '3.mp4', mimeType: 'video/mp4', bytes: 17 }],
      },
      {
        shotId: 'wire-solo',
        order: 4,
        plate: '44라4444',
        title: '단독 대기 탄',
        body: '단독 대기 본문',
        attachments: [{ blobId: soloBlob.blobId, role: 'video', name: '4.mp4', mimeType: 'video/mp4', bytes: 15 }],
      },
    ],
  });
  const sanitizedInitial = sanitizeSaveShotGroupWireResult(initialRaw);
  assert.equal(sanitizedInitial.savedCount, 4);
  assert.deepEqual(sanitizedInitial.skippedShotIds, []);
  assert.deepEqual(sanitizedInitial.shots.map(s => s.shotId), ['wire-sub', 'wire-ing', 'wire-unk', 'wire-solo']);
  assertValidStoreRpcResultEnvelope(relaySchema, {
    type: 'SR_DR_STORE_RPC_RESULT',
    requestId: 'req-save-initial',
    ok: true,
    data: sanitizedInitial,
  }, 'saveShotGroup initial');

  await store.updateShotState({ shotId: 'wire-sub', state: 'submitted', sttemntNo: 'ST-9999' });
  await store.updateShotState('wire-ing', 'submitting');
  await store.updateShotState('wire-unk', 'unknown_result');

  const nextBlob = await saveBlob(store, { blobId: 'blob-next-1', bytes: enc('next-wire-video') });
  const mixedRaw = await store.saveShotGroup([
    {
      shotId: 'wire-sub',
      order: 10,
      plate: '99하0001',
      title: '덮어쓰기 1',
      body: '덮어쓰기 본문 1',
      attachments: [{ blobId: nextBlob.blobId, role: 'video', name: 'n1.mp4', mimeType: 'video/mp4', bytes: 15 }],
    },
    {
      shotId: 'wire-ing',
      order: 11,
      plate: '99하0002',
      title: '덮어쓰기 2',
      body: '덮어쓰기 본문 2',
      attachments: [{ blobId: nextBlob.blobId, role: 'video', name: 'n2.mp4', mimeType: 'video/mp4', bytes: 15 }],
    },
    {
      shotId: 'wire-unk',
      order: 12,
      plate: '99하0003',
      title: '덮어쓰기 3',
      body: '덮어쓰기 본문 3',
      attachments: [{ blobId: nextBlob.blobId, role: 'video', name: 'n3.mp4', mimeType: 'video/mp4', bytes: 15 }],
    },
    {
      shotId: 'wire-new-q',
      order: 13,
      plate: '55마5555',
      title: '신규 대기 탄',
      body: '신규 대기 본문',
      attachments: [{ blobId: nextBlob.blobId, role: 'video', name: 'n4.mp4', mimeType: 'video/mp4', bytes: 15 }],
    },
  ]);

  const sanitizedMixed = sanitizeSaveShotGroupWireResult(mixedRaw);
  assert.equal(sanitizedMixed.savedCount, 1);
  assert.deepEqual(sanitizedMixed.shots.map(s => s.shotId), ['wire-new-q']);
  assert.equal(sanitizedMixed.shots[0].state, 'queued');
  assert.deepEqual(sanitizedMixed.skippedShotIds, ['wire-sub', 'wire-ing', 'wire-unk']);
  const serializedMixed = JSON.stringify(sanitizedMixed);
  for (const forbidden of ['ST-9999', 'submitted', 'submitting', 'unknown_result', '11가1111', '22나2222', '33다3333']) {
    assert.equal(serializedMixed.includes(forbidden), false, `sanitized result must not leak ${forbidden}`);
  }
  assertValidStoreRpcResultEnvelope(relaySchema, {
    type: 'SR_DR_STORE_RPC_RESULT',
    requestId: 'req-save-mixed',
    ok: true,
    data: sanitizedMixed,
  }, 'saveShotGroup mixed');

  // Idempotency when passed an already sanitized result (defense-in-depth across background -> relay).
  const idempotent = sanitizeSaveShotGroupWireResult(sanitizedMixed);
  assert.deepEqual(idempotent, sanitizedMixed);
  assertValidStoreRpcResultEnvelope(relaySchema, {
    type: 'SR_DR_STORE_RPC_RESULT',
    requestId: 'req-save-idempotent',
    ok: true,
    data: idempotent,
  }, 'saveShotGroup idempotent');

  const reorderData = await store.reorderQueuedShots(['wire-sub', 'wire-new-q', 'wire-solo', 'missing-id']);
  assert.deepEqual(reorderData, { reordered: true, shotIds: ['wire-new-q', 'wire-solo'] });
  assertValidStoreRpcResultEnvelope(relaySchema, {
    type: 'SR_DR_STORE_RPC_RESULT',
    requestId: 'req-reorder',
    ok: true,
    data: reorderData,
  }, 'reorderQueuedShots');

  const deleteSoloData = await store.deleteQueuedShot('wire-solo');
  assert.deepEqual(deleteSoloData, {
    shotId: 'wire-solo',
    deleted: true,
    releasedBlobIds: ['blob-solo-1'],
  });
  assertValidStoreRpcResultEnvelope(relaySchema, {
    type: 'SR_DR_STORE_RPC_RESULT',
    requestId: 'req-delete-solo',
    ok: true,
    data: deleteSoloData,
  }, 'deleteQueuedShot solo');

  const deleteNewData = await store.deleteQueuedShot('wire-new-q');
  assert.deepEqual(deleteNewData, {
    shotId: 'wire-new-q',
    deleted: true,
    releasedBlobIds: ['blob-next-1'],
  });
  assertValidStoreRpcResultEnvelope(relaySchema, {
    type: 'SR_DR_STORE_RPC_RESULT',
    requestId: 'req-delete-new',
    ok: true,
    data: deleteNewData,
  }, 'deleteQueuedShot new');
});

test('beginBlobWrite enforces browser estimated available storage before entering the transaction', async () => {
  let estimateResult = { quota: 1000, usage: 900 };
  let estimateCalls = 0;
  const { store, dbDriver } = await makeStore(1_800_000_000_000, null, async () => {
    estimateCalls += 1;
    if (estimateResult instanceof Error) throw estimateResult;
    return estimateResult;
  });

  await assert.rejects(
    store.beginBlobWrite({ blobId: 'est-over', path: 'shots/a.mp4', bytes: 101, mimeType: 'video/mp4' }),
    /STORAGE_QUOTA_EXCEEDED/,
  );
  assert.equal(estimateCalls, 1);
  assert.equal(await store.getBlobMeta('est-over'), null);

  const exact = await store.beginBlobWrite({ blobId: 'est-exact', path: 'shots/a.mp4', bytes: 100, mimeType: 'video/mp4' });
  assert.equal(exact.blobId, 'est-exact');

  // Reclaiming the same writing blobId is allowed even with no free space for a second copy.
  estimateResult = { quota: 1000, usage: 1000 };
  const retry = await store.beginBlobWrite({ blobId: 'est-exact', path: 'shots/a.mp4', bytes: 100, mimeType: 'video/mp4' });
  assert.equal(retry.blobId, 'est-exact');
  await assert.rejects(
    store.beginBlobWrite({ blobId: 'est-second', path: 'shots/b.mp4', bytes: 1, mimeType: 'video/mp4' }),
    /STORAGE_QUOTA_EXCEEDED/,
  );

  // Rejected estimate and malformed values fall back to the static store cap.
  estimateResult = new Error('ESTIMATE_FAILED');
  const afterReject = await store.beginBlobWrite({ blobId: 'est-after-reject', path: 'shots/c.mp4', bytes: 10, mimeType: 'video/mp4' });
  assert.equal(afterReject.blobId, 'est-after-reject');

  for (const malformed of [
    null,
    { quota: Number.NaN, usage: 0 },
    { quota: 1000, usage: Number.POSITIVE_INFINITY },
    { quota: -1, usage: 0 },
    { quota: 1000, usage: -1 },
    { quota: '1000', usage: 0 },
  ]) {
    estimateResult = malformed;
    const saved = await store.beginBlobWrite({
      blobId: `est-malformed-${estimateCalls}`,
      path: 'shots/d.mp4',
      bytes: 20,
      mimeType: 'video/mp4',
    });
    assert.equal(saved.bytes, 20);
  }

  // The estimate call happens outside the database transaction, so the transaction is not open when it runs.
  let activeTransactions = 0;
  const wrappedDriver = {
    ...dbDriver,
    async transaction(storeNames, mode, fn) {
      activeTransactions += 1;
      try {
        return await dbDriver.transaction(storeNames, mode, fn);
      } finally {
        activeTransactions -= 1;
      }
    },
  };
  let transactionsDuringEstimate = -1;
  const isolatedStore = createDirectReportStore({
    dbDriver: wrappedDriver,
    binaryBackend: createMemoryBinaryBackend(),
    now: () => 1_800_000_000_000,
    estimateStorage: async () => {
      transactionsDuringEstimate = activeTransactions;
      return { quota: 1000, usage: 0 };
    },
  });
  await isolatedStore.init();
  await isolatedStore.beginBlobWrite({ blobId: 'est-outside-tx', path: 'shots/e.mp4', bytes: 10, mimeType: 'video/mp4' });
  assert.equal(transactionsDuringEstimate, 0);
});

test('two recommended 115 MiB video shots save and read back consecutively beyond the previous 180 MB store cap', async () => {
  const virtualChunks = new Map();
  const virtualBackend = {
    name: 'opfs',
    async writeChunk(blobId, index, bytes) {
      let map = virtualChunks.get(blobId);
      if (!map) {
        map = new Map();
        virtualChunks.set(blobId, map);
      }
      map.set(index, bytes.byteLength);
      return { blobId, index, bytes: bytes.byteLength };
    },
    async inspectChunks(blobId) {
      const map = virtualChunks.get(blobId);
      if (!map) return { indices: [], totalBytes: 0 };
      const indices = [...map.keys()].sort((a, b) => a - b);
      let totalBytes = 0;
      for (const index of indices) totalBytes += map.get(index);
      return { indices, totalBytes };
    },
    async hasBinary(blobId) {
      return (virtualChunks.get(blobId)?.size ?? 0) > 0;
    },
    async listBinaryIds() {
      return [...virtualChunks.keys()];
    },
    async deleteBinary(blobId) {
      return virtualChunks.delete(blobId);
    },
  };

  const { store } = await makeStore(1_800_000_000_000, virtualBackend);
  const videoBytes = 115 * 1024 * 1024;
  assert.equal(videoBytes, 120_586_240);
  assert.equal(videoBytes * 2, 241_172_480);
  assert.ok(videoBytes * 2 > 230_000_000);

  const chunk = new Uint8Array(CHUNK_SIZE_BYTES);
  const saveVideoShot = async (blobId, shotId, order) => {
    const meta = await store.beginBlobWrite({
      blobId,
      path: `shots/${blobId}.mp4`,
      bytes: videoBytes,
      mimeType: 'video/mp4',
    });
    const chunkCount = Math.ceil(videoBytes / CHUNK_SIZE_BYTES);
    for (let index = 0; index < chunkCount; index += 1) {
      const size = index === chunkCount - 1
        ? videoBytes - index * CHUNK_SIZE_BYTES
        : CHUNK_SIZE_BYTES;
      await store.writeBlobChunk(blobId, index, chunk.subarray(0, size));
    }
    const ready = await store.commitBlobWrite(blobId);
    assert.equal(ready.state, 'ready');
    assert.equal(ready.bytes, videoBytes);
    await store.saveShotGroup([{
      shotId,
      order,
      deadlineWallMs: 5000,
      plate: '12가3456',
      title: `영상 ${order}`,
      body: '본문',
      attachments: [{
        blobId,
        role: 'video',
        name: `${blobId}.mp4`,
        mimeType: 'video/mp4',
        bytes: videoBytes,
        lastModifiedMs: 1000,
      }],
    }]);
  };

  await saveVideoShot('blob-115-a', 'shot-115-a', 1);
  await saveVideoShot('blob-115-b', 'shot-115-b', 2);

  const listed = await store.listShots();
  assert.deepEqual(listed.map(shot => shot.shotId), ['shot-115-a', 'shot-115-b']);
  assert.equal((await store.getShot('shot-115-a')).attachments[0].bytes, videoBytes);
  assert.equal((await store.getShot('shot-115-b')).attachments[0].bytes, videoBytes);
  assert.equal((await store.getBlobMeta('blob-115-a')).bytes, videoBytes);
  assert.equal((await store.getBlobMeta('blob-115-b')).bytes, videoBytes);
  assert.equal((await store.getBlobMeta('blob-115-a')).state, 'ready');
  assert.equal((await store.getBlobMeta('blob-115-b')).state, 'ready');
});

test('listShots deadline sort preserves reorderQueuedShots order within equal and null deadlines', async () => {
  const { store } = await makeStore();
  const blob = await saveBlob(store, { bytes: enc('ordered-video') });
  await store.saveShotGroup([
    { shotId: 'same-a', order: 1, deadlineWallMs: 5000, attachments: [{ blobId: blob.blobId, role: 'video', name: 'a.mp4', mimeType: 'video/mp4', bytes: blob.bytes }] },
    { shotId: 'same-b', order: 2, deadlineWallMs: 5000, attachments: [{ blobId: blob.blobId, role: 'video', name: 'b.mp4', mimeType: 'video/mp4', bytes: blob.bytes }] },
    { shotId: 'same-c', order: 3, deadlineWallMs: 5000, attachments: [{ blobId: blob.blobId, role: 'video', name: 'c.mp4', mimeType: 'video/mp4', bytes: blob.bytes }] },
    { shotId: 'null-a', order: 4, deadlineWallMs: null, attachments: [{ blobId: blob.blobId, role: 'video', name: 'd.mp4', mimeType: 'video/mp4', bytes: blob.bytes }] },
    { shotId: 'null-b', order: 5, deadlineWallMs: null, attachments: [{ blobId: blob.blobId, role: 'video', name: 'e.mp4', mimeType: 'video/mp4', bytes: blob.bytes }] },
  ]);

  const reordered = await store.reorderQueuedShots(['same-c', 'same-a', 'null-b', 'same-b', 'null-a']);
  assert.deepEqual(reordered, {
    reordered: true,
    shotIds: ['same-c', 'same-a', 'null-b', 'same-b', 'null-a'],
  });

  const byDeadline = await store.listShots({ sort: 'deadline' });
  assert.deepEqual(byDeadline.map(shot => shot.shotId), [
    'same-c',
    'same-a',
    'same-b',
    'null-b',
    'null-a',
  ]);
  assert.deepEqual(byDeadline.map(shot => shot.order), [1, 2, 4, 3, 5]);
  assert.deepEqual((await store.listShots({ sort: 'order' })).map(shot => shot.shotId), [
    'same-c',
    'same-a',
    'null-b',
    'same-b',
    'null-a',
  ]);
});
