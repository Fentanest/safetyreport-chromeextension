// 첨부된 사진을 한 장씩 읽어 촬영 시각과 위치를 뽑아내는 순수 분석 인터페이스입니다.
import { parseExif } from './exifParser.js';

const READ_LIMIT = 262144;

export async function analyzeFiles(files, options = {}) {
  const list = Array.isArray(files) ? files : [];
  const perFileResults = [];
  const attachOnlyFiles = [];
  let datetime = null;
  let location = null;

  for (let index = 0; index < list.length; index++) {
    const file = list[index];
    let parsed;
    try {
      const buf = file.slice
        ? await file.slice(0, READ_LIMIT).arrayBuffer()
        : await file.arrayBuffer();
      parsed = parseExif(buf, { fileName: file.name, mimeType: file.type, nowMs: options.nowMs });
    } catch {
      parsed = parseExif(new ArrayBuffer(0), { fileName: file?.name, mimeType: file?.type, nowMs: options.nowMs });
    }
    perFileResults.push({ index, name: file.name, ...parsed });
    if (parsed.supported === false) {
      attachOnlyFiles.push({
        index,
        name: file.name,
        format: parsed.format,
        reason: parsed.format === 'heic' ? 'UNSUPPORTED_IMAGE_FORMAT'
          : (parsed.format === 'video' ? 'VIDEO_ATTACH_ONLY' : 'UNSUPPORTED_FORMAT'),
      });
    }
    if (parsed.datetime && (datetime === null || parsed.datetime.timestampMs < datetime.timestampMs)) {
      datetime = { ...parsed.datetime, fileIndex: index, fileName: file.name };
    }
    if (!location && parsed.location) {
      location = { ...parsed.location, fileIndex: index, fileName: file.name };
    }
  }

  return {
    schemaVersion: 1,
    files: perFileResults,
    datetime,
    location,
    plateCandidates: [],
    cutCandidates: [],
    attachOnlyFiles,
  };
}
