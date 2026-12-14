#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAgentApprovalStore, MAX_TTL_SECONDS } from '../remote-app/agent-approval.mjs';
import {
  APPROVAL_ADAPTER_MAX_BODY_BYTES,
  APPROVAL_ADAPTER_MAX_PROMPT_BYTES,
  createApprovalAdapter,
  decodeWebhookSecret,
  formatResourceLabel,
  resolveApprovalAdapterEnv,
  signWebhookPayload,
  splitRequesterAndPurpose,
  verifyWebhookRequest,
} from '../remote-app/approval-adapter.mjs';
import { createCatalog } from '../remote-app/catalog.mjs';
import { createEventHub } from '../remote-app/events.mjs';
import { createTokens } from '../remote-app/tokens.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const bootstrapTemplate = await readFile(join(repoRoot, 'remote-app/builtin-skills/bootstrap-prompt.md'), 'utf8');
const PUBLIC_URL = 'https://ve.example.com';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 've-approval-adapter-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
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

function signedHeaders(secretKey, rawBody, {
  webhookId = `msg_${randomBytes(16).toString('hex')}`,
  timestamp = String(Math.floor(Date.now() / 1000)),
  serviceId,
} = {}) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  return {
    'webhook-id': webhookId,
    'webhook-timestamp': timestamp,
    'webhook-signature': signWebhookPayload(secretKey, webhookId, timestamp, buf),
    ...(serviceId ? { 'x-approval-service': serviceId } : {}),
  };
}

function assertNoSecretMaterial(obj, secrets = []) {
  const text = JSON.stringify(obj);
  assert.equal(/ve_(?:poll_)?[A-Za-z0-9_-]{20,}/.test(text), false, `Secret token leaked in payload: ${text}`);
  assert.equal(text.includes('"poll_token"'), false, `poll_token key leaked in payload: ${text}`);
  assert.equal(text.includes('"pollTokenHash"'), false, `pollTokenHash key leaked in payload: ${text}`);
  assert.equal(text.includes('"token_hash"'), false, `token_hash key leaked in payload: ${text}`);
  assert.equal(text.includes('"hash"'), false, `hash key leaked in payload: ${text}`);
  for (const s of secrets) {
    if (s) assert.equal(text.includes(s), false, 'Specific secret leaked in payload');
  }
}

test('env resolution (SEALAUTH_* primary + APPROVAL_HUB_* fallback + *_SECRET_FILE) and secret/URL validation', () => withTempDir(async dir => {
  const secretFile = join(dir, 'sealauth-secret');
  const rawKeyBytes = randomBytes(32);
  const whsec = `whsec_${rawKeyBytes.toString('base64')}`;
  await writeFile(secretFile, `  ${whsec}\n`, { mode: 0o600 });

  // SEALAUTH_* takes precedence over APPROVAL_HUB_*
  const primary = await resolveApprovalAdapterEnv({
    SEALAUTH_URL: 'https://sealauth.example.com/',
    SEALAUTH_SERVICE_ID: 've-prod',
    SEALAUTH_SECRET: whsec,
    APPROVAL_HUB_URL: 'https://legacy.example.com',
    APPROVAL_HUB_SERVICE_ID: 'legacy-id',
    APPROVAL_HUB_SECRET: 'legacy-secret',
  });
  assert.deepEqual(primary, {
    hubUrl: 'https://sealauth.example.com/',
    serviceId: 've-prod',
    secret: whsec,
  });

  // SEALAUTH_SECRET_FILE read UTF-8 trimmed
  const fromPrimaryFile = await resolveApprovalAdapterEnv({
    SEALAUTH_URL: 'https://sealauth.example.com',
    SEALAUTH_SECRET_FILE: secretFile,
  });
  assert.equal(fromPrimaryFile.serviceId, 'visual-explainer');
  assert.equal(fromPrimaryFile.secret, whsec);

  // APPROVAL_HUB_* fallback aliases still work
  const fallback = await resolveApprovalAdapterEnv({
    APPROVAL_HUB_URL: 'https://hub.example.com',
    APPROVAL_HUB_SERVICE_ID: 've-hub',
    APPROVAL_HUB_SECRET_FILE: secretFile,
  });
  assert.deepEqual(fallback, {
    hubUrl: 'https://hub.example.com',
    serviceId: 've-hub',
    secret: whsec,
  });

  // Secret decoding: whsec_<base64> and raw UTF-8
  assert.deepEqual(decodeWebhookSecret(whsec), rawKeyBytes);
  assert.deepEqual(decodeWebhookSecret('raw-utf8-secret'), Buffer.from('raw-utf8-secret', 'utf8'));
  assert.throws(() => decodeWebhookSecret('whsec_'), /valid base64/);
  assert.throws(() => decodeWebhookSecret('whsec_not-valid-b64!'), /valid base64/);

  // URL validation
  assert.throws(() => createApprovalAdapter({ hubUrl: 'ftp://bad.example', secret: whsec }), /HTTP\(S\)/);
  assert.throws(() => createApprovalAdapter({ hubUrl: 'https://user:pass@bad.example', secret: whsec }), /HTTP\(S\)/);
  assert.throws(() => createApprovalAdapter({ hubUrl: 'https://bad.example?q=1', secret: whsec }), /HTTP\(S\)/);

  // Label splitting & resource label mapping
  assert.deepEqual(splitRequesterAndPurpose('Claude Code: draw diagram'), {
    requesterLabel: 'Claude Code',
    purpose: 'draw diagram',
  });
  assert.deepEqual(splitRequesterAndPurpose('代理甲：绘制架构图'), {
    requesterLabel: '代理甲',
    purpose: '绘制架构图',
  });
  assert.deepEqual(splitRequesterAndPurpose('SoloBot'), {
    requesterLabel: 'SoloBot',
    purpose: 'Visual Explainer workspace access',
  });
  assert.equal(formatResourceLabel('arch'), 've/arch');
  assert.equal(formatResourceLabel('arch', { file: 'guides/intro.html' }), 've/arch/guides/intro.html');
  assert.equal(formatResourceLabel('arch', { folder: 'guides' }), 've/arch/guides');
}));

