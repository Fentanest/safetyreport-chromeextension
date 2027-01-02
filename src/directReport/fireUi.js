import {
  COOLDOWN_MS,
  SUBMIT_INTENT_INTERRUPTED_CODE,
  createFireMachine,
} from './fireMachine.js';
import {
  describePauseReason,
  getDefaultDialogPolicy,
} from './dialogs.js';

const HUD_HOST_ID = 'sr-direct-report-hud-host';
const RUNTIME_TIMEOUT_MS = 30_000;
const LEASE_RENEW_INTERVAL_MS = 30_000;
const TICK_INTERVAL_MS = 250;
const BLOB_STREAM_PORT_NAME = 'sr-dr-blob-stream';
const ACTIVE_SHOT_STATES = new Set(['queued', 'paused', 'failed', 'submitting', 'unknown_result', 'source_lost']);
const PRE_SUBMIT_SAFE_ERRORS = new Set([
  'INVALID_MODE',
  'PAUSED',
  'TIMEZONE_NOT_KST',
  'JQUERY_UNAVAILABLE',
  'FN_GO_NEXT_UNAVAILABLE',
]);
const SOURCE_LOST_CODES = new Set([
  'SOURCE_LOST',
  'BLOB_NOT_FOUND',
  'BLOB_NOT_READY',
  'BLOB_INCOMPLETE',
]);
const CAPTCHA_SELECTORS = [
  '#captcha',
  '.captcha',
  '[data-captcha]',
  '#g-recaptcha',
  '.g-recaptcha',
  'iframe[src*="captcha"]',
];

const HUD_STYLES = `
:host { all: initial; position: fixed; top: 0; left: 0; right: 0; z-index: 2147483640; display: block; pointer-events: none; }
.sr-dr-hud { pointer-events: auto; display: flex; flex-direction: column; gap: 8px; padding: 10px 14px; background: var(--sr-surface, #ffffff); border-bottom: 1px solid var(--sr-border, #d0d7de); box-shadow: 0 4px 14px rgba(15, 23, 42, 0.12); color: var(--sr-text, #1f2328); font: 400 13px/1.45 var(--sr-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); }
.sr-dr-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sr-dr-title-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sr-dr-title { font-weight: 700; font-size: 14px; }
.sr-dr-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--sr-surface-2, #f1f5f9); border: 1px solid var(--sr-border, #d0d7de); }
.sr-dr-badge--ok { background: var(--sr-tone-accept-bg, #ecfdf5); border-color: var(--sr-tone-accept-border, #a7f3d0); color: var(--sr-tone-accept-fg, #065f46); }
.sr-dr-badge--warn { background: var(--sr-tone-partial-bg, #fffbeb); border-color: var(--sr-tone-partial-border, #fde68a); color: var(--sr-tone-partial-fg, #92400e); }
.sr-dr-badge--error { background: var(--sr-tone-reject-bg, #fef2f2); border-color: var(--sr-tone-reject-border, #fecaca); color: var(--sr-tone-reject-fg, #991b1b); }
.sr-dr-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sr-dr-modes { display: inline-flex; border: 1px solid var(--sr-border, #d0d7de); border-radius: 8px; overflow: hidden; }
.sr-dr-mode-btn { border: 0; background: var(--sr-surface-2, #f8fafc); color: var(--sr-text, #1f2328); padding: 5px 10px; font: inherit; font-size: 12px; cursor: pointer; }
.sr-dr-mode-btn[aria-pressed="true"] { background: var(--sr-primary, #1d4ed8); color: #ffffff; font-weight: 600; }
.sr-dr-mode-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sr-dr-btn { border: 1px solid var(--sr-control-border, #cbd5e1); background: var(--sr-surface-2, #f8fafc); color: var(--sr-text, #1f2328); border-radius: 8px; padding: 5px 11px; font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
.sr-dr-btn--primary { background: var(--sr-primary, #1d4ed8); border-color: var(--sr-primary, #1d4ed8); color: #ffffff; }
.sr-dr-btn--warn { background: var(--sr-tone-partial-bg, #fffbeb); border-color: var(--sr-tone-partial-border, #f59e0b); color: var(--sr-tone-partial-fg, #92400e); }
.sr-dr-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sr-dr-banner { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--sr-border, #d0d7de); background: var(--sr-surface-2, #f8fafc); font-size: 12.5px; display: flex; flex-direction: column; gap: 6px; }
.sr-dr-banner--ok { border-color: var(--sr-tone-accept-border, #a7f3d0); background: var(--sr-tone-accept-bg, #ecfdf5); color: var(--sr-tone-accept-fg, #065f46); }
.sr-dr-banner--warn { border-color: var(--sr-tone-partial-border, #fde68a); background: var(--sr-tone-partial-bg, #fffbeb); color: var(--sr-tone-partial-fg, #92400e); }
.sr-dr-banner--error { border-color: var(--sr-tone-reject-border, #fecaca); background: var(--sr-tone-reject-bg, #fef2f2); color: var(--sr-tone-reject-fg, #991b1b); }
.sr-dr-banner-title { font-weight: 700; }
.sr-dr-banner-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sr-dr-meta { color: var(--sr-text-muted, #57606a); font-size: 12px; }
`;

function formatKstDateTime(ms) {
  const numeric = Number(ms);
  if (!Number.isFinite(numeric)) return null;
  const kst = new Date(numeric + 9 * 60 * 60 * 1000);
  const year = kst.getUTCFullYear();
  const month = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const day = String(kst.getUTCDate()).padStart(2, '0');
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  return {
    dateDots: `${year}. ${month}. ${day}.`,
    hh,
    mm,
  };
}

function readShotEventTimeMs(shot) {
  if (Number.isFinite(shot?.violationAtMs)) return shot.violationAtMs;
  if (Number.isFinite(shot?.event?.tEventMs)) return shot.event.tEventMs;
  const firstAttachment = Array.isArray(shot?.attachments) ? shot.attachments[0] : null;
  if (Number.isFinite(firstAttachment?.lastModifiedMs)) return firstAttachment.lastModifiedMs;
  return null;
}

