#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCatalog } from '../remote-app/catalog.mjs';
import { createHistory } from '../remote-app/history.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TEST_IMAGE = process.env.VE_HISTORY_IMAGE || 'visual-explainer-webui:local-debug';
const HAS_DOCKER_IMAGE = spawnSync('docker', ['image', 'inspect', TEST_IMAGE], { stdio: 'ignore' }).status === 0;

function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolvePort(port));
    });
  });
}

const GIT_ENV_KEYS = ['GIT_HISTORY_REMOTE', 'GIT_HISTORY_SSH_KEY', 'GIT_HISTORY_KNOWN_HOSTS', 'GIT_HISTORY_PUSH_SYNC'];

function withSavedGitEnv(fn) {
  return async () => {
    const saved = Object.fromEntries(GIT_ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of GIT_ENV_KEYS) delete process.env[key];
    try {
      await fn();
    } finally {
      for (const key of GIT_ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  };
}

function git(gitDir, ...args) {
  return execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8', timeout: 30000 }).trim();
}

test('async snapshot returns immediately on slow remote and coalesces burst commits into <= 2 pushes', withSavedGitEnv(async () => {
  const root = await mkdtemp(join(tmpdir(), 've-history-async-'));
  const dataDir = join(root, 'data');
  const remoteDir = join(root, 'remote.git');
  const pushLog = join(root, 'pushes.log');
  let history;
  try {
    execFileSync('git', ['init', '--bare', '--initial-branch=main', remoteDir], { stdio: 'ignore' });
    const preReceive = join(remoteDir, 'hooks', 'pre-receive');
    await writeFile(preReceive, `#!/bin/sh\necho push >> "${pushLog}"\nsleep 1.0\n`, { mode: 0o755 });
    await chmod(preReceive, 0o755);

    process.env.GIT_HISTORY_REMOTE = remoteDir;
    const catalog = await createCatalog(dataDir);
    history = await createHistory(dataDir, catalog);

    const elapsed = [];
    let lastHead = null;
    for (let i = 1; i <= 4; i++) {
      await writeFile(join(dataDir, 'page.html'), `<!doctype html><html><title>V${i}</title><body>v${i}</body></html>\n`);
      const t0 = performance.now();
      lastHead = await history.snapshot(`Publish page page.html: v${i}`);
      elapsed.push(performance.now() - t0);
    }

    // Every local snapshot must complete fast without blocking on the 1.0s remote hook.
    for (const [idx, ms] of elapsed.entries()) {
      assert.ok(ms < 750, `Snapshot #${idx + 1} blocked too long (${Math.round(ms)}ms); expected non-blocking local commit`);
    }
    const statusMid = history.pushStatus();
    assert.equal(statusMid.pending, true, 'Background push should still be pending right after rapid burst');
    assert.equal(statusMid.inFlight, true, 'Background push should be in flight');

    const flushed = await history.flushPush(15000);
    assert.equal(flushed, true, 'flushPush should wait until background push settles');

    const statusDone = history.pushStatus();
    assert.equal(statusDone.pending, false);
    assert.equal(statusDone.inFlight, false);
    assert.equal(statusDone.lastError, null);
    assert.equal(statusDone.pushedHead, lastHead);
    assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), lastHead, 'Remote must match final local HEAD');

    const pushes = (await readFile(pushLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.ok(pushes.length >= 1 && pushes.length <= 2, `Expected 4 burst commits to coalesce into 1–2 pushes, got ${pushes.length}`);
  } finally {
    await history?.close();
    await rm(root, { recursive: true, force: true });
  }
}));

test('async push logs failure without breaking local commit and recovers via backoff retry', withSavedGitEnv(async () => {
  const root = await mkdtemp(join(tmpdir(), 've-history-retry-'));
  const dataDir = join(root, 'data');
  const remoteDir = join(root, 'remote.git');
  const offlineDir = join(root, 'offline.git');
  let history;
  try {
    execFileSync('git', ['init', '--bare', '--initial-branch=main', remoteDir], { stdio: 'ignore' });
    process.env.GIT_HISTORY_REMOTE = remoteDir;
    const catalog = await createCatalog(dataDir);
    history = await createHistory(dataDir, catalog, { retryBackoffsMs: [120, 250, 500] });

    await writeFile(join(dataDir, 'p.html'), '<!doctype html><html><title>One</title><body>1</body></html>\n');
    const first = await history.snapshot('First commit');
    assert.equal(await history.flushPush(5000), true);
    assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), first);

    // Take remote offline: local commit still succeeds immediately without throwing 503.
    await rename(remoteDir, offlineDir);
    await writeFile(join(dataDir, 'p.html'), '<!doctype html><html><title>Two</title><body>2</body></html>\n');
    const second = await history.snapshot('Second commit offline');
    assert.notEqual(second, first);

    // Wait for the failed push attempt to record lastError.
    for (let i = 0; i < 40 && !history.pushStatus().lastError; i++) await delay(50);
    assert.ok(history.pushStatus().lastError, 'Transient background push failure should record lastError');
    assert.equal(history.pushStatus().pending, true);
    assert.equal(git(offlineDir, 'rev-parse', 'refs/heads/main'), first, 'Offline remote remains at first commit');

    // Bring remote back online: scheduled backoff retry recovers automatically.
    await rename(offlineDir, remoteDir);
    for (let i = 0; i < 60 && history.pushStatus().pending; i++) await delay(50);
    assert.equal(history.pushStatus().pending, false, 'Backoff retry should push pending commit once remote returns');
    assert.equal(history.pushStatus().lastError, null, 'Successful retry should clear lastError');
    assert.equal(history.pushStatus().pushedHead, second);
    assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), second);
  } finally {
    await history?.close();
    await rm(root, { recursive: true, force: true });
  }
}));

