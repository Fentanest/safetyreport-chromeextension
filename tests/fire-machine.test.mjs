import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import {
  COOLDOWN_MS,
  COOLDOWN_RETRY_EXHAUSTED_CODE,
  MAX_COOLDOWN_RETRIES_PER_SHOT,
  SUBMIT_INTENT_INTERRUPTED_CODE,
  createFireMachine,
  runFireMachineVector,
} from '../src/directReport/fireMachine.js';
import {
  DEFAULT_DIALOG_POLICY,
  classifyDialog,
  describePauseReason,
  getDefaultDialogPolicy,
} from '../src/directReport/dialogs.js';
import {
  computePersistedRemainingCooldownMs,
  createDirectRuntimeClient,
  isPostSubmitPortalEvent,
  mountDirectReportHud,
} from '../src/directReport/fireUi.js';
import {
  createDirectReportStore,
  createMemoryBinaryBackend,
  createMemoryDbDriver,
} from '../src/directReport/store.js';

const require = createRequire(import.meta.url);
const { createPortalBridgeCore } = require(
  resolve('contracts/direct-report-v1/portal-bridge/portal-bridge-core.js'),
);

const vectorPath = resolve('contracts/direct-report-v1/vectors/fire-machine.json');
const vectorFile = JSON.parse(readFileSync(vectorPath, 'utf8'));

const BANNED_JARGON_TOKENS = [
  '탄',
  '장전',
  '블롭',
  '체크포인트',
  'PC',
  'EXIF',
  'OSD',
  'ONNX',
  'WASM',
  'OCR',
  'AI',
  '모델',
  '릴레이',
];

function assertNoBannedJargon(text, label = '') {
  for (const token of BANNED_JARGON_TOKENS) {
    assert.equal(text.includes(token), false, `${label} must not include ${token}: ${text}`);
  }
}

test('fire-machine contract constants match spec', () => {
  assert.equal(COOLDOWN_MS, vectorFile.spec.cooldownMs);
  assert.equal(COOLDOWN_MS, 62_000);
  assert.equal(MAX_COOLDOWN_RETRIES_PER_SHOT, vectorFile.spec.maxCooldownRetriesPerShot);
  assert.equal(COOLDOWN_RETRY_EXHAUSTED_CODE, vectorFile.spec.cooldownRetryExhaustedCode);
});

for (const vectorCase of vectorFile.cases) {
  test(`fire-machine vector: ${vectorCase.id}`, () => {
    const actual = runFireMachineVector(vectorCase);
    assert.deepEqual(actual, vectorCase.expected);
  });
}

test('fire-machine refuses cooldown shorter than 62000ms and enforces both monotonic and wall-clock deadlines', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-a', 'shot-b'],
    cooldownMs: 10_000,
  });
  const s0 = machine.step({ event: 'START', monoMs: 100, wallMs: 1_700_000_000_000 });
  assert.equal(s0.action, 'FIRE');
  machine.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000101',
    monoMs: 1_000,
    wallMs: 1_700_000_001_000,
  });

  const earlyMono = machine.step({
    event: 'TICK',
    monoMs: 62_999,
    wallMs: 1_700_000_121_000,
  });
  assert.equal(earlyMono.action, 'WAIT_COOLDOWN');
  assert.equal(machine.getState().firedShotIds.length, 1);

  const machine2 = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-a', 'shot-b'],
  });
  machine2.step({ event: 'START', monoMs: 0, wallMs: 1_700_000_000_000 });
  machine2.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000101',
    monoMs: 1_000,
    wallMs: 1_700_000_001_000,
  });
  const earlyWall = machine2.step({
    event: 'TICK',
    monoMs: 121_000,
    wallMs: 1_700_000_062_999,
  });
  assert.equal(earlyWall.action, 'WAIT_COOLDOWN');
  assert.equal(machine2.getState().firedShotIds.length, 1);

  const ready = machine2.step({
    event: 'TICK',
    monoMs: 121_000,
    wallMs: 1_700_000_063_000,
  });
  assert.equal(ready.action, 'FIRE');
  assert.equal(ready.shotId, 'shot-b');
});

test('fire-machine preserves remaining 62000ms cooldown across PAUSE and RESUME', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  assert.equal(machine.step({ event: 'START', monoMs: 0 }).action, 'FIRE');
  const wait = machine.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000201',
    monoMs: 1_000,
  });
  assert.equal(wait.action, 'WAIT_COOLDOWN');
  assert.equal(wait.cooldownUntilMonoMs, 63_000);

  assert.equal(machine.step({ event: 'PAUSE', reason: 'USER_PAUSE', monoMs: 11_000 }).action, 'PAUSE');
  const resumed = machine.step({ event: 'RESUME', monoMs: 12_000 });
  assert.equal(resumed.action, 'WAIT_COOLDOWN');
  assert.equal(resumed.remainingMs, 51_000);
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  assert.equal(machine.step({ event: 'TICK', monoMs: 62_999 }).action, 'WAIT_COOLDOWN');
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  const fired = machine.step({ event: 'TICK', monoMs: 63_000 });
  assert.equal(fired.action, 'FIRE');
  assert.equal(fired.shotId, 'shot-2');
  assert.deepEqual(machine.getState().fireTimesMonoMs, [0, 63_000]);
});

test('fire-machine blocks RESUME on unknown_result and enforces 62000ms cooldown after INTERRUPT + RESOLVE_UNKNOWN', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  machine.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 });
  machine.step({ event: 'INTERRUPT', monoMs: 500, wallMs: 1_800_000_000_500 });
  assert.equal(machine.getState().pausedReason, SUBMIT_INTENT_INTERRUPTED_CODE);
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);
  assert.equal(machine.getState().pendingOutcomeShotId, 'shot-1');

  const blockedResume = machine.step({ event: 'RESUME', monoMs: 10_000, wallMs: 1_800_000_010_000 });
  assert.equal(blockedResume.action, 'NONE');
  assert.equal(blockedResume.reason, SUBMIT_INTENT_INTERRUPTED_CODE);
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  const resolved = machine.step({
    event: 'RESOLVE_UNKNOWN',
    shotId: 'shot-1',
    resolution: 'submitted',
    monoMs: 15_000,
    wallMs: 1_800_000_015_000,
  });
  assert.equal(resolved.action, 'RESOLVED_UNKNOWN');
  assert.equal(machine.getState().pendingOutcomeShotId, null);

  const earlyStart = machine.step({ event: 'START', monoMs: 62_499, wallMs: 1_800_000_062_499 });
  assert.equal(earlyStart.action, 'WAIT_COOLDOWN');
  assert.equal(earlyStart.remainingMs, 1);
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  const next = machine.step({ event: 'TICK', monoMs: 62_500, wallMs: 1_800_000_062_500 });
  assert.equal(next.action, 'FIRE');
  assert.equal(next.shotId, 'shot-2');
});

test('fire-machine marks postSubmit SUBMIT_ERROR and postSubmit UNKNOWN_DIALOG as unknown_result, blocks RESUME, and enforces 62000ms cooldown', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  assert.equal(machine.step({ event: 'START', monoMs: 1_000, wallMs: 1_800_000_001_000 }).action, 'FIRE');

  const paused = machine.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_ERROR',
    monoMs: 2_000,
    wallMs: 1_800_000_002_000,
  });
  assert.deepEqual(paused, {
    action: 'PAUSE',
    reason: 'SUBMIT_ERROR',
    shotId: 'shot-1',
    unknownResult: true,
  });
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);
  assert.equal(machine.getState().pendingOutcomeShotId, 'shot-1');
  assert.equal(machine.getState().cooldownUntilMonoMs, 64_000);
  assert.equal(machine.getState().cooldownUntilWallMs, 1_800_000_064_000);

  const blocked = machine.step({ event: 'RESUME', monoMs: 90_000, wallMs: 1_800_000_090_000 });
  assert.equal(blocked.action, 'NONE');
  assert.equal(blocked.reason, SUBMIT_INTENT_INTERRUPTED_CODE);
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  const machineAlert = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  machineAlert.step({ event: 'START', monoMs: 1_000, wallMs: 1_800_000_001_000 });
  const alertPause = machineAlert.step({
    event: 'PORTAL_RESULT',
    kind: 'UNKNOWN_DIALOG',
    postSubmit: true,
    monoMs: 2_000,
    wallMs: 1_800_000_002_000,
  });
  assert.equal(alertPause.unknownResult, true);
  assert.equal(alertPause.reason, 'UNKNOWN_DIALOG');
  assert.deepEqual(machineAlert.getState().unknownResultShotIds, ['shot-1']);

  const blockedAlertResume = machineAlert.step({
    event: 'RESUME',
    monoMs: 10_000,
    wallMs: 1_800_000_010_000,
  });
  assert.equal(blockedAlertResume.action, 'NONE');
  assert.equal(blockedAlertResume.reason, SUBMIT_INTENT_INTERRUPTED_CODE);

  machineAlert.step({
    event: 'RESOLVE_UNKNOWN',
    shotId: 'shot-1',
    resolution: 'retry',
    monoMs: 11_000,
    wallMs: 1_800_000_011_000,
  });
  const waitRetry = machineAlert.step({
    event: 'START',
    monoMs: 63_999,
    wallMs: 1_800_000_063_999,
  });
  assert.equal(waitRetry.action, 'WAIT_COOLDOWN');
  assert.equal(waitRetry.remainingMs, 1);

  const retryFire = machineAlert.step({
    event: 'TICK',
    monoMs: 64_000,
    wallMs: 1_800_000_064_000,
  });
  assert.equal(retryFire.action, 'FIRE');
  assert.equal(retryFire.shotId, 'shot-1');
});

test('fire-machine reconciles trailing SUBMIT_SUCCESS after postSubmit UNKNOWN_DIALOG for single and multi-shot runs', () => {
  const single = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-only'],
  });
  single.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 });
  single.step({
    event: 'PORTAL_RESULT',
    kind: 'UNKNOWN_DIALOG',
    postSubmit: true,
    monoMs: 1_000,
    wallMs: 1_800_000_001_000,
  });
  assert.deepEqual(single.getState().unknownResultShotIds, ['shot-only']);

  const completed = single.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000801',
    monoMs: 1_050,
    wallMs: 1_800_000_001_050,
  });
  assert.deepEqual(completed, {
    action: 'COMPLETED',
    shotId: 'shot-only',
    sttemntNo: '1270000801',
  });
  assert.equal(single.getState().phase, 'completed');
  assert.deepEqual(single.getState().unknownResultShotIds, []);
  assert.deepEqual(single.getState().submittedSttemntNos, ['1270000801']);
  assert.equal(single.getState().pendingOutcomeShotId, null);

  const multiVectorResult = runFireMachineVector({
    id: 'post-submit-unknown-dialog-followed-by-submit-success',
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
    steps: [
      { monoMs: 0, event: 'START' },
      { monoMs: 900, event: 'PORTAL_RESULT', kind: 'UNKNOWN_DIALOG', postSubmit: true },
      { monoMs: 1_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_SUCCESS', sttemntNo: '1270000099', postSubmit: true },
      { monoMs: 62_999, event: 'TICK' },
      { monoMs: 63_000, event: 'TICK' },
      { monoMs: 64_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_SUCCESS', sttemntNo: '1270000100', postSubmit: true },
    ],
  });
  assert.deepEqual(multiVectorResult, {
    firedShotIds: ['shot-1', 'shot-2'],
    fireTimesMonoMs: [0, 63_000],
    submittedSttemntNos: ['1270000099', '1270000100'],
    finalPhase: 'completed',
    pausedReason: null,
    autoRefireCount: 0,
    unknownResultShotIds: [],
  });
});

