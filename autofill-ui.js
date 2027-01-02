import { mountDirectReportHud } from './src/directReport/fireUi.js';

(() => {
  if (window.__srAutofillUiLoaded) return;
  window.__srAutofillUiLoaded = true;

  const CHANNEL = 'sr-autofill-bridge-v1';
  const HOST_ID = 'sr-autofill-card-host';
  const HOLDER_ID = 'raonkuploader_holder_kupload1';
  const FRAME_ID = 'raonkuploader_frame_kupload1';
  const BRIDGE_TIMEOUT_MS = 10000;
  const QUERY_STATE_TIMEOUT_MS = 2500;
  const INFER_TIMEOUT_MS = 15000;
  const SCREEN_INFER_TIMEOUT_MS = 45000;
  const PLATE_INFER_TIMEOUT_MS = 90000;
  const SCREEN_RESULT_TYPE = 'SR_INFER_OSD_RESULT';
  const NO_API_MESSAGE = '신고 화면 구조가 바뀌어 자동 첨부를 사용할 수 없습니다. 아래 기본 첨부 기능을 이용해 주세요.';
  const ATTACH_ONLY_MESSAGE = '일부 파일은 지원하지 않는 형식이라 첨부만 진행했습니다.';
  const NO_VEHICLE_MESSAGE = '차량번호 없음이 선택되어 있어 입력하지 않았습니다';
  const SCREEN_SEARCH_MESSAGE = '사진 화면의 촬영 시각·위치를 찾는 중...';
  const PLATE_SEARCH_MESSAGE = '차량번호 찾는 중...';
  const PLATE_GUIDE_MESSAGE = '차량번호 후보를 누르면 입력됩니다.';

  let theme = 'system';
  let host = null;
  let root = null;
  let mountedHolder = null;
  let mounted = null;
  let dropGeneration = 0;
  let bridgeSeq = 0;
  let baselinePromise = Promise.resolve();
  let state = createEmptyState();
  const pendingBridge = new Map();
  const bridgeEventListeners = new Set();
  let hudController = null;

  let inferFrame = null;
  let inferReady = null;
  let inferReadyResolve = null;
  let inferReadyDone = false;
  let inferSeq = 0;
  let activePlateRequest = null;
  const pendingInfer = new Map();

  function createEmptyState() {
    return {
      initialDatetime: null,
      lastKnownDatetime: null,
      initialLocation: null,
      appliedLocation: null,
      userEditedDatetime: false,
      userEditedLocation: false,
      abort: null,
    };
  }

  const themeValue = () => theme === 'system'
    ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : theme;
  const applyTheme = () => {
    if (host) host.dataset.srTheme = themeValue();
    if (hudController) hudController.applyTheme();
  };

  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.sync) {
      chrome.storage.sync.get('theme', values => {
        theme = values && values.theme ? values.theme : 'system';
        applyTheme();
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'sync' && changes.theme) {
          theme = changes.theme.newValue || 'system';
          applyTheme();
        }
      });
    }
  } catch {
    // Storage access is unavailable in some isolated harnesses; system theme still works.
  }
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  } catch {
    // Older media query implementations do not support change listeners.
  }

  window.addEventListener('message', event => {
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.dir === 'from-main') {
      const pending = pendingBridge.get(data.requestId);
      if (pending) pending(data);
      return;
    }
    if (data.dir === 'event-from-main') {
      for (const listener of bridgeEventListeners) {
        try {
          listener(data);
        } catch {
          // One listener error must not break other bridge event listeners.
        }
      }
    }
  });

  function onBridgeEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    bridgeEventListeners.add(listener);
    return () => {
      bridgeEventListeners.delete(listener);
    };
  }

  function callBridge(command, payload = {}, timeoutMs = BRIDGE_TIMEOUT_MS) {
    return new Promise(resolve => {
      const requestId = `sr-bridge-${++bridgeSeq}`;
      let timer = null;
      const finish = value => {
        if (!pendingBridge.has(requestId)) return;
        pendingBridge.delete(requestId);
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      pendingBridge.set(requestId, finish);
      timer = setTimeout(() => finish({ ok: false, errorCode: 'BRIDGE_TIMEOUT' }), timeoutMs);
      window.postMessage({ channel: CHANNEL, dir: 'to-main', requestId, command, ...payload }, location.origin);
    });
  }

  window.addEventListener('message', event => {
    if (!inferFrame || event.source !== inferFrame.contentWindow) return;
    const expectedOrigin = 'chrome-extension://' + chrome.runtime.id;
    if (event.origin !== expectedOrigin) return;
    const data = event.data;
    if (!data || typeof data.type !== 'string') return;
    if (data.type === 'SR_INFER_READY') {
      inferReadyDone = true;
      if (inferReadyResolve) inferReadyResolve();
      return;
    }
    if (data.type === 'SR_INFER_RESULT') {
      const pending = pendingInfer.get(data.requestId);
      if (!pending) return;
      if (data.generation !== undefined && data.generation !== pending.generation) return;
      pending.onResult(data);
      return;
    }
    if (data.type === SCREEN_RESULT_TYPE) {
      const pending = pendingInfer.get(data.requestId);
      if (!pending) return;
      if (data.generation !== undefined && data.generation !== pending.generation) return;
      pending.onScreen(data);
      return;
    }
    if (data.type === 'SR_INFER_PLATES_RESULT') {
      const pending = pendingInfer.get(data.requestId);
      if (!pending) return;
      if (data.generation !== undefined && data.generation !== pending.generation) return;
      pending.onPlates(data);
    }
  });

  function ensureInferFrame() {
    if (inferFrame && inferFrame.isConnected) return inferFrame;
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('infer.html');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;pointer-events:none;opacity:0;';
    inferReadyDone = false;
    inferReady = new Promise(resolve => {
      inferReadyResolve = resolve;
    });
    (document.body || document.documentElement).appendChild(frame);
    inferFrame = frame;
    return frame;
  }

  async function waitForInferReady() {
    if (inferReadyDone) return;
    let timer = null;
    try {
      await Promise.race([
        inferReady,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('INFER_READY_TIMEOUT')), INFER_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function cancelPendingInfer() {
    for (const pending of Array.from(pendingInfer.values())) {
      try {
        pending.cancel();
      } catch {
        // Ignore already-settled inference requests.
      }
    }
    pendingInfer.clear();
  }

  function emptyPlatePayload() {
    return { ok: true, plateCandidates: [] };
  }

  function normalizePlatePayload(payload) {
    if (Array.isArray(payload)) return { ok: true, plateCandidates: payload };
    if (!payload || typeof payload !== 'object') return { ok: false, plateCandidates: [] };
    return {
      ok: payload.ok !== false,
      plateCandidates: Array.isArray(payload.plateCandidates) ? payload.plateCandidates : [],
    };
  }

  function emptyScreenPayload() {
    return { ok: true, datetime: null, location: null, cutCandidates: [] };
  }

  function normalizeScreenPayload(payload) {
    if (!payload || typeof payload !== 'object') return { ok: false, datetime: null, location: null, cutCandidates: [] };
    const source = payload.result && typeof payload.result === 'object' ? payload.result : payload;
    return {
      ok: payload.ok !== false && source.ok !== false,
      datetime: source.datetime && typeof source.datetime === 'object' ? source.datetime : null,
      location: source.location && typeof source.location === 'object' ? source.location : null,
      cutCandidates: Array.isArray(source.cutCandidates) ? source.cutCandidates : [],
    };
  }

  function isValidDatetime(dt) {
    return !!(dt && typeof dt.dateDots === 'string' && typeof dt.hh === 'string' && typeof dt.mm === 'string');
  }

  async function analyzeViaInferFrame(files, generation) {
    const frame = ensureInferFrame();
    const expectedOrigin = 'chrome-extension://' + chrome.runtime.id;
    await waitForInferReady();
    const requestId = `sr-infer-${++inferSeq}`;
    let resolveScreen;
    let resolvePlates;
    const screenPromise = new Promise(resolve => {
      resolveScreen = resolve;
    });
    const platesPromise = new Promise(resolve => {
      resolvePlates = resolve;
    });
    let stage1Done = false;
    let stage1Settled = false;
    let screenDone = false;
    let platesDone = false;
    let screenTimer = null;
    let plateTimer = null;
    let rejectStage1 = null;
    const maybeCleanup = () => {
      if (stage1Done && stage1Settled && screenDone && platesDone) pendingInfer.delete(requestId);
    };
    const finishScreen = payload => {
      if (screenDone) return;
      screenDone = true;
      if (screenTimer) {
        clearTimeout(screenTimer);
        screenTimer = null;
      }
      resolveScreen(payload);
      maybeCleanup();
    };
    const finishPlates = payload => {
      if (platesDone) return;
      platesDone = true;
      if (plateTimer) {
        clearTimeout(plateTimer);
        plateTimer = null;
      }
      resolvePlates(payload);
      maybeCleanup();
    };
    const stage1Promise = new Promise((resolve, reject) => {
      rejectStage1 = reject;
      const timer = setTimeout(() => {
        if (stage1Done) return;
        stage1Done = true;
        stage1Settled = true;
        finishScreen(emptyScreenPayload());
        finishPlates({ ok: false, plateCandidates: [] });
        pendingInfer.delete(requestId);
        reject(new Error('ANALYZE_TIMEOUT'));
      }, INFER_TIMEOUT_MS);
      pendingInfer.set(requestId, {
        generation,
        onResult: data => {
          if (stage1Done) return;
          stage1Done = true;
          clearTimeout(timer);
          if (!data.ok) {
            stage1Settled = true;
            finishScreen(emptyScreenPayload());
            finishPlates({ ok: false, plateCandidates: [] });
            pendingInfer.delete(requestId);
            reject(new Error(data.errorCode || 'ANALYZE_FAILED'));
            return;
          }
          const screenPending = data.osdPending === true;
          const platesPending = data.platesPending === true;
          const stage1Result = {
            result: data.result,
            screenPending,
            platesPending,
            requestId,
            generation,
          };
          if (screenPending) {
            screenTimer = setTimeout(() => {
              finishScreen(emptyScreenPayload());
            }, SCREEN_INFER_TIMEOUT_MS);
          } else {
            finishScreen(emptyScreenPayload());
          }
          if (platesPending) {
            plateTimer = setTimeout(() => {
              finishPlates({ ok: false, plateCandidates: [] });
            }, PLATE_INFER_TIMEOUT_MS);
          } else {
            finishPlates({ ok: true, plateCandidates: [] });
          }
          stage1Settled = true;
          resolve(stage1Result);
          maybeCleanup();
        },
        onScreen: data => {
          finishScreen(normalizeScreenPayload(data));
        },
        onPlates: data => {
          finishPlates(normalizePlatePayload(data));
        },
        cancel: () => {
          clearTimeout(timer);
          if (screenTimer) {
            clearTimeout(screenTimer);
            screenTimer = null;
          }
          if (plateTimer) {
            clearTimeout(plateTimer);
            plateTimer = null;
          }
          if (!stage1Done) {
            stage1Done = true;
            stage1Settled = true;
            rejectStage1(new Error('ANALYZE_CANCELLED'));
          }
          if (!screenDone) finishScreen(emptyScreenPayload());
          if (!platesDone) finishPlates({ ok: false, plateCandidates: [] });
          pendingInfer.delete(requestId);
        },
      });
      frame.contentWindow.postMessage({ type: 'SR_INFER_ANALYZE', requestId, generation, files }, expectedOrigin);
    });
    const stage1 = await stage1Promise;
    return { ...stage1, screenPromise, platesPromise };
  }

  async function analyzeFiles(files, generation) {
    if (typeof window.__srAutofillAnalyzeOverride === 'function') {
      const override = await window.__srAutofillAnalyzeOverride(files, generation);
      if (override && typeof override === 'object' && 'ok' in override && 'result' in override) {
        if (!override.ok) throw new Error(override.errorCode || 'ANALYZE_FAILED');
        const screenPending = override.osdPending === true;
        let screenPromise;
        if (override.osdPromise && typeof override.osdPromise.then === 'function') {
          screenPromise = Promise.resolve(override.osdPromise)
            .then(normalizeScreenPayload)
            .catch(() => emptyScreenPayload());
        } else {
          screenPromise = Promise.resolve(emptyScreenPayload());
        }
        const platesPending = override.platesPending === true;
        let platesPromise;
        if (override.platesPromise && typeof override.platesPromise.then === 'function') {
          platesPromise = Promise.resolve(override.platesPromise)
            .then(normalizePlatePayload)
            .catch(() => ({ ok: false, plateCandidates: [] }));
        } else {
          platesPromise = Promise.resolve(normalizePlatePayload({
            ok: true,
            plateCandidates: Array.isArray(override.plateCandidates) ? override.plateCandidates : [],
          }));
        }
        return {
          result: override.result,
          screenPending,
          screenPromise,
          platesPending,
          requestId: override.requestId ?? null,
          generation,
          platesPromise,
        };
      }
      if (!override) throw new Error('ANALYZE_EMPTY');
      return {
        result: override,
        screenPending: false,
        screenPromise: Promise.resolve(emptyScreenPayload()),
        platesPending: false,
        requestId: null,
        generation,
        platesPromise: Promise.resolve({ ok: true, plateCandidates: [] }),
      };
    }
    return analyzeViaInferFrame(files, generation);
  }

  const CARD_STYLES = `
:host { all: initial; display: block; }
.sr-autofill-card { display: flex; flex-direction: column; gap: 10px; padding: 14px; background: var(--sr-surface); border: 1px solid var(--sr-border); border-radius: var(--sr-radius); box-shadow: var(--sr-shadow); color: var(--sr-text); font: 400 var(--sr-font-body)/1.5 var(--sr-font); }
.sr-autofill-head { display: flex; flex-direction: column; gap: 4px; }
.sr-autofill-heading { display: flex; align-items: center; gap: 8px; font-size: var(--sr-font-title); font-weight: 700; line-height: 22px; }
.sr-autofill-caption { color: var(--sr-text-muted); font-size: var(--sr-font-meta); line-height: 18px; }
.sr-autofill-drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-height: 76px; padding: 12px; border: 1.5px dashed var(--sr-control-border); border-radius: var(--sr-radius-sm); background: var(--sr-surface-2); text-align: center; cursor: pointer; }
.sr-autofill-drop:hover, .sr-autofill-drop--over { border-color: var(--sr-primary); background: var(--sr-primary-soft); }
.sr-autofill-drop-title { font-weight: 650; }
.sr-autofill-drop-hint { color: var(--sr-text-muted); font-size: var(--sr-font-meta); }
.sr-autofill-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sr-autofill-messages { display: flex; flex-direction: column; gap: 6px; }
.sr-autofill-message { padding: 7px 10px; border: 1px solid var(--sr-border); border-radius: var(--sr-radius-sm); background: var(--sr-surface-2); font-size: var(--sr-font-meta); line-height: 18px; }
.sr-autofill-message--ok { border-color: var(--sr-tone-accept-border); background: var(--sr-tone-accept-bg); color: var(--sr-tone-accept-fg); }
.sr-autofill-message--warn { border-color: var(--sr-tone-partial-border); background: var(--sr-tone-partial-bg); color: var(--sr-tone-partial-fg); }
.sr-autofill-message--error { border-color: var(--sr-tone-reject-border); background: var(--sr-tone-reject-bg); color: var(--sr-tone-reject-fg); }
.sr-autofill-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.sr-autofill-chip { min-height: 28px; padding: 3px 8px; font-size: var(--sr-font-meta) !important; line-height: 18px; }
`;

  function findHolder() {
    const holderEl = document.getElementById(HOLDER_ID);
    const frameEl = document.getElementById(FRAME_ID);
    if (!holderEl || !frameEl) return null;
    if (!holderEl.parentNode) return null;
    return holderEl;
  }

  function datetimeSnapshot(source) {
    const snap = source || {};
    return {
      develDate: String(snap.develDate ?? ''),
      develHH: String(snap.develHH ?? ''),
      develMM: String(snap.develMM ?? ''),
    };
  }

  function sameDatetime(a, b) {
    if (!a || !b) return false;
    return a.develDate === b.develDate && a.develHH === b.develHH && a.develMM === b.develMM;
  }

  function locationSnapshot(source) {
    const snap = source || {};
    const lat = Number.isFinite(snap.lat) ? snap.lat : null;
    const lon = Number.isFinite(snap.lon) ? snap.lon : null;
    return { lat, lon, add1: String(snap.add1 ?? '') };
  }

  function haversineMeters(aLat, aLon, bLat, bLon) {
    const toRad = value => (value * Math.PI) / 180;
    const radius = 6371000;
    const dLat = toRad(bLat - aLat);
    const dLon = toRad(bLon - aLon);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
      + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * radius * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function computeUserFlags(snapshot) {
    const currentDatetime = datetimeSnapshot(snapshot);
    let userEditedDatetime = state.userEditedDatetime;
    if (!userEditedDatetime && state.lastKnownDatetime && !sameDatetime(currentDatetime, state.lastKnownDatetime)) {
      userEditedDatetime = true;
    }
    const currentLocation = locationSnapshot(snapshot);
    let userEditedLocation = state.userEditedLocation;
    if (!userEditedLocation) {
      if (currentLocation.lat !== null && currentLocation.lon !== null) {
        if (!state.appliedLocation
          || haversineMeters(currentLocation.lat, currentLocation.lon, state.appliedLocation.lat, state.appliedLocation.lon) > 100) {
          userEditedLocation = true;
        }
      } else {
        const currentAdd1 = currentLocation.add1.trim();
        const initialAdd1 = (state.initialLocation?.add1 || '').trim();
        if (currentAdd1 !== '' && currentAdd1 !== initialAdd1) {
          userEditedLocation = true;
        }
      }
    }
    return { userEditedDatetime, userEditedLocation };
  }

  function buildCard(hostEl, shadowRoot) {
    for (const filename of ['ui-tokens.css', 'ui-components.css']) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      try {
        link.href = chrome.runtime.getURL(filename);
      } catch {
        link.href = filename;
      }
      shadowRoot.append(link);
    }
    const style = document.createElement('style');
    style.textContent = CARD_STYLES;
    shadowRoot.append(style);
    const shell = document.createElement('div');
    shell.className = 'sr-ui';
    shell.innerHTML = `
      <section class="sr-autofill-card">
        <header class="sr-autofill-head">
          <div class="sr-autofill-heading">사진 빠르게 첨부하기</div>
          <p class="sr-autofill-caption">사진을 끌어다 놓으면 촬영 시각과 위치, 차량번호 후보를 찾아 신고서 작성을 도와줍니다.</p>
        </header>
        <div class="sr-autofill-drop" data-role="dropzone" tabindex="0" role="button" aria-label="사진을 끌어다 놓는 곳">
          <p class="sr-autofill-drop-title">여기에 사진을 끌어다 놓으세요</p>
          <p class="sr-autofill-drop-hint">또는 아래 버튼으로 사진을 고를 수 있습니다.</p>
        </div>
        <div class="sr-autofill-actions">
          <button type="button" class="sr-button sr-button--primary" data-role="pick">사진 고르기</button>
          <button type="button" class="sr-button" data-role="open-studio">블랙박스 영상 편집 열기</button>
          <input type="file" multiple accept="image/*,video/*" data-role="file-input" hidden>
        </div>
        <div class="sr-autofill-messages" data-role="messages" hidden></div>
        <div class="sr-autofill-chips" data-role="chips" hidden></div>
      </section>`;
    shadowRoot.append(shell);
    return {
      host: hostEl,
      root: shadowRoot,
      shell,
      dropzone: shell.querySelector('[data-role="dropzone"]'),
      pick: shell.querySelector('[data-role="pick"]'),
      openStudio: shell.querySelector('[data-role="open-studio"]'),
      fileInput: shell.querySelector('[data-role="file-input"]'),
      messages: shell.querySelector('[data-role="messages"]'),
      chips: shell.querySelector('[data-role="chips"]'),
    };
  }

  function clearUi(ui) {
    ui.messages.replaceChildren();
    ui.messages.hidden = true;
    ui.chips.replaceChildren();
    ui.chips.hidden = true;
  }

  function addMessage(ui, text, tone = 'info') {
    const item = document.createElement('p');
    item.className = `sr-autofill-message sr-autofill-message--${tone}`;
    item.setAttribute('role', 'status');
    item.textContent = text;
    ui.messages.append(item);
    ui.messages.hidden = false;
    return item;
  }

  function replaceWorkingMessage(item, text, tone = 'info') {
    if (!item || !item.isConnected) return;
    item.className = `sr-autofill-message sr-autofill-message--${tone}`;
    item.textContent = text;
  }

  function addChip(ui, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sr-button sr-autofill-chip';
    button.textContent = label;
    button.addEventListener('click', () => {
      Promise.resolve(onClick()).catch(() => {});
    });
    ui.chips.append(button);
    ui.chips.hidden = false;
    return button;
  }

  function showPlateStatus(ui, active) {
    if (active.statusEl && active.statusEl.isConnected) return active.statusEl;
    const item = document.createElement('p');
    item.className = 'sr-autofill-message sr-autofill-message--info';
    item.setAttribute('role', 'status');
    item.setAttribute('data-role', 'plate-status');
    item.textContent = PLATE_SEARCH_MESSAGE;
    ui.messages.append(item);
    ui.messages.hidden = false;
    active.statusEl = item;
    return item;
  }

  function removePlateStatus(active) {
    if (!active || !active.statusEl) return;
    const item = active.statusEl;
    active.statusEl = null;
    const parent = item.parentNode;
    if (parent) {
      item.remove();
      if (!parent.childElementCount) parent.hidden = true;
    }
  }

  function showScreenStatus(ui, active) {
    if (active.screenStatusEl && active.screenStatusEl.isConnected) return active.screenStatusEl;
    const item = document.createElement('p');
    item.className = 'sr-autofill-message sr-autofill-message--info';
    item.setAttribute('role', 'status');
    item.setAttribute('data-role', 'screen-status');
    item.textContent = SCREEN_SEARCH_MESSAGE;
    ui.messages.append(item);
    ui.messages.hidden = false;
    active.screenStatusEl = item;
    return item;
  }

  function removeScreenStatus(active) {
    if (!active || !active.screenStatusEl) return;
    const item = active.screenStatusEl;
    active.screenStatusEl = null;
    const parent = item.parentNode;
    if (parent) {
      item.remove();
      if (!parent.childElementCount) parent.hidden = true;
    }
  }

  function renderCutCandidates(ui, cuts, active, generation, hasDatetimeFields) {
    if (!Array.isArray(cuts) || !cuts.length) return;
    if (!root || mounted !== ui || generation !== dropGeneration || activePlateRequest !== active) return;
    cuts.forEach((cut, index) => {
      if (!cut || typeof cut !== 'object') return;
      const cutDatetime = cut.datetime || null;
      const cutLocation = cut.location || null;
      const hasCutDatetime = !!(cutDatetime && hasDatetimeFields && isValidDatetime(cutDatetime));
      const hasCutLocation = !!(cutLocation && Number.isFinite(cutLocation.lat) && Number.isFinite(cutLocation.lon));
      if (!hasCutDatetime && !hasCutLocation) return;
      const label = cut.label ? String(cut.label) : `사진 ${index + 1}`;
      addChip(ui, label, async () => {
        if (generation !== dropGeneration || !root) return;
        if (hasCutDatetime) {
          const applied = await applyDatetimeViaBridge(cutDatetime);
          if (generation !== dropGeneration || !root) return;
          if (applied && applied.ok) {
            state.lastKnownDatetime = datetimeSnapshot(applied.applied);
            addMessage(ui, `촬영 시각 적용됨: ${cutDatetime.dateDots} ${cutDatetime.hh}:${cutDatetime.mm}`, 'ok');
          }
        }
        if (hasCutLocation) {
          const applied = await callBridge('APPLY_LOCATION', {
            lat: cutLocation.lat,
            lon: cutLocation.lon,
            skipIfSiteAlreadySet: false,
          });
          if (generation !== dropGeneration || !root) return;
          if (applied && applied.ok) {
            state.appliedLocation = { lat: cutLocation.lat, lon: cutLocation.lon };
            addMessage(ui, '사진에 저장된 위치 적용됨', 'ok');
          }
        }
      });
    });
  }

  function renderPlateCandidates(ui, candidates, active, generation) {
    if (!Array.isArray(candidates) || !candidates.length) return;
    if (!root || mounted !== ui || generation !== dropGeneration || activePlateRequest !== active) return;
    let added = false;
    for (const candidate of candidates) {
      if (active.plateCount >= 4) break;
      if (!candidate || typeof candidate.plate !== 'string' || !candidate.plate.trim()) continue;
      const plate = candidate.plate.trim();
      if (active.platesSeen.has(plate)) continue;
      let percent = null;
      const rawPercent = Number(candidate.percent);
      if (candidate.percent !== undefined && candidate.percent !== null && candidate.percent !== '' && Number.isFinite(rawPercent)) {
        percent = Math.round(rawPercent);
      } else {
        const rawConfidence = Number(candidate.confidence);
        if (candidate.confidence !== undefined && candidate.confidence !== null && candidate.confidence !== '' && Number.isFinite(rawConfidence)) {
          percent = Math.round(rawConfidence <= 1 ? rawConfidence * 100 : rawConfidence);
        }
      }
      const label = percent === null ? plate : `${plate} · ${percent}%`;
      active.platesSeen.add(plate);
      active.plateCount += 1;
      addChip(ui, label, async () => {
        if (generation !== dropGeneration || !root) return;
        const applied = await callBridge('APPLY_VEHICLE', { plate });
        if (generation !== dropGeneration || !root) return;
        if (applied && applied.ok) {
          addMessage(ui, `차량번호를 입력했습니다: ${plate}`, 'ok');
        } else if (applied && applied.errorCode === 'NO_VEHICLE_CHECKED') {
          addMessage(ui, NO_VEHICLE_MESSAGE, 'warn');
        } else {
          addMessage(ui, '차량번호를 입력하지 못했습니다. 직접 입력해 주세요.', 'warn');
        }
      });
      added = true;
    }
    if (added && !active.plateGuideShown) {
      active.plateGuideShown = true;
      addMessage(ui, PLATE_GUIDE_MESSAGE, 'info');
    }
  }

  async function applyDatetimeViaBridge(dt) {
    if (!dt || typeof dt.dateDots !== 'string' || typeof dt.hh !== 'string' || typeof dt.mm !== 'string') {
      return { ok: false, errorCode: 'INVALID_DATETIME' };
    }
    return callBridge('APPLY_DATETIME', { dateDots: dt.dateDots, hh: dt.hh, mm: dt.mm });
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || !mounted || !root) return;
    const gen = ++dropGeneration;
    activePlateRequest = null;
    cancelPendingInfer();
    const ui = mounted;
    clearUi(ui);

    await baselinePromise.catch(() => {});
    if (gen !== dropGeneration || !root) return;

    const queried = await callBridge('QUERY_STATE', {}, QUERY_STATE_TIMEOUT_MS);
    if (gen !== dropGeneration || !root) return;
    if (!queried || !queried.ok) {
      addMessage(ui, '신고 화면 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.', 'error');
      return;
    }
    const features = queried.features || {};
    if (!features.hasRaonkApi) {
      addMessage(ui, NO_API_MESSAGE, 'warn');
      return;
    }
    const flags = computeUserFlags(queried.snapshot || {});

    let analysis;
    try {
      analysis = await analyzeFiles(files, gen);
    } catch {
      if (gen !== dropGeneration || !root) return;
      addMessage(ui, '사진 정보를 읽지 못했습니다. 사진을 다시 골라 주세요.', 'error');
      return;
    }
    if (gen !== dropGeneration || !root) return;

    const result = (analysis && analysis.result) || {};
    const screenPending = !!(analysis && analysis.screenPending === true);
    const platesPending = !!(analysis && analysis.platesPending === true);
    const screenResultPromise = analysis && analysis.screenPromise
      ? Promise.resolve(analysis.screenPromise)
        .then(normalizeScreenPayload)
        .catch(() => emptyScreenPayload())
      : Promise.resolve(emptyScreenPayload());
    const active = {
      generation: gen,
      requestId: analysis && analysis.requestId ? analysis.requestId : null,
      statusEl: null,
      screenStatusEl: null,
      plateCount: 0,
      platesSeen: new Set(),
      plateGuideShown: false,
    };
    activePlateRequest = active;
    if (screenPending) showScreenStatus(ui, active);
    if (platesPending) showPlateStatus(ui, active);
    if (platesPending && analysis && analysis.platesPromise) {
      Promise.resolve(analysis.platesPromise).then(payload => {
        if (gen !== dropGeneration || !root || mounted !== ui || activePlateRequest !== active) return;
        removePlateStatus(active);
        const normalized = normalizePlatePayload(payload);
        if (!normalized.ok) return;
        renderPlateCandidates(ui, normalized.plateCandidates, active, gen);
      }).catch(() => {
        if (gen !== dropGeneration || !root || mounted !== ui || activePlateRequest !== active) return;
        removePlateStatus(active);
      });
    }

    const working = addMessage(ui, '사진을 신고서에 첨부하는 중…', 'info');
    const injected = await callBridge('INJECT_FILES', { files });
    if (gen !== dropGeneration || !root) return;
    if (!injected || !injected.ok) {
      activePlateRequest = null;
      removeScreenStatus(active);
      removePlateStatus(active);
      replaceWorkingMessage(working, '사진을 자동으로 첨부하지 못했습니다. 아래 기본 첨부 기능을 이용해 주세요.', 'error');
      return;
    }
    replaceWorkingMessage(working, `사진 ${injected.injectedCount}장을 첨부했습니다.`, 'ok');

    const hasDatetimeFields = !!features.hasDate && !!features.hasHH && !!features.hasMM;
    const dateTime = result.datetime || null;
    const hasStage1Datetime = !!(dateTime && hasDatetimeFields && isValidDatetime(dateTime));
    if (!hasStage1Datetime && injected.siteAfter) {
      state.lastKnownDatetime = datetimeSnapshot(injected.siteAfter);
    }
    if (dateTime && hasDatetimeFields) {
      if (!flags.userEditedDatetime) {
        const applied = await applyDatetimeViaBridge(dateTime);
        if (gen !== dropGeneration || !root) return;
        if (applied && applied.ok) {
          state.lastKnownDatetime = datetimeSnapshot(applied.applied);
          addMessage(ui, `촬영 시각 적용됨: ${dateTime.dateDots} ${dateTime.hh}:${dateTime.mm}`, 'ok');
        } else {
          addMessage(ui, '촬영 시각을 채우지 못했습니다. 직접 입력해 주세요.', 'warn');
        }
      } else {
        addMessage(ui, '촬영 시각은 직접 고치신 값이라 그대로 두었습니다. 필요하면 아래 버튼을 눌러 적용할 수 있습니다.', 'info');
        addChip(ui, `촬영 시각 적용: ${dateTime.dateDots} ${dateTime.hh}:${dateTime.mm}`, async () => {
          if (gen !== dropGeneration || !root) return;
          const applied = await applyDatetimeViaBridge(dateTime);
          if (gen !== dropGeneration || !root) return;
          if (applied && applied.ok) {
            state.lastKnownDatetime = datetimeSnapshot(applied.applied);
            addMessage(ui, `촬영 시각 적용됨: ${dateTime.dateDots} ${dateTime.hh}:${dateTime.mm}`, 'ok');
          } else {
            addMessage(ui, '촬영 시각을 채우지 못했습니다. 직접 입력해 주세요.', 'warn');
          }
        });
      }
    }

    const location = result.location || null;
    const hasStage1Location = !!(location && Number.isFinite(location.lat) && Number.isFinite(location.lon));
    if (hasStage1Location) {
      if (!flags.userEditedLocation) {
        const applied = await callBridge('APPLY_LOCATION', {
          lat: location.lat,
          lon: location.lon,
          skipIfSiteAlreadySet: true,
        });
        if (gen !== dropGeneration || !root) return;
        if (applied && applied.ok) {
          state.appliedLocation = { lat: location.lat, lon: location.lon };
          addMessage(ui, '사진에 저장된 위치 적용됨', 'ok');
        } else {
          addMessage(ui, '사진에 저장된 위치를 지도에 옮기지 못했습니다.', 'warn');
        }
      } else {
        addMessage(ui, '지도 위치는 직접 지정하신 값이라 그대로 두었습니다. 필요하면 아래 버튼을 눌러 이동할 수 있습니다.', 'info');
        addChip(ui, '사진에 저장된 위치로 이동', async () => {
          if (gen !== dropGeneration || !root) return;
          const applied = await callBridge('APPLY_LOCATION', {
            lat: location.lat,
            lon: location.lon,
            skipIfSiteAlreadySet: false,
          });
          if (gen !== dropGeneration || !root) return;
          if (applied && applied.ok) {
            state.appliedLocation = { lat: location.lat, lon: location.lon };
            addMessage(ui, '사진에 저장된 위치 적용됨', 'ok');
          } else {
            addMessage(ui, '사진에 저장된 위치를 지도에 옮기지 못했습니다.', 'warn');
          }
        });
      }
    }

    renderCutCandidates(ui, result.cutCandidates, active, gen, hasDatetimeFields);
    renderPlateCandidates(ui, Array.isArray(result.plateCandidates) ? result.plateCandidates : [], active, gen);

    if (Array.isArray(result.attachOnlyFiles) && result.attachOnlyFiles.length > 0) {
      addMessage(ui, ATTACH_ONLY_MESSAGE, 'info');
    }

    if (screenPending) {
      const screenPayload = await screenResultPromise;
      if (gen !== dropGeneration || !root || mounted !== ui || activePlateRequest !== active) return;
      removeScreenStatus(active);
      if (screenPayload && screenPayload.ok !== false) {
        const screenDatetime = screenPayload.datetime;
        const hasScreenDatetime = !!(screenDatetime && hasDatetimeFields && isValidDatetime(screenDatetime));
        if (hasScreenDatetime && !hasStage1Datetime) {
          if (!(flags.userEditedDatetime || state.userEditedDatetime)) {
            const applied = await applyDatetimeViaBridge(screenDatetime);
            if (gen !== dropGeneration || !root || mounted !== ui || activePlateRequest !== active) return;
            if (applied && applied.ok) {
              state.lastKnownDatetime = datetimeSnapshot(applied.applied);
              addMessage(ui, `사진 화면에서 읽은 촬영 시각 적용됨: ${screenDatetime.dateDots} ${screenDatetime.hh}:${screenDatetime.mm}`, 'ok');
            } else {
              addMessage(ui, '사진 화면에서 읽은 촬영 시각을 채우지 못했습니다. 직접 입력해 주세요.', 'warn');
            }
          } else {
            addMessage(ui, '촬영 시각은 직접 고치신 값이라 그대로 두었습니다. 필요하면 아래 버튼을 눌러 적용할 수 있습니다.', 'info');
            addChip(ui, `촬영 시각 적용: ${screenDatetime.dateDots} ${screenDatetime.hh}:${screenDatetime.mm}`, async () => {
              if (gen !== dropGeneration || !root) return;
              const applied = await applyDatetimeViaBridge(screenDatetime);
              if (gen !== dropGeneration || !root) return;
              if (applied && applied.ok) {
                state.lastKnownDatetime = datetimeSnapshot(applied.applied);
                addMessage(ui, `사진 화면에서 읽은 촬영 시각 적용됨: ${screenDatetime.dateDots} ${screenDatetime.hh}:${screenDatetime.mm}`, 'ok');
              } else {
                addMessage(ui, '사진 화면에서 읽은 촬영 시각을 채우지 못했습니다. 직접 입력해 주세요.', 'warn');
              }
            });
          }
        }
        const screenLocation = screenPayload.location;
        const hasScreenLocation = !!(screenLocation
          && Number.isFinite(screenLocation.lat)
          && Number.isFinite(screenLocation.lon));
        if (hasScreenLocation && !hasStage1Location) {
          if (!(flags.userEditedLocation || state.userEditedLocation)) {
            const applied = await callBridge('APPLY_LOCATION', {
              lat: screenLocation.lat,
              lon: screenLocation.lon,
              skipIfSiteAlreadySet: true,
            });
            if (gen !== dropGeneration || !root || mounted !== ui || activePlateRequest !== active) return;
            if (applied && applied.ok) {
              state.appliedLocation = { lat: screenLocation.lat, lon: screenLocation.lon };
              addMessage(ui, '사진 화면에서 읽은 위치 적용됨', 'ok');
            } else {
              addMessage(ui, '사진 화면에서 읽은 위치를 지도에 옮기지 못했습니다.', 'warn');
            }
          } else {
            addMessage(ui, '지도 위치는 직접 지정하신 값이라 그대로 두었습니다. 필요하면 아래 버튼을 눌러 이동할 수 있습니다.', 'info');
            addChip(ui, '사진 화면에서 읽은 위치로 이동', async () => {
              if (gen !== dropGeneration || !root) return;
              const applied = await callBridge('APPLY_LOCATION', {
                lat: screenLocation.lat,
                lon: screenLocation.lon,
                skipIfSiteAlreadySet: false,
              });
              if (gen !== dropGeneration || !root) return;
              if (applied && applied.ok) {
                state.appliedLocation = { lat: screenLocation.lat, lon: screenLocation.lon };
                addMessage(ui, '사진 화면에서 읽은 위치 적용됨', 'ok');
              } else {
                addMessage(ui, '사진 화면에서 읽은 위치를 지도에 옮기지 못했습니다.', 'warn');
              }
            });
          }
        }
        renderCutCandidates(ui, screenPayload.cutCandidates, active, gen, hasDatetimeFields);
      }
    }
  }

  function bindUi(ui, mountState) {
    const abort = new AbortController();
    mountState.abort = abort;
    const { signal } = abort;

    ui.pick.addEventListener('click', () => ui.fileInput.click(), { signal });
    if (ui.openStudio) {
      ui.openStudio.addEventListener('click', () => {
        try {
          if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
            chrome.runtime.sendMessage({ type: 'OPEN_STUDIO' }, () => {
              void chrome.runtime?.lastError;
            });
          }
        } catch {
          // Ignore unavailable extension messaging in isolated harnesses.
        }
      }, { signal });
    }
    ui.dropzone.addEventListener('click', () => ui.fileInput.click(), { signal });
    ui.dropzone.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        ui.fileInput.click();
      }
    }, { signal });
    ui.dropzone.addEventListener('dragover', event => {
      event.preventDefault();
      ui.dropzone.classList.add('sr-autofill-drop--over');
    }, { signal });
    ui.dropzone.addEventListener('dragleave', () => {
      ui.dropzone.classList.remove('sr-autofill-drop--over');
    }, { signal });
    ui.dropzone.addEventListener('drop', event => {
      event.preventDefault();
      ui.dropzone.classList.remove('sr-autofill-drop--over');
      const dropped = event.dataTransfer && event.dataTransfer.files;
      if (dropped) handleFiles(dropped);
    }, { signal });
    ui.fileInput.addEventListener('change', () => {
      const picked = Array.from(ui.fileInput.files || []);
      ui.fileInput.value = '';
      if (picked.length) handleFiles(picked);
    }, { signal });

    document.addEventListener('input', event => {
      if (!event.isTrusted) return;
      const id = event.target && event.target.id;
      if (id === 'DEVEL_DATE' || id === 'DEVEL_TIME_HH' || id === 'DEVEL_TIME_MM') {
        mountState.userEditedDatetime = true;
      }
      if (id === 'add1' || id === 'C_A_W' || id === 'C_A_E') {
        mountState.userEditedLocation = true;
      }
    }, { capture: true, signal });
    document.addEventListener('change', event => {
      if (!event.isTrusted) return;
      const id = event.target && event.target.id;
      if (id === 'DEVEL_DATE' || id === 'DEVEL_TIME_HH' || id === 'DEVEL_TIME_MM') {
        mountState.userEditedDatetime = true;
      }
      if (id === 'add1' || id === 'C_A_W' || id === 'C_A_E') {
        mountState.userEditedLocation = true;
      }
    }, { capture: true, signal });
    document.addEventListener('pointerdown', event => {
      if (!event.isTrusted) return;
      const target = event.target;
      if (target && typeof target.closest === 'function' && target.closest('#map')) {
        mountState.userEditedLocation = true;
      }
    }, { capture: true, signal });
  }

  async function captureBaseline(mountState) {
    const answer = await callBridge('QUERY_STATE', {}, QUERY_STATE_TIMEOUT_MS);
    if (state !== mountState || !root) return;
    if (!answer || !answer.ok) return;
    const snapshot = answer.snapshot || {};
    mountState.initialDatetime = datetimeSnapshot(snapshot);
    mountState.lastKnownDatetime = datetimeSnapshot(snapshot);
    const initialLocation = locationSnapshot(snapshot);
    mountState.initialLocation = initialLocation;
    if (initialLocation.lat !== null && initialLocation.lon !== null) {
      mountState.userEditedLocation = true;
    }
  }

  function unmount(removeHost) {
    dropGeneration += 1;
    activePlateRequest = null;
    cancelPendingInfer();
    if (state.abort) {
      try {
        state.abort.abort();
      } catch {
        // Ignore already-aborted mount listeners.
      }
    }
    if (removeHost && host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    root = null;
    mounted = null;
    mountedHolder = null;
    state = createEmptyState();
    baselinePromise = Promise.resolve();
  }

  function mount(holderEl) {
    unmount(true);
    const mountState = createEmptyState();
    state = mountState;
    mountedHolder = holderEl;
    const hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.className = 'sr-autofill-host';
    hostEl.dataset.srTheme = themeValue();
    const shadow = hostEl.attachShadow({ mode: 'closed' });
    const ui = buildCard(hostEl, shadow);
    holderEl.parentNode.insertBefore(hostEl, holderEl);
    host = hostEl;
    root = shadow;
    mounted = ui;
    bindUi(ui, mountState);
    baselinePromise = captureBaseline(mountState).catch(() => {});
  }

  function scan() {
    if (!document.body) return;
    const holderEl = findHolder();
    if (!holderEl) {
      if (host || mountedHolder) unmount(true);
      return;
    }
    if (mountedHolder === holderEl && host && host.isConnected) {
      if (host.parentNode === holderEl.parentNode && host.nextSibling !== holderEl) {
        holderEl.parentNode.insertBefore(host, holderEl);
      }
      return;
    }
    mount(holderEl);
  }

  new MutationObserver(() => scan()).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('hashchange', () => scan());
  scan();
  hudController = mountDirectReportHud({
    callBridge,
    onBridgeEvent,
    getTheme: themeValue,
  });
})();
