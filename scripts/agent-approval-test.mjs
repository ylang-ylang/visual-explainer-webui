#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  buildShortPrompt,
  createAgentApprovalStore,
  MAX_LABEL_CHARS,
  MAX_PENDING_GLOBAL,
  MAX_PENDING_PER_ENTITY,
  MAX_PENDING_PHANTOM,
  PICKUP_TTL_MS,
  POLL_INTERVAL_SECONDS,
  renderApprovedInstructions,
  REQUEST_TTL_MS,
  TTL_PRESETS,
  USER_CODE_ALPHABET,
} from '../remote-app/agent-approval.mjs';
import { ApiError, createCatalog } from '../remote-app/catalog.mjs';
import { createTokens } from '../remote-app/tokens.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const bootstrapTemplate = await readFile(join(repoRoot, 'remote-app/builtin-skills/bootstrap-prompt.md'), 'utf8');
const PUBLIC_URL = 'https://ve.example.com';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 've-agent-approval-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('full 4-step device approval lifecycle: 201 -> 202 pending -> approve -> 200 one-time pickup -> 410 gone', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const entity = await catalog.create('arch-space', 'Architecture Space');
  const tokens = await createTokens(dir, catalog, { now: () => now });
  const store = createAgentApprovalStore({ now: () => now });

  try {
    const created = store.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Claude Code: render overview', ttl_seconds: 3600, sliding: true },
      publicUrl: PUBLIC_URL,
    });

    assert.match(created.request_id, /^[0-9a-f]{32}$/);
    assert.match(created.user_code, new RegExp(`^[${USER_CODE_ALPHABET}]{4}-[${USER_CODE_ALPHABET}]{4}$`));
    assert.equal(created.approval_url, `${PUBLIC_URL}/?agent=arch-space&req=${created.request_id}`);
    assert.equal(created.poll_url, `${PUBLIC_URL}/api/entities/arch-space/agent/requests/${created.request_id}`);
    assert.match(created.poll_token, /^ve_poll_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.expires_at, new Date(now + REQUEST_TTL_MS).toISOString());
    assert.equal(created.poll_interval_seconds, POLL_INTERVAL_SECONDS);
    assert.ok(created.instructions.includes(created.user_code));
    assert.ok(created.instructions.includes(created.approval_url));
    assert.ok(created.instructions.includes(created.poll_url));
    assert.ok(created.instructions.includes(created.poll_token));

    // Pending poll with wrong token / wrong entity -> 401
    assert.throws(
      () => store.pollRequest({ entityId: entity.id, requestId: created.request_id, pollToken: 've_poll_wrong' }),
      err => err instanceof ApiError && err.status === 401,
    );
    assert.throws(
      () => store.pollRequest({ entityId: 'other-space', requestId: created.request_id, pollToken: created.poll_token }),
      err => err instanceof ApiError && err.status === 401,
    );
    assert.throws(
      () => store.pollRequest({ entityId: entity.id, requestId: created.request_id, pollToken: '' }),
      err => err instanceof ApiError && err.status === 401,
    );

    // Pending poll with valid poll_token -> 202
    const pendingPoll = store.pollRequest({
      entityId: entity.id,
      requestId: created.request_id,
      pollToken: created.poll_token,
    });
    assert.equal(pendingPoll.httpStatus, 202);
    assert.deepEqual(pendingPoll.body, {
      status: 'pending',
      request_id: created.request_id,
      user_code: created.user_code,
      expires_at: created.expires_at,
      poll_interval_seconds: POLL_INTERVAL_SECONDS,
    });

    // listPending exposes metadata only (no poll_token / hash / secret)
    const listed = store.listPending({ catalog });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].request_id, created.request_id);
    assert.equal(listed[0].user_code, created.user_code);
    assert.equal(listed[0].entity_id, entity.id);
    assert.equal(listed[0].entity_name, 'Architecture Space');
    assert.equal(listed[0].label, 'Claude Code: render overview');
    assert.equal(listed[0].requested_ttl_seconds, 3600);
    assert.equal(listed[0].requested_sliding, true);
    assert.equal('poll_token' in listed[0], false);
    assert.equal('pollTokenHash' in listed[0], false);

    // Approve request -> returns metadata only (no plaintext secret!)
    const approved = await store.approveRequest({
      entityId: entity.id,
      requestId: created.request_id,
      overrides: {},
      entity,
      approvedBy: 'Owner',
      createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
      getTemplate: () => bootstrapTemplate,
      publicUrl: PUBLIC_URL,
    });
    assert.deepEqual(Object.keys(approved), ['token']);
    assert.equal('secret' in approved, false);
    assert.equal('hash' in approved.token, false);
    assert.equal(approved.token.name, 'Claude Code: render overview');
    assert.equal(approved.token.ttlSeconds, 3600);
    assert.equal(approved.token.sliding, true);
    assert.equal(approved.token.approvedBy, 'Owner');
    assert.equal(store.listPending({ catalog }).length, 0);

    // Second approve or deny -> 409
    await assert.rejects(
      () => store.approveRequest({
        entityId: entity.id,
        requestId: created.request_id,
        entity,
        approvedBy: 'Owner',
        createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
        getTemplate: () => bootstrapTemplate,
        publicUrl: PUBLIC_URL,
      }),
      err => err instanceof ApiError && err.status === 409,
    );

    // One-time pickup -> 200 with VE_KEY and fully rendered bootstrap-prompt.md
    const pickup = store.pollRequest({
      entityId: entity.id,
      requestId: created.request_id,
      pollToken: created.poll_token,
      hasToken: tid => tokens.resolveById(tid).status === 'ok',
    });
    assert.equal(pickup.httpStatus, 200);
    assert.equal(pickup.body.status, 'approved');
    assert.equal(pickup.body.request_id, created.request_id);
    assert.equal(pickup.body.entity_id, entity.id);
    assert.equal(pickup.body.entity_name, 'Architecture Space');
    assert.match(pickup.body.token, /^ve_[A-Za-z0-9_-]{43}$/);
    assert.equal(pickup.body.token_id, approved.token.id);
    assert.equal(pickup.body.expires_at, approved.token.expiresAt);
    assert.equal(pickup.body.ttl_seconds, 3600);
    assert.equal(pickup.body.sliding, true);
    assert.ok(pickup.body.instructions.includes(`VE_KEY='${pickup.body.token}'`));
    assert.ok(pickup.body.instructions.includes('NEVER echo, print, commit, or paste'));
    assert.ok(pickup.body.instructions.includes('sliding renewal'));
    assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(pickup.body.instructions), false, 'All bootstrap placeholders must be rendered');

    // Issued token actually authenticates against tokens store
    const authed = tokens.authenticate(pickup.body.token);
    assert.equal(authed?.role, 'agent');
    assert.equal(authed?.entityId, entity.id);
    assert.equal(authed?.tokenId, approved.token.id);

    // Second poll -> 410 Gone (one-time pickup consumed)
    const secondPoll = store.pollRequest({
      entityId: entity.id,
      requestId: created.request_id,
      pollToken: created.poll_token,
    });
    assert.equal(secondPoll.httpStatus, 410);
    assert.equal(secondPoll.body.status, 'consumed');
  } finally {
    store.close();
  }
}));