test('fire-machine semi reconciles trailing SUBMIT_SUCCESS after postSubmit UNKNOWN_DIALOG with waiting_confirm cooldown', () => {
  const machine = createFireMachine({
    mode: 'semi',
    shotIds: ['shot-1', 'shot-2'],
  });
  assert.equal(
    machine.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 }).action,
    'FIRE',
  );
  const paused = machine.step({
    event: 'PORTAL_RESULT',
    kind: 'UNKNOWN_DIALOG',
    postSubmit: true,
    monoMs: 1_000,
    wallMs: 1_800_000_001_000,
  });
  assert.deepEqual(paused, {
    action: 'PAUSE',
    reason: 'UNKNOWN_DIALOG',
    shotId: 'shot-1',
    unknownResult: true,
  });
  assert.equal(machine.getState().phase, 'paused');
  assert.equal(machine.getState().pausedReason, 'UNKNOWN_DIALOG');
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);
  assert.equal(machine.getState().pendingOutcomeShotId, 'shot-1');
  assert.equal(machine.getState().cooldownUntilMonoMs, 63_000);
  assert.equal(machine.getState().cooldownUntilWallMs, 1_800_000_063_000);

  const reconciled = machine.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000802',
    monoMs: 2_000,
    wallMs: 1_800_000_002_000,
  });
  assert.equal(reconciled.action, 'WAIT_COOLDOWN');
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.shotId, 'shot-1');
  assert.equal(reconciled.nextShotId, 'shot-2');
  assert.equal(reconciled.cooldownUntilMonoMs, 64_000);
  assert.equal(machine.getState().phase, 'waiting_confirm');
  assert.equal(machine.getState().pausedReason, null);
  assert.equal(machine.getState().pendingOutcomeShotId, null);
  assert.deepEqual(machine.getState().unknownResultShotIds, []);
  assert.deepEqual(machine.getState().submittedSttemntNos, ['1270000802']);

  const early = machine.step({
    event: 'CONFIRM_NEXT',
    monoMs: 63_999,
    wallMs: 1_800_000_063_999,
  });
  assert.equal(early.action, 'WAIT_COOLDOWN');
  const next = machine.step({
    event: 'CONFIRM_NEXT',
    monoMs: 64_000,
    wallMs: 1_800_000_064_000,
  });
  assert.equal(next.action, 'FIRE');
  assert.equal(next.shotId, 'shot-2');
});

test('fire-machine semi blocks RESUME after postSubmit UNKNOWN_DIALOG when SUBMIT_SUCCESS never arrives', () => {
  const machine = createFireMachine({
    mode: 'semi',
    shotIds: ['shot-1', 'shot-2'],
  });
  machine.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 });
  machine.step({
    event: 'PORTAL_RESULT',
    kind: 'UNKNOWN_DIALOG',
    postSubmit: true,
    monoMs: 1_000,
    wallMs: 1_800_000_001_000,
  });
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);
  assert.equal(machine.getState().pendingOutcomeShotId, 'shot-1');

  const blocked = machine.step({
    event: 'RESUME',
    monoMs: 100_000,
    wallMs: 1_800_000_100_000,
  });
  assert.equal(blocked.action, 'NONE');
  assert.equal(blocked.reason, SUBMIT_INTENT_INTERRUPTED_CODE);
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);
  assert.equal(machine.getState().phase, 'paused');
  assert.equal(machine.getState().pausedReason, 'UNKNOWN_DIALOG');
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);
  assert.equal(machine.getState().pendingOutcomeShotId, 'shot-1');
});

test('fire-machine postSubmit AI_CORRECT_POPUP records unknown_result, blocks RESUME, and reconciles trailing SUBMIT_SUCCESS', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  machine.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 });
  const paused = machine.step({
    event: 'PORTAL_RESULT',
    kind: 'AI_CORRECT_POPUP',
    postSubmit: true,
    monoMs: 1_000,
    wallMs: 1_800_000_001_000,
  });
  assert.deepEqual(paused, {
    action: 'PAUSE',
    reason: 'AI_CORRECT_POPUP',
    shotId: 'shot-1',
    unknownResult: true,
  });
  assert.equal(machine.getState().pausedReason, 'AI_CORRECT_POPUP');
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);
  assert.equal(machine.getState().pendingOutcomeShotId, 'shot-1');
  assert.equal(machine.getState().cooldownUntilMonoMs, 63_000);

  const blocked = machine.step({
    event: 'RESUME',
    monoMs: 100_000,
    wallMs: 1_800_000_100_000,
  });
  assert.equal(blocked.action, 'NONE');
  assert.equal(blocked.reason, SUBMIT_INTENT_INTERRUPTED_CODE);
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  const reconciled = machine.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000804',
    monoMs: 101_000,
    wallMs: 1_800_000_101_000,
  });
  assert.equal(reconciled.action, 'WAIT_COOLDOWN');
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.shotId, 'shot-1');
  assert.equal(reconciled.nextShotId, 'shot-2');
  assert.equal(machine.getState().phase, 'cooldown');
  assert.equal(machine.getState().pausedReason, null);
  assert.equal(machine.getState().pendingOutcomeShotId, null);
  assert.deepEqual(machine.getState().unknownResultShotIds, []);
  assert.deepEqual(machine.getState().submittedSttemntNos, ['1270000804']);
});

test('fire-machine pre-submit AI_CORRECT_POPUP keeps unknownResultShotIds empty, reconciles success, and allows RESUME', () => {
  const reconciledMachine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  reconciledMachine.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 });
  const paused = reconciledMachine.step({
    event: 'PORTAL_RESULT',
    kind: 'AI_CORRECT_POPUP',
    postSubmit: false,
    monoMs: 1_000,
    wallMs: 1_800_000_001_000,
  });
  assert.deepEqual(paused, { action: 'PAUSE', reason: 'AI_CORRECT_POPUP' });
  assert.equal(reconciledMachine.getState().pausedReason, 'AI_CORRECT_POPUP');
  assert.deepEqual(reconciledMachine.getState().unknownResultShotIds, []);
  assert.equal(reconciledMachine.getState().pendingOutcomeShotId, 'shot-1');

  const reconciled = reconciledMachine.step({
    event: 'PORTAL_RESULT',
    kind: 'SUBMIT_SUCCESS',
    sttemntNo: '1270000805',
    monoMs: 2_000,
    wallMs: 1_800_000_002_000,
  });
  assert.equal(reconciled.action, 'WAIT_COOLDOWN');
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.shotId, 'shot-1');
  assert.equal(reconciled.nextShotId, 'shot-2');
  assert.equal(reconciledMachine.getState().phase, 'cooldown');
  assert.equal(reconciledMachine.getState().pausedReason, null);
  assert.equal(reconciledMachine.getState().pendingOutcomeShotId, null);
  assert.deepEqual(reconciledMachine.getState().unknownResultShotIds, []);
  assert.deepEqual(reconciledMachine.getState().submittedSttemntNos, ['1270000805']);

  const resumedMachine = createFireMachine({
    mode: 'semi',
    shotIds: ['shot-1', 'shot-2'],
  });
  resumedMachine.step({ event: 'START', monoMs: 0, wallMs: 1_800_000_000_000 });
  resumedMachine.step({
    event: 'PORTAL_RESULT',
    kind: 'AI_CORRECT_POPUP',
    postSubmit: false,
    monoMs: 1_000,
    wallMs: 1_800_000_001_000,
  });
  assert.deepEqual(resumedMachine.getState().unknownResultShotIds, []);
  assert.equal(resumedMachine.getState().pendingOutcomeShotId, 'shot-1');

  const resumed = resumedMachine.step({
    event: 'RESUME',
    monoMs: 2_000,
    wallMs: 1_800_000_002_000,
  });
  assert.equal(resumed.action, 'FIRE');
  assert.equal(resumed.shotId, 'shot-1');
  assert.equal(resumedMachine.getState().pendingOutcomeShotId, null);
  assert.equal(resumedMachine.getState().pausedReason, null);
  assert.equal(resumedMachine.getState().phase, 'firing');
  assert.deepEqual(resumedMachine.getState().firedShotIds, ['shot-1', 'shot-1']);
});

