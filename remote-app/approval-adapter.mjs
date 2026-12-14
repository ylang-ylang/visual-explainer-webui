import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ApiError } from './catalog.mjs';
import { MAX_TTL_SECONDS } from './agent-approval.mjs';

export const APPROVAL_ADAPTER_DEFAULT_SERVICE_ID = 'visual-explainer';
export const APPROVAL_ADAPTER_MAX_BODY_BYTES = 16384;
export const APPROVAL_ADAPTER_MAX_PROMPT_BYTES = 65536;
export const APPROVAL_WEBHOOK_TOLERANCE_SECONDS = 300;
export const APPROVAL_EVENT_HTTP_TIMEOUT_MS = 10_000;
export const APPROVAL_EVENT_MAX_ATTEMPTS = 3;
export const APPROVAL_EVENT_RETRY_BACKOFFS_MS = Object.freeze([500, 1500]);
export const APPROVAL_EVENT_QUEUE_SIZE = 256;
export const APPROVAL_EVENT_SHUTDOWN_DRAIN_MS = 2000;
export const APPROVAL_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
export const APPROVAL_IDEMPOTENCY_MAX_ENTRIES = 1024;
export const APPROVAL_ADAPTER_SCOPES = Object.freeze(['pages', 'comments']);

const DEFAULT_REQUESTER_LABEL = 'Agent';
const DEFAULT_REQUEST_PURPOSE = 'Visual Explainer workspace access';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstNonEmptyEnv(env, names) {
  for (const name of names) {
    const raw = env?.[name];
    if (typeof raw === 'string' && raw.trim() !== '') {
      return raw.trim();
    }
  }
  return '';
}

export function decodeWebhookSecret(rawSecret) {
  const secret = String(rawSecret ?? '').trim();
  if (!secret) {
    throw new Error('Approval hub secret must not be empty');
  }
  if (secret.startsWith('whsec_')) {
    const encoded = secret.slice('whsec_'.length);
    if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new Error('Approval hub secret must be valid base64 after whsec_ prefix');
    }
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length === 0 || decoded.toString('base64') !== encoded) {
      throw new Error('Approval hub secret must be valid base64 after whsec_ prefix');
    }
    return decoded;
  }
  return Buffer.from(secret, 'utf8');
}

function validateHubUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Approval hub URL must be an absolute HTTP(S) URL without credentials, query, or fragment');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.host ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Approval hub URL must be an absolute HTTP(S) URL without credentials, query, or fragment');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export async function resolveApprovalAdapterEnv(env = process.env, readFileFn = readFile) {
  const rawUrl = firstNonEmptyEnv(env, ['SEALAUTH_URL', 'APPROVAL_HUB_URL']);
  const serviceId = firstNonEmptyEnv(env, ['SEALAUTH_SERVICE_ID', 'APPROVAL_HUB_SERVICE_ID']) || APPROVAL_ADAPTER_DEFAULT_SERVICE_ID;
  let rawSecret = firstNonEmptyEnv(env, ['SEALAUTH_SECRET', 'APPROVAL_HUB_SECRET']);
  if (!rawSecret) {
    const secretFile = firstNonEmptyEnv(env, ['SEALAUTH_SECRET_FILE', 'APPROVAL_HUB_SECRET_FILE']);
    if (secretFile) {
      rawSecret = (await readFileFn(secretFile, 'utf8')).trim();
    }
  }
  return { hubUrl: rawUrl, serviceId, secret: rawSecret };
}

export function computeWebhookHmac(secretKey, webhookId, timestamp, rawBody) {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const mac = createHmac('sha256', secretKey);
  mac.update(String(webhookId));
  mac.update('.');
  mac.update(String(timestamp));
  mac.update('.');
  if (bodyBuf.length > 0) mac.update(bodyBuf);
  return mac.digest();
}

export function signWebhookPayload(secretKey, webhookId, timestamp, rawBody) {
  const digest = computeWebhookHmac(secretKey, webhookId, timestamp, rawBody);
  return `v1,${digest.toString('base64')}`;
}

