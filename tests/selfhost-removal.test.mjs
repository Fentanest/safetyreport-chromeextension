import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { worker, session, authKey, SUPA } from './worker-harness.mjs';

const PC = 'http://192.168.0.10:6819/*';
const PC_ORIGINS = [PC, 'https://pc.example/*'];
const config = { serverUrl: 'http://192.168.0.10:6819', apiKey: 'private-server-key', notifyCrawlDone: true, pollInterval: 5 };
// What 1.2.6 left in storage, per user situation. `theme` and the unrelated key must survive every case.
const survivors = { local: { other: { keep: true } }, sync: { theme: 'dark' } };
const selfhostLocal = { backendMode: 'selfhost', backendMigration: 1, selfhost: config, srCrawlState: { identity: 'x', running: true, processingCount: 4 },
  selfhostBlocked: 'CLIENT_PROTOCOL_UNSUPPORTED', wasCrawling: true, serverUrl: config.serverUrl, apiKey: config.apiKey,
  notifyCrawlDone: true, pollInterval: 5, srStatusCache: { identity: 'selfhost:abc', at: 1, result: { connected: true, version: '3.0.0' } } };
const scenarios = {
  'selfhost only': { local: selfhostLocal, signedIn: false },
  'mixed, selfhost mode': { local: { ...selfhostLocal, [authKey]: session('a') }, signedIn: true },
  'mixed, cloud mode': { local: { ...selfhostLocal, backendMode: 'cloud', [authKey]: session('a') }, signedIn: true },
  'cloud only': { local: { backendMode: 'cloud', backendMigration: 1, selfhost: { serverUrl: '', apiKey: '', notifyCrawlDone: true, pollInterval: 5 },
    [authKey]: session('a') }, signedIn: true },
  'logged out': { local: { backendMode: 'cloud', backendMigration: 1 }, signedIn: false },
};
const legacyKeys = ['backendMode', 'backendMigration', 'selfhost', 'srCrawlState', 'selfhostBlocked', 'wasCrawling', 'serverUrl', 'apiKey', 'notifyCrawlDone', 'pollInterval'];

