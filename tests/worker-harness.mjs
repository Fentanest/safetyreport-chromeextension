import vm from 'node:vm';
import { createClient as realCreateClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { buildRequest, classifyError, retryAfterSeconds, projectCloudDto } from '../src/myReportsClient.js';
import { migrateFromSelfhost } from '../src/migration.js';
import { createDirectReportStore, createIndexedDbDriver, createHybridBinaryBackend } from '../src/directReport/store.js';
import { verifyLeaseOwnership } from '../src/directReport/lease.js';

export const EXT = 'abcdefghijklmnopabcdefghijklmnop';
export const SUPA = 'https://test-project.supabase.co';
export const authKey = 'sb-test-project-auth-token';
export const session = id => ({
  access_token: 'private-access',
  refresh_token: 'private-refresh',
  expires_at: Date.now() / 1000 + 3600,
  user: { id, user_metadata: { full_name: '테스트 계정' } },
});

const event = () => {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    emit(...args) { return listeners.map(fn => fn(...args)); },
  };
};

function compareIdbKeys(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = String(a);
  const sb = String(b);
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

const fakeKeyRange = {
  bound(lower, upper, lowerOpen = false, upperOpen = false) {
    return {
      lower,
      upper,
      lowerOpen,
      upperOpen,
      includes(key) {
        const lowCmp = compareIdbKeys(key, lower);
        if (lowerOpen ? lowCmp <= 0 : lowCmp < 0) return false;
        const highCmp = compareIdbKeys(key, upper);
        if (upperOpen ? highCmp >= 0 : highCmp > 0) return false;
        return true;
      },
    };
  },
};

function createFakeIndexedDb() {
  const databases = new Map();

  function makeStoreHandle(txState, storeData) {
    const enqueue = op => {
      if (txState.aborted || txState.completed) throw new Error('TransactionInactiveError');
      const request = { result: undefined, error: null, onsuccess: null, onerror: null };
      txState.pending += 1;
      queueMicrotask(() => {
        if (txState.aborted) return;
        try {
          const outcome = op(request);
          if (outcome !== 'manual') {
            request.result = outcome;
            request.onsuccess?.({ target: request });
            txState.pending -= 1;
            txState.checkComplete();
          }
        } catch (error) {
          request.error = error;
          request.onerror?.({ target: request });
          txState.fail(error);
        }
      });
      return request;
    };

    const assignKey = value => {
      const keyPath = storeData.keyPath;
      let key = keyPath ? value[keyPath] : undefined;
      if ((key === undefined || key === null) && storeData.autoIncrement) {
        key = storeData.nextId++;
        if (keyPath) value[keyPath] = key;
      }
      if (key === undefined || key === null) throw new Error('DataError');
      return key;
    };

    return {
      indexNames: {
        contains: name => storeData.indexes.has(name),
      },
      createIndex(name) {
        storeData.indexes.add(name);
        return { name };
      },
      get(key) {
        return enqueue(() => {
          const found = storeData.records.get(key);
          return found === undefined ? undefined : structuredClone(found);
        });
      },
      getAll() {
        storeData.stats.getAll += 1;
        return enqueue(() => {
          const keys = [...storeData.records.keys()].sort(compareIdbKeys);
          return keys.map(key => structuredClone(storeData.records.get(key)));
        });
      },
      put(value) {
        return enqueue(() => {
          const copy = structuredClone(value);
          const key = assignKey(copy);
          storeData.records.set(key, copy);
          return key;
        });
      },
      add(value) {
        return enqueue(() => {
          const copy = structuredClone(value);
          const key = assignKey(copy);
          if (storeData.records.has(key)) throw new Error('ConstraintError');
          storeData.records.set(key, copy);
          return key;
        });
      },
      delete(key) {
        return enqueue(() => {
          storeData.records.delete(key);
          return undefined;
        });
      },
      clear() {
        return enqueue(() => {
          storeData.records.clear();
          return undefined;
        });
      },
      openKeyCursor(range = null) {
        storeData.stats.openKeyCursor += 1;
        return enqueue(request => {
          const keys = [...storeData.records.keys()]
            .sort(compareIdbKeys)
            .filter(key => !range || range.includes(key));
          let pos = 0;
          const step = () => {
            if (txState.aborted) return;
            txState.pending -= 1;
            if (pos >= keys.length) {
              request.result = null;
              request.onsuccess?.({ target: request });
              txState.checkComplete();
              return;
            }
            const currentKey = keys[pos];
            let continued = false;
            request.result = {
              key: currentKey,
              primaryKey: currentKey,
              continue() {
                if (continued || txState.aborted || txState.completed) throw new Error('InvalidStateError');
                continued = true;
                pos += 1;
                txState.pending += 1;
                queueMicrotask(step);
              },
            };
            request.onsuccess?.({ target: request });
            txState.checkComplete();
          };
          step();
          return 'manual';
        });
      },
      openCursor(range = null) {
        storeData.stats.openCursor += 1;
        return enqueue(request => {
          const keys = [...storeData.records.keys()]
            .sort(compareIdbKeys)
            .filter(key => !range || range.includes(key));
          let pos = 0;
          const step = () => {
            if (txState.aborted) return;
            txState.pending -= 1;
            if (pos >= keys.length) {
              request.result = null;
              request.onsuccess?.({ target: request });
              txState.checkComplete();
              return;
            }
            const currentKey = keys[pos];
            const raw = storeData.records.get(currentKey);
            let continued = false;
            request.result = {
              key: currentKey,
              primaryKey: currentKey,
              value: raw === undefined ? undefined : structuredClone(raw),
              continue() {
                if (continued || txState.aborted || txState.completed) throw new Error('InvalidStateError');
                continued = true;
                pos += 1;
                txState.pending += 1;
                queueMicrotask(step);
              },
            };
            request.onsuccess?.({ target: request });
            txState.checkComplete();
          };
          step();
          return 'manual';
        });
      },
    };
  }

  return {
    getStats(dbName, storeName) {
      return databases.get(dbName)?.stores.get(storeName)?.stats ?? null;
    },
    indexedDB: {
      open(name, version = 1) {
        const request = { result: null, error: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            let dbRecord = databases.get(name);
            const needsUpgrade = !dbRecord || dbRecord.version < version;
            if (!dbRecord) {
              dbRecord = { name, version, stores: new Map() };
              databases.set(name, dbRecord);
            } else if (needsUpgrade) {
              dbRecord.version = version;
            }
            const makeTx = (names, mode) => {
              const scope = new Set(Array.isArray(names) ? names : [names]);
              const snapshots = mode === 'readwrite'
                ? new Map([...scope].map(s => {
                  const st = dbRecord.stores.get(s);
                  return [s, st ? { nextId: st.nextId, records: structuredClone(st.records) } : null];
                }))
                : null;
              const txState = {
                pending: 0,
                aborted: false,
                completed: false,
                error: null,
                tx: null,
                fail(err) {
                  if (this.aborted || this.completed) return;
                  this.aborted = true;
                  this.error = err;
                  if (snapshots) {
                    for (const [s, snap] of snapshots.entries()) {
                      const st = dbRecord.stores.get(s);
                      if (st && snap) {
                        st.nextId = snap.nextId;
                        st.records = snap.records;
                      }
                    }
                  }
                  this.tx.error = err;
                  queueMicrotask(() => {
                    this.tx.onerror?.({ target: this.tx });
                    this.tx.onabort?.({ target: this.tx });
                  });
                },
                checkComplete() {
                  if (this.aborted || this.completed || this.pending > 0) return;
                  setImmediate(() => {
                    if (this.aborted || this.completed || this.pending > 0) return;
                    this.completed = true;
                    this.tx.oncomplete?.({ target: this.tx });
                  });
                },
              };
              const tx = {
                error: null,
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore(storeName) {
                  if (!scope.has(storeName) || !dbRecord.stores.has(storeName)) {
                    throw new Error('NotFoundError');
                  }
                  return makeStoreHandle(txState, dbRecord.stores.get(storeName));
                },
                abort() {
                  txState.fail(tx.error || new Error('AbortError'));
                },
              };
              txState.tx = tx;
              queueMicrotask(() => txState.checkComplete());
              return tx;
            };

            const dbApi = {
              name,
              version: dbRecord.version,
              objectStoreNames: {
                contains: storeName => dbRecord.stores.has(storeName),
              },
              createObjectStore(storeName, options = {}) {
                const storeData = {
                  keyPath: options.keyPath || null,
                  autoIncrement: Boolean(options.autoIncrement),
                  nextId: 1,
                  records: new Map(),
                  indexes: new Set(),
                  stats: { getAll: 0, openKeyCursor: 0, openCursor: 0 },
                };
                dbRecord.stores.set(storeName, storeData);
                return {
                  indexNames: { contains: indexName => storeData.indexes.has(indexName) },
                  createIndex(indexName) {
                    storeData.indexes.add(indexName);
                    return { name: indexName };
                  },
                };
              },
              transaction(storeNames, mode = 'readonly') {
                return makeTx(storeNames, mode);
              },
              close() {},
            };

            request.result = dbApi;
            if (needsUpgrade && typeof request.onupgradeneeded === 'function') {
              const upgradeScope = {
                objectStore(storeName) {
                  const storeData = dbRecord.stores.get(storeName);
                  if (!storeData) throw new Error('NotFoundError');
                  return {
                    indexNames: { contains: indexName => storeData.indexes.has(indexName) },
                    createIndex(indexName) {
                      storeData.indexes.add(indexName);
                      return { name: indexName };
                    },
                  };
                },
              };
              request.transaction = upgradeScope;
              request.onupgradeneeded({ target: request });
            }
            request.transaction = null;
            request.onsuccess?.({ target: request });
          } catch (error) {
            request.error = error;
            request.onerror?.({ target: request });
          }
        });
        return request;
      },
    },
  };
}

