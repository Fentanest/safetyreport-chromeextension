import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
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

function buildExifGpsJpegBytes(latDeg = 37, latMin = 33, latSecTenths = 594, lonDeg = 126, lonMin = 58, lonSecTenths = 408) {
  const enc = text => Uint8Array.from(Buffer.from(text, 'utf8'));
  const concat = parts => {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
  const w16 = (value, little) => Uint8Array.from(little ? [value & 255, (value >> 8) & 255] : [(value >> 8) & 255, value & 255]);
  const w32 = (value, little) => {
    const u = value >>> 0;
    return Uint8Array.from(little
      ? [u & 255, (u >>> 8) & 255, (u >>> 16) & 255, (u >>> 24) & 255]
      : [(u >>> 24) & 255, (u >>> 16) & 255, (u >>> 8) & 255, u & 255]);
  };
  const entry = (tag, type, count, valueBytes) => ({ tag, type, count, valueBytes });
  const ascii = (tag, text) => {
    const bytes = enc(text);
    return entry(tag, 2, bytes.length + 1, concat([bytes, new Uint8Array([0])]));
  };
  const rat = (tag, pairs) => entry(tag, 5, pairs.length,
    concat(pairs.map(([n, d]) => concat([w32(n, true), w32(d, true)]))));

  const ifd0 = [entry(0x8825, 4, 1, w32(0, true))];
  const gps = [
    ascii(0x0001, 'N'),
    rat(0x0002, [[latDeg, 1], [latMin, 1], [latSecTenths, 10]]),
    ascii(0x0003, 'E'),
    rat(0x0004, [[lonDeg, 1], [lonMin, 1], [lonSecTenths, 10]]),
  ];
  const tableSize = list => 2 + list.length * 12 + 4;
  const gpsOffset = 8 + tableSize(ifd0);
  const dataBase = gpsOffset + tableSize(gps);
  ifd0[0].valueBytes = w32(gpsOffset, true);
  const heap = [];
  let heapLen = 0;
  const buildTable = list => {
    const parts = [w16(list.length, true)];
    for (const item of list) {
      parts.push(w16(item.tag, true), w16(item.type, true), w32(item.count, true));
      if (item.valueBytes.length <= 4) {
        parts.push(concat([item.valueBytes, new Uint8Array(4 - item.valueBytes.length)]));
      } else {
        parts.push(w32(dataBase + heapLen, true));
        heap.push(item.valueBytes);
        heapLen += item.valueBytes.length;
      }
    }
    parts.push(w32(0, true));
    return concat(parts);
  };
  const tiff = concat([enc('II'), w16(42, true), w32(8, true), buildTable(ifd0), buildTable(gps), ...heap]);
  const payload = concat([enc('Exif\0\0'), tiff]);
  return Array.from(concat([
    new Uint8Array([0xFF, 0xD8]),
    new Uint8Array([0xFF, 0xE1]), w16(payload.length + 2, false), payload,
    new Uint8Array([0xFF, 0xD9]),
  ]));
}

let browser;
let server;
let baseUrl = '';
let builtBridgeCode = '';

before(async () => {
  const built = await esbuild({
    entryPoints: [resolve(root, 'src/pageBridgeEntry.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    legalComments: 'none',
  });
  builtBridgeCode = built.outputFiles[0].text;

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/portal.html') {
      const html = readFileSync(join(fixtureDir, 'portal.html'), 'utf8')
        .replace('<script src="../portal-bridge-core.js"></script>', '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/portal-fixture.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(readFileSync(join(fixtureDir, 'portal-fixture.js')));
      return;
    }
    if (url.pathname === '/built-page-bridge.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(builtBridgeCode);
      return;
    }
    if (url.pathname === '/root-page-bridge.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(readFileSync(resolve(root, 'page-bridge.js')));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    executablePath: findChromiumExecutable(),
    headless: true,
    args: ['--no-sandbox'],
  });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolvePromise => server.close(resolvePromise));
});

async function openFixturePage({ timezoneId = 'Asia/Seoul', bridgePath = '/built-page-bridge.js' } = {}) {
  const context = await browser.newContext({ timezoneId });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err.message || err)));
  await page.goto(`${baseUrl}/portal.html#safereport/safereport3`, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ url: `${baseUrl}${bridgePath}` });
  await page.evaluate(() => {
    window.__bridgeEvents = [];
    window.__bridgeReqSeq = 0;
    window.addEventListener('message', event => {
      const data = event.data;
      if (data && data.channel === 'sr-autofill-bridge-v1' && data.dir === 'event-from-main') {
        window.__bridgeEvents.push(data);
      }
    });
    window.__callBridge = (command, payload = {}) => new Promise((resolvePromise, rejectPromise) => {
      const requestId = `v2-${++window.__bridgeReqSeq}`;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        rejectPromise(new Error(`BRIDGE_TIMEOUT: ${command}`));
      }, 8000);
      const onMsg = event => {
        const data = event.data;
        if (!data || data.channel !== 'sr-autofill-bridge-v1' || data.dir !== 'from-main' || data.requestId !== requestId) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolvePromise(data);
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ channel: 'sr-autofill-bridge-v1', dir: 'to-main', requestId, command, ...payload }, location.origin);
    });
  });
  return { context, page, pageErrors };
}