test('fire-machine contract vectors for pre-submit cooldown pause/resume, initialLastSubmit, and post-submit failures', () => {
  const preSubmitPause = runFireMachineVector({
    id: 'pre-submit-pause-resume-honors-62s-cooldown',
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
    steps: [
      { monoMs: 0, wallMs: 1_700_000_000_000, event: 'START' },
      { monoMs: 1_000, wallMs: 1_700_000_001_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_SUCCESS', sttemntNo: '1270000011' },
      { monoMs: 10_000, wallMs: 1_700_000_010_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_ERROR', errorCode: 'TIMEZONE_NOT_KST', postSubmit: false },
      { monoMs: 20_000, wallMs: 1_700_000_020_000, event: 'RESUME' },
      { monoMs: 62_999, wallMs: 1_700_000_062_999, event: 'TICK' },
      { monoMs: 63_000, wallMs: 1_700_000_063_000, event: 'TICK' },
      { monoMs: 64_000, wallMs: 1_700_000_064_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_SUCCESS', sttemntNo: '1270000012' },
    ],
  });
  assert.deepEqual(preSubmitPause, {
    firedShotIds: ['shot-1', 'shot-2'],
    fireTimesMonoMs: [0, 63_000],
    submittedSttemntNos: ['1270000011', '1270000012'],
    finalPhase: 'completed',
    pausedReason: null,
    autoRefireCount: 0,
    unknownResultShotIds: [],
  });

  const newBatchPersisted = runFireMachineVector({
    id: 'new-batch-start-honors-persisted-62s-cooldown',
    mode: 'auto',
    shotIds: ['shot-1'],
    initialLastSubmitMonoMs: 1_000,
    initialLastSubmitWallMs: 1_700_000_001_000,
    steps: [
      { monoMs: 15_000, wallMs: 1_700_000_015_000, event: 'START' },
      { monoMs: 63_000, wallMs: 1_700_000_062_999, event: 'TICK' },
      { monoMs: 63_001, wallMs: 1_700_000_063_000, event: 'TICK' },
      { monoMs: 64_000, wallMs: 1_700_000_064_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_SUCCESS', sttemntNo: '1270000051', postSubmit: true },
    ],
  });
  assert.deepEqual(newBatchPersisted, {
    firedShotIds: ['shot-1'],
    fireTimesMonoMs: [63_001],
    submittedSttemntNos: ['1270000051'],
    finalPhase: 'completed',
    pausedReason: null,
    autoRefireCount: 0,
    unknownResultShotIds: [],
  });

  const initialLastSubmit = runFireMachineVector({
    id: 'cross-batch-initial-last-submit-62s-cooldown',
    mode: 'auto',
    shotIds: ['shot-next'],
    initialLastSubmitMonoMs: 1_000,
    initialLastSubmitWallMs: 1_700_000_001_000,
    steps: [
      { monoMs: 20_000, wallMs: 1_700_000_120_000, event: 'START' },
      { monoMs: 62_999, wallMs: 1_700_000_120_000, event: 'TICK' },
      { monoMs: 63_000, wallMs: 1_700_000_120_000, event: 'TICK' },
      { monoMs: 64_000, wallMs: 1_700_000_121_000, event: 'PORTAL_RESULT', kind: 'SUBMIT_SUCCESS', sttemntNo: '1270000021' },
    ],
  });
  assert.deepEqual(initialLastSubmit, {
    firedShotIds: ['shot-next'],
    fireTimesMonoMs: [63_000],
    submittedSttemntNos: ['1270000021'],
    finalPhase: 'completed',
    pausedReason: null,
    autoRefireCount: 0,
    unknownResultShotIds: [],
  });

  for (const [id, resultPayload, expectedReason] of [
    ['post-submit-sttemnt-no-mismatch-unknown-result-no-refire', { kind: 'SUBMIT_ERROR', errorCode: 'STTEMNT_NO_MISMATCH', postSubmit: true }, 'SUBMIT_ERROR'],
    ['post-submit-http-502-unknown-result-no-refire', { kind: 'SUBMIT_ERROR', httpStatus: 502, postSubmit: true }, 'SUBMIT_ERROR'],
    ['post-submit-unknown-dialog-unknown-result-no-refire', { kind: 'UNKNOWN_DIALOG', postSubmit: true }, 'UNKNOWN_DIALOG'],
  ]) {
    const res = runFireMachineVector({
      id,
      mode: 'auto',
      shotIds: ['shot-1', 'shot-2'],
      steps: [
        { monoMs: 0, event: 'START' },
        { monoMs: 1_000, event: 'PORTAL_RESULT', ...resultPayload },
        { monoMs: 70_000, event: 'RESUME' },
        { monoMs: 150_000, event: 'TICK' },
      ],
    });
    assert.deepEqual(res, {
      firedShotIds: ['shot-1'],
      fireTimesMonoMs: [0],
      submittedSttemntNos: [],
      finalPhase: 'paused',
      pausedReason: expectedReason,
      autoRefireCount: 0,
      unknownResultShotIds: ['shot-1'],
    }, id);
  }
});

test('fire-machine initialCooldownUntilMonoMs and initialCooldownUntilWallMs block early firing under clock skew', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['batch2-shot1'],
    initialMonoMs: 5_000,
    initialWallMs: 1_800_000_005_000,
    initialCooldownUntilMonoMs: 47_000,
    initialCooldownUntilWallMs: 1_800_000_047_000,
  });
  const startWait = machine.step({
    event: 'START',
    monoMs: 5_000,
    wallMs: 1_800_000_005_000,
  });
  assert.equal(startWait.action, 'WAIT_COOLDOWN');
  assert.equal(startWait.remainingMs, 42_000);

  // Wall clock jumps +100s forward while monotonic is still 1ms short.
  const skewAhead = machine.step({
    event: 'TICK',
    monoMs: 46_999,
    wallMs: 1_800_000_105_000,
  });
  assert.equal(skewAhead.action, 'WAIT_COOLDOWN');
  assert.equal(machine.getState().firedShotIds.length, 0);

  const ready = machine.step({
    event: 'TICK',
    monoMs: 47_000,
    wallMs: 1_800_000_105_000,
  });
  assert.equal(ready.action, 'FIRE');
  assert.equal(ready.shotId, 'batch2-shot1');
});

test('dialogs policy approves only allowed confirm prefix and pauses on unknown dialogs', () => {
  const policy = getDefaultDialogPolicy();
  assert.deepEqual(policy.approve, ['유형, 사진·동영상, 위치, 내용이 맞는지']);
  assert.deepEqual(policy.cooldown, ['60초 후에 다시 시도해 주세요.']);
  assert.deepEqual(policy.logOnly, DEFAULT_DIALOG_POLICY.logOnly);

  const okConfirm = classifyDialog('confirm', '유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.');
  assert.equal(okConfirm.action, 'approve');
  assert.equal(okConfirm.allow, true);

  const badConfirm = classifyDialog('confirm', '내용을 모두 삭제하시겠습니까?');
  assert.equal(badConfirm.action, 'pause');
  assert.equal(badConfirm.allow, false);
  assert.equal(badConfirm.reason, 'UNKNOWN_DIALOG');

  const cdAlert = classifyDialog('alert', '60초 후에 다시 시도해 주세요.');
  assert.equal(cdAlert.action, 'cooldown');
  assert.equal(cdAlert.reason, 'SUBMIT_COOLDOWN');

  const logAlert = classifyDialog('alert', '등록되었습니다.');
  assert.equal(logAlert.action, 'logOnly');
  assert.equal(logAlert.allow, true);

  const badAlert = classifyDialog('alert', '필수 입력값이 누락되었습니다.');
  assert.equal(badAlert.action, 'pause');
  assert.equal(badAlert.reason, 'UNKNOWN_DIALOG');
});

test('pause descriptions including STORAGE_ERROR and LEASE_LOST use easy Korean without banned technical or jargon terms', () => {
  const reasons = [
    'UNKNOWN_DIALOG',
    'VALIDATION',
    'AI_CORRECT_POPUP',
    'SESSION_LOST',
    'HTTP_429',
    'SUBMIT_COOLDOWN',
    'COOLDOWN_RETRY_EXHAUSTED',
    'SUBMIT_INTENT_INTERRUPTED',
    'TIMEZONE_NOT_KST',
    'SOURCE_LOST',
    'LEASE_HELD',
    'LEASE_LOST',
    'STORAGE_ERROR',
    'FORM_CHANGED',
    'CAPTCHA_REQUIRED',
    'VERIFY_FAILED',
    'SUBMIT_ERROR',
  ];
  for (const reason of reasons) {
    const desc = describePauseReason(reason);
    assert.ok(desc.title.length > 0, reason);
    assert.ok(desc.body.length > 0, reason);
    assertNoBannedJargon(desc.title, `${reason} title`);
    assertNoBannedJargon(desc.body, `${reason} body`);
  }
});

test('isPostSubmitPortalEvent classifies post-submit vs pre-submit portal events accurately', () => {
  assert.equal(isPostSubmitPortalEvent({ event: 'SESSION_LOST', postSubmit: true }), true);
  assert.equal(isPostSubmitPortalEvent({ event: 'SUBMIT_ERROR', postSubmit: false }), false);
  assert.equal(isPostSubmitPortalEvent({ event: 'SUBMIT_ERROR' }), true);
  assert.equal(isPostSubmitPortalEvent({ event: 'UNKNOWN_DIALOG', dialog: { kind: 'alert' } }), true);
  assert.equal(isPostSubmitPortalEvent({ event: 'UNKNOWN_DIALOG', dialog: { kind: 'confirm' } }), false);
  assert.equal(isPostSubmitPortalEvent({ event: 'AI_CORRECT_POPUP' }), false);
  assert.equal(isPostSubmitPortalEvent({ event: 'SESSION_LOST' }), false);
  assert.equal(isPostSubmitPortalEvent({ event: 'HTTP_429' }), false);
  assert.equal(isPostSubmitPortalEvent({ event: 'SUBMIT_COOLDOWN' }), false);
});

test('computePersistedRemainingCooldownMs enforces 62000ms across same-boot skew and cross-boot wall rollback', () => {
  const stored = {
    lastSubmitWallMs: 1_800_000_000_000,
    cooldownUntilWallMs: 1_800_000_062_000,
    lastSubmitMonotonicMs: 10_000,
    cooldownUntilMonotonicMs: 72_000,
    bootSessionId: 'boot-1',
  };

  // Same boot, 20s elapsed normally.
  assert.equal(
    computePersistedRemainingCooldownMs(stored, stored.cooldownUntilWallMs, {
      monoMs: 30_000,
      wallMs: 1_800_000_020_000,
      bootSessionId: 'boot-1',
    }),
    42_000,
  );

  // Same boot, wall clock jumped +120s ahead, monotonic only +20s -> monotonic enforces 42s.
  assert.equal(
    computePersistedRemainingCooldownMs(stored, stored.cooldownUntilWallMs, {
      monoMs: 30_000,
      wallMs: 1_800_000_120_000,
      bootSessionId: 'boot-1',
    }),
    42_000,
  );

  // Same boot, wall clock rolled back behind lastSubmitWallMs -> enforces full 62s.
  assert.equal(
    computePersistedRemainingCooldownMs(stored, stored.cooldownUntilWallMs, {
      monoMs: 30_000,
      wallMs: 1_799_999_900_000,
      bootSessionId: 'boot-1',
    }),
    COOLDOWN_MS,
  );

  // Different bootSessionId (browser/SW restart), normal wall clock +25s -> 37s remaining.
  assert.equal(
    computePersistedRemainingCooldownMs(stored, stored.cooldownUntilWallMs, {
      monoMs: 500,
      wallMs: 1_800_000_025_000,
      bootSessionId: 'boot-2',
    }),
    37_000,
  );

  // Different bootSessionId, wall clock rolled back behind lastSubmitWallMs -> forces full 62,000ms.
  assert.equal(
    computePersistedRemainingCooldownMs(stored, stored.cooldownUntilWallMs, {
      monoMs: 500,
      wallMs: 1_799_999_999_999,
      bootSessionId: 'boot-2',
    }),
    COOLDOWN_MS,
  );

  // Legacy wall-only fallback.
  assert.equal(
    computePersistedRemainingCooldownMs(null, 1_800_000_062_000, {
      monoMs: 500,
      wallMs: 1_800_000_050_000,
      bootSessionId: 'boot-2',
    }),
    12_000,
  );
});

// ============================================================================
// Mock DOM + Direct chrome.runtime Harness for fireUi.js Unit Verification
// ============================================================================

function createMockDom() {
  const createdElements = [];
  const winListeners = new Map();
  const docListeners = new Map();

  function makeNode(tagName) {
    const upper = String(tagName || 'div').toUpperCase();
    const attrs = new Map();
    const listeners = new Map();
    let textValue = '';
    const node = {
      nodeType: 1,
      tagName: upper,
      id: '',
      className: '',
      hidden: false,
      disabled: false,
      type: '',
      rel: '',
      href: '',
      tabIndex: 0,
      dataset: {},
      style: {},
      parentNode: null,
      parentElement: null,
      children: [],
      shadowRootRef: null,
      get isConnected() {
        if (this === doc.documentElement || this === doc.body) return true;
        let cur = this.parentNode;
        while (cur) {
          if (cur === doc.documentElement || cur === doc.body || cur.isShadowRoot) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      get textContent() {
        if (this.children.length === 0) return textValue;
        return textValue + this.children.map(child => child.textContent).join('');
      },
      set textContent(val) {
        this.children = [];
        textValue = String(val ?? '');
      },
      setAttribute(name, val) {
        const str = String(val);
        attrs.set(name, str);
        if (name === 'id') this.id = str;
        if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = str;
        }
      },
      getAttribute(name) {
        if (name === 'id' && this.id) return this.id;
        if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          if (this.dataset[camel] !== undefined) return String(this.dataset[camel]);
        }
        return attrs.has(name) ? attrs.get(name) : null;
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') this.appendChild(item);
        }
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        child.parentElement = this.isShadowRoot ? null : this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentNode = null;
          child.parentElement = null;
        }
        return child;
      },
      replaceChildren(...items) {
        for (const child of this.children) {
          child.parentNode = null;
          child.parentElement = null;
        }
        this.children = [];
        textValue = '';
        this.append(...items);
      },
      attachShadow() {
        const sr = makeNode('#shadow-root');
        sr.isShadowRoot = true;
        this.shadowRootRef = sr;
        return sr;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      click() {
        if (this.disabled) return;
        for (const fn of [...(listeners.get('click') || [])]) {
          fn({ type: 'click', target: this, currentTarget: this });
        }
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
      querySelectorAll(selector) {
        const out = [];
        const roleMatch = /^\[data-role="([^"]+)"\]$/.exec(selector);
        const visit = current => {
          for (const child of current.children) {
            if (roleMatch && child.dataset?.role === roleMatch[1]) {
              out.push(child);
            }
            visit(child);
          }
        };
        visit(this);
        return out;
      },
    };
    createdElements.push(node);
    return node;
  }

  const doc = {
    hidden: false,
    documentElement: null,
    body: null,
    formEl: null,
    createElement(tag) {
      return makeNode(tag);
    },
    getElementById(id) {
      if (id === 'frmSafeReport') return this.formEl;
      const findById = root => {
        if (!root) return null;
        if (root.id === id) return root;
        for (const child of root.children) {
          const found = findById(child);
          if (found) return found;
        }
        return null;
      };
      return findById(this.body);
    },
    querySelector() {
      return null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  doc.documentElement = makeNode('html');
  doc.body = makeNode('body');
  doc.documentElement.appendChild(doc.body);
  doc.formEl = makeNode('form');
  doc.formEl.id = 'frmSafeReport';
  doc.body.appendChild(doc.formEl);

  const win = {
    location: { hash: '#safereport/safereport3' },
    document: doc,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      for (const fn of [...(winListeners.get(evt?.type) || [])]) {
        fn(evt);
      }
      return true;
    },
  };

  return { win, doc, createdElements };
}

function encodeBytesBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function createMockRuntimeEnvironment(initialClock = { mono: 1_000, wall: 1_800_000_000_000, bootSessionId: 'sw-boot-1' }) {
  const clockState = { ...initialClock };
  const dbDriver = createMemoryDbDriver();
  const binaryBackend = createMemoryBinaryBackend();
  const store = createDirectReportStore({
    dbDriver,
    binaryBackend,
    now: () => clockState.wall,
  });
  await store.init();

  let lease = null;
  let leaseSeq = 0;
  let faultInjector = null;
  const sentMessages = [];
  const activePorts = new Set();

  const chromeMock = {
    runtime: {
      id: 'mock-extension-id',
      lastError: null,
      getURL: path => `chrome-extension://mock-extension-id/${path}`,
      sendMessage(message, callback) {
        sentMessages.push(structuredClone(message));
        Promise.resolve().then(async () => {
          if (faultInjector) {
            const injected = await faultInjector(message);
            if (injected) {
              if (typeof callback === 'function') callback(injected);
              return;
            }
          }
          if (message.type === 'DATA_INVALIDATED' || message.type === 'SEARCH') {
            if (typeof callback === 'function') callback({ data: { ok: true } });
            return;
          }
          if (message.type === 'DR_STATUS') {
            const active = Boolean(lease && lease.expiresAtMs > clockState.wall);
            if (typeof callback === 'function') {
              callback({
                data: {
                  version: 1,
                  connected: true,
                  signedIn: true,
                  lease: active ? { ...lease } : null,
                  leaseActive: active,
                  fencingToken: active ? lease.fencingToken : null,
                  ownerId: active ? lease.ownerId : null,
                  bootSessionId: clockState.bootSessionId,
                  monoNowMs: clockState.mono,
                  nowMs: clockState.wall,
                },
              });
            }
            return;
          }
          if (message.type === 'DR_LEASE_ACQUIRE') {
            const active = Boolean(lease && lease.expiresAtMs > clockState.wall);
            if (active && lease.ownerId !== message.ownerId) {
              callback({ data: { acquired: false, reason: 'LEASE_HELD', lease: { ...lease } } });
              return;
            }
            if (
              message.expectedFencingToken !== undefined
              && (!active || lease.fencingToken !== message.expectedFencingToken)
            ) {
              callback({
                data: {
                  acquired: false,
                  reason: 'FENCING_TOKEN_MISMATCH',
                  lease: active ? { ...lease } : null,
                },
              });
              return;
            }
            if (active && lease.ownerId === message.ownerId) {
              lease = { ...lease, expiresAtMs: clockState.wall + 90_000 };
              callback({ data: { acquired: true, lease: { ...lease } } });
              return;
            }
            leaseSeq += 1;
            lease = {
              ownerId: message.ownerId,
              tabId: 1,
              fencingToken: leaseSeq,
              expiresAtMs: clockState.wall + 90_000,
            };
            callback({ data: { acquired: true, lease: { ...lease } } });
            return;
          }
          if (message.type === 'DR_LEASE_VERIFY') {
            const active = Boolean(lease && lease.expiresAtMs > clockState.wall);
            if (!active) {
              callback({ data: { valid: false, reason: 'NO_LEASE', lease: null } });
              return;
            }
            if (lease.ownerId !== message.ownerId) {
              callback({ data: { valid: false, reason: 'LEASE_HELD', lease: { ...lease } } });
              return;
            }
            if (lease.fencingToken !== message.fencingToken) {
              callback({ data: { valid: false, reason: 'FENCING_TOKEN_MISMATCH', lease: { ...lease } } });
              return;
            }
            callback({ data: { valid: true, reason: null, lease: { ...lease } } });
            return;
          }
          if (message.type === 'DR_LEASE_RELEASE') {
            if (!lease) {
              callback({ data: { released: false, reason: 'NO_LEASE', lease: null } });
              return;
            }
            if (lease.ownerId !== message.ownerId) {
              callback({ data: { released: false, reason: 'NOT_LEASE_OWNER', lease: { ...lease } } });
              return;
            }
            lease = null;
            callback({ data: { released: true, lease: null } });
            return;
          }
          if (message.type === 'DR_STORE_RPC') {
            const args = Array.isArray(message.args)
              ? message.args
              : (message.params === undefined ? [] : [message.params]);
            const data = await store[message.method](...args);
            callback({ data });
            return;
          }
          callback({ error: 'UNKNOWN_MESSAGE' });
        }).catch(err => {
          if (typeof callback === 'function') {
            callback({ error: err?.code || err?.message || 'REQUEST_FAILED' });
          }
        });
      },
      connect({ name }) {
        assert.equal(name, 'sr-dr-blob-stream');
        const msgListeners = new Set();
        const disconnectListeners = new Set();
        let connected = true;
        const port = {
          name,
          onMessage: {
            addListener: fn => msgListeners.add(fn),
          },
          onDisconnect: {
            addListener: fn => disconnectListeners.add(fn),
          },
          postMessage(msg) {
            if (!connected) throw new Error('PORT_CLOSED');
            Promise.resolve().then(async () => {
              if (!connected) return;
              if (msg.op === 'readChunk') {
                const chunk = await store.readBlobChunk({ blobId: msg.blobId, index: msg.index });
                for (const fn of [...msgListeners]) {
                  fn({
                    id: msg.id,
                    ok: true,
                    dataBase64: chunk ? encodeBytesBase64(chunk) : null,
                  });
                }
              } else {
                for (const fn of [...msgListeners]) {
                  fn({ id: msg.id, ok: false, error: 'UNKNOWN_MESSAGE' });
                }
              }
            });
          },
          disconnect() {
            connected = false;
            activePorts.delete(port);
          },
          forceServerDisconnect() {
            connected = false;
            activePorts.delete(port);
            for (const fn of [...disconnectListeners]) fn();
          },
        };
        activePorts.add(port);
        return port;
      },
    },
  };

  async function seedShots(shotDefs) {
    const raw = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
    const meta = await store.beginBlobWrite({
      path: 'shots/unit.mp4',
      bytes: raw.byteLength,
      mimeType: 'video/mp4',
      createdAtMs: clockState.wall,
    });
    await store.writeBlobChunk({ blobId: meta.blobId, index: 0, bytes: raw });
    await store.commitBlobWrite({ blobId: meta.blobId });
    const tEventMs = Date.UTC(2026, 11, 20, 1, 30, 15);
    await store.saveShotGroup({
      groupId: `grp-${Math.random().toString(36).slice(2, 7)}`,
      groupSize: shotDefs.length,
      shots: shotDefs.map((def, idx) => ({
        shotId: def.shotId,
        order: idx + 1,
        deadlineWallMs: 1_000 + idx * 100,
        plate: def.plate || `11가111${idx + 1}`,
        violationAtMs: tEventMs,
        lat: 37.5665,
        lon: 126.978,
        ssnpcType: '01',
        title: def.title || `위반 신고 ${idx + 1}`,
        body: def.body || '교통법규 위반 차량을 신고합니다.',
        attachments: [{
          blobId: meta.blobId,
          role: 'video',
          name: `evidence_${idx + 1}.mp4`,
          mimeType: 'video/mp4',
          bytes: raw.byteLength,
          lastModifiedMs: tEventMs,
        }],
      })),
    });
    return meta.blobId;
  }

  return {
    clockState,
    store,
    chromeMock,
    sentMessages,
    activePorts,
    seedShots,
    getLease: () => (lease ? { ...lease } : null),
    setLease: next => {
      lease = next ? { ...next } : null;
      if (next && Number.isInteger(next.fencingToken) && next.fencingToken > leaseSeq) {
        leaseSeq = next.fencingToken;
      }
    },
    setFaultInjector: fn => {
      faultInjector = fn;
    },
  };
}

function createBridgeMock(onSubmit) {
  const bridgeListeners = new Set();
  const bridgeCalls = [];
  let injectedCount = 0;

  const emitBridgeEvent = evt => {
    for (const fn of [...bridgeListeners]) {
      fn(evt);
    }
  };

  const callBridge = async (command, payload) => {
    bridgeCalls.push({ command, payload });
    if (command === 'QUERY_STATE') {
      return {
        ok: true,
        loggedIn: true,
        pageReady: true,
        loginState: 'logged_in',
        timezoneOffsetMin: -540,
        features: {
          hasForm: true,
          hasRaonkApi: true,
          hasLoadFiles: true,
          hasDate: true,
          hasHH: true,
          hasMM: true,
          hasVhrno: true,
          hasFnGoNext: true,
        },
        snapshot: { raonkFileCount: injectedCount },
      };
    }
    if (command === 'INJECT_FILES') {
      injectedCount = Array.isArray(payload?.files) ? payload.files.length : 0;
      return { ok: true, injectedCount, filteredCount: 0 };
    }
    if (command === 'CONTINUE') {
      injectedCount = 0;
      return { ok: true };
    }
    if (
      command === 'APPLY_DATETIME'
      || command === 'APPLY_LOCATION'
      || command === 'APPLY_VEHICLE'
      || command === 'APPLY_REPORT'
      || command === 'VERIFY'
      || command === 'DIALOG_POLICY'
      || command === 'OBSERVE_START'
      || command === 'OBSERVE_STOP'
    ) {
      return { ok: true };
    }
    if (command === 'SUBMIT') {
      if (typeof onSubmit === 'function') {
        return onSubmit({ payload, emitBridgeEvent });
      }
      return { ok: true, fired: payload?.mode === 'auto' };
    }
    return { ok: false, errorCode: 'UNKNOWN_COMMAND' };
  };

  const onBridgeEvent = fn => {
    bridgeListeners.add(fn);
    return () => bridgeListeners.delete(fn);
  };

  return { callBridge, onBridgeEvent, emitBridgeEvent, bridgeCalls };
}

async function flushAsync(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise(resolvePromise => setImmediate(resolvePromise));
  }
}

