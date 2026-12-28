import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const executable = process.env.SR_CHROMIUM_PATH || chromium.executablePath();
if (!existsSync(executable)) throw new Error('Set SR_CHROMIUM_PATH to an unpacked-extension-capable Chromium binary.');
const extensionDir = resolve('build');
if (!existsSync(join(extensionDir, 'manifest.json'))) throw new Error('Run npm run build first.');
const manifest = JSON.parse(await readFile(join(extensionDir, 'manifest.json'), 'utf8'));
const expectedOrigin = 'https://example.supabase.co';
assert.ok(manifest.host_permissions?.includes(`${expectedOrigin}/*`),
  'Build with SR_SUPABASE_URL=https://example.supabase.co and SR_SUPABASE_PUBLISHABLE_KEY=sb_publishable_example_ci_key first.');
const authKey = `sb-${new URL(expectedOrigin).hostname.split('.')[0]}-auth-token`;
const testUserId = '11111111-2222-4333-8444-555555555555';
const summaryFixture = await readFile(resolve('contracts/my-reports/fixtures/summary-first-page.json'), 'utf8');
const session = JSON.stringify({
  access_token: 'mock-access-token',
  refresh_token: 'mock-refresh-token',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: testUserId, user_metadata: { full_name: '시험 사용자' } },
});

