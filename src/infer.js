// 숨김 화면에서 사진 정보·OSD·번호판을 단계별로 분석해 돌려주는 진입점입니다.
import { analyzeFiles, inferVideoFramesBatch, isAllowedInferOrigin } from './inferCore.js';
import { installSameOriginFetchGuard } from './ortRuntime.js';
import { detectAndReadOsd } from './osdPipeline.js';
import { detectAndRecognizePlates } from './platePipeline.js';

export { isAllowedInferOrigin };

if (typeof window !== 'undefined') installSameOriginFetchGuard();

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
let latestAnalyzeSeq = 0;
const videoJobs = new Map();

function currentSelfOrigin() {
  const origin = globalThis.location?.origin;
  return typeof origin === 'string' ? origin : null;
}

function referrerOriginOf(referrer) {
  if (typeof referrer !== 'string' || !referrer) return null;
  try {
    const origin = new URL(referrer).origin;
    if (typeof origin === 'string' && origin !== 'null') return origin;
  } catch {
    // 아래 확장 주소 직접 파싱으로 넘어간다.
  }
  const match = /^(chrome-extension:\/\/[^/?#]+)/i.exec(referrer);
  return match ? match[1] : null;
}

function isAllowedMessageOrigin(origin) {
  return ALLOWED_ORIGIN.test(origin) || isAllowedInferOrigin(origin, currentSelfOrigin());
}

function findVideoJob(data) {
  const jobId = data?.jobId !== undefined && data?.jobId !== null ? String(data.jobId) : null;
  if (jobId !== null && videoJobs.has(jobId)) return videoJobs.get(jobId);
  const requestId = data?.requestId !== undefined && data?.requestId !== null ? data.requestId : null;
  if (requestId !== null) {
    for (const job of videoJobs.values()) {
      if (job.requestId === requestId) return job;
    }
  }
  return null;
}

function cancelVideoJob(job) {
  if (!job) return;
  job.cancelled = true;
  if (job.cancelPosted) return;
  job.cancelPosted = true;
  try {
    job.source.postMessage(createVideoCancelPayload(job), job.origin);
  } catch { /* 화면이 닫혔으면 취소 알림을 보내지 않는다. */ }
}

function createVideoCancelPayload(job) {
  return {
    type: 'SR_INFER_VIDEO_RESULT',
    requestId: job.requestId,
    jobId: job.jobId,
    ok: false,
    done: true,
    cancelled: true,
    errorCode: 'CANCELLED',
    results: [],
    tracks: [],
    resolvedOsd: null,
    elapsedMs: Math.max(0, Math.round(Date.now() - job.startedAt)),
  };
}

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

if (typeof window !== 'undefined') window.addEventListener('message', async event => {
  if (!isAllowedMessageOrigin(event.origin)) return;
  const data = event.data;
  const source = event.source;
  if (!source || typeof source.postMessage !== 'function') return;

  if (data?.type === 'SR_INFER_PING') {
    const wasmReady = await verifyWasmSupport();
    source.postMessage({ type: 'SR_INFER_PONG', requestId: data.requestId ?? null, ok: true, wasmReady }, event.origin);
    return;
  }

  if (data?.type === 'SR_INFER_CANCEL') {
    const hasJobId = data.jobId !== undefined && data.jobId !== null;
    const hasRequestId = data.requestId !== undefined && data.requestId !== null;
    if (!hasJobId && !hasRequestId) {
      for (const job of new Set(videoJobs.values())) cancelVideoJob(job);
    } else {
      cancelVideoJob(findVideoJob(data));
    }
    return;
  }

  if (data?.type === 'SR_INFER_VIDEO_FRAMES') {
    const requestId = data.requestId ?? null;
    const jobId = data.jobId ?? null;
    const key = jobId !== null
      ? String(jobId)
      : (requestId !== null ? String(requestId) : '');
    if (key && videoJobs.has(key)) cancelVideoJob(videoJobs.get(key));
    const job = {
      requestId,
      jobId,
      cancelled: false,
      cancelPosted: false,
      startedAt: Date.now(),
      source,
      origin: event.origin,
    };
    if (key) videoJobs.set(key, job);
    const onProgress = payload => {
      if (!job.source || typeof job.source.postMessage !== 'function') return;
      if (job.cancelled && !payload?.cancelled) return;
      if (job.cancelPosted) return;
      if (payload?.cancelled) job.cancelPosted = true;
      try {
        job.source.postMessage(payload, job.origin);
      } catch { /* 화면이 닫혔으면 남은 진행 알림을 보내지 않는다. */ }
    };
    try {
      await inferVideoFramesBatch(
        { ...data, requestId, jobId },
        { shouldAbort: () => job.cancelled, onProgress },
      );
    } catch {
      if (!job.cancelled && !job.cancelPosted) {
        onProgress({
          type: 'SR_INFER_VIDEO_RESULT',
          requestId,
          jobId,
          ok: false,
          done: true,
          errorCode: 'INFER_VIDEO_FAILED',
          results: [],
          tracks: [],
          resolvedOsd: null,
          elapsedMs: Math.max(0, Math.round(Date.now() - job.startedAt)),
        });
      }
    } finally {
      if (key && videoJobs.get(key) === job) videoJobs.delete(key);
    }
    return;
  }

  if (data?.type === 'SR_INFER_ANALYZE') {
    if (!Array.isArray(data.files)) return;
    const requestId = data.requestId;
    const generation = data.generation ?? null;
    const seq = ++latestAnalyzeSeq;
    try {
      const result = await analyzeFiles(data.files);
      const supportedCount = result.files.filter(file => file.supported !== false).length;
      const hasLikelyImages = supportedCount > 0;
      const needsOsd = hasLikelyImages
        && (!result.datetime || !result.location || supportedCount > 1);
      if (seq !== latestAnalyzeSeq) return;
      source.postMessage({
        type: 'SR_INFER_RESULT',
        requestId,
        generation,
        ok: true,
        osdPending: needsOsd,
        platesPending: hasLikelyImages,
        result,
      }, event.origin);

      if (!hasLikelyImages) return;
      const shouldAbort = () => seq !== latestAnalyzeSeq;
      void (async () => {
        if (needsOsd) {
          try {
            const osd = await detectAndReadOsd(data.files, {
              exifFiles: result.files,
              shouldAbort,
            });
            if (seq !== latestAnalyzeSeq) return;
            source.postMessage({
              type: 'SR_INFER_OSD_RESULT',
              requestId,
              generation,
              ok: true,
              datetime: osd?.datetime ?? null,
              location: osd?.location ?? null,
              cutCandidates: Array.isArray(osd?.cutCandidates) ? osd.cutCandidates : [],
            }, event.origin);
          } catch {
            if (seq !== latestAnalyzeSeq) return;
            source.postMessage({
              type: 'SR_INFER_OSD_RESULT',
              requestId,
              generation,
              ok: false,
              errorCode: 'OSD_INFER_FAILED',
              datetime: null,
              location: null,
              cutCandidates: [],
            }, event.origin);
          }
          if (seq !== latestAnalyzeSeq) return;
        }
        try {
          const plateCandidates = await detectAndRecognizePlates(data.files, { shouldAbort });
          if (seq !== latestAnalyzeSeq) return;
          source.postMessage({
            type: 'SR_INFER_PLATES_RESULT',
            requestId,
            generation,
            ok: true,
            plateCandidates,
          }, event.origin);
        } catch {
          if (seq !== latestAnalyzeSeq) return;
          source.postMessage({
            type: 'SR_INFER_PLATES_RESULT',
            requestId,
            generation,
            ok: false,
            errorCode: 'PLATE_INFER_FAILED',
            plateCandidates: [],
          }, event.origin);
        }
      })();
    } catch {
      if (seq !== latestAnalyzeSeq) return;
      source.postMessage({
        type: 'SR_INFER_RESULT',
        requestId,
        generation,
        ok: false,
        errorCode: 'ANALYZE_FAILED',
        osdPending: false,
        platesPending: false,
      }, event.origin);
    }
  }
});

if (typeof window !== 'undefined') {
  if (document.referrer) {
    const referrerOrigin = referrerOriginOf(document.referrer);
    if (referrerOrigin && isAllowedMessageOrigin(referrerOrigin)) {
      window.parent.postMessage({ type: 'SR_INFER_READY' }, referrerOrigin);
    }
  } else {
    window.parent.postMessage({ type: 'SR_INFER_READY' }, '*');
  }
}
