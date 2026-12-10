import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError, entityId as validateEntityId } from './catalog.mjs';

export const REQUEST_TTL_MS = 10 * 60 * 1000;
export const PICKUP_TTL_MS = 2 * 60 * 1000;
export const TERMINAL_RETENTION_MS = 5 * 60 * 1000;
export const POLL_INTERVAL_SECONDS = 2;
export const MAX_PENDING_PER_ENTITY = 5;
export const MAX_PENDING_GLOBAL = 32;
export const MAX_PENDING_PHANTOM = 16;
export const MAX_RETAINED_TERMINAL = 128;
export const MAX_REQUEST_BODY_BYTES = 4096;
export const MAX_LABEL_CHARS = 64;
export const MAX_PATH_CHARS = 240;
export const DEFAULT_TTL_SECONDS = 3600;
export const MAX_TTL_SECONDS = 2592000;
export const TTL_PRESETS = Object.freeze([900, 3600, 28800, 86400, 604800, 2592000]);
export const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const CREATE_ALLOWED_FIELDS = new Set(['label', 'ttl_seconds', 'sliding', 'file', 'folder']);
const APPROVE_ALLOWED_FIELDS = new Set(['ttl_seconds', 'sliding', 'label']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknownFields(obj, allowed, contextLabel) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ApiError(400, `Unknown field "${key}" in ${contextLabel}`);
    }
  }
}

export function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function stripHtmlExt(path) {
  return path.replace(/\.html?$/i, '');
}

function entityRoute(id) {
  return `/api/entities/${encodeURIComponent(id)}`;
}

