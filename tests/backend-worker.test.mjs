import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { worker, session, authKey, SUPA } from './worker-harness.mjs';
import { installSameOriginFetchGuard, loadSameOriginBytes } from '../src/ortRuntime.js';
const fixture = name => JSON.parse(readFileSync(`contracts/my-reports/fixtures/${name}.json`,'utf8'));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
test('worker: four-character cloud query reaches server, short-query rejection is explicit, and supported results share flight/cache', async () => {
  let supported = false;
  const app = await worker({ local: { [authKey]: session('a') }, fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body); assert.equal(body.query, '5902');
    return supported
      ? new Response(JSON.stringify({ ...fixture('search-empty'), kind: 'vehicle', query_normalized: '5902' }))
      : new Response(JSON.stringify({ error: { code: 'QUERY_LENGTH' } }), { status: 400 });
  } });
  const query = { type: 'SEARCH', kind: 'vehicle', query: '5902' };
  await assert.rejects(app.send(query, 'content'), /CLOUD_SHORT_VEHICLE_UNSUPPORTED/);
  assert.equal(app.calls.filter(c => c.url).length, 1);
  supported = true;
  const [first, second] = await Promise.all([app.send(query, 'content'), app.send(query, 'content')]);
  assert.equal(first.summary.total, 0); assert.deepEqual(first, second);
  await app.send(query, 'content'); assert.equal(app.calls.filter(c => c.url).length, 2);
});
test('worker: trusted storage and distinct logout; a restart keeps the session without any network call',async()=>{
  const app=await worker({local:{[authKey]:session('a')}});
  assert.equal(app.calls[0].accessLevel.accessLevel,'TRUSTED_CONTEXTS');
  await app.send({type:'LOGOUT'});
  assert.equal(app.stores.local[authKey],undefined);
  const restarted=await worker({local:{...app.stores.local,[authKey]:session('a')}});
  assert.equal((await restarted.send({type:'STATUS'})).signedIn,true);assert.equal(restarted.calls.filter(call=>call.url).length,0);
});
test('worker: content cannot control the extension; removed PC messages and unknown destinations never proxy',async()=>{
  const app=await worker({local:{[authKey]:session('a')}});
  for(const type of ['SUMMARY','LOGIN','LOGOUT','TEST_CLOUD'])await assert.rejects(app.send({type},'content'),/FORBIDDEN/);
  // The PC (selfhost) control messages no longer exist for anyone, including the trusted pages.
  for(const type of ['GET_SETTINGS','SET_MODE','SAVE_SERVER','TEST_SERVER','OPEN_SERVER','CRAWL_STATUS','CRAWL_START','CRAWL_STOP'])
    for(const role of ['trusted','content'])await assert.rejects(app.send({type,serverUrl:'http://192.168.0.2:6819',apiKey:'k'},role),/FORBIDDEN|UNKNOWN_MESSAGE/);
  await assert.rejects(app.send({type:'SEARCH',kind:'vehicle',query:'590',url:'http://evil'},'content'),/INVALID_QUERY/);
  await assert.rejects(app.send({type:'FETCH_URL',url:'http://evil'},'content'),/FORBIDDEN/);
  assert.equal(app.calls.filter(call=>call.url).length,0);
});
test('worker: cloud requests only Supabase, allowlist DTO, own account cache and late response discarded on account change',async()=>{
  let release;
  const raw=fixture('search-vehicle-first-page');raw.secret='PRIVATE';raw.reports.items[0].apiKey='PRIVATE';
  const app=await worker({local:{[authKey]:session('a')},fetchImpl:async(url,options)=>{
    assert.ok(url.startsWith(SUPA));assert.equal(options.headers['X-API-Key'],undefined);assert.equal(options.headers['X-SafetyReport-Protocol'],undefined);
    if(release===undefined)return new Response(JSON.stringify(raw));
    return new Promise(resolve=>{release=()=>resolve(new Response(JSON.stringify(raw)));});
  }});
  const query={type:'SEARCH',kind:'vehicle',query:'12가3456'};
  const data=await app.send(query,'content');assert.equal(data.secret,undefined);assert.equal(data.reports.items[0].apiKey,undefined);
  await app.send(query);assert.equal(app.calls.filter(call=>call.url).length,1);
  await app.chrome.storage.local.set({[authKey]:session('b')});await app.send(query);assert.equal(app.calls.filter(call=>call.url).length,2);
  release=null;const late=app.send({...query,fresh:true});const handled=assert.rejects(late,/STALE_SESSION/);
  while(typeof release!=='function')await new Promise(r=>setTimeout(r,0));
  await app.chrome.storage.local.set({[authKey]:session('c')});release();await handled;
  assert.equal(app.calls.filter(call=>call.url&&!call.url.startsWith(SUPA)).length,0);
  assert.equal(app.calls.filter(call=>call.auth==='signOut').length,0);
});
test('worker: cloud expiry refresh once, gateway 401 retry once, offline and forbidden are errors',async()=>{
  let count=0;
  const app=await worker({local:{[authKey]:session('a')},fetchImpl:async()=>{
    count++;return count===1?new Response(JSON.stringify({error:{code:'SESSION_EXPIRED'}}),{status:401}):new Response(JSON.stringify(fixture('summary-first-page')));
  }});
  await app.send({type:'SUMMARY'});assert.equal(count,2);assert.equal(app.calls.filter(c=>c.auth==='refreshSession').length,1);
  const blocked=await worker({local:{[authKey]:session('a')},fetchImpl:async()=>new Response(JSON.stringify({error:{code:'ACCOUNT_INELIGIBLE'}}),{status:403})});
  await assert.rejects(blocked.send({type:'SUMMARY'}),/ACCESS_DENIED/);
});
test('worker: STATUS after an account change starts a new flight and old completion cannot clear that flight', async () => {
  const old = deferred(), current = deferred(), entered = deferred();
  let reads = 0;
  const app = await worker({ local: { [authKey]: session('a') }, auth: {
    getSession() { reads++; entered.resolve(); return reads === 1 ? old.promise : current.promise; },
  } });
  const first = app.send({ type: 'STATUS' });
  await entered.promise;
  await app.chrome.storage.local.set({ [authKey]: session('b') });
  const second = app.send({ type: 'STATUS' });
  await new Promise(resolve => setTimeout(resolve, 0));
  old.resolve({ data: { session: session('a') } });
  await first;
  const third = app.send({ type: 'STATUS' });
  await new Promise(resolve => setTimeout(resolve, 0));
  current.resolve({ data: { session: session('b') } });
  assert.equal((await second).signedIn, true);
  assert.equal((await third).signedIn, true);
  assert.equal(reads, 2, 'new-generation calls share only their own flight, even after the old flight completes');
});
test('worker: STATUS shows the cached state instantly; it only re-checks when forced, stale, or the account changes',async()=>{
  const app=await worker({local:{[authKey]:session('a')}});
  const reads=()=>app.calls.filter(c=>c.auth==='getSession').length;
  const first=await app.send({type:'STATUS'});
  assert.equal(first.connected,true);assert.equal(first.signedIn,true);assert.equal(first.name,undefined);assert.equal(first.userId,'a');assert.equal(first.backendMode,undefined);
  assert.equal(reads(),1,'the first-ever check must still read the session once');
  const second=await app.send({type:'STATUS'});assert.equal(second.signedIn,true);assert.equal(reads(),1);
  await app.send({type:'STATUS',fresh:true});assert.equal(reads(),2);
  await app.chrome.storage.local.set({[authKey]:session('b')});
  await app.send({type:'STATUS'});assert.equal(reads(),3);
});
test('worker: STATUS carries the account UUID only to trusted pages and never the Kakao name',async()=>{
  const app=await worker({local:{[authKey]:session('abc-user')}});
  const trusted=await app.send({type:'STATUS'},'trusted');
  assert.equal(trusted.connected,true);assert.equal(trusted.signedIn,true);assert.equal(trusted.error,null);
  assert.equal(trusted.userId,'abc-user');assert.equal(trusted.name,undefined);
  assert.equal(Object.keys(trusted).sort().join(','),'connected,error,signedIn,userId');
  const content=await app.send({type:'STATUS'},'content');
  assert.equal(content.connected,true);assert.equal(content.signedIn,true);assert.equal(content.error,null);
  assert.equal(content.name,undefined);assert.equal(content.userId,undefined);assert.equal('userId' in content,false);
  assert.equal(Object.keys(content).sort().join(','),'connected,error,signedIn');
});
test('worker: a legacy srStatusCache name is scrubbed from memory and storage on worker restart',async()=>{
  const at=Date.now();
  const legacy={identity:'cloud:a',at,result:{connected:true,signedIn:true,error:null,name:'테스트 계정'}};
  const app=await worker({local:{[authKey]:session('a'),srStatusCache:legacy},fetchImpl:async()=>{throw new Error('no network expected');}});
  assert.equal(JSON.stringify(app.stores.local.srStatusCache).includes('테스트 계정'),false);
  assert.equal('name' in app.stores.local.srStatusCache.result,false);
  assert.deepEqual(app.stores.local.srStatusCache,{identity:'cloud:a',at,result:{connected:true,signedIn:true,error:null,userId:'a'}});
  const status=await app.send({type:'STATUS'});
  assert.equal(status.name,undefined);assert.equal(status.userId,'a');
  assert.equal(app.calls.filter(c=>c.auth==='getSession').length,0);
  assert.equal(app.calls.filter(c=>c.url).length,0);
  const anonymous=await worker({local:{srStatusCache:{identity:'cloud:anonymous',at,result:{connected:false,signedIn:false,error:null,name:'테스트 계정'}}}});
  assert.equal(anonymous.stores.local.srStatusCache.result.userId,null);
  assert.equal('name' in anonymous.stores.local.srStatusCache.result,false);
});
test('worker: failed refresh never fills the expired account UUID into a signed-out STATUS',async()=>{
  const expired={...session('a'),expires_at:1};
  const app=await worker({local:{[authKey]:expired},auth:{
    refreshSession:async()=>({error:{message:'expired'},data:{session:null}}),
  }});
  const status=await app.send({type:'STATUS'},'trusted');
  assert.equal(status.signedIn,false);assert.equal(status.connected,false);
  assert.equal(status.userId,null);assert.equal(status.name,undefined);
  assert.equal(app.calls.filter(c=>c.auth==='getSession').length,1);
  assert.equal(app.stores.local.srStatusCache.identity,'cloud:a');
  assert.equal(app.stores.local.srStatusCache.result.signedIn,false);
  assert.equal(app.stores.local.srStatusCache.result.userId,null);
  const content=await app.send({type:'STATUS'},'content');
  assert.equal(content.signedIn,false);assert.equal(content.userId,undefined);assert.equal('userId' in content,false);
});
test('worker: old server INVALID_REQUEST falls back once for first-page all scope, not for active-only scope',async()=>{
  const bodies=[];
  const app=await worker({local:{[authKey]:session('a')},fetchImpl:async(_url,options)=>{
    const body=JSON.parse(options.body);bodies.push(body);
    if(body.include_active)return new Response(JSON.stringify({error:{code:'INVALID_REQUEST',message:'x',retryable:false},request_id:'r'}),{status:400});
    return new Response(JSON.stringify(fixture('search-vehicle-first-page')));
  }});
  const result=await app.send({type:'SEARCH',kind:'vehicle',query:'12가3456'});
  assert.equal(result.summary.total,fixture('search-vehicle-first-page').summary.total);
  assert.equal(bodies.length,2);
  assert.equal(bodies[0].include_active,true);assert.equal(bodies[0].status_scope,'all');
  assert.equal('include_active' in bodies[1],false);assert.equal('status_scope' in bodies[1],false);

  const numberBodies=[];
  const numberApp=await worker({local:{[authKey]:session('a')},fetchImpl:async(_url,options)=>{
    const body=JSON.parse(options.body);numberBodies.push(body);
    if(body.include_active)return new Response(JSON.stringify({error:{code:'INVALID_REQUEST'}}),{status:400});
    return new Response(JSON.stringify(fixture('numbers-first-page')));
  }});
  const numbers=await numberApp.send({type:'NUMBERS',kind:'vehicle',query:'12가3456'});
  assert.equal(numbers.route,'numbers');
  assert.equal(numberBodies.length,2);
  assert.equal(numberBodies[0].include_active,true);assert.equal(numberBodies[0].status_scope,'all');
  assert.equal('include_active' in numberBodies[1],false);assert.equal('status_scope' in numberBodies[1],false);

  const activeBodies=[];
  const activeApp=await worker({local:{[authKey]:session('a')},fetchImpl:async(_url,options)=>{
    activeBodies.push(JSON.parse(options.body));
    return new Response(JSON.stringify({error:{code:'INVALID_REQUEST',message:'x',retryable:false},request_id:'r'}),{status:400});
  }});
  await assert.rejects(activeApp.send({type:'SEARCH',kind:'vehicle',query:'12가3456',status_scope:'active'}),/REQUEST_FAILED/);
  assert.equal(activeBodies.length,1);
  assert.equal(activeBodies[0].include_active,true);assert.equal(activeBodies[0].status_scope,'active');

  const cursorBodies=[];
  const cursorApp=await worker({local:{[authKey]:session('a')},fetchImpl:async(_url,options)=>{
    cursorBodies.push(JSON.parse(options.body));
    return new Response(JSON.stringify({error:{code:'INVALID_REQUEST',message:'x',retryable:false},request_id:'r'}),{status:400});
  }});
  await assert.rejects(cursorApp.send({type:'SEARCH',kind:'vehicle',query:'12가3456',cursor:'abc.def'}),/REQUEST_FAILED/);
  assert.equal(cursorBodies.length,1);
});
test('worker: a cached STATUS survives a worker restart without any network call; a changed account does not reuse it',async()=>{
  const app=await worker({local:{[authKey]:session('a')}});
  const first=await app.send({type:'STATUS'});assert.equal(first.signedIn,true);
  const restarted=await worker({local:app.stores.local,fetchImpl:async()=>{throw new Error('no network expected after a restart');}});
  const reads=()=>restarted.calls.filter(c=>c.auth==='getSession').length;
  assert.equal((await restarted.send({type:'STATUS'})).signedIn,true);assert.equal(reads(),0);assert.equal(restarted.calls.filter(c=>c.url).length,0);
  const other=await worker({local:{...app.stores.local,[authKey]:session('b')}});
  await other.send({type:'STATUS'});assert.equal(other.calls.filter(c=>c.auth==='getSession').length,1);
});
test('real Supabase SDK: abort + account change does not let an old refresh retry send or persist tokens',async()=>{
  let release;
  const expired=JSON.stringify({...session('a'),expires_at:1});
  const app=await worker({realSdk:true,local:{[authKey]:expired},fetchImpl:async(url)=>{
    if(url.includes('/auth/v1/token'))return new Promise(resolve=>{release=()=>resolve(new Response(JSON.stringify({...session('a'),access_token:'late-new-access',refresh_token:'late-new-refresh',expires_in:3600,token_type:'bearer'})));});
    return new Response('{}');
  }});
  const pending=app.send({type:'SUMMARY'}),rejection=assert.rejects(pending,/STALE_SESSION/);
  while(!release)await new Promise(r=>setTimeout(r,0));
  const other=JSON.stringify(session('b'));
  await app.chrome.storage.local.set({[authKey]:other});release();await rejection;
  assert.equal(app.calls.filter(c=>c.url?.includes('/auth/v1/token')).length,1);assert.equal(app.stores.local[authKey],other);
});
test('real Supabase SDK: a late response body cannot persist refreshed tokens after an account change',async()=>{
  let release;
  const expired=JSON.stringify({...session('a'),expires_at:1});
  const app=await worker({realSdk:true,local:{[authKey]:expired},fetchImpl:async(url)=>{
    assert.ok(url.includes('/auth/v1/token'));
    const response=new Response('{}');
    response.json=()=>new Promise(resolve=>{release=()=>resolve({...session('a'),access_token:'late-new-access',refresh_token:'late-new-refresh',expires_in:3600,token_type:'bearer'});});
    return response;
  }});
  const pending=app.send({type:'SUMMARY'}),rejection=assert.rejects(pending,/STALE_SESSION/);
  while(!release)await new Promise(r=>setTimeout(r,0));
  const other=JSON.stringify(session('b'));
  await app.chrome.storage.local.set({[authKey]:other});release();await rejection;
  assert.equal(app.stores.local[authKey],other);assert.equal(app.calls.filter(c=>c.url).length,1);
});
test('worker: explicit offline logout clears own local session',async()=>{
  const app=await worker({local:{[authKey]:JSON.stringify(session('a'))},auth:{signOut:async()=>({error:{message:'offline'}})}});
  await app.send({type:'LOGOUT'});assert.equal(app.stores.local[authKey],undefined);
});
test('worker: official HTTP and HTTPS pages can query but cannot access credentials or control the extension',async()=>{
  const app=await worker({local:{[authKey]:session('a')},fetchImpl:async()=>Response.json(fixture('search-vehicle-first-page'))});
  // The real site serves identical content on the bare host (no redirect either way); both must work.
  for(const url of ['http://www.safetyreport.go.kr/#report','https://www.safetyreport.go.kr/#report','http://safetyreport.go.kr/#report','https://safetyreport.go.kr/#report']){
    const result=await app.send({type:'SEARCH',kind:'vehicle',query:'12가3456'},'content',{url});
    assert.equal(result.summary.total,fixture('search-vehicle-first-page').summary.total);
    assert.equal(result.apiKey,undefined);assert.equal(result.access_token,undefined);
    for(const type of ['LOGIN','LOGOUT','TEST_CLOUD','SUMMARY'])await assert.rejects(app.send({type},'content',{url}),/FORBIDDEN/);
  }
  const networkCount=app.calls.filter(call=>call.url).length;
  for(const sender of [
    {url:'https://www.safetyreport.go.kr.evil.example/'},
    {url:'https://safetyreport.go.kr.evil.example/'},
    {url:'https://www.safetyreport.go.kr@evil.example/'},
    {url:'https://evil.example/www.safetyreport.go.kr/'},
    {url:'ftp://www.safetyreport.go.kr/'},
    {url:'ftp://safetyreport.go.kr/'},
    {url:'https://wwwsafetyreport.go.kr/'},
    {url:'https://www.safetyreport.go.kr:444/'},
    {url:'http://www.safetyreport.go.kr/',frameId:1},
    {url:'https://www.safetyreport.go.kr/',id:'another-extension'},
  ])await assert.rejects(app.send({type:'SEARCH',kind:'vehicle',query:'12가3456'},'content',sender),/MESSAGE_REJECTED/);
  assert.equal(app.calls.filter(call=>call.url).length,networkCount);
});
test('worker: relay and content roles enforce strict DR_* boundaries, HTTPS-only portal DR, and zero-getAll IDB cursor streaming', async () => {
  const app = await worker({ local: { [authKey]: session('secret-account-id') }, fetchImpl: async () => { throw new Error('no network expected'); } });
  const relay = (message, overrides = {}) => app.send(message, 'relay', overrides);
  const httpsPortal = (message, overrides = {}) => app.send(message, 'content', {
    url: 'https://www.safetyreport.go.kr/#safereport/safereport3',
    frameId: 0,
    tab: { id: 101 },
    ...overrides,
  });
  const httpPortal = (message, overrides = {}) => app.send(message, 'content', {
    url: 'http://www.safetyreport.go.kr/#safereport/safereport3',
    frameId: 0,
    tab: { id: 102 },
    ...overrides,
  });

  const relayStatusInitial = await relay({ type: 'DR_STATUS' });
  assert.deepEqual(Object.keys(relayStatusInitial).sort(), ['connected', 'leaseActive', 'nowMs', 'signedIn', 'version']);
  assert.equal(relayStatusInitial.version, 1);
  assert.equal(relayStatusInitial.signedIn, true);
  assert.equal(relayStatusInitial.connected, true);
  assert.equal(relayStatusInitial.leaseActive, false);
  for (const forbiddenKey of ['ownerId', 'lease', 'fencingToken', 'tabId', 'userId']) {
    assert.equal(Object.hasOwn(relayStatusInitial, forbiddenKey), false, forbiddenKey);
  }
  assert.equal(JSON.stringify(relayStatusInitial).includes('secret-account-id'), false);
  assert.equal(JSON.stringify(relayStatusInitial).includes('private-access'), false);

  for (const type of ['LOGIN', 'LOGOUT', 'SUMMARY', 'TEST_CLOUD', 'STATUS', 'OPEN_STUDIO']) {
    await assert.rejects(relay({ type }), /FORBIDDEN/);
  }
  await assert.rejects(relay({ type: 'SEARCH', kind: 'vehicle', query: '12가3456' }), /FORBIDDEN/);
  await assert.rejects(relay({ type: 'NUMBERS', kind: 'vehicle', query: '12가3456' }), /FORBIDDEN/);

  for (const forbiddenMethod of [
    'listShots',
    'getShot',
    'readBlobChunk',
    'updateShotState',
    'deleteShot',
    'setMeta',
    'getMeta',
    'runStartupCleanup',
    'getBlobMeta',
    'hasBlobBinary',
    'appendJournal',
    'listJournal',
    'getStatusSummary',
  ]) {
    await assert.rejects(
      relay({ type: 'DR_STORE_RPC', method: forbiddenMethod, params: {} }),
      /^Error: FORBIDDEN_METHOD$/,
      forbiddenMethod,
    );
  }
  for (const leaseMsg of [
    { type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-a', tabId: 1 },
    { type: 'DR_LEASE_RELEASE', ownerId: 'owner-a' },
    { type: 'DR_LEASE_VERIFY', ownerId: 'owner-a', fencingToken: 1 },
  ]) {
    await assert.rejects(relay(leaseMsg), /^Error: FORBIDDEN_METHOD$/, leaseMsg.type);
  }

  // HTTP portal cannot invoke any DR_* message or connect to sr-dr-blob-stream.
  for (const url of ['http://www.safetyreport.go.kr/#safereport/safereport3', 'http://safetyreport.go.kr/#safereport/safereport3']) {
    for (const msg of [
      { type: 'DR_STATUS' },
      { type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-http' },
      { type: 'DR_LEASE_VERIFY', ownerId: 'owner-http', fencingToken: 1 },
      { type: 'DR_LEASE_RELEASE', ownerId: 'owner-http' },
      { type: 'DR_STORE_RPC', method: 'listShots', params: {} },
    ]) {
      await assert.rejects(httpPortal(msg, { url }), /^Error: FORBIDDEN$/);
    }
    const httpPort = app.connectPort('content', { url });
    assert.equal(httpPort.isDisconnected(), true);
  }

  // HTTPS portal receives bootSessionId and monoNowMs in DR_STATUS without userId.
  const portalStatus = await httpsPortal({ type: 'DR_STATUS' });
  assert.deepEqual(
    Object.keys(portalStatus).sort(),
    ['bootSessionId', 'connected', 'fencingToken', 'lease', 'leaseActive', 'monoNowMs', 'nowMs', 'ownerId', 'signedIn', 'version'],
  );
  assert.match(portalStatus.bootSessionId, /^sw-/);
  assert.equal(Number.isInteger(portalStatus.monoNowMs), true);
  assert.equal(Object.hasOwn(portalStatus, 'userId'), false);
  assert.equal(JSON.stringify(portalStatus).includes('secret-account-id'), false);

  // Relay writes a blob via allowed store methods + port writeChunk; HTTPS portal reads via port readChunk.
  const payloadBytes = new TextEncoder().encode('streamed-via-idb-cursor');
  const payloadBase64 = Buffer.from(payloadBytes).toString('base64');
  const begun = await relay({
    type: 'DR_STORE_RPC',
    method: 'beginBlobWrite',
    params: { path: 'shots/v.mp4', totalBytes: payloadBytes.length, mimeType: 'video/mp4' },
  });
  assert.equal(begun.storageBackend, 'idb');
  assert.equal(begun.totalBytes, payloadBytes.length);

  const relayPort = app.connectPort('relay');
  assert.equal(relayPort.isDisconnected(), false);
  const writeAck = await relayPort.request({ op: 'writeChunk', blobId: begun.blobId, index: 0, dataBase64: payloadBase64 });
  assert.equal(writeAck.ok, true);
  const relayForbiddenRead = await relayPort.request({ op: 'readChunk', blobId: begun.blobId, index: 0 });
  assert.deepEqual(relayForbiddenRead, { id: 2, ok: false, error: 'FORBIDDEN_METHOD' });

  const committed = await relay({
    type: 'DR_STORE_RPC',
    method: 'commitBlobWrite',
    params: { blobId: begun.blobId },
  });
  assert.equal(committed.state, 'ready');

  const relaySavedInitial = JSON.parse(JSON.stringify(await relay({
    type: 'DR_STORE_RPC',
    method: 'saveShotGroup',
    params: {
      groupId: 'g-1',
      groupSize: 1,
      shots: [{
        shotId: 's-1',
        order: 1,
        plate: '12가3456',
        attachments: [{ blobId: begun.blobId, role: 'video', name: 'v.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
      }],
    },
  })));
  assert.deepEqual(Object.keys(relaySavedInitial).sort(), ['savedCount', 'shots', 'skippedShotIds']);
  assert.equal(relaySavedInitial.savedCount, 1);
  assert.deepEqual(relaySavedInitial.skippedShotIds, []);
  assert.equal(relaySavedInitial.shots.length, 1);
  assert.equal(relaySavedInitial.shots[0].shotId, 's-1');
  assert.equal(relaySavedInitial.shots[0].state, 'queued');

  // HTTPS portal cannot write blobs/shots, but can read shots, blob meta, chunks, cleanup and deleteQueuedShot.
  for (const studioOnly of ['beginBlobWrite', 'commitBlobWrite', 'abortBlobWrite', 'saveShotGroup']) {
    await assert.rejects(
      httpsPortal({ type: 'DR_STORE_RPC', method: studioOnly, params: {} }),
      /^Error: FORBIDDEN_METHOD$/,
      studioOnly,
    );
  }
  await assert.rejects(httpsPortal({ type: 'DR_PLATE_DUPLICATE_COUNT', plate: '12가3456' }), /^Error: FORBIDDEN_METHOD$/);
  await assert.rejects(httpsPortal({ type: 'DR_OPEN_PORTAL_TAB' }), /^Error: FORBIDDEN_METHOD$/);

  const listed = await httpsPortal({ type: 'DR_STORE_RPC', method: 'listShots', params: { sort: 'order' } });
  assert.equal(listed.length, 1);
  assert.equal(await httpsPortal({ type: 'DR_STORE_RPC', method: 'hasBlobBinary', params: { blobId: begun.blobId } }), true);

  const portalPort = app.connectPort('content', { url: 'https://safetyreport.go.kr/#safereport/safereport3' });
  assert.equal(portalPort.isDisconnected(), false);
  const portalForbiddenWrite = await portalPort.request({ op: 'writeChunk', blobId: begun.blobId, index: 0, dataBase64: payloadBase64 });
  assert.deepEqual(portalForbiddenWrite, { id: 1, ok: false, error: 'FORBIDDEN_METHOD' });
  const portalRead = await portalPort.request({ op: 'readChunk', blobId: begun.blobId, index: 0 });
  assert.equal(portalRead.ok, true);
  assert.equal(portalRead.dataBase64, payloadBase64);

  const relayReordered = await relay({ type: 'DR_STORE_RPC', method: 'reorderQueuedShots', params: { shotIds: ['s-1'] } });
  assert.deepEqual(relayReordered, { reordered: true, shotIds: ['s-1'] });
  const relayDeleted = await relay({ type: 'DR_STORE_RPC', method: 'deleteQueuedShot', params: { shotId: 's-1' } });
  assert.deepEqual(relayDeleted, { shotId: 's-1', deleted: true, releasedBlobIds: [begun.blobId] });
  assert.equal(await httpsPortal({ type: 'DR_STORE_RPC', method: 'hasBlobBinary', params: { blobId: begun.blobId } }), false);

  const chunkStats = app.idbStats('sr-direct-report-blobs', 'chunks');
  assert.ok(chunkStats, 'chunks objectStore exists');
  assert.equal(chunkStats.getAll, 0, 'createSwIdbBinaryBackend must never call store.getAll()');
  assert.ok(chunkStats.openKeyCursor > 0, 'hasBinary/listBinaryIds/deleteBinary must use openKeyCursor');
  assert.ok(chunkStats.openCursor > 0, 'inspectChunks must use openCursor');
  assert.equal(app.calls.filter(call => call.url).length, 0);
});

test('worker: portal lease uses sender.tab.id on content role, verifies fencingToken, and hides lease details from relay DR_STATUS', async () => {
  const app = await worker({ local: { [authKey]: session('a') } });
  const portalTab1 = message => app.send(message, 'content', {
    url: 'https://www.safetyreport.go.kr/#safereport/safereport3',
    frameId: 0,
    tab: { id: 101 },
  });
  const portalTab2 = message => app.send(message, 'content', {
    url: 'https://safetyreport.go.kr/#safereport/safereport3',
    frameId: 0,
    tab: { id: 202 },
  });
  const relay = message => app.send(message, 'relay');

  // Spoofed tabId in message must be ignored in favor of sender.tab.id.
  const first = await portalTab1({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-a', tabId: 9999 });
  assert.equal(first.acquired, true);
  assert.equal(first.lease.ownerId, 'owner-a');
  assert.equal(first.lease.tabId, 101);
  assert.equal(first.lease.fencingToken, 1);
  assert.ok(first.lease.expiresAtMs > Date.now());

  const verifiedOk = await portalTab1({ type: 'DR_LEASE_VERIFY', ownerId: 'owner-a', fencingToken: 1 });
  assert.equal(verifiedOk.valid, true);
  assert.equal(verifiedOk.reason, null);
  assert.equal(verifiedOk.lease.tabId, 101);

  const verifiedBadToken = await portalTab1({ type: 'DR_LEASE_VERIFY', ownerId: 'owner-a', fencingToken: 2 });
  assert.equal(verifiedBadToken.valid, false);
  assert.equal(verifiedBadToken.reason, 'FENCING_TOKEN_MISMATCH');

  const verifiedBadOwner = await portalTab2({ type: 'DR_LEASE_VERIFY', ownerId: 'owner-b', fencingToken: 1 });
  assert.equal(verifiedBadOwner.valid, false);
  assert.equal(verifiedBadOwner.reason, 'LEASE_OWNER_MISMATCH');

  const renewed = await portalTab1({
    type: 'DR_LEASE_ACQUIRE',
    ownerId: 'owner-a',
    tabId: 8888,
    expectedFencingToken: 1,
  });
  assert.equal(renewed.acquired, true);
  assert.equal(renewed.lease.tabId, 101);
  assert.equal(renewed.lease.fencingToken, 1);
  assert.ok(renewed.lease.expiresAtMs >= first.lease.expiresAtMs);

  const mismatchAcquire = await portalTab1({
    type: 'DR_LEASE_ACQUIRE',
    ownerId: 'owner-a',
    expectedFencingToken: 77,
  });
  assert.equal(mismatchAcquire.acquired, false);
  assert.equal(mismatchAcquire.reason, 'FENCING_TOKEN_MISMATCH');

  const conflict = await portalTab2({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-b', tabId: 7777 });
  assert.equal(conflict.acquired, false);
  assert.equal(conflict.reason, 'LEASE_HELD');
  assert.equal(conflict.lease.ownerId, 'owner-a');
  assert.equal(conflict.lease.fencingToken, 1);

  const rejectedRelease = await portalTab2({ type: 'DR_LEASE_RELEASE', ownerId: 'owner-b' });
  assert.equal(rejectedRelease.released, false);
  assert.equal(rejectedRelease.reason, 'NOT_LEASE_OWNER');

  // While lease is active, relay DR_STATUS sees leaseActive=true without ownerId/lease/fencingToken/tabId/userId.
  const relayStatusDuringLease = await relay({ type: 'DR_STATUS' });
  assert.equal(relayStatusDuringLease.leaseActive, true);
  assert.deepEqual(Object.keys(relayStatusDuringLease).sort(), ['connected', 'leaseActive', 'nowMs', 'signedIn', 'version']);

  const contentStatus = await portalTab1({ type: 'DR_STATUS' });
  assert.equal(contentStatus.leaseActive, true);
  assert.equal(contentStatus.lease.ownerId, 'owner-a');
  assert.equal(contentStatus.fencingToken, 1);

  const released = await portalTab1({ type: 'DR_LEASE_RELEASE', ownerId: 'owner-a' });
  assert.equal(released.released, true);
  assert.equal(released.lease, null);

  const second = await portalTab2({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-b', tabId: 5555 });
  assert.equal(second.acquired, true);
  assert.equal(second.lease.ownerId, 'owner-b');
  assert.equal(second.lease.tabId, 202);
  assert.equal(second.lease.fencingToken, 2);

  await app.chrome.storage.session.set({
    srDrPortalLease: { ...second.lease, expiresAtMs: Date.now() - 1 },
  });
  const expiredVerify = await portalTab2({ type: 'DR_LEASE_VERIFY', ownerId: 'owner-b', fencingToken: 2 });
  assert.equal(expiredVerify.valid, false);
  assert.equal(expiredVerify.reason, 'LEASE_EXPIRED');

  const afterExpiry = await portalTab1({ type: 'DR_LEASE_ACQUIRE', ownerId: 'owner-a' });
  assert.equal(afterExpiry.acquired, true);
  assert.equal(afterExpiry.lease.ownerId, 'owner-a');
  assert.equal(afterExpiry.lease.tabId, 101);
  assert.equal(afterExpiry.lease.fencingToken, 3);
});

test('worker: DR_PLATE_DUPLICATE_COUNT returns unified count=activeCount and non-negative 0 counts when signed out', async () => {
  const activeFixture = fixture('search-vehicle-active-first-page');
  const requests = [];
  const app = await worker({
    local: { [authKey]: session('user-secret-123') },
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify(activeFixture));
    },
  });
  const relay = message => app.send(message, 'relay');
  const first = await relay({ type: 'DR_PLATE_DUPLICATE_COUNT', plate: '12가3456' });
  const clean = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(Object.keys(first).sort(), ['activeCount', 'count', 'recent7dCount', 'signedIn', 'total']);
  assert.equal(first.count, first.activeCount);
  assert.deepEqual(clean(first), {
    signedIn: true,
    count: activeFixture.summary.active_counts.total,
    total: activeFixture.plate_stats.total_all,
    activeCount: activeFixture.summary.active_counts.total,
    recent7dCount: activeFixture.plate_stats.recent_7d_count,
  });
  const serialized = JSON.stringify(first);
  for (const secret of ['user-secret-123', 'private-access', 'private-refresh', '12가3456', 'SPP-']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.kind, 'vehicle');
  assert.equal(requests[0].body.query, '12가3456');
  assert.equal(requests[0].body.status_scope, 'all');

  const cached = await relay({ type: 'DR_PLATE_DUPLICATE_COUNT', query: '12가3456' });
  assert.deepEqual(clean(cached), clean(first));
  assert.equal(requests.length, 1, 'the 60 second my-reports cache must serve the repeated query');

  const signedOut = await worker({ local: {} });
  const empty = await signedOut.send({ type: 'DR_PLATE_DUPLICATE_COUNT', plate: '12가3456' }, 'relay');
  assert.deepEqual(clean(empty), { signedIn: false, count: 0, activeCount: 0, total: 0, recent7dCount: null });
  assert.equal(signedOut.calls.filter(call => call.url).length, 0);
});

test('worker: OPEN_STUDIO and DR_OPEN_PORTAL_TAB open only their fixed target URLs for permitted roles', async () => {
  const opened = [];
  const app = await worker({});
  app.chrome.tabs.create = async options => {
    opened.push(options);
    return { id: 70 + opened.length };
  };
  const clean = value => JSON.parse(JSON.stringify(value));
  const trusted = await app.send({ type: 'OPEN_STUDIO' });
  assert.deepEqual(clean(trusted), { opened: true, url: 'https://safemap.worklazy.net/studio' });
  const content = await app.send({ type: 'OPEN_STUDIO' }, 'content');
  assert.deepEqual(clean(content), { opened: true, url: 'https://safemap.worklazy.net/studio' });
  await assert.rejects(app.send({ type: 'OPEN_STUDIO' }, 'relay'), /FORBIDDEN/);

  const portalFromRelay = await app.send({ type: 'DR_OPEN_PORTAL_TAB', url: 'https://evil.example/phish' }, 'relay');
  assert.deepEqual(clean(portalFromRelay), {
    opened: true,
    reused: false,
    tabId: 73,
    url: 'https://www.safetyreport.go.kr/#safereport/safereport3',
  });
  const portalFromTrusted = await app.send({ type: 'DR_OPEN_PORTAL_TAB' }, 'trusted');
  assert.deepEqual(clean(portalFromTrusted), {
    opened: true,
    reused: false,
    tabId: 74,
    url: 'https://www.safetyreport.go.kr/#safereport/safereport3',
  });
  await assert.rejects(app.send({ type: 'DR_OPEN_PORTAL_TAB' }, 'content'), /^Error: FORBIDDEN_METHOD$/);

  assert.deepEqual(clean(opened), [
    { url: 'https://safemap.worklazy.net/studio' },
    { url: 'https://safemap.worklazy.net/studio' },
    { url: 'https://www.safetyreport.go.kr/#safereport/safereport3' },
    { url: 'https://www.safetyreport.go.kr/#safereport/safereport3' },
  ]);
  const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
  assert.equal(manifest.permissions.includes('tabs'), false);
});

test('manifest: official HTTP/HTTPS injection and Shadow DOM resources share the same exact host scope, while relay WAR excludes safetyreport.go.kr and remote HTTP',()=>{
  const manifest=JSON.parse(readFileSync('manifest.json','utf8'));
  // The real site serves identical content with and without "www" (no redirect either way).
  const sites=['http://www.safetyreport.go.kr/*','https://www.safetyreport.go.kr/*','http://safetyreport.go.kr/*','https://safetyreport.go.kr/*'];
  assert.equal(manifest.content_scripts.length,2);
  assert.deepEqual(manifest.content_scripts[0],{
    matches:sites,js:['shared-ui.js','autofill-ui.js','content.js'],css:['content.css'],run_at:'document_idle',all_frames:false,
  });
  assert.deepEqual(manifest.content_scripts[1],{
    matches:sites,js:['page-bridge.js'],run_at:'document_idle',world:'MAIN',all_frames:false,
  });
  assert.equal(manifest.web_accessible_resources.length,3);
  assert.deepEqual(manifest.web_accessible_resources[0],{resources:['ui-tokens.css','ui-components.css'],matches:sites});
  assert.deepEqual(manifest.web_accessible_resources[1],{resources:['infer.html','infer.js','ort/ort-wasm-simd-threaded.wasm','ort/ort-wasm-simd-threaded.mjs','models/plate_det_r6_fp32.onnx','models/plate_rec_hd_v8_fp32.onnx','models/moto_rec_v6_fp32.onnx','models/moto_config.json','models/osd_det_v4_fp32.onnx','models/osd_rec_v3_fp32.onnx','models/osd_config.json'],matches:sites,use_dynamic_url:true});
  const relayMatches=[
    'https://safemap.worklazy.net/*',
    'https://safemap-dev.worklazy.net/*',
    'http://localhost:*/*',
    'http://127.0.0.1:*/*',
  ];
  assert.deepEqual(manifest.web_accessible_resources[2],{resources:['relay.html','relay.js'],matches:relayMatches});
  assert.equal(manifest.web_accessible_resources[2].matches.some(m => m.includes('safetyreport.go.kr')), false);
  assert.equal(
    manifest.web_accessible_resources[2].matches.filter(m => m.startsWith('http://')).every(m => m === 'http://localhost:*/*' || m === 'http://127.0.0.1:*/*'),
    true,
  );
  assert.equal(Object.hasOwn(manifest.web_accessible_resources[2],'use_dynamic_url'),false);
  assert.equal(manifest.permissions.includes('cookies'),false);
  assert.equal(manifest.permissions.includes('webRequest'),false);
  assert.deepEqual(manifest.permissions,['storage','identity','clipboardWrite']);
  for(const key of ['optional_permissions','optional_host_permissions','host_permissions','externally_connectable','cross_origin_embedder_policy','cross_origin_opener_policy']){
    assert.equal(manifest[key],undefined,key);
  }
  const csp="script-src 'self' 'wasm-unsafe-eval'; object-src 'self';";
  assert.equal(manifest.content_security_policy.extension_pages,csp);
  for(const forbidden of ["'unsafe-eval'",'http:','https:','blob:','data:'])assert.equal(csp.includes(forbidden),false,forbidden);
});
function assertBridgeStaticSecurity(source,label){
  for(const forbidden of ['chrome.','localStorage','sessionStorage','indexedDB','document.cookie','fetch(']){
    assert.equal(source.includes(forbidden),false,`${label} must not contain ${forbidden}`);
  }
  assert.doesNotMatch(source,/\bnew\s+(?:[\w$.]+\.)?XMLHttpRequest\b/,`${label} must not construct an XMLHttpRequest`);
  assert.doesNotMatch(source,/\bnew\s+XHR\b/,`${label} must not construct an XHR instance`);
  assert.doesNotMatch(source,/\bsendBeacon\b/,`${label} must not use sendBeacon`);
  assert.doesNotMatch(source,/\bWebSocket\b/,`${label} must not use WebSocket`);
  assert.doesNotMatch(source,/\bEventSource\b/,`${label} must not use EventSource`);
  const xhrReferences=source.match(/\bXMLHttpRequest\b/g)||[];
  assert.equal(xhrReferences.length,1,`${label} must reference XMLHttpRequest only once to observe the portal submit XHR`);
  const observationReferences=source.match(/\bvar XHR = win\.XMLHttpRequest;/g)||[];
  assert.equal(observationReferences.length,1,`${label} must reference XMLHttpRequest only through the var XHR = win.XMLHttpRequest; prototype observer`);
}
test('static: MAIN world bridge and hidden infer entry use no extension API, storage, cookies or network calls',()=>{
  for(const file of ['page-bridge.js','src/pageBridgeEntry.js','src/infer.js']){
    const source=readFileSync(file,'utf8');
    if(file==='page-bridge.js')assertBridgeStaticSecurity(source,file);
    else for(const forbidden of ['chrome.','localStorage','sessionStorage','indexedDB','document.cookie','fetch(','XMLHttpRequest']){
      assert.equal(source.includes(forbidden),false,`${file} must not contain ${forbidden}`);
    }
    assert.doesNotMatch(source,/setTimeout\(\s*[^,)]*,\s*150\s*\)/,`${file} must not contain a 150ms timeout`);
  }
});
test('ortRuntime: same-origin fetch guard allows only the packaged model/ORT files and GET', async () => {
  assert.equal(typeof loadSameOriginBytes, 'function');
  const origin = 'chrome-extension://selfext';
  const fakeGlobal = {
    location: { href: `${origin}/infer.html`, origin, protocol: 'chrome-extension:' },
    fetch: async (input, init) => ({ ok: true, input, init }),
  };
  installSameOriginFetchGuard(fakeGlobal);
  for (const path of [
    'models/moto_config.json',
    'models/plate_rec_hd_v8_fp32.onnx',
    'models/moto_rec_v6_fp32.onnx',
    'models/osd_config.json',
    'models/osd_det_v4_fp32.onnx',
    'models/osd_rec_v3_fp32.onnx',
  ]) {
    const response = await fakeGlobal.fetch(`${origin}/${path}`);
    assert.equal(response.ok, true, path);
  }
  const blocked = [
    'models/other.json',
    'models/sub/a.onnx',
    'ort/evil.js',
    'models/../manifest.json',
  ];
  for (const path of blocked) {
    await assert.rejects(
      () => fakeGlobal.fetch(`${origin}/${path}`),
      { name: 'TypeError', message: 'EXTERNAL_NETWORK_BLOCKED' },
      path,
    );
  }
  for (const path of ['models/moto_config.json', 'models/osd_config.json']) {
    await assert.rejects(
      () => fakeGlobal.fetch(`${origin}/${path}`, { method: 'POST' }),
      { name: 'TypeError', message: 'EXTERNAL_NETWORK_BLOCKED' },
      path,
    );
  }
});

test('worker: OPFS backend inspectChunks verifies >64 MiB commits via file.size with zero arrayBuffer reads and never falls back to IDB on OPFS failure', async () => {
  let opfsBroken = false;
  let arrayBufferReads = 0;
  const dirs = new Map();
  const notFound = () => Object.assign(new Error('missing'), { name: 'NotFoundError' });

  const makeBlobDir = filesMap => ({
    kind: 'directory',
    async getFileHandle(name, opts = {}) {
      if (opfsBroken) throw new Error('OPFS_IO_ERROR');
      if (!filesMap.has(name)) {
        if (!opts.create) throw notFound();
        filesMap.set(name, { size: 0, bytes: new Uint8Array(0) });
      }
      const entry = filesMap.get(name);
      return {
        kind: 'file',
        async createWritable() {
          return {
            async write(bytes) {
              entry.bytes = new Uint8Array(bytes);
              entry.size = entry.bytes.byteLength;
            },
            async close() {},
          };
        },
        async getFile() {
          if (opfsBroken) throw new Error('OPFS_IO_ERROR');
          return {
            size: entry.size,
            async arrayBuffer() {
              arrayBufferReads += 1;
              return entry.bytes.buffer;
            },
          };
        },
      };
    },
    async *entries() {
      if (opfsBroken) throw new Error('OPFS_IO_ERROR');
      for (const [name] of filesMap.entries()) {
        const handle = await this.getFileHandle(name);
        yield [name, handle];
      }
    },
  });

  const navigatorStorage = {
    async getDirectory() {
      if (opfsBroken) throw new Error('OPFS_IO_ERROR');
      return {
        async getDirectoryHandle(_rootName) {
          return {
            async getDirectoryHandle(blobId, opts = {}) {
              if (opfsBroken) throw new Error('OPFS_IO_ERROR');
              if (!dirs.has(blobId)) {
                if (!opts.create) throw notFound();
                dirs.set(blobId, new Map());
              }
              return makeBlobDir(dirs.get(blobId));
            },
            async removeEntry(blobId) {
              if (opfsBroken) throw new Error('OPFS_IO_ERROR');
              if (!dirs.has(blobId)) throw notFound();
              dirs.delete(blobId);
            },
            async *entries() {
              for (const [blobId, map] of dirs.entries()) {
                yield [blobId, makeBlobDir(map)];
              }
            },
          };
        },
      };
    },
  };

  const app = await worker({ navigatorStorage });
  const relay = msg => app.send(msg, 'relay');
  const portal = msg => app.send(msg, 'content', { url: 'https://www.safetyreport.go.kr/#safereport/safereport3', frameId: 0 });
  const total68MiB = 68 * 1024 * 1024;
  const begun = await relay({
    type: 'DR_STORE_RPC',
    method: 'beginBlobWrite',
    params: { blobId: 'opfs-68m', path: 'shots/big68.mp4', totalBytes: total68MiB, mimeType: 'video/mp4' },
  });
  assert.equal(begun.storageBackend, 'opfs');

  const filesMap = new Map();
  for (let i = 0; i < 16; i += 1) {
    filesMap.set(String(i), { size: 4 * 1024 * 1024, bytes: new Uint8Array([i]) });
  }
  dirs.set('opfs-68m', filesMap);
  await assert.rejects(
    relay({ type: 'DR_STORE_RPC', method: 'commitBlobWrite', params: { blobId: 'opfs-68m' } }),
    /^Error: BLOB_INCOMPLETE$/,
  );

  filesMap.set('16', { size: 4 * 1024 * 1024, bytes: new Uint8Array([16]) });
  const committed = await relay({
    type: 'DR_STORE_RPC',
    method: 'commitBlobWrite',
    params: { blobId: 'opfs-68m' },
  });
  assert.equal(committed.state, 'ready');
  assert.equal(arrayBufferReads, 0, 'inspectChunks on OPFS must check file.size only (0 arrayBuffer loads)');

  opfsBroken = true;
  await assert.rejects(
    portal({ type: 'DR_STORE_RPC', method: 'readBlobChunk', params: { blobId: 'opfs-68m', index: 0 } }),
    /^Error: STORE_UNAVAILABLE$/,
  );
});

test('popup: openStudio fallback shows user-visible failure message when OPEN_STUDIO fails', async () => {
  const vm = await import('node:vm');
  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        className: '',
        hidden: false,
        dataset: {},
        title: '',
        setAttribute() {},
        querySelectorAll: () => [],
        addEventListener(type, fn) { listeners.set(type, fn); },
        click() { return listeners.get('click')?.({ currentTarget: this }); },
      });
    }
    return elements.get(id);
  };
  const ctx = vm.createContext({
    document: {
      documentElement: { dataset: {} },
      getElementById: getEl,
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    SRUI: {
      icon: () => '<svg></svg>',
      esc: s => String(s),
      shortUuid: s => String(s).slice(0, 8),
      errorText: s => String(s),
    },
    chrome: {
      storage: { sync: { get(_k, cb) { cb({ theme: 'light' }); } }, onChanged: { addListener() {} } },
      runtime: {
        lastError: null,
        onMessage: { addListener() {} },
        openOptionsPage() {},
        sendMessage(msg, cb) {
          if (msg.type === 'STATUS') cb({ data: { connected: false, signedIn: false, error: null } });
          else if (msg.type === 'OPEN_STUDIO') cb({ error: 'REQUEST_FAILED' });
        },
      },
    },
    navigator: {},
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(readFileSync('popup.js', 'utf8'), ctx);
  await new Promise(resolve => setTimeout(resolve, 10));
  getEl('openStudio').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(getEl('accountState').textContent, '편집 화면을 열지 못했습니다');
});

test('worker: relay DR_STORE_RPC saveShotGroup sanitizes protected shots so sttemntNo and portal states never leak across worker boundary', async () => {
  const relaySchema = JSON.parse(readFileSync('contracts/direct-report-v1/schema/relay-message.schema.json', 'utf8'));
  const safeIdRe = new RegExp(relaySchema.$defs.safeId.pattern);
  const saveBranch = relaySchema.$defs.SR_DR_STORE_RPC_RESULT.properties.data.oneOf.find(
    branch => branch.type === 'object' && Array.isArray(branch.required) && branch.required.includes('shots'),
  );
  assert.ok(saveBranch, 'SR_DR_STORE_RPC_RESULT saveShotGroup branch exists in relay-message.schema.json');

  const app = await worker({});
  const relay = msg => app.send(msg, 'relay');
  const httpsPortal = msg => app.send(msg, 'content', {
    url: 'https://www.safetyreport.go.kr/#safereport/safereport3',
    frameId: 0,
    tab: { id: 303 },
  });

  const payloadBytes = new TextEncoder().encode('relay-protected-sanitization-video');
  const payloadBase64 = Buffer.from(payloadBytes).toString('base64');
  const begun = await relay({
    type: 'DR_STORE_RPC',
    method: 'beginBlobWrite',
    params: { blobId: 'blob-prot-1', path: 'shots/prot.mp4', totalBytes: payloadBytes.length, mimeType: 'video/mp4' },
  });
  const relayPort = app.connectPort('relay');
  assert.equal((await relayPort.request({ op: 'writeChunk', blobId: begun.blobId, index: 0, dataBase64: payloadBase64 })).ok, true);
  await relay({ type: 'DR_STORE_RPC', method: 'commitBlobWrite', params: { blobId: begun.blobId } });

  const clean = value => JSON.parse(JSON.stringify(value));
  const initialSave = clean(await relay({
    type: 'DR_STORE_RPC',
    method: 'saveShotGroup',
    params: {
      groupId: 'g-prot',
      groupSize: 4,
      shots: [
        {
          shotId: 'prot-sub',
          order: 1,
          plate: '11가1111',
          title: '제출 완료 원본',
          body: '본문 1',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '1.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
        {
          shotId: 'prot-ing',
          order: 2,
          plate: '22나2222',
          title: '제출 중 원본',
          body: '본문 2',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '2.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
        {
          shotId: 'prot-unk',
          order: 3,
          plate: '33다3333',
          title: '미확정 원본',
          body: '본문 3',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '3.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
        {
          shotId: 'prot-que',
          order: 4,
          plate: '44라4444',
          title: '대기 원본',
          body: '본문 4',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '4.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
      ],
    },
  }));
  assert.equal(initialSave.savedCount, 4);
  assert.deepEqual(initialSave.skippedShotIds, []);

  await httpsPortal({
    type: 'DR_STORE_RPC',
    method: 'updateShotState',
    params: { shotId: 'prot-sub', state: 'submitted', sttemntNo: 'ST-SECRET-777' },
  });
  await httpsPortal({
    type: 'DR_STORE_RPC',
    method: 'updateShotState',
    params: { shotId: 'prot-ing', state: 'submitting' },
  });
  await httpsPortal({
    type: 'DR_STORE_RPC',
    method: 'updateShotState',
    params: { shotId: 'prot-unk', state: 'unknown_result' },
  });

  const sanitizedOverwrite = clean(await relay({
    type: 'DR_STORE_RPC',
    method: 'saveShotGroup',
    params: {
      groupId: 'g-prot',
      groupSize: 4,
      shots: [
        {
          shotId: 'prot-sub',
          order: 10,
          plate: '99하9991',
          title: '덮어쓰기 1',
          body: '덮어쓰기 본문',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '1.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
        {
          shotId: 'prot-ing',
          order: 11,
          plate: '99하9992',
          title: '덮어쓰기 2',
          body: '덮어쓰기 본문',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '2.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
        {
          shotId: 'prot-unk',
          order: 12,
          plate: '99하9993',
          title: '덮어쓰기 3',
          body: '덮어쓰기 본문',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '3.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
        {
          shotId: 'prot-que',
          order: 13,
          plate: '55마5555',
          title: '갱신된 대기 탄',
          body: '갱신된 대기 본문',
          attachments: [{ blobId: begun.blobId, role: 'video', name: '4.mp4', mimeType: 'video/mp4', bytes: payloadBytes.length }],
        },
      ],
    },
  }));

  assert.deepEqual(Object.keys(sanitizedOverwrite).sort(), Object.keys(saveBranch.properties).sort());
  assert.equal(sanitizedOverwrite.savedCount, 1);
  assert.deepEqual(sanitizedOverwrite.skippedShotIds, ['prot-sub', 'prot-ing', 'prot-unk']);
  for (const id of sanitizedOverwrite.skippedShotIds) assert.match(id, safeIdRe);
  assert.equal(sanitizedOverwrite.shots.length, 1);
  assert.equal(sanitizedOverwrite.shots[0].shotId, 'prot-que');
  assert.equal(sanitizedOverwrite.shots[0].state, 'queued');
  assert.equal(sanitizedOverwrite.shots[0].plate, '55마5555');

  const wireJson = JSON.stringify(sanitizedOverwrite);
  for (const secret of ['ST-SECRET-777', 'submitted', 'submitting', 'unknown_result', '11가1111', '22나2222', '33다3333']) {
    assert.equal(wireJson.includes(secret), false, `relay saveShotGroup response must not expose ${secret}`);
  }

  const portalSubmitted = await httpsPortal({ type: 'DR_STORE_RPC', method: 'getShot', params: { shotId: 'prot-sub' } });
  assert.equal(portalSubmitted.state, 'submitted');
  assert.equal(portalSubmitted.sttemntNo, 'ST-SECRET-777');
  assert.equal(portalSubmitted.plate, '11가1111');
  const portalSubmitting = await httpsPortal({ type: 'DR_STORE_RPC', method: 'getShot', params: { shotId: 'prot-ing' } });
  assert.equal(portalSubmitting.state, 'submitting');
  assert.equal(portalSubmitting.plate, '22나2222');
  const portalUnknown = await httpsPortal({ type: 'DR_STORE_RPC', method: 'getShot', params: { shotId: 'prot-unk' } });
  assert.equal(portalUnknown.state, 'unknown_result');
  assert.equal(portalUnknown.plate, '33다3333');
});
