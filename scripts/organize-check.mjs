#!/usr/bin/env node
// Host harness: never contact production, and never print the private checkpoint.
// Supports both externally-managed containers (VE_HISTORY_FIXTURE + VE_HISTORY_CONTAINER + VE_BASE_URL)
// and standalone concurrency-safe execution (self-spawns an isolated disposable container).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitHealthy(base) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(new URL('/health', base), { signal: AbortSignal.timeout(1000) });
      if (response.status === 200 && await response.text() === 'ok') return;
      await response.body?.cancel();
    } catch {}
    await setTimeout(250);
  }
  throw new Error('Disposable organize container did not become healthy');
}

const external = Boolean(process.env.VE_HISTORY_FIXTURE && process.env.VE_HISTORY_CONTAINER);
const image = process.env.VE_ORGANIZE_IMAGE || 'visual-explainer-webui:local-debug';
let fixture = process.env.VE_HISTORY_FIXTURE || null;
let name = process.env.VE_HISTORY_CONTAINER || null;
let base = external ? new URL(process.env.VE_BASE_URL) : null;
let failed = false;

async function startSelfHosted() {
  fixture = await mkdtemp(join(tmpdir(), 've-organize-fixture-'));
  const dataDir = join(fixture, 'data');
  const remoteDir = join(fixture, 'remote');
  const tokenFile = join(fixture, 'token');
  await mkdir(dataDir, { recursive: true });
  await mkdir(remoteDir, { recursive: true });
  await chmod(fixture, 0o777);
  await chmod(dataDir, 0o777);
  await chmod(remoteDir, 0o777);
  await writeFile(tokenFile, randomBytes(32).toString('hex'), { mode: 0o444 });
  await chmod(tokenFile, 0o444);

  const port = await findFreePort();
  base = new URL(`http://127.0.0.1:${port}`);
  name = `ve-organize-check-${randomBytes(5).toString('hex')}`;

  execFileSync('docker', [
    'run', '--rm',
    '--mount', `type=bind,src=${remoteDir},dst=/history-remote`,
    image, 'git', 'init', '--bare', '--initial-branch=main', '/history-remote/repo.git',
  ], { stdio: 'ignore' });

  const bindFiles = [
    'server.mjs', 'catalog.mjs', 'anchors.mjs', 'comments.mjs', 'events.mjs',
    'accounts.mjs', 'agent-approval.mjs', 'approval-adapter.mjs', 'wordlist.mjs', 'history.mjs', 'skills.mjs', 'tokens.mjs', 'index.html',
  ];
  const mounts = bindFiles.flatMap(file => [
    '--mount', `type=bind,src=${join(repoRoot, 'remote-app', file)},dst=/opt/bridge/${file},readonly`,
  ]);
  mounts.push(
    '--mount', `type=bind,src=${join(repoRoot, 'remote-app', 'builtin-skills')},dst=/opt/bridge/builtin-skills,readonly`,
    '--mount', `type=bind,src=${join(repoRoot, 'remote-app', 'static')},dst=/opt/bridge/static,readonly`,
    '--mount', `type=bind,src=${join(repoRoot, 'scripts')},dst=/opt/bridge/scripts,readonly`,
  );

  execFileSync('docker', [
    'run', '--detach', '--name', name,
    '--publish', `127.0.0.1:${port}:${port}`,
    '--env', `PUBLIC_URL=${base.origin}`,
    '--env', `PORT=${port}`,
    '--env', 'VISUAL_EXPLAINER_OUTPUT_DIR=/data',
    '--env', 'TOKEN_FILE=/run/secrets/api_token',
    '--env', 'GIT_HISTORY_REMOTE=/history-remote/repo.git',
    '--env', `VISUAL_EXPLAINER_WIDTHS=${process.env.VISUAL_EXPLAINER_WIDTHS || '1280'}`,
    '--mount', `type=bind,src=${dataDir},dst=/data`,
    '--mount', `type=bind,src=${remoteDir},dst=/history-remote`,
    '--mount', `type=bind,src=${tokenFile},dst=/run/secrets/api_token,readonly`,
    ...mounts,
    image,
  ], { stdio: 'ignore' });
  await waitHealthy(base);
}

try {
  if (!external) {
    await startSelfHosted();
  }
  assert.ok(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
  const source = await readFile(new URL('./organize-smoke.mjs', import.meta.url), 'utf8');
  for (const phase of ['mutations', 'persistence']) {
    if (phase === 'persistence') {
      execFileSync('docker', ['restart', name], { timeout: 30000, stdio: 'pipe' });
      await waitHealthy(base);
    }
    const result = spawnSync('docker', ['exec', '--interactive', '--env', 'VE_ORGANIZE_SMOKE=1',
      '--env', `VE_ORGANIZE_PHASE=${phase}`, '--workdir', '/opt/bridge', name, 'node', '--input-type=module'], {
      input: source, encoding: 'utf8', timeout: 300000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(result.status, 0, (result.stderr || result.error?.message || 'Drag regression failed').replace(/ve_[A-Za-z0-9_-]{43}/g, '[redacted]'));
    process.stdout.write(result.stdout);
    if (phase === 'mutations' && (external || process.env.VE_ORGANIZE_EVIDENCE)) {
      const evidence = process.env.VE_ORGANIZE_EVIDENCE || await mkdtemp(join(tmpdir(), 've-drag-evidence-'));
      await mkdir(evidence, { recursive: true });
      for (const file of ['ve-drag-desktop.png', 've-drag-narrow.png', 've-drag-target.png', 've-drag-rejected.png']) {
        execFileSync('docker', ['cp', `${name}:/tmp/${file}`, join(evidence, file)], { stdio: 'pipe' });
      }
      console.log(`Browser evidence: ${evidence}`);
    }
  }
} catch (error) {
  failed = true;
  throw error;
} finally {
  if (!external) {
    if (failed && name) {
      const logs = spawnSync('docker', ['logs', '--tail', '80', name], { encoding: 'utf8' });
      if (logs.stdout || logs.stderr) process.stderr.write((logs.stdout || '') + (logs.stderr || ''));
    }
    if (name) spawnSync('docker', ['rm', '--force', name], { stdio: 'ignore' });
    if (fixture) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
      spawnSync('docker', [
        'run', '--rm', '--user', '0',
        '--mount', `type=bind,src=${fixture},dst=/fixture`,
        image, 'chown', '-hR', `${uid}:${gid}`, '/fixture',
      ], { stdio: 'ignore' });
      await rm(fixture, { recursive: true, force: true }).catch(() => {});
    }
  }
}
