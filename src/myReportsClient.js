// my-reports-v1 request/response rules for the worker (contracts/my-reports, copied byte-for-byte from the map repo).
// Pure: no chrome.* and no network, so tests/my-reports-client.test.mjs checks it directly.
import {
  LIMITS, STATUSES, STATUS_SCOPES, DISPOSITION_KINDS, DISPOSITION_SUBKINDS, LAW_SOURCES,
  normalizeAddress, normalizeVehicle, validQuery,
} from '../contracts/my-reports/types.ts';

export const PAGE = { search: 20, managers: 10, summary: 20, numbers: LIMITS.numbers_page_size_max };
const CURSOR = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function cursorOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > LIMITS.cursor_chars || !CURSOR.test(value)) throw new Error('INVALID_QUERY');
  return value;
}

/** Message → my-reports body (vehicle minimum is the extension's forward-compatible 4). Fixed page sizes. */
export function buildRequest(mode, msg) {
  const cursor = cursorOf(msg.cursor);
  if (mode === 'summary') return { route: 'summary', body: { cursor, page_size: PAGE.summary } };
  if (msg.include_active !== undefined && typeof msg.include_active !== 'boolean') throw new Error('INVALID_QUERY');
  const includeActive = msg.include_active !== false;
  if (msg.status_scope !== undefined && !STATUS_SCOPES.includes(msg.status_scope)) throw new Error('INVALID_QUERY');
  if (!includeActive && (msg.status_scope === 'all' || msg.status_scope === 'active')) throw new Error('INVALID_QUERY');
  const kind = msg.kind;
  if (kind !== 'vehicle' && kind !== 'address') throw new Error('INVALID_QUERY');
  if (typeof msg.query !== 'string' || msg.query.length > LIMITS.query_raw_chars) throw new Error('INVALID_QUERY');
  const query = kind === 'vehicle' ? normalizeVehicle(msg.query) : normalizeAddress(msg.query);
  if (!validQuery(kind, query)) throw new Error('INVALID_QUERY');
  // v1.4.0 asks for active rows plus completed rows by default. An explicit false keeps the legacy completed-only payload.
  const scopeFields = includeActive ? { include_active: true, status_scope: msg.status_scope ?? 'all' } : {};
  if (mode === 'numbers') return { route: 'numbers', body: { kind, query, cursor, page_size: PAGE.numbers, ...scopeFields } };
  if (mode !== 'search') throw new Error('INVALID_QUERY');
  const part = msg.part === 'managers' ? 'managers' : 'reports';
  return { route: 'search', body: part === 'managers'
    ? { kind, query, part, cursor, managers_page_size: PAGE.managers, ...scopeFields }
    : { kind, query, part, cursor, page_size: PAGE.search, managers_page_size: PAGE.managers, ...scopeFields } };
}

/**
 * HTTP failure → the one code popup/content understand (README §7). `refresh` = try one token refresh first.
 * Responses without a contract error code (gateway 401/402/5xx, HTML, empty) are never read as empty results.
 */
export function classifyError(status, body) {
  const code = body && typeof body === 'object' && body.error && typeof body.error.code === 'string' ? body.error.code : null;
  if (status === 401) return { code: 'AUTH_REQUIRED', refresh: code === null || code === 'SESSION_EXPIRED', clear: true };
  if (code === 'ORIGIN_FORBIDDEN') return { code: 'NOT_CONFIGURED', clear: false };
  if (status === 403) return { code: 'ACCESS_DENIED', clear: true };
  if (code === 'DATASET_CHANGED' || code === 'CURSOR_EXPIRED' || code === 'INVALID_CURSOR') return { code: 'DATASET_CHANGED', restart: true };
  if (code === 'NUMBERS_LIMIT_EXCEEDED') return { code: 'NUMBERS_LIMIT_EXCEEDED' };
  if (code === 'QUERY_LENGTH') return { code: 'INVALID_QUERY' };
  if (status === 429) return { code: 'RATE_LIMITED' };
  if (status === 503 || status === 504 || status === 502 || status === 402) return { code: 'UNAVAILABLE' };
  return { code: 'REQUEST_FAILED' };
}

/** Seconds from Retry-After (delta form only), bounded; default 60 for 429. */
export function retryAfterSeconds(value, fallback = 60) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 3600 ? n : fallback;
}

