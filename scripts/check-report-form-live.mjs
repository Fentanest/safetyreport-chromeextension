// Opt-in live contract check on the public report form (not part of offline npm test).
// No login, report submission, or production account data. Uses only synthetic 1x1 JPEG files.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { chromium } from 'playwright-core';

const TARGET_URL = 'https://www.safetyreport.go.kr/#safereport/safereport3';
const SYNTHETIC_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
const SYNTHETIC_LAST_MODIFIED = new Date(2020, 0, 2, 3, 4, 5).getTime();
const REQUIRED_IDS = [
  'frmSafeReport',
  'raonkuploader_holder_kupload1',
  'raonkuploader_frame_kupload1',
  'DEVEL_DATE',
  'DEVEL_TIME_HH',
  'DEVEL_TIME_MM',
  'DEVEL_TIME',
  'VHRNO',
  'chkNoVhrNo',
  'C_A_W',
  'C_A_E',
  'add1',
  'C_A_TITLE',
  'C_A_CONTENTS',
];
const V2_STATUS_IDS = [
  'sttemntNo',
  'aiCrrctCheck',
  'ssnpcType',
];
const REQUIRED_FUNCTIONS = [
  'RAONKUPLOAD.AddLocalFileObjectWithCallback',
  'RAONKUPLOAD.GetListInfo',
  '$$.loadFiles',
  '$$.clickOnePlace',
  '$$.alertDevelDtmChanged',
  '$$.fnGoNext',
  '$$.fnCntnsSafeReport',
  'RAONKUPLOAD_AfterAddFile',
  'RAONKUPLOAD_AfterAddAllFile',
];
const DIRECT_REPORT_HARD_CAPS = {
  maxCount: 4,
  maxVideoBytes: 129_000_000,
  maxImageBytes: 28_000_000,
  maxTotalBytes: 178_000_000,
};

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

const profile = await mkdtemp(join(tmpdir(), 'sr-report-form-live-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: findChromiumExecutable(),
  headless: true,
  viewport: { width: 1366, height: 900 },
  args: ['--no-sandbox'],
});