test('deny flow returns 200 denied once then 410 consumed', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const entity = await catalog.create('deny-space', 'Deny Space');
  const store = createAgentApprovalStore({ now: () => now });

  try {
    const created = store.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Unknown Bot' },
      publicUrl: PUBLIC_URL,
    });
    const denied = store.denyRequest({ entityId: entity.id, requestId: created.request_id });
    assert.deepEqual(denied, { status: 'denied', requestId: created.request_id });
    assert.equal(store.listPending({ catalog }).length, 0);

    const firstPoll = store.pollRequest({
      entityId: entity.id,
      requestId: created.request_id,
      pollToken: created.poll_token,
    });
    assert.equal(firstPoll.httpStatus, 200);
    assert.deepEqual(firstPoll.body, { status: 'denied', request_id: created.request_id });

    const secondPoll = store.pollRequest({
      entityId: entity.id,
      requestId: created.request_id,
      pollToken: created.poll_token,
    });
    assert.equal(secondPoll.httpStatus, 410);
    assert.equal(secondPoll.body.status, 'consumed');
  } finally {
    store.close();
  }
}));

test('pending expiry (10m) and pickup expiry (2m or shorter token TTL) with injectable clock', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const entity = await catalog.create('expiry-space', 'Expiry Space');
  const tokens = await createTokens(dir, catalog, { now: () => now });
  const store = createAgentApprovalStore({ now: () => now });

  try {
    // 1. Pending request expires at 10m
    const req1 = store.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Slow Approver' },
      publicUrl: PUBLIC_URL,
    });
    now += REQUEST_TTL_MS - 1;
    assert.equal(store.pollRequest({ entityId: entity.id, requestId: req1.request_id, pollToken: req1.poll_token }).httpStatus, 202);
    now += 1;
    assert.equal(store.listPending({ catalog }).length, 0);
    await assert.rejects(
      () => store.approveRequest({
        entityId: entity.id,
        requestId: req1.request_id,
        entity,
        approvedBy: 'Owner',
        createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
        getTemplate: () => bootstrapTemplate,
        publicUrl: PUBLIC_URL,
      }),
      err => err instanceof ApiError && err.status === 410,
    );
    const pollExpired1 = store.pollRequest({ entityId: entity.id, requestId: req1.request_id, pollToken: req1.poll_token });
    assert.equal(pollExpired1.httpStatus, 410);
    assert.equal(pollExpired1.body.status, 'expired');

    // 2. Approved pickup expires at 2m if not picked up
    const req2 = store.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Abandoned Agent', ttl_seconds: 3600 },
      publicUrl: PUBLIC_URL,
    });
    await store.approveRequest({
      entityId: entity.id,
      requestId: req2.request_id,
      entity,
      approvedBy: 'Owner',
      createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
      getTemplate: () => bootstrapTemplate,
      publicUrl: PUBLIC_URL,
    });
    now += PICKUP_TTL_MS;
    const pollExpired2 = store.pollRequest({ entityId: entity.id, requestId: req2.request_id, pollToken: req2.poll_token });
    assert.equal(pollExpired2.httpStatus, 410);
    assert.equal(pollExpired2.body.status, 'expired');

    // 3. Pickup TTL is clamped by shorter token TTL (e.g. 30s < 120s)
    const req3 = store.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Short TTL Agent', ttl_seconds: 30 },
      publicUrl: PUBLIC_URL,
    });
    await store.approveRequest({
      entityId: entity.id,
      requestId: req3.request_id,
      entity,
      approvedBy: 'Owner',
      createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
      getTemplate: () => bootstrapTemplate,
      publicUrl: PUBLIC_URL,
    });
    now += 30_000;
    const pollExpired3 = store.pollRequest({ entityId: entity.id, requestId: req3.request_id, pollToken: req3.poll_token });
    assert.equal(pollExpired3.httpStatus, 410);
    assert.equal(pollExpired3.body.status, 'expired');
  } finally {
    store.close();
  }
}));

