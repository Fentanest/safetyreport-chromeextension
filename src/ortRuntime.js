// 범용 ORT-Web WASM SIMD 단일스레드 세션 로더입니다.
// 모델·도메인 로직은 포함하지 않으며, 같은 origin의 /ort/·/models/만 허용합니다.

export const ALLOWED_LOCAL_PREFIXES = ['/ort/', '/models/'];

const BLOCKED = 'EXTERNAL_NETWORK_BLOCKED';
const GUARD_MARK = Symbol.for('sr.sameOriginFetchGuard');

function blockedError() {
  return new TypeError(BLOCKED);
}

const ALLOWED_LOCAL_PATH_PATTERNS = [
  /^\/ort\/[^/]+\.(?:wasm|mjs)$/,
  /^\/models\/(?:[^/]+\.onnx|(?:moto|osd)_config\.json)$/,
];

function isAllowedPath(pathname) {
  return typeof pathname === 'string'
    && ALLOWED_LOCAL_PREFIXES.some(prefix => pathname.startsWith(prefix))
    && ALLOWED_LOCAL_PATH_PATTERNS.some(pattern => pattern.test(pathname));
}

function isSameExtensionLocation(url, location) {
  if (!location || url.protocol !== 'chrome-extension:') return false;
  try {
    const locUrl = new URL(location.href);
    if (locUrl.protocol !== 'chrome-extension:' || url.host !== locUrl.host) return false;
    if (url.origin === location.origin) return true;
    // Node의 WHATWG URL은 chrome-extension을 non-special로 취급해 origin을 'null'로 둔다.
    return url.origin === 'null' && locUrl.origin === 'null';
  } catch {
    return false;
  }
}

