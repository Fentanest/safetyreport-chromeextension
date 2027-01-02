import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
import { chromium } from 'playwright-core';

const root = resolve('.');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const NO_API_MESSAGE = '신고 화면 구조가 바뀌어 자동 첨부를 사용할 수 없습니다. 아래 기본 첨부 기능을 이용해 주세요.';
const ATTACH_ONLY_MESSAGE = '일부 파일은 지원하지 않는 형식이라 첨부만 진행했습니다.';
const NO_VEHICLE_MESSAGE = '차량번호 없음이 선택되어 있어 입력하지 않았습니다';

let browser;
let server;
let baseUrl = '';
let bundledAutofillUi = '';

function mockHtml(searchParams) {
  const holder = searchParams.get('holder') !== '0';
  const frame = searchParams.get('frame') !== '0';
  const api = searchParams.get('api') !== '0';
  const uploadMarkup = holder
    ? `<div id="raonkuploader_holder_kupload1">${frame ? '<iframe id="raonkuploader_frame_kupload1" title="upload"></iframe>' : ''}</div>`
    : '';
  const mockScript = `
window.__mockConfig = { readerDelayMs: 0, writeDatetimeOnLoad: true, siteLocation: null, callbackResult: null };
window.__loadFilesCalls = 0;
window.__injectedFiles = [];
window.__clickOnePlaceCalls = [];
window.__uploadedFiles = [];
window.__afterAddFileCalls = 0;
window.__afterAddAllFileCalls = 0;
window.__alertDevelDtmChangedCalls = 0;
window.__datepickerCalls = 0;
window.__develTimeChangeCalls = 0;
function __srPad(value) { return String(value).padStart(2, '0'); }
function __srRead(id) { const el = document.getElementById(id); if (!el) return ''; return 'value' in el ? String(el.value) : String(el.textContent || ''); }
(function () {
  const originalRead = FileReader.prototype.readAsDataURL;
  FileReader.prototype.readAsDataURL = function (blob) {
    const delay = Number((window.__mockConfig && window.__mockConfig.readerDelayMs) || 0);
    if (!delay) return originalRead.call(this, blob);
    const reader = this;
    setTimeout(function () { originalRead.call(reader, blob); }, delay);
  };
})();
function jq(selector) {
  const els = typeof selector === 'string'
    ? Array.from(document.querySelectorAll(selector))
    : (selector instanceof Element ? [selector] : []);
  return {
    datepicker(command, value) {
      if (command === 'setDate') {
        window.__datepickerCalls += 1;
        for (const el of els) {
          const target = el.id === 'DEVEL_DATE' ? el : el.querySelector('#DEVEL_DATE');
          if (target) target.value = value;
        }
      }
      return this;
    },
    val(value) {
      if (value === undefined) return els[0] ? els[0].value : undefined;
      for (const el of els) if ('value' in el) el.value = value;
      return this;
    },
    trigger(eventName) {
      for (const el of els) el.dispatchEvent(new Event(eventName, { bubbles: true }));
      return this;
    }
  };
}
jq.fn = {};
window.$ = jq;
const syncTime = () => {
  window.__develTimeChangeCalls += 1;
  const hh = __srRead('DEVEL_TIME_HH');
  const mm = __srRead('DEVEL_TIME_MM');
  const t = document.getElementById('DEVEL_TIME');
  if (t) t.value = hh + ':' + mm;
};
document.getElementById('DEVEL_TIME_HH').addEventListener('change', syncTime);
document.getElementById('DEVEL_TIME_MM').addEventListener('change', syncTime);
window.RAONKUPLOAD = window.RAONKUPLOAD || {};
window.$$ = {
  loadFiles(file, dataArray) {
    window.__loadFilesCalls += 1;
    const reader = new FileReader();
    reader.onload = function () {
      const cfg = window.__mockConfig || {};
      if (cfg.writeDatetimeOnLoad !== false) {
        const d = new Date(file.lastModified);
        const dateEl = document.getElementById('DEVEL_DATE');
        if (dateEl) dateEl.value = d.getFullYear() + '. ' + __srPad(d.getMonth() + 1) + '. ' + __srPad(d.getDate()) + '.';
        const hhEl = document.getElementById('DEVEL_TIME_HH');
        if (hhEl) hhEl.value = __srPad(d.getHours());
        const mmEl = document.getElementById('DEVEL_TIME_MM');
        if (mmEl) mmEl.value = __srPad(d.getMinutes());
      }
      if (cfg.siteLocation) {
        const w = document.getElementById('C_A_W'); if (w) w.value = String(cfg.siteLocation.lat);
        const e = document.getElementById('C_A_E'); if (e) e.value = String(cfg.siteLocation.lon);
        const add = document.getElementById('add1'); if (add) add.value = '서울특별시 중구 세종대로 110';
      }
    };
    reader.readAsDataURL(file);
  },
  clickOnePlace(lat, lon) {
    window.__clickOnePlaceCalls.push({ lat, lon });
    const w = document.getElementById('C_A_W'); if (w) w.value = String(lat);
    const e = document.getElementById('C_A_E'); if (e) e.value = String(lon);
    const add = document.getElementById('add1'); if (add) add.value = '서울특별시 중구 세종대로 110';
  },
  alertDevelDtmChanged() { window.__alertDevelDtmChangedCalls += 1; }
};
window.RAONKUPLOAD.GetListInfo = function (type) {
  return { newFile: window.__uploadedFiles.slice(), webFile: [] };
};
window.RAONKUPLOAD_AfterAddFile = function () { window.__afterAddFileCalls += 1; };
window.RAONKUPLOAD_AfterAddAllFile = function () { window.__afterAddAllFileCalls += 1; };
${api ? `
window.RAONKUPLOAD.AddLocalFileObjectWithCallback = function (payload, callback, uploadId) {
  window.__lastUploadId = uploadId;
  window.__fileDataArrayShapes = (payload && payload.fileDataArray || []).map(function (entry) { return Object.keys(entry); });
  const entries = (payload && payload.fileDataArray) || [];
  for (const entry of entries) {
    const file = entry.object;
    window.__uploadedFiles.push(file);
    window.__injectedFiles.push(file);
    window.RAONKUPLOAD_AfterAddFile(file);
    window.$$.loadFiles(file, payload.fileDataArray);
  }
  window.RAONKUPLOAD_AfterAddAllFile();
  const result = window.__mockConfig && window.__mockConfig.callbackResult !== undefined ? window.__mockConfig.callbackResult : null;
  callback(result);
};
` : ''}
`;
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><link rel="stylesheet" href="/content.css"></head><body>
<form id="frmSafeReport">
  <input id="uploadId" value="kupload1">
  <div id="map" style="width:120px;height:120px;background:#eee"></div>
  <div class="input-group date develDate"><input id="DEVEL_DATE" value=""></div>
  <input id="DEVEL_TIME_HH" value=""><input id="DEVEL_TIME_MM" value=""><input id="DEVEL_TIME" value="">
  <input id="VHRNO" value=""><input id="chkNoVhrNo" type="checkbox"><label for="chkNoVhrNo">차량번호 없음</label>
  <input id="C_A_W" value=""><input id="C_A_E" value=""><input id="add1" value="">
  ${uploadMarkup}
</form>
<script>${mockScript}</script>
</body></html>`;
}

const servedFiles = {
  '/page-bridge.js': 'page-bridge.js',
  '/autofill-ui.js': 'autofill-ui.js',
  '/content.js': 'content.js',
  '/shared-ui.js': 'shared-ui.js',
  '/content.css': 'content.css',
  '/ui-tokens.css': 'ui-tokens.css',
  '/ui-components.css': 'ui-components.css',
};

before(async () => {
  const bundled = await esbuild({
    entryPoints: [resolve(root, 'autofill-ui.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    legalComments: 'none',
  });
  bundledAutofillUi = bundled.outputFiles[0].text;
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/mock') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(mockHtml(url.searchParams));
      return;
    }
    if (url.pathname === '/autofill-ui.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(bundledAutofillUi);
      return;
    }
    const file = servedFiles[url.pathname];
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const type = file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    res.writeHead(200, { 'content-type': type });
    res.end(readFileSync(resolve(root, file)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function openMock(options = {}) {
  const params = new URLSearchParams();
  if (options.holder === false) params.set('holder', '0');
  if (options.frame === false) params.set('frame', '0');
  if (options.api === false) params.set('api', '0');
  const page = await browser.newPage({ viewport: { width: 960, height: 1200 } });
  await page.addInitScript(() => {
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      return original.call(this, { ...init, mode: 'open' });
    };
  });
  await page.addInitScript(({ base }) => {
    window.chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        lastError: null,
        getURL: name => base + name,
        onMessage: { addListener() {} },
        sendMessage(message, respond) {
          window.__sentRuntimeMessages = window.__sentRuntimeMessages || [];
          window.__sentRuntimeMessages.push(message);
          if (message && message.type === 'SEARCH') {
            respond({
              data: {
                summary: { total: 0, active_counts: { total: 0 }, report_number_missing: 0 },
                reports: { items: [], next_cursor: null },
                managers: null,
                plate_stats: null,
                status_scope: message.status_scope || 'all',
              },
            });
          } else {
            respond({ data: { signedIn: true } });
          }
        },
      },
      storage: {
        sync: { get(key, cb) { if (typeof cb === 'function') cb({ theme: 'light' }); } },
        onChanged: { addListener() {} },
      },
    };
  }, { base: `${baseUrl}/` });
  const query = params.toString();
  await page.goto(`${baseUrl}/mock${query ? `?${query}` : ''}`);
  return page;
}

async function addScript(page, path) {
  await page.addScriptTag({ url: `${baseUrl}/${path}` });
}

async function loadBridgeAndUi(page) {
  await addScript(page, 'page-bridge.js');
  await addScript(page, 'autofill-ui.js');
}

async function waitForCard(page) {
  await page.waitForSelector('#sr-autofill-card-host', { state: 'attached' });
  await page.waitForTimeout(50);
}

async function setAnalyzeResult(page, result) {
  await page.evaluate(value => {
    window.__srAutofillAnalyzeOverride = async () => value;
  }, result);
}

function sampleAnalysis(overrides = {}) {
  return {
    schemaVersion: 1,
    files: [],
    datetime: null,
    location: null,
    plateCandidates: [],
    cutCandidates: [],
    attachOnlyFiles: [],
    ...overrides,
  };
}

async function selectFiles(page, specs, mode = 'input') {
  return page.evaluate(({ fileSpecs, mode }) => {
    const card = document.getElementById('sr-autofill-card-host');
    if (!card || !card.shadowRoot) throw new Error('autofill card is not mounted');
    const shadowRoot = card.shadowRoot;
    const dataTransfer = new DataTransfer();
    for (const spec of fileSpecs) {
      const bytes = new Uint8Array(spec.bytes);
      const file = new File([bytes], spec.name, { type: spec.type || 'image/jpeg', lastModified: spec.lastModified });
      dataTransfer.items.add(file);
    }
    if (mode === 'drop') {
      const zone = shadowRoot.querySelector('[data-role="dropzone"]');
      let event;
      try {
        event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
      } catch {
        event = new Event('drop', { bubbles: true, cancelable: true });
      }
      if (!event.dataTransfer) Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      zone.dispatchEvent(event);
    } else {
      const input = shadowRoot.querySelector('input[type="file"]');
      input.files = dataTransfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, { fileSpecs: specs, mode });
}

const makeSpecs = () => [
  { name: 'photo-a.jpg', bytes: [0xff, 0xd8, 0x11, 0x22, 0x33, 0xff, 0xd9], lastModified: new Date(2020, 0, 2, 3, 4, 5).getTime(), type: 'image/jpeg' },
  { name: 'photo-b.jpg', bytes: [0xff, 0xd8, 0x44, 0x55, 0x66, 0x77, 0xff, 0xd9], lastModified: new Date(2021, 5, 6, 7, 8, 9).getTime(), type: 'image/jpeg' },
];

async function cardText(page) {
  return page.evaluate(() => document.getElementById('sr-autofill-card-host')?.shadowRoot?.textContent || '');
}

async function waitForCardText(page, text, timeout = 6000) {
  await page.waitForFunction(
    expected => (document.getElementById('sr-autofill-card-host')?.shadowRoot?.textContent || '').includes(expected),
    text,
    { timeout }
  );
}

async function clickCardButton(page, text) {
  await page.evaluate(expected => {
    const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
    const buttons = Array.from(shadowRoot.querySelectorAll('button'));
    const target = buttons.find(button => button.textContent.trim() === expected)
      || buttons.find(button => button.textContent.includes(expected));
    if (!target) throw new Error(`card button not found: ${expected}`);
    target.click();
  }, text);
}

async function readForm(page) {
  return page.evaluate(() => ({
    develDate: document.getElementById('DEVEL_DATE').value,
    develHH: document.getElementById('DEVEL_TIME_HH').value,
    develMM: document.getElementById('DEVEL_TIME_MM').value,
    develTime: document.getElementById('DEVEL_TIME').value,
    lat: document.getElementById('C_A_W').value,
    lon: document.getElementById('C_A_E').value,
    add1: document.getElementById('add1').value,
    vhrno: document.getElementById('VHRNO').value,
  }));
}

function assertBridgeStaticSecurity(source, label) {
  for (const token of ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'fetch(']) {
    assert.equal(source.includes(token), false, `${label} must not contain ${token}`);
  }
  assert.doesNotMatch(source, /\bnew\s+(?:[\w$.]+\.)?XMLHttpRequest\b/, `${label} must not construct an XMLHttpRequest`);
  assert.doesNotMatch(source, /\bnew\s+XHR\b/, `${label} must not construct an XHR instance`);
  assert.doesNotMatch(source, /\bsendBeacon\b/, `${label} must not use sendBeacon`);
  assert.doesNotMatch(source, /\bWebSocket\b/, `${label} must not use WebSocket`);
  assert.doesNotMatch(source, /\bEventSource\b/, `${label} must not use EventSource`);
  const xhrReferences = source.match(/\bXMLHttpRequest\b/g) || [];
  assert.equal(xhrReferences.length, 1, `${label} must reference XMLHttpRequest only once to observe the portal submit XHR`);
  const observationReferences = source.match(/\bvar XHR = win\.XMLHttpRequest;/g) || [];
  assert.equal(observationReferences.length, 1, `${label} must reference XMLHttpRequest only through the var XHR = win.XMLHttpRequest; prototype observer`);
}

test('static security: bridge has no extension or storage or network access, and user wording avoids banned terms', () => {
  const bridge = readFileSync('page-bridge.js', 'utf8');
  assertBridgeStaticSecurity(bridge, 'page-bridge.js');
  assert.doesNotMatch(bridge, /setTimeout\([^]*?,\s*150\s*\)/, 'no arbitrary 150ms completion timer');
  const ui = readFileSync('autofill-ui.js', 'utf8');
  assert.equal(ui.includes('__srAutofillBridgeV1Active'), false, 'ISOLATED world cannot read MAIN world window flags');
  assert.ok((ui.match(/\{ capture: true, signal \}/g) || []).length >= 3, 'document listeners share the mount abort signal');
  const privacy = readFileSync('docs/extension-privacy.md', 'utf8');
  const uiWithoutProtocolToken = ui.replaceAll('SR_INFER_OSD_RESULT', '');
  assert.doesNotMatch(uiWithoutProtocolToken, /PC|EXIF|OSD|WASM|셀프호스팅|셀프호스트/, 'autofill-ui.js');
  assert.doesNotMatch(privacy, /PC|EXIF|OSD|WASM|셀프호스팅|셀프호스트/, 'docs/extension-privacy.md');
  for (const source of [
    'AI-Hub(한국지능정보사회진흥원, NIA)',
    '자동차 차종/연식/번호판 인식용 영상',
    'dataSetSn=172',
    'Roboflow Universe (CC BY 4.0)',
    'school-2whgn/korea-carplate',
    'pkc-4cbyd/-bmz60',
    'yobyob/-ojokp',
    'mikelud/license-plate-4-corner-detection',
  ]) {
    assert.ok(privacy.includes(source), `docs/extension-privacy.md must credit ${source}`);
  }
});

test('individual feature detection: form alone does not mount the card, holder and frame do, removal unmounts', async () => {
  const page = await openMock({ holder: false, frame: false });
  try {
    await loadBridgeAndUi(page);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#sr-autofill-card-host').count(), 0);
    await page.evaluate(() => {
      const form = document.getElementById('frmSafeReport');
      const holder = document.createElement('div');
      holder.id = 'raonkuploader_holder_kupload1';
      const frame = document.createElement('iframe');
      frame.id = 'raonkuploader_frame_kupload1';
      holder.append(frame);
      form.append(holder);
    });
    await waitForCard(page);
    assert.equal(await page.locator('#sr-autofill-card-host').count(), 1);
    await page.evaluate(() => document.getElementById('raonkuploader_holder_kupload1').remove());
    await page.waitForFunction(() => !document.getElementById('sr-autofill-card-host'), null, { timeout: 3000 });
  } finally {
    await page.close();
  }
});

test('bridge injects original files, waits for delayed FileReader completion, then applies datetime and location', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    const placement = await page.evaluate(() => {
      const host = document.getElementById('sr-autofill-card-host');
      return {
        nextId: host.nextElementSibling?.id || '',
        hasShadow: !!host.shadowRoot,
        shellClass: host.shadowRoot.querySelector('.sr-ui')?.className || '',
        cardCount: host.shadowRoot.querySelectorAll('.sr-autofill-card').length,
      };
    });
    assert.equal(placement.nextId, 'raonkuploader_holder_kupload1');
    assert.equal(placement.hasShadow, true);
    assert.equal(placement.shellClass, 'sr-ui');
    assert.equal(placement.cardCount, 1);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 250;
      window.__mockConfig.writeDatetimeOnLoad = true;
      window.__mockConfig.siteLocation = null;
    });
    await setAnalyzeResult(page, sampleAnalysis({
      datetime: { year: 2026, month: 12, day: 20, hour: 10, minute: 30, second: 0, dateDots: '2026. 12. 20.', hh: '10', mm: '30', source: 'exif' },
      location: { lat: 37.5665, lon: 126.9780, source: 'exif' },
    }));
    const specs = makeSpecs();
    const started = Date.now();
    await selectFiles(page, specs);
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 12. 20. 10:30');
    await waitForCardText(page, '사진에 저장된 위치 적용됨');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 230, `bridge must wait for the delayed FileReader loadend, elapsed=${elapsed}`);

    const form = await readForm(page);
    assert.equal(form.develDate, '2026. 12. 20.');
    assert.equal(form.develHH, '10');
    assert.equal(form.develMM, '30');
    assert.equal(form.develTime, '10:30');

    const injected = await page.evaluate(async () => {
      const list = [];
      for (const file of window.__injectedFiles) {
        list.push({
          name: file.name,
          type: file.type,
          size: file.size,
          lastModified: file.lastModified,
          bytes: Array.from(new Uint8Array(await file.arrayBuffer())),
        });
      }
      return {
        list,
        clicks: window.__clickOnePlaceCalls,
        loadFilesCalls: window.__loadFilesCalls,
        fileDataArrayShapes: window.__fileDataArrayShapes,
        lastUploadId: window.__lastUploadId,
      };
    });
    assert.equal(injected.loadFilesCalls, 2);
    assert.equal(injected.lastUploadId, 'kupload1');
    assert.deepEqual(injected.fileDataArrayShapes, [['object'], ['object']]);
    assert.equal(injected.list.length, 2);
    injected.list.forEach((file, index) => {
      assert.equal(file.name, specs[index].name);
      assert.equal(file.type, specs[index].type);
      assert.equal(file.size, specs[index].bytes.length);
      assert.equal(file.lastModified, specs[index].lastModified);
      assert.deepEqual(file.bytes, specs[index].bytes);
    });
    assert.deepEqual(injected.clicks, [{ lat: 37.5665, lon: 126.9780 }]);
    const queried = await page.evaluate(() => new Promise(resolve => {
      const requestId = 'manual-state';
      const onMessage = event => {
        const data = event.data;
        if (data && data.channel === 'sr-autofill-bridge-v1' && data.dir === 'from-main' && data.requestId === requestId) {
          window.removeEventListener('message', onMessage);
          resolve(data);
        }
      };
      window.addEventListener('message', onMessage);
      window.postMessage({ channel: 'sr-autofill-bridge-v1', dir: 'to-main', requestId, command: 'QUERY_STATE' }, location.origin);
    }));
    assert.equal(queried.ok, true);
    assert.equal(queried.snapshot.raonkFileCount, 2);
  } finally {
    await page.close();
  }
});

test('bridge skips duplicate clickOnePlace when the site is already within 100m of the photo location', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = { lat: 37.56651, lon: 126.97802 };
    });
    await setAnalyzeResult(page, sampleAnalysis({
      location: { lat: 37.5665, lon: 126.9780, source: 'exif' },
    }));
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '사진에 저장된 위치 적용됨');
    const state = await page.evaluate(() => ({
      clicks: window.__clickOnePlaceCalls,
      lat: document.getElementById('C_A_W').value,
      lon: document.getElementById('C_A_E').value,
    }));
    assert.equal(state.clicks.length, 0);
    assert.equal(state.lat, '37.56651');
    assert.equal(state.lon, '126.97802');
  } finally {
    await page.close();
  }
});

test('user edited datetime is not overwritten and applies only after the proposal chip is clicked', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
    });
    await page.locator('#DEVEL_DATE').fill('2024. 05. 06.');
    await page.locator('#DEVEL_TIME_HH').fill('09');
    await page.locator('#DEVEL_TIME_MM').fill('45');
    await setAnalyzeResult(page, sampleAnalysis({
      datetime: { year: 2026, month: 12, day: 20, hour: 10, minute: 30, second: 0, dateDots: '2026. 12. 20.', hh: '10', mm: '30', source: 'exif' },
    }));
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '촬영 시각 적용: 2026. 12. 20. 10:30');
    let form = await readForm(page);
    assert.equal(form.develDate, '2024. 05. 06.');
    assert.equal(form.develHH, '09');
    assert.equal(form.develMM, '45');
    await clickCardButton(page, '촬영 시각 적용: 2026. 12. 20. 10:30');
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 12. 20. 10:30');
    await page.waitForFunction(() => document.getElementById('DEVEL_DATE').value === '2026. 12. 20.');
    form = await readForm(page);
    assert.equal(form.develDate, '2026. 12. 20.');
    assert.equal(form.develHH, '10');
    assert.equal(form.develMM, '30');
    assert.equal(form.develTime, '10:30');
  } finally {
    await page.close();
  }
});

test('user specified location is protected and moves only after the location proposal chip is clicked', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
    });
    await page.locator('#add1').fill('서울특별시 종로구 사용자가 고른 주소');
    await setAnalyzeResult(page, sampleAnalysis({
      location: { lat: 37.5665, lon: 126.9780, source: 'exif' },
    }));
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '사진에 저장된 위치로 이동');
    assert.equal(await page.evaluate(() => window.__clickOnePlaceCalls.length), 0);
    await clickCardButton(page, '사진에 저장된 위치로 이동');
    await waitForCardText(page, '사진에 저장된 위치 적용됨');
    const calls = await page.evaluate(() => window.__clickOnePlaceCalls);
    assert.deepEqual(calls, [{ lat: 37.5665, lon: 126.9780 }]);
  } finally {
    await page.close();
  }
});

test('site default address without coordinates allows automatic location, but a user changed address is protected', async () => {
  const defaultAddress = '서울특별시 종로구 사직로 161';
  const page = await openMock();
  try {
    await page.evaluate(value => {
      document.getElementById('add1').value = value;
    }, defaultAddress);
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
    });
    await setAnalyzeResult(page, sampleAnalysis({
      location: { lat: 37.5665, lon: 126.9780, source: 'exif' },
    }));
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '사진에 저장된 위치 적용됨');
    const applied = await page.evaluate(() => ({
      clicks: window.__clickOnePlaceCalls,
      add1: document.getElementById('add1').value,
    }));
    assert.deepEqual(applied.clicks, [{ lat: 37.5665, lon: 126.9780 }]);
    assert.notEqual(applied.add1, defaultAddress);
  } finally {
    await page.close();
  }

  const protectedPage = await openMock();
  try {
    await protectedPage.evaluate(value => {
      document.getElementById('add1').value = value;
    }, defaultAddress);
    await loadBridgeAndUi(protectedPage);
    await waitForCard(protectedPage);
    await protectedPage.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
    });
    await protectedPage.locator('#add1').fill('서울특별시 마포구 사용자가 바꾼 주소');
    await setAnalyzeResult(protectedPage, sampleAnalysis({
      location: { lat: 37.5665, lon: 126.9780, source: 'exif' },
    }));
    await selectFiles(protectedPage, [makeSpecs()[0]]);
    await waitForCardText(protectedPage, '사진에 저장된 위치로 이동');
    assert.equal(await protectedPage.evaluate(() => window.__clickOnePlaceCalls.length), 0);
    assert.equal(await protectedPage.locator('#add1').inputValue(), '서울특별시 마포구 사용자가 바꾼 주소');
  } finally {
    await protectedPage.close();
  }
});

test('no-vehicle checkbox rejects direct APPLY_VEHICLE and plate chips without changing the vehicle field', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
    });
    await page.locator('#VHRNO').fill('11가1111');
    await page.locator('#chkNoVhrNo').check();
    const direct = await page.evaluate(() => new Promise(resolve => {
      const requestId = 'manual-vehicle';
      const onMessage = event => {
        const data = event.data;
        if (data && data.channel === 'sr-autofill-bridge-v1' && data.dir === 'from-main' && data.requestId === requestId) {
          window.removeEventListener('message', onMessage);
          resolve(data);
        }
      };
      window.addEventListener('message', onMessage);
      window.postMessage({
        channel: 'sr-autofill-bridge-v1',
        dir: 'to-main',
        requestId,
        command: 'APPLY_VEHICLE',
        plate: '12가3456',
      }, location.origin);
    }));
    assert.equal(direct.ok, false);
    assert.equal(direct.errorCode, 'NO_VEHICLE_CHECKED');
    assert.equal(await page.locator('#VHRNO').inputValue(), '11가1111');

    await setAnalyzeResult(page, sampleAnalysis({
      plateCandidates: [{ plate: '99나9999', confidence: 0.87, fileIndex: 0 }],
    }));
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '99나9999 · 87%');
    await clickCardButton(page, '99나9999 · 87%');
    await waitForCardText(page, NO_VEHICLE_MESSAGE);
    assert.equal(await page.locator('#VHRNO').inputValue(), '11가1111');
  } finally {
    await page.close();
  }
});

test('drop generation guard discards a late analysis result from an earlier drop', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
      let calls = 0;
      window.__srAutofillAnalyzeOverride = async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise(resolve => setTimeout(resolve, 400));
          return {
            schemaVersion: 1,
            files: [],
            datetime: { dateDots: '2026. 01. 01.', hh: '01', mm: '01' },
            location: { lat: 37.5, lon: 127.0 },
            plateCandidates: [],
            cutCandidates: [],
            attachOnlyFiles: [],
          };
        }
        await new Promise(resolve => setTimeout(resolve, 20));
        return {
          schemaVersion: 1,
          files: [],
          datetime: { dateDots: '2026. 02. 02.', hh: '02', mm: '02' },
          location: { lat: 35.1, lon: 129.0 },
          plateCandidates: [],
          cutCandidates: [],
          attachOnlyFiles: [],
        };
      };
    });
    const specs = makeSpecs();
    await selectFiles(page, [{ ...specs[0], name: 'late-first.jpg' }]);
    await page.waitForTimeout(40);
    await selectFiles(page, [{ ...specs[0], name: 'second-a.jpg' }, { ...specs[1], name: 'second-b.jpg' }]);
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 02. 02. 02:02');
    await page.waitForTimeout(600);
    const state = await page.evaluate(() => ({
      develDate: document.getElementById('DEVEL_DATE').value,
      develHH: document.getElementById('DEVEL_TIME_HH').value,
      develMM: document.getElementById('DEVEL_TIME_MM').value,
      develTime: document.getElementById('DEVEL_TIME').value,
      clicks: window.__clickOnePlaceCalls,
      injectedNames: window.__injectedFiles.map(file => file.name),
      loadFilesCalls: window.__loadFilesCalls,
    }));
    assert.equal(state.develDate, '2026. 02. 02.');
    assert.equal(state.develHH, '02');
    assert.equal(state.develMM, '02');
    assert.equal(state.develTime, '02:02');
    assert.deepEqual(state.clicks, [{ lat: 35.1, lon: 129.0 }]);
    assert.deepEqual(state.injectedNames, ['second-a.jpg', 'second-b.jpg']);
    assert.equal(state.loadFilesCalls, 2);
  } finally {
    await page.close();
  }
});

test('content script vehicle panel stays open when the autofill card is clicked', async () => {
  const page = await openMock();
  try {
    await addScript(page, 'shared-ui.js');
    await addScript(page, 'content.js');
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.locator('#VHRNO').fill('12가3456');
    await page.waitForFunction(() => {
      const panel = document.getElementById('sr-vehicle-panel-host');
      return !!panel && panel.hidden === false;
    }, null, { timeout: 6000 });
    const point = await page.evaluate(() => {
      const heading = document.getElementById('sr-autofill-card-host').shadowRoot.querySelector('.sr-autofill-heading');
      const rect = heading.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.click(point.x, point.y);
    assert.equal(await page.locator('#sr-vehicle-panel-host').evaluate(host => host.hidden), false);
  } finally {
    await page.close();
  }
});

test('missing site upload API shows guidance instead of failing silently', async () => {
  const page = await openMock({ api: false });
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await setAnalyzeResult(page, sampleAnalysis());
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, NO_API_MESSAGE);
    const state = await page.evaluate(() => ({
      injected: window.__injectedFiles.length,
      loadFilesCalls: window.__loadFilesCalls,
    }));
    assert.equal(state.injected, 0);
    assert.equal(state.loadFilesCalls, 0);
  } finally {
    await page.close();
  }
});

test('cut and plate candidate chips apply their values and attach-only notice is rendered on drop', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
    });
    await setAnalyzeResult(page, sampleAnalysis({
      cutCandidates: [{
        label: '사진 1 · 11:22',
        datetime: { dateDots: '2026. 03. 04.', hh: '11', mm: '22' },
        location: { lat: 36.0, lon: 127.5 },
        fileIndex: 0,
        panelIndex: 0,
      }],
      plateCandidates: [{ plate: '12가3456', confidence: 0.93, fileIndex: 0 }],
      attachOnlyFiles: [{ index: 1, name: 'clip.mp4', format: 'video', reason: 'VIDEO_ATTACH_ONLY' }],
    }));
    await selectFiles(page, makeSpecs(), 'drop');
    await waitForCardText(page, ATTACH_ONLY_MESSAGE);
    await waitForCardText(page, '사진 1 · 11:22');
    await waitForCardText(page, '12가3456 · 93%');
    await clickCardButton(page, '사진 1 · 11:22');
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 03. 04. 11:22');
    await page.waitForFunction(() => document.getElementById('DEVEL_DATE').value === '2026. 03. 04.');
    let form = await readForm(page);
    assert.equal(form.develHH, '11');
    assert.equal(form.develMM, '22');
    assert.equal(form.develTime, '11:22');
    assert.deepEqual(await page.evaluate(() => window.__clickOnePlaceCalls), [{ lat: 36.0, lon: 127.5 }]);
    await clickCardButton(page, '12가3456 · 93%');
    await waitForCardText(page, '차량번호를 입력했습니다: 12가3456');
    form = await readForm(page);
    assert.equal(form.vhrno, '12가3456');
  } finally {
    await page.close();
  }
});

async function installStreamingAnalyze(page, options = {}) {
  await page.evaluate(opts => {
    window.__mockConfig.readerDelayMs = 0;
    window.__mockConfig.writeDatetimeOnLoad = false;
    window.__mockConfig.siteLocation = null;
    window.__plateResolve = null;
    window.__plateMode = opts.mode || 'deferred';
    let calls = 0;
    window.__srAutofillAnalyzeOverride = async () => {
      calls += 1;
      const stageResult = {
        schemaVersion: 1,
        files: [],
        datetime: { dateDots: '2026. 12. 20.', hh: '10', mm: '30' },
        location: { lat: 37.5665, lon: 126.9780 },
        plateCandidates: [],
        cutCandidates: [],
        attachOnlyFiles: [],
      };
      const platesPromise = new Promise(resolve => { window.__plateResolve = resolve; });
      if (opts.secondDrop && calls >= 2) {
        return {
          schemaVersion: 1,
          files: [],
          datetime: { dateDots: '2026. 02. 02.', hh: '02', mm: '02' },
          location: null,
          plateCandidates: [],
          cutCandidates: [],
          attachOnlyFiles: [],
        };
      }
      return { ok: true, result: stageResult, platesPending: true, platesPromise };
    };
  }, options);
}

test('streaming stage 1: applies datetime and location immediately while plate search stays pending without touching VHRNO', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await installStreamingAnalyze(page);
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 12. 20. 10:30');
    await waitForCardText(page, '사진에 저장된 위치 적용됨');
    await waitForCardText(page, '차량번호 찾는 중...');
    const state = await page.evaluate(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      const status = shadowRoot.querySelector('[data-role="plate-status"]');
      const form = {
        develDate: document.getElementById('DEVEL_DATE').value,
        develHH: document.getElementById('DEVEL_TIME_HH').value,
        develMM: document.getElementById('DEVEL_TIME_MM').value,
        vhrno: document.getElementById('VHRNO').value,
      };
      return {
        statusText: status ? status.textContent : null,
        form,
        injected: window.__injectedFiles.length,
        clicks: window.__clickOnePlaceCalls,
      };
    });
    assert.equal(state.statusText, '차량번호 찾는 중...');
    assert.equal(state.form.develDate, '2026. 12. 20.');
    assert.equal(state.form.develHH, '10');
    assert.equal(state.form.develMM, '30');
    assert.equal(state.form.vhrno, '');
    assert.equal(state.injected, 1);
    assert.deepEqual(state.clicks, [{ lat: 37.5665, lon: 126.9780 }]);
  } finally {
    await page.close();
  }
});

test('streaming stage 2: replaces pending status with clickable percent chip and fills VHRNO only after click', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await installStreamingAnalyze(page);
    await page.evaluate(() => {
      window.__vhrEvents = [];
      const input = document.getElementById('VHRNO');
      input.addEventListener('input', () => window.__vhrEvents.push('input'));
      input.addEventListener('change', () => window.__vhrEvents.push('change'));
    });
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '차량번호 찾는 중...');
    await page.evaluate(() => {
      window.__plateResolve({
        ok: true,
        plateCandidates: [{
          plate: '123가4568',
          confidence: 0.96,
          percent: 96,
          matchedPhotos: 1,
          detScore: 0.9,
          is2Line: false,
          fileIndices: [0],
        }],
      });
    });
    await waitForCardText(page, '123가4568 · 96%');
    await waitForCardText(page, '차량번호 후보를 누르면 입력됩니다.');
    const beforeClick = await page.evaluate(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      return {
        status: shadowRoot.querySelector('[data-role="plate-status"]'),
        text: shadowRoot.textContent,
        vhrno: document.getElementById('VHRNO').value,
      };
    });
    assert.equal(beforeClick.status, null);
    assert.equal(beforeClick.text.includes('차량번호 찾는 중...'), false);
    assert.equal(beforeClick.vhrno, '');
    await clickCardButton(page, '123가4568 · 96%');
    await waitForCardText(page, '차량번호를 입력했습니다: 123가4568');
    await page.waitForFunction(() => document.getElementById('VHRNO').value === '123가4568');
    const afterClick = await page.evaluate(() => ({
      vhrno: document.getElementById('VHRNO').value,
      events: window.__vhrEvents,
    }));
    assert.equal(afterClick.vhrno, '123가4568');
    assert.ok(afterClick.events.includes('input'));
    assert.ok(afterClick.events.includes('change'));
  } finally {
    await page.close();
  }
});

test('stale plate result from an earlier drop is discarded after a new photo is dropped', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await installStreamingAnalyze(page, { secondDrop: true });
    const specs = makeSpecs();
    await selectFiles(page, [{ ...specs[0], name: 'first.jpg' }]);
    await waitForCardText(page, '차량번호 찾는 중...');
    const firstResolve = await page.evaluate(() => typeof window.__plateResolve === 'function');
    assert.equal(firstResolve, true);
    await selectFiles(page, [{ ...specs[1], name: 'second.jpg' }]);
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 02. 02. 02:02');
    await page.evaluate(() => {
      window.__plateResolve({
        ok: true,
        plateCandidates: [{ plate: '11가1111', percent: 90 }],
      });
    });
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      return {
        text: shadowRoot.textContent,
        vhrno: document.getElementById('VHRNO').value,
        injectedNames: window.__injectedFiles.map(file => file.name),
        develDate: document.getElementById('DEVEL_DATE').value,
      };
    });
    assert.equal(state.text.includes('11가1111'), false);
    assert.equal(state.text.includes('차량번호 찾는 중...'), false);
    assert.equal(state.vhrno, '');
    assert.deepEqual(state.injectedNames, ['first.jpg', 'second.jpg']);
    assert.equal(state.develDate, '2026. 02. 02.');
  } finally {
    await page.close();
  }
});

test('plate chip click keeps VHRNO empty and warns when no-vehicle checkbox is checked', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await installStreamingAnalyze(page);
    await page.locator('#chkNoVhrNo').check();
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '차량번호 찾는 중...');
    await page.evaluate(() => {
      window.__plateResolve({
        ok: true,
        plateCandidates: [{ plate: '123가4568', confidence: 0.96 }],
      });
    });
    await waitForCardText(page, '123가4568 · 96%');
    await clickCardButton(page, '123가4568 · 96%');
    await waitForCardText(page, NO_VEHICLE_MESSAGE);
    const state = await page.evaluate(() => ({
      vhrno: document.getElementById('VHRNO').value,
      checked: document.getElementById('chkNoVhrNo').checked,
    }));
    assert.equal(state.vhrno, '');
    assert.equal(state.checked, true);
  } finally {
    await page.close();
  }
});

test('empty or failed stage 2 removes only the searching status and keeps earlier results', async () => {
  for (const payload of [
    { ok: true, plateCandidates: [] },
    { ok: false, plateCandidates: [] },
  ]) {
    const page = await openMock();
    try {
      await loadBridgeAndUi(page);
      await waitForCard(page);
      await installStreamingAnalyze(page);
      await selectFiles(page, [makeSpecs()[0]]);
      await waitForCardText(page, '촬영 시각 적용됨: 2026. 12. 20. 10:30');
      await waitForCardText(page, '사진에 저장된 위치 적용됨');
      await waitForCardText(page, '차량번호 찾는 중...');
      await page.evaluate(value => { window.__plateResolve(value); }, payload);
      await page.waitForFunction(() => {
        const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
        return !shadowRoot.querySelector('[data-role="plate-status"]');
      }, null, { timeout: 3000 });
      const state = await page.evaluate(() => {
        const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
        return {
          text: shadowRoot.textContent,
          buttons: Array.from(shadowRoot.querySelectorAll('[data-role="chips"] button')).map(button => button.textContent),
          vhrno: document.getElementById('VHRNO').value,
        };
      });
      assert.equal(state.text.includes('차량번호 찾는 중...'), false);
      assert.equal(state.text.includes('촬영 시각 적용됨: 2026. 12. 20. 10:30'), true);
      assert.equal(state.text.includes('사진에 저장된 위치 적용됨'), true);
      assert.equal(state.text.includes('사진을 자동으로 첨부하지 못했습니다'), false);
      assert.deepEqual(state.buttons, []);
      assert.equal(state.vhrno, '');
    } finally {
      await page.close();
    }
  }
});

test('screen stage 2 waits for delayed file injection before applying datetime and location', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 150;
      window.__mockConfig.writeDatetimeOnLoad = true;
      window.__mockConfig.siteLocation = null;
      window.__srAutofillAnalyzeOverride = async () => ({
        ok: true,
        result: {
          schemaVersion: 1,
          files: [],
          datetime: null,
          location: null,
          plateCandidates: [],
          cutCandidates: [],
          attachOnlyFiles: [],
        },
        osdPending: true,
        osdPromise: Promise.resolve({
          ok: true,
          datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '28' },
          location: { lat: 35.1796, lon: 129.0756 },
          cutCandidates: [],
        }),
        platesPending: false,
      });
    });
    const started = Date.now();
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '사진 화면의 촬영 시각·위치를 찾는 중...');
    await waitForCardText(page, '사진 화면에서 읽은 촬영 시각 적용됨: 2026. 07. 28. 07:28');
    await waitForCardText(page, '사진 화면에서 읽은 위치 적용됨');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 140, `screen stage 2 must wait for delayed file injection, elapsed=${elapsed}`);
    const state = await page.evaluate(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      return {
        develDate: document.getElementById('DEVEL_DATE').value,
        develHH: document.getElementById('DEVEL_TIME_HH').value,
        develMM: document.getElementById('DEVEL_TIME_MM').value,
        develTime: document.getElementById('DEVEL_TIME').value,
        clicks: window.__clickOnePlaceCalls,
        screenStatus: !!shadowRoot.querySelector('[data-role="screen-status"]'),
        text: shadowRoot.textContent,
      };
    });
    assert.equal(state.develDate, '2026. 07. 28.');
    assert.equal(state.develHH, '07');
    assert.equal(state.develMM, '28');
    assert.equal(state.develTime, '07:28');
    assert.deepEqual(state.clicks, [{ lat: 35.1796, lon: 129.0756 }]);
    assert.equal(state.screenStatus, false);
    assert.equal(state.text.includes('사진 화면의 촬영 시각·위치를 찾는 중...'), false);
  } finally {
    await page.close();
  }
});

test('screen stage 2 does not overwrite stage 1 datetime and location', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
      window.__srAutofillAnalyzeOverride = async () => ({
        ok: true,
        result: {
          schemaVersion: 1,
          files: [],
          datetime: { dateDots: '2026. 12. 20.', hh: '10', mm: '30' },
          location: { lat: 37.5665, lon: 126.978 },
          plateCandidates: [],
          cutCandidates: [],
          attachOnlyFiles: [],
        },
        osdPending: true,
        osdPromise: Promise.resolve({
          ok: true,
          datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '28' },
          location: { lat: 35.1796, lon: 129.0756 },
          cutCandidates: [],
        }),
        platesPending: false,
      });
    });
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 12. 20. 10:30');
    await waitForCardText(page, '사진에 저장된 위치 적용됨');
    await page.waitForFunction(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      return !shadowRoot.querySelector('[data-role="screen-status"]');
    }, null, { timeout: 3000 });
    await page.waitForTimeout(150);
    const state = await page.evaluate(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      return {
        develDate: document.getElementById('DEVEL_DATE').value,
        develHH: document.getElementById('DEVEL_TIME_HH').value,
        develMM: document.getElementById('DEVEL_TIME_MM').value,
        develTime: document.getElementById('DEVEL_TIME').value,
        clicks: window.__clickOnePlaceCalls,
        text: shadowRoot.textContent,
      };
    });
    assert.equal(state.develDate, '2026. 12. 20.');
    assert.equal(state.develHH, '10');
    assert.equal(state.develMM, '30');
    assert.equal(state.develTime, '10:30');
    assert.deepEqual(state.clicks, [{ lat: 37.5665, lon: 126.978 }]);
    assert.equal(state.text.includes('사진 화면에서 읽은'), false);
    assert.equal(state.text.includes('사진 화면의 촬영 시각·위치를 찾는 중...'), false);
  } finally {
    await page.close();
  }
});

test('user edited datetime and location are protected from screen stage 2 and offered as chips', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.locator('#DEVEL_DATE').fill('2024. 05. 06.');
    await page.locator('#DEVEL_TIME_HH').fill('09');
    await page.locator('#DEVEL_TIME_MM').fill('45');
    await page.locator('#add1').fill('서울특별시 종로구 사용자가 고른 주소');
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
      window.__srAutofillAnalyzeOverride = async () => ({
        ok: true,
        result: {
          schemaVersion: 1,
          files: [],
          datetime: null,
          location: null,
          plateCandidates: [],
          cutCandidates: [],
          attachOnlyFiles: [],
        },
        osdPending: true,
        osdPromise: Promise.resolve({
          ok: true,
          datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '28' },
          location: { lat: 35.1796, lon: 129.0756 },
          cutCandidates: [],
        }),
        platesPending: false,
      });
    });
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '촬영 시각은 직접 고치신 값이라 그대로 두었습니다. 필요하면 아래 버튼을 눌러 적용할 수 있습니다.');
    await waitForCardText(page, '지도 위치는 직접 지정하신 값이라 그대로 두었습니다. 필요하면 아래 버튼을 눌러 이동할 수 있습니다.');
    await waitForCardText(page, '촬영 시각 적용: 2026. 07. 28. 07:28');
    await waitForCardText(page, '사진 화면에서 읽은 위치로 이동');
    let state = await page.evaluate(() => ({
      develDate: document.getElementById('DEVEL_DATE').value,
      develHH: document.getElementById('DEVEL_TIME_HH').value,
      develMM: document.getElementById('DEVEL_TIME_MM').value,
      add1: document.getElementById('add1').value,
      clicks: window.__clickOnePlaceCalls,
    }));
    assert.equal(state.develDate, '2024. 05. 06.');
    assert.equal(state.develHH, '09');
    assert.equal(state.develMM, '45');
    assert.equal(state.add1, '서울특별시 종로구 사용자가 고른 주소');
    assert.deepEqual(state.clicks, []);
    await clickCardButton(page, '촬영 시각 적용: 2026. 07. 28. 07:28');
    await waitForCardText(page, '사진 화면에서 읽은 촬영 시각 적용됨: 2026. 07. 28. 07:28');
    await clickCardButton(page, '사진 화면에서 읽은 위치로 이동');
    await waitForCardText(page, '사진 화면에서 읽은 위치 적용됨');
    state = await page.evaluate(() => ({
      develDate: document.getElementById('DEVEL_DATE').value,
      develHH: document.getElementById('DEVEL_TIME_HH').value,
      develMM: document.getElementById('DEVEL_TIME_MM').value,
      develTime: document.getElementById('DEVEL_TIME').value,
      clicks: window.__clickOnePlaceCalls,
    }));
    assert.equal(state.develDate, '2026. 07. 28.');
    assert.equal(state.develHH, '07');
    assert.equal(state.develMM, '28');
    assert.equal(state.develTime, '07:28');
    assert.deepEqual(state.clicks, [{ lat: 35.1796, lon: 129.0756 }]);
  } finally {
    await page.close();
  }
});

test('screen stage 2 cut candidates switch datetime and location even when stage 1 already has values', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
      window.__srAutofillAnalyzeOverride = async () => ({
        ok: true,
        result: {
          schemaVersion: 1,
          files: [],
          datetime: { dateDots: '2026. 12. 20.', hh: '10', mm: '30' },
          location: { lat: 37.5665, lon: 126.978 },
          plateCandidates: [],
          cutCandidates: [],
          attachOnlyFiles: [],
        },
        osdPending: true,
        osdPromise: Promise.resolve({
          ok: true,
          datetime: null,
          location: null,
          cutCandidates: [
            {
              label: '1컷 07:28',
              datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '28' },
              location: { lat: 35.1796, lon: 129.0756 },
            },
            {
              label: '4컷 07:29',
              datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '29' },
              location: { lat: 35.18, lon: 129.076 },
            },
          ],
        }),
        platesPending: false,
      });
    });
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '1컷 07:28');
    await waitForCardText(page, '4컷 07:29');
    await clickCardButton(page, '1컷 07:28');
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 07. 28. 07:28');
    await page.waitForFunction(() => document.getElementById('DEVEL_TIME_HH').value === '07'
      && document.getElementById('DEVEL_TIME_MM').value === '28');
    let state = await page.evaluate(() => ({
      develDate: document.getElementById('DEVEL_DATE').value,
      develTime: document.getElementById('DEVEL_TIME').value,
      clicks: window.__clickOnePlaceCalls,
    }));
    assert.equal(state.develDate, '2026. 07. 28.');
    assert.equal(state.develTime, '07:28');
    assert.deepEqual(state.clicks[state.clicks.length - 1], { lat: 35.1796, lon: 129.0756 });
    await clickCardButton(page, '4컷 07:29');
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 07. 28. 07:29');
    await page.waitForFunction(() => document.getElementById('DEVEL_TIME_MM').value === '29');
    state = await page.evaluate(() => ({
      develDate: document.getElementById('DEVEL_DATE').value,
      develHH: document.getElementById('DEVEL_TIME_HH').value,
      develMM: document.getElementById('DEVEL_TIME_MM').value,
      develTime: document.getElementById('DEVEL_TIME').value,
      clicks: window.__clickOnePlaceCalls,
    }));
    assert.equal(state.develDate, '2026. 07. 28.');
    assert.equal(state.develHH, '07');
    assert.equal(state.develMM, '29');
    assert.equal(state.develTime, '07:29');
    assert.deepEqual(state.clicks[state.clicks.length - 1], { lat: 35.18, lon: 129.076 });
  } finally {
    await page.close();
  }
});

test('stale screen result from an earlier drop is discarded after a new photo is dropped', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
      window.__screenResolve = null;
      let calls = 0;
      window.__srAutofillAnalyzeOverride = async () => {
        calls += 1;
        if (calls === 1) {
          const screenPromise = new Promise(resolve => { window.__screenResolve = resolve; });
          return {
            ok: true,
            result: {
              schemaVersion: 1,
              files: [],
              datetime: null,
              location: null,
              plateCandidates: [],
              cutCandidates: [],
              attachOnlyFiles: [],
            },
            osdPending: true,
            osdPromise: screenPromise,
            platesPending: false,
          };
        }
        return {
          ok: true,
          result: {
            schemaVersion: 1,
            files: [],
            datetime: { dateDots: '2026. 02. 02.', hh: '02', mm: '02' },
            location: null,
            plateCandidates: [],
            cutCandidates: [],
            attachOnlyFiles: [],
          },
          osdPending: false,
          platesPending: false,
        };
      };
    });
    const specs = makeSpecs();
    await selectFiles(page, [{ ...specs[0], name: 'first.jpg' }]);
    await waitForCardText(page, '사진 화면의 촬영 시각·위치를 찾는 중...');
    assert.equal(await page.evaluate(() => typeof window.__screenResolve === 'function'), true);
    await selectFiles(page, [{ ...specs[1], name: 'second.jpg' }]);
    await waitForCardText(page, '촬영 시각 적용됨: 2026. 02. 02. 02:02');
    await page.evaluate(() => {
      window.__screenResolve({
        ok: true,
        datetime: { dateDots: '2026. 09. 09.', hh: '09', mm: '09' },
        location: { lat: 35.1796, lon: 129.0756 },
        cutCandidates: [],
      });
    });
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => {
      const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
      return {
        develDate: document.getElementById('DEVEL_DATE').value,
        develHH: document.getElementById('DEVEL_TIME_HH').value,
        develMM: document.getElementById('DEVEL_TIME_MM').value,
        clicks: window.__clickOnePlaceCalls,
        screenStatus: !!shadowRoot.querySelector('[data-role="screen-status"]'),
        text: shadowRoot.textContent,
      };
    });
    assert.equal(state.develDate, '2026. 02. 02.');
    assert.equal(state.develHH, '02');
    assert.equal(state.develMM, '02');
    assert.deepEqual(state.clicks, []);
    assert.equal(state.screenStatus, false);
    assert.equal(state.text.includes('사진 화면에서 읽은'), false);
    assert.equal(state.text.includes('2026. 09. 09.'), false);
  } finally {
    await page.close();
  }
});

test('empty or failed screen stage 2 removes only the searching status and keeps earlier results', async () => {
  for (const payload of [
    { ok: true, datetime: null, location: null, cutCandidates: [] },
    { ok: false, datetime: null, location: null, cutCandidates: [] },
  ]) {
    const page = await openMock();
    try {
      await loadBridgeAndUi(page);
      await waitForCard(page);
      await page.evaluate(() => {
        window.__mockConfig.readerDelayMs = 0;
        window.__mockConfig.writeDatetimeOnLoad = false;
        window.__mockConfig.siteLocation = null;
        window.__screenResolve = null;
        window.__srAutofillAnalyzeOverride = async () => {
          const screenPromise = new Promise(resolve => { window.__screenResolve = resolve; });
          return {
            ok: true,
            result: {
              schemaVersion: 1,
              files: [],
              datetime: { dateDots: '2026. 12. 20.', hh: '10', mm: '30' },
              location: { lat: 37.5665, lon: 126.978 },
              plateCandidates: [],
              cutCandidates: [],
              attachOnlyFiles: [],
            },
            osdPending: true,
            osdPromise: screenPromise,
            platesPending: false,
          };
        };
      });
      await selectFiles(page, [makeSpecs()[0]]);
      await waitForCardText(page, '촬영 시각 적용됨: 2026. 12. 20. 10:30');
      await waitForCardText(page, '사진에 저장된 위치 적용됨');
      await waitForCardText(page, '사진 화면의 촬영 시각·위치를 찾는 중...');
      await page.evaluate(value => { window.__screenResolve(value); }, payload);
      await page.waitForFunction(() => {
        const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
        return !shadowRoot.querySelector('[data-role="screen-status"]');
      }, null, { timeout: 3000 });
      const state = await page.evaluate(() => {
        const shadowRoot = document.getElementById('sr-autofill-card-host').shadowRoot;
        return {
          text: shadowRoot.textContent,
          buttons: Array.from(shadowRoot.querySelectorAll('[data-role="chips"] button')).map(button => button.textContent),
          develDate: document.getElementById('DEVEL_DATE').value,
          develHH: document.getElementById('DEVEL_TIME_HH').value,
          develMM: document.getElementById('DEVEL_TIME_MM').value,
          clicks: window.__clickOnePlaceCalls,
        };
      });
      assert.equal(state.text.includes('사진 화면의 촬영 시각·위치를 찾는 중...'), false);
      assert.equal(state.text.includes('사진 화면에서 읽은'), false);
      assert.equal(state.text.includes('촬영 시각 적용됨: 2026. 12. 20. 10:30'), true);
      assert.equal(state.text.includes('사진에 저장된 위치 적용됨'), true);
      assert.equal(state.text.includes('사진을 자동으로 첨부하지 못했습니다'), false);
      assert.deepEqual(state.buttons, []);
      assert.equal(state.develDate, '2026. 12. 20.');
      assert.equal(state.develHH, '10');
      assert.equal(state.develMM, '30');
      assert.deepEqual(state.clicks, [{ lat: 37.5665, lon: 126.978 }]);
    } finally {
      await page.close();
    }
  }
});

test('card UI wording avoids banned technical terms', async () => {
  const ui = readFileSync('autofill-ui.js', 'utf8');
  const uiWithoutProtocolToken = ui.replaceAll('SR_INFER_OSD_RESULT', '');
  for (const token of ['EXIF', 'OSD', 'ONNX', 'WASM', 'OCR', 'PC']) {
    assert.equal(uiWithoutProtocolToken.includes(token), false, `autofill-ui.js must not contain ${token}`);
  }
  const renderedBannedTokens = ['EXIF', 'OSD', 'ONNX', 'WASM', 'OCR', 'AI', '모델', 'PC'];
  const assertCardTextClean = async (page, state) => {
    const text = await cardText(page);
    for (const token of renderedBannedTokens) {
      assert.equal(text.includes(token), false, `card text must not contain ${token} (${state})`);
    }
  };
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await assertCardTextClean(page, 'initial');
    await page.evaluate(() => {
      window.__mockConfig.readerDelayMs = 0;
      window.__mockConfig.writeDatetimeOnLoad = false;
      window.__mockConfig.siteLocation = null;
      window.__screenResolve = null;
      window.__srAutofillAnalyzeOverride = async () => {
        const screenPromise = new Promise(resolve => { window.__screenResolve = resolve; });
        return {
          ok: true,
          result: {
            schemaVersion: 1,
            files: [],
            datetime: null,
            location: null,
            plateCandidates: [],
            cutCandidates: [],
            attachOnlyFiles: [],
          },
          osdPending: true,
          osdPromise: screenPromise,
          platesPending: false,
        };
      };
    });
    await selectFiles(page, [makeSpecs()[0]]);
    await waitForCardText(page, '사진 화면의 촬영 시각·위치를 찾는 중...');
    await assertCardTextClean(page, 'screen searching');
    await page.evaluate(() => {
      window.__screenResolve({
        ok: true,
        datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '28' },
        location: { lat: 35.1796, lon: 129.0756 },
        cutCandidates: [
          {
            label: '1컷 07:28',
            datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '28' },
            location: { lat: 35.1796, lon: 129.0756 },
          },
          {
            label: '4컷 07:29',
            datetime: { dateDots: '2026. 07. 28.', hh: '07', mm: '29' },
            location: { lat: 35.18, lon: 129.076 },
          },
        ],
      });
    });
    await waitForCardText(page, '사진 화면에서 읽은 촬영 시각 적용됨: 2026. 07. 28. 07:28');
    await waitForCardText(page, '사진 화면에서 읽은 위치 적용됨');
    await waitForCardText(page, '1컷 07:28');
    await waitForCardText(page, '4컷 07:29');
    await assertCardTextClean(page, 'screen applied with cut candidates');
  } finally {
    await page.close();
  }
});

test('autofill card exposes studio button and sends OPEN_STUDIO on click', async () => {
  const page = await openMock();
  try {
    await loadBridgeAndUi(page);
    await waitForCard(page);
    await waitForCardText(page, '블랙박스 영상 편집 열기');
    await clickCardButton(page, '블랙박스 영상 편집 열기');
    const sent = await page.evaluate(() => window.__sentRuntimeMessages || []);
    assert.ok(sent.some(msg => msg && msg.type === 'OPEN_STUDIO'), `expected OPEN_STUDIO message, got: ${JSON.stringify(sent)}`);
  } finally {
    await page.close();
  }
});