test('fail-closed 404 when unconfigured (missing URL or secret)', async () => {
  const disabledA = createApprovalAdapter({ hubUrl: '', secret: 'whsec_AAAA' });
  const disabledB = createApprovalAdapter({ hubUrl: 'https://sealauth.example.com', secret: '' });
  assert.equal(disabledA.enabled, false);
  assert.equal(disabledB.enabled, false);
  assert.equal(disabledA.emitRequestCreated({ request_id: '0'.repeat(32), entity_id: 'x', label: 'A', user_code: 'a-b-c-d-e', requested_ttl_seconds: 60, requested_sliding: false, expires_at: new Date().toISOString() }), false);

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await disabledA.handleRequest(req, res, url);
    if (!handled) { res.writeHead(404); res.end('other'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/approval-adapter/v1/requests`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      ok: false,
      error: 'NOT_FOUND',
      message: 'Approval adapter is not configured',
    });

    const promptRes = await fetch(`http://127.0.0.1:${port}/approval-adapter/v1/prompt`);
    assert.equal(promptRes.status, 404);
    assert.equal(promptRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await promptRes.json(), {
      ok: false,
      error: 'NOT_FOUND',
      message: 'Approval adapter is not configured',
    });
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('inbound /approval-adapter/v1/*: auth, replay, size limit, idempotency, all 6 routes, legacy grants, and anti-loop', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const entity = await catalog.create('arch', 'Architecture');
  const events = createEventHub({ initialEventId: 1 });
  const secretBytes = randomBytes(32);
  const whsec = `whsec_${secretBytes.toString('base64')}`;

  // Seed a legacy non-expiring token in .tokens.json (no expiresAt, no requestId)
  const legacySecret = `ve_${randomBytes(32).toString('base64url')}`;
  const legacyId = randomUUID();
  await writeFile(join(dir, '.tokens.json'), JSON.stringify({
    version: 1,
    tokens: [{
      id: legacyId,
      entityId: entity.id,
      name: 'Legacy Bot: permanent viewer',
      createdAt: new Date(now - 3600_000).toISOString(),
      hash: createHash('sha256').update(legacySecret).digest('hex'),
    }],
  }) + '\n', { mode: 0o600 });

  const outboundReceived = [];
  const mockHub = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const check = verifyWebhookRequest(
        secretBytes,
        now,
        req.headers['webhook-id'],
        req.headers['webhook-timestamp'],
        req.headers['webhook-signature'],
        raw,
      );
      outboundReceived.push({
        url: req.url,
        serviceId: req.headers['x-approval-service'],
        webhookId: req.headers['webhook-id'],
        verified: check.ok,
        body: JSON.parse(raw.toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  mockHub.listen(0, '127.0.0.1');
  await once(mockHub, 'listening');
  const hubPort = mockHub.address().port;

  let adapter = null;
  const tokens = await createTokens(dir, catalog, {
    now: () => now,
    sweepIntervalMs: 0,
    onSlidingGrantUpdated: meta => adapter.emitGrantUpdated(meta),
    onGrantExpired: meta => adapter.emitGrantRevoked(meta, { status: 'expired', revokedBy: 'system', reason: 'Grant expired' }),
  });
  const approvals = createAgentApprovalStore({
    now: () => now,
    sweepIntervalMs: 0,
    onRequestCreated: reqMeta => adapter.emitRequestCreated(reqMeta),
    onRequestUpdated: reqMeta => adapter.emitRequestUpdated(reqMeta),
    onRequestCancelled: reqMeta => adapter.emitRequestResolved({
      requestId: reqMeta.request_id,
      status: 'cancelled',
      resolvedBy: 'requester',
      reason: 'Cancelled by requester',
    }),
    onRequestExpired: reqMeta => adapter.emitRequestResolved({
      requestId: reqMeta.request_id,
      status: 'expired',
      resolvedBy: 'system',
      reason: 'Request expired',
    }),
  });

  adapter = createApprovalAdapter({
    hubUrl: `http://127.0.0.1:${hubPort}`,
    serviceId: 'visual-explainer',
    secret: whsec,
    publicOrigin: PUBLIC_URL,
    now: () => now,
    callbacks: {
      getPrompt: () => {
        const entities = catalog.entities().map(ent => ({ id: ent.id, label: ent.name }));
        const { prompt } = approvals.buildServiceAgentPrompt({ publicUrl: PUBLIC_URL, entities });
        return { prompt, updated_at: new Date(now).toISOString() };
      },
      listPendingRequests: () => approvals.listPending({ catalog }),
      approveRequest: ({ requestId, overrides, approvedBy }) => approvals.approveRequestById({
        requestId,
        overrides,
        resolveEntity: eid => catalog.entity(eid),
        approvedBy,
        createToken: (eid, name, ttl, opts) => tokens.create(eid, name, ttl, opts),
        getTemplate: () => bootstrapTemplate,
        publicUrl: PUBLIC_URL,
      }),
      denyRequest: ({ requestId }) => approvals.denyRequestById({ requestId }),
      listActiveGrants: () => {
        const act = events.tokenActivitySummary();
        return tokens.listActive().map(t => ({
          token: t,
          activeConnections: act[t.id]?.listeningCount ?? 0,
        }));
      },
      revokeGrant: async ({ grantId }) => {
        const removed = await tokens.revokeById(grantId);
        if (!removed) return false;
        events.disconnectByToken(grantId, 'Token revoked');
        approvals.wipePickupForToken(grantId);
        return true;
      },
      updateGrant: async ({ grantId, ttlSeconds, sliding }) => {
        const result = await tokens.setExpiryById(grantId, ttlSeconds, {
          ...(sliding !== undefined ? { sliding } : {}),
          maxTtlSeconds: MAX_TTL_SECONDS,
          allowNull: false,
        });
        events.updateTokenExpiry(grantId, result.token.expiresAt ?? null);
        approvals.syncPickupForToken(grantId, result.token, () => bootstrapTemplate);
        return result.token;
      },
    },
  });

  const serviceServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await adapter.handleRequest(req, res, url);
    if (!handled) { res.writeHead(404); res.end('not handled'); }
  });
  serviceServer.listen(0, '127.0.0.1');
  await once(serviceServer, 'listening');
  const svcPort = serviceServer.address().port;

  async function callAdapter(method, path, { body, rawBody, headers, ts } = {}) {
    const payloadBuf = rawBody !== undefined
      ? Buffer.from(rawBody)
      : body !== undefined
        ? Buffer.from(JSON.stringify(body), 'utf8')
        : Buffer.alloc(0);
    const sigHeaders = signedHeaders(secretBytes, payloadBuf, {
      timestamp: ts ?? String(Math.floor(now / 1000)),
    });
    const res = await fetch(`http://127.0.0.1:${svcPort}${path}`, {
      method,
      headers: {
        ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...sigHeaders,
        ...headers,
      },
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: payloadBuf }),
    });
    const data = await res.json();
    return { status: res.status, data, headers: res.headers };
  }

  try {
    // Auth & replay & size limit & routing errors
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/requests', { headers: { 'webhook-signature': 'v1,AAAA' } })).status, 401);
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/requests', { ts: String(Math.floor(now / 1000) - 301) })).status, 401);
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/requests', { ts: String(Math.floor(now / 1000) + 301) })).status, 401);
    const tooBig = await callAdapter('POST', '/approval-adapter/v1/requests/abc/approve', {
      rawBody: JSON.stringify({ pad: 'x'.repeat(APPROVAL_ADAPTER_MAX_BODY_BYTES + 100) }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.data.error, 'PAYLOAD_TOO_LARGE');
    assert.equal((await callAdapter('DELETE', '/approval-adapter/v1/requests')).status, 405);
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/unknown')).status, 404);

    // 7. GET /approval-adapter/v1/prompt: auth, replay, method guard, and valid 200 payload
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/prompt', { headers: { 'webhook-signature': 'v1,AAAA' } })).status, 401);
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/prompt', { ts: String(Math.floor(now / 1000) - 301) })).status, 401);
    assert.equal((await callAdapter('GET', '/approval-adapter/v1/prompt', { ts: String(Math.floor(now / 1000) + 301) })).status, 401);
    const badPromptMethod = await callAdapter('POST', '/approval-adapter/v1/prompt', { body: {} });
    assert.equal(badPromptMethod.status, 405);
    assert.equal(badPromptMethod.headers.get('allow'), 'GET');

    const promptRes = await callAdapter('GET', '/approval-adapter/v1/prompt');
    assert.equal(promptRes.status, 200);
    assert.equal(promptRes.headers.get('cache-control'), 'no-store');
    assert.equal(promptRes.data.ok, true);
    assert.equal(typeof promptRes.data.prompt, 'string');
    assert.ok(promptRes.data.prompt.length > 0);
    assert.ok(Buffer.byteLength(promptRes.data.prompt, 'utf8') <= APPROVAL_ADAPTER_MAX_PROMPT_BYTES);
    assert.ok(promptRes.data.prompt.includes(`${PUBLIC_URL}/api/entities/<folder-id>/agent/requests`));
    assert.ok(promptRes.data.prompt.includes('- `arch` — Architecture'));
    assert.ok(promptRes.data.prompt.includes('0600'));
    assert.equal(promptRes.data.updated_at, new Date(now).toISOString());
    assertNoSecretMaterial(promptRes.data, [legacySecret, whsec]);

    // Multi-signature header with one valid signature succeeds
    const validSig = signWebhookPayload(secretBytes, 'msg_multi', String(Math.floor(now / 1000)), Buffer.alloc(0));
    const multiRes = await callAdapter('GET', '/approval-adapter/v1/requests', {
      headers: { 'webhook-id': 'msg_multi', 'webhook-signature': `v1,badbase64== ${validSig}` },
    });
    assert.equal(multiRes.status, 200);

    // Create 2 real requests (and 1 phantom) -> emits request.created for real requests ONLY
    const r1 = approvals.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Codex: draw overview', ttl_seconds: 3600, sliding: false, file: 'guides/arch.html' },
      publicUrl: PUBLIC_URL,
    });
    const r2 = approvals.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'BadBot: spam', ttl_seconds: 900, sliding: false },
      publicUrl: PUBLIC_URL,
    });
    approvals.createRequest({
      entityId: 'phantom-folder',
      entityExists: false,
      body: { label: 'Phantom: probe' },
      publicUrl: PUBLIC_URL,
    });

    await adapter.waitIdle();
    assert.equal(outboundReceived.length, 2);
    assert.equal(outboundReceived[0].verified, true);
    assert.equal(outboundReceived[0].serviceId, 'visual-explainer');
    assert.equal(outboundReceived[0].body.event_type, 'request.created');
    assert.equal(outboundReceived[0].body.request.resource_label, 've/arch/guides/arch.html');
    assert.equal(outboundReceived[0].body.request.requester_label, 'Codex');
    assert.equal(outboundReceived[0].body.request.purpose, 'draw overview');
    assert.deepEqual(outboundReceived[0].body.request.scopes, ['pages', 'comments']);
    assertNoSecretMaterial(outboundReceived, [r1.poll_token, r2.poll_token, legacySecret]);

    // 1. GET /approval-adapter/v1/requests?status=pending
    const listReqs = await callAdapter('GET', '/approval-adapter/v1/requests?status=pending');
    assert.equal(listReqs.status, 200);
    assert.equal(listReqs.data.ok, true);
    assert.equal(listReqs.data.requests.length, 2);
    const listedR1 = listReqs.data.requests.find(item => item.request_id === r1.request_id);
    assert.ok(listedR1);
    assert.equal(listedR1.status, 'pending');
    assert.equal(listedR1.user_code, r1.user_code);
    assertNoSecretMaterial(listReqs.data, [r1.poll_token, r2.poll_token]);

    // 2. POST /approval-adapter/v1/requests/:reqId/approve (invalid policy -> 400 INVALID_POLICY)
    const badPolicy = await callAdapter('POST', `/approval-adapter/v1/requests/${r1.request_id}/approve`, {
      body: { policy_override: { ttl_seconds: 604801 } },
    });
    assert.equal(badPolicy.status, 400);
    assert.equal(badPolicy.data.error, 'INVALID_POLICY');

    const outboundBeforeHubActions = outboundReceived.length;

    // Approve r1 with policy_override + idempotency_key
    const appRes = await callAdapter('POST', `/approval-adapter/v1/requests/${r1.request_id}/approve`, {
      body: {
        actor: { id: 'u1', label: 'Alice', source: 'external-hub' },
        idempotency_key: 'idem-app-1',
        policy_override: { ttl_seconds: 7200, sliding: true },
      },
    });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.data.ok, true);
    assert.equal(appRes.data.status, 'approved');
    assert.equal(appRes.data.request_id, r1.request_id);
    assert.equal(appRes.data.grant.ttl_seconds, 7200);
    assert.equal(appRes.data.grant.sliding, true);
    assert.equal(appRes.data.grant.request_id, r1.request_id);
    assertNoSecretMaterial(appRes.data, [r1.poll_token]);

    // Replay same idempotency_key -> identical 200 cached response (NOT 409)
    const appReplay = await callAdapter('POST', `/approval-adapter/v1/requests/${r1.request_id}/approve`, {
      body: { idempotency_key: 'idem-app-1' },
    });
    assert.equal(appReplay.status, 200);
    assert.deepEqual(appReplay.data, appRes.data);

    // Different idempotency_key -> 409 ALREADY_RESOLVED
    const appConflict = await callAdapter('POST', `/approval-adapter/v1/requests/${r1.request_id}/approve`, {
      body: { idempotency_key: 'idem-app-2' },
    });
    assert.equal(appConflict.status, 409);
    assert.equal(appConflict.data.error, 'ALREADY_RESOLVED');

    // 3. POST /approval-adapter/v1/requests/:reqId/deny
    const denyRes = await callAdapter('POST', `/approval-adapter/v1/requests/${r2.request_id}/deny`, {
      body: { actor: { id: 'u1', label: 'Alice', source: 'external-hub' }, idempotency_key: 'idem-deny-1', reason: 'Not expected' },
    });
    assert.equal(denyRes.status, 200);
    assert.deepEqual(denyRes.data, { ok: true, status: 'denied', request_id: r2.request_id });
    assert.equal((await callAdapter('POST', `/approval-adapter/v1/requests/${r2.request_id}/deny`, {
      body: { idempotency_key: 'idem-deny-1' },
    })).status, 200);
    assert.equal((await callAdapter('POST', `/approval-adapter/v1/requests/${r2.request_id}/deny`, {
      body: { idempotency_key: 'idem-deny-2' },
    })).status, 409);

    // Pick up r1 token and authenticate once to verify access_count & last_used_at in /grants
    const picked = approvals.pollRequest({ entityId: entity.id, requestId: r1.request_id, pollToken: r1.poll_token });
    assert.equal(picked.httpStatus, 200);
    const agentSecret = picked.body.token;
    assert.ok(tokens.authenticate(agentSecret));

    // 4. GET /approval-adapter/v1/grants?status=active (includes both new grant & legacy non-expiring grant!)
    const grantsRes = await callAdapter('GET', '/approval-adapter/v1/grants?status=active');
    assert.equal(grantsRes.status, 200);
    assert.equal(grantsRes.data.ok, true);
    assert.equal(grantsRes.data.grants.length, 2);
    assertNoSecretMaterial(grantsRes.data, [agentSecret, legacySecret]);
    const newGrant = grantsRes.data.grants.find(g => g.grant_id === appRes.data.grant.grant_id);
    assert.equal(newGrant.access_count, 1);
    assert.equal(newGrant.active_connections, 0);
    assert.equal(typeof newGrant.last_used_at, 'string');
    const legacyGrant = grantsRes.data.grants.find(g => g.grant_id === legacyId);
    assert.equal(legacyGrant.ttl_seconds, null);
    assert.equal(legacyGrant.expires_at, null);
    assert.equal('request_id' in legacyGrant, false);

    // 5. PATCH /approval-adapter/v1/grants/:grantId
    assert.equal((await callAdapter('PATCH', `/approval-adapter/v1/grants/${newGrant.grant_id}`, { body: {} })).data.error, 'INVALID_POLICY');
    assert.equal((await callAdapter('PATCH', `/approval-adapter/v1/grants/${newGrant.grant_id}`, { body: { ttl_seconds: null } })).data.error, 'INVALID_POLICY');
    const patchGrant = await callAdapter('PATCH', `/approval-adapter/v1/grants/${newGrant.grant_id}`, {
      body: { idempotency_key: 'idem-patch-1', ttl_seconds: 1800, sliding: false },
    });
    assert.equal(patchGrant.status, 200);
    assert.equal(patchGrant.data.grant.ttl_seconds, 1800);
    assert.equal(patchGrant.data.grant.sliding, false);

    // 6. POST /approval-adapter/v1/grants/:grantId/revoke
    const revGrant = await callAdapter('POST', `/approval-adapter/v1/grants/${newGrant.grant_id}/revoke`, {
      body: { idempotency_key: 'idem-rev-1', reason: 'Done' },
    });
    assert.equal(revGrant.status, 200);
    assert.deepEqual(revGrant.data, { ok: true, status: 'revoked', grant_id: newGrant.grant_id });
    assert.equal(tokens.authenticate(agentSecret), null);
    // Replay cached 200, new key -> 404 NOT_FOUND
    assert.equal((await callAdapter('POST', `/approval-adapter/v1/grants/${newGrant.grant_id}/revoke`, {
      body: { idempotency_key: 'idem-rev-1' },
    })).status, 200);
    assert.equal((await callAdapter('POST', `/approval-adapter/v1/grants/${newGrant.grant_id}/revoke`, {
      body: { idempotency_key: 'idem-rev-2' },
    })).status, 404);

    // Anti-loop verification: NONE of the Hub-triggered approve/deny/patch/revoke emitted outbound events!
    await adapter.waitIdle();
    assert.equal(outboundReceived.length, outboundBeforeHubActions, 'Hub-triggered actions must NEVER loop outbound events back to Hub');
  } finally {
    await adapter.shutdown();
    approvals.close();
    tokens.close();
    events.closeAll();
    await new Promise(r => serviceServer.close(r));
    await new Promise(r => mockHub.close(r));
  }
}));