function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string') return false;
  if (!/^(?:ort|models)\/[^?#]*$/.test(relPath)) return false;
  if (relPath.includes('..') || relPath.includes('//') || relPath.includes(':') || relPath.includes('\\')) return false;
  return isAllowedPath(`/${relPath}`);
}

export function resolveSameOriginUrl(relPath, baseHref) {
  if (!isSafeRelativePath(relPath)) throw blockedError();
  const base = baseHref || globalThis.location?.href;
  if (typeof base !== 'string' || !base) throw blockedError();
  let baseUrl;
  let url;
  try {
    baseUrl = new URL(base);
    url = new URL(relPath, baseUrl);
  } catch {
    throw blockedError();
  }
  if (baseUrl.protocol !== 'chrome-extension:' || url.protocol !== 'chrome-extension:') throw blockedError();
  if (!isSameExtensionLocation(url, baseUrl)) throw blockedError();
  if (!isAllowedPath(url.pathname)) throw blockedError();
  return url.href;
}

export function installSameOriginFetchGuard(targetGlobal = globalThis) {
  if (!targetGlobal) throw blockedError();
  if (typeof targetGlobal.fetch === 'function' && targetGlobal.fetch[GUARD_MARK]) {
    return targetGlobal.fetch;
  }
  const originalFetch = typeof targetGlobal.fetch === 'function'
    ? targetGlobal.fetch.bind(targetGlobal)
    : null;

  const guardedFetch = function srSameOriginFetch(input, init) {
    const method = init?.method ?? input?.method ?? 'GET';
    if (String(method).toUpperCase() !== 'GET') return Promise.reject(blockedError());
    const rawUrl = typeof input === 'string' ? input : (input && typeof input === 'object' ? input.url : input);
    const base = targetGlobal.location?.href;
    if (typeof rawUrl !== 'string' || !rawUrl || typeof base !== 'string' || !base
      || /(?:^|\/)\.\.(?:\/|$|\?|#)/.test(rawUrl)) {
      return Promise.reject(blockedError());
    }
    let url;
    let baseUrl;
    try {
      baseUrl = new URL(base);
      url = new URL(rawUrl, baseUrl);
    } catch {
      return Promise.reject(blockedError());
    }
    const location = targetGlobal.location;
    if (!isSameExtensionLocation(url, location) || !isAllowedPath(url.pathname)) {
      return Promise.reject(blockedError());
    }
    if (!originalFetch) return Promise.reject(blockedError());
    return originalFetch(input, init);
  };
  Object.defineProperty(guardedFetch, GUARD_MARK, { value: true });
  targetGlobal.fetch = guardedFetch;
  return guardedFetch;
}

const defaultOrtLoader = () => import('onnxruntime-web/wasm');

export function resolveOrtNumThreads(envGlobal = globalThis) {
  if (envGlobal?.crossOriginIsolated !== true) return 1;
  const cores = envGlobal?.navigator?.hardwareConcurrency ?? envGlobal?.hardwareConcurrency;
  if (typeof cores === 'number' && Number.isFinite(cores) && cores > 0) {
    return Math.min(4, Math.max(1, Math.floor(cores)));
  }
  return 1;
}

function configureOrtEnv(ortImpl, baseHref, envGlobal = globalThis) {
  const env = ortImpl?.env;
  if (!env) return;
  if (!env.wasm || typeof env.wasm !== 'object') env.wasm = {};
  env.wasm.numThreads = resolveOrtNumThreads(envGlobal);
  env.wasm.simd = true;
  env.wasm.proxy = false;
  env.wasm.wasmPaths = {
    wasm: resolveSameOriginUrl('ort/ort-wasm-simd-threaded.wasm', baseHref),
    mjs: resolveSameOriginUrl('ort/ort-wasm-simd-threaded.mjs', baseHref),
  };
}

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw blockedError();
}

export function createOrtRuntime(options = {}) {
  const baseHref = options.baseHref ?? globalThis.location?.href;
  const envGlobal = options.envGlobal ?? globalThis;
  const ortLoader = options.ortLoader ?? defaultOrtLoader;
  const loadBytes = options.loadBytes;
  let ort = options.ortImpl ?? null;
  const sessionCache = new Map();

  async function ensureOrt() {
    if (!ort) {
      const loaded = await ortLoader();
      ort = loaded?.env ? loaded : (loaded?.default?.env ? loaded.default : (loaded?.default ?? loaded));
    }
    configureOrtEnv(ort, baseHref, envGlobal);
    return ort;
  }

  async function loadSameOriginBytes(relPath) {
    const url = resolveSameOriginUrl(relPath, baseHref);
    if (typeof loadBytes === 'function') return toUint8Array(await loadBytes(url, relPath));
    installSameOriginFetchGuard(globalThis);
    const response = await globalThis.fetch(url, { method: 'GET' });
    if (!response?.ok) throw new Error(`MODEL_LOAD_FAILED:${relPath}`);
    return toUint8Array(await response.arrayBuffer());
  }

  async function getOrCreateSession(modelPath, sessionOptions) {
    if (sessionCache.has(modelPath)) return sessionCache.get(modelPath);
    const pending = (async () => {
      const ortImpl = await ensureOrt();
      const bytes = await loadSameOriginBytes(modelPath);
      const createOptions = { ...(sessionOptions || {}), executionProviders: ['wasm'] };
      return await ortImpl.InferenceSession.create(bytes, createOptions);
    })().catch(error => {
      sessionCache.delete(modelPath);
      throw error;
    });
    sessionCache.set(modelPath, pending);
    return pending;
  }

  function createTensor(type, data, dims) {
    if (!ort || typeof ort.Tensor !== 'function') throw new Error('ORT_RUNTIME_NOT_LOADED');
    return new ort.Tensor(type, data, dims);
  }

  async function releaseSession(modelPath) {
    const pending = sessionCache.get(modelPath);
    if (!pending) return false;
    sessionCache.delete(modelPath);
    try {
      const session = await pending;
      await session?.release?.();
    } catch {
      // 이미 해제된 세션은 무시한다.
    }
    return true;
  }

  async function disposeAllSessions() {
    const pendingSessions = [...sessionCache.values()];
    sessionCache.clear();
    for (const pending of pendingSessions) {
      try {
        const session = await pending;
        await session?.release?.();
      } catch {
        // 해제 중 오류는 다음 세션 정리를 막지 않는다.
      }
    }
    return true;
  }

  function getRuntimeStatus() {
    let wasmPaths = null;
    try {
      wasmPaths = {
        wasm: resolveSameOriginUrl('ort/ort-wasm-simd-threaded.wasm', baseHref),
        mjs: resolveSameOriginUrl('ort/ort-wasm-simd-threaded.mjs', baseHref),
      };
    } catch {
      wasmPaths = null;
    }
    return {
      loaded: Boolean(ort),
      guardInstalled: Boolean(globalThis.fetch?.[GUARD_MARK]),
      sessionCount: sessionCache.size,
      modelPaths: [...sessionCache.keys()],
      wasm: { numThreads: resolveOrtNumThreads(envGlobal), simd: true, proxy: false, wasmPaths },
    };
  }

  return {
    installSameOriginFetchGuard,
    resolveSameOriginUrl,
    loadSameOriginBytes,
    getOrCreateSession,
    createTensor,
    releaseSession,
    disposeAllSessions,
    getRuntimeStatus,
    getOrtImpl: () => ort,
    ensureOrt,
  };
}

const defaultRuntime = createOrtRuntime();

export const installGuard = defaultRuntime.installSameOriginFetchGuard;
export const loadSameOriginBytes = (...args) => defaultRuntime.loadSameOriginBytes(...args);
export const getOrCreateSession = (...args) => defaultRuntime.getOrCreateSession(...args);
export const createTensor = (...args) => defaultRuntime.createTensor(...args);
export const releaseSession = (...args) => defaultRuntime.releaseSession(...args);
export const disposeAllSessions = (...args) => defaultRuntime.disposeAllSessions(...args);
export const getRuntimeStatus = (...args) => defaultRuntime.getRuntimeStatus(...args);

export default defaultRuntime;
