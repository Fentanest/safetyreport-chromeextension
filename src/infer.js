// 숨김 화면에서 사진 정보만 분석해 돌려주는 진입점입니다.
import { analyzeFiles } from './inferCore.js';

const ALLOWED_ORIGIN = /^https?:\/\/(?:www\.)?safetyreport\.go\.kr$/;

// 두 정수를 더하는 최소 실행 코드로 브라우저의 실행 환경을 한 번 확인합니다.
const MINIMAL_MODULE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

let cachedWasmReady = null;

async function verifyWasmSupport() {
  if (cachedWasmReady !== null) return cachedWasmReady;
  try {
    const { instance } = await WebAssembly.instantiate(MINIMAL_MODULE);
    cachedWasmReady = instance.exports.add(40, 2) === 42;
  } catch {
    cachedWasmReady = false;
  }
  return cachedWasmReady;
}

window.addEventListener('message', async event => {
  if (!ALLOWED_ORIGIN.test(event.origin)) return;
  const data = event.data;
  const source = event.source;
  if (!source || typeof source.postMessage !== 'function') return;

  if (data?.type === 'SR_INFER_PING') {
    const wasmReady = await verifyWasmSupport();
    source.postMessage({ type: 'SR_INFER_PONG', requestId: data.requestId ?? null, ok: true, wasmReady }, event.origin);
    return;
  }

  if (data?.type === 'SR_INFER_ANALYZE') {
    if (!Array.isArray(data.files)) return;
    try {
      const result = await analyzeFiles(data.files);
      source.postMessage({ type: 'SR_INFER_RESULT', requestId: data.requestId, ok: true, result }, event.origin);
    } catch {
      source.postMessage({ type: 'SR_INFER_RESULT', requestId: data.requestId, ok: false, errorCode: 'ANALYZE_FAILED' }, event.origin);
    }
  }
});

let readyOrigin = '*';
if (document.referrer) {
  try { readyOrigin = new URL(document.referrer).origin; } catch { readyOrigin = '*'; }
}
if (readyOrigin === '*' || ALLOWED_ORIGIN.test(readyOrigin)) {
  window.parent.postMessage({ type: 'SR_INFER_READY' }, readyOrigin);
}