for (const [name, scenario] of Object.entries(scenarios)) {
  test(`migration from 1.2.6 (${name}): no PC request, PC leftovers gone, cloud kept, only the selfhost keys removed`, async () => {
    const app = await worker({ local: { ...scenario.local, ...survivors.local }, sync: { ...survivors.sync, ...config, backendMode: 'selfhost' },
      legacy: true, seedAlarms: ['safetyreport_poll'], seedNotices: ['sr-crawl-done-1', 'foreign-notice'], granted: { origins: PC_ORIGINS, permissions: ['notifications'] },
      fetchImpl: async url => { throw new Error('unexpected request ' + url); } });
    const state = await app.send({ type: 'STATUS' });
    assert.equal(state.signedIn, scenario.signedIn);
    assert.equal(app.calls.filter(call => call.url).length, 0, 'zero network requests, PC or otherwise, while updating');
    assert.equal(app.alarms.size, 0);
    assert.deepEqual([...app.notices.keys()], ['foreign-notice'], 'only the crawl notifications are cleared');
    assert.deepEqual(app.grants, { origins: [], permissions: [] });
    for (const removed of app.removedPermissions) assert.ok(![`${SUPA}/*`, 'https://www.safetyreport.go.kr/*'].some(o => removed.origins?.includes(o)));
    for (const key of legacyKeys) assert.equal(app.stores.local[key], undefined, `local.${key}`);
    for (const key of ['serverUrl', 'apiKey', 'backendMode', 'notifyCrawlDone', 'pollInterval', 'selfhost']) assert.equal(app.stores.sync[key], undefined, `sync.${key}`);
    assert.equal(app.stores.local.srStatusCache?.identity?.startsWith('selfhost:') ?? false, false);
    assert.deepEqual(app.stores.local.other, { keep: true });
    assert.equal(app.stores.sync.theme, 'dark');
    if (scenario.local[authKey]) assert.deepEqual(app.stores.local[authKey], scenario.local[authKey], 'the cloud session is untouched');
    assert.equal(app.stores.local.srMigration, 1);
    assert.equal(app.calls.some(call => call.cleared), false, 'storage.clear() is never used');
    assert.equal(app.badges.at(-1), '');
  });
}
test('migration: running again changes nothing, and the cloud STATUS cache from 1.2.6 stays usable', async () => {
  const cache = { identity: 'cloud:a', at: Date.now(), result: { connected: true, signedIn: true, error: null, name: '테스트 계정' } };
  const app = await worker({ local: { ...selfhostLocal, [authKey]: session('a'), srStatusCache: cache }, sync: config, legacy: true, granted: { origins: PC_ORIGINS, permissions: [] } });
  const cleaned = { identity: 'cloud:a', at: cache.at, result: { connected: true, signedIn: true, error: null, userId: 'a' } };
  assert.deepEqual(app.stores.local.srStatusCache, cleaned);
  assert.equal(JSON.stringify(app.stores.local.srStatusCache).includes('테스트 계정'), false);
  assert.equal('name' in app.stores.local.srStatusCache.result, false);
  const again = await worker({ local: app.stores.local, sync: app.stores.sync, legacy: true });
  assert.deepEqual(again.stores.local, app.stores.local);
  assert.equal(again.removedPermissions.length, 0, 'the recorded version skips every step');
  const status = await again.send({ type: 'STATUS' });
  assert.equal(status.signedIn, true);
  assert.equal(status.name, undefined);
  assert.equal(status.userId, 'a');
  assert.equal(again.calls.filter(call => call.auth === 'getSession').length, 0, 'the cached STATUS needs no session read');
});
test('migration: without the alarms/notifications APIs (permissions removed) cloud still initializes', async () => {
  const app = await worker({ local: { ...selfhostLocal, [authKey]: session('a') }, sync: config, legacy: false, granted: { origins: PC_ORIGINS, permissions: ['notifications'] } });
  assert.equal(app.chrome.alarms, undefined); assert.equal(app.chrome.notifications, undefined);
  assert.equal(app.stores.local.srMigration, 1);
  assert.equal((await app.send({ type: 'STATUS' })).signedIn, true);
  assert.equal(app.stores.local.selfhost, undefined);
});
test('migration: a failing permission cleanup does not block cloud and the rest still finishes', async () => {
  const app = await worker({ local: { ...selfhostLocal, [authKey]: session('a') }, sync: config, legacy: true, seedAlarms: ['safetyreport_poll'],
    granted: { origins: PC_ORIGINS, permissions: ['notifications'] }, failPermissionRemove: true });
  assert.equal((await app.send({ type: 'STATUS' })).signedIn, true);
  assert.equal(app.alarms.size, 0); assert.equal(app.stores.local.selfhost, undefined); assert.equal(app.stores.sync.apiKey, undefined);
  assert.equal(app.stores.local.srMigration, 1);
});
for (const area of ['sync', 'local']) {
  test(`migration: interrupted by a ${area} storage failure leaves no version and resumes on the next worker start`, async () => {
    let broken = true;
    const kept = session('a');
    const first = await worker({ local: { ...selfhostLocal, [authKey]: kept, ...survivors.local }, sync: { ...config, ...survivors.sync }, legacy: true,
      seedAlarms: ['safetyreport_poll'], granted: { origins: PC_ORIGINS, permissions: [] },
      failStorageRemove: (where, keys) => broken && where === area && Array.isArray(keys) && keys.includes(area === 'sync' ? 'apiKey' : 'selfhost') });
    assert.equal(first.stores.local.srMigration, undefined, 'not recorded until the last step');
    const trace = first.stores.local.srMigrationError;
    assert.equal(trace.step, area); assert.equal(trace.attempts, 1); assert.equal(trace.code, 'Error');
    assert.doesNotMatch(JSON.stringify(trace), /private|storage failure/, 'no message or secret in the trace');
    if (area === 'sync') for (const key of ['selfhost', 'apiKey', 'serverUrl']) assert.equal(first.stores.local[key], undefined, 'PC secrets in local go before sync is touched');
    assert.equal((await first.send({ type: 'STATUS' })).signedIn, true, 'cloud starts even though the migration did not finish');
    broken = false;
    const second = await worker({ local: first.stores.local, sync: first.stores.sync, legacy: true });
    assert.equal(second.stores.local.srMigration, 1); assert.equal(second.stores.local.srMigrationError, undefined, 'the trace is cleared on success');
    for (const key of legacyKeys) assert.equal(second.stores.local[key], undefined, key);
    assert.equal(second.stores.sync.apiKey, undefined); assert.equal(second.stores.sync.theme, 'dark');
    assert.deepEqual(second.stores.local[authKey], kept); assert.deepEqual(second.stores.local.other, { keep: true });
  });
}
test('migration: a newer recorded version is left alone', async () => {
  const app = await worker({ local: { srMigration: 2, selfhost: config }, legacy: true });
  assert.equal(app.stores.local.srMigration, 2); assert.deepEqual(app.stores.local.selfhost, config);
});
test('1.3.0 code has no PC alarm listener, polling, notification or selfhost network path', () => {
  const collectSources = (dir, prefix = '') => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = `${dir}/${entry.name}`;
    return entry.isDirectory()
      ? collectSources(full, relative)
      : [[relative, readFileSync(full, 'utf8')]];
  });
  const sources = collectSources('src');
  assert.deepEqual(sources.map(([name]) => name).sort(), [
    'background.js',
    'directReport/dialogs.js',
    'directReport/fireMachine.js',
    'directReport/fireUi.js',
    'directReport/lease.js',
    'directReport/refcount.js',
    'directReport/schema.js',
    'directReport/store.js',
    'exifParser.js',
    'infer.js',
    'inferCore.js',
    'migration.js',
    'motoPipeline.js',
    'myReportsClient.js',
    'ortRuntime.js',
    'osdParser.js',
    'osdPipeline.js',
    'pageBridgeEntry.js',
    'platePipeline.js',
    'relay.js',
    'videoPlates.js',
  ]);
  const background = sources.find(([name]) => name === 'background.js')[1];
  for (const pattern of [/alarms/, /notifications\./, /onAlarm/, /X-API-Key/i, /X-SR-/i, /\/crawl\//, /permissions\.request/, /serverUrl/, /apiKey/])
    assert.doesNotMatch(background, pattern, String(pattern));
  for (const [name, source] of sources) {
    if (name === 'background.js' || name === 'migration.js') continue;
    assert.doesNotMatch(source, /selfhost|serverUrl|apiKey|backendMode|pollInterval|crawlStart|SAVE_SERVER|TEST_SERVER|CRAWL_|SET_MODE/, name);
  }
  for (const file of ['options.html', 'options.js', 'popup.html', 'popup.js', 'shared-ui.js'])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /serverUrl|apiKey|backendMode|pollInterval|crawlStart|SAVE_SERVER|TEST_SERVER|CRAWL_|SET_MODE/, file);
  assert.equal(existsSync('contracts/selfhost-compat'), false);
});
test('options explains mobile sharing sync and exposes account ID copy without legacy server wording', () => {
  const html = readFileSync('options.html', 'utf8');
  const privacy = readFileSync('docs/extension-privacy.md', 'utf8');
  const readme = readFileSync('README.md', 'utf8');
  for (const [name, text] of [['options.html', html], ['docs/extension-privacy.md', privacy], ['README.md', readme]])
    assert.doesNotMatch(text, /PC|셀프호스팅|셀프호스트/, name);
  assert.match(html, /id="syncNotice"/);
  assert.match(html, /모바일 앱에서 커뮤니티 공유를 켜면 처리 중인 신고와 처분 결과가 자동으로 연동됩니다\./);
  assert.match(html, /id="accountId"/);
  assert.match(html, /id="copyAccountId"/);
  assert.match(html, /id="accountIdRow"/);
  assert.match(html, /id="secInfo"/);
  assert.match(html, /내 신고\(처리 중·완료\)를 조회합니다/);
  assert.match(html, /href="https:\/\/safemap\.worklazy\.net\/"/);
  assert.match(html, /href="https:\/\/safemap\.worklazy\.net\/community"/);
  assert.match(html, /width="40" height="40"/);
  assert.doesNotMatch(html, /type="password"|id="serverUrl"|id="apiKey"|id="backendMode"|<input/);
});
test('source manifest: only the minimal permissions remain', () => {
  const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage', 'identity', 'clipboardWrite']);
  for (const key of ['optional_permissions', 'optional_host_permissions', 'host_permissions']) assert.equal(manifest[key], undefined, key);
  assert.equal(manifest.minimum_chrome_version, '111');
  const csp = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';";
  assert.equal(manifest.content_security_policy.extension_pages, csp);
  for (const forbidden of ["'unsafe-eval'", 'http:', 'https:', 'blob:', 'data:']) {
    assert.equal(csp.includes(forbidden), false, forbidden);
  }
});
test('migration: repeated failures increase the attempt count in the trace', async () => {
  let broken = true;
  const opts = { local: { selfhost: config }, sync: config, failStorageRemove: (where, keys) => broken && where === 'sync' && Array.isArray(keys) };
  const first = await worker(opts);
  const second = await worker({ ...opts, local: first.stores.local, sync: first.stores.sync });
  assert.equal(second.stores.local.srMigrationError.attempts, 2);
  assert.equal(second.stores.local.srMigrationError.step, 'sync');
});
test('migration: a trace whose own removal failed after the version was recorded is cleaned on the next start', async () => {
  let broken = true;
  const trace = { step: 'sync', code: 'Error', at: 1, attempts: 1 };
  const first = await worker({ local: { selfhost: config, srMigrationError: trace }, sync: config,
    failStorageRemove: (where, keys) => broken && where === 'local' && keys === 'srMigrationError' });
  assert.equal(first.stores.local.srMigration, 1, 'the migration itself finished');
  assert.deepEqual(first.stores.local.srMigrationError, trace, 'the leftover trace could not be removed yet');
  broken = false;
  const second = await worker({ local: first.stores.local, sync: first.stores.sync });
  assert.equal(second.stores.local.srMigrationError, undefined);
  assert.equal(second.stores.local.srMigration, 1);
});