test('anti-enumeration and isolated phantom quota do not affect real entities', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const real = await catalog.create('real-space', 'Real Space');
  const store = createAgentApprovalStore({ now: () => now });

  try {
    const realRes = store.createRequest({
      entityId: real.id,
      entityExists: true,
      body: { label: 'Real Agent' },
      publicUrl: PUBLIC_URL,
    });
    const ghostRes = store.createRequest({
      entityId: 'nonexistent-space',
      entityExists: false,
      body: { label: 'Ghost Agent' },
      publicUrl: PUBLIC_URL,
    });

    // Identical response key structure
    assert.deepEqual(Object.keys(ghostRes).sort(), Object.keys(realRes).sort());
    assert.equal(store.pollRequest({ entityId: 'nonexistent-space', requestId: ghostRes.request_id, pollToken: ghostRes.poll_token }).httpStatus, 202);

    // Phantom never appears in listPending and cannot be approved/denied
    const pending = store.listPending({ catalog });
    assert.deepEqual(pending.map(r => r.entity_id), ['real-space']);
    assert.throws(
      () => store.denyRequest({ entityId: 'nonexistent-space', requestId: ghostRes.request_id }),
      err => err instanceof ApiError && err.status === 404,
    );

    // Fill phantom quota to MAX_PENDING_PHANTOM (16 total, 1 already created)
    for (let i = 1; i < MAX_PENDING_PHANTOM; i++) {
      const phantomEntity = `ghost-${Math.floor(i / MAX_PENDING_PER_ENTITY)}`;
      store.createRequest({
        entityId: phantomEntity,
        entityExists: false,
        body: { label: `Scanner ${i}` },
        publicUrl: PUBLIC_URL,
      });
    }
    // 17th phantom hits 429 with retryAfter
    assert.throws(
      () => store.createRequest({
        entityId: 'ghost-overflow',
        entityExists: false,
        body: { label: 'Overflow Scanner' },
        publicUrl: PUBLIC_URL,
      }),
      err => err instanceof ApiError && err.status === 429 && err.retryAfter >= 1 && err.retryAfter <= 60,
    );

    // Real entity is completely unaffected by full phantom pool!
    const realRes2 = store.createRequest({
      entityId: real.id,
      entityExists: true,
      body: { label: 'Real Agent 2' },
      publicUrl: PUBLIC_URL,
    });
    assert.ok(realRes2.request_id);
  } finally {
    store.close();
  }
}));

test('per-entity (5) and global (32) pending quotas return 429 with Retry-After', () => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const store = createAgentApprovalStore({ now: () => now });
  try {
    // Fill per-entity cap (5)
    for (let i = 0; i < MAX_PENDING_PER_ENTITY; i++) {
      now += 1000;
      store.createRequest({ entityId: 'ent-0', entityExists: true, body: { label: `Req ${i}` }, publicUrl: PUBLIC_URL });
    }
    assert.throws(
      () => store.createRequest({ entityId: 'ent-0', entityExists: true, body: { label: 'Req 6' }, publicUrl: PUBLIC_URL }),
      err => err instanceof ApiError && err.status === 429 && Number.isInteger(err.retryAfter) && err.retryAfter >= 1,
    );

    // Fill global cap (32) across other entities
    let count = MAX_PENDING_PER_ENTITY;
    for (let e = 1; count < MAX_PENDING_GLOBAL; e++) {
      for (let i = 0; i < MAX_PENDING_PER_ENTITY && count < MAX_PENDING_GLOBAL; i++) {
        now += 1000;
        store.createRequest({ entityId: `ent-${e}`, entityExists: true, body: { label: `Req ${e}-${i}` }, publicUrl: PUBLIC_URL });
        count += 1;
      }
    }
    assert.throws(
      () => store.createRequest({ entityId: 'ent-fresh', entityExists: true, body: { label: 'Global overflow' }, publicUrl: PUBLIC_URL }),
      err => err instanceof ApiError && err.status === 429 && Number.isInteger(err.retryAfter) && err.retryAfter >= 1,
    );

    // Ordering in listPending is oldest-first
    const pending = store.listPending();
    assert.equal(pending.length, MAX_PENDING_GLOBAL);
    for (let i = 1; i < pending.length; i++) {
      assert.ok(Date.parse(pending[i - 1].created_at) <= Date.parse(pending[i].created_at));
    }
  } finally {
    store.close();
  }
});

