// 스튜디오 허용 오리진·프레임 배치 점진 추론·취소·ORT 스레드 결정·정적 보안 검증입니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inferVideoFramesBatch, isAllowedInferOrigin as coreIsAllowed } from '../src/inferCore.js';
import ortRuntime, { createOrtRuntime, resolveOrtNumThreads } from '../src/ortRuntime.js';

const SELF_BASE = 'chrome-extension://selfext/infer.html';
const SELF_ORIGIN = 'chrome-extension://selfext';
const STUDIO_ORIGIN = 'https://safemap.worklazy.net';
const STUDIO_DEV_ORIGIN = 'https://safemap-dev.worklazy.net';
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER_EXT_ID = 'ponmlkjihgfedcbaponmlkjihgfedcba';

let readyImportCounter = 0;

function makeFakeBitmap(width, height, tag = null) {
  return {
    width,
    height,
    tag,
    closed: false,
    close() { this.closed = true; },
  };
}

function solidRgba(width, height, value = 128) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = value;
    out[i * 4 + 1] = value;
    out[i * 4 + 2] = value;
    out[i * 4 + 3] = 255;
  }
  return out;
}

function makeVideoMockRuntime({ slowGate = null } = {}) {
  const calls = { create: [], detRuns: 0, recRuns: 0, osdRuns: 0, released: 0 };
  let onDetRun = null;
  class Tensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }
  const ortImpl = {
    env: { wasm: {} },
    Tensor,
    InferenceSession: {
      create: async (bytes, options) => {
        calls.create.push({ bytes, options });
        return {
          run: async feeds => {
            const tensor = feeds.images ?? feeds.input ?? Object.values(feeds)[0];
            if (feeds.images) {
              calls.detRuns++;
              onDetRun?.(tensor);
              if (slowGate) await slowGate;
              const width = tensor.dims?.[3] ?? 0;
              const height = tensor.dims?.[2] ?? 0;
              const anchors = [8, 16, 32].reduce(
                (sum, stride) => sum + Math.floor(width / stride) * Math.floor(height / stride),
                0,
              );
              return { detections: new Float32Array(anchors * 15) };
            }
            calls.recRuns++;
            return { logits: new Float32Array(0) };
          },
          release: async () => { calls.released++; },
        };
      },
    },
  };
  const runtime = createOrtRuntime({
    ortImpl,
    loadBytes: async () => new Uint8Array([1, 2, 3]),
    baseHref: SELF_BASE,
  });
  return { runtime, calls, setOnDetRun: fn => { onDetRun = fn; } };
}

function setupInferMessageHarness() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    ortGetSession: ortRuntime.getOrCreateSession,
    ortCreateTensor: ortRuntime.createTensor,
    ortLoadBytes: ortRuntime.loadSameOriginBytes,
  };
  const messages = [];
  const listeners = [];
  const source = {
    postMessage: (payload, origin) => messages.push({ payload, origin }),
  };
  globalThis.location = { href: SELF_BASE, origin: SELF_ORIGIN, protocol: 'chrome-extension:' };
  globalThis.window = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    parent: { postMessage: () => {} },
  };
  globalThis.document = { referrer: '' };
  const emit = data => Promise.all(listeners.map(fn => fn({
    origin: data.origin ?? STUDIO_ORIGIN,
    source,
    data,
  })));
  const restore = () => {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.location = saved.location;
    globalThis.fetch = saved.fetch;
    globalThis.createImageBitmap = saved.createImageBitmap;
    ortRuntime.getOrCreateSession = saved.ortGetSession;
    ortRuntime.createTensor = saved.ortCreateTensor;
    ortRuntime.loadSameOriginBytes = saved.ortLoadBytes;
  };
  return { messages, listeners, source, emit, restore, saved };
}

