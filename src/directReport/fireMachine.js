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

  const explicitUntilMono = toFiniteOrNull(options.initialCooldownUntilMonoMs);
  const initialLastSubmitMono = toFiniteOrNull(options.initialLastSubmitMonoMs);
  const derivedUntilMono = initialLastSubmitMono !== null
    ? initialLastSubmitMono + cooldownMs
    : null;
  const initialCooldownUntilMonoMs = explicitUntilMono !== null && derivedUntilMono !== null
    ? Math.max(explicitUntilMono, derivedUntilMono)
    : (explicitUntilMono ?? derivedUntilMono);

  const explicitUntilWall = toFiniteOrNull(options.initialCooldownUntilWallMs);
  const initialLastSubmitWall = toFiniteOrNull(options.initialLastSubmitWallMs);
  const derivedUntilWall = initialLastSubmitWall !== null
    ? initialLastSubmitWall + cooldownMs
    : null;
  const initialCooldownUntilWallMs = explicitUntilWall !== null && derivedUntilWall !== null
    ? Math.max(explicitUntilWall, derivedUntilWall)
    : (explicitUntilWall ?? derivedUntilWall);

  const state = {
    mode,
    shotIds,
    cooldownMs,
    maxCooldownRetriesPerShot,
    phase: shotIds.length === 0 ? 'completed' : 'idle',
    currentIndex: 0,
    activeShotId: null,
    pendingOutcomeShotId: null,
    submitIntentPending: false,
    pausedReason: null,
    cooldownUntilMonoMs: initialCooldownUntilMonoMs,
    cooldownUntilWallMs: initialCooldownUntilWallMs,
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
    const wallForCheck = rawWall !== null
      ? effectiveWall
      : (state.cooldownUntilMonoMs === null ? effectiveWall : null);
    return { effectiveMono, effectiveWall, rawWall, wallForCheck };
  }

  function extendCooldownDeadlines(effectiveMono, rawWall, effectiveWall) {
    const nextMonoDeadline = effectiveMono + state.cooldownMs;
    state.cooldownUntilMonoMs = state.cooldownUntilMonoMs !== null
      ? Math.max(state.cooldownUntilMonoMs, nextMonoDeadline)
      : nextMonoDeadline;
    const wallBase = rawWall !== null ? effectiveWall : null;
    if (wallBase !== null) {
      const nextWallDeadline = wallBase + state.cooldownMs;
      state.cooldownUntilWallMs = state.cooldownUntilWallMs !== null
        ? Math.max(state.cooldownUntilWallMs, nextWallDeadline)
        : nextWallDeadline;
    }
  }

  function isCooldownSatisfied(effectiveMono, wallForCheck) {
    if (state.cooldownUntilMonoMs !== null && effectiveMono < state.cooldownUntilMonoMs) {
      return false;
    }
    if (state.cooldownUntilWallMs !== null && wallForCheck !== null && wallForCheck < state.cooldownUntilWallMs) {
      return false;
    }
    return true;
  }

  function isShotUnknown(shotId) {
    return state.unknownResultShotIds.includes(shotId);
  }

  function removeUnknownShot(shotId) {
    const idx = state.unknownResultShotIds.indexOf(shotId);
    if (idx >= 0) state.unknownResultShotIds.splice(idx, 1);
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
    state.pendingOutcomeShotId = null;
    state.submitIntentPending = true;
    state.pausedReason = null;
    state.cooldownUntilMonoMs = null;
    state.cooldownUntilWallMs = null;
    state.cooldownRetryMode = false;
    state.firedShotIds.push(shotId);
    state.fireTimesMonoMs.push(effectiveMono);
    return { action: 'FIRE', shotId, monoMs: effectiveMono };
  }

  function pause(reason, options = {}) {
    state.submitIntentPending = false;
    state.activeShotId = null;
    state.pendingOutcomeShotId = options.keepPendingOutcomeShotId ?? null;
    state.phase = 'paused';
    state.pausedReason = reason;
    return { action: 'PAUSE', reason };
  }

  function interruptActiveSubmitIntent(effectiveMono, rawWall, effectiveWall) {
    if (state.submitIntentPending && state.activeShotId) {
      const interruptedShotId = state.activeShotId;
      if (!state.unknownResultShotIds.includes(interruptedShotId)) {
        state.unknownResultShotIds.push(interruptedShotId);
      }
      state.pendingOutcomeShotId = interruptedShotId;
      state.submitIntentPending = false;
      state.activeShotId = null;
      state.phase = 'paused';
      state.pausedReason = SUBMIT_INTENT_INTERRUPTED_CODE;
      extendCooldownDeadlines(effectiveMono, rawWall, effectiveWall);
      state.cooldownRetryMode = false;
      return { action: 'PAUSE', reason: SUBMIT_INTENT_INTERRUPTED_CODE, shotId: interruptedShotId };
    }
    return { action: 'NONE' };
  }

  function step(event = {}) {
    const { effectiveMono, effectiveWall, rawWall, wallForCheck } = advanceClocks(event.monoMs, event.wallMs);
    const kind = event.event;

    if (kind === 'INTERRUPT' || kind === 'RESTART') {
      return interruptActiveSubmitIntent(effectiveMono, rawWall, effectiveWall);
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
        if (!isCooldownSatisfied(effectiveMono, wallForCheck)) {
          state.phase = state.mode === 'auto' ? 'cooldown' : 'waiting_confirm';
          return {
            action: 'WAIT_COOLDOWN',
            remainingMs: computeRemainingCooldownMs(state, effectiveMono, wallForCheck),
          };
        }
        return fireCurrentShot(effectiveMono);
      }
      return { action: 'NONE' };
    }

    if (kind === 'PORTAL_RESULT') {
      const resultKind = event.kind;

      if (resultKind === 'SUBMIT_SUCCESS' && state.phase === 'paused' && state.pendingOutcomeShotId) {
        const sttemntNo = event.sttemntNo === undefined || event.sttemntNo === null
          ? ''
          : String(event.sttemntNo).trim();
        if (!sttemntNo) {
          return { action: 'NONE' };
        }
        const shotId = state.pendingOutcomeShotId;
        removeUnknownShot(shotId);
        state.submittedSttemntNos.push(sttemntNo);
        if (state.shotIds[state.currentIndex] === shotId) {
          state.currentIndex += 1;
        }
        state.pendingOutcomeShotId = null;
        state.submitIntentPending = false;
        state.activeShotId = null;
        state.pausedReason = null;
        state.cooldownRetryMode = false;
        state.cooldownUntilMonoMs = effectiveMono + state.cooldownMs;
        state.cooldownUntilWallMs = rawWall !== null ? effectiveWall + state.cooldownMs : state.cooldownUntilWallMs;
        if (state.currentIndex >= state.shotIds.length) {
          state.phase = 'completed';
          return { action: 'COMPLETED', shotId, sttemntNo };
        }
        state.phase = state.mode === 'auto' ? 'cooldown' : 'waiting_confirm';
        return {
          action: 'WAIT_COOLDOWN',
          shotId,
          sttemntNo,
          nextShotId: state.shotIds[state.currentIndex],
          cooldownUntilMonoMs: state.cooldownUntilMonoMs,
          cooldownUntilWallMs: state.cooldownUntilWallMs,
          reconciled: true,
        };
      }

      if (
        (state.phase === 'cooldown' || state.phase === 'waiting_confirm')
        && event.postSubmit !== true
        && resultKind !== 'SUBMIT_SUCCESS'
        && resultKind !== 'SUBMIT_COOLDOWN'
      ) {
        const reason = IMMEDIATE_PAUSE_SET.has(resultKind) ? resultKind : 'SUBMIT_ERROR';
        return pause(reason);
      }

      if (state.phase !== 'firing' || !state.activeShotId) {
        return { action: 'NONE' };
      }
      const shotId = state.activeShotId;

      if (resultKind === 'SUBMIT_SUCCESS') {
        state.submitIntentPending = false;
        state.activeShotId = null;
        state.pendingOutcomeShotId = null;
        removeUnknownShot(shotId);
        const sttemntNo = event.sttemntNo === undefined || event.sttemntNo === null
          ? ''
          : String(event.sttemntNo);
        state.submittedSttemntNos.push(sttemntNo);
        state.currentIndex += 1;
        state.cooldownUntilMonoMs = effectiveMono + state.cooldownMs;
        state.cooldownUntilWallMs = rawWall !== null ? effectiveWall + state.cooldownMs : null;
        state.cooldownRetryMode = false;
        if (state.currentIndex >= state.shotIds.length) {
          state.phase = 'completed';
          state.pausedReason = null;
          return { action: 'COMPLETED', shotId, sttemntNo };
        }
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
        state.pendingOutcomeShotId = null;
        const retries = state.cooldownRetriesByShot[shotId] || 0;
        if (retries < state.maxCooldownRetriesPerShot) {
          state.cooldownRetriesByShot[shotId] = retries + 1;
          state.cooldownUntilMonoMs = effectiveMono + state.cooldownMs;
          state.cooldownUntilWallMs = rawWall !== null ? effectiveWall + state.cooldownMs : null;
          state.cooldownRetryMode = true;
          state.phase = 'cooldown';
          return {
            action: 'SCHEDULE_COOLDOWN_RETRY',
            shotId,
            cooldownUntilMonoMs: state.cooldownUntilMonoMs,
            cooldownUntilWallMs: state.cooldownUntilWallMs,
          };
        }
        extendCooldownDeadlines(effectiveMono, rawWall, effectiveWall);
        state.cooldownRetryMode = false;
        return pause(COOLDOWN_RETRY_EXHAUSTED_CODE);
      }

      const isPostSubmit = event.postSubmit === true
        || ((resultKind === 'SUBMIT_ERROR' || !IMMEDIATE_PAUSE_SET.has(resultKind)) && event.postSubmit !== false);

      if (isPostSubmit) {
        if (!state.unknownResultShotIds.includes(shotId)) {
          state.unknownResultShotIds.push(shotId);
        }
        state.pendingOutcomeShotId = shotId;
        state.submitIntentPending = false;
        state.activeShotId = null;
        state.cooldownRetryMode = false;
        state.phase = 'paused';
        state.pausedReason = resultKind === 'UNKNOWN_DIALOG' || resultKind === 'AI_CORRECT_POPUP'
          ? resultKind
          : 'SUBMIT_ERROR';
        extendCooldownDeadlines(effectiveMono, rawWall, effectiveWall);
        return {
          action: 'PAUSE',
          reason: state.pausedReason,
          shotId,
          unknownResult: true,
        };
      }

      if (IMMEDIATE_PAUSE_SET.has(resultKind)) {
        if (resultKind === 'AI_CORRECT_POPUP') {
          return pause(resultKind, { keepPendingOutcomeShotId: shotId });
        }
        return pause(resultKind);
      }

      return pause('SUBMIT_ERROR');
    }

    if (kind === 'TICK') {
      if (state.phase !== 'cooldown') return { action: 'NONE' };
      if (!isCooldownSatisfied(effectiveMono, wallForCheck)) {
        return {
          action: 'WAIT_COOLDOWN',
          remainingMs: computeRemainingCooldownMs(state, effectiveMono, wallForCheck),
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
      if (!isCooldownSatisfied(effectiveMono, wallForCheck)) {
        return {
          action: 'WAIT_COOLDOWN',
          remainingMs: computeRemainingCooldownMs(state, effectiveMono, wallForCheck),
        };
      }
      return fireCurrentShot(effectiveMono);
    }

    if (kind === 'RESOLVE_UNKNOWN') {
      const targetId = String(event.shotId || state.shotIds[state.currentIndex] || '');
      const resolution = event.resolution;
      removeUnknownShot(targetId);
      if (state.pendingOutcomeShotId === targetId) {
        state.pendingOutcomeShotId = null;
      }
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
      if (
        !currentShotId
        || isShotUnknown(currentShotId)
        || state.unknownResultShotIds.length > 0
        || state.pausedReason === SUBMIT_INTENT_INTERRUPTED_CODE
      ) {
        return { action: 'NONE', reason: SUBMIT_INTENT_INTERRUPTED_CODE };
      }
      state.pendingOutcomeShotId = null;
      const externalMono = toFiniteOrNull(event.cooldownUntilMonoMs);
      if (externalMono !== null) {
        state.cooldownUntilMonoMs = state.cooldownUntilMonoMs !== null
          ? Math.max(state.cooldownUntilMonoMs, externalMono)
          : externalMono;
      }
      const externalWall = toFiniteOrNull(event.cooldownUntilWallMs);
      if (externalWall !== null) {
        state.cooldownUntilWallMs = state.cooldownUntilWallMs !== null
          ? Math.max(state.cooldownUntilWallMs, externalWall)
          : externalWall;
      }
      state.pausedReason = null;
      if (!isCooldownSatisfied(effectiveMono, wallForCheck)) {
        state.phase = (state.mode === 'auto' || state.cooldownRetryMode) ? 'cooldown' : 'waiting_confirm';
        return {
          action: 'WAIT_COOLDOWN',
          remainingMs: computeRemainingCooldownMs(state, effectiveMono, wallForCheck),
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
      pendingOutcomeShotId: state.pendingOutcomeShotId,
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
    cooldownMs: vectorCase.cooldownMs ?? options.cooldownMs,
    maxCooldownRetriesPerShot: vectorCase.maxCooldownRetriesPerShot ?? options.maxCooldownRetriesPerShot,
    initialMonoMs: vectorCase.initialMonoMs ?? options.initialMonoMs,
    initialWallMs: vectorCase.initialWallMs ?? options.initialWallMs,
    initialCooldownUntilMonoMs: vectorCase.initialCooldownUntilMonoMs ?? options.initialCooldownUntilMonoMs,
    initialCooldownUntilWallMs: vectorCase.initialCooldownUntilWallMs ?? options.initialCooldownUntilWallMs,
    initialLastSubmitMonoMs: vectorCase.initialLastSubmitMonoMs ?? options.initialLastSubmitMonoMs,
    initialLastSubmitWallMs: vectorCase.initialLastSubmitWallMs ?? options.initialLastSubmitWallMs,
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
