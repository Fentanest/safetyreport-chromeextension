import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
  const unsigned = value >>> 0;
  return Uint8Array.from(little
    ? [unsigned & 255, (unsigned >>> 8) & 255, (unsigned >>> 16) & 255, (unsigned >>> 24) & 255]
    : [(unsigned >>> 24) & 255, (unsigned >>> 16) & 255, (unsigned >>> 8) & 255, unsigned & 255]);
};
const entry = (tag, type, count, valueBytes) => ({ tag, type, count, valueBytes });
const asciiEntry = (tag, text, little) => {
  const bytes = enc(text);
  return entry(tag, 2, bytes.length + 1, concat([bytes, new Uint8Array([0])]));
};
const ratEntry = (tag, pairs, little) => entry(tag, 5, pairs.length,
  concat(pairs.map(([numerator, denominator]) => concat([w32(numerator, little), w32(denominator, little)]))));

function makeCameraJpegBytes() {
  const little = true;
  const ifd0 = [
    asciiEntry(0x010F, 'Samsung', little),
    asciiEntry(0x0110, 'SM-G988N', little),
    entry(0x0112, 3, 1, w16(1, little)),
    entry(0x8769, 4, 1, w32(0, little)),
    entry(0x8825, 4, 1, w32(0, little)),
  ];
  const exif = [asciiEntry(0x9003, '2026:11:15 08:35:00', little)];
  const gps = [
    asciiEntry(0x0001, 'N', little),
    ratEntry(0x0002, [[37, 1], [33, 1], [594, 10]], little),
    asciiEntry(0x0003, 'E', little),
    ratEntry(0x0004, [[126, 1], [58, 1], [408, 10]], little),
  ];
  const size = list => 2 + list.length * 12 + 4;
  const exifOffset = 8 + size(ifd0);
  const gpsOffset = exifOffset + size(exif);
  const dataBase = gpsOffset + size(gps);
  for (const item of ifd0) {
    if (item.tag === 0x8769) item.valueBytes = w32(exifOffset, little);
    if (item.tag === 0x8825) item.valueBytes = w32(gpsOffset, little);
  }
  const heap = [];
  let heapLength = 0;
  const table = list => {
    const parts = [w16(list.length, little)];
    for (const item of list) {
      parts.push(w16(item.tag, little), w16(item.type, little), w32(item.count, little));
      if (item.valueBytes.length <= 4) parts.push(concat([item.valueBytes, new Uint8Array(4 - item.valueBytes.length)]));
      else {
        parts.push(w32(dataBase + heapLength, little));
        heap.push(item.valueBytes);
        heapLength += item.valueBytes.length;
      }
    }
    parts.push(w32(0, little));
    return concat(parts);
  };
  const tiff = concat([
    enc('II'), w16(42, little), w32(8, little),
    table(ifd0), table(exif), table(gps), ...heap,
  ]);
  const payload = concat([enc('Exif\0\0'), tiff]);
  return Buffer.from(concat([
    new Uint8Array([0xFF, 0xD8]),
    new Uint8Array([0xFF, 0xE1]), w16(payload.length + 2, false), payload,
    new Uint8Array([0xFF, 0xD9]),
  ]));
}