function fileRoute(id, relPath) {
  return `${entityRoute(id)}/files/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}

export function sanitizeLabel(raw, { required = true } = {}) {
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    throw new ApiError(400, 'label must be a non-empty string');
  }
  const collapsed = raw.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  const truncated = [...collapsed].slice(0, MAX_LABEL_CHARS).join('').trim();
  if (required && !truncated) {
    throw new ApiError(400, 'label is required and must not be empty');
  }
  return truncated;
}

export function validateScopePath(value, { isFile = false, field = isFile ? 'file' : 'folder' } = {}) {
  if (typeof value !== 'string' || !value || !value.isWellFormed()) {
    throw new ApiError(400, `${field} must be a non-empty relative path`);
  }
  if ([...value].length > MAX_PATH_CHARS || Buffer.byteLength(value) > 1024) {
    throw new ApiError(400, `${field} exceeds maximum length of ${MAX_PATH_CHARS} characters`);
  }
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    /\p{Cc}/u.test(value) ||
    value !== value.normalize('NFC')
  ) {
    throw new ApiError(400, `Invalid ${field} path`);
  }
  const segments = value.split('/');
  if (
    segments.length > 32 ||
    segments.some(seg => !seg || seg !== seg.trim() || seg.startsWith('.') || /\.src\.html?$/i.test(seg))
  ) {
    throw new ApiError(400, `Invalid ${field} path segment`);
  }
  if (isFile && !/\.html?$/i.test(segments.at(-1))) {
    throw new ApiError(400, `${field} must end in .html or .htm`);
  }
  return value;
}

function parseStrictTtlSeconds(value, { allowNull = false } = {}) {
  if (allowNull && value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TTL_SECONDS) {
    throw new ApiError(400, allowNull
      ? `ttl_seconds must be null or an integer between 1 and ${MAX_TTL_SECONDS}`
      : `ttl_seconds must be an integer between 1 and ${MAX_TTL_SECONDS}`);
  }
  return value;
}

function parseStrictBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new ApiError(400, `${field} must be a boolean`);
  }
  return value;
}

function generateUserCode() {
  const bytes = randomBytes(8);
  let code = '';
  for (let i = 0; i < 4; i++) code += USER_CODE_ALPHABET[bytes[i] & 31];
  code += '-';
  for (let i = 4; i < 8; i++) code += USER_CODE_ALPHABET[bytes[i] & 31];
  return code;
}

function hashPollToken(pollToken) {
  return createHash('sha256').update(pollToken).digest();
}

function normalizeOrigin(publicUrl) {
  return new URL(String(publicUrl)).origin;
}

export function buildShortPrompt({ publicUrl, entityId, entityName, file, folder }) {
  validateEntityId(entityId);
  const cleanFile = file !== undefined && file !== null && file !== ''
    ? validateScopePath(file, { isFile: true, field: 'file' })
    : undefined;
  const cleanFolder = folder !== undefined && folder !== null && folder !== ''
    ? validateScopePath(folder, { isFile: false, field: 'folder' })
    : undefined;
  if (cleanFile !== undefined && cleanFolder !== undefined) {
    throw new ApiError(400, 'Cannot specify both file and folder');
  }
  const origin = normalizeOrigin(publicUrl);
  const requestUrl = `${origin}${entityRoute(entityId)}/agent/requests`;
  const displayName = entityName || entityId;
  const payload = { label: '<agent-name>: <brief-task>' };
  if (cleanFile !== undefined) payload.file = cleanFile;
  else if (cleanFolder !== undefined) payload.folder = cleanFolder;

  const targetLine = cleanFile !== undefined
    ? `Connect to Visual Explainer diagram "${cleanFile}" in folder "${displayName}" (no key in chat):`
    : cleanFolder !== undefined
      ? `Connect to Visual Explainer folder "${displayName} / ${cleanFolder}" (no key in chat):`
      : `Connect to Visual Explainer folder "${displayName}" (no key in chat):`;

  const prompt = [
    targetLine,
    `1. Run: curl -sS -X POST ${requestUrl} -H 'Content-Type: application/json' -d ${shellQuote(JSON.stringify(payload))}`,
    '   Set a clear "label" (who you are + task). Optional: "ttl_seconds" (900/3600/28800/86400/604800/2592000, default 3600), "sliding" (true/false, default false).',
    '2. Send me ONLY the user_code and approval_url to approve in Visual Explainer (never share poll_token or bearer token), then follow the returned instructions.',
  ].join('\n');

  return { prompt, requestUrl };
}

export function renderApprovedInstructions({
  template,
  publicUrl,
  entity,
  secret,
  file,
  folder,
  expiresAt,
  ttlSeconds,
  sliding,
  filename = null,
}) {
  const origin = normalizeOrigin(publicUrl);
  const id = entity.id;
  const entityLabel = entity.label || entity.name || entity.id;
  const base = `${origin}${entityRoute(id)}`;
  const original = `${origin}/api/visual-explainer`;
  const isFile = Boolean(file);
  const targetPath = isFile ? file : [folder, 'guides/example.html'].filter(Boolean).join('/');
  const targetUrl = `${origin}${fileRoute(id, targetPath)}`;
  const displayFilePath = `${entityLabel} / ${file}`;
  const encFilename = isFile && filename ? encodeURIComponent(filename) : '<filename>';
  const encodedTargetPath = encodeURIComponent(targetPath);
  const commentListUrl = isFile ? `${base}/comments?path=${encodedTargetPath}&status=open` : `${base}/comments?status=open`;
  const commentListSuffix = isFile ? '' : ' (add `&path=<url-encoded-path>` for one diagram)';
  const readSourceUrl = isFile ? targetUrl : `${base}/files/<path>`;
  const replyPathArg = isFile ? JSON.stringify(targetPath) : '"<path>"';
  const versionBase = `${origin}/api/pages/${encFilename}`;
  const eventsBaseUrl = `${base}/events`;
  const eventsStreamUrl = isFile
    ? `${base}/events?path=${encodedTargetPath}&client=agent`
    : `${base}/events?client=agent`;
  const eventsOnceUrl = isFile
    ? `${base}/events?path=${encodedTargetPath}&once=1&timeout=300&client=agent`
    : `${base}/events?once=1&timeout=300&client=agent`;
  const childPathExample = isFile ? `${stripHtmlExt(targetPath)}/<child>.html` : '<parent-stem>/<child>.html';

  const templateVars = {
    SCOPE_INTRO: isFile
      ? `You have scoped HTTP access to the Visual Explainer diagram "${displayFilePath}" and its parent folder "${entityLabel}" (the scoped key covers the whole folder subtree, including creating and updating child pages). Use this key directly over HTTP — no MCP, repo clone, local skill install, or admin key is needed. Keep the key private.`
      : `You have scoped HTTP access to a Visual Explainer folder ("${entityLabel}" and its entire subfolder subtree, including creating child pages). Use this folder key directly over HTTP — no MCP, repo clone, local skill install, or admin key is needed. Keep the key private.`,
    ENDPOINT_LIST: (isFile ? [
      `- Diagram endpoint (\`GET\` current source / \`PUT\` update): ${targetUrl}`,
      `- Folder API: ${base} (\`GET ${base}/tree\` lists all pages and child diagrams in this folder)`,
      `- Logical path: ${targetPath}`,
      ...(filename ? [`- Filename: ${filename}`] : []),
    ] : [
      `- Folder API: ${base} (\`GET ${base}/tree\` lists all pages and child diagrams in this folder)`,
      `- Read current source of any page: \`GET ${readSourceUrl}\``,
      `- Example target path: ${targetPath} (relative to this folder; URL-encode each segment)`,
    ]).join('\n'),
    ORIGINAL_BASE: original,
    VE_KEY_QUOTED: shellQuote(secret),
    BUNDLE_URL_QUOTED: shellQuote(`${original}/bundle?refs=kit,diagrams`),
    TARGET_URL_QUOTED: shellQuote(targetUrl),
    CHILD_PATH_EXAMPLE: childPathExample,
    EVENTS_BASE_URL: eventsBaseUrl,
    WATCH_SCOPE_NOTE: isFile
      ? `; or add \`--path ${shellQuote(targetPath)}\` to narrow to this diagram only`
      : "; add `--path '<relpath>'` only to narrow to one diagram",
    EVENTS_ONCE_URL_QUOTED: shellQuote(eventsOnceUrl),
    EVENTS_ONCE_NOTE: isFile
      ? '; omit `path=` to listen across the whole folder, including child diagrams'
      : '; add `&path=<url-encoded-path>` to narrow to one diagram',
    COMMENT_LIST_URL: commentListUrl,
    COMMENT_LIST_SUFFIX: commentListSuffix,
    READ_SOURCE_URL: readSourceUrl,
    BASE_URL: base,
    REPLY_PATH_ARG: replyPathArg,
    EVENTS_STREAM_URL: eventsStreamUrl,
    VERSION_HINT: isFile && filename ? '' : ' (use `page.filename` from `PUT` or `/tree`)',
    VERSION_BASE: versionBase,
  };

  const rawTemplate = String(template || '').replace(/\n+$/, '');
  const renderedBody = rawTemplate.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, name) => (
    Object.hasOwn(templateVars, name) ? templateVars[name] : match
  ));

  const validityLine = expiresAt
    ? (sliding
        ? `> Key validity: expires ${expiresAt} (UTC), TTL ${ttlSeconds}s with sliding renewal on active requests.`
        : `> Key validity: expires ${expiresAt} (UTC), TTL ${ttlSeconds}s (fixed).`)
    : '> Key validity: no expiry (remains active until revoked).';

  const securityHeader = [
    '> Security: NEVER echo, print, commit, or paste `VE_KEY` or `poll_token` into chat messages, logs, or source files.',
    validityLine,
  ].join('\n');

  return `${securityHeader}\n\n${renderedBody}`;
}

