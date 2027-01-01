// 결정적 OSD 문자 파서: 블랙박스·타임스탬프 앱·안전신문고 배너의 OCR 문자열에서
// 촬영 시각과 한국 좌표만 추출합니다. 브라우저 API·네트워크·저장소를 전혀 쓰지 않습니다.

export const NEG_KEYWORDS = [
  ['saved_time', ['저장일시', '저장시간', '저장 일시', '저장']],
  ['car365', ['최초 등록일', '최초등록일', '양도연월일', '자동차365', '등록일']],
  ['roadview', ['로드뷰', '거리뷰', '카카오맵']],
];

export const VALID_TIME_KEYWORDS = ['촬영일시', '촬영시간', '촬영 일시'];

// 1. FineVu: 20260901-08h31m27s / 20260901_08h31m27s
const RE_FINEVU = /(?<!\d)(20[2-3]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[-_\s]+([01]?\d|2[0-3])[hH]([0-5]\d)[mM]([0-5]\d)[sS]?/g;

// 2. 한국어 날짜·시각(4자리 또는 2자리 연도)
const RE_KOR_DT = /(?<!\d)(20[2-3]\d|[2-3]\d)\s*(?:년|[./-])\s*(0?[1-9]|1[0-2])\s*(?:월|[./-])\s*(0?[1-9]|[12]\d|3[01])\s*(?:일|[./])?(?:\s*\([월화수목금토일]\)|\s+[월화수목금토일](?:요일)?)?\s*(오전|오후|AM|PM|am|pm)?\s*([01]?\d|2[0-3])\s*(?::|시\s*)\s*([0-5]\d)(?:\s*(?::|분\s*)\s*([0-5]\d)\s*초?)?\s*(AM|PM|am|pm)?/g;

// 3. 유럽식 VIOFO: 30-12-2026 07:28:01
const RE_DMY = /(?<!\d)(0?[1-9]|[12]\d|3[01])([-/.])(0?[1-9]|1[0-2])\2(20[2-3]\d)\s+(AM|PM|am|pm)?\s*([01]?\d|2[0-3])\s*[: ]\s*([0-5]\d)(?:\s*[: ]\s*([0-5]\d))?\s*(AM|PM|am|pm)?/g;

// 4. 표준 YMD(콜론 시각 또는 GNET 콜론 없는 HH MM SSPM)
const RE_YMD = /(?<!\d)(20[2-3]\d|[2-3]\d)([-/.])\s*(0?[1-9]|1[0-2])\s*\2\s*(0?[1-9]|[12]\d|3[01])\.?(?:\s*\([월화수목금토일]\)|\s+[월화수목금토일](?:요일)?)?\s+(AM|PM|am|pm)?\s*([01]?\d|2[0-3])(?::([0-5]\d)(?::([0-5]\d))?|\s+([0-5]\d)\s+([0-5]\d))\s*(AM|PM|am|pm)?/g;

// 5. GPS 패턴
const RE_GPS_NE = /[Nn]\s*:?\s*(3[3-9]\.\d{3,7})\s*[,;/\s]+\s*[Ee]\s*:?\s*(12[4-9]\.\d{3,7}|13[0-2]\.\d{3,7})/;
const RE_GPS_PLAIN = /(?<!\d)(3[3-9]\.\d{4,7})\s*[,/\s]+\s*(12[4-9]\.\d{4,7}|13[0-2]\.\d{4,7})(?!\d)/;
const RE_GPS_EN = /[Ee]\s*:?\s*(12[4-9]\.\d{3,7}|13[0-2]\.\d{3,7})\s*[,;/\s]+\s*[Nn]\s*:?\s*(3[3-9]\.\d{3,7})/;

const RE_ROADVIEW_MONTH = /20\d{2}\s*년\s*\d{1,2}\s*월\s*촬영/;
const RE_TIME_HINT = /\d{1,2}\s*[:시]\s*\d{2}/;
const RE_NORM_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

const pad = n => String(n).padStart(2, '0');

function applyAmPm(hh, ampm) {
  if (!ampm) return hh >= 0 && hh <= 23 ? hh : null;
  const ap = ampm.toUpperCase();
  if (ap === 'AM' || ap === '오전') {
    if (hh === 12) return 0;
    return hh >= 0 && hh <= 11 ? hh : null;
  }
  if (ap === 'PM' || ap === '오후') {
    if (hh === 12) return 12;
    return hh >= 1 && hh <= 11 ? hh + 12 : (hh >= 13 && hh <= 23 ? hh : null);
  }
  return hh;
}

function isRealDate(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= daysInMonth[mo - 1];
}

function validateDt(y, mo, d, hh, mm, ss) {
  if (y < 100) y += 2000;
  if (y < 2020 || y > 2029) return null;
  if (!isRealDate(y, mo, d)) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  return `${String(y).padStart(4, '0')}-${pad(mo)}-${pad(d)} ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}

function matchAll(regex, text) {
  regex.lastIndex = 0;
  const out = [];
  let m;
  while ((m = regex.exec(text)) !== null) {
    out.push(m);
    if (m[0].length === 0) regex.lastIndex++;
  }
  return out;
}

export function checkNegativeText(raw) {
  if (!raw) return null;
  const s = raw.trim();
  if (RE_ROADVIEW_MONTH.test(s) && !RE_TIME_HINT.test(s)) return 'roadview';
  const hasValidKw = VALID_TIME_KEYWORDS.some(k => s.includes(k));
  for (const [reason, keywords] of NEG_KEYWORDS) {
    if (keywords.some(k => s.includes(k))) {
      if (reason === 'saved_time' && hasValidKw) continue;
      return reason;
    }
  }
  return null;
}

export function parseOsdTime(raw) {
  if (!raw || !raw.trim()) return { normTime: null, rejectedReason: null };
  let s = raw.trim();
  const neg = checkNegativeText(s);
  if (neg !== null) {
    const parts = s.split(/[|\n]+/).map(p => p.trim()).filter(Boolean);
    if (parts.length > 1) {
      const goodParts = parts.filter(p => checkNegativeText(p) === null);
      if (goodParts.length > 0) s = goodParts.join(' | ');
      else return { normTime: null, rejectedReason: neg };
    } else return { normTime: null, rejectedReason: neg };
  }

  const cands = [];

  for (const m of matchAll(RE_FINEVU, s)) {
    const v = validateDt(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
    if (v) cands.push(v);
  }

  for (const m of matchAll(RE_DMY, s)) {
    const d = +m[1], mo = +m[3], y = +m[4];
    const ampm = m[5] || m[9];
    const hh = applyAmPm(+m[6], ampm);
    const mm = +m[7];
    const ss = m[8] !== undefined ? +m[8] : 0;
    if (hh !== null) {
      const v = validateDt(y, mo, d, hh, mm, ss);
      if (v) cands.push(v);
    }
  }

  for (const m of matchAll(RE_YMD, s)) {
    const y = +m[1], mo = +m[3], d = +m[4];
    const ampm = m[5] || m[11];
    const hh = applyAmPm(+m[6], ampm);
    let mm, ss;
    if (m[7] !== undefined) {
      mm = +m[7];
      ss = m[8] !== undefined ? +m[8] : 0;
    } else {
      mm = +m[9];
      ss = +m[10];
    }
    if (hh !== null) {
      const v = validateDt(y, mo, d, hh, mm, ss);
      if (v) cands.push(v);
    }
  }

  for (const m of matchAll(RE_KOR_DT, s)) {
    const y = +m[1], mo = +m[2], d = +m[3];
    const ampm = m[4] || m[8];
    const hh = applyAmPm(+m[5], ampm);
    const mm = +m[6];
    const ss = m[7] !== undefined ? +m[7] : 0;
    if (hh !== null) {
      const v = validateDt(y, mo, d, hh, mm, ss);
      if (v) cands.push(v);
    }
  }

  if (cands.length === 0) return { normTime: null, rejectedReason: null };
  return { normTime: [...new Set(cands)].sort()[0], rejectedReason: null };
}

function round6(value) {
  return Number(value.toFixed(6));
}

export function parseOsdGps(raw) {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  for (const [rx, swap] of [[RE_GPS_NE, false], [RE_GPS_EN, true], [RE_GPS_PLAIN, false]]) {
    const m = rx.exec(s);
    if (m) {
      const lat = +(swap ? m[2] : m[1]);
      const lon = +(swap ? m[1] : m[2]);
      if (lat >= 33.0 && lat <= 39.0 && lon >= 124.0 && lon <= 132.0) {
        return { lat: round6(lat), lon: round6(lon) };
      }
    }
  }
  return null;
}

export function parseOsd(rawTime, rawGps = null) {
  const { normTime, rejectedReason } = parseOsdTime(rawTime);
  const gps = parseOsdGps(rawGps) || (rejectedReason === null ? parseOsdGps(rawTime) : null);
  return {
    normTime,
    lat: gps ? gps.lat : null,
    lon: gps ? gps.lon : null,
    rejectedReason,
  };
}

export function normTimeToDatetime(normTime, extra = {}) {
  if (typeof normTime !== 'string') return null;
  const m = RE_NORM_TIME.exec(normTime);
  if (!m) return null;
  const year = +m[1], month = +m[2], day = +m[3];
  const hour = +m[4], minute = +m[5], second = +m[6];
  if (year < 2020 || year > 2029 || !isRealDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const probe = new Date(year, month - 1, day, hour, minute, second);
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) return null;
  const timestampMs = probe.getTime();
  return {
    year, month, day, hour, minute, second,
    isoLocal: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`,
    dateDots: `${year}. ${pad(month)}. ${pad(day)}.`,
    hh: m[4],
    mm: m[5],
    timestampMs,
    source: 'osd',
    ...extra,
  };
}