test('허용 오리진: 포털 4종·스튜디오 2종·동일 확장만 통과하고 외부·타 확장·유사 도메인은 거절한다', async () => {
  const inferModule = await import('../src/infer.js?pure-exports=1');
  assert.equal(typeof coreIsAllowed, 'function');
  assert.equal(typeof inferModule.isAllowedInferOrigin, 'function');
  for (const check of [coreIsAllowed, inferModule.isAllowedInferOrigin]) {
    const allowed = [
      'https://safetyreport.go.kr',
      'http://safetyreport.go.kr',
      'https://www.safetyreport.go.kr',
      'http://www.safetyreport.go.kr',
      STUDIO_ORIGIN,
      STUDIO_DEV_ORIGIN,
    ];
    for (const origin of allowed) {
      assert.equal(check(origin, `chrome-extension://${EXT_ID}`), true, origin);
    }
    assert.equal(check(`chrome-extension://${EXT_ID}`, `chrome-extension://${EXT_ID}`), true);
    const rejected = [
      'https://evil.example',
      'http://safemap.worklazy.net',
      'https://safemap.worklazy.net.evil.example',
      'https://evil.safemap.worklazy.net',
      'https://safemap-dev.worklazy.net.evil.example',
      'https://www.safetyreport.go.kr.evil.example',
      `chrome-extension://${OTHER_EXT_ID}`,
      `chrome-extension://${EXT_ID}/path`,
      'chrome-extension://evil.example',
      'null',
      '',
      null,
      undefined,
    ];
    for (const origin of rejected) {
      assert.equal(check(origin, `chrome-extension://${EXT_ID}`), false, String(origin));
    }
    assert.equal(check(STUDIO_ORIGIN, null), true);
    assert.equal(check(`chrome-extension://${EXT_ID}`, null), false);
  }
});

test('SR_INFER_READY는 referrer가 허용되면 그 origin으로, 비허용이면 보내지 않고 빈 referrer면 *로 보낸다', async () => {
  const cases = [
    { referrer: `${STUDIO_ORIGIN}/studio`, expected: STUDIO_ORIGIN },
    { referrer: `${STUDIO_DEV_ORIGIN}/studio`, expected: STUDIO_DEV_ORIGIN },
    { referrer: `${SELF_ORIGIN}/relay.html`, expected: SELF_ORIGIN },
    { referrer: 'https://evil.example/page', expected: null },
    { referrer: '', expected: '*' },
  ];
  for (const item of cases) {
    const saved = {
      window: globalThis.window,
      document: globalThis.document,
      location: globalThis.location,
      fetch: globalThis.fetch,
      parentPost: null,
    };
    const posted = [];
    globalThis.location = { href: SELF_BASE, origin: SELF_ORIGIN, protocol: 'chrome-extension:' };
    globalThis.window = {
      addEventListener: () => {},
      parent: { postMessage: (payload, origin) => posted.push({ payload, origin }) },
    };
    globalThis.document = { referrer: item.referrer };
    try {
      await import(`../src/infer.js?ready=${readyImportCounter++}`);
    } finally {
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.location = saved.location;
      globalThis.fetch = saved.fetch;
    }
    if (item.expected === null) {
      assert.equal(posted.length, 0, `referrer ${item.referrer}`);
    } else {
      assert.equal(posted.length, 1, `referrer ${item.referrer}`);
      assert.equal(posted[0].payload.type, 'SR_INFER_READY');
      assert.equal(posted[0].origin, item.expected);
    }
  }
});

