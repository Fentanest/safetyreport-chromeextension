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

async function waitForShadowTextGone(page, cdp, hostId, unexpected, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await closedShadowText(cdp, hostId);
    if (!last.includes(unexpected)) return last;
    await page.waitForTimeout(50);
  }
  throw new Error(`shadow text still present: ${unexpected}; got: ${last}`);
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

async function closedShadowCardText(cdp, hostId) {
  const { root: documentRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const findHost = node => node.attributes?.some((value, index) => value === 'id' && node.attributes[index + 1] === hostId)
    ? node
    : [...(node.children || []), ...(node.shadowRoots || [])].map(findHost).find(Boolean);
  const host = findHost(documentRoot);
  if (!host?.shadowRoots?.[0]) return '';
  const remote = await cdp.send('DOM.resolveNode', { nodeId: host.shadowRoots[0].nodeId });
  const result = await cdp.send('Runtime.callFunctionOn', {
    objectId: remote.object.objectId,
    functionDeclaration: 'function(){var card=this.querySelector(".sr-autofill-card");return card&&card.textContent?card.textContent:""}',
    returnByValue: true,
  });
  return result.result.value || '';
}

function hasApp1Segment(bytes) {
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xFF) {
    const marker = bytes[offset + 1];
    if (marker === 0xDA || marker === 0xD9) break;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) break;
    if (marker === 0xE1) return true;
    offset += 2 + length;
  }
  return false;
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

function findHostInDocumentTree(documentRoot, hostId) {
  const findHost = node => node.attributes?.some((value, index) => value === 'id' && node.attributes[index + 1] === hostId)
    ? node
    : [...(node.children || []), ...(node.shadowRoots || [])].map(findHost).find(Boolean);
  return findHost(documentRoot);
}

async function clickClosedShadowButton(cdp, hostId, expectedLabel) {
  const { root: documentRoot } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const host = findHostInDocumentTree(documentRoot, hostId);
  assert.ok(host?.shadowRoots?.[0], `closed shadow root missing: ${hostId}`);
  const nodes = [];
  const walk = node => {
    nodes.push(node);
    for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) walk(child);
  };
  walk(host.shadowRoots[0]);
  for (const node of nodes) {
    if (node.nodeName !== 'BUTTON') continue;
    const remote = await cdp.send('DOM.resolveNode', { nodeId: node.nodeId });
    const textResult = await cdp.send('Runtime.callFunctionOn', {
      objectId: remote.object.objectId,
      functionDeclaration: 'function(){return (this.textContent || "").trim()}',
      returnByValue: true,
    });
    const label = textResult.result.value || '';
    if (label !== expectedLabel && !label.includes(expectedLabel)) continue;
    await cdp.send('Runtime.callFunctionOn', {
      objectId: remote.object.objectId,
      functionDeclaration: 'function(){this.click();}',
      returnByValue: true,
    });
    return label;
  }
  throw new Error(`closed shadow button not found: ${expectedLabel}`);
}

const CAR_SCENE_SCRIPT = `async () => {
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
  return canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
}`;

