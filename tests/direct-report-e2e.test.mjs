import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('.');
const fixtureDir = resolve(root, 'contracts/direct-report-v1/portal-bridge/fixture');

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

function buildMockPortalHtml() {
  const html = readFileSync(join(fixtureDir, 'portal.html'), 'utf8')
    .replace('<script src="portal-fixture.js"></script>', '')
    .replace('<script src="../portal-bridge-core.js"></script>', '');
  const fixtureJs = readFileSync(join(fixtureDir, 'portal-fixture.js'), 'utf8');
  const harnessJs = `
(function () {
  window.__e2eSubmissions = [];
  window.__e2eSeq = 0;
  function wrapRouter(api) {
    if (!api || api.__e2eWrapped) return api;
    var origGoNext = api.fnGoNext;
    var origContinue = api.fnCntnsSafeReport;
    api.fnGoNext = function (step) {
      var list = window.RAONKUPLOAD.GetListInfo('array', 'kupload1').newFile || [];
      var seq = window.__e2eSeq + 1;
      if (!window.__portalConfig.customSubmitResponse) {
        window.__portalConfig.submitResponse = {
          status: 200,
          response: { result: 'success', STTEMNT_NO: '12700000' + String(seq).padStart(2, '0') }
        };
      }
      var willSucceed = !window.__portalConfig.aiCorrectPopupOnGoNext
        && !window.__portalConfig.unknownDialogOnGoNext
        && (!window.__portalConfig.customSubmitResponse || window.__portalConfig.customSubmitResponse.response?.result === 'success');
      if (willSucceed) window.__e2eSeq = seq;
      window.__e2eSubmissions.push({
        atPerfMs: performance.now(),
        plate: document.getElementById('VHRNO').value,
        title: document.getElementById('C_A_TITLE').value,
        body: document.getElementById('C_A_CONTENTS').value,
        develDate: document.getElementById('DEVEL_DATE').value,
        develHH: document.getElementById('DEVEL_TIME_HH').value,
        develMM: document.getElementById('DEVEL_TIME_MM').value,
        files: list.map(function (item) {
          return { name: item.name, size: item.size, lastModified: item.file ? item.file.lastModified : null };
        }),
        uploadLines: (window.__portalStats.lastUploadLines || []).slice(),
      });
      return origGoNext.apply(this, arguments);
    };
    api.fnCntnsSafeReport = function () {
      var res = origContinue.apply(this, arguments);
      wrapRouter(window.$$);
      return res;
    };
    api.__e2eWrapped = true;
    return api;
  }
  wrapRouter(window.$$);
  document.getElementById('btnRegister').addEventListener('click', function () {
    window.$$.fnGoNext(2);
  });
})();
`;
  return html
    .replace('</head>', '<style>.cntnsRegBtnArea{margin-top:520px;padding:12px;}</style></head>')
    .replace('</body>', () => `<script>${fixtureJs}\n${harnessJs}</script></body>`);
}