// Transport projection: preserve contract nulls and copy only the public DTO fields.
// The contract copy itself remains byte-identical to the map repository.
const pick = (value, fields) => {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('REQUEST_FAILED');
  return Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => {
    const field = value[key];
    if (field !== null && !['string','number','boolean'].includes(typeof field)) throw new Error('REQUEST_FAILED');
    return [key, field];
  }));
};
const counts = (value, fields) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('REQUEST_FAILED');
  if (fields.some(key => !Number.isInteger(value[key]) || value[key] < 0)) throw new Error('REQUEST_FAILED');
};
const statusFields = ['accepted','partial','rejected','completed_unknown'];
const dispositionFields = ['fine','warning','penalty','none','unknown'];
const fineFields = ['fine_count','confirmed_count','confirmed_sum_won','unconfirmed_count','other_count'];
const reportFields = ['report_number','source_report_id','official_url','vehicle_number','report_date','completed_date','category','status','status_label','disposition','amount_kind','confirmed_amount_won','penalty_points','address','lat','lng','agency_key','agency_name_original','agency_name_current','manager_key','manager_name','violation_law','rating'];
const ACTIVE_COUNT_FIELDS = ['total','in_progress','processing','supplement','transferred','withdrawn'];
const DISPOSITION_6_FIELDS = ['fine','penalty','warning','admin_order','field_remedy','no_punish','no_punish_closed','investigation','unknown'];
const PLATE_STAT_FIELDS = ['total_all','completed','in_progress','withdrawn','recent_7d_count'];
// 5분류(observation-v5, 2026-10-11): traffic·parking·safety·living·other. traffic/parking/other는 구버전 서버도 보내는 필수 셋이고,
// safety/living은 있으면 그대로 통과시키되 없어도(구버전 서버) 실패시키지 않는다.
const REQUIRED_CATEGORY_FIELDS = ['traffic','parking','other'];
const OPTIONAL_CATEGORY_FIELDS = ['safety','living'];

const hasOwn = (value, key) => Object.hasOwn(value, key);
const isFiniteAtLeast = (value, min) => typeof value === 'number' && Number.isFinite(value) && value >= min;
const isFiniteInRange = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

// v1.4.0 fields: validate strictly when present, fall back to null when an older server omits them.
function optionalNonNegativeInt(value, key) {
  if (!hasOwn(value, key)) return null;
  const field = value[key];
  if (!Number.isInteger(field) || field < 0) throw new Error('REQUEST_FAILED');
  return field;
}
function optionalNullableNonNegativeInt(value, key) {
  if (!hasOwn(value, key)) return null;
  const field = value[key];
  if (field === null) return null;
  if (!Number.isInteger(field) || field < 0) throw new Error('REQUEST_FAILED');
  return field;
}
function optionalStringOrNull(value, key) {
  if (!hasOwn(value, key)) return null;
  const field = value[key];
  if (field !== null && typeof field !== 'string') throw new Error('REQUEST_FAILED');
  return field;
}
function optionalEnum(value, key, allowed, { allowNull = false } = {}) {
  if (!hasOwn(value, key)) return null;
  const field = value[key];
  if (field === null && allowNull) return null;
  if (typeof field !== 'string' || !allowed.includes(field)) throw new Error('REQUEST_FAILED');
  return field;
}
function optionalCounts(value, key, fields) {
  if (!hasOwn(value, key)) return null;
  const field = value[key];
  if (!field || typeof field !== 'object' || Array.isArray(field)) throw new Error('REQUEST_FAILED');
  counts(field, fields);
  return pick(field, fields);
}
function optionalFineRate(value) {
  if (!hasOwn(value, 'fine_rate')) return null;
  const field = value.fine_rate;
  if (field !== null && !isFiniteInRange(field, 0, 100)) throw new Error('REQUEST_FAILED');
  return field;
}