function requestPollingInstructions(entityId, userCode, approvalUrl, pollUrl, pollToken) {
  return [
    `Approval required for Visual Explainer folder "${entityId}".`,
    '1. Send the user ONLY this verification code and approval link:',
    `   Verification code: ${userCode}`,
    `   Approval link: ${approvalUrl}`,
    `   Tell the user to open the link and approve code ${userCode}.`,
    '   NEVER share poll_token, Authorization headers, or any received bearer token in chat or logs.',
    `2. Poll GET ${pollUrl} every ${POLL_INTERVAL_SECONDS} seconds with header:`,
    `   Authorization: Bearer ${pollToken}`,
    '3. Keep polling while HTTP 202 (status "pending"). Stop on HTTP 200 ("approved" or "denied") or HTTP 410 ("expired" or "consumed").',
    '4. When "approved", save the one-time response locally (it cannot be retrieved a second time) and follow the returned instructions.',
  ].join('\n');
}

export function createAgentApprovalStore(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const requestTtlMs = Number.isInteger(options.requestTtlMs) && options.requestTtlMs > 0 ? options.requestTtlMs : REQUEST_TTL_MS;
  const pickupTtlMs = Number.isInteger(options.pickupTtlMs) && options.pickupTtlMs > 0 ? options.pickupTtlMs : PICKUP_TTL_MS;
  const terminalRetentionMs = Number.isInteger(options.terminalRetentionMs) && options.terminalRetentionMs > 0 ? options.terminalRetentionMs : TERMINAL_RETENTION_MS;

  let closed = false;
  const records = new Map();

  function wipePickup(rec) {
    if (!rec.pickup) return;
    rec.pickup.timerGen += 1;
    if (rec.pickup.timer !== null) {
      clearTimeout(rec.pickup.timer);
      rec.pickup.timer = null;
    }
    rec.pickup.secret = '';
    rec.pickup.instructions = '';
    rec.pickup = null;
  }

  function schedulePickupTimer(rec, pickup, nowMs) {
    if (pickup.timer !== null) {
      clearTimeout(pickup.timer);
      pickup.timer = null;
    }
    pickup.timerGen += 1;
    const gen = pickup.timerGen;
    const waitMs = Math.max(0, pickup.pickupExpiresAtMs - nowMs);
    const requestId = rec.id;
    const timer = setTimeout(() => {
      const current = records.get(requestId);
      if (current === rec && current.pickup === pickup && pickup.timerGen === gen) {
        wipePickup(current);
        current.status = 'expired';
        current.retentionUntilMs = nowFn() + terminalRetentionMs;
      }
    }, waitMs);
    timer.unref?.();
    pickup.timer = timer;
  }

  function prune(nowMs) {
    const terminal = [];
    for (const [id, rec] of records) {
      if (rec.status === 'pending') {
        if (nowMs >= rec.expiresAtMs) {
          rec.status = 'expired';
          rec.retentionUntilMs = nowMs + terminalRetentionMs;
          terminal.push(rec);
        }
      } else if (rec.status === 'approved') {
        if (!rec.pickup || nowMs >= rec.pickup.pickupExpiresAtMs) {
          wipePickup(rec);
          rec.status = 'expired';
          rec.retentionUntilMs = nowMs + terminalRetentionMs;
          terminal.push(rec);
        }
      } else {
        if (nowMs >= rec.retentionUntilMs) {
          wipePickup(rec);
          records.delete(id);
        } else {
          terminal.push(rec);
        }
      }
    }
    if (terminal.length > MAX_RETAINED_TERMINAL) {
      terminal.sort((a, b) => a.retentionUntilMs - b.retentionUntilMs);
      const excess = terminal.length - MAX_RETAINED_TERMINAL;
      for (let i = 0; i < excess; i++) {
        wipePickup(terminal[i]);
        records.delete(terminal[i].id);
      }
    }
  }

  function computeRetryAfter(earliestMs, nowMs) {
    if (earliestMs === null) return 30;
    const secs = Math.ceil((earliestMs - nowMs) / 1000);
    return Math.min(60, Math.max(1, secs));
  }

  return {
    buildShortPrompt,
    renderApprovedInstructions,

    createRequest({ entityId, entityExists, body, publicUrl }) {
      if (closed) throw new ApiError(503, 'Approval service is shutting down');
      validateEntityId(entityId);
      if (!isPlainObject(body)) {
        throw new ApiError(400, 'Expected a JSON object');
      }
      rejectUnknownFields(body, CREATE_ALLOWED_FIELDS, 'approval request');

      const label = sanitizeLabel(body.label, { required: true });
      const requestedTtlSeconds = Object.hasOwn(body, 'ttl_seconds')
        ? parseStrictTtlSeconds(body.ttl_seconds, { allowNull: false })
        : DEFAULT_TTL_SECONDS;
      const requestedSliding = Object.hasOwn(body, 'sliding')
        ? parseStrictBoolean(body.sliding, 'sliding')
        : false;
      const file = Object.hasOwn(body, 'file')
        ? validateScopePath(body.file, { isFile: true, field: 'file' })
        : undefined;
      const folder = Object.hasOwn(body, 'folder')
        ? validateScopePath(body.folder, { isFile: false, field: 'folder' })
        : undefined;
      if (file !== undefined && folder !== undefined) {
        throw new ApiError(400, 'Cannot specify both file and folder');
      }

      const nowMs = nowFn();
      prune(nowMs);

      const isReal = Boolean(entityExists);
      let entityPending = 0;
      let poolPending = 0;
      let earliestEntityMs = null;
      let earliestPoolMs = null;

      for (const rec of records.values()) {
        if (rec.status !== 'pending') continue;
        if (rec.entityExists !== isReal) continue;
        poolPending += 1;
        if (earliestPoolMs === null || rec.expiresAtMs < earliestPoolMs) earliestPoolMs = rec.expiresAtMs;
        if (rec.entityId === entityId) {
          entityPending += 1;
          if (earliestEntityMs === null || rec.expiresAtMs < earliestEntityMs) earliestEntityMs = rec.expiresAtMs;
        }
      }

      const poolLimit = isReal ? MAX_PENDING_GLOBAL : MAX_PENDING_PHANTOM;
      if (entityPending >= MAX_PENDING_PER_ENTITY || poolPending >= poolLimit) {
        const earliest = entityPending >= MAX_PENDING_PER_ENTITY && earliestEntityMs !== null
          ? earliestEntityMs
          : earliestPoolMs;
        const retryAfter = computeRetryAfter(earliest, nowMs);
        const err = new ApiError(429, 'Too many pending approval requests', { retryAfter });
        err.retryAfter = retryAfter;
        throw err;
      }

      const requestId = randomBytes(16).toString('hex');
      const pollToken = `ve_poll_${randomBytes(32).toString('base64url')}`;
      const pollTokenHash = hashPollToken(pollToken);
      const userCode = generateUserCode();
      const expiresAtMs = nowMs + requestTtlMs;
      const expiresAtIso = new Date(expiresAtMs).toISOString();

      const origin = normalizeOrigin(publicUrl);
      const approvalUrl = `${origin}/?agent=${encodeURIComponent(entityId)}&req=${encodeURIComponent(requestId)}`;
      const pollUrl = `${origin}${entityRoute(entityId)}/agent/requests/${encodeURIComponent(requestId)}`;

      records.set(requestId, {
        id: requestId,
        entityId,
        entityExists: isReal,
        userCode,
        label,
        requestedTtlSeconds,
        requestedSliding,
        file,
        folder,
        pollTokenHash,
        status: 'pending',
        approving: false,
        createdAtMs: nowMs,
        expiresAtMs,
        retentionUntilMs: 0,
        pickup: null,
      });

      return {
        request_id: requestId,
        user_code: userCode,
        approval_url: approvalUrl,
        poll_url: pollUrl,
        poll_token: pollToken,
        expires_at: expiresAtIso,
        poll_interval_seconds: POLL_INTERVAL_SECONDS,
        instructions: requestPollingInstructions(entityId, userCode, approvalUrl, pollUrl, pollToken),
      };
    },

    pollRequest({ entityId, requestId, pollToken, hasToken }) {
      if (closed || typeof pollToken !== 'string' || !pollToken || typeof requestId !== 'string' || !requestId) {
        throw new ApiError(401, 'Invalid or missing poll token');
      }
      const tokenHash = hashPollToken(pollToken);
      const nowMs = nowFn();
      prune(nowMs);

      const rec = records.get(requestId);
      if (!rec || rec.entityId !== entityId || !timingSafeEqual(rec.pollTokenHash, tokenHash)) {
        throw new ApiError(401, 'Invalid or missing poll token');
      }

      if (rec.status === 'pending') {
        return {
          httpStatus: 202,
          body: {
            status: 'pending',
            request_id: rec.id,
            user_code: rec.userCode,
            expires_at: new Date(rec.expiresAtMs).toISOString(),
            poll_interval_seconds: POLL_INTERVAL_SECONDS,
          },
        };
      }

      if (rec.status === 'approved') {
        const pickup = rec.pickup;
        const stillValid = Boolean(pickup) && (typeof hasToken !== 'function' || Boolean(hasToken(pickup.tokenId)));
        if (!stillValid) {
          wipePickup(rec);
          rec.status = 'expired';
          rec.retentionUntilMs = nowMs + terminalRetentionMs;
          return {
            httpStatus: 410,
            body: {
              error: 'Approval request has expired or was already consumed',
              status: 'expired',
              request_id: rec.id,
            },
          };
        }
        const payload = {
          status: 'approved',
          request_id: rec.id,
          entity_id: rec.entityId,
          entity_name: pickup.entityName,
          token: pickup.secret,
          token_id: pickup.tokenId,
          expires_at: pickup.expiresAt,
          ttl_seconds: pickup.ttlSeconds,
          sliding: pickup.sliding,
          instructions: pickup.instructions,
        };
        wipePickup(rec);
        rec.status = 'consumed';
        rec.retentionUntilMs = nowMs + terminalRetentionMs;
        return { httpStatus: 200, body: payload };
      }

      if (rec.status === 'denied') {
        rec.status = 'consumed';
        rec.retentionUntilMs = nowMs + terminalRetentionMs;
        return {
          httpStatus: 200,
          body: {
            status: 'denied',
            request_id: rec.id,
          },
        };
      }

      return {
        httpStatus: 410,
        body: {
          error: 'Approval request has expired or was already consumed',
          status: rec.status,
          request_id: rec.id,
        },
      };
    },

    listPending({ entityId, catalog, entityLabel } = {}) {
      const nowMs = nowFn();
      prune(nowMs);
      const pending = [];
      for (const rec of records.values()) {
        if (rec.status !== 'pending' || !rec.entityExists) continue;
        if (entityId !== undefined && rec.entityId !== entityId) continue;
        let resolvedName = rec.entityId;
        if (catalog) {
          let ent;
          try { ent = catalog.entity(rec.entityId); } catch { continue; }
          resolvedName = typeof entityLabel === 'function' ? entityLabel(rec.entityId) : ent.name;
        } else if (typeof entityLabel === 'function') {
          resolvedName = entityLabel(rec.entityId);
        }
        pending.push({
          request_id: rec.id,
          user_code: rec.userCode,
          entity_id: rec.entityId,
          entity_name: resolvedName,
          label: rec.label,
          requested_ttl_seconds: rec.requestedTtlSeconds,
          requested_sliding: rec.requestedSliding,
          ...(rec.file !== undefined ? { file: rec.file } : {}),
          ...(rec.folder !== undefined ? { folder: rec.folder } : {}),
          created_at: new Date(rec.createdAtMs).toISOString(),
          expires_at: new Date(rec.expiresAtMs).toISOString(),
          _createdAtMs: rec.createdAtMs,
        });
      }
      pending.sort((a, b) => (a._createdAtMs - b._createdAtMs) || (a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0));
      return pending.map(({ _createdAtMs, ...item }) => item);
    },

    async approveRequest({
      entityId,
      requestId,
      overrides = {},
      entity,
      approvedBy,
      createToken,
      getTemplate,
      resolveFilename,
      publicUrl,
    }) {
      if (closed) throw new ApiError(503, 'Approval service is shutting down');
      if (overrides !== undefined && !isPlainObject(overrides)) {
        throw new ApiError(400, 'Expected a JSON object with optional ttl_seconds, sliding, and label');
      }
      const patch = overrides ?? {};
      rejectUnknownFields(patch, APPROVE_ALLOWED_FIELDS, 'approval overrides');

      const hasTtlOverride = Object.hasOwn(patch, 'ttl_seconds') && patch.ttl_seconds !== undefined;
      const hasSlidingOverride = Object.hasOwn(patch, 'sliding') && patch.sliding !== undefined;
      const hasLabelOverride = Object.hasOwn(patch, 'label') && patch.label !== undefined;

      const parsedTtlOverride = hasTtlOverride ? parseStrictTtlSeconds(patch.ttl_seconds, { allowNull: true }) : undefined;
      const parsedSlidingOverride = hasSlidingOverride ? parseStrictBoolean(patch.sliding, 'sliding') : undefined;
      const parsedLabelOverride = hasLabelOverride ? sanitizeLabel(patch.label, { required: true }) : undefined;

      const nowMs = nowFn();
      prune(nowMs);

      const rec = records.get(requestId);
      if (!rec || !rec.entityExists || rec.entityId !== entityId) {
        throw new ApiError(404, 'Approval request not found');
      }
      if (rec.status === 'expired') {
        throw new ApiError(410, 'Approval request has expired');
      }
      if (rec.status !== 'pending' || rec.approving) {
        throw new ApiError(409, 'Approval request is no longer pending');
      }

      const finalLabel = parsedLabelOverride ?? rec.label;
      const finalTtl = hasTtlOverride ? parsedTtlOverride : rec.requestedTtlSeconds;
      let finalSliding;
      if (hasSlidingOverride) {
        finalSliding = parsedSlidingOverride;
      } else if (finalTtl === null) {
        finalSliding = false;
      } else {
        finalSliding = rec.requestedSliding;
      }
      if (finalTtl === null && finalSliding) {
        throw new ApiError(400, 'Sliding expiry requires a finite validity duration');
      }

      rec.approving = true;
      let issued;
      try {
        issued = await createToken(entityId, finalLabel, finalTtl, {
          sliding: finalSliding,
          approvedBy,
        });
      } finally {
        rec.approving = false;
      }

      const afterNowMs = nowFn();
      if (closed || records.get(requestId) !== rec) {
        throw new ApiError(409, 'Approval request is no longer active');
      }

      const template = typeof getTemplate === 'function' ? getTemplate() : '';
      let filename = null;
      if (rec.file && typeof resolveFilename === 'function') {
        try { filename = resolveFilename(entityId, rec.file) ?? null; } catch { filename = null; }
      }
      const entityName = entity?.label || entity?.name || entityId;
      const templateArgs = {
        template,
        publicUrl,
        entity: { id: entityId, name: entity?.name || entityId, label: entityName },
        file: rec.file,
        folder: rec.folder,
        filename,
      };
      const expiresAt = issued.token.expiresAt ?? null;
      const ttlSeconds = issued.token.ttlSeconds ?? null;
      const sliding = Boolean(issued.token.sliding);
      const instructions = renderApprovedInstructions({
        ...templateArgs,
        secret: issued.secret,
        expiresAt,
        ttlSeconds,
        sliding,
      });

      let pickupExpiresAtMs = afterNowMs + pickupTtlMs;
      if (expiresAt) {
        const tokenExpMs = Date.parse(expiresAt);
        if (Number.isFinite(tokenExpMs) && tokenExpMs < pickupExpiresAtMs) {
          pickupExpiresAtMs = tokenExpMs;
        }
      }

      const pickup = {
        tokenId: issued.token.id,
        secret: issued.secret,
        entityName,
        expiresAt,
        ttlSeconds,
        sliding,
        approvedAtMs: afterNowMs,
        pickupExpiresAtMs,
        instructions,
        templateArgs,
        timer: null,
        timerGen: 0,
      };
      rec.status = 'approved';
      rec.pickup = pickup;
      schedulePickupTimer(rec, pickup, afterNowMs);

      return { token: issued.token };
    },

    denyRequest({ entityId, requestId }) {
      if (closed) throw new ApiError(503, 'Approval service is shutting down');
      const nowMs = nowFn();
      prune(nowMs);

      const rec = records.get(requestId);
      if (!rec || !rec.entityExists || rec.entityId !== entityId) {
        throw new ApiError(404, 'Approval request not found');
      }
      if (rec.status === 'expired') {
        throw new ApiError(410, 'Approval request has expired');
      }
      if (rec.status !== 'pending' || rec.approving) {
        throw new ApiError(409, 'Approval request is no longer pending');
      }
      rec.status = 'denied';
      rec.retentionUntilMs = nowMs + terminalRetentionMs;
      return { status: 'denied', requestId: rec.id };
    },

    syncPickupForToken(tokenId, updatedToken, getTemplate) {
      const nowMs = nowFn();
      for (const rec of records.values()) {
        if (rec.status !== 'approved' || !rec.pickup || rec.pickup.tokenId !== tokenId) continue;
        const pickup = rec.pickup;
        pickup.expiresAt = updatedToken.expiresAt ?? null;
        pickup.ttlSeconds = updatedToken.ttlSeconds ?? null;
        pickup.sliding = Boolean(updatedToken.sliding);
        const template = typeof getTemplate === 'function' ? getTemplate() : pickup.templateArgs.template;
        pickup.templateArgs = { ...pickup.templateArgs, template };
        pickup.instructions = renderApprovedInstructions({
          ...pickup.templateArgs,
          secret: pickup.secret,
          expiresAt: pickup.expiresAt,
          ttlSeconds: pickup.ttlSeconds,
          sliding: pickup.sliding,
        });
        let pickupExpiresAtMs = pickup.approvedAtMs + pickupTtlMs;
        if (pickup.expiresAt) {
          const tokenExpMs = Date.parse(pickup.expiresAt);
          if (Number.isFinite(tokenExpMs) && tokenExpMs < pickupExpiresAtMs) {
            pickupExpiresAtMs = tokenExpMs;
          }
        }
        pickup.pickupExpiresAtMs = pickupExpiresAtMs;
        if (nowMs >= pickup.pickupExpiresAtMs) {
          wipePickup(rec);
          rec.status = 'expired';
          rec.retentionUntilMs = nowMs + terminalRetentionMs;
        } else {
          schedulePickupTimer(rec, pickup, nowMs);
        }
      }
    },

    wipePickupForToken(tokenId) {
      const nowMs = nowFn();
      for (const rec of records.values()) {
        if (rec.status !== 'approved' || !rec.pickup || rec.pickup.tokenId !== tokenId) continue;
        wipePickup(rec);
        rec.status = 'expired';
        rec.retentionUntilMs = nowMs + terminalRetentionMs;
      }
    },

    revokeEntity(entityId) {
      for (const [id, rec] of records) {
        if (rec.entityId !== entityId) continue;
        wipePickup(rec);
        records.delete(id);
      }
    },

    close() {
      closed = true;
      for (const [id, rec] of records) {
        wipePickup(rec);
        records.delete(id);
      }
    },
  };
}