const MOCK_SCRIPT = `
window.__e2eConfig = { siteLocation: null };
window.__e2e = {
  loadFilesCalls: 0,
  observedFiles: [],
  clickOnePlaceCalls: [],
  addCalls: 0,
  afterAddFile: 0,
  afterAddAllFile: 0,
  alertCalls: 0,
  datepickerCalls: 0,
  getListInfoCalls: 0,
  lastGetListInfoShape: null
};
function __e2ePad(value) { return String(value).padStart(2, '0'); }
(function () {
  const originalRead = FileReader.prototype.readAsDataURL;
  FileReader.prototype.readAsDataURL = function (blob) {
    const reader = this;
    setTimeout(function () { originalRead.call(reader, blob); }, 200);
  };
})();
function jq(selector) {
  const els = typeof selector === 'string'
    ? Array.from(document.querySelectorAll(selector))
    : (selector instanceof Element ? [selector] : []);
  return {
    datepicker(command, value) {
      if (command === 'setDate') {
        window.__e2e.datepickerCalls += 1;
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
  const hh = document.getElementById('DEVEL_TIME_HH');
  const mm = document.getElementById('DEVEL_TIME_MM');
  const combined = document.getElementById('DEVEL_TIME');
  if (combined && hh && mm) combined.value = hh.value + ':' + mm.value;
};
document.getElementById('DEVEL_TIME_HH').addEventListener('change', syncTime);
document.getElementById('DEVEL_TIME_MM').addEventListener('change', syncTime);
window.RAONKUPLOAD = {};
window.__uploadedFiles = [];
window.$$ = {
  loadFiles(file, dataArray) {
    window.__e2e.loadFilesCalls += 1;
    const record = {
      name: file && file.name,
      type: file && file.type,
      size: file && file.size,
      lastModified: file && file.lastModified,
      dataUrl: null
    };
    window.__e2e.observedFiles.push(record);
    const reader = new FileReader();
    reader.onload = function () {
      record.dataUrl = String(reader.result);
      const d = new Date(file.lastModified);
      const dateEl = document.getElementById('DEVEL_DATE');
      if (dateEl) dateEl.value = d.getFullYear() + '. ' + __e2ePad(d.getMonth() + 1) + '. ' + __e2ePad(d.getDate()) + '.';
      const hhEl = document.getElementById('DEVEL_TIME_HH');
      if (hhEl) hhEl.value = __e2ePad(d.getHours());
      const mmEl = document.getElementById('DEVEL_TIME_MM');
      if (mmEl) mmEl.value = __e2ePad(d.getMinutes());
      const siteLocation = window.__e2eConfig && window.__e2eConfig.siteLocation;
      if (siteLocation) {
        const w = document.getElementById('C_A_W');
        const e = document.getElementById('C_A_E');
        if (w) w.value = String(siteLocation.lat);
        if (e) e.value = String(siteLocation.lon);
      }
    };
    reader.readAsDataURL(file);
  },
  clickOnePlace(lat, lon) {
    window.__e2e.clickOnePlaceCalls.push({ lat, lon });
    const w = document.getElementById('C_A_W');
    const e = document.getElementById('C_A_E');
    if (w) w.value = String(lat);
    if (e) e.value = String(lon);
  },
  alertDevelDtmChanged() { window.__e2e.alertCalls += 1; }
};
window.RAONKUPLOAD.GetListInfo = function (type, uploadId) {
  window.__e2e.getListInfoCalls += 1;
  const info = { newFile: window.__uploadedFiles.slice(), webFile: [] };
  window.__e2e.lastGetListInfoShape = {
    isArray: Array.isArray(info),
    newFile: info.newFile.length,
    webFile: info.webFile.length
  };
  return info;
};
window.RAONKUPLOAD_AfterAddFile = function () { window.__e2e.afterAddFile += 1; };
window.RAONKUPLOAD_AfterAddAllFile = function () { window.__e2e.afterAddAllFile += 1; };
window.RAONKUPLOAD.AddLocalFileObjectWithCallback = function (payload, callback, uploadId) {
  window.__e2e.addCalls += 1;
  window.__e2e.uploadId = uploadId;
  const entries = (payload && payload.fileDataArray) || [];
  window.__e2e.entryKeys = entries.map(function (entry) { return Object.keys(entry); });
  for (const entry of entries) {
    const file = entry.object;
    window.__uploadedFiles.push(file);
    window.RAONKUPLOAD_AfterAddFile(file);
    window.$$.loadFiles(file, payload.fileDataArray);
  }
  window.RAONKUPLOAD_AfterAddAllFile();
  callback(null);
};
`;

const MOCK_HTML = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><link rel="stylesheet" href="/content.css"></head><body>
<form id="frmSafeReport">
  <input id="uploadId" value="kupload1">
  <div class="input-group date develDate"><input id="DEVEL_DATE" value=""></div>
  <input id="DEVEL_TIME_HH" value=""><input id="DEVEL_TIME_MM" value=""><input id="DEVEL_TIME" value="">
  <input id="VHRNO" value=""><input id="chkNoVhrNo" type="checkbox"><label for="chkNoVhrNo">차량번호 없음</label>
  <input id="C_A_W" value=""><input id="C_A_E" value=""><input id="add1" value="">
  <div id="raonkuploader_holder_kupload1"><iframe id="raonkuploader_frame_kupload1" title="upload"></iframe></div>