export function verifyWebhookRequest(secretKey, nowMs, webhookId, timestamp, signatureHeader, rawBody) {
  if (!secretKey || secretKey.length === 0) {
    return { ok: false, message: 'Webhook secret is not configured' };
  }
  if (typeof webhookId !== 'string' || !webhookId || webhookId.trim() !== webhookId) {
    return { ok: false, message: 'Missing or invalid webhook-id header' };
  }
  if (typeof timestamp !== 'string' || !timestamp) {
    return { ok: false, message: 'Missing webhook-timestamp header' };
  }
  if (!/^-?\d+$/.test(timestamp)) {
    return { ok: false, message: 'Invalid webhook-timestamp header' };
  }
  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts) || String(ts) !== timestamp) {
    return { ok: false, message: 'Invalid webhook-timestamp header' };
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - ts) > APPROVAL_WEBHOOK_TOLERANCE_SECONDS) {
    return { ok: false, message: 'webhook-timestamp outside allowed replay window' };
  }
  if (typeof signatureHeader !== 'string' || !signatureHeader.trim()) {
    return { ok: false, message: 'Missing webhook-signature header' };
  }

  const expected = computeWebhookHmac(secretKey, webhookId, timestamp, rawBody);
  const entries = signatureHeader.trim().split(/\s+/);
  for (const entry of entries) {
    if (!entry.startsWith('v1,')) continue;
    const encoded = entry.slice(3);
    if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue;
    const provided = Buffer.from(encoded, 'base64');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, message: 'Invalid webhook-signature' };
}

export function randomPrefixedId(prefix) {
  return `${prefix}${randomBytes(16).toString('hex')}`;
}

export function splitRequesterAndPurpose(label) {
  const cleaned = String(label ?? '').trim();
  if (!cleaned) {
    return { requesterLabel: DEFAULT_REQUESTER_LABEL, purpose: DEFAULT_REQUEST_PURPOSE };
  }
  const idxAscii = cleaned.indexOf(':');
  const idxFull = cleaned.indexOf('：');
  let splitIdx = -1;
  if (idxAscii >= 0 && (idxFull < 0 || idxAscii < idxFull)) {
    splitIdx = idxAscii;
  } else if (idxFull >= 0) {
    splitIdx = idxFull;
  }
  if (splitIdx < 0) {
    return { requesterLabel: cleaned, purpose: DEFAULT_REQUEST_PURPOSE };
  }
  const requester = cleaned.slice(0, splitIdx).trim() || DEFAULT_REQUESTER_LABEL;
  const purpose = cleaned.slice(splitIdx + 1).trim() || DEFAULT_REQUEST_PURPOSE;
  return { requesterLabel: requester, purpose };
}

export function formatResourceLabel(entityId, { file, folder } = {}) {
  const hint = file || folder;
  return hint ? `ve/${entityId}/${hint}` : `ve/${entityId}`;
}

export function buildServiceWebUrl(publicOrigin, entityId, requestId) {
  if (!publicOrigin) return '';
  const origin = new URL(String(publicOrigin)).origin;
  return `${origin}/?agent=${encodeURIComponent(entityId)}&req=${encodeURIComponent(requestId)}`;
}

export function buildPendingRequestPayload(meta, publicOrigin, { includeStatus = false } = {}) {
  const { requesterLabel, purpose } = splitRequesterAndPurpose(meta.label);
  const serviceWebUrl = meta.approval_url || buildServiceWebUrl(publicOrigin, meta.entity_id, meta.request_id);
  const payload = {
    request_id: meta.request_id,
    ...(includeStatus ? { status: 'pending' } : {}),
    requester_label: requesterLabel,
    purpose,
    resource_label: formatResourceLabel(meta.entity_id, { file: meta.file, folder: meta.folder }),
    user_code: meta.user_code,
    scopes: [...APPROVAL_ADAPTER_SCOPES],
    requested_ttl_seconds: meta.requested_ttl_seconds,
    sliding: Boolean(meta.requested_sliding),
    expires_at: meta.expires_at,
    ...(serviceWebUrl ? { service_web_url: serviceWebUrl } : {}),
  };
  return payload;
}

export function buildActiveGrantPayload(tokenMeta, { includeUsage = false, activeConnections = 0 } = {}) {
  const { requesterLabel, purpose } = splitRequesterAndPurpose(tokenMeta.name);
  const payload = {
    grant_id: tokenMeta.id,
    ...(tokenMeta.requestId ? { request_id: tokenMeta.requestId } : {}),
    resource_label: formatResourceLabel(tokenMeta.entityId),
    requester_label: requesterLabel,
    purpose,
    status: 'active',
    ttl_seconds: tokenMeta.ttlSeconds ?? null,
    sliding: Boolean(tokenMeta.sliding),
    expires_at: tokenMeta.expiresAt ?? null,
    revocable: true,
  };
  if (includeUsage) {
    payload.access_count = Number.isFinite(tokenMeta.accessCount) ? tokenMeta.accessCount : 0;
    payload.active_connections = Number.isFinite(activeConnections) ? activeConnections : 0;
    if (tokenMeta.lastUsedAt) {
      payload.last_used_at = tokenMeta.lastUsedAt;
    }
  }
  return payload;
}