test('strict validation, label sanitization, prompt builders, and file/folder instruction rendering', () => withTempDir(async dir => {
  const catalog = await createCatalog(dir);
  const entity = await catalog.create('docs-space', 'Docs Space');
  const tokens = await createTokens(dir, catalog);
  const store = createAgentApprovalStore();

  try {
    // Unknown field rejected
    assert.throws(
      () => store.createRequest({ entityId: entity.id, entityExists: true, body: { label: 'Ok', extra: 1 }, publicUrl: PUBLIC_URL }),
      err => err instanceof ApiError && err.status === 400,
    );
    // Missing/empty/control-only label rejected
    for (const badLabel of [undefined, null, 123, '', '   ', '\n\t\x00\x1b']) {
      assert.throws(
        () => store.createRequest({ entityId: entity.id, entityExists: true, body: { label: badLabel }, publicUrl: PUBLIC_URL }),
        err => err instanceof ApiError && err.status === 400,
      );
    }
    // Overlong label + control chars sanitized and truncated to 64 chars
    const dirtyLabel = `  Agent\x00\n\tName  ${'x'.repeat(100)}`;
    const sanitizedReq = store.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: dirtyLabel },
      publicUrl: PUBLIC_URL,
    });
    const pendingItem = store.listPending({ catalog }).find(r => r.request_id === sanitizedReq.request_id);
    assert.equal([...pendingItem.label].length, MAX_LABEL_CHARS);
    assert.equal(/\p{Cc}/u.test(pendingItem.label), false);
    assert.ok(pendingItem.label.startsWith('Agent Name xxx'));

    // Invalid ttl_seconds rejected
    for (const badTtl of [0, -10, 1.5, '3600', true, null, 2592001]) {
      assert.throws(
        () => store.createRequest({ entityId: entity.id, entityExists: true, body: { label: 'A', ttl_seconds: badTtl }, publicUrl: PUBLIC_URL }),
        err => err instanceof ApiError && err.status === 400,
      );
    }
    // Non-strict boolean sliding rejected
    for (const badSliding of ['true', 'false', 1, 0, null]) {
      assert.throws(
        () => store.createRequest({ entityId: entity.id, entityExists: true, body: { label: 'A', sliding: badSliding }, publicUrl: PUBLIC_URL }),
        err => err instanceof ApiError && err.status === 400,
      );
    }
    // Invalid file/folder paths and mutual exclusion
    for (const badFile of ['../a.html', '/a.html', 'a\\b.html', 'a\x00b.html', '.hidden.html', 'a.src.html', 'not-html.txt', `${'a'.repeat(236)}.html`]) {
      assert.throws(
        () => store.createRequest({ entityId: entity.id, entityExists: true, body: { label: 'A', file: badFile }, publicUrl: PUBLIC_URL }),
        err => err instanceof ApiError && err.status === 400,
      );
    }
    for (const badFolder of ['../sub', '/sub', 'a\\b', 'sub/', '.git', 'a\nb', 'a'.repeat(241)]) {
      assert.throws(
        () => store.createRequest({ entityId: entity.id, entityExists: true, body: { label: 'A', folder: badFolder }, publicUrl: PUBLIC_URL }),
        err => err instanceof ApiError && err.status === 400,
      );
    }
    assert.throws(
      () => store.createRequest({
        entityId: entity.id,
        entityExists: true,
        body: { label: 'A', file: 'guides/intro.html', folder: 'guides' },
        publicUrl: PUBLIC_URL,
      }),
      err => err instanceof ApiError && err.status === 400,
    );

    // Approve overrides validation: unknown field & ttl_seconds: null + sliding: true -> 400
    await assert.rejects(
      () => store.approveRequest({
        entityId: entity.id,
        requestId: sanitizedReq.request_id,
        overrides: { bogus: true },
        entity,
        approvedBy: 'Owner',
        createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
        getTemplate: () => bootstrapTemplate,
        publicUrl: PUBLIC_URL,
      }),
      err => err instanceof ApiError && err.status === 400,
    );
    await assert.rejects(
      () => store.approveRequest({
        entityId: entity.id,
        requestId: sanitizedReq.request_id,
        overrides: { ttl_seconds: null, sliding: true },
        entity,
        approvedBy: 'Owner',
        createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
        getTemplate: () => bootstrapTemplate,
        publicUrl: PUBLIC_URL,
      }),
      err => err instanceof ApiError && err.status === 400,
    );

    // Approve with ttl_seconds: null (No expiry) succeeds
    const noExpApproved = await store.approveRequest({
      entityId: entity.id,
      requestId: sanitizedReq.request_id,
      overrides: { ttl_seconds: null, label: 'Permanent Key' },
      entity,
      approvedBy: 'Alice',
      createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
      getTemplate: () => bootstrapTemplate,
      publicUrl: PUBLIC_URL,
    });
    assert.equal(Object.hasOwn(noExpApproved.token, 'expiresAt'), false);
    assert.equal(noExpApproved.token.ttlSeconds, null);
    assert.equal(noExpApproved.token.sliding, false);
    assert.equal(noExpApproved.token.name, 'Permanent Key');
    assert.equal(noExpApproved.token.approvedBy, 'Alice');

    // buildShortPrompt for root, folder, and file
    const rootPrompt = buildShortPrompt({ publicUrl: PUBLIC_URL, entityId: entity.id, entityName: 'Docs Space' });
    assert.equal(rootPrompt.requestUrl, `${PUBLIC_URL}/api/entities/docs-space/agent/requests`);
    assert.ok(rootPrompt.prompt.includes(rootPrompt.requestUrl));
    assert.ok(!rootPrompt.prompt.includes('ve_'));
    assert.ok(rootPrompt.prompt.includes('user_code') && rootPrompt.prompt.includes('approval_url'));

    const folderPrompt = buildShortPrompt({ publicUrl: PUBLIC_URL, entityId: entity.id, entityName: 'Docs Space', folder: 'guides/v2' });
    assert.ok(folderPrompt.prompt.includes('"folder":"guides/v2"'));

    const filePrompt = buildShortPrompt({ publicUrl: PUBLIC_URL, entityId: entity.id, entityName: 'Docs Space', file: 'guides/arch.html' });
    assert.ok(filePrompt.prompt.includes('"file":"guides/arch.html"'));

    // renderApprovedInstructions for file and folder scopes (all 19 placeholders resolved)
    const fileInstr = renderApprovedInstructions({
      template: bootstrapTemplate,
      publicUrl: PUBLIC_URL,
      entity: { id: entity.id, name: entity.name },
      secret: "ve_test_secret_with'quote",
      file: 'guides/arch.html',
      filename: 'abc-123.html',
      expiresAt: '2026-06-01T13:00:00.000Z',
      ttlSeconds: 3600,
      sliding: false,
    });
    assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(fileInstr), false);
    assert.ok(fileInstr.includes("VE_KEY='ve_test_secret_with'\\''quote'"));
    assert.ok(fileInstr.includes('https://ve.example.com/api/entities/docs-space/files/guides/arch.html'));
    assert.ok(fileInstr.includes('guides/arch/<child>.html'));
    assert.ok(fileInstr.includes('- Filename: abc-123.html'));
    assert.ok(fileInstr.includes('https://ve.example.com/api/pages/abc-123.html/versions'));

    const folderInstr = renderApprovedInstructions({
      template: bootstrapTemplate,
      publicUrl: PUBLIC_URL,
      entity: { id: entity.id, name: entity.name },
      secret: 've_folder_secret',
      folder: 'guides',
      expiresAt: null,
      ttlSeconds: null,
      sliding: false,
    });
    assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(folderInstr), false);
    assert.ok(folderInstr.includes('https://ve.example.com/api/entities/docs-space/files/guides/guides/example.html'));
    assert.ok(folderInstr.includes('no expiry'));
    assert.deepEqual([...TTL_PRESETS], [900, 3600, 28800, 86400, 604800, 2592000]);
  } finally {
    store.close();
  }
}));