try {
  const page = await context.newPage();
  page.on('dialog', dialog => dialog.dismiss());
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('#frmSafeReport').waitFor({ timeout: 30000 });
  await page.waitForLoadState('load');
  await page.waitForTimeout(1500);

  const blockedRequests = [];
  await page.route('**/*', async route => {
    const request = route.request();
    let host = '';
    try {
      host = new URL(request.url()).hostname;
    } catch {
      host = '';
    }
    const isSafetyReport = host === 'safetyreport.go.kr' || host.endsWith('.safetyreport.go.kr');
    if (isSafetyReport && request.method() !== 'GET') {
      blockedRequests.push({ url: request.url(), method: request.method() });
      await route.abort();
      return;
    }
    await route.continue();
  });

  const dom = await page.evaluate(({ ids, statusIds }) => {
    const missingIds = ids.filter(id => !document.getElementById(id));
    const missingSelectors = ['.input-group.date.develDate'].filter(selector => !document.querySelector(selector));
    const observedStatusIds = Object.fromEntries(statusIds.map(id => [id, !!document.getElementById(id)]));
    return { missingIds, missingSelectors, observedStatusIds, url: location.href, title: document.title };
  }, { ids: REQUIRED_IDS, statusIds: V2_STATUS_IDS });
  assert.deepEqual(dom.missingIds, [], `missing DOM ids: ${dom.missingIds.join(', ')}`);
  assert.deepEqual(dom.missingSelectors, [], `missing DOM selectors: ${dom.missingSelectors.join(', ')}`);

  const api = await page.evaluate(names => {
    const readPath = path => path.split('.').reduce((value, key) => value?.[key], window);
    const types = {};
    const arity = {};
    for (const name of names) {
      const value = readPath(name);
      types[name] = typeof value;
      arity[name] = typeof value === 'function' ? value.length : null;
    }
    const rawCfg = window.commUploadConfig && typeof window.commUploadConfig === 'object'
      ? window.commUploadConfig
      : null;
    const parseUnitBytes = value => {
      const match = /^(\d+(?:\.\d+)?)\s*(GB|MB|KB|B)?$/i.exec(String(value ?? '').trim());
      if (!match) return null;
      const amount = Number(match[1]);
      const unit = (match[2] || 'B').toUpperCase();
      if (unit === 'GB') return Math.round(amount * 1024 * 1024 * 1024);
      if (unit === 'MB') return Math.round(amount * 1024 * 1024);
      if (unit === 'KB') return Math.round(amount * 1024);
      return Math.round(amount);
    };
    const parseImageLimitBytes = cfg => {
      if (!cfg) return null;
      if (cfg.imageMax) return parseUnitBytes(cfg.imageMax);
      const byExt = String(cfg.MaxOneFileSizeByExtension || '');
      const limits = [];
      for (const part of byExt.split(',')) {
        const [ext, limit] = part.split('|').map(item => String(item || '').trim());
        if (['jpg', 'jpeg', 'png'].includes(ext.toLowerCase())) {
          const parsed = parseUnitBytes(limit);
          if (Number.isFinite(parsed)) limits.push(parsed);
        }
      }
      return limits.length > 0 ? Math.min(...limits) : null;
    };
    const uploadConfig = rawCfg
      ? {
          present: true,
          maxCount: Number(rawCfg.maxCount ?? rawCfg.MaxTotalFileCount),
          maxOneRaw: String(rawCfg.maxOne ?? rawCfg.MaxOneFileSize ?? ''),
          maxOneBytes: parseUnitBytes(rawCfg.maxOne ?? rawCfg.MaxOneFileSize),
          maxTotalRaw: String(rawCfg.maxTotal ?? rawCfg.MaxTotalFileSize ?? ''),
          maxTotalBytes: parseUnitBytes(rawCfg.maxTotal ?? rawCfg.MaxTotalFileSize),
          imageMaxBytes: parseImageLimitBytes(rawCfg),
          maxOneByExtensionRaw: String(rawCfg.MaxOneFileSizeByExtension ?? rawCfg.imageMax ?? ''),
        }
      : { present: false };
    return { types, arity, uploadConfig };
  }, REQUIRED_FUNCTIONS);
  for (const name of REQUIRED_FUNCTIONS) {
    assert.equal(api.types[name], 'function', `${name} must be a function`);
  }
  assert.ok(api.arity['RAONKUPLOAD.AddLocalFileObjectWithCallback'] >= 2, 'AddLocalFileObjectWithCallback expects a payload and callback');
  assert.ok(api.arity['RAONKUPLOAD.GetListInfo'] >= 1, 'GetListInfo expects a format argument');
  assert.ok(api.arity['$$.loadFiles'] >= 1, 'loadFiles expects a file');
  assert.ok(api.arity['$$.clickOnePlace'] >= 2, 'clickOnePlace expects latitude and longitude');
  assert.ok(api.arity['$$.fnGoNext'] >= 1, 'fnGoNext expects a step argument');
  if (api.uploadConfig.present) {
    if (Number.isFinite(api.uploadConfig.maxCount)) {
      assert.ok(api.uploadConfig.maxCount >= DIRECT_REPORT_HARD_CAPS.maxCount,
        `commUploadConfig maxCount below hard cap: ${api.uploadConfig.maxCount}`);
    }
    if (Number.isFinite(api.uploadConfig.maxOneBytes)) {
      assert.ok(api.uploadConfig.maxOneBytes >= DIRECT_REPORT_HARD_CAPS.maxVideoBytes,
        `commUploadConfig maxOne below hard cap: ${api.uploadConfig.maxOneBytes}`);
    }
    if (Number.isFinite(api.uploadConfig.maxTotalBytes)) {
      assert.ok(api.uploadConfig.maxTotalBytes >= DIRECT_REPORT_HARD_CAPS.maxTotalBytes,
        `commUploadConfig maxTotal below hard cap: ${api.uploadConfig.maxTotalBytes}`);
    }
    if (Number.isFinite(api.uploadConfig.imageMaxBytes)) {
      assert.ok(api.uploadConfig.imageMaxBytes >= DIRECT_REPORT_HARD_CAPS.maxImageBytes,
        `commUploadConfig imageMax below hard cap: ${api.uploadConfig.imageMaxBytes}`);
    }
  }

  const injection = await page.evaluate(async ({ base64, lastModified, timeoutMs }) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const names = ['sr-synthetic-a.jpg', 'sr-synthetic-b.jpg'];
    const files = names.map(name => new File([bytes], name, { type: 'image/jpeg', lastModified }));
    const uploadIdEl = document.getElementById('uploadId');
    const uploadId = uploadIdEl && uploadIdEl.value ? uploadIdEl.value : 'kupload1';

    const observed = {
      loadFilesFiles: [],
      addCalls: [],
      afterAddFile: 0,
      afterAddAllFile: 0,
      alertDevelDtmChanged: 0,
    };
    const originalLoadFiles = window.$$.loadFiles;
    const originalAfterAddFile = window.RAONKUPLOAD_AfterAddFile;
    const originalAfterAddAllFile = window.RAONKUPLOAD_AfterAddAllFile;
    const originalAlert = window.$$.alertDevelDtmChanged;
    let wrapperApplied = false;
    window.$$.loadFiles = function patchedLoadFiles(file, dataArray) {
      observed.loadFilesFiles.push({
        name: file?.name,
        type: file?.type,
        size: file?.size,
        lastModified: file?.lastModified,
      });
      return originalLoadFiles.apply(this, arguments);
    };
    window.RAONKUPLOAD_AfterAddFile = function patchedAfterAddFile() {
      observed.afterAddFile += 1;
      return typeof originalAfterAddFile === 'function' ? originalAfterAddFile.apply(this, arguments) : undefined;
    };
    window.RAONKUPLOAD_AfterAddAllFile = function patchedAfterAddAllFile() {
      observed.afterAddAllFile += 1;
      return typeof originalAfterAddAllFile === 'function' ? originalAfterAddAllFile.apply(this, arguments) : undefined;
    };
    window.$$.alertDevelDtmChanged = function patchedAlertDevelDtmChanged() {
      observed.alertDevelDtmChanged += 1;
      return typeof originalAlert === 'function' ? originalAlert.apply(this, arguments) : undefined;
    };
    wrapperApplied = true;

    const countList = info => {
      if (Array.isArray(info)) return info.length;
      if (!info || typeof info !== 'object') return null;
      return (Array.isArray(info.newFile) ? info.newFile.length : 0)
        + (Array.isArray(info.webFile) ? info.webFile.length : 0);
    };
    const listBefore = (() => {
      try {
        return countList(window.RAONKUPLOAD.GetListInfo('array', uploadId));
      } catch {
        return null;
      }
    })();

    const readerPromises = [];
    const readerProto = window.FileReader && window.FileReader.prototype;
    const originalReadAsDataURL = readerProto && readerProto.readAsDataURL;
    const patchedReadAsDataURL = typeof originalReadAsDataURL === 'function'
      ? function trackedReadAsDataURL() {
        const reader = this;
        const promise = new Promise(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          try {
            reader.addEventListener('loadend', finish, { once: true });
          } catch {
            finish();
          }
          if (reader.readyState === 2) finish();
        });
        readerPromises.push(promise);
        return originalReadAsDataURL.apply(this, arguments);
      }
      : null;
    if (patchedReadAsDataURL) readerProto.readAsDataURL = patchedReadAsDataURL;

    let callbackResult = null;
    let callbackDone = false;
    const callbackPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!callbackDone) reject(new Error('CALLBACK_TIMEOUT'));
      }, timeoutMs);
      try {
        window.RAONKUPLOAD.AddLocalFileObjectWithCallback(
          { fileDataArray: files.map(object => ({ object })) },
          result => {
            callbackDone = true;
            callbackResult = result;
            clearTimeout(timer);
            resolve();
          },
          uploadId
        );
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
    try {
      await callbackPromise;
      let waited = 0;
      while (waited < readerPromises.length) {
        const batch = readerPromises.slice(waited);
        waited = readerPromises.length;
        await Promise.race([
          Promise.all(batch),
          new Promise((_, reject) => setTimeout(() => reject(new Error('READER_TIMEOUT')), timeoutMs)),
        ]);
      }
    } finally {
      if (readerProto && patchedReadAsDataURL && readerProto.readAsDataURL === patchedReadAsDataURL) {
        readerProto.readAsDataURL = originalReadAsDataURL;
      }
      if (wrapperApplied) {
        window.$$.loadFiles = originalLoadFiles;
        window.RAONKUPLOAD_AfterAddFile = originalAfterAddFile;
        window.RAONKUPLOAD_AfterAddAllFile = originalAfterAddAllFile;
        window.$$.alertDevelDtmChanged = originalAlert;
      }
    }

    const listAfter = (() => {
      try {
        return countList(window.RAONKUPLOAD.GetListInfo('array', uploadId));
      } catch {
        return null;
      }
    })();

    const readField = id => {
      const el = document.getElementById(id);
      return el ? String(el.value ?? el.textContent ?? '') : '';
    };
    const beforeTimeTrigger = {
      develDate: readField('DEVEL_DATE'),
      develHH: readField('DEVEL_TIME_HH'),
      develMM: readField('DEVEL_TIME_MM'),
      develTime: readField('DEVEL_TIME'),
    };
    try {
      if (typeof window.$ === 'function') {
        window.$('#DEVEL_TIME_HH').trigger('change');
        window.$('#DEVEL_TIME_MM').trigger('change');
      }
    } catch {
      // Report the raw form state instead of throwing inside the page.
    }
    const afterTimeTrigger = {
      develDate: readField('DEVEL_DATE'),
      develHH: readField('DEVEL_TIME_HH'),
      develMM: readField('DEVEL_TIME_MM'),
      develTime: readField('DEVEL_TIME'),
    };

    return {
      expected: files.map(file => ({ name: file.name, type: file.type, size: file.size, lastModified: file.lastModified })),
      observed,
      listBefore,
      listAfter,
      callbackDone,
      callbackResult: callbackResult === null || callbackResult === undefined ? null : JSON.parse(JSON.stringify(callbackResult)),
      beforeTimeTrigger,
      afterTimeTrigger,
    };
  }, { base64: SYNTHETIC_JPEG_BASE64, lastModified: SYNTHETIC_LAST_MODIFIED, timeoutMs: 15000 });

  assert.equal(injection.callbackDone, true, 'AddLocalFileObjectWithCallback must call back');
  assert.equal(injection.observed.loadFilesFiles.length, 2, 'two synthetic files must pass through loadFiles');
  for (const [index, expected] of injection.expected.entries()) {
    const seen = injection.observed.loadFilesFiles[index];
    assert.equal(seen.name, expected.name);
    assert.equal(seen.size, expected.size);
    assert.equal(seen.lastModified, expected.lastModified, 'file lastModified must not be rewritten');
  }
  assert.ok(injection.observed.afterAddFile >= 2, 'RAONKUPLOAD_AfterAddFile must run per file');
  assert.ok(injection.observed.afterAddAllFile >= 1, 'RAONKUPLOAD_AfterAddAllFile must run');
  assert.match(injection.afterTimeTrigger.develDate, /^\d{4}\.\s?\d{2}\.\s?\d{2}\.$/, 'DEVEL_DATE must be set by the form');
  assert.equal(
    injection.afterTimeTrigger.develTime,
    `${injection.afterTimeTrigger.develHH}:${injection.afterTimeTrigger.develMM}`,
    'DEVEL_TIME must stay synchronized with HH/MM'
  );

  const lat = 37.5665;
  const lon = 126.9780;
  const beforeLocation = await page.evaluate(() => ({
    lat: document.getElementById('C_A_W')?.value ?? '',
    lon: document.getElementById('C_A_E')?.value ?? '',
    add1: String(document.getElementById('add1')?.value ?? document.getElementById('add1')?.textContent ?? ''),
  }));
  const clickReturn = await page.evaluate(({ lat, lon }) => {
    const result = window.$$.clickOnePlace(lat, lon);
    return { returned: result === undefined ? null : String(result) };
  }, { lat, lon });
  await page.waitForFunction(({ lat, lon }) => {
    const w = Number(document.getElementById('C_A_W')?.value);
    const e = Number(document.getElementById('C_A_E')?.value);
    return Number.isFinite(w) && Number.isFinite(e)
      && Math.abs(w - lat) < 0.001 && Math.abs(e - lon) < 0.001;
  }, { lat, lon }, { timeout: 15000 });
  const afterLocation = await page.evaluate(() => ({
    lat: document.getElementById('C_A_W')?.value ?? '',
    lon: document.getElementById('C_A_E')?.value ?? '',
    add1: String(document.getElementById('add1')?.value ?? document.getElementById('add1')?.textContent ?? ''),
  }));

  assert.equal(blockedRequests.length, 0, `blocked non-GET safetyreport requests: ${JSON.stringify(blockedRequests)}`);

  const report = {
    browser: await context.browser().version(),
    site: dom.url,
    title: dom.title,
    requiredIds: REQUIRED_IDS,
    observedStatusIds: dom.observedStatusIds,
    requiredFunctions: api.types,
    arity: api.arity,
    commUploadConfig: api.uploadConfig,
    injection: {
      ...injection,
      blockedRequests,
    },
    location: {
      before: beforeLocation,
      after: afterLocation,
      clickReturn,
    },
    guardedNonGetCount: blockedRequests.length,
  };
  console.log(JSON.stringify(report));
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