function createIdempotencyCache(ttlMs = APPROVAL_IDEMPOTENCY_TTL_MS, maxEntries = APPROVAL_IDEMPOTENCY_MAX_ENTRIES) {
  const entries = new Map();

  return {
    get(cacheKey, nowMs) {
      if (!cacheKey) return null;
      const entry = entries.get(cacheKey);
      if (!entry) return null;
      if (nowMs >= entry.expiresAtMs) {
        entries.delete(cacheKey);
        return null;
      }
      return { status: entry.status, body: Buffer.from(entry.body) };
    },
    put(cacheKey, status, bodyBuf, nowMs) {
      if (!cacheKey || status >= 500) return;
      for (const [k, v] of entries) {
        if (nowMs >= v.expiresAtMs) entries.delete(k);
      }
      if (entries.size >= maxEntries && !entries.has(cacheKey)) {
        let oldestKey = null;
        let oldestTime = Infinity;
        for (const [k, v] of entries) {
          if (v.createdAtMs < oldestTime) {
            oldestTime = v.createdAtMs;
            oldestKey = k;
          }
        }
        if (oldestKey !== null) entries.delete(oldestKey);
      }
      entries.set(cacheKey, {
        status,
        body: Buffer.from(bodyBuf),
        createdAtMs: nowMs,
        expiresAtMs: nowMs + ttlMs,
      });
    },
  };
}

function createEventPusher({
  eventsUrl,
  serviceId,
  secretKey,
  nowFn,
  fetchFn = globalThis.fetch,
  httpTimeoutMs = APPROVAL_EVENT_HTTP_TIMEOUT_MS,
  maxAttempts = APPROVAL_EVENT_MAX_ATTEMPTS,
  retryBackoffsMs = APPROVAL_EVENT_RETRY_BACKOFFS_MS,
  queueSize = APPROVAL_EVENT_QUEUE_SIZE,
  shutdownDrainMs = APPROVAL_EVENT_SHUTDOWN_DRAIN_MS,
}) {
  const queue = [];
  let closed = false;
  let running = false;
  let drainResolvers = [];
  let currentAbort = null;
  let backoffWake = null;

  function isRetryableStatus(status) {
    return status === 429 || status >= 500;
  }

  function backoffFor(attempt) {
    if (!retryBackoffsMs.length || attempt <= 0) return 0;
    const idx = Math.min(attempt - 1, retryBackoffsMs.length - 1);
    return Math.max(0, retryBackoffsMs[idx]);
  }

  function waitBackoff(ms) {
    if (closed) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise(resolveWait => {
      const timer = setTimeout(() => {
        backoffWake = null;
        resolveWait(!closed);
      }, ms);
      timer.unref?.();
      backoffWake = () => {
        clearTimeout(timer);
        backoffWake = null;
        resolveWait(false);
      };
    });
  }

  async function deliverAttempt(bodyBuf) {
    const controller = new AbortController();
    currentAbort = controller;
    const timeout = setTimeout(() => controller.abort(new Error('Approval hub request timed out')), httpTimeoutMs);
    timeout.unref?.();
    try {
      const webhookId = randomPrefixedId('msg_');
      const timestamp = String(Math.floor(nowFn() / 1000));
      const signature = signWebhookPayload(secretKey, webhookId, timestamp, bodyBuf);
      const res = await fetchFn(eventsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-approval-service': serviceId,
          'webhook-id': webhookId,
          'webhook-timestamp': timestamp,
          'webhook-signature': signature,
        },
        body: bodyBuf,
        signal: controller.signal,
      });
      // Drain small response body so sockets are reused cleanly.
      try { await res.arrayBuffer(); } catch {}
      return { status: res.status, error: null };
    } catch (error) {
      return { status: 0, error };
    } finally {
      clearTimeout(timeout);
      if (currentAbort === controller) currentAbort = null;
    }
  }

  async function deliver(envelope) {
    const bodyBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
    const attempts = Math.max(1, maxAttempts);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const { status, error } = await deliverAttempt(bodyBuf);
      if (!error && status >= 200 && status < 300) {
        return;
      }
      if (!error && !isRetryableStatus(status)) {
        console.warn(`[approval-adapter] Hub rejected ${envelope.event_type} (${envelope.event_id}) with HTTP ${status}`);
        return;
      }
      if (attempt === attempts) {
        console.warn(
          `[approval-adapter] Failed delivering ${envelope.event_type} (${envelope.event_id}) after ${attempt} attempts: ${error ? (error.message || error) : `HTTP ${status}`}`,
        );
        return;
      }
      const okToRetry = await waitBackoff(backoffFor(attempt));
      if (!okToRetry) return;
    }
  }

  function notifyDrained() {
    if (running || queue.length > 0) return;
    const waiters = drainResolvers;
    drainResolvers = [];
    for (const resolveDrain of waiters) resolveDrain();
  }

  async function processQueue() {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const envelope = queue.shift();
        await deliver(envelope);
      }
    } finally {
      running = false;
      notifyDrained();
    }
  }

  return {
    enqueue(envelope) {
      if (closed) return false;
      if (queue.length >= queueSize) {
        console.warn(`[approval-adapter] Event queue full (${queueSize}); dropping ${envelope.event_type} (${envelope.event_id})`);
        return false;
      }
      queue.push(envelope);
      void processQueue();
      return true;
    },
    waitIdle(timeoutMs = 5000) {
      if (!running && queue.length === 0) return Promise.resolve(true);
      return new Promise(resolveWait => {
        const timer = setTimeout(() => resolveWait(false), timeoutMs);
        timer.unref?.();
        drainResolvers.push(() => {
          clearTimeout(timer);
          resolveWait(true);
        });
      });
    },
    async shutdown() {
      if (closed) return;
      closed = true;
      if (backoffWake) backoffWake();
      if (!running && queue.length === 0) return;
      const drained = await new Promise(resolveWait => {
        const timer = setTimeout(() => resolveWait(false), shutdownDrainMs);
        timer.unref?.();
        drainResolvers.push(() => {
          clearTimeout(timer);
          resolveWait(true);
        });
      });
      if (!drained && currentAbort) {
        queue.length = 0;
        currentAbort.abort(new Error('Approval adapter shutting down'));
      }
    },
  };
}