function withInstalledGlobals({ win, doc, chromeMock, clockState }, fn) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevChrome = globalThis.chrome;

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.chrome = chromeMock;
  win.__srDirectReportClock = {
    nowMono: () => clockState.mono,
    nowWall: () => clockState.wall,
    get bootSessionId() {
      return clockState.bootSessionId;
    },
  };

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
      globalThis.chrome = prevChrome;
    });
}

test('fireUi: direct chrome.runtime client mounts 0 relay iframes and reconnects blob stream port after disconnect', async () => {
  const env = await createMockRuntimeEnvironment();
  const blobId = await env.seedShots([{ shotId: 's-1', plate: '12가3456' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    const client = createDirectRuntimeClient();
    assert.equal(client.isAvailable(), true);

    const chunk0 = await client.readBlobChunk(blobId, 0);
    assert.ok(chunk0 instanceof Uint8Array);
    assert.equal(chunk0.byteLength, 8);

    // Force server-side port disconnect and verify next readBlobChunk reconnects cleanly.
    for (const port of [...env.activePorts]) {
      port.forceServerDisconnect();
    }
    const chunkAfterReconnect = await client.readBlobChunk(blobId, 0);
    assert.ok(chunkAfterReconnect instanceof Uint8Array);
    assert.equal(chunkAfterReconnect.byteLength, 8);
    assert.equal(await client.readBlobChunk(blobId, 1), null);
    client.dispose();

    const bridge = createBridgeMock(({ emitBridgeEvent }) => {
      emitBridgeEvent({ event: 'SUBMIT_SUCCESS', sttemntNo: '1270000901' });
      return { ok: true, fired: true };
    });
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      assert.equal(
        dom.createdElements.filter(el => el.tagName === 'IFRAME').length,
        0,
        'fireUi must never create any relay.html iframe',
      );
      const host = dom.doc.getElementById('sr-direct-report-hud-host');
      assert.ok(host?.shadowRootRef);
      assertNoBannedJargon(host.shadowRootRef.textContent, 'HUD initial render');

      host.shadowRootRef.querySelector('[data-role="mode-auto"]').click();
      host.shadowRootRef.querySelector('[data-role="start"]').click();
      host.shadowRootRef.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      const savedShot = await env.store.getShot('s-1');
      assert.equal(savedShot.state, 'submitted');
      assert.equal(savedShot.sttemntNo, '1270000901');
      assert.equal(
        dom.createdElements.filter(el => el.tagName === 'IFRAME').length,
        0,
        'still 0 iframes after full submission',
      );
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: postSubmit SUBMIT_ERROR transitions shot to unknown_result, hides resume button, and blocks refire', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'err-1', plate: '33다3333' }, { shotId: 'err-2', plate: '44라4444' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let submitCount = 0;
    const bridge = createBridgeMock(({ emitBridgeEvent }) => {
      submitCount += 1;
      emitBridgeEvent({
        event: 'SUBMIT_ERROR',
        httpStatus: 502,
        errorCode: 'HTTP_ERROR',
        reason: 'HTTP_ERROR',
      });
      return { ok: true, fired: true };
    });
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      assert.equal(submitCount, 1);
      const shot1 = await env.store.getShot('err-1');
      assert.equal(shot1.state, 'unknown_result');
      assert.equal(sr.querySelector('[data-role="resume"]'), null, 'resume button must not exist on unknown_result');
      assert.ok(sr.querySelector('[data-role="resolve-submitted"]'));
      assert.ok(sr.querySelector('[data-role="resolve-retry"]'));
      assertNoBannedJargon(sr.textContent, 'unknown_result banner');

      const storedCooldown = await env.store.getMeta('cooldownState');
      assert.ok(storedCooldown);
      assert.equal(storedCooldown.cooldownUntilMonotonicMs, env.clockState.mono + COOLDOWN_MS);

      // Resolve err-1 as submitted, advance past 62s cooldown, and start err-2 -> CONTINUE resets form for err-2.
      sr.querySelector('[data-role="resolve-submitted"]').click();
      await flushAsync(15);
      env.clockState.mono += COOLDOWN_MS;
      env.clockState.wall += COOLDOWN_MS;
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);
      assert.equal(bridge.bridgeCalls.some(c => c.command === 'CONTINUE'), true);
      assert.equal(submitCount, 2);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: postSubmit UNKNOWN_DIALOG alert keeps observer alive and reconciles trailing SUBMIT_SUCCESS', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'rec-1', plate: '55마5555' }, { shotId: 'rec-2', plate: '66바6666' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let submitCount = 0;
    const bridge = createBridgeMock(({ emitBridgeEvent }) => {
      submitCount += 1;
      if (submitCount === 1) {
        emitBridgeEvent({
          event: 'UNKNOWN_DIALOG',
          dialog: { kind: 'alert', text: '부가 처리 안내입니다.' },
          action: 'pause',
          reason: 'UNKNOWN_DIALOG',
        });
      } else {
        emitBridgeEvent({
          event: 'SUBMIT_SUCCESS',
          httpStatus: 200,
          sttemntNo: '1270000956',
        });
      }
      return { ok: true, fired: true };
    });
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      // Immediately after alert, rec-1 is tentatively unknown_result and OBSERVE_STOP was NOT called.
      assert.equal((await env.store.getShot('rec-1')).state, 'unknown_result');
      assert.equal(
        bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'),
        false,
        'OBSERVE_STOP must be deferred after alert UNKNOWN_DIALOG so trailing ajaxComplete is captured',
      );

      // Trailing ajaxComplete arrives with SUBMIT_SUCCESS -> reconciles into 62s cooldown for rec-2.
      env.clockState.mono += 25;
      env.clockState.wall += 25;
      bridge.emitBridgeEvent({
        event: 'SUBMIT_SUCCESS',
        httpStatus: 200,
        sttemntNo: '1270000955',
      });
      await flushAsync(20);

      const reconciledShot = await env.store.getShot('rec-1');
      assert.equal(reconciledShot.state, 'submitted');
      assert.equal(reconciledShot.sttemntNo, '1270000955');
      assert.equal(hud.getState().unknownShotId, null);
      assert.equal(hud.getState().machine.phase, 'cooldown');
      assert.equal(hud.getState().machine.pausedReason, null);
      assert.ok(hud.getState().lease);
      assert.equal(bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'), true);
      assert.equal(bridge.bridgeCalls.some(c => c.command === 'CONTINUE'), true);

      // Advance 62,000ms -> rec-2 fires automatically and completes!
      env.clockState.mono += COOLDOWN_MS;
      env.clockState.wall += COOLDOWN_MS;
      await new Promise(r => setTimeout(r, 320));
      await flushAsync(20);
      assert.equal(submitCount, 2);
      assert.equal((await env.store.getShot('rec-2')).state, 'submitted');
      assert.equal(hud.getState().machine.phase, 'completed');
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: semi postSubmit UNKNOWN_DIALOG alert and confirm keep observer alive and reconcile trailing SUBMIT_SUCCESS', async () => {
  for (const dialogKind of ['alert', 'confirm']) {
    const env = await createMockRuntimeEnvironment();
    const shotId = `ud-${dialogKind}-1`;
    await env.seedShots([
      { shotId, plate: '21가2111' },
      { shotId: `ud-${dialogKind}-2`, plate: '22가2222' },
    ]);
    const dom = createMockDom();

    await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
      let submitCount = 0;
      const bridge = createBridgeMock(({ emitBridgeEvent }) => {
        submitCount += 1;
        if (submitCount === 1) {
          emitBridgeEvent({
            event: 'UNKNOWN_DIALOG',
            postSubmit: true,
            dialog: { kind: dialogKind, text: '확인 안내입니다.' },
            action: 'pause',
            reason: 'UNKNOWN_DIALOG',
          });
        }
        return { ok: true, fired: false };
      });
      const hud = mountDirectReportHud({
        callBridge: bridge.callBridge,
        onBridgeEvent: bridge.onBridgeEvent,
        getTheme: () => 'light',
      });
      try {
        await flushAsync();
        const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
        sr.querySelector('[data-role="start"]').click();
        await flushAsync(20);

        assert.equal((await env.store.getShot(shotId)).state, 'unknown_result', dialogKind);
        assert.equal(
          bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'),
          false,
          `OBSERVE_STOP must be deferred after ${dialogKind} UNKNOWN_DIALOG`,
        );
        assert.equal(sr.querySelector('[data-role="resume"]'), null, dialogKind);

        env.clockState.mono += 25;
        env.clockState.wall += 25;
        bridge.emitBridgeEvent({
          event: 'SUBMIT_SUCCESS',
          httpStatus: 200,
          sttemntNo: '1270000956',
        });
        await flushAsync(20);

        const submitted = await env.store.getShot(shotId);
        assert.equal(submitted.state, 'submitted', dialogKind);
        assert.equal(submitted.sttemntNo, '1270000956', dialogKind);
        assert.equal(hud.getState().unknownShotId, null, dialogKind);
        assert.equal(hud.getState().machine.pausedReason, null, dialogKind);
        assert.equal(hud.getState().machine.phase, 'waiting_confirm', dialogKind);
        assert.deepEqual(hud.getState().machine.unknownResultShotIds, [], dialogKind);
        assert.equal(hud.getState().machine.pendingOutcomeShotId, null, dialogKind);
        assert.deepEqual(hud.getState().machine.submittedSttemntNos, ['1270000956'], dialogKind);
        assert.equal(
          hud.getState().machine.cooldownUntilMonoMs - env.clockState.mono,
          COOLDOWN_MS,
          dialogKind,
        );
        assert.ok(hud.getState().lease, dialogKind);
        assert.equal(bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'), true, dialogKind);
        assert.equal(bridge.bridgeCalls.some(c => c.command === 'CONTINUE'), true, dialogKind);
      } finally {
        hud.dispose();
      }
    });
  }
});

test('fireUi: semi postSubmit UNKNOWN_DIALOG alert and confirm hides resume and blocks refire when SUBMIT_SUCCESS never arrives', async () => {
  for (const dialogKind of ['alert', 'confirm']) {
    const env = await createMockRuntimeEnvironment();
    const shotId = `ud-${dialogKind}-1`;
    await env.seedShots([
      { shotId, plate: '23가2333' },
      { shotId: `ud-${dialogKind}-2`, plate: '24가2444' },
    ]);
    const dom = createMockDom();

    await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
      let submitCount = 0;
      const bridge = createBridgeMock(({ emitBridgeEvent }) => {
        submitCount += 1;
        if (submitCount === 1) {
          emitBridgeEvent({
            event: 'UNKNOWN_DIALOG',
            postSubmit: true,
            dialog: { kind: dialogKind, text: '확인 안내입니다.' },
            action: 'pause',
            reason: 'UNKNOWN_DIALOG',
          });
        }
        return { ok: true, fired: false };
      });
      const hud = mountDirectReportHud({
        callBridge: bridge.callBridge,
        onBridgeEvent: bridge.onBridgeEvent,
        getTheme: () => 'light',
      });
      try {
        await flushAsync();
        const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
        sr.querySelector('[data-role="start"]').click();
        await flushAsync(20);

        assert.equal((await env.store.getShot(shotId)).state, 'unknown_result', dialogKind);
        assert.equal(bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'), false, dialogKind);
        assert.equal(sr.querySelector('[data-role="resume"]'), null, dialogKind);
        assert.equal(sr.querySelector('[data-role="start"]'), null, dialogKind);
        assert.equal(hud.getState().unknownShotId, shotId, dialogKind);

        env.clockState.mono += COOLDOWN_MS + 5_000;
        env.clockState.wall += COOLDOWN_MS + 5_000;
        await new Promise(resolvePromise => setTimeout(resolvePromise, 320));
        await flushAsync(10);

        assert.equal(submitCount, 1, dialogKind);
        assert.equal(hud.getState().machine.phase, 'paused', dialogKind);
        assert.equal(hud.getState().machine.pausedReason, 'UNKNOWN_DIALOG', dialogKind);
        assert.deepEqual(hud.getState().machine.firedShotIds, [shotId], dialogKind);
        assert.deepEqual(hud.getState().machine.unknownResultShotIds, [shotId], dialogKind);
        assert.equal(hud.getState().machine.pendingOutcomeShotId, shotId, dialogKind);
      } finally {
        hud.dispose();
      }
    });
  }
});

test('fireUi: AI_CORRECT_POPUP postSubmit true and false keep observer alive and reconcile trailing SUBMIT_SUCCESS', async () => {
  for (const postSubmit of [true, false]) {
    const env = await createMockRuntimeEnvironment();
    const shotId = postSubmit ? 'ac-post-1' : 'ac-pre-1';
    await env.seedShots([
      { shotId, plate: '31가3111' },
      { shotId: `${shotId}-next`, plate: '32가3222' },
    ]);
    const dom = createMockDom();

    await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
      let submitCount = 0;
      const bridge = createBridgeMock(({ emitBridgeEvent }) => {
        submitCount += 1;
        if (submitCount === 1) {
          emitBridgeEvent({
            event: 'AI_CORRECT_POPUP',
            postSubmit,
            dialog: { kind: 'alert', text: '문장을 다듬었습니다.' },
          });
        }
        return { ok: true, fired: false };
      });
      const hud = mountDirectReportHud({
        callBridge: bridge.callBridge,
        onBridgeEvent: bridge.onBridgeEvent,
        getTheme: () => 'light',
      });
      try {
        await flushAsync();
        const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
        sr.querySelector('[data-role="start"]').click();
        await flushAsync(20);

        const pausedShot = await env.store.getShot(shotId);
        assert.equal(pausedShot.state, postSubmit ? 'unknown_result' : 'paused', String(postSubmit));
        assert.equal(
          bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'),
          false,
          `OBSERVE_STOP must not run after AI_CORRECT_POPUP postSubmit=${postSubmit}`,
        );
        if (postSubmit) {
          assert.equal(sr.querySelector('[data-role="resume"]'), null);
        } else {
          assert.ok(sr.querySelector('[data-role="resume"]'));
        }

        env.clockState.mono += 25;
        env.clockState.wall += 25;
        bridge.emitBridgeEvent({
          event: 'SUBMIT_SUCCESS',
          httpStatus: 200,
          sttemntNo: postSubmit ? '1270000961' : '1270000962',
        });
        await flushAsync(20);

        const expectedSttemntNo = postSubmit ? '1270000961' : '1270000962';
        const submitted = await env.store.getShot(shotId);
        assert.equal(submitted.state, 'submitted', String(postSubmit));
        assert.equal(submitted.sttemntNo, expectedSttemntNo, String(postSubmit));
        assert.equal(hud.getState().unknownShotId, null, String(postSubmit));
        assert.equal(hud.getState().machine.pausedReason, null, String(postSubmit));
        assert.equal(hud.getState().machine.phase, 'waiting_confirm', String(postSubmit));
        assert.deepEqual(hud.getState().machine.unknownResultShotIds, [], String(postSubmit));
        assert.equal(hud.getState().machine.pendingOutcomeShotId, null, String(postSubmit));
        assert.deepEqual(hud.getState().machine.submittedSttemntNos, [expectedSttemntNo], String(postSubmit));
        assert.equal(
          hud.getState().machine.cooldownUntilMonoMs - env.clockState.mono,
          COOLDOWN_MS,
          String(postSubmit),
        );
        assert.ok(hud.getState().lease, String(postSubmit));
        assert.equal(bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'), true, String(postSubmit));
        assert.equal(bridge.bridgeCalls.some(c => c.command === 'CONTINUE'), true, String(postSubmit));
      } finally {
        hud.dispose();
      }
    });
  }
});

