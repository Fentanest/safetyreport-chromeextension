import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const DEFAULT_CONTRACTS = ['my-reports', 'direct-report-v1'];

function parseArguments(argv) {
  let localDir = process.env.LOCAL_CONTRACTS_DIR || null;
  let localRoot = process.env.LOCAL_CONTRACTS_ROOT || null;
  let mapDir = process.env.MAP_REPO_DIR || null;
  const contracts = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local-dir') {
      localDir = argv[i + 1];
      if (!localDir) throw new Error('--local-dir requires a path');
      i += 1;
    } else if (arg.startsWith('--local-dir=')) {
      localDir = arg.slice('--local-dir='.length);
    } else if (arg === '--local-root') {
      localRoot = argv[i + 1];
      if (!localRoot) throw new Error('--local-root requires a path');
      i += 1;
    } else if (arg.startsWith('--local-root=')) {
      localRoot = arg.slice('--local-root='.length);
    } else if (arg === '--map-dir') {
      mapDir = argv[i + 1];
      if (!mapDir) throw new Error('--map-dir requires a path');
      i += 1;
    } else if (arg.startsWith('--map-dir=')) {
      mapDir = arg.slice('--map-dir='.length);
    } else if (arg === '--contract') {
      const name = argv[i + 1];
      if (!name) throw new Error('--contract requires a name');
      contracts.push(name);
      i += 1;
    } else if (arg.startsWith('--contract=')) {
      const name = arg.slice('--contract='.length);
      if (!name) throw new Error('--contract requires a name');
      contracts.push(name);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  const mapRepoDir = resolve(mapDir || resolve('../safetyreport-community-map'));
  if (localDir) {
    return {
      mode: 'single',
      localDir: resolve(localDir),
      mapRepoDir,
      contracts: contracts.length > 0 ? contracts : ['my-reports'],
    };
  }
  return {
    mode: 'multi',
    localRoot: resolve(localRoot || resolve('contracts')),
    mapRepoDir,
    contracts: contracts.length > 0 ? contracts : [...DEFAULT_CONTRACTS],
  };
}

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

function parseManifest(buffer, label) {
  if (!buffer || buffer.length === 0) throw new Error(`${label}: MANIFEST.sha256 is empty`);
  const text = buffer.toString('utf8');
  if (text.includes('\r')) throw new Error(`${label}: MANIFEST.sha256 contains CR characters`);
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = trimmed.split('\n');
  const entries = new Map();
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    if (!/^[0-9a-f]{64}  \.\/.+$/.test(line)) {
      throw new Error(`${label}: invalid MANIFEST.sha256 line ${lineNo}: ${JSON.stringify(line)}`);
    }
    const hash = line.slice(0, 64);
    const rel = line.slice(68);
    if (rel.includes('\\')) throw new Error(`${label}: invalid backslash path on line ${lineNo}: ${rel}`);
    const segments = rel.split('/');
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
      throw new Error(`${label}: invalid path on line ${lineNo}: ${rel}`);
    }
    if (entries.has(rel)) throw new Error(`${label}: duplicate path on line ${lineNo}: ${rel}`);
    entries.set(rel, hash);
  });
  return entries;
}

async function collectFiles(root, label) {
  let info;
  try {
    info = await stat(root);
  } catch {
    throw new Error(`${label} does not exist: ${root}`);
  }
  if (!info.isDirectory()) throw new Error(`${label} is not a directory: ${root}`);
  const files = [];
  async function walk(dir, prefix) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) {
        if (rel !== 'MANIFEST.sha256') files.push(rel);
      } else {
        throw new Error(`${label}: unsupported filesystem entry: ${rel}`);
      }
    }
  }
  await walk(root, '');
  return files;
}

async function verifyTree(root, manifest, label, errors) {
  const files = await collectFiles(root, label);
  const fileSet = new Set(files);
  for (const rel of manifest.keys()) {
    if (!fileSet.has(rel)) errors.push(`${label}: listed file is missing: ${rel}`);
  }
  for (const rel of files) {
    if (!manifest.has(rel)) errors.push(`${label}: unlisted file present: ${rel}`);
  }
  for (const rel of files) {
    if (!manifest.has(rel)) continue;
    const actual = sha256(await readFile(resolve(root, rel)));
    const expected = manifest.get(rel);
    if (actual !== expected) {
      errors.push(`${label}: hash mismatch for ${rel}: expected ${expected}, actual ${actual}`);
    }
  }
  return files.length;
}

