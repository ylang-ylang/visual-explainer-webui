import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError, entityId as validateEntityId } from './catalog.mjs';
import { generateUserCode, USER_CODE_WORD_COUNT, USER_CODE_WORDS } from './wordlist.mjs';

export { generateUserCode, USER_CODE_WORD_COUNT, USER_CODE_WORDS };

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
export const MAX_TTL_SECONDS = 604800;
export const TTL_PRESETS = Object.freeze([900, 3600, 28800, 86400, 604800]);
export const DEFAULT_SWEEP_INTERVAL_MS = 5000;
export const AGENT_PROMPT_MAX_BYTES = 65536;
const MAX_SERVICE_PROMPT_FOLDERS = 128;

export const AGENT_IDENTITY_HEADERS = Object.freeze([
  'X-Agent-Identity-Kind',
  'X-Agent-Id',
  'X-Agent-Scope',
  'X-Agent-Label',
  'X-Agent-Edit-Url',
  'X-Agent-Notice',
]);

const CREATE_ALLOWED_FIELDS = new Set(['label', 'ttl_seconds', 'sliding', 'file', 'folder']);
const UPDATE_ALLOWED_FIELDS = new Set(['label', 'ttl_seconds', 'sliding']);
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

export function parseStrictTtlSeconds(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TTL_SECONDS) {
    throw new ApiError(400, `ttl_seconds must be an integer between 1 and ${MAX_TTL_SECONDS}`);
  }
  return value;
}

export function parseStrictBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new ApiError(400, `${field} must be a boolean`);
  }
  return value;
}

function hashPollToken(pollToken) {
  return createHash('sha256').update(pollToken).digest();
}

function normalizeOrigin(publicUrl) {
  return new URL(String(publicUrl)).origin;
}

const HEX_UPPER = '0123456789ABCDEF';

// Keeps printable ASCII (0x20..0x7E except '%') readable while percent-encoding
// '%', control characters, and non-ASCII UTF-8 bytes for HTTP/1.1 header safety.
export function encodeHeaderValue(value) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8');
  let needsEncode = false;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c < 0x20 || c > 0x7e || c === 0x25) {
      needsEncode = true;
      break;
    }
  }
  if (!needsEncode) return String(value ?? '');
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c < 0x20 || c > 0x7e || c === 0x25) {
      out += '%' + HEX_UPPER[c >> 4] + HEX_UPPER[c & 0x0f];
    } else {
      out += String.fromCharCode(c);
    }
  }
  return out;
}

// Preserves already-encoded URLs (including '%') while percent-encoding control
// characters and non-ASCII bytes.
export function encodeHeaderUrl(value) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8');
  let needsEncode = false;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c < 0x20 || c > 0x7e) {
      needsEncode = true;
      break;
    }
  }
  if (!needsEncode) return String(value ?? '');
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c < 0x20 || c > 0x7e) {
      out += '%' + HEX_UPPER[c >> 4] + HEX_UPPER[c & 0x0f];
    } else {
      out += String.fromCharCode(c);
    }
  }
  return out;
}

export function buildPendingRequestIdentity({ publicUrl, entityId, requestId, label, status }) {
  if (status === 'pending') {
    const origin = normalizeOrigin(publicUrl);
    const editUrl = `${origin}${entityRoute(entityId)}/agent/requests/${encodeURIComponent(requestId)}`;
    return {
      kind: 'pending_request',
      id: requestId,
      scope: entityId,
      label: label || '',
      edit_url: editUrl,
      notice: 'Verify your pending identity label; PATCH edit_url to update label/ttl_seconds/sliding or DELETE edit_url to withdraw.',
    };
  }
  return {
    kind: 'pending_request',
    id: requestId,
    scope: entityId,
    label: label || '',
    notice: `Request is ${status} and can no longer be edited or cancelled.`,
  };
}