function writeAdapterBytes(res, status, bodyBuf, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(bodyBuf);
}

function writeAdapterJson(res, status, value, extraHeaders = {}) {
  const bodyBuf = Buffer.from(JSON.stringify(value), 'utf8');
  writeAdapterBytes(res, status, bodyBuf, extraHeaders);
  return bodyBuf;
}

function writeAdapterError(res, status, code, message, extraHeaders = {}) {
  return writeAdapterJson(res, status, { ok: false, error: code, message }, extraHeaders);
}

async function readRawBody(req, limitBytes) {
  const lengthHeader = req.headers['content-length'];
  if (lengthHeader !== undefined) {
    if (!/^\d+$/.test(String(lengthHeader)) || Number(lengthHeader) > limitBytes) {
      req.resume();
      return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' };
    }
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      total += chunk.length;
      if (total > limitBytes) {
        req.resume();
        return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' };
      }
      chunks.push(chunk);
    }
  } catch {
    req.resume();
    return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'Unable to read request body' };
  }
  return { ok: true, buffer: Buffer.concat(chunks, total) };
}

function parseOptionalJsonObject(rawBuf, { allowEmpty = true } = {}) {
  const text = rawBuf.toString('utf8').trim();
  if (!text) {
    if (allowEmpty) return { ok: true, value: {} };
    return { ok: false, message: 'Request body must be a JSON object' };
  }
  if (!text.startsWith('{')) {
    return { ok: false, message: 'Request body must be a JSON object' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: 'Invalid JSON request body' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, message: 'Request body must be a JSON object' };
  }
  return { ok: true, value: parsed };
}

function validateStrictPolicyTtl(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TTL_SECONDS) {
    return { ok: false, message: `ttl_seconds must be an integer between 1 and ${MAX_TTL_SECONDS}` };
  }
  return { ok: true, value };
}

function validateStrictPolicyBool(value, field) {
  if (typeof value !== 'boolean') {
    return { ok: false, message: `${field} must be a boolean` };
  }
  return { ok: true, value };
}

function sanitizeActorName(actor) {
  const raw = (typeof actor?.label === 'string' && actor.label.trim())
    ? actor.label
    : (typeof actor?.id === 'string' && actor.id.trim())
      ? actor.id
      : 'Approval Hub';
  const cleaned = String(raw).replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  const truncated = [...cleaned].slice(0, 80).join('').trim();
  return truncated || 'Approval Hub';
}

function parseActorField(actor) {
  if (actor === undefined || actor === null) return { ok: true, value: null };
  if (!isPlainObject(actor)) return { ok: false, message: 'actor must be an object' };
  return { ok: true, value: actor };
}

function parseIdempotencyField(rawKey) {
  if (rawKey === undefined || rawKey === null) return { ok: true, value: '' };
  if (typeof rawKey !== 'string') return { ok: false, message: 'idempotency_key must be a string' };
  return { ok: true, value: rawKey.trim() };
}