test('GIT_HISTORY_PUSH_SYNC=1 preserves synchronous push and 503 error semantics', withSavedGitEnv(async () => {
  const root = await mkdtemp(join(tmpdir(), 've-history-sync-'));
  const dataDir = join(root, 'data');
  const remoteDir = join(root, 'remote.git');
  const offlineDir = join(root, 'offline.git');
  let history;
  try {
    execFileSync('git', ['init', '--bare', '--initial-branch=main', remoteDir], { stdio: 'ignore' });
    process.env.GIT_HISTORY_REMOTE = remoteDir;
    process.env.GIT_HISTORY_PUSH_SYNC = '1';
    const catalog = await createCatalog(dataDir);
    history = await createHistory(dataDir, catalog);

    await writeFile(join(dataDir, 'sync.html'), '<!doctype html><html><title>Sync</title><body>1</body></html>\n');
    const h1 = await history.snapshot('Sync commit');
    assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), h1, 'Sync push must complete before snapshot resolves');

    await rename(remoteDir, offlineDir);
    await writeFile(join(dataDir, 'sync.html'), '<!doctype html><html><title>Sync</title><body>2</body></html>\n');
    await assert.rejects(() => history.snapshot('Sync offline'), err => err.status === 503);
    await rename(offlineDir, remoteDir);
  } finally {
    await history?.close();
    await rm(root, { recursive: true, force: true });
  }
}));

test('>260 commits do not thrash LRU cache and repeated reads on same HEAD do zero git rev-list thrashing', withSavedGitEnv(async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-history-lru-'));
  let history;
  try {
    const catalog = await createCatalog(dir);
    history = await createHistory(dir, catalog);
    const total = 275;
    for (let i = 1; i <= total; i++) {
      await writeFile(join(dir, 'target.html'), `<!doctype html><html><title>T</title><body>v${i}</body></html>\n`);
      await history.snapshot(`Publish page target.html: note ${i}`);
    }

    const t0 = performance.now();
    const first = await history.latestVersion('target.html');
    const firstMs = performance.now() - t0;
    assert.equal(first?.version, total);
    assert.equal(first?.note, `note ${total}`);

    const t1 = performance.now();
    const second = await history.latestVersion('target.html');
    const list = await history.versions('target.html');
    const cachedMs = performance.now() - t1;
    assert.equal(second?.version, total);
    assert.equal(list.length, 50);
    assert.equal(list[0].version, total);
    assert.ok(cachedMs < 50, `Expected HEAD-cached repeated reads to be <50ms, got ${Math.round(cachedMs)}ms (first=${Math.round(firstMs)}ms)`);

    // Adding one more commit should reuse all 275 LRU records and only load the 1 new commit.
    await writeFile(join(dir, 'target.html'), `<!doctype html><html><title>T</title><body>v${total + 1}</body></html>\n`);
    await history.snapshot(`Publish page target.html: note ${total + 1}`);
    const t2 = performance.now();
    const next = await history.latestVersion('target.html');
    const incrementalMs = performance.now() - t2;
    assert.equal(next?.version, total + 1);
    assert.ok(incrementalMs < 250, `Expected incremental read after 1 new commit on 276-commit history to be <250ms, got ${Math.round(incrementalMs)}ms`);
    console.log(`History 275-commit cache timings: cold=${Math.round(firstMs)}ms, same-HEAD-cached=${Math.round(cachedMs)}ms, +1-commit-incremental=${Math.round(incrementalMs)}ms`);
  } finally {
    await history?.close();
    await rm(dir, { recursive: true, force: true });
  }
}));