test('GET /approval-adapter/v1/prompt enforces non-empty and <= 64 KiB guards', async () => {
  const secretBytes = randomBytes(32);
  const whsec = `whsec_${secretBytes.toString('base64')}`;
  let mode = 'empty';
  const adapter = createApprovalAdapter({
    hubUrl: 'https://sealauth.example.com',
    secret: whsec,
    publicOrigin: PUBLIC_URL,
    callbacks: {
      getPrompt: () => {
        if (mode === 'empty') return { prompt: '   ' };
        if (mode === 'oversize') return { prompt: 'x'.repeat(APPROVAL_ADAPTER_MAX_PROMPT_BYTES + 1) };
        if (mode === 'plain') return 'Plain prompt text';
        return { prompt: 'Valid prompt', updated_at: '2026-12-14T08:30:00Z' };
      },
    },
  });
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await adapter.handleRequest(req, res, url);
    if (!handled) { res.writeHead(404); res.end('other'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const call = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/approval-adapter/v1/prompt`, {
        headers: signedHeaders(secretBytes, Buffer.alloc(0)),
      });
      return { status: res.status, data: await res.json() };
    };

    mode = 'empty';
    assert.equal((await call()).status, 503);

    mode = 'oversize';
    assert.equal((await call()).status, 503);

    mode = 'plain';
    const plain = await call();
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.data, { ok: true, prompt: 'Plain prompt text' });

    mode = 'full';
    const full = await call();
    assert.equal(full.status, 200);
    assert.deepEqual(full.data, {
      ok: true,
      prompt: 'Valid prompt',
      updated_at: '2026-12-14T08:30:00.000Z',
    });
  } finally {
    await adapter.shutdown();
    await new Promise(r => server.close(r));
  }
});

test('outbound retries (same event_id, fresh webhook-id), non-retryable 4xx, expiry sweep, and 60s sliding throttle', () => withTempDir(async dir => {
  let now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const catalog = await createCatalog(dir);
  const entity = await catalog.create('sweep-ent', 'Sweep Entity');
  const secretBytes = randomBytes(32);
  const whsec = `whsec_${secretBytes.toString('base64')}`;

  // Seed an already-expired token on disk -> startup must NOT emit grant.revoked for it
  await writeFile(join(dir, '.tokens.json'), JSON.stringify({
    version: 1,
    tokens: [{
      id: randomUUID(),
      entityId: entity.id,
      name: 'Pre-Expired Bot',
      createdAt: new Date(now - 7200_000).toISOString(),
      expiresAt: new Date(now - 3600_000).toISOString(),
      ttlSeconds: 3600,
      hash: createHash('sha256').update('old-secret').digest('hex'),
    }],
  }) + '\n', { mode: 0o600 });

  const attemptsLog = [];
  let failPlan = [500, 429, 200]; // First event fails 500, then 429, then succeeds on attempt 3
  const mockHub = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(raw.toString('utf8'));
      const check = verifyWebhookRequest(
        secretBytes,
        now,
        req.headers['webhook-id'],
        req.headers['webhook-timestamp'],
        req.headers['webhook-signature'],
        raw,
      );
      const status = failPlan.length ? failPlan.shift() : 200;
      attemptsLog.push({
        eventId: body.event_id,
        eventType: body.event_type,
        webhookId: req.headers['webhook-id'],
        verified: check.ok,
        status,
        body,
      });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  mockHub.listen(0, '127.0.0.1');
  await once(mockHub, 'listening');
  const hubPort = mockHub.address().port;

  let adapter = null;
  const sseUpdates = [];
  const tokens = await createTokens(dir, catalog, {
    now: () => now,
    sweepIntervalMs: 0,
    onExpiryUpdated: (id, exp) => sseUpdates.push({ id, exp }),
    onSlidingGrantUpdated: meta => adapter.emitGrantUpdated(meta),
    onGrantExpired: meta => adapter.emitGrantRevoked(meta, { status: 'expired', revokedBy: 'system', reason: 'Grant expired' }),
  });
  const approvals = createAgentApprovalStore({
    now: () => now,
    sweepIntervalMs: 0,
    onRequestCreated: reqMeta => adapter.emitRequestCreated(reqMeta),
    onRequestExpired: reqMeta => adapter.emitRequestResolved({
      requestId: reqMeta.request_id,
      status: 'expired',
      resolvedBy: 'system',
      reason: 'Request expired',
    }),
  });
  adapter = createApprovalAdapter({
    hubUrl: `http://127.0.0.1:${hubPort}`,
    serviceId: 'visual-explainer',
    secret: whsec,
    publicOrigin: PUBLIC_URL,
    now: () => now,
    retryBackoffsMs: [10, 10],
  });

  try {
    // 1. Retry behavior: 500 -> 429 -> 200, same event_id, distinct webhook-id per attempt
    const rExp = approvals.createRequest({
      entityId: entity.id,
      entityExists: true,
      body: { label: 'Retry Agent: test' },
      publicUrl: PUBLIC_URL,
    });
    await adapter.waitIdle();
    assert.equal(attemptsLog.length, 3);
    assert.equal(attemptsLog[0].eventId, attemptsLog[1].eventId);
    assert.equal(attemptsLog[1].eventId, attemptsLog[2].eventId);
    assert.equal(new Set(attemptsLog.map(a => a.webhookId)).size, 3, 'Each retry attempt must use a fresh webhook-id');
    assert.ok(attemptsLog.every(a => a.verified));

    // 2. Non-retryable 400 stops after 1 attempt
    failPlan = [400];
    adapter.emitGrantUpdated({ id: randomUUID(), entityId: entity.id, name: 'NoRetry', ttlSeconds: 60, sliding: false, expiresAt: new Date(now + 60_000).toISOString() });
    await adapter.waitIdle();
    assert.equal(attemptsLog.length, 4);

    // 3. Sliding renewal 60s Hub throttle (SSE updates every >=5s, Hub grant.updated only every >=60s!)
    const slidingTok = await tokens.create(entity.id, 'Slide Agent: work', 300, { sliding: true });
    // +10s -> SSE updates, Hub does NOT
    now += 10_000;
    assert.ok(tokens.authenticate(slidingTok.secret));
    await adapter.waitIdle();
    assert.equal(sseUpdates.length, 1);
    assert.equal(attemptsLog.length, 4, 'Sliding renewal < 60s must NOT emit grant.updated to Hub');

    // +30s (total +40s) -> SSE updates, Hub still does NOT
    now += 30_000;
    assert.ok(tokens.authenticate(slidingTok.secret));
    await adapter.waitIdle();
    assert.equal(sseUpdates.length, 2);
    assert.equal(attemptsLog.length, 4, 'Sliding renewal at +40s must still NOT emit grant.updated to Hub');

    // +25s (total +65s >= 60s) -> Hub grant.updated fires once!
    now += 25_000;
    assert.ok(tokens.authenticate(slidingTok.secret));
    await adapter.waitIdle();
    assert.equal(attemptsLog.length, 5);
    assert.equal(attemptsLog[4].eventType, 'grant.updated');
    assert.equal(attemptsLog[4].body.grant.grant_id, slidingTok.token.id);

    // 4. Expiry sweep: advance past pending request TTL (10m) and token expiry -> each emits ONCE!
    now += 11 * 60 * 1000;
    approvals.sweepExpired();
    approvals.sweepExpired(); // Second sweep must NOT duplicate
    tokens.sweepExpired();
    tokens.sweepExpired(); // Second sweep must NOT duplicate
    await adapter.waitIdle();

    const sweepEvents = attemptsLog.slice(5);
    assert.equal(sweepEvents.length, 2);
    const reqExpEvt = sweepEvents.find(e => e.eventType === 'request.resolved');
    const grantExpEvt = sweepEvents.find(e => e.eventType === 'grant.revoked');
    assert.ok(reqExpEvt);
    assert.equal(reqExpEvt.body.request.request_id, rExp.request_id);
    assert.equal(reqExpEvt.body.request.status, 'expired');
    assert.equal(reqExpEvt.body.request.resolved_by, 'system');
    assert.ok(grantExpEvt);
    assert.equal(grantExpEvt.body.grant.grant_id, slidingTok.token.id);
    assert.equal(grantExpEvt.body.grant.status, 'expired');
    assert.equal(grantExpEvt.body.grant.revoked_by, 'system');
  } finally {
    await adapter.shutdown();
    approvals.close();
    tokens.close();
    await new Promise(r => mockHub.close(r));
  }
}));