test('inferVideoFramesBatch: priorityTMs 순서·점진 스트리밍·ImageBitmap/RGBA/ArrayBuffer/Base64 입력과 mode 처리', async () => {
  const decodedSizes = [];
  const closedTags = [];
  const externalBitmap = makeFakeBitmap(11, 11, 'external');
  const deps = {
    now: (() => { let t = 1000; return () => { t += 5; return t; }; })(),
    decodeImage: async (bytes) => {
      decodedSizes.push(bytes.length);
      return {
        width: 13,
        height: 13,
        close() { closedTags.push('decoded'); },
      };
    },
    detectPlates: async bitmap => {
      const width = bitmap.width;
      return [{
        plate: '12가3456',
        meanConf: 0.9,
        detScore: 0.9,
        box: { x: width, y: 20, width: 50, height: 20 },
        plateType: 'car',
      }];
    },
    detectOsd: async bitmap => {
      const width = bitmap.width;
      const normTime = width === 11 ? '2026-09-01 08:31:27'
        : (width === 12 ? '2026-09-01 08:31:28' : '2026-09-01 08:31:29');
      return {
        normTime,
        lat: 37.5665,
        lon: 126.978,
        confidence: 0.92,
        rejectedReason: null,
        rejectedReasons: [],
      };
    },
  };
  const frames = [
    { frameId: 'f0', tMs: 0, bitmap: externalBitmap },
    { frameId: 'f1', timeMs: 1000, rgba: solidRgba(12, 12), width: 12, height: 12 },
    { frameId: 'f2', timeMs: 2000, buffer: new Uint8Array([9, 8, 7]).buffer, mime: 'image/jpeg' },
  ];

  const plateProgress = [];
  const platesResult = await inferVideoFramesBatch({
    requestId: 'req-1',
    jobId: 'job-1',
    mode: 'plates',
    priorityTMs: 2000,
    frames,
  }, {
    ...deps,
    onProgress: payload => plateProgress.push(payload),
  });
  assert.equal(decodedSizes.length, 1);
  assert.deepEqual(closedTags, ['decoded']);
  assert.equal(externalBitmap.closed, false, '호출자가 넘긴 ImageBitmap은 닫지 않는다');
  assert.deepEqual(plateProgress.map(item => item.done), [false, false, true]);
  assert.deepEqual(plateProgress.map(item => item.processedFrames), [1, 2, 3]);
  assert.deepEqual(plateProgress.map(item => item.totalFrames), [3, 3, 3]);
  assert.deepEqual(plateProgress.map(item => item.progress), [1 / 3, 2 / 3, 1]);
  assert.equal(platesResult, plateProgress[2]);
  assert.equal(platesResult.type, 'SR_INFER_VIDEO_RESULT');
  assert.equal(platesResult.requestId, 'req-1');
  assert.equal(platesResult.jobId, 'job-1');
  assert.equal(platesResult.ok, true);
  assert.equal(platesResult.done, true);
  assert.equal(platesResult.errorCode, null);
  assert.ok(Number.isInteger(platesResult.elapsedMs) && platesResult.elapsedMs >= 0);
  assert.deepEqual(platesResult.results.map(item => item.frameId), ['f2', 'f1', 'f0']);
  for (const result of platesResult.results) {
    assert.equal(result.plates.length, 1);
    assert.equal(result.plates[0].text, '12가3456');
    assert.equal(result.plates[0].vehicleKind, 'car');
    assert.equal(result.plates[0].box.width, 50);
    assert.deepEqual(result.osd, { normTime: null, lat: null, lon: null, rejectedReason: null });
  }
  assert.equal(platesResult.tracks.length, 1);
  assert.equal(platesResult.tracks[0].frameCount, 3);
  assert.equal(platesResult.tracks[0].plate, '12가3456');
  assert.equal(platesResult.resolvedOsd, null);
  assert.equal(plateProgress[0].latestFrame.frameId, 'f2');
  assert.equal(plateProgress[1].latestFrame.frameId, 'f1');

  let platesCalled = 0;
  const osdProgress = [];
  const osdResult = await inferVideoFramesBatch({
    requestId: 'req-osd',
    jobId: 'job-osd',
    mode: 'osd',
    priorityTMs: 1000,
    frames: [
      { frameId: 'o0', tMs: 0, rgba: solidRgba(11, 11), width: 11, height: 11 },
      { frameId: 'o1', tMs: 1000, rgba: solidRgba(12, 12), width: 12, height: 12 },
      { frameId: 'o2', tMs: 2000, rgba: solidRgba(13, 13), width: 13, height: 13 },
    ],
  }, {
    detectPlates: async () => { platesCalled++; return []; },
    detectOsd: deps.detectOsd,
    onProgress: payload => osdProgress.push(payload),
  });
  assert.equal(platesCalled, 0, 'osd 모드에서는 번호판 탐지를 돌리지 않는다');
  assert.deepEqual(osdResult.results.map(item => item.frameId), ['o1', 'o0', 'o2']);
  assert.equal(osdResult.resolvedOsd.accepted, true);
  assert.equal(osdResult.resolvedOsd.normTime, '2026-09-01 08:31:28');
  assert.deepEqual(osdResult.resolvedOsd.deltasSec, [1, 1]);
  assert.equal(osdResult.results[0].osd.normTime, '2026-09-01 08:31:28');
  assert.equal(osdResult.results[0].osd.lat, 37.5665);
  assert.equal(osdResult.results[0].osd.lon, 126.978);
  assert.deepEqual(osdResult.results[0].plates, []);

  let bothPlates = 0;
  let bothOsd = 0;
  const bothResult = await inferVideoFramesBatch({
    requestId: 'req-both',
    jobId: 'job-both',
    mode: 'both',
    frames: [
      { frameId: 'b0', tMs: 0, rgba: solidRgba(11, 11), width: 11, height: 11 },
      { frameId: 'b1', tMs: 1000, rgba: solidRgba(12, 12), width: 12, height: 12 },
      { frameId: 'b2', tMs: 2000, rgba: solidRgba(13, 13), width: 13, height: 13 },
    ],
  }, {
    detectPlates: async bitmap => { bothPlates++; return deps.detectPlates(bitmap); },
    detectOsd: async bitmap => { bothOsd++; return deps.detectOsd(bitmap); },
  });
  assert.equal(bothPlates, 3);
  assert.equal(bothOsd, 3);
  assert.equal(bothResult.results.every(item => item.plates.length === 1), true);
  assert.equal(bothResult.results.every(item => typeof item.osd.normTime === 'string'), true);
  assert.equal(bothResult.tracks.length, 1);
  assert.equal(bothResult.resolvedOsd.accepted, true);

  const base64Result = await inferVideoFramesBatch({
    requestId: 'req-b64',
    jobId: 'job-b64',
    mode: 'plates',
    frames: [{
      frameId: 'b64',
      tMs: 0,
      mime: 'image/png',
      dataBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
    }],
  }, {
    decodeImage: async bytes => {
      decodedSizes.push(bytes.length);
      assert.deepEqual([...bytes], [1, 2, 3, 4]);
      return makeFakeBitmap(13, 13, 'b64');
    },
    detectPlates: async () => [],
  });
  assert.equal(base64Result.done, true);
  assert.equal(base64Result.results[0].frameId, 'b64');
});

