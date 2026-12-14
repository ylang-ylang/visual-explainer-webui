#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_DIR = join(REPO_ROOT, 'remote-app', 'builtin-skills');
const TEST_IMAGE = process.env.VE_PAGE_URLS_IMAGE || process.env.VE_SKILLS_IMAGE || 'visual-explainer-webui:local-debug';

function dockerImageAvailable(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitHealthy(baseUrl) {
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(new URL('/health', baseUrl), { signal: AbortSignal.timeout(1000) });
      if (res.status === 200 && await res.text() === 'ok') return;
    } catch {}
    await delay(500);
  }
  throw new Error('Disposable page-urls test container did not become healthy');
}

function bindMountArgs() {
  const bindFiles = [
    'server.mjs', 'catalog.mjs', 'anchors.mjs', 'comments.mjs', 'events.mjs',
    'accounts.mjs', 'agent-approval.mjs', 'approval-adapter.mjs', 'wordlist.mjs', 'history.mjs', 'skills.mjs', 'tokens.mjs', 'index.html',
  ];
  const args = [];
  for (const file of bindFiles) {
    args.push('--mount', `type=bind,src=${join(REPO_ROOT, 'remote-app', file)},dst=/opt/bridge/${file},readonly`);
  }
  args.push('--mount', `type=bind,src=${BUILTIN_DIR},dst=/opt/bridge/builtin-skills,readonly`);
  args.push('--mount', `type=bind,src=${join(REPO_ROOT, 'remote-app', 'static')},dst=/opt/bridge/static,readonly`);
  return args;
}

const HAS_DOCKER_IMAGE = dockerImageAvailable(TEST_IMAGE);