export function buildActiveKeyIdentity({ publicUrl, entityId, tokenId, label }) {
  const origin = normalizeOrigin(publicUrl);
  const editUrl = `${origin}${entityRoute(entityId)}/agent/me`;
  return {
    kind: 'active_key',
    id: tokenId,
    scope: entityId,
    label: label || '',
    edit_url: editUrl,
    notice: 'Verify this active key label matches your identity and current task; PATCH edit_url with {"label":"..."} if your identity or purpose changes.',
  };
}

export function setAgentIdentityHeaders(res, identity) {
  if (!res || !identity) return;
  res.setHeader('X-Agent-Identity-Kind', encodeHeaderValue(identity.kind));
  res.setHeader('X-Agent-Id', encodeHeaderValue(identity.id));
  res.setHeader('X-Agent-Scope', encodeHeaderValue(identity.scope));
  res.setHeader('X-Agent-Label', encodeHeaderValue(identity.label));
  if (identity.edit_url) {
    res.setHeader('X-Agent-Edit-Url', encodeHeaderUrl(identity.edit_url));
  } else {
    res.removeHeader?.('X-Agent-Edit-Url');
  }
  if (identity.notice) {
    res.setHeader('X-Agent-Notice', encodeHeaderValue(identity.notice));
  } else {
    res.removeHeader?.('X-Agent-Notice');
  }
  const existingExpose = res.getHeader?.('Access-Control-Expose-Headers');
  const existingList = typeof existingExpose === 'string'
    ? existingExpose.split(',').map(v => v.trim()).filter(Boolean)
    : Array.isArray(existingExpose)
      ? existingExpose.flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean)
      : [];
  const merged = [...new Set([...existingList, ...AGENT_IDENTITY_HEADERS])];
  res.setHeader('Access-Control-Expose-Headers', merged.join(', '));
}

const AGENT_PROMPT_STEP_APPROVE = '2. Send me ONLY the 5-word user_code and approval_url to approve in Visual Explainer (never share poll_token or bearer token), then follow the returned instructions.';
const AGENT_PROMPT_STEP_PERSIST = '3. For long-lived or sliding tokens, atomically persist the received bearer token to a private 0600 file in your own workspace (e.g. .secrets/, gitignored) so it survives restarts without re-requesting approval.';

function formatShortPromptSteps({ targetLine, requestUrl, payload, optionsHint }) {
  return [
    targetLine,
    `1. Run: curl -sS -X POST ${requestUrl} -H 'Content-Type: application/json' -d ${shellQuote(JSON.stringify(payload))}`,
    `   ${optionsHint}`,
    AGENT_PROMPT_STEP_APPROVE,
    AGENT_PROMPT_STEP_PERSIST,
  ];
}