test('inferVideoFramesBatch 취소: 즉시 중단하고 남은 프레임을 돌리지 않으며 취소 결과 1회만 낸다', async () => {
  const messages = [];
  const detected = [];
  let abort = false;
  const result = await inferVideoFramesBatch({
    requestId: 'cancel-req',
    jobId: 'cancel-job',
    mode: 'plates',
    priorityTMs: 0,
    frames: [
      { frameId: 'c0', tMs: 0, bitmap: makeFakeBitmap(21, 21) },
      { frameId: 'c1', tMs: 1000, bitmap: makeFakeBitmap(22, 22) },
      { frameId: 'c2', tMs: 2000, bitmap: makeFakeBitmap(23, 23) },
    ],
  }, {
    detectPlates: async bitmap => { detected.push(bitmap.width); return []; },
    shouldAbort: () => abort,
    onProgress: payload => {
      messages.push(payload);
      if (payload.done === false && payload.processedFrames === 1) abort = true;
    },
  });
  assert.deepEqual(detected, [21]);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].done, false);
  const cancel = messages[1];
  assert.equal(result, cancel);
  assert.equal(cancel.type, 'SR_INFER_VIDEO_RESULT');
  assert.equal(cancel.requestId, 'cancel-req');
  assert.equal(cancel.jobId, 'cancel-job');
  assert.equal(cancel.ok, false);
  assert.equal(cancel.done, true);
  assert.equal(cancel.cancelled, true);
  assert.equal(cancel.errorCode, 'CANCELLED');
  assert.deepEqual(cancel.results, []);
  assert.deepEqual(cancel.tracks, []);
  assert.equal(cancel.resolvedOsd, null);
  assert.ok(Number.isInteger(cancel.elapsedMs) && cancel.elapsedMs >= 0);

  let started = false;
  const immediate = [];
  const immediateResult = await inferVideoFramesBatch({
    requestId: 'cancel-first',
    jobId: 'cancel-first-job',
    mode: 'plates',
    frames: [{ frameId: 'x', tMs: 0, bitmap: makeFakeBitmap(21, 21) }],
  }, {
    detectPlates: async () => { started = true; return []; },
    shouldAbort: () => true,
    onProgress: payload => immediate.push(payload),
  });
  assert.equal(started, false);
  assert.equal(immediate.length, 1);
  assert.equal(immediate[0].cancelled, true);
  assert.equal(immediateResult, immediate[0]);
});

