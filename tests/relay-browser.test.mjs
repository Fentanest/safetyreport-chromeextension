import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { buildZoomCrop } from '../src/videoPlates.js';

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

function portalPlainHtml() {
  return '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>portal test</title></head><body><main id="portal-root">portal</main></body></html>';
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
    window.__relayRequestRaw = (message, transfer = []) => new Promise((resolvePromise, rejectPromise) => {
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
        resolvePromise(data);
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
    window.__relayRequest = async (message, transfer = []) => {
      const data = await window.__relayRequestRaw(message, transfer);
      if (data.type === 'SR_RELAY_PONG') return data;
      if (data.ok === false) {
        const err = new Error(data.error || 'RELAY_ERROR');
        err.code = data.error || null;
        err.errorCode = data.errorCode || null;
        throw err;
      }
      return data.data;
    };
    window.__relayExtensionId = extensionIdValue;
  }, extensionId);
  return page;
}

async function assertRelayBlockedOnOrigin(context, url) {
  const page = await context.newPage();
  try {
    await page.addInitScript(() => {
      window.__relayEvents = [];
      window.addEventListener('message', event => window.__relayEvents.push({ origin: event.origin, data: event.data }));
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    const readyCount = await page.evaluate(
      () => (window.__relayEvents || []).filter(event => event.data?.type === 'SR_RELAY_READY').length,
    );
    assert.equal(readyCount, 0, `${url} must never receive SR_RELAY_READY`);
    const probe = await page.evaluate(async () => {
      const frame = document.getElementById('relay')?.contentWindow;
      const ask = (message, requestId) => new Promise(resolvePromise => {
        let seen = 0;
        const listener = event => {
          if (event.data && event.data.requestId === requestId) seen += 1;
        };
        window.addEventListener('message', listener);
        try {
          frame?.postMessage({ ...message, requestId }, '*');
        } catch {
          // Blocked cross-origin frame window throws or drops messages.
        }
        setTimeout(() => {
          window.removeEventListener('message', listener);
          resolvePromise(seen);
        }, 600);
      });
      return {
        ping: await ask({ type: 'SR_RELAY_PING' }, 'blocked-ping'),
        status: await ask({ type: 'SR_DR_STATUS' }, 'blocked-status'),
      };
    });
    assert.deepEqual(probe, { ping: 0, status: 0 }, `${url} must receive zero responses from relay.html`);
  } finally {
    await page.close();
  }
}

async function openPortalIsolatedWorld(context, url, extensionId) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const extOrigin = `chrome-extension://${extensionId}`;
  const contexts = new Map();

  cdp.on('Runtime.executionContextCreated', params => {
    const ctx = params.context;
    if (ctx && ctx.origin === extOrigin && ctx.auxData?.isDefault === false) {
      contexts.set(ctx.id, { id: ctx.id, frameId: ctx.auxData?.frameId || null });
    }
  });
  cdp.on('Runtime.executionContextDestroyed', params => {
    contexts.delete(params.executionContextId);
  });
  cdp.on('Runtime.executionContextsCleared', () => {
    contexts.clear();
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  const tree = await cdp.send('Page.getFrameTree');
  const mainFrameId = tree?.frameTree?.frame?.id || null;
  const deadline = Date.now() + 15000;
  let contextId = null;
  while (Date.now() < deadline) {
    const match = [...contexts.values()].find(item => item.frameId === mainFrameId);
    if (match) {
      contextId = match.id;
      break;
    }
    await page.waitForTimeout(50);
  }
  assert.ok(contextId !== null, `isolated content-script world not found on ${url}`);

  const evalInContent = async (fn, arg = null) => {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
    const res = await cdp.send('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`content eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result.value;
  };

  await evalInContent(() => {
    window.__portalSend = payload => new Promise((resolvePromise, rejectPromise) => {
      chrome.runtime.sendMessage(payload, response => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          rejectPromise(new Error(lastErr.message || 'RUNTIME_ERROR'));
          return;
        }
        if (!response) {
          rejectPromise(new Error('EMPTY_RESPONSE'));
          return;
        }
        if (response.error) {
          rejectPromise(new Error(response.error));
          return;
        }
        resolvePromise(response.data);
      });
    });
    window.__portalStoreRpc = (method, params) => window.__portalSend({ type: 'DR_STORE_RPC', method, params });
    window.__portalPortOp = payload => new Promise((resolvePromise, rejectPromise) => {
      const port = chrome.runtime.connect({ name: 'sr-dr-blob-stream' });
      const id = 1;
      let settled = false;
      port.onMessage.addListener(msg => {
        if (!msg || msg.id !== id || settled) return;
        settled = true;
        port.disconnect();
        resolvePromise(msg);
      });
      port.onDisconnect.addListener(() => {
        if (settled) return;
        settled = true;
        rejectPromise(new Error('PORT_DISCONNECTED'));
      });
      port.postMessage({ id, ...payload });
    });
    window.__portalReadBlobAll = async (blobId, expectedTotalBytes) => {
      const port = chrome.runtime.connect({ name: 'sr-dr-blob-stream' });
      let seq = 0;
      const pending = new Map();
      port.onMessage.addListener(msg => {
        if (!msg || typeof msg.id !== 'number') return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        entry(msg);
      });
      const askChunk = index => new Promise((resolvePromise, rejectPromise) => {
        const id = ++seq;
        pending.set(id, reply => {
          if (!reply.ok) rejectPromise(new Error(reply.error || 'READ_FAILED'));
          else resolvePromise(reply.dataBase64 || null);
        });
        port.postMessage({ id, op: 'readChunk', blobId, index });
      });
      try {
        const received = new Uint8Array(expectedTotalBytes);
        const readSizes = [];
        let offset = 0;
        for (let index = 0; ; index += 1) {
          const b64 = await askChunk(index);
          if (!b64) break;
          const binary = atob(b64);
          const bytes = new Uint8Array(binary.length);
          for (let pos = 0; pos < binary.length; pos += 1) bytes[pos] = binary.charCodeAt(pos);
          if (offset + bytes.length <= received.length) received.set(bytes, offset);
          offset += bytes.length;
          readSizes.push(bytes.length);
        }
        const digest = await crypto.subtle.digest('SHA-256', received.subarray(0, offset));
        const sha256 = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
        return { readSizes, offset, sha256 };
      } finally {
        port.disconnect();
      }
    };
    return true;
  });

  return {
    page,
    cdp,
    evalInContent,
    async close() {
      await cdp.detach().catch(() => {});
      await page.close();
    },
  };
}

test('relay.html isolates studio/local origins, blocks portal relay access, enforces FORBIDDEN_METHOD, and streams 9.5 MiB blobs to HTTPS portal content script', { timeout: 240000 }, async () => {
  const executable = findChromiumExecutable();
  const baseDir = await mkdtemp(join(tmpdir(), 'sr-relay-browser-'));
  const profileDir = join(baseDir, 'profile');
  await mkdir(profileDir, { recursive: true });
  let context = null;
  try {
    const extensionDir = await prepareExtension(baseDir);
    const manifest = JSON.parse(await readFile(join(extensionDir, 'manifest.json'), 'utf8'));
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
    const relayTestHtml = pageHtml(extensionId);
    const plainPortal = portalPlainHtml();

    await context.route('https://safemap.worklazy.net/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: relayTestHtml }));
    await context.route('https://safemap-dev.worklazy.net/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: relayTestHtml }));
    await context.route('http://localhost:5173/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: relayTestHtml }));
    await context.route('https://evil.example/**', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: relayTestHtml }));

    for (const portalPattern of [
      'http://www.safetyreport.go.kr/**',
      'https://www.safetyreport.go.kr/**',
      'http://safetyreport.go.kr/**',
      'https://safetyreport.go.kr/**',
    ]) {
      await context.route(portalPattern, route => {
        const reqUrl = route.request().url();
        const body = reqUrl.includes('embed-relay=1') ? relayTestHtml : plainPortal;
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });
      });
    }

    // 1. Unlisted origin AND all 4 safetyreport.go.kr origins (http/https x www/bare) cannot access relay.html.
    for (const blockedUrl of [
      'https://evil.example/',
      'http://www.safetyreport.go.kr/report?embed-relay=1',
      'https://www.safetyreport.go.kr/report?embed-relay=1',
      'http://safetyreport.go.kr/report?embed-relay=1',
      'https://safetyreport.go.kr/report?embed-relay=1',
    ]) {
      await assertRelayBlockedOnOrigin(context, blockedUrl);
    }

    // HTTP portal content script cannot use DR_* RPCs either.
    const httpPortal = await openPortalIsolatedWorld(context, 'http://www.safetyreport.go.kr/report', extensionId);
    const httpBlocked = await httpPortal.evalInContent(async () => {
      try {
        await window.__portalSend({ type: 'DR_STATUS' });
        return 'UNEXPECTED_OK';
      } catch (err) {
        return err.message;
      }
    });
    assert.equal(httpBlocked, 'FORBIDDEN');
    await httpPortal.close();

    // Localhost studio dev server CAN load and talk to relay.html.
    const localStudio = await openPage(context, 'http://localhost:5173/studio', extensionId);
    const localPong = await localStudio.evaluate(() => window.__relayRequest({ type: 'SR_RELAY_PING' }));
    assert.equal(localPong.type, 'SR_RELAY_PONG');
    await localStudio.close();

    // 2. Studio (https://safemap.worklazy.net/studio) enforces FORBIDDEN_METHOD on portal/read/lease endpoints.
    const TOTAL_BYTES = 9.5 * 1024 * 1024;
    const studio = await openPage(context, 'https://safemap.worklazy.net/studio', extensionId);
    const ready = await studio.evaluate(() => (window.__relayEvents || []).find(event => event.data?.type === 'SR_RELAY_READY'));
    assert.equal(ready.data.version, 1);
    assert.equal(ready.origin, `chrome-extension://${extensionId}`);
    const pong = await studio.evaluate(() => window.__relayRequest({ type: 'SR_RELAY_PING' }));
    assert.equal(pong.type, 'SR_RELAY_PONG');
    assert.equal(pong.version, 1);

    const relayFrame = studio.frames().find(frame => frame.url() === `chrome-extension://${extensionId}/relay.html`);
    assert.ok(relayFrame, 'relay iframe frame exists on studio');
    const synthetic = await relayFrame.evaluate(() => {
      const outcome = [];
      const makeEvent = (data, origin, source) => new MessageEvent('message', { data, origin, source });
      window.dispatchEvent(makeEvent(
        { type: 'SR_DR_STATUS', requestId: 'synthetic-origin' },
        'https://www.safetyreport.go.kr',
        window.parent,
      ));
      outcome.push('origin-dispatched');
      window.dispatchEvent(makeEvent(
        { type: 'SR_DR_STATUS', requestId: 'synthetic-source' },
        'https://safemap.worklazy.net',
        window,
      ));
      outcome.push('source-dispatched');
      return outcome;
    });
    assert.deepEqual(synthetic, ['origin-dispatched', 'source-dispatched']);

    const relaySchema = loadRelayMessageSchema();

    const forbiddenOutcomes = await studio.evaluate(async () => {
      const checks = [
        { label: 'listShots', msg: { type: 'SR_DR_STORE_RPC', method: 'listShots', params: {} } },
        { label: 'getShot', msg: { type: 'SR_DR_STORE_RPC', method: 'getShot', params: { shotId: 'x' } } },
        { label: 'readBlobChunk', msg: { type: 'SR_DR_STORE_RPC', method: 'readBlobChunk', params: { blobId: 'b', index: 0 } } },
        { label: 'updateShotState', msg: { type: 'SR_DR_STORE_RPC', method: 'updateShotState', params: { shotId: 'x', state: 'submitted' } } },
        { label: 'setMeta', msg: { type: 'SR_DR_STORE_RPC', method: 'setMeta', params: { key: 'k', value: 1 } } },
        { label: 'runStartupCleanup', msg: { type: 'SR_DR_STORE_RPC', method: 'runStartupCleanup', params: {} } },
        { label: 'SR_DR_LEASE_ACQUIRE', msg: { type: 'SR_DR_LEASE_ACQUIRE', ownerId: 'studio-owner', tabId: 1 } },
        { label: 'SR_DR_LEASE_RELEASE', msg: { type: 'SR_DR_LEASE_RELEASE', ownerId: 'studio-owner' } },
        { label: 'SR_DR_BLOB_READ_CHUNK', msg: { type: 'SR_DR_BLOB_READ_CHUNK', blobId: 'b', index: 0 } },
        { label: 'SR_DR_BLOB_META', msg: { type: 'SR_DR_BLOB_META', blobId: 'b' } },
        { label: 'SR_DR_BLOB_HAS_BINARY', msg: { type: 'SR_DR_BLOB_HAS_BINARY', blobId: 'b' } },
      ];
      const results = [];
      for (const item of checks) {
        const raw = await window.__relayRequestRaw(item.msg);
        results.push({ label: item.label, raw });
      }
      return results;
    });
    for (const item of forbiddenOutcomes) {
      assert.deepEqual(
        { ok: item.raw.ok, error: item.raw.error, errorCode: item.raw.errorCode },
        { ok: false, error: 'FORBIDDEN_METHOD', errorCode: 'FORBIDDEN_METHOD' },
        item.label,
      );
      if (item.raw.type === 'SR_DR_STORE_RPC_RESULT') {
        assertValidStoreRpcResultEnvelope(relaySchema, item.raw, `forbidden ${item.label}`);
      }
    }

    // Studio duplicate plate query, abortBlobWrite, OPEN_PORTAL_TAB, 9.5 MiB chunk write, saveShotGroup, reorderQueuedShots, deleteQueuedShot.
    const dupResult = await studio.evaluate(() => window.__relayRequest({
      type: 'SR_QUERY_PLATE_DUPLICATE',
      plate: '12가3456',
    }));
    assert.deepEqual(dupResult, { signedIn: false, count: 0, activeCount: 0, total: 0, recent7dCount: null });

    const newTabPromise = context.waitForEvent('page');
    const openTabRes = await studio.evaluate(() => window.__relayRequest({
      type: 'OPEN_PORTAL_TAB',
      url: 'https://evil.example/ignored',
    }));
    const openedPortalTab = await newTabPromise;
    await openedPortalTab.waitForURL('https://www.safetyreport.go.kr/#safereport/safereport3', { timeout: 15000 });
    assert.equal(openTabRes.opened, true);
    assert.equal(openTabRes.reused, false);
    assert.equal(Number.isInteger(openTabRes.tabId), true);
    assert.equal(openTabRes.url, 'https://www.safetyreport.go.kr/#safereport/safereport3');
    assert.equal(openedPortalTab.url(), 'https://www.safetyreport.go.kr/#safereport/safereport3');
    await openedPortalTab.close();

    const studioResult = await studio.evaluate(async totalBytes => {
      const CHUNK = 4 * 1024 * 1024;
      // Verify SR_DR_BLOB_ABORT with dataBase64 chunk write.
      const abortMeta = await window.__relayRequest({
        type: 'SR_DR_BLOB_BEGIN',
        path: 'shots/abort-me.mp4',
        totalBytes: 4,
        mimeType: 'video/mp4',
      });
      await window.__relayRequest({
        type: 'SR_DR_BLOB_CHUNK_WRITE',
        blobId: abortMeta.blobId,
        index: 0,
        dataBase64: btoa('abcd'),
      });
      const aborted = await window.__relayRequest({
        type: 'SR_DR_BLOB_ABORT',
        blobId: abortMeta.blobId,
      });

      // Small solo blob for deleteQueuedShot verification.
      const tempBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const tempMeta = await window.__relayRequest({
        type: 'SR_DR_BLOB_BEGIN',
        path: 'shots/temp-del.mp4',
        totalBytes: tempBytes.length,
        mimeType: 'video/mp4',
      });
      await window.__relayRequest({
        type: 'SR_DR_BLOB_CHUNK_WRITE',
        blobId: tempMeta.blobId,
        index: 0,
        data: Array.from(tempBytes),
      });
      await window.__relayRequest({
        type: 'SR_DR_BLOB_COMMIT',
        blobId: tempMeta.blobId,
      });

      // Main 9.5 MiB blob across 3 chunks.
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
        totalBytes: data.length,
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
      const saveShotGroupEnvelope = await window.__relayRequestRaw({
        type: 'SR_DR_STORE_RPC',
        method: 'saveShotGroup',
        params: {
          groupId: 'browser-group-1',
          groupSize: 3,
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
            {
              shotId: 'browser-shot-del',
              order: 3,
              deadlineWallMs: 30_000,
              plate: '56다7890',
              title: '삭제될 대기 신고',
              body: '삭제 본문',
              attachments: [{
                blobId: tempMeta.blobId, role: 'video', name: 'temp.mp4', mimeType: 'video/mp4',
                bytes: tempBytes.length, lastModifiedMs: 1_700_000_000_000,
              }],
            },
          ],
        },
      });
      const reorderRpcEnvelope = await window.__relayRequestRaw({
        type: 'SR_DR_STORE_RPC',
        method: 'reorderQueuedShots',
        params: {
          shotIds: ['browser-shot-2', 'browser-shot-1'],
        },
      });
      const reorderedDirect = await window.__relayRequest({
        type: 'SR_DR_REORDER_QUEUED_SHOTS',
        shotIds: ['browser-shot-2', 'browser-shot-1'],
      });
      const deleteRpcEnvelope = await window.__relayRequestRaw({
        type: 'SR_DR_STORE_RPC',
        method: 'deleteQueuedShot',
        params: {
          shotId: 'browser-shot-del',
        },
      });
      return {
        aborted,
        abortBlobId: abortMeta.blobId,
        deletedBlobId: tempMeta.blobId,
        sha256,
        blobId: meta.blobId,
        chunkSizes,
        committed,
        saveShotGroupEnvelope,
        reorderRpcEnvelope,
        reorderedDirect,
        deleteRpcEnvelope,
      };
    }, TOTAL_BYTES);

    assert.deepEqual(studioResult.aborted, { blobId: studioResult.abortBlobId, aborted: true });
    assert.deepEqual(studioResult.chunkSizes, [4 * 1024 * 1024, 4 * 1024 * 1024, 1.5 * 1024 * 1024]);
    assert.equal(studioResult.committed.state, 'ready');
    assert.equal(studioResult.committed.totalBytes, TOTAL_BYTES);
    assert.equal(studioResult.committed.refCount, 0);
    assert.equal(studioResult.committed.sha256, studioResult.sha256);

    // Case 1: SR_DR_STORE_RPC saveShotGroup (initial queued load) conforms to SR_DR_STORE_RPC_RESULT.
    assertValidStoreRpcResultEnvelope(relaySchema, studioResult.saveShotGroupEnvelope, 'case 1: saveShotGroup initial');
    assert.equal(studioResult.saveShotGroupEnvelope.ok, true);
    assert.equal(studioResult.saveShotGroupEnvelope.data.savedCount, 3);
    assert.deepEqual(studioResult.saveShotGroupEnvelope.data.skippedShotIds, []);
    assert.deepEqual(
      studioResult.saveShotGroupEnvelope.data.shots.map(shot => ({ shotId: shot.shotId, state: shot.state, plate: shot.plate })),
      [
        { shotId: 'browser-shot-1', state: 'queued', plate: '12가3456' },
        { shotId: 'browser-shot-2', state: 'queued', plate: '34나5678' },
        { shotId: 'browser-shot-del', state: 'queued', plate: '56다7890' },
      ],
    );

    // Case 2: SR_DR_STORE_RPC reorderQueuedShots (and SR_DR_REORDER_QUEUED_SHOTS) conforms to SR_DR_STORE_RPC_RESULT.
    assertValidStoreRpcResultEnvelope(relaySchema, studioResult.reorderRpcEnvelope, 'case 2: reorderQueuedShots');
    assert.equal(studioResult.reorderRpcEnvelope.ok, true);
    assert.deepEqual(studioResult.reorderRpcEnvelope.data, {
      reordered: true,
      shotIds: ['browser-shot-2', 'browser-shot-1', 'browser-shot-del'],
    });
    assert.deepEqual(studioResult.reorderedDirect, {
      reordered: true,
      shotIds: ['browser-shot-2', 'browser-shot-1', 'browser-shot-del'],
    });

    // Case 3: SR_DR_STORE_RPC deleteQueuedShot conforms to SR_DR_STORE_RPC_RESULT.
    assertValidStoreRpcResultEnvelope(relaySchema, studioResult.deleteRpcEnvelope, 'case 3: deleteQueuedShot');
    assert.equal(studioResult.deleteRpcEnvelope.ok, true);
    assert.deepEqual(studioResult.deleteRpcEnvelope.data, {
      shotId: 'browser-shot-del',
      deleted: true,
      releasedBlobIds: [studioResult.deletedBlobId],
    });

    // 3. HTTPS portal reads metadata and 9.5 MiB chunks directly from its isolated-world content script (zero relay.html).
    const portal = await openPortalIsolatedWorld(context, 'https://www.safetyreport.go.kr/report', extensionId);
    assert.equal(
      portal.page.frames().filter(frame => frame.url().includes('relay.html')).length,
      0,
      'portal page must have zero relay.html iframes',
    );
    const portalResult = await portal.evalInContent(async ({ blobId, deletedBlobId, abortBlobId, totalBytes }) => {
      const shotsByOrder = await window.__portalStoreRpc('listShots', { sort: 'order' });
      const meta = await window.__portalStoreRpc('getBlobMeta', { blobId });
      const hasBinary = await window.__portalStoreRpc('hasBlobBinary', { blobId });
      const deletedMeta = await window.__portalStoreRpc('getBlobMeta', { blobId: deletedBlobId });
      const deletedHasBinary = await window.__portalStoreRpc('hasBlobBinary', { blobId: deletedBlobId });
      const abortedHasBinary = await window.__portalStoreRpc('hasBlobBinary', { blobId: abortBlobId });
      const forbiddenWrite = await window.__portalPortOp({
        op: 'writeChunk',
        blobId,
        index: 0,
        dataBase64: btoa('nope'),
      });
      const streamed = await window.__portalReadBlobAll(blobId, totalBytes);
      return {
        shotOrder: shotsByOrder.map(shot => shot.shotId),
        plateOrder: shotsByOrder.map(shot => shot.plate),
        meta,
        hasBinary,
        deletedMeta,
        deletedHasBinary,
        abortedHasBinary,
        forbiddenWrite,
        ...streamed,
      };
    }, {
      blobId: studioResult.blobId,
      deletedBlobId: studioResult.deletedBlobId,
      abortBlobId: studioResult.abortBlobId,
      totalBytes: TOTAL_BYTES,
    });

    assert.deepEqual(portalResult.shotOrder, ['browser-shot-2', 'browser-shot-1']);
    assert.deepEqual(portalResult.plateOrder, ['34나5678', '12가3456']);
    assert.equal(portalResult.meta.refCount, 2);
    assert.equal(portalResult.meta.bytes, TOTAL_BYTES);
    assert.equal(portalResult.meta.totalBytes, TOTAL_BYTES);
    assert.equal(portalResult.meta.sha256, studioResult.sha256);
    assert.equal(portalResult.hasBinary, true);
    assert.equal(portalResult.deletedMeta, null);
    assert.equal(portalResult.deletedHasBinary, false);
    assert.equal(portalResult.abortedHasBinary, false);
    assert.deepEqual(portalResult.forbiddenWrite, { id: 1, ok: false, error: 'FORBIDDEN_METHOD' });
    assert.deepEqual(portalResult.readSizes, [4 * 1024 * 1024, 4 * 1024 * 1024, 1.5 * 1024 * 1024]);
    assert.equal(portalResult.offset, TOTAL_BYTES);
    assert.equal(portalResult.sha256, studioResult.sha256, 'the cross-site read must match the original SHA-256 byte for byte');

    // 4. N=2 submits: first release keeps shared binary (and blocks studio overwrite), second release deletes binary.
    const afterFirstSubmit = await portal.evalInContent(async blobId => {
      const shot = await window.__portalStoreRpc('updateShotState', {
        shotId: 'browser-shot-1',
        state: 'submitted',
        sttemntNo: 'ST-0001',
      });
      const meta = await window.__portalStoreRpc('getBlobMeta', { blobId });
      const hasBinary = await window.__portalStoreRpc('hasBlobBinary', { blobId });
      const firstChunkReply = await window.__portalPortOp({ op: 'readChunk', blobId, index: 0 });
      const binary = atob(firstChunkReply.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let pos = 0; pos < binary.length; pos += 1) bytes[pos] = binary.charCodeAt(pos);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const chunkSha = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      return { shot, meta, hasBinary, chunkLength: bytes.length, chunkSha };
    }, studioResult.blobId);
    assert.equal(afterFirstSubmit.shot.state, 'submitted');
    assert.equal(afterFirstSubmit.shot.refsReleased, true);
    assert.equal(afterFirstSubmit.shot.sttemntNo, 'ST-0001');
    assert.equal(afterFirstSubmit.meta.refCount, 1);
    assert.equal(afterFirstSubmit.hasBinary, true);
    assert.equal(afterFirstSubmit.chunkLength, 4 * 1024 * 1024);
    const firstChunkDigest = createHash('sha256').update(
      deterministicBytes(4 * 1024 * 1024),
    ).digest('hex');
    assert.equal(afterFirstSubmit.chunkSha, firstChunkDigest);

    // Case 4: Studio attempting to overwrite submitted browser-shot-1 via saveShotGroup must receive sanitized wire result
    // without leaking sttemntNo or submitted state, while leaving browser-shot-1 intact on portal side.
    const overwriteEnvelope = await studio.evaluate(({ blobId, totalBytes }) => window.__relayRequestRaw({
      type: 'SR_DR_STORE_RPC',
      method: 'saveShotGroup',
      params: [{
        shotId: 'browser-shot-1',
        order: 99,
        plate: '99하9999',
        title: '덮어쓰기 시도',
        body: '덮어쓰기 본문',
        attachments: [{ blobId, role: 'video', name: 'big-1.mp4', mimeType: 'video/mp4', bytes: totalBytes }],
      }],
    }), { blobId: studioResult.blobId, totalBytes: TOTAL_BYTES });
    assertValidStoreRpcResultEnvelope(relaySchema, overwriteEnvelope, 'case 4: saveShotGroup overwrite submitted');
    assert.equal(overwriteEnvelope.ok, true);
    assert.deepEqual(overwriteEnvelope.data, {
      shots: [],
      savedCount: 0,
      skippedShotIds: ['browser-shot-1'],
    });
    const overwriteWireJson = JSON.stringify(overwriteEnvelope);
    assert.equal(overwriteWireJson.includes('ST-0001'), false, 'sttemntNo must never leak in relay saveShotGroup result');
    assert.equal(overwriteWireJson.includes('submitted'), false, 'submitted state must never leak in relay saveShotGroup result');
    assert.equal(overwriteWireJson.includes('12가3456'), false, 'protected shot plate must never leak in relay saveShotGroup result');

    const preservedOnPortal = await portal.evalInContent(
      () => window.__portalStoreRpc('getShot', { shotId: 'browser-shot-1' }),
    );
    assert.equal(preservedOnPortal.state, 'submitted');
    assert.equal(preservedOnPortal.sttemntNo, 'ST-0001');
    assert.equal(preservedOnPortal.plate, '12가3456');

    // Case 5: Studio attempting to delete non-queued browser-shot-1 via SR_DR_STORE_RPC deleteQueuedShot returns
    // error: 'SHOT_NOT_QUEUED', errorCode: 'SHOT_LOCKED' and passes SR_DR_STORE_RPC_RESULT schema.
    const deleteLockedEnvelope = await studio.evaluate(() => window.__relayRequestRaw({
      type: 'SR_DR_STORE_RPC',
      method: 'deleteQueuedShot',
      params: { shotId: 'browser-shot-1' },
    }));
    assertValidStoreRpcResultEnvelope(relaySchema, deleteLockedEnvelope, 'case 5: deleteQueuedShot non-queued');
    assert.deepEqual(deleteLockedEnvelope, {
      type: 'SR_DR_STORE_RPC_RESULT',
      requestId: deleteLockedEnvelope.requestId,
      ok: false,
      error: 'SHOT_NOT_QUEUED',
      errorCode: 'SHOT_LOCKED',
    });

    const afterSecondSubmit = await portal.evalInContent(async blobId => {
      const shot = await window.__portalStoreRpc('updateShotState', {
        shotId: 'browser-shot-2',
        state: 'submitted',
        sttemntNo: 'ST-0002',
      });
      const meta = await window.__portalStoreRpc('getBlobMeta', { blobId });
      const hasBinary = await window.__portalStoreRpc('hasBlobBinary', { blobId });
      const chunkReply = await window.__portalPortOp({ op: 'readChunk', blobId, index: 0 });
      return { shot, meta, hasBinary, chunkData: chunkReply.dataBase64 };
    }, studioResult.blobId);
    assert.equal(afterSecondSubmit.shot.state, 'submitted');
    assert.equal(afterSecondSubmit.meta, null);
    assert.equal(afterSecondSubmit.hasBinary, false);
    assert.equal(afterSecondSubmit.chunkData, null);

    // 5. Lease exclusion, sender.tab.id derivation, DR_LEASE_VERIFY and relay DR_STATUS privacy across two HTTPS portal tabs.
    const portal2 = await openPortalIsolatedWorld(context, 'https://www.safetyreport.go.kr/report?tab=2', extensionId);
    const firstLease = await portal.evalInContent(async () => {
      const acq = await window.__portalSend({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-a', tabId: 99999 });
      const ver = await window.__portalSend({ type: 'DR_LEASE_VERIFY', ownerId: 'owner-a', fencingToken: acq.lease.fencingToken });
      return { acq, ver };
    });
    assert.equal(firstLease.acq.acquired, true);
    assert.equal(firstLease.acq.lease.ownerId, 'owner-a');
    assert.notEqual(firstLease.acq.lease.tabId, 99999, 'spoofed tabId in message must be ignored');
    assert.equal(Number.isInteger(firstLease.acq.lease.tabId), true);
    assert.equal(firstLease.ver.valid, true);

    // Studio SR_DR_STATUS sees leaseActive=true without any lease/ownerId/fencingToken/tabId/userId.
    const studioStatusDuringLease = await studio.evaluate(() => window.__relayRequest({ type: 'SR_DR_STATUS' }));
    assert.equal(studioStatusDuringLease.leaseActive, true);
    assert.deepEqual(Object.keys(studioStatusDuringLease).sort(), ['connected', 'leaseActive', 'nowMs', 'signedIn', 'version']);

    const conflict = await portal2.evalInContent(() => window.__portalSend({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-b', tabId: 88888 }));
    assert.equal(conflict.acquired, false);
    assert.equal(conflict.reason, 'LEASE_HELD');
    assert.equal(conflict.lease.ownerId, 'owner-a');

    const wrongRelease = await portal2.evalInContent(() => window.__portalSend({ type: 'DR_LEASE_RELEASE', ownerId: 'owner-b' }));
    assert.equal(wrongRelease.released, false);
    assert.equal(wrongRelease.reason, 'NOT_LEASE_OWNER');

    const released = await portal.evalInContent(() => window.__portalSend({ type: 'DR_LEASE_RELEASE', ownerId: 'owner-a' }));
    assert.equal(released.released, true);

    const reacquired = await portal2.evalInContent(() => window.__portalSend({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-b' }));
    assert.equal(reacquired.acquired, true);
    assert.equal(reacquired.lease.ownerId, 'owner-b');
    assert.equal(reacquired.lease.fencingToken, firstLease.acq.lease.fencingToken + 1);
    assert.notEqual(reacquired.lease.tabId, firstLease.acq.lease.tabId);

    const leaseStatus = await portal.evalInContent(() => window.__portalSend({ type: 'DR_STATUS' }));
    assert.equal(leaseStatus.leaseActive, true);
    assert.equal(leaseStatus.lease.ownerId, 'owner-b');
    assert.match(leaseStatus.bootSessionId, /^sw-/);
    assert.equal(Number.isInteger(leaseStatus.monoNowMs), true);
    assert.equal(Object.hasOwn(leaseStatus, 'userId'), false);

    const portalSummary = await portal2.evalInContent(() => window.__portalStoreRpc('getStatusSummary', {}));
    assert.equal(portalSummary.shotsByState.submitted, 2);
    assert.equal(portalSummary.shotsByState.deleted, 1);
    assert.equal(portalSummary.totalBlobs, 0);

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
    const RELAY_MATCHES = [
      'https://safemap.worklazy.net/*',
      'https://safemap-dev.worklazy.net/*',
      'http://localhost:*/*',
      'http://127.0.0.1:*/*',
    ];
    assert.deepEqual(sourceManifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    assert.deepEqual(builtManifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    assert.equal(sourceManifest.host_permissions, undefined);
    assert.deepEqual(sourceManifest.content_scripts, [
      {
        matches: PORTAL_MATCHES,
        js: ['shared-ui.js', 'autofill-ui.js', 'content.js'],
        css: ['content.css'],
        run_at: 'document_idle',
        all_frames: false,
      },
      {
        matches: PORTAL_MATCHES,
        js: ['page-bridge.js'],
        run_at: 'document_idle',
        world: 'MAIN',
        all_frames: false,
      },
    ]);
    assert.deepEqual(sourceManifest.web_accessible_resources[0], {
      resources: ['ui-tokens.css', 'ui-components.css'],
      matches: PORTAL_MATCHES,
    });
    const inferWar = sourceManifest.web_accessible_resources[1];
    assert.deepEqual(inferWar.resources.includes('infer.html'), true);
    assert.deepEqual(inferWar.matches, PORTAL_MATCHES);
    assert.equal(inferWar.use_dynamic_url, true);
    assert.deepEqual(sourceManifest.web_accessible_resources[2], {
      resources: ['relay.html', 'relay.js'],
      matches: RELAY_MATCHES,
    });
    assert.deepEqual(builtManifest.web_accessible_resources, sourceManifest.web_accessible_resources);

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
    const relaySchema = loadRelayMessageSchema();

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
    assertValidInferPongEnvelope(relaySchema, inferPingResult.data, 'studio-infer-ping-1');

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
    assertValidInferPongEnvelope(relaySchema, keylessPingResult, 'keyless SR_INFER_PING');

    await studio.evaluate(() => {
      window.__inferEvents = [];
      const relayWin = document.getElementById('relay').contentWindow;
      window.addEventListener('message', event => {
        if (event.source !== relayWin) return;
        const data = event.data;
        if (!data || (data.type !== 'SR_INFER_VIDEO_RESULT' && data.type !== 'SR_INFER_VIDEO_FRAMES_RESULT')) return;
        window.__inferEvents.push(data);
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

    const rawInferEvents = await studio.evaluate(() => {
      const serializeForSchema = value => {
        if (value === null || value === undefined) return value;
        if (Object.prototype.toString.call(value) === '[object Uint8ClampedArray]') {
          return Array.from(value);
        }
        if (Array.isArray(value)) return value.map(serializeForSchema);
        if (typeof value === 'object') {
          const out = {};
          for (const key of Object.keys(value)) out[key] = serializeForSchema(value[key]);
          return out;
        }
        return value;
      };
      return (window.__inferEvents || [])
        .filter(event => event.type === 'SR_INFER_VIDEO_RESULT')
        .map(event => serializeForSchema(event));
    });
    assert.ok(rawInferEvents.length >= 4, `expected progressive, final, second, and cancel results, got ${rawInferEvents.length}`);
    for (let index = 0; index < rawInferEvents.length; index += 1) {
      const envelope = rawInferEvents[index];
      assertValidInferVideoResultEnvelope(
        relaySchema,
        envelope,
        `infer result #${index} (requestId=${envelope.requestId}, done=${envelope.done}, cancelled=${envelope.cancelled})`,
      );
    }
    assert.equal(
      rawInferEvents.some(event => event.requestId === 'studio-infer-req-1' && event.done === false),
      true,
      'intermediate video result must be schema-validated',
    );
    assert.equal(
      rawInferEvents.some(event => event.requestId === 'studio-infer-req-1' && event.done === true),
      true,
      'final video result must be schema-validated',
    );
    assert.equal(
      rawInferEvents.some(event => event.requestId === 'studio-infer-req-2' && event.done === true),
      true,
      'second request video result must be schema-validated',
    );
    assert.equal(
      rawInferEvents.some(event => event.requestId === 'studio-infer-cancel-1' && event.cancelled === true),
      true,
      'cancel video result must be schema-validated',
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
    const relaySchema = loadRelayMessageSchema();
    assertValidInferVideoResultEnvelope(relaySchema, videoErrors[0], 'failInferFrame video result');
    for (const pong of pongs) assertValidInferPongEnvelope(relaySchema, pong, 'failInferFrame pong');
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

function assertValidInferVideoResultEnvelope(relaySchema, envelope, label = '') {
  const defErrors = validateJsonSchema(relaySchema, relaySchema.$defs.SR_INFER_VIDEO_RESULT, envelope, 'SR_INFER_VIDEO_RESULT');
  assert.deepEqual(defErrors, [], `${label} SR_INFER_VIDEO_RESULT schema violation: ${defErrors.join('\n')}`);
  const rootErrors = validateJsonSchema(relaySchema, relaySchema, envelope, 'relayMessage');
  assert.deepEqual(rootErrors, [], `${label} root relay-message.schema.json violation: ${rootErrors.join('\n')}`);
}

function assertValidInferPongEnvelope(relaySchema, envelope, label = '') {
  const defErrors = validateJsonSchema(relaySchema, relaySchema.$defs.SR_INFER_PONG, envelope, 'SR_INFER_PONG');
  assert.deepEqual(defErrors, [], `${label} SR_INFER_PONG schema violation: ${defErrors.join('\n')}`);
  const rootErrors = validateJsonSchema(relaySchema, relaySchema, envelope, 'relayMessage');
  assert.deepEqual(rootErrors, [], `${label} root relay-message.schema.json violation: ${rootErrors.join('\n')}`);
}

test('infer schema validators accept real-shape payloads and reject malformed SR_INFER_VIDEO_RESULT and SR_INFER_PONG envelopes', () => {
  const relaySchema = loadRelayMessageSchema();
  const fractionalZoom = buildZoomCrop({
    plate: '12가3456',
    frameId: 'f0',
    frameIndex: 1.6,
    tMs: 100,
    box: { x: 1.5, y: 2.5, width: 100.4, height: 30.6 },
    cropRect: { x: 0, y: 0, width: 20.4, height: 10.6 },
    cropRgba: new Uint8ClampedArray(20 * 11 * 4),
    detScore: 0.9,
  });
  assert.equal(Number.isInteger(fractionalZoom.width), true, 'crop width must be an integer');
  assert.equal(Number.isInteger(fractionalZoom.height), true, 'crop height must be an integer');
  assert.equal(Number.isInteger(fractionalZoom.targetWidth), true, 'targetWidth must be an integer');
  assert.equal(Number.isInteger(fractionalZoom.targetHeight), true, 'targetHeight must be an integer');
  assert.equal(Number.isInteger(fractionalZoom.frameIndex), true, 'bestCrop frameIndex must be an integer');

  const validVideoResult = {
    type: 'SR_INFER_VIDEO_RESULT',
    requestId: 'req-1',
    jobId: 'job-1',
    ok: true,
    done: false,
    progress: 0.5,
    processedFrames: 1,
    totalFrames: 2,
    latestFrame: { frameId: 'f0', timeMs: 0, plates: [], osd: null },
    results: [{ frameId: 'f0', timeMs: 0, plates: [], osd: null }],
    tracks: [{
      trackId: 'track-1',
      plate: '12가3456',
      candidates: [{
        plate: '12가3456',
        confidence: 0.9,
        weight: 1,
        votes: 1,
        frameIndices: [0],
      }],
      vehicleKind: 'car',
      confidence: 0.9,
      frameCount: 1,
      frameIndices: [0],
      firstTMs: 0,
      lastTMs: 0,
      bestFrame: {
        frameId: 'f0',
        frameIndex: 0,
        tMs: 0,
        box: { x: 0, y: 0, width: 10, height: 5 },
        detScore: 0.9,
        sharpness: 1,
        qualityScore: 0.9,
      },
      bestCrop: {
        frameId: 'f0',
        frameIndex: 0,
        tMs: 0,
        box: { x: 0, y: 0, width: 10, height: 5 },
        cropBox: { x: 0, y: 0, width: 10, height: 5 },
        scale: 3,
        width: 10,
        height: 5,
        targetWidth: 30,
        targetHeight: 15,
        sharpness: 1,
        detScore: 0.9,
        qualityScore: 0.9,
        rgba: [0, 0, 0, 0],
      },
      observations: [],
    }],
    resolvedOsd: null,
    elapsedMs: 12,
    errorCode: null,
  };
  assert.doesNotThrow(
    () => assertValidInferVideoResultEnvelope(relaySchema, validVideoResult, 'baseline'),
  );

  const cloneValid = () => structuredClone(validVideoResult);
  const withExtraProperty = cloneValid();
  withExtraProperty.unexpected = true;
  assert.throws(
    () => assertValidInferVideoResultEnvelope(relaySchema, withExtraProperty, 'extra property'),
    /schema violation[\s\S]*additional property "unexpected" is not allowed/,
  );

  const withFloatCropWidth = cloneValid();
  withFloatCropWidth.tracks[0].bestCrop.width = 10.5;
  assert.throws(
    () => assertValidInferVideoResultEnvelope(relaySchema, withFloatCropWidth, 'float crop width'),
    /schema violation[\s\S]*expected type "integer"/,
  );

  const withNonStringErrorCode = cloneValid();
  withNonStringErrorCode.errorCode = 500;
  assert.throws(
    () => assertValidInferVideoResultEnvelope(relaySchema, withNonStringErrorCode, 'bad errorCode'),
    /schema violation[\s\S]*expected type \["string","null"\]/,
  );

  const validPong = {
    type: 'SR_INFER_PONG',
    requestId: 'ping-1',
    ok: true,
    wasmReady: true,
  };
  assert.doesNotThrow(() => assertValidInferPongEnvelope(relaySchema, validPong, 'baseline'));
  assert.throws(
    () => assertValidInferPongEnvelope(relaySchema, { ...validPong, unexpected: true }, 'pong extra property'),
    /schema violation[\s\S]*additional property "unexpected" is not allowed/,
  );
  assert.throws(
    () => assertValidInferPongEnvelope(relaySchema, { ...validPong, wasmReady: 'yes' }, 'pong bad wasmReady'),
    /schema violation[\s\S]*expected type "boolean"/,
  );
});