const TEST_IMAGE = process.env.VE_AGENT_APPROVAL_IMAGE || process.env.VE_PAGE_URLS_IMAGE || 'visual-explainer-webui:local-debug';
function dockerImageAvailable(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function bindMountArgs() {
  const bindFiles = [
    'server.mjs', 'catalog.mjs', 'anchors.mjs', 'comments.mjs', 'events.mjs',
    'accounts.mjs', 'agent-approval.mjs', 'approval-adapter.mjs', 'wordlist.mjs',
    'history.mjs', 'skills.mjs', 'tokens.mjs', 'index.html',
  ];
  const args = [];
  for (const file of bindFiles) {
    args.push('--mount', `type=bind,src=${join(repoRoot, 'remote-app', file)},dst=/opt/bridge/${file},readonly`);
  }
  args.push('--mount', `type=bind,src=${join(repoRoot, 'remote-app', 'builtin-skills')},dst=/opt/bridge/builtin-skills,readonly`);
  args.push('--mount', `type=bind,src=${join(repoRoot, 'remote-app', 'static')},dst=/opt/bridge/static,readonly`);
  return args;
}

async function waitHealthy(baseUrl) {
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(new URL('/health', baseUrl), { signal: AbortSignal.timeout(1000) });
      if (res.status === 200 && await res.text() === 'ok') return;
    } catch {}
    await delay(250);
  }
  throw new Error('Disposable approval-adapter test container did not become healthy');
}

