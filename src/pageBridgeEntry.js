import portalBridgeCore from '../contracts/direct-report-v1/portal-bridge/portal-bridge-core.js';

export const CHANNEL = 'sr-autofill-bridge-v1';

function decodeBase64ToBytes(win, base64) {
  const decoder = win && typeof win.atob === 'function' ? win.atob.bind(win) : atob;
  const binary = decoder(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function normalizeIncomingFiles(win, files) {
  if (!Array.isArray(files)) return files;
  const FileCtor = win && typeof win.File === 'function' ? win.File : File;
  return files.map(item => {
    if (!item || typeof item !== 'object') return item;
    if (typeof item.slice === 'function' || (typeof FileCtor === 'function' && item instanceof FileCtor)) {
      return item;
    }
    if (typeof item.dataBase64 === 'string' && typeof FileCtor === 'function') {
      const bytes = decodeBase64ToBytes(win, item.dataBase64);
      const lastModified = Number.isFinite(Number(item.lastModifiedMs))
        ? Number(item.lastModifiedMs)
        : (Number.isFinite(Number(item.lastModified)) ? Number(item.lastModified) : Date.now());
      return new FileCtor([bytes], String(item.name || 'file'), {
        type: String(item.type || ''),
        lastModified,
      });
    }
    return item;
  });
}

export function installPageBridge(win = globalThis.window, options = {}) {
  if (!win || win.__srAutofillBridgeV1Active) return false;
  win.__srAutofillBridgeV1Active = true;

  const coreApi = portalBridgeCore && typeof portalBridgeCore.createPortalBridgeCore === 'function'
    ? portalBridgeCore
    : win.__srPortalBridgeCore;
  if (!coreApi || typeof coreApi.createPortalBridgeCore !== 'function') {
    win.__srAutofillBridgeV1Active = false;
    return false;
  }

  const core = coreApi.createPortalBridgeCore(win, options);

  core.onEvent(evt => {
    try {
      const origin = win.location && win.location.origin ? win.location.origin : '*';
      win.postMessage({ channel: CHANNEL, dir: 'event-from-main', ...evt }, origin);
    } catch {
      // Ignore postMessage failures when the page is tearing down.
    }
  });

  win.addEventListener('message', event => {
    if (event.source !== win) return;
    if (event.origin !== win.location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== 'to-main') return;
    const requestId = data.requestId;
    const respond = payload => {
      win.postMessage({ channel: CHANNEL, dir: 'from-main', requestId, ...payload }, win.location.origin);
    };
    Promise.resolve().then(async () => {
      try {
        let payload = data;
        if (data.command === 'INJECT_FILES') {
          payload = { ...data, files: normalizeIncomingFiles(win, data.files) };
        }
        const result = await core.handleCommand(data.command, payload);
        respond(result && typeof result === 'object' ? result : { ok: false, errorCode: 'BRIDGE_ERROR' });
      } catch {
        respond({ ok: false, errorCode: 'BRIDGE_ERROR' });
      }
    });
  });

  return true;
}

if (typeof window !== 'undefined') installPageBridge(window);
