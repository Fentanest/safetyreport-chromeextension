// 사진 파일의 촬영 시각과 위치를 안전하게 읽는 순수 분석 모듈입니다.
// 잘린 파일이나 잘못된 오프셋에서도 예외를 던지지 않고 분석을 중단합니다.

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

const IFD0_TAGS = {
  0x010F: 'make',
  0x0110: 'model',
  0x0112: 'orientation',
  0x0131: 'software',
  0x0132: 'datetime',
  0x8769: 'exifPointer',
  0x8825: 'gpsPointer',
};
const EXIF_TAGS = { 0x9003: 'datetimeOriginal', 0x9011: 'offsetTimeOriginal', 0x9286: 'userComment' };
const GPS_TAGS = {
  0x0001: 'latRef',
  0x0002: 'lat',
  0x0003: 'lonRef',
  0x0004: 'lon',
  0x0007: 'timeStamp',
  0x001D: 'dateStamp',
};

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'avi', 'mkv', 'wmv', 'm4v', '3gp']);
const EDIT_PATTERNS = [
  'screenshot', '스크린샷', 'screen shot', 'snipping', 'capture',
  'photoshop', 'adobe', 'gimp', 'lightroom', 'snapseed', 'picsart', 'canva',
  'kinemaster', 'capcut', 'powerpoint', 'mspaint', 'paint.net', 'preview',
  'instagram', 'kakaotalk', 'kakao', 'band', 'meitu', 'b612', 'snow',
  'vllo', 'inshot', 'pixelmator', 'affinity', 'imagemagick', 'pillow', 'exiftool',
];

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(0);
}

function hasAscii(bytes, at, text) {
  if (at < 0 || at + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

function extOf(fileName) {
  const name = String(fileName || '');
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function detectFormat(bytes, fileName, mimeType) {
  const ext = extOf(fileName);
  const mime = String(mimeType || '').toLowerCase().trim();
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) return 'jpeg';
  if (bytes.length >= 12 && hasAscii(bytes, 4, 'ftyp')) {
    const brands = [String.fromCharCode(...bytes.slice(8, 12))];
    const boxSize = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    const limit = Math.min(bytes.length, boxSize >= 16 && boxSize <= bytes.length ? boxSize : bytes.length);
    for (let at = 16; at + 4 <= limit; at += 4) brands.push(String.fromCharCode(...bytes.slice(at, at + 4)));
    if (brands.some(brand => HEIC_BRANDS.has(brand))) return 'heic';
  }
  if (ext === 'heic' || ext === 'heif' || mime === 'image/heic' || mime === 'image/heif') return 'heic';
  if (hasAscii(bytes, 0, '\x89PNG')) return 'png';
  if (hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP')) return 'webp';
  if (hasAscii(bytes, 0, 'GIF87a') || hasAscii(bytes, 0, 'GIF89a')) return 'gif';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4D) return 'bmp';
  if (mime.startsWith('video/') || VIDEO_EXTS.has(ext)) return 'video';
  return 'other';
}

function scanJpeg(bytes) {
  let tiffStart = -1;
  let tiffEnd = -1;
  let hasMpf = false;
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xFF) break;
    while (pos < bytes.length && bytes[pos] === 0xFF) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    if (marker === 0xD8 || marker === 0xD9 || (marker >= 0xD0 && marker <= 0xD7)) continue;
    if (pos + 2 > bytes.length) break;
    const length = (bytes[pos] << 8) | bytes[pos + 1];
    if (length < 2 || pos + length > bytes.length) break;
    const start = pos + 2;
    const end = pos + length;
    if (marker === 0xE1 && end - start >= 6 && hasAscii(bytes, start, 'Exif\0\0')) {
      tiffStart = start + 6;
      tiffEnd = end;
    }
    if (marker === 0xE2 && end - start >= 4 && hasAscii(bytes, start, 'MPF\0')) hasMpf = true;
    if (marker === 0xDA) break;
    pos = end;
  }
  return { tiffStart, tiffEnd, hasMpf };
}

