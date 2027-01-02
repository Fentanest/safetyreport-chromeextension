import { build } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readVersion } from './version.mjs';

const version = await readVersion();
const url = (process.env.SR_SUPABASE_URL || '').replace(/\/+$/, '');
const key = process.env.SR_SUPABASE_PUBLISHABLE_KEY || '';
// 커뮤니티 서버(예: *.supabase.co, https://supabase.worklazy.net)는 경로 없는 https 주소만 받는다.
if ((url || key) && (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/.test(url) || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))) {
  throw new Error('Set both SR_SUPABASE_URL (https origin, no path) and SR_SUPABASE_PUBLISHABLE_KEY to the community server public values.');
}
const out = resolve('build');
await rm(out, { recursive: true, force: true });
await mkdir(resolve(out, 'icons'), { recursive: true });
await mkdir(resolve(out, 'assets'), { recursive: true });
await mkdir(resolve(out, 'ort'), { recursive: true });
await mkdir(resolve(out, 'models'), { recursive: true });
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
const REQUIRED_PERMISSIONS = ['storage', 'identity', 'clipboardWrite'];
if (!Array.isArray(manifest.permissions)
  || manifest.permissions.length !== REQUIRED_PERMISSIONS.length
  || manifest.permissions.some((value, index) => value !== REQUIRED_PERMISSIONS[index])) {
  throw new Error(`manifest.json permissions must stay exactly: ${REQUIRED_PERMISSIONS.join(', ')}`);
}
for (const key of [
  'host_permissions',
  'optional_permissions',
  'optional_host_permissions',
  'externally_connectable',
  'cross_origin_embedder_policy',
  'cross_origin_opener_policy',
]) {
  if (manifest[key] !== undefined) throw new Error(`manifest.json must not declare ${key}`);
}
manifest.version = version;
manifest.host_permissions = url ? [`${url}/*`] : [];
// 셀프호스트(PC) 경로가 없으므로 alarms·알림·임의 서버 host 권한을 만들지 않는다(1.3.0).
manifest.permissions = ['storage', 'identity', 'clipboardWrite'];
manifest.content_security_policy = { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';" };
delete manifest.optional_permissions;
delete manifest.optional_host_permissions;
manifest.background = { service_worker: 'background.js', type: 'module' };
await writeFile(resolve(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
for (const file of ['popup.html','popup.css','popup.js','options.html','options.css','options.js',
  'content.js','content.css','shared-ui.js','relay.html','infer.html',
  'ui-tokens.css','ui-components.css','icon.png']) {
  await copyFile(file, resolve(out, file));
}
for (const file of ['icon16.png','icon32.png','icon48.png','icon128.png']) await copyFile(`icons/${file}`, resolve(out, 'icons', file));
await copyFile('assets/kakao_login_kr_medium.svg', resolve(out, 'assets', 'kakao_login_kr_medium.svg'));
// ORT 웹 런타임은 스레드 SIMD 두 파일만 복사한다(WebGPU·jsep·asyncify·jspi·map 금지).
for (const file of ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']) {
  await copyFile(resolve('node_modules', 'onnxruntime-web', 'dist', file), resolve(out, 'ort', file));
}
for (const file of ['plate_det_r6_fp32.onnx', 'plate_rec_hd_v8_fp32.onnx', 'moto_rec_v6_fp32.onnx', 'moto_config.json',
  'osd_det_v4_fp32.onnx', 'osd_rec_v3_fp32.onnx', 'osd_config.json']) {
  await copyFile(resolve('models', file), resolve(out, 'models', file));
}
await build({ entryPoints: ['src/background.js'], bundle: true, format: 'esm', platform: 'browser',
  target: 'chrome120', outfile: resolve(out, 'background.js'), legalComments: 'none',
  define: { __SUPABASE_URL__: JSON.stringify(url), __SUPABASE_KEY__: JSON.stringify(key) } });
await build({
  entryPoints: ['src/infer.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  outfile: resolve(out, 'infer.js'),
  legalComments: 'none',
  conditions: ['onnxruntime-web-use-extern-wasm'],
});
await build({
  entryPoints: ['autofill-ui.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  outfile: resolve(out, 'autofill-ui.js'),
  legalComments: 'none',
});
await build({
  entryPoints: ['src/pageBridgeEntry.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  outfile: resolve(out, 'page-bridge.js'),
  legalComments: 'none',
});
await build({
  entryPoints: ['src/relay.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  outfile: resolve(out, 'relay.js'),
  legalComments: 'none',
});
console.log(`Extension built: ${out} (${url ? 'configured' : 'unconfigured; set public build variables before release'})`);