test('real ORT WASM full stack: external requests zero, stage 1 immediate, real model plate chip, click applies only on user action', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-plate-e2e-'));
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
    for (const name of [
      'manifest.json',
      'infer.html',
      'infer.js',
      'ort/ort-wasm-simd-threaded.wasm',
      'ort/ort-wasm-simd-threaded.mjs',
      'models/plate_det_r5_fp32.onnx',
      'models/plate_rec_hd_v7_fp32.onnx',
      'models/moto_rec_v5_fp32.onnx',
      'models/moto_config.json',
    ]) {
      assert.ok(existsSync(join(extensionDir, name)), `unpacked build missing ${name}`);
    }

    const profileDir = await mkdtemp(join(dir, 'profile-'));
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: findChromiumExecutable(),
      headless: true,
      viewport: { width: 1280, height: 1400 },
      args: ['--no-sandbox', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    const registered = context.waitForEvent('serviceworker');
    registered.catch(() => {});
    if (!context.serviceWorkers()[0]) await Promise.race([registered, new Promise(resolve => setTimeout(resolve, 3000))]);

    const generatorPage = await context.newPage();
    let canvasJpegBase64 = '';
    try {
      await generatorPage.goto('about:blank');
      canvasJpegBase64 = await generatorPage.evaluate(`(${CAR_SCENE_SCRIPT})()`);
    } finally {
      await generatorPage.close();
    }
    assert.ok(canvasJpegBase64 && canvasJpegBase64.length > 1000, 'canvas JPEG must not be empty');
    const canvasJpeg = Buffer.from(canvasJpegBase64, 'base64');
    const exifTemplate = makeCameraJpegBytes();
    const app1Segment = exifTemplate.subarray(2, exifTemplate.length - 2);
    assert.equal(app1Segment[0], 0xFF);
    assert.equal(app1Segment[1], 0xE1);
    const sceneJpeg = Buffer.concat([canvasJpeg.subarray(0, 2), app1Segment, canvasJpeg.subarray(2)]);
    const photoPath = join(dir, 'car-scene-plate.jpg');
    const lastModifiedDate = new Date(2020, 0, 2, 3, 4, 5);
    await writeFile(photoPath, sceneJpeg);
    await utimes(photoPath, lastModifiedDate, lastModifiedDate);

    const requests = [];
    context.on('request', request => requests.push(request.url()));
    await context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
      }
      return route.fulfill({ status: 204, body: '' });
    });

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
      await page.evaluate(() => {
        window.__vhrnoEvents = { input: 0, change: 0 };
        const input = document.getElementById('VHRNO');
        input.addEventListener('input', () => { window.__vhrnoEvents.input += 1; });
        input.addEventListener('change', () => { window.__vhrnoEvents.change += 1; });
      });

      const inputNode = await findClosedShadowInput(cdp, 'sr-autofill-card-host');
      await cdp.send('DOM.setFileInputFiles', { files: [photoPath], nodeId: inputNode.nodeId });
      const remoteInput = await cdp.send('DOM.resolveNode', { nodeId: inputNode.nodeId });
      await cdp.send('Runtime.callFunctionOn', {
        objectId: remoteInput.object.objectId,
        functionDeclaration: 'function(){ if (this.files && this.files.length) this.dispatchEvent(new Event("change", { bubbles: true })); }',
        returnByValue: true,
      });

      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '촬영 시각 적용됨: 2026. 11. 15. 08:35', 15000);
      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '사진에 저장된 위치 적용됨', 15000);
      const stage1 = await page.evaluate(() => ({
        date: document.getElementById('DEVEL_DATE').value,
        hh: document.getElementById('DEVEL_TIME_HH').value,
        mm: document.getElementById('DEVEL_TIME_MM').value,
        lat: Number(document.getElementById('C_A_W').value),
        lon: Number(document.getElementById('C_A_E').value),
        vhrno: document.getElementById('VHRNO').value,
      }));
      assert.equal(stage1.date, '2026. 11. 15.');
      assert.equal(stage1.hh, '08');
      assert.equal(stage1.mm, '35');
      assert.ok(Math.abs(stage1.lat - 37.5665) < 0.0005, `lat=${stage1.lat}`);
      assert.ok(Math.abs(stage1.lon - 126.978) < 0.0005, `lon=${stage1.lon}`);
      assert.equal(stage1.vhrno, '');

      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '123가4568 · ', 90000);
      await page.waitForFunction(() => {
        const text = document.getElementById('sr-autofill-card-host')?.shadowRoot?.textContent || '';
        return !text.includes('차량번호 찾는 중...');
      }, null, { timeout: 10000 });
      const cardAfterPlates = await closedShadowText(cdp, 'sr-autofill-card-host');
      const chipMatch = cardAfterPlates.match(/123가4568 · (\d+)%/);
      assert.ok(chipMatch, `plate chip label missing: ${cardAfterPlates}`);
      const percent = Number(chipMatch[1]);
      assert.ok(Number.isInteger(percent) && percent >= 1 && percent <= 100, `percent=${chipMatch[1]}`);
      assert.equal(cardAfterPlates.includes('차량번호 찾는 중...'), false);
      assert.equal(await page.locator('#VHRNO').inputValue(), '', 'plate must never be auto-filled before click');

      const chipLabel = `123가4568 · ${percent}%`;
      await clickClosedShadowButton(cdp, 'sr-autofill-card-host', chipLabel);
      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '차량번호를 입력했습니다: 123가4568', 10000);
      await page.waitForFunction(() => document.getElementById('VHRNO').value === '123가4568', null, { timeout: 5000 });
      const afterClick = await page.evaluate(() => ({
        vhrno: document.getElementById('VHRNO').value,
        events: window.__vhrnoEvents,
      }));
      assert.equal(afterClick.vhrno, '123가4568');
      assert.ok(afterClick.events.input >= 1, `input events=${afterClick.events.input}`);
      assert.ok(afterClick.events.change >= 1, `change events=${afterClick.events.change}`);

      await page.evaluate(() => {
        document.getElementById('chkNoVhrNo').checked = true;
        document.getElementById('VHRNO').value = '';
        window.__vhrnoEvents = { input: 0, change: 0 };
      });
      await clickClosedShadowButton(cdp, 'sr-autofill-card-host', chipLabel);
      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '차량번호 없음이 선택되어 있어 입력하지 않았습니다', 10000);
      const afterNoVehicle = await page.evaluate(() => ({
        vhrno: document.getElementById('VHRNO').value,
        checked: document.getElementById('chkNoVhrNo').checked,
        events: window.__vhrnoEvents,
      }));
      assert.equal(afterNoVehicle.vhrno, '');
      assert.equal(afterNoVehicle.checked, true);
      assert.equal(afterNoVehicle.events.input, 0);
      assert.equal(afterNoVehicle.events.change, 0);

      const iframeSrc = await page.evaluate(() => Array.from(document.querySelectorAll('iframe'))
        .map(frame => frame.src)
        .find(src => src.startsWith('chrome-extension://') && src.includes('infer.html')) || '');
      assert.ok(iframeSrc, 'hidden infer iframe must exist');
      const serviceWorkerUrl = context.serviceWorkers()
        .map(worker => worker.url())
        .find(url => /^chrome-extension:\/\/[a-p]{32}\//.test(url)) || '';
      const extensionHosts = requests
        .map(url => url.match(/^chrome-extension:\/\/([^/]+)\//)?.[1])
        .filter(Boolean);
      const extId = serviceWorkerUrl
        ? new URL(serviceWorkerUrl).host
        : extensionHosts.find(host => /^[a-p]{32}$/.test(host)) || '';
      assert.match(extId, /^[a-p]{32}$/, `extension id unavailable: ${extId}`);
      const externalHttp = requests.filter(url => /^https?:\/\//.test(url) && !url.startsWith('https://www.safetyreport.go.kr/'));
      assert.deepEqual(externalHttp, [], `external HTTP requests must be zero: ${JSON.stringify(externalHttp)}`);
      for (const url of requests) {
        if (url.startsWith('https://www.safetyreport.go.kr/')) continue;
        assert.ok(url.startsWith(`chrome-extension://${extId}/`), `unexpected request: ${url} (extId=${extId}, iframeSrc=${iframeSrc})`);
      }
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/ort/ort-wasm-simd-threaded`)), 'real ORT wasm/mjs must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/plate_det_r5_fp32.onnx`)), 'real detector model must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/plate_rec_hd_v7_fp32.onnx`)), 'real v7 recognizer model must load');
      assert.equal(requests.some(url => url.includes('/models/moto_rec_v5_fp32.onnx')), false, 'two-wheel recognizer model must not load for one-line car plate');
      assert.deepEqual(errors, [], `page errors: ${JSON.stringify(errors)}`);
    } finally {
      await cdp.detach();
      await page.close();
    }
  } finally {
    if (context) await context.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const MOTO_SCENE_SCRIPT = async (spec) => {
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
  const bg = ctx.createLinearGradient(0, 0, 0, 720);
  bg.addColorStop(0, '#4a4f55');
  bg.addColorStop(0.55, '#33373c');
  bg.addColorStop(1, '#1b1e22');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1280, 720);
  ctx.fillStyle = '#23272c';
  rounded(330, 150, 620, 440, 90);
  ctx.fill();
  ctx.fillStyle = '#16191d';
  rounded(400, 190, 480, 150, 50);
  ctx.fill();
  ctx.fillStyle = '#8f1b20';
  rounded(540, 168, 200, 42, 16);
  ctx.fill();
  const { x, y, w, h, r = 18, border = 8 } = spec.plate;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
  rounded(x - 4, y + 6, w + 8, h + 4, r);
  ctx.fill();
  ctx.fillStyle = '#f7f7f3';
  rounded(x, y, w, h, r);
  ctx.fill();
  ctx.lineWidth = border;
  ctx.strokeStyle = spec.borderColor || '#111111';
  rounded(x + border / 2, y + border / 2, w - border, h - border, r - border / 2);
  ctx.stroke();
  ctx.fillStyle = spec.textColor || '#0a0a0a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `800 ${spec.topSize || 72}px "Noto Sans CJK KR", "Noto Sans KR", sans-serif`;
  ctx.fillText(spec.top, x + w / 2, y + h * 0.29);
  ctx.font = `800 ${spec.bottomSize || 80}px "Noto Sans CJK KR", "Noto Sans KR", sans-serif`;
  ctx.fillText(spec.bottom, x + w / 2, y + h * 0.71);
  return canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
};