function sanitizePromptFolderLabel(value, fallback) {
  const cleaned = String(value ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  const truncated = [...cleaned].slice(0, 120).join('').trim();
  return truncated || fallback;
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

  const prompt = formatShortPromptSteps({
    targetLine,
    requestUrl,
    payload,
    optionsHint: 'Set a clear "label" (who you are + task). Optional: "ttl_seconds" (1..604800, e.g. 900/3600/28800/86400/604800, default 3600), "sliding" (true/false, default false).',
  }).join('\n');

  return { prompt, requestUrl };
}

export function buildServiceAgentPrompt({ publicUrl, entities = [], maxBytes = AGENT_PROMPT_MAX_BYTES } = {}) {
  const origin = normalizeOrigin(publicUrl);
  const requestUrlTemplate = `${origin}/api/entities/<folder-id>/agent/requests`;
  const payload = { label: '<agent-name>: <brief-task>' };

  const normalizedEntities = [];
  const seenIds = new Set();
  if (Array.isArray(entities)) {
    for (const raw of entities) {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
      if (!id || seenIds.has(id)) continue;
      try { validateEntityId(id); } catch { continue; }
      seenIds.add(id);
      const label = sanitizePromptFolderLabel(raw?.label || raw?.name, id);
      normalizedEntities.push({ id, label });
    }
  }
  normalizedEntities.sort((a, b) => (
    a.label < b.label ? -1 : a.label > b.label ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ));

  const folderHint = normalizedEntities.length > 0
    ? 'Replace <folder-id> with one of the folder IDs below (or ask me which folder).'
    : 'Ask me for the target <folder-id> in Visual Explainer.';
  const optionsHint = `${folderHint} Set a clear "label" (who you are + task). Optional: "ttl_seconds" (1..604800, e.g. 900/3600/28800/86400/604800, default 3600), "sliding" (true/false, default false), "file" ("rel/path.html") or "folder" ("rel/subpath").`;

  const lines = formatShortPromptSteps({
    targetLine: `Connect to Visual Explainer at ${origin} (no key in chat):`,
    requestUrl: requestUrlTemplate,
    payload,
    optionsHint,
  });

  if (normalizedEntities.length > 0) {
    const headerLines = ['', 'Available folders (<folder-id> — display path):'];
    const baseText = [...lines, ...headerLines].join('\n');
    const budget = Math.max(0, Number.isInteger(maxBytes) ? maxBytes : AGENT_PROMPT_MAX_BYTES);
    let currentBytes = Buffer.byteLength(baseText, 'utf8');
    const folderLines = [];
    const maxCount = Math.min(normalizedEntities.length, MAX_SERVICE_PROMPT_FOLDERS);
    let omitted = 0;

    for (let i = 0; i < normalizedEntities.length; i++) {
      if (folderLines.length >= maxCount) {
        omitted = normalizedEntities.length - i;
        break;
      }
      const entry = normalizedEntities[i];
      const line = `- \`${entry.id}\` — ${entry.label}`;
      const lineBytes = Buffer.byteLength(`\n${line}`, 'utf8');
      const remainingAfter = normalizedEntities.length - (i + 1);
      const overflowReserve = remainingAfter > 0
        ? Buffer.byteLength(`\n... and ${remainingAfter} more folders (check Visual Explainer WebUI for the full list).`, 'utf8')
        : 0;
      if (currentBytes + lineBytes + overflowReserve > budget) {
        omitted = normalizedEntities.length - i;
        break;
      }
      folderLines.push(line);
      currentBytes += lineBytes;
    }

    if (folderLines.length > 0) {
      lines.push(...headerLines, ...folderLines);
      if (omitted > 0) {
        const overflowLine = `... and ${omitted} more folders (check Visual Explainer WebUI for the full list).`;
        if (Buffer.byteLength([...lines, overflowLine].join('\n'), 'utf8') <= budget) {
          lines.push(overflowLine);
        }
      }
    }
  }

  return {
    prompt: lines.join('\n'),
    requestUrlTemplate,
    folderCount: normalizedEntities.length,
  };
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
    '> Security: NEVER echo, print, commit, or paste `VE_KEY` or `poll_token` into chat messages, logs, or git.',
    '> Private local persistence (separate from disclosure): for long-lived or sliding-TTL tokens, you may atomically persist `VE_KEY` to your own private `0600` file (e.g. `.secrets/`, gitignored) for reuse across restarts instead of re-requesting approval.',
    `> Identity inspection & rename: check metadata via \`GET ${base}/agent/me\` or update your label via \`PATCH ${base}/agent/me\` with \`{"label":"<agent-name>: <brief-task>"}\` (every API response also echoes \`X-Agent-*\` headers).`,
    validityLine,
  ].join('\n');

  return `${securityHeader}\n\n${renderedBody}`;
}

function requestPollingInstructions({ entityId, label, userCode, approvalUrl, pollUrl, pollToken }) {
  return [
    `Approval required for Visual Explainer folder "${entityId}" (label: "${label}").`,
    '1. Send the user ONLY this 5-word verification phrase and approval link:',
    `   Verification phrase (user_code): ${userCode}`,
    `   Approval link: ${approvalUrl}`,
    `   Tell the user to open the link and approve phrase ${userCode}.`,
    '   NEVER share poll_token, Authorization headers, or any received bearer token in chat, logs, or git.',
    `2. Poll GET ${pollUrl} every ${POLL_INTERVAL_SECONDS} seconds with header:`,
    `   Authorization: Bearer ${pollToken}`,
    '3. Keep polling while HTTP 200 (status "pending"). Stop on status "approved" or "denied" (HTTP 200), or HTTP 410 ("expired", "cancelled", or "consumed").',
    `4. While pending, you may update your request via PATCH ${pollUrl} (JSON with label/ttl_seconds/sliding) or withdraw it via DELETE ${pollUrl} using the same Authorization: Bearer header.`,
    '5. When "approved", save the one-time response locally (it cannot be retrieved a second time) and follow the returned instructions. For long-lived or sliding tokens, you may atomically persist the bearer token to a private 0600 file in your own workspace (e.g. .secrets/, gitignored) for reuse across restarts.',
  ].join('\n');
}