test('fireUi: postSubmit AI_CORRECT_POPUP hides resume and blocks refire when SUBMIT_SUCCESS never arrives', async () => {
  const env = await createMockRuntimeEnvironment();
  const shotId = 'ac-post-1';
  await env.seedShots([
    { shotId, plate: '33가3333' },
    { shotId: 'ac-post-2', plate: '34가3444' },
  ]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let submitCount = 0;
    const bridge = createBridgeMock(({ emitBridgeEvent }) => {
      submitCount += 1;
      if (submitCount === 1) {
        emitBridgeEvent({
          event: 'AI_CORRECT_POPUP',
          postSubmit: true,
          dialog: { kind: 'alert', text: '문장을 다듬었습니다.' },
        });
      }
      return { ok: true, fired: false };
    });
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="start"]').click();
      await flushAsync(20);

      assert.equal((await env.store.getShot(shotId)).state, 'unknown_result');
      assert.equal(bridge.bridgeCalls.some(c => c.command === 'OBSERVE_STOP'), false);
      assert.equal(sr.querySelector('[data-role="resume"]'), null);
      assert.equal(sr.querySelector('[data-role="start"]'), null);
      assert.equal(hud.getState().unknownShotId, shotId);

      env.clockState.mono += COOLDOWN_MS + 5_000;
      env.clockState.wall += COOLDOWN_MS + 5_000;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 320));
      await flushAsync(10);

      assert.equal(submitCount, 1);
      assert.equal(hud.getState().machine.phase, 'paused');
      assert.equal(hud.getState().machine.pausedReason, 'AI_CORRECT_POPUP');
      assert.deepEqual(hud.getState().machine.firedShotIds, [shotId]);
      assert.deepEqual(hud.getState().machine.unknownResultShotIds, [shotId]);
      assert.equal(hud.getState().machine.pendingOutcomeShotId, shotId);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: storage write failure immediately halts firing and displays STORAGE_ERROR banner', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'st-1', plate: '77사7777' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let submitCalls = 0;
    const bridge = createBridgeMock(() => {
      submitCalls += 1;
      return { ok: true, fired: true };
    });
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      env.setFaultInjector(msg => {
        if (msg.type === 'DR_STORE_RPC' && msg.method === 'updateShotState') {
          return { error: 'STORE_UNAVAILABLE' };
        }
        return null;
      });

      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      assert.equal(submitCalls, 0, 'SUBMIT must never run when SUBMIT_INTENT storage write fails');
      assert.equal(hud.getState().storageHalted, true);
      assert.equal(hud.getState().machine.pausedReason, 'STORAGE_ERROR');
      assert.ok(sr.textContent.includes(describePauseReason('STORAGE_ERROR').title));
      assertNoBannedJargon(sr.textContent, 'STORAGE_ERROR HUD banner');
      assert.equal(sr.querySelector('[data-role="resume"]'), null);
      assert.equal(sr.querySelector('[data-role="start"]'), null);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: atomic fencingToken verification blocks SUBMIT on lease hijack without releasing the other owner lease', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'ls-1', plate: '88아8888' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let submitCalls = 0;
    const bridge = createBridgeMock(() => {
      submitCalls += 1;
      return { ok: true, fired: true };
    });
    const origCallBridge = bridge.callBridge;
    const hijackingCallBridge = async (command, payload) => {
      const res = await origCallBridge(command, payload);
      // Simulate another tab hijacking the lease with a higher fencingToken during form VERIFY, right before SUBMIT.
      if (command === 'VERIFY') {
        env.setLease({
          ownerId: 'other-tab-owner',
          tabId: 99,
          fencingToken: 50,
          expiresAtMs: env.clockState.wall + 90_000,
        });
      }
      return res;
    };

    const hud = mountDirectReportHud({
      callBridge: hijackingCallBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      assert.equal(submitCalls, 0, 'SUBMIT must be blocked when fencingToken/owner verification fails');
      assert.equal((await env.store.getShot('ls-1')).state, 'queued', 'SUBMIT_INTENT must not be written after lease loss');
      assert.equal(hud.getState().machine.pausedReason, 'LEASE_LOST');
      assert.equal(env.getLease()?.ownerId, 'other-tab-owner', 'must not release another owner lease');
      assert.ok(sr.textContent.includes(describePauseReason('LEASE_LOST').title));
      assertNoBannedJargon(sr.textContent, 'LEASE_LOST HUD banner');
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: persists 62000ms cooldown across batches and tab restarts including wall-clock rollback', async () => {
  const env = await createMockRuntimeEnvironment({
    mono: 10_000,
    wall: 1_800_000_000_000,
    bootSessionId: 'boot-session-1',
  });
  await env.seedShots([{ shotId: 'b1-1', plate: '91자1111' }]);
  const dom1 = createMockDom();

  // Batch 1 submits on Tab 1.
  await withInstalledGlobals({ ...dom1, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    const bridge1 = createBridgeMock(({ emitBridgeEvent }) => {
      emitBridgeEvent({ event: 'SUBMIT_SUCCESS', sttemntNo: '1270000991' });
      return { ok: true, fired: true };
    });
    const hud1 = mountDirectReportHud({
      callBridge: bridge1.callBridge,
      onBridgeEvent: bridge1.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr1 = dom1.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr1.querySelector('[data-role="mode-auto"]').click();
      sr1.querySelector('[data-role="start"]').click();
      sr1.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);
      assert.equal((await env.store.getShot('b1-1')).state, 'submitted');
    } finally {
      hud1.dispose();
    }
  });
  await flushAsync(5);

  // Batch 2 on Tab 2: browser restarted (new bootSessionId) AND wall clock rolled back by 5 minutes!
  env.clockState.bootSessionId = 'boot-session-2';
  env.clockState.mono = 500;
  env.clockState.wall = 1_799_999_700_000;
  await env.seedShots([{ shotId: 'b2-1', plate: '92차2222' }]);
  const dom2 = createMockDom();

  await withInstalledGlobals({ ...dom2, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let batch2Submits = 0;
    const bridge2 = createBridgeMock(({ emitBridgeEvent }) => {
      batch2Submits += 1;
      emitBridgeEvent({ event: 'SUBMIT_SUCCESS', sttemntNo: '1270000992' });
      return { ok: true, fired: true };
    });
    const hud2 = mountDirectReportHud({
      callBridge: bridge2.callBridge,
      onBridgeEvent: bridge2.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr2 = dom2.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr2.querySelector('[data-role="mode-auto"]').click();
      sr2.querySelector('[data-role="start"]').click();
      sr2.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      assert.equal(batch2Submits, 0, 'must enforce full 62,000ms cooldown on wall-clock rollback');
      assert.equal(hud2.getState().machine.phase, 'cooldown');

      // Advance 61,999ms -> still in cooldown.
      env.clockState.mono += 61_999;
      env.clockState.wall += 61_999;
      await new Promise(r => setTimeout(r, 320));
      await flushAsync(10);
      assert.equal(batch2Submits, 0, 'must not fire at 61,999ms');

      // Advance final 1ms -> reaches 62,000ms and fires!
      env.clockState.mono += 1;
      env.clockState.wall += 1;
      await new Promise(r => setTimeout(r, 320));
      await flushAsync(20);
      assert.equal(batch2Submits, 1, 'fires once 62,000ms cooldown elapses');
      assert.equal((await env.store.getShot('b2-1')).state, 'submitted');
    } finally {
      hud2.dispose();
    }
  });
});

test('fireUi: refreshQueue displays STORAGE_ERROR banner on store read failure and stays quiet when runtime is absent', async () => {
  const isolatedDom = createMockDom();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevChrome = globalThis.chrome;
  try {
    globalThis.window = isolatedDom.win;
    globalThis.document = isolatedDom.doc;
    globalThis.chrome = undefined;
    const bridge = createBridgeMock();
    const quietHud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    await flushAsync();
    assert.equal(quietHud.getState().storageHalted, false);
    assert.equal(quietHud.getState().statusTitle, '');
    quietHud.dispose();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.chrome = prevChrome;
  }

  const env = await createMockRuntimeEnvironment();
  env.setFaultInjector(msg => {
    if (msg.type === 'DR_STORE_RPC' && msg.method === 'listShots') {
      return { error: 'STORE_UNAVAILABLE' };
    }
    return null;
  });
  const dom = createMockDom();
  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    const bridge = createBridgeMock();
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync(15);
      assert.equal(hud.getState().storageHalted, true);
      const host = dom.doc.getElementById('sr-direct-report-hud-host');
      assert.ok(host && host.hidden === false);
      assert.ok(host.shadowRootRef.textContent.includes(describePauseReason('STORAGE_ERROR').title));
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: storage write failure during SUBMIT_SUCCESS persistence halts immediately without continuing to next shot', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'ss-1', plate: '13거1313' }, { shotId: 'ss-2', plate: '14너1414' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let submitCalls = 0;
    const bridge = createBridgeMock(({ emitBridgeEvent }) => {
      submitCalls += 1;
      env.setFaultInjector(msg => {
        if (
          msg.type === 'DR_STORE_RPC'
          && msg.method === 'updateShotState'
          && msg.params?.state === 'submitted'
        ) {
          return { error: 'STORE_UNAVAILABLE' };
        }
        return null;
      });
      emitBridgeEvent({ event: 'SUBMIT_SUCCESS', sttemntNo: '1270000777' });
      return { ok: true, fired: true };
    });
    const hud = mountDirectReportHud({
      callBridge: bridge.callBridge,
      onBridgeEvent: bridge.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      assert.equal(submitCalls, 1);
      assert.equal(hud.getState().storageHalted, true);
      assert.equal(hud.getState().machine.phase, 'paused');
      assert.equal(hud.getState().machine.pausedReason, 'STORAGE_ERROR');
      assert.ok(sr.textContent.includes(describePauseReason('STORAGE_ERROR').title));

      env.clockState.mono += 120_000;
      env.clockState.wall += 120_000;
      await new Promise(r => setTimeout(r, 300));
      await flushAsync(10);
      assert.equal(submitCalls, 1, 'second shot must never fire after storage halt');
    } finally {
      hud.dispose();
    }
  });
});