test('real ORT WASM full stack: two-wheel new 1너84040 and old 서울강남바1234 plates use moto_rec_v5_fp32 config and click-only apply', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-moto-e2e-'));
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
    for (const name of [
      'manifest.json',
      'infer.html',
      'infer.js',
      'ort/ort-wasm-simd-threaded.wasm',
      'ort/ort-wasm-simd-threaded.mjs',
      'models/plate_det_r5_fp32.onnx',
      'models/moto_rec_v5_fp32.onnx',
      'models/moto_config.json',
    ]) {
      assert.ok(existsSync(join(extensionDir, name)), `unpacked build missing ${name}`);
    }

    const scenarios = [
      {
        name: '2026 new two-wheel plate',
        plate: '1너84040',
        params: {
          top: '1너8',
          bottom: '4040',
          plate: { x: 480, y: 272, w: 320, h: 175 },
        },
      },
      {
        name: 'old two-line sigungu two-wheel plate',
        plate: '서울강남바1234',
        params: {
          top: '서울 강남',
          bottom: '바 1234',
          borderColor: '#1d4e89',
          textColor: '#1d4e89',
          topSize: 50,
          bottomSize: 68,
          plate: { x: 480, y: 272, w: 320, h: 175 },
        },
      },
    ];

    for (let index = 0; index < scenarios.length; index++) {
      const scenario = scenarios[index];
      const profileDir = await mkdtemp(join(dir, `profile-${index}-`));
      context = await chromium.launchPersistentContext(profileDir, {
        executablePath: findChromiumExecutable(),
        headless: true,
        viewport: { width: 1280, height: 1400 },
        args: ['--no-sandbox', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
      });
      const registered = context.waitForEvent('serviceworker');
      registered.catch(() => {});
      if (!context.serviceWorkers()[0]) await Promise.race([registered, new Promise(resolve => setTimeout(resolve, 3000))]);

      const generatorPage = await context.newPage();
      let canvasJpegBase64 = '';
      try {
        await generatorPage.goto('about:blank');
        canvasJpegBase64 = await generatorPage.evaluate(`(${MOTO_SCENE_SCRIPT})(${JSON.stringify(scenario.params)})`);
      } finally {
        await generatorPage.close();
      }
      assert.ok(canvasJpegBase64 && canvasJpegBase64.length > 1000, `${scenario.name}: canvas JPEG must not be empty`);
      const canvasJpeg = Buffer.from(canvasJpegBase64, 'base64');
      const exifTemplate = makeCameraJpegBytes();
      const app1Segment = exifTemplate.subarray(2, exifTemplate.length - 2);
      assert.equal(app1Segment[0], 0xFF);
      assert.equal(app1Segment[1], 0xE1);
      const sceneJpeg = Buffer.concat([canvasJpeg.subarray(0, 2), app1Segment, canvasJpeg.subarray(2)]);
      const photoPath = join(dir, `moto-scene-${index}.jpg`);
      const lastModifiedDate = new Date(2020, 0, 2, 3, 4, 5);
      await writeFile(photoPath, sceneJpeg);
      await utimes(photoPath, lastModifiedDate, lastModifiedDate);

      const requests = [];
      context.on('request', request => requests.push(request.url()));
      await context.route('https://www.safetyreport.go.kr/**', route => {
        if (route.request().resourceType() === 'document') {
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
        }
        return route.fulfill({ status: 204, body: '' });
      });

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
        await page.evaluate(() => {
          window.__vhrnoEvents = { input: 0, change: 0 };
          const input = document.getElementById('VHRNO');
          input.addEventListener('input', () => { window.__vhrnoEvents.input += 1; });
          input.addEventListener('change', () => { window.__vhrnoEvents.change += 1; });
        });

        const inputNode = await findClosedShadowInput(cdp, 'sr-autofill-card-host');
        await cdp.send('DOM.setFileInputFiles', { files: [photoPath], nodeId: inputNode.nodeId });
        const remoteInput = await cdp.send('DOM.resolveNode', { nodeId: inputNode.nodeId });
        await cdp.send('Runtime.callFunctionOn', {
          objectId: remoteInput.object.objectId,
          functionDeclaration: 'function(){ if (this.files && this.files.length) this.dispatchEvent(new Event("change", { bubbles: true })); }',
          returnByValue: true,
        });

        await waitForShadowText(page, cdp, 'sr-autofill-card-host', '촬영 시각 적용됨: 2026. 11. 15. 08:35', 15000);
        await waitForShadowText(page, cdp, 'sr-autofill-card-host', '사진에 저장된 위치 적용됨', 15000);
        assert.equal(await page.locator('#VHRNO').inputValue(), '', `${scenario.name}: plate must stay empty before chip is shown`);

        await waitForShadowText(page, cdp, 'sr-autofill-card-host', `${scenario.plate} · `, 90000);
        await waitForShadowTextGone(page, cdp, 'sr-autofill-card-host', '차량번호 찾는 중...', 10000);
        const cardAfterPlates = await closedShadowText(cdp, 'sr-autofill-card-host');
        const chipMatch = cardAfterPlates.match(new RegExp(`${scenario.plate} · (\\d+)%`));
        assert.ok(chipMatch, `${scenario.name}: plate chip label missing: ${cardAfterPlates}`);
        const percent = Number(chipMatch[1]);
        assert.ok(Number.isInteger(percent) && percent >= 1 && percent <= 100, `${scenario.name}: percent=${chipMatch[1]}`);
        assert.equal(cardAfterPlates.includes('차량번호 찾는 중...'), false, `${scenario.name}: searching text must disappear`);
        assert.equal(await page.locator('#VHRNO').inputValue(), '', `${scenario.name}: plate must never be auto-filled before click`);

        const chipLabel = `${scenario.plate} · ${percent}%`;
        await clickClosedShadowButton(cdp, 'sr-autofill-card-host', chipLabel);
        await waitForShadowText(page, cdp, 'sr-autofill-card-host', `차량번호를 입력했습니다: ${scenario.plate}`, 10000);
        await page.waitForFunction(plate => document.getElementById('VHRNO').value === plate, scenario.plate, { timeout: 5000 });
        const afterClick = await page.evaluate(() => ({
          vhrno: document.getElementById('VHRNO').value,
          events: window.__vhrnoEvents,
        }));
        assert.equal(afterClick.vhrno, scenario.plate, `${scenario.name}: clicked plate value`);
        assert.ok(afterClick.events.input >= 1, `${scenario.name}: input events=${afterClick.events.input}`);
        assert.ok(afterClick.events.change >= 1, `${scenario.name}: change events=${afterClick.events.change}`);

        const iframeSrc = await page.evaluate(() => Array.from(document.querySelectorAll('iframe'))
          .map(frame => frame.src)
          .find(src => src.startsWith('chrome-extension://') && src.includes('infer.html')) || '');
        assert.ok(iframeSrc, `${scenario.name}: hidden infer iframe must exist`);
        const serviceWorkerUrl = context.serviceWorkers()
          .map(worker => worker.url())
          .find(url => /^chrome-extension:\/\/[a-p]{32}\//.test(url)) || '';
        const extensionHosts = requests
          .map(url => url.match(/^chrome-extension:\/\/([^/]+)\//)?.[1])
          .filter(Boolean);
        const extId = serviceWorkerUrl
          ? new URL(serviceWorkerUrl).host
          : extensionHosts.find(host => /^[a-p]{32}$/.test(host)) || '';
        assert.match(extId, /^[a-p]{32}$/, `${scenario.name}: extension id unavailable: ${extId}`);
        const externalHttp = requests.filter(url => /^https?:\/\//.test(url) && !url.startsWith('https://www.safetyreport.go.kr/'));
        assert.deepEqual(externalHttp, [], `${scenario.name}: external HTTP requests must be zero: ${JSON.stringify(externalHttp)}`);
        for (const url of requests) {
          if (url.startsWith('https://www.safetyreport.go.kr/')) continue;
          assert.ok(url.startsWith(`chrome-extension://${extId}/`), `${scenario.name}: unexpected request: ${url} (extId=${extId}, iframeSrc=${iframeSrc})`);
        }
        assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/ort/ort-wasm-simd-threaded`)), `${scenario.name}: real ORT wasm/mjs must load`);
        assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/plate_det_r5_fp32.onnx`)), `${scenario.name}: real detector model must load`);
        assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/moto_config.json`)), `${scenario.name}: real moto config must load`);
        assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/moto_rec_v5_fp32.onnx`)), `${scenario.name}: real moto recognizer model must load`);
        assert.deepEqual(errors, [], `${scenario.name}: page errors: ${JSON.stringify(errors)}`);
      } finally {
        await cdp.detach();
        await page.close();
        await context.close();
        context = null;
      }
    }
  } finally {
    if (context) await context.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const VIOFO_SCREEN_SCENE_SCRIPT = async (spec) => {
  await document.fonts.ready;
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, 560);
  sky.addColorStop(0, '#5f7896');
  sky.addColorStop(1, '#a5bcc8');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 1920, 560);
  const road = ctx.createLinearGradient(0, 560, 0, 1080);
  road.addColorStop(0, '#50555c');
  road.addColorStop(1, '#272b30');
  ctx.fillStyle = road;
  ctx.fillRect(0, 560, 1920, 520);
  ctx.strokeStyle = '#d2d2be';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(860, 700);
  ctx.lineTo(960, 1080);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(700, 700);
  ctx.lineTo(800, 1080);
  ctx.stroke();
  const band = ctx.createLinearGradient(0, 930, 0, 1080);
  band.addColorStop(0, 'rgba(0,0,0,0.35)');
  band.addColorStop(1, 'rgba(0,0,0,0.55)');
  ctx.fillStyle = band;
  ctx.fillRect(0, 930, 1920, 150);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `${spec.weight} ${spec.size}px "Noto Sans CJK KR", "Noto Sans KR", sans-serif`;
  ctx.lineJoin = 'round';
  ctx.lineWidth = spec.strokeWidth;
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#ffffff';
  for (const line of spec.lines) {
    ctx.strokeText(line.text, spec.x, line.y);
    ctx.fillText(line.text, spec.x, line.y);
  }
  return canvas.toDataURL('image/jpeg', 0.92).split(',')[1];
};

