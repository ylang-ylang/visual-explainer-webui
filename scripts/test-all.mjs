#!/usr/bin/env node
// Parallel unit + E2E test runner for visual-explainer-webui.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function usage() {
  console.log(`Usage: node scripts/test-all.mjs [options]

Options:
  --only <csv>          Run only listed suites (comma-separated):
                        verify-builtin-skills, unit, wiki-drilldown, organize,
                        original-api, comments, events-accounts, skills-ui,
                        delete, agent-approval
  --fast                Run verify-builtin-skills + unit tests only
  --concurrency <N>     Max suites in parallel (default: 6)
  --image <tag>         Docker image to test (default: visual-explainer-webui:local-debug)
  -h, --help            Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    only: null,
    fast: false,
    concurrency: 6,
    image: process.env.VE_TEST_IMAGE || 'visual-explainer-webui:local-debug',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg === '--fast') {
      opts.fast = true;
    } else if (arg === '--only') {
      const val = argv[++i];
      if (!val) throw new Error('--only requires a comma-separated list of suites');
      opts.only = val.split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--only=')) {
      opts.only = arg.slice('--only='.length).split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--concurrency') {
      opts.concurrency = Number(argv[++i]);
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Number(arg.slice('--concurrency='.length));
    } else if (arg === '--image') {
      opts.image = argv[++i];
      if (!opts.image) throw new Error('--image requires a tag');
    } else if (arg.startsWith('--image=')) {
      opts.image = arg.slice('--image='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 16) {
    throw new Error('--concurrency must be an integer between 1 and 16');
  }
  return opts;
}

function listTestContainers() {
  try {
    const out = execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(
      out.split('\n').map(s => s.trim()).filter(name =>
        /^ve-(?:wiki|comments|events-accounts|skills-ui|delete|original|organize|skills|page-urls|concurrency|wrapper|agent-approval|approval-adapter)-(?:check|test)-/.test(name),
      ),
    );
  } catch {
    return new Set();
  }
}

function redact(text) {
  return String(text || '').replace(/ve_[A-Za-z0-9_-]{43}/g, '[redacted]');
}

async function buildSuites(opts, scratchDir) {
  const unitFiles = (await readdir(__dirname))
    .filter(name => name.endsWith('-test.mjs'))
    .sort()
    .map(name => join('scripts', name));

  const imgEnv = {
    VE_VERIFY_IMAGE: opts.image,
    VE_ANCHORS_IMAGE: opts.image,
    VE_SKILLS_IMAGE: opts.image,
    VE_PAGE_URLS_IMAGE: opts.image,
    VE_HISTORY_IMAGE: opts.image,
    VE_WIKI_IMAGE: opts.image,
    VE_ORGANIZE_IMAGE: opts.image,
    VE_ORIGINAL_IMAGE: opts.image,
    VE_COMMENTS_IMAGE: opts.image,
    VE_EVENTS_ACCOUNTS_IMAGE: opts.image,
    VE_SKILLS_UI_IMAGE: opts.image,
    VE_DELETE_IMAGE: opts.image,
    VE_AGENT_APPROVAL_IMAGE: opts.image,
  };

  // Order longest suites first so parallel execution finishes faster (LPT scheduling).
  return [
    {
      name: 'original-api',
      fast: false,
      cmd: 'bash',
      args: ['scripts/original-api-check.sh'],
      env: { ...imgEnv, VE_ORIGINAL_EVIDENCE: join(scratchDir, 'original-api') },
    },
    {
      name: 'organize',
      fast: false,
      cmd: 'node',
      args: ['scripts/organize-check.mjs'],
      env: { ...imgEnv },
    },
    {
      name: 'skills-ui',
      fast: false,
      cmd: 'bash',
      args: ['scripts/skills-ui-check.sh'],
      env: { ...imgEnv },
    },
    {
      name: 'comments',
      fast: false,
      cmd: 'bash',
      args: ['scripts/comments-check.sh'],
      env: { ...imgEnv },
    },
    {
      name: 'wiki-drilldown',
      fast: false,
      cmd: 'bash',
      args: ['scripts/wiki-drilldown-check.sh'],
      env: { ...imgEnv },
    },
    {
      name: 'delete',
      fast: false,
      cmd: 'bash',
      args: ['scripts/delete-check.sh'],
      env: { ...imgEnv, VE_DELETE_EVIDENCE: join(scratchDir, 'delete') },
    },
    {
      name: 'events-accounts',
      fast: false,
      cmd: 'bash',
      args: ['scripts/events-accounts-check.sh'],
      env: { ...imgEnv },
    },
    {
      name: 'agent-approval',
      fast: false,
      cmd: 'bash',
      args: ['scripts/agent-approval-check.sh'],
      env: { ...imgEnv },
    },
    {
      name: 'unit',
      fast: true,
      cmd: 'node',
      args: ['--test', ...unitFiles],
      env: { ...imgEnv },
    },
    {
      name: 'verify-builtin-skills',
      fast: true,
      cmd: 'node',
      args: ['scripts/verify-builtin-skills.mjs', '--image', opts.image],
      env: { ...imgEnv },
    },
  ];
}

const activeChildren = new Set();

function runSuite(suite) {
  return new Promise(resolveSuite => {
    const start = performance.now();
    const child = spawn(suite.cmd, suite.args, {
      cwd: repoRoot,
      env: { ...process.env, ...suite.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    activeChildren.add(child);
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.on('error', err => {
      activeChildren.delete(child);
      const seconds = (performance.now() - start) / 1000;
      resolveSuite({
        name: suite.name,
        passed: false,
        code: -1,
        seconds,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8') + `\nSpawn error: ${err.message}`,
      });
    });
    child.on('close', (code, signal) => {
      activeChildren.delete(child);
      const seconds = (performance.now() - start) / 1000;
      resolveSuite({
        name: suite.name,
        passed: code === 0 && !signal,
        code: code ?? -1,
        signal,
        seconds,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function killActiveChildren() {
  for (const child of activeChildren) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {}
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scratchDir = await mkdtemp(join(tmpdir(), 've-test-all-'));
  const beforeContainers = listTestContainers();
  let aborted = false;

  const onSignal = sig => {
    aborted = true;
    console.error(`\nReceived ${sig}, stopping running suites...`);
    killActiveChildren();
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));

  let allPassed = false;
  try {
    const allSuites = await buildSuites(opts, scratchDir);
    const byName = new Map(allSuites.map(s => [s.name, s]));

    let selected;
    if (opts.only) {
      for (const name of opts.only) {
        if (!byName.has(name)) {
          throw new Error(`Unknown suite "${name}". Valid suites: ${allSuites.map(s => s.name).join(', ')}`);
        }
      }
      selected = opts.only.map(name => byName.get(name));
    } else if (opts.fast) {
      selected = allSuites.filter(s => s.fast);
    } else {
      selected = allSuites;
    }

    const effectiveConcurrency = Math.min(opts.concurrency, selected.length);
    console.log(`Running ${selected.length} suite(s) with concurrency=${effectiveConcurrency} (image=${opts.image})`);

    const wallStart = performance.now();
    const queue = [...selected];
    const results = [];

    async function worker() {
      while (queue.length && !aborted) {
        const suite = queue.shift();
        if (!suite) break;
        const result = await runSuite(suite);
        results.push(result);
        const tag = result.passed ? 'PASS' : 'FAIL';
        console.log(`  [${tag}] ${result.name.padEnd(22)} ${result.seconds.toFixed(1).padStart(6)}s`);
      }
    }

    await Promise.all(Array.from({ length: effectiveConcurrency }, () => worker()));
    const wallSeconds = (performance.now() - wallStart) / 1000;

    // Sort table in canonical order matching selected list.
    const order = new Map(selected.map((s, idx) => [s.name, idx]));
    results.sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99));

    const sumSeconds = results.reduce((acc, r) => acc + r.seconds, 0);
    const failed = results.filter(r => !r.passed);
    allPassed = !aborted && failed.length === 0 && results.length === selected.length;

    console.log('');
    console.log('Suite                   Status  Seconds');
    console.log('----------------------  ------  -------');
    for (const r of results) {
      console.log(`${r.name.padEnd(22)}  ${(r.passed ? 'PASS' : 'FAIL').padEnd(6)}  ${r.seconds.toFixed(1).padStart(7)}`);
    }
    console.log('---------------------------------------');
    const speedup = wallSeconds > 0 ? (sumSeconds / wallSeconds).toFixed(2) : '1.00';
    console.log(`Total wall-clock: ${wallSeconds.toFixed(1)}s (sum: ${sumSeconds.toFixed(1)}s, parallel speedup: ${speedup}x)`);

    if (failed.length) {
      for (const r of failed) {
        console.error(`\n==================== FAILURE: ${r.name} (exit=${r.code}${r.signal ? ` signal=${r.signal}` : ''}) ====================`);
        if (r.stdout.trim()) console.error('--- stdout ---\n' + redact(r.stdout.trimEnd()));
        if (r.stderr.trim()) console.error('--- stderr ---\n' + redact(r.stderr.trimEnd()));
      }
      console.error(`\n${failed.length}/${results.length} suite(s) failed. Evidence (if any): ${scratchDir}`);
      process.exitCode = 1;
    }
  } finally {
    // Verify no orphan disposable test containers were left behind.
    const afterContainers = listTestContainers();
    const leaked = [...afterContainers].filter(name => !beforeContainers.has(name));
    if (leaked.length) {
      console.error(`Cleaning up ${leaked.length} leftover test container(s): ${leaked.join(', ')}`);
      for (const name of leaked) {
        try { execFileSync('docker', ['rm', '--force', name], { stdio: 'ignore' }); } catch {}
      }
      if (allPassed) {
        console.error('Failing run because orphan test containers were left behind.');
        process.exitCode = 1;
      }
    }
    if (allPassed) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch(error => {
  console.error(error?.message || String(error));
  process.exit(1);
});
