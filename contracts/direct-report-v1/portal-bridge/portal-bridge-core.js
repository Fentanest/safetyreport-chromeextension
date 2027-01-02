(function (root, factory) {
  var api = factory();
  if (root) root.__srPortalBridgeCore = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var HARD_SAFETY_TIMEOUT_MS = 5000;
  var DATE_DOTS_PATTERN = /^\d{4}\.\s?\d{2}\.\s?\d{2}\.$/;
  var HOUR_PATTERN = /^(?:[01]\d|2[0-3])$/;
  var MINUTE_PATTERN = /^[0-5]\d$/;
  var KOREA_MIN_LAT = 33.0;
  var KOREA_MAX_LAT = 38.9;
  var KOREA_MIN_LON = 124.5;
  var KOREA_MAX_LON = 132.0;
  var KST_OFFSET_MIN = -540;
  var REPORT_URL_FRAGMENT = '/api/v1/portal/safereport/safereport';
  var CONTINUE_HASH = '#safereport/safereport3';
  var LOGIN_PATH_PATTERN = /(?:\/|#)login(?:Form)?(?:\b|\/|\?|$)/i;

  var DEFAULT_POLICY = {
    approve: ['유형, 사진·동영상, 위치, 내용이 맞는지'],
    logOnly: ['등록되었습니다.', '발생일시는 사진/동영상 첨부시'],
    cooldown: ['60초 후에 다시 시도해 주세요.']
  };

  var PAUSE_REASONS = {
    AI_CORRECT_POPUP: 'AI_CORRECT_POPUP',
    UNKNOWN_DIALOG: 'UNKNOWN_DIALOG',
    SESSION_LOST: 'SESSION_LOST',
    HTTP_429: 'HTTP_429',
    SUBMIT_COOLDOWN: 'SUBMIT_COOLDOWN',
    SUBMIT_ERROR: 'SUBMIT_ERROR',
    TIMEZONE_NOT_KST: 'TIMEZONE_NOT_KST',
    SUBMIT_INTENT_INTERRUPTED: 'SUBMIT_INTENT_INTERRUPTED',
    COOLDOWN_RETRY_EXHAUSTED: 'COOLDOWN_RETRY_EXHAUSTED',
    SOURCE_LOST: 'SOURCE_LOST'
  };

  var AI_CORRECT_SELECTORS = [
    '#aiCrrctPopup',
    '#aiCrrctPop',
    '.aiCrrctPopup',
    '.aiCrrctPop',
    '.ai-correct-popup',
    '[data-ai-correct-popup]'
  ];

  function isJpegFile(file) {
    if (!file) return false;
    var type = file.type;
    var name = String(file.name || '');
    return type === 'image/jpeg' && /\.jpe?g$/i.test(name);
  }

  function clonePolicy(policy) {
    return {
      approve: policy.approve.slice(),
      logOnly: policy.logOnly.slice(),
      cooldown: policy.cooldown.slice()
    };
  }

  function createPortalBridgeCore(win, options) {
    win = win || (typeof window !== 'undefined' ? window : globalThis);
    options = options || {};
    var timeoutMs = Number.isFinite(options.injectTimeoutMs)
      ? Number(options.injectTimeoutMs)
      : HARD_SAFETY_TIMEOUT_MS;
    var doc = win.document;

    var policy = clonePolicy(DEFAULT_POLICY);
    var listeners = [];
    var paused = false;
    var pauseReason = null;
    var submitDispatched = false;
    var submitResolved = false;
    var observing = false;
    var ajaxActive = false;
    var ajaxTarget = null;
    var ajaxHandler = null;
    var mutationObserver = null;
    var dialogGuard = {
      active: false,
      originalConfirm: null,
      originalAlert: null,
      wrappedConfirm: null,
      wrappedAlert: null
    };
    var submitGuard = {
      active: false,
      fnWraps: [],
      ajaxSendTarget: null,
      ajaxSendHandler: null,
      xhrProto: null,
      xhrOpenOriginal: null,
      xhrOpenWrapper: null,
      xhrSendOriginal: null,
      xhrSendWrapper: null,
      fetchOwner: null,
      fetchOriginal: null,
      fetchWrapper: null,
      formProto: null,
      formSubmitOriginal: null,
      formSubmitWrapper: null,
      submitListenerTarget: null,
      submitListener: null
    };

    function byId(id) {
      return doc ? doc.getElementById(id) : null;
    }

    function readText(id) {
      var el = byId(id);
      if (!el) return '';
      if ('value' in el) return String(el.value == null ? '' : el.value);
      return String(el.textContent == null ? '' : el.textContent).trim();
    }

    function parseCoordinate(text) {
      var raw = String(text == null ? '' : text).trim();
      if (!raw) return null;
      var value = Number(raw);
      return Number.isFinite(value) ? value : null;
    }

    function dateNowMs() {
      var D = win && typeof win.Date === 'function' ? win.Date : Date;
      return new D().getTime();
    }

    function timezoneOffsetMin() {
      var D = win && typeof win.Date === 'function' ? win.Date : Date;
      return new D().getTimezoneOffset();
    }

    function dispatch(el, type) {
      if (!el) return;
      try {
        var EventCtor = win && typeof win.Event === 'function' ? win.Event : Event;
        el.dispatchEvent(new EventCtor(type, { bubbles: true }));
      } catch (ignored) {
        // Event dispatch is best-effort for non-standard host elements.
      }
    }

    function emit(evt) {
      var payload = Object.assign({ atMs: dateNowMs() }, evt);
      for (var i = 0; i < listeners.length; i += 1) {
        try {
          listeners[i](payload);
        } catch (ignored) {
          // One listener must not break portal observation or dialog handling.
        }
      }
    }

    function onEvent(listener) {
      if (typeof listener !== 'function') return function () {};
      listeners.push(listener);
      return function unsubscribe() {
        var index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    }

    function setPaused(reason) {
      paused = true;
      pauseReason = reason;
    }

    function clearPause() {
      paused = false;
      pauseReason = null;
    }

    function hasPrefix(text, prefixes) {
      var value = String(text == null ? '' : text).trim();
      for (var i = 0; i < prefixes.length; i += 1) {
        var prefix = String(prefixes[i] || '');
        if (prefix && value.indexOf(prefix) === 0) return prefix;
      }
      return null;
    }

    function readFileList(info) {
      if (Array.isArray(info)) return info;
      if (!info || typeof info !== 'object') return [];
      var out = [];
      if (Array.isArray(info.newFile)) out = out.concat(info.newFile);
      if (Array.isArray(info.webFile)) out = out.concat(info.webFile);
      return out;
    }

    function readUploadId() {
      var el = byId('uploadId');
      var value = el && 'value' in el ? String(el.value == null ? '' : el.value).trim() : '';
      return value || 'kupload1';
    }

    function readRaonkList() {
      try {
        var api = win.RAONKUPLOAD;
        if (!api || typeof api.GetListInfo !== 'function') return [];
        return readFileList(api.GetListInfo('array', readUploadId()));
      } catch (ignored) {
        return [];
      }
    }

    function readFileCount() {
      return readRaonkList().length;
    }

    function normalizeListEntry(entry) {
      var file = entry && entry.file && typeof entry.file === 'object' ? entry.file : null;
      var name = entry && typeof entry.name === 'string'
        ? entry.name
        : (file && typeof file.name === 'string' ? file.name : '');
      var size = entry && Number.isFinite(Number(entry.size))
        ? Number(entry.size)
        : (entry && Number.isFinite(Number(entry.bytes))
          ? Number(entry.bytes)
          : (file && Number.isFinite(Number(file.size)) ? Number(file.size) : null));
      return { name: name, size: size };
    }

    function readSnapshot() {
      var lat = parseCoordinate(readText('C_A_W'));
      var lon = parseCoordinate(readText('C_A_E'));
      var check = byId('chkNoVhrNo');
      return {
        develDate: readText('DEVEL_DATE'),
        develHH: readText('DEVEL_TIME_HH'),
        develMM: readText('DEVEL_TIME_MM'),
        develTime: readText('DEVEL_TIME'),
        lat: lat,
        lon: lon,
        add1: readText('add1'),
        vhrno: readText('VHRNO'),
        chkNoVhrNo: !!(check && check.checked),
        raonkFileCount: readFileCount()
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
        add1: readText('add1')
      };
    }

    function hasDatePicker() {
      try {
        var jq = win.$;
        if (typeof jq !== 'function') return false;
        var selection = jq('.input-group.date.develDate');
        return !!selection && typeof selection.datepicker === 'function';
      } catch (ignored) {
        return false;
      }
    }

    function readCommUploadConfig() {
      var cfg = win.commUploadConfig;
      if (!cfg || typeof cfg !== 'object') return null;
      return {
        maxCount: Number(cfg.maxCount),
        maxOne: String(cfg.maxOne),
        maxTotal: String(cfg.maxTotal),
        imageMax: String(cfg.imageMax),
        extensions: Array.isArray(cfg.extensions) ? cfg.extensions.map(function (x) { return String(x); }) : []
      };
    }

    function queryFirst(selector) {
      if (!doc || typeof doc.querySelector !== 'function') return null;
      try {
        return doc.querySelector(selector);
      } catch (ignored) {
        return null;
      }
    }

    function hasAuthMarker() {
      return !!queryFirst('#loginBtn, [data-login-required], #frmLogin, [data-logged-in], #logoutBtn, .btnLogout, .cntnsRegBtnArea, a[href*="logout" i], a[href*="/login" i], button[data-action="login"], input[type="password"]');
    }

    function isPageReady() {
      if (!doc) return false;
      if (doc.readyState === 'loading') return false;
      if (!doc.body) return false;
      if (byId('frmSafeReport')) return true;
      if (typeof win.__portalLoggedIn === 'boolean') return true;
      if (hasAuthMarker()) return true;
      if (doc.body.children && doc.body.children.length > 0) return true;
      var bodyText = typeof doc.body.textContent === 'string' ? doc.body.textContent.trim() : '';
      return bodyText.length > 0;
    }

    function currentLocationText() {
      var loc = win && win.location;
      if (!loc) return '';
      var pathname = typeof loc.pathname === 'string' ? loc.pathname : '';
      var hash = typeof loc.hash === 'string' ? loc.hash : '';
      return pathname + hash;
    }

    function hasLogoutMarker() {
      return !!queryFirst('a[href*="logout" i], #logoutBtn, .btnLogout');
    }

    function hasExplicitLoggedOutSignal() {
      if (win.__portalLoggedIn === false) return true;
      if (LOGIN_PATH_PATTERN.test(currentLocationText())) return true;
      if (queryFirst('#loginBtn, [data-login-required], #frmLogin, form[action*="login" i], [data-logged-in="false"]')) return true;
      if (!byId('frmSafeReport')) {
        if (queryFirst('input[type="password"]')) return true;
        if (!hasLogoutMarker() && queryFirst('a[href*="/login" i], button[data-action="login"]')) return true;
      }
      return false;
    }

    function hasExplicitLoggedInSignal() {
      if (win.__portalLoggedIn === true) return true;
      if (byId('frmSafeReport')) return true;
      if (queryFirst('a[href*="logout" i], #logoutBtn, .btnLogout, [data-logged-in="true"], .cntnsRegBtnArea')) return true;
      return typeof (win.$$ && win.$$.fnCntnsSafeReport) === 'function';
    }

    function detectLoginState(pageReady) {
      if (typeof win.__portalLoggedIn === 'boolean') {
        return win.__portalLoggedIn ? 'logged_in' : 'logged_out';
      }
      if (hasExplicitLoggedOutSignal()) return 'logged_out';
      if (hasExplicitLoggedInSignal()) return 'logged_in';
      if (!pageReady) return 'unknown';
      return 'logged_in';
    }

    function queryState() {
      var host = win.$$;
      var pageReady = isPageReady();
      var loginState = detectLoginState(pageReady);
      var loggedIn = loginState === 'logged_in' ? true : (loginState === 'logged_out' ? false : null);
      var btnArea = doc ? doc.querySelector('.cntnsRegBtnArea') : null;
      var canContinue = !!(isElementVisible(btnArea)
        && host && typeof host.fnCntnsSafeReport === 'function')
        || (pageReady && loginState === 'logged_in' && !byId('frmSafeReport'));
      var features = {
        hasForm: !!byId('frmSafeReport'),
        pageReady: pageReady,
        canContinue: canContinue,
        hasHolder: !!byId('raonkuploader_holder_kupload1'),
        hasFrame: !!byId('raonkuploader_frame_kupload1'),
        hasRaonkApi: typeof (win.RAONKUPLOAD && win.RAONKUPLOAD.AddLocalFileObjectWithCallback) === 'function',
        hasLoadFiles: typeof (host && host.loadFiles) === 'function',
        hasClickOnePlace: typeof (host && host.clickOnePlace) === 'function',
        hasDatePicker: hasDatePicker(),
        hasDate: !!byId('DEVEL_DATE'),
        hasHH: !!byId('DEVEL_TIME_HH'),
        hasMM: !!byId('DEVEL_TIME_MM'),
        hasVhrno: !!byId('VHRNO'),
        hasFnGoNext: typeof (host && host.fnGoNext) === 'function',
        hasFnCntnsSafeReport: typeof (host && host.fnCntnsSafeReport) === 'function',
        hasSttemntNo: !!byId('sttemntNo'),
        hasAiCrrctCheck: !!byId('aiCrrctCheck'),
        uploadId: readUploadId()
      };
      return {
        ok: true,
        command: 'QUERY_STATE',
        features: features,
        snapshot: readSnapshot(),
        commUploadConfig: readCommUploadConfig(),
        loggedIn: loggedIn,
        pageReady: pageReady,
        loginState: loginState,
        timezoneOffsetMin: timezoneOffsetMin()
      };
    }

    async function injectFiles(files) {
      var api = win.RAONKUPLOAD;
      if (!api || typeof api.AddLocalFileObjectWithCallback !== 'function') {
        return { ok: false, errorCode: 'RAONK_API_UNAVAILABLE' };
      }
      if (!Array.isArray(files) || files.length === 0) {
        return { ok: false, errorCode: 'INVALID_FILES' };
      }

      var uploadId = readUploadId();
      var host = win.$$;
      if (!host || typeof host.loadFiles !== 'function') {
        return { ok: false, errorCode: 'LOAD_FILES_UNAVAILABLE' };
      }

      var originalLoadFiles = host.loadFiles;
      var readerPromises = [];
      var readerWaitCount = 0;
      var loadFilesCount = 0;
      var wrappedLoadFiles = null;
      var wrapperActive = false;

      var restoreLoadFiles = function () {
        if (!wrapperActive) return;
        wrapperActive = false;
        if (host.loadFiles === wrappedLoadFiles) {
          host.loadFiles = originalLoadFiles;
        }
      };

      wrappedLoadFiles = function loadFilesWrapper(file, dataArray) {
        loadFilesCount += 1;
        var readerProto = win.FileReader && win.FileReader.prototype;
        var originalReadAsDataURL = readerProto && readerProto.readAsDataURL;
        var patchedRead = null;
        if (typeof originalReadAsDataURL === 'function') {
          if (isJpegFile(file)) {
            patchedRead = function patchedReadAsDataURL() {
              var reader = this;
              var promise = new Promise(function (resolve) {
                var settled = false;
                var finish = function () {
                  if (settled) return;
                  settled = true;
                  resolve();
                };
                try {
                  reader.addEventListener('loadend', finish, { once: true });
                } catch (ignored) {
                  finish();
                }
                if (reader.readyState === 2) finish();
              });
              readerPromises.push(promise);
              readerWaitCount += 1;
              return originalReadAsDataURL.apply(this, arguments);
            };
          } else {
            patchedRead = function blockedReadAsDataURL() {
              return undefined;
            };
          }
          readerProto.readAsDataURL = patchedRead;
        }
        try {
          return originalLoadFiles.apply(host, arguments);
        } finally {
          if (readerProto && patchedRead && readerProto.readAsDataURL === patchedRead) {
            readerProto.readAsDataURL = originalReadAsDataURL;
          }
        }
      };

      host.loadFiles = wrappedLoadFiles;
      wrapperActive = true;

      var callbackCalled = false;
      var callbackResult = null;
      var resolveCallback = null;
      var callbackPromise = new Promise(function (resolve) {
        resolveCallback = resolve;
      });
      var timedOut = false;
      var timeoutId = null;
      var setTimer = win && typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : setTimeout;
      var clearTimer = win && typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : clearTimeout;
      var timeoutPromise = new Promise(function (resolve) {
        timeoutId = setTimer(function () {
          timedOut = true;
          resolve();
        }, timeoutMs);
      });

      try {
        api.AddLocalFileObjectWithCallback(
          { fileDataArray: files.map(function (object) { return { object: object }; }) },
          function (cbResult) {
            callbackCalled = true;
            callbackResult = cbResult;
            if (resolveCallback) resolveCallback();
          },
          uploadId
        );
        await Promise.race([callbackPromise, timeoutPromise]);
        var waited = 0;
        while (!timedOut && waited < readerPromises.length) {
          var batch = readerPromises.slice(waited);
          waited = readerPromises.length;
          await Promise.race([Promise.all(batch), timeoutPromise]);
        }
      } catch (ignored) {
        clearTimer(timeoutId);
        restoreLoadFiles();
        return { ok: false, errorCode: 'INJECT_FAILED' };
      } finally {
        if (!timedOut) clearTimer(timeoutId);
        restoreLoadFiles();
      }

      if (timedOut) return { ok: false, errorCode: 'INJECT_TIMEOUT' };

      var filtered = callbackCalled && callbackResult && callbackResult.data
        ? callbackResult.data
        : [];

      return {
        ok: true,
        command: 'INJECT_FILES',
        injectedCount: files.length,
        filtered: filtered,
        filteredCount: Array.isArray(filtered) ? filtered.length : 0,
        totalCount: readFileCount(),
        loadFilesCount: loadFilesCount,
        readerWaitCount: readerWaitCount,
        siteAfter: readSiteAfter()
      };
    }

    function applyDatetime(payload) {
      var dateDots = payload && payload.dateDots;
      var hh = payload && payload.hh;
      var mm = payload && payload.mm;
      if (typeof dateDots !== 'string' || !DATE_DOTS_PATTERN.test(dateDots)) {
        return { ok: false, errorCode: 'INVALID_DATETIME' };
      }
      if (typeof hh !== 'string' || !HOUR_PATTERN.test(hh) || typeof mm !== 'string' || !MINUTE_PATTERN.test(mm)) {
        return { ok: false, errorCode: 'INVALID_DATETIME' };
      }

      var dateApplied = false;
      try {
        var jq = win.$;
        if (typeof jq === 'function') {
          var selection = jq('.input-group.date.develDate');
          if (selection && typeof selection.datepicker === 'function') {
            selection.datepicker('setDate', dateDots);
            dateApplied = true;
          }
        }
      } catch (ignored) {
        dateApplied = false;
      }
      if (!dateApplied) {
        var dateEl = byId('DEVEL_DATE');
        if (dateEl) {
          dateEl.value = dateDots;
          dispatch(dateEl, 'change');
        }
      }

      var applyTimeField = function (id, value) {
        var el = byId(id);
        if (!el) return false;
        el.value = value;
        var triggered = false;
        try {
          var jq = win.$;
          if (typeof jq === 'function') {
            var selection = jq(el);
            if (selection && typeof selection.trigger === 'function') {
              selection.trigger('change');
              triggered = true;
            }
          }
        } catch (ignored) {
          triggered = false;
        }
        if (!triggered) dispatch(el, 'change');
        return true;
      };
      applyTimeField('DEVEL_TIME_HH', hh);
      applyTimeField('DEVEL_TIME_MM', mm);

      return {
        ok: true,
        command: 'APPLY_DATETIME',
        applied: {
          develDate: readText('DEVEL_DATE'),
          develHH: readText('DEVEL_TIME_HH'),
          develMM: readText('DEVEL_TIME_MM'),
          develTime: readText('DEVEL_TIME')
        }
      };
    }

    function haversineMeters(lat1, lon1, lat2, lon2) {
      var toRad = function (value) { return (value * Math.PI) / 180; };
      var earthRadius = 6371000;
      var dLat = toRad(lat2 - lat1);
      var dLon = toRad(lon2 - lon1);
      var a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
      return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(a)));
    }

    function applyLocation(payload) {
      var lat = Number(payload && payload.lat);
      var lon = Number(payload && payload.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)
        || lat < KOREA_MIN_LAT || lat > KOREA_MAX_LAT
        || lon < KOREA_MIN_LON || lon > KOREA_MAX_LON) {
        return { ok: false, errorCode: 'INVALID_LOCATION' };
      }
      var currentLat = parseCoordinate(readText('C_A_W'));
      var currentLon = parseCoordinate(readText('C_A_E'));
      if (payload.skipIfSiteAlreadySet !== false
        && currentLat !== null && currentLon !== null
        && haversineMeters(currentLat, currentLon, lat, lon) <= 100) {
        return {
          ok: true,
          command: 'APPLY_LOCATION',
          skippedReason: 'SITE_ALREADY_SET',
          lat: currentLat,
          lon: currentLon
        };
      }
      var host = win.$$;
      if (!host || typeof host.clickOnePlace !== 'function') {
        return { ok: false, errorCode: 'CLICK_ONE_PLACE_UNAVAILABLE' };
      }
      try {
        host.clickOnePlace(lat, lon);
      } catch (ignored) {
        return { ok: false, errorCode: 'CLICK_ONE_PLACE_FAILED' };
      }
      return { ok: true, command: 'APPLY_LOCATION', applied: { lat: lat, lon: lon } };
    }

    function applyVehicle(payload) {
      var check = byId('chkNoVhrNo');
      if (check && check.checked) return { ok: false, errorCode: 'NO_VEHICLE_CHECKED' };
      var plate = payload && payload.plate;
      if (typeof plate !== 'string' || !plate.trim()) return { ok: false, errorCode: 'INVALID_PLATE' };
      var input = byId('VHRNO');
      if (!input) return { ok: false, errorCode: 'VHRNO_UNAVAILABLE' };
      input.value = plate;
      dispatch(input, 'input');
      dispatch(input, 'change');
      return { ok: true, command: 'APPLY_VEHICLE', applied: { vhrno: input.value } };
    }

    function setSsnpcType(value) {
      var control = byId('ssnpcType') || (doc && doc.querySelector('[name="ssnpcType"]'));
      if (!control) {
        var radios = doc ? doc.querySelectorAll('input[type="radio"][name="ssnpcType"]') : [];
        for (var i = 0; i < radios.length; i += 1) {
          if (String(radios[i].value) === value) {
            radios[i].checked = true;
            dispatch(radios[i], 'input');
            dispatch(radios[i], 'change');
            return true;
          }
        }
        return false;
      }
      var tag = String(control.tagName || '').toUpperCase();
      if (tag === 'SELECT') {
        var matched = false;
        var options = control.options || [];
        for (var j = 0; j < options.length; j += 1) {
          if (String(options[j].value) === value) {
            matched = true;
            break;
          }
        }
        if (!matched) return false;
        control.value = value;
      } else {
        control.value = value;
      }
      dispatch(control, 'input');
      dispatch(control, 'change');
      return true;
    }

    function composeReportBody(body, bodyPrefix) {
      if (typeof body !== 'string') return null;
      if (typeof bodyPrefix === 'string' && bodyPrefix.length > 0) {
        if (body.indexOf(bodyPrefix) === 0) return body;
        return bodyPrefix + '\n' + body;
      }
      return body;
    }

    function applyReport(payload) {
      payload = payload || {};
      var ssnpcType = payload.ssnpcType;
      if (typeof ssnpcType !== 'string' || !ssnpcType.trim()) {
        return { ok: false, errorCode: 'INVALID_SSNPC_TYPE' };
      }
      var title = payload.title;
      if (typeof title !== 'string' || title.length < 2 || title.length > 150) {
        return { ok: false, errorCode: 'INVALID_TITLE' };
      }
      var body = payload.body;
      if (typeof body !== 'string' || body.length < 5 || body.length > 1600) {
        return { ok: false, errorCode: 'INVALID_BODY' };
      }
      var bodyPrefix = payload.bodyPrefix;
      if (bodyPrefix !== undefined && bodyPrefix !== null && typeof bodyPrefix !== 'string') {
        return { ok: false, errorCode: 'INVALID_BODY_PREFIX' };
      }
      var fullBody = composeReportBody(body, bodyPrefix);
      if (fullBody === null || fullBody.length < 5 || fullBody.length > 1600) {
        return { ok: false, errorCode: 'INVALID_BODY' };
      }
      if (!setSsnpcType(ssnpcType)) {
        return { ok: false, errorCode: 'INVALID_SSNPC_TYPE' };
      }
      var titleEl = byId('C_A_TITLE');
      if (!titleEl) return { ok: false, errorCode: 'TITLE_UNAVAILABLE' };
      titleEl.value = title;
      dispatch(titleEl, 'input');
      dispatch(titleEl, 'change');
      var bodyEl = byId('C_A_CONTENTS');
      if (!bodyEl) return { ok: false, errorCode: 'BODY_UNAVAILABLE' };
      bodyEl.value = fullBody;
      dispatch(bodyEl, 'input');
      dispatch(bodyEl, 'change');
      var aiCheck = byId('aiCrrctCheck');
      if (aiCheck) {
        if ('checked' in aiCheck) aiCheck.checked = payload.aiCorrect === true;
        dispatch(aiCheck, 'input');
        dispatch(aiCheck, 'change');
      }
      return {
        ok: true,
        command: 'APPLY_REPORT',
        applied: {
          ssnpcType: ssnpcType,
          title: titleEl.value,
          body: bodyEl.value,
          bodyPrefix: typeof bodyPrefix === 'string' ? bodyPrefix : null,
          aiCrrctChecked: aiCheck ? !!aiCheck.checked : false
        }
      };
    }

    function normalizeDateDigits(value) {
      return String(value == null ? '' : value).replace(/\s+/g, '');
    }

    function verify(payload) {
      payload = payload || {};
      var tz = timezoneOffsetMin();
      var mismatches = [];
      var checks = {
        timezone: tz === KST_OFFSET_MIN,
        files: false,
        datetime: false,
        location: null,
        vehicle: false,
        title: false,
        body: false
      };

      if (tz !== KST_OFFSET_MIN) {
        mismatches.push({ field: 'timezoneOffsetMin', expected: KST_OFFSET_MIN, actual: tz });
        return {
          ok: false,
          command: 'VERIFY',
          errorCode: 'TIMEZONE_NOT_KST',
          timezoneOffsetMin: tz,
          mismatches: mismatches,
          checks: checks,
          postSubmit: false,
          recommendedState: 'paused'
        };
      }

      var expectedFiles = Array.isArray(payload.files) ? payload.files : [];
      var actualFiles = readRaonkList().map(normalizeListEntry);
      var filesOk = expectedFiles.length === actualFiles.length;
      if (!filesOk) {
        mismatches.push({ field: 'files.length', expected: expectedFiles.length, actual: actualFiles.length });
      } else {
        for (var i = 0; i < expectedFiles.length; i += 1) {
          var expected = expectedFiles[i] || {};
          var actual = actualFiles[i];
          var expectedName = String(expected.name == null ? '' : expected.name);
          var expectedBytes = Number(expected.bytes != null ? expected.bytes : expected.size);
          if (actual.name !== expectedName) {
            filesOk = false;
            mismatches.push({ field: 'files[' + i + '].name', expected: expectedName, actual: actual.name });
          }
          if (actual.size !== expectedBytes) {
            filesOk = false;
            mismatches.push({ field: 'files[' + i + '].bytes', expected: expectedBytes, actual: actual.size });
          }
        }
      }
      checks.files = filesOk;

      var expectedDt = payload.datetime || {};
      var actualDate = normalizeDateDigits(readText('DEVEL_DATE'));
      var expectedDate = normalizeDateDigits(expectedDt.dateDots);
      var dtOk = actualDate === expectedDate
        && readText('DEVEL_TIME_HH') === String(expectedDt.hh == null ? '' : expectedDt.hh)
        && readText('DEVEL_TIME_MM') === String(expectedDt.mm == null ? '' : expectedDt.mm);
      if (actualDate !== expectedDate) {
        mismatches.push({ field: 'datetime.dateDots', expected: expectedDt.dateDots, actual: readText('DEVEL_DATE') });
      }
      if (readText('DEVEL_TIME_HH') !== String(expectedDt.hh == null ? '' : expectedDt.hh)) {
        mismatches.push({ field: 'datetime.hh', expected: expectedDt.hh, actual: readText('DEVEL_TIME_HH') });
      }
      if (readText('DEVEL_TIME_MM') !== String(expectedDt.mm == null ? '' : expectedDt.mm)) {
        mismatches.push({ field: 'datetime.mm', expected: expectedDt.mm, actual: readText('DEVEL_TIME_MM') });
      }
      checks.datetime = dtOk;

      var expectLat = payload.lat === null || payload.lat === undefined ? null : Number(payload.lat);
      var expectLon = payload.lon === null || payload.lon === undefined ? null : Number(payload.lon);
      if (expectLat !== null && expectLon !== null && Number.isFinite(expectLat) && Number.isFinite(expectLon)) {
        var actualLat = parseCoordinate(readText('C_A_W'));
        var actualLon = parseCoordinate(readText('C_A_E'));
        var locationOk = actualLat !== null && actualLon !== null
          && haversineMeters(actualLat, actualLon, expectLat, expectLon) <= 100;
        checks.location = locationOk;
        if (!locationOk) {
          mismatches.push({
            field: 'location',
            expected: { lat: expectLat, lon: expectLon },
            actual: { lat: actualLat, lon: actualLon }
          });
        }
      }

      var expectedPlate = payload.plate === null || payload.plate === undefined
        ? null
        : String(payload.plate);
      var check = byId('chkNoVhrNo');
      if (expectedPlate !== null) {
        var vehicleOk = !(check && check.checked) && readText('VHRNO').trim() === expectedPlate.trim();
        checks.vehicle = vehicleOk;
        if (!vehicleOk) {
          mismatches.push({ field: 'vehicle.plate', expected: expectedPlate, actual: readText('VHRNO') });
        }
      } else {
        checks.vehicle = true;
      }

      var expectedTitle = payload.title === undefined || payload.title === null ? '' : String(payload.title);
      var titleOk = readText('C_A_TITLE') === expectedTitle;
      checks.title = titleOk;
      if (!titleOk) {
        mismatches.push({ field: 'report.title', expected: expectedTitle, actual: readText('C_A_TITLE') });
      }

      var expectedBody = payload.body === undefined || payload.body === null ? '' : String(payload.body);
      if (payload.bodyPrefix) expectedBody = composeReportBody(expectedBody, payload.bodyPrefix);
      var bodyOk = readText('C_A_CONTENTS') === expectedBody;
      checks.body = bodyOk;
      if (!bodyOk) {
        mismatches.push({ field: 'report.body', expected: expectedBody, actual: readText('C_A_CONTENTS') });
      }

      var ok = mismatches.length === 0;
      return {
        ok: ok,
        command: 'VERIFY',
        errorCode: ok ? null : 'VERIFY_FAILED',
        timezoneOffsetMin: tz,
        mismatches: mismatches,
        checks: checks,
        postSubmit: false,
        recommendedState: ok ? null : 'paused'
      };
    }

    function restoreDialogGuard() {
      if (!dialogGuard.active) return false;
      if (win.confirm === dialogGuard.wrappedConfirm) {
        win.confirm = dialogGuard.originalConfirm;
      }
      if (win.alert === dialogGuard.wrappedAlert) {
        win.alert = dialogGuard.originalAlert;
      }
      dialogGuard.active = false;
      dialogGuard.originalConfirm = null;
      dialogGuard.originalAlert = null;
      dialogGuard.wrappedConfirm = null;
      dialogGuard.wrappedAlert = null;
      return true;
    }

    function pauseWith(reason) {
      setPaused(reason);
      restoreDialogGuard();
    }

    function installDialogGuard() {
      if (dialogGuard.active) return true;
      var originalConfirm = win.confirm;
      var originalAlert = win.alert;
      var wrappedConfirm = function wrappedConfirm(message) {
        var text = String(message == null ? '' : message);
        if (hasPrefix(text, policy.approve)) {
          submitDispatched = true;
          emit({
            event: 'DIALOG',
            dialog: { kind: 'confirm', text: text },
            action: 'approve',
            postSubmit: true,
            recommendedState: null
          });
          return true;
        }
        var isPostSubmit = submitDispatched;
        setPaused(PAUSE_REASONS.UNKNOWN_DIALOG);
        emit({
          event: 'UNKNOWN_DIALOG',
          dialog: { kind: 'confirm', text: text },
          action: 'pause',
          reason: PAUSE_REASONS.UNKNOWN_DIALOG,
          pauseReason: PAUSE_REASONS.UNKNOWN_DIALOG,
          postSubmit: isPostSubmit,
          recommendedState: isPostSubmit ? 'unknown_result' : 'paused'
        });
        restoreDialogGuard();
        return false;
      };
      var wrappedAlert = function wrappedAlert(message) {
        var text = String(message == null ? '' : message);
        if (hasPrefix(text, policy.cooldown)) {
          submitDispatched = false;
          setPaused(PAUSE_REASONS.SUBMIT_COOLDOWN);
          emit({
            event: 'SUBMIT_COOLDOWN',
            dialog: { kind: 'alert', text: text },
            action: 'cooldown',
            reason: 'DIALOG_COOLDOWN',
            pauseReason: PAUSE_REASONS.SUBMIT_COOLDOWN,
            cooldownMs: 60000,
            postSubmit: false,
            recommendedState: 'cooling_down'
          });
          restoreDialogGuard();
          return undefined;
        }
        if (hasPrefix(text, policy.logOnly)) {
          emit({
            event: 'DIALOG',
            dialog: { kind: 'alert', text: text },
            action: 'logOnly',
            postSubmit: submitDispatched,
            recommendedState: null
          });
          return undefined;
        }
        var isPostSubmit = submitDispatched;
        setPaused(PAUSE_REASONS.UNKNOWN_DIALOG);
        emit({
          event: 'UNKNOWN_DIALOG',
          dialog: { kind: 'alert', text: text },
          action: 'pause',
          reason: PAUSE_REASONS.UNKNOWN_DIALOG,
          pauseReason: PAUSE_REASONS.UNKNOWN_DIALOG,
          postSubmit: isPostSubmit,
          recommendedState: isPostSubmit ? 'unknown_result' : 'paused'
        });
        restoreDialogGuard();
        return undefined;
      };
      dialogGuard.active = true;
      dialogGuard.originalConfirm = originalConfirm;
      dialogGuard.originalAlert = originalAlert;
      dialogGuard.wrappedConfirm = wrappedConfirm;
      dialogGuard.wrappedAlert = wrappedAlert;
      win.confirm = wrappedConfirm;
      win.alert = wrappedAlert;
      return win.confirm === wrappedConfirm && win.alert === wrappedAlert;
    }

    function isElementVisible(el) {
      if (!el) return false;
      if (el.hidden) return false;
      var node = el;
      while (node && node.nodeType === 1) {
        var inline = node.style;
        if (inline && (inline.display === 'none' || inline.visibility === 'hidden')) return false;
        try {
          var view = node.ownerDocument && node.ownerDocument.defaultView;
          if (view && typeof view.getComputedStyle === 'function') {
            var computed = view.getComputedStyle(node);
            if (computed && (computed.display === 'none' || computed.visibility === 'hidden')) return false;
          }
        } catch (ignored) {
          // Style computation is unavailable for detached nodes.
        }
        node = node.parentElement;
      }
      return true;
    }

    function detectAiCorrectPopup() {
      if (!doc) return false;
      for (var i = 0; i < AI_CORRECT_SELECTORS.length; i += 1) {
        var el = null;
        try {
          el = doc.querySelector(AI_CORRECT_SELECTORS[i]);
        } catch (ignored) {
          el = null;
        }
        if (el && isElementVisible(el)) return true;
      }
      return false;
    }

    function checkAiCorrectPopup() {
      if (submitResolved) return false;
      if (!detectAiCorrectPopup()) return false;
      if (paused && pauseReason === PAUSE_REASONS.AI_CORRECT_POPUP) return true;
      var isPostSubmit = submitDispatched;
      setPaused(PAUSE_REASONS.AI_CORRECT_POPUP);
      emit({
        event: 'AI_CORRECT_POPUP',
        reason: 'DOM_VISIBLE',
        pauseReason: PAUSE_REASONS.AI_CORRECT_POPUP,
        action: 'pause',
        postSubmit: isPostSubmit,
        recommendedState: isPostSubmit ? 'unknown_result' : 'paused'
      });
      restoreDialogGuard();
      return true;
    }

    function installMutationObserver() {
      if (mutationObserver || !doc || typeof win.MutationObserver !== 'function') return;
      try {
        mutationObserver = new win.MutationObserver(function () {
          checkAiCorrectPopup();
        });
        mutationObserver.observe(doc.documentElement || doc.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden']
        });
      } catch (ignored) {
        mutationObserver = null;
      }
    }

    function uninstallMutationObserver() {
      if (!mutationObserver) return;
      try {
        mutationObserver.disconnect();
      } catch (ignored) {
        // Disconnect on an already detached observer is harmless.
      }
      mutationObserver = null;
    }

    function parseResponseBody(xhr) {
      if (xhr && xhr.responseJSON && typeof xhr.responseJSON === 'object') return xhr.responseJSON;
      var text = xhr && typeof xhr.responseText === 'string' ? xhr.responseText : '';
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch (ignored) {
        return null;
      }
    }

    function handlePortalResponse(xhr, settings) {
      if (!ajaxActive) return;
      var status = Number(xhr && xhr.status);
      if (!Number.isFinite(status)) status = 0;
      var responseURL = String((xhr && xhr.responseURL) || (settings && settings.url) || '');
      var response = parseResponseBody(xhr);

      if (status === 401 || status === 403 || /\/login(?:\b|\/|\?|$)/i.test(responseURL)) {
        submitDispatched = false;
        pauseWith(PAUSE_REASONS.SESSION_LOST);
        emit({
          event: 'SESSION_LOST',
          httpStatus: status,
          reason: 'SESSION_LOST',
          pauseReason: PAUSE_REASONS.SESSION_LOST,
          action: 'pause',
          postSubmit: false,
          recommendedState: 'paused'
        });
        return;
      }
      if (status === 429) {
        submitDispatched = false;
        pauseWith(PAUSE_REASONS.HTTP_429);
        emit({
          event: 'HTTP_429',
          httpStatus: 429,
          reason: 'HTTP_429',
          pauseReason: PAUSE_REASONS.HTTP_429,
          action: 'pause',
          postSubmit: false,
          recommendedState: 'paused'
        });
        return;
      }
      if (response && response.result === 'singoSaveTime') {
        var cooldownMs = 60000;
        if (response.cooldownMs !== undefined && Number.isFinite(Number(response.cooldownMs))) {
          cooldownMs = Number(response.cooldownMs);
        } else if (response.time !== undefined && Number.isFinite(Number(response.time))) {
          var timeValue = Number(response.time);
          cooldownMs = timeValue > 0 && timeValue < 1000 ? timeValue * 1000 : timeValue;
        }
        if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) cooldownMs = 60000;
        submitDispatched = false;
        pauseWith(PAUSE_REASONS.SUBMIT_COOLDOWN);
        emit({
          event: 'SUBMIT_COOLDOWN',
          httpStatus: status,
          reason: 'singoSaveTime',
          pauseReason: PAUSE_REASONS.SUBMIT_COOLDOWN,
          cooldownMs: cooldownMs,
          action: 'pause',
          postSubmit: false,
          recommendedState: 'cooling_down'
        });
        return;
      }
      if (status >= 200 && status < 300 && response && response.result === 'success') {
        var expectedNoRaw = response.STTEMNT_NO !== undefined ? response.STTEMNT_NO : response.sttemntNo;
        var expectedNo = expectedNoRaw == null ? '' : String(expectedNoRaw).trim();
        var domNo = String(readText('sttemntNo')).trim();
        if (expectedNo && domNo && domNo === expectedNo) {
          clearPause();
          submitDispatched = false;
          submitResolved = true;
          restoreDialogGuard();
          emit({
            event: 'SUBMIT_SUCCESS',
            httpStatus: status,
            sttemntNo: expectedNo,
            action: 'submitted',
            postSubmit: true,
            recommendedState: 'submitted'
          });
          return;
        }
        pauseWith(PAUSE_REASONS.SUBMIT_ERROR);
        emit({
          event: 'SUBMIT_ERROR',
          httpStatus: status,
          errorCode: 'STTEMNT_NO_MISMATCH',
          reason: 'STTEMNT_NO_MISMATCH',
          pauseReason: PAUSE_REASONS.SUBMIT_ERROR,
          message: 'success response did not match #sttemntNo',
          action: 'pause',
          postSubmit: true,
          recommendedState: 'unknown_result'
        });
        return;
      }
      if (response && response.result && response.result !== 'success') {
        pauseWith(PAUSE_REASONS.SUBMIT_ERROR);
        emit({
          event: 'SUBMIT_ERROR',
          httpStatus: status,
          errorCode: 'PORTAL_RESULT_ERROR',
          reason: String(response.result),
          pauseReason: PAUSE_REASONS.SUBMIT_ERROR,
          message: response.message || response.msg || null,
          action: 'pause',
          postSubmit: true,
          recommendedState: 'unknown_result'
        });
        return;
      }
      if (status >= 400 || status === 0) {
        pauseWith(PAUSE_REASONS.SUBMIT_ERROR);
        emit({
          event: 'SUBMIT_ERROR',
          httpStatus: status,
          errorCode: 'HTTP_ERROR',
          reason: 'HTTP_ERROR',
          pauseReason: PAUSE_REASONS.SUBMIT_ERROR,
          action: 'pause',
          postSubmit: true,
          recommendedState: 'unknown_result'
        });
      }
    }

    function installAjaxObserver() {
      var jq = win.jQuery || win.$;
      if (typeof jq !== 'function') return false;
      if (ajaxActive) return true;
      ajaxHandler = function (event, xhr, settings) {
        if (!ajaxActive) return;
        var url = (settings && (settings.url || settings.urlString))
          || (xhr && xhr.responseURL)
          || '';
        if (typeof url !== 'string' || url.indexOf(REPORT_URL_FRAGMENT) === -1) return;
        handlePortalResponse(xhr, settings);
      };
      try {
        ajaxTarget = jq(doc);
        if (ajaxTarget && typeof ajaxTarget.ajaxComplete === 'function') {
          ajaxTarget.ajaxComplete(ajaxHandler);
          ajaxActive = true;
          return true;
        }
        if (ajaxTarget && typeof ajaxTarget.on === 'function') {
          ajaxTarget.on('ajaxComplete', ajaxHandler);
          ajaxActive = true;
          return true;
        }
      } catch (ignored) {
        ajaxTarget = null;
        ajaxHandler = null;
        return false;
      }
      return false;
    }

    function uninstallAjaxObserver() {
      if (!ajaxActive) return;
      ajaxActive = false;
      try {
        if (ajaxTarget && typeof ajaxTarget.off === 'function' && ajaxHandler) {
          ajaxTarget.off('ajaxComplete', ajaxHandler);
        }
      } catch (ignored) {
        // The active flag already prevents late callbacks from emitting events.
      }
      ajaxTarget = null;
      ajaxHandler = null;
      observing = false;
    }

    function containsReportFragment(value) {
      if (value === null || value === undefined) return false;
      return String(value).indexOf(REPORT_URL_FRAGMENT) !== -1;
    }

    function isReportForm(form) {
      if (!form) return false;
      if (form.id === 'frmSafeReport') return true;
      if (typeof form.getAttribute === 'function') {
        var actionAttr = form.getAttribute('action');
        if (actionAttr && containsReportFragment(actionAttr)) return true;
      }
      if (form.action && containsReportFragment(form.action)) return true;
      return false;
    }

    function wrapGoNextFn(owner, key) {
      if (!owner || typeof owner[key] !== 'function') return;
      var original = owner[key];
      for (var i = 0; i < submitGuard.fnWraps.length; i += 1) {
        var existing = submitGuard.fnWraps[i];
        if (existing.owner === owner && existing.key === key && existing.wrapped === original) return;
      }
      var wrapped = function wrappedFnGoNext(step) {
        if (submitGuard.active && Number(step) === 2) {
          submitDispatched = true;
        }
        return original.apply(this, arguments);
      };
      submitGuard.fnWraps.push({ owner: owner, key: key, original: original, wrapped: wrapped });
      owner[key] = wrapped;
    }

    function installSubmitGuard() {
      if (submitGuard.active) return true;
      submitGuard.active = true;
      try {
        wrapGoNextFn(win.$$, 'fnGoNext');
      } catch (ignored) {
        // Host router may reject assignments on frozen objects.
      }
      try {
        if (typeof win.fnGoNext === 'function') wrapGoNextFn(win, 'fnGoNext');
      } catch (ignored) {
        // Host router may reject assignments on frozen objects.
      }

      var jq = win.jQuery || win.$;
      if (typeof jq === 'function') {
        try {
          var target = jq(doc);
          var ajaxSendHandler = function (event, xhr, settings) {
            if (!submitGuard.active) return;
            var url = (settings && (settings.url || settings.urlString))
              || (xhr && xhr.responseURL)
              || '';
            if (containsReportFragment(url)) submitDispatched = true;
          };
          if (target && typeof target.ajaxSend === 'function') {
            target.ajaxSend(ajaxSendHandler);
            submitGuard.ajaxSendTarget = target;
            submitGuard.ajaxSendHandler = ajaxSendHandler;
          } else if (target && typeof target.on === 'function') {
            target.on('ajaxSend', ajaxSendHandler);
            submitGuard.ajaxSendTarget = target;
            submitGuard.ajaxSendHandler = ajaxSendHandler;
          }
        } catch (ignored) {
          submitGuard.ajaxSendTarget = null;
          submitGuard.ajaxSendHandler = null;
        }
      }

      try {
        var XHR = win.XMLHttpRequest;
        var xhrProto = XHR && XHR.prototype;
        if (xhrProto && typeof xhrProto.open === 'function' && typeof xhrProto.send === 'function') {
          var originalOpen = xhrProto.open;
          var originalSend = xhrProto.send;
          var wrappedOpen = function wrappedXhrOpen(method, url) {
            try {
              if (submitGuard.active && containsReportFragment(url)) submitDispatched = true;
              this.__srReportRequestUrl = containsReportFragment(url);
            } catch (ignored) {
              // Marking is best-effort for non-standard XHR instances.
            }
            return originalOpen.apply(this, arguments);
          };
          var wrappedSend = function wrappedXhrSend() {
            try {
              if (submitGuard.active && this.__srReportRequestUrl) submitDispatched = true;
            } catch (ignored) {
              // Marking is best-effort for non-standard XHR instances.
            }
            return originalSend.apply(this, arguments);
          };
          xhrProto.open = wrappedOpen;
          xhrProto.send = wrappedSend;
          submitGuard.xhrProto = xhrProto;
          submitGuard.xhrOpenOriginal = originalOpen;
          submitGuard.xhrOpenWrapper = wrappedOpen;
          submitGuard.xhrSendOriginal = originalSend;
          submitGuard.xhrSendWrapper = wrappedSend;
        }
      } catch (ignored) {
        // XHR prototype may be non-writable in restricted hosts.
      }

      try {
        var originalFetch = win.fetch;
        if (typeof originalFetch === 'function') {
          var wrappedFetch = function wrappedFetch(input) {
            try {
              if (submitGuard.active) {
                var url = typeof input === 'string'
                  ? input
                  : (input && (input.url || input.href) ? String(input.url || input.href) : String(input));
                if (containsReportFragment(url)) submitDispatched = true;
              }
            } catch (ignored) {
              // Marking is best-effort for unusual Request-like inputs.
            }
            return originalFetch.apply(this, arguments);
          };
          win.fetch = wrappedFetch;
          submitGuard.fetchOwner = win;
          submitGuard.fetchOriginal = originalFetch;
          submitGuard.fetchWrapper = wrappedFetch;
        }
      } catch (ignored) {
        // fetch may be non-writable in restricted hosts.
      }

      try {
        var formCtor = win.HTMLFormElement;
        var formProto = formCtor && formCtor.prototype;
        if (formProto && typeof formProto.submit === 'function') {
          var originalFormSubmit = formProto.submit;
          var wrappedFormSubmit = function wrappedFormSubmit() {
            try {
              if (submitGuard.active && isReportForm(this)) submitDispatched = true;
            } catch (ignored) {
              // Marking is best-effort for non-standard form hosts.
            }
            return originalFormSubmit.apply(this, arguments);
          };
          formProto.submit = wrappedFormSubmit;
          submitGuard.formProto = formProto;
          submitGuard.formSubmitOriginal = originalFormSubmit;
          submitGuard.formSubmitWrapper = wrappedFormSubmit;
        }
      } catch (ignored) {
        // HTMLFormElement prototype may be non-writable in restricted hosts.
      }

      try {
        if (doc && typeof doc.addEventListener === 'function') {
          var submitListener = function onDocumentSubmit(event) {
            if (!submitGuard.active) return;
            var target = event && event.target;
            if (!target) return;
            if (isReportForm(target)) submitDispatched = true;
          };
          doc.addEventListener('submit', submitListener, true);
          submitGuard.submitListenerTarget = doc;
          submitGuard.submitListener = submitListener;
        }
      } catch (ignored) {
        // Document may not support capture listeners in minimal hosts.
      }
      return true;
    }

    function restoreSubmitGuard() {
      if (!submitGuard.active) return false;
      submitGuard.active = false;
      for (var i = submitGuard.fnWraps.length - 1; i >= 0; i -= 1) {
        var entry = submitGuard.fnWraps[i];
        try {
          if (entry.owner[entry.key] === entry.wrapped) entry.owner[entry.key] = entry.original;
        } catch (ignored) {
          // Owner may be gone or frozen after navigation.
        }
      }
      submitGuard.fnWraps = [];
      if (submitGuard.ajaxSendTarget && submitGuard.ajaxSendHandler) {
        try {
          if (typeof submitGuard.ajaxSendTarget.off === 'function') {
            submitGuard.ajaxSendTarget.off('ajaxSend', submitGuard.ajaxSendHandler);
          }
        } catch (ignored) {
          // Detached target cannot keep callbacks active.
        }
      }
      submitGuard.ajaxSendTarget = null;
      submitGuard.ajaxSendHandler = null;
      try {
        if (submitGuard.xhrProto) {
          if (submitGuard.xhrOpenWrapper && submitGuard.xhrProto.open === submitGuard.xhrOpenWrapper) {
            submitGuard.xhrProto.open = submitGuard.xhrOpenOriginal;
          }
          if (submitGuard.xhrSendWrapper && submitGuard.xhrProto.send === submitGuard.xhrSendWrapper) {
            submitGuard.xhrProto.send = submitGuard.xhrSendOriginal;
          }
        }
      } catch (ignored) {
        // XHR prototype may have been replaced by navigation.
      }
      submitGuard.xhrProto = null;
      submitGuard.xhrOpenOriginal = null;
      submitGuard.xhrOpenWrapper = null;
      submitGuard.xhrSendOriginal = null;
      submitGuard.xhrSendWrapper = null;
      try {
        if (submitGuard.fetchOwner && submitGuard.fetchWrapper && submitGuard.fetchOwner.fetch === submitGuard.fetchWrapper) {
          submitGuard.fetchOwner.fetch = submitGuard.fetchOriginal;
        }
      } catch (ignored) {
        // fetch may be non-writable in restricted hosts.
      }
      submitGuard.fetchOwner = null;
      submitGuard.fetchOriginal = null;
      submitGuard.fetchWrapper = null;
      try {
        if (submitGuard.formProto && submitGuard.formSubmitWrapper
          && submitGuard.formProto.submit === submitGuard.formSubmitWrapper) {
          submitGuard.formProto.submit = submitGuard.formSubmitOriginal;
        }
      } catch (ignored) {
        // HTMLFormElement prototype may have been replaced by navigation.
      }
      submitGuard.formProto = null;
      submitGuard.formSubmitOriginal = null;
      submitGuard.formSubmitWrapper = null;
      try {
        if (submitGuard.submitListenerTarget && submitGuard.submitListener
          && typeof submitGuard.submitListenerTarget.removeEventListener === 'function') {
          submitGuard.submitListenerTarget.removeEventListener('submit', submitGuard.submitListener, true);
        }
      } catch (ignored) {
        // Detached document cannot keep listeners active.
      }
      submitGuard.submitListenerTarget = null;
      submitGuard.submitListener = null;
      return true;
    }

    function stopObservation() {
      submitDispatched = false;
      submitResolved = false;
      uninstallAjaxObserver();
      restoreSubmitGuard();
      uninstallMutationObserver();
      restoreDialogGuard();
      observing = false;
    }

    function observeStart() {
      submitDispatched = false;
      submitResolved = false;
      clearPause();
      if (!installAjaxObserver()) {
        restoreSubmitGuard();
        restoreDialogGuard();
        return {
          ok: false,
          errorCode: 'JQUERY_UNAVAILABLE',
          postSubmit: false,
          recommendedState: 'paused'
        };
      }
      observing = true;
      installDialogGuard();
      installMutationObserver();
      installSubmitGuard();
      return {
        ok: true,
        command: 'OBSERVE_START',
        observing: true,
        dialogGuard: dialogGuard.active
      };
    }

    function observeStop() {
      stopObservation();
      return { ok: true, command: 'OBSERVE_STOP', observing: false };
    }

    function setDialogPolicy(payload) {
      payload = payload || {};
      var keys = ['approve', 'logOnly', 'cooldown'];
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        if (Array.isArray(payload[key])) {
          var next = [];
          for (var j = 0; j < payload[key].length; j += 1) {
            if (typeof payload[key][j] === 'string' && payload[key][j].length > 0) {
              next.push(payload[key][j]);
            }
          }
          policy[key] = next;
        }
      }
      return { ok: true, command: 'DIALOG_POLICY', dialogs: clonePolicy(policy) };
    }

    function guardInstall() {
      var installed = installDialogGuard();
      return {
        ok: true,
        command: 'GUARD_INSTALL',
        guardInstalled: installed,
        dialogGuard: dialogGuard.active
      };
    }

    function submit(payload) {
      submitDispatched = false;
      submitResolved = false;
      var requestedMode = payload && payload.mode;
      if (requestedMode !== 'semi' && requestedMode !== 'auto') {
        return {
          ok: false,
          errorCode: 'INVALID_MODE',
          postSubmit: false,
          recommendedState: 'paused'
        };
      }
      if (paused) {
        return {
          ok: false,
          errorCode: 'PAUSED',
          pauseReason: pauseReason,
          postSubmit: false,
          recommendedState: 'paused'
        };
      }
      var tz = timezoneOffsetMin();
      if (tz !== KST_OFFSET_MIN) {
        setPaused(PAUSE_REASONS.TIMEZONE_NOT_KST);
        return {
          ok: false,
          errorCode: 'TIMEZONE_NOT_KST',
          timezoneOffsetMin: tz,
          postSubmit: false,
          recommendedState: 'paused'
        };
      }
      if (!ajaxActive || !submitGuard.active) {
        var started = observeStart();
        if (!started.ok) return started;
      } else {
        installDialogGuard();
      }

      if (requestedMode === 'semi') {
        return {
          ok: true,
          command: 'SUBMIT',
          mode: 'semi',
          fired: false,
          postSubmit: false,
          dialogGuard: dialogGuard.active
        };
      }

      var host = win.$$;
      if (!host || typeof host.fnGoNext !== 'function') {
        restoreDialogGuard();
        return {
          ok: false,
          errorCode: 'FN_GO_NEXT_UNAVAILABLE',
          postSubmit: false,
          recommendedState: 'paused'
        };
      }
      submitDispatched = true;
      try {
        host.fnGoNext(2);
      } catch (error) {
        setPaused(PAUSE_REASONS.SUBMIT_ERROR);
        emit({
          event: 'SUBMIT_ERROR',
          errorCode: 'FN_GO_NEXT_FAILED',
          reason: 'FN_GO_NEXT_FAILED',
          pauseReason: PAUSE_REASONS.SUBMIT_ERROR,
          message: error && error.message ? String(error.message) : String(error),
          action: 'pause',
          postSubmit: true,
          recommendedState: 'unknown_result'
        });
        restoreDialogGuard();
        return {
          ok: false,
          errorCode: 'FN_GO_NEXT_FAILED',
          postSubmit: true,
          recommendedState: 'unknown_result'
        };
      }
      checkAiCorrectPopup();
      return {
        ok: true,
        command: 'SUBMIT',
        mode: 'auto',
        fired: true,
        postSubmit: true,
        dialogGuard: dialogGuard.active
      };
    }

    function continuePage() {
      stopObservation();
      clearPause();
      var btnArea = doc ? doc.querySelector('.cntnsRegBtnArea') : null;
      var host = win.$$;
      if (isElementVisible(btnArea) && host && typeof host.fnCntnsSafeReport === 'function') {
        host.fnCntnsSafeReport();
        return {
          ok: true,
          command: 'CONTINUE',
          via: 'fnCntnsSafeReport',
          hash: String((win.location && win.location.hash) || '')
        };
      }
      if (win.location) {
        win.location.hash = CONTINUE_HASH;
      }
      return {
        ok: true,
        command: 'CONTINUE',
        via: 'hash',
        hash: String((win.location && win.location.hash) || '')
      };
    }

    function handleCommand(command, payload) {
      try {
        switch (command) {
          case 'QUERY_STATE':
            return queryState();
          case 'GUARD_INSTALL':
            return guardInstall();
          case 'INJECT_FILES':
            return injectFiles(payload && payload.files !== undefined ? payload.files : payload);
          case 'APPLY_DATETIME':
            return applyDatetime(payload);
          case 'APPLY_LOCATION':
            return applyLocation(payload);
          case 'APPLY_VEHICLE':
            return applyVehicle(payload);
          case 'APPLY_REPORT':
            return applyReport(payload);
          case 'VERIFY':
            return verify(payload);
          case 'OBSERVE_START':
            return observeStart();
          case 'OBSERVE_STOP':
            return observeStop();
          case 'SUBMIT':
            return submit(payload);
          case 'DIALOG_POLICY':
            return setDialogPolicy(payload);
          case 'CONTINUE':
            return continuePage();
          default:
            return { ok: false, errorCode: 'UNKNOWN_COMMAND' };
        }
      } catch (ignored) {
        return { ok: false, errorCode: 'BRIDGE_ERROR' };
      }
    }

    function dispose() {
      stopObservation();
    }

    return {
      win: win,
      queryState: queryState,
      guardInstall: guardInstall,
      injectFiles: injectFiles,
      applyDatetime: applyDatetime,
      applyLocation: applyLocation,
      applyVehicle: applyVehicle,
      applyReport: applyReport,
      verify: verify,
      observeStart: observeStart,
      observeStop: observeStop,
      setDialogPolicy: setDialogPolicy,
      submit: submit,
      continuePage: continuePage,
      handleCommand: handleCommand,
      onEvent: onEvent,
      dispose: dispose,
      isPaused: function () { return paused; },
      getPauseReason: function () { return pauseReason; },
      isObserving: function () { return observing; },
      hasDialogGuard: function () { return dialogGuard.active; }
    };
  }

  return {
    createPortalBridgeCore: createPortalBridgeCore,
    constants: {
      HARD_SAFETY_TIMEOUT_MS: HARD_SAFETY_TIMEOUT_MS,
      KST_OFFSET_MIN: KST_OFFSET_MIN,
      KOREA_MIN_LAT: KOREA_MIN_LAT,
      KOREA_MAX_LAT: KOREA_MAX_LAT,
      KOREA_MIN_LON: KOREA_MIN_LON,
      KOREA_MAX_LON: KOREA_MAX_LON,
      REPORT_URL_FRAGMENT: REPORT_URL_FRAGMENT,
      CONTINUE_HASH: CONTINUE_HASH,
      PAUSE_REASONS: PAUSE_REASONS,
      DIALOG_POLICY: DEFAULT_POLICY,
      AI_CORRECT_SELECTORS: AI_CORRECT_SELECTORS
    }
  };
});