function createPortalCoreHarness() {
  const dom = createMockDom();
  const { win, doc } = dom;
  doc.readyState = 'complete';
  win.location = {
    hash: '#safereport/safereport3',
    pathname: '/',
    origin: 'https://www.safetyreport.go.kr',
  };
  win.__portalLoggedIn = true;
  win.Event = globalThis.Event;
  class KstDate extends Date {
    getTimezoneOffset() {
      return -540;
    }
  }
  KstDate.now = Date.now;
  KstDate.UTC = Date.UTC;
  KstDate.parse = Date.parse;
  win.Date = KstDate;
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.confirm = () => true;
  win.alert = () => {};

  const elements = {};
  function addElement(id, tag = 'input', value = '') {
    const el = doc.createElement(tag);
    el.id = id;
    if (tag === 'input') el.value = value;
    el.dispatchEvent = () => {};
    doc.body.appendChild(el);
    elements[id] = el;
    return el;
  }
  addElement('DEVEL_DATE', 'input', '');
  addElement('DEVEL_TIME_HH', 'input', '');
  addElement('DEVEL_TIME_MM', 'input', '');
  addElement('DEVEL_TIME', 'input', '');
  addElement('C_A_W', 'input', '');
  addElement('C_A_E', 'input', '');
  addElement('add1', 'div', '');
  addElement('VHRNO', 'input', '');
  addElement('C_A_TITLE', 'input', '');
  addElement('C_A_CONTENTS', 'input', '');
  addElement('uploadId', 'input', 'kupload1');
  addElement('ssnpcType', 'input', '01');
  const chkNoVhrNo = addElement('chkNoVhrNo', 'input', '');
  chkNoVhrNo.checked = false;
  const aiCorrectCheck = addElement('aiCrrctCheck', 'input', '');
  aiCorrectCheck.checked = false;
  const sttemntNoEl = addElement('sttemntNo', 'span', '');
  sttemntNoEl.textContent = '';
  const aiPopup = addElement('aiCrrctPopup', 'div', '');
  aiPopup.style.display = 'none';
  aiPopup.hidden = false;

  const mutationCallbacks = new Set();
  win.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {
      mutationCallbacks.add(this.callback);
    }
    disconnect() {
      mutationCallbacks.delete(this.callback);
    }
  };
  function notifyMutation() {
    for (const callback of [...mutationCallbacks]) callback();
  }
  function showAiCorrectPopup() {
    aiPopup.style.display = 'block';
    notifyMutation();
  }
  function hideAiCorrectPopup() {
    aiPopup.style.display = 'none';
    notifyMutation();
  }

  doc.querySelector = selector => {
    const text = String(selector);
    if (text.includes('#aiCrrctPopup')) return aiPopup;
    if (text.includes('.cntnsRegBtnArea')) return null;
    if (text.includes('login') || text.includes('logout') || text.includes('password')) return null;
    return null;
  };

  const ajaxCompleteHandlers = [];
  const ajaxSendHandlers = [];
  function jq() {
    return {
      datepicker(command, value) {
        if (command === 'setDate' && elements.DEVEL_DATE) elements.DEVEL_DATE.value = value;
        return this;
      },
      trigger() {
        return this;
      },
      ajaxComplete(handler) {
        if (typeof handler === 'function' && !ajaxCompleteHandlers.includes(handler)) {
          ajaxCompleteHandlers.push(handler);
        }
        return this;
      },
      ajaxSend(handler) {
        if (typeof handler === 'function' && !ajaxSendHandlers.includes(handler)) {
          ajaxSendHandlers.push(handler);
        }
        return this;
      },
      on(name, handler) {
        if (name === 'ajaxComplete' && typeof handler === 'function' && !ajaxCompleteHandlers.includes(handler)) {
          ajaxCompleteHandlers.push(handler);
        }
        if (name === 'ajaxSend' && typeof handler === 'function' && !ajaxSendHandlers.includes(handler)) {
          ajaxSendHandlers.push(handler);
        }
        return this;
      },
      off(name, handler) {
        const list = name === 'ajaxComplete' ? ajaxCompleteHandlers : ajaxSendHandlers;
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
        return this;
      },
    };
  }
  win.$ = jq;
  win.jQuery = jq;

  const uploadedFiles = [];
  let fnGoNextCalls = 0;
  let goNextHandler = null;
  let continueCalls = 0;
  win.$$ = {
    loadFiles() {
      return undefined;
    },
    clickOnePlace(lat, lon) {
      elements.C_A_W.value = String(lat);
      elements.C_A_E.value = String(lon);
      elements.add1.textContent = '서울특별시 테스트로 1';
    },
    fnGoNext(step) {
      fnGoNextCalls += 1;
      if (Number(step) === 2 && typeof goNextHandler === 'function') {
        return goNextHandler(step);
      }
      return undefined;
    },
    fnCntnsSafeReport() {
      continueCalls += 1;
      uploadedFiles.length = 0;
      elements.sttemntNo.textContent = '';
    },
    alertDevelDtmChanged() {
      return undefined;
    },
  };

  win.RAONKUPLOAD = {
    AddLocalFileObjectWithCallback(payload, callback) {
      const entries = payload && Array.isArray(payload.fileDataArray) ? payload.fileDataArray : [];
      for (const item of entries) {
        const file = item && item.object;
        if (!file) continue;
        uploadedFiles.push(file);
        if (win.$$ && typeof win.$$.loadFiles === 'function') {
          win.$$.loadFiles(file, entries);
        }
      }
      if (typeof callback === 'function') callback(null);
    },
    GetListInfo() {
      return {
        newFile: uploadedFiles.map(file => ({ name: file.name, size: file.size, file })),
        webFile: [],
      };
    },
  };

  function triggerAjaxComplete({ status = 200, response = null, responseURL } = {}) {
    const url = responseURL || 'https://www.safetyreport.go.kr/api/v1/portal/safereport/safereport';
    if (status >= 200 && status < 300 && response && response.result === 'success') {
      const raw = response.STTEMNT_NO !== undefined ? response.STTEMNT_NO : response.sttemntNo;
      elements.sttemntNo.textContent = raw === null || raw === undefined ? '' : String(raw);
    }
    const xhr = {
      status,
      readyState: 4,
      responseText: response === null || response === undefined ? '' : JSON.stringify(response),
      responseJSON: response,
      responseURL: url,
    };
    const settings = { url, type: 'POST' };
    for (const handler of [...ajaxCompleteHandlers]) {
      handler({ type: 'ajaxComplete' }, xhr, settings);
    }
  }

  const core = createPortalBridgeCore(win, { injectTimeoutMs: 500 });
  const listeners = new Set();
  const events = [];
  core.onEvent(evt => {
    events.push(evt);
    for (const listener of [...listeners]) listener(evt);
  });
  const bridgeCalls = [];
  async function callBridge(command, payload) {
    bridgeCalls.push({ command, payload });
    return Promise.resolve(core.handleCommand(command, payload));
  }
  function onBridgeEvent(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    dom,
    win,
    doc,
    elements,
    core,
    events,
    bridgeCalls,
    callBridge,
    onBridgeEvent,
    triggerAjaxComplete,
    showAiCorrectPopup,
    hideAiCorrectPopup,
    notifyMutation,
    setGoNextHandler(handler) {
      goNextHandler = handler;
    },
    getFnGoNextCalls: () => fnGoNextCalls,
    getContinueCalls: () => continueCalls,
  };
}

