// Focused E2E Playwright smoke test for keyless Agent Device Approval flow.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

assert.equal(process.env.VE_AGENT_APPROVAL_SMOKE, '1', 'Run through scripts/agent-approval-check.sh');
const base = new URL(process.env.PUBLIC_URL);
assert.ok(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
const adminToken = (await readFile(process.env.TOKEN_FILE ?? '/run/secrets/api_token', 'utf8')).trim();
const viewerKey = createHmac('sha256', adminToken).update('viewer-access').digest('hex');

const redactedSecrets = [adminToken];
function redact(text) {
  let out = String(text ?? '');
  for (const s of redactedSecrets) {
    if (s) out = out.replaceAll(s, '[redacted]');
  }
  return out.replace(/ve_(?:poll_|usr_|sk_)?[A-Za-z0-9_-]{20,}/g, '[redacted]');
}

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

async function assertMinFontSize(page, containerSelector, minPx = 12) {
  const result = await page.evaluate(({ selector, min }) => {
    const root = document.querySelector(selector);
    if (!root) return { ok: false, reason: `Missing ${selector}` };
    const offenders = [];
    let checked = 0;
    const elements = [root, ...root.querySelectorAll('*')];
    for (const el of elements) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (el.offsetParent === null && style.position !== 'fixed' && el.tagName !== 'DIALOG') continue;
      // Check elements that directly carry text or interactive form labels/controls.
      const hasDirectText = [...el.childNodes].some(
        node => node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0,
      );
      const isControl = ['BUTTON', 'SELECT', 'INPUT', 'CODE', 'STRONG', 'SPAN', 'P', 'H2', 'H3', 'PRE', 'SMALL', 'LABEL'].includes(el.tagName);
      if (!hasDirectText && !(isControl && el.textContent.trim().length > 0)) continue;
      const fs = parseFloat(style.fontSize);
      if (Number.isFinite(fs)) {
        checked += 1;
        if (fs < min) {
          offenders.push({
            tag: el.tagName,
            cls: el.className,
            text: el.textContent.trim().slice(0, 40),
            fontSize: fs,
          });
        }
      }
    }
    return { ok: offenders.length === 0 && checked > 0, checked, offenders };
  }, { selector: containerSelector, min: minPx });
  assert.ok(result.ok, `Expected all visible elements in ${containerSelector} to have fontSize >= ${minPx}px: ${JSON.stringify(result)}`);
}

