import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDirectReportStore,
  createMemoryDbDriver,
  createMemoryBinaryBackend,
} from '../src/directReport/store.js';
import {
  CHUNK_SIZE_BYTES,
  DB_NAME,
  DB_VERSION,
  SHOT_STATES,
  WRITING_ORPHAN_TTL_MS,
  sortShots,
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
} from '../src/directReport/lease.js';
import { isAllowedRelayOrigin } from '../src/relay.js';

const enc = text => new TextEncoder().encode(text);

async function makeStore(initialNow = 1_800_000_000_000) {
  let nowMs = initialNow;
  const dbDriver = createMemoryDbDriver();
  const binaryBackend = createMemoryBinaryBackend();
  const store = createDirectReportStore({ dbDriver, binaryBackend, now: () => nowMs });
  await store.init();
  return {
    store,
    dbDriver,
    binaryBackend,
    now: () => nowMs,
    setNow: value => { nowMs = value; },
  };
}

async function saveBlob(store, { path = 'shots/video.mp4', bytes, sha256, createdAtMs } = {}) {
  const data = bytes || enc('default-video-bytes');
  const meta = await store.beginBlobWrite({
    path,
    bytes: data.length,
    mimeType: 'video/mp4',
    sha256,
    createdAtMs,
  });
  const chunkSize = CHUNK_SIZE_BYTES;
  for (let index = 0, offset = 0; offset < data.length || (data.length === 0 && index === 0); index += 1, offset += chunkSize) {
    const chunk = data.subarray(offset, Math.min(data.length, offset + chunkSize));
    await store.writeBlobChunk(meta.blobId, index, chunk);
    if (data.length === 0) break;
  }
  return store.commitBlobWrite({ blobId: meta.blobId, sha256 });
}

test('schema constants and sortShots deadlines and order', async () => {
  assert.equal(DB_NAME, 'sr-direct-report');
  assert.equal(DB_VERSION, 1);
  assert.equal(CHUNK_SIZE_BYTES, 4 * 1024 * 1024);
  assert.equal(WRITING_ORPHAN_TTL_MS, 60 * 60 * 1000);
  assert.deepEqual(SHOT_STATES, ['queued', 'submitting', 'submitted', 'failed', 'unknown_result', 'paused', 'source_lost', 'deleted']);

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
  const blob = await saveBlob(store, { bytes: data, path: 'shots/a.mp4' });
  assert.equal(blob.state, 'ready');
  assert.equal(blob.bytes, data.length);
  assert.equal(blob.refCount, 0);
  assert.equal(typeof blob.sha256, 'string');
  assert.equal(blob.sha256.length, 64);
  assert.deepEqual(await store.readBlobChunk(blob.blobId, 0), data);
  assert.equal(await store.hasBlobBinary(blob.blobId), true);
  assert.equal((await store.getBlobMeta(blob.blobId)).path, 'shots/a.mp4');

  const collage = await saveBlob(store, { bytes: enc('collage'), path: 'shots/a.png' });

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

test('single tab lease state machine: renew, conflict, expiry, owner-only release and fencing token', () => {
  assert.equal(DEFAULT_LEASE_TTL_MS, 90_000);
  const t0 = 1_000_000;
  const first = acquireLeaseInState({ lease: null }, { ownerId: 'tab-a', tabId: 11, nowMs: t0 });
  assert.equal(first.acquired, true);
  assert.equal(ownerId(first.lease), 'tab-a');
  assert.equal(tabId(first.lease), 11);
  assert.equal(fencingToken(first.lease), 1);
  assert.equal(expiresAtMs(first.lease), t0 + DEFAULT_LEASE_TTL_MS);
  assert.equal(isLeaseActive(first.lease, t0 + 1), true);

  const renewed = acquireLeaseInState({ lease: first.lease }, { ownerId: 'tab-a', tabId: 11, nowMs: t0 + 10_000, ttlMs: 5000 });
  assert.equal(renewed.acquired, true);
  assert.equal(renewed.lease.fencingToken, 1);
  assert.equal(renewed.lease.expiresAtMs, t0 + 15_000);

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

test('relay origin allowlist is exact and rejects every variant', () => {
  const allowed = [
    'https://safemap.worklazy.net',
    'https://safemap-dev.worklazy.net',
    'http://www.safetyreport.go.kr',
    'https://www.safetyreport.go.kr',
    'http://safetyreport.go.kr',
    'https://safetyreport.go.kr',
  ];
  for (const origin of allowed) assert.equal(isAllowedRelayOrigin(origin), true, origin);
  const rejected = [
    '', null, undefined, '*', 'null',
    'http://safemap.worklazy.net',
    'https://safemap.worklazy.net/',
    'https://safemap.worklazy.net:443',
    'https://sub.safemap.worklazy.net',
    'https://safemap.worklazy.net.evil.example',
    'https://safemap-dev.worklazy.net.evil.example',
    'https://evil.example',
    'https://www.safetyreport.go.kr.evil.example',
    'https://wwwsafetyreport.go.kr',
    'https://safetyreport.go.kr:444',
    'https://www.safetyreport.go.kr:443',
    'http://safetyreport.go.kr/',
    'https://safemap.worklazy.net/path',
    'https://SAFEMAP.worklazy.net',
    'ftp://www.safetyreport.go.kr',
  ];
  for (const origin of rejected) assert.equal(isAllowedRelayOrigin(origin), false, String(origin));
});