function decodeText(bytes) {
  if (!bytes || !bytes.length) return '';
  let end = bytes.length;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) { end = i; break; }
  if (typeof TextDecoder !== 'undefined') {
    try { return new TextDecoder('utf-8').decode(bytes.subarray(0, end)).trim(); } catch { /* fall through */ }
  }
  let text = '';
  for (let i = 0; i < end; i++) text += String.fromCharCode(bytes[i]);
  return text.trim();
}

function decodeUserComment(bytes, little) {
  if (!bytes || bytes.length <= 8) return '';
  const charset = String.fromCharCode(...bytes.subarray(0, 8));
  const body = bytes.subarray(8);
  if (charset === 'UNICODE\0') {
    if (typeof TextDecoder !== 'undefined') {
      try { return new TextDecoder(little ? 'utf-16le' : 'utf-16be').decode(body).replace(/\0+$/, '').trim(); } catch { /* fall through */ }
    }
  }
  return decodeText(body);
}

function makeReader(bytes, start, end) {
  if (end - start < 8) return null;
  const bom = String.fromCharCode(bytes[start], bytes[start + 1]);
  let little;
  if (bom === 'II') little = true;
  else if (bom === 'MM') little = false;
  else return null;
  const u16 = at => {
    if (at < start || at + 2 > end) throw new RangeError('out of bounds');
    return little ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
  };
  const i32 = at => {
    if (at < start || at + 4 > end) throw new RangeError('out of bounds');
    const raw = little
      ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
      : (((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0);
    return little ? raw | 0 : (raw & 0x80000000 ? raw - 0x100000000 : raw);
  };
  const u32 = at => i32(at) >>> 0;
  return { bytes, little, u16, i32, u32, start, end };
}

function readValue(reader, type, count, at, total) {
  const { bytes } = reader;
  if (type === 2) return decodeText(bytes.subarray(at, at + total));
  if (type === 7 || type === 1 || type === 6) return bytes.slice(at, at + total);
  if (type === 3 || type === 8 || type === 4 || type === 9) {
    const signed = type === 8 || type === 9;
    const size = TYPE_SIZE[type];
    const values = [];
    for (let i = 0; i < count; i++) {
      const pos = at + i * size;
      if (size === 2) {
        const raw = reader.u16(pos);
        values.push(signed && raw >= 0x8000 ? raw - 0x10000 : raw);
      } else values.push(signed ? reader.i32(pos) : reader.u32(pos));
    }
    return count === 1 ? values[0] : values;
  }
  if (type === 5 || type === 10) {
    const pairs = [];
    for (let i = 0; i < count; i++) {
      const pos = at + i * 8;
      pairs.push({ num: type === 5 ? reader.u32(pos) : reader.i32(pos), den: type === 5 ? reader.u32(pos + 4) : reader.i32(pos + 4) });
    }
    return pairs;
  }
  return null;
}

function readIfd(reader, relOffset, tagNames, visited) {
  if (!Number.isInteger(relOffset) || relOffset < 8 || visited.has(relOffset)) return null;
  if (relOffset > reader.end - reader.start - 2) return null;
  visited.add(relOffset);
  try {
    const at = reader.start + relOffset;
    const count = reader.u16(at);
    const nextAt = at + 2 + count * 12;
    if (nextAt + 4 > reader.end) return null;
    const tags = {};
    let entryCount = 0;
    for (let i = 0; i < count; i++) {
      const entry = at + 2 + i * 12;
      const tag = reader.u16(entry);
      const type = reader.u16(entry + 2);
      const n = reader.u32(entry + 4);
      const size = TYPE_SIZE[type];
      if (!size || n > 65536) continue;
      const total = size === 1 ? n : n * size;
      if (!Number.isFinite(total) || total > reader.end - reader.start) continue;
      let valueAt;
      if (total <= 4) valueAt = entry + 8;
      else {
        const rel = reader.u32(entry + 8);
        if (rel < 8 || rel > reader.end - reader.start - total) continue;
        valueAt = reader.start + rel;
      }
      let value = readValue(reader, type, n, valueAt, total);
      if (value === null || value === undefined) continue;
      if (tag === 0x9286 && value instanceof Uint8Array) value = decodeUserComment(value, reader.little);
      entryCount++;
      const name = tagNames[tag];
      if (name) tags[name] = value;
    }
    return { tags, entryCount, nextOffset: reader.u32(nextAt) };
  } catch {
    return null;
  }
}

function parseTiff(bytes, start, end) {
  const reader = makeReader(bytes, start, end);
  if (!reader || reader.u16(start + 2) !== 42) return { ifd0: {}, exif: {}, gps: null, hasRawGpsTags: false };
  const visited = new Set();
  let ifd0;
  try { ifd0 = readIfd(reader, reader.u32(start + 4), IFD0_TAGS, visited); } catch { return { ifd0: {}, exif: {}, gps: null, hasRawGpsTags: false }; }
  if (!ifd0) return { ifd0: {}, exif: {}, gps: null, hasRawGpsTags: false };
  const exifPtr = typeof ifd0.tags.exifPointer === 'number' ? ifd0.tags.exifPointer : null;
  const gpsPtr = typeof ifd0.tags.gpsPointer === 'number' ? ifd0.tags.gpsPointer : null;
  const exif = exifPtr !== null ? (readIfd(reader, exifPtr, EXIF_TAGS, visited)?.tags ?? {}) : {};
  const gpsIfd = gpsPtr !== null ? readIfd(reader, gpsPtr, GPS_TAGS, visited) : null;
  return { ifd0: ifd0.tags, exif, gps: gpsIfd?.tags ?? null, hasRawGpsTags: (gpsIfd?.entryCount ?? 0) > 0 };
}

function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asOrientation(value) {
  return Number.isInteger(value) && value >= 1 && value <= 8 ? value : 1;
}

function readDegrees(pairs, maxDeg) {
  if (!Array.isArray(pairs) || pairs.length !== 3) return null;
  const parts = [];
  for (const pair of pairs) {
    if (!pair || !Number.isFinite(pair.num) || !Number.isFinite(pair.den) || pair.den <= 0) return null;
    parts.push(pair.num / pair.den);
  }
  const [deg, min, sec] = parts;
  if (!parts.every(Number.isFinite)) return null;
  if (deg < 0 || deg > maxDeg || min < 0 || min >= 60 || sec < 0 || sec >= 60) return null;
  const total = deg + min / 60 + sec / 3600;
  return Number.isFinite(total) ? total : null;
}

function evaluateLocation(gps, hasRawGpsTags) {
  if (!gps) return { location: null, locationRejectedReason: null, hasRawGpsTags };
  const latRef = asText(gps.latRef)?.toUpperCase();
  const lonRef = asText(gps.lonRef)?.toUpperCase();
  if (!latRef || !lonRef || (latRef !== 'N' && latRef !== 'S') || (lonRef !== 'E' && lonRef !== 'W')) {
    return { location: null, locationRejectedReason: 'PARTIAL_GPS_IFD', hasRawGpsTags };
  }
  const lat = readDegrees(gps.lat, 90);
  const lon = readDegrees(gps.lon, 180);
  if (lat === null || lon === null) {
    return { location: null, locationRejectedReason: 'PARTIAL_GPS_IFD', hasRawGpsTags };
  }
  const signedLat = latRef === 'S' ? -lat : lat;
  const signedLon = lonRef === 'W' ? -lon : lon;
  if (Math.abs(signedLat) < 0.0001 && Math.abs(signedLon) < 0.0001) {
    return { location: null, locationRejectedReason: 'ZERO_COORDINATE', hasRawGpsTags };
  }
  if (signedLat < 33.0 || signedLat > 38.9 || signedLon < 124.5 || signedLon > 132.0) {
    return { location: null, locationRejectedReason: 'OUT_OF_KOREA_BOUNDS', hasRawGpsTags };
  }
  return { location: { lat: signedLat, lon: signedLon, source: 'exif' }, locationRejectedReason: null, hasRawGpsTags };
}

function parseCameraDate(text) {
  const match = /^(\d{4})([:-])(\d{2})([:-])(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text || '');
  if (!match) return null;
  const [, y, , mo, , d, h, mi, s] = match;
  const year = Number(y), month = Number(mo), day = Number(d);
  const hour = Number(h), minute = Number(mi), second = Number(s);
  if (hour > 23 || minute > 59 || second > 59 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(year, month - 1, day, hour, minute, second);
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) return null;
  return { year, month, day, hour, minute, second, timestampMs: probe.getTime() };
}

const pad = n => String(n).padStart(2, '0');

function evaluateDatetime(exif, ifd0, options) {
  const original = asText(exif.datetimeOriginal);
  if (!original) return { datetime: null, datetimeRejectedReason: 'NO_DATETIME_ORIGINAL' };
  const software = asText(ifd0.software) || '';
  const comment = asText(exif.userComment) || '';
  const fileName = String(options.fileName || '');
  const haystack = `${software}\n${comment}\n${fileName}`.toLowerCase();
  if (EDIT_PATTERNS.some(pattern => haystack.includes(pattern))) {
    return { datetime: null, datetimeRejectedReason: 'EDITED_OR_SCREENSHOT' };
  }
  const parsed = parseCameraDate(original);
  if (!parsed) return { datetime: null, datetimeRejectedReason: 'INVALID_DATETIME' };
  const make = asText(ifd0.make) || '';
  const model = asText(ifd0.model) || '';
  if (!make && !model && !/^SafetyReport_.*_CAMERA/i.test(fileName)) {
    return { datetime: null, datetimeRejectedReason: 'NO_CAMERA_PROVENANCE' };
  }
  if (parsed.year < 2000) return { datetime: null, datetimeRejectedReason: 'INVALID_YEAR' };
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (parsed.timestampMs > nowMs + 5 * 60 * 1000) {
    return { datetime: null, datetimeRejectedReason: 'FUTURE_DATETIME' };
  }
  const { year, month, day, hour, minute, second, timestampMs } = parsed;
  return {
    datetime: {
      year, month, day, hour, minute, second,
      isoLocal: `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`,
      dateDots: `${year}. ${pad(month)}. ${pad(day)}.`,
      hh: pad(hour),
      mm: pad(minute),
      timestampMs,
      source: 'exif',
    },
    datetimeRejectedReason: null,
  };
}

export function parseExif(input, options = {}) {
  const bytes = toBytes(input);
  const fileName = String(options.fileName || '');
  const mimeType = String(options.mimeType || '');
  try {
    const format = detectFormat(bytes, fileName, mimeType);
    if (format !== 'jpeg' && format !== 'mpo') {
      return {
        format, supported: format === 'png' || format === 'webp' || format === 'gif' || format === 'bmp',
        orientation: 1, make: null, model: null, software: null,
        datetime: null, datetimeRejectedReason: null,
        location: null, locationRejectedReason: null, hasRawGpsTags: false,
      };
    }
    const { tiffStart, tiffEnd, hasMpf } = scanJpeg(bytes);
    const finalFormat = hasMpf || extOf(fileName) === 'mpo' ? 'mpo' : 'jpeg';
    const parsed = tiffStart >= 0 && tiffEnd > tiffStart
      ? parseTiff(bytes, tiffStart, tiffEnd)
      : { ifd0: {}, exif: {}, gps: null, hasRawGpsTags: false };
    const { ifd0, exif, gps, hasRawGpsTags } = parsed;
    const datetimeResult = evaluateDatetime(exif, ifd0, options);
    const locationResult = evaluateLocation(gps, hasRawGpsTags);
    return {
      format: finalFormat,
      supported: true,
      orientation: asOrientation(ifd0.orientation),
      make: asText(ifd0.make),
      model: asText(ifd0.model),
      software: asText(ifd0.software),
      ...datetimeResult,
      ...locationResult,
    };
  } catch {
    return {
      format: 'other', supported: false, orientation: 1,
      make: null, model: null, software: null,
      datetime: null, datetimeRejectedReason: null,
      location: null, locationRejectedReason: null, hasRawGpsTags: false,
    };
  }
}
