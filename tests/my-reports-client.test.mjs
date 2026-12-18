// my-reports-v1 client rules (src/myReportsClient.js) and the contract copy (contracts/my-reports, map repo canonical).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import vm from 'node:vm';
import { buildRequest, classifyError, retryAfterSeconds, PAGE } from '../src/myReportsClient.js';

const fixture = name => JSON.parse(readFileSync(`contracts/my-reports/fixtures/${name}.json`, 'utf8'));

test('contract copy matches MANIFEST.sha256 byte-for-byte (sync_contract_copy.py --contract my-reports)', () => {
  const root = 'contracts/my-reports/';
  const listed = new Map(readFileSync(`${root}MANIFEST.sha256`, 'utf8').trim().split('\n')
    .map(line => { const [hash, path] = line.split('  '); return [path.replace(/^\.\//, ''), hash]; }));
  const files = [];
  const walk = rel => { for (const name of readdirSync(root + (rel || '.'))) {
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(root + r).isDirectory()) walk(r); else if (r !== 'MANIFEST.sha256') files.push(r);
  } };
  walk('');
  assert.deepEqual([...listed.keys()].sort(), files.sort());
  for (const f of files) assert.equal(createHash('sha256').update(readFileSync(root + f)).digest('hex'), listed.get(f), f);
});

test('requests: normalised query in the body, fixed page sizes, cursor passed through, no offset/version', () => {
  assert.deepEqual(buildRequest('search', { kind: 'vehicle', query: ' 12 가 3456 ' }),
    { route: 'search', body: { kind: 'vehicle', query: '12가3456', part: 'reports', cursor: null, page_size: 20, managers_page_size: 10, include_active: true, status_scope: 'all' } });
  assert.deepEqual(buildRequest('search', { kind: 'address', query: '  서울특별시  종로구 예시로 1 ', part: 'managers', cursor: 'abc.def' }),
    { route: 'search', body: { kind: 'address', query: '서울특별시 종로구 예시로 1', part: 'managers', cursor: 'abc.def', managers_page_size: 10, include_active: true, status_scope: 'all' } });
  assert.deepEqual(buildRequest('numbers', { kind: 'vehicle', query: '12가3456', cursor: 'a.b' }),
    { route: 'numbers', body: { kind: 'vehicle', query: '12가3456', cursor: 'a.b', page_size: 500, include_active: true, status_scope: 'all' } });
  assert.deepEqual(buildRequest('summary', {}), { route: 'summary', body: { cursor: null, page_size: 20 } });
  assert.equal(PAGE.numbers, 500);
  for (const query of ['5902', '가3456', ' 5 9 0 2 ']) {
    for (const mode of ['search', 'numbers']) assert.equal(buildRequest(mode, { kind: 'vehicle', query }).body.query, query.replace(/\s/g, ''));
  }
  for (const bad of [{ kind: 'vehicle', query: '590' }, { kind: 'vehicle', query: '5902\u0000' }, { kind: 'vehicle', query: '가'.repeat(65) }, { kind: 'plate', query: '12가3456' },
    { kind: 'address', query: '종로구' }, { kind: 'vehicle', query: '12가3456', cursor: 'no dot' }, { kind: 'vehicle', query: '12가3456', cursor: 5 }]) {
    assert.throws(() => buildRequest('search', bad), /INVALID_QUERY/, JSON.stringify(bad));
  }
});

test('requests: include_active defaults on, status_scope validates, explicit false keeps the v1.3.0 body', () => {
  for (const mode of ['search', 'numbers']) {
    const base = { kind: 'vehicle', query: '12가3456' };
    const legacy = buildRequest(mode, { ...base, include_active: false });
    assert.deepEqual(legacy.body, mode === 'search'
      ? { kind: 'vehicle', query: '12가3456', part: 'reports', cursor: null, page_size: 20, managers_page_size: 10 }
      : { kind: 'vehicle', query: '12가3456', cursor: null, page_size: 500 });
    assert.equal('include_active' in legacy.body, false);
    assert.equal('status_scope' in legacy.body, false);
    const legacyCompleted = buildRequest(mode, { ...base, include_active: false, status_scope: 'completed' });
    assert.equal('include_active' in legacyCompleted.body, false);
    assert.equal('status_scope' in legacyCompleted.body, false);
    assert.equal(buildRequest(mode, { ...base, status_scope: 'active' }).body.status_scope, 'active');
    assert.equal(buildRequest(mode, { ...base, include_active: true, status_scope: 'completed' }).body.status_scope, 'completed');
    assert.equal(buildRequest(mode, { ...base, include_active: true, status_scope: 'all' }).body.include_active, true);
    for (const bad of [
      { ...base, include_active: 'true' }, { ...base, include_active: null }, { ...base, include_active: 1 },
      { ...base, status_scope: 'pending' }, { ...base, status_scope: null }, { ...base, status_scope: 1 },
      { ...base, include_active: false, status_scope: 'active' }, { ...base, include_active: false, status_scope: 'all' },
    ]) assert.throws(() => buildRequest(mode, bad), /INVALID_QUERY/, `${mode} ${JSON.stringify(bad)}`);
  }
  const managers = buildRequest('search', { kind: 'address', query: '서울특별시 종로구 예시로 1', part: 'managers', status_scope: 'active' });
  assert.equal(managers.body.include_active, true);
  assert.equal(managers.body.status_scope, 'active');
});

test('errors: contract codes map to one UI code each; non-contract bodies never look like data', () => {
  const body = code => ({ error: { code, message: 'x', retryable: false }, request_id: 'r' });
  assert.deepEqual(classifyError(401, body('SESSION_EXPIRED')), { code: 'AUTH_REQUIRED', refresh: true, clear: true });
  assert.deepEqual(classifyError(401, body('AUTH_REQUIRED')), { code: 'AUTH_REQUIRED', refresh: false, clear: true });
  assert.equal(classifyError(401, null).refresh, true); // gateway 401 without a contract body
  assert.equal(classifyError(403, body('KAKAO_REQUIRED')).code, 'ACCESS_DENIED');
  assert.equal(classifyError(403, body('ACCOUNT_INELIGIBLE')).code, 'ACCESS_DENIED');
  assert.equal(classifyError(403, body('ORIGIN_FORBIDDEN')).code, 'NOT_CONFIGURED');
  for (const c of ['DATASET_CHANGED', 'CURSOR_EXPIRED', 'INVALID_CURSOR']) assert.deepEqual(classifyError(c === 'INVALID_CURSOR' ? 400 : 409, body(c)), { code: 'DATASET_CHANGED', restart: true });
  assert.equal(classifyError(422, body('NUMBERS_LIMIT_EXCEEDED')).code, 'NUMBERS_LIMIT_EXCEEDED');
  assert.equal(classifyError(429, body('RATE_LIMITED')).code, 'RATE_LIMITED');
  assert.equal(classifyError(503, body('QUERY_TIMEOUT')).code, 'UNAVAILABLE');
  assert.equal(classifyError(402, null).code, 'UNAVAILABLE');
  assert.equal(classifyError(500, '<html>').code, 'REQUEST_FAILED');
  assert.equal(retryAfterSeconds('30'), 30);
  assert.equal(retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT'), 60);
  assert.equal(retryAfterSeconds('99999'), 60);
});

test('shared-ui renders the real v1 fixtures: nested summary, null fine sum, server link, status label', () => {
  const context = {}; vm.runInNewContext(readFileSync('shared-ui.js', 'utf8'), context);
  const ui = context.SRUI;
  const first = fixture('search-vehicle-first-page');
  const summaryHtml = ui.summary(first.summary);
  assert.ok(summaryHtml.includes('수용률 50%'));
  assert.ok(summaryHtml.includes('40,000원'));
  const empty = fixture('search-empty');
  assert.ok(ui.summary(empty.summary).includes('확인된 금액 없음'));
  const html = ui.records(first.reports);
  assert.ok(html.includes('href="https://www.safetyreport.go.kr/#mypage/mysafereport/9100000001"'));
  assert.ok(html.includes('결과 미상') || first.reports.items.every(i => i.status !== 'completed_unknown'));
  const legacy = fixture('search-vehicle-next-page').reports.items.find(i => i.official_url === null);
  if (legacy) assert.ok(!ui.record(legacy).includes('href='));
  const managers = ui.managers({ ...first.managers, items: first.managers.items }, true);
  assert.ok(managers.includes('담당자 더 보기') === Boolean(first.managers.next_cursor));
  assert.ok(ui.record({ ...first.reports.items[0], official_url: 'https://evil.example/#mypage/mysafereport/1' }).includes('href=') === false);
});

test('category counts: traffic/parking/other stay required; safety/living pass through and tolerate an old server without them', async () => {
  const { projectCloudDto } = await import('../src/myReportsClient.js');
  const first = fixture('summary-first-page');
  const dto = projectCloudDto(first, 'summary');
  assert.deepEqual(dto.summary.category, { traffic: 2, parking: 10, safety: 0, living: 0, other: 0 });
  const legacy = structuredClone(first);
  delete legacy.summary.category.safety; delete legacy.summary.category.living;
  const legacyDto = projectCloudDto(legacy, 'summary');
  assert.deepEqual(legacyDto.summary.category, { traffic: 2, parking: 10, other: 0 });
  const missingRequired = structuredClone(first); delete missingRequired.summary.category.traffic;
  assert.throws(() => projectCloudDto(missingRequired, 'summary'), /REQUEST_FAILED/);
  const negativeOptional = structuredClone(first); negativeOptional.summary.category.safety = -1;
  assert.throws(() => projectCloudDto(negativeOptional, 'summary'), /REQUEST_FAILED/);
});

test('worker DTO refuses missing counts and nested objects disguised as public fields', async () => {
  const { projectCloudDto } = await import('../src/myReportsClient.js');
  const empty = fixture('search-empty');
  assert.equal(projectCloudDto(empty, 'search').summary.fine_amount.confirmed_sum_won, null);
  const missing = structuredClone(empty); delete missing.summary.status.accepted;
  assert.throws(() => projectCloudDto(missing, 'search'), /REQUEST_FAILED/);
  const leaked = fixture('search-vehicle-first-page'); leaked.reports.items[0].vehicle_number = { apiKey: 'PRIVATE' };
  assert.throws(() => projectCloudDto(leaked, 'search'), /REQUEST_FAILED/);
});

test('v1.4.0 DTO: active/withdrawn rows, 6-way disposition, inferred law, rates and plate stats pass through', async () => {
  const { projectCloudDto } = await import('../src/myReportsClient.js');
  const active = projectCloudDto(fixture('search-vehicle-active-first-page'), 'search');
  assert.equal(active.status_scope, 'all');
  assert.deepEqual(active.plate_stats, { total_all: 6, completed: 3, in_progress: 2, withdrawn: 1, latest_report_date: '2026-12-17', recent_7d_count: 3 });
  assert.equal(active.summary.fine_rate, 33.3);
  assert.deepEqual(active.summary.active_counts, { total: 3, in_progress: 2, processing: 1, supplement: 1, transferred: 0, withdrawn: 1 });
  assert.deepEqual(active.summary.disposition_6, { fine: 1, penalty: 0, warning: 0, admin_order: 1, field_remedy: 0, no_punish: 1, no_punish_closed: 1, investigation: 0, unknown: 0 });
  const report = active.reports.items[0];
  assert.equal(report.status, 'withdrawn');
  assert.equal(report.disposition_kind, 'withdrawn');
  assert.equal(report.disposition_subkind, null);
  assert.equal(report.inferred_law, null);
  assert.equal(report.law_source, 'none');
  assert.equal(report.fine_estimate_won, null);
  assert.equal(report.is_watched, false);
  assert.equal(report.duplicate_member_count, null);
  const fine = active.reports.items[3];
  assert.equal(fine.disposition_kind, 'fine');
  assert.equal(fine.fine_estimate_won, 50000);
  assert.equal(fine.is_watched, true);
  assert.equal(fine.duplicate_member_count, 2);
  const inferred = active.reports.items[4];
  assert.equal(inferred.disposition_kind, 'admin_order');
  assert.equal(inferred.inferred_law, '자동차관리법 제34조');
  assert.equal(inferred.law_source, 'inferred');
  const closed = active.reports.items[5];
  assert.equal(closed.disposition_kind, 'no_punish');
  assert.equal(closed.disposition_subkind, 'no_punish_closed');
  const manager = active.managers.items[0];
  assert.equal(manager.fine_rate, 33.3);
  assert.equal(manager.disposition_6.fine, 1);
  assert.equal(manager.active_count, 2);

  const summary = projectCloudDto(fixture('summary-first-page'), 'summary');
  assert.equal(summary.summary.fine_rate, 25);
  assert.equal(summary.summary.active_counts.total, 0);
  assert.equal(summary.summary.disposition_6.no_punish, 6);
  assert.equal(summary.recent.items[0].disposition_kind, 'fine');
  assert.equal(summary.recent.items[1].disposition_subkind, 'reject_official');
  assert.deepEqual(summary.active_preview, { items: [], total: 0, page_size: 20, offset: 0, next_cursor: null });
  assert.equal(summary.last_synced_at, '2026-09-29T02:30:00.000Z');
  assert.equal(summary.watchlist_count, 0);
  assert.equal(summary.duplicate_plate_count, 1);

  const nextSummary = projectCloudDto(fixture('summary-next-page'), 'summary');
  assert.equal(nextSummary.summary, null);
  assert.equal(nextSummary.active_preview, null);
  assert.equal(nextSummary.recent.items[0].status, 'partial');
});

test('v1.4.0 DTO: older server responses without new fields fall back to null safely', async () => {
  const { projectCloudDto } = await import('../src/myReportsClient.js');
  const reportNewKeys = ['disposition_kind','disposition_subkind','inferred_law','law_source','fine_estimate_won','is_watched','duplicate_member_count'];
  const summaryNewKeys = ['fine_rate','active_counts','disposition_6'];
  const stripReport = row => { for (const key of reportNewKeys) delete row[key]; };
  const stripSummary = summary => { for (const key of summaryNewKeys) delete summary[key]; };

  const legacySearch = fixture('search-vehicle-active-first-page');
  delete legacySearch.status_scope; delete legacySearch.plate_stats;
  stripSummary(legacySearch.summary);
  for (const row of legacySearch.reports.items) stripReport(row);
  for (const row of legacySearch.managers.items) { delete row.fine_rate; delete row.disposition_6; delete row.active_count; }
  const searchDto = projectCloudDto(legacySearch, 'search');
  assert.equal(searchDto.status_scope, null);
  assert.equal(searchDto.plate_stats, null);
  for (const key of summaryNewKeys) assert.equal(searchDto.summary[key], null, `summary.${key}`);
  for (const key of reportNewKeys) assert.equal(searchDto.reports.items[0][key], null, `report.${key}`);
  for (const key of ['fine_rate','disposition_6','active_count']) assert.equal(searchDto.managers.items[0][key], null, `manager.${key}`);

  const legacySummary = fixture('summary-first-page');
  delete legacySummary.active_preview; delete legacySummary.last_synced_at;
  delete legacySummary.watchlist_count; delete legacySummary.duplicate_plate_count;
  stripSummary(legacySummary.summary); stripSummary(legacySummary.recent_summary);
  for (const row of legacySummary.recent.items) stripReport(row);
  const summaryDto = projectCloudDto(legacySummary, 'summary');
  for (const key of ['active_preview','last_synced_at','watchlist_count','duplicate_plate_count']) assert.equal(summaryDto[key], null, key);
  for (const key of summaryNewKeys) {
    assert.equal(summaryDto.summary[key], null, `summary.${key}`);
    assert.equal(summaryDto.recent_summary[key], null, `recent_summary.${key}`);
  }
  for (const key of reportNewKeys) assert.equal(summaryDto.recent.items[0][key], null, `recent.${key}`);

  const nullable = fixture('search-vehicle-active-first-page');
  nullable.plate_stats = null;
  assert.equal(projectCloudDto(nullable, 'search').plate_stats, null);
});

test('v1.4.0 DTO: wrong types, negatives, disallowed enums and disguised objects are rejected', async () => {
  const { projectCloudDto } = await import('../src/myReportsClient.js');
  const rejectsSummary = mutate => {
    const value = fixture('summary-first-page');
    mutate(value);
    assert.throws(() => projectCloudDto(value, 'summary'), /REQUEST_FAILED/);
  };
  rejectsSummary(v => { v.summary.fine_rate = 101; });
  rejectsSummary(v => { v.summary.fine_rate = -0.1; });
  rejectsSummary(v => { v.summary.fine_rate = '50'; });
  rejectsSummary(v => { v.summary.fine_rate = Number.NaN; });
  rejectsSummary(v => { v.summary.active_counts = null; });
  rejectsSummary(v => { delete v.summary.active_counts.withdrawn; });
  rejectsSummary(v => { v.summary.active_counts.withdrawn = -1; });
  rejectsSummary(v => { v.summary.active_counts.withdrawn = 1.5; });
  rejectsSummary(v => { v.summary.disposition_6 = null; });
  rejectsSummary(v => { v.summary.disposition_6 = []; });
  rejectsSummary(v => { v.summary.disposition_6.unknown = '1'; });
  rejectsSummary(v => { v.summary.disposition_6.no_punish_closed = -1; });
  rejectsSummary(v => { v.active_preview = 'bad'; });
  rejectsSummary(v => { v.active_preview = { ...v.active_preview, total: -1 }; });
  rejectsSummary(v => { v.active_preview = { ...v.active_preview, items: [{ ...v.recent.items[0], status: 'pending' }] }; });
  rejectsSummary(v => { v.last_synced_at = 12; });
  rejectsSummary(v => { v.watchlist_count = -1; });
  rejectsSummary(v => { v.watchlist_count = 1.5; });
  rejectsSummary(v => { v.duplicate_plate_count = '1'; });
  rejectsSummary(v => { v.recent.items[0].status = 'pending'; });
  rejectsSummary(v => { v.recent.items[0].disposition_kind = 'other'; });
  rejectsSummary(v => { v.recent.items[0].disposition_kind = null; });
  rejectsSummary(v => { v.recent.items[0].disposition_subkind = 'other'; });
  rejectsSummary(v => { v.recent.items[0].inferred_law = { text: 'x' }; });
  rejectsSummary(v => { v.recent.items[0].inferred_law = 5; });
  rejectsSummary(v => { v.recent.items[0].law_source = 'guessed'; });
  rejectsSummary(v => { v.recent.items[0].fine_estimate_won = -1; });
  rejectsSummary(v => { v.recent.items[0].fine_estimate_won = Number.POSITIVE_INFINITY; });
  rejectsSummary(v => { v.recent.items[0].fine_estimate_won = '50000'; });
  rejectsSummary(v => { v.recent.items[0].is_watched = 'yes'; });
  rejectsSummary(v => { v.recent.items[0].duplicate_member_count = 1.5; });
  rejectsSummary(v => { v.recent.items[0].duplicate_member_count = -1; });

  const rejectsSearch = mutate => {
    const value = fixture('search-vehicle-active-first-page');
    mutate(value);
    assert.throws(() => projectCloudDto(value, 'search'), /REQUEST_FAILED/);
  };
  rejectsSearch(v => { v.status_scope = 'pending'; });
  rejectsSearch(v => { v.status_scope = null; });
  rejectsSearch(v => { v.plate_stats = 'stats'; });
  rejectsSearch(v => { delete v.plate_stats.total_all; });
  rejectsSearch(v => { v.plate_stats.recent_7d_count = -1; });
  rejectsSearch(v => { v.plate_stats.completed = 1.5; });
  rejectsSearch(v => { v.plate_stats.latest_report_date = 20261217; });
  rejectsSearch(v => { v.reports.items[0].status = 'pending'; });
  rejectsSearch(v => { v.reports.items[0].disposition_kind = 'other'; });
  rejectsSearch(v => { v.reports.items[0].is_watched = 1; });
  rejectsSearch(v => { v.managers.items[0].fine_rate = 100.1; });
  rejectsSearch(v => { v.managers.items[0].fine_rate = '33'; });
  rejectsSearch(v => { v.managers.items[0].disposition_6 = null; });
  rejectsSearch(v => { delete v.managers.items[0].disposition_6.fine; });
  rejectsSearch(v => { v.managers.items[0].active_count = -1; });
  rejectsSearch(v => { v.managers.items[0].active_count = 1.2; });
});

test('v1.4.0 DTO never lets non-allowlisted fields through', async () => {
  const { projectCloudDto } = await import('../src/myReportsClient.js');
  const raw = fixture('search-vehicle-active-first-page');
  raw.apiKey = 'PRIVATE'; raw.report_title = '제목';
  raw.reports.items[0].apiKey = 'PRIVATE'; raw.reports.items[0].report_title = '제목';
  raw.reports.items[0].answer_body = '본문'; raw.reports.items[0].nested = { a: 1 };
  raw.managers.items[0].apiKey = 'PRIVATE';
  raw.summary.apiKey = 'PRIVATE';
  const dto = projectCloudDto(raw, 'search');
  assert.equal(dto.apiKey, undefined); assert.equal(dto.report_title, undefined);
  for (const forbidden of ['apiKey','report_title','answer_body','nested'])
    assert.equal(Object.hasOwn(dto.reports.items[0], forbidden), false, forbidden);
  assert.equal(Object.hasOwn(dto.managers.items[0], 'apiKey'), false);
  assert.equal(Object.hasOwn(dto.summary, 'apiKey'), false);
});