test('pickup sync on token edit, wipe on revoke, and entity deletion cleanup', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const entA = await catalog.create('sync-a', 'Sync A');
  const entB = await catalog.create('sync-b', 'Sync B');
  const tokens = await createTokens(dir, catalog, { now: () => now });
  const store = createAgentApprovalStore({ now: () => now });

  try {
    // 1. Sync pickup after token TTL/sliding edit before pickup
    const r1 = store.createRequest({
      entityId: entA.id,
      entityExists: true,
      body: { label: 'Sync Agent', ttl_seconds: 900, sliding: false },
      publicUrl: PUBLIC_URL,
    });
    const app1 = await store.approveRequest({
      entityId: entA.id,
      requestId: r1.request_id,
      entity: entA,
      approvedBy: 'Owner',
      createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
      getTemplate: () => bootstrapTemplate,
      publicUrl: PUBLIC_URL,
    });
    const edited = await tokens.setExpiry(entA.id, app1.token.id, 7200, { sliding: true });
    store.syncPickupForToken(app1.token.id, edited.token, () => bootstrapTemplate);

    const picked = store.pollRequest({
      entityId: entA.id,
      requestId: r1.request_id,
      pollToken: r1.poll_token,
      hasToken: tid => tokens.resolveById(tid).status === 'ok',
    });
    assert.equal(picked.httpStatus, 200);
    assert.equal(picked.body.ttl_seconds, 7200);
    assert.equal(picked.body.sliding, true);
    assert.equal(picked.body.expires_at, edited.token.expiresAt);
    assert.ok(picked.body.instructions.includes('TTL 7200s with sliding renewal'));

    // 2. Wipe pickup when token is revoked before pickup -> 410
    const r2 = store.createRequest({
      entityId: entA.id,
      entityExists: true,
      body: { label: 'Revoked Before Pickup' },
      publicUrl: PUBLIC_URL,
    });
    const app2 = await store.approveRequest({
      entityId: entA.id,
      requestId: r2.request_id,
      entity: entA,
      approvedBy: 'Owner',
      createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
      getTemplate: () => bootstrapTemplate,
      publicUrl: PUBLIC_URL,
    });
    await tokens.revoke(entA.id, app2.token.id);
    store.wipePickupForToken(app2.token.id);
    const wipedPoll = store.pollRequest({
      entityId: entA.id,
      requestId: r2.request_id,
      pollToken: r2.poll_token,
      hasToken: tid => tokens.resolveById(tid).status === 'ok',
    });
    assert.equal(wipedPoll.httpStatus, 410);

    // 3. Entity deletion clears pending + unconsumed pickups for that entity only
    const rA = store.createRequest({ entityId: entA.id, entityExists: true, body: { label: 'Pending A' }, publicUrl: PUBLIC_URL });
    const rB = store.createRequest({ entityId: entB.id, entityExists: true, body: { label: 'Pending B' }, publicUrl: PUBLIC_URL });
    store.revokeEntity(entA.id);
    assert.deepEqual(store.listPending({ catalog }).map(r => r.entity_id), [entB.id]);
    assert.throws(
      () => store.pollRequest({ entityId: entA.id, requestId: rA.request_id, pollToken: rA.poll_token }),
      err => err instanceof ApiError && err.status === 401,
    );
    assert.equal(store.pollRequest({ entityId: entB.id, requestId: rB.request_id, pollToken: rB.poll_token }).httpStatus, 202);
  } finally {
    store.close();
  }
}));