// legacy: true gives the worker the 1.2.6 alarms/notifications APIs (as if their permissions were still granted);
// the default matches the 1.3.0 manifest, where those namespaces do not exist. granted lists extra optional grants.
export async function worker({ local = {}, sync = {}, fetchImpl, configured = true, auth = {}, realSdk = false, legacy = false,
  granted = { origins: [], permissions: [] }, failStorageRemove = null, failPermissionRemove = false,
  seedAlarms = [], seedNotices = [], navigatorStorage = null } = {}) {
  const changed = event(), messages = event(), connects = event(), alarms = new Map(), badges = [], notices = new Map(), calls = [], removedPermissions = [];
  const grants = structuredClone(granted);
  const stores = { local: structuredClone(local), sync: structuredClone(sync), session: {} };
  const fakeIdb = createFakeIndexedDb();
  const makeStore = area => ({
    async get(key){const data=stores[area];return key==null?structuredClone(data):Object.fromEntries((Array.isArray(key)?key:[key]).filter(k=>k in data).map(k=>[k,structuredClone(data[k])]));},
    async set(values){const changes={};for(const [key,value]of Object.entries(values)){if(JSON.stringify(stores[area][key])!==JSON.stringify(value))changes[key]={oldValue:stores[area][key],newValue:structuredClone(value)};stores[area][key]=structuredClone(value);}changed.emit(changes,area);},
    async remove(keys){if(failStorageRemove?.(area,keys))throw new Error('storage failure');const changes={};for(const key of Array.isArray(keys)?keys:[keys]){if(key in stores[area])changes[key]={oldValue:stores[area][key],newValue:undefined};delete stores[area][key];}changed.emit(changes,area);},
    async setAccessLevel(value){calls.push({accessLevel:value});},
    async clear(){calls.push({cleared:area});throw new Error('CLEAR_FORBIDDEN');},
  });
  const network = async (url,options) => {calls.push({url,options});return fetchImpl ? fetchImpl(url,options) : new Response('{}');};
  const chrome = {
    storage:{local:makeStore('local'),sync:makeStore('sync'),session:makeStore('session'),onChanged:changed},
    runtime:{id:EXT,getURL:p=>`chrome-extension://${EXT}/${p}`,getManifest:()=>({...JSON.parse(readFileSync('manifest.json','utf8')),host_permissions:[`${SUPA}/*`]}),onMessage:messages,onConnect:connects,onInstalled:event(),onStartup:event(),sendMessage:async()=>{}},
    permissions:{async getAll(){return {permissions:['storage','identity','clipboardWrite',...grants.permissions],
      origins:[`${SUPA}/*`,'https://www.safetyreport.go.kr/*',...grants.origins]};},
      async remove(value){removedPermissions.push(value);if(failPermissionRemove)throw new Error('permission failure');grants.origins=grants.origins.filter(o=>!(value.origins||[]).includes(o));
        grants.permissions=grants.permissions.filter(p=>!(value.permissions||[]).includes(p));return true;}},
    action:{async setBadgeText(value){badges.push(value.text);},async setBadgeBackgroundColor(){}},
    tabs:{query:async()=>[],sendMessage:async()=>{}},identity:{getRedirectURL:()=>`https://${EXT}.chromiumapp.org/supabase-auth`},
  };
  if (legacy) {
    for (const name of seedAlarms) alarms.set(name, { periodInMinutes: 5 });
    for (const id of seedNotices) notices.set(id, { type: 'basic' });
    chrome.alarms={async get(name){return alarms.get(name);},async clear(name){alarms.delete(name);},async create(name,options){alarms.set(name,options);},onAlarm:event()};
    chrome.notifications={async getAll(){return Object.fromEntries(notices);},async clear(id){notices.delete(id);},async create(id,value){notices.set(id,value);}};
  }
  const createClient = () => ({auth:{
    async getSession(){calls.push({auth:'getSession'});const value=stores.local[authKey];return {data:{session: typeof value==='string'?JSON.parse(value):value || null}};},
    async refreshSession(){calls.push({auth:'refreshSession'});return auth.refreshSession?auth.refreshSession():{data:{session:session('a')}};},
    async signOut(){calls.push({auth:'signOut'});await chrome.storage.local.remove(authKey);return {};},...auth,
  }});
  const code = readFileSync('src/background.js','utf8').replace(/^import .*;\n/gm,'');
  const context = vm.createContext({
    chrome,
    createClient: realSdk ? realCreateClient : createClient,
    buildRequest,
    classifyError,
    retryAfterSeconds,
    projectCloudDto,
    migrateFromSelfhost,
    createDirectReportStore,
    createIndexedDbDriver,
    createHybridBinaryBackend,
    verifyLeaseOwnership,
    indexedDB: fakeIdb.indexedDB,
    IDBKeyRange: fakeKeyRange,
    navigator: navigatorStorage ? { storage: navigatorStorage } : {},
    performance: globalThis.performance,
    atob: globalThis.atob.bind(globalThis),
    btoa: globalThis.btoa.bind(globalThis),
    Error,
    TypeError,
    Uint8Array,
    ArrayBuffer,
    __SUPABASE_URL__: configured ? SUPA : '',
    __SUPABASE_KEY__: configured ? 'sb_publishable_public' : '',
    fetch: network,
    AbortController,
    URL,
    Map,
    Set,
    TextEncoder,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(code,context);
  await vm.runInContext('ready',context);
  function resolveSenderUrl(role) {
    if (role === 'trusted') return chrome.runtime.getURL('options.html');
    if (role === 'relay') return chrome.runtime.getURL('relay.html');
    return 'https://www.safetyreport.go.kr/';
  }
  async function send(message,role='trusted',senderOverrides={}){
    const sender={id:EXT,url:resolveSenderUrl(role),frameId:0,...senderOverrides};
    return new Promise((resolve,reject)=>{
      const accepted=messages.emit(message,sender,response=>response.error?reject(new Error(response.error)):resolve(response.data));
      if(!accepted.includes(true))reject(new Error('MESSAGE_REJECTED'));
    });
  }
  function connectPort(role = 'relay', senderOverrides = {}, name = 'sr-dr-blob-stream') {
    const sender = { id: EXT, url: resolveSenderUrl(role), frameId: 0, ...senderOverrides };
    const inListeners = [];
    const outListeners = [];
    let disconnected = false;
    const serverPort = {
      name,
      sender,
      onMessage: { addListener(fn) { inListeners.push(fn); } },
      postMessage(msg) {
        if (disconnected) throw new Error('PORT_DISCONNECTED');
        queueMicrotask(() => {
          for (const fn of outListeners) fn(structuredClone(msg));
        });
      },
      disconnect() {
        disconnected = true;
      },
    };
    connects.emit(serverPort);
    let seq = 0;
    return {
      isDisconnected: () => disconnected,
      request(payload) {
        if (disconnected) return Promise.reject(new Error('PORT_DISCONNECTED'));
        const id = ++seq;
        return new Promise((resolve, reject) => {
          const onReply = reply => {
            if (!reply || reply.id !== id) return;
            const idx = outListeners.indexOf(onReply);
            if (idx >= 0) outListeners.splice(idx, 1);
            resolve(reply);
          };
          outListeners.push(onReply);
          for (const fn of inListeners) fn(structuredClone({ id, ...payload }));
          if (disconnected) reject(new Error('PORT_DISCONNECTED'));
        });
      },
    };
  }
  return {
    send,
    connectPort,
    idbStats: fakeIdb.getStats,
    chrome,
    stores,
    calls,
    alarms,
    badges,
    notices,
    context,
    grants,
    removedPermissions,
  };
}