test('SR_INFER_VIDEO_FRAMES 메시지: 허용 오리진만 응답하고 우선순위 스트리밍·취소가 동작한다', async () => {
  const harness = setupInferMessageHarness();
  const mock = makeVideoMockRuntime();
  ortRuntime.getOrCreateSession = (...args) => mock.runtime.getOrCreateSession(...args);
  ortRuntime.createTensor = (...args) => mock.runtime.createTensor(...args);
  ortRuntime.loadSameOriginBytes = async () => new Uint8Array([1, 2, 3]);
  try {
    await import('../src/infer.js?studio=stream');
    const frames = [
      { frameId: 'v0', tMs: 0, rgba: solidRgba(320, 320, 10), width: 320, height: 320 },
      { frameId: 'v1', tMs: 1000, rgba: solidRgba(320, 320, 20), width: 320, height: 320 },
      { frameId: 'v2', tMs: 2000, rgba: solidRgba(320, 320, 30), width: 320, height: 320 },
    ];
    await harness.emit({
      origin: 'https://evil.example',
      type: 'SR_INFER_VIDEO_FRAMES',
      requestId: 'evil-req',
      jobId: 'evil-job',
      mode: 'plates',
      priorityTMs: 2000,
      frames,
    });
    assert.equal(harness.messages.length, 0, '비허용 오리진은 무시한다');

    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('video stream timeout')), 5000);
      const original = harness.source.postMessage;
      harness.source.postMessage = (payload, origin) => {
        original(payload, origin);
        if (payload.type === 'SR_INFER_VIDEO_RESULT' && payload.done === true) {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    await harness.emit({
      origin: STUDIO_ORIGIN,
      type: 'SR_INFER_VIDEO_FRAMES',
      requestId: 'video-req',
      jobId: 'video-job',
      mode: 'plates',
      priorityTMs: 2000,
      frames,
    });
    await done;
    const results = harness.messages.filter(m => m.payload.type === 'SR_INFER_VIDEO_RESULT');
    assert.deepEqual(results.map(m => m.payload.done), [false, false, true]);
    assert.equal(results.every(m => m.origin === STUDIO_ORIGIN), true);
    assert.equal(results.every(m => m.payload.requestId === 'video-req'), true);
    assert.equal(results.every(m => m.payload.jobId === 'video-job'), true);
    assert.equal(results.every(m => m.payload.ok === true), true);
    assert.equal(results.every(m => m.payload.errorCode === null), true);
    const final = results[results.length - 1].payload;
    assert.deepEqual(final.results.map(item => item.frameId), ['v2', 'v1', 'v0']);
    assert.deepEqual(final.results.map(item => item.timeMs), [2000, 1000, 0]);
    assert.equal(final.totalFrames, 3);
    assert.equal(final.progress, 1);
    assert.equal(final.resolvedOsd, null);
  } finally {
    harness.restore();
  }
});