test('tokens.mjs: sliding TTL throttling, onExpiryUpdated callback, accessCount/lastUsedAt, and legacy .tokens.json zero-migration compatibility', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  await catalog.create('legacy-ent', 'Legacy Entity');
  const registryPath = join(dir, '.tokens.json');

  // Seed legacy .tokens.json (without expiresAt, ttlSeconds, sliding, approvedBy)
  const legacySecret = `ve_${randomBytes(32).toString('base64url')}`;
  const legacyEntry = {
    id: randomUUID(),
    entityId: 'legacy-ent',
    name: 'Legacy Permanent',
    createdAt: new Date(now - 86400_000).toISOString(),
    hash: createHash('sha256').update(legacySecret).digest('hex'),
  };
  const legacyBytes = JSON.stringify({ version: 1, tokens: [legacyEntry] }) + '\n';
  await writeFile(registryPath, legacyBytes, { mode: 0o600 });

  const expiryUpdates = [];
  let tokens = await createTokens(dir, catalog, {
    now: () => now,
    onExpiryUpdated: (tokenId, expiresAt) => expiryUpdates.push({ tokenId, expiresAt }),
  });

  // Startup did not rewrite legacy .tokens.json
  assert.equal(await readFile(registryPath, 'utf8'), legacyBytes);

  // Authenticating legacy token updates in-memory stats ONLY (zero disk write!)
  const legacyAuth = tokens.authenticate(legacySecret);
  assert.equal(legacyAuth?.tokenId, legacyEntry.id);
  assert.equal(legacyAuth?.expiresAt, null);
  assert.equal(await readFile(registryPath, 'utf8'), legacyBytes);

  const legacyMeta = tokens.list('legacy-ent').find(t => t.id === legacyEntry.id);
  assert.equal(legacyMeta.accessCount, 1);
  assert.equal(legacyMeta.lastUsedAt, new Date(now).toISOString());
  assert.equal(legacyMeta.sliding, false);
  assert.equal(legacyMeta.ttlSeconds, null);
  assert.equal(Object.hasOwn(legacyMeta, 'expiresAt'), false);
  assert.equal('hash' in legacyMeta, false);

  // Sliding without finite expiry rejected
  await assert.rejects(
    () => tokens.create('legacy-ent', 'Bad Sliding', null, { sliding: true }),
    err => err instanceof ApiError && err.status === 400,
  );
  await assert.rejects(
    () => tokens.setExpiry('legacy-ent', legacyEntry.id, undefined, { sliding: true }),
    err => err instanceof ApiError && err.status === 400,
  );

  // Create sliding token with short 8s TTL -> minAdvanceMs = min(8000/4, 5000) = 2000ms
  const slidingTok = await tokens.create('legacy-ent', 'Sliding Agent', 8, { sliding: true, approvedBy: 'Owner' });
  assert.equal(slidingTok.token.sliding, true);
  assert.equal(slidingTok.token.ttlSeconds, 8);
  assert.equal(slidingTok.token.approvedBy, 'Owner');
  assert.equal(slidingTok.token.accessCount, 0);
  assert.equal(slidingTok.token.lastUsedAt, null);
  assert.equal(slidingTok.token.expiresAt, new Date(now + 8000).toISOString());

  // At +1500ms (< 2000ms threshold): accessCount increments, expiresAt stays throttled, no callback
  now += 1500;
  const auth1 = tokens.authenticate(slidingTok.secret);
  assert.equal(auth1.expiresAt, new Date(Date.UTC(2026, 5, 1, 12, 0, 8)).toISOString());
  assert.equal(expiryUpdates.length, 0);

  // At +2500ms (>= 2000ms threshold): expiresAt advances to now + 8000ms, callback fired, persisted to disk
  now += 1000;
  const auth2 = tokens.authenticate(slidingTok.secret);
  const expectedAdvanced = new Date(now + 8000).toISOString();
  assert.equal(auth2.expiresAt, expectedAdvanced);
  assert.equal(expiryUpdates.length, 1);
  assert.deepEqual(expiryUpdates[0], { tokenId: slidingTok.token.id, expiresAt: expectedAdvanced });
  await tokens.flush();

  const onDisk = JSON.parse(await readFile(registryPath, 'utf8'));
  assert.deepEqual(onDisk.tokens.find(e => e.id === legacyEntry.id), legacyEntry, 'Legacy record untouched on disk');
  const diskSliding = onDisk.tokens.find(e => e.id === slidingTok.token.id);
  assert.equal(diskSliding.expiresAt, expectedAdvanced);
  assert.equal(diskSliding.ttlSeconds, 8);
  assert.equal(diskSliding.sliding, true);
  assert.equal(diskSliding.approvedBy, 'Owner');
  assert.equal((await stat(registryPath)).mode & 0o777, 0o600);

  // setExpiry: updating only expiresIn preserves sliding: true
  const updatedTtl = await tokens.setExpiry('legacy-ent', slidingTok.token.id, 60);
  assert.equal(updatedTtl.token.sliding, true);
  assert.equal(updatedTtl.token.ttlSeconds, 60);
  assert.equal(updatedTtl.token.expiresAt, new Date(now + 60_000).toISOString());

  // setExpiry: disabling sliding preserves expiresAt and ttlSeconds
  const disabledSliding = await tokens.setExpiry('legacy-ent', slidingTok.token.id, undefined, { sliding: false });
  assert.equal(disabledSliding.token.sliding, false);
  assert.equal(disabledSliding.token.ttlSeconds, 60);
  assert.equal(disabledSliding.token.expiresAt, updatedTtl.token.expiresAt);

  // setExpiry: re-enabling sliding alone works when ttlSeconds exists
  const reenabled = await tokens.update('legacy-ent', slidingTok.token.id, { sliding: true });
  assert.equal(reenabled.token.sliding, true);

  // setExpiry(null) clears expiresAt, ttlSeconds, sliding
  const cleared = await tokens.setExpiry('legacy-ent', slidingTok.token.id, null);
  assert.equal(Object.hasOwn(cleared.token, 'expiresAt'), false);
  assert.equal(cleared.token.ttlSeconds, null);
  assert.equal(cleared.token.sliding, false);

  // Reload validates extended schema cleanly and starts in-memory stats fresh at 0
  tokens = await createTokens(dir, catalog, { now: () => now });
  const reloadedAll = tokens.listAll();
  assert.equal(reloadedAll.length, 2);
  const reloadedSliding = reloadedAll.find(t => t.id === slidingTok.token.id);
  assert.equal(reloadedSliding.accessCount, 0);
  assert.equal(reloadedSliding.lastUsedAt, null);
  assert.equal(reloadedSliding.approvedBy, 'Owner');

  // Unknown field in .tokens.json is rejected on load
  const badDisk = JSON.parse(await readFile(registryPath, 'utf8'));
  badDisk.tokens[0].rogueField = true;
  await writeFile(registryPath, JSON.stringify(badDisk) + '\n', { mode: 0o600 });
  await assert.rejects(() => createTokens(dir, catalog), /Malformed token registry/);
}));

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
    await delay(300);
  }
  throw new Error('Disposable agent-approval test container did not become healthy');
}

