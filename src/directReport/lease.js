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
      expectedFencingToken: undefined,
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
    expectedFencingToken: value.expectedFencingToken,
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
  const { ownerId, tabId, expectedFencingToken, nowMs, ttlMs } = normalizeAcquireRequest(
    request,
    maybeTabId,
    maybeNowMs,
    maybeTtlMs,
  );
  if (typeof ownerId !== 'string' || !ownerId) throw new Error('INVALID_ARGUMENT');
  const hasExpectedToken = expectedFencingToken !== undefined && expectedFencingToken !== null;
  if (hasExpectedToken && !Number.isInteger(expectedFencingToken)) {
    throw new Error('INVALID_ARGUMENT');
  }
  const current = extractLease(state);
  const active = isLeaseActive(current, nowMs);
  if (hasExpectedToken && (!active || current.fencingToken !== expectedFencingToken)) {
    return { acquired: false, reason: 'FENCING_TOKEN_MISMATCH', lease: current ? { ...current } : null };
  }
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

export function verifyLeaseOwnership(state, { ownerId: expectedOwnerId, fencingToken: expectedFencingToken, nowMs = Date.now() } = {}) {
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const current = extractLease(state);
  if (!current || typeof current.ownerId !== 'string' || !current.ownerId) {
    return { valid: false, reason: 'NO_LEASE', lease: null };
  }
  const snapshot = { ...current };
  if (!Number.isFinite(current.expiresAtMs) || current.expiresAtMs <= effectiveNowMs) {
    return { valid: false, reason: 'LEASE_EXPIRED', lease: snapshot };
  }
  if (typeof expectedOwnerId !== 'string' || !expectedOwnerId || current.ownerId !== expectedOwnerId) {
    return { valid: false, reason: 'LEASE_OWNER_MISMATCH', lease: snapshot };
  }
  if (!Number.isInteger(expectedFencingToken) || !Number.isInteger(current.fencingToken) || current.fencingToken !== expectedFencingToken) {
    return { valid: false, reason: 'FENCING_TOKEN_MISMATCH', lease: snapshot };
  }
  return { valid: true, reason: null, lease: snapshot };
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
