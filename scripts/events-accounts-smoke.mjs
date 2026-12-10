import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.equal(process.env.VE_EVENTS_ACCOUNTS_SMOKE, '1', 'Run through scripts/events-accounts-check.sh');
const base = new URL(process.env.PUBLIC_URL);
assert.ok(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
const dataDir = process.env.VISUAL_EXPLAINER_OUTPUT_DIR ?? '/data';
const adminToken = (await readFile(process.env.TOKEN_FILE ?? '/run/secrets/api_token', 'utf8')).trim();
const viewerKey = createHmac('sha256', adminToken).update('viewer-access').digest('hex');
const phase = process.env.VE_EVENTS_ACCOUNTS_PHASE || 'main';
const checkpointPath = join(dataDir, '.events-accounts-checkpoint.json');

async function req(path, { method = 'GET', token = adminToken, body, headers = {}, raw = false } = {}) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text, headers: res.headers };
}

function openSse(path, token) {
  return new Promise((resolve, reject) => {
    const target = new URL(path, base);
    const events = [];
    const waiters = [];
    let buffer = '';
    const r = httpRequest(target, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    }, res => {
      if (res.statusCode !== 200) {
        reject(new Error(`Expected 200 SSE, got ${res.statusCode}`));
        res.resume();
        return;
      }
      let connected = false;
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        let sep;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (block.startsWith(': connected')) {
            if (!connected) {
              connected = true;
              resolve(handle);
            }
            continue;
          }
          if (block.startsWith(':')) continue;
          let id = '', event = '', dataStr = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('id: ')) id = line.slice(4);
            else if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) dataStr += (dataStr ? '\n' : '') + line.slice(6);
          }
          if (dataStr) {
            const parsed = { id, event, data: JSON.parse(dataStr) };
            events.push(parsed);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(parsed)) {
                const w = waiters.splice(i, 1)[0];
                clearTimeout(w.timer);
                w.resolve(parsed);
              }
            }
          }
        }
      });
    });
    const handle = {
      events,
      waitFor(pred, timeoutMs = 10000) {
        const hit = events.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((resWait, rejWait) => {
          const entry = {
            pred,
            resolve: resWait,
            timer: setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rejWait(new Error('Timed out waiting for SSE event'));
            }, timeoutMs),
          };
          waiters.push(entry);
        });
      },
      close() {
        r.destroy();
      },
    };
    r.on('error', err => {
      if (!r.destroyed) reject(err);
    });
    r.end();
  });
}

if (phase === 'persistence') {
  const saved = JSON.parse(await readFile(checkpointPath, 'utf8'));
  const ownerSession = await req('/api/session');
  assert.equal(ownerSession.status, 200);
  assert.equal(ownerSession.data.name, 'Lead Owner');
  const bobSession = await req('/api/session', { token: saved.bobSecret });
  assert.equal(bobSession.status, 200);
  assert.equal(bobSession.data.role, 'admin');
  assert.equal(bobSession.data.name, 'Bob');
  assert.equal((await req('/api/accounts', { token: saved.bobSecret })).status, 200);
  assert.equal((await req('/api/session', { token: saved.aliceSecret })).status, 401);

  const activeGuest = await fetch(saved.activeShareUrl);
  assert.equal(activeGuest.status, 200);
  assert.ok((await activeGuest.text()).includes('Events and Accounts Demo'));

  const expiredGuest = await fetch(saved.expiredShareUrl);
  assert.equal(expiredGuest.status, 410);
  assert.ok((await expiredGuest.text()).includes('expired'));

  console.log('PASS events/accounts/shares persistence across restart (renamed owner, admin account, deleted user denied, active share 200, expired share 410)');
  process.exit(0);
}

// 1. Setup folders and diagram
const folderA = (await req('/api/entities', { method: 'POST', body: { id: 'events-a', name: 'Events Alpha' } })).data.entity;
const folderB = (await req('/api/entities', { method: 'POST', body: { id: 'events-b', name: 'Events Beta' } })).data.entity;
const keyAData = (await req(`/api/entities/${folderA.id}/tokens`, { method: 'POST', body: { name: 'Alpha Watcher', expiresIn: 3600 } })).data;
const keyA = keyAData.secret;
const keyAId = keyAData.token.id;
const keyB = (await req(`/api/entities/${folderB.id}/tokens`, { method: 'POST', body: { expiresIn: 3600 } })).data.secret;

const demoHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Events and Accounts Demo</title></head>
<body><main><h1>Events and Accounts Demo</h1><p id="p1">Latency target is 50ms.</p></main></body></html>`;

const pub = await req(`/api/entities/${folderA.id}/files/report.html`, {
  method: 'PUT', token: keyA, raw: true, body: demoHtml,
  headers: { 'Content-Type': 'text/html; charset=utf-8' },
});
assert.equal(pub.status, 201, pub.text);
const filename = pub.data.page.filename;

// 2. SSE + IP host deduplication + scope isolation + timeout + automatic comment.created
assert.equal((await req(`/api/entities/${folderA.id}/events`, { token: null })).status, 401);
assert.equal((await req(`/api/entities/${folderA.id}/events`, { token: keyB })).status, 403);
assert.equal((await req(`/api/entities/${folderA.id}/events?events=not.valid`, { token: keyA })).status, 400);

// Legacy viewer cannot subscribe to events
const viewerAccess = await fetch(new URL(`/?access=${viewerKey}`, base), { redirect: 'manual' });
const viewerCookie = viewerAccess.headers.get('set-cookie').split(';')[0];
assert.equal((await req(`/api/entities/${folderA.id}/events`, { token: null, headers: { Cookie: viewerCookie } })).status, 403);

// One-shot timeout returns 204
const timedOut = await req(`/api/entities/${folderA.id}/events?events=comment.dispatch&once=1&timeout=1&client=probe`, { token: keyA });
assert.equal(timedOut.status, 204);

// watch.sh endpoint requires auth and returns POSIX shell script
assert.equal((await req('/api/visual-explainer/watch.sh', { token: null })).status, 401);
const watchRes = await req('/api/visual-explainer/watch.sh', { token: keyA });
assert.equal(watchRes.status, 200);
assert.ok(watchRes.headers.get('content-type').startsWith('text/x-shellscript'));
assert.ok(watchRes.text.startsWith('#!/bin/sh\n'));
assert.ok(watchRes.text.includes('--skills-rev'), 'watch.sh must support --skills-rev');

// skillsRev piggyback on /api/visual-explainer, /templates, PUT, and /changes incremental diff
const origIdx = await req('/api/visual-explainer', { token: keyA });
assert.equal(origIdx.status, 200);
const currentSkillsRev = origIdx.data.skillsRev;
assert.match(currentSkillsRev, /^v\d+-[0-9a-f]{8}$/, `Expected valid skillsRev, got ${currentSkillsRev}`);
const tplList = await req('/api/visual-explainer/templates', { token: keyA });
assert.equal(tplList.status, 200);
assert.equal(tplList.data.skillsRev, currentSkillsRev);
assert.equal(pub.data.skillsRev, currentSkillsRev, 'PUT response must piggyback skillsRev');
const noChanges = await req(`/api/visual-explainer/changes?since=${encodeURIComponent(currentSkillsRev)}`, { token: keyA });
assert.equal(noChanges.status, 200);
assert.equal(noChanges.data.upToDate, true);
assert.equal(noChanges.data.skillsRev, currentSkillsRev);
const resetChanges = await req('/api/visual-explainer/changes?since=v0-deadbeef', { token: keyA });
assert.equal(resetChanges.status, 200);
assert.equal(resetChanges.data.upToDate, false);
assert.equal(resetChanges.data.resetRequired, true);

// Instant disconnect on key revocation (401), expiry update (401), and folder deletion (404)
{
  const revTok = (await req(`/api/entities/${folderA.id}/tokens`, { method: 'POST', body: { expiresIn: 3600 } })).data;
  const revWait = req(`/api/entities/${folderA.id}/events?once=1&timeout=30&client=rev-probe`, { token: revTok.secret });
  await new Promise(r => setTimeout(r, 120));
  assert.equal((await req(`/api/entities/${folderA.id}/tokens/${revTok.token.id}`, { method: 'DELETE' })).status, 204);
  const revRes = await revWait;
  assert.equal(revRes.status, 401);
  assert.match(revRes.data.error, /revoked/i);

  const expTok = (await req(`/api/entities/${folderA.id}/tokens`, { method: 'POST', body: { expiresIn: 3600 } })).data;
  const expWait = req(`/api/entities/${folderA.id}/events?once=1&timeout=30&client=exp-probe`, { token: expTok.secret });
  await new Promise(r => setTimeout(r, 120));
  assert.equal((await req(`/api/entities/${folderA.id}/tokens/${expTok.token.id}`, { method: 'PATCH', body: { expiresIn: 1 } })).status, 200);
  const expRes = await expWait;
  assert.equal(expRes.status, 401);
  assert.match(expRes.data.error, /expired/i);

  const doomedFolder = (await req('/api/entities', { method: 'POST', body: { id: 'events-doomed', name: 'Doomed Folder' } })).data.entity;
  const doomedTok = (await req(`/api/entities/${doomedFolder.id}/tokens`, { method: 'POST', body: { expiresIn: 3600 } })).data;
  const delWait = req(`/api/entities/${doomedFolder.id}/events?once=1&timeout=30&client=del-probe`, { token: doomedTok.secret });
  await new Promise(r => setTimeout(r, 120));
  assert.equal((await req(`/api/entities/${doomedFolder.id}`, { method: 'DELETE' })).status, 204);
  const delRes = await delWait;
  assert.equal(delRes.status, 404);
  assert.match(delRes.data.error, /deleted/i);
}

const sse1 = await openSse(`/api/entities/${folderA.id}/events?path=report.html&client=runner-1&skillsRev=v0-00000000`, keyA);
const sse2 = await openSse(`/api/entities/${folderA.id}/events?client=runner-2`, keyA);

try {
  const listeners = await req(`/api/pages/${encodeURIComponent(filename)}/listeners`);
  assert.equal(listeners.status, 200);
  assert.equal(listeners.data.listeners.hostCount, 1, 'Two connections from same IP must deduplicate to 1 host');
  assert.equal(listeners.data.listeners.connectionCount, 2);
  assert.deepEqual([...listeners.data.listeners.hosts[0].clients].sort(), ['runner-1', 'runner-2']);

  // Global Distributed Keys API RBAC + live Listening activity per key
  assert.equal((await req('/api/keys', { token: null })).status, 401);
  assert.equal((await req('/api/keys', { token: null, headers: { Cookie: viewerCookie } })).status, 403);
  assert.equal((await req('/api/keys', { token: keyA })).status, 403);
  const adminKeysListening = await req('/api/keys');
  assert.equal(adminKeysListening.status, 200);
  assert.ok(Array.isArray(adminKeysListening.data.folderKeys));
  assert.ok(Array.isArray(adminKeysListening.data.shares));
  assert.ok(Array.isArray(adminKeysListening.data.skillKeys));
  const keyAEntry = adminKeysListening.data.folderKeys.find(k => k.id === keyAId);
  assert.ok(keyAEntry, 'GET /api/keys must include folder keyA');
  assert.equal(keyAEntry.entityId, folderA.id);
  assert.equal(keyAEntry.entityName, 'Events Alpha');
  assert.equal(keyAEntry.active, true);
  assert.equal(keyAEntry.state, 'listening');
  assert.equal(keyAEntry.listeningCount, 2);
  assert.equal(keyAEntry.workingCount, 0);
  assert.equal('hash' in keyAEntry, false);
  assert.equal('secret' in keyAEntry, false);

  // Human comment triggers comment.created on SSE with piggybacked skillsRev and skillsChanged flag for stale watcher
  const c1 = await req(`/api/pages/${encodeURIComponent(filename)}/comments`, {
    method: 'POST', body: { body: 'Check the 50ms budget.' },
  });
  assert.equal(c1.status, 201);
  const createdEv = await sse1.waitFor(e => e.event === 'comment.created');
  assert.equal(createdEv.data.threadId, c1.data.thread.id);
  assert.equal(createdEv.data.skillsRev, currentSkillsRev, 'Comment event must piggyback skillsRev');
  assert.equal(createdEv.data.skillsChanged, true, 'Stale skillsRev subscriber must receive skillsChanged: true');
  assert.ok(String(createdEv.data.changesUrl || '').includes('since=v0-00000000'));
  const beforeDispatchId = createdEv.id;

  // Accounts API rejects 'viewer' role
  const badRole = await req('/api/accounts', { method: 'POST', body: { name: 'Bad', role: 'viewer' } });
  assert.equal(badRole.status, 400);

  // 3. Real Chromium verification (SSE Send, Owner rename, Users dialog, User session, Guest Share links)
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const ownerCtx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const ownerPage = await ownerCtx.newPage();
    const errors = [];
    ownerPage.on('pageerror', err => errors.push(err.message));

    await ownerPage.goto(base.href);
    await ownerPage.fill('#key', adminToken);
    await ownerPage.click('#login-submit');
    await ownerPage.waitForSelector('.report[aria-current="page"]', { state: 'attached' });
    await ownerPage.waitForSelector('#preview:not([hidden])');

    // Top-toolbar host status dot lights up GREEN automatically even while Comments drawer is CLOSED!
    await ownerPage.waitForSelector('#comments-host-dot.is-listening[data-state="listening"]', { state: 'visible' });
    assert.equal(await ownerPage.locator('#comments-panel').isVisible(), false, 'Comments drawer must still be closed when toolbar dot activates');

    // File API shows keyless short prompt; approved one-time pickup instructions include zero-idle-token watch.sh background watcher, closed-loop updates & key-lifetime stop rules
    await ownerPage.click('#viewer-api');
    await ownerPage.waitForFunction(() => !document.querySelector('#copy-api').disabled);
    const shortPayloadText = await ownerPage.locator('#api-payload').inputValue();
    assert.ok(shortPayloadText.includes(`/api/entities/${folderA.id}/agent/requests`), 'File API prompt must use keyless /agent/requests');
    assert.ok(shortPayloadText.includes('"file":"report.html"'), 'File API prompt must scope to report.html');
    assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(shortPayloadText), false, 'File API prompt must never embed a raw ve_ key');

    const fileApprovalReq = await req(`/api/entities/${folderA.id}/agent/requests`, {
      method: 'POST', token: null, body: { label: 'Events Watch Agent', ttl_seconds: 3600, sliding: false, file: 'report.html' },
    });
    assert.equal(fileApprovalReq.status, 201, fileApprovalReq.text);
    const fileApprovalRes = await req(`/api/entities/${folderA.id}/agent/requests/${fileApprovalReq.data.request_id}/approve`, {
      method: 'POST', body: {},
    });
    assert.equal(fileApprovalRes.status, 200, fileApprovalRes.text);
    const approvedApiTokenId = fileApprovalRes.data.token.id;
    const filePickup = await req(`/api/entities/${folderA.id}/agent/requests/${fileApprovalReq.data.request_id}`, {
      token: fileApprovalReq.data.poll_token,
    });
    assert.equal(filePickup.status, 200, filePickup.text);
    assert.match(filePickup.data.token, /^ve_/);
    const payloadText = filePickup.data.instructions;
    assert.ok(payloadText.includes('/api/visual-explainer/watch.sh') && payloadText.includes(`./ve-watch.sh --url '${base.origin}/api/entities/${folderA.id}/events'`), 'Approved File API instructions must include watch.sh download and watcher command');
    assert.ok(payloadText.includes('zero idle tokens') && payloadText.includes('key_expired') && payloadText.includes('--after <eventId>'), 'Approved File API instructions must instruct zero-idle-token watch.sh lifecycle and stop rules');
    await ownerPage.click('[data-close="api-dialog"]');

    // Open comments panel -> verify 1 host & NO redundant Send button -> posting a comment directly wakes ?once=1 + SSE!
    await ownerPage.click('#comments-toggle');
    await ownerPage.waitForSelector('#comments-panel:not([hidden])');
    await ownerPage.waitForFunction(() => document.querySelector('#comments-hosts-text')?.textContent === '1 host');
    assert.equal(await ownerPage.locator('#comments-dispatch').count(), 0, 'Redundant Send button must be removed from Comments UI');

    const onceCreatedPromise = req(`/api/entities/${folderA.id}/events?path=report.html&once=1&timeout=15&client=oneshot`, { token: keyA });
    await new Promise(r => setTimeout(r, 120));
    await ownerPage.fill('#comment-input', 'Direct post wakes watcher immediately.');
    await ownerPage.click('#comment-submit');

    const [onceCreatedRes, sse1Created, sse2Created] = await Promise.all([
      onceCreatedPromise,
      sse1.waitFor(e => e.event === 'comment.created' && e.data?.thread?.body === 'Direct post wakes watcher immediately.'),
      sse2.waitFor(e => e.event === 'comment.created' && e.data?.thread?.body === 'Direct post wakes watcher immediately.'),
    ]);
    assert.equal(onceCreatedRes.status, 200);
    assert.equal(onceCreatedRes.data.type, 'comment.created');
    assert.equal(sse1Created.id, onceCreatedRes.data.id);
    assert.equal(sse2Created.id, onceCreatedRes.data.id);

    // Backend POST /dispatch API remains backwards-compatible for direct API callers
    const oncePromise = req(`/api/entities/${folderA.id}/events?path=report.html&events=comment.dispatch&once=1&timeout=15&client=oneshot-dispatch`, { token: keyA });
    await new Promise(r => setTimeout(r, 120));
    const dispatchApiRes = await req(`/api/pages/${encodeURIComponent(filename)}/comments/dispatch`, { method: 'POST', body: {} });
    assert.equal(dispatchApiRes.status, 200);

    const [onceRes, sse1Dispatch, sse2Dispatch] = await Promise.all([
      oncePromise,
      sse1.waitFor(e => e.event === 'comment.dispatch'),
      sse2.waitFor(e => e.event === 'comment.dispatch'),
    ]);
    assert.equal(onceRes.status, 200);
    assert.equal(onceRes.data.type, 'comment.dispatch');
    assert.equal(onceRes.data.openCount, 2);
    assert.ok(onceRes.data.summary.includes('Check the 50ms budget.'));
    assert.equal(sse1Dispatch.id, onceRes.data.id);
    assert.equal(sse2Dispatch.id, onceRes.data.id);

    // Replay with Last-Event-ID immediately returns the missed dispatch event
    const replay = await req(`/api/entities/${folderA.id}/events?events=comment.dispatch&once=1&timeout=5`, {
      token: keyA, headers: { 'Last-Event-ID': beforeDispatchId },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.id, onceRes.data.id);

    // Close SSE streams -> once=1 deliveries left keyA in active Working grace lease!
    sse1.close();
    sse2.close();
    await new Promise(r => setTimeout(r, 150));
    const afterClose = await req(`/api/pages/${encodeURIComponent(filename)}/listeners`);
    assert.equal(afterClose.data.listeners.connectionCount, 0);
    assert.equal(afterClose.data.listeners.listeningCount, 0);
    assert.equal(afterClose.data.listeners.workingCount, 1);
    assert.equal(afterClose.data.listeners.hostCount, 1);
    assert.equal(afterClose.data.listeners.hosts[0].state, 'working');

    // GET /api/keys reflects live Working grace lease per key
    const adminKeysWorking = await req('/api/keys');
    assert.equal(adminKeysWorking.status, 200);
    const keyAWorking = adminKeysWorking.data.folderKeys.find(k => k.id === keyAId);
    assert.equal(keyAWorking?.state, 'working');
    assert.ok(keyAWorking?.workingCount >= 1);
    assert.equal(keyAWorking?.listeningCount, 0);

    // Verify drawer pill shows '1 host · Working' (.hosts-pill.working) and top-toolbar dot shows amber (.is-working) even after closing drawer!
    await ownerPage.evaluate(() => refreshListeners());
    await ownerPage.waitForFunction(() => document.querySelector('#comments-hosts-text')?.textContent === '1 host · Working');
    assert.equal(await ownerPage.locator('#comments-hosts.working').count(), 1);
    await ownerPage.click('#comments-close');
    await ownerPage.waitForSelector('#comments-panel', { state: 'hidden' });
    await ownerPage.waitForSelector('#comments-host-dot.is-working[data-state="working"]', { state: 'visible' });

    // Reconnecting an SSE watcher with keyA supersedes Working -> back to Listening (green dot, '1 host')!
    const sseReconnect = await openSse(`/api/entities/${folderA.id}/events?client=runner-back`, keyA);
    try {
      const afterReconnect = await req(`/api/pages/${encodeURIComponent(filename)}/listeners`);
      assert.equal(afterReconnect.data.listeners.listeningCount, 1);
      assert.equal(afterReconnect.data.listeners.workingCount, 0);
      assert.equal(afterReconnect.data.listeners.hostCount, 1);
      await ownerPage.evaluate(() => refreshListeners());
      await ownerPage.waitForSelector('#comments-host-dot.is-listening[data-state="listening"]', { state: 'visible' });
    } finally {
      sseReconnect.close();
    }
    // Once the non-once SSE closes without a once=1 delivery, hostCount drops cleanly to 0 and toolbar dot hides!
    await new Promise(r => setTimeout(r, 150));
    const afterDrop = await req(`/api/pages/${encodeURIComponent(filename)}/listeners`);
    assert.equal(afterDrop.data.listeners.hostCount, 0);
    assert.equal(afterDrop.data.listeners.connectionCount, 0);
    assert.equal(afterDrop.data.listeners.workingCount, 0);
    await ownerPage.evaluate(() => refreshListeners());
    await ownerPage.waitForSelector('#comments-host-dot', { state: 'hidden' });

    // Owner self-rename via sidebar #account-self
    await ownerPage.click('#account-self');
    await ownerPage.waitForSelector('#rename-self-dialog[open]');
    await ownerPage.fill('#rename-self-input', 'Lead Owner');
    await ownerPage.click('#rename-self-submit');
    await ownerPage.waitForSelector('#rename-self-dialog', { state: 'hidden' });
    assert.equal(await ownerPage.locator('#account-self-name').innerText(), 'Lead Owner');
    assert.equal((await req('/api/session')).data.name, 'Lead Owner');

    // Admin Users dialog: verify ONLY User & Admin roles exist, create Alice (user) and Bob (admin)
    await ownerPage.click('#accounts-open');
    await ownerPage.waitForSelector('#accounts-dialog[open]');
    const roleOptions = await ownerPage.locator('#account-new-role option').evaluateAll(opts => opts.map(o => o.value));
    assert.deepEqual(roleOptions, ['user', 'admin'], 'Account roles must be strictly user and admin');

    await ownerPage.fill('#account-new-name', 'Alice');
    await ownerPage.selectOption('#account-new-role', 'user');
    await ownerPage.click('#account-create-submit');
    await ownerPage.waitForSelector('#account-created-box:not([hidden])');
    const aliceSecret = await ownerPage.locator('#account-created-secret').inputValue();
    assert.match(aliceSecret, /^ve_usr_/);

    await ownerPage.fill('#account-new-name', 'Bob');
    await ownerPage.selectOption('#account-new-role', 'admin');
    await ownerPage.click('#account-create-submit');
    await ownerPage.waitForFunction((prev) => document.querySelector('#account-created-secret')?.value !== prev, aliceSecret);
    const bobSecret = await ownerPage.locator('#account-created-secret').inputValue();
    assert.match(bobSecret, /^ve_usr_/);

    await ownerPage.click('[data-close="accounts-dialog"]');
    await ownerPage.waitForSelector('#accounts-dialog', { state: 'hidden' });
    await ownerPage.waitForFunction(() => document.querySelector('#account-created-secret')?.value === '');
    assert.equal(await ownerPage.locator('#account-created-secret').inputValue(), '', 'Secret must be cleared on dialog close');

    // Bob (admin) can access /api/accounts
    assert.equal((await req('/api/accounts', { token: bobSecret })).status, 200);

    // Alice (user) signs in via UI in a fresh context
    const aliceCtx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const alicePage = await aliceCtx.newPage();
    alicePage.on('pageerror', err => errors.push(err.message));
    await alicePage.goto(base.href);
    await alicePage.fill('#key', aliceSecret);
    await alicePage.click('#login-submit');
    await alicePage.waitForSelector('.report[aria-current="page"]', { state: 'attached' });

    // Alice sees shared Root, her name, NO Users button, YES Keys button (without Skill Editor Keys), denied /api/accounts (403)
    assert.equal(await alicePage.locator('#account-self-name').innerText(), 'Alice');
    assert.equal(await alicePage.locator('#accounts-open').isVisible(), false, 'User must not see Users management button');
    assert.equal(await alicePage.locator('#keys-open').isVisible(), true, 'Workspace user must see Keys button');
    assert.equal(await alicePage.locator('#viewer-share').isVisible(), true);
    const aliceKeysApi = await req('/api/keys', { token: aliceSecret });
    assert.equal(aliceKeysApi.status, 200);
    assert.ok(Array.isArray(aliceKeysApi.data.folderKeys));
    assert.ok(Array.isArray(aliceKeysApi.data.shares));
    assert.equal('skillKeys' in aliceKeysApi.data, false, 'Regular user must NOT receive skillKeys in /api/keys');
    await alicePage.click('#keys-open');
    await alicePage.waitForSelector('#keys-dialog[open]');
    await alicePage.waitForSelector('#keys-folder-list .key-row');
    assert.equal(await alicePage.locator('#keys-skills-section').isVisible(), false, 'Regular user must not see Skill Editor Keys section');
    await alicePage.click('[data-close="keys-dialog"]');
    await alicePage.waitForSelector('#keys-dialog', { state: 'hidden' });
    const aliceDeniedGet = await alicePage.evaluate(async () => (await fetch('/api/accounts')).status);
    const aliceDeniedPost = await alicePage.evaluate(async () => (await fetch('/api/accounts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X', role: 'user' }),
    })).status);
    assert.equal(aliceDeniedGet, 403);
    assert.equal(aliceDeniedPost, 403);

    // Alice can create a folder and post a comment (attributed to 'Alice')
    const aliceFolderStatus = await alicePage.evaluate(async () => (await fetch('/api/entities', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Alice Workspace' }),
    })).status);
    assert.equal(aliceFolderStatus, 201);

    await alicePage.click('#comments-toggle');
    await alicePage.waitForSelector('#comment-composer:not([hidden])');
    await alicePage.fill('#comment-input', 'Comment from Alice');
    await alicePage.click('#comment-submit');
    await alicePage.waitForFunction(() => [...document.querySelectorAll('.comment-body')].some(el => el.textContent === 'Comment from Alice'));
    const commentsAfterAlice = (await req(`/api/pages/${encodeURIComponent(filename)}/comments`)).data.threads;
    assert.equal(commentsAfterAlice.find(t => t.body === 'Comment from Alice').author.name, 'Alice');

    // Alice renames herself to 'Alice Wang' -> new comment uses 'Alice Wang'
    await alicePage.click('#account-self');
    await alicePage.waitForSelector('#rename-self-dialog[open]');
    await alicePage.fill('#rename-self-input', 'Alice Wang');
    await alicePage.click('#rename-self-submit');
    await alicePage.waitForSelector('#rename-self-dialog', { state: 'hidden' });
    assert.equal(await alicePage.locator('#account-self-name').innerText(), 'Alice Wang');
    await alicePage.fill('#comment-input', 'Second comment after rename');
    await alicePage.click('#comment-submit');
    await alicePage.waitForFunction(() => [...document.querySelectorAll('.comment-body')].some(el => el.textContent === 'Second comment after rename'));
    const commentsAfterRename = (await req(`/api/pages/${encodeURIComponent(filename)}/comments`)).data.threads;
    assert.equal(commentsAfterRename.find(t => t.body === 'Second comment after rename').author.name, 'Alice Wang');

    // Owner deletes Alice -> Alice's active session is immediately evicted (401)
    await ownerPage.click('#accounts-open');
    await ownerPage.waitForSelector('#accounts-dialog[open]');
    const aliceRow = ownerPage.locator('#accounts-list .mgmt-row', { hasText: 'Alice Wang' });
    await aliceRow.getByRole('button', { name: 'Delete' }).click();
    await aliceRow.waitFor({ state: 'detached' });
    await ownerPage.click('[data-close="accounts-dialog"]');

    assert.equal(await alicePage.evaluate(async () => (await fetch('/api/session')).status), 401);
    assert.equal(await alicePage.evaluate(async () => (await fetch('/api/tree')).status), 401);
    await aliceCtx.close();

    // 4. Single-page temporary guest share link via UI
    await ownerPage.click('#viewer-share');
    await ownerPage.waitForSelector('#share-dialog[open]');
    await ownerPage.fill('#share-label', 'Client preview');
    await ownerPage.click('#share-create-submit');
    await ownerPage.waitForSelector('#share-created-box:not([hidden])');
    const shareUrl = await ownerPage.locator('#share-created-url').inputValue();
    assert.match(shareUrl, /\/s\/[A-Za-z0-9_-]{43}$/);

    // Guest fetches /s/<token> without auth -> 200 HTML with sandbox CSP; /api/tree remains 401
    const guestRes = await fetch(shareUrl);
    assert.equal(guestRes.status, 200);
    assert.ok(guestRes.headers.get('content-security-policy').includes('sandbox allow-scripts'));
    assert.equal(guestRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(guestRes.headers.get('cache-control'), 'no-store');
    assert.ok((await guestRes.text()).includes('Events and Accounts Demo'));
    assert.equal((await fetch(shareUrl, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(new URL('/api/tree', base))).status, 401);

    // Revoke link in UI -> immediately returns 404
    const shareRow = ownerPage.locator('#share-list .mgmt-row', { hasText: 'Client preview' });
    await shareRow.getByRole('button', { name: 'Revoke' }).click();
    await shareRow.waitFor({ state: 'detached' });
    assert.equal((await fetch(shareUrl)).status, 404);
    await ownerPage.click('[data-close="share-dialog"]');

    // 5. Global Distributed Keys UI (#keys-open / #keys-dialog): viewer hidden, admin 3 sections, live Listening pill, 1-click Revoke kills live watcher + clears apiKeys cache
    const viewerCtx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    try {
      const viewerPage = await viewerCtx.newPage();
      await viewerPage.goto(new URL(`/?access=${viewerKey}`, base).href);
      await viewerPage.waitForSelector('.report[aria-current="page"]', { state: 'attached' });
      assert.equal(await viewerPage.locator('#keys-open').isVisible(), false, 'Viewer must not see Keys button');
    } finally {
      await viewerCtx.close();
    }

    // Unlock skills briefly to test Skill Editor Key RBAC + live Listening + 1-click Revoke from #keys-dialog
    assert.equal((await req('/api/skills/settings', { method: 'PATCH', body: { editEnabled: true } })).status, 200);
    const skillKeyCreated = (await req('/api/skills/keys', { method: 'POST', body: { name: 'Keys Modal Skill' } })).data;
    assert.equal((await req('/api/keys', { token: skillKeyCreated.secret })).status, 403, 'Skill editor key must be denied GET /api/keys');
    const skillSse = await openSse('/api/skills/events?client=skill-watch', skillKeyCreated.secret);

    const watchRevokeTok = (await req(`/api/entities/${folderA.id}/tokens`, {
      method: 'POST', body: { name: 'Live Watch Key', expiresIn: 3600 },
    })).data;
    const watchRevokeWait = req(`/api/entities/${folderA.id}/events?once=1&timeout=30&client=watch-sh`, {
      token: watchRevokeTok.secret,
    });
    const modalShare = (await req(`/api/pages/${encodeURIComponent(filename)}/shares`, {
      method: 'POST', body: { expiresIn: 3600, label: 'Keys Modal Share' },
    })).data;
    await new Promise(r => setTimeout(r, 120));

    try {
      await ownerPage.click('#keys-open');
      await ownerPage.waitForSelector('#keys-dialog[open]');
      await ownerPage.waitForSelector('#keys-skills-section:not([hidden])');

      // Verify all visible text in #keys-dialog uses font-size >= 12px
      const minFontPx = await ownerPage.evaluate(() => {
        const dialog = document.getElementById('keys-dialog');
        const sizes = [];
        for (const el of dialog.querySelectorAll('h2, h3, p, strong, small, span, button')) {
          if (el.offsetParent === null) continue;
          if (!el.textContent.trim()) continue;
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (Number.isFinite(fs)) sizes.push(fs);
        }
        return Math.min(...sizes);
      });
      assert.ok(minFontPx >= 12, `Expected all #keys-dialog fonts >= 12px, got ${minFontPx}px`);

      // Live folder watcher shows Active + green Listening pill; 1-click Revoke immediately kills live watcher (401)
      const watchRow = ownerPage.locator(`#keys-folder-list .key-row[data-key-id="${watchRevokeTok.token.id}"]`);
      await watchRow.waitFor({ state: 'visible' });
      assert.equal(await watchRow.locator('.key-pill.is-active').innerText(), 'Active');
      assert.equal(await watchRow.locator('.key-pill.is-listening[data-state="listening"]').innerText(), 'Listening');
      await watchRow.getByRole('button', { name: 'Revoke' }).click();
      await watchRow.waitFor({ state: 'detached' });
      const watchRevokeRes = await watchRevokeWait;
      assert.equal(watchRevokeRes.status, 401, 'Revoking via #keys-dialog must immediately disconnect live watcher');
      assert.match(watchRevokeRes.data.error, /revoked/i);

      // Revoke the device-approved folderA key via #keys-dialog
      const approvedRow = ownerPage.locator(`#keys-folder-list .key-row[data-key-id="${approvedApiTokenId}"]`);
      await approvedRow.waitFor({ state: 'visible' });
      await approvedRow.getByRole('button', { name: 'Revoke' }).click();
      await approvedRow.waitFor({ state: 'detached' });

      // Revoke guest share link directly from #keys-dialog
      const modalShareRow = ownerPage.locator(`#keys-shares-list .mgmt-row[data-share-id="${modalShare.share.id}"]`);
      await modalShareRow.waitFor({ state: 'visible' });
      await modalShareRow.getByRole('button', { name: 'Revoke' }).click();
      await modalShareRow.waitFor({ state: 'detached' });
      assert.equal((await fetch(modalShare.url)).status, 404);

      // Live Skill Editor key shows green Listening pill; 1-click Revoke disconnects SSE and removes row
      const skillRow = ownerPage.locator(`#keys-skills-list .mgmt-row[data-skill-key-id="${skillKeyCreated.key.id}"]`);
      await skillRow.waitFor({ state: 'visible' });
      assert.equal(await skillRow.locator('.key-pill.is-listening[data-state="listening"]').innerText(), 'Listening');
      await skillRow.getByRole('button', { name: 'Revoke' }).click();
      await skillRow.waitFor({ state: 'detached' });
      const skillExpiredEv = await skillSse.waitFor(e => e.event === 'auth.expired');
      assert.equal(skillExpiredEv.data.status, 'key_expired');

      await ownerPage.click('[data-close="keys-dialog"]');
      await ownerPage.waitForSelector('#keys-dialog', { state: 'hidden' });

      // Reopening #viewer-api on folderA must stay keyless and not auto-mint any replacement key
      await ownerPage.click('#viewer-api');
      await ownerPage.waitForFunction(() => !document.querySelector('#copy-api').disabled);
      await ownerPage.waitForFunction(() => document.querySelector('#api-keys-list')?.textContent !== 'Loading…');
      assert.equal(await ownerPage.locator(`#api-keys-list .key-row[data-key-id="${approvedApiTokenId}"]`).count(), 0);
      assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(await ownerPage.locator('#api-payload').inputValue()), false, 'Reopened #viewer-api must remain keyless');
      assert.equal((await req(`/api/entities/${folderA.id}/tree`, { token: filePickup.data.token })).status, 401, 'Revoked approved token must return 401');
      await ownerPage.click('[data-close="api-dialog"]');
    } finally {
      skillSse.close();
      await req('/api/skills/settings', { method: 'PATCH', body: { editEnabled: false } });
    }

    // 6. WebUI preview ticket auto-refresh (proactive ticketNeedsRefresh + reactive 410 fallback + version ticket refresh)
    const secondDemoHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Second Ticket Page</title></head>
