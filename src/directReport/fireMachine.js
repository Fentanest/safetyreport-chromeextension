export const COOLDOWN_MS = 62_000;
export const MAX_COOLDOWN_RETRIES_PER_SHOT = 1;
export const COOLDOWN_RETRY_EXHAUSTED_CODE = 'COOLDOWN_RETRY_EXHAUSTED';
export const SUBMIT_INTENT_INTERRUPTED_CODE = 'SUBMIT_INTENT_INTERRUPTED';

export const IMMEDIATE_PAUSE_KINDS = Object.freeze([
  'UNKNOWN_DIALOG',
  'AI_CORRECT_POPUP',
  'SESSION_LOST',
  'HTTP_429',
  'SUBMIT_ERROR',
]);

const IMMEDIATE_PAUSE_SET = new Set(IMMEDIATE_PAUSE_KINDS);

function toFiniteOrNull(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function computeRemainingCooldownMs(snapshot, nowMonoMs, nowWallMs = null) {
  if (!snapshot) return 0;
  let remaining = 0;
  if (Number.isFinite(snapshot.cooldownUntilMonoMs) && Number.isFinite(nowMonoMs)) {
    const effectiveMono = Number.isFinite(snapshot.lastMonoMs)
      ? Math.max(snapshot.lastMonoMs, nowMonoMs)
      : nowMonoMs;
    remaining = Math.max(remaining, snapshot.cooldownUntilMonoMs - effectiveMono);
  }
  if (Number.isFinite(snapshot.cooldownUntilWallMs) && Number.isFinite(nowWallMs)) {
    const effectiveWall = Number.isFinite(snapshot.lastWallMs)
      ? Math.max(snapshot.lastWallMs, nowWallMs)
      : nowWallMs;
    remaining = Math.max(remaining, snapshot.cooldownUntilWallMs - effectiveWall);
  }
  return Math.max(0, remaining);
}

export function createFireMachine(options = {}) {
  const mode = options.mode === 'auto' ? 'auto' : 'semi';
  const shotIds = Array.isArray(options.shotIds) ? options.shotIds.map(id => String(id)) : [];
  const requestedCooldown = toFiniteOrNull(options.cooldownMs);
  // Early firing below 62,000 ms is forbidden regardless of caller options.
  const cooldownMs = Math.max(COOLDOWN_MS, requestedCooldown ?? COOLDOWN_MS);
  const maxCooldownRetriesPerShot = Number.isInteger(options.maxCooldownRetriesPerShot)
    && options.maxCooldownRetriesPerShot >= 0
    ? options.maxCooldownRetriesPerShot
    : MAX_COOLDOWN_RETRIES_PER_SHOT;

  const state = {
    mode,
    shotIds,
    cooldownMs,
    maxCooldownRetriesPerShot,
    phase: shotIds.length === 0 ? 'completed' : 'idle',
    currentIndex: 0,
    activeShotId: null,
    submitIntentPending: false,
    pausedReason: null,
    cooldownUntilMonoMs: null,
    cooldownUntilWallMs: toFiniteOrNull(options.initialCooldownUntilWallMs),
    cooldownRetryMode: false,
    cooldownRetriesByShot: Object.create(null),
    lastMonoMs: toFiniteOrNull(options.initialMonoMs),
    lastWallMs: toFiniteOrNull(options.initialWallMs),
    firedShotIds: [],
    fireTimesMonoMs: [],
    submittedSttemntNos: [],
    unknownResultShotIds: [],
    autoRefireCount: 0,
  };

  function advanceClocks(monoMs, wallMs) {
    const rawMono = toFiniteOrNull(monoMs);
    let effectiveMono = state.lastMonoMs;
    if (rawMono !== null) {
      effectiveMono = effectiveMono === null ? rawMono : Math.max(effectiveMono, rawMono);
      state.lastMonoMs = effectiveMono;
    } else if (effectiveMono === null) {
      effectiveMono = 0;
      state.lastMonoMs = 0;
    }

    const rawWall = toFiniteOrNull(wallMs);
    let effectiveWall = state.lastWallMs;
    if (rawWall !== null) {
      effectiveWall = effectiveWall === null ? rawWall : Math.max(effectiveWall, rawWall);
      state.lastWallMs = effectiveWall;
    }
    return { effectiveMono, effectiveWall };
  }

  function isCooldownSatisfied(effectiveMono, effectiveWall) {
    if (state.cooldownUntilMonoMs !== null && effectiveMono < state.cooldownUntilMonoMs) {
      return false;
    }
    if (state.cooldownUntilWallMs !== null && effectiveWall !== null && effectiveWall < state.cooldownUntilWallMs) {
      return false;
    }
    return true;
  }

  function isShotUnknown(shotId) {
    return state.unknownResultShotIds.includes(shotId);
  }

  function fireCurrentShot(effectiveMono) {
    const shotId = state.shotIds[state.currentIndex];
    if (!shotId || isShotUnknown(shotId)) {
      state.phase = 'paused';
      state.pausedReason = SUBMIT_INTENT_INTERRUPTED_CODE;
      return { action: 'NONE', reason: SUBMIT_INTENT_INTERRUPTED_CODE };
    }
    state.phase = 'firing';
    state.activeShotId = shotId;
    state.submitIntentPending = true;
    state.pausedReason = null;
    state.cooldownUntilMonoMs = null;
    state.cooldownUntilWallMs = null;
    state.cooldownRetryMode = false;
    state.firedShotIds.push(shotId);
    state.fireTimesMonoMs.push(effectiveMono);
    return { action: 'FIRE', shotId, monoMs: effectiveMono };
  }

  function pause(reason) {
    state.submitIntentPending = false;
    state.activeShotId = null;
    state.phase = 'paused';
    state.pausedReason = reason;
    state.cooldownUntilMonoMs = null;
    state.cooldownUntilWallMs = null;
    state.cooldownRetryMode = false;
    return { action: 'PAUSE', reason };
  }

  function interruptActiveSubmitIntent() {
    if (state.submitIntentPending && state.activeShotId) {
      const interruptedShotId = state.activeShotId;
      if (!state.unknownResultShotIds.includes(interruptedShotId)) {
        state.unknownResultShotIds.push(interruptedShotId);
      }
      state.submitIntentPending = false;
      state.activeShotId = null;
      state.phase = 'paused';
      state.pausedReason = SUBMIT_INTENT_INTERRUPTED_CODE;
      state.cooldownUntilMonoMs = null;
      state.cooldownUntilWallMs = null;
      state.cooldownRetryMode = false;
      return { action: 'PAUSE', reason: SUBMIT_INTENT_INTERRUPTED_CODE, shotId: interruptedShotId };
    }
    return { action: 'NONE' };
  }

  function step(event = {}) {
    const { effectiveMono, effectiveWall } = advanceClocks(event.monoMs, event.wallMs);
    const kind = event.event;

    if (kind === 'INTERRUPT' || kind === 'RESTART') {
      return interruptActiveSubmitIntent();
    }

    if (kind === 'START') {
      if (state.phase === 'completed' || state.shotIds.length === 0) {
        state.phase = 'completed';
        return { action: 'NONE' };
      }
      if (state.phase === 'paused') {
        return { action: 'NONE', reason: state.pausedReason };
      }
      if (state.phase === 'idle') {
        if (!isCooldownSatisfied(effectiveMono, effectiveWall)) {
          state.phase = state.mode === 'auto' ? 'cooldown' : 'waiting_confirm';
          return {
            action: 'WAIT_COOLDOWN',
            remainingMs: computeRemainingCooldownMs(state, effectiveMono, effectiveWall),
          };
        }
        return fireCurrentShot(effectiveMono);
      }
      return { action: 'NONE' };
    }

    if (kind === 'PORTAL_RESULT') {
      if (state.phase !== 'firing' || !state.activeShotId) {
        return { action: 'NONE' };
      }
      const resultKind = event.kind;
      const shotId = state.activeShotId;

      if (resultKind === 'SUBMIT_SUCCESS') {
        state.submitIntentPending = false;
        state.activeShotId = null;
        const sttemntNo = event.sttemntNo === undefined || event.sttemntNo === null
          ? ''
          : String(event.sttemntNo);
        state.submittedSttemntNos.push(sttemntNo);
        state.currentIndex += 1;
        if (state.currentIndex >= state.shotIds.length) {
          state.phase = 'completed';
          state.pausedReason = null;
          state.cooldownUntilMonoMs = null;
          state.cooldownUntilWallMs = null;
          state.cooldownRetryMode = false;
          return { action: 'COMPLETED', shotId, sttemntNo };
        }
        state.cooldownUntilMonoMs = effectiveMono + state.cooldownMs;
        state.cooldownUntilWallMs = effectiveWall !== null ? effectiveWall + state.cooldownMs : null;
        state.cooldownRetryMode = false;
        state.phase = state.mode === 'auto' ? 'cooldown' : 'waiting_confirm';
        return {
          action: 'WAIT_COOLDOWN',
          shotId,
          sttemntNo,
          nextShotId: state.shotIds[state.currentIndex],
          cooldownUntilMonoMs: state.cooldownUntilMonoMs,
          cooldownUntilWallMs: state.cooldownUntilWallMs,
        };
      }

      if (resultKind === 'SUBMIT_COOLDOWN') {
        state.submitIntentPending = false;
        state.activeShotId = null;
        const retries = state.cooldownRetriesByShot[shotId] || 0;
        if (retries < state.maxCooldownRetriesPerShot) {
          state.cooldownRetriesByShot[shotId] = retries + 1;
          state.cooldownUntilMonoMs = effectiveMono + state.cooldownMs;
          state.cooldownUntilWallMs = effectiveWall !== null ? effectiveWall + state.cooldownMs : null;
          state.cooldownRetryMode = true;
          state.phase = 'cooldown';
          return {
            action: 'SCHEDULE_COOLDOWN_RETRY',
            shotId,
            cooldownUntilMonoMs: state.cooldownUntilMonoMs,
            cooldownUntilWallMs: state.cooldownUntilWallMs,
          };
        }
        return pause(COOLDOWN_RETRY_EXHAUSTED_CODE);
      }

      if (IMMEDIATE_PAUSE_SET.has(resultKind)) {
        return pause(resultKind);
      }

      return pause('SUBMIT_ERROR');
    }

    if (kind === 'TICK') {
      if (state.phase !== 'cooldown') return { action: 'NONE' };
      if (!isCooldownSatisfied(effectiveMono, effectiveWall)) {
        return {
          action: 'WAIT_COOLDOWN',
          remainingMs: computeRemainingCooldownMs(state, effectiveMono, effectiveWall),
        };
      }
      if (state.mode === 'auto' || state.cooldownRetryMode) {
        return fireCurrentShot(effectiveMono);
      }
      return { action: 'NONE' };
    }

    if (kind === 'CONFIRM_NEXT') {
      if (state.phase !== 'waiting_confirm' && !(state.mode === 'semi' && state.phase === 'cooldown')) {
        return { action: 'NONE' };
      }
      if (!isCooldownSatisfied(effectiveMono, effectiveWall)) {
        return {
          action: 'WAIT_COOLDOWN',
          remainingMs: computeRemainingCooldownMs(state, effectiveMono, effectiveWall),
        };
      }
      return fireCurrentShot(effectiveMono);
    }

    if (kind === 'RESOLVE_UNKNOWN') {
      const targetId = String(event.shotId || state.shotIds[state.currentIndex] || '');
      const resolution = event.resolution; // 'submitted' | 'retry'
      const idx = state.unknownResultShotIds.indexOf(targetId);
      if (idx >= 0) state.unknownResultShotIds.splice(idx, 1);
      if (resolution === 'submitted') {
        if (state.shotIds[state.currentIndex] === targetId) {
          state.currentIndex += 1;
        }
        if (state.currentIndex >= state.shotIds.length) {
          state.phase = 'completed';
          state.pausedReason = null;
          return { action: 'COMPLETED', shotId: targetId };
        }
      }
      if (state.unknownResultShotIds.length === 0) {
        state.pausedReason = null;
        state.phase = 'idle';
      }
      return { action: 'RESOLVED_UNKNOWN', shotId: targetId, resolution };
    }

    if (kind === 'RESUME') {
      if (state.phase !== 'paused') return { action: 'NONE' };
      const currentShotId = state.shotIds[state.currentIndex];
      if (!currentShotId || isShotUnknown(currentShotId) || state.pausedReason === SUBMIT_INTENT_INTERRUPTED_CODE) {
        return { action: 'NONE', reason: SUBMIT_INTENT_INTERRUPTED_CODE };
      }
      state.pausedReason = null;
      if (!isCooldownSatisfied(effectiveMono, effectiveWall)) {
        state.phase = state.mode === 'auto' ? 'cooldown' : 'waiting_confirm';
        return {
          action: 'WAIT_COOLDOWN',
          remainingMs: computeRemainingCooldownMs(state, effectiveMono, effectiveWall),
        };
      }
      return fireCurrentShot(effectiveMono);
    }

    if (kind === 'PAUSE') {
      return pause(typeof event.reason === 'string' && event.reason ? event.reason : 'SUBMIT_ERROR');
    }

    return { action: 'NONE' };
  }

  function getState() {
    return {
      mode: state.mode,
      shotIds: [...state.shotIds],
      cooldownMs: state.cooldownMs,
      phase: state.phase,
      currentIndex: state.currentIndex,
      activeShotId: state.activeShotId,
      submitIntentPending: state.submitIntentPending,
      pausedReason: state.pausedReason,
      cooldownUntilMonoMs: state.cooldownUntilMonoMs,
      cooldownUntilWallMs: state.cooldownUntilWallMs,
      cooldownRetryMode: state.cooldownRetryMode,
      lastMonoMs: state.lastMonoMs,
      lastWallMs: state.lastWallMs,
      firedShotIds: [...state.firedShotIds],
      fireTimesMonoMs: [...state.fireTimesMonoMs],
      submittedSttemntNos: [...state.submittedSttemntNos],
      unknownResultShotIds: [...state.unknownResultShotIds],
      autoRefireCount: state.autoRefireCount,
    };
  }

  return {
    step,
    getState,
    remainingCooldownMs: (monoMs, wallMs = null) => computeRemainingCooldownMs(state, monoMs, wallMs),
  };
}

export function runFireMachineVector(vectorCase, options = {}) {
  const machine = createFireMachine({
    mode: vectorCase.mode,
    shotIds: vectorCase.shotIds,
    cooldownMs: options.cooldownMs,
    maxCooldownRetriesPerShot: options.maxCooldownRetriesPerShot,
  });
  for (const stepEvent of vectorCase.steps || []) {
    machine.step(stepEvent);
  }
  const final = machine.getState();
  return {
    firedShotIds: final.firedShotIds,
    fireTimesMonoMs: final.fireTimesMonoMs,
    submittedSttemntNos: final.submittedSttemntNos,
    finalPhase: final.phase,
    pausedReason: final.pausedReason,
    autoRefireCount: final.autoRefireCount,
    unknownResultShotIds: final.unknownResultShotIds,
  };
}