export function createAgentApprovalStore(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const requestTtlMs = Number.isInteger(options.requestTtlMs) && options.requestTtlMs > 0 ? options.requestTtlMs : REQUEST_TTL_MS;
  const pickupTtlMs = Number.isInteger(options.pickupTtlMs) && options.pickupTtlMs > 0 ? options.pickupTtlMs : PICKUP_TTL_MS;
  const terminalRetentionMs = Number.isInteger(options.terminalRetentionMs) && options.terminalRetentionMs > 0 ? options.terminalRetentionMs : TERMINAL_RETENTION_MS;
  const sweepIntervalMs = Number.isInteger(options.sweepIntervalMs) && options.sweepIntervalMs >= 0
    ? options.sweepIntervalMs
    : DEFAULT_SWEEP_INTERVAL_MS;
  const onRequestCreated = typeof options.onRequestCreated === 'function' ? options.onRequestCreated : null;
  const onRequestUpdated = typeof options.onRequestUpdated === 'function' ? options.onRequestUpdated : null;
  const onRequestCancelled = typeof options.onRequestCancelled === 'function' ? options.onRequestCancelled : null;
  const onRequestExpired = typeof options.onRequestExpired === 'function' ? options.onRequestExpired : null;

  let closed = false;
  let sweepTimer = null;
  const records = new Map();

  function recordSnapshot(rec) {
    return {
      request_id: rec.id,
      user_code: rec.userCode,
      entity_id: rec.entityId,
      label: rec.label,
      requested_ttl_seconds: rec.requestedTtlSeconds,
      requested_sliding: rec.requestedSliding,
      ...(rec.file !== undefined ? { file: rec.file } : {}),
      ...(rec.folder !== undefined ? { folder: rec.folder } : {}),
      created_at: new Date(rec.createdAtMs).toISOString(),
      expires_at: new Date(rec.expiresAtMs).toISOString(),
      approval_url: rec.approvalUrl,
      public_origin: rec.publicOrigin,
    };
  }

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
    const newlyExpiredPending = [];
    for (const [id, rec] of records) {
      if (rec.status === 'pending') {
        if (nowMs >= rec.expiresAtMs) {
          rec.status = 'expired';
          rec.retentionUntilMs = nowMs + terminalRetentionMs;
          terminal.push(rec);
          if (rec.entityExists) {
            newlyExpiredPending.push(recordSnapshot(rec));
          }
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
    if (onRequestExpired && newlyExpiredPending.length) {
      for (const snap of newlyExpiredPending) {
        try { onRequestExpired(snap); } catch {}
      }
    }
  }

  function sweepExpired() {
    if (closed) return;
    prune(nowFn());
  }

  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(sweepExpired, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  function computeRetryAfter(earliestMs, nowMs) {
    if (earliestMs === null) return 30;
    const secs = Math.ceil((earliestMs - nowMs) / 1000);
    return Math.min(60, Math.max(1, secs));
  }

  function authenticatePoll(entityId, requestId, pollToken, nowMs) {
    if (closed || typeof pollToken !== 'string' || !pollToken || typeof requestId !== 'string' || !requestId) {
      throw new ApiError(401, 'Invalid or missing poll token');
    }
    const tokenHash = hashPollToken(pollToken);
    prune(nowMs);
    const rec = records.get(requestId);
    if (!rec || rec.entityId !== entityId || !timingSafeEqual(rec.pollTokenHash, tokenHash)) {
      throw new ApiError(401, 'Invalid or missing poll token');
    }
    return rec;
  }

  async function approveInternal({
    rec,
    overrides = {},
    entity,
    approvedBy,
    createToken,
    getTemplate,
    resolveFilename,
    publicUrl,
  }) {
    if (overrides !== undefined && !isPlainObject(overrides)) {
      throw new ApiError(400, 'Expected a JSON object with optional ttl_seconds, sliding, and label');
    }
    const patch = overrides ?? {};
    rejectUnknownFields(patch, APPROVE_ALLOWED_FIELDS, 'approval overrides');

    const hasTtlOverride = Object.hasOwn(patch, 'ttl_seconds') && patch.ttl_seconds !== undefined;
    const hasSlidingOverride = Object.hasOwn(patch, 'sliding') && patch.sliding !== undefined;
    const hasLabelOverride = Object.hasOwn(patch, 'label') && patch.label !== undefined;

    const parsedTtlOverride = hasTtlOverride ? parseStrictTtlSeconds(patch.ttl_seconds) : undefined;
    const parsedSlidingOverride = hasSlidingOverride ? parseStrictBoolean(patch.sliding, 'sliding') : undefined;
    const parsedLabelOverride = hasLabelOverride ? sanitizeLabel(patch.label, { required: true }) : undefined;

    if (rec.status === 'expired') {
      throw new ApiError(410, 'Approval request has expired');
    }
    if (rec.status !== 'pending' || rec.approving) {
      throw new ApiError(409, 'Approval request is no longer pending');
    }

    const finalLabel = parsedLabelOverride ?? rec.label;
    const finalTtl = hasTtlOverride ? parsedTtlOverride : rec.requestedTtlSeconds;
    const finalSliding = hasSlidingOverride ? parsedSlidingOverride : rec.requestedSliding;

    rec.approving = true;
    let issued;
    try {
      issued = await createToken(rec.entityId, finalLabel, finalTtl, {
        sliding: finalSliding,
        approvedBy,
        requestId: rec.id,
      });
    } finally {
      rec.approving = false;
    }

    const afterNowMs = nowFn();
    if (closed || records.get(rec.id) !== rec) {
      throw new ApiError(409, 'Approval request is no longer active');
    }

    const template = typeof getTemplate === 'function' ? getTemplate() : '';
    let filename = null;
    if (rec.file && typeof resolveFilename === 'function') {
      try { filename = resolveFilename(rec.entityId, rec.file) ?? null; } catch { filename = null; }
    }
    const effectivePublicUrl = publicUrl || rec.publicOrigin;
    const entityName = entity?.label || entity?.name || rec.entityId;
    const templateArgs = {
      template,
      publicUrl: effectivePublicUrl,
      entity: { id: rec.entityId, name: entity?.name || rec.entityId, label: entityName },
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
      label: finalLabel,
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
    rec.label = finalLabel;
    rec.status = 'approved';
    rec.pickup = pickup;
    schedulePickupTimer(rec, pickup, afterNowMs);

    return {
      token: issued.token,
      entityId: rec.entityId,
      requestId: rec.id,
      file: rec.file,
      folder: rec.folder,
    };
  }

  return {
    buildShortPrompt,
    buildServiceAgentPrompt,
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
        ? parseStrictTtlSeconds(body.ttl_seconds)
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

      const rec = {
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
        publicOrigin: origin,
        approvalUrl,
        pollUrl,
        status: 'pending',
        approving: false,
        createdAtMs: nowMs,
        expiresAtMs,
        retentionUntilMs: 0,
        pickup: null,
      };
      records.set(requestId, rec);

      if (isReal && onRequestCreated) {
        try { onRequestCreated(recordSnapshot(rec)); } catch {}
      }

      const agentIdentity = buildPendingRequestIdentity({
        publicUrl: origin,
        entityId,
        requestId,
        label,
        status: 'pending',
      });

      return {
        request_id: requestId,
        user_code: userCode,
        label,
        approval_url: approvalUrl,
        poll_url: pollUrl,
        poll_token: pollToken,
        expires_at: expiresAtIso,
        requested_ttl_seconds: requestedTtlSeconds,
        requested_sliding: requestedSliding,
        poll_interval_seconds: POLL_INTERVAL_SECONDS,
        instructions: requestPollingInstructions({ entityId, label, userCode, approvalUrl, pollUrl, pollToken }),
        agent_identity: agentIdentity,
      };
    },

    pollRequest({ entityId, requestId, pollToken, hasToken, publicUrl }) {
      const nowMs = nowFn();
      const rec = authenticatePoll(entityId, requestId, pollToken, nowMs);
      const origin = publicUrl ? normalizeOrigin(publicUrl) : rec.publicOrigin;

      if (rec.status === 'pending') {
        const agentIdentity = buildPendingRequestIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          requestId: rec.id,
          label: rec.label,
          status: 'pending',
        });
        return {
          httpStatus: 200,
          body: {
            status: 'pending',
            request_id: rec.id,
            user_code: rec.userCode,
            label: rec.label,
            requested_ttl_seconds: rec.requestedTtlSeconds,
            requested_sliding: rec.requestedSliding,
            expires_at: new Date(rec.expiresAtMs).toISOString(),
            poll_interval_seconds: POLL_INTERVAL_SECONDS,
            agent_identity: agentIdentity,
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
          const terminalIdentity = buildPendingRequestIdentity({
            publicUrl: origin,
            entityId: rec.entityId,
            requestId: rec.id,
            label: rec.label,
            status: 'expired',
          });
          return {
            httpStatus: 410,
            body: {
              error: 'Approval request has expired, was cancelled, or was already consumed',
              status: 'expired',
              request_id: rec.id,
              agent_identity: terminalIdentity,
            },
          };
        }
        const activeIdentity = buildActiveKeyIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          tokenId: pickup.tokenId,
          label: pickup.label,
        });
        const payload = {
          status: 'approved',
          request_id: rec.id,
          key_id: pickup.tokenId,
          token_id: pickup.tokenId,
          entity_id: rec.entityId,
          entity_name: pickup.entityName,
          label: pickup.label,
          token: pickup.secret,
          expires_at: pickup.expiresAt,
          ttl_seconds: pickup.ttlSeconds,
          sliding: pickup.sliding,
          instructions: pickup.instructions,
          agent_identity: activeIdentity,
        };
        wipePickup(rec);
        rec.status = 'consumed';
        rec.retentionUntilMs = nowMs + terminalRetentionMs;
        return { httpStatus: 200, body: payload };
      }

      if (rec.status === 'denied') {
        rec.status = 'consumed';
        rec.retentionUntilMs = nowMs + terminalRetentionMs;
        const terminalIdentity = buildPendingRequestIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          requestId: rec.id,
          label: rec.label,
          status: 'denied',
        });
        return {
          httpStatus: 200,
          body: {
            status: 'denied',
            request_id: rec.id,
            agent_identity: terminalIdentity,
          },
        };
      }

      const terminalIdentity = buildPendingRequestIdentity({
        publicUrl: origin,
        entityId: rec.entityId,
        requestId: rec.id,
        label: rec.label,
        status: rec.status,
      });
      return {
        httpStatus: 410,
        body: {
          error: 'Approval request has expired, was cancelled, or was already consumed',
          status: rec.status,
          request_id: rec.id,
          agent_identity: terminalIdentity,
        },
      };
    },

    updateRequest({ entityId, requestId, pollToken, body, hasToken, publicUrl }) {
      const nowMs = nowFn();
      const rec = authenticatePoll(entityId, requestId, pollToken, nowMs);
      const origin = publicUrl ? normalizeOrigin(publicUrl) : rec.publicOrigin;

      if (!isPlainObject(body)) {
        throw new ApiError(400, 'Expected a JSON object with at least one of label, ttl_seconds, or sliding');
      }
      rejectUnknownFields(body, UPDATE_ALLOWED_FIELDS, 'request update');
      const hasLabel = Object.hasOwn(body, 'label');
      const hasTtl = Object.hasOwn(body, 'ttl_seconds');
      const hasSliding = Object.hasOwn(body, 'sliding');
      if (!hasLabel && !hasTtl && !hasSliding) {
        throw new ApiError(400, 'At least one of label, ttl_seconds, or sliding is required');
      }
      const nextLabel = hasLabel ? sanitizeLabel(body.label, { required: true }) : undefined;
      const nextTtl = hasTtl ? parseStrictTtlSeconds(body.ttl_seconds) : undefined;
      const nextSliding = hasSliding ? parseStrictBoolean(body.sliding, 'sliding') : undefined;

      if (rec.status === 'pending') {
        if (nextLabel !== undefined) rec.label = nextLabel;
        if (nextTtl !== undefined) rec.requestedTtlSeconds = nextTtl;
        if (nextSliding !== undefined) rec.requestedSliding = nextSliding;

        if (rec.entityExists && onRequestUpdated) {
          try { onRequestUpdated(recordSnapshot(rec)); } catch {}
        }

        const agentIdentity = buildPendingRequestIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          requestId: rec.id,
          label: rec.label,
          status: 'pending',
        });
        return {
          httpStatus: 200,
          body: {
            status: 'pending',
            request_id: rec.id,
            user_code: rec.userCode,
            label: rec.label,
            requested_ttl_seconds: rec.requestedTtlSeconds,
            requested_sliding: rec.requestedSliding,
            expires_at: new Date(rec.expiresAtMs).toISOString(),
            poll_interval_seconds: POLL_INTERVAL_SECONDS,
            agent_identity: agentIdentity,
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
          const terminalIdentity = buildPendingRequestIdentity({
            publicUrl: origin,
            entityId: rec.entityId,
            requestId: rec.id,
            label: rec.label,
            status: 'expired',
          });
          return {
            httpStatus: 410,
            body: {
              error: 'Approval request has expired, was cancelled, or was already consumed',
              status: 'expired',
              request_id: rec.id,
              agent_identity: terminalIdentity,
            },
          };
        }
        const activeIdentity = buildActiveKeyIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          tokenId: pickup.tokenId,
          label: pickup.label,
        });
        return {
          httpStatus: 409,
          body: {
            error: `Approval request is already approved; poll GET to retrieve the key and update label via PATCH ${entityRoute(rec.entityId)}/agent/me`,
            status: 'approved',
            request_id: rec.id,
            agent_identity: activeIdentity,
          },
        };
      }

      const terminalIdentity = buildPendingRequestIdentity({
        publicUrl: origin,
        entityId: rec.entityId,
        requestId: rec.id,
        label: rec.label,
        status: rec.status,
      });
      return {
        httpStatus: 410,
        body: {
          error: 'Approval request has expired, was cancelled, or was already consumed',
          status: rec.status,
          request_id: rec.id,
          agent_identity: terminalIdentity,
        },
      };
    },

    cancelRequest({ entityId, requestId, pollToken, hasToken, publicUrl }) {
      const nowMs = nowFn();
      const rec = authenticatePoll(entityId, requestId, pollToken, nowMs);
      const origin = publicUrl ? normalizeOrigin(publicUrl) : rec.publicOrigin;

      if (rec.status === 'pending') {
        rec.status = 'cancelled';
        rec.retentionUntilMs = nowMs + terminalRetentionMs;
        if (rec.entityExists && onRequestCancelled) {
          try { onRequestCancelled(recordSnapshot(rec)); } catch {}
        }
        const terminalIdentity = buildPendingRequestIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          requestId: rec.id,
          label: rec.label,
          status: 'cancelled',
        });
        return {
          httpStatus: 200,
          body: {
            status: 'cancelled',
            request_id: rec.id,
            agent_identity: terminalIdentity,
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
          const terminalIdentity = buildPendingRequestIdentity({
            publicUrl: origin,
            entityId: rec.entityId,
            requestId: rec.id,
            label: rec.label,
            status: 'expired',
          });
          return {
            httpStatus: 410,
            body: {
              error: 'Approval request has expired, was cancelled, or was already consumed',
              status: 'expired',
              request_id: rec.id,
              agent_identity: terminalIdentity,
            },
          };
        }
        const activeIdentity = buildActiveKeyIdentity({
          publicUrl: origin,
          entityId: rec.entityId,
          tokenId: pickup.tokenId,
          label: pickup.label,
        });
        return {
          httpStatus: 409,
          body: {
            error: `Approval request is already approved; poll GET to retrieve the key or edit label via PATCH ${entityRoute(rec.entityId)}/agent/me`,
            status: 'approved',
            request_id: rec.id,
            agent_identity: activeIdentity,
          },
        };
      }

      const terminalIdentity = buildPendingRequestIdentity({
        publicUrl: origin,
        entityId: rec.entityId,
        requestId: rec.id,
        label: rec.label,
        status: rec.status,
      });
      return {
        httpStatus: 410,
        body: {
          error: 'Approval request has expired, was cancelled, or was already consumed',
          status: rec.status,
          request_id: rec.id,
          agent_identity: terminalIdentity,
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

    peekPending(requestId) {
      const nowMs = nowFn();
      prune(nowMs);
      const rec = records.get(requestId);
      if (!rec || !rec.entityExists || rec.status !== 'pending') return null;
      return recordSnapshot(rec);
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
      const nowMs = nowFn();
      prune(nowMs);
      const rec = records.get(requestId);
      if (!rec || !rec.entityExists || rec.entityId !== entityId) {
        throw new ApiError(404, 'Approval request not found');
      }
      const approved = await approveInternal({
        rec,
        overrides,
        entity,
        approvedBy,
        createToken,
        getTemplate,
        resolveFilename,
        publicUrl,
      });
      return { token: approved.token };
    },

    async approveRequestById({
      requestId,
      overrides = {},
      resolveEntity,
      approvedBy,
      createToken,
      getTemplate,
      resolveFilename,
      publicUrl,
    }) {
      if (closed) throw new ApiError(503, 'Approval service is shutting down');
      const nowMs = nowFn();
      prune(nowMs);
      const rec = records.get(requestId);
      if (!rec || !rec.entityExists) {
        throw new ApiError(404, 'Approval request not found');
      }
      let entity = null;
      if (typeof resolveEntity === 'function') {
        entity = resolveEntity(rec.entityId);
        if (!entity) {
          throw new ApiError(404, 'Target folder not found');
        }
      }
      return approveInternal({
        rec,
        overrides,
        entity,
        approvedBy,
        createToken,
        getTemplate,
        resolveFilename,
        publicUrl,
      });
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

    denyRequestById({ requestId }) {
      if (closed) throw new ApiError(503, 'Approval service is shutting down');
      const nowMs = nowFn();
      prune(nowMs);

      const rec = records.get(requestId);
      if (!rec || !rec.entityExists) {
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
      return { status: 'denied', requestId: rec.id, entityId: rec.entityId };
    },

    syncPickupForToken(tokenId, updatedToken, getTemplate) {
      const nowMs = nowFn();
      for (const rec of records.values()) {
        if (rec.status !== 'approved' || !rec.pickup || rec.pickup.tokenId !== tokenId) continue;
        const pickup = rec.pickup;
        if (typeof updatedToken.name === 'string' && updatedToken.name) {
          pickup.label = updatedToken.name;
          rec.label = updatedToken.name;
        }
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
      const cancelledPending = [];
      for (const [id, rec] of records) {
        if (rec.entityId !== entityId) continue;
        if (rec.status === 'pending' && rec.entityExists) {
          cancelledPending.push(recordSnapshot(rec));
        }
        wipePickup(rec);
        records.delete(id);
      }
      return cancelledPending;
    },

    sweepExpired,

    close() {
      closed = true;
      if (sweepTimer !== null) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      for (const [id, rec] of records) {
        wipePickup(rec);
        records.delete(id);
      }
    },
  };
}