<body><main><h1>Second Ticket Page</h1><p>Fresh ticket verified.</p></main></body></html>`;
    const secondPub = await req(`/api/entities/${folderA.id}/files/second.html`, {
      method: 'PUT', token: keyA, raw: true, body: secondDemoHtml,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    assert.equal(secondPub.status, 201);
    const secondFilename = secondPub.data.page.filename;
    assert.ok(new URL(secondPub.data.page.url).pathname.startsWith(`/pages/k/${encodeURIComponent(keyAId)}/`), 'Agent PUT must return /pages/k/<tokenId>/...');
    assert.ok(!secondPub.data.page.url.includes('ve_'), 'Agent page URL must not expose raw secret');

    // Reload library in WebUI so both pages are cached, then verify current iframe uses /pages/t/<exp>/...
    await ownerPage.evaluate(() => loadPages(true));
    await ownerPage.waitForFunction((fn) => pages.some(p => p.filename === fn), secondFilename);
    const initialIframeSrc = await ownerPage.locator('#preview').getAttribute('src');
    assert.match(new URL(initialIframeSrc, base).pathname, /^\/pages\/t\/\d+\/[0-9a-f]{64}\//, 'WebUI preview iframe must use /pages/t/<exp>/...');

    // Proactive refresh: expire the cached page.url of second.html in-memory, click it, verify GET /api/pages/<fn> refreshes it seamlessly!
    const refreshHits = [];
    const onRefreshReq = r => {
      if (r.method() === 'GET' && new URL(r.url()).pathname === `/api/pages/${encodeURIComponent(secondFilename)}`) {
        refreshHits.push(r.url());
      }
    };
    ownerPage.on('request', onRefreshReq);
    try {
      await ownerPage.evaluate((fn) => {
        const item = pages.find(p => p.filename === fn);
        item.url = `${location.origin}/pages/t/1000/${'0'.repeat(64)}/${encodeURIComponent(fn)}`;
      }, secondFilename);
      const folderADetails = ownerPage.locator(`.folder[data-entity-id="${folderA.id}"][data-path=""]`);
      if (!(await folderADetails.evaluate(el => el.open))) await folderADetails.locator(':scope > summary').click();
      await ownerPage.locator(`.report[data-filename="${secondFilename}"]`).click();
      await ownerPage.frameLocator('#preview').getByRole('heading', { name: 'Second Ticket Page', exact: true }).waitFor();
      assert.ok(refreshHits.length >= 1, 'Clicking a page with an expired cached ticket must auto-refresh via GET /api/pages/<filename>');
      const refreshedCachedUrl = await ownerPage.evaluate((fn) => pages.find(p => p.filename === fn)?.url, secondFilename);
      assert.match(new URL(refreshedCachedUrl).pathname, /^\/pages\/t\/\d+\/[0-9a-f]{64}\//);
      assert.ok(!refreshedCachedUrl.includes('/pages/t/1000/'), 'Cached page.url must be updated after auto-refresh');

      // Reactive 410 fallback: simulate clock skew where HEAD returns 410 once on a non-expired-looking ticket -> refreshes & succeeds!
      const fallbackHits = [];
      const onFallbackReq = r => {
        if (r.method() === 'GET' && new URL(r.url()).pathname === `/api/pages/${encodeURIComponent(filename)}`) {
          fallbackHits.push(r.url());
        }
      };
      ownerPage.on('request', onFallbackReq);
      await ownerPage.route('**/pages/t/**', async route => {
        if (route.request().method() === 'HEAD') {
          await route.fulfill({ status: 410, contentType: 'text/html; charset=utf-8', body: '' });
          return;
        }
        await route.continue();
      }, { times: 1 });
      try {
        await ownerPage.locator(`.report[data-filename="${filename}"]`).click();
        await ownerPage.frameLocator('#preview').getByRole('heading', { name: 'Events and Accounts Demo', exact: true }).waitFor();
        assert.ok(fallbackHits.length >= 1, '410 HEAD fallback must auto-refresh via GET /api/pages/<filename>');
      } finally {
        ownerPage.off('request', onFallbackReq);
        await ownerPage.unroute('**/pages/t/**');
      }

      // Historical version ticket auto-refresh: pass an expired /versions/t/1000/... URL to openHistoricalVersion -> auto-refreshes via /api/pages/<fn>/versions/<rev>!
      const verData = (await req(`/api/pages/${encodeURIComponent(filename)}/versions`)).data.versions[0];
      const verRefreshHits = [];
      const onVerRefresh = r => {
        if (r.method() === 'GET' && new URL(r.url()).pathname === `/api/pages/${encodeURIComponent(filename)}/versions/${encodeURIComponent(verData.revision)}`) {
          verRefreshHits.push(r.url());
        }
      };
      ownerPage.on('request', onVerRefresh);
      try {
        await ownerPage.evaluate(({ fn, ver }) => {
          const target = pages.find(p => p.filename === fn);
          openHistoricalVersion(target, { ...ver, url: `${location.origin}/versions/t/1000/${'0'.repeat(64)}/${encodeURIComponent(fn)}/${encodeURIComponent(ver.revision)}` });
        }, { fn: filename, ver: verData });
        await ownerPage.locator('#history-banner').waitFor({ state: 'visible' });
        await ownerPage.frameLocator('#preview').getByRole('heading', { name: 'Events and Accounts Demo', exact: true }).waitFor();
        assert.ok(verRefreshHits.length >= 1, 'Expired historical version ticket must auto-refresh seamlessly');
        await ownerPage.click('#history-current');
        await ownerPage.locator('#history-banner').waitFor({ state: 'hidden' });
      } finally {
        ownerPage.off('request', onVerRefresh);
      }
    } finally {
      ownerPage.off('request', onRefreshReq);
    }
    assert.equal((await req(`/api/pages/${encodeURIComponent(secondFilename)}`, { method: 'DELETE' })).status, 204);

    // Deleting a page cleans up its share links -> 404
    const tempPub = await req(`/api/entities/${folderA.id}/files/disposable.html`, {
      method: 'PUT', token: keyA, raw: true, body: demoHtml,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    assert.equal(tempPub.status, 201);
    const tempShare = await req(`/api/pages/${encodeURIComponent(tempPub.data.page.filename)}/shares`, {
      method: 'POST', body: { expiresIn: 3600, label: 'Temp' },
    });
    assert.equal(tempShare.status, 201);
    assert.equal((await fetch(tempShare.data.url)).status, 200);
    assert.equal((await req(`/api/pages/${encodeURIComponent(tempPub.data.page.filename)}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(tempShare.data.url)).status, 404);

    // Prepare active + expired shares for restart persistence phase (410 test)
    const activeShare = await req(`/api/pages/${encodeURIComponent(filename)}/shares`, {
      method: 'POST', body: { expiresIn: 86400, label: 'Persisted' },
    });
    const expiredShare = await req(`/api/pages/${encodeURIComponent(filename)}/shares`, {
      method: 'POST', body: { expiresIn: 3600, label: 'Expired' },
    });
    const sharesStorePath = join(dataDir, '.shares.json');
    const store = JSON.parse(await readFile(sharesStorePath, 'utf8'));
    const expEntry = store.shares.find(s => s.id === expiredShare.data.share.id);
    assert.ok(expEntry);
    expEntry.expiresAt = new Date(Date.now() - 60000).toISOString();
    await writeFile(sharesStorePath, JSON.stringify(store) + '\n', { mode: 0o600 });

    await writeFile(checkpointPath, JSON.stringify({
      bobSecret,
      aliceSecret,
      activeShareUrl: activeShare.data.url,
      expiredShareUrl: expiredShare.data.url,
    }), { mode: 0o600 });

    assert.deepEqual(errors, [], `Browser errors: ${errors.join('; ')}`);
    await ownerCtx.close();
    console.log('PASS events/accounts/shares E2E: SSE + ?once=1 + replay + IP dedup + Send UI + admin/user accounts (no viewer) + self-rename + delete eviction + guest /s/:token 200/404');
  } finally {
    await browser.close();
  }
} finally {
  sse1.close();
  sse2.close();
}