export function createApprovalAdapter({
  hubUrl = '',
  serviceId = APPROVAL_ADAPTER_DEFAULT_SERVICE_ID,
  secret = '',
  publicOrigin = '',
  now = () => Date.now(),
  fetchFn = globalThis.fetch,
  httpTimeoutMs = APPROVAL_EVENT_HTTP_TIMEOUT_MS,
  maxAttempts = APPROVAL_EVENT_MAX_ATTEMPTS,
  retryBackoffsMs = APPROVAL_EVENT_RETRY_BACKOFFS_MS,
  queueSize = APPROVAL_EVENT_QUEUE_SIZE,
  shutdownDrainMs = APPROVAL_EVENT_SHUTDOWN_DRAIN_MS,
  idempotencyTtlMs = APPROVAL_IDEMPOTENCY_TTL_MS,
  idempotencyMaxEntries = APPROVAL_IDEMPOTENCY_MAX_ENTRIES,
  callbacks = {},
} = {}) {
  const trimmedUrl = String(hubUrl ?? '').trim();
  const resolvedServiceId = String(serviceId ?? '').trim() || APPROVAL_ADAPTER_DEFAULT_SERVICE_ID;
  const trimmedSecret = String(secret ?? '').trim();

  const normalizedUrl = trimmedUrl ? validateHubUrl(trimmedUrl) : '';
  const secretKey = trimmedSecret ? decodeWebhookSecret(trimmedSecret) : null;

  // Fail closed unless both URL and secret are configured.
  const enabled = Boolean(normalizedUrl && secretKey && secretKey.length > 0);
  const eventsUrl = enabled ? `${normalizedUrl}/v1/events` : '';
  const idempotency = createIdempotencyCache(idempotencyTtlMs, idempotencyMaxEntries);
  const pusher = enabled
    ? createEventPusher({
        eventsUrl,
        serviceId: resolvedServiceId,
        secretKey,
        nowFn: now,
        fetchFn,
        httpTimeoutMs,
        maxAttempts,
        retryBackoffsMs,
        queueSize,
        shutdownDrainMs,
      })
    : null;

  function emitEvent(eventType, { request = null, grant = null } = {}) {
    if (!enabled || !pusher) return false;
    const envelope = {
      event_id: randomPrefixedId('evt_'),
      event_type: eventType,
      occurred_at: new Date(now()).toISOString(),
      ...(request ? { request } : {}),
      ...(grant ? { grant } : {}),
    };
    return pusher.enqueue(envelope);
  }

  function emitRequestCreated(requestMeta) {
    return emitEvent('request.created', {
      request: buildPendingRequestPayload(requestMeta, publicOrigin, { includeStatus: false }),
    });
  }

  function emitRequestUpdated(requestMeta) {
    return emitEvent('request.updated', {
      request: buildPendingRequestPayload(requestMeta, publicOrigin, { includeStatus: false }),
    });
  }

  function emitRequestResolved({ requestId, status, resolvedBy = '', reason = '', grant = null }) {
    const requestPayload = {
      request_id: requestId,
      status,
      ...(resolvedBy ? { resolved_by: resolvedBy } : {}),
      ...(reason ? { reason } : {}),
    };
    const grantPayload = grant ? buildActiveGrantPayload(grant, { includeUsage: false }) : null;
    return emitEvent('request.resolved', { request: requestPayload, grant: grantPayload });
  }

  function emitGrantUpdated(tokenMeta) {
    return emitEvent('grant.updated', {
      grant: buildActiveGrantPayload(tokenMeta, { includeUsage: false }),
    });
  }

  function emitGrantRevoked(tokenMeta, { status = 'revoked', revokedBy = '', reason = '' } = {}) {
    const { requesterLabel, purpose } = splitRequesterAndPurpose(tokenMeta.name);
    const grantPayload = {
      grant_id: tokenMeta.id,
      ...(tokenMeta.requestId ? { request_id: tokenMeta.requestId } : {}),
      resource_label: formatResourceLabel(tokenMeta.entityId),
      requester_label: requesterLabel,
      purpose,
      status,
      ...(revokedBy ? { revoked_by: revokedBy } : {}),
      ...(reason ? { reason } : {}),
    };
    return emitEvent('grant.revoked', { grant: grantPayload });
  }

  function makeIdempotencyKey(method, pathname, key) {
    return key ? `${method}:${pathname}:${key}` : '';
  }

  function finishIdempotent(res, cacheKey, status, value) {
    const bodyBuf = writeAdapterJson(res, status, value);
    if (cacheKey) {
      idempotency.put(cacheKey, status, bodyBuf, now());
    }
  }

  async function handleRequest(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/approval-adapter' && !pathname.startsWith('/approval-adapter/')) {
      return false;
    }

    if (!enabled) {
      writeAdapterError(res, 404, 'NOT_FOUND', 'Approval adapter is not configured');
      return true;
    }

    const bodyRead = await readRawBody(req, APPROVAL_ADAPTER_MAX_BODY_BYTES);
    if (!bodyRead.ok) {
      writeAdapterError(res, bodyRead.status, bodyRead.code, bodyRead.message);
      return true;
    }

    const rawBody = bodyRead.buffer;
    const verification = verifyWebhookRequest(
      secretKey,
      now(),
      req.headers['webhook-id'],
      req.headers['webhook-timestamp'],
      req.headers['webhook-signature'],
      rawBody,
    );
    if (!verification.ok) {
      writeAdapterError(res, 401, 'UNAUTHORIZED', verification.message);
      return true;
    }

    if (!pathname.startsWith('/approval-adapter/v1/')) {
      writeAdapterError(res, 404, 'NOT_FOUND', 'Approval adapter endpoint not found');
      return true;
    }

    const relPath = pathname.slice('/approval-adapter/v1/'.length).replace(/\/+$/, '');
    let segments;
    try {
      segments = relPath ? relPath.split('/').map(decodeURIComponent) : [];
    } catch {
      writeAdapterError(res, 400, 'INVALID_REQUEST', 'Invalid request path encoding');
      return true;
    }

    // 1. GET /approval-adapter/v1/requests
    if (segments.length === 1 && segments[0] === 'requests') {
      if (req.method !== 'GET') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'GET' });
        return true;
      }
      const statusFilter = (url.searchParams.get('status') ?? '').trim();
      const items = (!statusFilter || statusFilter === 'pending')
        ? (callbacks.listPendingRequests?.() ?? []).map(meta => buildPendingRequestPayload(meta, publicOrigin, { includeStatus: true }))
        : [];
      writeAdapterJson(res, 200, { ok: true, requests: items });
      return true;
    }

    // 2. POST /approval-adapter/v1/requests/:reqId/approve
    if (segments.length === 3 && segments[0] === 'requests' && segments[2] === 'approve') {
      if (req.method !== 'POST') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'POST' });
        return true;
      }
      const parsed = parseOptionalJsonObject(rawBody, { allowEmpty: true });
      if (!parsed.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', parsed.message);
        return true;
      }
      const body = parsed.value;
      const actorCheck = parseActorField(body.actor);
      if (!actorCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', actorCheck.message);
        return true;
      }
      const idemCheck = parseIdempotencyField(body.idempotency_key);
      if (!idemCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', idemCheck.message);
        return true;
      }

      const overrides = {};
      if (body.policy_override !== undefined && body.policy_override !== null) {
        if (!isPlainObject(body.policy_override)) {
          writeAdapterError(res, 400, 'INVALID_POLICY', 'policy_override must be an object');
          return true;
        }
        if (Object.hasOwn(body.policy_override, 'ttl_seconds') && body.policy_override.ttl_seconds !== undefined) {
          const ttlCheck = validateStrictPolicyTtl(body.policy_override.ttl_seconds);
          if (!ttlCheck.ok) {
            writeAdapterError(res, 400, 'INVALID_POLICY', ttlCheck.message);
            return true;
          }
          overrides.ttl_seconds = ttlCheck.value;
        }
        if (Object.hasOwn(body.policy_override, 'sliding') && body.policy_override.sliding !== undefined) {
          const slideCheck = validateStrictPolicyBool(body.policy_override.sliding, 'sliding');
          if (!slideCheck.ok) {
            writeAdapterError(res, 400, 'INVALID_POLICY', slideCheck.message);
            return true;
          }
          overrides.sliding = slideCheck.value;
        }
      }

      const cacheKey = makeIdempotencyKey(req.method, pathname, idemCheck.value);
      const cached = idempotency.get(cacheKey, now());
      if (cached) {
        writeAdapterBytes(res, cached.status, cached.body);
        return true;
      }

      const requestId = segments[1];
      const approvedBy = sanitizeActorName(actorCheck.value);
      try {
        const result = await callbacks.approveRequest({
          requestId,
          overrides,
          approvedBy,
          actor: actorCheck.value,
        });
        const grant = buildActiveGrantPayload(
          { ...result.token, entityId: result.entityId },
          { includeUsage: false },
        );
        finishIdempotent(res, cacheKey, 200, {
          ok: true,
          status: 'approved',
          request_id: requestId,
          grant,
        });
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 404) {
            finishIdempotent(res, cacheKey, 404, { ok: false, error: 'NOT_FOUND', message: error.message });
          } else if (error.status === 410) {
            finishIdempotent(res, cacheKey, 410, { ok: false, error: 'EXPIRED', message: error.message });
          } else if (error.status === 409) {
            finishIdempotent(res, cacheKey, 409, { ok: false, error: 'ALREADY_RESOLVED', message: error.message });
          } else if (error.status === 400) {
            finishIdempotent(res, cacheKey, 400, { ok: false, error: 'INVALID_POLICY', message: error.message });
          } else {
            writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to issue temporary key');
          }
        } else {
          writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to issue temporary key');
        }
      }
      return true;
    }

    // 3. POST /approval-adapter/v1/requests/:reqId/deny
    if (segments.length === 3 && segments[0] === 'requests' && segments[2] === 'deny') {
      if (req.method !== 'POST') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'POST' });
        return true;
      }
      const parsed = parseOptionalJsonObject(rawBody, { allowEmpty: true });
      if (!parsed.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', parsed.message);
        return true;
      }
      const body = parsed.value;
      const actorCheck = parseActorField(body.actor);
      if (!actorCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', actorCheck.message);
        return true;
      }
      const idemCheck = parseIdempotencyField(body.idempotency_key);
      if (!idemCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', idemCheck.message);
        return true;
      }

      const cacheKey = makeIdempotencyKey(req.method, pathname, idemCheck.value);
      const cached = idempotency.get(cacheKey, now());
      if (cached) {
        writeAdapterBytes(res, cached.status, cached.body);
        return true;
      }

      const requestId = segments[1];
      try {
        await callbacks.denyRequest({
          requestId,
          actor: actorCheck.value,
          reason: typeof body.reason === 'string' ? body.reason : '',
        });
        finishIdempotent(res, cacheKey, 200, {
          ok: true,
          status: 'denied',
          request_id: requestId,
        });
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 404) {
            finishIdempotent(res, cacheKey, 404, { ok: false, error: 'NOT_FOUND', message: error.message });
          } else if (error.status === 410) {
            finishIdempotent(res, cacheKey, 410, { ok: false, error: 'EXPIRED', message: error.message });
          } else if (error.status === 409) {
            finishIdempotent(res, cacheKey, 409, { ok: false, error: 'ALREADY_RESOLVED', message: error.message });
          } else {
            writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to deny approval request');
          }
        } else {
          writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to deny approval request');
        }
      }
      return true;
    }

    // 4. GET /approval-adapter/v1/grants
    if (segments.length === 1 && segments[0] === 'grants') {
      if (req.method !== 'GET') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'GET' });
        return true;
      }
      const statusFilter = (url.searchParams.get('status') ?? '').trim();
      const items = (!statusFilter || statusFilter === 'active')
        ? (callbacks.listActiveGrants?.() ?? []).map(({ token, activeConnections }) =>
            buildActiveGrantPayload(token, { includeUsage: true, activeConnections }),
          )
        : [];
      writeAdapterJson(res, 200, { ok: true, grants: items });
      return true;
    }

    // 5. POST /approval-adapter/v1/grants/:grantId/revoke
    if (segments.length === 3 && segments[0] === 'grants' && segments[2] === 'revoke') {
      if (req.method !== 'POST') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'POST' });
        return true;
      }
      const parsed = parseOptionalJsonObject(rawBody, { allowEmpty: true });
      if (!parsed.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', parsed.message);
        return true;
      }
      const body = parsed.value;
      const actorCheck = parseActorField(body.actor);
      if (!actorCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', actorCheck.message);
        return true;
      }
      const idemCheck = parseIdempotencyField(body.idempotency_key);
      if (!idemCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', idemCheck.message);
        return true;
      }

      const cacheKey = makeIdempotencyKey(req.method, pathname, idemCheck.value);
      const cached = idempotency.get(cacheKey, now());
      if (cached) {
        writeAdapterBytes(res, cached.status, cached.body);
        return true;
      }

      const grantId = segments[1];
      try {
        const revoked = await callbacks.revokeGrant({
          grantId,
          actor: actorCheck.value,
          reason: typeof body.reason === 'string' ? body.reason : '',
        });
        if (!revoked) {
          finishIdempotent(res, cacheKey, 404, { ok: false, error: 'NOT_FOUND', message: 'Grant not found' });
          return true;
        }
        finishIdempotent(res, cacheKey, 200, {
          ok: true,
          status: 'revoked',
          grant_id: grantId,
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          finishIdempotent(res, cacheKey, 404, { ok: false, error: 'NOT_FOUND', message: error.message });
        } else {
          writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to revoke grant');
        }
      }
      return true;
    }

    // 6. PATCH /approval-adapter/v1/grants/:grantId
    if (segments.length === 2 && segments[0] === 'grants') {
      if (req.method !== 'PATCH') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'PATCH' });
        return true;
      }
      const parsed = parseOptionalJsonObject(rawBody, { allowEmpty: false });
      if (!parsed.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', parsed.message);
        return true;
      }
      const body = parsed.value;
      const actorCheck = parseActorField(body.actor);
      if (!actorCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', actorCheck.message);
        return true;
      }
      const idemCheck = parseIdempotencyField(body.idempotency_key);
      if (!idemCheck.ok) {
        writeAdapterError(res, 400, 'INVALID_REQUEST', idemCheck.message);
        return true;
      }

      const hasTtl = Object.hasOwn(body, 'ttl_seconds') && body.ttl_seconds !== undefined;
      const hasSliding = Object.hasOwn(body, 'sliding') && body.sliding !== undefined;
      if (!hasTtl && !hasSliding) {
        writeAdapterError(res, 400, 'INVALID_POLICY', 'At least one of ttl_seconds or sliding is required');
        return true;
      }

      let ttlSeconds;
      let sliding;
      if (hasTtl) {
        const ttlCheck = validateStrictPolicyTtl(body.ttl_seconds);
        if (!ttlCheck.ok) {
          writeAdapterError(res, 400, 'INVALID_POLICY', ttlCheck.message);
          return true;
        }
        ttlSeconds = ttlCheck.value;
      }
      if (hasSliding) {
        const slideCheck = validateStrictPolicyBool(body.sliding, 'sliding');
        if (!slideCheck.ok) {
          writeAdapterError(res, 400, 'INVALID_POLICY', slideCheck.message);
          return true;
        }
        sliding = slideCheck.value;
      }

      const cacheKey = makeIdempotencyKey(req.method, pathname, idemCheck.value);
      const cached = idempotency.get(cacheKey, now());
      if (cached) {
        writeAdapterBytes(res, cached.status, cached.body);
        return true;
      }

      const grantId = segments[1];
      try {
        const updatedToken = await callbacks.updateGrant({
          grantId,
          ttlSeconds,
          sliding,
          actor: actorCheck.value,
        });
        const grant = buildActiveGrantPayload(updatedToken, { includeUsage: false });
        finishIdempotent(res, cacheKey, 200, { ok: true, grant });
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 404) {
            finishIdempotent(res, cacheKey, 404, { ok: false, error: 'NOT_FOUND', message: 'Grant not found' });
          } else if (error.status === 409) {
            finishIdempotent(res, cacheKey, 410, { ok: false, error: 'EXPIRED', message: 'Grant has expired' });
          } else if (error.status === 400) {
            finishIdempotent(res, cacheKey, 400, { ok: false, error: 'INVALID_POLICY', message: error.message });
          } else {
            writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to update grant');
          }
        } else {
          writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to update grant');
        }
      }
      return true;
    }

    // 7. GET /approval-adapter/v1/prompt
    if (segments.length === 1 && segments[0] === 'prompt') {
      if (req.method !== 'GET') {
        writeAdapterError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { Allow: 'GET' });
        return true;
      }
      if (typeof callbacks.getPrompt !== 'function') {
        writeAdapterError(res, 503, 'UNAVAILABLE', 'Agent prompt is not available');
        return true;
      }
      try {
        const result = await callbacks.getPrompt();
        const prompt = typeof result === 'string' ? result : result?.prompt;
        if (typeof prompt !== 'string' || !prompt.trim()) {
          writeAdapterError(res, 503, 'UNAVAILABLE', 'Agent prompt is empty');
          return true;
        }
        if (Buffer.byteLength(prompt, 'utf8') > APPROVAL_ADAPTER_MAX_PROMPT_BYTES) {
          writeAdapterError(res, 503, 'UNAVAILABLE', 'Agent prompt exceeds maximum size');
          return true;
        }
        const rawUpdatedAt = typeof result === 'object' && result !== null ? (result.updated_at ?? result.updatedAt) : undefined;
        let updatedAt = '';
        if (typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim()) {
          const parsedMs = Date.parse(rawUpdatedAt);
          if (Number.isFinite(parsedMs)) {
            updatedAt = new Date(parsedMs).toISOString();
          }
        }
        writeAdapterJson(res, 200, {
          ok: true,
          prompt,
          ...(updatedAt ? { updated_at: updatedAt } : {}),
        });
      } catch {
        writeAdapterError(res, 503, 'UNAVAILABLE', 'Unable to render agent prompt');
      }
      return true;
    }

    writeAdapterError(res, 404, 'NOT_FOUND', 'Approval adapter endpoint not found');
    return true;
  }

  return {
    enabled,
    serviceId: resolvedServiceId,
    eventsUrl,
    handleRequest,
    emitRequestCreated,
    emitRequestUpdated,
    emitRequestResolved,
    emitGrantUpdated,
    emitGrantRevoked,
    waitIdle: timeoutMs => (pusher ? pusher.waitIdle(timeoutMs) : Promise.resolve(true)),
    shutdown: () => (pusher ? pusher.shutdown() : Promise.resolve()),
  };
}
