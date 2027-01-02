export const DEFAULT_DIALOG_POLICY = Object.freeze({
  approve: Object.freeze(['유형, 사진·동영상, 위치, 내용이 맞는지']),
  logOnly: Object.freeze(['등록되었습니다.', '발생일시는 사진/동영상 첨부시']),
  cooldown: Object.freeze(['60초 후에 다시 시도해 주세요.']),
});

export function getDefaultDialogPolicy() {
  return {
    approve: [...DEFAULT_DIALOG_POLICY.approve],
    logOnly: [...DEFAULT_DIALOG_POLICY.logOnly],
    cooldown: [...DEFAULT_DIALOG_POLICY.cooldown],
  };
}

function normalizePrefixes(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

function matchPrefix(text, prefixes) {
  const normalized = String(text ?? '').trim();
  for (const prefix of prefixes) {
    if (normalized.startsWith(prefix)) return prefix;
  }
  return null;
}

export function classifyDialog(kind, text, policy = DEFAULT_DIALOG_POLICY) {
  const dialogKind = String(kind ?? '').toLowerCase();
  const message = String(text ?? '').trim();
  const approve = normalizePrefixes(policy?.approve ?? DEFAULT_DIALOG_POLICY.approve);
  const logOnly = normalizePrefixes(policy?.logOnly ?? DEFAULT_DIALOG_POLICY.logOnly);
  const cooldown = normalizePrefixes(policy?.cooldown ?? DEFAULT_DIALOG_POLICY.cooldown);

  if (dialogKind === 'confirm') {
    const matched = matchPrefix(message, approve);
    if (matched) {
      return { action: 'approve', allow: true, reason: null, matchedPrefix: matched };
    }
    return { action: 'pause', allow: false, reason: 'UNKNOWN_DIALOG', matchedPrefix: null };
  }

  if (dialogKind === 'alert') {
    const matchedCooldown = matchPrefix(message, cooldown);
    if (matchedCooldown) {
      return { action: 'cooldown', allow: false, reason: 'SUBMIT_COOLDOWN', matchedPrefix: matchedCooldown };
    }
    const matchedLog = matchPrefix(message, logOnly);
    if (matchedLog) {
      return { action: 'logOnly', allow: true, reason: null, matchedPrefix: matchedLog };
    }
    return { action: 'pause', allow: false, reason: 'UNKNOWN_DIALOG', matchedPrefix: null };
  }

  return { action: 'pause', allow: false, reason: 'UNKNOWN_DIALOG', matchedPrefix: null };
}

const PAUSE_DESCRIPTIONS = Object.freeze({
  UNKNOWN_DIALOG: {
    title: '확인하지 않은 안내 창이 나타났습니다',
    body: '안전신문고에서 예상하지 못한 확인 또는 안내 창이 떠서 잠시 멈췄습니다. 화면을 확인한 뒤 이어서 보내기를 눌러 주세요.',
  },
  VALIDATION: {
    title: '입력 항목 확인 안내가 나타났습니다',
    body: '안전신문고 입력 확인 안내가 떠서 잠시 멈췄습니다. 누락되거나 잘못된 항목을 확인한 뒤 이어서 보내기를 눌러 주세요.',
  },
  AI_CORRECT_POPUP: {
    title: '문장 자동 교정 안내 창이 열렸습니다',
    body: '안전신문고의 문장 자동 교정 안내 창이 열려 잠시 멈췄습니다. 화면에서 안내 창을 확인한 뒤 이어서 보내기를 눌러 주세요.',
  },
  SESSION_LOST: {
    title: '안전신문고 로그인이 풀렸습니다',
    body: '로그인 상태가 끊어져 잠시 멈췄습니다. 안전신문고에 다시 로그인한 뒤 이어서 보내기를 눌러 주세요.',
  },
  HTTP_429: {
    title: '안전신문고 요청이 잠시 제한되었습니다',
    body: '짧은 시간에 요청이 많아 안전신문고가 잠시 제한했습니다. 잠시 기다린 뒤 이어서 보내기를 눌러 주세요.',
  },
  SUBMIT_COOLDOWN: {
    title: '안전신문고 연속 제출 대기 안내가 나왔습니다',
    body: '62초 기다린 뒤 같은 신고를 한 번만 다시 시도합니다.',
  },
  COOLDOWN_RETRY_EXHAUSTED: {
    title: '연속 제출 대기 안내가 반복되어 멈췄습니다',
    body: '62초 기다린 뒤 다시 시도했지만 대기 안내가 계속 나와 멈췄습니다. 잠시 후 이어서 보내기를 눌러 주세요.',
  },
  SUBMIT_INTENT_INTERRUPTED: {
    title: '직전 신고의 접수 여부를 확인해 주세요',
    body: '보내는 도중 화면이 닫히거나 다시 열려 접수 결과를 확인하지 못했습니다. 중복 신고를 막기 위해 자동으로 다시 보내지 않습니다. 나의 신고에서 접수 여부를 확인한 뒤 아래 버튼을 눌러 주세요.',
  },
  TIMEZONE_NOT_KST: {
    title: '기기 시간대가 한국 표준시가 아닙니다',
    body: '발생 시각이 어긋나지 않도록 한국 표준시에서만 신고를 보낼 수 있습니다. 기기 시간대를 한국 표준시로 맞춘 뒤 다시 시도해 주세요.',
  },
  SOURCE_LOST: {
    title: '첨부할 파일을 찾을 수 없습니다',
    body: '준비해 둔 영상이나 사진 파일이 기기에서 사라져 보낼 수 없습니다. 블랙박스 영상 편집 화면에서 다시 준비해 주세요.',
  },
  LEASE_HELD: {
    title: '다른 안전신문고 탭에서 신고를 보내는 중입니다',
    body: '중복 신고를 막기 위해 한 번에 한 탭에서만 보낼 수 있습니다. 다른 탭의 진행이 끝난 뒤 다시 시도해 주세요.',
  },
  LEASE_LOST: {
    title: '이 탭의 보내기 진행 상태가 끊어져 멈췄습니다',
    body: '다른 안전신문고 탭에서 진행을 시작했거나 브라우저 연결이 재시작되어 중복 신고를 막고자 멈췄습니다. 다른 탭을 확인한 뒤 이어서 보내기를 눌러 주세요.',
  },
  STORAGE_ERROR: {
    title: '신고 진행 상태를 저장하지 못해 멈췄습니다',
    body: '브라우저 저장소에 진행 상태를 기록하거나 읽지 못해 중복 신고를 막고자 즉시 멈췄습니다. 페이지를 새로 고친 뒤 나의 신고에서 접수 여부를 확인해 주세요.',
  },
  FORM_CHANGED: {
    title: '안전신문고 신고 화면 구조가 바뀌었습니다',
    body: '자동으로 입력할 수 없는 화면 상태여서 잠시 멈췄습니다. 신고 화면을 새로 고치거나 직접 진행해 주세요.',
  },
  CAPTCHA_REQUIRED: {
    title: '보안 문자 확인이 필요합니다',
    body: '안전신문고 보안 문자 확인이 나타나 잠시 멈췄습니다. 화면에서 확인을 마친 뒤 이어서 보내기를 눌러 주세요.',
  },
  VERIFY_FAILED: {
    title: '채워진 신고 내용이 준비된 내용과 다릅니다',
    body: '신고서에 입력된 항목이 준비한 내용과 일치하지 않아 잠시 멈췄습니다. 입력 내용을 확인한 뒤 이어서 보내기를 눌러 주세요.',
  },
  SUBMIT_ERROR: {
    title: '신고 접수 중 오류가 발생했습니다',
    body: '안전신문고 접수 결과를 정상으로 확인하지 못해 잠시 멈췄습니다. 화면을 확인한 뒤 이어서 보내기를 눌러 주세요.',
  },
});

export function describePauseReason(reason, detail = null) {
  const code = typeof reason === 'string' && reason ? reason : 'SUBMIT_ERROR';
  const entry = PAUSE_DESCRIPTIONS[code] || PAUSE_DESCRIPTIONS.SUBMIT_ERROR;
  const extra = typeof detail === 'string' && detail.trim() ? ` (${detail.trim()})` : '';
  return {
    code,
    title: entry.title,
    body: `${entry.body}${extra}`,
  };
}