</form>
<script>${MOCK_SCRIPT}</script>
</body></html>`;

async function findClosedShadowInput(cdp, hostId) {
  const { root: documentRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const findHost = node => node.attributes?.some((value, index) => value === 'id' && node.attributes[index + 1] === hostId)
    ? node
    : [...(node.children || []), ...(node.shadowRoots || [])].map(findHost).find(Boolean);
  const host = findHost(documentRoot);
  assert.ok(host?.shadowRoots?.[0], `closed shadow root missing: ${hostId}`);
  const findInput = node => {
    if (node.nodeName === 'INPUT'
      && node.attributes?.some((value, index) => value === 'data-role' && node.attributes[index + 1] === 'file-input')) {
      return node;
    }
    return [...(node.children || []), ...(node.shadowRoots || [])].map(findInput).find(Boolean);
  };
  const input = findInput(host.shadowRoots[0]);
  assert.ok(input, 'file input missing inside closed shadow root');
  return input;
}

async function closedShadowText(cdp, hostId) {
  const { root: documentRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const findHost = node => node.attributes?.some((value, index) => value === 'id' && node.attributes[index + 1] === hostId)
    ? node
    : [...(node.children || []), ...(node.shadowRoots || [])].map(findHost).find(Boolean);
  const host = findHost(documentRoot);
  if (!host?.shadowRoots?.[0]) return '';
  const remote = await cdp.send('DOM.resolveNode', { nodeId: host.shadowRoots[0].nodeId });
  const result = await cdp.send('Runtime.callFunctionOn', {
    objectId: remote.object.objectId,
    functionDeclaration: 'function(){return this.textContent || ""}',
    returnByValue: true,
  });
  return result.result.value || '';
}

async function waitForShadowText(page, cdp, hostId, expected, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await closedShadowText(cdp, hostId);
    if (last.includes(expected)) return last;
    await page.waitForTimeout(50);
  }
  throw new Error(`shadow text timeout: ${expected}; got: ${last}`);
}

test('full stack unpacked extension: isolated UI, main bridge, hidden infer frame and delayed form apply work end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-autofill-e2e-'));
  let context = null;
  try {
    for (const name of await readdir(root)) {
      if (['node_modules', '.git', 'build', 'artifacts'].includes(name)) continue;
      await cp(join(root, name), join(dir, name), { recursive: true });
    }
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    execFileSync(process.execPath, ['scripts/build.mjs'], {
      cwd: dir,
      env: {
        ...process.env,
        SR_SUPABASE_URL: 'https://example.supabase.co',
        SR_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example_ci_key',
      },
      stdio: 'pipe',
    });
    const extensionDir = join(dir, 'build');
    for (const name of ['manifest.json', 'autofill-ui.js', 'page-bridge.js', 'infer.html', 'infer.js']) {
      assert.ok(existsSync(join(extensionDir, name)), `unpacked build missing ${name}`);
    }

    const photoBytes = makeCameraJpegBytes();
    const photoPath = join(dir, 'photo-exif.jpg');
    const lastModifiedDate = new Date(2020, 0, 2, 3, 4, 5);
    await writeFile(photoPath, photoBytes);
    await utimes(photoPath, lastModifiedDate, lastModifiedDate);
    const expectedLastModified = Math.floor((await stat(photoPath)).mtimeMs);
    const expectedDataUrl = `data:image/jpeg;base64,${photoBytes.toString('base64')}`;

    const profileDir = await mkdtemp(join(dir, 'profile-'));
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: findChromiumExecutable(),
      headless: true,
      viewport: { width: 960, height: 1200 },
      args: ['--no-sandbox', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    const registered = context.waitForEvent('serviceworker');
    registered.catch(() => {});
    if (!context.serviceWorkers()[0]) await Promise.race([registered, new Promise(resolve => setTimeout(resolve, 3000))]);

    await context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
      }
      return route.fulfill({ status: 204, body: '' });
    });

    const runScenario = async (siteLocation) => {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
      page.on('console', message => {
        if (message.type() === 'error') errors.push(`console: ${message.text()}`);
      });
      const cdp = await context.newCDPSession(page);
      try {
        await page.goto('https://www.safetyreport.go.kr/#safereport/safereport3', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#sr-autofill-card-host', { state: 'attached', timeout: 10000 });
        await page.waitForFunction(() => window.__srAutofillBridgeV1Active === true, null, { timeout: 5000 });
        await page.evaluate(config => {
          window.__e2eConfig.siteLocation = config;
        }, siteLocation);

        const inputNode = await findClosedShadowInput(cdp, 'sr-autofill-card-host');
        const started = Date.now();
        await cdp.send('DOM.setFileInputFiles', { files: [photoPath], nodeId: inputNode.nodeId });
        const remoteInput = await cdp.send('DOM.resolveNode', { nodeId: inputNode.nodeId });
        await cdp.send('Runtime.callFunctionOn', {
          objectId: remoteInput.object.objectId,
          functionDeclaration: 'function(){ if (this.files && this.files.length) this.dispatchEvent(new Event("change", { bubbles: true })); }',
          returnByValue: true,
        });
        await waitForShadowText(page, cdp, 'sr-autofill-card-host', '촬영 시각 적용됨: 2026. 11. 15. 08:35');
        await waitForShadowText(page, cdp, 'sr-autofill-card-host', '사진에 저장된 위치 적용됨');
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 180, `bridge must wait for 200ms FileReader delay, elapsed=${elapsed}`);

        await page.waitForFunction(() => document.getElementById('DEVEL_DATE').value === '2026. 11. 15.'
          && document.getElementById('DEVEL_TIME_HH').value === '08'
          && document.getElementById('DEVEL_TIME_MM').value === '35'
          && document.getElementById('DEVEL_TIME').value === '08:35', null, { timeout: 5000 });

        const form = await page.evaluate(() => ({
          date: document.getElementById('DEVEL_DATE').value,
          hh: document.getElementById('DEVEL_TIME_HH').value,
          mm: document.getElementById('DEVEL_TIME_MM').value,
          time: document.getElementById('DEVEL_TIME').value,
          lat: Number(document.getElementById('C_A_W').value),
          lon: Number(document.getElementById('C_A_E').value),
        }));
        assert.equal(form.date, '2026. 11. 15.');
        assert.equal(form.hh, '08');
        assert.equal(form.mm, '35');
        assert.equal(form.time, '08:35');
        assert.ok(Math.abs(form.lat - 37.5665) < 0.0005, `lat=${form.lat}`);
        assert.ok(Math.abs(form.lon - 126.978) < 0.0005, `lon=${form.lon}`);

        const observed = await page.evaluate(() => JSON.parse(JSON.stringify({
          e2e: window.__e2e,
          iframeSrcs: Array.from(document.querySelectorAll('iframe')).map(frame => frame.src),
        })));
        assert.equal(observed.e2e.addCalls, 1);
        assert.equal(observed.e2e.loadFilesCalls, 1);
        assert.equal(observed.e2e.afterAddFile, 1);
        assert.equal(observed.e2e.afterAddAllFile, 1);
        assert.deepEqual(observed.e2e.entryKeys, [['object']]);
        assert.equal(observed.e2e.uploadId, 'kupload1');
        assert.ok(observed.e2e.getListInfoCalls >= 1);
        assert.deepEqual(observed.e2e.lastGetListInfoShape, { isArray: false, newFile: 1, webFile: 0 });
        assert.equal(observed.e2e.observedFiles.length, 1);
        const fileRecord = observed.e2e.observedFiles[0];
        assert.equal(fileRecord.name, 'photo-exif.jpg');
        assert.equal(fileRecord.type, 'image/jpeg');
        assert.equal(fileRecord.size, photoBytes.length);
        assert.equal(fileRecord.lastModified, expectedLastModified);
        assert.equal(fileRecord.dataUrl, expectedDataUrl);
        const observedDate = new Date(fileRecord.lastModified);
        assert.equal(observedDate.getFullYear(), 2020);
        assert.equal(observedDate.getMonth(), 0);
        assert.equal(observedDate.getDate(), 2);

        if (siteLocation) {
          assert.deepEqual(observed.e2e.clickOnePlaceCalls, []);
        } else {
          assert.equal(observed.e2e.clickOnePlaceCalls.length, 1);
          assert.ok(Math.abs(observed.e2e.clickOnePlaceCalls[0].lat - 37.5665) < 0.0005);
          assert.ok(Math.abs(observed.e2e.clickOnePlaceCalls[0].lon - 126.978) < 0.0005);
        }

        const inferSrc = observed.iframeSrcs.find(src => src.startsWith('chrome-extension://') && src.includes('infer.html'));
        assert.ok(inferSrc, `hidden infer iframe must exist: ${JSON.stringify(observed.iframeSrcs)}`);
        const pong = await page.evaluate(() => new Promise((resolve, reject) => {
          const frame = Array.from(document.querySelectorAll('iframe'))
            .find(item => item.src.startsWith('chrome-extension://') && item.src.includes('infer.html'));
          if (!frame) {
            reject(new Error('infer iframe missing'));
            return;
          }
          const requestId = 'e2e-ping';
          const onMessage = event => {
            if (event.data && event.data.type === 'SR_INFER_PONG' && event.data.requestId === requestId) {
              window.removeEventListener('message', onMessage);
              resolve(event.data);
            }
          };
          window.addEventListener('message', onMessage);
          frame.contentWindow.postMessage({ type: 'SR_INFER_PING', requestId }, '*');
          setTimeout(() => reject(new Error('infer ping timeout')), 5000);
        }));
        assert.equal(pong.ok, true);
        assert.equal(pong.wasmReady, true);
        assert.deepEqual(errors, []);
      } finally {
        await cdp.detach();
        await page.close();
      }
    };

    await runScenario(null);
    await runScenario({ lat: 37.5665, lon: 126.978 });
  } finally {
    if (context) await context.close();
    await rm(dir, { recursive: true, force: true });
  }
});