function buildStudioRelayHtml(extensionId) {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="referrer" content="unsafe-url"><title>studio</title></head>
<body>
<iframe id="relay" referrerpolicy="unsafe-url" src="chrome-extension://${extensionId}/relay.html" style="width:1px;height:1px;border:0"></iframe>
</body></html>`;
}

async function openStudioRelay(context, extensionId) {
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__relayEvents = [];
    window.addEventListener('message', event => window.__relayEvents.push({ origin: event.origin, data: event.data }));
  });
  await page.goto('https://safemap.worklazy.net/studio', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (window.__relayEvents || []).some(e => e.data && e.data.type === 'SR_RELAY_READY'),
    null,
    { timeout: 15000 },
  );
  await page.evaluate(() => {
    window.__reqSeq = 0;
    window.__relayRequest = (message, transfer = []) => new Promise((resolvePromise, rejectPromise) => {
      const requestId = `studio-${++window.__reqSeq}`;
      const frame = document.getElementById('relay').contentWindow;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        rejectPromise(new Error(`RELAY_TIMEOUT ${message.type}`));
      }, 30000);
      const onMsg = event => {
        const data = event.data;
        if (!data || data.requestId !== requestId) return;
        if (data.type !== 'SR_RELAY_PONG' && !(typeof data.type === 'string' && data.type.endsWith('_RESULT'))) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (data.type === 'SR_RELAY_PONG') resolvePromise(data);
        else if (data.ok === false) rejectPromise(new Error(data.error || 'RELAY_ERROR'));
        else resolvePromise(data.data);
      };
      window.addEventListener('message', onMsg);
      frame.postMessage({ ...message, requestId }, '*', transfer);
    });
  });
  return page;
}

async function seedBlobViaStudio(studio, { path, mimeType, bytesArray }) {
  return studio.evaluate(async ({ pathValue, mime, raw }) => {
    const data = new Uint8Array(raw);
    const meta = await window.__relayRequest({
      type: 'SR_DR_BLOB_BEGIN',
      path: pathValue,
      bytes: data.length,
      mimeType: mime,
      createdAtMs: Date.now(),
    });
    await window.__relayRequest({
      type: 'SR_DR_BLOB_CHUNK_WRITE',
      blobId: meta.blobId,
      index: 0,
      data,
    }, [data.buffer]);
    return window.__relayRequest({
      type: 'SR_DR_BLOB_COMMIT',
      blobId: meta.blobId,
    });
  }, { pathValue: path, mime: mimeType, raw: bytesArray });
}

async function resetStoreViaStudio(studio) {
  await studio.evaluate(async () => {
    const shots = await window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'listShots',
      params: { includeDeleted: true },
    });
    for (const shot of shots) {
      if (shot.state !== 'deleted') {
        await window.__relayRequest({
          type: 'SR_DR_STORE_RPC',
          method: 'deleteShot',
          params: { shotId: shot.shotId },
        });
      }
    }
    await window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'setMeta',
      params: { key: 'submitIntent', value: null },
    });
    await window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'setMeta',
      params: { key: 'cooldownUntilWallMs', value: null },
    });
  });
}

function findHostInTree(node, hostId) {
  if (!node) return null;
  if (node.attributes?.some((v, idx) => v === 'id' && node.attributes[idx + 1] === hostId)) return node;
  for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
    const found = findHostInTree(child, hostId);
    if (found) return found;
  }
  return null;
}

async function readClosedHudText(cdp) {
  const { root: docRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const host = findHostInTree(docRoot, 'sr-direct-report-hud-host');
  if (!host?.shadowRoots?.[0]) return '';
  const remote = await cdp.send('DOM.resolveNode', { nodeId: host.shadowRoots[0].nodeId });
  const res = await cdp.send('Runtime.callFunctionOn', {
    objectId: remote.object.objectId,
    functionDeclaration: 'function(){return this.textContent || ""}',
    returnByValue: true,
  });
  return res.result.value || '';
}

async function waitForHudText(page, cdp, expected, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await readClosedHudText(cdp);
    if (last.includes(expected)) return last;
    await page.waitForTimeout(80);
  }
  throw new Error(`HUD text timeout (${expected}); got: ${last}`);
}

async function clickClosedHudRole(cdp, role) {
  const { root: docRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const host = findHostInTree(docRoot, 'sr-direct-report-hud-host');
  assert.ok(host?.shadowRoots?.[0], 'HUD shadow root missing');
  const remote = await cdp.send('DOM.resolveNode', { nodeId: host.shadowRoots[0].nodeId });
  const res = await cdp.send('Runtime.callFunctionOn', {
    objectId: remote.object.objectId,
    functionDeclaration: `function(){
      var btn = this.querySelector('[data-role="${role}"]');
      if (!btn) return { found: false, html: this.innerHTML };
      btn.click();
      return { found: true, text: btn.textContent };
    }`,
    returnByValue: true,
  });
  assert.equal(res.result.value?.found, true, `HUD button [data-role="${role}"] not found: ${res.result.value?.html}`);
}

async function attachExtensionWorldClock(context, page, extensionId) {
  const cdp = await context.newCDPSession(page);
  const extOrigin = `chrome-extension://${extensionId}`;
  const liveExtContexts = new Map();
  let mainFrameId = null;

  cdp.on('Runtime.executionContextCreated', params => {
    const ctx = params.context;
    if (ctx && ctx.origin === extOrigin && ctx.auxData?.isDefault === false) {
      liveExtContexts.set(ctx.id, { id: ctx.id, frameId: ctx.auxData?.frameId || null });
    }
  });
  cdp.on('Runtime.executionContextDestroyed', params => {
    liveExtContexts.delete(params.executionContextId);
  });
  cdp.on('Runtime.executionContextsCleared', () => {
    liveExtContexts.clear();
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  async function resolveMainFrameId() {
    if (!mainFrameId) {
      const tree = await cdp.send('Page.getFrameTree');
      mainFrameId = tree?.frameTree?.frame?.id || null;
    }
    return mainFrameId;
  }

  async function waitExtContext() {
    const targetFrame = await resolveMainFrameId();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const candidates = [...liveExtContexts.values()];
      const exact = candidates.find(item => item.frameId === targetFrame);
      if (exact) return exact.id;
      await page.waitForTimeout(50);
    }
    throw new Error('extension isolated world execution context not found');
  }

  async function evalInExt(expression) {
    const contextId = await waitExtContext();
    const res = await cdp.send('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`ext eval failed: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result.value;
  }

  async function installClock(initialMono = 1000, initialWall = 1_797_730_000_000) {
    await evalInExt(`(() => {
      window.__testClock = { mono: ${initialMono}, wall: ${initialWall} };
      window.__srDirectReportClock = {
        nowMono: () => window.__testClock.mono,
        nowWall: () => window.__testClock.wall,
      };
      return true;
    })()`);
  }

  async function setClock(mono, wall) {
    await evalInExt(`(() => {
      window.__testClock.mono = ${mono};
      window.__testClock.wall = ${wall};
      return window.__testClock;
    })()`);
  }

  async function advanceClock(deltaMono, deltaWall = deltaMono) {
    return evalInExt(`(() => {
      window.__testClock.mono += ${deltaMono};
      window.__testClock.wall += ${deltaWall};
      return { mono: window.__testClock.mono, wall: window.__testClock.wall };
    })()`);
  }

  return { cdp, evalInExt, installClock, setClock, advanceClock };
}

test('direct-report E2E: semi mode, 3-shot shared-video auto mode with 62s invariant, dialog/AI pause, lease lock and SUBMIT_INTENT recovery', { timeout: 240_000 }, async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'sr-dr-e2e-'));
  const profileDir = join(baseDir, 'profile');
  await mkdir(profileDir, { recursive: true });
  let context = null;

  try {
    const extensionDir = await prepareExtension(baseDir);
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: findChromiumExecutable(),
      headless: true,
      timezoneId: 'Asia/Seoul',
      viewport: { width: 1280, height: 900 },
      args: [
        '--no-sandbox',
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
      ],
    });
    const registered = context.waitForEvent('serviceworker');
    registered.catch(() => {});
    const worker = context.serviceWorkers()[0] || await registered;
    const extensionId = new URL(worker.url()).host;

    const portalHtml = buildMockPortalHtml();
    const studioHtml = buildStudioRelayHtml(extensionId);
    await context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: portalHtml });
      }
      return route.fulfill({ status: 204, body: '' });
    });
    await context.route('https://safemap.worklazy.net/**', route => {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: studioHtml });
    });

    const studio = await openStudioRelay(context, extensionId);
    const eventMs = Date.UTC(2026, 11, 20, 1, 30, 15); // 2026-12-20 10:30:15 KST
    const mp4Bytes = Array.from(Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'));
    const pngBytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

    // =========================================================================
    // Scenario 1: Semi-auto (1-click confirm, default) with 2 shots & 62s cooldown
    // =========================================================================
    const semiBlob = await seedBlobViaStudio(studio, {
      path: 'shots/semi.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await studio.evaluate(async ({ blobId, bytesLen, tMs }) => {
      await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'saveShotGroup',
        params: {
          groupId: 'semi-group',
          groupSize: 2,
          shots: [
            {
              shotId: 'semi-1',
              order: 1,
              deadlineWallMs: 1000,
              plate: '11가1111',
              violationAtMs: tMs,
              lat: 37.5665,
              lon: 126.978,
              ssnpcType: '01',
              title: '신호위반 반자동 1번',
              body: '교차로 신호위반 차량을 신고합니다.',
              attachments: [{
                blobId,
                role: 'video',
                name: 'SR_20261220_103015_11가1111.mp4',
                mimeType: 'video/mp4',
                bytes: bytesLen,
                lastModifiedMs: tMs,
              }],
            },
            {
              shotId: 'semi-2',
              order: 2,
              deadlineWallMs: 2000,
              plate: '22나2222',
              violationAtMs: tMs + 60_000,
              lat: 37.5665,
              lon: 126.978,
              ssnpcType: '01',
              title: '신호위반 반자동 2번',
              body: '두 번째 신호위반 차량을 신고합니다.',
              attachments: [{
                blobId,
                role: 'video',
                name: 'SR_20261220_103115_22나2222.mp4',
                mimeType: 'video/mp4',
                bytes: bytesLen,
                lastModifiedMs: tMs + 60_000,
              }],
            },
          ],
        },
      });
    }, { blobId: semiBlob.blobId, bytesLen: mp4Bytes.length, tMs: eventMs });

    const semiPage = await context.newPage();
    const semiErrors = [];
    semiPage.on('pageerror', err => semiErrors.push(err.message));
    const semiClock = await attachExtensionWorldClock(context, semiPage, extensionId);
    await semiPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await semiPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await semiClock.installClock(1000, 1_797_730_000_000);
    await waitForHudText(semiPage, semiClock.cdp, '보낼 신고 2건');

    // Verify HUD text obeys easy Korean (no banned jargon).
    const initialHudText = await readClosedHudText(semiClock.cdp);
    for (const banned of ['탄', '장전', '블롭', '체크포인트', 'PC', 'EXIF', 'OSD', 'ONNX', 'WASM', 'OCR', 'AI', '모델']) {
      assert.equal(initialHudText.includes(banned), false, `HUD text must not include ${banned}: ${initialHudText}`);
    }

    await clickClosedHudRole(semiClock.cdp, 'start');
    await waitForHudText(semiPage, semiClock.cdp, '신고서를 모두 채웠습니다');
    assert.equal(await semiPage.locator('#VHRNO').inputValue(), '11가1111');
    assert.equal(await semiPage.locator('#C_A_TITLE').inputValue(), '신호위반 반자동 1번');

    // User clicks portal submit button manually (1-click confirm).
    await semiPage.click('#btnRegister');
    await waitForHudText(semiPage, semiClock.cdp, '접수 완료 (1270000001)');
    await waitForHudText(semiPage, semiClock.cdp, '다음 신고까지');

    // 61,999ms must NOT prepare/fire the second shot early.
    await semiClock.advanceClock(61_999, 61_999);
    await semiPage.waitForTimeout(450);
    assert.notEqual(await semiPage.locator('#VHRNO').inputValue(), '22나2222', 'must not prepare next shot before 62,000ms');

    // Reaching 62,000ms automatically prepares shot 2 for 1-click user submit.
    await semiClock.advanceClock(1, 1);
    await waitForHudText(semiPage, semiClock.cdp, '신고서를 모두 채웠습니다');
    assert.equal(await semiPage.locator('#VHRNO').inputValue(), '22나2222');
    await semiPage.click('#btnRegister');
    await waitForHudText(semiPage, semiClock.cdp, '보낼 신고 2건을 모두 접수했습니다');
    assert.deepEqual(semiErrors, []);
    await semiClock.cdp.detach();
    await semiPage.close();

    // =========================================================================
    // Scenario 2: 3-shot shared video auto sequential fire + 62,000ms invariant + blob deletion
    // =========================================================================
    await resetStoreViaStudio(studio);
    const sharedVideo = await seedBlobViaStudio(studio, {
      path: 'shots/shared3.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    const collageBlobs = [];
    for (let i = 1; i <= 3; i += 1) {
      collageBlobs.push(await seedBlobViaStudio(studio, {
        path: `shots/collage-${i}.png`,
        mimeType: 'image/png',
        bytesArray: [...pngBytes, i],
      }));
    }
    const plates3 = ['12가3456', '34나5678', '56다7890'];
    await studio.evaluate(async ({ videoId, videoLen, collages, plates, tMs }) => {
      const shots = plates.map((plate, index) => ({
        shotId: `auto-${index + 1}`,
        order: index + 1,
        deadlineWallMs: 1000 + index * 100,
        plate,
        violationAtMs: tMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: `다중 차량 신고 ${index + 1}`,
        body: '동일 구간 위반 차량을 신고합니다.',
        bodyPrefix: `[동일 일시·장소 다수 위반 차량 중 '${plate}' 차량에 대한 개별 신고입니다]`,
        attachments: [
          {
            blobId: videoId,
            role: 'video',
            name: `SR_20261220_103015_${plate}.mp4`,
            mimeType: 'video/mp4',
            bytes: videoLen,
            lastModifiedMs: tMs,
          },
          {
            blobId: collages[index].blobId,
            role: 'collage',
            name: `SR_20261220_103015_${plate}_collage.png`,
            mimeType: 'image/png',
            bytes: collages[index].bytes,
            lastModifiedMs: tMs,
          },
        ],
      }));
      await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'saveShotGroup',
        params: { groupId: 'auto-group-3', groupSize: 3, shots },
      });
    }, {
      videoId: sharedVideo.blobId,
      videoLen: mp4Bytes.length,
      collages: collageBlobs,
      plates: plates3,
      tMs: eventMs,
    });

    const autoPage = await context.newPage();
    const autoErrors = [];
    autoPage.on('pageerror', err => autoErrors.push(err.message));
    const autoClock = await attachExtensionWorldClock(context, autoPage, extensionId);
    await autoPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await autoPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await autoClock.installClock(10_000, 1_797_740_000_000);
    await waitForHudText(autoPage, autoClock.cdp, '보낼 신고 3건');

    await clickClosedHudRole(autoClock.cdp, 'mode-auto');
    await clickClosedHudRole(autoClock.cdp, 'start');
    await waitForHudText(autoPage, autoClock.cdp, '보낼 신고 3건을 62초 간격으로 순서대로 접수합니다');
    await clickClosedHudRole(autoClock.cdp, 'confirm-auto-start');

    // Shot 1 submits immediately.
    await autoPage.waitForFunction(() => window.__e2eSubmissions.length === 1, null, { timeout: 10_000 });
    await waitForHudText(autoPage, autoClock.cdp, '접수 완료 (1270000001)');

    // Shared video still has refCount=2 and binary intact.
    const after1Meta = await studio.evaluate(async blobId => ({
      meta: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'getBlobMeta', params: { blobId } }),
      hasBinary: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'hasBlobBinary', params: { blobId } }),
    }), sharedVideo.blobId);
    assert.equal(after1Meta.meta.refCount, 2);
    assert.equal(after1Meta.hasBinary, true);

    // Try skewing wall clock +70s while monotonic is only +61,999ms -> MUST NOT FIRE!
    await autoClock.advanceClock(61_999, 70_000);
    await autoPage.waitForTimeout(450);
    assert.equal(await autoPage.evaluate(() => window.__e2eSubmissions.length), 1, 'must never fire before 62,000ms monotonic');

    // Advance monotonic +1ms -> now both >= 62,000ms -> Shot 2 fires!
    await autoClock.advanceClock(1, 0);
    await autoPage.waitForFunction(() => window.__e2eSubmissions.length === 2, null, { timeout: 10_000 });
    await waitForHudText(autoPage, autoClock.cdp, '접수 완료 (1270000002)');

    const after2Meta = await studio.evaluate(async blobId => ({
      meta: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'getBlobMeta', params: { blobId } }),
      hasBinary: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'hasBlobBinary', params: { blobId } }),
    }), sharedVideo.blobId);
    assert.equal(after2Meta.meta.refCount, 1);
    assert.equal(after2Meta.hasBinary, true);

    // Advance full 62,000ms -> Shot 3 fires and finishes!
    await autoClock.advanceClock(62_000, 62_000);
    await autoPage.waitForFunction(() => window.__e2eSubmissions.length === 3, null, { timeout: 10_000 });
    await waitForHudText(autoPage, autoClock.cdp, '보낼 신고 3건을 모두 접수했습니다');

    // Verify fireTimesMonoMs spacing >= 62,000ms and every submission's lastModified & upload line.
    const machineState = await autoClock.evalInExt('window.__srDirectReportHudController.getState().machine');
    assert.equal(machineState.fireTimesMonoMs.length, 3);
    assert.ok(machineState.fireTimesMonoMs[1] - machineState.fireTimesMonoMs[0] >= 62_000);
    assert.ok(machineState.fireTimesMonoMs[2] - machineState.fireTimesMonoMs[1] >= 62_000);

    const submissions = await autoPage.evaluate(() => window.__e2eSubmissions);
    assert.equal(submissions.length, 3);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(submissions[i].plate, plates3[i]);
      assert.ok(submissions[i].body.startsWith(`[동일 일시·장소 다수 위반 차량 중 '${plates3[i]}' 차량에 대한 개별 신고입니다]`));
      assert.equal(submissions[i].files.length, 2);
      assert.equal(submissions[i].files[0].lastModified, eventMs);
      assert.equal(submissions[i].files[1].lastModified, eventMs);
      assert.deepEqual(submissions[i].uploadLines, [
        '* (1/2) G: 2026/12/20 10:30:15',
        '* (2/2) G: 2026/12/20 10:30:15',
      ]);
    }

    // Shared video blob must be deleted immediately after the 3rd shot commits.
    const after3Meta = await studio.evaluate(async blobId => ({
      meta: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'getBlobMeta', params: { blobId } }),
      hasBinary: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'hasBlobBinary', params: { blobId } }),
    }), sharedVideo.blobId);
    assert.equal(after3Meta.meta, null);
    assert.equal(after3Meta.hasBinary, false);
    assert.deepEqual(autoErrors, []);
    await autoClock.cdp.detach();
    await autoPage.close();

    // =========================================================================
    // Scenario 3: Unknown confirm pause, AI_CORRECT_POPUP pause, 2nd tab lease lock, SUBMIT_INTENT recovery
    // =========================================================================
    await resetStoreViaStudio(studio);
    const guardBlob = await seedBlobViaStudio(studio, {
      path: 'shots/guard.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await studio.evaluate(async ({ blobId, bytesLen, tMs }) => {
      await window.__relayRequest({
        type: 'SR_DR_STORE_RPC',
        method: 'saveShotGroup',
        params: {
          groupId: 'guard-group',
          groupSize: 1,
          shots: [{
            shotId: 'guard-1',
            order: 1,
            deadlineWallMs: 5000,
            plate: '77라7777',
            violationAtMs: tMs,
            lat: 37.5665,
            lon: 126.978,
            ssnpcType: '01',
            title: '안전 정지 검증 신고',
            body: '모르는 확인창과 교정 안내 정지 시험입니다.',
            attachments: [{
              blobId,
              role: 'video',
              name: 'SR_20261220_103015_77라7777.mp4',
              mimeType: 'video/mp4',
              bytes: bytesLen,
              lastModifiedMs: tMs,
            }],
          }],
        },
      });
    }, { blobId: guardBlob.blobId, bytesLen: mp4Bytes.length, tMs: eventMs });

    const guardPage = await context.newPage();
    const guardClock = await attachExtensionWorldClock(context, guardPage, extensionId);
    await guardPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await guardPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await guardClock.installClock(50_000, 1_797_750_000_000);
    await waitForHudText(guardPage, guardClock.cdp, '보낼 신고 1건');

    // 3-0: Pre-submit preparation failure (SESSION_LOST) must pause with exact reason and NOT corrupt shot into unknown_result.
    await guardPage.evaluate(() => {
      window.__portalLoggedIn = false;
    });
    await clickClosedHudRole(guardClock.cdp, 'mode-auto');
    await clickClosedHudRole(guardClock.cdp, 'start');
    await clickClosedHudRole(guardClock.cdp, 'confirm-auto-start');
    await waitForHudText(guardPage, guardClock.cdp, '안전신문고 로그인이 풀렸습니다');
    await waitForHudText(guardPage, guardClock.cdp, '이어서 보내기');
    const shotAfterSessionLost = await studio.evaluate(() => window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'getShot',
      params: { shotId: 'guard-1' },
    }));
    assert.equal(shotAfterSessionLost.state, 'queued', 'pre-submit SESSION_LOST must not turn shot into unknown_result');
    await guardPage.evaluate(() => {
      window.__portalLoggedIn = true;
    });

    // 3-a: Unknown confirm pauses immediately and restores window.confirm.
    await guardPage.evaluate(() => {
      window.__origConfirmRef = window.confirm;
      window.__portalConfig.unknownDialogOnGoNext = { kind: 'confirm', text: '예상치 못한 확인창입니다' };
    });
    await clickClosedHudRole(guardClock.cdp, 'resume');
    await waitForHudText(guardPage, guardClock.cdp, '확인하지 않은 안내 창이 나타났습니다');
    await waitForHudText(guardPage, guardClock.cdp, '이어서 보내기');
    assert.equal(await guardPage.evaluate(() => window.confirm === window.__origConfirmRef), true, 'window.confirm must be restored');

    // 3-b: AI_CORRECT_POPUP pauses immediately when resuming.
    await guardPage.evaluate(() => {
      window.__portalConfig.unknownDialogOnGoNext = null;
      window.__portalConfig.aiCorrectPopupOnGoNext = true;
    });
    await clickClosedHudRole(guardClock.cdp, 'resume');
    await waitForHudText(guardPage, guardClock.cdp, '문장 자동 교정 안내 창이 열렸습니다');
    await waitForHudText(guardPage, guardClock.cdp, '이어서 보내기');

    // 3-c: 2nd portal tab lease exclusion while Tab 1 holds the lease in semi mode.
    await guardPage.evaluate(() => {
      window.__portalConfig.aiCorrectPopupOnGoNext = false;
      document.getElementById('aiCrrctPopup').style.display = 'none';
    });
    await guardClock.cdp.detach();
    await guardPage.close();

    const tab1 = await context.newPage();
    const tab1Clock = await attachExtensionWorldClock(context, tab1, extensionId);
    await tab1.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await tab1.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await tab1Clock.installClock(100_000, 1_797_760_000_000);
    await waitForHudText(tab1, tab1Clock.cdp, '보낼 신고 1건');
    await clickClosedHudRole(tab1Clock.cdp, 'start'); // semi mode acquires lease & writes SUBMIT_INTENT
    await waitForHudText(tab1, tab1Clock.cdp, '신고서를 모두 채웠습니다');

    const tab2 = await context.newPage();
    const tab2Clock = await attachExtensionWorldClock(context, tab2, extensionId);
    await tab2.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await tab2.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await tab2Clock.installClock(100_500, 1_797_760_000_500);
    await waitForHudText(tab2, tab2Clock.cdp, '다른 안전신문고 탭에서 신고를 보내는 중입니다');
    // Confirm Tab 2 did not corrupt Tab 1's active submitting shot and lease blocks a second owner.
    const shotDuringLease = await studio.evaluate(() => window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'getShot',
      params: { shotId: 'guard-1' },
    }));
    assert.equal(shotDuringLease.state, 'submitting');
    const tab2LeaseConflict = await studio.evaluate(() => window.__relayRequest({
      type: 'SR_DR_LEASE_ACQUIRE',
      ownerId: 'second-tab-owner',
      tabId: 999,
    }));
    assert.equal(tab2LeaseConflict.acquired, false);
    assert.equal(tab2LeaseConflict.reason, 'LEASE_HELD');
    await tab2Clock.cdp.detach();
    await tab2.close();

    // 3-d: Browser closes/restarts while Tab 1 has pending SUBMIT_INTENT (no submit result received).
    // Session storage lease clears on restart while IndexedDB SUBMIT_INTENT persists on disk;
    // reopening the portal must mark guard-1 unknown_result and NEVER auto-refire.
    await tab1Clock.cdp.detach();
    await tab1.close();
    await studio.close();
    await context.close();
    context = null;

    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: findChromiumExecutable(),
      headless: true,
      timezoneId: 'Asia/Seoul',
      viewport: { width: 1280, height: 900 },
      args: [
        '--no-sandbox',
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
      ],
    });
    const registered2 = context.waitForEvent('serviceworker');
    registered2.catch(() => {});
    const worker2 = context.serviceWorkers()[0] || await registered2;
    const extensionId2 = new URL(worker2.url()).host;
    const studioHtml2 = buildStudioRelayHtml(extensionId2);
    await context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: portalHtml });
      }
      return route.fulfill({ status: 204, body: '' });
    });
    await context.route('https://safemap.worklazy.net/**', route => {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: studioHtml2 });
    });

    const studio2 = await openStudioRelay(context, extensionId2);
    const recoveredPage = await context.newPage();
    const recClock = await attachExtensionWorldClock(context, recoveredPage, extensionId2);
    await recoveredPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await recoveredPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await recClock.installClock(200_000, 1_797_770_000_000);
    await waitForHudText(recoveredPage, recClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    await waitForHudText(recoveredPage, recClock.cdp, '이미 접수됨 (건너뛰기)');
    await waitForHudText(recoveredPage, recClock.cdp, '미접수 확인 (다시 준비)');

    // Advance clock 200 seconds: must NEVER auto-refire!
    await recClock.advanceClock(200_000, 200_000);
    await recoveredPage.waitForTimeout(450);
    assert.equal(await recoveredPage.evaluate(() => window.__e2eSubmissions.length), 0, 'unknown_result must never auto-refire');
    const recoveredShot = await studio2.evaluate(() => window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'getShot',
      params: { shotId: 'guard-1' },
    }));
    assert.equal(recoveredShot.state, 'unknown_result');

    // User clicks "이미 접수됨 (건너뛰기)" -> shot transitions to submitted and blob cleans up.
    await clickClosedHudRole(recClock.cdp, 'resolve-submitted');
    await waitForHudText(recoveredPage, recClock.cdp, '확인이 완료되었습니다');
    const afterResolve = await studio2.evaluate(async blobId => ({
      shot: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'getShot', params: { shotId: 'guard-1' } }),
      hasBinary: await window.__relayRequest({ type: 'SR_DR_STORE_RPC', method: 'hasBlobBinary', params: { blobId } }),
    }), guardBlob.blobId);
    assert.equal(afterResolve.shot.state, 'submitted');
    assert.equal(afterResolve.hasBinary, false);

    await recClock.cdp.detach();
    await recoveredPage.close();
    await studio2.close();
  } finally {
    if (context) await context.close().catch(() => {});
    await rm(baseDir, { recursive: true, force: true });
  }
});