test('SR_INFER_CANCEL 메시지: 진행 중 작업을 즉시 중단하고 취소 결과를 한 번만 보낸다', async () => {
  const harness = setupInferMessageHarness();
  let releaseGate = null;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const mock = makeVideoMockRuntime({ slowGate: gate });
  let firstRunStartedResolve = null;
  const firstRunStarted = new Promise(resolve => { firstRunStartedResolve = resolve; });
  let detRunsSeen = 0;
  mock.setOnDetRun(() => {
    detRunsSeen++;
    if (detRunsSeen === 1) firstRunStartedResolve();
  });
  ortRuntime.getOrCreateSession = (...args) => mock.runtime.getOrCreateSession(...args);
  ortRuntime.createTensor = (...args) => mock.runtime.createTensor(...args);
  ortRuntime.loadSameOriginBytes = async () => new Uint8Array([1, 2, 3]);
  try {
    await import('../src/infer.js?studio=cancel');
    const frames = [
      { frameId: 'k0', tMs: 0, rgba: solidRgba(320, 320, 10), width: 320, height: 320 },
      { frameId: 'k1', tMs: 1000, rgba: solidRgba(320, 320, 20), width: 320, height: 320 },
      { frameId: 'k2', tMs: 2000, rgba: solidRgba(320, 320, 30), width: 320, height: 320 },
    ];
    const videoPromise = harness.emit({
      origin: STUDIO_ORIGIN,
      type: 'SR_INFER_VIDEO_FRAMES',
      requestId: 'cancel-msg-req',
      jobId: 'cancel-msg-job',
      mode: 'plates',
      priorityTMs: 0,
      frames,
    });
    await firstRunStarted;
    await harness.emit({
      origin: STUDIO_ORIGIN,
      type: 'SR_INFER_CANCEL',
      requestId: 'cancel-msg-req',
      jobId: 'cancel-msg-job',
    });
    const cancelled = harness.messages.filter(m => m.payload.type === 'SR_INFER_VIDEO_RESULT');
    assert.equal(cancelled.length, 1, '취소 알림은 즉시 1회 전송');
    assert.equal(cancelled[0].origin, STUDIO_ORIGIN);
    assert.equal(cancelled[0].payload.ok, false);
    assert.equal(cancelled[0].payload.done, true);
    assert.equal(cancelled[0].payload.cancelled, true);
    assert.equal(cancelled[0].payload.errorCode, 'CANCELLED');
    assert.deepEqual(cancelled[0].payload.results, []);
    assert.deepEqual(cancelled[0].payload.tracks, []);
    assert.equal(cancelled[0].payload.resolvedOsd, null);
    assert.ok(Number.isInteger(cancelled[0].payload.elapsedMs));
    releaseGate();
    await videoPromise;
    await new Promise(resolve => setImmediate(resolve));
    const after = harness.messages.filter(m => m.payload.type === 'SR_INFER_VIDEO_RESULT');
    assert.equal(after.length, 1, '취소 뒤 추가 결과를 보내지 않는다');
    assert.equal(mock.calls.detRuns, 1, '남은 프레임 추론을 시작하지 않는다');
  } finally {
    harness.restore();
  }
});

test('SR_INFER_CANCEL에 requestId와 jobId가 없으면 활성 작업을 모두 취소한다', async () => {
  const harness = setupInferMessageHarness();
  let releaseGate = null;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const mock = makeVideoMockRuntime({ slowGate: gate });
  let firstRuns = 0;
  let bothStartedResolve = null;
  const bothStarted = new Promise(resolve => { bothStartedResolve = resolve; });
  mock.setOnDetRun(() => {
    firstRuns++;
    if (firstRuns === 2) bothStartedResolve();
  });
  ortRuntime.getOrCreateSession = (...args) => mock.runtime.getOrCreateSession(...args);
  ortRuntime.createTensor = (...args) => mock.runtime.createTensor(...args);
  ortRuntime.loadSameOriginBytes = async () => new Uint8Array([1, 2, 3]);
  try {
    await import('../src/infer.js?studio=cancel-all');
    const frames = [{
      frameId: 'all0',
      tMs: 0,
      rgba: solidRgba(320, 320, 10),
      width: 320,
      height: 320,
    }];
    const firstJob = harness.emit({
      origin: STUDIO_ORIGIN,
      type: 'SR_INFER_VIDEO_FRAMES',
      requestId: 'all-req-1',
      jobId: 'all-job-1',
      mode: 'plates',
      priorityTMs: 0,
      frames,
    });
    const secondJob = harness.emit({
      origin: STUDIO_ORIGIN,
      type: 'SR_INFER_VIDEO_FRAMES',
      requestId: 'all-req-2',
      jobId: 'all-job-2',
      mode: 'plates',
      priorityTMs: 0,
      frames,
    });
    await bothStarted;
    await harness.emit({
      origin: STUDIO_ORIGIN,
      type: 'SR_INFER_CANCEL',
    });
    const cancelled = harness.messages
      .filter(message => message.payload.type === 'SR_INFER_VIDEO_RESULT')
      .map(message => message.payload);
    assert.equal(cancelled.length, 2, '활성 작업마다 취소 알림을 1회씩 보낸다');
    assert.deepEqual(cancelled.map(item => item.jobId).sort(), ['all-job-1', 'all-job-2']);
    for (const payload of cancelled) {
      assert.equal(payload.ok, false);
      assert.equal(payload.done, true);
      assert.equal(payload.cancelled, true);
      assert.equal(payload.errorCode, 'CANCELLED');
      assert.deepEqual(payload.results, []);
      assert.deepEqual(payload.tracks, []);
      assert.equal(payload.resolvedOsd, null);
    }
    releaseGate();
    await Promise.all([firstJob, secondJob]);
    await new Promise(resolve => setImmediate(resolve));
    const after = harness.messages.filter(message => message.payload.type === 'SR_INFER_VIDEO_RESULT');
    assert.equal(after.length, 2, '취소 뒤 추가 결과를 보내지 않는다');
    assert.equal(mock.calls.detRuns, 2, '두 작업 모두 첫 프레임 뒤 추가 프레임을 시작하지 않는다');
  } finally {
    harness.restore();
  }
});