async function assertNoSecretsInStorage(page) {
  const entries = await page.evaluate(() => [...Object.entries(localStorage), ...Object.entries(sessionStorage)]);
  const dump = JSON.stringify(entries);
  for (const secret of redactedSecrets) {
    assert.equal(dump.includes(secret), false, 'Browser storage must not contain any live secret');
  }
  assert.equal(/ve_(?:poll_|usr_|sk_)?[A-Za-z0-9_-]{32,}/.test(dump), false, 'Browser storage must not contain any ve_ secret token');
  for (const [, val] of entries) {
    assert.equal(/\bve_/.test(String(val ?? '')), false, 'Browser storage values must not contain any ve_ secret');
  }
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  // Seed a folder and an initial diagram so both Folder API and File API can be tested.
  const createdEntity = await req('/api/entities', {
    method: 'POST',
    body: { id: 'approval-demo', name: 'Approval Demo' },
  });
  assert.equal(createdEntity.status, 201, createdEntity.text);
  const entity = createdEntity.data.entity;

  const seedHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Architecture Seed</title></head>
<body><main><h1>Architecture Seed</h1><p>Initial diagram before agent update.</p></main></body></html>`;
  const seededFile = await req(`/api/entities/${entity.id}/files/arch/overview.html`, {
    method: 'PUT',
    raw: true,
    body: seedHtml,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  assert.equal(seededFile.status, 201, seededFile.text);

  // =========================================================================
  // 1. Full 4-step keyless loop
  // =========================================================================
  const ownerCtx = await browser.newContext({
    viewport: { width: 1360, height: 860 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const ownerPage = await ownerCtx.newPage();
  const pageErrors = [];
  ownerPage.on('pageerror', err => pageErrors.push(err.message));

  const postTokenHits = [];
  ownerPage.on('request', r => {
    const pathname = new URL(r.url()).pathname;
    if (r.method() === 'POST' && pathname.endsWith('/tokens')) {
      postTokenHits.push(pathname);
    }
  });

  await ownerPage.goto(base.href);
  await ownerPage.fill('#key', adminToken);
  await ownerPage.click('#login-submit');
  await ownerPage.waitForSelector('.report[aria-current="page"]', { state: 'attached' });
  await ownerPage.waitForSelector('#preview:not([hidden])');

  // 1a. Open Folder API -> ZERO POST /tokens, NO ve_ in DOM/clipboard, no hidden-textarea flicker
  await ownerPage.locator(`.folder[data-entity-id="${entity.id}"][data-path=""] > summary`).click({ button: 'right' });
  await ownerPage.getByRole('menuitem', { name: 'Folder API', exact: true }).click();
  await ownerPage.waitForSelector('#api-dialog[open]');
  await ownerPage.waitForFunction(() => !document.querySelector('#copy-api').disabled);
  await ownerPage.waitForFunction(() => document.querySelector('#api-keys-list')?.textContent !== 'Loading…');

  assert.equal(postTokenHits.length, 0, 'Opening Folder API must emit ZERO POST /tokens requests');
  const folderDialogText = await ownerPage.locator('#api-dialog').innerText();
  assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(folderDialogText), false, 'Folder API DOM must never contain a ve_ secret');

  const folderCopyCheck = await ownerPage.evaluate(async () => {
    const field = document.getElementById('api-payload');
    let unhidden = false;
    const mo = new MutationObserver(() => { if (!field.hidden) unhidden = true; });
    mo.observe(field, { attributes: true, attributeFilter: ['hidden'] });
    document.getElementById('copy-api').click();
    await new Promise(r => setTimeout(r, 120));
    mo.disconnect();
    const clip = await navigator.clipboard.readText();
    return {
      unhidden,
      stillHidden: field.hidden,
      status: document.getElementById('api-status').textContent,
      clip,
    };
  });
  assert.equal(folderCopyCheck.unhidden, false, 'Clicking #copy-api must NEVER unhide #api-payload (zero flicker)');
  assert.equal(folderCopyCheck.stillHidden, true);
  assert.equal(folderCopyCheck.status, 'Copied');
  assert.ok(
    folderCopyCheck.clip.includes(`${base.origin}/api/entities/${entity.id}/agent/requests`),
    'Folder API clipboard must include public POST .../agent/requests URL',
  );
  assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(folderCopyCheck.clip), false, 'Folder API clipboard must NOT contain any ve_ secret');

  await assertMinFontSize(ownerPage, '#api-dialog', 12);
  await ownerPage.click('[data-close="api-dialog"]');
  await ownerPage.waitForSelector('#api-dialog', { state: 'hidden' });

  // 1b. Open File API -> ZERO POST /tokens, NO ve_ in DOM/clipboard, no flicker, includes file scope
  await ownerPage.click('#viewer-api');
  await ownerPage.waitForSelector('#api-dialog[open]');
  await ownerPage.waitForFunction(() => !document.querySelector('#copy-api').disabled);
  await ownerPage.waitForFunction(() => document.querySelector('#api-keys-list')?.textContent !== 'Loading…');

  assert.equal(postTokenHits.length, 0, 'Opening File API must emit ZERO POST /tokens requests');
  const fileDialogText = await ownerPage.locator('#api-dialog').innerText();
  assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(fileDialogText), false, 'File API DOM must never contain a ve_ secret');

  const fileCopyCheck = await ownerPage.evaluate(async () => {
    const field = document.getElementById('api-payload');
    let unhidden = false;
    const mo = new MutationObserver(() => { if (!field.hidden) unhidden = true; });
    mo.observe(field, { attributes: true, attributeFilter: ['hidden'] });
    document.getElementById('copy-api').click();
    await new Promise(r => setTimeout(r, 120));
    mo.disconnect();
    const clip = await navigator.clipboard.readText();
    return {
      unhidden,
      stillHidden: field.hidden,
      status: document.getElementById('api-status').textContent,
      clip,
    };
  });
  assert.equal(fileCopyCheck.unhidden, false, 'File API #copy-api must NEVER unhide #api-payload');
  assert.equal(fileCopyCheck.stillHidden, true);
  assert.equal(fileCopyCheck.status, 'Copied');
  assert.ok(fileCopyCheck.clip.includes(`${base.origin}/api/entities/${entity.id}/agent/requests`));
  assert.ok(fileCopyCheck.clip.includes('"file":"arch/overview.html"'));
  assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(fileCopyCheck.clip), false, 'File API clipboard must NOT contain any ve_ secret');
  await ownerPage.click('[data-close="api-dialog"]');
  await ownerPage.waitForSelector('#api-dialog', { state: 'hidden' });

  // 1c. Agent initiates POST /api/entities/:id/agent/requests
  const agentLabel = 'Codex CLI: update architecture overview';
  const createReq = await req(`/api/entities/${entity.id}/agent/requests`, {
    method: 'POST',
    token: null,
    body: {
      label: agentLabel,
      ttl_seconds: 3600,
      sliding: false,
      file: 'arch/overview.html',
    },
  });
  assert.equal(createReq.status, 201, createReq.text);
  assert.equal(createReq.headers.get('cache-control'), 'no-store');
  assert.match(createReq.data.user_code, /^[a-z]{4,6}(?:-[a-z]{4,6}){4}$/);
  assert.equal(createReq.data.label, agentLabel);
  assert.equal(createReq.data.requested_ttl_seconds, 3600);
  assert.equal(createReq.data.requested_sliding, false);
  assert.equal(createReq.data.agent_identity?.kind, 'pending_request');
  assert.equal(createReq.headers.get('x-agent-identity-kind'), 'pending_request');
  assert.equal(createReq.headers.get('x-agent-id'), createReq.data.request_id);
  assert.equal(createReq.headers.get('x-agent-scope'), entity.id);
  assert.ok(createReq.data.request_id);
  assert.ok(createReq.data.approval_url.startsWith(`${base.origin}/?agent=${entity.id}&req=${createReq.data.request_id}`));
  assert.match(createReq.data.poll_token, /^ve_poll_[A-Za-z0-9_-]+$/);
  redactedSecrets.push(createReq.data.poll_token);

  // 1d. Poll GET before approval -> 200 { status: 'pending' }
  const prePoll = await req(`/api/entities/${entity.id}/agent/requests/${createReq.data.request_id}`, {
    token: createReq.data.poll_token,
  });
  assert.equal(prePoll.status, 200, prePoll.text);
  assert.equal(prePoll.headers.get('cache-control'), 'no-store');
  assert.equal(prePoll.data.status, 'pending');
  assert.equal(prePoll.data.user_code, createReq.data.user_code);
  assert.equal(prePoll.data.label, agentLabel);
  assert.equal(prePoll.data.agent_identity?.kind, 'pending_request');

  // 1e. Unauthenticated NEW browser context opens approval_url (/?agent=...&req=...)
  const deepLinkCtx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const deepLinkPage = await deepLinkCtx.newPage();
  deepLinkPage.on('pageerror', err => pageErrors.push(err.message));

  await deepLinkPage.goto(createReq.data.approval_url);
  await deepLinkPage.waitForSelector('#login[open]');
  const loginHint = await deepLinkPage.locator('#login-description').innerText();
  assert.match(loginHint, /review this agent access request/i, `Expected English approval login prompt, got: ${loginHint}`);

  // Log in -> #api-dialog opens automatically, target row has .is-highlighted, URL strips agent & req
  await deepLinkPage.fill('#key', adminToken);
  await deepLinkPage.click('#login-submit');
  await deepLinkPage.waitForSelector('#login', { state: 'hidden' });
  await deepLinkPage.waitForSelector('#api-dialog[open]');

  const highlightedRow = deepLinkPage.locator(`#api-pending-list .approval-item.is-highlighted[data-request-id="${createReq.data.request_id}"]`);
  await highlightedRow.waitFor({ state: 'visible' });
  assert.equal(await highlightedRow.locator('strong.approval-agent-name').innerText(), agentLabel);
  assert.equal(await highlightedRow.locator('code.approval-code').innerText(), createReq.data.user_code);

  const strippedUrl = new URL(deepLinkPage.url());
  assert.equal(strippedUrl.searchParams.has('agent'), false, 'Deep link must strip ?agent from URL');
  assert.equal(strippedUrl.searchParams.has('req'), false, 'Deep link must strip ?req from URL');

  // Check fonts inside #api-dialog with pending row visible
  await assertMinFontSize(deepLinkPage, '#api-dialog', 12);

  // Verify pending approval TTL dropdown offers 15m/1h/8h/24h/7d only (no 30d or No expiry)
  const pendingTtlValues = await highlightedRow.locator('.inline-ttl-select option').evaluateAll(opts => opts.map(o => o.value));
  assert.deepEqual(pendingTtlValues, ['900', '3600', '28800', '86400', '604800']);

  // 1f. Override TTL (86400) and Sliding (true) in the pending row, then click Approve
  await highlightedRow.locator('.inline-ttl-select').selectOption('86400');
  await highlightedRow.locator('.inline-sliding-checkbox').check();
  await highlightedRow.getByRole('button', { name: 'Approve', exact: true }).click();
  await highlightedRow.waitFor({ state: 'detached' });

  // Active key immediately appears in #api-keys-list
  const apiKeyRow = deepLinkPage.locator('#api-keys-list .key-row', { hasText: agentLabel });
  await apiKeyRow.waitFor({ state: 'visible' });
  assert.equal(await apiKeyRow.locator('.key-pill.is-sliding').innerText(), 'Sliding');
  const approvedTokenId = await apiKeyRow.getAttribute('data-key-id');
  assert.ok(approvedTokenId, 'Approved key row must have data-key-id');

  // Also verify active key appears in #keys-dialog
  await deepLinkPage.click('[data-close="api-dialog"]');
  await deepLinkPage.waitForSelector('#api-dialog', { state: 'hidden' });
  await deepLinkPage.click('#keys-open');
  await deepLinkPage.waitForSelector('#keys-dialog[open]');
  const keysDialogRow = deepLinkPage.locator(`#keys-folder-list .key-row[data-key-id="${approvedTokenId}"]`);
  await keysDialogRow.waitFor({ state: 'visible' });
  assert.ok((await keysDialogRow.innerText()).includes(agentLabel));
  await assertMinFontSize(deepLinkPage, '#keys-dialog', 12);
  await deepLinkPage.click('[data-close="keys-dialog"]');
  await deepLinkPage.waitForSelector('#keys-dialog', { state: 'hidden' });

  // 1g. Agent polls GET once -> 200 with real ve_... token + full rendered bootstrap-prompt.md instructions
  const pickup = await req(`/api/entities/${entity.id}/agent/requests/${createReq.data.request_id}`, {
    token: createReq.data.poll_token,
  });
  assert.equal(pickup.status, 200, pickup.text);
  assert.equal(pickup.headers.get('cache-control'), 'no-store');
  assert.equal(pickup.data.status, 'approved');
  assert.equal(pickup.data.key_id, approvedTokenId);
  assert.equal(pickup.data.token_id, approvedTokenId);
  assert.equal(pickup.data.label, agentLabel);
  assert.equal(pickup.data.agent_identity?.kind, 'active_key');
  assert.equal(pickup.headers.get('x-agent-identity-kind'), 'active_key');
  assert.equal(pickup.data.ttl_seconds, 86400);
  assert.equal(pickup.data.sliding, true);
  assert.match(pickup.data.token, /^ve_[A-Za-z0-9_-]{43}$/);
  const agentToken = pickup.data.token;
  redactedSecrets.push(agentToken);

  const instructions = pickup.data.instructions;
  assert.ok(instructions.includes(`VE_KEY='${agentToken}'`), 'Pickup instructions must include VE_KEY with approved secret');
  assert.ok(instructions.includes('/api/visual-explainer/bundle?refs=kit,diagrams'), 'Pickup instructions must include /bundle');
  assert.ok(instructions.includes('-X PUT'), 'Pickup instructions must include PUT publish command');
  assert.ok(instructions.includes('watch.sh'), 'Pickup instructions must include watch.sh watcher guidance');
  assert.ok(instructions.includes('sliding renewal'), 'Pickup instructions must reflect overridden sliding TTL');
  assert.ok(instructions.includes('0600'), 'Pickup instructions must document private 0600 persistence');
  assert.ok(instructions.includes('/agent/me'), 'Pickup instructions must document /agent/me');

  // 1h. Agent polls GET a second time -> 410 Gone (plaintext wiped)
  const secondPoll = await req(`/api/entities/${entity.id}/agent/requests/${createReq.data.request_id}`, {
    token: createReq.data.poll_token,
  });
  assert.equal(secondPoll.status, 410, secondPoll.text);
  assert.equal(secondPoll.headers.get('cache-control'), 'no-store');

  // 1i. Agent uses received ve_... token to fetch bundle and PUT an updated diagram
  const bundleRes = await req('/api/visual-explainer/bundle?refs=kit,diagrams', { token: agentToken });
  assert.equal(bundleRes.status, 200);
  assert.ok(bundleRes.text.includes('SKILL.md') || bundleRes.text.length > 1000);

  const updatedHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Architecture Updated by Approved Agent</title></head>
<body><main><h1>Architecture Updated by Approved Agent</h1><p>Published via keyless device approval.</p></main></body></html>`;
  const putRes = await req(`/api/entities/${entity.id}/files/arch/overview.html`, {
    method: 'PUT',
    token: agentToken,
    raw: true,
    body: updatedHtml,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  assert.equal(putRes.status, 200, putRes.text);
  assert.ok(putRes.data.page.url.includes(`/pages/k/${encodeURIComponent(approvedTokenId)}/`));

  // 1j. Verify Access count (>= 2 requests) & Last active update in #api-keys-list and #keys-dialog,
  //     modify TTL & Sliding inline via PATCH, then Revoke -> 401
  await deepLinkPage.locator(`.folder[data-entity-id="${entity.id}"][data-path=""] > summary`).click({ button: 'right' });
  await deepLinkPage.getByRole('menuitem', { name: 'Folder API', exact: true }).click();
  await deepLinkPage.waitForSelector('#api-dialog[open]');
  const refreshedApiRow = deepLinkPage.locator(`#api-keys-list .key-row[data-key-id="${approvedTokenId}"]`);
  await refreshedApiRow.waitFor({ state: 'visible' });

  const apiRowAccessText = await refreshedApiRow.locator('.key-metric-strong').innerText();
  const apiAccessMatch = apiRowAccessText.match(/^(\d+)\s+requests?$/);
  assert.ok(apiAccessMatch && Number(apiAccessMatch[1]) >= 2, `Expected >= 2 requests in #api-keys-list, got "${apiRowAccessText}"`);
  assert.ok((await refreshedApiRow.innerText()).includes('Last active '), 'Expected Last active timestamp in #api-keys-list');

  // Modify TTL -> 28800 (8h) and Sliding -> false via inline UI controls
  const patchTtlWait = deepLinkPage.waitForResponse(r =>
    new URL(r.url()).pathname === `/api/entities/${entity.id}/tokens/${approvedTokenId}` && r.request().method() === 'PATCH',
  );
  await refreshedApiRow.locator('.inline-ttl-select').selectOption('28800');
  const patchTtlRes = await patchTtlWait;
  assert.equal(patchTtlRes.status(), 200);
  assert.deepEqual(patchTtlRes.request().postDataJSON(), { expiresIn: 28800, sliding: true });

  await deepLinkPage.waitForFunction(
    id => !document.querySelector(`#api-keys-list .key-row[data-key-id="${id}"] .inline-sliding-checkbox`)?.disabled,
    approvedTokenId,
  );
  const patchSlideWait = deepLinkPage.waitForResponse(r =>
    new URL(r.url()).pathname === `/api/entities/${entity.id}/tokens/${approvedTokenId}` && r.request().method() === 'PATCH',
  );
  await deepLinkPage.locator(`#api-keys-list .key-row[data-key-id="${approvedTokenId}"] .inline-sliding-checkbox`).uncheck();
  const patchSlideRes = await patchSlideWait;
  assert.equal(patchSlideRes.status(), 200);
  assert.deepEqual(patchSlideRes.request().postDataJSON(), { expiresIn: 28800, sliding: false });
  await deepLinkPage.waitForFunction(
    id => document.querySelectorAll(`#api-keys-list .key-row[data-key-id="${id}"] .key-pill.is-sliding`).length === 0,
    approvedTokenId,
  );

  await deepLinkPage.click('[data-close="api-dialog"]');
  await deepLinkPage.waitForSelector('#api-dialog', { state: 'hidden' });

  // Verify #keys-dialog reflects >= 2 requests, Last active, and updated TTL/Sliding, then Revoke from #keys-dialog
  await deepLinkPage.click('#keys-open');
  await deepLinkPage.waitForSelector('#keys-dialog[open]');
  const keysRowAfterUse = deepLinkPage.locator(`#keys-folder-list .key-row[data-key-id="${approvedTokenId}"]`);
  await keysRowAfterUse.waitFor({ state: 'visible' });
  const keysAccessText = await keysRowAfterUse.locator('.key-metric-strong').innerText();
  const keysAccessMatch = keysAccessText.match(/^(\d+)\s+requests?$/);
  assert.ok(keysAccessMatch && Number(keysAccessMatch[1]) >= 2, `Expected >= 2 requests in #keys-dialog, got "${keysAccessText}"`);
  assert.ok((await keysRowAfterUse.innerText()).includes('Last active '), 'Expected Last active timestamp in #keys-dialog');
  assert.equal(await keysRowAfterUse.locator('.inline-ttl-select').inputValue(), '28800');
  assert.equal(await keysRowAfterUse.locator('.inline-sliding-checkbox').isChecked(), false);

  // =========================================================================
  // 3a. Agent Bearer token security boundary (before revoking agentToken)
  // =========================================================================
  const probeReq = await req(`/api/entities/${entity.id}/agent/requests`, {
    method: 'POST',
    token: null,
    body: { label: 'Boundary Probe Agent', ttl_seconds: 900, sliding: false },
  });
  assert.equal(probeReq.status, 201);
  redactedSecrets.push(probeReq.data.poll_token);

  assert.equal((await req('/api/agent/requests', { token: agentToken })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests`, { token: agentToken })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests/${probeReq.data.request_id}/approve`, {
    method: 'POST', token: agentToken, body: {},
  })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests/${probeReq.data.request_id}/deny`, {
    method: 'POST', token: agentToken, body: {},
  })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/tokens/${approvedTokenId}`, {
    method: 'PATCH', token: agentToken, body: { expiresIn: 3600 },
  })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/tokens/${approvedTokenId}`, {
    method: 'DELETE', token: agentToken,
  })).status, 403);

  // Clean up probeReq by denying it via API so #approval-banner is clean before Step 2
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests/${probeReq.data.request_id}/deny`, {
    method: 'POST', body: {},
  })).status, 200);

  // Now Revoke approvedTokenId via UI -> old ve_... token immediately returns 401
  await keysRowAfterUse.getByRole('button', { name: 'Revoke', exact: true }).click();
  await keysRowAfterUse.waitFor({ state: 'detached' });
  await deepLinkPage.click('[data-close="keys-dialog"]');
  await deepLinkPage.waitForSelector('#keys-dialog', { state: 'hidden' });

  const afterRevoke = await req(`/api/entities/${entity.id}/tree`, { token: agentToken });
  assert.equal(afterRevoke.status, 401, 'Revoked ve_ token must immediately return 401');

  await assertNoSecretsInStorage(deepLinkPage);
  await deepLinkCtx.close();

  // =========================================================================
  // 2. Global top reminder banner (#approval-banner) + Deny loop
  // =========================================================================
  await ownerPage.waitForSelector('#approval-banner', { state: 'hidden' });

  const denyLabel = 'Untrusted Bot: suspicious write';
  const denyReq = await req(`/api/entities/${entity.id}/agent/requests`, {
    method: 'POST',
    token: null,
    body: { label: denyLabel, ttl_seconds: 900, sliding: false },
  });
  assert.equal(denyReq.status, 201, denyReq.text);
  redactedSecrets.push(denyReq.data.poll_token);

  // Wait for automatic 2.5s poll (no manual refresh) -> #approval-banner appears automatically
  const bannerRow = ownerPage.locator(`#approval-banner-list .approval-item[data-request-id="${denyReq.data.request_id}"]`);
  await ownerPage.waitForSelector('#approval-banner:not([hidden])', { timeout: 8000 });
  await bannerRow.waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await bannerRow.locator('strong.approval-agent-name').innerText(), denyLabel);
  assert.equal(await bannerRow.locator('code.approval-code').innerText(), denyReq.data.user_code);

  // Verify font sizes inside #approval-banner >= 12px
  await assertMinFontSize(ownerPage, '#approval-banner', 12);

  // =========================================================================
  // 3b. Viewer isolation & Anti-enumeration (while denyReq is pending!)
  // =========================================================================
  // Anti-enumeration: nonexistent entity returns same 201 shape, never leaks to GET /api/agent/requests or #approval-banner
  const phantomReq = await req('/api/entities/nonexistent-entity/agent/requests', {
    method: 'POST',
    token: null,
    body: { label: 'Phantom Probe', ttl_seconds: 900, sliding: false },
  });
  assert.equal(phantomReq.status, 201, phantomReq.text);
  assert.equal(phantomReq.headers.get('cache-control'), 'no-store');
  assert.deepEqual(
    Object.keys(phantomReq.data).sort(),
    Object.keys(createReq.data).sort(),
    'Nonexistent entity request must return identical 201 JSON structure',
  );
  assert.match(phantomReq.data.user_code, /^[a-z]{4,6}(?:-[a-z]{4,6}){4}$/);
  assert.match(phantomReq.data.poll_token, /^ve_poll_[A-Za-z0-9_-]+$/);
  redactedSecrets.push(phantomReq.data.poll_token);

  const pendingList = await req('/api/agent/requests');
  assert.equal(pendingList.status, 200);
  assert.equal(
    pendingList.data.requests.some(r => r.request_id === phantomReq.data.request_id || r.entity_id === 'nonexistent-entity'),
    false,
    'Phantom request must NOT appear in GET /api/agent/requests',
  );
  // Wait one poll cycle on ownerPage and confirm phantom request never appears in #approval-banner
  await ownerPage.waitForTimeout(2800);
  assert.equal(
    await ownerPage.locator(`#approval-banner-list .approval-item[data-request-id="${phantomReq.data.request_id}"]`).count(),
    0,
    'Phantom request must NOT appear in #approval-banner',
  );

  // Viewer checks while denyReq is actively pending
  const viewerAccess = await fetch(new URL(`/?access=${viewerKey}`, base), { redirect: 'manual' });
  const viewerCookie = viewerAccess.headers.get('set-cookie').split(';')[0];
  assert.equal((await req('/api/agent/requests', { token: null, headers: { Cookie: viewerCookie } })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests`, { token: null, headers: { Cookie: viewerCookie } })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/prompt`, { token: null, headers: { Cookie: viewerCookie } })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests/${denyReq.data.request_id}/approve`, {
    method: 'POST', token: null, headers: { Cookie: viewerCookie, Origin: base.origin }, body: {},
  })).status, 403);
  assert.equal((await req(`/api/entities/${entity.id}/agent/requests/${denyReq.data.request_id}/deny`, {
    method: 'POST', token: null, headers: { Cookie: viewerCookie, Origin: base.origin }, body: {},
  })).status, 403);

  const viewerCtx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const viewerPage = await viewerCtx.newPage();
  viewerPage.on('pageerror', err => pageErrors.push(err.message));
  const viewerForbiddenReqs = [];
  viewerPage.on('request', r => {
    const pathname = new URL(r.url()).pathname;
    if (pathname.includes('/tokens') || pathname.includes('/agent/requests')) {
      viewerForbiddenReqs.push(`${r.method()} ${pathname}`);
    }
  });
  await viewerPage.goto(new URL(`/?access=${viewerKey}`, base).href);
  await viewerPage.waitForFunction(() => document.documentElement.dataset.sync === 'ready');
  await viewerPage.waitForTimeout(600);
  assert.equal(await viewerPage.locator('#approval-banner').isVisible(), false, 'Viewer must NOT see #approval-banner');

  await viewerPage.locator(`.folder[data-entity-id="${entity.id}"][data-path=""] > summary`).click({ button: 'right' });
  await viewerPage.getByRole('menuitem', { name: 'Folder API', exact: true }).click();
  await viewerPage.waitForSelector('#api-dialog[open]');
  assert.equal(await viewerPage.locator('#api-admin').isVisible(), false);
  assert.equal(viewerForbiddenReqs.length, 0, `Viewer must issue ZERO /tokens or /agent/requests calls, saw: ${viewerForbiddenReqs.join(', ')}`);
  await viewerPage.click('[data-close="api-dialog"]');
  await viewerCtx.close();

  // Back on ownerPage: Click Deny in #approval-banner -> first poll 200 denied, second poll 410
  await bannerRow.getByRole('button', { name: 'Deny', exact: true }).click();
  await ownerPage.waitForSelector('#approval-banner', { state: 'hidden' });

  const denyPoll1 = await req(`/api/entities/${entity.id}/agent/requests/${denyReq.data.request_id}`, {
    token: denyReq.data.poll_token,
  });
  assert.equal(denyPoll1.status, 200, denyPoll1.text);
  assert.equal(denyPoll1.data.status, 'denied');

  const denyPoll2 = await req(`/api/entities/${entity.id}/agent/requests/${denyReq.data.request_id}`, {
    token: denyReq.data.poll_token,
  });
  assert.equal(denyPoll2.status, 410, denyPoll2.text);

  // =========================================================================
  // 3c. Revoke approved token BEFORE pickup -> Agent poll returns 410
  // =========================================================================
  const revokeBeforePickupReq = await req(`/api/entities/${entity.id}/agent/requests`, {
    method: 'POST',
    token: null,
    body: { label: 'Revoked Before Pickup Agent', ttl_seconds: 3600, sliding: false },
  });
  assert.equal(revokeBeforePickupReq.status, 201);
  redactedSecrets.push(revokeBeforePickupReq.data.poll_token);

  const approvedBeforeRevoke = await req(`/api/entities/${entity.id}/agent/requests/${revokeBeforePickupReq.data.request_id}/approve`, {
    method: 'POST',
    body: {},
  });
  assert.equal(approvedBeforeRevoke.status, 200, approvedBeforeRevoke.text);
  const doomedTokenId = approvedBeforeRevoke.data.token.id;
  assert.equal((await req(`/api/entities/${entity.id}/tokens/${doomedTokenId}`, { method: 'DELETE' })).status, 204);

  const wipedPickup = await req(`/api/entities/${entity.id}/agent/requests/${revokeBeforePickupReq.data.request_id}`, {
    token: revokeBeforePickupReq.data.poll_token,
  });
  assert.equal(wipedPickup.status, 410, 'Revoking an approved token before pickup must return 410 on agent poll');

  await assertNoSecretsInStorage(ownerPage);
  await ownerCtx.close();

  assert.deepEqual(pageErrors, [], `Unexpected browser pageerror(s): ${pageErrors.join('; ')}`);
  console.log('PASS Keyless Agent Device Approval E2E: zero-key Copy API & zero flicker, 4-step device approval + deep-link login/highlight/URL-strip + TTL/sliding override + one-time pickup (200->410) + bundle/PUT + access metrics/PATCH/Revoke(401), #approval-banner auto-poll + Deny(200->410), RBAC/viewer/anti-enumeration/revoke-before-pickup(410), >=12px typography & storage hygiene');
} catch (error) {
  console.error(redact(error?.stack ?? String(error)));
  process.exitCode = 1;
} finally {
  await browser.close();
}
