import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

function parseArguments(argv) {
  let localDir = process.env.LOCAL_CONTRACTS_DIR || null;
  let mapDir = process.env.MAP_REPO_DIR || null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local-dir') {
      localDir = argv[i + 1];
      if (!localDir) throw new Error('--local-dir requires a path');
      i += 1;
    } else if (arg.startsWith('--local-dir=')) {
      localDir = arg.slice('--local-dir='.length);
    } else if (arg === '--map-dir') {
      mapDir = argv[i + 1];
      if (!mapDir) throw new Error('--map-dir requires a path');
      i += 1;
    } else if (arg.startsWith('--map-dir=')) {
      mapDir = arg.slice('--map-dir='.length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return {
    localDir: resolve(localDir || resolve('contracts/my-reports')),
    mapRepoDir: resolve(mapDir || resolve('../safetyreport-community-map')),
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

async function main() {
  const { localDir, mapRepoDir } = parseArguments(process.argv.slice(2));
  const mapContractsDir = resolve(mapRepoDir, 'contracts/my-reports');
  const errors = [];

  const localManifestPath = resolve(localDir, 'MANIFEST.sha256');
  let localManifestBuffer;
  try {
    localManifestBuffer = await readFile(localManifestPath);
  } catch (error) {
    throw new Error(`local MANIFEST.sha256 is missing or unreadable: ${localManifestPath} (${error.code || error.message})`);
  }
  const localManifest = parseManifest(localManifestBuffer, 'local');
  const localCount = await verifyTree(localDir, localManifest, 'local', errors);

  const mapManifestPath = resolve(mapContractsDir, 'MANIFEST.sha256');
  let mapManifestBuffer;
  try {
    mapManifestBuffer = await readFile(mapManifestPath);
  } catch (error) {
    throw new Error(`map MANIFEST.sha256 is missing or unreadable: ${mapManifestPath} (${error.code || error.message})`);
  }
  if (!localManifestBuffer.equals(mapManifestBuffer)) {
    errors.push(`MANIFEST.sha256 differs between local and map: local=${sha256(localManifestBuffer)}, map=${sha256(mapManifestBuffer)}`);
  }
  const mapManifest = parseManifest(mapManifestBuffer, 'map');
  const mapCount = await verifyTree(mapContractsDir, mapManifest, 'map', errors);

  if (errors.length > 0) {
    for (const error of errors) console.error(`CONTRACT_DRIFT: ${error}`);
    console.error(`Contract drift check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}).`);
    process.exitCode = 1;
    return;
  }
  if (localCount !== mapCount) {
    console.error(`CONTRACT_DRIFT: file count differs: local=${localCount}, map=${mapCount}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Contract drift check passed: files=${localCount} manifest_sha256=${sha256(localManifestBuffer)}`);
}

try {
  await main();
} catch (error) {
  console.error(`CONTRACT_DRIFT: ${error.message}`);
  process.exitCode = 1;
}
