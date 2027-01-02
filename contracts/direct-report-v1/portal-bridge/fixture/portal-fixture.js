(function () {
  'use strict';

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  function byId(id) {
    return document.getElementById(id);
  }

  var stats = {
    readAsDataURLInvocations: 0,
    readBytes: 0,
    loadFilesCalls: 0,
    loadFilesNames: [],
    jpegMetaCalls: 0,
    jpegMetaOk: 0,
    jpegMetaErrors: 0,
    lastJpegMetaError: null,
    exifGpsApplies: 0,
    addLocalCalls: 0,
    addedFiles: [],
    getListInfoCalls: 0,
    uploadFileCalls: 0,
    lastUploadLines: [],
    fnGoNextCalls: 0,
    saveBeforeChkCalled: 0,
    saveBeforeChkRejected: 0,
    unknownConfirmCalls: 0,
    unknownAlertCalls: 0,
    aiCorrectPopupShown: 0,
    continueCalls: 0,
    fnCntnsSafeReportCalls: 0,
    routerReplaced: 0,
    ajaxResponses: 0,
    lastAjaxResponse: null,
    clickOnePlaceCalls: [],
    datepickerCalls: 0,
    afterAddFileCalls: 0,
    afterAddAllFileCalls: 0,
    aiCheckChangeEvents: 0,
    titleChangeEvents: 0,
    bodyChangeEvents: 0,
    vehicleChangeEvents: 0
  };
  window.__portalStats = stats;

  window.__portalConfig = {
    readerDelayMs: 8,
    rethrowJpegMetaError: true,
    saveBeforeChk: true,
    aiCorrectPopupOnGoNext: false,
    unknownDialogOnGoNext: null,
    submitResponse: null
  };

  window.__portalLoggedIn = true;
  window.__portalFixture = window.__portalFixture || {};
  window.__portalFixture.ajaxCompleteHandlers = [];
  window.__portalFixture.triggerAjaxComplete = triggerAjaxComplete;
  window.__portalFixture.parseExifGps = parseExifGps;

  window.commUploadConfig = {
    maxCount: 4,
    maxOne: '130MB',
    maxTotal: '180MB',
    imageMax: '30MB',
    extensions: ['mp4', 'mov', 'avi', 'jpg', 'jpeg', 'png']
  };

  function parseMbToBytes(value) {
    var match = /^(\d+(?:\.\d+)?)\s*MB$/i.exec(String(value || '').trim());
    if (!match) return NaN;
    return Number(match[1]) * 1048576;
  }

  function readU16(bytes, offset, little) {
    if (little) return bytes[offset] | (bytes[offset + 1] << 8);
    return (bytes[offset] << 8) | bytes[offset + 1];
  }

  function readU32(bytes, offset, little) {
    if (little) {
      return (bytes[offset]
        | (bytes[offset + 1] << 8)
        | (bytes[offset + 2] << 16)
        | (bytes[offset + 3] << 24)) >>> 0;
    }
    return ((bytes[offset] << 24)
      | (bytes[offset + 1] << 16)
      | (bytes[offset + 2] << 8)
      | bytes[offset + 3]) >>> 0;
  }

  function readAscii(bytes, start, length) {
    var out = '';
    for (var i = 0; i < length; i += 1) {
      var code = bytes[start + i];
      if (code === 0) break;
      out += String.fromCharCode(code);
    }
    return out;
  }

  function parseRational(bytes, offset, little) {
    var num = readU32(bytes, offset, little);
    var den = readU32(bytes, offset + 4, little);
    return den === 0 ? 0 : num / den;
  }

  function parseExifGps(bytes) {
    if (!bytes || bytes.length < 2 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
      throw new Error('JpegMeta: not a JPEG stream');
    }
    var offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xFF) {
        offset += 1;
        continue;
      }
      var marker = bytes[offset + 1];
      if (marker === 0xD9 || marker === 0xDA) break;
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
        offset += 2;
        continue;
      }
      var length = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (length < 2 || offset + 2 + length > bytes.length) break;
      if (marker === 0xE1) {
        var payload = offset + 4;
        var header = readAscii(bytes, payload, 6);
        if (header.indexOf('Exif') === 0) {
          var tiff = payload + 6;
          var little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
          var big = bytes[tiff] === 0x4D && bytes[tiff + 1] === 0x4D;
          if (!little && !big) return null;
          var ifd0 = readU32(bytes, tiff + 4, little);
          var gpsOffset = null;
          var ifd0Pos = tiff + ifd0;
          if (ifd0Pos + 2 <= bytes.length) {
            var count0 = readU16(bytes, ifd0Pos, little);
            for (var i = 0; i < count0; i += 1) {
              var entry0 = ifd0Pos + 2 + i * 12;
              if (entry0 + 12 > bytes.length) break;
              var tag0 = readU16(bytes, entry0, little);
              if (tag0 === 0x8825) {
                gpsOffset = readU32(bytes, entry0 + 8, little);
                break;
              }
            }
          }
          if (gpsOffset === null) return null;
          var gpsPos = tiff + gpsOffset;
          if (gpsPos + 2 > bytes.length) return null;
          var count = readU16(bytes, gpsPos, little);
          var latRef = null;
          var lonRef = null;
          var latValues = null;
          var lonValues = null;
          for (var j = 0; j < count; j += 1) {
            var entry = gpsPos + 2 + j * 12;
            if (entry + 12 > bytes.length) break;
            var tag = readU16(bytes, entry, little);
            var type = readU16(bytes, entry + 2, little);
            var countValue = readU32(bytes, entry + 4, little);
            if (tag === 0x0001) {
              latRef = readAscii(bytes, entry + 8, Math.min(4, countValue));
            } else if (tag === 0x0003) {
              lonRef = readAscii(bytes, entry + 8, Math.min(4, countValue));
            } else if (tag === 0x0002) {
              var latPtr = readU32(bytes, entry + 8, little);
              latValues = [
                parseRational(bytes, tiff + latPtr, little),
                parseRational(bytes, tiff + latPtr + 8, little),
                parseRational(bytes, tiff + latPtr + 16, little)
              ];
            } else if (tag === 0x0004) {
              var lonPtr = readU32(bytes, entry + 8, little);
              lonValues = [
                parseRational(bytes, tiff + lonPtr, little),
                parseRational(bytes, tiff + lonPtr + 8, little),
                parseRational(bytes, tiff + lonPtr + 16, little)
              ];
            }
            if (type === 0) break;
          }
          if (!latValues || !lonValues) return null;
          var lat = latValues[0] + latValues[1] / 60 + latValues[2] / 3600;
          var lon = lonValues[0] + lonValues[1] / 60 + lonValues[2] / 3600;
          if (latRef === 'S') lat = -lat;
          if (lonRef === 'W') lon = -lon;
          return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
        }
      }
      offset += 2 + length;
    }
    return null;
  }

  function JpegFile(input) {
    var bytes;
    if (input instanceof Uint8Array) {
      bytes = input;
    } else if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    } else {
      var binary = String(input || '');
      bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i) & 0xFF;
      }
    }
    stats.jpegMetaCalls += 1;
    if (bytes.length < 2 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
      throw new Error('JpegMeta: not a JPEG stream');
    }
    this.gps = parseExifGps(bytes);
    this.size = bytes.length;
  }
  window.JpegMeta = { JpegFile: JpegFile };

  (function installDelayedReader() {
    var proto = window.FileReader && window.FileReader.prototype;
    if (!proto || typeof proto.readAsDataURL !== 'function') return;
    var originalRead = proto.readAsDataURL;
    proto.readAsDataURL = function (blob) {
      stats.readAsDataURLInvocations += 1;
      stats.readBytes += Number(blob && blob.size) || 0;
      var reader = this;
      var delay = Number(window.__portalConfig.readerDelayMs);
      if (!Number.isFinite(delay) || delay < 0) delay = 8;
      window.setTimeout(function () {
        originalRead.call(reader, blob);
      }, delay);
    };
  })();

  function setDateFromTimestamp(ms) {
    var date = new Date(Number(ms) || 0);
    var dateEl = byId('DEVEL_DATE');
    var hhEl = byId('DEVEL_TIME_HH');
    var mmEl = byId('DEVEL_TIME_MM');
    var timeEl = byId('DEVEL_TIME');
    var dateText = date.getFullYear() + '. ' + pad(date.getMonth() + 1) + '. ' + pad(date.getDate()) + '.';
    var hh = pad(date.getHours());
    var mm = pad(date.getMinutes());
    if (dateEl) dateEl.value = dateText;
    if (hhEl) hhEl.value = hh;
    if (mmEl) mmEl.value = mm;
    if (timeEl) timeEl.value = hh + ':' + mm;
    return { dateText: dateText, hh: hh, mm: mm };
  }

  function loadFiles(file, dataArray) {
    stats.loadFilesCalls += 1;
    stats.loadFilesNames.push(file && file.name ? String(file.name) : '');
    setDateFromTimestamp(file && file.lastModified);

    var reader = new FileReader();
    reader.onloadend = function () {
      var dataUrl = String(reader.result || '');
      var comma = dataUrl.indexOf(',');
      var base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      try {
        var binary = window.atob(base64);
        var jpeg = new window.JpegMeta.JpegFile(binary);
        stats.jpegMetaOk += 1;
        if (jpeg && jpeg.gps) {
          var wEl = byId('C_A_W');
          var eEl = byId('C_A_E');
          if (wEl) wEl.value = String(jpeg.gps.lat);
          if (eEl) eEl.value = String(jpeg.gps.lon);
          stats.exifGpsApplies += 1;
        }
      } catch (error) {
        stats.jpegMetaErrors += 1;
        stats.lastJpegMetaError = String(error && error.message ? error.message : error);
        if (!window.__portalConfig || window.__portalConfig.rethrowJpegMetaError !== false) {
          throw error;
        }
      }
    };
    reader.readAsDataURL(file);
  }

  function clickOnePlace(lat, lon) {
    stats.clickOnePlaceCalls.push({ lat: Number(lat), lon: Number(lon) });
    var wEl = byId('C_A_W');
    var eEl = byId('C_A_E');
    var add1 = byId('add1');
    if (wEl) wEl.value = String(lat);
    if (eEl) eEl.value = String(lon);
    if (add1) add1.textContent = '서울특별시 테스트로 1';
  }

  function triggerAjaxComplete(options) {
    options = options || {};
    var status = Number(options.status);
    if (!Number.isFinite(status)) status = 200;
    var response = options.response !== undefined ? options.response : null;
    var responseURL = options.responseURL
      || 'https://www.safetyreport.go.kr/api/v1/portal/safereport/safereport';
    var text = response === null || response === undefined ? '' : JSON.stringify(response);

    if (status >= 200 && status < 300 && response && response.result === 'success'
      && options.writeSttemntNo !== false) {
      var noRaw = options.sttemntNoOverride !== undefined
        ? options.sttemntNoOverride
        : (response.STTEMNT_NO !== undefined ? response.STTEMNT_NO : response.sttemntNo);
      var sttemntEl = byId('sttemntNo');
      if (sttemntEl) sttemntEl.textContent = noRaw == null ? '' : String(noRaw);
    }

    var xhr = {
      status: status,
      readyState: 4,
      responseText: text,
      responseJSON: response,
      responseURL: responseURL
    };
    var settings = {
      url: 'https://www.safetyreport.go.kr/api/v1/portal/safereport/safereport',
      type: 'POST'
    };
    stats.ajaxResponses += 1;
    stats.lastAjaxResponse = { status: status, response: response, responseURL: responseURL };
    var handlers = window.__portalFixture.ajaxCompleteHandlers.slice();
    for (var i = 0; i < handlers.length; i += 1) {
      handlers[i]({ type: 'ajaxComplete' }, xhr, settings);
    }
  }

  function fnGoNext(step) {
    stats.fnGoNextCalls += 1;
    if (Number(step) !== 2) return;
    var config = window.__portalConfig || {};
    if (config.aiCorrectPopupOnGoNext) {
      var popup = byId('aiCrrctPopup');
      if (popup) popup.style.display = 'block';
      stats.aiCorrectPopupShown += 1;
      return;
    }
    if (config.unknownDialogOnGoNext) {
      var unknown = config.unknownDialogOnGoNext;
      if (unknown.kind === 'alert') {
        stats.unknownAlertCalls += 1;
        window.alert(String(unknown.text || ''));
      } else {
        stats.unknownConfirmCalls += 1;
        window.confirm(String(unknown.text || ''));
      }
      return;
    }
    if (config.saveBeforeChk !== false) {
      stats.saveBeforeChkCalled += 1;
      var accepted = window.confirm('유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.\n잘못된 내용이 없는지 다시 한번 확인해 주세요.');
      if (!accepted) {
        stats.saveBeforeChkRejected += 1;
        return;
      }
    }
    var submitConfig = config.submitResponse || {
      status: 200,
      response: { result: 'success', STTEMNT_NO: '1270000001' }
    };
    triggerAjaxComplete(submitConfig);
  }

  var filesMeta = [];

  function clearUploads() {
    filesMeta.length = 0;
  }

  function validateUpload(file) {
    var config = window.commUploadConfig || {};
    var name = String((file && file.name) || '');
    var lower = name.toLowerCase();
    var dot = lower.lastIndexOf('.');
    var ext = dot >= 0 ? lower.slice(dot + 1) : '';
    var extensions = Array.isArray(config.extensions)
      ? config.extensions.map(function (value) { return String(value).toLowerCase(); })
      : [];
    if (extensions.indexOf(ext) === -1) return 'extension';
    if (filesMeta.length >= Number(config.maxCount)) return 'count';
    var size = Number(file && file.size) || 0;
    var isImage = ext === 'jpg' || ext === 'jpeg' || ext === 'png';
    var oneLimit = parseMbToBytes(config.maxOne);
    var imageLimit = parseMbToBytes(config.imageMax);
    var totalLimit = parseMbToBytes(config.maxTotal);
    if (isImage && Number.isFinite(imageLimit) && size > imageLimit) return 'image_size';
    if (!isImage && Number.isFinite(oneLimit) && size > oneLimit) return 'size';
    var existingTotal = filesMeta.reduce(function (sum, item) { return sum + Number(item.size || 0); }, 0);
    if (Number.isFinite(totalLimit) && existingTotal + size > totalLimit) return 'total';
    return null;
  }

  function uploadFile() {
    stats.uploadFileCalls += 1;
    var count = filesMeta.length;
    var lines = [];
    for (var i = 0; i < filesMeta.length; i += 1) {
      var meta = filesMeta[i];
      var date = new Date(Number(meta.file && meta.file.lastModified) || 0);
      meta.date = date.getFullYear() + '/' + pad(date.getMonth() + 1) + '/' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
      lines.push('* (' + (i + 1) + '/' + count + ') G: ' + meta.date);
    }
    stats.lastUploadLines = lines;
    var contents = byId('C_A_CONTENTS');
    if (contents && lines.length > 0) {
      var base = String(contents.value || '').replace(/\n?\* \(\d+\/\d+\) G: [^\n]*/g, '');
      contents.value = base ? base + '\n' + lines.join('\n') : lines.join('\n');
    }
  }

  function createRouterApi() {
    function routerLoadFiles(file, dataArray) {
      return loadFiles(file, dataArray);
    }
    function routerClickOnePlace(lat, lon) {
      return clickOnePlace(lat, lon);
    }
    function routerFnGoNext(step) {
      return fnGoNext(step);
    }
    function routerFnCntnsSafeReport() {
      stats.continueCalls += 1;
      stats.fnCntnsSafeReportCalls += 1;
      window.location.hash = '#safereport/safereport3?CNTNS=1';
      window.$$ = createRouterApi();
      stats.routerReplaced += 1;
      clearUploads();
      var sttemntEl = byId('sttemntNo');
      if (sttemntEl) sttemntEl.textContent = '';
    }
    return {
      loadFiles: routerLoadFiles,
      clickOnePlace: routerClickOnePlace,
      fnGoNext: routerFnGoNext,
      fnCntnsSafeReport: routerFnCntnsSafeReport,
      alertDevelDtmChanged: function () { return undefined; }
    };
  }

  window.RAONKUPLOAD = {
    filesMeta: filesMeta,
    AddLocalFileObjectWithCallback: function (payload, callback, uploadId) {
      stats.addLocalCalls += 1;
      var entries = payload && Array.isArray(payload.fileDataArray) ? payload.fileDataArray : [];
      var filtered = [];
      for (var i = 0; i < entries.length; i += 1) {
        var file = entries[i] && entries[i].object;
        if (!file) continue;
        var reason = validateUpload(file);
        if (reason !== null) {
          filtered.push({
            name: String(file.name || ''),
            size: Number(file.size) || 0,
            reason: reason
          });
          continue;
        }
        filesMeta.push({
          file: file,
          name: String(file.name || ''),
          size: Number(file.size) || 0,
          date: null
        });
        stats.addedFiles.push(String(file.name || ''));
        if (typeof window.RAONKUPLOAD_AfterAddFile === 'function') {
          window.RAONKUPLOAD_AfterAddFile(file);
        }
        if (window.$$ && typeof window.$$.loadFiles === 'function') {
          window.$$.loadFiles(file, payload.fileDataArray);
        }
      }
      if (typeof window.RAONKUPLOAD_AfterAddAllFile === 'function') {
        window.RAONKUPLOAD_AfterAddAllFile();
      }
      if (filesMeta.length > 0) uploadFile();
      if (typeof callback === 'function') {
        callback(filtered.length > 0 ? { data: filtered } : null);
      }
    },
    GetListInfo: function () {
      stats.getListInfoCalls += 1;
      return {
        newFile: filesMeta.map(function (item) {
          return {
            name: item.name,
            size: item.size,
            file: item.file,
            date: item.date
          };
        }),
        webFile: []
      };
    },
    uploadFile: uploadFile
  };

  window.RAONKUPLOAD_AfterAddFile = function () {
    stats.afterAddFileCalls += 1;
  };
  window.RAONKUPLOAD_AfterAddAllFile = function () {
    stats.afterAddAllFileCalls += 1;
  };

  function jq(selector) {
    var elements = [];
    if (typeof selector === 'string') {
      elements = Array.prototype.slice.call(document.querySelectorAll(selector));
    } else if (selector instanceof Element) {
      elements = [selector];
    } else if (selector instanceof Document) {
      elements = [selector];
    }
    var wrapper = {
      datepicker: function (command, value) {
        if (command === 'setDate') {
          stats.datepickerCalls += 1;
          for (var i = 0; i < elements.length; i += 1) {
            var el = elements[i];
            var target = el && el.id === 'DEVEL_DATE'
              ? el
              : (el && typeof el.querySelector === 'function' ? el.querySelector('#DEVEL_DATE') : null);
            if (target) target.value = value;
          }
        }
        return wrapper;
      },
      val: function (value) {
        if (value === undefined) {
          if (!elements.length) return undefined;
          var first = elements[0];
          return first && 'value' in first ? first.value : undefined;
        }
        for (var i = 0; i < elements.length; i += 1) {
          if ('value' in elements[i]) elements[i].value = value;
        }
        return wrapper;
      },
      trigger: function (eventName) {
        for (var i = 0; i < elements.length; i += 1) {
          var el = elements[i];
          if (el && typeof el.dispatchEvent === 'function') {
            el.dispatchEvent(new Event(eventName, { bubbles: true }));
          }
        }
        return wrapper;
      },
      ajaxComplete: function (handler) {
        if (typeof handler === 'function' && window.__portalFixture.ajaxCompleteHandlers.indexOf(handler) === -1) {
          window.__portalFixture.ajaxCompleteHandlers.push(handler);
        }
        return wrapper;
      },
      on: function (eventName, handler) {
        if (eventName === 'ajaxComplete') {
          if (typeof handler === 'function' && window.__portalFixture.ajaxCompleteHandlers.indexOf(handler) === -1) {
            window.__portalFixture.ajaxCompleteHandlers.push(handler);
          }
        }
        return wrapper;
      },
      off: function (eventName, handler) {
        if (eventName === 'ajaxComplete') {
          var index = window.__portalFixture.ajaxCompleteHandlers.indexOf(handler);
          if (index >= 0) window.__portalFixture.ajaxCompleteHandlers.splice(index, 1);
        }
        return wrapper;
      }
    };
    return wrapper;
  }
  jq.fn = {};
  window.$ = jq;
  window.jQuery = jq;

  window.$$ = createRouterApi();

  function syncTime() {
    var hh = byId('DEVEL_TIME_HH');
    var mm = byId('DEVEL_TIME_MM');
    var time = byId('DEVEL_TIME');
    if (time && hh && mm) time.value = String(hh.value || '') + ':' + String(mm.value || '');
  }
  var hhEl = byId('DEVEL_TIME_HH');
  var mmEl = byId('DEVEL_TIME_MM');
  if (hhEl) hhEl.addEventListener('change', syncTime);
  if (mmEl) mmEl.addEventListener('change', syncTime);

  var aiEl = byId('aiCrrctCheck');
  if (aiEl) aiEl.addEventListener('change', function () { stats.aiCheckChangeEvents += 1; });
  var titleEl = byId('C_A_TITLE');
  if (titleEl) titleEl.addEventListener('change', function () { stats.titleChangeEvents += 1; });
  var bodyEl = byId('C_A_CONTENTS');
  if (bodyEl) bodyEl.addEventListener('change', function () { stats.bodyChangeEvents += 1; });
  var vehicleEl = byId('VHRNO');
  if (vehicleEl) vehicleEl.addEventListener('change', function () { stats.vehicleChangeEvents += 1; });

  window.__portalFixture.createRouterApi = createRouterApi;
  window.__portalFixture.clearUploads = clearUploads;
  window.__portalFixture.setDateFromTimestamp = setDateFromTimestamp;
})();
