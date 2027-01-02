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
const RELAY_TIMEOUT_MS = 30_000;
const LEASE_RENEW_INTERVAL_MS = 30_000;
const TICK_INTERVAL_MS = 250;
const ACTIVE_SHOT_STATES = new Set(['queued', 'paused', 'failed', 'submitting', 'unknown_result', 'source_lost']);
const PRE_SUBMIT_SAFE_ERRORS = new Set([
  'INVALID_MODE',
  'PAUSED',
  'TIMEZONE_NOT_KST',
  'JQUERY_UNAVAILABLE',
  'FN_GO_NEXT_UNAVAILABLE',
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
    } catch {
      // Ignore detached nodes.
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

function createRelayClient() {
  if (typeof window !== 'undefined' && window.__srDirectReportRelayOverride) {
    const ov = window.__srDirectReportRelayOverride;
    return {
      isAvailable: () => true,
      ensureReady: () => Promise.resolve(true),
      request: (message, transfer) => ov.request(message, transfer),
      postImmediate: message => { void ov.request(message).catch(() => {}); },
      storeRpc: (method, params) => ov.request({ type: 'SR_DR_STORE_RPC', method, params }),
      dispose: () => {},
    };
  }

  let relayUrl = null;
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.id && typeof chrome.runtime.getURL === 'function') {
      const candidate = chrome.runtime.getURL('relay.html');
      if (typeof candidate === 'string' && candidate.startsWith('chrome-extension://')) {
        relayUrl = candidate;
      }
    }
  } catch {
    relayUrl = null;
  }

  if (!relayUrl) {
    return {
      isAvailable: () => false,
      ensureReady: () => Promise.resolve(false),
      request: () => Promise.reject(new Error('RELAY_UNAVAILABLE')),
      postImmediate: () => {},
      storeRpc: () => Promise.reject(new Error('RELAY_UNAVAILABLE')),
      dispose: () => {},
    };
  }

  const expectedOrigin = new URL(relayUrl).origin;
  let frame = null;
  let readyDone = false;
  let readyPromise = null;
  let resolveReady = null;
  let reqSeq = 0;
  const pending = new Map();

  const onMessage = event => {
    if (!frame || event.source !== frame.contentWindow) return;
    if (event.origin !== expectedOrigin) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'SR_RELAY_READY' || data.type === 'SR_RELAY_PONG') {
      readyDone = true;
      if (resolveReady) resolveReady(true);
    }
    if (data.requestId && pending.has(data.requestId)) {
      const entry = pending.get(data.requestId);
      pending.delete(data.requestId);
      entry.resolve(data);
    }
  };
  window.addEventListener('message', onMessage);

  function ensureFrame() {
    if (frame && frame.isConnected) return frame;
    const iframe = document.createElement('iframe');
    iframe.src = relayUrl;
    iframe.referrerPolicy = 'unsafe-url';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('data-sr-relay-frame', '1');
    iframe.tabIndex = -1;
    iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;pointer-events:none;opacity:0;';
    readyDone = false;
    readyPromise = new Promise(resolve => {
      resolveReady = resolve;
    });
    iframe.addEventListener('load', () => {
      if (readyDone) return;
      try {
        iframe.contentWindow?.postMessage({ type: 'SR_RELAY_PING', requestId: `ping-${++reqSeq}` }, expectedOrigin);
      } catch {
        // Ignore cross-origin post failure while unloading.
      }
    });
    (document.body || document.documentElement).appendChild(iframe);
    frame = iframe;
    return frame;
  }

  async function ensureReady() {
    const iframe = ensureFrame();
    if (readyDone) return true;
    try {
      iframe.contentWindow?.postMessage({ type: 'SR_RELAY_PING', requestId: `ping-${++reqSeq}` }, expectedOrigin);
    } catch {
      // Wait for load handler ping.
    }
    let timer = null;
    try {
      const ok = await Promise.race([
        readyPromise,
        new Promise(resolve => {
          timer = setTimeout(() => resolve(false), 6000);
        }),
      ]);
      return ok === true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function request(message, transfer = []) {
    const ok = await ensureReady();
    if (!ok || !frame?.contentWindow) throw new Error('RELAY_UNAVAILABLE');
    const requestId = `dr-hud-${++reqSeq}`;
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        pending.delete(requestId);
        if (timer) clearTimeout(timer);
      };
      pending.set(requestId, {
        resolve: data => {
          cleanup();
          if (data.type === 'SR_RELAY_PONG') {
            resolve(data);
            return;
          }
          if (data.ok === false) {
            const error = new Error(data.error || 'RELAY_ERROR');
            error.code = data.error || 'RELAY_ERROR';
            reject(error);
            return;
          }
          resolve(data.data);
        },
      });
      timer = setTimeout(() => {
        cleanup();
        reject(new Error('RELAY_TIMEOUT'));
      }, RELAY_TIMEOUT_MS);
      try {
        if (transfer.length > 0) {
          frame.contentWindow.postMessage({ ...message, requestId }, expectedOrigin, transfer);
        } else {
          frame.contentWindow.postMessage({ ...message, requestId }, expectedOrigin);
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  function postImmediate(message) {
    if (!readyDone || !frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ ...message, requestId: `dr-imm-${++reqSeq}` }, expectedOrigin);
    } catch {
      // Ignore failures during page teardown.
    }
  }

  return {
    isAvailable: () => true,
    ensureReady,
    request,
    postImmediate,
    storeRpc: (method, params) => request({ type: 'SR_DR_STORE_RPC', method, params }),
    dispose: () => {
      window.removeEventListener('message', onMessage);
      for (const entry of pending.values()) {
        try {
          entry.resolve({ ok: false, error: 'DISPOSED' });
        } catch {
          // Ignore already settled promises.
        }
      }
      pending.clear();
      if (frame && frame.parentNode) frame.parentNode.removeChild(frame);
      frame = null;
    },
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
  } catch {
    // Cache invalidation is best-effort when running outside a full extension context.
  }
  try {
    window.dispatchEvent(new CustomEvent('sr-direct-report-submitted', {
      detail: {
        shotId: shot?.shotId ?? null,
        sttemntNo: sttemntNo ?? null,
        plate: readShotPlate(shot),
      },
    }));
  } catch {
    // Ignore event dispatch errors.
  }
}

export function mountDirectReportHud({ callBridge, onBridgeEvent, getTheme }) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.__srDirectReportHudController) return window.__srDirectReportHudController;

  const relay = createRelayClient();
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

  function startTimers() {
    stopTimers();
    tickTimer = setInterval(() => {
      void onTick();
    }, TICK_INTERVAL_MS);
    leaseRenewTimer = setInterval(() => {
      if (!activeLease) return;
      void relay.request({ type: 'SR_DR_LEASE_ACQUIRE', ownerId }).then(res => {
        if (res && res.acquired && res.lease) activeLease = res.lease;
      }).catch(() => {});
    }, LEASE_RENEW_INTERVAL_MS);
  }

  async function releaseCurrentLease() {
    if (!activeLease) return;
    activeLease = null;
    try {
      await relay.request({ type: 'SR_DR_LEASE_RELEASE', ownerId });
    } catch {
      // Best-effort release.
    }
  }

  function setStatus(tone, title, body) {
    statusTone = tone;
    statusTitle = title;
    statusBody = body;
    render();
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
    } else if (mState && mState.phase === 'paused') {
      const pauseBadge = document.createElement('span');
      pauseBadge.className = 'sr-dr-badge sr-dr-badge--error';
      pauseBadge.textContent = '잠시 멈춤';
      titleGroup.append(pauseBadge);
    }

    const controls = document.createElement('div');
    controls.className = 'sr-dr-controls';

    const running = !!(mState && (mState.phase === 'firing' || mState.phase === 'cooldown' || mState.phase === 'waiting_confirm'));

    const modeGroup = document.createElement('div');
    modeGroup.className = 'sr-dr-modes';
    modeGroup.setAttribute('role', 'group');
    modeGroup.setAttribute('aria-label', '보내기 방식 선택');

    const semiBtn = document.createElement('button');
    semiBtn.type = 'button';
    semiBtn.className = 'sr-dr-mode-btn';
    semiBtn.dataset.role = 'mode-semi';
    semiBtn.setAttribute('aria-pressed', String(mode === 'semi'));
    semiBtn.disabled = running || busy;
    semiBtn.textContent = '하나씩 확인하며 보내기';
    semiBtn.addEventListener('click', () => {
      if (running || busy) return;
      mode = 'semi';
      confirmAutoOpen = false;
      render();
    });

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.className = 'sr-dr-mode-btn';
    autoBtn.dataset.role = 'mode-auto';
    autoBtn.setAttribute('aria-pressed', String(mode === 'auto'));
    autoBtn.disabled = running || busy;
    autoBtn.textContent = '62초 간격으로 이어서 보내기';
    autoBtn.addEventListener('click', () => {
      if (running || busy) return;
      mode = 'auto';
      render();
    });

    modeGroup.append(semiBtn, autoBtn);
    controls.append(modeGroup);

    if (!unknownShot) {
      if (mState && mState.phase === 'paused' && mState.pausedReason !== SUBMIT_INTENT_INTERRUPTED_CODE) {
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

    if (confirmAutoOpen && !running && !unknownShot) {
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

    if (unknownShot) {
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
    if (disposed || !relay.isAvailable() || !isReportFormContext()) return;
    try {
      const ready = await relay.ensureReady();
      if (!ready || disposed) return;
      const [listed, intentMeta, drStatus] = await Promise.all([
        relay.storeRpc('listShots', { sort: 'deadline' }),
        relay.storeRpc('getMeta', { key: 'submitIntent' }),
        relay.request({ type: 'SR_DR_STATUS' }).catch(() => null),
      ]);
      if (disposed) return;
      shots = Array.isArray(listed) ? listed : [];

      const otherTabHoldsLease = !!(drStatus && drStatus.leaseActive && drStatus.ownerId && drStatus.ownerId !== ownerId);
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
            await relay.storeRpc('updateShotState', { shotId, state: 'unknown_result' });
            await relay.storeRpc('appendJournal', {
              shotId,
              attempt: Number.isInteger(intentMeta?.attempt) ? intentMeta.attempt : 1,
              phase: SUBMIT_INTENT_INTERRUPTED_CODE,
              atWallMs: clock.nowWall(),
              detail: { recovered: true },
            });
          }
          await relay.storeRpc('setMeta', { key: 'submitIntent', value: null });
          const refreshed = await relay.storeRpc('listShots', { sort: 'deadline' });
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
    } catch {
      // Relay might not be mounted in isolated mock pages; stay quiet.
    }
  }

  async function resolveUnknownShot(shotId, resolution) {
    if (busy) return;
    busy = true;
    render();
    try {
      if (resolution === 'submitted') {
        await relay.storeRpc('updateShotState', {
          shotId,
          state: 'submitted',
          sttemntNo: 'USER_CONFIRMED',
        });
        await relay.storeRpc('appendJournal', {
          shotId,
          attempt: 1,
          phase: 'UNKNOWN_RESOLVED_SUBMITTED',
          atWallMs: clock.nowWall(),
        });
      } else {
        await relay.storeRpc('updateShotState', {
          shotId,
          state: 'queued',
        });
        await relay.storeRpc('appendJournal', {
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
      const listed = await relay.storeRpc('listShots', { sort: 'deadline' });
      shots = Array.isArray(listed) ? listed : [];
      unknownShot = shots.find(item => item.state === 'unknown_result') || null;
      if (!unknownShot) {
        setStatus('info', '확인이 완료되었습니다', '보내기 시작 버튼을 눌러 남은 신고를 진행할 수 있습니다.');
      }
    } catch {
      setStatus('error', '상태를 저장하지 못했습니다', '잠시 후 다시 시도해 주세요.');
    } finally {
      busy = false;
      render();
    }
  }

  async function readShotFiles(shot) {
    const attachments = Array.isArray(shot?.attachments) ? shot.attachments : [];
    if (attachments.length === 0) {
      const error = new Error('SOURCE_LOST');
      error.code = 'SOURCE_LOST';
      throw error;
    }
    const files = [];
    for (const att of attachments) {
      const hasBinary = await relay.storeRpc('hasBlobBinary', { blobId: att.blobId });
      if (!hasBinary) {
        const error = new Error('SOURCE_LOST');
        error.code = 'SOURCE_LOST';
        throw error;
      }
      const chunks = [];
      let totalBytes = 0;
      for (let index = 0; ; index += 1) {
        const chunk = await relay.request({ type: 'SR_DR_BLOB_READ_CHUNK', blobId: att.blobId, index });
        if (!chunk) break;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        chunks.push(bytes);
        totalBytes += bytes.byteLength;
      }
      if (totalBytes === 0 || (Number.isFinite(att.bytes) && att.bytes > 0 && totalBytes !== att.bytes)) {
        const error = new Error('SOURCE_LOST');
        error.code = 'SOURCE_LOST';
        throw error;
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
    try {
      await callBridge('OBSERVE_STOP', {});
    } catch {
      // Best-effort observer cleanup.
    }
    const targetShot = findShot(shotId) || activeShot;
    if (targetShot && targetShot.state !== 'submitted' && targetShot.state !== 'deleted') {
      await relay.storeRpc('updateShotState', { shotId: targetShot.shotId, state: 'unknown_result' }).catch(() => {});
      await relay.storeRpc('appendJournal', {
        shotId: targetShot.shotId,
        attempt,
        phase: SUBMIT_INTENT_INTERRUPTED_CODE,
        atWallMs: clock.nowWall(),
        detail: detail ? { reason: detail } : { interrupted: true },
      }).catch(() => {});
      targetShot.state = 'unknown_result';
      unknownShot = targetShot;
    }
    await relay.storeRpc('setMeta', { key: 'submitIntent', value: null }).catch(() => {});
    if (machine) {
      machine.step({ event: 'INTERRUPT', monoMs: clock.nowMono(), wallMs: clock.nowWall() });
    }
    await releaseCurrentLease();
    const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE, detail);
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
    try {
      await callBridge('OBSERVE_STOP', {});
    } catch {
      // Best-effort observer cleanup.
    }
    if (machine) {
      machine.step({ event: 'PAUSE', reason, monoMs: clock.nowMono(), wallMs: clock.nowWall() });
    }
    await releaseCurrentLease();
    const desc = describePauseReason(reason, detail);
    setStatus('error', desc.title, desc.body);
  }

  async function prepareAndVerifyShot(shot) {
    if (hasVisibleCaptcha()) {
      return { ok: false, reason: 'CAPTCHA_REQUIRED' };
    }
    const queried = await callBridge('QUERY_STATE', {});
    if (!queried || !queried.ok) {
      return { ok: false, reason: 'FORM_CHANGED' };
    }
    if (queried.loggedIn === false) {
      return { ok: false, reason: 'SESSION_LOST' };
    }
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
      } catch {
        await relay.storeRpc('updateShotState', { shotId: shot.shotId, state: 'source_lost' }).catch(() => {});
        return { ok: false, reason: 'SOURCE_LOST' };
      }

      const injected = await callBridge('INJECT_FILES', { files });
      if (!injected || !injected.ok || (Number(injected.filteredCount) > 0)) {
        return { ok: false, reason: 'SUBMIT_ERROR', detail: injected?.errorCode || 'FILE_REJECTED' };
      }
    } else if (existingFileCount !== expectedCount) {
      return { ok: false, reason: 'VERIFY_FAILED', detail: 'EXISTING_FILES_MISMATCH' };
    }

    const tEventMs = readShotEventTimeMs(shot);
    const dt = formatKstDateTime(tEventMs);
    if (!dt) {
      return { ok: false, reason: 'VERIFY_FAILED', detail: '발생 시각 정보 없음' };
    }
    const dtRes = await callBridge('APPLY_DATETIME', dt);
    if (!dtRes || !dtRes.ok) {
      return { ok: false, reason: 'VERIFY_FAILED', detail: dtRes?.errorCode };
    }

    const coords = readShotCoords(shot);
    if (coords.lat !== null && coords.lon !== null) {
      const locRes = await callBridge('APPLY_LOCATION', {
        lat: coords.lat,
        lon: coords.lon,
        skipIfSiteAlreadySet: false,
      });
      if (!locRes || !locRes.ok) {
        return { ok: false, reason: 'VERIFY_FAILED', detail: locRes?.errorCode };
      }
    }

    const plate = readShotPlate(shot);
    if (plate) {
      const vehRes = await callBridge('APPLY_VEHICLE', { plate });
      if (!vehRes || !vehRes.ok) {
        return { ok: false, reason: 'VERIFY_FAILED', detail: vehRes?.errorCode };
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
      return { ok: false, reason: 'VERIFY_FAILED', detail: repRes?.errorCode };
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
      return { ok: false, reason: 'VERIFY_FAILED', detail: verifyRes?.errorCode };
    }

    return { ok: true };
  }

  async function executeShot(shotId) {
    if (busy || disposed) return;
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
    activeShot = shot;
    lastPrepareShotId = shotId;
    const plate = readShotPlate(shot);
    setStatus('info', '신고서를 채우고 확인하는 중…', plate ? `차량번호 ${plate} 신고 내용을 입력하고 있습니다.` : '신고 내용을 입력하고 있습니다.');

    try {
      const prepared = await prepareAndVerifyShot(shot);
      if (!prepared.ok) {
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
        await pauseCurrentRun('FORM_CHANGED', obsRes?.errorCode);
        return;
      }

      // Record SUBMIT_INTENT checkpoint to durable storage before triggering portal submission.
      const attempt = (attemptCounts.get(shotId) || 0) + 1;
      attemptCounts.set(shotId, attempt);
      const nowWallMs = clock.nowWall();
      submitIntentRecorded = true;
      await relay.storeRpc('updateShotState', { shotId, state: 'submitting' });
      await relay.storeRpc('appendJournal', {
        shotId,
        attempt,
        phase: 'SUBMIT_INTENT',
        atWallMs: nowWallMs,
        detail: { mode, fencingToken: activeLease?.fencingToken ?? null, plate },
      });
      await relay.storeRpc('setMeta', {
        key: 'submitIntent',
        value: {
          shotId,
          attempt,
          atWallMs: nowWallMs,
          ownerId,
          fencingToken: activeLease?.fencingToken ?? null,
        },
      });
      shot.state = 'submitting';

      if (mode === 'auto') {
        setStatus('info', '신고를 접수하는 중…', plate ? `차량번호 ${plate} 접수 결과를 기다리고 있습니다.` : '접수 결과를 기다리고 있습니다.');
      }

      const submitRes = await callBridge('SUBMIT', { mode });
      if (!submitRes || !submitRes.ok) {
        const currentPhase = machine ? machine.getState().phase : null;
        if (currentPhase === 'firing') {
          const errorCode = submitRes?.errorCode || 'BRIDGE_ERROR';
          if (PRE_SUBMIT_SAFE_ERRORS.has(errorCode)) {
            submitIntentRecorded = false;
            await relay.storeRpc('setMeta', { key: 'submitIntent', value: null }).catch(() => {});
            await relay.storeRpc('updateShotState', { shotId, state: 'paused' }).catch(() => {});
            shot.state = 'paused';
            const reason = errorCode === 'TIMEZONE_NOT_KST'
              ? 'TIMEZONE_NOT_KST'
              : (submitRes?.pauseReason || 'SUBMIT_ERROR');
            stopTimers();
            pendingSemiAutoPrepare = false;
            await callBridge('OBSERVE_STOP', {}).catch(() => {});
            machine.step({ event: 'PAUSE', reason, monoMs: clock.nowMono(), wallMs: clock.nowWall() });
            await releaseCurrentLease();
            const desc = describePauseReason(reason, errorCode);
            setStatus('error', desc.title, desc.body);
          } else {
            // Uncertain outcome (e.g. BRIDGE_TIMEOUT, BRIDGE_ERROR, FN_GO_NEXT_FAILED):
            // never clear into resumable paused state without explicit user verification.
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
    } catch {
      await pauseCurrentRun('SUBMIT_ERROR');
    } finally {
      busy = false;
      render();
    }
  }

  async function handlePortalEvent(evt) {
    if (disposed || !evt || typeof evt.event !== 'string') return;
    if (!machine) return;
    const mState = machine.getState();
    if (mState.phase !== 'firing' || !mState.activeShotId) return;

    const shotId = mState.activeShotId;
    const shot = findShot(shotId);
    const attempt = attemptCounts.get(shotId) || 1;
    const nowMonoMs = clock.nowMono();
    const nowWallMs = clock.nowWall();

    if (evt.event === 'DIALOG') {
      await relay.storeRpc('appendJournal', {
        shotId,
        attempt,
        phase: 'DIALOG',
        atWallMs: nowWallMs,
        detail: { action: evt.action || null, kind: evt.dialog?.kind || null },
      }).catch(() => {});
      return;
    }

    if (evt.event === 'SUBMIT_SUCCESS') {
      submitIntentRecorded = false;
      const sttemntNo = String(evt.sttemntNo || '').trim();
      // Synchronously advance state machine before awaiting async I/O to block duplicate portal events.
      const transition = machine.step({
        event: 'PORTAL_RESULT',
        kind: 'SUBMIT_SUCCESS',
        sttemntNo,
        monoMs: nowMonoMs,
        wallMs: nowWallMs,
      });

      await relay.storeRpc('setMeta', { key: 'submitIntent', value: null }).catch(() => {});
      await relay.storeRpc('updateShotState', {
        shotId,
        state: 'submitted',
        sttemntNo,
      }).catch(() => {});
      await relay.storeRpc('appendJournal', {
        shotId,
        attempt,
        phase: 'SUBMIT_SUCCESS',
        atWallMs: nowWallMs,
        detail: { sttemntNo },
      }).catch(() => {});
      await relay.storeRpc('setMeta', {
        key: 'cooldownUntilWallMs',
        value: nowWallMs + COOLDOWN_MS,
      }).catch(() => {});
      if (shot) {
        shot.state = 'submitted';
        shot.sttemntNo = sttemntNo;
      }
      submittedCount += 1;
      triggerCacheInvalidation(shot, sttemntNo);

      const listed = await relay.storeRpc('listShots', { sort: 'deadline' }).catch(() => null);
      if (Array.isArray(listed)) shots = listed;

      if (transition.action === 'COMPLETED') {
        stopTimers();
        pendingSemiAutoPrepare = false;
        activeShot = null;
        await callBridge('OBSERVE_STOP', {}).catch(() => {});
        await releaseCurrentLease();
        setStatus('ok', `보낼 신고 ${submittedCount}건을 모두 접수했습니다`, sttemntNo ? `마지막 접수번호: ${sttemntNo}` : '모든 신고 접수가 완료되었습니다.');
        return;
      }

      if (transition.action === 'WAIT_COOLDOWN') {
        cooldownRemainingMs = COOLDOWN_MS;
        pendingSemiAutoPrepare = mode === 'semi';
        await callBridge('OBSERVE_STOP', {}).catch(() => {});
        await callBridge('CONTINUE', {}).catch(() => {});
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

      await relay.storeRpc('setMeta', { key: 'submitIntent', value: null }).catch(() => {});
      await relay.storeRpc('appendJournal', {
        shotId,
        attempt,
        phase: 'SUBMIT_COOLDOWN',
        atWallMs: nowWallMs,
        detail: { reason: evt.reason || null },
      }).catch(() => {});

      if (transition.action === 'SCHEDULE_COOLDOWN_RETRY') {
        cooldownRemainingMs = COOLDOWN_MS;
        if (shot) shot.state = 'queued';
        await relay.storeRpc('updateShotState', { shotId, state: 'queued' }).catch(() => {});
        await relay.storeRpc('setMeta', {
          key: 'cooldownUntilWallMs',
          value: nowWallMs + COOLDOWN_MS,
        }).catch(() => {});
        await callBridge('OBSERVE_STOP', {}).catch(() => {});
        const desc = describePauseReason('SUBMIT_COOLDOWN');
        setStatus('warn', desc.title, desc.body);
        return;
      }

      if (shot) shot.state = 'paused';
      await relay.storeRpc('updateShotState', { shotId, state: 'paused' }).catch(() => {});
      stopTimers();
      await callBridge('OBSERVE_STOP', {}).catch(() => {});
      await releaseCurrentLease();
      const desc = describePauseReason(transition.reason || 'COOLDOWN_RETRY_EXHAUSTED');
      setStatus('error', desc.title, desc.body);
      return;
    }

    const pauseKind = evt.event;
    submitIntentRecorded = false;
    machine.step({
      event: 'PORTAL_RESULT',
      kind: pauseKind,
      monoMs: nowMonoMs,
      wallMs: nowWallMs,
    });
    await relay.storeRpc('setMeta', { key: 'submitIntent', value: null }).catch(() => {});
    await relay.storeRpc('updateShotState', { shotId, state: 'paused' }).catch(() => {});
    await relay.storeRpc('appendJournal', {
      shotId,
      attempt,
      phase: pauseKind,
      atWallMs: nowWallMs,
      detail: { reason: evt.reason || null, dialog: evt.dialog || null },
    }).catch(() => {});
    if (shot) shot.state = 'paused';

    stopTimers();
    await callBridge('OBSERVE_STOP', {}).catch(() => {});
    await releaseCurrentLease();
    const desc = describePauseReason(pauseKind, evt.dialog?.text || null);
    setStatus('error', desc.title, desc.body);
  }

  async function onTick() {
    if (disposed || !machine || busy) return;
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
    if (busy) return;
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
    if (busy) return;
    await refreshQueue();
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

    const leaseRes = await relay.request({ type: 'SR_DR_LEASE_ACQUIRE', ownerId }).catch(() => null);
    if (!leaseRes || !leaseRes.acquired) {
      const desc = describePauseReason('LEASE_HELD');
      setStatus('error', desc.title, desc.body);
      return;
    }
    activeLease = leaseRes.lease;

    const storedCooldownWall = await relay.storeRpc('getMeta', { key: 'cooldownUntilWallMs' }).catch(() => null);
    const nowMonoMs = clock.nowMono();
    const nowWallMs = clock.nowWall();
    const initialCooldownUntilWallMs = Number.isFinite(storedCooldownWall) && storedCooldownWall > nowWallMs
      ? storedCooldownWall
      : null;

    submittedCount = 0;
    totalRunCount = targets.length;
    pendingSemiAutoPrepare = false;
    submitIntentRecorded = false;
    machine = createFireMachine({
      mode,
      shotIds: targets.map(item => item.shotId),
      cooldownMs: COOLDOWN_MS,
      initialMonoMs: nowMonoMs,
      initialWallMs: nowWallMs,
      initialCooldownUntilWallMs,
    });
    startTimers();

    const started = machine.step({ event: 'START', monoMs: nowMonoMs, wallMs: nowWallMs });
    if (started.action === 'FIRE' && started.shotId) {
      await executeShot(started.shotId);
    } else if (started.action === 'WAIT_COOLDOWN') {
      cooldownRemainingMs = started.remainingMs || COOLDOWN_MS;
      pendingSemiAutoPrepare = mode === 'semi';
      setStatus('warn', '직전 접수 후 대기 시간이 남아 있습니다', `다음 신고까지 ${Math.max(1, Math.ceil(cooldownRemainingMs / 1000))}초 기다린 뒤 시작합니다.`);
    }
  }

  async function handleResumeClick() {
    if (busy) return;
    if (unknownShot) {
      const desc = describePauseReason(SUBMIT_INTENT_INTERRUPTED_CODE);
      setStatus('error', desc.title, desc.body);
      return;
    }
    const leaseRes = await relay.request({ type: 'SR_DR_LEASE_ACQUIRE', ownerId }).catch(() => null);
    if (!leaseRes || !leaseRes.acquired) {
      const desc = describePauseReason('LEASE_HELD');
      setStatus('error', desc.title, desc.body);
      return;
    }
    activeLease = leaseRes.lease;
    startTimers();
    if (!machine) {
      await beginRun();
      return;
    }
    const resumed = machine.step({ event: 'RESUME', monoMs: clock.nowMono(), wallMs: clock.nowWall() });
    if (resumed.action === 'FIRE' && resumed.shotId) {
      await executeShot(resumed.shotId);
    } else if (resumed.action === 'WAIT_COOLDOWN') {
      cooldownRemainingMs = resumed.remainingMs || COOLDOWN_MS;
      pendingSemiAutoPrepare = mode === 'semi';
      setStatus(
        'warn',
        '직전 접수 후 대기 시간이 남아 있습니다',
        `다음 신고까지 ${Math.max(1, Math.ceil(cooldownRemainingMs / 1000))}초 기다린 뒤 이어서 진행합니다.`,
      );
    } else {
      await beginRun();
    }
  }

  const unsubscribeEvents = typeof onBridgeEvent === 'function'
    ? onBridgeEvent(evt => {
      eventQueue = eventQueue.then(() => handlePortalEvent(evt)).catch(() => {});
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
      relay.postImmediate({ type: 'SR_DR_LEASE_RELEASE', ownerId });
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
      lastPrepareShotId,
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
      void releaseCurrentLease();
      relay.dispose();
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
