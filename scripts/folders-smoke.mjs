// Browser half of folders-check.mjs. Its stdout contains a private clipboard
// payload: only run through that host runner, never log this pipe or use a real library.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.equal(process.env.VE_FOLDER_SMOKE, '1', 'Use scripts/check-image.sh');
const base = new URL(process.env.PUBLIC_URL);
assert.ok(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
const token = (await readFile(process.env.TOKEN_FILE ?? '/run/secrets/api_token', 'utf8')).trim();
const catalogPath = join(process.env.VISUAL_EXPLAINER_OUTPUT_DIR ?? '/data', '.entities.json');
const originalCatalog = JSON.parse(await readFile(catalogPath, 'utf8'));

async function api(path, { method = 'GET', body, raw, auth = token, status = 200 } = {}) {
  const target = new URL(path, base);
  assert.equal(target.origin, base.origin, 'Never contact a deployed server');
  const response = await fetch(target, {
    method, headers: { Authorization: `Bearer ${auth}`, ...(raw !== undefined
      ? { 'Content-Type': 'text/html; charset=utf-8' } : body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(180000),
  });
  assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
  if (status === 204) return null;
  return response.headers.get('content-type')?.includes('application/json') ? response.json() : response.text();
}
const initial = await api('/api/tree');
const legacy = await api('/api/entities');
assert.deepEqual(initial.entities, legacy.entities);
assert.deepEqual(initial.pages, (await api('/api/pages')).pages);
assert.equal(initial.totalCount, legacy.totalCount);
for (const entity of initial.entities) {
  const tree = await api(`/api/entities/${entity.id}/tree`);
  assert.deepEqual(initial.folders.filter(folder => folder.entityId === entity.id).map(({ path }) => ({ path })), tree.folders);
}
for (const body of [{}, { id: null, name: 'Invalid' }, { id: 'INVALID ID', name: 'Invalid' }]) {
  await api('/api/entities', { method: 'POST', body, status: 400 });
}
const explicit = (await api('/api/entities', {
  method: 'POST', body: { id: 'folder-smoke-legacy', name: 'Legacy ID still supported' }, status: 201,
})).entity;
assert.equal(explicit.id, 'folder-smoke-legacy');
await api(`/api/entities/${explicit.id}`, { method: 'DELETE', status: 204 });

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => {
    errors.push(`Unexpected browser ${dialog.type()}`);
    await dialog.dismiss();
  });
  await page.goto(base.href);
  await page.locator('#login[open]').waitFor();
  await page.locator('#key').fill(token);
  await page.locator('#login-submit').click();
  await page.locator('#login').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.documentElement.dataset.sync === 'ready');
  assert.equal(await page.locator('#space-create, #entity-filter').count(), 0, 'There must be no separate space flow');
  assert.equal(await page.locator('#folder-create, #folder-api, #page-edit, #page-versions, .folder-action').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes('空间'), 'The library must present folders, not spaces');
  for (const entity of initial.entities) {
    assert.equal(await page.locator(`.folder[data-entity-id="${entity.id}"][data-path=""]`).count(), 1, 'Existing groups appear in the same tree');
  }
  for (const item of initial.pages.filter(item => item.entityId === null)) {
    assert.equal(await page.locator(`#list > .report[data-filename="${item.filename}"]`).count(), 1, 'Unassigned pages appear at the root');
  }
  // Default collapsed sidebar: all folders start closed on no-hash load, and expansion does not persist across reload.
  const initialFolderCount = await page.locator('#list .folder').count();
  assert.ok(initialFolderCount > 0, 'Fixture must have at least one folder to verify default collapsed state');
  assert.equal(await page.locator('#list .folder[open]').count(), 0, 'All folders must default to collapsed on initial no-hash load');
  const firstInitialFolder = page.locator('#list > .folder').first();
  await firstInitialFolder.locator(':scope > summary').click();
  assert.equal(await firstInitialFolder.evaluate(el => el.open), true, 'Clicking collapsed folder summary must expand it');
  await page.evaluate(() => history.replaceState(null, '', location.pathname + location.search));
  await page.reload();
  await page.waitForFunction(() => !pageRequest && document.documentElement.dataset.sync === 'ready');
  assert.equal(await page.locator('#list .folder[open]').count(), 0, 'Reloading without hash must reset all folders to collapsed (no persisted expansion)');

  async function currentRow(p = page) {
    const current = await p.evaluate(() => currentFolder);
    return current.entityId ? p.locator(`.folder[data-entity-id="${current.entityId}"][data-path="${current.path}"] > summary`) : p.locator('#folder-root');
  }
  async function contextAction(row, name, p = page) {
    await row.click({ button: 'right' });
    await p.getByRole('menuitem', { name, exact: true }).click();
  }
  async function newFolder(name, route, body) {
    await contextAction(await currentRow(), 'New folder');
    assert.equal(await page.locator('#edit-title').innerText(), 'New folder');
    assert.equal(await page.locator('#edit-dialog input:visible').count(), 1, 'Creation asks only for a name, never an ID or path');
    assert.equal(await page.locator('#edit-name').isVisible(), true);
    assert.equal(await page.locator('#edit-entity').isVisible(), false);
    await page.locator('#edit-name').fill(name);
    const pending = page.waitForResponse(response => new URL(response.url()).pathname === route && response.request().method() === 'POST');
    await page.locator('#edit-submit').click();
    const response = await pending;
    assert.equal(response.status(), 201, await response.text());
    assert.deepEqual(response.request().postDataJSON(), body);
    const data = await response.json();
    await page.locator('#edit-dialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !pageRequest && document.documentElement.dataset.sync === 'ready');
    return data;
  }
  await page.locator('#folder-root').click();
  const created = (await newFolder('  文件夹回归  ', '/api/entities', { name: '文件夹回归' })).entity;
  assert.match(created.id, /^[a-z0-9][a-z0-9_-]{0,63}$/);
  assert.equal(created.name, '文件夹回归');
  assert.ok(!initial.entities.some(entity => entity.id === created.id));
  assert.equal(await page.locator('#folder-location').innerText(), '文件夹回归');
  await newFolder('子文件夹', `/api/entities/${created.id}/folders`, { path: '子文件夹' });
  await newFolder('更深层', `/api/entities/${created.id}/folders`, { path: '子文件夹/更深层' });
  assert.equal(await page.locator('#folder-location').innerText(), '文件夹回归 / 子文件夹/更深层');
  const root = page.locator(`.folder[data-entity-id="${created.id}"][data-path=""]`);
  assert.equal(await root.locator('.folder').count(), 2, 'Children are nested under the same top-level folder');

  await contextAction(await currentRow(), 'New folder');
  await page.locator('#edit-name').fill('not/a/name');
  await page.locator('#edit-submit').click();
  await page.locator('#edit-error').filter({ hasText: 'Enter a valid name' }).waitFor();
  assert.equal(await page.locator('#edit-dialog').isVisible(), true);
  await page.locator('[data-close="edit-dialog"]').click();

  await page.locator('#folder-root').click();
  const sibling = (await newFolder('另一个文件夹', '/api/entities', { name: '另一个文件夹' })).entity;
  assert.notEqual(sibling.id, created.id);
  await contextAction(page.locator(`.folder[data-entity-id="${sibling.id}"][data-path=""] > summary`), 'Delete empty folder');
  await page.locator('#confirm-submit').click();
  await page.locator('#confirm-dialog').waitFor({ state: 'hidden' });
  await page.locator(`.folder[data-entity-id="${sibling.id}"]`).waitFor({ state: 'detached' });
  assert.equal(await page.locator('#folder-root').getAttribute('aria-current'), 'location');

  // Root folders have the same management entry, without requiring an identifier.
  await contextAction(root.locator(':scope > summary'), 'Rename');
  await page.locator('#edit-name').fill('改名后的文件夹');
  await page.locator('#edit-submit').click();
  await page.locator('#edit-dialog').waitFor({ state: 'hidden' });
  await root.locator(':scope > summary .folder-name').filter({ hasText: '改名后的文件夹' }).waitFor();
  assert.equal((await api('/api/entities')).entities.find(entity => entity.id === created.id).name, '改名后的文件夹');

  const named = await api(`/api/entities/${created.id}/tokens`, {
    method: 'POST', body: { name: 'existing-named-agent' }, status: 201,
  });
  const unnamed = await api(`/api/entities/${created.id}/tokens`, { method: 'POST', body: {}, status: 201 });
  for (const existing of [named, unnamed]) {
    assert.equal(Object.hasOwn(existing.token, 'expiresAt'), false, 'Legacy create defaults to no expiry');
    await api(`/api/entities/${created.id}/tree`, { auth: existing.secret });
  }
  const registryPath = join(process.env.VISUAL_EXPLAINER_OUTPUT_DIR ?? '/data', '.tokens.json');
  const originalRegistry = JSON.parse(await readFile(registryPath, 'utf8'));
  const child = page.locator(`.folder[data-entity-id="${created.id}"][data-path="子文件夹/更深层"]`);
  await child.locator(':scope > summary > .folder-name').click();
  const issued = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/entities/${created.id}/tokens` && request.method() === 'POST') issued.push(request);
  });
  const readyPrompt = () => page.waitForFunction(() => !document.querySelector('#copy-api').disabled);
  async function closeApi() {
    await page.locator('[data-close="api-dialog"]').click();
    await page.waitForFunction(() => document.getElementById('api-payload').value === '' && document.getElementById('api-prompt-preview').textContent === '');
  }
  async function approveViaUi(label, { ttlSeconds = 604800, sliding = false, folderPath = '子文件夹/更深层' } = {}) {
    const reqRes = await fetch(new URL(`/api/entities/${created.id}/agent/requests`, base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, ttl_seconds: ttlSeconds, sliding, folder: folderPath }),
    });
    assert.equal(reqRes.status, 201, await reqRes.clone().text());
    const reqData = await reqRes.json();
    await contextAction(await currentRow(), 'Folder API');
    await readyPrompt();
    const pendingRow = page.locator(`#api-pending-list .approval-item[data-request-id="${reqData.request_id}"]`);
    await pendingRow.waitFor({ state: 'visible' });
    await pendingRow.getByRole('button', { name: 'Approve', exact: true }).click();
    await pendingRow.waitFor({ state: 'detached' });
    const pickupRes = await fetch(new URL(`/api/entities/${created.id}/agent/requests/${reqData.request_id}`, base), {
      headers: { Authorization: `Bearer ${reqData.poll_token}` },
    });
    assert.equal(pickupRes.status, 200, await pickupRes.clone().text());
    const pickup = await pickupRes.json();
    const keyRow = page.locator(`#api-keys-list .key-row[data-key-id="${pickup.token_id}"]`);
    await keyRow.waitFor({ state: 'visible' });
    return { reqData, pickup, keyRow };
  }

  // Opening Folder API must be keyless: ZERO POST /tokens, no raw key inputs, short prompt only.
  await contextAction(await currentRow(), 'Folder API');
  await readyPrompt();
  await page.waitForFunction(() => document.querySelector('#api-keys-list')?.textContent !== 'Loading…');
  assert.equal(issued.length, 0, 'Opening Folder API must emit ZERO POST /tokens requests');
  assert.ok((await page.locator('#api-scope').innerText()).includes('改名后的文件夹'));
  assert.ok((await page.locator('#api-scope').innerText()).includes('all its subfolders'), 'Nested-folder API must accurately disclose its top-level scope');
  assert.equal(await page.locator('#token-name, #token-form, #token-create, #api-tokens, #copy-secret, #copy-command, #copy-agent, #api-secret, #api-validity').count(), 0);
  const childShortPrompt = await page.locator('#api-payload').inputValue();
  assert.ok(childShortPrompt.includes(`/api/entities/${created.id}/agent/requests`));
  assert.ok(childShortPrompt.includes('"folder":"子文件夹/更深层"'));
  assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(childShortPrompt), false, 'Folder API prompt must never contain a ve_ secret');
  await closeApi();

  // Approve a scoped key via the keyless Device Approval flow, then edit TTL inline via PATCH.
  const firstApproved = await approveViaUi('Folder Smoke Agent', { ttlSeconds: 604800, sliding: false, folderPath: '子文件夹/更深层' });
  const agent = firstApproved.pickup.token;
  const credentialTokenId = firstApproved.pickup.token_id;
  assert.match(agent, /^ve_[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.length, 0, 'Device approval flow must never trigger UI POST /tokens');
  let currentToken = (await api(`/api/entities/${created.id}/tokens`)).tokens.find(t => t.id === credentialTokenId);
  assert.ok(currentToken, 'Approved token must appear in entity token list');
  assert.ok(Math.abs(Date.parse(currentToken.expiresAt) - Date.parse(currentToken.createdAt) - 604800000) < 5000);
  for (const value of ['86400', '2592000', 'none', '604800']) {
    const updated = page.waitForResponse(response => new URL(response.url()).pathname === `/api/entities/${created.id}/tokens/${credentialTokenId}` && response.request().method() === 'PATCH');
    const rowSelect = page.locator(`#api-keys-list .key-row[data-key-id="${credentialTokenId}"] .inline-ttl-select`);
    await rowSelect.waitFor({ state: 'visible' });
    await rowSelect.selectOption(value);
    const edit = await updated;
    assert.equal(edit.status(), 200);
    assert.deepEqual(edit.request().postDataJSON(), { expiresIn: value === 'none' ? null : Number(value), sliding: false });
    const result = await edit.json();
    assert.deepEqual(Object.keys(result), ['token'], 'Expiry edits return no recoverable secret');
    currentToken = result.token;
    assert.equal(currentToken.id, credentialTokenId);
    assert.equal(Object.hasOwn(currentToken, 'expiresAt'), value !== 'none');
    await page.waitForFunction(
      id => !document.querySelector(`#api-keys-list .key-row[data-key-id="${id}"] .inline-ttl-select`)?.disabled,
      credentialTokenId,
    );
    await api(`/api/entities/${created.id}/tree`, { auth: agent });
  }
  assert.equal(issued.length, 0, 'Validity edits must not accumulate credentials');
  await closeApi();
  await page.evaluate(() => loadPages(true));
  await page.waitForFunction(() => !pageRequest && document.documentElement.dataset.sync === 'ready');
  await root.locator(':scope > summary > .folder-name').click();
  await contextAction(await currentRow(), 'Folder API');
  await readyPrompt();
  assert.ok(!(await page.locator('#api-payload').inputValue()).includes('更深层'));
  await closeApi();
  if (!(await root.evaluate(element => element.open))) await root.locator(':scope > summary').click();
  await child.locator(':scope > summary > .folder-name').click();
  await contextAction(await currentRow(), 'Folder API');
  await readyPrompt();
  assert.ok((await page.locator('#api-payload').inputValue()).includes('"folder":"子文件夹/更深层"'));
  const stripTokenRuntime = ({ accessCount, lastUsedAt, listeningCount, workingCount, state, ...rest }) => rest;
  const listed = (await api(`/api/entities/${created.id}/tokens`)).tokens;
  assert.deepEqual(listed.map(stripTokenRuntime), [named.token, unnamed.token, currentToken].map(stripTokenRuntime), 'Lists expose metadata, not secrets');
  assert.equal(issued.length, 0);
  const storage = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  assert.ok(!storage.includes(agent) && !storage.includes(token), 'No credential may enter browser storage');
  await closeApi();
  await api('/api/tree', { auth: agent, status: 403 });
  await api('/api/entities', { method: 'POST', body: { name: 'Forbidden' }, auth: agent, status: 403 });
  if (initial.entities.length) await api(`/api/entities/${initial.entities[0].id}/tree`, { auth: agent, status: 403 });

  const filePath = '子文件夹/更深层/diagram.html';
  const fileRoute = `/api/entities/${created.id}/files/${filePath.split('/').map(encodeURIComponent).join('/')}`;
  const source = marker => `<!doctype html><html><head><title>${marker}</title></head><body><h1>${marker}</h1></body></html>\n`;
  const first = await api(fileRoute, { method: 'PUT', raw: source('FOLDER_UI_V1'), auth: agent, status: 201 });
  const second = await api(fileRoute, { method: 'PUT', raw: source('FOLDER_UI_V2'), auth: agent });
  assert.equal(second.page.filename, first.page.filename);
  assert.equal(second.page.url, first.page.url);
  assert.equal(await api(fileRoute, { auth: agent }), source('FOLDER_UI_V2'));
  await page.evaluate(() => loadPages(true));
  await page.waitForFunction(() => !pageRequest && document.documentElement.dataset.sync === 'ready');
  // Search reveals a diagram even when its parent folder was collapsed.
  await page.locator('#search').fill('FOLDER_UI_V2');
  await page.locator(`.report[data-filename="${first.page.filename}"]`).click();
  await page.locator('#search').fill('');
  assert.equal(await page.locator('#folder-location').innerText(), '改名后的文件夹 / 子文件夹/更深层');
  // Clicking #collapse-all immediately collapses all expanded folders and nested subfolders.
  assert.ok(await page.locator('#list .folder[open]').count() >= 3, 'Ancestors of selected diagram should be expanded before collapse-all');
  await page.locator('#collapse-all').click();
  assert.equal(await page.locator('#list .folder[open]').count(), 0, 'Collapse all must immediately close all folders and subfolders');
  // Deep-linking via #filename expands ONLY the target diagram's ancestor path while keeping other top-level folders collapsed.
  await page.goto('about:blank');
  await page.goto(base.href + '#' + encodeURIComponent(first.page.filename));
  await page.waitForFunction(() => !pageRequest && document.documentElement.dataset.sync === 'ready');
  const openKeys = await page.locator('#list .folder[open]').evaluateAll(els => els.map(el => `${el.dataset.entityId}:${el.dataset.path}`).sort());
  assert.deepEqual(openKeys, [`${created.id}:`, `${created.id}:子文件夹`, `${created.id}:子文件夹/更深层`].sort(),
    'Deep-link #filename must expand only the target page ancestor chain and leave sibling top-level folders collapsed');
  await contextAction(page.locator(`.report[data-filename="${first.page.filename}"]`), 'Version history');
  const oldVersion = page.locator(`.version-row[data-revision="${first.revision}"]`);
  await oldVersion.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.locator('#history-banner').waitFor({ state: 'visible' });
  await page.frameLocator('#preview').getByRole('heading', { name: 'FOLDER_UI_V1', exact: true }).waitFor();
  await page.locator('#history-restore').click();
  await page.locator('#confirm-submit').click();
  await page.locator('#confirm-dialog').waitFor({ state: 'hidden' });
  assert.equal(await api(fileRoute, { auth: agent }), source('FOLDER_UI_V1'), 'UI restore republishes the saved source');
  assert.ok((await api(first.page.url)).includes('FOLDER_UI_V1'), 'Existing signed URL survives restore');

  const current = await api('/api/tree');
  const stripUrl = ({ url, ...rest }) => rest;
  for (const entity of initial.entities) assert.deepEqual(current.entities.find(item => item.id === entity.id), entity);
  for (const item of initial.pages) assert.deepEqual(stripUrl(current.pages.find(value => value.filename === item.filename)), stripUrl(item), 'Folder operations preserve every existing record');
  for (const folder of initial.folders) assert.ok(current.folders.some(value => value.entityId === folder.entityId && value.path === folder.path));
  const saved = JSON.parse(await readFile(catalogPath, 'utf8'));
  for (const [filename, location] of Object.entries(originalCatalog.pages)) assert.deepEqual(saved.pages[filename], location);
  for (const entity of originalCatalog.entities) assert.deepEqual(saved.entities.find(item => item.id === entity.id), entity);

  await api(`/api/entities/${created.id}/tokens/${credentialTokenId}`, { method: 'DELETE', status: 204 });
  await api(`/api/entities/${created.id}/tree`, { auth: agent, status: 401 });
  const freshApproved = await approveViaUi('Folder Smoke Runner', { ttlSeconds: 604800, sliding: false, folderPath: '子文件夹/更深层' });
  const freshSecret = freshApproved.pickup.token;
  const freshTokenId = freshApproved.pickup.token_id;
  const pickupInstructions = freshApproved.pickup.instructions;
  assert.equal(issued.length, 0, 'Keyless approval never uses direct POST /tokens');
  assert.notEqual(freshTokenId, credentialTokenId);
  await page.getByRole('button', { name: 'Copy Agent prompt', exact: true }).click();
  await page.locator('#api-status').filter({ hasText: 'Copied' }).waitFor();
  const copyPayload = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copyPayload, await page.locator('#api-payload').inputValue(), 'Read the real browser clipboard, not a stub');
  assert.ok(copyPayload.includes(`/api/entities/${created.id}/agent/requests`) && copyPayload.includes('"folder":"子文件夹/更深层"'));
  assert.equal(/ve_[A-Za-z0-9_-]{8,}/.test(copyPayload), false, 'Copied prompt must never contain any ve_ secret');

  // Verify the server-rendered one-time pickup instructions contain all original workflow markers & usable key.
  assert.ok(pickupInstructions.includes(freshSecret) && pickupInstructions.includes(encodeURIComponent('更深层')));
  assert.equal(pickupInstructions.split(freshSecret).length - 1, 1, 'Key should be declared once, not repeated across every curl');
  assert.ok(!pickupInstructions.includes('YOUR_FOLDER_TOKEN'));
  assert.ok(pickupInstructions.includes('## 1.') && pickupInstructions.includes('## 2.') && pickupInstructions.includes('## 3.'));
  assert.ok(pickupInstructions.includes('/api/visual-explainer/bundle?refs=kit,diagrams'));
  assert.ok(pickupInstructions.includes('/api/visual-explainer/SKILL.md') && pickupInstructions.includes('/api/visual-explainer/references/style-guide.md'));
  assert.ok(pickupInstructions.indexOf('/api/visual-explainer/bundle?refs=kit,diagrams') < pickupInstructions.indexOf('-X PUT'), 'Original bundle must come before publishing');
  const firstBashBlock = pickupInstructions.match(/```bash\n([\s\S]*?)```/)?.[1] ?? '';
  assert.equal((firstBashBlock.match(/\bcurl\b/g) ?? []).length, 1, 'Section 1 bootstrap must be a single curl command');
  for (const marker of ['/prepare', '/prompts/', 'diagram.src.html', 'diagram.render.json', 'render.content', 'checksheet', '/comments?status=open', '/resolve', '/reopen', '/api/pages/<filename>/versions/v2', '/api/pages/<filename>/restore']) assert.ok(pickupInstructions.includes(marker));
  assert.equal(await page.locator('#api-payload').isVisible(), false);
  // Show redacted instructions for evidence, never screenshotting a credential.
  await page.evaluate((redactedInstructions) => {
    const payload = document.querySelector('#api-payload');
    payload.value = redactedInstructions;
    payload.hidden = false;
    payload.style.height = '420px';
    payload.setSelectionRange(0, 0);
    payload.scrollTop = 0;
  }, pickupInstructions.replace(/ve_[A-Za-z0-9_-]{43}/g, '[redacted]'));
  await page.screenshot({ path: '/tmp/ve-original-copy-instructions.png' });
  await page.locator('#api-payload').evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.screenshot({ path: '/tmp/ve-original-copy-commands.png' });
  await closeApi();
  await api(`/api/entities/${created.id}/tree`, { auth: freshSecret });
  for (const existing of [named, unnamed]) await api(`/api/entities/${created.id}/tree`, { auth: existing.secret });
  const registry = JSON.parse(await readFile(registryPath, 'utf8'));
  assert.equal(registry.version, 1);
  assert.deepEqual(registry.tokens.filter(entry => entry.id !== freshTokenId), originalRegistry.tokens,
    'Existing named/unnamed records and hashes remain byte-for-byte equivalent, without migration');
  for (const secret of [token, agent, freshSecret, named.secret, unnamed.secret]) assert.ok(!JSON.stringify(registry).includes(secret));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#nav-toggle').click();
  await contextAction(await currentRow(), 'Folder API');
  await readyPrompt();
  assert.ok(await page.locator('#api-dialog').evaluate(element => element.getBoundingClientRect().width <= innerWidth), 'Compact API panel fits the mobile viewport');
  assert.equal(issued.length, 0, 'Mobile rendering must remain keyless');
  await closeApi();
  await page.locator('#folder-root').click();
  assert.equal(await page.locator('#folder-create').count(), 0);
  assert.ok(await page.locator('#library').evaluate(element => element.scrollWidth <= element.clientWidth), 'Folder controls fit the mobile drawer');
  await contextAction(await currentRow(), 'New folder');
  assert.equal(await page.locator('#edit-dialog input:visible').count(), 1);
  await page.locator('[data-close="edit-dialog"]').click();
  await page.reload();
  await page.locator('#nav-toggle').click();
  await page.locator(`.folder[data-entity-id="${created.id}"][data-path="子文件夹/更深层"]`).waitFor();

  const viewer = await browser.newContext();
  const readOnly = await viewer.newPage();
  const viewerKey = createHmac('sha256', token).update('viewer-access').digest('hex');
  await readOnly.goto(new URL('/?access=' + viewerKey, base).href);
  await readOnly.waitForFunction(() => document.documentElement.dataset.sync === 'ready');
  const viewerTokenRequests = [];
  readOnly.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.includes('/tokens') || pathname.includes('/agent/requests')) viewerTokenRequests.push(request);
  });
  await readOnly.locator(`.folder[data-entity-id="${created.id}"][data-path=""] > summary > .folder-name`).click();
  const beforeViewer = await readFile(registryPath, 'utf8');
  await contextAction(await currentRow(readOnly), 'Folder API', readOnly);
  assert.equal(await readOnly.locator('#api-admin').isVisible(), false);
  assert.equal(await readOnly.locator('#api-payload').inputValue(), '');
  assert.equal(await readOnly.locator('#api-prompt-preview').innerText(), '');
  assert.equal(await readOnly.locator('#login').isVisible(), false, 'Opening read-only API must not promote or prompt the viewer');
  assert.equal(viewerTokenRequests.length, 0, 'Viewer API must not request token or approval metadata');
  assert.equal(await readFile(registryPath, 'utf8'), beforeViewer);
  const forbidden = await readOnly.evaluate(async route => {
    const response = await fetch(route, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: null }) });
    return { status: response.status, body: await response.json() };
  }, `/api/entities/${created.id}/tokens/${freshTokenId}`);
  assert.equal(forbidden.status, 401, 'Viewers cannot change validity either');
  assert.deepEqual(Object.keys(forbidden.body), ['error']);
  await readOnly.locator('[data-close="api-dialog"]').click();
  await readOnly.locator('#folder-root').click({ button: 'right' });
  assert.deepEqual(await readOnly.getByRole('menuitem').allTextContents(), ['Read-only']);
  assert.equal(await readOnly.getByRole('menuitem').isDisabled(), true);
  assert.equal(await readOnly.locator('#edit-dialog[open], #login[open]').count(), 0, 'Read-only menus have no mutation or credential-prompt action');
  await readOnly.keyboard.press('Escape');
  await viewer.close();
  assert.deepEqual(errors, [], 'The folder UI must not emit browser errors');
  // The host runner captures this pipe privately, executes the exact picked-up curl,
  // and revokes the key afterward. Never print this JSON to a terminal or log.
  process.stdout.write(JSON.stringify({ copyPayload, pickupInstructions, entityId: created.id, tokenId: freshTokenId,
    path: '子文件夹/更深层/guides/example.html', legacyTokens: [named.token, unnamed.token] }));
} finally {
  await browser.close();
}
