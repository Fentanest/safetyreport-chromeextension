import { createClient } from '@supabase/supabase-js';
import { buildRequest, classifyError, retryAfterSeconds, projectCloudDto } from './myReportsClient.js';
import { migrateFromSelfhost } from './migration.js';
import { createDirectReportStore, createIndexedDbDriver, createHybridBinaryBackend } from './directReport/store.js';
import { verifyLeaseOwnership } from './directReport/lease.js';

const SW_BOOT_SESSION_ID = globalThis.crypto?.randomUUID
  ? `sw-${globalThis.crypto.randomUUID()}`
  : `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const swMonoNowMs = () => Math.floor(
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now(),
);

const SUPABASE_URL = __SUPABASE_URL__;
const PUBLISHABLE_KEY = __SUPABASE_KEY__;
const configured = Boolean(SUPABASE_URL && PUBLISHABLE_KEY);
const AUTH_KEY = configured ? `sb-${new URL(SUPABASE_URL).hostname.split('.')[0]}-auth-token` : null;
const CACHE_TTL = 60_000;
// STATUS is shown instantly from this durable cache; the live check below only
// refreshes it in the background (account change, prior failure, or elapsed TTL).
const STATUS_TTL_OK = 5 * 60_000;
const STATUS_TTL_ERROR = 30_000;
const cache = new Map();
const inflight = new Map();
const activeControllers = new Set();
let generation = 0;
let backendGeneration = 0;
let clientGeneration = -1;
let loginFlight = null;
let refreshFlight = null;
let blockedUntil = 0;
let statusCache = null; // { identity, result, at } — survives worker restarts via srStatusCache
let statusFlight = null;
let client;
let initialized = false;

const storage = {
  getItem: async key => (await chrome.storage.local.get(key))[key] ?? null,
  setItem: async (key, value) => { await chrome.storage.local.set({ [key]: value }); },
  removeItem: async key => { await chrome.storage.local.remove(key); },
};

const ready = (async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  // 1.3.0 removed the PC (selfhost) backend: stop its leftovers before anything else runs.
  // A failure leaves the migration unrecorded so the next worker start retries it; cloud still starts.
  await migrateFromSelfhost(chrome).catch(() => {});
  const { srStatusCache } = await chrome.storage.local.get('srStatusCache');
  // A worker restart must not force a fresh network check: restore the last known status so
  // the popup/options can show it immediately. Legacy real-name caches are scrubbed on restore.
  if (srStatusCache && typeof srStatusCache === 'object' && String(srStatusCache.identity).startsWith('cloud:')) {
    const raw = srStatusCache.result;
    const result = sanitizeStatusResult(raw, srStatusCache.identity);
    const hadName = Boolean(raw && typeof raw === 'object' && Object.hasOwn(raw, 'name'));
    statusCache = { ...srStatusCache, result };
    if (hadName || JSON.stringify(raw) !== JSON.stringify(result)) {
      await chrome.storage.local.set({ srStatusCache: statusCache });
    }
  }
  initialized = true;
  clearCache(true, 'WORKER_RESTARTED');
})();

function cloudClient() {
  if (!configured) throw new Error('NOT_CONFIGURED');
  if (client && clientGeneration === backendGeneration) return client;
  const owner = backendGeneration;
  const ownedStorage = {
    getItem: storage.getItem,
    setItem: async (key, value) => { if (owner === backendGeneration) await storage.setItem(key, value); },
    removeItem: async key => { if (owner === backendGeneration) await storage.removeItem(key); },
  };
  client = createClient(SUPABASE_URL, PUBLISHABLE_KEY, {
    global: { fetch: (url, options) => {
      // SDK refresh retries belong to the client that started them, even after
      // an account change. Old retries never send packets.
      if (owner !== backendGeneration) throw new Error('STALE_SESSION');
      return cloudFetch(url, options);
    } },
    auth: { flowType: 'pkce', storage: ownedStorage, storageKey: AUTH_KEY, persistSession: true,
      autoRefreshToken: false, detectSessionInUrl: false },
  });
  clientGeneration = owner;
  return client;
}
async function cloudFetch(url, options = {}) {
  const epoch = generation, controller = new AbortController();
  activeControllers.add(controller);
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timeout = setTimeout(abort, 20_000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (epoch !== generation) throw new Error('STALE_SESSION');
    return response;
  } finally { clearTimeout(timeout); activeControllers.delete(controller); options.signal?.removeEventListener('abort', abort); }
}
function sessionIdentity(value) {
  try { return (typeof value === 'string' ? JSON.parse(value) : value)?.user?.id || null; }
  catch { return null; }
}
function clearCache(notify = true, type = 'AUTH_CHANGED') {
  generation += 1; if (notify) backendGeneration += 1;
  cache.clear(); inflight.clear(); blockedUntil = 0;
  for (const controller of activeControllers) controller.abort();
  activeControllers.clear();
  chrome.action.setBadgeText({ text: '' });
  if (notify) chrome.runtime.sendMessage({ type }).catch(() => {});
  const tabType = notify ? type : 'DATA_INVALIDATED';
  chrome.tabs.query({}).then(tabs => {
    for (const tab of tabs) if (tab.id !== undefined)
      chrome.tabs.sendMessage(tab.id, { type: tabType }).catch(() => {});
  }).catch(() => {});
}

async function currentSession() {
  await ready;
  if (!configured) throw new Error('NOT_CONFIGURED');
  const epoch = generation;
  const authClient = cloudClient();
  const { data, error } = await authClient.auth.getSession();
  if (generation !== epoch) throw new Error('STALE_SESSION');
  if (error) throw new Error('AUTH_REQUIRED');
  let session = data.session;
  if (!session) throw new Error('AUTH_REQUIRED');
  if (session.expires_at && session.expires_at * 1000 < Date.now() + 30_000) {
    refreshFlight ??= cloudClient().auth.refreshSession().finally(() => { refreshFlight = null; });
    const refreshed = await refreshFlight;
    if (generation !== epoch) throw new Error('STALE_SESSION');
    if (refreshed.error || !refreshed.data.session) throw new Error('AUTH_REQUIRED');
    session = refreshed.data.session;
  }
  if (generation !== epoch) throw new Error('STALE_SESSION');
  return session;
}

// An account change must invalidate the cache on its own, without waiting for the TTL:
// the identity is read straight from storage (no network).
async function statusIdentity() {
  if (!configured) return 'cloud:unconfigured';
  const stored = (await chrome.storage.local.get(AUTH_KEY))[AUTH_KEY];
  return 'cloud:' + (sessionIdentity(stored) || 'anonymous');
}
async function computeStatus() {
  try {
    const session = await currentSession();
    return { connected: true, signedIn: true, error: null,
      userId: typeof session.user?.id === 'string' && session.user.id ? session.user.id : null };
  } catch (error) {
    return { connected: false, signedIn: false, error: error.message === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : null, userId: null };
  }
}
// The status DTO never carries the Kakao real name. When restoring a legacy cache, fill the
// account UUID from the cloud identity when it names a real account.
function sanitizeStatusResult(result, identity) {
  const clean = {
    connected: result?.connected === true,
    signedIn: result?.signedIn === true,
    error: typeof result?.error === 'string' ? result.error : null,
    userId: typeof result?.userId === 'string' && result.userId ? result.userId : null,
  };
  if (!clean.signedIn) {
    clean.userId = null;
    return clean;
  }
  if (!clean.userId && typeof identity === 'string' && identity.startsWith('cloud:')) {
    const id = identity.slice('cloud:'.length);
    if (id && id !== 'anonymous' && id !== 'unconfigured') clean.userId = id;
  }
  return clean;
}
function sameStatusResult(a, b) {
  if (!a || !b) return a === b;
  return a.connected === b.connected && a.error === b.error &&
    a.signedIn === b.signedIn && a.userId === b.userId;
}
// The actual live check (session read). Concurrent calls for the same
// identity and generation share one flight; invalidated requests cannot be reused.
function refreshStatus(identity) {
  const epoch = generation;
  if (statusFlight?.identity === identity && statusFlight.epoch === epoch) return statusFlight.promise;
  const promise = (async () => {
    const result = sanitizeStatusResult(await computeStatus(), identity);
    if (epoch !== generation) return result;
    const changed = !sameStatusResult(statusCache?.result, result);
    statusCache = { identity, result, at: Date.now() };
    await chrome.storage.local.set({ srStatusCache: statusCache });
    if (changed) chrome.runtime.sendMessage({ type: 'STATUS_CHANGED' }).catch(() => {});
    return result;
  })().finally(() => { if (statusFlight?.promise === promise) statusFlight = null; });
  statusFlight = { identity, epoch, promise };
  return promise;
}
// Popup/options show this instantly; a live check only runs when there is no cached
// value yet, the caller explicitly asks for one (manual refresh), or it is stale/failed.
async function status(message = {}) {
  await ready;
  const identity = await statusIdentity();
  if (message.fresh) return refreshStatus(identity);
  const cached = statusCache?.identity === identity ? statusCache : null;
  if (!cached) return refreshStatus(identity);
  const ttl = cached.result.connected ? STATUS_TTL_OK : STATUS_TTL_ERROR;
  if (Date.now() - cached.at >= ttl) refreshStatus(identity).catch(() => {});
  return cached.result;
}

async function login() {
  if (loginFlight) return loginFlight;
  loginFlight = (async () => {
    await ready;
    const epoch = generation;
    if (!configured) throw new Error('NOT_CONFIGURED');
    const redirectTo = chrome.identity.getRedirectURL('supabase-auth');
    const issuedAt = Date.now();
    const { data, error } = await cloudClient().auth.signInWithOAuth({ provider: 'kakao',
      options: { redirectTo, skipBrowserRedirect: true } });
    if (error || !data?.url) throw new Error('LOGIN_START_FAILED');
    await chrome.storage.session.set({ srAuthFlow: { redirectTo, issuedAt } });
    try {
      const callback = await chrome.identity.launchWebAuthFlow({ url: data.url, interactive: true });
      if (!callback || Date.now() - issuedAt > 10 * 60_000) throw new Error('LOGIN_EXPIRED');
      const expected = new URL(redirectTo);
      const received = new URL(callback);
      if (received.protocol !== expected.protocol || received.host !== expected.host ||
          received.pathname !== expected.pathname || received.hash || received.searchParams.has('error')) {
        throw new Error('LOGIN_CALLBACK_INVALID');
      }
      const code = received.searchParams.get('code');
      if (!code || !/^[A-Za-z0-9_-]{8,2048}$/.test(code)) throw new Error('LOGIN_CALLBACK_INVALID');
      const flow = (await chrome.storage.session.get('srAuthFlow')).srAuthFlow;
      if (!flow || flow.redirectTo !== redirectTo || flow.issuedAt !== issuedAt) throw new Error('LOGIN_CALLBACK_INVALID');
      if (epoch !== generation) throw new Error('STALE_SESSION');
      const exchanged = await cloudClient().auth.exchangeCodeForSession(code);
      if (exchanged.error || !exchanged.data.session) throw new Error('LOGIN_EXCHANGE_FAILED');
      const persisted = (await chrome.storage.local.get(AUTH_KEY))[AUTH_KEY];
      const savedSession = typeof persisted === 'string' ? JSON.parse(persisted) : persisted;
      if (savedSession?.access_token !== exchanged.data.session.access_token) throw new Error('STALE_SESSION');
      clearCache();
      statusCache = null;
      return status();
    } finally {
      await chrome.storage.session.remove('srAuthFlow');
    }
  })().finally(() => { loginFlight = null; });
  return loginFlight;
}

async function logout() {
  await ready;
  clearCache();
  statusCache = null;
  if (configured) {
    const previous = (await chrome.storage.local.get(AUTH_KEY))[AUTH_KEY];
    const result = await cloudClient().auth.signOut({ scope: 'local' });
    // Explicit logout must remove the local session even when the server is offline.
    const current = (await chrome.storage.local.get(AUTH_KEY))[AUTH_KEY];
    if (result?.error && sessionIdentity(current) === sessionIdentity(previous)) {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter(key => key === AUTH_KEY || key.startsWith(AUTH_KEY + '-')));
    }
  }
  await chrome.storage.session.remove('srAuthFlow');
  return { signedIn: false };
}

async function reports(mode, message) {
  await ready;
  const epoch = generation;
  const { route, body } = buildRequest(mode, message);
  if (Date.now() < blockedUntil) throw new Error('RATE_LIMITED');
  const session = await currentSession();
  if (epoch !== generation) throw new Error('STALE_SESSION');
  const key = JSON.stringify(['cloud', SUPABASE_URL, session.user.id, route, body]);
  if (message.fresh === true) cache.delete(key);
  const saved = cache.get(key);
  if (saved && Date.now() - saved.at < CACHE_TTL) return saved.value;
  if (inflight.has(key)) return inflight.get(key);
  const controller = new AbortController();
  activeControllers.add(controller);
  const request = (async () => {
    const send = (token, requestBody = body) => { if (epoch !== generation) throw new Error('STALE_SESSION'); return cloudFetch(`${SUPABASE_URL}/functions/v1/my-reports/${route}`, {
      method: 'POST', cache: 'no-store', signal: controller.signal,
      headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json' }, body: JSON.stringify(requestBody),
    }); };
    const read = async response => { try { return await response.json(); } catch { return null; } };
    let token = session.access_token;
    let response = await send(token);
    let payload = response.ok ? null : await read(response);
    if (response.status === 401 && classifyError(401, payload).refresh) {
      if (generation !== epoch) throw new Error('STALE_SESSION');
      refreshFlight ??= cloudClient().auth.refreshSession().finally(() => { refreshFlight = null; });
      const refreshed = await refreshFlight;
      if (generation !== epoch) throw new Error('STALE_SESSION');
      if (refreshed.error || !refreshed.data.session) { clearCache(false); statusCache = null; throw new Error('AUTH_REQUIRED'); }
      token = refreshed.data.session.access_token;
      response = await send(token);
      payload = response.ok ? null : await read(response);
    }
    // Older v1.3.0 servers reply 400 INVALID_REQUEST to include_active/status_scope on a first page.
    // Retry once without the new fields; an explicit active-only scope must keep failing rather than
    // silently returning completed reports instead.
    if (!response.ok && response.status === 400 && payload?.error?.code === 'INVALID_REQUEST' &&
        body.include_active === true && body.cursor === null && body.status_scope !== 'active') {
      const legacyBody = { ...body };
      delete legacyBody.include_active;
      delete legacyBody.status_scope;
      response = await send(token, legacyBody);
      payload = response.ok ? null : await read(response);
    }
    if (generation !== epoch) throw new Error('STALE_SESSION');
    if (!response.ok) {
      if (response.status === 400 && payload?.error?.code === 'QUERY_LENGTH' && body.kind === 'vehicle' && [...body.query].length < 6) {
        throw new Error('CLOUD_SHORT_VEHICLE_UNSUPPORTED');
      }
      const failure = classifyError(response.status, payload);
      if (failure.clear) clearCache(false);
      else if (failure.restart) cache.clear();
      if (failure.code === 'RATE_LIMITED') blockedUntil = Date.now() + retryAfterSeconds(response.headers.get('retry-after')) * 1000;
      throw new Error(failure.code);
    }
    const value = projectCloudDto(await read(response), route);
    if (!value || value.contract !== 'my-reports-v1' || value.route !== route) throw new Error('REQUEST_FAILED');
    if (generation !== epoch) throw new Error('STALE_SESSION');
    cache.set(key, { at: Date.now(), value });
    while (cache.size > 50) cache.delete(cache.keys().next().value);
    return value;
  })().finally(() => { if (inflight.get(key) === request) inflight.delete(key); activeControllers.delete(controller); });
  inflight.set(key, request);
  return request;
}

const ERROR_CODES = new Set(['NOT_CONFIGURED','CLOUD_SHORT_VEHICLE_UNSUPPORTED','AUTH_REQUIRED','ACCESS_DENIED','RATE_LIMITED','UNAVAILABLE','REQUEST_FAILED',
  'DATASET_CHANGED','NUMBERS_LIMIT_EXCEEDED','INVALID_QUERY','STALE_SESSION','FORBIDDEN','FORBIDDEN_METHOD','UNKNOWN_MESSAGE',
  'LOGIN_START_FAILED','LOGIN_EXPIRED','LOGIN_CALLBACK_INVALID','LOGIN_EXCHANGE_FAILED',
  'INVALID_ARGUMENT','BLOB_NOT_FOUND','BLOB_NOT_READY','BLOB_ALREADY_READY','BLOB_INCOMPLETE',
  'SHOT_NOT_FOUND','SHOT_PROTECTED','SHOT_NOT_QUEUED','PAYLOAD_TOO_LARGE','UNSUPPORTED_MEDIA_TYPE',
  'STORAGE_QUOTA_EXCEEDED','LEASE_LOST','INVALID_BLOB','INVALID_SHOT','INVALID_ATTACHMENT',
  'INVALID_JOURNAL','INVALID_LEASE','STORE_UNAVAILABLE']);
const safeError = error => ERROR_CODES.has(error?.message) ? error.message : 'REQUEST_FAILED';
function senderRole(sender) {
  if (sender?.id !== chrome.runtime.id) return null;
  if (sender.url === chrome.runtime.getURL('popup.html') || sender.url === chrome.runtime.getURL('options.html')) return 'trusted';
  if (sender.url === chrome.runtime.getURL('relay.html')) return 'relay';
  // The real site serves identical content on the bare host too (no redirect either way).
  if (sender.frameId === 0 && /^https?:\/\/(?:www\.)?safetyreport\.go\.kr\//.test(sender.url || '')) return 'content';
  return null;
}
function isHttpsPortalSender(sender) {
  return sender?.id === chrome.runtime.id
    && sender.frameId === 0
    && /^https:\/\/(?:www\.)?safetyreport\.go\.kr\//.test(sender.url || '');
}

const DR_LEASE_KEY = 'srDrPortalLease';
const DR_LEASE_SEQ_KEY = 'srDrPortalLeaseSeq';
const DR_LEASE_TTL_MS = 90_000;
const STUDIO_URL = 'https://safemap.worklazy.net/studio';
const PORTAL_REPORT_URL = 'https://www.safetyreport.go.kr/#safereport/safereport3';
const RELAY_DR_STORE_METHODS = new Set([
  'beginBlobWrite', 'commitBlobWrite', 'abortBlobWrite',
  'saveShotGroup', 'deleteQueuedShot', 'reorderQueuedShots',
]);
const PORTAL_DR_STORE_METHODS = new Set([
  'runStartupCleanup', 'readBlobChunk', 'getBlobMeta', 'hasBlobBinary',
  'listShots', 'getShot', 'updateShotState', 'deleteShot',
  'deleteQueuedShot', 'reorderQueuedShots', 'appendJournal', 'listJournal',
  'getMeta', 'setMeta', 'getStatusSummary',
]);
const DR_STORE_METHODS = new Set([
  'runStartupCleanup', 'beginBlobWrite', 'writeBlobChunk', 'commitBlobWrite', 'abortBlobWrite',
  'readBlobChunk', 'getBlobMeta', 'hasBlobBinary', 'saveShotGroup', 'listShots', 'getShot',
  'updateShotState', 'deleteShot', 'deleteQueuedShot', 'reorderQueuedShots',
  'appendJournal', 'listJournal', 'getMeta', 'setMeta', 'getStatusSummary',
]);
let drLeaseQueue = Promise.resolve();
let drStorePromise = null;

function withDrLeaseQueue(task) {
  const run = drLeaseQueue.then(task, task);
  drLeaseQueue = run.then(() => {}, () => {});
  return run;
}

function readStoredDrLease() {
  return chrome.storage.session.get(DR_LEASE_KEY).then(value => value[DR_LEASE_KEY] || null);
}

function acquireDrLease(message, sender, role) {
  return withDrLeaseQueue(async () => {
    const nowMs = Date.now();
    const sessionValues = await chrome.storage.session.get([DR_LEASE_KEY, DR_LEASE_SEQ_KEY]);
    const stored = sessionValues[DR_LEASE_KEY] || null;
    const lastToken = Math.max(
      Number.isInteger(stored?.fencingToken) ? stored.fencingToken : 0,
      Number.isInteger(sessionValues[DR_LEASE_SEQ_KEY]) ? sessionValues[DR_LEASE_SEQ_KEY] : 0,
    );
    const ownerId = typeof message.ownerId === 'string' && message.ownerId ? message.ownerId : null;
    if (!ownerId) throw new Error('INVALID_ARGUMENT');
    const hasExpectedToken = message.expectedFencingToken !== undefined && message.expectedFencingToken !== null;
    if (hasExpectedToken && !Number.isInteger(message.expectedFencingToken)) {
      throw new Error('INVALID_ARGUMENT');
    }
    const senderTabId = Number.isInteger(sender?.tab?.id) ? sender.tab.id : null;
    const tabId = role === 'content'
      ? senderTabId
      : (Number.isInteger(message.tabId) ? message.tabId : senderTabId);
    const active = stored && Number.isFinite(stored.expiresAtMs) && stored.expiresAtMs > nowMs ? stored : null;
    if (hasExpectedToken && (!active || active.fencingToken !== message.expectedFencingToken)) {
      return { acquired: false, reason: 'FENCING_TOKEN_MISMATCH', lease: stored };
    }
    if (active) {
      if (active.ownerId !== ownerId) return { acquired: false, reason: 'LEASE_HELD', lease: stored };
      const renewed = {
        ...active,
        tabId: role === 'content' ? senderTabId : (tabId ?? active.tabId ?? null),
        expiresAtMs: nowMs + DR_LEASE_TTL_MS,
      };
      await chrome.storage.session.set({ [DR_LEASE_KEY]: renewed });
      return { acquired: true, lease: renewed };
    }
    const fencingToken = lastToken + 1;
    const lease = { ownerId, tabId, fencingToken, expiresAtMs: nowMs + DR_LEASE_TTL_MS };
    await chrome.storage.session.set({ [DR_LEASE_KEY]: lease, [DR_LEASE_SEQ_KEY]: fencingToken });
    return { acquired: true, lease };
  });
}

function releaseDrLease(message) {
  return withDrLeaseQueue(async () => {
    const stored = await readStoredDrLease();
    const ownerId = typeof message.ownerId === 'string' && message.ownerId ? message.ownerId : null;
    if (!ownerId) throw new Error('INVALID_ARGUMENT');
    if (!stored) return { released: false, reason: 'NO_LEASE' };
    if (stored.ownerId !== ownerId) return { released: false, reason: 'NOT_LEASE_OWNER' };
    await chrome.storage.session.remove(DR_LEASE_KEY);
    return { released: true, lease: null };
  });
}

function verifyDrLease(message) {
  return withDrLeaseQueue(async () => {
    const stored = await readStoredDrLease();
    return verifyLeaseOwnership(stored, {
      ownerId: message.ownerId,
      fencingToken: message.fencingToken,
      nowMs: Date.now(),
    });
  });
}

async function drStatus(role) {
  await ready;
  const stored = await readStoredDrLease();
  const nowMs = Date.now();
  const activeLease = stored && Number.isFinite(stored.expiresAtMs) && stored.expiresAtMs > nowMs ? stored : null;
  const result = await status();
  if (role === 'relay') {
    return {
      version: 1,
      connected: result?.connected === true,
      signedIn: result?.signedIn === true,
      leaseActive: !!activeLease,
      nowMs,
    };
  }
  return {
    version: 1,
    connected: result?.connected === true,
    signedIn: result?.signedIn === true,
    lease: activeLease,
    leaseActive: !!activeLease,
    fencingToken: activeLease?.fencingToken ?? null,
    ownerId: activeLease?.ownerId ?? null,
    bootSessionId: SW_BOOT_SESSION_ID,
    monoNowMs: swMonoNowMs(),
    nowMs,
  };
}

async function drPlateDuplicateCount(message) {
  const query = message.plate ?? message.query;
  if (typeof query !== 'string' || !query.trim()) throw new Error('INVALID_QUERY');
  try {
    const result = await reports('search', { kind: 'vehicle', query, status_scope: 'all' });
    const total = Number.isInteger(result?.plate_stats?.total_all)
      ? result.plate_stats.total_all
      : (Number.isInteger(result?.summary?.total) ? result.summary.total : 0);
    const activeCount = Number.isInteger(result?.summary?.active_counts?.total)
      ? result.summary.active_counts.total
      : 0;
    const recent7dCount = Number.isInteger(result?.plate_stats?.recent_7d_count)
      ? result.plate_stats.recent_7d_count
      : 0;
    return { signedIn: true, count: activeCount, activeCount, total, recent7dCount };
  } catch (error) {
    if (error?.message === 'AUTH_REQUIRED' || error?.message === 'NOT_CONFIGURED') {
      return { signedIn: false, count: 0, activeCount: 0, total: 0, recent7dCount: null };
    }
    throw error;
  }
}

function createSwIdbBinaryBackend() {
  const dbName = 'sr-direct-report-blobs';
  let dbPromise = null;
  const openDb = () => {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName, 1);
        request.onupgradeneeded = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains('chunks')) database.createObjectStore('chunks', { keyPath: 'key' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          dbPromise = null;
          reject(request.error || new Error('STORE_UNAVAILABLE'));
        };
      });
    }
    return dbPromise;
  };
  const run = async (mode, task) => {
    const database = await openDb();
    return new Promise((resolve, reject) => {
      let settled = false;
      let taskDone = false;
      let txDone = false;
      let result;
      const maybeResolve = () => {
        if (!settled && taskDone && txDone) {
          settled = true;
          resolve(result);
        }
      };
      const fail = error => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(typeof error?.message === 'string' ? error.message : 'STORE_UNAVAILABLE'));
      };
      const tx = database.transaction('chunks', mode);
      tx.oncomplete = () => {
        txDone = true;
        maybeResolve();
      };
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error);
      const store = tx.objectStore('chunks');
      let started;
      try {
        started = Promise.resolve(task(store));
      } catch (error) {
        fail(error);
        if (typeof tx.abort === 'function') tx.abort();
        return;
      }
      started.then(value => {
        result = value;
        taskDone = true;
        maybeResolve();
      }, error => {
        fail(error);
        if (typeof tx.abort === 'function') {
          try {
            tx.abort();
          } catch (abortError) {
            void abortError;
          }
        }
      });
    });
  };
  const wrap = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const blobKeyRange = blobId => IDBKeyRange.bound(`${blobId}/`, `${blobId}/\uffff`);
  return {
    name: 'idb',
    async writeChunk(blobId, index, bytes) {
      const copy = new Uint8Array(bytes);
      await run('readwrite', store => wrap(store.put({ key: `${blobId}/${index}`, blobId, index, bytes: copy })));
      return { blobId, index, bytes: copy.length };
    },
    async readChunk(blobId, index) {
      const record = await run('readonly', store => wrap(store.get(`${blobId}/${index}`)));
      if (!record?.bytes) return null;
      return new Uint8Array(record.bytes);
    },
    async hasBinary(blobId) {
      const prefix = `${blobId}/`;
      const range = blobKeyRange(blobId);
      return run('readonly', store => new Promise((resolve, reject) => {
        const request = store.openKeyCursor(range);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve(false);
            return;
          }
          const suffix = String(cursor.primaryKey).slice(prefix.length);
          if (/^\d+$/.test(suffix)) {
            resolve(true);
            return;
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('STORE_UNAVAILABLE'));
      }));
    },
    async inspectChunks(blobId) {
      const prefix = `${blobId}/`;
      const range = blobKeyRange(blobId);
      return run('readonly', store => new Promise((resolve, reject) => {
        const indices = [];
        let totalBytes = 0;
        const request = store.openCursor(range);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            indices.sort((a, b) => a - b);
            resolve({ indices, totalBytes });
            return;
          }
          const suffix = String(cursor.primaryKey).slice(prefix.length);
          if (/^\d+$/.test(suffix)) {
            const record = cursor.value;
            const index = Number.isInteger(record?.index) ? record.index : Number(suffix);
            const byteLength = record?.bytes?.byteLength ?? record?.bytes?.length ?? 0;
            indices.push(index);
            totalBytes += byteLength;
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('STORE_UNAVAILABLE'));
      }));
    },
    async listBinaryIds() {
      return run('readonly', store => new Promise((resolve, reject) => {
        const ids = new Set();
        const request = store.openKeyCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve([...ids]);
            return;
          }
          const key = String(cursor.primaryKey);
          const slash = key.lastIndexOf('/');
          if (slash > 0 && /^\d+$/.test(key.slice(slash + 1))) {
            ids.add(key.slice(0, slash));
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('STORE_UNAVAILABLE'));
      }));
    },
    async deleteBinary(blobId) {
      const prefix = `${blobId}/`;
      const range = blobKeyRange(blobId);
      return run('readwrite', store => new Promise((resolve, reject) => {
        let deleted = 0;
        const request = store.openKeyCursor(range);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve(deleted > 0);
            return;
          }
          const suffix = String(cursor.primaryKey).slice(prefix.length);
          if (/^\d+$/.test(suffix)) {
            const delRequest = store.delete(cursor.primaryKey);
            delRequest.onerror = () => reject(delRequest.error || new Error('STORE_UNAVAILABLE'));
            deleted += 1;
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('STORE_UNAVAILABLE'));
      }));
    },
  };
}

async function createOpfsBinaryBackend() {
  if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
    throw new Error('STORE_UNAVAILABLE');
  }
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle('sr-direct-report-blobs', { create: true });
  const safeId = blobId => {
    if (typeof blobId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(blobId) || blobId === '.' || blobId === '..') {
      throw new Error('INVALID_ARGUMENT');
    }
    return blobId;
  };
  const isNotFound = error => error?.name === 'NotFoundError' || error?.code === 'ENOENT';
  return {
    name: 'opfs',
    async writeChunk(blobId, index, bytes) {
      const blobDir = await directory.getDirectoryHandle(safeId(blobId), { create: true });
      const handle = await blobDir.getFileHandle(String(index), { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(bytes);
      } finally {
        await writable.close();
      }
      return { blobId, index, bytes: bytes.length };
    },
    async readChunk(blobId, index) {
      const id = safeId(blobId);
      try {
        const blobDir = await directory.getDirectoryHandle(id);
        const handle = await blobDir.getFileHandle(String(index));
        const file = await handle.getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch (error) {
        if (isNotFound(error)) return null;
        throw new Error('STORE_UNAVAILABLE');
      }
    },
    async hasBinary(blobId) {
      const id = safeId(blobId);
      try {
        const blobDir = await directory.getDirectoryHandle(id);
        if (typeof blobDir.entries !== 'function') return true;
        for await (const [name, handle] of blobDir.entries()) {
          if ((!handle || handle.kind === 'file') && /^\d+$/.test(name)) return true;
        }
        return false;
      } catch (error) {
        if (isNotFound(error)) return false;
        throw new Error('STORE_UNAVAILABLE');
      }
    },
    async inspectChunks(blobId) {
      const id = safeId(blobId);
      let blobDir;
      try {
        blobDir = await directory.getDirectoryHandle(id);
      } catch (error) {
        if (isNotFound(error)) return { indices: [], totalBytes: 0 };
        throw new Error('STORE_UNAVAILABLE');
      }
      const indices = [];
      let totalBytes = 0;
      if (typeof blobDir.entries === 'function') {
        for await (const [name, handle] of blobDir.entries()) {
          if (!handle || handle.kind !== 'file' || !/^\d+$/.test(name)) continue;
          const index = Number(name);
          if (!Number.isInteger(index) || index < 0) continue;
          const file = await handle.getFile();
          indices.push(index);
          totalBytes += file.size;
        }
      }
      indices.sort((a, b) => a - b);
      return { indices, totalBytes };
    },
    async listBinaryIds() {
      const ids = [];
      if (typeof directory.entries === 'function') {
        for await (const [name, handle] of directory.entries()) {
          if (!handle || handle.kind === 'directory') ids.push(name);
        }
      }
      return ids;
    },
    async deleteBinary(blobId) {
      const id = safeId(blobId);
      try {
        await directory.removeEntry(id, { recursive: true });
        return true;
      } catch (error) {
        if (isNotFound(error)) return false;
        throw new Error('STORE_UNAVAILABLE');
      }
    },
  };
}

function createBackgroundBinaryBackend() {
  return createHybridBinaryBackend({
    openOpfs: () => createOpfsBinaryBackend(),
    openIdb: () => createSwIdbBinaryBackend(),
  });
}

function getDirectReportStore() {
  if (!drStorePromise) {
    drStorePromise = (async () => {
      if (typeof indexedDB === 'undefined') throw new Error('STORE_UNAVAILABLE');
      const driver = createIndexedDbDriver(indexedDB);
      const binaryBackend = createBackgroundBinaryBackend();
      const store = createDirectReportStore({ dbDriver: driver, binaryBackend, now: () => Date.now() });
      await store.init();
      await store.runStartupCleanup().catch(() => {});
      return store;
    })().catch(error => {
      drStorePromise = null;
      throw error;
    });
  }
  return drStorePromise;
}

function sanitizeRelaySaveShotGroupResult(raw) {
  const sourceShots = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray(raw.shots) ? raw.shots : []);
  const existingSkipped = !Array.isArray(raw) && raw && typeof raw === 'object' && Array.isArray(raw.skippedShotIds)
    ? raw.skippedShotIds
    : [];
  const queuedShots = [];
  const skippedShotIds = [];
  const seenSkipped = new Set();
  const addSkipped = id => {
    if (typeof id !== 'string' || !id || seenSkipped.has(id)) return;
    seenSkipped.add(id);
    skippedShotIds.push(id);
  };
  for (const id of existingSkipped) addSkipped(id);
  for (const item of sourceShots) {
    if (!item || typeof item !== 'object') continue;
    if (item.state === 'queued') {
      const copy = { ...item };
      if (Array.isArray(item.attachments)) {
        copy.attachments = item.attachments.map(att => (att && typeof att === 'object' ? { ...att } : att));
      }
      if (copy.sttemntNo !== undefined && copy.sttemntNo !== null) {
        copy.sttemntNo = null;
      }
      queuedShots.push(copy);
    } else {
      addSkipped(item.shotId);
    }
  }
  return {
    shots: queuedShots,
    savedCount: queuedShots.length,
    skippedShotIds,
  };
}

async function handleDrStoreRpc(message, role) {
  const method = message.method;
  if (role === 'relay') {
    if (typeof method !== 'string' || !RELAY_DR_STORE_METHODS.has(method)) throw new Error('FORBIDDEN_METHOD');
  } else if (role === 'content') {
    if (typeof method !== 'string' || !PORTAL_DR_STORE_METHODS.has(method)) throw new Error('FORBIDDEN_METHOD');
  } else if (typeof method !== 'string' || !DR_STORE_METHODS.has(method)) {
    throw new Error('UNKNOWN_MESSAGE');
  }
  const store = await getDirectReportStore();
  const args = Array.isArray(message.args)
    ? message.args
    : (message.params === undefined ? [] : [message.params]);
  const result = await store[method](...args);
  if (role === 'relay' && method === 'saveShotGroup') {
    return sanitizeRelaySaveShotGroupResult(result);
  }
  return result;
}

function decodeBase64(base64) {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encodeBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)));
  }
  return globalThis.btoa(binary);
}

function handleBlobStreamPort(port) {
  if (port?.name !== 'sr-dr-blob-stream') return;
  const role = senderRole(port?.sender);
  const allowedSender = role === 'trusted'
    || role === 'relay'
    || (role === 'content' && isHttpsPortalSender(port?.sender));
  if (!allowedSender) {
    if (typeof port?.disconnect === 'function') port.disconnect();
    return;
  }
  let chain = Promise.resolve();
  port.onMessage.addListener(message => {
    chain = chain.then(async () => {
      const id = message?.id;
      try {
        if (message?.op === 'writeChunk') {
          if (role !== 'relay' && role !== 'trusted') {
            port.postMessage({ id, ok: false, error: 'FORBIDDEN_METHOD' });
            return;
          }
          const store = await getDirectReportStore();
          const bytes = decodeBase64(message.dataBase64);
          await store.writeBlobChunk({ blobId: message.blobId, index: message.index, bytes });
          port.postMessage({ id, ok: true });
          return;
        }
        if (message?.op === 'readChunk') {
          if (role !== 'content' && role !== 'trusted') {
            port.postMessage({ id, ok: false, error: 'FORBIDDEN_METHOD' });
            return;
          }
          const store = await getDirectReportStore();
          const chunk = await store.readBlobChunk({ blobId: message.blobId, index: message.index });
          port.postMessage({ id, ok: true, dataBase64: chunk ? encodeBase64(chunk) : null });
          return;
        }
        throw new Error('UNKNOWN_MESSAGE');
      } catch (error) {
        if (typeof port?.postMessage === 'function') {
          port.postMessage({ id, ok: false, error: safeError(error) });
        }
      }
    }).catch(() => {});
  });
}

if (chrome.runtime.onConnect && typeof chrome.runtime.onConnect.addListener === 'function') {
  chrome.runtime.onConnect.addListener(handleBlobStreamPort);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const role = senderRole(sender);
  if (!role || !message || typeof message !== 'object') return false;
  (async () => {
    await ready;
    const type = message.type;
    if (role === 'relay' && !(typeof type === 'string' && type.startsWith('DR_'))) throw new Error('FORBIDDEN');
    if (type === 'OPEN_STUDIO') {
      if (role !== 'trusted' && role !== 'content') throw new Error('FORBIDDEN');
      await chrome.tabs?.create?.({ url: STUDIO_URL });
      return { opened: true, url: STUDIO_URL };
    }
    if (typeof type === 'string' && type.startsWith('DR_')) {
      if (role === 'content' && !isHttpsPortalSender(sender)) throw new Error('FORBIDDEN');
      if (type === 'DR_STATUS') return drStatus(role);
      if (type === 'DR_PLATE_DUPLICATE_COUNT') {
        if (role !== 'trusted' && role !== 'relay') throw new Error('FORBIDDEN_METHOD');
        return drPlateDuplicateCount(message);
      }
      if (type === 'DR_OPEN_PORTAL_TAB') {
        if (role !== 'trusted' && role !== 'relay') throw new Error('FORBIDDEN_METHOD');
        const tab = await chrome.tabs?.create?.({ url: PORTAL_REPORT_URL });
        return {
          opened: true,
          reused: false,
          tabId: Number.isInteger(tab?.id) ? tab.id : null,
          url: PORTAL_REPORT_URL,
        };
      }
      if (type === 'DR_LEASE_ACQUIRE') {
        if (role !== 'trusted' && role !== 'content') throw new Error('FORBIDDEN_METHOD');
        return acquireDrLease(message, sender, role);
      }
      if (type === 'DR_LEASE_RELEASE') {
        if (role !== 'trusted' && role !== 'content') throw new Error('FORBIDDEN_METHOD');
        return releaseDrLease(message);
      }
      if (type === 'DR_LEASE_VERIFY') {
        if (role !== 'trusted' && role !== 'content') throw new Error('FORBIDDEN_METHOD');
        return verifyDrLease(message);
      }
      if (type === 'DR_STORE_RPC') {
        return handleDrStoreRpc(message, role);
      }
      throw new Error('UNKNOWN_MESSAGE');
    }
    if (type === 'STATUS') {
      const result = sanitizeStatusResult(await status(message), null);
      // The safetyreport page context never receives the account UUID.
      if (role === 'trusted') return result;
      return { connected: result.connected, signedIn: result.signedIn, error: result.error };
    }
    if (type === 'SEARCH') return reports('search', message);
    if (type === 'NUMBERS') return reports('numbers', message);
    if (role !== 'trusted') throw new Error('FORBIDDEN');
    if (type === 'SUMMARY') return reports('summary', message);
    if (type === 'TEST_CLOUD') return reports('summary', { fresh: true }).then(() => ({ connected: true }));
    if (type === 'LOGIN') return login();
    if (type === 'LOGOUT') return logout();
    throw new Error('UNKNOWN_MESSAGE');
  })().then(data => respond({ data }), error => respond({ error: safeError(error) }));
  return true;
});

// Direct trusted storage changes (account changes or restored sessions) invalidate old data.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !initialized) return;
  if (Object.entries(changes).some(([key, value]) => /^sb-.+-auth-token$/.test(key) &&
      sessionIdentity(value.oldValue) !== sessionIdentity(value.newValue))) { clearCache(); statusCache = null; }
});