test('real ORT WASM full stack: EXIF-less VIOFO dashcam screen reads datetime and GPS from pixels despite file mtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-osd-viofo-e2e-'));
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
    for (const name of [
      'manifest.json',
      'infer.html',
      'infer.js',
      'ort/ort-wasm-simd-threaded.wasm',
      'ort/ort-wasm-simd-threaded.mjs',
      'models/osd_config.json',
      'models/osd_det_v4_fp32.onnx',
      'models/osd_rec_v3_fp32.onnx',
    ]) {
      assert.ok(existsSync(join(extensionDir, name)), `unpacked build missing ${name}`);
    }

    const profileDir = await mkdtemp(join(dir, 'profile-'));
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: findChromiumExecutable(),
      headless: true,
      viewport: { width: 1280, height: 1400 },
      args: ['--no-sandbox', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    const registered = context.waitForEvent('serviceworker');
    registered.catch(() => {});
    if (!context.serviceWorkers()[0]) await Promise.race([registered, new Promise(resolve => setTimeout(resolve, 3000))]);

    const generatorPage = await context.newPage();
    let canvasJpegBase64 = '';
    try {
      await generatorPage.goto('about:blank');
      const sceneSpec = {
        size: 44,
        weight: 700,
        strokeWidth: 6,
        x: 48,
        lines: [
          { text: '2026-08-07 17:02:19', y: 952 },
          { text: 'N:37.5474 E:126.8167', y: 1008 },
        ],
      };
      canvasJpegBase64 = await generatorPage.evaluate(`(${VIOFO_SCREEN_SCENE_SCRIPT})(${JSON.stringify(sceneSpec)})`);
    } finally {
      await generatorPage.close();
    }
    assert.ok(canvasJpegBase64 && canvasJpegBase64.length > 1000, 'canvas JPEG must not be empty');
    const sceneJpeg = Buffer.from(canvasJpegBase64, 'base64');
    assert.equal(hasApp1Segment(sceneJpeg), false, 'synthetic VIOFO JPEG must not contain an EXIF APP1 segment');

    const photoPath = join(dir, 'viofo-no-exif.jpg');
    const lastModifiedDate = new Date(2020, 0, 2, 3, 4, 5);
    await writeFile(photoPath, sceneJpeg);
    await utimes(photoPath, lastModifiedDate, lastModifiedDate);
    const expectedLastModified = Math.floor((await stat(photoPath)).mtimeMs);

    const requests = [];
    context.on('request', request => requests.push(request.url()));
    await context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
      }
      return route.fulfill({ status: 204, body: '' });
    });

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

      const inputNode = await findClosedShadowInput(cdp, 'sr-autofill-card-host');
      await cdp.send('DOM.setFileInputFiles', { files: [photoPath], nodeId: inputNode.nodeId });
      const remoteInput = await cdp.send('DOM.resolveNode', { nodeId: inputNode.nodeId });
      await cdp.send('Runtime.callFunctionOn', {
        objectId: remoteInput.object.objectId,
        functionDeclaration: 'function(){ if (this.files && this.files.length) this.dispatchEvent(new Event("change", { bubbles: true })); }',
        returnByValue: true,
      });

      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '사진 화면에서 읽은 촬영 시각 적용됨: 2026. 08. 07. 17:02', 90000);
      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '사진 화면에서 읽은 위치 적용됨', 15000);
      await waitForShadowTextGone(page, cdp, 'sr-autofill-card-host', '사진 화면의 촬영 시각·위치를 찾는 중...', 15000);

      await page.waitForFunction(() => document.getElementById('DEVEL_DATE').value === '2026. 08. 07.'
        && document.getElementById('DEVEL_TIME_HH').value === '17'
        && document.getElementById('DEVEL_TIME_MM').value === '02'
        && document.getElementById('DEVEL_TIME').value === '17:02', null, { timeout: 5000 });

      const form = await page.evaluate(() => ({
        date: document.getElementById('DEVEL_DATE').value,
        hh: document.getElementById('DEVEL_TIME_HH').value,
        mm: document.getElementById('DEVEL_TIME_MM').value,
        time: document.getElementById('DEVEL_TIME').value,
        lat: Number(document.getElementById('C_A_W').value),
        lon: Number(document.getElementById('C_A_E').value),
        vhrno: document.getElementById('VHRNO').value,
      }));
      assert.equal(form.date, '2026. 08. 07.');
      assert.equal(form.hh, '17');
      assert.equal(form.mm, '02');
      assert.equal(form.time, '17:02');
      assert.ok(Math.abs(form.lat - 37.5474) < 0.0005, `lat=${form.lat}`);
      assert.ok(Math.abs(form.lon - 126.8167) < 0.0005, `lon=${form.lon}`);
      assert.equal(form.vhrno, '', 'plate must never be auto-filled');

      const observed = await page.evaluate(() => JSON.parse(JSON.stringify({ e2e: window.__e2e })));
      assert.equal(observed.e2e.loadFilesCalls, 1);
      assert.equal(observed.e2e.observedFiles.length, 1);
      assert.equal(observed.e2e.observedFiles[0].lastModified, expectedLastModified);
      const observedDate = new Date(observed.e2e.observedFiles[0].lastModified);
      assert.equal(observedDate.getFullYear(), 2020);
      assert.equal(observedDate.getMonth(), 0);
      assert.equal(observedDate.getDate(), 2);
      assert.equal(observed.e2e.clickOnePlaceCalls.length, 1);
      assert.ok(Math.abs(observed.e2e.clickOnePlaceCalls[0].lat - 37.5474) < 0.0005);
      assert.ok(Math.abs(observed.e2e.clickOnePlaceCalls[0].lon - 126.8167) < 0.0005);

      const cardText = await closedShadowCardText(cdp, 'sr-autofill-card-host');
      assert.ok(cardText.includes('사진 화면에서 읽은 촬영 시각 적용됨: 2026. 08. 07. 17:02'), `card text: ${cardText}`);
      assert.ok(cardText.includes('사진 화면에서 읽은 위치 적용됨'), `card text: ${cardText}`);
      assert.equal(cardText.includes('사진 화면의 촬영 시각·위치를 찾는 중...'), false);
      for (const forbidden of ['EXIF', 'OSD', 'ONNX', 'WASM', 'OCR', 'AI', '모델', 'PC']) {
        assert.equal(cardText.includes(forbidden), false, `forbidden card term ${forbidden}: ${cardText}`);
      }

      const serviceWorkerUrl = context.serviceWorkers()
        .map(worker => worker.url())
        .find(url => /^chrome-extension:\/\/[a-p]{32}\//.test(url)) || '';
      const extensionHosts = requests
        .map(url => url.match(/^chrome-extension:\/\/([^/]+)\//)?.[1])
        .filter(Boolean);
      const extId = serviceWorkerUrl
        ? new URL(serviceWorkerUrl).host
        : extensionHosts.find(host => /^[a-p]{32}$/.test(host)) || '';
      assert.match(extId, /^[a-p]{32}$/, `extension id unavailable: ${extId}`);
      const externalHttp = requests.filter(url => /^https?:\/\//.test(url) && !url.startsWith('https://www.safetyreport.go.kr/'));
      assert.deepEqual(externalHttp, [], `external HTTP requests must be zero: ${JSON.stringify(externalHttp)}`);
      for (const url of requests) {
        if (url.startsWith('https://www.safetyreport.go.kr/')) continue;
        assert.ok(url.startsWith(`chrome-extension://${extId}/`), `unexpected request: ${url} (extId=${extId})`);
      }
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/ort/ort-wasm-simd-threaded`)), 'real ORT wasm/mjs must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/osd_config.json`)), 'real osd config must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/osd_det_v4_fp32.onnx`)), 'real OSD detector model must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/osd_rec_v3_fp32.onnx`)), 'real OSD recognizer model must load');
      assert.deepEqual(errors, [], `page errors: ${JSON.stringify(errors)}`);
    } finally {
      await cdp.detach();
      await page.close();
    }
  } finally {
    if (context) await context.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const SAVED_TIME_BANNER_SCENE_SCRIPT = async (spec) => {
  await document.fonts.ready;
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d');
  const bg = ctx.createLinearGradient(0, 0, 0, 1080);
  bg.addColorStop(0, '#2d3037');
  bg.addColorStop(1, '#565f63');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1920, 1080);
  ctx.fillStyle = '#121418';
  ctx.fillRect(0, spec.bandY, 1920, spec.size + 38);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `${spec.weight} ${spec.size}px "Noto Sans CJK KR", "Noto Sans KR", sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(spec.text, spec.x, spec.y);
  return canvas.toDataURL('image/jpeg', 0.92).split(',')[1];
};

test('real ORT WASM full stack: EXIF-less saved-time banner is rejected by OSD negative context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-osd-neg-e2e-'));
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
    for (const name of [
      'manifest.json',
      'infer.html',
      'infer.js',
      'ort/ort-wasm-simd-threaded.wasm',
      'ort/ort-wasm-simd-threaded.mjs',
      'models/osd_config.json',
      'models/osd_det_v4_fp32.onnx',
      'models/osd_rec_v3_fp32.onnx',
    ]) {
      assert.ok(existsSync(join(extensionDir, name)), `unpacked build missing ${name}`);
    }

    const profileDir = await mkdtemp(join(dir, 'profile-'));
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: findChromiumExecutable(),
      headless: true,
      viewport: { width: 1280, height: 1400 },
      args: ['--no-sandbox', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    const registered = context.waitForEvent('serviceworker');
    registered.catch(() => {});
    if (!context.serviceWorkers()[0]) await Promise.race([registered, new Promise(resolve => setTimeout(resolve, 3000))]);

    const generatorPage = await context.newPage();
    let canvasJpegBase64 = '';
    try {
      await generatorPage.goto('about:blank');
      const sceneSpec = {
        size: 34,
        weight: 400,
        x: 60,
        y: 60,
        bandY: 44,
        text: '저장일시: 2026-08-07 17:02:19',
      };
      canvasJpegBase64 = await generatorPage.evaluate(`(${SAVED_TIME_BANNER_SCENE_SCRIPT})(${JSON.stringify(sceneSpec)})`);
    } finally {
      await generatorPage.close();
    }
    assert.ok(canvasJpegBase64 && canvasJpegBase64.length > 1000, 'canvas JPEG must not be empty');
    const sceneJpeg = Buffer.from(canvasJpegBase64, 'base64');
    assert.equal(hasApp1Segment(sceneJpeg), false, 'synthetic saved-time JPEG must not contain an EXIF APP1 segment');

    const photoPath = join(dir, 'saved-time-banner-no-exif.jpg');
    const lastModifiedDate = new Date(2020, 0, 2, 3, 4, 5);
    await writeFile(photoPath, sceneJpeg);
    await utimes(photoPath, lastModifiedDate, lastModifiedDate);

    const requests = [];
    context.on('request', request => requests.push(request.url()));
    await context.route('https://www.safetyreport.go.kr/**', route => {
      if (route.request().resourceType() === 'document') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_HTML });
      }
      return route.fulfill({ status: 204, body: '' });
    });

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

      const inputNode = await findClosedShadowInput(cdp, 'sr-autofill-card-host');
      await cdp.send('DOM.setFileInputFiles', { files: [photoPath], nodeId: inputNode.nodeId });
      const remoteInput = await cdp.send('DOM.resolveNode', { nodeId: inputNode.nodeId });
      await cdp.send('Runtime.callFunctionOn', {
        objectId: remoteInput.object.objectId,
        functionDeclaration: 'function(){ if (this.files && this.files.length) this.dispatchEvent(new Event("change", { bubbles: true })); }',
        returnByValue: true,
      });

      await waitForShadowText(page, cdp, 'sr-autofill-card-host', '사진 1장을 첨부했습니다.', 15000);
      await waitForShadowTextGone(page, cdp, 'sr-autofill-card-host', '사진 화면의 촬영 시각·위치를 찾는 중...', 90000);
      await waitForShadowTextGone(page, cdp, 'sr-autofill-card-host', '차량번호 찾는 중...', 90000);

      await page.waitForFunction(() => document.getElementById('DEVEL_DATE').value === '2020. 01. 02.', null, { timeout: 5000 });
      const form = await page.evaluate(() => ({
        date: document.getElementById('DEVEL_DATE').value,
        vhrno: document.getElementById('VHRNO').value,
      }));
      assert.equal(form.date, '2020. 01. 02.');
      assert.equal(form.vhrno, '');

      const cardText = await closedShadowCardText(cdp, 'sr-autofill-card-host');
      assert.equal(cardText.includes('사진 화면에서 읽은 촬영 시각 적용됨'), false, `card text: ${cardText}`);
      assert.equal(cardText.includes('2026. 08. 07.'), false, `card text: ${cardText}`);
      assert.equal(cardText.includes('사진 화면에서 읽은 위치 적용됨'), false, `card text: ${cardText}`);

      const serviceWorkerUrl = context.serviceWorkers()
        .map(worker => worker.url())
        .find(url => /^chrome-extension:\/\/[a-p]{32}\//.test(url)) || '';
      const extensionHosts = requests
        .map(url => url.match(/^chrome-extension:\/\/([^/]+)\//)?.[1])
        .filter(Boolean);
      const extId = serviceWorkerUrl
        ? new URL(serviceWorkerUrl).host
        : extensionHosts.find(host => /^[a-p]{32}$/.test(host)) || '';
      assert.match(extId, /^[a-p]{32}$/, `extension id unavailable: ${extId}`);
      const externalHttp = requests.filter(url => /^https?:\/\//.test(url) && !url.startsWith('https://www.safetyreport.go.kr/'));
      assert.deepEqual(externalHttp, [], `external HTTP requests must be zero: ${JSON.stringify(externalHttp)}`);
      for (const url of requests) {
        if (url.startsWith('https://www.safetyreport.go.kr/')) continue;
        assert.ok(url.startsWith(`chrome-extension://${extId}/`), `unexpected request: ${url} (extId=${extId})`);
      }
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/ort/ort-wasm-simd-threaded`)), 'real ORT wasm/mjs must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/osd_config.json`)), 'real osd config must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/osd_det_v4_fp32.onnx`)), 'real OSD detector model must load');
      assert.ok(requests.some(url => url.startsWith(`chrome-extension://${extId}/models/osd_rec_v3_fp32.onnx`)), 'real OSD recognizer model must load');
      assert.deepEqual(errors, [], `page errors: ${JSON.stringify(errors)}`);
    } finally {
      await cdp.detach();
      await page.close();
    }
  } finally {
    if (context) await context.close();
    await rm(dir, { recursive: true, force: true });
  }
});