const profile = await mkdtemp(join(tmpdir(), 'sr-popup-ipc-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: executable,
  headless: true,
  args: ['--no-sandbox', '--window-size=1280,720', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
});
let cdp = null;
const summaryRequests = [];

const sendFromPage = (page, message) => page.evaluate(msg => new Promise(resolve => {
  chrome.runtime.sendMessage(msg, response => {
    if (chrome.runtime.lastError) resolve({ lastError: chrome.runtime.lastError.message });
    else resolve(response);
  });
}), message);

try {
  const registered = context.waitForEvent('serviceworker');
  registered.catch(() => {});
  const worker = context.serviceWorkers()[0] || await registered;
  const extensionId = new URL(worker.url()).host;

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);

  // 1. Logged-out popup load and direct STATUS round trip through the real service worker.
  await popup.waitForFunction(() => document.getElementById('accountState').textContent === '로그인 필요', null, { timeout: 15000 });
  assert.equal(await popup.locator('#accountState').textContent(), '로그인 필요');
  assert.ok((await popup.locator('#statusDot').getAttribute('class')).includes('sr-status-led--warn'));
  assert.equal(await popup.locator('#login').isVisible(), true);
  assert.equal(await popup.locator('#accountIdChip').evaluate(element => element.hidden), true);
  assert.equal(await popup.locator('#accountIdChip').isVisible(), false);
  const loggedOutStatus = await sendFromPage(popup, { type: 'STATUS', fresh: true });
  assert.deepEqual(loggedOutStatus, { data: { connected: false, signedIn: false, error: null, userId: null } });

  // 2. Unknown/removed messages and request validation round trips.
  assert.deepEqual(await sendFromPage(popup, { type: 'UNKNOWN_IPC_PROBE' }), { error: 'UNKNOWN_MESSAGE' });
  assert.deepEqual(await sendFromPage(popup, { type: 'SET_MODE' }), { error: 'UNKNOWN_MESSAGE' });
  assert.deepEqual(await sendFromPage(popup, { type: 'SEARCH', kind: 'vehicle', query: '12' }), { error: 'INVALID_QUERY' });
  assert.deepEqual(await sendFromPage(popup, { type: 'SUMMARY' }), { error: 'AUTH_REQUIRED' });

  // Intercept the service worker network for the signed-in SUMMARY call.
  const targets = await (async () => {
    cdp = await context.newCDPSession(popup);
    return cdp.send('Target.getTargets');
  })();
  const workerTarget = targets.targetInfos.find(target =>
    target.type === 'service_worker' && target.url === `chrome-extension://${extensionId}/background.js`);
  assert.ok(workerTarget, 'the extension service worker target is available');
  const attached = await cdp.send('Target.attachToTarget', { targetId: workerTarget.targetId, flatten: false });
  let messageId = 0;
  const pending = new Map();
  cdp.on('Target.receivedMessageFromTarget', event => {
    if (event.sessionId !== attached.sessionId) return;
    const data = JSON.parse(event.message);
    if (data.id && pending.has(data.id)) {
      const { resolvePromise } = pending.get(data.id);
      pending.delete(data.id);
      resolvePromise(data);
    }
    if (data.method === 'Fetch.requestPaused') {
      const { requestId, request } = data.params;
      if (request.url.includes('/functions/v1/my-reports/summary')) {
        summaryRequests.push({ url: request.url, method: request.method, postData: request.postData || '' });
      }
      const body = request.url.includes('/functions/v1/my-reports/summary') ? summaryFixture : '{}';
      const headers = [{ name: 'Content-Type', value: 'application/json' }];
      if (request.method === 'OPTIONS') {
        headers.push({ name: 'Access-Control-Allow-Origin', value: '*' });
        headers.push({ name: 'Access-Control-Allow-Headers', value: '*' });
        headers.push({ name: 'Access-Control-Allow-Methods', value: 'POST, GET, OPTIONS' });
      }
      cdp.send('Target.sendMessageToTarget', {
        sessionId: attached.sessionId,
        message: JSON.stringify({
          id: ++messageId,
          method: 'Fetch.fulfillRequest',
          params: {
            requestId,
            responseCode: request.method === 'OPTIONS' ? 204 : 200,
            responseHeaders: headers,
            body: request.method === 'OPTIONS' ? '' : Buffer.from(body).toString('base64'),
          },
        }),
      }).catch(() => {});
    }
  });
  const enabled = await new Promise((resolvePromise, reject) => {
    const id = ++messageId;
    pending.set(id, { resolvePromise, reject });
    cdp.send('Target.sendMessageToTarget', {
      sessionId: attached.sessionId,
      message: JSON.stringify({ id, method: 'Fetch.enable', params: { patterns: [{ urlPattern: `${expectedOrigin}/*` }] } }),
    }).catch(reject);
  });
  assert.equal(enabled.error, undefined, 'Fetch.enable must succeed on the service worker target');

  // 3. Signed-in transition, SUMMARY over the intercepted network, UI render, then logout.
  await popup.evaluate(async ({ key, value }) => {
    await chrome.storage.local.set({ [key]: value });
  }, { key: authKey, value: session });
  const signedInStatus = await sendFromPage(popup, { type: 'STATUS', fresh: true });
  assert.deepEqual(signedInStatus, { data: { connected: true, signedIn: true, error: null, userId: testUserId } });

  await popup.reload();
  await popup.waitForFunction(() => document.getElementById('accountState').textContent === '조회 연결됨', null, { timeout: 15000 });
  assert.equal(await popup.locator('#accountState').textContent(), '조회 연결됨');
  assert.ok((await popup.locator('#statusDot').getAttribute('class')).includes('sr-status-led--ok'));
  assert.equal(await popup.locator('#accountIdChip').isVisible(), true);
  assert.equal(await popup.locator('#accountIdChip').evaluate(element => element.dataset.userId), testUserId);
  assert.ok((await popup.locator('#accountIdChip').textContent()).length > 0);
  assert.ok(summaryRequests.length >= 1, 'popup SUMMARY must reach the intercepted service worker network');
  assert.equal(summaryRequests[0].url, `${expectedOrigin}/functions/v1/my-reports/summary`);
  assert.equal(summaryRequests[0].method, 'POST');
  const summaryBody = JSON.parse(summaryRequests[0].postData);
  assert.equal(summaryBody.cursor, null);
  assert.equal(summaryBody.page_size, 20);
  assert.equal(await popup.locator('.sr-kpi-grid .sr-kpi').count(), 4);
  assert.equal(await popup.locator('.sr-kpi-grid').isVisible(), true);
  const kpiText = await popup.locator('.sr-kpi-grid').textContent();
  assert.ok(kpiText.includes('전체 신고') && kpiText.includes('25%') && kpiText.includes('58.3%'), kpiText);
  assert.equal(await popup.locator('.sr-disposition-card').count(), 1);
  assert.equal(await popup.locator('.sr-disposition-card').isVisible(), true);
  assert.ok(await popup.locator('.sr-disposition-item').count() >= 1);
  assert.ok((await popup.locator('.sr-disposition-card').textContent()).includes('처분 분포'));
  assert.ok(await popup.locator('.sr-record-list .sr-record-key').count() >= 1);
  assert.ok((await popup.locator('#content').textContent()).includes('최근 3일 답변'));

  const logoutResponse = await sendFromPage(popup, { type: 'LOGOUT' });
  assert.deepEqual(logoutResponse, { data: { signedIn: false } });
  const afterLogoutStatus = await sendFromPage(popup, { type: 'STATUS', fresh: true });
  assert.deepEqual(afterLogoutStatus, { data: { connected: false, signedIn: false, error: null, userId: null } });
  await popup.waitForFunction(() => document.getElementById('accountState').textContent === '로그인 필요', null, { timeout: 15000 });
  assert.equal(await popup.locator('#accountState').textContent(), '로그인 필요');
  assert.equal(await popup.locator('#login').isVisible(), true);
  assert.equal(await popup.locator('#accountIdChip').evaluate(element => element.hidden), true);
  assert.ok((await popup.locator('#statusDot').getAttribute('class')).includes('sr-status-led--warn'));

  console.log(JSON.stringify({
    ok: true,
    extensionId,
    loggedOutStatus: loggedOutStatus.data,
    signedInStatus: signedInStatus.data,
    summaryRequests: summaryRequests.length,
    logoutStatus: afterLogoutStatus.data,
  }));
} finally {
  if (cdp) await cdp.detach().catch(() => {});
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