function bindMountArgs() {
  const bindFiles = [
    'server.mjs', 'catalog.mjs', 'anchors.mjs', 'comments.mjs', 'events.mjs',
    'accounts.mjs', 'agent-approval.mjs', 'history.mjs', 'skills.mjs', 'tokens.mjs', 'index.html',
  ];
  const args = [];
  for (const file of bindFiles) {
    args.push('--mount', `type=bind,src=${join(repoRoot, 'remote-app', file)},dst=/opt/bridge/${file},readonly`);
  }
  args.push('--mount', `type=bind,src=${join(repoRoot, 'remote-app', 'builtin-skills')},dst=/opt/bridge/builtin-skills,readonly`);
  args.push('--mount', `type=bind,src=${join(repoRoot, 'remote-app', 'static')},dst=/opt/bridge/static,readonly`);
  return args;
}

const HAS_DOCKER_IMAGE = dockerImageAvailable(TEST_IMAGE);

test('HTTP E2E: public device flow, RBAC (admin/user/viewer/agent/skill-editor), Origin CSRF, body limit, token PATCH/DELETE sync', {
  skip: !HAS_DOCKER_IMAGE ? `Docker image ${TEST_IMAGE} not available` : false,
  timeout: 60000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 've-agent-http-'));
  const dataDir = join(fixture, 'data');
  const tokenPath = join(fixture, 'token');
  const adminToken = randomBytes(32).toString('hex');
  const viewerKey = createHmac('sha256', adminToken).update('viewer-access').digest('hex');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const containerName = `ve-agent-http-${process.pid}-${Date.now()}`;

  async function req(path, { method = 'GET', auth = adminToken, body, rawBody, headers = {} } = {}) {
    const res = await fetch(new URL(path, baseUrl), {
      method,
      headers: {
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(rawBody !== undefined ? { body: rawBody } : body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text, headers: res.headers };
  }

  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(tokenPath, adminToken, { mode: 0o444 });
    await chmod(fixture, 0o777);
    await chmod(dataDir, 0o777);

    const started = spawnSync('docker', [
      'run', '-d', '--rm', '--name', containerName,
      '-p', `127.0.0.1:${port}:8080`,
      '--env', `PUBLIC_URL=${baseUrl}`,
      '--env', 'VISUAL_EXPLAINER_OUTPUT_DIR=/data',
      '--env', 'TOKEN_FILE=/run/secrets/api_token',
      '--mount', `type=bind,src=${dataDir},dst=/data`,
      '--mount', `type=bind,src=${tokenPath},dst=/run/secrets/api_token,readonly`,
      ...bindMountArgs(),
      TEST_IMAGE,
    ], { encoding: 'utf8' });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    await waitHealthy(baseUrl);

    // Setup entity, regular workspace user, viewer cookie, admin cookie, and skill-editor key
    const createdEnt = await req('/api/entities', { method: 'POST', body: { id: 'demo-folder', name: 'Demo Folder' } });
    assert.equal(createdEnt.status, 201);

    const userCreated = await req('/api/accounts', { method: 'POST', body: { name: 'Bob Member', role: 'user' } });
    assert.equal(userCreated.status, 201);
    const userToken = userCreated.data.secret;

    const viewerLogin = await fetch(new URL(`/?access=${viewerKey}`, baseUrl), { redirect: 'manual' });
    const viewerCookie = viewerLogin.headers.get('set-cookie').split(';')[0];

    const adminLogin = await fetch(new URL('/api/login', baseUrl), {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(adminToken)}`,
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.headers.get('set-cookie').split(';')[0];

    assert.equal((await req('/api/skills/settings', { method: 'PATCH', body: { editEnabled: true } })).status, 200);
    const skillKey = (await req('/api/skills/keys', { method: 'POST', body: { name: 'Skill Bot' } })).data.secret;

    // 1. Prompt endpoint (admin & user allowed; viewer/skill-editor 403; nonexistent entity 404)
    const promptRes = await req('/api/entities/demo-folder/agent/prompt?file=guides/spec.html', { auth: userToken });
    assert.equal(promptRes.status, 200);
    assert.equal(promptRes.data.entityId, 'demo-folder');
    assert.equal(promptRes.data.entityName, 'Demo Folder');
    assert.ok(promptRes.data.prompt.includes('"file":"guides/spec.html"'));
    assert.equal((await req('/api/entities/no-such-folder/agent/prompt')).status, 404);
    assert.equal((await req('/api/entities/demo-folder/agent/prompt', { auth: null, headers: { Cookie: viewerCookie } })).status, 403);
    assert.equal((await req('/api/entities/demo-folder/agent/prompt', { auth: skillKey })).status, 403);

    // 2. Public POST /requests: 413 on >4096 bytes, 201 with no-store on valid payload
    const tooLarge = await req('/api/entities/demo-folder/agent/requests', {
      method: 'POST',
      auth: null,
      rawBody: JSON.stringify({ label: 'a'.repeat(4200) }),
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(tooLarge.status, 413);

    const createdReq = await req('/api/entities/demo-folder/agent/requests', {
      method: 'POST',
      auth: null,
      body: { label: 'Codex: draw pipeline', ttl_seconds: 3600, sliding: false, file: 'guides/spec.html' },
    });
    assert.equal(createdReq.status, 201);
    assert.equal(createdReq.headers.get('cache-control'), 'no-store');
    assert.match(createdReq.data.poll_token, /^ve_poll_/);

    // 3. Public GET poll: rejects missing token & cookie-only; returns 202 with poll_token
    assert.equal((await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}`, { auth: null })).status, 401);
    assert.equal((await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}`, {
      auth: null, headers: { Cookie: adminCookie },
    })).status, 401);

    const pendingPoll = await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}`, {
      auth: createdReq.data.poll_token,
    });
    assert.equal(pendingPoll.status, 202);
    assert.equal(pendingPoll.headers.get('cache-control'), 'no-store');
    assert.equal(pendingPoll.data.status, 'pending');

    // 4. Management list & CSRF/RBAC checks
    const globalPending = await req('/api/agent/requests', { auth: userToken });
    assert.equal(globalPending.status, 200);
    assert.equal(globalPending.data.requests.length, 1);
    assert.equal(globalPending.data.requests[0].request_id, createdReq.data.request_id);
    assert.equal((await req('/api/agent/requests', { auth: null, headers: { Cookie: viewerCookie } })).status, 403);
    assert.equal((await req('/api/agent/requests', { auth: skillKey })).status, 403);

    // Viewer & skill-editor get 403 on approve/deny
    assert.equal((await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}/approve`, {
      method: 'POST', auth: null, headers: { Cookie: viewerCookie, Origin: baseUrl }, body: {},
    })).status, 403);
    assert.equal((await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}/approve`, {
      method: 'POST', auth: skillKey, body: {},
    })).status, 403);
    // Cookie POST without matching Origin gets 403 CSRF rejection
    assert.equal((await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}/approve`, {
      method: 'POST', auth: null, headers: { Cookie: adminCookie, Origin: 'https://evil.example' }, body: {},
    })).status, 403);

    // 5. User approves with sliding override -> returns token metadata only (no secret)
    const approved = await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}/approve`, {
      method: 'POST', auth: userToken, body: { ttl_seconds: 1800, sliding: true },
    });
    assert.equal(approved.status, 200);
    assert.deepEqual(Object.keys(approved.data), ['token']);
    assert.equal(approved.data.token.ttlSeconds, 1800);
    assert.equal(approved.data.token.sliding, true);
    assert.equal(approved.data.token.approvedBy, 'Bob Member');

    // 6. Edit token before pickup via PATCH { expiresIn, sliding } -> pickup reflects synced values
    const patched = await req(`/api/entities/demo-folder/tokens/${approved.data.token.id}`, {
      method: 'PATCH', body: { expiresIn: 7200, sliding: true },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.token.ttlSeconds, 7200);
    assert.equal(patched.data.token.sliding, true);

    // 7. One-time pickup -> 200 with VE_KEY + rendered bootstrap-prompt.md -> second poll 410
    const pickup = await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}`, {
      auth: createdReq.data.poll_token,
    });
    assert.equal(pickup.status, 200);
    assert.equal(pickup.data.status, 'approved');
    assert.equal(pickup.data.ttl_seconds, 7200);
    assert.equal(pickup.data.sliding, true);
    assert.match(pickup.data.token, /^ve_/);
    assert.ok(pickup.data.instructions.includes(`VE_KEY='${pickup.data.token}'`));
    assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(pickup.data.instructions), false);

    const secondPoll = await req(`/api/entities/demo-folder/agent/requests/${createdReq.data.request_id}`, {
      auth: createdReq.data.poll_token,
    });
    assert.equal(secondPoll.status, 410);

    // 8. Issued agent key works on scoped API, is denied management routes (403), and updates accessCount/lastUsedAt
    assert.equal((await req('/api/entities/demo-folder/tree', { auth: pickup.data.token })).status, 200);
    assert.equal((await req('/api/agent/requests', { auth: pickup.data.token })).status, 403);
    assert.equal((await req('/api/entities/demo-folder/agent/prompt', { auth: pickup.data.token })).status, 403);

    const listedTokens = await req('/api/entities/demo-folder/tokens');
    assert.equal(listedTokens.status, 200);
    const tokMeta = listedTokens.data.tokens.find(t => t.id === approved.data.token.id);
    assert.ok(tokMeta.accessCount >= 1);
    assert.equal(typeof tokMeta.lastUsedAt, 'string');
    assert.equal(tokMeta.sliding, true);
    assert.equal(tokMeta.ttlSeconds, 7200);
    assert.equal(tokMeta.approvedBy, 'Bob Member');
    assert.equal(tokMeta.state, 'idle');

    // /api/keys keeps exact top-level schema (no skillKeys for user)
    const userKeys = await req('/api/keys', { auth: userToken });
    assert.equal(userKeys.status, 200);
    assert.deepEqual(Object.keys(userKeys.data).sort(), ['folderKeys', 'shares']);
    const folderKeyMeta = userKeys.data.folderKeys.find(k => k.id === approved.data.token.id);
    assert.equal(folderKeyMeta.approvedBy, 'Bob Member');
    assert.equal(folderKeyMeta.sliding, true);
    assert.ok(folderKeyMeta.accessCount >= 1);

    // 9. Revoking before pickup wipes pickup -> 410
    const req2 = await req('/api/entities/demo-folder/agent/requests', {
      method: 'POST', auth: null, body: { label: 'To Be Revoked' },
    });
    assert.equal(req2.status, 201);
    const app2 = await req(`/api/entities/demo-folder/agent/requests/${req2.data.request_id}/approve`, {
      method: 'POST', body: {},
    });
    assert.equal(app2.status, 200);
    assert.equal((await req(`/api/entities/demo-folder/tokens/${app2.data.token.id}`, { method: 'DELETE' })).status, 204);
    const wiped = await req(`/api/entities/demo-folder/agent/requests/${req2.data.request_id}`, {
      auth: req2.data.poll_token,
    });
    assert.equal(wiped.status, 410);

    // 10. Quota 429 includes Retry-After header
    for (let i = 0; i < MAX_PENDING_PER_ENTITY; i++) {
      const r = await req('/api/entities/demo-folder/agent/requests', {
        method: 'POST', auth: null, body: { label: `Quota ${i}` },
      });
      assert.equal(r.status, 201);
    }
    const limited = await req('/api/entities/demo-folder/agent/requests', {
      method: 'POST', auth: null, body: { label: 'Quota overflow' },
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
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