test('read endpoints and folder mutations do not stall behind an in-flight Chromium PUT render', {
  skip: !HAS_DOCKER_IMAGE ? `Docker image ${TEST_IMAGE} not available` : false,
  timeout: 120000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 've-concurrency-'));
  const dataDir = join(fixture, 'data');
  const tokenPath = join(fixture, 'token');
  const adminToken = randomBytes(32).toString('hex');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const containerName = `ve-concurrency-test-${randomBytes(5).toString('hex')}`;

  await mkdir(dataDir, { recursive: true });
  await writeFile(tokenPath, adminToken, { mode: 0o444 });
  await chmod(fixture, 0o777);
  await chmod(dataDir, 0o777);
  await chmod(tokenPath, 0o444);

  const bindFiles = [
    'server.mjs', 'catalog.mjs', 'anchors.mjs', 'comments.mjs', 'events.mjs',
    'accounts.mjs', 'agent-approval.mjs', 'approval-adapter.mjs', 'wordlist.mjs', 'history.mjs', 'skills.mjs', 'tokens.mjs', 'index.html',
  ];
  const mountArgs = bindFiles.flatMap(file => [
    '--mount', `type=bind,src=${join(REPO_ROOT, 'remote-app', file)},dst=/opt/bridge/${file},readonly`,
  ]);
  mountArgs.push(
    '--mount', `type=bind,src=${join(REPO_ROOT, 'remote-app', 'builtin-skills')},dst=/opt/bridge/builtin-skills,readonly`,
    '--mount', `type=bind,src=${join(REPO_ROOT, 'remote-app', 'static')},dst=/opt/bridge/static,readonly`,
  );

  try {
    execFileSync('docker', [
      'run', '--detach', '--name', containerName,
      '--publish', `127.0.0.1:${port}:${port}`,
      '--env', `PUBLIC_URL=${baseUrl}`,
      '--env', `PORT=${port}`,
      '--env', 'VISUAL_EXPLAINER_OUTPUT_DIR=/data',
      '--env', 'TOKEN_FILE=/run/secrets/api_token',
      '--env', 'VISUAL_EXPLAINER_WIDTHS=1280',
      '--mount', `type=bind,src=${dataDir},dst=/data`,
      '--mount', `type=bind,src=${tokenPath},dst=/run/secrets/api_token,readonly`,
      ...mountArgs,
      TEST_IMAGE,
    ], { stdio: 'ignore' });

    for (let i = 0; i < 150; i++) {
      try {
        const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.status === 200 && await res.text() === 'ok') break;
      } catch {}
      await delay(200);
    }

    const headers = { Authorization: `Bearer ${adminToken}` };
    const createdEnt = await fetch(`${baseUrl}/api/entities`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'bench', name: 'Bench' }),
    });
    assert.equal(createdEnt.status, 201);

    // Seed one page so /listeners and /comments have a real target.
    const seedRes = await fetch(`${baseUrl}/api/entities/bench/files/seed.html`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
      body: '<!doctype html><html><head><title>Seed</title></head><body><h1>Seed</h1></body></html>\n',
    });
    assert.equal(seedRes.status, 201);
    const seedPage = (await seedRes.json()).page;

    // Fire a heavy kit render that launches Chromium lookAt + thumbnails (~1.5–4s).
    const kitHtml = `<!doctype html>
<html lang="en" data-register="blueprint">
<head><meta charset="utf-8"><title>Concurrent Kit Render</title><link rel="stylesheet" href="kit.css" data-ve-kit></head>
<body><main><h1>Concurrent Kit Render</h1><section id="sec-pipeline"><h2>Pipeline</h2>
  <figure id="fig-arch"><div class="ve-n" id="node-ingress" data-ref="Ingress">Ingress</div><div class="ve-n" id="node-worker" data-ref="Worker">Worker</div><div class="ve-n" id="node-store" data-ref="Store">Store</div></figure>
  <p>Verifies read endpoints and folder mutations stay responsive while Chromium renders.</p>
</section></main></body></html>\n`;

    const putStart = performance.now();
    const putPromise = fetch(`${baseUrl}/api/entities/bench/files/heavy.html`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
      body: kitHtml,
      signal: AbortSignal.timeout(60000),
    });

    // Wait briefly so the PUT is actively inside Chromium render (Step 2).
    await delay(300);

    const tTree0 = performance.now();
    const treeRes = await fetch(`${baseUrl}/api/tree`, { headers });
    const treeData = await treeRes.json();
    const treeMs = performance.now() - tTree0;
    assert.equal(treeRes.status, 200);
    assert.equal(treeData.unassignedCount, 0, 'In-flight new page must not flash as an unassigned root page');

    const tList0 = performance.now();
    const listenersRes = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(seedPage.filename)}/listeners`, { headers });
    await listenersRes.json();
    const listenersMs = performance.now() - tList0;
    assert.equal(listenersRes.status, 200);

    // Concurrent SSE handshake (once=1 with short timeout=1) must return headers immediately.
    const sseCtrl = new AbortController();
    const tSse0 = performance.now();
    const sseRes = await fetch(`${baseUrl}/api/entities/bench/events?timeout=2&client=bench-check`, {
      headers,
      signal: sseCtrl.signal,
    });
    const sseHeaderMs = performance.now() - tSse0;
    assert.equal(sseRes.status, 200);
    sseCtrl.abort();

    // Concurrent folder mutation must NOT block on the Chromium render!
    const tMut0 = performance.now();
    const folderRes = await fetch(`${baseUrl}/api/entities/bench/folders`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'during-render' }),
    });
    const mutMs = performance.now() - tMut0;
    assert.equal(folderRes.status, 201);

    const putRes = await putPromise;
    const putMs = performance.now() - putStart;
    const putText = await putRes.text();
    assert.equal(putRes.status, 201, `Expected 201 for kit PUT, got ${putRes.status}: ${putText}`);
    const heavy = JSON.parse(putText);
    assert.equal(heavy.page.path, 'heavy.html');

    assert.ok(treeMs < 400, `GET /api/tree stalled during PUT render (${Math.round(treeMs)}ms vs PUT ${Math.round(putMs)}ms)`);
    assert.ok(listenersMs < 400, `GET /listeners stalled during PUT render (${Math.round(listenersMs)}ms)`);
    assert.ok(sseHeaderMs < 400, `GET /events SSE handshake stalled during PUT render (${Math.round(sseHeaderMs)}ms)`);
    assert.ok(mutMs < 500, `POST /folders stalled during PUT render (${Math.round(mutMs)}ms vs PUT ${Math.round(putMs)}ms)`);

    // Verify both the folder created mid-render and the newly rendered page exist cleanly.
    const finalTree = await (await fetch(`${baseUrl}/api/tree`, { headers })).json();
    assert.ok(finalTree.folders.some(f => f.entityId === 'bench' && f.path === 'during-render'));
    assert.ok(finalTree.pages.some(p => p.entityId === 'bench' && p.path === 'heavy.html'));
    assert.equal(finalTree.unassignedCount, 0);

    console.log(`Concurrent render timings: PUT=${Math.round(putMs)}ms | GET /tree=${Math.round(treeMs)}ms | GET /listeners=${Math.round(listenersMs)}ms | SSE handshake=${Math.round(sseHeaderMs)}ms | POST /folders=${Math.round(mutMs)}ms`);
  } finally {
    spawnSync('docker', ['rm', '--force', containerName], { stdio: 'ignore' });
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
    spawnSync('docker', [
      'run', '--rm', '--user', '0',
      '--mount', `type=bind,src=${fixture},dst=/fixture`,
      TEST_IMAGE, 'chown', '-hR', `${uid}:${gid}`, '/fixture',
    ], { stdio: 'ignore' });
    await rm(fixture, { recursive: true, force: true });
  }
});