test('resolveOrtNumThreads와 createOrtRuntime은 crossOriginIsolated에 따라 스레드를 결정한다', async () => {
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: false, navigator: { hardwareConcurrency: 8 } }), 1);
  assert.equal(resolveOrtNumThreads({}), 1);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true, navigator: { hardwareConcurrency: 2 } }), 2);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true, navigator: { hardwareConcurrency: 8 } }), 4);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true, navigator: { hardwareConcurrency: 1 } }), 1);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true, navigator: { hardwareConcurrency: 16 } }), 4);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true, navigator: { hardwareConcurrency: 0 } }), 1);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true, navigator: { hardwareConcurrency: Number.NaN } }), 1);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: true }), 1);
  assert.equal(resolveOrtNumThreads({ crossOriginIsolated: false }), 1);

  const ortImpl = { env: { wasm: {} }, Tensor: class {}, InferenceSession: { create: async () => ({ run: async () => ({}), release: async () => {} }) } };
  const isolatedRuntime = createOrtRuntime({
    ortImpl: { env: { wasm: {} }, Tensor: ortImpl.Tensor, InferenceSession: ortImpl.InferenceSession },
    envGlobal: { crossOriginIsolated: true, navigator: { hardwareConcurrency: 8 } },
    loadBytes: async () => new Uint8Array([1]),
    baseHref: SELF_BASE,
  });
  await isolatedRuntime.ensureOrt();
  assert.equal(isolatedRuntime.getRuntimeStatus().wasm.numThreads, 4);

  const embeddedImpl = { env: { wasm: {} }, Tensor: ortImpl.Tensor, InferenceSession: ortImpl.InferenceSession };
  const embeddedRuntime = createOrtRuntime({
    ortImpl: embeddedImpl,
    envGlobal: { crossOriginIsolated: false, navigator: { hardwareConcurrency: 8 } },
    loadBytes: async () => new Uint8Array([1]),
    baseHref: SELF_BASE,
  });
  await embeddedRuntime.ensureOrt();
  assert.equal(embeddedImpl.env.wasm.numThreads, 1);
  assert.equal(embeddedRuntime.getRuntimeStatus().wasm.numThreads, 1);

  const isolatedImpl = { env: { wasm: {} }, Tensor: ortImpl.Tensor, InferenceSession: ortImpl.InferenceSession };
  const configuredRuntime = createOrtRuntime({
    ortImpl: isolatedImpl,
    envGlobal: { crossOriginIsolated: true, navigator: { hardwareConcurrency: 2 } },
    loadBytes: async () => new Uint8Array([1]),
    baseHref: SELF_BASE,
  });
  await configuredRuntime.ensureOrt();
  assert.equal(isolatedImpl.env.wasm.numThreads, 2);
  assert.equal(configuredRuntime.getRuntimeStatus().wasm.numThreads, 2);
});

test('videoPlates.js 정적 보안 검사: 브라우저·네트워크·저장소 금지 토큰 0건', () => {
  const forbidden = ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'fetch(', 'XMLHttpRequest'];
  for (const path of ['src/videoPlates.js', 'src/inferCore.js', 'src/infer.js']) {
    const source = readFileSync(path, 'utf8');
    for (const token of forbidden) {
      assert.equal(source.includes(token), false, `${path}: ${token}`);
    }
  }
});
