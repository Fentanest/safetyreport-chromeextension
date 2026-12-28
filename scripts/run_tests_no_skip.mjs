import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_FILE = /\.test\.(?:mjs|cjs|js|mts|ts)$/;
const reporterPath = fileURLToPath(new URL('./test-event-reporter.mjs', import.meta.url));

function parseArguments(argv) {
  const targets = [];
  let dir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') {
      const value = argv[i + 1];
      if (!value) throw new Error('--dir requires a directory path');
      dir = value;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length);
      if (!dir) throw new Error('--dir requires a directory path');
    } else if (arg === '--') {
      targets.push(...argv.slice(i + 1));
      break;
    } else {
      targets.push(arg);
    }
  }
  if (dir) targets.unshift(dir);
  if (targets.length === 0) {
    const envDir = process.env.SR_TEST_DIR || process.env.TEST_DIR;
    targets.push(envDir || 'tests');
  }
  return targets;
}

async function collect(target, files) {
  let info;
  try {
    info = await stat(target);
  } catch {
    throw new Error(`test target does not exist: ${target}`);
  }
  if (info.isDirectory()) {
    const entries = await readdir(target, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = resolve(target, entry.name);
      if (entry.isDirectory()) await collect(child, files);
      else if (entry.isFile() && TEST_FILE.test(entry.name)) files.add(child);
    }
  } else if (info.isFile()) {
    files.add(resolve(target));
  } else {
    throw new Error(`test target is not a file or directory: ${target}`);
  }
}

function normalizePath(value) {
  return sep === '\\' ? value.replace(/\\/g, '/') : value;
}

async function main() {
  const targets = parseArguments(process.argv.slice(2));
  const discovered = new Set();
  for (const target of targets) await collect(resolve(target), discovered);
  const files = [...discovered].sort((a, b) => normalizePath(relative(process.cwd(), a)).localeCompare(normalizePath(relative(process.cwd(), b))));

  if (files.length === 0) {
    console.error(`No test files found under: ${targets.join(', ')}`);
    console.log('files: 0');
    console.log('tests: 0');
    console.log('pass: 0');
    console.log('fail: 0');
    console.log('skipped: 0');
    console.log('todo: 0');
    console.log('cancelled: 0');
    process.exitCode = 1;
    return;
  }

  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const tempDir = await mkdtemp(join(tmpdir(), 'sr-no-skip-'));
  const eventsFile = join(tempDir, 'events.jsonl');
  let result;
  let eventStream = '';
  try {
    result = spawnSync(process.execPath, [
      '--experimental-strip-types',
      '--no-warnings',
      '--test',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${reporterPath}`,
      `--test-reporter-destination=${eventsFile}`,
      ...files,
    ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: childEnv });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    try {
      eventStream = await readFile(eventsFile, 'utf8');
    } catch {
      eventStream = '';
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const events = [];
  for (const line of eventStream.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Ignore malformed event lines from the dedicated event file.
    }
  }

  let counts = null;
  const passedByFile = new Map();
  for (const event of events) {
    if (event.type === 'test:summary' && event.counts && !event.file) {
      counts = event.counts;
      continue;
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    if (!event.file || event.detailType !== 'test') continue;
    // Node emits one file-level test event whose name equals the absolute file path.
    if (event.name === event.file) continue;
    if (event.type === 'test:pass' && !event.skip && !event.todo) {
      passedByFile.set(event.file, (passedByFile.get(event.file) || 0) + 1);
    }
  }

  const errors = [];
  if (result.error) errors.push(`failed to start test runner: ${result.error.message}`);
  if (result.status !== 0) errors.push(`test runner exited with code ${result.status}${result.signal ? ` (${result.signal})` : ''}`);
  if (!counts) {
    errors.push('could not parse the overall test summary from the runner event stream');
  } else {
    if (Number(counts.failed) > 0) errors.push(`failed tests: ${counts.failed}`);
    if (Number(counts.skipped) > 0) errors.push(`skipped tests: ${counts.skipped}`);
    if (Number(counts.todo) > 0) errors.push(`todo tests: ${counts.todo}`);
    if (Number(counts.cancelled) > 0) errors.push(`cancelled tests: ${counts.cancelled}`);
    if (Number(counts.passed) === 0) errors.push('no tests passed');
  }
  for (const file of files) {
    if ((passedByFile.get(file) || 0) < 1) {
      errors.push(`no passing test ran in file: ${normalizePath(relative(process.cwd(), file))}`);
    }
  }

  console.log(`files: ${files.length}`);
  console.log(`tests: ${counts ? counts.tests : 'unknown'}`);
  console.log(`pass: ${counts ? counts.passed : 'unknown'}`);
  console.log(`fail: ${counts ? counts.failed : 'unknown'}`);
  console.log(`skipped: ${counts ? counts.skipped : 'unknown'}`);
  console.log(`todo: ${counts ? counts.todo : 'unknown'}`);
  console.log(`cancelled: ${counts ? counts.cancelled : 'unknown'}`);

  if (errors.length > 0) {
    for (const error of errors) console.error(`FAIL: ${error}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
}
