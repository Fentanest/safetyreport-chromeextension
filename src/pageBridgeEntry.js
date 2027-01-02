const CHANNEL = 'sr-autofill-bridge-v1';
const HARD_SAFETY_TIMEOUT_MS = 5000;
const DATE_DOTS_PATTERN = /^\d{4}\.\s?\d{2}\.\s?\d{2}\.$/;
const HOUR_PATTERN = /^(?:[01]\d|2[0-3])$/;
const MINUTE_PATTERN = /^[0-5]\d$/;
const KOREA_MIN_LAT = 33.0;
const KOREA_MAX_LAT = 38.9;
const KOREA_MIN_LON = 124.5;
const KOREA_MAX_LON = 132.0;

export function installPageBridge(win = globalThis.window) {
  if (!win || win.__srAutofillBridgeV1Active) return false;
  win.__srAutofillBridgeV1Active = true;

  const doc = win.document;
  const byId = id => doc.getElementById(id);

  function readText(id) {
    const el = byId(id);
    if (!el) return '';
    return 'value' in el ? String(el.value ?? '') : String(el.textContent ?? '').trim();
  }

  function parseCoordinate(text) {
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  function readSnapshot() {
    const lat = parseCoordinate(readText('C_A_W'));
    const lon = parseCoordinate(readText('C_A_E'));
    const check = byId('chkNoVhrNo');
    return {
      develDate: readText('DEVEL_DATE'),
      develHH: readText('DEVEL_TIME_HH'),
      develMM: readText('DEVEL_TIME_MM'),
      develTime: readText('DEVEL_TIME'),
      lat,
      lon,
      add1: readText('add1'),
      vhrno: readText('VHRNO'),
      chkNoVhrNo: !!(check && check.checked),
      raonkFileCount: readFileCount(),
    };
  }

  function readSiteAfter() {
    return {
      develDate: readText('DEVEL_DATE'),
      develHH: readText('DEVEL_TIME_HH'),
      develMM: readText('DEVEL_TIME_MM'),
      develTime: readText('DEVEL_TIME'),
      lat: parseCoordinate(readText('C_A_W')),
      lon: parseCoordinate(readText('C_A_E')),
      add1: readText('add1'),
    };
  }

  function readUploadId() {
    const el = byId('uploadId');
    const value = el && 'value' in el ? String(el.value ?? '').trim() : '';
    return value || 'kupload1';
  }

  function countFileList(info) {
    if (Array.isArray(info)) return info.length;
    if (!info || typeof info !== 'object') return 0;
    const newCount = Array.isArray(info.newFile) ? info.newFile.length : 0;
    const webCount = Array.isArray(info.webFile) ? info.webFile.length : 0;
    return newCount + webCount;
  }

  function readFileCount() {
    try {
      const api = win.RAONKUPLOAD;
      if (!api || typeof api.GetListInfo !== 'function') return 0;
      return countFileList(api.GetListInfo('array', readUploadId()));
    } catch {
      return 0;
    }
  }

  function hasDatePicker() {
    try {
      const jq = win.$;
      if (typeof jq !== 'function') return false;
      const selection = jq('.input-group.date.develDate');
      return !!selection && typeof selection.datepicker === 'function';
    } catch {
      return false;
    }
  }

  function queryState() {
    const features = {
      hasForm: !!byId('frmSafeReport'),
      hasHolder: !!byId('raonkuploader_holder_kupload1'),
      hasFrame: !!byId('raonkuploader_frame_kupload1'),
      hasRaonkApi: typeof win.RAONKUPLOAD?.AddLocalFileObjectWithCallback === 'function',
      hasLoadFiles: typeof win.$$?.loadFiles === 'function',
      hasClickOnePlace: typeof win.$$?.clickOnePlace === 'function',
      hasDatePicker: hasDatePicker(),
      hasDate: !!byId('DEVEL_DATE'),
      hasHH: !!byId('DEVEL_TIME_HH'),
      hasMM: !!byId('DEVEL_TIME_MM'),
      hasVhrno: !!byId('VHRNO'),
      uploadId: readUploadId(),
    };
    return { ok: true, features, snapshot: readSnapshot() };
  }

  async function injectFiles(files) {
    const api = win.RAONKUPLOAD;
    if (!api || typeof api.AddLocalFileObjectWithCallback !== 'function') {
      return { ok: false, errorCode: 'RAONK_API_UNAVAILABLE' };
    }
    if (!Array.isArray(files)) return { ok: false, errorCode: 'INVALID_FILES' };

    const uploadId = readUploadId();
    const host = win.$$;
    const originalLoadFiles = host && typeof host.loadFiles === 'function' ? host.loadFiles : null;
    const readerPromises = [];
    let loadFilesCount = 0;
    let wrappedLoadFiles = null;
    let wrapperActive = false;

    const restoreLoadFiles = () => {
      if (!wrapperActive) return;
      wrapperActive = false;
      if (host && wrappedLoadFiles && host.loadFiles === wrappedLoadFiles) {
        if (originalLoadFiles) host.loadFiles = originalLoadFiles;
        else delete host.loadFiles;
      }
    };

    if (host && originalLoadFiles) {
      wrappedLoadFiles = function loadFilesWrapper(file, dataArray) {
        loadFilesCount += 1;
        const readerProto = win.FileReader && win.FileReader.prototype;
        const originalReadAsDataURL = readerProto && readerProto.readAsDataURL;
        let patchedRead = null;
        if (typeof originalReadAsDataURL === 'function') {
          patchedRead = function patchedReadAsDataURL() {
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
          };
          readerProto.readAsDataURL = patchedRead;
        }
        try {
          return originalLoadFiles.apply(this, arguments);
        } finally {
          if (readerProto && patchedRead && readerProto.readAsDataURL === patchedRead) {
            readerProto.readAsDataURL = originalReadAsDataURL;
          }
          patchedRead = null;
        }
      };
      host.loadFiles = wrappedLoadFiles;
      wrapperActive = true;
    }

    let callbackCalled = false;
    let callbackResult = null;
    let resolveCallback = null;
    const callbackPromise = new Promise(resolve => {
      resolveCallback = resolve;
    });
    let timedOut = false;
    let timeoutId = null;
    const timeoutPromise = new Promise(resolve => {
      timeoutId = win.setTimeout(() => {
        timedOut = true;
        resolve();
      }, HARD_SAFETY_TIMEOUT_MS);
    });

    try {
      api.AddLocalFileObjectWithCallback(
        { fileDataArray: files.map(object => ({ object })) },
        cbResult => {
          callbackCalled = true;
          callbackResult = cbResult;
          if (resolveCallback) resolveCallback();
        },
        uploadId
      );
      await Promise.race([callbackPromise, timeoutPromise]);
      let waited = 0;
      while (!timedOut && waited < readerPromises.length) {
        const batch = readerPromises.slice(waited);
        waited = readerPromises.length;
        await Promise.race([Promise.all(batch), timeoutPromise]);
      }
    } catch {
      win.clearTimeout(timeoutId);
      restoreLoadFiles();
      return { ok: false, errorCode: 'INJECT_FAILED' };
    } finally {
      if (!timedOut) win.clearTimeout(timeoutId);
      restoreLoadFiles();
    }

    if (timedOut) return { ok: false, errorCode: 'INJECT_TIMEOUT' };

    return {
      ok: true,
      injectedCount: files.length,
      filtered: callbackCalled && callbackResult && callbackResult.data ? callbackResult.data : [],
      totalCount: readFileCount(),
      loadFilesCount,
      siteAfter: readSiteAfter(),
    };
  }

  function applyDatetime(payload) {
    const dateDots = payload && payload.dateDots;
    const hh = payload && payload.hh;
    const mm = payload && payload.mm;
    if (typeof dateDots !== 'string' || !DATE_DOTS_PATTERN.test(dateDots)) {
      return { ok: false, errorCode: 'INVALID_DATETIME' };
    }
    if (typeof hh !== 'string' || !HOUR_PATTERN.test(hh) || typeof mm !== 'string' || !MINUTE_PATTERN.test(mm)) {
      return { ok: false, errorCode: 'INVALID_DATETIME' };
    }

    let dateApplied = false;
    try {
      const jq = win.$;
      if (typeof jq === 'function') {
        const selection = jq('.input-group.date.develDate');
        if (selection && typeof selection.datepicker === 'function') {
          selection.datepicker('setDate', dateDots);
          dateApplied = true;
        }
      }
    } catch {
      dateApplied = false;
    }
    if (!dateApplied) {
      const dateEl = byId('DEVEL_DATE');
      if (dateEl) {
        dateEl.value = dateDots;
        dateEl.dispatchEvent(new win.Event('change', { bubbles: true }));
      }
    }

    const applyTimeField = (id, value) => {
      const el = byId(id);
      if (!el) return false;
      el.value = value;
      let triggered = false;
      try {
        const jq = win.$;
        if (typeof jq === 'function') {
          const selection = jq(el);
          if (selection && typeof selection.trigger === 'function') {
            selection.trigger('change');
            triggered = true;
          }
        }
      } catch {
        triggered = false;
      }
      if (!triggered) el.dispatchEvent(new win.Event('change', { bubbles: true }));
      return true;
    };
    applyTimeField('DEVEL_TIME_HH', hh);
    applyTimeField('DEVEL_TIME_MM', mm);

    return {
      ok: true,
      applied: {
        develDate: readText('DEVEL_DATE'),
        develHH: readText('DEVEL_TIME_HH'),
        develMM: readText('DEVEL_TIME_MM'),
        develTime: readText('DEVEL_TIME'),
      },
    };
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const toRad = value => (value * Math.PI) / 180;
    const earthRadius = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
      + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function applyLocation(payload) {
    const lat = Number(payload && payload.lat);
    const lon = Number(payload && payload.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)
      || lat < KOREA_MIN_LAT || lat > KOREA_MAX_LAT
      || lon < KOREA_MIN_LON || lon > KOREA_MAX_LON) {
      return { ok: false, errorCode: 'INVALID_LOCATION' };
    }
    const currentLat = parseCoordinate(readText('C_A_W'));
    const currentLon = parseCoordinate(readText('C_A_E'));
    if (payload.skipIfSiteAlreadySet !== false
      && currentLat !== null && currentLon !== null
      && haversineMeters(currentLat, currentLon, lat, lon) <= 100) {
      return { ok: true, skippedReason: 'SITE_ALREADY_SET', lat: currentLat, lon: currentLon };
    }
    if (typeof win.$$?.clickOnePlace !== 'function') {
      return { ok: false, errorCode: 'CLICK_ONE_PLACE_UNAVAILABLE' };
    }
    win.$$.clickOnePlace(lat, lon);
    return { ok: true, applied: { lat, lon } };
  }

  function applyVehicle(payload) {
    const check = byId('chkNoVhrNo');
    if (check && check.checked) return { ok: false, errorCode: 'NO_VEHICLE_CHECKED' };
    const plate = payload && payload.plate;
    if (typeof plate !== 'string' || !plate.trim()) return { ok: false, errorCode: 'INVALID_PLATE' };
    const input = byId('VHRNO');
    if (!input) return { ok: false, errorCode: 'VHRNO_UNAVAILABLE' };
    input.value = plate;
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    return { ok: true, applied: { vhrno: input.value } };
  }

  win.addEventListener('message', event => {
    if (event.source !== win) return;
    if (event.origin !== win.location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== 'to-main') return;
    const requestId = data.requestId;
    const respond = payload => {
      win.postMessage({ channel: CHANNEL, dir: 'from-main', requestId, ...payload }, win.location.origin);
    };
    Promise.resolve().then(async () => {
      try {
        let result;
        switch (data.command) {
          case 'QUERY_STATE':
            result = queryState();
            break;
          case 'INJECT_FILES':
            result = await injectFiles(data.files);
            break;
          case 'APPLY_DATETIME':
            result = applyDatetime(data);
            break;
          case 'APPLY_LOCATION':
            result = applyLocation(data);
            break;
          case 'APPLY_VEHICLE':
            result = applyVehicle(data);
            break;
          default:
            result = { ok: false, errorCode: 'UNKNOWN_COMMAND' };
        }
        respond(result);
      } catch {
        respond({ ok: false, errorCode: 'BRIDGE_ERROR' });
      }
    });
  });
  return true;
}

if (typeof window !== 'undefined') installPageBridge(window);