test('PAGE_TICKET_TTL_SECONDS rejects non-positive or non-integer values at startup', {
  skip: !HAS_DOCKER_IMAGE ? `Docker image ${TEST_IMAGE} not available` : false,
  timeout: 60000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 've-page-ttl-bad-'));
  const dataDir = join(fixture, 'data');
  const tokenPath = join(fixture, 'token');
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(tokenPath, randomBytes(32).toString('hex'), { mode: 0o444 });
    await chmod(fixture, 0o777);
    await chmod(dataDir, 0o777);
    for (const bad of ['0', '-5', '1.5', 'abc']) {
      const run = spawnSync('docker', [
        'run', '--rm',
        '--env', 'PUBLIC_URL=http://127.0.0.1:8080',
        '--env', 'VISUAL_EXPLAINER_OUTPUT_DIR=/data',
        '--env', 'TOKEN_FILE=/run/secrets/api_token',
        '--env', `PAGE_TICKET_TTL_SECONDS=${bad}`,
        '--mount', `type=bind,src=${dataDir},dst=/data`,
        '--mount', `type=bind,src=${tokenPath},dst=/run/secrets/api_token,readonly`,
        ...bindMountArgs(),
        TEST_IMAGE,
      ], { encoding: 'utf8', timeout: 15000 });
      assert.notEqual(run.status, 0, `Expected non-zero exit for PAGE_TICKET_TTL_SECONDS=${bad}`);
      assert.match(run.stderr + run.stdout, /PAGE_TICKET_TTL_SECONDS must be a positive integer/);
    }
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('API-key-bound /pages/k/* URLs, short-lived /pages/t/* & /versions/t/* tickets, legacy 404 retirement, and guest shares', {
  skip: !HAS_DOCKER_IMAGE ? `Docker image ${TEST_IMAGE} not available` : false,
  timeout: 180000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 've-page-urls-'));
  const dataDir = join(fixture, 'data');
  const tokenPath = join(fixture, 'token');
  const adminToken = randomBytes(32).toString('hex');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const containerName = `ve-page-urls-test-${randomBytes(5).toString('hex')}`;
  const ticketTtl = 2;

  await mkdir(dataDir, { recursive: true });
  await writeFile(tokenPath, adminToken, { mode: 0o444 });
  await chmod(fixture, 0o777);
  await chmod(dataDir, 0o777);

  const hmac = input => createHmac('sha256', adminToken).update(input).digest('hex');
  const doc = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1 id="h1">${title}</h1><p>${body}</p></main></body></html>\n`;

  function assertSecurityHeaders(res) {
    assert.equal(res.headers.get('content-security-policy'), "sandbox allow-scripts; frame-ancestors 'self'");
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-type') || '', /^text\/html/);
  }

  function assertKeyBoundUrl(urlStr, tokenId, filename) {
    const parsed = new URL(urlStr);
    assert.equal(parsed.origin, baseUrl);
    assert.ok(!urlStr.includes('ve_'), 'Page URL must never contain a raw ve_ secret');
    const expectedSig = hmac(`page-key:${tokenId}:${filename}`);
    assert.equal(parsed.pathname, `/pages/k/${encodeURIComponent(tokenId)}/${expectedSig}/${encodeURIComponent(filename)}`);
  }

  function assertPageTicketUrl(urlStr, filename) {
    const parsed = new URL(urlStr);
    assert.equal(parsed.origin, baseUrl);
    assert.ok(!urlStr.includes('ve_'), 'Ticket URL must never contain a raw ve_ secret');
    const parts = parsed.pathname.split('/');
    assert.equal(parts.length, 6, `Expected 6-part /pages/t/... URL, got ${parsed.pathname}`);
    assert.equal(parts[1], 'pages');
    assert.equal(parts[2], 't');
    assert.match(parts[3], /^\d+$/);
    assert.equal(decodeURIComponent(parts[5]), filename);
    assert.equal(parts[4], hmac(`page-exp:${parts[3]}:${filename}`));
    return Number(parts[3]);
  }

  function assertVersionTicketUrl(urlStr, filename, rev) {
    const parsed = new URL(urlStr);
    assert.equal(parsed.origin, baseUrl);
    const parts = parsed.pathname.split('/');
    assert.equal(parts.length, 7, `Expected 7-part /versions/t/... URL, got ${parsed.pathname}`);
    assert.equal(parts[1], 'versions');
    assert.equal(parts[2], 't');
    assert.match(parts[3], /^\d+$/);
    assert.equal(decodeURIComponent(parts[5]), filename);
    assert.equal(decodeURIComponent(parts[6]), rev);
    assert.equal(parts[4], hmac(`version-exp:${parts[3]}:${filename}:${rev}`));
    return Number(parts[3]);
  }

  let failed = false;
  try {
    execFileSync('docker', [
      'run', '--detach', '--name', containerName,
      '--publish', `127.0.0.1:${port}:${port}`,
      '--env', `PUBLIC_URL=${baseUrl}`,
      '--env', `PORT=${port}`,
      '--env', 'VISUAL_EXPLAINER_OUTPUT_DIR=/data',
      '--env', 'TOKEN_FILE=/run/secrets/api_token',
      '--env', `PAGE_TICKET_TTL_SECONDS=${ticketTtl}`,
      '--env', `VISUAL_EXPLAINER_WIDTHS=${process.env.VISUAL_EXPLAINER_WIDTHS || '1280'}`,
      '--mount', `type=bind,src=${dataDir},dst=/data`,
      '--mount', `type=bind,src=${tokenPath},dst=/run/secrets/api_token,readonly`,
      ...bindMountArgs(),
      TEST_IMAGE,
    ], { stdio: 'ignore' });

    await waitHealthy(baseUrl);

    async function req(path, { method = 'GET', auth = adminToken, body, raw, headers = {} } = {}) {
      const res = await fetch(new URL(path, baseUrl), {
        method,
        headers: {
          ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
          ...(body !== undefined && raw === undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch {}
      return { status: res.status, data, text, headers: res.headers, res };
    }

    // Create entities: folderA, subChild (anchored under folderA), folderB
    assert.equal((await req('/api/entities', { method: 'POST', body: { id: 'folder-a', name: 'Folder A' } })).status, 201);
    assert.equal((await req('/api/entities', { method: 'POST', body: { id: 'sub-child', name: 'Sub Child' } })).status, 201);
    assert.equal((await req('/api/entities', { method: 'POST', body: { id: 'folder-b', name: 'Folder B' } })).status, 201);
    assert.equal((await req('/api/moves', {
      method: 'POST',
      body: { source: { kind: 'folder', entityId: 'sub-child', path: '' }, destination: { entityId: 'folder-a', path: '' } },
    })).status, 200);

    const keyA = (await req('/api/entities/folder-a/tokens', { method: 'POST', body: { name: 'Key A', expiresIn: 3600 } })).data;
    const keyB = (await req('/api/entities/folder-b/tokens', { method: 'POST', body: { name: 'Key B', expiresIn: 3600 } })).data;
    const member = (await req('/api/accounts', { method: 'POST', body: { name: 'Member One', role: 'user' } })).data;

    // 1. Folder-scoped Agent PUT -> /pages/k/<tokenId>/<sig>/<filename>, unauthenticated GET/HEAD/embed work
    const putAlpha = await req('/api/entities/folder-a/files/alpha.html', {
      method: 'PUT', auth: keyA.secret, raw: doc('Alpha V1', 'ALPHA_BODY_1'),
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    assert.equal(putAlpha.status, 201);
    const alphaFile = putAlpha.data.page.filename;
    const alphaKeyUrl = putAlpha.data.page.url;
    assertKeyBoundUrl(alphaKeyUrl, keyA.token.id, alphaFile);
    assert.equal(putAlpha.data.render.structuredContent.url, alphaKeyUrl);

    const putBeta = await req('/api/entities/folder-a/files/beta.html', {
      method: 'PUT', auth: keyA.secret, raw: doc('Beta V1', 'BETA_BODY_1'),
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    assert.equal(putBeta.status, 201);
    const betaFile = putBeta.data.page.filename;
    const betaKeyUrl = putBeta.data.page.url;
    assertKeyBoundUrl(betaKeyUrl, keyA.token.id, betaFile);

    const getAlpha = await fetch(alphaKeyUrl);
    assert.equal(getAlpha.status, 200);
    assertSecurityHeaders(getAlpha);
    const alphaHtml = await getAlpha.text();
    assert.ok(alphaHtml.includes('ALPHA_BODY_1'));
    assert.ok(!alphaHtml.includes('data-ve-raft-bridge'));

    const getAlphaEmbed = await fetch(`${alphaKeyUrl}?embed=1`);
    assert.equal(getAlphaEmbed.status, 200);
    assertSecurityHeaders(getAlphaEmbed);
    assert.ok((await getAlphaEmbed.text()).includes('data-ve-raft-bridge'));

    const headAlpha = await fetch(alphaKeyUrl, { method: 'HEAD' });
    assert.equal(headAlpha.status, 200);
    assertSecurityHeaders(headAlpha);
    assert.equal(await headAlpha.text(), '');

    // Verify ALL agent endpoints return /pages/k/<tokenId>/... for this key
    const agentTree = (await req('/api/entities/folder-a/tree', { auth: keyA.secret })).data;
    assert.equal(agentTree.pages.find(p => p.filename === alphaFile).url, alphaKeyUrl);

    const agentAnchors = (await req(`/api/entities/folder-a/anchors?path=alpha.html`, { auth: keyA.secret })).data;
    assert.equal(agentAnchors.page.url, alphaKeyUrl);

    const agentPageAnchors = (await req(`/api/pages/${encodeURIComponent(alphaFile)}/anchors`, { auth: keyA.secret })).data;
    assert.equal(agentPageAnchors.page.url, alphaKeyUrl);

    const agentComments = (await req(`/api/entities/folder-a/comments?path=alpha.html`, { auth: keyA.secret })).data;
    assert.equal(agentComments.page.url, alphaKeyUrl);

    const agentPageComments = (await req(`/api/pages/${encodeURIComponent(alphaFile)}/comments`, { auth: keyA.secret })).data;
    assert.equal(agentPageComments.page.url, alphaKeyUrl);

    const agentVersions = (await req(`/api/entities/folder-a/versions?path=alpha.html`, { auth: keyA.secret })).data;
    assert.equal(agentVersions.page.url, alphaKeyUrl);
    assertVersionTicketUrl(agentVersions.versions[0].url, alphaFile, agentVersions.versions[0].revision);

    const agentPatch = (await req('/api/entities/folder-a/files/alpha.html', {
      method: 'PATCH', auth: keyA.secret, body: { path: 'renamed-alpha.html' },
    })).data;
    assert.equal(agentPatch.page.url, alphaKeyUrl);

    // Put a second version and restore via agent -> restore response also returns /pages/k/...
    const putAlphaV2 = await req('/api/entities/folder-a/files/renamed-alpha.html', {
      method: 'PUT', auth: keyA.secret, raw: doc('Alpha V2', 'ALPHA_BODY_2'),
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    assert.equal(putAlphaV2.status, 200);
    assert.equal(putAlphaV2.data.page.url, alphaKeyUrl);

    const agentRestore = await req(`/api/pages/${encodeURIComponent(alphaFile)}/restore`, {
      method: 'POST', auth: keyA.secret, body: { revision: putAlpha.data.revision },
    });
    assert.equal(agentRestore.status, 200);
    assert.equal(agentRestore.data.page.url, alphaKeyUrl);

    // 2. Strict per-file binding & tampering -> 404
    const alphaSig = hmac(`page-key:${keyA.token.id}:${alphaFile}`);
    const badSig = (alphaSig[0] === 'a' ? 'b' : 'a') + alphaSig.slice(1);
    for (const tamperedPath of [
      `/pages/k/${keyA.token.id}/${badSig}/${encodeURIComponent(alphaFile)}`,
      `/pages/k/${keyB.token.id}/${alphaSig}/${encodeURIComponent(alphaFile)}`,
      `/pages/k/00000000-0000-4000-8000-000000000000/${alphaSig}/${encodeURIComponent(alphaFile)}`,
      // Strict per-file binding: cannot reuse alpha's signature for beta in the same folder!
      `/pages/k/${keyA.token.id}/${alphaSig}/${encodeURIComponent(betaFile)}`,
      `/pages/k/${keyA.token.id}/${alphaSig}/missing.html`,
      `/pages/k/${keyA.token.id}/${alphaSig}/${encodeURIComponent(alphaFile.replace(/\.html$/, '.src.html'))}`,
    ]) {
      const rGet = await fetch(new URL(tamperedPath, baseUrl));
      assert.equal(rGet.status, 404, `Expected 404 for GET ${tamperedPath}`);
      const rHead = await fetch(new URL(tamperedPath, baseUrl), { method: 'HEAD' });
      assert.equal(rHead.status, 404, `Expected 404 for HEAD ${tamperedPath}`);
      assert.equal(await rHead.text(), '');
    }

    // 3. Scope check: moving within subtree keeps 200; moving out of scope or to Root -> 404
    // Move alpha into sub-child (anchored under folder-a) -> still in keyA scope!
    assert.equal((await req('/api/moves', {
      method: 'POST',
      body: { source: { kind: 'page', filename: alphaFile }, destination: { entityId: 'sub-child', path: '' } },
    })).status, 200);
    assert.equal((await fetch(alphaKeyUrl)).status, 200, 'Page moved into descendant anchor stays in keyA scope');

    // Move alpha out to folder-b -> immediately 404 for keyA!
    assert.equal((await req('/api/moves', {
      method: 'POST',
      body: { source: { kind: 'page', filename: alphaFile }, destination: { entityId: 'folder-b', path: '' } },
    })).status, 200);
    const outOfScopeGet = await fetch(alphaKeyUrl);
    assert.equal(outOfScopeGet.status, 404);
    assert.ok((await outOfScopeGet.text()).includes('Page link unavailable'));
    const outOfScopeHead = await fetch(alphaKeyUrl, { method: 'HEAD' });
    assert.equal(outOfScopeHead.status, 404);
    assert.equal(await outOfScopeHead.text(), '');

    // Move alpha to Root (unassigned) -> still 404 for keyA!
    assert.equal((await req('/api/moves', {
      method: 'POST',
      body: { source: { kind: 'page', filename: alphaFile }, destination: { entityId: null, path: '' } },
    })).status, 200);
    assert.equal((await fetch(alphaKeyUrl)).status, 404);

    // Move alpha back into folder-a -> 200 again!
    assert.equal((await req('/api/moves', {
      method: 'POST',
      body: { source: { kind: 'page', filename: alphaFile }, destination: { entityId: 'folder-a', path: '' } },
    })).status, 200);
    assert.equal((await fetch(alphaKeyUrl)).status, 200);

    // Delete beta -> keyA URL for beta immediately returns 404!
    assert.equal((await fetch(betaKeyUrl)).status, 200);
    assert.equal((await req(`/api/pages/${encodeURIComponent(betaFile)}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(betaKeyUrl)).status, 404);

    // 4. Expiring an agent key -> 410 Gone (and revoking it transitions 410 -> 404!)
    const expKey = (await req('/api/entities/folder-a/tokens', { method: 'POST', body: { name: 'Short Key', expiresIn: 1 } })).data;
    const expTree = (await req('/api/entities/folder-a/tree', { auth: expKey.secret })).data;
    const expKeyUrl = expTree.pages.find(p => p.filename === alphaFile).url;
    assertKeyBoundUrl(expKeyUrl, expKey.token.id, alphaFile);
    assert.equal((await fetch(expKeyUrl)).status, 200);

    await delay(1200);
    const expiredKeyGet = await fetch(expKeyUrl);
    assert.equal(expiredKeyGet.status, 410, 'Expired agent key page link must return 410 Gone');
    assert.ok((await expiredKeyGet.text()).includes('Page link expired'));
    const expiredKeyHead = await fetch(expKeyUrl, { method: 'HEAD' });
    assert.equal(expiredKeyHead.status, 410);
    assert.equal(await expiredKeyHead.text(), '');

    // Revoking the expired key turns 410 -> 404
    assert.equal((await req(`/api/entities/folder-a/tokens/${expKey.token.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(expKeyUrl)).status, 404);

    // 5. Revoking an active agent key -> immediately 404
    assert.equal((await fetch(alphaKeyUrl)).status, 200);
    assert.equal((await req(`/api/entities/folder-a/tokens/${keyA.token.id}`, { method: 'DELETE' })).status, 204);
    const revokedGet = await fetch(alphaKeyUrl);
    assert.equal(revokedGet.status, 404);
    assert.ok((await revokedGet.text()).includes('Page link unavailable'));
    const revokedHead = await fetch(alphaKeyUrl, { method: 'HEAD' });
    assert.equal(revokedHead.status, 404);
    assert.equal(await revokedHead.text(), '');

    // 6. Legacy permanent URLs (/pages/<64-hex>/<filename> & /versions/<64-hex>/<filename>/<rev>) MUST return 404!
    const legacyPageSig = hmac(`page:${alphaFile}`);
    const legacyVerSig = hmac(`version:${alphaFile}:${putAlpha.data.revision}`);
    for (const legacyPath of [
      `/pages/${legacyPageSig}/${encodeURIComponent(alphaFile)}`,
      `/versions/${legacyVerSig}/${encodeURIComponent(alphaFile)}/${putAlpha.data.revision}`,
    ]) {
      assert.equal((await fetch(new URL(legacyPath, baseUrl))).status, 404, `Legacy GET ${legacyPath} must be 404`);
      const headRes = await fetch(new URL(legacyPath, baseUrl), { method: 'HEAD' });
      assert.equal(headRes.status, 404, `Legacy HEAD ${legacyPath} must be 404`);
      assert.equal(await headRes.text(), '');
    }

    // 7. Short-lived signed preview tickets (/pages/t/<exp>/<sig>/<filename> & /versions/t/<exp>/<sig>/<filename>/<rev>)
    // Create an independent guest share link before waiting for ticket TTL expiry
    const guestShare = (await req(`/api/pages/${encodeURIComponent(alphaFile)}/shares`, {
      method: 'POST', body: { expiresIn: 3600, label: 'Independent Guest Share' },
    })).data;
    assert.match(guestShare.url, /\/s\/[A-Za-z0-9_-]{43}$/);

    // Admin /api/tree, /api/pages, /api/pages/:id, member account, viewer cookie, MCP all return /pages/t/...
    const adminTree = (await req('/api/tree')).data;
    const adminTreeUrl = adminTree.pages.find(p => p.filename === alphaFile).url;
    const adminPagesUrl = (await req('/api/pages')).data.pages.find(p => p.filename === alphaFile).url;
    const adminSingleUrl = (await req(`/api/pages/${encodeURIComponent(alphaFile)}`)).data.page.url;
    const memberTreeUrl = (await req('/api/tree', { auth: member.secret })).data.pages.find(p => p.filename === alphaFile).url;

    const viewerKey = hmac('viewer-access');
    const viewerRedirect = await fetch(new URL(`/?access=${viewerKey}`, baseUrl), { redirect: 'manual' });
    const viewerCookie = viewerRedirect.headers.get('set-cookie').split(';')[0];
    const viewerTreeUrl = (await req('/api/tree', { auth: null, headers: { Cookie: viewerCookie } })).data.pages.find(p => p.filename === alphaFile).url;

    const mcpRes = await req('/mcp', {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' },
      body: {
        jsonrpc: '2.0', id: 7, method: 'tools/call',
        params: { name: 'visual_explainer_render_html', arguments: { filename: 'mcp-ticket-check.html', html: doc('MCP Ticket', 'MCP_TICKET_BODY') } },
      },
    });
    assert.equal(mcpRes.status, 200);
    const mcpUrl = mcpRes.data.result.structuredContent.url;
    assertPageTicketUrl(mcpUrl, 'mcp-ticket-check.html');
    assert.equal((await fetch(mcpUrl)).status, 200);

    for (const u of [adminTreeUrl, adminPagesUrl, adminSingleUrl, memberTreeUrl, viewerTreeUrl]) {
      assertPageTicketUrl(u, alphaFile);
    }

    const versionList = (await req(`/api/pages/${encodeURIComponent(alphaFile)}/versions`)).data.versions;
    const versionTicketUrl = versionList[0].url;
    assertVersionTicketUrl(versionTicketUrl, alphaFile, versionList[0].revision);

    // Valid before expiry (GET, HEAD, ?embed=1)
    const ticketGet = await fetch(adminSingleUrl);
    assert.equal(ticketGet.status, 200);
    assertSecurityHeaders(ticketGet);
    assert.ok((await ticketGet.text()).includes('ALPHA_BODY_1'));
    const ticketEmbed = await fetch(`${adminSingleUrl}?embed=1`);
    assert.equal(ticketEmbed.status, 200);
    assert.ok((await ticketEmbed.text()).includes('data-ve-raft-bridge'));
    const ticketHead = await fetch(adminSingleUrl, { method: 'HEAD' });
    assert.equal(ticketHead.status, 200);
    assert.equal(await ticketHead.text(), '');

    const verGet = await fetch(versionTicketUrl);
    assert.equal(verGet.status, 200);
    assertSecurityHeaders(verGet);
    const verHead = await fetch(versionTicketUrl, { method: 'HEAD' });
    assert.equal(verHead.status, 200);
    assert.equal(await verHead.text(), '');

    // Tampered tickets -> 404
    const parsedTicket = new URL(adminSingleUrl);
    const [, , , tExp, tSig] = parsedTicket.pathname.split('/');
    for (const badTicket of [
      `/pages/t/${Number(tExp) + 100}/${tSig}/${encodeURIComponent(alphaFile)}`,
      `/pages/t/notanumber/${tSig}/${encodeURIComponent(alphaFile)}`,
      `/pages/t/${tExp}/${'0'.repeat(64)}/${encodeURIComponent(alphaFile)}`,
      `/pages/t/${tExp}/${tSig}/mcp-ticket-check.html`,
      `/versions/t/${Number(tExp) + 100}/${'0'.repeat(64)}/${encodeURIComponent(alphaFile)}/${versionList[0].revision}`,
    ]) {
      assert.equal((await fetch(new URL(badTicket, baseUrl))).status, 404, `Expected 404 for ${badTicket}`);
    }

    // Wait for PAGE_TICKET_TTL_SECONDS=2 to expire -> both page & version tickets return 410 Gone!
    await delay(2300);
    const expiredPageGet = await fetch(adminSingleUrl);
    assert.equal(expiredPageGet.status, 410, 'Expired /pages/t/* ticket must return 410 Gone');
    assert.ok((await expiredPageGet.text()).includes('Preview link expired'));
    const expiredPageHead = await fetch(adminSingleUrl, { method: 'HEAD' });
    assert.equal(expiredPageHead.status, 410);
    assert.equal(await expiredPageHead.text(), '');

    const expiredVerGet = await fetch(versionTicketUrl);
    assert.equal(expiredVerGet.status, 410, 'Expired /versions/t/* ticket must return 410 Gone');
    assert.ok((await expiredVerGet.text()).includes('Preview link expired'));
    const expiredVerHead = await fetch(versionTicketUrl, { method: 'HEAD' });
    assert.equal(expiredVerHead.status, 410);
    assert.equal(await expiredVerHead.text(), '');

    // Fresh API call mints working new tickets immediately
    const refreshedPageUrl = (await req(`/api/pages/${encodeURIComponent(alphaFile)}`)).data.page.url;
    assert.notEqual(refreshedPageUrl, adminSingleUrl);
    assert.equal((await fetch(refreshedPageUrl)).status, 200);
    const refreshedVerUrl = (await req(`/api/pages/${encodeURIComponent(alphaFile)}/versions`)).data.versions[0].url;
    assert.notEqual(refreshedVerUrl, versionTicketUrl);
    assert.equal((await fetch(refreshedVerUrl)).status, 200);

    // 8. Guest Share /s/<token> remains completely independent (200 while tickets expired & key revoked; 404 on revoke)
    const guestGet = await fetch(guestShare.url);
    assert.equal(guestGet.status, 200);
    assertSecurityHeaders(guestGet);
    assert.ok((await guestGet.text()).includes('ALPHA_BODY_1'));
    assert.equal((await req(`/api/pages/${encodeURIComponent(alphaFile)}/shares/${guestShare.share.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(guestShare.url)).status, 404);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (failed) {
      try {
        console.error(execFileSync('docker', ['logs', containerName], { encoding: 'utf8' }));
      } catch {}
    }
    try { execFileSync('docker', ['rm', '--force', containerName], { stdio: 'ignore' }); } catch {}
    try {
      execFileSync('docker', [
        'run', '--rm', '--user', '0',
        '--mount', `type=bind,src=${fixture},dst=/fixture`,
        TEST_IMAGE, 'chown', '-hR', `${process.getuid()}:${process.getgid()}`, '/fixture',
      ], { stdio: 'ignore' });
    } catch {}
    await rm(fixture, { recursive: true, force: true }).catch(() => {});
  }
});
