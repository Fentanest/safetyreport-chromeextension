import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('.');
const fixtureDir = resolve(root, 'contracts/direct-report-v1/portal-bridge/fixture');
const BANNED_HUD_TERMS = [
  '탄',
  '장전',
  '블롭',
  '체크포인트',
  'PC',
  'EXIF',
  'OSD',
  'ONNX',
  'WASM',
  'OCR',
  'AI',
  '모델',
  '릴레이',
];

function findChromiumExecutable() {
  const candidates = [];
  if (process.env.SR_CHROMIUM_PATH) candidates.push(process.env.SR_CHROMIUM_PATH);
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  try {
    const bundled = chromium.executablePath();
    if (bundled) candidates.push(bundled);
  } catch (lookupError) {
    void lookupError;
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
  function recordSubmissionAttempt() {
    var list = window.RAONKUPLOAD.GetListInfo('array', 'kupload1').newFile || [];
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
  }
  function wrapRouter(api) {
    if (!api || api.__e2eWrapped) return api;
    var origGoNext = api.fnGoNext;
    var origContinue = api.fnCntnsSafeReport;
    api.fnGoNext = function (step) {
      if (typeof window.__portalConfig.customOnGoNext === 'function') {
        recordSubmissionAttempt();
        return window.__portalConfig.customOnGoNext(step);
      }
      var seq = window.__e2eSeq + 1;
      if (window.__portalConfig.customSubmitResponse) {
        window.__portalConfig.submitResponse = window.__portalConfig.customSubmitResponse;
      } else {
        window.__portalConfig.submitResponse = {
          status: 200,
          response: { result: 'success', STTEMNT_NO: '12700000' + String(seq).padStart(2, '0') }
        };
      }
      var customResp = window.__portalConfig.customSubmitResponse;
      var willSucceed = !window.__portalConfig.aiCorrectPopupOnGoNext
        && !window.__portalConfig.unknownDialogOnGoNext
        && (!customResp || (
          customResp.status >= 200
          && customResp.status < 300
          && customResp.response?.result === 'success'
          && customResp.writeSttemntNo !== false
          && (customResp.sttemntNoOverride === undefined || customResp.sttemntNoOverride === customResp.response?.STTEMNT_NO)
        ));
      if (willSucceed) window.__e2eSeq = seq;
      recordSubmissionAttempt();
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

async function openStudioRelay(context) {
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

async function saveShotGroupViaStudio(studio, groupParams) {
  return studio.evaluate(async params => (
    window.__relayRequest({
      type: 'SR_DR_STORE_RPC',
      method: 'saveShotGroup',
      params,
    })
  ), groupParams);
}

async function createReportShots(studio, { groupId, shots, mp4Bytes, eventMs }) {
  const blob = await seedBlobViaStudio(studio, {
    path: `shots/${groupId}.mp4`,
    mimeType: 'video/mp4',
    bytesArray: mp4Bytes,
  });
  await saveShotGroupViaStudio(studio, {
    groupId,
    groupSize: shots.length,
    shots: shots.map((shot, index) => ({
      shotId: shot.shotId,
      order: index + 1,
      deadlineWallMs: 1000 + index * 100,
      plate: shot.plate,
      violationAtMs: shot.violationAtMs ?? eventMs,
      lat: 37.5665,
      lon: 126.978,
      ssnpcType: '01',
      title: shot.title || `검증 신고 ${index + 1}`,
      body: shot.body || '교통법규 위반 차량을 신고합니다.',
      attachments: [{
        blobId: blob.blobId,
        role: 'video',
        name: `SR_20261220_103015_${shot.plate}.mp4`,
        mimeType: 'video/mp4',
        bytes: mp4Bytes.length,
        lastModifiedMs: shot.violationAtMs ?? eventMs,
      }],
    })),
  });
  return blob;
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

async function hasClosedHudRole(cdp, role) {
  const { root: docRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const host = findHostInTree(docRoot, 'sr-direct-report-hud-host');
  if (!host?.shadowRoots?.[0]) return false;
  const remote = await cdp.send('DOM.resolveNode', { nodeId: host.shadowRoots[0].nodeId });
  const res = await cdp.send('Runtime.callFunctionOn', {
    objectId: remote.object.objectId,
    functionDeclaration: `function(){ return Boolean(this.querySelector('[data-role="${role}"]')); }`,
    returnByValue: true,
  });
  return Boolean(res.result.value);
}

async function assertZeroRelayIframesOnPortal(page) {
  const count = await page.evaluate(() => (
    document.querySelectorAll('iframe[data-sr-relay-frame], iframe[src*="relay.html"]').length
  ));
  assert.equal(count, 0, 'portal page must embed 0 relay.html iframes');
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

  async function sendRuntime(payload) {
    const serialized = JSON.stringify(payload);
    return evalInExt(`new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(${serialized}, response => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'RUNTIME_ERROR'));
          return;
        }
        if (!response) {
          reject(new Error('EMPTY_RESPONSE'));
          return;
        }
        if (response.error) {
          reject(new Error(response.error));
          return;
        }
        resolve(response.data);
      });
    })`);
  }

  async function storeRpc(method, params) {
    return sendRuntime({ type: 'DR_STORE_RPC', method, params });
  }

  async function installClock(initialMono = 1000, initialWall = 1_797_730_000_000, bootSessionId = 'e2e-boot-default') {
    const bootLiteral = JSON.stringify(bootSessionId);
    await evalInExt(`(() => {
      window.__testClock = { mono: ${initialMono}, wall: ${initialWall}, bootSessionId: ${bootLiteral} };
      window.__srDirectReportClock = {
        nowMono: () => window.__testClock.mono,
        nowWall: () => window.__testClock.wall,
        get bootSessionId() { return window.__testClock.bootSessionId; },
      };
      return true;
    })()`);
  }

  async function setClock(mono, wall, bootSessionId = undefined) {
    const bootAssign = bootSessionId === undefined
      ? ''
      : `window.__testClock.bootSessionId = ${JSON.stringify(bootSessionId)};`;
    await evalInExt(`(() => {
      window.__testClock.mono = ${mono};
      window.__testClock.wall = ${wall};
      ${bootAssign}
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

  return {
    cdp,
    evalInExt,
    sendRuntime,
    storeRpc,
    installClock,
    setClock,
    advanceClock,
  };
}

async function openPortalProbe(context, extensionId) {
  const page = await context.newPage();
  const ext = await attachExtensionWorldClock(context, page, extensionId);
  await page.goto('https://www.safetyreport.go.kr/__e2e_probe__', { waitUntil: 'domcontentloaded' });
  await ext.evalInExt('true');
  return {
    page,
    ext,
    send: payload => ext.sendRuntime(payload),
    storeRpc: (method, params) => ext.storeRpc(method, params),
    async resetStore() {
      const shots = await ext.storeRpc('listShots', { includeDeleted: true });
      for (const shot of shots || []) {
        if (shot.state !== 'deleted') {
          await ext.storeRpc('deleteShot', { shotId: shot.shotId });
        }
      }
      await ext.storeRpc('setMeta', { key: 'submitIntent', value: null });
      await ext.storeRpc('setMeta', { key: 'cooldownUntilWallMs', value: null });
      await ext.storeRpc('setMeta', { key: 'cooldownState', value: null });
      const status = await ext.sendRuntime({ type: 'DR_STATUS' });
      if (status?.leaseActive && status?.ownerId) {
        await ext.sendRuntime({ type: 'DR_LEASE_RELEASE', ownerId: status.ownerId });
      }
    },
    async close() {
      await ext.cdp.detach().catch(err => { void err; });
      await page.close();
    },
  };
}

function registerRoutes(context, portalHtml, studioHtml) {
  const probeHtml = '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>probe</title></head><body>probe</body></html>';
  return Promise.all([
    context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().url().includes('/__e2e_probe__')) {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: probeHtml });
      }
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: portalHtml });
      }
      return route.fulfill({ status: 204, body: '' });
    }),
    context.route('https://safemap.worklazy.net/**', route => (
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: studioHtml })
    )),
  ]);
}

test('direct-report E2E: direct runtime without portal relay, semi/auto 62s cooldown, postSubmit safety, storage halt, lease fencing, and restart persistence', { timeout: 300_000 }, async () => {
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
    registered.catch(err => { void err; });
    const worker = context.serviceWorkers()[0] || await registered;
    const extensionId = new URL(worker.url()).host;

    const portalHtml = buildMockPortalHtml();
    const studioHtml = buildStudioRelayHtml(extensionId);
    await registerRoutes(context, portalHtml, studioHtml);

    let studio = await openStudioRelay(context);
    let probe = await openPortalProbe(context, extensionId);
    const eventMs = Date.UTC(2026, 11, 20, 1, 30, 15);
    const mp4Bytes = Array.from(Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'));
    const pngBytes = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

    // =========================================================================
    // Scenario 1: Semi-auto with 2 shots, 0 portal relay iframes, and 62s cooldown
    // =========================================================================
    const semiBlob = await seedBlobViaStudio(studio, {
      path: 'shots/semi.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'semi-group',
      groupSize: 2,
      shots: [
        {
          shotId: 'semi-1',
          order: 1,
          deadlineWallMs: 1000,
          plate: '11가1111',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '신호위반 반자동 1번',
          body: '교차로 신호위반 차량을 신고합니다.',
          attachments: [{
            blobId: semiBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_11가1111.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
        {
          shotId: 'semi-2',
          order: 2,
          deadlineWallMs: 2000,
          plate: '22나2222',
          violationAtMs: eventMs + 60_000,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '신호위반 반자동 2번',
          body: '두 번째 신호위반 차량을 신고합니다.',
          attachments: [{
            blobId: semiBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103115_22나2222.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs + 60_000,
          }],
        },
      ],
    });

    const semiPage = await context.newPage();
    const semiErrors = [];
    semiPage.on('pageerror', err => semiErrors.push(err.message));
    const semiClock = await attachExtensionWorldClock(context, semiPage, extensionId);
    await semiPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await semiPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await semiClock.installClock(1000, 1_797_730_000_000);
    await waitForHudText(semiPage, semiClock.cdp, '보낼 신고 2건');
    await assertZeroRelayIframesOnPortal(semiPage);

    const initialHudText = await readClosedHudText(semiClock.cdp);
    for (const banned of BANNED_HUD_TERMS) {
      assert.equal(initialHudText.includes(banned), false, `HUD text must not include ${banned}: ${initialHudText}`);
    }

    await clickClosedHudRole(semiClock.cdp, 'start');
    await waitForHudText(semiPage, semiClock.cdp, '신고서를 모두 채웠습니다');
    await assertZeroRelayIframesOnPortal(semiPage);
    assert.equal(await semiPage.locator('#VHRNO').inputValue(), '11가1111');
    assert.equal(await semiPage.locator('#C_A_TITLE').inputValue(), '신호위반 반자동 1번');

    await semiPage.click('#btnRegister');
    await waitForHudText(semiPage, semiClock.cdp, '접수 완료 (1270000001)');
    await waitForHudText(semiPage, semiClock.cdp, '다음 신고까지');

    await semiClock.advanceClock(61_999, 61_999);
    await semiPage.waitForTimeout(450);
    assert.notEqual(await semiPage.locator('#VHRNO').inputValue(), '22나2222', 'must not prepare next shot before 62,000ms');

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
    await probe.resetStore();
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
    await saveShotGroupViaStudio(studio, {
      groupId: 'auto-group-3',
      groupSize: 3,
      shots: plates3.map((plate, index) => ({
        shotId: `auto-${index + 1}`,
        order: index + 1,
        deadlineWallMs: 1000 + index * 100,
        plate,
        violationAtMs: eventMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: `다중 차량 신고 ${index + 1}`,
        body: '동일 구간 위반 차량을 신고합니다.',
        bodyPrefix: `[동일 일시·장소 다수 위반 차량 중 '${plate}' 차량에 대한 개별 신고입니다]`,
        attachments: [
          {
            blobId: sharedVideo.blobId,
            role: 'video',
            name: `SR_20261220_103015_${plate}.mp4`,
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          },
          {
            blobId: collageBlobs[index].blobId,
            role: 'collage',
            name: `SR_20261220_103015_${plate}_collage.png`,
            mimeType: 'image/png',
            bytes: collageBlobs[index].bytes,
            lastModifiedMs: eventMs,
          },
        ],
      })),
    });

    const autoPage = await context.newPage();
    const autoErrors = [];
    autoPage.on('pageerror', err => autoErrors.push(err.message));
    const autoClock = await attachExtensionWorldClock(context, autoPage, extensionId);
    await autoPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await autoPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await autoClock.installClock(10_000, 1_797_740_000_000);
    await waitForHudText(autoPage, autoClock.cdp, '보낼 신고 3건');
    await assertZeroRelayIframesOnPortal(autoPage);

    await clickClosedHudRole(autoClock.cdp, 'mode-auto');
    await clickClosedHudRole(autoClock.cdp, 'start');
    await waitForHudText(autoPage, autoClock.cdp, '보낼 신고 3건을 62초 간격으로 순서대로 접수합니다');
    await clickClosedHudRole(autoClock.cdp, 'confirm-auto-start');

    await autoPage.waitForFunction(() => window.__e2eSubmissions.length === 1, null, { timeout: 10_000 });
    await waitForHudText(autoPage, autoClock.cdp, '접수 완료 (1270000001)');

    assert.equal((await probe.storeRpc('getBlobMeta', { blobId: sharedVideo.blobId })).refCount, 2);
    assert.equal(await probe.storeRpc('hasBlobBinary', { blobId: sharedVideo.blobId }), true);

    await autoClock.advanceClock(61_999, 70_000);
    await autoPage.waitForTimeout(450);
    assert.equal(await autoPage.evaluate(() => window.__e2eSubmissions.length), 1, 'must never fire before 62,000ms monotonic');

    await autoClock.advanceClock(1, 0);
    await autoPage.waitForFunction(() => window.__e2eSubmissions.length === 2, null, { timeout: 10_000 });
    await waitForHudText(autoPage, autoClock.cdp, '접수 완료 (1270000002)');

    assert.equal((await probe.storeRpc('getBlobMeta', { blobId: sharedVideo.blobId })).refCount, 1);
    assert.equal(await probe.storeRpc('hasBlobBinary', { blobId: sharedVideo.blobId }), true);

    await autoClock.advanceClock(62_000, 62_000);
    await autoPage.waitForFunction(() => window.__e2eSubmissions.length === 3, null, { timeout: 10_000 });
    await waitForHudText(autoPage, autoClock.cdp, '보낼 신고 3건을 모두 접수했습니다');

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

    assert.equal(await probe.storeRpc('getBlobMeta', { blobId: sharedVideo.blobId }), null);
    assert.equal(await probe.storeRpc('hasBlobBinary', { blobId: sharedVideo.blobId }), false);
    assert.deepEqual(autoErrors, []);
    await autoClock.cdp.detach();
    await autoPage.close();

    // =========================================================================
    // Scenario 3: Pre-submit pauses, semi postSubmit unknown dialogs and correction popup, lease exclusion, restart recovery
    // =========================================================================
    await probe.resetStore();
    await createReportShots(studio, {
      groupId: 'guard-group',
      mp4Bytes,
      eventMs,
      shots: [{
        shotId: 'guard-1',
        plate: '77라7777',
        title: '안전 정지 검증 신고',
        body: '모르는 확인창과 교정 안내 정지 시험입니다.',
      }],
    });

    const guardPage = await context.newPage();
    const guardClock = await attachExtensionWorldClock(context, guardPage, extensionId);
    await guardPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await guardPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await guardClock.installClock(50_000, 1_797_750_000_000);
    await waitForHudText(guardPage, guardClock.cdp, '보낼 신고 1건');

    await guardPage.evaluate(() => {
      window.__portalLoggedIn = false;
    });
    await clickClosedHudRole(guardClock.cdp, 'mode-auto');
    await clickClosedHudRole(guardClock.cdp, 'start');
    await clickClosedHudRole(guardClock.cdp, 'confirm-auto-start');
    await waitForHudText(guardPage, guardClock.cdp, '안전신문고 로그인이 풀렸습니다');
    await waitForHudText(guardPage, guardClock.cdp, '이어서 보내기');
    const shotAfterSessionLost = await probe.storeRpc('getShot', { shotId: 'guard-1' });
    assert.equal(shotAfterSessionLost.state, 'queued', 'pre-submit SESSION_LOST must not turn shot into unknown_result');
    await guardPage.evaluate(() => {
      window.__portalLoggedIn = true;
      window.__origConfirmRef = window.confirm;
    });

    // Pre-submit unknown confirm before fnGoNext pauses with UNKNOWN_DIALOG and restores window.confirm.
    await clickClosedHudRole(guardClock.cdp, 'mode-semi');
    await clickClosedHudRole(guardClock.cdp, 'resume');
    await waitForHudText(guardPage, guardClock.cdp, '신고서를 모두 채웠습니다');
    const preSubmitConfirmResult = await guardPage.evaluate(() => window.confirm('예상치 못한 확인창입니다'));
    assert.equal(preSubmitConfirmResult, false);
    await waitForHudText(guardPage, guardClock.cdp, '확인하지 않은 안내 창이 나타났습니다');
    await waitForHudText(guardPage, guardClock.cdp, '이어서 보내기');
    assert.equal(await guardPage.evaluate(() => window.confirm === window.__origConfirmRef), true, 'window.confirm must be restored');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'guard-1' })).state, 'paused');
    assert.equal(await guardPage.evaluate(() => window.__e2eSubmissions.length), 0);
    await guardClock.cdp.detach();
    await guardPage.close();

    // 3-a: Semi user submit -> unknown alert -> SUBMIT_SUCCESS never arrives: unknown_result, no resume, no refire, resolve-retry releases.
    await probe.resetStore();
    await createReportShots(studio, {
      groupId: 'semi-ud-nosuccess-group',
      mp4Bytes,
      eventMs,
      shots: [
        {
          shotId: 'semi-ud-nosuccess-1',
          plate: '21나2121',
          title: '반자동 안내창 미수렴 1',
          body: '추가 안내창 뒤 성공 응답이 오지 않는 시험입니다.',
        },
        {
          shotId: 'semi-ud-nosuccess-2',
          plate: '22나2222',
          title: '반자동 안내창 미수렴 2',
          body: '두 번째 대기 신고입니다.',
        },
      ],
    });

    const udNoPage = await context.newPage();
    const udNoClock = await attachExtensionWorldClock(context, udNoPage, extensionId);
    await udNoPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await udNoPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await udNoClock.installClock(100_000, 1_797_810_000_000);
    await waitForHudText(udNoPage, udNoClock.cdp, '보낼 신고 2건');
    await udNoPage.evaluate(() => {
      window.__portalConfig.customOnGoNext = step => {
        if (Number(step) !== 2) return;
        const accepted = window.confirm('유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.');
        if (!accepted) return;
        window.alert('추가 안내');
      };
    });
    await clickClosedHudRole(udNoClock.cdp, 'start');
    await waitForHudText(udNoPage, udNoClock.cdp, '신고서를 모두 채웠습니다');
    await udNoPage.click('#btnRegister');
    await waitForHudText(udNoPage, udNoClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    assert.equal(await hasClosedHudRole(udNoClock.cdp, 'resume'), false, 'resume must be hidden on postSubmit unknown_result');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'semi-ud-nosuccess-1' })).state, 'unknown_result');
    assert.equal(await udNoPage.evaluate(() => window.__e2eSubmissions.length), 1);
    await udNoClock.advanceClock(180_000, 180_000);
    await udNoPage.waitForTimeout(450);
    assert.equal(await udNoPage.evaluate(() => window.__e2eSubmissions.length), 1, 'postSubmit unknown alert must never auto-refire');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'semi-ud-nosuccess-1' })).state, 'unknown_result');
    await clickClosedHudRole(udNoClock.cdp, 'resolve-retry');
    await waitForHudText(udNoPage, udNoClock.cdp, '확인이 완료되었습니다');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'semi-ud-nosuccess-1' })).state, 'queued');
    assert.equal(await hasClosedHudRole(udNoClock.cdp, 'resolve-retry'), false);
    await udNoClock.cdp.detach();
    await udNoPage.close();

    // 3-b: Semi user submit -> unknown alert -> trailing SUBMIT_SUCCESS reconciles to submitted and prepares next shot after 62s.
    await probe.resetStore();
    await createReportShots(studio, {
      groupId: 'semi-ud-success-group',
      mp4Bytes,
      eventMs,
      shots: [
        {
          shotId: 'semi-ud-success-1',
          plate: '23나2323',
          title: '반자동 안내창 수렴 1',
          body: '추가 안내창 뒤 성공 응답으로 수렴하는 시험입니다.',
        },
        {
          shotId: 'semi-ud-success-2',
          plate: '24나2424',
          title: '반자동 안내창 수렴 2',
          body: '62초 뒤 준비되는 두 번째 신고입니다.',
        },
      ],
    });

    const udOkPage = await context.newPage();
    const udOkClock = await attachExtensionWorldClock(context, udOkPage, extensionId);
    await udOkPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await udOkPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await udOkClock.installClock(200_000, 1_797_820_000_000);
    await waitForHudText(udOkPage, udOkClock.cdp, '보낼 신고 2건');
    await udOkPage.evaluate(() => {
      window.__deliverTrailingSuccess = () => {
        window.__portalFixture.triggerAjaxComplete({
          status: 200,
          response: { result: 'success', STTEMNT_NO: '1270000101' },
        });
      };
      window.__portalConfig.customOnGoNext = step => {
        if (Number(step) !== 2) return;
        const accepted = window.confirm('유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.');
        if (!accepted) return;
        window.alert('추가 안내');
      };
    });
    await clickClosedHudRole(udOkClock.cdp, 'start');
    await waitForHudText(udOkPage, udOkClock.cdp, '신고서를 모두 채웠습니다');
    await udOkPage.click('#btnRegister');
    await waitForHudText(udOkPage, udOkClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    assert.equal(await hasClosedHudRole(udOkClock.cdp, 'resume'), false);
    assert.equal((await probe.storeRpc('getShot', { shotId: 'semi-ud-success-1' })).state, 'unknown_result');
    await udOkPage.evaluate(() => window.__deliverTrailingSuccess());
    await waitForHudText(udOkPage, udOkClock.cdp, '접수 완료 (1270000101)');
    const udOkShot = await probe.storeRpc('getShot', { shotId: 'semi-ud-success-1' });
    assert.equal(udOkShot.state, 'submitted');
    assert.equal(udOkShot.sttemntNo, '1270000101');
    await waitForHudText(udOkPage, udOkClock.cdp, '다음 신고까지');
    await udOkClock.advanceClock(62_000, 62_000);
    await waitForHudText(udOkPage, udOkClock.cdp, '신고서를 모두 채웠습니다');
    assert.equal(await udOkPage.locator('#VHRNO').inputValue(), '24나2424');
    assert.equal(await udOkPage.evaluate(() => window.__e2eSubmissions.length), 1);
    await udOkClock.cdp.detach();
    await udOkPage.close();

    // 3-c: Post-submit AI_CORRECT_POPUP during fnGoNext blocks resend and reconciles direct portal SUBMIT_SUCCESS.
    await probe.resetStore();
    await createReportShots(studio, {
      groupId: 'ai-post-group',
      mp4Bytes,
      eventMs,
      shots: [
        {
          shotId: 'ai-post-1',
          plate: '31마3131',
          title: '교정 안내 시험 1',
          body: '제출 시도 중 교정 안내가 열리는 시험입니다.',
        },
        {
          shotId: 'ai-post-2',
          plate: '32마3232',
          title: '교정 안내 시험 2',
          body: '두 번째 대기 신고입니다.',
        },
      ],
    });

    const aiPostPage = await context.newPage();
    const aiPostClock = await attachExtensionWorldClock(context, aiPostPage, extensionId);
    await aiPostPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await aiPostPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await aiPostClock.installClock(300_000, 1_797_830_000_000);
    await waitForHudText(aiPostPage, aiPostClock.cdp, '보낼 신고 2건');
    await aiPostPage.evaluate(() => {
      window.__portalConfig.aiCorrectPopupOnGoNext = true;
      window.__deliverAiPostSubmitSuccess = () => {
        window.__portalFixture.triggerAjaxComplete({
          status: 200,
          response: { result: 'success', STTEMNT_NO: '1270000201' },
        });
      };
    });
    await clickClosedHudRole(aiPostClock.cdp, 'start');
    await waitForHudText(aiPostPage, aiPostClock.cdp, '신고서를 모두 채웠습니다');
    await aiPostPage.click('#btnRegister');
    await waitForHudText(aiPostPage, aiPostClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    assert.equal(await hasClosedHudRole(aiPostClock.cdp, 'resume'), false, 'AI popup postSubmit must hide resume');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'ai-post-1' })).state, 'unknown_result');
    assert.equal(await aiPostPage.evaluate(() => window.__e2eSubmissions.length), 1);
    await aiPostClock.advanceClock(180_000, 180_000);
    await aiPostPage.waitForTimeout(450);
    assert.equal(await aiPostPage.evaluate(() => window.__e2eSubmissions.length), 1, 'AI popup postSubmit must block resend');
    await aiPostPage.evaluate(() => window.__deliverAiPostSubmitSuccess());
    await waitForHudText(aiPostPage, aiPostClock.cdp, '접수 완료 (1270000201)');
    const aiPostShot = await probe.storeRpc('getShot', { shotId: 'ai-post-1' });
    assert.equal(aiPostShot.state, 'submitted');
    assert.equal(aiPostShot.sttemntNo, '1270000201');
    await aiPostClock.cdp.detach();
    await aiPostPage.close();

    // Lease exclusion and restart SUBMIT_INTENT recovery.
    await probe.resetStore();
    const guardBlob = await createReportShots(studio, {
      groupId: 'guard-lease-group',
      mp4Bytes,
      eventMs,
      shots: [{
        shotId: 'guard-1',
        plate: '77라7777',
        title: '안전 정지 검증 신고',
        body: '다른 탭 임대 제외와 재시작 복구 시험입니다.',
      }],
    });

    const tab1 = await context.newPage();
    const tab1Clock = await attachExtensionWorldClock(context, tab1, extensionId);
    await tab1.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await tab1.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await tab1Clock.installClock(200_000, 1_797_760_000_000);
    await waitForHudText(tab1, tab1Clock.cdp, '보낼 신고 1건');
    await clickClosedHudRole(tab1Clock.cdp, 'start');
    await waitForHudText(tab1, tab1Clock.cdp, '신고서를 모두 채웠습니다');

    const tab2 = await context.newPage();
    const tab2Clock = await attachExtensionWorldClock(context, tab2, extensionId);
    await tab2.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await tab2.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await tab2Clock.installClock(200_500, 1_797_760_000_500);
    await waitForHudText(tab2, tab2Clock.cdp, '다른 안전신문고 탭에서 신고를 보내는 중입니다');

    const shotDuringLease = await probe.storeRpc('getShot', { shotId: 'guard-1' });
    assert.equal(shotDuringLease.state, 'submitting');
    const tab2LeaseConflict = await tab2Clock.sendRuntime({
      type: 'DR_LEASE_ACQUIRE',
      ownerId: 'second-tab-owner',
    });
    assert.equal(tab2LeaseConflict.acquired, false);
    assert.equal(tab2LeaseConflict.reason, 'LEASE_HELD');
    await tab2Clock.cdp.detach();
    await tab2.close();

    // Browser closes/restarts while Tab 1 has pending SUBMIT_INTENT.
    await tab1Clock.cdp.detach();
    await tab1.close();
    await probe.close();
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
    registered2.catch(err => { void err; });
    const worker2 = context.serviceWorkers()[0] || await registered2;
    const extensionId2 = new URL(worker2.url()).host;
    const studioHtml2 = buildStudioRelayHtml(extensionId2);
    await registerRoutes(context, portalHtml, studioHtml2);

    studio = await openStudioRelay(context);
    probe = await openPortalProbe(context, extensionId2);

    const recoveredPage = await context.newPage();
    const recClock = await attachExtensionWorldClock(context, recoveredPage, extensionId2);
    await recoveredPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await recoveredPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await recClock.installClock(200_000, 1_797_770_000_000);
    await waitForHudText(recoveredPage, recClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    await waitForHudText(recoveredPage, recClock.cdp, '이미 접수됨 (건너뛰기)');
    await waitForHudText(recoveredPage, recClock.cdp, '미접수 확인 (다시 준비)');

    await recClock.advanceClock(200_000, 200_000);
    await recoveredPage.waitForTimeout(450);
    assert.equal(await recoveredPage.evaluate(() => window.__e2eSubmissions.length), 0, 'unknown_result must never auto-refire');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'guard-1' })).state, 'unknown_result');

    await clickClosedHudRole(recClock.cdp, 'resolve-submitted');
    await waitForHudText(recoveredPage, recClock.cdp, '확인이 완료되었습니다');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'guard-1' })).state, 'submitted');
    assert.equal(await probe.storeRpc('hasBlobBinary', { blobId: guardBlob.blobId }), false);

    await recClock.cdp.detach();
    await recoveredPage.close();

    // =========================================================================
    // Scenario 4: postSubmit SUBMIT_ERROR (HTTP 502 / STTEMNT_NO_MISMATCH) & alert + SUBMIT_SUCCESS reconciliation
    // =========================================================================
    await probe.resetStore();
    const postErrBlob = await seedBlobViaStudio(studio, {
      path: 'shots/post-err.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'post-err-group',
      groupSize: 2,
      shots: [
        {
          shotId: 'post-err-1',
          order: 1,
          deadlineWallMs: 1000,
          plate: '41가4141',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '제출 후 응답 오류 검증 1',
          body: '서버 502 또는 접수번호 불일치 시 중복 재전송 방지 검증입니다.',
          attachments: [{
            blobId: postErrBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_41가4141.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
        {
          shotId: 'post-err-2',
          order: 2,
          deadlineWallMs: 2000,
          plate: '42나4242',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '제출 후 응답 오류 검증 2',
          body: '두 번째 대기 신고입니다.',
          attachments: [{
            blobId: postErrBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_42나4242.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
      ],
    });

    const postErrPage = await context.newPage();
    const postErrClock = await attachExtensionWorldClock(context, postErrPage, extensionId2);
    await postErrPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await postErrPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await postErrClock.installClock(300_000, 1_797_800_000_000);
    await waitForHudText(postErrPage, postErrClock.cdp, '보낼 신고 2건');

    // Configure STTEMNT_NO_MISMATCH (HTTP 200 success JSON whose #sttemntNo DOM does not match).
    await postErrPage.evaluate(() => {
      window.__portalConfig.customSubmitResponse = {
        status: 200,
        response: { result: 'success', STTEMNT_NO: '1270000041' },
        sttemntNoOverride: '9999999999',
      };
    });
    await clickClosedHudRole(postErrClock.cdp, 'mode-auto');
    await clickClosedHudRole(postErrClock.cdp, 'start');
    await clickClosedHudRole(postErrClock.cdp, 'confirm-auto-start');

    await waitForHudText(postErrPage, postErrClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    await waitForHudText(postErrPage, postErrClock.cdp, '이미 접수됨 (건너뛰기)');
    assert.equal(await hasClosedHudRole(postErrClock.cdp, 'resume'), false, 'resume button must not exist on postSubmit SUBMIT_ERROR');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'post-err-1' })).state, 'unknown_result');

    // Advance clock +180s: must never auto-refire.
    await postErrClock.advanceClock(180_000, 180_000);
    await postErrPage.waitForTimeout(450);
    assert.equal(await postErrPage.evaluate(() => window.__e2eSubmissions.length), 1, 'postSubmit SUBMIT_ERROR must never auto-refire');

    // Resolve shot 1 as submitted, then verify HTTP 502 on shot 2 also transitions to unknown_result without resume/refire.
    await clickClosedHudRole(postErrClock.cdp, 'resolve-submitted');
    await waitForHudText(postErrPage, postErrClock.cdp, '확인이 완료되었습니다');
    await postErrPage.evaluate(() => {
      window.__portalConfig.customSubmitResponse = {
        status: 502,
        response: null,
      };
    });
    await clickClosedHudRole(postErrClock.cdp, 'start');
    await clickClosedHudRole(postErrClock.cdp, 'confirm-auto-start');
    await waitForHudText(postErrPage, postErrClock.cdp, '직전 신고의 접수 여부를 확인해 주세요');
    assert.equal(await hasClosedHudRole(postErrClock.cdp, 'resume'), false, 'resume button must not exist on HTTP 502 SUBMIT_ERROR');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'post-err-2' })).state, 'unknown_result');
    await postErrClock.advanceClock(180_000, 180_000);
    await postErrPage.waitForTimeout(450);
    assert.equal(await postErrPage.evaluate(() => window.__e2eSubmissions.length), 2, 'HTTP 502 SUBMIT_ERROR must never auto-refire');
    await postErrClock.cdp.detach();
    await postErrPage.close();

    // 4-b: Unexpected alert inside portal submit flow followed asynchronously by ajaxComplete SUBMIT_SUCCESS.
    await probe.resetStore();
    const alertRecBlob = await seedBlobViaStudio(studio, {
      path: 'shots/alert-reconcile.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'alert-reconcile-group',
      groupSize: 2,
      shots: [
        {
          shotId: 'alert-rec-1',
          order: 1,
          deadlineWallMs: 1000,
          plate: '48다4848',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '안내창 뒤 성공 보존 검증 1',
          body: '성공 콜백 내 안내창이 떠도 접수번호를 정식 보존합니다.',
          attachments: [{
            blobId: alertRecBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_48다4848.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
        {
          shotId: 'alert-rec-2',
          order: 2,
          deadlineWallMs: 2000,
          plate: '49라4949',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '안내창 뒤 성공 보존 검증 2',
          body: '62초 대기 후 다음 신고가 정상 이어집니다.',
          attachments: [{
            blobId: alertRecBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_49라4949.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
      ],
    });

    const alertRecPage = await context.newPage();
    const alertRecClock = await attachExtensionWorldClock(context, alertRecPage, extensionId2);
    await alertRecPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await alertRecPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await alertRecClock.installClock(600_000, 1_797_900_000_000);
    await waitForHudText(alertRecPage, alertRecClock.cdp, '보낼 신고 2건');

    await alertRecPage.evaluate(() => {
      window.__portalConfig.customOnGoNext = step => {
        if (Number(step) !== 2) return;
        const accepted = window.confirm('유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.');
        if (!accepted) return;
        window.alert('부가 처리 안내 창이 함께 표시되었습니다.');
        setTimeout(() => {
          window.__portalFixture.triggerAjaxComplete({
            status: 200,
            response: { result: 'success', STTEMNT_NO: '1270000088' },
          });
        }, 40);
      };
    });
    await clickClosedHudRole(alertRecClock.cdp, 'mode-auto');
    await clickClosedHudRole(alertRecClock.cdp, 'start');
    await clickClosedHudRole(alertRecClock.cdp, 'confirm-auto-start');

    await waitForHudText(alertRecPage, alertRecClock.cdp, '접수 완료 (1270000088)');
    const reconciledShot = await probe.storeRpc('getShot', { shotId: 'alert-rec-1' });
    assert.equal(reconciledShot.state, 'submitted');
    assert.equal(reconciledShot.sttemntNo, '1270000088');

    await alertRecPage.evaluate(() => {
      window.__portalConfig.customOnGoNext = null;
    });
    await alertRecClock.advanceClock(62_000, 62_000);
    await waitForHudText(alertRecPage, alertRecClock.cdp, '보낼 신고 2건을 모두 접수했습니다');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'alert-rec-2' })).state, 'submitted');
    assert.equal(await probe.storeRpc('hasBlobBinary', { blobId: alertRecBlob.blobId }), false);
    await alertRecClock.cdp.detach();
    await alertRecPage.close();

    // =========================================================================
    // Scenario 5: Storage write failure immediate halt & Lease fencingToken mismatch block
    // =========================================================================
    await probe.resetStore();
    const haltBlob = await seedBlobViaStudio(studio, {
      path: 'shots/halt.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'halt-group',
      groupSize: 1,
      shots: [{
        shotId: 'halt-1',
        order: 1,
        deadlineWallMs: 1000,
        plate: '51마5151',
        violationAtMs: eventMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: '저장소 실패 정지 검증',
        body: '저장소 쓰기 실패 시 발사를 즉시 중단합니다.',
        attachments: [{
          blobId: haltBlob.blobId,
          role: 'video',
          name: 'SR_20261220_103015_51마5151.mp4',
          mimeType: 'video/mp4',
          bytes: mp4Bytes.length,
          lastModifiedMs: eventMs,
        }],
      }],
    });

    const storageErrPage = await context.newPage();
    const storageErrClock = await attachExtensionWorldClock(context, storageErrPage, extensionId2);
    await storageErrPage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await storageErrPage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await storageErrClock.installClock(700_000, 1_798_000_000_000);
    await waitForHudText(storageErrPage, storageErrClock.cdp, '보낼 신고 1건');

    await storageErrClock.evalInExt(`(() => {
      const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.__origSend = origSend;
      chrome.runtime.sendMessage = (message, callback) => {
        if (message && message.type === 'DR_STORE_RPC' && message.method === 'updateShotState') {
          setTimeout(() => callback({ error: 'STORE_UNAVAILABLE' }), 0);
          return;
        }
        return origSend(message, callback);
      };
      return true;
    })()`);

    await clickClosedHudRole(storageErrClock.cdp, 'mode-auto');
    await clickClosedHudRole(storageErrClock.cdp, 'start');
    await clickClosedHudRole(storageErrClock.cdp, 'confirm-auto-start');
    await waitForHudText(storageErrPage, storageErrClock.cdp, '신고 진행 상태를 저장하지 못해 멈췄습니다');
    assert.equal(await storageErrPage.evaluate(() => window.__e2eSubmissions.length), 0, 'storage failure before SUBMIT must block portal submission');
    assert.equal(await storageErrClock.evalInExt('window.__srDirectReportHudController.getState().storageHalted'), true);
    await storageErrClock.cdp.detach();
    await storageErrPage.close();

    // 5-b: Lease hijack / fencingToken mismatch right before Shot 2 fires blocks submission with 0 increase.
    await probe.resetStore();
    const fenceBlob = await seedBlobViaStudio(studio, {
      path: 'shots/fence.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'fence-group',
      groupSize: 2,
      shots: [
        {
          shotId: 'fence-1',
          order: 1,
          deadlineWallMs: 1000,
          plate: '61바6161',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '임대 검증 1번',
          body: '첫 번째 정상 접수 신고입니다.',
          attachments: [{
            blobId: fenceBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_61바6161.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
        {
          shotId: 'fence-2',
          order: 2,
          deadlineWallMs: 2000,
          plate: '62사6262',
          violationAtMs: eventMs,
          lat: 37.5665,
          lon: 126.978,
          ssnpcType: '01',
          title: '임대 검증 2번',
          body: '권한 상실 시 발사 직전 차단되어야 합니다.',
          attachments: [{
            blobId: fenceBlob.blobId,
            role: 'video',
            name: 'SR_20261220_103015_62사6262.mp4',
            mimeType: 'video/mp4',
            bytes: mp4Bytes.length,
            lastModifiedMs: eventMs,
          }],
        },
      ],
    });

    const fencePage = await context.newPage();
    const fenceClock = await attachExtensionWorldClock(context, fencePage, extensionId2);
    await fencePage.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await fencePage.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await fenceClock.installClock(800_000, 1_798_100_000_000);
    await waitForHudText(fencePage, fenceClock.cdp, '보낼 신고 2건');

    await clickClosedHudRole(fenceClock.cdp, 'mode-auto');
    await clickClosedHudRole(fenceClock.cdp, 'start');
    await clickClosedHudRole(fenceClock.cdp, 'confirm-auto-start');
    await fencePage.waitForFunction(() => window.__e2eSubmissions.length === 1, null, { timeout: 10_000 });
    await waitForHudText(fencePage, fenceClock.cdp, '접수 완료 (1270000001)');

    // Transfer SW lease to another owner with a new fencingToken while fencePage is waiting in cooldown.
    const fenceOwnerId = await fenceClock.evalInExt('window.__srDirectReportHudController.getState().ownerId');
    await probe.send({ type: 'DR_LEASE_RELEASE', ownerId: fenceOwnerId });
    const hijackRes = await probe.send({ type: 'DR_LEASE_ACQUIRE', ownerId: 'hijacker-portal-owner' });
    assert.equal(hijackRes.acquired, true);

    // Advance 62,000ms to trigger Shot 2 -> DR_LEASE_VERIFY catches fencingToken/owner mismatch before SUBMIT!
    await fenceClock.advanceClock(62_000, 62_000);
    await waitForHudText(fencePage, fenceClock.cdp, '이 탭의 보내기 진행 상태가 끊어져 멈췄습니다');
    assert.equal(await fencePage.evaluate(() => window.__e2eSubmissions.length), 1, 'submissions must increase by 0 on lease mismatch');
    assert.equal((await probe.storeRpc('getShot', { shotId: 'fence-2' })).state, 'queued');
    assert.equal((await probe.send({ type: 'DR_STATUS' })).ownerId, 'hijacker-portal-owner', 'other owner lease must remain intact');
    await probe.send({ type: 'DR_LEASE_RELEASE', ownerId: 'hijacker-portal-owner' });
    await fenceClock.cdp.detach();
    await fencePage.close();

    // =========================================================================
    // Scenario 6: Cross-batch & tab-restart 62,000ms cooldown persistence (including wall-clock rollback)
    // =========================================================================
    await probe.resetStore();
    const cdBlob1 = await seedBlobViaStudio(studio, {
      path: 'shots/cd-1.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'cd-batch-1',
      groupSize: 1,
      shots: [{
        shotId: 'cd-shot-1',
        order: 1,
        deadlineWallMs: 1000,
        plate: '81아8181',
        violationAtMs: eventMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: '쿨다운 영속 1차 묶음',
        body: '첫 묶음 제출 후 탭을 닫습니다.',
        attachments: [{
          blobId: cdBlob1.blobId,
          role: 'video',
          name: 'SR_20261220_103015_81아8181.mp4',
          mimeType: 'video/mp4',
          bytes: mp4Bytes.length,
          lastModifiedMs: eventMs,
        }],
      }],
    });

    const cdTab1 = await context.newPage();
    const cdClock1 = await attachExtensionWorldClock(context, cdTab1, extensionId2);
    await cdTab1.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await cdTab1.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await cdClock1.installClock(10_000, 1_800_000_000_000, 'sw-boot-persist-1');
    await waitForHudText(cdTab1, cdClock1.cdp, '보낼 신고 1건');
    await clickClosedHudRole(cdClock1.cdp, 'mode-auto');
    await clickClosedHudRole(cdClock1.cdp, 'start');
    await clickClosedHudRole(cdClock1.cdp, 'confirm-auto-start');
    await cdTab1.waitForFunction(() => window.__e2eSubmissions.length === 1, null, { timeout: 10_000 });
    await waitForHudText(cdTab1, cdClock1.cdp, '보낼 신고 1건을 모두 접수했습니다');
    await cdClock1.cdp.detach();
    await cdTab1.close();

    // Batch 2 on new tab in same bootSessionId: monotonic only +20s, wall clock jumped +120s ahead.
    const cdBlob2 = await seedBlobViaStudio(studio, {
      path: 'shots/cd-2.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'cd-batch-2',
      groupSize: 1,
      shots: [{
        shotId: 'cd-shot-2',
        order: 1,
        deadlineWallMs: 1000,
        plate: '82자8282',
        violationAtMs: eventMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: '쿨다운 영속 2차 묶음',
        body: '탭 재열기 및 벽시계 앞당김 방어 검증입니다.',
        attachments: [{
          blobId: cdBlob2.blobId,
          role: 'video',
          name: 'SR_20261220_103015_82자8282.mp4',
          mimeType: 'video/mp4',
          bytes: mp4Bytes.length,
          lastModifiedMs: eventMs,
        }],
      }],
    });

    const cdTab2 = await context.newPage();
    const cdClock2 = await attachExtensionWorldClock(context, cdTab2, extensionId2);
    await cdTab2.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await cdTab2.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await cdClock2.installClock(30_000, 1_800_000_120_000, 'sw-boot-persist-1');
    await waitForHudText(cdTab2, cdClock2.cdp, '보낼 신고 1건');
    await clickClosedHudRole(cdClock2.cdp, 'mode-auto');
    await clickClosedHudRole(cdClock2.cdp, 'start');
    await clickClosedHudRole(cdClock2.cdp, 'confirm-auto-start');
    await waitForHudText(cdTab2, cdClock2.cdp, '직전 접수 후 대기 시간이 남아 있습니다');
    assert.equal(await cdTab2.evaluate(() => window.__e2eSubmissions.length), 0);

    await cdClock2.advanceClock(41_999, 41_999);
    await cdTab2.waitForTimeout(450);
    assert.equal(await cdTab2.evaluate(() => window.__e2eSubmissions.length), 0, 'must not fire at 61,999ms across tab restart');

    await cdClock2.advanceClock(1, 1);
    await cdTab2.waitForFunction(() => window.__e2eSubmissions.length === 1, null, { timeout: 10_000 });
    await waitForHudText(cdTab2, cdClock2.cdp, '보낼 신고 1건을 모두 접수했습니다');
    await cdClock2.cdp.detach();
    await cdTab2.close();

    // Batch 3 across new bootSessionId with wall-clock rollback (-10 minutes): forces full 62,000ms wait.
    const cdBlob3 = await seedBlobViaStudio(studio, {
      path: 'shots/cd-3.mp4',
      mimeType: 'video/mp4',
      bytesArray: mp4Bytes,
    });
    await saveShotGroupViaStudio(studio, {
      groupId: 'cd-batch-3',
      groupSize: 1,
      shots: [{
        shotId: 'cd-shot-3',
        order: 1,
        deadlineWallMs: 1000,
        plate: '83차8383',
        violationAtMs: eventMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: '쿨다운 영속 3차 묶음 벽시계 롤백',
        body: '재시작 후 벽시계 롤백 시에도 62초를 강제합니다.',
        attachments: [{
          blobId: cdBlob3.blobId,
          role: 'video',
          name: 'SR_20261220_103015_83차8383.mp4',
          mimeType: 'video/mp4',
          bytes: mp4Bytes.length,
          lastModifiedMs: eventMs,
        }],
      }],
    });

    const cdTab3 = await context.newPage();
    const cdClock3 = await attachExtensionWorldClock(context, cdTab3, extensionId2);
    await cdTab3.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
    await cdTab3.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 10_000 });
    await cdClock3.installClock(500, 1_799_999_500_000, 'sw-boot-persist-2');
    await waitForHudText(cdTab3, cdClock3.cdp, '보낼 신고 1건');
    await clickClosedHudRole(cdClock3.cdp, 'mode-auto');
    await clickClosedHudRole(cdClock3.cdp, 'start');
    await clickClosedHudRole(cdClock3.cdp, 'confirm-auto-start');
    await waitForHudText(cdTab3, cdClock3.cdp, '직전 접수 후 대기 시간이 남아 있습니다');

    await cdClock3.advanceClock(61_999, 61_999);
    await cdTab3.waitForTimeout(450);
    assert.equal(await cdTab3.evaluate(() => window.__e2eSubmissions.length), 0, 'wall-clock rollback must wait full 62,000ms');

    await cdClock3.advanceClock(1, 1);
    await cdTab3.waitForFunction(() => window.__e2eSubmissions.length === 1, null, { timeout: 10_000 });
    await waitForHudText(cdTab3, cdClock3.cdp, '보낼 신고 1건을 모두 접수했습니다');

    await cdClock3.cdp.detach();
    await cdTab3.close();
    await probe.close();
    await studio.close();
  } finally {
    if (context) await context.close().catch(err => { void err; });
    await rm(baseDir, { recursive: true, force: true });
  }
});