function readShotCoords(shot) {
  const latRaw = shot?.lat ?? shot?.event?.lat ?? null;
  const lonRaw = shot?.lon ?? shot?.event?.lon ?? null;
  const lat = latRaw === null || latRaw === undefined ? null : Number(latRaw);
  const lon = lonRaw === null || lonRaw === undefined ? null : Number(lonRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { lat: null, lon: null };
  return { lat, lon };
}

function readShotPlate(shot) {
  const plate = shot?.plate ?? shot?.vehicle?.plate ?? null;
  if (typeof plate !== 'string' || !plate.trim()) return null;
  return plate.trim();
}

function readShotReport(shot) {
  return {
    ssnpcType: String(shot?.ssnpcType ?? shot?.report?.ssnpcType ?? '01'),
    title: String(shot?.title ?? shot?.report?.title ?? ''),
    body: String(shot?.body ?? shot?.report?.body ?? ''),
    bodyPrefix: shot?.bodyPrefix ?? shot?.report?.bodyPrefix ?? null,
  };
}

function isElementVisible(el) {
  if (!el || el.hidden) return false;
  let node = el;
  while (node && node.nodeType === 1) {
    if (node.style && (node.style.display === 'none' || node.style.visibility === 'hidden')) return false;
    try {
      const style = window.getComputedStyle(node);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    } catch (styleError) {
      void styleError;
    }
    node = node.parentElement;
  }
  return true;
}

function hasVisibleCaptcha() {
  for (const selector of CAPTCHA_SELECTORS) {
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch {
      el = null;
    }
    if (el && isElementVisible(el)) return true;
  }
  return false;
}

function makeOwnerId() {
  if (globalThis.crypto?.randomUUID) return `portal-tab-${globalThis.crypto.randomUUID()}`;
  return `portal-tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function nowMono() {
  const override = typeof window !== 'undefined' ? window.__srDirectReportClock : null;
  if (override && typeof override.nowMono === 'function') return override.nowMono();
  return performance.now();
}

function nowWall() {
  const override = typeof window !== 'undefined' ? window.__srDirectReportClock : null;
  if (override && typeof override.nowWall === 'function') return override.nowWall();
  return Date.now();
}

const clock = { nowMono, nowWall };

function isReportFormContext() {
  if (document.getElementById('frmSafeReport')) return true;
  const hash = String(window.location?.hash || '');
  return hash.startsWith('#safereport/safereport3');
}

function base64ToBytes(base64) {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function normalizeChunkPayload(chunk) {
  if (chunk === null || chunk === undefined) return null;
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return base64ToBytes(chunk);
  if (typeof chunk === 'object' && typeof chunk.dataBase64 === 'string') {
    return base64ToBytes(chunk.dataBase64);
  }
  if (typeof chunk === 'object' && chunk.dataBase64 === null) return null;
  if (Array.isArray(chunk)) return Uint8Array.from(chunk);
  throw new Error('INVALID_CHUNK_PAYLOAD');
}

export function isPostSubmitPortalEvent(evt) {
  if (!evt || typeof evt !== 'object') return false;
  if (evt.postSubmit === true) return true;
  if (evt.postSubmit === false) return false;
  if (evt.event === 'SUBMIT_ERROR') return true;
  if (evt.event === 'UNKNOWN_DIALOG') {
    return evt.dialog?.kind === 'alert';
  }
  return false;
}

export function computePersistedRemainingCooldownMs(storedState, legacyWallUntil, ctx) {
  const monoNow = Number(ctx?.monoMs);
  const wallNow = Number(ctx?.wallMs);
  const currentBoot = typeof ctx?.bootSessionId === 'string' && ctx.bootSessionId
    ? ctx.bootSessionId
    : null;

  if (
    storedState
    && typeof storedState === 'object'
    && Number.isFinite(storedState.lastSubmitWallMs)
    && Number.isFinite(storedState.cooldownUntilWallMs)
  ) {
    const sameBoot = Boolean(
      currentBoot
      && typeof storedState.bootSessionId === 'string'
      && storedState.bootSessionId === currentBoot
      && Number.isFinite(storedState.lastSubmitMonotonicMs)
      && Number.isFinite(storedState.cooldownUntilMonotonicMs)
      && Number.isFinite(monoNow),
    );

    if (sameBoot) {
      const monoRemaining = monoNow < storedState.lastSubmitMonotonicMs
        ? COOLDOWN_MS
        : Math.max(0, storedState.cooldownUntilMonotonicMs - monoNow);
      const wallRemaining = Number.isFinite(wallNow)
        ? (wallNow >= storedState.lastSubmitWallMs
          ? Math.max(0, storedState.cooldownUntilWallMs - wallNow)
          : COOLDOWN_MS)
        : 0;
      return Math.min(COOLDOWN_MS, Math.max(monoRemaining, wallRemaining));
    }

    if (!Number.isFinite(wallNow)) return COOLDOWN_MS;
    if (wallNow < storedState.lastSubmitWallMs) {
      return COOLDOWN_MS;
    }
    return Math.min(COOLDOWN_MS, Math.max(0, storedState.cooldownUntilWallMs - wallNow));
  }

  if (Number.isFinite(legacyWallUntil) && Number.isFinite(wallNow)) {
    const diff = legacyWallUntil - wallNow;
    if (diff <= 0) return 0;
    return Math.min(COOLDOWN_MS, diff);
  }

  return 0;
}

export function createDirectRuntimeClient() {
  const override = typeof window !== 'undefined'
    ? (window.__srDirectReportRuntimeOverride || window.__srDirectReportRelayOverride || null)
    : null;

  if (override) {
    const request = message => Promise.resolve().then(() => override.request(message));
    const storeRpc = (method, params) => {
      if (typeof override.storeRpc === 'function') {
        return Promise.resolve().then(() => override.storeRpc(method, params));
      }
      const payload = { type: 'DR_STORE_RPC', method };
      if (Array.isArray(params)) payload.args = params;
      else if (params !== undefined) payload.params = params;
      return request(payload);
    };
    const readBlobChunk = async (blobId, index) => {
      if (typeof override.readBlobChunk === 'function') {
        return normalizeChunkPayload(await override.readBlobChunk(blobId, index));
      }
      return normalizeChunkPayload(await request({ type: 'DR_BLOB_READ_CHUNK', blobId, index }));
    };
    const postImmediate = message => {
      if (typeof override.postImmediate === 'function') {
        override.postImmediate(message);
        return;
      }
      void request(message).catch(err => {
        void err;
      });
    };
    return {
      isAvailable: () => (typeof override.isAvailable === 'function' ? Boolean(override.isAvailable()) : true),
      request,
      storeRpc,
      readBlobChunk,
      postImmediate,
      dispose: () => {
        if (typeof override.dispose === 'function') override.dispose();
      },
    };
  }

  const isRuntimeAvailable = () => {
    try {
      return typeof chrome !== 'undefined'
        && Boolean(chrome.runtime?.id)
        && typeof chrome.runtime.sendMessage === 'function';
    } catch {
      return false;
    }
  };

  if (!isRuntimeAvailable()) {
    const rejectUnavailable = () => {
      const error = new Error('RUNTIME_UNAVAILABLE');
      error.code = 'RUNTIME_UNAVAILABLE';
      return Promise.reject(error);
    };
    return {
      isAvailable: () => false,
      request: rejectUnavailable,
      storeRpc: rejectUnavailable,
      readBlobChunk: rejectUnavailable,
      postImmediate: () => {},
      dispose: () => {},
    };
  }

  let clientDisposed = false;
  let port = null;
  let portSeq = 0;
  const pendingMessages = new Set();
  const pendingPort = new Map();

  function makeCodedError(code, fallback = 'REQUEST_FAILED') {
    const resolved = typeof code === 'string' && code ? code : fallback;
    const error = new Error(resolved);
    error.code = resolved;
    return error;
  }

  function request(message) {
    if (clientDisposed || !isRuntimeAvailable()) {
      return Promise.reject(makeCodedError('RUNTIME_UNAVAILABLE'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const entry = {
        reject: err => {
          if (settled) return;
          settled = true;
          pendingMessages.delete(entry);
          if (timer) clearTimeout(timer);
          reject(err);
        },
      };
      const finishResolve = value => {
        if (settled) return;
        settled = true;
        pendingMessages.delete(entry);
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      pendingMessages.add(entry);
      timer = setTimeout(() => {
        entry.reject(makeCodedError('RUNTIME_TIMEOUT'));
      }, RUNTIME_TIMEOUT_MS);
      try {
        chrome.runtime.sendMessage(message, response => {
          const lastError = chrome.runtime?.lastError;
          if (lastError || !response) {
            entry.reject(makeCodedError('RUNTIME_UNAVAILABLE'));
            return;
          }
          if (response.error) {
            entry.reject(makeCodedError(response.error));
            return;
          }
          finishResolve(response.data);
        });
      } catch {
        entry.reject(makeCodedError('RUNTIME_UNAVAILABLE'));
      }
    });
  }

  function storeRpc(method, params) {
    const payload = { type: 'DR_STORE_RPC', method };
    if (Array.isArray(params)) payload.args = params;
    else if (params !== undefined) payload.params = params;
    return request(payload);
  }

  function rejectAllPendingPort(error) {
    const entries = [...pendingPort.values()];
    pendingPort.clear();
    for (const item of entries) {
      item.reject(error);
    }
  }

  function ensurePort() {
    if (clientDisposed || !isRuntimeAvailable() || typeof chrome.runtime.connect !== 'function') {
      throw makeCodedError('RUNTIME_UNAVAILABLE');
    }
    if (port) return port;
    let connected;
    try {
      connected = chrome.runtime.connect({ name: BLOB_STREAM_PORT_NAME });
    } catch {
      throw makeCodedError('RUNTIME_UNAVAILABLE');
    }
    port = connected;
    connected.onMessage.addListener(message => {
      if (!message || typeof message.id !== 'number') return;
      const entry = pendingPort.get(message.id);
      if (!entry) return;
      pendingPort.delete(message.id);
      if (message.ok) {
        try {
          const bytes = message.dataBase64 ? base64ToBytes(message.dataBase64) : null;
          entry.resolve(bytes);
        } catch (decodeError) {
          entry.reject(decodeError);
        }
      } else {
        entry.reject(makeCodedError(message.error || 'REQUEST_FAILED'));
      }
    });
    connected.onDisconnect.addListener(() => {
      void chrome.runtime?.lastError;
      if (port === connected) {
        port = null;
      }
      rejectAllPendingPort(makeCodedError('PORT_DISCONNECTED'));
    });
    return connected;
  }

  function readBlobChunk(blobId, index) {
    if (clientDisposed) {
      return Promise.reject(makeCodedError('DISPOSED'));
    }
    let connected;
    try {
      connected = ensurePort();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = ++portSeq;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        pendingPort.delete(id);
        if (timer) clearTimeout(timer);
      };
      pendingPort.set(id, {
        resolve: value => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        reject: err => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeCodedError('PORT_TIMEOUT'));
      }, RUNTIME_TIMEOUT_MS);
      try {
        connected.postMessage({ id, op: 'readChunk', blobId, index });
      } catch {
        if (port === connected) {
          port = null;
        }
        if (!settled) {
          settled = true;
          cleanup();
          reject(makeCodedError('PORT_DISCONNECTED'));
        }
      }
    });
  }

  function postImmediate(message) {
    if (clientDisposed || !isRuntimeAvailable()) return;
    try {
      chrome.runtime.sendMessage(message, () => {
        void chrome.runtime?.lastError;
      });
    } catch (teardownError) {
      void teardownError;
    }
  }

  function dispose() {
    clientDisposed = true;
    const disposedError = makeCodedError('DISPOSED');
    for (const entry of [...pendingMessages]) {
      entry.reject(disposedError);
    }
    pendingMessages.clear();
    rejectAllPendingPort(disposedError);
    if (port) {
      const current = port;
      port = null;
      try {
        current.disconnect();
      } catch (disconnectError) {
        void disconnectError;
      }
    }
  }

  return {
    isAvailable: isRuntimeAvailable,
    request,
    storeRpc,
    readBlobChunk,
    postImmediate,
    dispose,
  };
}

function triggerCacheInvalidation(shot, sttemntNo) {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      chrome.runtime.sendMessage({
        type: 'DATA_INVALIDATED',
        shotId: shot?.shotId ?? null,
        sttemntNo: sttemntNo ?? null,
      }, () => {
        void chrome.runtime?.lastError;
      });
      const plate = readShotPlate(shot);
      if (plate) {
        chrome.runtime.sendMessage({
          type: 'SEARCH',
          kind: 'vehicle',
          query: plate,
          fresh: true,
          include_active: true,
          status_scope: 'all',
        }, () => {
          void chrome.runtime?.lastError;
        });
      }
    }
  } catch (runtimeError) {
    void runtimeError;
  }
  try {
    window.dispatchEvent(new CustomEvent('sr-direct-report-submitted', {
      detail: {
        shotId: shot?.shotId ?? null,
        sttemntNo: sttemntNo ?? null,
        plate: readShotPlate(shot),
      },
    }));
  } catch (eventError) {
    void eventError;
  }
}

export function mountDirectReportHud({ callBridge, onBridgeEvent, getTheme }) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.__srDirectReportHudController) return window.__srDirectReportHudController;

  const runtime = createDirectRuntimeClient();
  const ownerId = makeOwnerId();
  let host = null;
  let shadow = null;
  let shell = null;

  let shots = [];
  let mode = 'semi';
  let confirmAutoOpen = false;
  let machine = null;
  let activeLease = null;
  let busy = false;
  let activeShot = null;
  let unknownShot = null;
  let submittedCount = 0;
  let totalRunCount = 0;
  let statusTone = 'info';
  let statusTitle = '';
  let statusBody = '';
  let cooldownRemainingMs = 0;
  let tickTimer = null;
  let leaseRenewTimer = null;
  let pendingSemiAutoPrepare = false;
  let submitIntentRecorded = false;
  let storageHalted = false;
  let deferredObserveStop = false;
  let needsContinueBeforeNextShot = false;
  let lastPrepareShotId = null;
  const attemptCounts = new Map();
  let eventQueue = Promise.resolve();
  let disposed = false;

  function applyTheme() {
    if (host && typeof getTheme === 'function') {
      host.dataset.srTheme = getTheme();
    }
  }

  function ensureHost() {
    if (host && host.isConnected) return host;
    const el = document.createElement('div');
    el.id = HUD_HOST_ID;
    el.className = 'sr-dr-hud-host';
    el.hidden = true;
    if (typeof getTheme === 'function') el.dataset.srTheme = getTheme();
    const root = el.attachShadow({ mode: 'closed' });
    for (const filename of ['ui-tokens.css', 'ui-components.css']) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      try {
        link.href = chrome.runtime.getURL(filename);
      } catch {
        link.href = filename;
      }
      root.append(link);
    }
    const style = document.createElement('style');
    style.textContent = HUD_STYLES;
    root.append(style);
    const container = document.createElement('section');
    container.className = 'sr-ui sr-dr-hud';
    container.setAttribute('aria-label', '보낼 신고 진행 막대');
    root.append(container);
    (document.body || document.documentElement).append(el);
    host = el;
    shadow = root;
    shell = container;
    return el;
  }

  function pendingShots() {
    return shots.filter(shot => ACTIVE_SHOT_STATES.has(shot.state));
  }

  function sendableShots() {
    return shots.filter(shot => shot.state === 'queued' || shot.state === 'paused' || shot.state === 'failed');
  }

  function findShot(shotId) {
    return shots.find(item => item.shotId === shotId) || null;
  }

  function stopTimers() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (leaseRenewTimer) {
      clearInterval(leaseRenewTimer);
      leaseRenewTimer = null;
    }
  }

  async function stopBridgeObserverBestEffort() {
    deferredObserveStop = false;
    try {
      await callBridge('OBSERVE_STOP', {});
    } catch (bridgeError) {
      void bridgeError;
    }
  }

  async function releaseCurrentLease() {
    if (!activeLease) return;
    activeLease = null;
    try {
      await runtime.request({ type: 'DR_LEASE_RELEASE', ownerId });
    } catch (releaseError) {
      void releaseError;
    }
  }

  function setStatus(tone, title, body) {
    statusTone = tone;
    statusTitle = title;
    statusBody = body;
    render();
  }

  async function haltOnStorageFailure(detail = null) {
    void detail;
    storageHalted = true;
    submitIntentRecorded = false;
    pendingSemiAutoPrepare = false;
    stopTimers();
    await stopBridgeObserverBestEffort();
    if (machine) {
      machine.step({
        event: 'PAUSE',
        reason: 'STORAGE_ERROR',
        monoMs: clock.nowMono(),
        wallMs: clock.nowWall(),
      });
    }
    await releaseCurrentLease();
    const desc = describePauseReason('STORAGE_ERROR');
    setStatus('error', desc.title, desc.body);
  }

  async function readClockContext() {
    const clockOverride = typeof window !== 'undefined' ? window.__srDirectReportClock : null;
    if (clockOverride) {
      const monoMs = clock.nowMono();
      const wallMs = clock.nowWall();
      return {
        monoMs,
        localMonoMs: monoMs,
        wallMs,
        bootSessionId: typeof clockOverride.bootSessionId === 'string' && clockOverride.bootSessionId
          ? clockOverride.bootSessionId
          : 'test-boot-session',
      };
    }
    const drStatus = await runtime.request({ type: 'DR_STATUS' });
    const localMonoMs = performance.now();
    const wallMs = Date.now();
    const monoMs = Number.isFinite(drStatus?.monoNowMs) ? drStatus.monoNowMs : localMonoMs;
    const bootSessionId = typeof drStatus?.bootSessionId === 'string' && drStatus.bootSessionId
      ? drStatus.bootSessionId
      : 'default-boot-session';
    return {
      monoMs,
      localMonoMs,
      wallMs,
      bootSessionId,
    };
  }

  async function persistCooldownState() {
    const ctx = await readClockContext();
    const cooldownUntilWallMs = ctx.wallMs + COOLDOWN_MS;
    const cooldownState = {
      lastSubmitWallMs: ctx.wallMs,
      cooldownUntilWallMs,
      lastSubmitMonotonicMs: ctx.monoMs,
      cooldownUntilMonotonicMs: ctx.monoMs + COOLDOWN_MS,
      bootSessionId: ctx.bootSessionId,
    };
    await runtime.storeRpc('setMeta', { key: 'cooldownState', value: cooldownState });
    await runtime.storeRpc('setMeta', { key: 'cooldownUntilWallMs', value: cooldownUntilWallMs });
    return { cooldownState, ctx };
  }

  async function readPersistedRemainingCooldown() {
    const [ctx, storedState, legacyWallUntil] = await Promise.all([
      readClockContext(),
      runtime.storeRpc('getMeta', { key: 'cooldownState' }),
      runtime.storeRpc('getMeta', { key: 'cooldownUntilWallMs' }),
    ]);
    const remainingMs = computePersistedRemainingCooldownMs(storedState, legacyWallUntil, ctx);
    return { ctx, remainingMs };
  }

  async function handleLeaseLost() {
    activeLease = null;
    stopTimers();
    pendingSemiAutoPrepare = false;
    if (submitIntentRecorded && machine && machine.getState().submitIntentPending) {
      const mState = machine.getState();
      const targetId = mState.activeShotId || activeShot?.shotId || null;
      if (targetId) {
        await interruptPendingSubmission(targetId, attemptCounts.get(targetId) || 1, 'LEASE_LOST');
        return;
      }
    }
    submitIntentRecorded = false;
    await stopBridgeObserverBestEffort();
    if (machine) {
      machine.step({
        event: 'PAUSE',
        reason: 'LEASE_LOST',
        monoMs: clock.nowMono(),
        wallMs: clock.nowWall(),
      });
    }
    const desc = describePauseReason('LEASE_LOST');
    setStatus('error', desc.title, desc.body);
  }

  async function renewActiveLease() {
    if (disposed || storageHalted || !activeLease) return false;
    const expectedToken = activeLease.fencingToken;
    let res = null;
    try {
      res = await runtime.request({
        type: 'DR_LEASE_ACQUIRE',
        ownerId,
        expectedFencingToken: expectedToken,
      });
    } catch {
      res = null;
    }
    if (disposed || storageHalted || !activeLease) return false;
    if (
      !res
      || !res.acquired
      || !res.lease
      || res.lease.ownerId !== ownerId
      || res.lease.fencingToken !== expectedToken
    ) {
      await handleLeaseLost();
      return false;
    }
    activeLease = res.lease;
    return true;
  }

  async function verifyActiveLease() {
    if (disposed || storageHalted) return false;
    if (!activeLease || activeLease.ownerId !== ownerId || !Number.isInteger(activeLease.fencingToken)) {
      await handleLeaseLost();
      return false;
    }
    const expectedToken = activeLease.fencingToken;
    let res = null;
    try {
      res = await runtime.request({
        type: 'DR_LEASE_VERIFY',
        ownerId,
        fencingToken: expectedToken,
      });
    } catch {
      res = null;
    }
    if (disposed || storageHalted) return false;
    const valid = Boolean(
      res
      && res.valid === true
      && (!res.lease || (res.lease.ownerId === ownerId && res.lease.fencingToken === expectedToken)),
    );
    if (!valid) {
      await handleLeaseLost();
      return false;
    }
    if (res.lease) {
      activeLease = res.lease;
    }
    return true;
  }

  function startTimers() {
    stopTimers();
    tickTimer = setInterval(() => {
      void onTick();
    }, TICK_INTERVAL_MS);
    leaseRenewTimer = setInterval(() => {
      void renewActiveLease();
    }, LEASE_RENEW_INTERVAL_MS);
  }

  function render() {
    if (disposed || !isReportFormContext()) {
      if (host) host.hidden = true;
      return;
    }
    const queue = pendingShots();
    const mState = machine ? machine.getState() : null;
    const shouldShow = queue.length > 0
      || !!unknownShot
      || storageHalted
      || (mState && mState.phase !== 'idle')
      || Boolean(statusTitle);
    if (!shouldShow) {
      if (host) host.hidden = true;
      return;
    }

    ensureHost();
    host.hidden = false;
    applyTheme();
    shell.replaceChildren();

    const topRow = document.createElement('div');
    topRow.className = 'sr-dr-row';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'sr-dr-title-group';

    const titleEl = document.createElement('span');
    titleEl.className = 'sr-dr-title';
    titleEl.textContent = `보낼 신고 ${queue.length}건`;
    titleGroup.append(titleEl);

    if (activeShot) {
      const plate = readShotPlate(activeShot);
      const currentBadge = document.createElement('span');
      currentBadge.className = 'sr-dr-badge';
      currentBadge.textContent = plate ? `현재 차량: ${plate}` : '현재 신고 준비됨';
      titleGroup.append(currentBadge);
    }

    if (mState && (mState.phase === 'cooldown' || (mState.phase === 'waiting_confirm' && cooldownRemainingMs > 0))) {
      const secs = Math.max(1, Math.ceil(cooldownRemainingMs / 1000));
      const cdBadge = document.createElement('span');
      cdBadge.className = 'sr-dr-badge sr-dr-badge--warn';
      cdBadge.dataset.role = 'cooldown-badge';
      cdBadge.textContent = `다음 신고까지 ${secs}초`;
      titleGroup.append(cdBadge);
    } else if (mState && mState.phase === 'completed') {
      const doneBadge = document.createElement('span');
      doneBadge.className = 'sr-dr-badge sr-dr-badge--ok';
      doneBadge.textContent = `완료 ${submittedCount}건`;
      titleGroup.append(doneBadge);
    } else if ((mState && mState.phase === 'paused') || storageHalted) {
      const pauseBadge = document.createElement('span');
      pauseBadge.className = 'sr-dr-badge sr-dr-badge--error';
      pauseBadge.textContent = '잠시 멈춤';
      titleGroup.append(pauseBadge);
    }

    const controls = document.createElement('div');
    controls.className = 'sr-dr-controls';

    const running = !storageHalted
      && !!(mState && (mState.phase === 'firing' || mState.phase === 'cooldown' || mState.phase === 'waiting_confirm'));

    const modeGroup = document.createElement('div');
    modeGroup.className = 'sr-dr-modes';
    modeGroup.setAttribute('role', 'group');
    modeGroup.setAttribute('aria-label', '보내기 방식 선택');

    const semiBtn = document.createElement('button');
    semiBtn.type = 'button';
    semiBtn.className = 'sr-dr-mode-btn';
    semiBtn.dataset.role = 'mode-semi';
    semiBtn.setAttribute('aria-pressed', String(mode === 'semi'));
    semiBtn.disabled = running || busy || storageHalted;
    semiBtn.textContent = '하나씩 확인하며 보내기';
    semiBtn.addEventListener('click', () => {
      if (running || busy || storageHalted) return;
      mode = 'semi';
      confirmAutoOpen = false;
      render();
    });

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.className = 'sr-dr-mode-btn';
    autoBtn.dataset.role = 'mode-auto';
    autoBtn.setAttribute('aria-pressed', String(mode === 'auto'));
    autoBtn.disabled = running || busy || storageHalted;
    autoBtn.textContent = '62초 간격으로 이어서 보내기';
    autoBtn.addEventListener('click', () => {
      if (running || busy || storageHalted) return;
      mode = 'auto';
      render();
    });

    modeGroup.append(semiBtn, autoBtn);
    controls.append(modeGroup);

    const hasUnknownInMachine = Boolean(mState && mState.unknownResultShotIds.length > 0);
    if (!unknownShot && !hasUnknownInMachine && !storageHalted) {
      if (
        mState
        && mState.phase === 'paused'
        && mState.pausedReason !== SUBMIT_INTENT_INTERRUPTED_CODE
        && mState.pausedReason !== 'STORAGE_ERROR'
      ) {
        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'sr-dr-btn sr-dr-btn--primary';
        resumeBtn.dataset.role = 'resume';
        resumeBtn.disabled = busy;
        resumeBtn.textContent = '이어서 보내기';
        resumeBtn.addEventListener('click', () => {
          void handleResumeClick();
        });
        controls.append(resumeBtn);
      } else if (!running && sendableShots().length > 0) {
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'sr-dr-btn sr-dr-btn--primary';
        startBtn.dataset.role = 'start';
        startBtn.disabled = busy;
        startBtn.textContent = '보내기 시작';
        startBtn.addEventListener('click', () => {
          void handleStartClick();
        });
        controls.append(startBtn);
      }
      if (running) {
        const pauseBtn = document.createElement('button');
        pauseBtn.type = 'button';
        pauseBtn.className = 'sr-dr-btn';
        pauseBtn.dataset.role = 'stop';
        pauseBtn.textContent = '잠시 멈추기';
        pauseBtn.addEventListener('click', () => {
          void pauseCurrentRun('SUBMIT_ERROR', '사용자가 잠시 멈췄습니다');
        });
        controls.append(pauseBtn);
      }
    }

    topRow.append(titleGroup, controls);
    shell.append(topRow);

    if (confirmAutoOpen && !running && !unknownShot && !storageHalted) {
      const box = document.createElement('div');
      box.className = 'sr-dr-banner sr-dr-banner--warn';
      box.dataset.role = 'auto-confirm-box';
      const boxTitle = document.createElement('div');
      boxTitle.className = 'sr-dr-banner-title';
      boxTitle.textContent = `보낼 신고 ${sendableShots().length}건을 62초 간격으로 순서대로 접수합니다`;
      const boxBody = document.createElement('div');
      boxBody.textContent = '안전신문고 제한에 맞춰 신고 사이에 62초를 기다립니다. 진행 중에는 이 탭을 닫지 말고, 다른 탭에서 동시에 보내지 마세요.';
      const actions = document.createElement('div');
      actions.className = 'sr-dr-banner-actions';

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'sr-dr-btn sr-dr-btn--primary';
      okBtn.dataset.role = 'confirm-auto-start';
      okBtn.textContent = '확인하고 시작';
      okBtn.addEventListener('click', () => {
        confirmAutoOpen = false;
        void beginRun();
      });

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'sr-dr-btn';
      cancelBtn.dataset.role = 'cancel-auto-start';
      cancelBtn.textContent = '취소';
      cancelBtn.addEventListener('click', () => {
        confirmAutoOpen = false;
        render();
      });

      actions.append(okBtn, cancelBtn);
      box.append(boxTitle, boxBody, actions);
      shell.append(box);
    }

    if (unknownShot && !storageHalted) {
      const info = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      const box = document.createElement('div');
      box.className = 'sr-dr-banner sr-dr-banner--error';
      box.dataset.role = 'unknown-result-box';
      const boxTitle = document.createElement('div');
      boxTitle.className = 'sr-dr-banner-title';
      const plate = readShotPlate(unknownShot);
      boxTitle.textContent = plate ? `${info.title} (${plate})` : info.title;
      const boxBody = document.createElement('div');
      boxBody.textContent = info.body;
      const actions = document.createElement('div');
      actions.className = 'sr-dr-banner-actions';

      const alreadyBtn = document.createElement('button');
      alreadyBtn.type = 'button';
      alreadyBtn.className = 'sr-dr-btn';
      alreadyBtn.dataset.role = 'resolve-submitted';
      alreadyBtn.textContent = '이미 접수됨 (건너뛰기)';
      alreadyBtn.addEventListener('click', () => {
        void resolveUnknownShot(unknownShot.shotId, 'submitted');
      });

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'sr-dr-btn sr-dr-btn--warn';
      retryBtn.dataset.role = 'resolve-retry';
      retryBtn.textContent = '미접수 확인 (다시 준비)';
      retryBtn.addEventListener('click', () => {
        void resolveUnknownShot(unknownShot.shotId, 'retry');
      });

      actions.append(alreadyBtn, retryBtn);
      box.append(boxTitle, boxBody, actions);
      shell.append(box);
    } else if (statusTitle || statusBody) {
      const box = document.createElement('div');
      box.className = `sr-dr-banner sr-dr-banner--${statusTone}`;
      box.dataset.role = 'status-banner';
      box.setAttribute('role', 'status');
      if (statusTitle) {
        const titleNode = document.createElement('div');
        titleNode.className = 'sr-dr-banner-title';
        titleNode.textContent = statusTitle;
        box.append(titleNode);
      }
      if (statusBody) {
        const bodyNode = document.createElement('div');
        bodyNode.textContent = statusBody;
        box.append(bodyNode);
      }
      shell.append(box);
    }
  }

  async function refreshQueue() {
    if (disposed || storageHalted || !runtime.isAvailable() || !isReportFormContext()) return;
    try {
      const [listed, intentMeta, drStatus] = await Promise.all([
        runtime.storeRpc('listShots', { sort: 'deadline' }),
        runtime.storeRpc('getMeta', { key: 'submitIntent' }),
        runtime.request({ type: 'DR_STATUS' }),
      ]);
      if (disposed || storageHalted) return;
      shots = Array.isArray(listed) ? listed : [];

      const otherTabHoldsLease = Boolean(
        drStatus
        && drStatus.leaseActive
        && drStatus.ownerId
        && drStatus.ownerId !== ownerId,
      );
      const currentPhase = machine ? machine.getState().phase : null;
      const runningNow = busy
        || currentPhase === 'firing'
        || currentPhase === 'cooldown'
        || currentPhase === 'waiting_confirm';
      if (!runningNow && otherTabHoldsLease) {
        const desc = describePauseReason('LEASE_HELD');
        statusTone = 'warn';
        statusTitle = desc.title;
        statusBody = desc.body;
        unknownShot = null;
      } else if (!runningNow) {
        const interruptedIds = new Set();
        if (intentMeta && typeof intentMeta.shotId === 'string' && intentMeta.shotId) {
          interruptedIds.add(intentMeta.shotId);
        }
        for (const shot of shots) {
          if (shot.state === 'submitting') interruptedIds.add(shot.shotId);
        }
        if (interruptedIds.size > 0) {
          for (const shotId of interruptedIds) {
            const target = findShot(shotId);
            if (!target || target.state === 'submitted' || target.state === 'deleted') continue;
            await runtime.storeRpc('updateShotState', { shotId, state: 'unknown_result' });
            await runtime.storeRpc('appendJournal', {
              shotId,
              attempt: Number.isInteger(intentMeta?.attempt) ? intentMeta.attempt : 1,
              phase: SUBMIT_INTENT_INTERRUPTED_CODE,
              atWallMs: clock.nowWall(),
              detail: { recovered: true },
            });
          }
          await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
          const refreshed = await runtime.storeRpc('listShots', { sort: 'deadline' });
          shots = Array.isArray(refreshed) ? refreshed : shots;
        }
        unknownShot = shots.find(item => item.state === 'unknown_result') || null;
        if (unknownShot) {
          const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
          statusTone = 'error';
          statusTitle = desc.title;
          statusBody = desc.body;
        }
      }
      render();
    } catch (error) {
      await haltOnStorageFailure(error);
    }
  }

  async function resolveUnknownShot(shotId, resolution) {
    if (busy || storageHalted) return;
    busy = true;
    render();
    try {
      if (deferredObserveStop) {
        await stopBridgeObserverBestEffort();
      }
      if (resolution === 'submitted') {
        needsContinueBeforeNextShot = true;
        await runtime.storeRpc('updateShotState', {
          shotId,
          state: 'submitted',
          sttemntNo: 'USER_CONFIRMED',
        });
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt: 1,
          phase: 'UNKNOWN_RESOLVED_SUBMITTED',
          atWallMs: clock.nowWall(),
        });
      } else {
        await runtime.storeRpc('updateShotState', {
          shotId,
          state: 'queued',
        });
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt: 1,
          phase: 'UNKNOWN_RESOLVED_RETRY',
          atWallMs: clock.nowWall(),
        });
      }
      if (machine) {
        machine.step({
          event: 'RESOLVE_UNKNOWN',
          shotId,
          resolution,
          monoMs: clock.nowMono(),
          wallMs: clock.nowWall(),
        });
      }
      const listed = await runtime.storeRpc('listShots', { sort: 'deadline' });
      shots = Array.isArray(listed) ? listed : [];
      unknownShot = shots.find(item => item.state === 'unknown_result') || null;
      if (!unknownShot) {
        setStatus('info', '확인이 완료되었습니다', '보내기 시작 버튼을 눌러 남은 신고를 진행할 수 있습니다.');
      }
    } catch (error) {
      await haltOnStorageFailure(error);
    } finally {
      busy = false;
      render();
    }
  }

  function makeSourceLostError() {
    const error = new Error('SOURCE_LOST');
    error.code = 'SOURCE_LOST';
    return error;
  }

  async function readShotFiles(shot) {
    const attachments = Array.isArray(shot?.attachments) ? shot.attachments : [];
    if (attachments.length === 0) {
      throw makeSourceLostError();
    }
    const files = [];
    for (const att of attachments) {
      const hasBinary = await runtime.storeRpc('hasBlobBinary', { blobId: att.blobId });
      if (!hasBinary) {
        throw makeSourceLostError();
      }
      const chunks = [];
      let totalBytes = 0;
      for (let index = 0; ; index += 1) {
        const chunk = await runtime.readBlobChunk(att.blobId, index);
        if (!chunk) break;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        chunks.push(bytes);
        totalBytes += bytes.byteLength;
      }
      if (totalBytes === 0 || (Number.isFinite(att.bytes) && att.bytes > 0 && totalBytes !== att.bytes)) {
        throw makeSourceLostError();
      }
      const lastModified = Number.isFinite(att.lastModifiedMs)
        ? att.lastModifiedMs
        : (readShotEventTimeMs(shot) ?? clock.nowWall());
      files.push(new File(chunks, att.name || 'evidence.mp4', {
        type: att.mimeType || 'application/octet-stream',
        lastModified,
      }));
    }
    return files;
  }

  async function interruptPendingSubmission(shotId, attempt = 1, detail = null) {
    submitIntentRecorded = false;
    stopTimers();
    pendingSemiAutoPrepare = false;
    await stopBridgeObserverBestEffort();
    const targetShot = findShot(shotId) || activeShot;
    try {
      await persistCooldownState();
      if (targetShot && targetShot.state !== 'submitted' && targetShot.state !== 'deleted') {
        await runtime.storeRpc('updateShotState', { shotId: targetShot.shotId, state: 'unknown_result' });
        await runtime.storeRpc('appendJournal', {
          shotId: targetShot.shotId,
          attempt,
          phase: SUBMIT_INTENT_INTERRUPTED_CODE,
          atWallMs: clock.nowWall(),
          detail: detail ? { reason: detail } : { interrupted: true },
        });
        targetShot.state = 'unknown_result';
        unknownShot = targetShot;
      }
      await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
    } catch (error) {
      await haltOnStorageFailure(error);
      return;
    }
    if (machine) {
      machine.step({ event: 'INTERRUPT', monoMs: clock.nowMono(), wallMs: clock.nowWall() });
    }
    await releaseCurrentLease();
    const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
    setStatus('error', desc.title, desc.body);
  }

  async function pauseCurrentRun(reason, detail = null) {
    if (submitIntentRecorded && machine && machine.getState().submitIntentPending) {
      const mState = machine.getState();
      const targetId = mState.activeShotId || activeShot?.shotId || null;
      if (targetId) {
        await interruptPendingSubmission(targetId, attemptCounts.get(targetId) || 1, detail || reason);
        return;
      }
    }
    submitIntentRecorded = false;
    stopTimers();
    pendingSemiAutoPrepare = false;
    await stopBridgeObserverBestEffort();
    if (machine) {
      machine.step({ event: 'PAUSE', reason, monoMs: clock.nowMono(), wallMs: clock.nowWall() });
    }
    await releaseCurrentLease();
    const userDetail = typeof detail === 'string' && !/^[A-Z0-9_]+$/.test(detail.trim())
      ? detail
      : null;
    const desc = describePauseReason(reason, userDetail);
    setStatus('error', desc.title, desc.body);
  }

  async function queryReadyPortalState() {
    const maxWaitMs = 1_500;
    const intervalMs = 50;
    const deadline = Date.now() + maxWaitMs;
    let queried = await callBridge('QUERY_STATE', {});
    for (;;) {
      if (!queried || !queried.ok) {
        return { ok: false, reason: 'FORM_CHANGED' };
      }
      if (queried.loggedIn === false || queried.loginState === 'logged_out') {
        return { ok: false, reason: 'SESSION_LOST' };
      }
      const pending = queried.pageReady === false
        || queried.loggedIn === null
        || queried.loginState === 'unknown';
      if (!pending) {
        return { ok: true, queried };
      }
      if (Date.now() >= deadline) {
        return { ok: false, reason: 'FORM_CHANGED' };
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, intervalMs));
      queried = await callBridge('QUERY_STATE', {});
    }
  }

  async function prepareAndVerifyShot(shot) {
    if (hasVisibleCaptcha()) {
      return { ok: false, reason: 'CAPTCHA_REQUIRED' };
    }
    const stateRes = await queryReadyPortalState();
    if (!stateRes.ok) {
      return { ok: false, reason: stateRes.reason };
    }
    const queried = stateRes.queried;
    if (Number.isFinite(queried.timezoneOffsetMin) && queried.timezoneOffsetMin !== -540) {
      return { ok: false, reason: 'TIMEZONE_NOT_KST' };
    }
    const f = queried.features || {};
    if (!f.hasForm || !f.hasRaonkApi || !f.hasLoadFiles || !f.hasDate || !f.hasHH || !f.hasMM || !f.hasVhrno) {
      return { ok: false, reason: 'FORM_CHANGED' };
    }
    if (mode === 'auto' && !f.hasFnGoNext) {
      return { ok: false, reason: 'FORM_CHANGED' };
    }

    const existingFileCount = Number(queried.snapshot?.raonkFileCount ?? 0);
    const expectedCount = Array.isArray(shot?.attachments) ? shot.attachments.length : 0;
    if (existingFileCount === 0) {
      let files;
      try {
        files = await readShotFiles(shot);
      } catch (readError) {
        const errCode = readError?.code || readError?.message || '';
        if (SOURCE_LOST_CODES.has(errCode)) {
          try {
            await runtime.storeRpc('updateShotState', { shotId: shot.shotId, state: 'source_lost' });
            shot.state = 'source_lost';
          } catch (storeError) {
            return { ok: false, reason: 'STORAGE_ERROR', storageError: storeError };
          }
          return { ok: false, reason: 'SOURCE_LOST' };
        }
        return { ok: false, reason: 'STORAGE_ERROR', storageError: readError };
      }

      const injected = await callBridge('INJECT_FILES', { files });
      if (!injected || !injected.ok || (Number(injected.filteredCount) > 0)) {
        return { ok: false, reason: 'SUBMIT_ERROR' };
      }
    } else if (existingFileCount !== expectedCount) {
      return { ok: false, reason: 'VERIFY_FAILED' };
    }

    const tEventMs = readShotEventTimeMs(shot);
    const dt = formatKstDateTime(tEventMs);
    if (!dt) {
      return { ok: false, reason: 'VERIFY_FAILED', detail: '발생 시각 정보 없음' };
    }
    const dtRes = await callBridge('APPLY_DATETIME', dt);
    if (!dtRes || !dtRes.ok) {
      return { ok: false, reason: 'VERIFY_FAILED' };
    }

    const coords = readShotCoords(shot);
    if (coords.lat !== null && coords.lon !== null) {
      const locRes = await callBridge('APPLY_LOCATION', {
        lat: coords.lat,
        lon: coords.lon,
        skipIfSiteAlreadySet: false,
      });
      if (!locRes || !locRes.ok) {
        return { ok: false, reason: 'VERIFY_FAILED' };
      }
    }

    const plate = readShotPlate(shot);
    if (plate) {
      const vehRes = await callBridge('APPLY_VEHICLE', { plate });
      if (!vehRes || !vehRes.ok) {
        return { ok: false, reason: 'VERIFY_FAILED' };
      }
    }

    const report = readShotReport(shot);
    const repRes = await callBridge('APPLY_REPORT', {
      ssnpcType: report.ssnpcType,
      title: report.title,
      body: report.body,
      bodyPrefix: report.bodyPrefix,
      aiCorrect: false,
    });
    if (!repRes || !repRes.ok) {
      return { ok: false, reason: 'VERIFY_FAILED' };
    }

    const verifyRes = await callBridge('VERIFY', {
      files: (shot.attachments || []).map(att => ({ name: att.name, bytes: att.bytes })),
      datetime: dt,
      lat: coords.lat,
      lon: coords.lon,
      plate,
      title: report.title,
      body: report.body,
      bodyPrefix: report.bodyPrefix,
    });
    if (!verifyRes || !verifyRes.ok) {
      if (verifyRes?.errorCode === 'TIMEZONE_NOT_KST') {
        return { ok: false, reason: 'TIMEZONE_NOT_KST' };
      }
      return { ok: false, reason: 'VERIFY_FAILED' };
    }

    return { ok: true };
  }

  async function executeShot(shotId) {
    if (busy || disposed || storageHalted) return;
    const shot = findShot(shotId);
    if (!shot) {
      await pauseCurrentRun('SUBMIT_ERROR');
      return;
    }
    if (unknownShot || shot.state === 'unknown_result' || machine?.getState().unknownResultShotIds.includes(shotId)) {
      unknownShot = shot.state === 'unknown_result' ? shot : unknownShot;
      stopTimers();
      pendingSemiAutoPrepare = false;
      await releaseCurrentLease();
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
      return;
    }

    busy = true;
    try {
      const leaseValidOnEntry = await verifyActiveLease();
      if (!leaseValidOnEntry) return;

      activeShot = shot;
      lastPrepareShotId = shotId;
      const plate = readShotPlate(shot);
      setStatus(
        'info',
        '신고서를 채우고 확인하는 중…',
        plate ? `차량번호 ${plate} 신고 내용을 입력하고 있습니다.` : '신고 내용을 입력하고 있습니다.',
      );

      const prepared = await prepareAndVerifyShot(shot);
      if (!prepared.ok) {
        if (prepared.reason === 'STORAGE_ERROR') {
          await haltOnStorageFailure(prepared.storageError);
          return;
        }
        await pauseCurrentRun(prepared.reason, prepared.detail);
        return;
      }

      const policyRes = await callBridge('DIALOG_POLICY', getDefaultDialogPolicy());
      if (!policyRes || !policyRes.ok) {
        await pauseCurrentRun('FORM_CHANGED');
        return;
      }
      const obsRes = await callBridge('OBSERVE_START', {});
      if (!obsRes || !obsRes.ok) {
        await pauseCurrentRun('FORM_CHANGED');
        return;
      }
      deferredObserveStop = false;

      const leaseValidBeforeSubmit = await verifyActiveLease();
      if (!leaseValidBeforeSubmit) return;

      const attempt = (attemptCounts.get(shotId) || 0) + 1;
      attemptCounts.set(shotId, attempt);
      try {
        const { ctx } = await persistCooldownState();
        await runtime.storeRpc('updateShotState', { shotId, state: 'submitting' });
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt,
          phase: 'SUBMIT_INTENT',
          atWallMs: ctx.wallMs,
          detail: { mode, fencingToken: activeLease?.fencingToken ?? null, plate },
        });
        await runtime.storeRpc('setMeta', {
          key: 'submitIntent',
          value: {
            shotId,
            attempt,
            atWallMs: ctx.wallMs,
            ownerId,
            fencingToken: activeLease?.fencingToken ?? null,
          },
        });
        shot.state = 'submitting';
        submitIntentRecorded = true;
      } catch (storageError) {
        await haltOnStorageFailure(storageError);
        return;
      }

      if (mode === 'auto') {
        setStatus(
          'info',
          '신고를 접수하는 중…',
          plate ? `차량번호 ${plate} 접수 결과를 기다리고 있습니다.` : '접수 결과를 기다리고 있습니다.',
        );
      }

      let submitRes = null;
      try {
        submitRes = await callBridge('SUBMIT', { mode });
      } catch {
        submitRes = { ok: false, errorCode: 'BRIDGE_ERROR' };
      }

      if (storageHalted || disposed) return;

      if (!submitRes || !submitRes.ok) {
        const currentPhase = machine ? machine.getState().phase : null;
        if (currentPhase === 'firing') {
          const errorCode = submitRes?.errorCode || 'BRIDGE_ERROR';
          if (PRE_SUBMIT_SAFE_ERRORS.has(errorCode)) {
            submitIntentRecorded = false;
            try {
              await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
              await runtime.storeRpc('updateShotState', { shotId, state: 'paused' });
            } catch (storageError) {
              await haltOnStorageFailure(storageError);
              return;
            }
            shot.state = 'paused';
            const reason = errorCode === 'TIMEZONE_NOT_KST'
              ? 'TIMEZONE_NOT_KST'
              : (submitRes?.pauseReason || 'SUBMIT_ERROR');
            stopTimers();
            pendingSemiAutoPrepare = false;
            await stopBridgeObserverBestEffort();
            machine.step({ event: 'PAUSE', reason, monoMs: clock.nowMono(), wallMs: clock.nowWall() });
            await releaseCurrentLease();
            const desc = describePauseReason(reason);
            setStatus('error', desc.title, desc.body);
          } else {
            await interruptPendingSubmission(shotId, attempt, errorCode);
          }
        }
        return;
      }

      const afterState = machine ? machine.getState() : null;
      if (mode === 'semi' && afterState && afterState.phase === 'firing' && afterState.activeShotId === shotId) {
        setStatus(
          'ok',
          '신고서를 모두 채웠습니다',
          '내용을 확인한 뒤 아래 안전신문고 신청 버튼을 눌러 접수해 주세요. 접수가 완료되면 62초 뒤 다음 신고를 자동으로 채웁니다.',
        );
      }
    } catch (unexpectedError) {
      if (!storageHalted && !disposed) {
        await pauseCurrentRun('SUBMIT_ERROR', unexpectedError?.message || null);
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function handlePortalEvent(evt) {
    if (disposed || storageHalted || !evt || typeof evt.event !== 'string') return;
    if (!machine) return;
    const mState = machine.getState();

    const canHandleActiveFiring = mState.phase === 'firing' && Boolean(mState.activeShotId);
    const canHandleReconciledSuccess = evt.event === 'SUBMIT_SUCCESS'
      && mState.phase === 'paused'
      && Boolean(mState.pendingOutcomeShotId);

    if (!canHandleActiveFiring && !canHandleReconciledSuccess) return;

    const shotId = canHandleActiveFiring ? mState.activeShotId : mState.pendingOutcomeShotId;
    const shot = findShot(shotId);
    const attempt = attemptCounts.get(shotId) || 1;
    const nowMonoMs = clock.nowMono();
    const nowWallMs = clock.nowWall();

    if (evt.event === 'DIALOG') {
      try {
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt,
          phase: 'DIALOG',
          atWallMs: nowWallMs,
          detail: { action: evt.action || null, kind: evt.dialog?.kind || null },
        });
      } catch (storageError) {
        await haltOnStorageFailure(storageError);
      }
      return;
    }

    if (evt.event === 'SUBMIT_SUCCESS') {
      const sttemntNo = String(evt.sttemntNo || '').trim();
      if (canHandleReconciledSuccess && !sttemntNo) {
        return;
      }
      submitIntentRecorded = false;
      // Advance state machine synchronously before awaiting I/O so duplicate events cannot re-enter.
      const transition = machine.step({
        event: 'PORTAL_RESULT',
        kind: 'SUBMIT_SUCCESS',
        sttemntNo,
        monoMs: nowMonoMs,
        wallMs: nowWallMs,
      });
      if (transition.action === 'NONE') return;

      let listed = null;
      try {
        await runtime.storeRpc('updateShotState', {
          shotId,
          state: 'submitted',
          sttemntNo,
        });
        await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt,
          phase: 'SUBMIT_SUCCESS',
          atWallMs: nowWallMs,
          detail: canHandleReconciledSuccess
            ? { sttemntNo, reconciledAfterPause: true }
            : { sttemntNo },
        });
        await persistCooldownState();
        listed = await runtime.storeRpc('listShots', { sort: 'deadline' });
      } catch (storageError) {
        await haltOnStorageFailure(storageError);
        return;
      }

      if (shot) {
        shot.state = 'submitted';
        shot.sttemntNo = sttemntNo;
      }
      if (Array.isArray(listed)) {
        shots = listed;
      }
      if (unknownShot && unknownShot.shotId === shotId) {
        unknownShot = shots.find(item => item.state === 'unknown_result') || null;
      }
      submittedCount += 1;
      triggerCacheInvalidation(shot, sttemntNo);

      if (transition.action === 'COMPLETED') {
        stopTimers();
        pendingSemiAutoPrepare = false;
        needsContinueBeforeNextShot = false;
        activeShot = null;
        await stopBridgeObserverBestEffort();
        await releaseCurrentLease();
        setStatus(
          'ok',
          `보낼 신고 ${submittedCount}건을 모두 접수했습니다`,
          sttemntNo ? `마지막 접수번호: ${sttemntNo}` : '모든 신고 접수가 완료되었습니다.',
        );
        return;
      }

      if (transition.action === 'WAIT_COOLDOWN') {
        if (!activeLease) {
          let leaseRes = null;
          try {
            leaseRes = await runtime.request({ type: 'DR_LEASE_ACQUIRE', ownerId });
          } catch (leaseError) {
            await haltOnStorageFailure(leaseError);
            return;
          }
          if (!leaseRes || !leaseRes.acquired || !leaseRes.lease) {
            needsContinueBeforeNextShot = true;
            await stopBridgeObserverBestEffort();
            machine.step({
              event: 'PAUSE',
              reason: 'LEASE_HELD',
              monoMs: clock.nowMono(),
              wallMs: clock.nowWall(),
            });
            const desc = describePauseReason('LEASE_HELD');
            setStatus('error', desc.title, desc.body);
            return;
          }
          activeLease = leaseRes.lease;
          startTimers();
        }
        cooldownRemainingMs = COOLDOWN_MS;
        pendingSemiAutoPrepare = mode === 'semi';
        needsContinueBeforeNextShot = false;
        await stopBridgeObserverBestEffort();
        try {
          await callBridge('CONTINUE', {});
        } catch (continueError) {
          void continueError;
        }
        setStatus(
          'ok',
          sttemntNo ? `접수 완료 (${sttemntNo})` : '접수 완료',
          `안전신문고 제한에 맞춰 62초 기다린 뒤 다음 신고를 준비합니다. (${submittedCount}/${totalRunCount})`,
        );
        return;
      }
      return;
    }

    if (evt.event === 'SUBMIT_COOLDOWN') {
      submitIntentRecorded = false;
      const transition = machine.step({
        event: 'PORTAL_RESULT',
        kind: 'SUBMIT_COOLDOWN',
        monoMs: nowMonoMs,
        wallMs: nowWallMs,
      });

      if (transition.action === 'SCHEDULE_COOLDOWN_RETRY') {
        try {
          await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
          await runtime.storeRpc('appendJournal', {
            shotId,
            attempt,
            phase: 'SUBMIT_COOLDOWN',
            atWallMs: nowWallMs,
            detail: { reason: evt.reason || null },
          });
          await runtime.storeRpc('updateShotState', { shotId, state: 'queued' });
          await persistCooldownState();
        } catch (storageError) {
          await haltOnStorageFailure(storageError);
          return;
        }
        cooldownRemainingMs = COOLDOWN_MS;
        if (shot) shot.state = 'queued';
        await stopBridgeObserverBestEffort();
        const desc = describePauseReason('SUBMIT_COOLDOWN');
        setStatus('warn', desc.title, desc.body);
        return;
      }

      try {
        await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt,
          phase: 'SUBMIT_COOLDOWN',
          atWallMs: nowWallMs,
          detail: { reason: evt.reason || null, exhausted: true },
        });
        await runtime.storeRpc('updateShotState', { shotId, state: 'paused' });
        await persistCooldownState();
      } catch (storageError) {
        await haltOnStorageFailure(storageError);
        return;
      }
      if (shot) shot.state = 'paused';
      stopTimers();
      await stopBridgeObserverBestEffort();
      await releaseCurrentLease();
      const desc = describePauseReason(transition.reason || 'COOLDOWN_RETRY_EXHAUSTED');
      setStatus('error', desc.title, desc.body);
      return;
    }

    const pauseKind = evt.event;
    const postSubmit = isPostSubmitPortalEvent(evt);
    submitIntentRecorded = false;
    machine.step({
      event: 'PORTAL_RESULT',
      kind: pauseKind,
      postSubmit,
      monoMs: nowMonoMs,
      wallMs: nowWallMs,
    });

    if (postSubmit) {
      try {
        await runtime.storeRpc('updateShotState', { shotId, state: 'unknown_result' });
        await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
        await runtime.storeRpc('appendJournal', {
          shotId,
          attempt,
          phase: pauseKind,
          atWallMs: nowWallMs,
          detail: {
            postSubmit: true,
            reason: evt.reason || null,
            errorCode: evt.errorCode || null,
            dialog: evt.dialog || null,
          },
        });
        await persistCooldownState();
      } catch (storageError) {
        await haltOnStorageFailure(storageError);
        return;
      }
      if (shot) shot.state = 'unknown_result';
      unknownShot = shot || { shotId, state: 'unknown_result' };
      stopTimers();
      pendingSemiAutoPrepare = false;
      if (pauseKind === 'UNKNOWN_DIALOG' || pauseKind === 'AI_CORRECT_POPUP') {
        deferredObserveStop = true;
      } else {
        await stopBridgeObserverBestEffort();
      }
      await releaseCurrentLease();
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
      return;
    }

    try {
      await runtime.storeRpc('setMeta', { key: 'submitIntent', value: null });
      await runtime.storeRpc('updateShotState', { shotId, state: 'paused' });
      await runtime.storeRpc('appendJournal', {
        shotId,
        attempt,
        phase: pauseKind,
        atWallMs: nowWallMs,
        detail: { postSubmit: false, reason: evt.reason || null, dialog: evt.dialog || null },
      });
    } catch (storageError) {
      await haltOnStorageFailure(storageError);
      return;
    }
    if (shot) shot.state = 'paused';
    stopTimers();
    pendingSemiAutoPrepare = false;
    if (pauseKind === 'AI_CORRECT_POPUP') {
      deferredObserveStop = true;
    } else {
      await stopBridgeObserverBestEffort();
    }
    await releaseCurrentLease();
    const desc = describePauseReason(pauseKind, evt.dialog?.text || null);
    setStatus('error', desc.title, desc.body);
  }

  async function onTick() {
    if (disposed || storageHalted || !machine || busy) return;
    const nowMonoMs = clock.nowMono();
    const nowWallMs = clock.nowWall();
    const mState = machine.getState();

    if (mState.phase === 'cooldown' || mState.phase === 'waiting_confirm') {
      cooldownRemainingMs = machine.remainingCooldownMs(nowMonoMs, nowWallMs);
      if (mState.phase === 'cooldown') {
        const res = machine.step({ event: 'TICK', monoMs: nowMonoMs, wallMs: nowWallMs });
        if (res.action === 'FIRE' && res.shotId) {
          cooldownRemainingMs = 0;
          await executeShot(res.shotId);
          return;
        }
      } else if (mState.phase === 'waiting_confirm' && pendingSemiAutoPrepare && cooldownRemainingMs <= 0) {
        const res = machine.step({ event: 'CONFIRM_NEXT', monoMs: nowMonoMs, wallMs: nowWallMs });
        if (res.action === 'FIRE' && res.shotId) {
          pendingSemiAutoPrepare = false;
          cooldownRemainingMs = 0;
          await executeShot(res.shotId);
          return;
        }
      }
      render();
    }
  }

  async function handleStartClick() {
    if (busy || storageHalted) return;
    if (unknownShot) {
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
      return;
    }
    if (mode === 'auto') {
      confirmAutoOpen = true;
      render();
      return;
    }
    await beginRun();
  }

  async function beginRun() {
    if (busy || storageHalted) return;
    if (deferredObserveStop) {
      await stopBridgeObserverBestEffort();
    }
    if (needsContinueBeforeNextShot) {
      needsContinueBeforeNextShot = false;
      try {
        await callBridge('CONTINUE', {});
      } catch (continueError) {
        void continueError;
      }
    }
    await refreshQueue();
    if (storageHalted || disposed) return;
    if (unknownShot) {
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
      return;
    }
    const targets = sendableShots();
    if (targets.length === 0) {
      setStatus('info', '보낼 신고가 없습니다', '블랙박스 영상 편집 화면에서 신고를 먼저 준비해 주세요.');
      return;
    }

    let leaseRes;
    try {
      leaseRes = await runtime.request({ type: 'DR_LEASE_ACQUIRE', ownerId });
    } catch (leaseError) {
      await haltOnStorageFailure(leaseError);
      return;
    }
    if (!leaseRes || !leaseRes.acquired || !leaseRes.lease) {
      const desc = describePauseReason('LEASE_HELD');
      setStatus('error', desc.title, desc.body);
      return;
    }
    activeLease = leaseRes.lease;

    let cooldownInfo;
    try {
      cooldownInfo = await readPersistedRemainingCooldown();
    } catch (storageError) {
      await haltOnStorageFailure(storageError);
      return;
    }
    const { ctx, remainingMs } = cooldownInfo;
    const initialCooldownUntilMonoMs = remainingMs > 0 ? ctx.localMonoMs + remainingMs : null;
    const initialCooldownUntilWallMs = remainingMs > 0 ? ctx.wallMs + remainingMs : null;

    submittedCount = 0;
    totalRunCount = targets.length;
    pendingSemiAutoPrepare = false;
    submitIntentRecorded = false;
    machine = createFireMachine({
      mode,
      shotIds: targets.map(item => item.shotId),
      cooldownMs: COOLDOWN_MS,
      initialMonoMs: ctx.localMonoMs,
      initialWallMs: ctx.wallMs,
      initialCooldownUntilMonoMs,
      initialCooldownUntilWallMs,
    });
    startTimers();

    const started = machine.step({ event: 'START', monoMs: ctx.localMonoMs, wallMs: ctx.wallMs });
    if (started.action === 'FIRE' && started.shotId) {
      await executeShot(started.shotId);
    } else if (started.action === 'WAIT_COOLDOWN') {
      cooldownRemainingMs = started.remainingMs || remainingMs || COOLDOWN_MS;
      pendingSemiAutoPrepare = mode === 'semi';
      setStatus(
        'warn',
        '직전 접수 후 대기 시간이 남아 있습니다',
        `다음 신고까지 ${Math.max(1, Math.ceil(cooldownRemainingMs / 1000))}초 기다린 뒤 시작합니다.`,
      );
    }
  }

  async function handleResumeClick() {
    if (busy || storageHalted) return;
    if (unknownShot || (machine && machine.getState().unknownResultShotIds.length > 0)) {
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
      return;
    }
    if (deferredObserveStop) {
      await stopBridgeObserverBestEffort();
    }
    if (!machine || machine.getState().mode !== mode) {
      await beginRun();
      return;
    }

    let leaseRes;
    try {
      leaseRes = await runtime.request({ type: 'DR_LEASE_ACQUIRE', ownerId });
    } catch (leaseError) {
      await haltOnStorageFailure(leaseError);
      return;
    }
    if (!leaseRes || !leaseRes.acquired || !leaseRes.lease) {
      const desc = describePauseReason('LEASE_HELD');
      setStatus('error', desc.title, desc.body);
      return;
    }
    activeLease = leaseRes.lease;

    let cooldownInfo;
    try {
      cooldownInfo = await readPersistedRemainingCooldown();
    } catch (storageError) {
      await haltOnStorageFailure(storageError);
      return;
    }
    const { ctx, remainingMs } = cooldownInfo;

    if (needsContinueBeforeNextShot) {
      needsContinueBeforeNextShot = false;
      try {
        await callBridge('CONTINUE', {});
      } catch (continueError) {
        void continueError;
      }
    }

    startTimers();
    const prevState = machine.getState();
    const canSyncWall = prevState.lastWallMs === null || ctx.wallMs >= prevState.lastWallMs;
    const resumed = machine.step({
      event: 'RESUME',
      monoMs: ctx.localMonoMs,
      wallMs: ctx.wallMs,
      cooldownUntilMonoMs: remainingMs > 0 ? ctx.localMonoMs + remainingMs : null,
      cooldownUntilWallMs: remainingMs > 0 && canSyncWall ? ctx.wallMs + remainingMs : null,
    });
    if (resumed.action === 'FIRE' && resumed.shotId) {
      await executeShot(resumed.shotId);
    } else if (resumed.action === 'WAIT_COOLDOWN') {
      cooldownRemainingMs = resumed.remainingMs || remainingMs || COOLDOWN_MS;
      pendingSemiAutoPrepare = mode === 'semi';
      setStatus(
        'warn',
        '직전 접수 후 대기 시간이 남아 있습니다',
        `다음 신고까지 ${Math.max(1, Math.ceil(cooldownRemainingMs / 1000))}초 기다린 뒤 이어서 진행합니다.`,
      );
    } else if (resumed.reason === SUBMIT_INTENT_INTERRUPTED_CODE) {
      stopTimers();
      await releaseCurrentLease();
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
    } else {
      await beginRun();
    }
  }

  const unsubscribeEvents = typeof onBridgeEvent === 'function'
    ? onBridgeEvent(evt => {
      eventQueue = eventQueue
        .then(() => handlePortalEvent(evt))
        .catch(error => haltOnStorageFailure(error));
    })
    : () => {};

  const onHashChange = () => {
    void refreshQueue();
  };
  const onVisibilityChange = () => {
    if (!document.hidden) void refreshQueue();
  };
  const onPageHide = () => {
    stopTimers();
    if (activeLease) {
      activeLease = null;
      runtime.postImmediate({ type: 'DR_LEASE_RELEASE', ownerId });
    }
  };

  window.addEventListener('hashchange', onHashChange);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  void refreshQueue();

  const controller = {
    refreshQueue,
    applyTheme,
    getState: () => ({
      mode,
      shots: shots.map(item => ({ shotId: item.shotId, state: item.state, sttemntNo: item.sttemntNo })),
      machine: machine ? machine.getState() : null,
      ownerId,
      lease: activeLease,
      storageHalted,
      unknownShotId: unknownShot?.shotId ?? null,
      lastPrepareShotId,
      statusTone,
      statusTitle,
      statusBody,
    }),
    dispose: () => {
      disposed = true;
      submitIntentRecorded = false;
      stopTimers();
      unsubscribeEvents();
      window.removeEventListener('hashchange', onHashChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      if (deferredObserveStop) {
        void stopBridgeObserverBestEffort();
      }
      void releaseCurrentLease();
      runtime.dispose();
      if (host && host.parentNode) host.parentNode.removeChild(host);
      host = null;
      shadow = null;
      shell = null;
      if (window.__srDirectReportHudController === controller) {
        delete window.__srDirectReportHudController;
      }
    },
  };

  window.__srDirectReportHudController = controller;
  return controller;
}
