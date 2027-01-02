import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const runner = resolve(root, 'scripts/run_tests_no_skip.mjs');
const drift = resolve(root, 'scripts/check_contracts_drift.mjs');
const contractsSource = resolve(root, 'contracts/my-reports');

const run = (script, args = [], env = {}) => spawnSync(process.execPath, [script, ...args], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env, ...env },
});

test('zero-skip runner rejects skip, todo, empty and failing fixtures and accepts a passing fixture', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'sr-runner-fixture-'));
  try {
    const cases = {
      pass: { name: 'pass.test.mjs', body: "import test from 'node:test'; import assert from 'node:assert/strict'; test('pass', () => assert.equal(1, 1));\n" },
      nested: null,
      skip: { name: 'skip.test.mjs', body: "import test from 'node:test'; test('skip', { skip: true }, () => {});\n" },
      skipString: { name: 'skip-string.test.mjs', body: "import test from 'node:test'; test('skip string', { skip: 'reason' }, () => {});\n" },
      skipMethod: { name: 'skip-method.test.mjs', body: "import test from 'node:test'; test('skip method', t => { t.skip('reason'); });\n" },
      todo: { name: 'todo.test.mjs', body: "import test from 'node:test'; test('todo', { todo: true }, () => {});\n" },
      todoString: { name: 'todo-string.test.mjs', body: "import test from 'node:test'; test('todo string', { todo: 'reason' }, () => {});\n" },
      empty: { name: 'empty.test.mjs', body: "// no tests in this file\n" },
      fail: { name: 'fail.test.mjs', body: "import test from 'node:test'; import assert from 'node:assert/strict'; test('fail', () => assert.equal(1, 2));\n" },
    };
    for (const [key, entry] of Object.entries(cases)) {
      if (!entry) continue;
      const dir = join(workspace, key);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, entry.name), entry.body);
    }
    // Passing fixture with a nested subdirectory proves recursive discovery.
    const nestedDir = join(workspace, 'nested', 'deep');
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, 'nested.test.mjs'),
      "import test from 'node:test'; test('nested pass', () => {});\n");

    const passing = run(runner, ['--dir', join(workspace, 'pass')]);
    assert.equal(passing.status, 0, passing.stderr || passing.stdout);
    assert.match(passing.stdout, /files: 1/);
    assert.match(passing.stdout, /pass: 1/);
    assert.match(passing.stdout, /skipped: 0/);

    const nested = run(runner, ['--dir', join(workspace, 'nested')]);
    assert.equal(nested.status, 0, nested.stderr || nested.stdout);
    assert.match(nested.stdout, /files: 1/);

    for (const key of ['skip', 'skipString', 'skipMethod', 'todo', 'todoString', 'empty', 'fail']) {
      const result = run(runner, ['--dir', join(workspace, key)]);
      assert.notEqual(result.status, 0, `${key}: runner must fail\n${result.stdout}\n${result.stderr}`);
    }
    for (const key of ['skip', 'skipString', 'skipMethod']) {
      const skipResult = run(runner, ['--dir', join(workspace, key)]);
      assert.match(skipResult.stderr, /skipped tests: 1/, key);
    }
    for (const key of ['todo', 'todoString']) {
      const todoResult = run(runner, ['--dir', join(workspace, key)]);
      assert.match(todoResult.stderr, /todo tests: 1/, key);
    }
    const emptyResult = run(runner, ['--dir', join(workspace, 'empty')]);
    assert.match(emptyResult.stderr, /no passing test ran in file/);
    const failResult = run(runner, ['--dir', join(workspace, 'fail')]);
    assert.match(failResult.stderr, /failed tests: 1/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

async function withDriftFixture(callback) {
  const workspace = await mkdtemp(join(tmpdir(), 'sr-drift-fixture-'));
  try {
    const local = join(workspace, 'local');
    const mapRepo = join(workspace, 'map');
    const mapContracts = join(mapRepo, 'contracts', 'my-reports');
    await mkdir(join(mapRepo, 'contracts'), { recursive: true });
    await cp(contractsSource, local, { recursive: true });
    await cp(contractsSource, mapContracts, { recursive: true });
    await callback({ workspace, local, mapRepo, mapContracts });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test('contracts drift check rejects tampering, missing, extra and manifest mismatch and passes matching copies', async () => {
  await withDriftFixture(async ({ workspace, local, mapRepo, mapContracts }) => {
    const valid = run(drift, [], { LOCAL_CONTRACTS_DIR: local, MAP_REPO_DIR: mapRepo });
    assert.equal(valid.status, 0, valid.stderr || valid.stdout);
    assert.match(valid.stdout, /Contract drift check passed: files=\d+ manifest_sha256=[0-9a-f]{64}/);

    const fixturePath = join(local, 'fixtures', 'search-empty.json');
    const original = await readFile(fixturePath);
    await writeFile(fixturePath, Buffer.concat([original, Buffer.from(' ')]));
    const tampered = run(drift, [], { LOCAL_CONTRACTS_DIR: local, MAP_REPO_DIR: mapRepo });
    assert.notEqual(tampered.status, 0, '1-byte fixture tampering must fail');
    assert.match(tampered.stderr, /hash mismatch for fixtures\/search-empty\.json/);
    await writeFile(fixturePath, original);

    const typesPath = join(local, 'types.ts');
    const typesOriginal = await readFile(typesPath);
    await rm(typesPath);
    const missing = run(drift, [], { LOCAL_CONTRACTS_DIR: local, MAP_REPO_DIR: mapRepo });
    assert.notEqual(missing.status, 0, 'missing listed file must fail');
    assert.match(missing.stderr, /listed file is missing: types\.ts/);
    await writeFile(typesPath, typesOriginal);

    const extraPath = join(local, 'extra-unlisted.txt');
    await writeFile(extraPath, 'unlisted\n');
    const extra = run(drift, [], { LOCAL_CONTRACTS_DIR: local, MAP_REPO_DIR: mapRepo });
    assert.notEqual(extra.status, 0, 'unlisted extra file must fail');
    assert.match(extra.stderr, /unlisted file present: extra-unlisted\.txt/);
    await rm(extraPath);

    const mapManifestPath = join(mapContracts, 'MANIFEST.sha256');
    const mapManifest = await readFile(mapManifestPath, 'utf8');
    const changedManifest = mapManifest.replace(/^[0-9a-f]{64}/, '0'.repeat(64));
    assert.notEqual(changedManifest, mapManifest);
    await writeFile(mapManifestPath, changedManifest);
    const mismatch = run(drift, [], { LOCAL_CONTRACTS_DIR: local, MAP_REPO_DIR: mapRepo });
    assert.notEqual(mismatch.status, 0, 'MANIFEST.sha256 mismatch must fail');
    assert.match(mismatch.stderr, /MANIFEST\.sha256 differs between local and map/);

    const absent = run(drift, [], { LOCAL_CONTRACTS_DIR: local, MAP_REPO_DIR: join(workspace, 'missing-map-repo') });
    assert.notEqual(absent.status, 0, 'missing MAP_REPO_DIR must fail instead of skipping');
    assert.match(absent.stderr, /map MANIFEST\.sha256 is missing/);
  });
});

const sha256Hex = buffer => createHash('sha256').update(buffer).digest('hex');

async function writeContractFixture(dir, files) {
  await mkdir(dir, { recursive: true });
  const lines = [];
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(resolve(full, '..'), { recursive: true });
    await writeFile(full, content);
    lines.push(`${sha256Hex(Buffer.from(content))}  ./${rel}`);
  }
  lines.sort();
  await writeFile(join(dir, 'MANIFEST.sha256'), `${lines.join('\n')}\n`);
}

async function withMultiDriftFixture(callback) {
  const workspace = await mkdtemp(join(tmpdir(), 'sr-multi-drift-fixture-'));
  try {
    const localRoot = join(workspace, 'local-contracts');
    const mapRepo = join(workspace, 'map');
    const fixtures = {
      'my-reports': { 'types.ts': 'export type Report = { id: string };\n', 'fixtures/empty.json': '{"items":[]}\n' },
      'direct-report-v1': { 'schema.json': '{"title":"direct-report-v1"}\n', 'fixtures/sample.json': '{"ok":true}\n' },
    };
    for (const [name, files] of Object.entries(fixtures)) {
      await writeContractFixture(join(localRoot, name), files);
      await writeContractFixture(join(mapRepo, 'contracts', name), files);
    }
    const reset = async () => {
      await rm(localRoot, { recursive: true, force: true });
      await rm(join(mapRepo, 'contracts'), { recursive: true, force: true });
      for (const [name, files] of Object.entries(fixtures)) {
        await writeContractFixture(join(localRoot, name), files);
        await writeContractFixture(join(mapRepo, 'contracts', name), files);
      }
    };
    await callback({ workspace, localRoot, mapRepo, reset });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test('contracts drift check validates both contracts by default and reports any direct-report-v1 drift', async () => {
  await withMultiDriftFixture(async ({ workspace, localRoot, mapRepo, reset }) => {
    const valid = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.equal(valid.status, 0, valid.stderr || valid.stdout);
    assert.match(valid.stdout, /Contract drift check passed: my-reports files=\d+ manifest_sha256=[0-9a-f]{64}/);
    assert.match(valid.stdout, /Contract drift check passed: direct-report-v1 files=\d+ manifest_sha256=[0-9a-f]{64}/);
    assert.match(valid.stdout, /Contract drift check passed: contracts=my-reports,direct-report-v1/);

    const viaArgs = run(drift, ['--local-root', localRoot, '--map-dir', mapRepo], { LOCAL_CONTRACTS_DIR: '' });
    assert.equal(viaArgs.status, 0, viaArgs.stderr || viaArgs.stdout);
    assert.match(viaArgs.stdout, /contracts=my-reports,direct-report-v1/);

    const onlyOne = run(drift, ['--local-root', localRoot, '--map-dir', mapRepo, '--contract', 'my-reports'], { LOCAL_CONTRACTS_DIR: '' });
    assert.equal(onlyOne.status, 0, onlyOne.stderr || onlyOne.stdout);
    assert.match(onlyOne.stdout, /Contract drift check passed: my-reports files=\d+/);
    assert.doesNotMatch(onlyOne.stdout, /direct-report-v1/);

    const target = join(localRoot, 'direct-report-v1', 'schema.json');
    const original = await readFile(target);
    await writeFile(target, Buffer.concat([original, Buffer.from(' ')]));
    const tampered = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.notEqual(tampered.status, 0, '1-byte direct-report-v1 tampering must fail');
    assert.match(tampered.stderr, /CONTRACT_DRIFT: \[direct-report-v1\] local: hash mismatch for schema\.json/);
    await reset();

    const missingPath = join(localRoot, 'direct-report-v1', 'schema.json');
    const missingOriginal = await readFile(missingPath);
    await rm(missingPath);
    const missing = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.notEqual(missing.status, 0, 'missing direct-report-v1 file must fail');
    assert.match(missing.stderr, /CONTRACT_DRIFT: \[direct-report-v1\] local: listed file is missing: schema\.json/);
    await writeFile(missingPath, missingOriginal);

    const extraPath = join(localRoot, 'direct-report-v1', 'extra.txt');
    await writeFile(extraPath, 'unlisted\n');
    const extra = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.notEqual(extra.status, 0, 'unlisted direct-report-v1 file must fail');
    assert.match(extra.stderr, /CONTRACT_DRIFT: \[direct-report-v1\] local: unlisted file present: extra\.txt/);
    await reset();

    const mapManifestPath = join(mapRepo, 'contracts', 'direct-report-v1', 'MANIFEST.sha256');
    const mapManifest = await readFile(mapManifestPath, 'utf8');
    const changedManifest = mapManifest.replace(/^[0-9a-f]{64}/, '0'.repeat(64));
    assert.notEqual(changedManifest, mapManifest);
    await writeFile(mapManifestPath, changedManifest);
    const mismatch = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.notEqual(mismatch.status, 0, 'direct-report-v1 MANIFEST mismatch must fail');
    assert.match(mismatch.stderr, /CONTRACT_DRIFT: \[direct-report-v1\] MANIFEST\.sha256 differs between local and map/);
    await reset();

    await rm(join(mapRepo, 'contracts', 'direct-report-v1'), { recursive: true, force: true });
    const absent = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.notEqual(absent.status, 0, 'missing direct-report-v1 directory must fail');
    assert.match(absent.stderr, /CONTRACT_DRIFT: \[direct-report-v1\]/);
    assert.match(absent.stderr, /map MANIFEST\.sha256 is missing/);

    await rm(join(localRoot, 'direct-report-v1'), { recursive: true, force: true });
    await reset();
    await rm(join(localRoot, 'direct-report-v1'), { recursive: true, force: true });
    const absentLocal = run(drift, [], { LOCAL_CONTRACTS_DIR: '', LOCAL_CONTRACTS_ROOT: localRoot, MAP_REPO_DIR: mapRepo });
    assert.notEqual(absentLocal.status, 0, 'missing local direct-report-v1 directory must fail');
    assert.match(absentLocal.stderr, /CONTRACT_DRIFT: \[direct-report-v1\]/);
    assert.match(absentLocal.stderr, /local MANIFEST\.sha256 is missing/);

    const check = await readFile(resolve(root, '.github/workflows/check.yml'), 'utf8');
    assert.match(check, /MAP_REPO_DIR="\$PWD\/tmp-map-contracts" npm run test:contracts-drift/);
  });
});

test('check and build workflows use 236 runner, 1-day artifacts, pinned actions and cleanup', async () => {
  const check = await readFile(resolve(root, '.github/workflows/check.yml'), 'utf8');
  const build = await readFile(resolve(root, '.github/workflows/build.yml'), 'utf8');

  assert.match(check, /^on:\n  pull_request:\n    branches: \[dev, main\]\n  workflow_dispatch:\n    inputs:\n      map_ref:\n        description: 'Target branch or ref in safetyreport-community-map for contract drift check'\n        required: false\n        default: 'dev'\n        type: string/m);
  assert.match(check, /runs-on: \[self-hosted, Linux, X64, "236"\]/);
  assert.doesNotMatch(check, /ubuntu-24\.04|ubuntu-latest|"235"/);
  assert.match(check, /permissions:\n  contents: read/);
  assert.match(check, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/);
  assert.match(check, /actions\/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38/);
  assert.match(check, /repository: Fentanest\/safetyreport-community-map/);
  assert.match(check, /ref: \$\{\{ inputs\.map_ref \|\| 'dev' \}\}/);
  assert.match(check, /ssh-key: \$\{\{ secrets\.MAP_READ_DEPLOY_KEY \}\}/);
  assert.match(check, /path: tmp-map-contracts/);
  assert.match(check, /sparse-checkout: \|\n\s+contracts\/my-reports\n\s+contracts\/direct-report-v1\n/);
  assert.match(check, /fetch-depth: 1/);
  assert.match(check, /persist-credentials: false/g);
  assert.match(check, /MAP_REPO_DIR="\$PWD\/tmp-map-contracts" npm run test:contracts-drift/);
  assert.match(check, /rm -rf tmp-map-contracts/);
  assert.match(check, /sudo apt-get update/);
  assert.match(check, /sudo apt-get install -y --no-install-recommends fonts-noto-cjk/);
  assert.match(check, /npx playwright-core install-deps chromium/);
  assert.match(check, /mkdir -p "\$HOME\/\.config\/fontconfig\/conf\.d"/);
  assert.match(check, /cat > "\$HOME\/\.config\/fontconfig\/conf\.d\/01-noto-cjk-kr\.conf" <<'FONTCONF'/);
  assert.match(check, /<string>Noto Sans CJK KR<\/string>/);
  assert.match(check, /fc-cache -f/);
  assert.match(check, /fc-match "Noto Sans KR" \| grep -q "Noto Sans CJK KR"/);
  assert.match(check, /fc-match sans-serif \| grep -q "Noto Sans CJK KR"/);
  assert.match(check, /npx playwright-core install chromium --no-shell/);
  assert.ok(check.indexOf('fonts-noto-cjk') < check.indexOf('01-noto-cjk-kr.conf'));
  assert.ok(check.indexOf('npx playwright-core install-deps chromium') < check.indexOf('01-noto-cjk-kr.conf'));
  assert.ok(check.indexOf('npx playwright-core install-deps chromium') < check.indexOf('fc-cache -f'));
  assert.match(check, /CHROME_PATH=\$\{chromium\.executablePath\(\)\}/);
  assert.match(check, /SR_CHROMIUM_PATH: \$\{\{ env\.CHROME_PATH \}\}/);
  assert.match(check, /run: npm test/);
  assert.equal((check.match(/(^|\s)npm test(?=\s|$)/g) || []).length, 1);
  assert.equal((check.match(/(^|\s)npm run test:contracts(\s|$)/g) || []).length, 0);
  assert.match(check, /SR_SUPABASE_URL: https:\/\/example\.supabase\.co/);
  assert.match(check, /SR_SUPABASE_PUBLISHABLE_KEY: sb_publishable_example_ci_key/);
  assert.match(check, /if: always\(\)/);
  assert.match(check, /rm -rf tmp-map-contracts build artifacts/);
  if (check.includes('actions/upload-artifact')) assert.match(check, /retention-days: 1/);

  assert.match(build, /name: Build & Release Chrome extension/);
  assert.match(build, /build-dev:\n\s+name: Build dev extension \(1-day artifact\)\n\s+if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/dev'/);
  assert.equal((build.match(/runs-on: \[self-hosted, Linux, X64, "236"\]/g) || []).length, 4);
  assert.doesNotMatch(build, /ubuntu-24\.04|ubuntu-latest|"235"/);
  const uploadCount = (build.match(/actions\/upload-artifact@v7/g) || []).length;
  const retentionCount = (build.match(/retention-days: 1/g) || []).length;
  assert.equal(uploadCount, 2);
  assert.equal(retentionCount, uploadCount);
});