const HAS_DOCKER_IMAGE = dockerImageAvailable(TEST_IMAGE);

test('Docker HTTP E2E: SEALAUTH_* env wiring, inbound/outbound round-trip, PATCH /agent/me -> grant.updated, DELETE entity -> grant.revoked', {
  skip: !HAS_DOCKER_IMAGE ? `Docker image ${TEST_IMAGE} not available` : false,
  timeout: 60000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 've-approval-adapter-e2e-'));
  const dataDir = join(fixture, 'data');
  const tokenPath = join(fixture, 'token');
  const secretPath = join(fixture, 'sealauth-secret');
  const adminToken = randomBytes(32).toString('hex');
  const secretBytes = randomBytes(32);
  const whsec = `whsec_${secretBytes.toString('base64')}`;
  const svcPort = await freePort();
  const baseUrl = `http://127.0.0.1:${svcPort}`;
  const containerName = `ve-approval-adapter-test-${process.pid}-${Date.now()}`;

  const hubEvents = [];
  const mockHub = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const check = verifyWebhookRequest(
        secretBytes,
        Date.now(),
        req.headers['webhook-id'],
        req.headers['webhook-timestamp'],
        req.headers['webhook-signature'],
        raw,
      );
      hubEvents.push({
        verified: check.ok,
        serviceId: req.headers['x-approval-service'],
        body: JSON.parse(raw.toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  mockHub.listen(0, '127.0.0.1');
  await once(mockHub, 'listening');
  const hubPort = mockHub.address().port;

  async function waitForEvents(count, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (hubEvents.length >= count) return;
      await delay(50);
    }
    throw new Error(`Timed out waiting for ${count} hub events (got ${hubEvents.length}: ${hubEvents.map(e => e.body.event_type).join(', ')})`);
  }

  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(tokenPath, adminToken, { mode: 0o444 });
    await writeFile(secretPath, `${whsec}\n`, { mode: 0o444 });
    await chmod(fixture, 0o777);
    await chmod(dataDir, 0o777);

    const started = spawnSync('docker', [
      'run', '-d', '--rm', '--name', containerName,
      '--network', 'host',
      '--env', `PORT=${svcPort}`,
      '--env', `PUBLIC_URL=${baseUrl}`,
      '--env', 'VISUAL_EXPLAINER_OUTPUT_DIR=/data',
      '--env', 'TOKEN_FILE=/run/secrets/api_token',
      '--env', `SEALAUTH_URL=http://127.0.0.1:${hubPort}`,
      '--env', 'SEALAUTH_SERVICE_ID=visual-explainer',
      '--env', 'SEALAUTH_SECRET_FILE=/run/secrets/sealauth_secret',
      '--mount', `type=bind,src=${dataDir},dst=/data`,
      '--mount', `type=bind,src=${tokenPath},dst=/run/secrets/api_token,readonly`,
      '--mount', `type=bind,src=${secretPath},dst=/run/secrets/sealauth_secret,readonly`,
      ...bindMountArgs(),
      TEST_IMAGE,
    ], { encoding: 'utf8' });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    await waitHealthy(baseUrl);

    // Create entity
    const entRes = await fetch(`${baseUrl}/api/entities`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'seal-demo', name: 'Seal Demo' }),
    });
    assert.equal(entRes.status, 201);

    // Inbound GET /approval-adapter/v1/prompt: unauthenticated 401, POST 405, signed GET 200
    const unauthPrompt = await fetch(`${baseUrl}/approval-adapter/v1/prompt`);
    assert.equal(unauthPrompt.status, 401);
    const badMethodPromptBody = Buffer.from('{}', 'utf8');
    const badMethodPrompt = await fetch(`${baseUrl}/approval-adapter/v1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signedHeaders(secretBytes, badMethodPromptBody) },
      body: badMethodPromptBody,
    });
    assert.equal(badMethodPrompt.status, 405);
    assert.equal(badMethodPrompt.headers.get('allow'), 'GET');

    const livePromptRes = await fetch(`${baseUrl}/approval-adapter/v1/prompt`, {
      headers: signedHeaders(secretBytes, Buffer.alloc(0)),
    });
    assert.equal(livePromptRes.status, 200);
    const livePrompt = await livePromptRes.json();
    assert.equal(livePrompt.ok, true);
    assert.equal(typeof livePrompt.prompt, 'string');
    assert.ok(livePrompt.prompt.length > 0);
    assert.ok(Buffer.byteLength(livePrompt.prompt, 'utf8') <= APPROVAL_ADAPTER_MAX_PROMPT_BYTES);
    assert.ok(livePrompt.prompt.includes(`${baseUrl}/api/entities/<folder-id>/agent/requests`));
    assert.ok(livePrompt.prompt.includes('- `seal-demo` — Seal Demo'));
    assert.ok(livePrompt.prompt.includes('0600'));
    assert.equal(typeof livePrompt.updated_at, 'string');
    assert.equal(new Date(livePrompt.updated_at).toISOString(), livePrompt.updated_at);
    assertNoSecretMaterial(livePrompt, [adminToken, whsec]);

    // Agent creates request -> outbound request.created
    const reqRes = await fetch(`${baseUrl}/api/entities/seal-demo/agent/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Codex: verify sealauth', ttl_seconds: 3600, sliding: false }),
    });
    assert.equal(reqRes.status, 201);
    const created = await reqRes.json();
    await waitForEvents(1);
    assert.equal(hubEvents[0].verified, true);
    assert.equal(hubEvents[0].serviceId, 'visual-explainer');
    assert.equal(hubEvents[0].body.event_type, 'request.created');
    assert.equal(hubEvents[0].body.request.request_id, created.request_id);

    // Inbound Hub approve -> 200, NO outbound loop!
    const approveBody = Buffer.from(JSON.stringify({
      actor: { id: 'owner1', label: 'Owner', source: 'hub' },
      idempotency_key: 'e2e-app-1',
      policy_override: { ttl_seconds: 1800, sliding: true },
    }), 'utf8');
    const hubApprove = await fetch(`${baseUrl}/approval-adapter/v1/requests/${created.request_id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signedHeaders(secretBytes, approveBody) },
      body: approveBody,
    });
    assert.equal(hubApprove.status, 200);
    const hubApprovedData = await hubApprove.json();
    assert.equal(hubApprovedData.ok, true);
    assert.equal(hubApprovedData.grant.ttl_seconds, 1800);

    // Agent picks up one-time token & renames via PATCH /agent/me -> emits grant.updated
    const pickRes = await fetch(`${baseUrl}/api/entities/seal-demo/agent/requests/${created.request_id}`, {
      headers: { Authorization: `Bearer ${created.poll_token}` },
    });
    assert.equal(pickRes.status, 200);
    const picked = await pickRes.json();
    assert.equal(picked.key_id, hubApprovedData.grant.grant_id);

    const mePatch = await fetch(`${baseUrl}/api/entities/seal-demo/agent/me`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${picked.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Codex: renamed on e2e' }),
    });
    assert.equal(mePatch.status, 200);
    await waitForEvents(2);
    assert.equal(hubEvents[1].verified, true);
    assert.equal(hubEvents[1].body.event_type, 'grant.updated');
    assert.equal(hubEvents[1].body.grant.requester_label, 'Codex');
    assert.equal(hubEvents[1].body.grant.purpose, 'renamed on e2e');

    // DELETE entity -> emits grant.revoked for active token!
    const delEnt = await fetch(`${baseUrl}/api/entities/seal-demo`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delEnt.status, 204);
    await waitForEvents(3);
    assert.equal(hubEvents[2].verified, true);
    assert.equal(hubEvents[2].body.event_type, 'grant.revoked');
    assert.equal(hubEvents[2].body.grant.grant_id, picked.key_id);
    assert.equal(hubEvents[2].body.grant.status, 'revoked');
    assertNoSecretMaterial(hubEvents, [adminToken, created.poll_token, picked.token]);

    // After entity deletion, GET /approval-adapter/v1/prompt reflects updated folder list
    const postDeletePromptRes = await fetch(`${baseUrl}/approval-adapter/v1/prompt`, {
      headers: signedHeaders(secretBytes, Buffer.alloc(0)),
    });
    assert.equal(postDeletePromptRes.status, 200);
    const postDeletePrompt = await postDeletePromptRes.json();
    assert.equal(postDeletePrompt.ok, true);
    assert.equal(postDeletePrompt.prompt.includes('seal-demo'), false, 'Deleted entity must no longer appear in prompt');
  } finally {
    await new Promise(r => mockHub.close(r));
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
