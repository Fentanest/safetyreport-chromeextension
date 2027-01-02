import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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

test('relay.html lazily mounts infer.html for studio and bridges real ONNX frame inference, frame reuse, cancel, and origin rejection', { timeout: 240000 }, async () => {
  const executable = findChromiumExecutable();
  const baseDir = await mkdtemp(join(tmpdir(), 'sr-relay-infer-'));
  const profileDir = join(baseDir, 'profile');
  await mkdir(profileDir, { recursive: true });
  let context = null;
  try {
    const extensionDir = await prepareExtension(baseDir);
    const sourceManifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
    const builtManifest = JSON.parse(await readFile(join(extensionDir, 'manifest.json'), 'utf8'));
    const PORTAL_MATCHES = [
      'http://www.safetyreport.go.kr/*',
      'https://www.safetyreport.go.kr/*',
      'http://safetyreport.go.kr/*',
      'https://safetyreport.go.kr/*',
    ];
    assert.deepEqual(sourceManifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    assert.deepEqual(builtManifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    const inferWar = sourceManifest.web_accessible_resources[1];
    assert.deepEqual(inferWar.resources.includes('infer.html'), true);
    assert.deepEqual(inferWar.matches, PORTAL_MATCHES);
    assert.equal(inferWar.use_dynamic_url, true);
    assert.deepEqual(builtManifest.web_accessible_resources, sourceManifest.web_accessible_resources);
    assert.equal(
      execFileSync('git', ['diff', '--', 'manifest.json'], { cwd: root, encoding: 'utf8' }),
      '',
      'manifest.json must remain unchanged (0 lines modified)',
    );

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
    await context.route('https://safemap.worklazy.net/**', route => route.fulfill({
      status: 200, contentType: 'text/html; charset=utf-8', body: html,
    }));
    await context.route('https://evil.example/**', route => route.fulfill({
      status: 200, contentType: 'text/html; charset=utf-8', body: html,
    }));

    const relayFrameUrl = `chrome-extension://${extensionId}/relay.html`;
    const findRelayFrame = page => page.frames().find(frame => frame.url() === relayFrameUrl);

    // 1. Unlisted origin cannot create the child infer frame or receive any response.
    const evil = await context.newPage();
    await evil.addInitScript(() => {
      window.__relayEvents = [];
      window.addEventListener('message', event => window.__relayEvents.push({ origin: event.origin, data: event.data }));
    });
    await evil.goto('https://evil.example/', { waitUntil: 'domcontentloaded' });
    await evil.waitForTimeout(1200);
    const evilResult = await evil.evaluate(async () => {
      const relayWin = document.getElementById('relay').contentWindow;
      const seen = [];
      const listener = event => {
        if (!event.data) return;
        if (event.data.requestId === 'evil-infer-ping'
          || event.data.requestId === 'evil-infer-frames'
          || event.data.type === 'SR_INFER_PONG') {
          seen.push(event.data);
        }
      };
      window.addEventListener('message', listener);
      try {
        relayWin.postMessage({
          type: 'SR_INFER_PING',
          requestId: 'evil-infer-ping',
        }, '*');
      } catch {}
      try {
        relayWin.postMessage({
          type: 'SR_INFER_VIDEO_FRAMES',
          requestId: 'evil-infer-frames',
          jobId: 'evil-infer-job',
          mode: 'plates',
          priorityTMs: 0,
          frames: [{ frameId: 'e0', tMs: 0, dataBase64: 'AAAA', mime: 'image/jpeg' }],
        }, '*');
      } catch {}
      await new Promise(resolvePromise => setTimeout(resolvePromise, 900));
      window.removeEventListener('message', listener);
      return {
        ready: (window.__relayEvents || []).filter(event => event.data?.type === 'SR_RELAY_READY').length,
        pingResponseCount: seen.filter(data => data.requestId === 'evil-infer-ping' || data.type === 'SR_INFER_PONG').length,
        responseCount: seen.length,
      };
    });
    assert.deepEqual(evilResult, { ready: 0, pingResponseCount: 0, responseCount: 0 });
    const evilRelayFrame = findRelayFrame(evil);
    if (evilRelayFrame) {
      assert.equal(
        await evilRelayFrame.evaluate(() => document.querySelectorAll('iframe[src*="infer.html"]').length),
        0,
        'evil origin must not create the infer child frame',
      );
    }
    assert.equal(
      evil.frames().filter(frame => frame.url().includes('infer.html')).length,
      0,
      'evil page must not hold an infer child frame',
    );
    await evil.close();

    // 2. Studio origin: lazy mount, Transferable frames, progressive results, reuse, cancel, network isolation.
    const studioRequests = [];
    context.on('request', request => studioRequests.push(request.url()));
    const studio = await openPage(context, 'https://safemap.worklazy.net/studio', extensionId);
    const relayFrame = findRelayFrame(studio);
    assert.ok(relayFrame, 'relay frame exists on studio page');
    const initialInferFrameCount = await relayFrame.evaluate(
      () => document.querySelectorAll('iframe[src*="infer.html"]').length,
    );
    assert.equal(initialInferFrameCount, 0, 'infer child frame must not exist before the first request');

    await relayFrame.evaluate(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'SR_INFER_PING',
          requestId: 'synthetic-evil-ping',
        },
        origin: 'https://evil.example',
        source: window.parent,
      }));
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'SR_INFER_VIDEO_FRAMES',
          requestId: 'synthetic-evil-infer',
          jobId: 'synthetic-evil-job',
          mode: 'plates',
          priorityTMs: 0,
          frames: [],
        },
        origin: 'https://evil.example',
        source: window.parent,
      }));
    });
    await studio.waitForTimeout(300);
    assert.equal(
      await relayFrame.evaluate(() => document.querySelectorAll('iframe[src*="infer.html"]').length),
      0,
      'disallowed origin message must not create the infer child frame',
    );
    assert.equal(
      await studio.evaluate(() => (window.__relayEvents || []).filter(
        event => event.data?.requestId === 'synthetic-evil-infer'
          || event.data?.requestId === 'synthetic-evil-ping'
          || event.data?.type === 'SR_INFER_PONG',
      ).length),
      0,
      'disallowed origin message must receive no response',
    );

    const inferPingResult = await studio.evaluate(() => new Promise((resolvePromise, rejectPromise) => {
      const relayWin = document.getElementById('relay').contentWindow;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMessage);
        rejectPromise(new Error('TIMEOUT SR_INFER_PING'));
      }, 30000);
      const onMessage = event => {
        if (event.source !== relayWin) return;
        const data = event.data;
        if (!data || data.type !== 'SR_INFER_PONG' || data.requestId !== 'studio-infer-ping-1') return;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolvePromise({ origin: event.origin, data });
      };
      window.addEventListener('message', onMessage);
      relayWin.postMessage({ type: 'SR_INFER_PING', requestId: 'studio-infer-ping-1' }, '*');
    }));
    assert.equal(inferPingResult.origin, `chrome-extension://${extensionId}`);
    assert.deepEqual(inferPingResult.data, {
      type: 'SR_INFER_PONG',
      requestId: 'studio-infer-ping-1',
      ok: true,
      wasmReady: true,
    });

    const frameInfoAfterPing = await relayFrame.evaluate(() => {
      const frames = [...document.querySelectorAll('iframe')];
      window.__mountedInferFrame = frames[0] || null;
      return {
        total: frames.length,
        inferCount: frames.filter(frame => (frame.getAttribute('src') || '').includes('infer.html')).length,
        details: frames.map(frame => ({
          src: frame.getAttribute('src'),
          ariaHidden: frame.getAttribute('aria-hidden'),
          tabIndex: frame.tabIndex,
          dataFlag: frame.getAttribute('data-sr-infer-frame'),
          display: frame.style.display,
        })),
      };
    });
    assert.equal(frameInfoAfterPing.total, 1);
    assert.equal(frameInfoAfterPing.inferCount, 1);
    assert.equal(frameInfoAfterPing.details[0].src.includes('infer.html'), true);
    assert.equal(frameInfoAfterPing.details[0].ariaHidden, 'true');
    assert.equal(frameInfoAfterPing.details[0].tabIndex, -1);
    assert.equal(frameInfoAfterPing.details[0].dataFlag, '1');
    assert.equal(frameInfoAfterPing.details[0].display, 'none');

    const keylessPingResult = await studio.evaluate(() => new Promise((resolvePromise, rejectPromise) => {
      const relayWin = document.getElementById('relay').contentWindow;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMessage);
        rejectPromise(new Error('TIMEOUT keyless SR_INFER_PING'));
      }, 15000);
      const onMessage = event => {
        if (event.source !== relayWin) return;
        const data = event.data;
        if (!data || data.type !== 'SR_INFER_PONG' || data.requestId !== null) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolvePromise(data);
      };
      window.addEventListener('message', onMessage);
      relayWin.postMessage({ type: 'SR_INFER_PING' }, '*');
    }));
    assert.deepEqual(keylessPingResult, {
      type: 'SR_INFER_PONG',
      requestId: null,
      ok: true,
      wasmReady: true,
    });

    await studio.evaluate(() => {
      window.__inferEvents = [];
      const relayWin = document.getElementById('relay').contentWindow;
      window.addEventListener('message', event => {
        if (event.source !== relayWin) return;
        const data = event.data;
        if (!data || (data.type !== 'SR_INFER_VIDEO_RESULT' && data.type !== 'SR_INFER_VIDEO_FRAMES_RESULT')) return;
        window.__inferEvents.push({
          requestId: data.requestId,
          jobId: data.jobId,
          type: data.type,
          ok: data.ok,
          done: data.done,
          cancelled: data.cancelled,
          errorCode: data.errorCode,
          progress: data.progress,
          processedFrames: data.processedFrames,
          totalFrames: data.totalFrames,
          results: data.results,
          tracks: data.tracks,
        });
      });
    });

    await studio.evaluate(async () => {
      await document.fonts.ready;
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      const rounded = (x, y, w, h, r) => {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h - r);
        ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        ctx.lineTo(x + r, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
      };
      const sky = ctx.createLinearGradient(0, 0, 0, 720);
      sky.addColorStop(0, '#a9bdd0');
      sky.addColorStop(0.52, '#dfe6ec');
      sky.addColorStop(0.53, '#73777c');
      sky.addColorStop(1, '#3d4145');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, 1280, 720);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.fillRect(0, 376, 1280, 8);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.32)';
      ctx.beginPath();
      ctx.ellipse(640, 650, 470, 44, 0, 0, Math.PI * 2);
      ctx.fill();

      const body = ctx.createLinearGradient(0, 200, 0, 610);
      body.addColorStop(0, '#4a5662');
      body.addColorStop(0.45, '#2f3842');
      body.addColorStop(1, '#1b2026');
      ctx.fillStyle = body;
      rounded(220, 205, 840, 395, 42);
      ctx.fill();

      ctx.fillStyle = '#161b21';
      ctx.beginPath();
      ctx.moveTo(355, 238);
      ctx.lineTo(925, 238);
      ctx.lineTo(875, 345);
      ctx.lineTo(405, 345);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = 'rgba(210, 228, 242, 0.22)';
      ctx.beginPath();
      ctx.moveTo(380, 248);
      ctx.lineTo(900, 248);
      ctx.lineTo(870, 292);
      ctx.lineTo(410, 292);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = '#9f1f24';
      rounded(242, 390, 180, 68, 15);
      ctx.fill();
      rounded(858, 390, 180, 68, 15);
      ctx.fill();
      ctx.fillStyle = 'rgba(255, 170, 160, 0.45)';
      rounded(260, 400, 100, 18, 8);
      ctx.fill();
      rounded(920, 400, 100, 18, 8);
      ctx.fill();

      ctx.fillStyle = '#262c33';
      rounded(240, 520, 800, 68, 24);
      ctx.fill();
      ctx.fillStyle = '#181c20';
      rounded(408, 425, 464, 124, 18);
      ctx.fill();

      ctx.fillStyle = '#f7f7f4';
      rounded(430, 440, 420, 96, 10);
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#151515';
      rounded(430, 440, 420, 96, 10);
      ctx.stroke();

      ctx.fillStyle = '#6f757b';
      ctx.beginPath();
      ctx.arc(462, 452, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(818, 452, 6, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#0b0b0b';
      ctx.font = '700 62px "Noto Sans CJK KR", "Noto Sans KR", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('123가4568', 640, 491);
      window.__srTestCanvas = canvas;

      const bitmap = await createImageBitmap(canvas);
      const jpegBuffer = await new Promise((resolvePromise, rejectPromise) => {
        canvas.toBlob(blob => {
          if (!blob) {
            rejectPromise(new Error('toBlob failed'));
            return;
          }
          blob.arrayBuffer().then(resolvePromise, rejectPromise);
        }, 'image/jpeg', 0.95);
      });
      const relayWin = document.getElementById('relay').contentWindow;
      relayWin.postMessage({
        type: 'SR_INFER_VIDEO_FRAMES',
        requestId: 'studio-infer-req-1',
        jobId: 'studio-infer-job-1',
        mode: 'plates',
        priorityTMs: 1000,
        frames: [
          { frameId: 'f0', tMs: 0, bitmap },
          { frameId: 'f1', tMs: 1000, buffer: jpegBuffer, mime: 'image/jpeg' },
        ],
      }, '*', [bitmap, jpegBuffer]);
    });

    await studio.waitForFunction(
      () => (window.__inferEvents || []).some(event => event.requestId === 'studio-infer-req-1' && event.done === true),
      null,
      { timeout: 120000 },
    );
    const firstSummary = await studio.evaluate(() => {
      const events = (window.__inferEvents || []).filter(event => event.requestId === 'studio-infer-req-1');
      return events.map(event => ({
        type: event.type,
        requestId: event.requestId,
        jobId: event.jobId,
        ok: event.ok,
        done: event.done,
        cancelled: event.cancelled,
        errorCode: event.errorCode,
        progress: event.progress,
        processedFrames: event.processedFrames,
        totalFrames: event.totalFrames,
        results: Array.isArray(event.results)
          ? event.results.map(result => ({
            frameId: result.frameId,
            plates: Array.isArray(result.plates) ? result.plates.map(plate => plate.text) : [],
          }))
          : [],
        tracks: Array.isArray(event.tracks)
          ? event.tracks.map(track => ({
            plate: track.plate,
            frameCount: track.frameCount,
            bestCropRgbaLength: track.bestCrop?.rgba ? track.bestCrop.rgba.length : 0,
            bestCropRgbaType: track.bestCrop?.rgba ? Object.prototype.toString.call(track.bestCrop.rgba) : '',
          }))
          : [],
      }));
    });
    assert.ok(firstSummary.length >= 2, `expected progressive and final results, got ${firstSummary.length}: ${JSON.stringify(firstSummary.map(event => ({ done: event.done, progress: event.progress, ok: event.ok, errorCode: event.errorCode, type: event.type })))}`);
    const intermediate = firstSummary.find(event => event.done === false);
    assert.ok(intermediate, 'intermediate progressive result must reach the studio');
    assert.equal(intermediate.type, 'SR_INFER_VIDEO_RESULT');
    assert.equal(intermediate.progress, 0.5);
    assert.equal(intermediate.processedFrames, 1);
    assert.equal(intermediate.totalFrames, 2);
    assert.equal(intermediate.ok, true);
    const finalEvent = firstSummary.find(event => event.done === true);
    assert.ok(finalEvent, 'final result must reach the studio');
    assert.equal(finalEvent.type, 'SR_INFER_VIDEO_RESULT');
    assert.equal(finalEvent.ok, true);
    assert.equal(finalEvent.errorCode, null);
    assert.equal(finalEvent.results.length, 2);
    const plates = finalEvent.results.flatMap(result => result.plates);
    assert.equal(plates.includes('123가4568'), true, `expected real plate 123가4568, got ${JSON.stringify(plates)}`);
    assert.ok(finalEvent.tracks.length >= 1, 'vehicle track must be produced');
    assert.equal(finalEvent.tracks.some(track => track.plate === '123가4568'), true);
    assert.equal(finalEvent.tracks.some(track => track.bestCropRgbaLength > 0), true, 'transferred track crop rgba must arrive');
    assert.equal(
      finalEvent.tracks.some(track => track.bestCropRgbaLength > 0 && track.bestCropRgbaType === '[object Uint8ClampedArray]'),
      true,
      'track crop rgba must stay a Uint8ClampedArray after transfer',
    );

    const frameInfoAfterFirst = await relayFrame.evaluate(() => {
      const frames = [...document.querySelectorAll('iframe')];
      return {
        total: frames.length,
        inferCount: frames.filter(frame => (frame.getAttribute('src') || '').includes('infer.html')).length,
        sameAsAfterPing: frames.length === 1 && frames[0] === window.__mountedInferFrame,
        details: frames.map(frame => ({
          src: frame.getAttribute('src'),
          ariaHidden: frame.getAttribute('aria-hidden'),
          tabIndex: frame.tabIndex,
          dataFlag: frame.getAttribute('data-sr-infer-frame'),
          display: frame.style.display,
        })),
      };
    });
    assert.equal(frameInfoAfterFirst.total, 1);
    assert.equal(frameInfoAfterFirst.inferCount, 1);
    assert.equal(frameInfoAfterFirst.sameAsAfterPing, true, 'SR_INFER_VIDEO_FRAMES must reuse the iframe mounted by SR_INFER_PING');
    assert.equal(frameInfoAfterFirst.details[0].src.includes('infer.html'), true);
    assert.equal(frameInfoAfterFirst.details[0].ariaHidden, 'true');
    assert.equal(frameInfoAfterFirst.details[0].tabIndex, -1);
    assert.equal(frameInfoAfterFirst.details[0].dataFlag, '1');
    assert.equal(frameInfoAfterFirst.details[0].display, 'none');

    // 3. A second request reuses the same hidden infer frame.
    await studio.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#4a5662';
      ctx.fillRect(0, 0, 320, 240);
      const jpegBuffer = await new Promise((resolvePromise, rejectPromise) => {
        canvas.toBlob(blob => {
          if (!blob) {
            rejectPromise(new Error('toBlob failed'));
            return;
          }
          blob.arrayBuffer().then(resolvePromise, rejectPromise);
        }, 'image/jpeg', 0.9);
      });
      const relayWin = document.getElementById('relay').contentWindow;
      relayWin.postMessage({
        type: 'SR_INFER_VIDEO_FRAMES',
        requestId: 'studio-infer-req-2',
        jobId: 'studio-infer-job-2',
        mode: 'plates',
        priorityTMs: 0,
        frames: [{ frameId: 's0', tMs: 0, buffer: jpegBuffer, mime: 'image/jpeg' }],
      }, '*', [jpegBuffer]);
    });
    await studio.waitForFunction(
      () => (window.__inferEvents || []).some(event => event.requestId === 'studio-infer-req-2' && event.done === true),
      null,
      { timeout: 120000 },
    );
    const secondSummary = await studio.evaluate(() => (
      (window.__inferEvents || [])
        .filter(event => event.requestId === 'studio-infer-req-2')
        .map(event => ({ ok: event.ok, done: event.done, errorCode: event.errorCode, resultsCount: Array.isArray(event.results) ? event.results.length : -1 }))
    ));
    assert.equal(secondSummary.length >= 1, true);
    assert.deepEqual(secondSummary[secondSummary.length - 1], { ok: true, done: true, errorCode: null, resultsCount: 1 });
    const countAfterSecond = await relayFrame.evaluate(
      () => document.querySelectorAll('iframe[src*="infer.html"]').length,
    );
    assert.equal(countAfterSecond, 1, 'second request must reuse the existing infer frame');

    // 4. Cancel right after a multi-frame request and confirm the cancel result is relayed to studio.
    await studio.evaluate(async () => {
      const canvas = window.__srTestCanvas;
      const base = await new Promise((resolvePromise, rejectPromise) => {
        canvas.toBlob(blob => {
          if (!blob) {
            rejectPromise(new Error('toBlob failed'));
            return;
          }
          blob.arrayBuffer().then(resolvePromise, rejectPromise);
        }, 'image/jpeg', 0.9);
      });
      const frames = [];
      for (let index = 0; index < 6; index += 1) {
        frames.push({
          frameId: `k${index}`,
          tMs: index * 500,
          buffer: base.slice(0),
          mime: 'image/jpeg',
        });
      }
      const relayWin = document.getElementById('relay').contentWindow;
      relayWin.postMessage({
        type: 'SR_INFER_VIDEO_FRAMES',
        requestId: 'studio-infer-cancel-1',
        jobId: 'studio-infer-cancel-job-1',
        mode: 'plates',
        priorityTMs: 0,
        frames,
      }, '*', frames.map(frame => frame.buffer));
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
      relayWin.postMessage({
        type: 'SR_INFER_CANCEL',
        requestId: 'studio-infer-cancel-1',
        jobId: 'studio-infer-cancel-job-1',
      }, '*');
    });
    await studio.waitForFunction(
      () => (window.__inferEvents || []).some(event => event.requestId === 'studio-infer-cancel-1' && event.cancelled === true),
      null,
      { timeout: 60000 },
    );
    const cancelSummary = await studio.evaluate(() => (
      (window.__inferEvents || [])
        .filter(event => event.requestId === 'studio-infer-cancel-1')
        .map(event => ({
          type: event.type,
          ok: event.ok,
          done: event.done,
          cancelled: event.cancelled,
          errorCode: event.errorCode,
        }))
    ));
    assert.equal(
      cancelSummary.some(event => event.type === 'SR_INFER_VIDEO_RESULT'
        && event.done === true && event.ok === false && event.cancelled === true && event.errorCode === 'CANCELLED'),
      true,
      `cancel result must reach studio: ${JSON.stringify(cancelSummary)}`,
    );
    const frameAfterCancel = await relayFrame.evaluate(() => {
      const frames = [...document.querySelectorAll('iframe[src*="infer.html"]')];
      return { count: frames.length, sameAsAfterPing: frames.length === 1 && frames[0] === window.__mountedInferFrame };
    });
    assert.deepEqual(frameAfterCancel, { count: 1, sameAsAfterPing: true });

    // 5. Only the allowed mock studio host may see HTTP(S) traffic; inference assets stay on the extension origin.
    const externalHttp = studioRequests.filter(url => /^https?:\/\//.test(url) && !url.startsWith('https://safemap.worklazy.net/'));
    assert.deepEqual(externalHttp, [], `external HTTP requests must be zero: ${JSON.stringify(externalHttp)}`);
    const extensionPrefix = `chrome-extension://${extensionId}/`;
    assert.ok(
      studioRequests.some(url => url === `${extensionPrefix}ort/ort-wasm-simd-threaded.wasm`),
      'real ORT wasm must load from the extension origin',
    );
    assert.ok(
      studioRequests.some(url => url === `${extensionPrefix}models/plate_det_r6_fp32.onnx`),
      'plate detector model must load from the extension origin',
    );
    assert.ok(
      studioRequests.some(url => url === `${extensionPrefix}models/plate_rec_hd_v8_fp32.onnx`),
      'plate recognizer model must load from the extension origin',
    );
    for (const url of studioRequests) {
      assert.ok(
        url.startsWith('https://safemap.worklazy.net/') || url.startsWith(extensionPrefix),
        `unexpected request during studio scenario: ${url}`,
      );
    }

    await studio.close();
  } finally {
    if (context) await context.close().catch(() => {});
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('relay.js handles SR_INFER_PING failure and prevents SR_INFER_CANCEL and failInferFrame route leaks', async () => {
  const savedWindow = globalThis.window;
  const savedDocument = globalThis.document;
  const savedChrome = globalThis.chrome;
  const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const STUDIO_ORIGIN = 'https://safemap.worklazy.net';

  let importSeq = 0;
  async function withMockRelay(fn) {
    const parentMessages = [];
    const childMessages = [];
    const windowListeners = [];
    const createdIframes = [];
    const parentWindow = {
      postMessage(payload, targetOrigin) {
        parentMessages.push({ payload, targetOrigin });
      },
    };
    const mockWindow = {
      parent: parentWindow,
      location: { origin: EXT_ORIGIN },
      addEventListener(type, listener) {
        if (type === 'message') windowListeners.push(listener);
      },
    };
    const mockDocument = {
      referrer: `${STUDIO_ORIGIN}/studio`,
      body: {
        appendChild(node) {
          createdIframes.push(node);
        },
      },
      createElement(tag) {
        assert.equal(tag, 'iframe');
        const attrs = new Map();
        const errorListeners = [];
        const childWin = {
          postMessage(payload, targetOrigin) {
            childMessages.push({ payload, targetOrigin });
          },
        };
        return {
          tabIndex: 0,
          style: {},
          contentWindow: childWin,
          removed: false,
          setAttribute(key, value) { attrs.set(key, String(value)); },
          getAttribute(key) { return attrs.get(key) ?? null; },
          addEventListener(type, listener) {
            if (type === 'error') errorListeners.push(listener);
          },
          triggerError() {
            for (const listener of errorListeners) listener();
          },
          remove() {
            this.removed = true;
          },
        };
      },
    };
    globalThis.window = mockWindow;
    globalThis.document = mockDocument;
    globalThis.chrome = {
      runtime: {
        getURL: path => `${EXT_ORIGIN}/${path}`,
      },
    };
    const emitFromParent = async (data, origin = STUDIO_ORIGIN) => {
      for (const listener of windowListeners) {
        listener({ source: parentWindow, origin, data });
      }
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    };
    const emitFromChild = async (iframe, data, origin = EXT_ORIGIN) => {
      for (const listener of windowListeners) {
        listener({ source: iframe.contentWindow, origin, data });
      }
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    };
    try {
      await import(`../src/relay.js?unit-ping-cancel=${++importSeq}`);
      await fn({ parentMessages, childMessages, createdIframes, emitFromParent, emitFromChild });
    } finally {
      for (const iframe of createdIframes) {
        if (!iframe.removed) iframe.triggerError();
      }
      globalThis.window = savedWindow;
      globalThis.document = savedDocument;
      globalThis.chrome = savedChrome;
    }
  }

  // 1. failInferFrame cleans up pending SR_INFER_PING (with and without requestId) and SR_INFER_VIDEO_FRAMES once.
  await withMockRelay(async ({ parentMessages, createdIframes, emitFromParent }) => {
    parentMessages.length = 0;
    await emitFromParent({ type: 'SR_INFER_PING', requestId: 'ping-fail-1' });
    await emitFromParent({ type: 'SR_INFER_PING' });
    await emitFromParent({
      type: 'SR_INFER_VIDEO_FRAMES',
      requestId: 'vid-fail-1',
      jobId: 'job-fail-1',
      frames: [],
    });
    assert.equal(createdIframes.length, 1);
    createdIframes[0].triggerError();
    await new Promise(resolvePromise => setImmediate(resolvePromise));

    const pongs = parentMessages.filter(entry => entry.payload.type === 'SR_INFER_PONG').map(entry => entry.payload);
    assert.deepEqual(pongs, [
      {
        type: 'SR_INFER_PONG',
        requestId: 'ping-fail-1',
        ok: false,
        wasmReady: false,
        errorCode: 'INFER_FRAME_UNAVAILABLE',
      },
      {
        type: 'SR_INFER_PONG',
        requestId: null,
        ok: false,
        wasmReady: false,
        errorCode: 'INFER_FRAME_UNAVAILABLE',
      },
    ]);
    const videoErrors = parentMessages.filter(entry => entry.payload.type === 'SR_INFER_VIDEO_RESULT').map(entry => entry.payload);
    assert.equal(videoErrors.length, 1);
    assert.equal(videoErrors[0].requestId, 'vid-fail-1');
    assert.equal(videoErrors[0].jobId, 'job-fail-1');
    assert.equal(videoErrors[0].ok, false);
    assert.equal(videoErrors[0].done, true);
    assert.equal(videoErrors[0].errorCode, 'INFER_FRAME_UNAVAILABLE');
  });

  // 2. SR_INFER_CANCEL cleans matching inferRoutes (by jobId, by requestId, and clear-all) when child contentWindow is gone.
  await withMockRelay(async ({ parentMessages, childMessages, createdIframes, emitFromParent, emitFromChild }) => {
    parentMessages.length = 0;
    await emitFromParent({ type: 'SR_INFER_PING' });
    assert.equal(createdIframes.length, 1);
    const iframe = createdIframes[0];
    const savedChildWin = iframe.contentWindow;
    await emitFromChild(iframe, { type: 'SR_INFER_READY' });
    assert.equal(childMessages.length, 1);
    assert.equal(childMessages[0].payload.type, 'SR_INFER_PING');
    assert.match(childMessages[0].payload.requestId, /^sr-infer-ping-\d+$/);
    await emitFromChild(iframe, {
      type: 'SR_INFER_PONG',
      requestId: childMessages[0].payload.requestId,
      ok: true,
      wasmReady: true,
    });
    assert.deepEqual(parentMessages[0].payload, {
      type: 'SR_INFER_PONG',
      requestId: null,
      ok: true,
      wasmReady: true,
    });
    // Replay of the same SR_INFER_PONG must be ignored because the route was deleted on first pong.
    parentMessages.length = 0;
    await emitFromChild(iframe, {
      type: 'SR_INFER_PONG',
      requestId: childMessages[0].payload.requestId,
      ok: true,
      wasmReady: true,
    });
    assert.equal(parentMessages.length, 0);

    // Register three video routes, then drop contentWindow so SR_INFER_CANCEL cannot forward to child.
    await emitFromParent({ type: 'SR_INFER_VIDEO_FRAMES', requestId: 'r-by-job', jobId: 'j-by-job', frames: [] });
    await emitFromParent({ type: 'SR_INFER_VIDEO_FRAMES', requestId: 'r-by-req', jobId: 'j-by-req', frames: [] });
    await emitFromParent({ type: 'SR_INFER_VIDEO_FRAMES', requestId: 'r-all', jobId: 'j-all', frames: [] });
    iframe.contentWindow = null;

    await emitFromParent({ type: 'SR_INFER_CANCEL', jobId: 'j-by-job' });
    await emitFromParent({ type: 'SR_INFER_CANCEL', requestId: 'r-by-req' });

    // Restore contentWindow to prove those two routes were completely removed (both r: and j: keys), while r-all remains until clear-all.
    iframe.contentWindow = savedChildWin;
    await emitFromChild(iframe, { type: 'SR_INFER_VIDEO_RESULT', requestId: 'r-by-job', done: false, ok: true });
    await emitFromChild(iframe, { type: 'SR_INFER_VIDEO_RESULT', jobId: 'j-by-req', done: false, ok: true });
    assert.equal(parentMessages.length, 0, 'cancelled routes with missing contentWindow must not remain in inferRoutes');

    // Clear-all SR_INFER_CANCEL (no requestId and no jobId) removes remaining routes when contentWindow is gone.
    iframe.contentWindow = null;
    await emitFromParent({ type: 'SR_INFER_CANCEL' });
    iframe.contentWindow = savedChildWin;
    await emitFromChild(iframe, { type: 'SR_INFER_VIDEO_RESULT', requestId: 'r-all', jobId: 'j-all', done: false, ok: true });
    assert.equal(parentMessages.length, 0, 'omitted requestId/jobId SR_INFER_CANCEL must clear all inferRoutes');

    // Throwing postMessage on SR_INFER_PING and SR_INFER_CANCEL cleans up routes immediately.
    await emitFromParent({ type: 'SR_INFER_VIDEO_FRAMES', requestId: 'r-throw', jobId: 'j-throw', frames: [] });
    parentMessages.length = 0;
    const origPostMessage = savedChildWin.postMessage;
    savedChildWin.postMessage = () => {
      throw new Error('CHILD_POST_FAILED');
    };
    await emitFromParent({ type: 'SR_INFER_PING', requestId: 'ping-throw' });
    await emitFromParent({ type: 'SR_INFER_CANCEL', requestId: 'r-throw' });
    savedChildWin.postMessage = origPostMessage;
    assert.deepEqual(parentMessages.map(entry => entry.payload), [{
      type: 'SR_INFER_PONG',
      requestId: 'ping-throw',
      ok: false,
      wasmReady: false,
      errorCode: 'INFER_FRAME_UNAVAILABLE',
    }]);
    parentMessages.length = 0;
    await emitFromChild(iframe, { type: 'SR_INFER_VIDEO_RESULT', requestId: 'r-throw', jobId: 'j-throw', done: false, ok: true });
    assert.equal(parentMessages.length, 0, 'throwing SR_INFER_CANCEL postMessage must clean matching inferRoutes');

    // Post-ready failInferFrame cleans in-flight ping and video routes.
    await emitFromParent({ type: 'SR_INFER_PING', requestId: 'ping-inflight' });
    await emitFromParent({ type: 'SR_INFER_VIDEO_FRAMES', requestId: 'r-inflight', jobId: 'j-inflight', frames: [] });
    parentMessages.length = 0;
    iframe.triggerError();
    await new Promise(resolvePromise => setImmediate(resolvePromise));
    assert.equal(
      parentMessages.some(entry => entry.payload.type === 'SR_INFER_PONG'
        && entry.payload.requestId === 'ping-inflight'
        && entry.payload.ok === false
        && entry.payload.wasmReady === false
        && entry.payload.errorCode === 'INFER_FRAME_UNAVAILABLE'),
      true,
    );
    assert.equal(
      parentMessages.some(entry => entry.payload.type === 'SR_INFER_VIDEO_RESULT'
        && entry.payload.requestId === 'r-inflight'
        && entry.payload.errorCode === 'INFER_FRAME_UNAVAILABLE'),
      true,
    );
  });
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