async function checkContract({ localDir, mapContractsDir }) {
  const errors = [];
  let localManifestBuffer = null;
  let mapManifestBuffer = null;
  let localCount = null;
  let mapCount = null;

  try {
    const localManifestPath = resolve(localDir, 'MANIFEST.sha256');
    let buffer;
    try {
      buffer = await readFile(localManifestPath);
    } catch (error) {
      throw new Error(`local MANIFEST.sha256 is missing or unreadable: ${localManifestPath} (${error.code || error.message})`);
    }
    localManifestBuffer = buffer;
    const localManifest = parseManifest(localManifestBuffer, 'local');
    localCount = await verifyTree(localDir, localManifest, 'local', errors);
  } catch (error) {
    errors.push(error.message);
  }

  try {
    const mapManifestPath = resolve(mapContractsDir, 'MANIFEST.sha256');
    let buffer;
    try {
      buffer = await readFile(mapManifestPath);
    } catch (error) {
      throw new Error(`map MANIFEST.sha256 is missing or unreadable: ${mapManifestPath} (${error.code || error.message})`);
    }
    mapManifestBuffer = buffer;
    if (localManifestBuffer && !localManifestBuffer.equals(mapManifestBuffer)) {
      errors.push(`MANIFEST.sha256 differs between local and map: local=${sha256(localManifestBuffer)}, map=${sha256(mapManifestBuffer)}`);
    }
    const mapManifest = parseManifest(mapManifestBuffer, 'map');
    mapCount = await verifyTree(mapContractsDir, mapManifest, 'map', errors);
  } catch (error) {
    errors.push(error.message);
  }

  if (localCount !== null && mapCount !== null && localCount !== mapCount) {
    errors.push(`file count differs: local=${localCount}, map=${mapCount}`);
  }

  return {
    errors,
    localCount,
    manifestSha256: localManifestBuffer ? sha256(localManifestBuffer) : null,
  };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.mode === 'single' && options.contracts.length === 1) {
    const name = options.contracts[0];
    const result = await checkContract({
      localDir: options.localDir,
      mapContractsDir: resolve(options.mapRepoDir, 'contracts', name),
    });
    if (result.errors.length > 0) {
      for (const error of result.errors) console.error(`CONTRACT_DRIFT: ${error}`);
      console.error(`Contract drift check failed (${result.errors.length} issue${result.errors.length === 1 ? '' : 's'}).`);
      process.exitCode = 1;
      return;
    }
    console.log(`Contract drift check passed: files=${result.localCount} manifest_sha256=${result.manifestSha256}`);
    return;
  }

  const results = [];
  let totalErrors = 0;
  for (const name of options.contracts) {
    const localDir = options.mode === 'single'
      ? (options.contracts.length === 1 ? options.localDir : resolve(options.localDir, name))
      : resolve(options.localRoot, name);
    const mapContractsDir = resolve(options.mapRepoDir, 'contracts', name);
    const result = await checkContract({ localDir, mapContractsDir });
    results.push({ name, ...result });
    for (const error of result.errors) console.error(`CONTRACT_DRIFT: [${name}] ${error}`);
    totalErrors += result.errors.length;
  }
  if (totalErrors > 0) {
    console.error(`Contract drift check failed (${totalErrors} issue${totalErrors === 1 ? '' : 's'}).`);
    process.exitCode = 1;
    return;
  }
  for (const result of results) {
    console.log(`Contract drift check passed: ${result.name} files=${result.localCount} manifest_sha256=${result.manifestSha256}`);
  }
  console.log(`Contract drift check passed: contracts=${results.map(result => result.name).join(',')}`);
}

try {
  await main();
} catch (error) {
  console.error(`CONTRACT_DRIFT: ${error.message}`);
  process.exitCode = 1;
}
