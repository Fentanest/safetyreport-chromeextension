import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('.');

function findChromiumExecutable() {
  const candidates = [];
  if (process.env.SR_CHROMIUM_PATH) candidates.push(process.env.SR_CHROMIUM_PATH);
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  try {
    const bundled = chromium.executablePath();
    if (bundled) candidates.push(bundled);
  } catch {
    // Fall back to cache discovery below.
  }
  const cacheRoot = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cacheRoot)) {
    const entries = readdirSync(cacheRoot).filter(name => name.startsWith('chromium-')).sort().reverse();
    for (const entry of entries) {
      candidates.push(join(cacheRoot, entry, 'chrome-linux64', 'chrome'));
      candidates.push(join(cacheRoot, entry, 'chrome-linux', 'chrome'));
    }
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error('No executable Chromium found. Set SR_CHROMIUM_PATH or CHROME_PATH.');
}

async function prepareExtension(baseDir) {
  const repoDir = join(baseDir, 'repo');
  await mkdir(repoDir, { recursive: true });
  const files = (await readdir(root)).filter(name => /\.(json|js|css|html|png)$/.test(name));
  for (const name of [...files, 'VERSION']) await cp(join(root, name), join(repoDir, name));
  for (const dir of ['src', 'scripts', 'icons', 'assets', 'contracts']) {
    await cp(join(root, dir), join(repoDir, dir), { recursive: true });
  }
  await symlink(join(root, 'node_modules'), join(repoDir, 'node_modules'), 'dir');
  await symlink(join(root, 'models'), join(repoDir, 'models'), 'dir');
  await writeFile(join(repoDir, 'VERSION'), '1.4.1\n');
  execFileSync(process.execPath, ['scripts/build.mjs'], {
    cwd: repoDir,
    env: {
      ...process.env,
      SR_SUPABASE_URL: 'https://example.supabase.co',
      SR_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example_ci_key',
    },
    stdio: 'pipe',
  });
  return join(repoDir, 'build');
}

