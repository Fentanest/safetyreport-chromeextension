import { validateLease } from './schema.js';

export const DEFAULT_LEASE_TTL_MS = 90_000;

function extractLease(state) {
  if (!state || typeof state !== 'object') return null;
  if (state.key === 'lease') return state.value ?? null;
  if (Object.hasOwn(state, 'lease')) return state.lease ?? null;
  if (Object.hasOwn(state, 'ownerId') || Object.hasOwn(state, 'expiresAtMs')) return state;
  if (Object.hasOwn(state, 'value') && state.value && typeof state.value === 'object') return state.value;
  return null;
}

function normalizeAcquireRequest(request, maybeTabId, maybeNowMs, maybeTtlMs) {
  if (typeof request === 'string') {
    return {
      ownerId: request,
      tabId: maybeTabId ?? null,
      nowMs: Number.isFinite(maybeNowMs) ? maybeNowMs : Date.now(),
      ttlMs: Number.isFinite(maybeTtlMs) ? maybeTtlMs : DEFAULT_LEASE_TTL_MS,
    };
  }
  const value = request && typeof request === 'object' ? request : {};
  const nowMs = Number.isFinite(value.nowMs) ? value.nowMs : Date.now();
  const ttlMs = Number.isFinite(value.ttlMs) && value.ttlMs > 0 ? value.ttlMs : DEFAULT_LEASE_TTL_MS;
  return {
    ownerId: value.ownerId,
    tabId: Number.isInteger(value.tabId) ? value.tabId : null,
    nowMs,
    ttlMs,
  };
}

export function isLeaseActive(lease, nowMs = Date.now()) {
  const current = extractLease(lease);
  return !!current && typeof current.ownerId === 'string' && current.ownerId.length > 0
    && Number.isFinite(current.expiresAtMs) && current.expiresAtMs > nowMs;
}

export function acquireLeaseInState(state, request, maybeTabId, maybeNowMs, maybeTtlMs) {
  const { ownerId, tabId, nowMs, ttlMs } = normalizeAcquireRequest(request, maybeTabId, maybeNowMs, maybeTtlMs);
  if (typeof ownerId !== 'string' || !ownerId) throw new Error('INVALID_ARGUMENT');
  const current = extractLease(state);
  const active = isLeaseActive(current, nowMs);
  if (active && current.ownerId !== ownerId) {
    return { acquired: false, reason: 'LEASE_HELD', lease: { ...current } };
  }
  const fencingToken = active && current.ownerId === ownerId
    ? (Number.isInteger(current.fencingToken) ? current.fencingToken : 1)
    : (Number.isInteger(current?.fencingToken) ? current.fencingToken + 1 : 1);
  const lease = {
    ownerId,
    tabId,
    fencingToken,
    expiresAtMs: nowMs + ttlMs,
  };
  validateLease(lease);
  return { acquired: true, lease };
}

function normalizeReleaseRequest(request, maybeNowMs) {
  if (typeof request === 'string') {
    return { ownerId: request, nowMs: Number.isFinite(maybeNowMs) ? maybeNowMs : Date.now() };
  }
  const value = request && typeof request === 'object' ? request : {};
  return {
    ownerId: value.ownerId,
    nowMs: Number.isFinite(value.nowMs) ? value.nowMs : Date.now(),
  };
}

export function releaseLeaseInState(state, request, maybeNowMs) {
  const { ownerId } = normalizeReleaseRequest(request, maybeNowMs);
  if (typeof ownerId !== 'string' || !ownerId) throw new Error('INVALID_ARGUMENT');
  const current = extractLease(state);
  if (!current) return { released: false, reason: 'NO_LEASE' };
  if (current.ownerId !== ownerId) {
    return { released: false, reason: 'NOT_LEASE_OWNER' };
  }
  return { released: true, lease: null };
}

export function fencingToken(lease) {
  const current = extractLease(lease);
  return current && Number.isInteger(current.fencingToken) ? current.fencingToken : null;
}

export function ownerId(lease) {
  const current = extractLease(lease);
  return current && typeof current.ownerId === 'string' ? current.ownerId : null;
}

export function tabId(lease) {
  const current = extractLease(lease);
  return current && Number.isInteger(current.tabId) ? current.tabId : null;
}

export function expiresAtMs(lease) {
  const current = extractLease(lease);
  return current && Number.isFinite(current.expiresAtMs) ? current.expiresAtMs : null;
}