test('root page-bridge.js matches esbuild output of src/pageBridgeEntry.js', () => {
  const rootBridge = readFileSync(resolve(root, 'page-bridge.js'), 'utf8');
  assert.equal(rootBridge, builtBridgeCode, 'page-bridge.js must stay synchronized with src/pageBridgeEntry.js bundle');
});

for (const bridgePath of ['/built-page-bridge.js', '/root-page-bridge.js']) {
  test(`non-JPEG 0-byte shield (${bridgePath}): 130MB virtual MP4 triggers 0 readAsDataURL, 0 pageerror, <1s, preserves datetime & upload line`, async () => {
    const { context, page, pageErrors } = await openFixturePage({ bridgePath });
    try {
      const eventMs = Date.UTC(2026, 11, 20, 1, 30, 15); // 2026-12-20 10:30:15 KST
      const result = await page.evaluate(async tMs => {
        // Install explosion trap: if readAsDataURL is ever called on the MP4, throw immediately.
        const origRead = FileReader.prototype.readAsDataURL;
        window.__mp4TrapTriggered = 0;
        FileReader.prototype.readAsDataURL = function (blob) {
          if (blob && /\.mp4$/i.test(String(blob.name || ''))) {
            window.__mp4TrapTriggered += 1;
            throw new Error('EXPLOSION_TRAP: readAsDataURL called on 130MB MP4');
          }
          return origRead.apply(this, arguments);
        };

        const originalLoadFilesRef = window.$$.loadFiles;
        const fakeMp4 = new File([new Uint8Array(64)], 'SR_20261220_103015_12가3456.mp4', {
          type: 'video/mp4',
          lastModified: tMs,
        });
        Object.defineProperty(fakeMp4, 'size', { value: 129_000_000, configurable: true });

        const started = performance.now();
        const res = await window.__callBridge('INJECT_FILES', { files: [fakeMp4] });
        const elapsedMs = performance.now() - started;

        return {
          res,
          elapsedMs,
          trapCount: window.__mp4TrapTriggered,
          stats: JSON.parse(JSON.stringify(window.__portalStats)),
          loadFilesRestored: window.$$.loadFiles === originalLoadFilesRef,
          develDate: document.getElementById('DEVEL_DATE').value,
          develHH: document.getElementById('DEVEL_TIME_HH').value,
          develMM: document.getElementById('DEVEL_TIME_MM').value,
        };
      }, eventMs);

      assert.equal(result.res.ok, true);
      assert.equal(result.res.injectedCount, 1);
      assert.equal(result.res.readerWaitCount, 0);
      assert.equal(result.trapCount, 0, 'readAsDataURL trap must never fire on MP4');
      assert.equal(result.stats.readAsDataURLInvocations, 0);
      assert.equal(result.stats.readBytes, 0);
      assert.equal(result.stats.jpegMetaErrors, 0);
      assert.ok(result.elapsedMs < 1000, `must finish within 1s, got ${result.elapsedMs}ms`);
      assert.equal(result.loadFilesRestored, true, '$$.loadFiles wrapper must be restored after inject');
      assert.equal(result.develDate, '2026. 12. 20.');
      assert.equal(result.develHH, '10');
      assert.equal(result.develMM, '30');
      assert.deepEqual(result.stats.lastUploadLines, ['* (1/1) G: 2026/12/20 10:30:15']);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  });
}

test('JPEG EXIF GPS preservation + router $$ replacement across CONTINUE still shields non-JPEG and restores wrapper', async () => {
  const { context, page, pageErrors } = await openFixturePage();
  try {
    const jpegBytes = buildExifGpsJpegBytes(37, 33, 594, 126, 58, 408);
    const eventMs = Date.UTC(2026, 11, 20, 1, 30, 15);
    const outcome = await page.evaluate(async ({ bytes, tMs }) => {
      const jpg = new File([new Uint8Array(bytes)], 'collage.jpg', {
        type: 'image/jpeg',
        lastModified: tMs,
      });
      const mp4 = new File([new Uint8Array(128)], 'clip.mp4', {
        type: 'video/mp4',
        lastModified: tMs,
      });
      const firstOrigLoad = window.$$.loadFiles;
      const inject1 = await window.__callBridge('INJECT_FILES', { files: [mp4, jpg] });
      const firstRestored = window.$$.loadFiles === firstOrigLoad;
      const gpsAfter1 = {
        lat: Number(document.getElementById('C_A_W').value),
        lon: Number(document.getElementById('C_A_E').value),
      };
      const statsAfter1 = JSON.parse(JSON.stringify(window.__portalStats));

      // CONTINUE triggers fnCntnsSafeReport which replaces window.$$ with a brand new router object!
      const oldHost = window.$$;
      const cont = await window.__callBridge('CONTINUE');
      const hostReplaced = window.$$ !== oldHost;
      const secondOrigLoad = window.$$.loadFiles;

      const mp4Second = new File([new Uint8Array(256)], 'clip2.mp4', {
        type: 'video/mp4',
        lastModified: tMs + 60_000,
      });
      const inject2 = await window.__callBridge('INJECT_FILES', { files: [mp4Second] });
      const secondRestored = window.$$.loadFiles === secondOrigLoad;
      const statsAfter2 = JSON.parse(JSON.stringify(window.__portalStats));

      return {
        inject1,
        firstRestored,
        gpsAfter1,
        statsAfter1,
        cont,
        hostReplaced,
        inject2,
        secondRestored,
        statsAfter2,
      };
    }, { bytes: jpegBytes, tMs: eventMs });

    assert.equal(outcome.inject1.ok, true);
    assert.equal(outcome.inject1.readerWaitCount, 1, 'only JPEG registers reader wait');
    assert.equal(outcome.firstRestored, true);
    assert.ok(Math.abs(outcome.gpsAfter1.lat - 37.5665) < 0.001, `lat=${outcome.gpsAfter1.lat}`);
    assert.ok(Math.abs(outcome.gpsAfter1.lon - 126.978) < 0.001, `lon=${outcome.gpsAfter1.lon}`);
    assert.equal(outcome.statsAfter1.readAsDataURLInvocations, 1, 'readAsDataURL called only for JPEG');
    assert.equal(outcome.statsAfter1.jpegMetaOk, 1);
    assert.equal(outcome.statsAfter1.jpegMetaErrors, 0);

    assert.equal(outcome.cont.ok, true);
    assert.equal(outcome.cont.via, 'fnCntnsSafeReport');
    assert.equal(outcome.hostReplaced, true);
    assert.equal(outcome.inject2.ok, true);
    assert.equal(outcome.inject2.readerWaitCount, 0);
    assert.equal(outcome.secondRestored, true);
    assert.equal(outcome.statsAfter2.readAsDataURLInvocations, 1, 'second MP4 after router replacement must still read 0 bytes');
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test('APPLY_REPORT, VERIFY, OBSERVE, SUBMIT, DIALOG_POLICY, AI_CORRECT_POPUP and CONTINUE hash fallback', async () => {
  const { context, page, pageErrors } = await openFixturePage();
  try {
    const eventMs = Date.UTC(2026, 11, 20, 1, 30, 15);
    const run = await page.evaluate(async tMs => {
      const mp4 = new File([new Uint8Array(512)], 'SR_20261220_103015_12가3456.mp4', {
        type: 'video/mp4',
        lastModified: tMs,
      });
      await window.__callBridge('INJECT_FILES', { files: [mp4] });
      await window.__callBridge('APPLY_DATETIME', { dateDots: '2026. 12. 20.', hh: '10', mm: '30' });
      await window.__callBridge('APPLY_LOCATION', { lat: 37.5665, lon: 126.978, skipIfSiteAlreadySet: false });
      await window.__callBridge('APPLY_VEHICLE', { plate: '12가3456' });
      const applied = await window.__callBridge('APPLY_REPORT', {
        ssnpcType: '01',
        title: '신호위반 신고합니다',
        body: '교차로에서 적색 신호에 진입했습니다.',
        bodyPrefix: "[동일 일시·장소 다수 위반 차량 중 '12가3456' 차량에 대한 개별 신고입니다]",
        aiCorrect: false,
      });
      const verified = await window.__callBridge('VERIFY', {
        files: [{ name: 'SR_20261220_103015_12가3456.mp4', bytes: 512 }],
        datetime: { dateDots: '2026. 12. 20.', hh: '10', mm: '30' },
        lat: 37.5665,
        lon: 126.978,
        plate: '12가3456',
        title: '신호위반 신고합니다',
        body: '교차로에서 적색 신호에 진입했습니다.',
        bodyPrefix: "[동일 일시·장소 다수 위반 차량 중 '12가3456' 차량에 대한 개별 신고입니다]",
      });

      const origConfirm = window.confirm;
      await window.__callBridge('DIALOG_POLICY', {
        approve: ['유형, 사진·동영상, 위치, 내용이 맞는지'],
        logOnly: ['등록되었습니다.'],
        cooldown: ['60초 후에 다시 시도해 주세요.'],
      });
      await window.__callBridge('OBSERVE_START');

      // 1. Successful auto submit approves allowed confirm and restores window.confirm.
      window.__portalConfig.submitResponse = { status: 200, response: { result: 'success', STTEMNT_NO: '1279990001' } };
      const subOk = await window.__callBridge('SUBMIT', { mode: 'auto' });
      const confirmRestoredAfterSuccess = window.confirm === origConfirm;

      // 2. Unknown confirm pauses with UNKNOWN_DIALOG and restores window.confirm.
      await window.__callBridge('OBSERVE_START');
      window.__portalConfig.unknownDialogOnGoNext = { kind: 'confirm', text: '예상치 못한 확인창입니다' };
      await window.__callBridge('SUBMIT', { mode: 'auto' });
      const confirmRestoredAfterUnknown = window.confirm === origConfirm;
      window.__portalConfig.unknownDialogOnGoNext = null;

      // 3. AI_CORRECT_POPUP pauses immediately.
      await window.__callBridge('OBSERVE_START');
      window.__portalConfig.aiCorrectPopupOnGoNext = true;
      await window.__callBridge('SUBMIT', { mode: 'auto' });
      const confirmRestoredAfterAi = window.confirm === origConfirm;
      window.__portalConfig.aiCorrectPopupOnGoNext = false;
      document.getElementById('aiCrrctPopup').style.display = 'none';

      // 4. singoSaveTime -> SUBMIT_COOLDOWN; 429 -> HTTP_429; 401 -> SESSION_LOST.
      await window.__callBridge('OBSERVE_START');
      window.__portalFixture.triggerAjaxComplete({ status: 200, response: { result: 'singoSaveTime', time: 60 } });
      await window.__callBridge('OBSERVE_START');
      window.__portalFixture.triggerAjaxComplete({ status: 429, response: null });
      await window.__callBridge('OBSERVE_START');
      window.__portalFixture.triggerAjaxComplete({ status: 401, response: null });
      await window.__callBridge('OBSERVE_STOP');

      // 5. CONTINUE falls back to hash when .cntnsRegBtnArea is hidden.
      document.querySelector('.cntnsRegBtnArea').style.display = 'none';
      window.location.hash = '#other';
      const contHash = await window.__callBridge('CONTINUE');

      return {
        applied,
        verified,
        subOk,
        confirmRestoredAfterSuccess,
        confirmRestoredAfterUnknown,
        confirmRestoredAfterAi,
        events: window.__bridgeEvents,
        contHash,
        stats: JSON.parse(JSON.stringify(window.__portalStats)),
      };
    }, eventMs);

    assert.equal(run.applied.ok, true);
    assert.equal(run.applied.applied.aiCrrctChecked, false);
    assert.ok(run.stats.titleChangeEvents >= 1);
    assert.ok(run.stats.bodyChangeEvents >= 1);
    assert.ok(run.stats.aiCheckChangeEvents >= 1);
    assert.equal(run.verified.ok, true);
    assert.equal(run.subOk.ok, true);
    assert.equal(run.confirmRestoredAfterSuccess, true);
    assert.equal(run.confirmRestoredAfterUnknown, true);
    assert.equal(run.confirmRestoredAfterAi, true);

    const eventNames = run.events.map(e => e.event);
    assert.ok(eventNames.includes('SUBMIT_SUCCESS'), JSON.stringify(eventNames));
    assert.ok(eventNames.includes('UNKNOWN_DIALOG'), JSON.stringify(eventNames));
    assert.ok(eventNames.includes('AI_CORRECT_POPUP'), JSON.stringify(eventNames));
    assert.ok(eventNames.includes('SUBMIT_COOLDOWN'), JSON.stringify(eventNames));
    assert.ok(eventNames.includes('HTTP_429'), JSON.stringify(eventNames));
    assert.ok(eventNames.includes('SESSION_LOST'), JSON.stringify(eventNames));
    assert.equal(run.contHash.ok, true);
    assert.equal(run.contHash.via, 'hash');
    assert.equal(run.contHash.hash, '#safereport/safereport3');
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test('non-KST browser timezone triggers TIMEZONE_NOT_KST on VERIFY and SUBMIT', async () => {
  const { context, page, pageErrors } = await openFixturePage({ timezoneId: 'UTC' });
  try {
    const res = await page.evaluate(async () => {
      const state = await window.__callBridge('QUERY_STATE');
      const verify = await window.__callBridge('VERIFY', {
        files: [{ name: 'a.mp4', bytes: 100 }],
        datetime: { dateDots: '2026. 12. 20.', hh: '10', mm: '30' },
        lat: 37.5665,
        lon: 126.978,
        plate: '12가3456',
        title: '제목 테스트',
        body: '본문 테스트입니다.',
      });
      const submit = await window.__callBridge('SUBMIT', { mode: 'auto' });
      return { state, verify, submit };
    });
    assert.equal(res.state.ok, true);
    assert.equal(res.state.timezoneOffsetMin, 0);
    assert.equal(res.verify.ok, false);
    assert.equal(res.verify.errorCode, 'TIMEZONE_NOT_KST');
    assert.equal(res.submit.ok, false);
    assert.equal(res.submit.errorCode, 'TIMEZONE_NOT_KST');
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});