test('fireUi: QUERY_STATE pending loading state retries and proceeds without SESSION_LOST', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'ready-1', plate: '71가7171' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let queryCount = 0;
    let submitCount = 0;
    const base = createBridgeMock(({ emitBridgeEvent }) => {
      submitCount += 1;
      emitBridgeEvent({ event: 'SUBMIT_SUCCESS', sttemntNo: '1270000911' });
      return { ok: true, fired: true };
    });
    const callBridge = async (command, payload) => {
      if (command === 'QUERY_STATE') {
        queryCount += 1;
        if (queryCount === 1) {
          return {
            ok: true,
            pageReady: false,
            loggedIn: null,
            loginState: 'unknown',
            timezoneOffsetMin: -540,
            features: { hasForm: false },
          };
        }
      }
      return base.callBridge(command, payload);
    };
    const hud = mountDirectReportHud({
      callBridge,
      onBridgeEvent: base.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await new Promise(resolvePromise => setTimeout(resolvePromise, 120));
      await flushAsync(25);

      assert.ok(queryCount >= 2, 'must re-query QUERY_STATE until page becomes ready');
      assert.equal(submitCount, 1);
      assert.equal((await env.store.getShot('ready-1')).state, 'submitted');
      assert.notEqual(hud.getState().machine.pausedReason, 'SESSION_LOST');
      assert.equal(sr.querySelector('[data-role="resume"]'), null);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: QUERY_STATE stuck loading pauses with FORM_CHANGED instead of SESSION_LOST', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'stuck-1', plate: '72가7272' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let queryCount = 0;
    let submitCount = 0;
    const base = createBridgeMock(() => {
      submitCount += 1;
      return { ok: true, fired: true };
    });
    const callBridge = async (command, payload) => {
      if (command === 'QUERY_STATE') {
        queryCount += 1;
        return {
          ok: true,
          pageReady: false,
          loggedIn: null,
          loginState: 'unknown',
          features: { hasForm: false },
        };
      }
      return base.callBridge(command, payload);
    };
    const hud = mountDirectReportHud({
      callBridge,
      onBridgeEvent: base.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await new Promise(resolvePromise => setTimeout(resolvePromise, 1_700));
      await flushAsync(20);

      assert.ok(queryCount >= 2, 'must poll QUERY_STATE while page is not ready');
      assert.equal(submitCount, 0);
      assert.equal(hud.getState().machine.pausedReason, 'FORM_CHANGED');
      assert.equal(hud.getState().statusTitle, describePauseReason('FORM_CHANGED').title);
      assert.equal((await env.store.getShot('stuck-1')).state, 'queued');
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi: explicit logged out QUERY_STATE pauses with SESSION_LOST without polling', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([{ shotId: 'logout-1', plate: '73가7373' }]);
  const dom = createMockDom();

  await withInstalledGlobals({ ...dom, chromeMock: env.chromeMock, clockState: env.clockState }, async () => {
    let queryCount = 0;
    const base = createBridgeMock();
    const callBridge = async (command, payload) => {
      if (command === 'QUERY_STATE') {
        queryCount += 1;
        return {
          ok: true,
          pageReady: true,
          loggedIn: false,
          loginState: 'logged_out',
          timezoneOffsetMin: -540,
          features: { hasForm: true },
        };
      }
      return base.callBridge(command, payload);
    };
    const hud = mountDirectReportHud({
      callBridge,
      onBridgeEvent: base.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = dom.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="mode-auto"]').click();
      sr.querySelector('[data-role="start"]').click();
      sr.querySelector('[data-role="confirm-auto-start"]').click();
      await flushAsync(20);

      assert.equal(queryCount, 1);
      assert.equal(hud.getState().machine.pausedReason, 'SESSION_LOST');
      assert.equal(hud.getState().statusTitle, describePauseReason('SESSION_LOST').title);
      assert.equal((await env.store.getShot('logout-1')).state, 'queued');
      assert.ok(sr.querySelector('[data-role="resume"]'));
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi+portalBridgeCore: semi user submit unknown alert emits postSubmit UNKNOWN_DIALOG and reconciles trailing SUBMIT_SUCCESS', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([
    { shotId: 'core-semi-1', plate: '74가7474' },
    { shotId: 'core-semi-2', plate: '75가7575' },
  ]);
  const portal = createPortalCoreHarness();

  await withInstalledGlobals({
    win: portal.win,
    doc: portal.doc,
    chromeMock: env.chromeMock,
    clockState: env.clockState,
  }, async () => {
    portal.setGoNextHandler(() => {
      const accepted = portal.win.confirm('유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.');
      if (!accepted) return;
      portal.win.alert('추가 안내');
    });
    const hud = mountDirectReportHud({
      callBridge: portal.callBridge,
      onBridgeEvent: portal.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = portal.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="start"]').click();
      await flushAsync(30);
      assert.ok(sr.textContent.includes('신고서를 모두 채웠습니다'));
      assert.deepEqual(
        portal.bridgeCalls.filter(call => call.command === 'SUBMIT').map(call => call.payload.mode),
        ['semi'],
      );

      portal.win.$$.fnGoNext(2);
      await flushAsync(30);

      const coreUnknown = portal.events.find(evt => evt.event === 'UNKNOWN_DIALOG');
      assert.ok(coreUnknown);
      assert.equal(coreUnknown.postSubmit, true);
      assert.equal((await env.store.getShot('core-semi-1')).state, 'unknown_result');
      const paused = hud.getState().machine;
      assert.equal(paused.phase, 'paused');
      assert.deepEqual(paused.unknownResultShotIds, ['core-semi-1']);
      assert.equal(paused.pendingOutcomeShotId, 'core-semi-1');
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), false);
      assert.equal(sr.querySelector('[data-role="resume"]'), null);

      env.clockState.mono += 25;
      env.clockState.wall += 25;
      portal.triggerAjaxComplete({
        status: 200,
        response: { result: 'success', STTEMNT_NO: '1270000901' },
      });
      await flushAsync(30);

      const reconciledShot = await env.store.getShot('core-semi-1');
      assert.equal(reconciledShot.state, 'submitted');
      assert.equal(reconciledShot.sttemntNo, '1270000901');
      const reconciled = hud.getState().machine;
      assert.equal(reconciled.phase, 'waiting_confirm');
      assert.equal(reconciled.pausedReason, null);
      assert.equal(reconciled.pendingOutcomeShotId, null);
      assert.deepEqual(reconciled.unknownResultShotIds, []);
      assert.deepEqual(reconciled.submittedSttemntNos, ['1270000901']);
      assert.equal(reconciled.cooldownUntilMonoMs - env.clockState.mono, COOLDOWN_MS);
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), true);
      assert.equal(portal.bridgeCalls.some(call => call.command === 'CONTINUE'), true);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi+portalBridgeCore: semi unknown alert without SUBMIT_SUCCESS keeps unknown_result and blocks RESUME refire', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([
    { shotId: 'core-nosuccess-1', plate: '76가7676' },
    { shotId: 'core-nosuccess-2', plate: '77가7777' },
  ]);
  const portal = createPortalCoreHarness();

  await withInstalledGlobals({
    win: portal.win,
    doc: portal.doc,
    chromeMock: env.chromeMock,
    clockState: env.clockState,
  }, async () => {
    portal.setGoNextHandler(() => {
      const accepted = portal.win.confirm('유형, 사진·동영상, 위치, 내용이 맞는지 확인해 주세요.');
      if (!accepted) return;
      portal.win.alert('추가 안내');
    });
    const hud = mountDirectReportHud({
      callBridge: portal.callBridge,
      onBridgeEvent: portal.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = portal.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="start"]').click();
      await flushAsync(30);
      portal.win.$$.fnGoNext(2);
      await flushAsync(30);

      assert.equal(portal.getFnGoNextCalls(), 1);
      assert.equal((await env.store.getShot('core-nosuccess-1')).state, 'unknown_result');
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), false);
      assert.equal(sr.querySelector('[data-role="resume"]'), null);
      assert.equal(sr.querySelector('[data-role="start"]'), null);
      const machineState = hud.getState().machine;
      assert.equal(machineState.phase, 'paused');
      assert.deepEqual(machineState.unknownResultShotIds, ['core-nosuccess-1']);
      assert.equal(machineState.pendingOutcomeShotId, 'core-nosuccess-1');
      assert.deepEqual(machineState.firedShotIds, ['core-nosuccess-1']);

      const coreUnknown = portal.events.find(evt => evt.event === 'UNKNOWN_DIALOG');
      assert.ok(coreUnknown);
      assert.equal(coreUnknown.postSubmit, true);
      const gate = createFireMachine({ mode: 'semi', shotIds: ['core-nosuccess-1', 'core-nosuccess-2'] });
      gate.step({ event: 'START', monoMs: 0, wallMs: 0 });
      const gatePaused = gate.step({
        event: 'PORTAL_RESULT',
        kind: coreUnknown.event,
        postSubmit: coreUnknown.postSubmit,
        monoMs: 1_000,
        wallMs: 1_000,
      });
      assert.equal(gatePaused.unknownResult, true);
      const blockedResume = gate.step({ event: 'RESUME', monoMs: 100_000, wallMs: 100_000 });
      assert.equal(blockedResume.action, 'NONE');
      assert.equal(blockedResume.reason, SUBMIT_INTENT_INTERRUPTED_CODE);

      env.clockState.mono += 180_000;
      env.clockState.wall += 180_000;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 320));
      await flushAsync(15);

      assert.equal(portal.getFnGoNextCalls(), 1);
      assert.equal((await env.store.getShot('core-nosuccess-1')).state, 'unknown_result');
      assert.equal(hud.getState().machine.phase, 'paused');
      assert.deepEqual(hud.getState().machine.firedShotIds, ['core-nosuccess-1']);
      assert.equal(sr.querySelector('[data-role="resume"]'), null);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi+portalBridgeCore: postSubmit AI_CORRECT_POPUP during fnGoNext blocks refire and reconciles direct SUBMIT_SUCCESS', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([
    { shotId: 'core-ai-post-1', plate: '78가7878' },
    { shotId: 'core-ai-post-2', plate: '79가7979' },
  ]);
  const portal = createPortalCoreHarness();

  await withInstalledGlobals({
    win: portal.win,
    doc: portal.doc,
    chromeMock: env.chromeMock,
    clockState: env.clockState,
  }, async () => {
    portal.setGoNextHandler(() => {
      portal.showAiCorrectPopup();
    });
    const hud = mountDirectReportHud({
      callBridge: portal.callBridge,
      onBridgeEvent: portal.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = portal.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="start"]').click();
      await flushAsync(30);
      portal.win.$$.fnGoNext(2);
      await flushAsync(30);

      const corePopup = portal.events.find(evt => evt.event === 'AI_CORRECT_POPUP');
      assert.ok(corePopup);
      assert.equal(corePopup.postSubmit, true);
      assert.equal((await env.store.getShot('core-ai-post-1')).state, 'unknown_result');
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), false);
      assert.equal(sr.querySelector('[data-role="resume"]'), null);
      const paused = hud.getState().machine;
      assert.equal(paused.phase, 'paused');
      assert.deepEqual(paused.unknownResultShotIds, ['core-ai-post-1']);
      assert.equal(paused.pendingOutcomeShotId, 'core-ai-post-1');

      env.clockState.mono += 180_000;
      env.clockState.wall += 180_000;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 320));
      await flushAsync(15);
      assert.equal(portal.getFnGoNextCalls(), 1);
      assert.equal((await env.store.getShot('core-ai-post-1')).state, 'unknown_result');
      assert.deepEqual(hud.getState().machine.firedShotIds, ['core-ai-post-1']);

      env.clockState.mono += 25;
      env.clockState.wall += 25;
      portal.triggerAjaxComplete({
        status: 200,
        response: { result: 'success', STTEMNT_NO: '1270000902' },
      });
      await flushAsync(30);

      const reconciledShot = await env.store.getShot('core-ai-post-1');
      assert.equal(reconciledShot.state, 'submitted');
      assert.equal(reconciledShot.sttemntNo, '1270000902');
      const reconciled = hud.getState().machine;
      assert.equal(reconciled.phase, 'waiting_confirm');
      assert.equal(reconciled.pausedReason, null);
      assert.equal(reconciled.pendingOutcomeShotId, null);
      assert.deepEqual(reconciled.unknownResultShotIds, []);
      assert.deepEqual(reconciled.submittedSttemntNos, ['1270000902']);
      assert.equal(reconciled.cooldownUntilMonoMs - env.clockState.mono, COOLDOWN_MS);
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), true);
      assert.equal(portal.bridgeCalls.some(call => call.command === 'CONTINUE'), true);
    } finally {
      hud.dispose();
    }
  });
});