function categoryDto(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('REQUEST_FAILED');
  counts(value, REQUIRED_CATEGORY_FIELDS);
  const present = OPTIONAL_CATEGORY_FIELDS.filter(key => hasOwn(value, key));
  for (const key of present) if (!Number.isInteger(value[key]) || value[key] < 0) throw new Error('REQUEST_FAILED');
  return pick(value, [...REQUIRED_CATEGORY_FIELDS, ...present]);
}
function summaryDto(value) {
  if (value == null) return null;
  counts(value, ['total','completed_date_missing','report_number_missing']);
  counts(value.status, statusFields); counts(value.disposition, dispositionFields);
  counts(value.fine_amount, fineFields.filter(key => key !== 'confirmed_sum_won'));
  if (value.accept_rate !== null && !isFiniteInRange(value.accept_rate, 0, 100)) throw new Error('REQUEST_FAILED');
  if (value.fine_amount.confirmed_sum_won !== null && !isFiniteAtLeast(value.fine_amount.confirmed_sum_won, 0)) throw new Error('REQUEST_FAILED');
  return { ...pick(value, ['total','accept_rate','completed_date_missing','report_number_missing']),
    status: pick(value.status, statusFields), disposition: pick(value.disposition, dispositionFields),
    fine_amount: pick(value.fine_amount, fineFields), category: categoryDto(value.category),
    fine_rate: optionalFineRate(value),
    active_counts: optionalCounts(value, 'active_counts', ACTIVE_COUNT_FIELDS),
    disposition_6: optionalCounts(value, 'disposition_6', DISPOSITION_6_FIELDS) };
}
function newReportFields(row) {
  const fields = {
    disposition_kind: optionalEnum(row, 'disposition_kind', DISPOSITION_KINDS),
    disposition_subkind: optionalEnum(row, 'disposition_subkind', DISPOSITION_SUBKINDS, { allowNull: true }),
    inferred_law: optionalStringOrNull(row, 'inferred_law'),
    law_source: optionalEnum(row, 'law_source', LAW_SOURCES),
    fine_estimate_won: null,
    is_watched: null,
    duplicate_member_count: optionalNullableNonNegativeInt(row, 'duplicate_member_count'),
  };
  if (hasOwn(row, 'fine_estimate_won')) {
    const field = row.fine_estimate_won;
    if (field !== null && !isFiniteAtLeast(field, 0)) throw new Error('REQUEST_FAILED');
    fields.fine_estimate_won = field;
  }
  if (hasOwn(row, 'is_watched')) {
    if (typeof row.is_watched !== 'boolean') throw new Error('REQUEST_FAILED');
    fields.is_watched = row.is_watched;
  }
  return fields;
}
function reportDto(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || reportFields.some(key => !hasOwn(row, key))) throw new Error('REQUEST_FAILED');
  const numbers = ['confirmed_amount_won','penalty_points','lat','lng','rating'];
  const required = ['source_report_id','category','status','status_label','disposition','amount_kind'];
  for (const key of reportFields) {
    if (numbers.includes(key)) { if (row[key] !== null && !Number.isFinite(row[key])) throw new Error('REQUEST_FAILED'); }
    else if (!(row[key] === null && !required.includes(key)) && typeof row[key] !== 'string') throw new Error('REQUEST_FAILED');
  }
  if (!STATUSES.includes(row.status)) throw new Error('REQUEST_FAILED');
  return { ...pick(row, reportFields), ...newReportFields(row) };
}
function reportPage(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.items)) throw new Error('REQUEST_FAILED');
  counts(value, ['total','page_size','offset']);
  if (value.next_cursor !== null && typeof value.next_cursor !== 'string') throw new Error('REQUEST_FAILED');
  return { ...pick(value, ['total','page_size','offset','next_cursor']), items: value.items.map(reportDto) };
}
function managerPage(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.items)) throw new Error('REQUEST_FAILED');
  counts(value, ['total_managers','unassigned_count','page_size','offset']);
  for (const row of value.items) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('REQUEST_FAILED');
    counts(row, ['total']); counts(row.status, statusFields); counts(row.disposition, dispositionFields);
    counts(row.fine_amount, fineFields.filter(key => key !== 'confirmed_sum_won'));
  }
  return { ...pick(value, ['total_managers','unassigned_count','page_size','offset','next_cursor']), items: value.items.map(row => ({
    ...pick(row, ['agency_key','manager_key','manager_name','agency_name_original','agency_name_current','total','accept_rate']),
    status: pick(row.status, statusFields), disposition: pick(row.disposition, dispositionFields), fine_amount: pick(row.fine_amount, fineFields),
    fine_rate: optionalFineRate(row),
    disposition_6: optionalCounts(row, 'disposition_6', DISPOSITION_6_FIELDS),
    active_count: optionalNonNegativeInt(row, 'active_count') })) };
}
function plateStatsDto(value) {
  if (!hasOwn(value, 'plate_stats')) return null;
  const field = value.plate_stats;
  if (field === null) return null;
  if (!field || typeof field !== 'object' || Array.isArray(field)) throw new Error('REQUEST_FAILED');
  counts(field, PLATE_STAT_FIELDS);
  if (!hasOwn(field, 'latest_report_date') || (field.latest_report_date !== null && typeof field.latest_report_date !== 'string')) throw new Error('REQUEST_FAILED');
  return { ...pick(field, PLATE_STAT_FIELDS), latest_report_date: field.latest_report_date };
}
export function projectCloudDto(value, route) {
  if (!value || value.contract !== 'my-reports-v1' || value.route !== route) throw new Error('REQUEST_FAILED');
  const common = { ...pick(value, ['contract','route','kind','query_normalized','data_version','queried_at']), account: pick(value.account, ['contributor']) };
  if (route === 'numbers') {
    if (!Array.isArray(value.items) || !value.items.every(item => typeof item === 'string')) throw new Error('REQUEST_FAILED');
    counts(value, ['matched_reports','without_number','unique_numbers','page_size','offset']);
    if (typeof value.complete !== 'boolean' || (value.next_cursor !== null && typeof value.next_cursor !== 'string')) throw new Error('REQUEST_FAILED');
    return { ...common, ...pick(value, ['matched_reports','without_number','unique_numbers','page_size','offset','next_cursor','complete']), items: [...value.items] };
  }
  if (route === 'search') return { ...common, summary: summaryDto(value.summary), reports: reportPage(value.reports), managers: managerPage(value.managers),
    status_scope: optionalEnum(value, 'status_scope', STATUS_SCOPES), plate_stats: plateStatsDto(value) };
  const activePreview = hasOwn(value, 'active_preview') ? reportPage(value.active_preview) : null;
  return { ...common, ...pick(value, ['timezone','recent_start','recent_end']), summary: summaryDto(value.summary), recent_summary: summaryDto(value.recent_summary), recent: reportPage(value.recent),
    active_preview: activePreview,
    last_synced_at: optionalStringOrNull(value, 'last_synced_at'),
    watchlist_count: optionalNonNegativeInt(value, 'watchlist_count'),
    duplicate_plate_count: optionalNonNegativeInt(value, 'duplicate_plate_count') };
}