function pageHtml(extensionId) {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="referrer" content="unsafe-url"><title>relay browser test</title></head>
<body>
<iframe id="relay" referrerpolicy="unsafe-url" src="chrome-extension://${extensionId}/relay.html" style="width:320px;height:120px"></iframe>
</body></html>`;
}

async function openPage(context, url, extensionId) {
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__relayEvents = [];
    window.addEventListener('message', event => {
      window.__relayEvents.push({ origin: event.origin, data: event.data });
    });
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const frame = document.getElementById('relay');
    return !!frame && !!frame.contentWindow;
  }, null, { timeout: 15000 });
  await page.waitForFunction(
    () => (window.__relayEvents || []).some(event => event.data && event.data.type === 'SR_RELAY_READY'),
    null,
    { timeout: 15000 },
  );
  await page.evaluate(extensionIdValue => {
    window.__reqSeq = 0;
    window.__relayRequest = (message, transfer = []) => new Promise((resolvePromise, rejectPromise) => {
      const requestId = `req-${++window.__reqSeq}`;
      const frame = document.getElementById('relay').contentWindow;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMessage);
        rejectPromise(new Error(`TIMEOUT ${message.type}`));
      }, 120000);
      const onMessage = event => {
        const data = event.data;
        if (!data || data.requestId !== requestId) return;
        if (data.type !== 'SR_RELAY_PONG' && !(typeof data.type === 'string' && data.type.endsWith('_RESULT'))) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        if (data.type === 'SR_RELAY_PONG') resolvePromise(data);
        else if (data.ok === false) rejectPromise(new Error(data.error || 'RELAY_ERROR'));
        else resolvePromise(data.data);
      };
      window.addEventListener('message', onMessage);
      try {
        frame.postMessage({ ...message, requestId }, '*', transfer);
      } catch (error) {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        rejectPromise(error);
      }
    });
    window.__relaySilence = (message, ms = 800) => new Promise(resolvePromise => {
      const requestId = `silence-${++window.__reqSeq}`;
      const frame = document.getElementById('relay').contentWindow;
      let seen = 0;
      const onMessage = event => {
        if (event.data && event.data.requestId === requestId) seen += 1;
      };
      window.addEventListener('message', onMessage);
      try {
        frame?.postMessage({ ...message, requestId }, '*');
      } catch {
        // A blocked frame has no usable window; silence is still expected.
      }
      setTimeout(() => {
        window.removeEventListener('message', onMessage);
        resolvePromise(seen);
      }, ms);
    });
    window.__relayExtensionId = extensionIdValue;
  }, extensionId);
  return page;
}

test('relay.html rejects unlisted origins and streams multi-chunk blobs across partitioned sites through the service worker', { timeout: 240000 }, async () => {
  const executable = findChromiumExecutable();
  const baseDir = await mkdtemp(join(tmpdir(), 'sr-relay-browser-'));
  const profileDir = join(baseDir, 'profile');
  await mkdir(profileDir, { recursive: true });
  let context = null;
  try {
    const extensionDir = await prepareExtension(baseDir);
    const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(join(extensionDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: executable,
      headless: true,
      viewport: { width: 1280, height: 800 },
      args: [
        '--no-sandbox',
        '--window-size=1280,800',
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
      ],
    });
    const registered = context.waitForEvent('serviceworker');
    registered.catch(() => {});
    const worker = context.serviceWorkers()[0] || await registered;
    const extensionId = new URL(worker.url()).host;
    const html = pageHtml(extensionId);
    await context.route('https://safemap.worklazy.net/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
    await context.route('https://safemap-dev.worklazy.net/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
    await context.route('https://www.safetyreport.go.kr/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
    await context.route('https://evil.example/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));

    // 1. Unlisted origin receives neither SR_RELAY_READY nor any request response.
    const evil = await context.newPage();
    await evil.addInitScript(() => {
      window.__relayEvents = [];
      window.addEventListener('message', event => window.__relayEvents.push({ origin: event.origin, data: event.data }));
    });
    await evil.goto('https://evil.example/', { waitUntil: 'domcontentloaded' });
    await evil.waitForTimeout(1200);
    assert.equal(await evil.evaluate(() => (window.__relayEvents || []).filter(event => event.data?.type === 'SR_RELAY_READY').length), 0);
    const evilResult = await evil.evaluate(async () => {
      const frame = document.getElementById('relay').contentWindow;
      const ask = (message, requestId) => new Promise(resolvePromise => {
        let seen = 0;
        const listener = event => {
          if (event.data && event.data.requestId === requestId) seen += 1;
        };
        window.addEventListener('message', listener);
        try {
          frame?.postMessage({ ...message, requestId }, '*');
        } catch {}
        setTimeout(() => {
          window.removeEventListener('message', listener);
          resolvePromise(seen);
        }, 700);
      });
      return {
        ping: await ask({ type: 'SR_RELAY_PING' }, 'evil-ping'),
        status: await ask({ type: 'SR_DR_STATUS' }, 'evil-status'),
      };
    });
    assert.deepEqual(evilResult, { ping: 0, status: 0 });
    await evil.close();

    // 2. Studio writes a 9.5 MiB blob in three 4 MiB chunks and saves an N=2 shared-shot group.
    const TOTAL_BYTES = 9.5 * 1024 * 1024;
    const studio = await openPage(context, 'https://safemap.worklazy.net/studio', extensionId);
    const ready = await studio.evaluate(() => (window.__relayEvents || []).find(event => event.data?.type === 'SR_RELAY_READY'));
    assert.equal(ready.data.version, 1);
    assert.equal(ready.origin, `chrome-extension://${extensionId}`);
    const pong = await studio.evaluate(() => window.__relayRequest({ type: 'SR_RELAY_PING' }));
    assert.equal(pong.type, 'SR_RELAY_PONG');
    assert.equal(pong.version, 1);

    // The runtime listener itself must reject a mismatched origin or a source other than window.parent.
    const relayFrame = studio.frames().find(frame => frame.url() === `chrome-extension://${extensionId}/relay.html`);
    assert.ok(relayFrame, 'relay iframe frame exists');
    const synthetic = await relayFrame.evaluate(() => {
      const outcome = [];
      const makeEvent = (data, origin, source) => new MessageEvent('message', { data, origin, source });
      try {
        window.dispatchEvent(makeEvent(
          { type: 'SR_DR_LEASE_ACQUIRE', ownerId: 'evil-origin-owner', tabId: 666, requestId: 'synthetic-origin' },
          'https://evil.example',
          window.parent,
        ));
        outcome.push('origin-dispatched');
      } catch {
        outcome.push('origin-construct-failed');
      }
      try {
        window.dispatchEvent(makeEvent(
          { type: 'SR_DR_LEASE_ACQUIRE', ownerId: 'wrong-source-owner', tabId: 667, requestId: 'synthetic-source' },
          'https://safemap.worklazy.net',
          window,
        ));
        outcome.push('source-dispatched');
      } catch {
        outcome.push('source-construct-failed');
      }
      return outcome;
    });
    assert.deepEqual(synthetic, ['origin-dispatched', 'source-dispatched']);
    await studio.waitForTimeout(250);
    const afterSynthetic = await studio.evaluate(() => window.__relayRequest({ type: 'SR_DR_STATUS' }));
    assert.equal(afterSynthetic.leaseActive, false, 'synthetic disallowed messages must not acquire the lease');

    const studioResult = await studio.evaluate(async totalBytes => {
      const CHUNK = 4 * 1024 * 1024;
      const data = new Uint8Array(totalBytes);
      let state = 123456789;
      for (let index = 0; index < data.length; index += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        data[index] = state >>> 24;
      }
      const digest = await crypto.subtle.digest('SHA-256', data);
      const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');

      const meta = await window.__relayRequest({
        type: 'SR_DR_BLOB_BEGIN',
        path: 'shots/big.mp4',
        bytes: data.length,
        mimeType: 'video/mp4',
        sha256,
        createdAtMs: Date.now(),
      });
      const chunkSizes = [];
      for (let offset = 0, index = 0; offset < data.length; offset += CHUNK, index += 1) {
        const part = data.slice(offset, Math.min(data.length, offset + CHUNK));
        const response = await window.__relayRequest({
          type: 'SR_DR_BLOB_CHUNK_WRITE',
          blobId: meta.blobId,
          index,
          data: part,
        }, [part.buffer]);
        chunkSizes.push(response.bytes);
      }
      const committed = await window.__relayRequest({
        type: 'SR_DR_BLOB_COMMIT',
        blobId: meta.blobId,
        sha256,
      });
      const shots = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'saveShotGroup',
        params: {
          groupId: 'browser-group-1',
          groupSize: 2,
          shots: [
            {
              shotId: 'browser-shot-1',
              order: 1,
              deadlineWallMs: 20_000,
              plate: '12가3456',
              title: '첫 번째 신고',
              body: '첫 번째 본문',
              attachments: [{
                blobId: meta.blobId, role: 'video', name: 'big-1.mp4', mimeType: 'video/mp4',
                bytes: totalBytes, lastModifiedMs: 1_700_000_000_000,
              }],
            },
            {
              shotId: 'browser-shot-2',
              order: 2,
              deadlineWallMs: 10_000,
              plate: '34나5678',
              title: '두 번째 신고',
              body: '두 번째 본문',
              attachments: [{
                blobId: meta.blobId, role: 'video', name: 'big-2.mp4', mimeType: 'video/mp4',
                bytes: totalBytes, lastModifiedMs: 1_700_000_000_000,
              }],
            },
          ],
        },
      });
      return {
        sha256,
        blobId: meta.blobId,
        chunkSizes,
        committed,
        shots: shots.map(shot => ({ shotId: shot.shotId, state: shot.state, plate: shot.plate })),
      };
    }, TOTAL_BYTES);

    assert.deepEqual(studioResult.chunkSizes, [4 * 1024 * 1024, 4 * 1024 * 1024, 1.5 * 1024 * 1024]);
    assert.equal(studioResult.committed.state, 'ready');
    assert.equal(studioResult.committed.refCount, 0);
    assert.equal(studioResult.committed.sha256, studioResult.sha256);
    assert.deepEqual(studioResult.shots.map(shot => shot.shotId), ['browser-shot-1', 'browser-shot-2']);

    // 3. A different top-level site reads the same metadata and binary through its own relay frame.
    const portal = await openPage(context, 'https://www.safetyreport.go.kr/report', extensionId);
    const portalResult = await portal.evaluate(async ({ blobId, totalBytes }) => {
      const shots = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'listShots',
        params: { sort: 'deadline' },
      });
      const meta = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'getBlobMeta',
        params: { blobId },
      });
      const hasBinary = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'hasBlobBinary',
        params: { blobId },
      });
      const received = new Uint8Array(totalBytes);
      let offset = 0;
      const readSizes = [];
      for (let index = 0; offset < totalBytes; index += 1) {
        const chunk = await window.__relayRequest({ type: 'SR_DR_BLOB_READ_CHUNK', blobId, index });
        if (!chunk) break;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        received.set(bytes, offset);
        offset += bytes.length;
        readSizes.push(bytes.length);
      }
      const digest = await crypto.subtle.digest('SHA-256', received.subarray(0, offset));
      const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      return {
        shotOrder: shots.map(shot => shot.shotId),
        plateOrder: shots.map(shot => shot.plate),
        meta,
        hasBinary,
        readSizes,
        offset,
        sha256,
      };
    }, { blobId: studioResult.blobId, totalBytes: TOTAL_BYTES });

    assert.deepEqual(portalResult.shotOrder, ['browser-shot-2', 'browser-shot-1']);
    assert.deepEqual(portalResult.plateOrder, ['34나5678', '12가3456']);
    assert.equal(portalResult.meta.refCount, 2);
    assert.equal(portalResult.meta.bytes, TOTAL_BYTES);
    assert.equal(portalResult.meta.sha256, studioResult.sha256);
    assert.equal(portalResult.hasBinary, true);
    assert.deepEqual(portalResult.readSizes, [4 * 1024 * 1024, 4 * 1024 * 1024, 1.5 * 1024 * 1024]);
    assert.equal(portalResult.offset, TOTAL_BYTES);
    assert.equal(portalResult.sha256, studioResult.sha256, 'the cross-site read must match the original SHA-256 byte for byte');

    // 4. N=2 submits: the first release keeps the shared binary, the last deletes it after commit.
    const afterFirstSubmit = await portal.evaluate(async blobId => {
      const shot = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'updateShotState',
        params: { shotId: 'browser-shot-1', state: 'submitted', sttemntNo: 'ST-0001' },
      });
      const meta = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'getBlobMeta',
        params: { blobId },
      });
      const hasBinary = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'hasBlobBinary',
        params: { blobId },
      });
      const chunk = await window.__relayRequest({ type: 'SR_DR_BLOB_READ_CHUNK', blobId, index: 0 });
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk || []);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const chunkSha = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      return { shot, meta, hasBinary, chunkLength: bytes.length, chunkSha };
    }, studioResult.blobId);
    assert.equal(afterFirstSubmit.shot.state, 'submitted');
    assert.equal(afterFirstSubmit.shot.refsReleased, true);
    assert.equal(afterFirstSubmit.shot.sttemntNo, 'ST-0001');
    assert.equal(afterFirstSubmit.meta.refCount, 1);
    assert.equal(afterFirstSubmit.hasBinary, true);
    assert.equal(afterFirstSubmit.chunkLength, 4 * 1024 * 1024);
    const firstChunkDigest = createHash('sha256').update(
      // Recomputed in Node from the same deterministic generator below.
      deterministicBytes(4 * 1024 * 1024),
    ).digest('hex');
    assert.equal(afterFirstSubmit.chunkSha, firstChunkDigest);

    const afterSecondSubmit = await portal.evaluate(async blobId => {
      const shot = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'updateShotState',
        params: { shotId: 'browser-shot-2', state: 'submitted', sttemntNo: 'ST-0002' },
      });
      const meta = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'getBlobMeta',
        params: { blobId },
      });
      const hasBinary = await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'hasBlobBinary',
        params: { blobId },
      });
      const chunk = await window.__relayRequest({ type: 'SR_DR_BLOB_READ_CHUNK', blobId, index: 0 });
      return { shot, meta, hasBinary, chunk };
    }, studioResult.blobId);
    assert.equal(afterSecondSubmit.shot.state, 'submitted');
    assert.equal(afterSecondSubmit.meta, null);
    assert.equal(afterSecondSubmit.hasBinary, false);
    assert.equal(afterSecondSubmit.chunk, null);

    // 5. Lease exclusion between two portal relays and release/reacquire.
    const portal2 = await openPage(context, 'https://www.safetyreport.go.kr/report?tab=2', extensionId);
    const leaseFlow = await portal.evaluate(async () => {
      const first = await window.__relayRequest({ type: 'SR_DR_LEASE_ACQUIRE', ownerId: 'owner-a', tabId: 101 });
      return { first };
    });
    assert.equal(leaseFlow.first.acquired, true);
    assert.equal(leaseFlow.first.lease.ownerId, 'owner-a');
    const conflict = await portal2.evaluate(() => window.__relayRequest({ type: 'SR_DR_LEASE_ACQUIRE', ownerId: 'owner-b', tabId: 202 }));
    assert.equal(conflict.acquired, false);
    assert.equal(conflict.reason, 'LEASE_HELD');
    assert.equal(conflict.lease.ownerId, 'owner-a');
    const wrongRelease = await portal2.evaluate(() => window.__relayRequest({ type: 'SR_DR_LEASE_RELEASE', ownerId: 'owner-b' }));
    assert.equal(wrongRelease.released, false);
    assert.equal(wrongRelease.reason, 'NOT_LEASE_OWNER');
    const released = await portal.evaluate(() => window.__relayRequest({ type: 'SR_DR_LEASE_RELEASE', ownerId: 'owner-a' }));
    assert.equal(released.released, true);
    const reacquired = await portal2.evaluate(() => window.__relayRequest({ type: 'SR_DR_LEASE_ACQUIRE', ownerId: 'owner-b', tabId: 202 }));
    assert.equal(reacquired.acquired, true);
    assert.equal(reacquired.lease.ownerId, 'owner-b');
    assert.equal(reacquired.lease.fencingToken, leaseFlow.first.lease.fencingToken + 1);
    const leaseStatus = await portal.evaluate(() => window.__relayRequest({ type: 'SR_DR_STATUS' }));
    assert.equal(leaseStatus.leaseActive, true);
    assert.equal(leaseStatus.lease.ownerId, 'owner-b');
    assert.equal(Object.hasOwn(leaseStatus, 'userId'), false);

    // Confirm the relay stayed alive and storage remains consistent from either origin.
    const portalStatus = await portal2.evaluate(() => window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'getStatusSummary', params: {} }));
    assert.equal(portalStatus.shotsByState.submitted, 2);
    assert.equal(portalStatus.totalBlobs, 0);

    await portal2.close();
    await portal.close();
    await studio.close();
  } finally {
    if (context) await context.close().catch(() => {});
    await rm(baseDir, { recursive: true, force: true });
  }
});

function deterministicBytes(length) {
  const data = new Uint8Array(length);
  let state = 123456789;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    data[index] = state >>> 24;
  }
  return data;
}