test('fireUi+portalBridgeCore: preSubmit AI_CORRECT_POPUP keeps observer and reconciles direct SUBMIT_SUCCESS', async () => {
  const env = await createMockRuntimeEnvironment();
  await env.seedShots([
    { shotId: 'core-ai-pre-1', plate: '80가8080' },
    { shotId: 'core-ai-pre-2', plate: '81가8181' },
  ]);
  const portal = createPortalCoreHarness();

  await withInstalledGlobals({
    win: portal.win,
    doc: portal.doc,
    chromeMock: env.chromeMock,
    clockState: env.clockState,
  }, async () => {
    const hud = mountDirectReportHud({
      callBridge: portal.callBridge,
      onBridgeEvent: portal.onBridgeEvent,
      getTheme: () => 'light',
    });
    try {
      await flushAsync();
      const sr = portal.doc.getElementById('sr-direct-report-hud-host').shadowRootRef;
      sr.querySelector('[data-role="start"]').click();
      await flushAsync(30);
      assert.ok(sr.textContent.includes('신고서를 모두 채웠습니다'));

      portal.showAiCorrectPopup();
      await flushAsync(30);

      const corePopup = portal.events.find(evt => evt.event === 'AI_CORRECT_POPUP');
      assert.ok(corePopup);
      assert.equal(corePopup.postSubmit, false);
      assert.equal((await env.store.getShot('core-ai-pre-1')).state, 'paused');
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), false);
      assert.ok(sr.querySelector('[data-role="resume"]'));
      const paused = hud.getState().machine;
      assert.equal(paused.phase, 'paused');
      assert.deepEqual(paused.unknownResultShotIds, []);
      assert.equal(paused.pendingOutcomeShotId, 'core-ai-pre-1');

      env.clockState.mono += 25;
      env.clockState.wall += 25;
      portal.triggerAjaxComplete({
        status: 200,
        response: { result: 'success', STTEMNT_NO: '1270000903' },
      });
      await flushAsync(30);

      const submittedShot = await env.store.getShot('core-ai-pre-1');
      assert.equal(submittedShot.state, 'submitted');
      assert.equal(submittedShot.sttemntNo, '1270000903');
      const reconciled = hud.getState().machine;
      assert.equal(reconciled.phase, 'waiting_confirm');
      assert.equal(reconciled.pausedReason, null);
      assert.equal(reconciled.pendingOutcomeShotId, null);
      assert.deepEqual(reconciled.unknownResultShotIds, []);
      assert.deepEqual(reconciled.submittedSttemntNos, ['1270000903']);
      assert.equal(reconciled.cooldownUntilMonoMs - env.clockState.mono, COOLDOWN_MS);
      assert.equal(portal.bridgeCalls.some(call => call.command === 'OBSERVE_STOP'), true);
      assert.equal(portal.bridgeCalls.some(call => call.command === 'CONTINUE'), true);
    } finally {
      hud.dispose();
    }
  });
});

