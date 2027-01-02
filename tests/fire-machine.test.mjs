import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const vectorPath = resolve('contracts/direct-report-v1/vectors/fire-machine.json');
const vectorFile = JSON.parse(readFileSync(vectorPath, 'utf8'));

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
  // Even if a caller passes a shorter cooldownMs, 62,000 ms floor is enforced.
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

  // Wall clock jumped +120s ahead, but monotonic clock is at +61,999ms -> must NOT fire.
  const earlyMono = machine.step({
    event: 'TICK',
    monoMs: 62_999,
    wallMs: 1_700_000_121_000,
  });
  assert.equal(earlyMono.action, 'WAIT_COOLDOWN');
  assert.equal(machine.getState().firedShotIds.length, 1);

  // Separate machine: monotonic jumped +120s, but wall clock is only +61,999ms -> must NOT fire.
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

  // Once both monotonic and wall deadlines reach +62,000ms, the next shot fires.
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

  // User pauses at 11s and resumes at 12s -> MUST wait remaining 51s, never fire early.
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

test('fire-machine blocks RESUME on unknown_result until explicit RESOLVE_UNKNOWN', () => {
  const machine = createFireMachine({
    mode: 'auto',
    shotIds: ['shot-1', 'shot-2'],
  });
  machine.step({ event: 'START', monoMs: 0 });
  machine.step({ event: 'INTERRUPT', monoMs: 500 });
  assert.equal(machine.getState().pausedReason, SUBMIT_INTENT_INTERRUPTED_CODE);
  assert.deepEqual(machine.getState().unknownResultShotIds, ['shot-1']);

  const blockedResume = machine.step({ event: 'RESUME', monoMs: 100_000 });
  assert.equal(blockedResume.action, 'NONE');
  assert.deepEqual(machine.getState().firedShotIds, ['shot-1']);

  const resolved = machine.step({ event: 'RESOLVE_UNKNOWN', shotId: 'shot-1', resolution: 'submitted', monoMs: 101_000 });
  assert.equal(resolved.action, 'RESOLVED_UNKNOWN');
  const next = machine.step({ event: 'START', monoMs: 102_000 });
  assert.equal(next.action, 'FIRE');
  assert.equal(next.shotId, 'shot-2');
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

test('pause descriptions use easy Korean without banned technical or jargon terms', () => {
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
    'FORM_CHANGED',
    'CAPTCHA_REQUIRED',
    'VERIFY_FAILED',
    'SUBMIT_ERROR',
  ];
  const banned = ['탄', '장전', '블롭', '체크포인트', 'PC', 'EXIF', 'OSD', 'ONNX', 'WASM', 'OCR', 'AI', '모델'];
  for (const reason of reasons) {
    const desc = describePauseReason(reason);
    assert.ok(desc.title.length > 0, reason);
    assert.ok(desc.body.length > 0, reason);
    for (const token of banned) {
      assert.equal(desc.title.includes(token), false, `${reason} title must not include ${token}`);
      assert.equal(desc.body.includes(token), false, `${reason} body must not include ${token}`);
    }
  }
});
