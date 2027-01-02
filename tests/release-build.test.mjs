import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readVersion } from '../scripts/version.mjs';

test('release workflow: store submission requires the release job and its existing-tag guard to succeed', async () => {
  const workflow = await readFile('.github/workflows/build.yml', 'utf8');
  const job = name => workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][\\w-]*:|$(?![\\s\\S]))`, 'm'))?.[1];
  const publish = job('cws-publish');
  const needs = publish.match(/^    needs: (.+)$/m)?.[1].replace(/[\[\],]/g, ' ').split(/\s+/).filter(Boolean);
  assert.ok(needs?.includes('release'), 'CWS must wait for the existing-tag check in release');
  assert.ok(needs.includes('build'), 'the tested build artifact remains a direct dependency');
  assert.doesNotMatch(publish, /always\(\)|!cancelled\(\)|continue-on-error:/);
  const release = job('release');
  const guard = release.match(/- name: Prevent releasing different code under an existing tag[\s\S]*?run: \|\n([\s\S]*?)(?=\n      - name:)/)?.[1];
  assert.ok(guard, 'the release must retain its tag-conflict check');
  assert.doesNotMatch(release, /continue-on-error:/);
  for (const [exists, commit, succeeds] of [[false, 'other', true], [true, 'selected', true], [true, 'other', false]]) {
    // Run the actual guard with a local git stub; no tags, commits or releases are written.
    const script = `git() { if [[ "$1" == show-ref ]]; then return ${exists ? 0 : 1}; fi; echo ${commit}; }\n${guard}`;
    const run = () => execFileSync('bash', ['-e', '-c', script], {
      env: { ...process.env, RELEASE_TAG: 'v1.2.0', GITHUB_SHA: 'selected' }, stdio: 'pipe',
    });
    if (succeeds) assert.doesNotThrow(run);
    else assert.throws(run, /이 버전 태그는 다른 커밋에 사용되었습니다/);
  }
});

test('release version accepts product versions and rejects invalid Chrome/tag values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-version-'));
  const path = join(dir, 'VERSION');
  try {
    for (const version of ['1.1.0', '3.0.0.0', '0.0.1', '65535.65535.65535.65535']) {
      await writeFile(path, ` ${version}\n`);
      assert.equal(await readVersion(path), version);
    }
    for (const version of ['', '1.2', '1.2.3.4.5', '01.2.3', '1.2.3-dev', '65536.1.1', '0.0.0', '0.0.0.0', '1.2.3\ntag=other']) {
      await writeFile(path, version);
      await assert.rejects(readVersion(path), /VERSION must contain/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('release build follows VERSION, includes cloud config, and replaces ZIP without stale files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sr-release-build-'));
  const run = script => execFileSync(process.execPath, [`scripts/${script}.mjs`], {
    cwd: dir,
    env: { ...process.env, SR_SUPABASE_URL: 'https://supabase.release-fixture.example', SR_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_release_fixture' },
    stdio: 'pipe',
  });
  try {
    const sourceManifest = JSON.parse(await readFile('manifest.json', 'utf8'));
    assert.deepEqual(sourceManifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    for (const key of [
      'host_permissions',
      'optional_permissions',
      'optional_host_permissions',
      'externally_connectable',
      'cross_origin_embedder_policy',
      'cross_origin_opener_policy',
    ]) {
      assert.equal(sourceManifest[key], undefined, `source manifest.json must not declare ${key}`);
    }
    const files = (await readdir('.')).filter(name => /\.(json|js|css|html|png)$/.test(name));
    for (const path of [...files, 'src', 'scripts', 'icons', 'assets', 'contracts', 'models']) {
      await cp(path, join(dir, path), { recursive: true });
    }
    await symlink(resolve('node_modules'), join(dir, 'node_modules'), 'dir');
    await writeFile(join(dir, 'VERSION'), '9.8.7.6\n');
    run('build');
    const manifest = JSON.parse(await readFile(join(dir, 'build/manifest.json'), 'utf8'));
    assert.equal(manifest.version, '9.8.7.6');
    assert.deepEqual(manifest.host_permissions, ['https://supabase.release-fixture.example/*']);
    // 1.3.0: no PC (selfhost) permissions — not even optional ones.
    assert.deepEqual(manifest.permissions, ['storage', 'identity', 'clipboardWrite']);
    for (const key of ['optional_permissions', 'optional_host_permissions']) assert.equal(manifest[key], undefined, key);
    const bundle = await readFile(join(dir, 'build/background.js'), 'utf8');
    assert.ok(bundle.includes('https://supabase.release-fixture.example'));
    assert.ok(bundle.includes('sb_publishable_release_fixture'));
    await writeFile(join(dir, 'build/obsolete.txt'), 'previous build file');
    run('package');
    await rm(join(dir, 'build/obsolete.txt'));
    run('package');
    const zip = join(dir, 'artifacts/safetyreport-extension-9.8.7.6.zip');
    const entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter(name => name && !name.endsWith('/'));
    assert.ok(entries.includes('manifest.json'));
    assert.ok(entries.includes('background.js'));
    assert.ok(!entries.includes('obsolete.txt'));
    assert.ok(!entries.some(name => name.startsWith('build/') || name.startsWith('node_modules/')));
    const packaged = JSON.parse(execFileSync('unzip', ['-p', zip, 'manifest.json'], { encoding: 'utf8' }));
    assert.equal(packaged.version, '9.8.7.6');
    assert.deepEqual(packaged.permissions, ['storage', 'identity', 'clipboardWrite']);
    assert.deepEqual(packaged.host_permissions, ['https://supabase.release-fixture.example/*']);
    assert.equal(packaged.optional_permissions, undefined); assert.equal(packaged.optional_host_permissions, undefined);
    assert.equal(packaged.minimum_chrome_version, '111');
    const sites = ['http://www.safetyreport.go.kr/*', 'https://www.safetyreport.go.kr/*', 'http://safetyreport.go.kr/*', 'https://safetyreport.go.kr/*'];
    assert.equal(packaged.content_security_policy.extension_pages, "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';");
    assert.deepEqual(packaged.content_scripts[0], {
      matches: sites,
      js: ['shared-ui.js', 'autofill-ui.js', 'content.js'],
      css: ['content.css'],
      run_at: 'document_idle',
      all_frames: false,
    });
    assert.deepEqual(packaged.content_scripts[1], {
      matches: sites,
      js: ['page-bridge.js'],
      run_at: 'document_idle',
      world: 'MAIN',
      all_frames: false,
    });
    assert.deepEqual(packaged.web_accessible_resources[0], {
      resources: ['ui-tokens.css', 'ui-components.css'],
      matches: sites,
    });
    assert.deepEqual(packaged.web_accessible_resources[1], {
      resources: [
        'infer.html',
        'infer.js',
        'ort/ort-wasm-simd-threaded.wasm',
        'ort/ort-wasm-simd-threaded.mjs',
        'models/plate_det_r6_fp32.onnx',
        'models/plate_rec_hd_v8_fp32.onnx',
        'models/moto_rec_v6_fp32.onnx',
        'models/moto_config.json',
        'models/osd_det_v4_fp32.onnx',
        'models/osd_rec_v3_fp32.onnx',
        'models/osd_config.json',
      ],
      matches: sites,
      use_dynamic_url: true,
    });
    assert.equal(packaged.web_accessible_resources.length, 3);
    assert.deepEqual(packaged.web_accessible_resources[2], {
      resources: ['relay.html', 'relay.js'],
      matches: [
        'https://safemap.worklazy.net/*',
        'https://safemap-dev.worklazy.net/*',
        'http://localhost:*/*',
        'http://127.0.0.1:*/*',
      ],
    });
    assert.equal(
      packaged.web_accessible_resources[2].matches.some(pattern => pattern.includes('safetyreport.go.kr')),
      false,
    );
    assert.equal(Object.hasOwn(packaged.web_accessible_resources[2], 'use_dynamic_url'), false);
    for (const name of [
      'autofill-ui.js',
      'page-bridge.js',
      'relay.html',
      'relay.js',
      'infer.html',
      'infer.js',
      'ort/ort-wasm-simd-threaded.wasm',
      'ort/ort-wasm-simd-threaded.mjs',
      'models/plate_det_r6_fp32.onnx',
      'models/plate_rec_hd_v8_fp32.onnx',
      'models/moto_rec_v6_fp32.onnx',
      'models/moto_config.json',
      'models/osd_det_v4_fp32.onnx',
      'models/osd_rec_v3_fp32.onnx',
      'models/osd_config.json',
    ]) {
      assert.ok(entries.includes(name), `missing ${name}`);
    }
    const pageBridgeBundle = await readFile(join(dir, 'build/page-bridge.js'), 'utf8');
    for (const token of ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'fetch(']) {
      assert.equal(pageBridgeBundle.includes(token), false, `page-bridge.js must not contain ${token}`);
    }
    assert.doesNotMatch(pageBridgeBundle, /\bnew\s+(?:[\w$.]+\.)?XMLHttpRequest\b/, 'page-bridge.js must not construct an XMLHttpRequest');
    assert.doesNotMatch(pageBridgeBundle, /\bnew\s+XHR\b/, 'page-bridge.js must not construct an XHR instance');
    assert.doesNotMatch(pageBridgeBundle, /\bsendBeacon\b/, 'page-bridge.js must not use sendBeacon');
    assert.doesNotMatch(pageBridgeBundle, /\bWebSocket\b/, 'page-bridge.js must not use WebSocket');
    assert.doesNotMatch(pageBridgeBundle, /\bEventSource\b/, 'page-bridge.js must not use EventSource');
    const xhrReferences = pageBridgeBundle.match(/\bXMLHttpRequest\b/g) || [];
    assert.equal(xhrReferences.length, 1, 'page-bridge.js must reference XMLHttpRequest only once to observe the portal submit XHR');
    const observationReferences = pageBridgeBundle.match(/\bvar XHR = win\.XMLHttpRequest;/g) || [];
    assert.equal(observationReferences.length, 1, 'page-bridge.js must reference XMLHttpRequest only through the var XHR = win.XMLHttpRequest; prototype observer');
    assert.doesNotMatch(pageBridgeBundle, /setTimeout\(\s*[^,)]*,\s*150\s*\)/);
    const relayBundle = await readFile(join(dir, 'build/relay.js'), 'utf8');
    for (const origin of [
      'https://safemap.worklazy.net',
      'https://safemap-dev.worklazy.net',
    ]) {
      assert.ok(relayBundle.includes(origin), `relay.js must include ${origin}`);
    }
    assert.ok(relayBundle.includes('localhost') && relayBundle.includes('127\\.0\\.0\\.1'), 'relay.js must allow localhost and 127.0.0.1');
    assert.equal(relayBundle.includes('safetyreport.go.kr'), false, 'relay.js must not include safetyreport.go.kr');
    const relayHtml = await readFile(join(dir, 'build/relay.html'), 'utf8');
    assert.match(relayHtml, /<script src="relay\.js"><\/script>/);
    assert.equal(execFileSync('unzip', ['-p', zip, 'relay.html'], { encoding: 'utf8' }), relayHtml);
    assert.equal(execFileSync('unzip', ['-p', zip, 'relay.js'], { encoding: 'utf8' }), relayBundle);
    assert.equal(execFileSync('unzip', ['-p', zip, 'page-bridge.js'], { encoding: 'utf8' }), pageBridgeBundle);
    assert.deepEqual(entries.filter(e => e.startsWith('models/')).sort(), [
      'models/moto_config.json',
      'models/moto_rec_v6_fp32.onnx',
      'models/osd_config.json',
      'models/osd_det_v4_fp32.onnx',
      'models/osd_rec_v3_fp32.onnx',
      'models/plate_det_r6_fp32.onnx',
      'models/plate_rec_hd_v8_fp32.onnx',
    ]);
    for (const name of entries) {
      for (const forbidden of ['jsep', 'webgpu', 'asyncify', 'jspi', '.map']) {
        assert.equal(name.includes(forbidden), false, `forbidden build artifact in ZIP: ${name} (${forbidden})`);
      }
    }
    const inferBundle = await readFile(join(dir, 'build/infer.js'), 'utf8');
    for (const token of ['chrome.', 'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'XMLHttpRequest']) {
      assert.equal(inferBundle.includes(token), false, `infer.js must not contain ${token}`);
    }
    if (inferBundle.includes('fetch(')) {
      assert.ok(inferBundle.includes('EXTERNAL_NETWORK_BLOCKED'), 'infer.js fetch must keep the external network block guard');
      assert.ok(inferBundle.includes('chrome-extension:'), 'infer.js fetch must keep the extension-origin guard');
    }
    // v1.4.0: 4종 공식 아이콘 세트 + 루트 사본이 ZIP에 모두 들어가고 매니페스트에 32px가 등록된다.
    for (const name of ['icon.png', 'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png']) {
      assert.ok(entries.includes(name), `missing ${name}`);
    }
    assert.equal(packaged.icons['16'], 'icons/icon16.png');
    assert.equal(packaged.icons['32'], 'icons/icon32.png');
    assert.equal(packaged.icons['48'], 'icons/icon48.png');
    assert.equal(packaged.icons['128'], 'icons/icon128.png');
    assert.equal(packaged.action.default_icon['32'], 'icons/icon32.png');
    assert.ok(!JSON.stringify(packaged).includes('alarms') && !JSON.stringify(packaged).includes('notifications'));
    assert.ok(!bundle.includes('chrome.alarms') && !bundle.includes('chrome.notifications'), 'the bundle has no PC alarm or notification path');
    const content = await readFile('content.js','utf8');
    assert.equal(await readFile(join(dir,'build/content.js'),'utf8'),content);
    assert.equal(execFileSync('unzip',['-p',zip,'content.js'],{encoding:'utf8'}),content);
    assert.doesNotMatch(content,/window\.state|window\.transitions|window\.root/);
    await writeFile(join(dir, 'VERSION'), '9.8.8\n');
    assert.throws(() => run('package'), /Built version differs from VERSION/);
    await writeFile(join(dir, 'VERSION'), '9.8.7.6\n');
    const unconfigured = { ...process.env, SR_SUPABASE_URL: '', SR_SUPABASE_PUBLISHABLE_KEY: '' };
    execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, env: unconfigured, stdio: 'pipe' });
    assert.throws(() => run('package'), /A configured build is required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
