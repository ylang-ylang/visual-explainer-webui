import { ApiError } from './catalog.mjs';

export const ALLOWED_EVENT_TYPES = Object.freeze([
  'comment.dispatch',
  'comment.created',
  'comment.replied',
  'comment.reopened',
]);

const allowedEventSet = new Set(ALLOWED_EVENT_TYPES);
const MAX_CLIENT_LENGTH = 64;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 3600;
const DEFAULT_ONCE_TIMEOUT_SEC = 300;
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000;

function parseExpiresAtMs(expiresAt) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return null;
  if (typeof expiresAt === 'number') return Number.isFinite(expiresAt) ? expiresAt : null;
  const ms = Date.parse(String(expiresAt));
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeClientIp(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const first = raw
    .split(',')
    .map(part => part.replace(/\p{Cc}/gu, '').trim())
    .find(Boolean);
  if (!first) return 'unknown';
  const unbracketed = first.startsWith('[') && first.endsWith(']') ? first.slice(1, -1) : first;
  if (!unbracketed) return 'unknown';
  const v4Mapped = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(unbracketed);
  if (v4Mapped) return v4Mapped[1];
  return unbracketed.toLowerCase();
}

function sanitizeClient(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string' || !raw.isWellFormed()) throw new ApiError(400, 'client must be a string');
  const cleaned = raw.replace(/\p{Cc}/gu, '').trim();
  return [...cleaned].slice(0, MAX_CLIENT_LENGTH).join('').trim();
}

function parseEventsFilter(events) {
  if (events === undefined || events === null) return new Set();
  let items;
  if (events instanceof Set || Array.isArray(events)) {
    items = [...events];
  } else if (typeof events === 'string') {
    items = events.split(',').map(item => item.trim()).filter(Boolean);
  } else {
    throw new ApiError(400, 'events must be a Set, array, or comma-separated string');
  }
  const set = new Set();
  for (const item of items) {
    if (typeof item !== 'string') throw new ApiError(400, 'Event type must be a string');
    const name = item.trim();
    if (!allowedEventSet.has(name)) {
      throw new ApiError(400, `Unknown event type: ${name || '(empty)'}`);
    }
    set.add(name);
  }
  return set;
}

function parseTimeoutSec(raw, once) {
  if (raw === undefined || raw === null || raw === '') {
    return once ? DEFAULT_ONCE_TIMEOUT_SEC : 0;
  }
  const value = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isInteger(value)) {
    throw new ApiError(400, `timeoutSec must be an integer between ${MIN_TIMEOUT_SEC} and ${MAX_TIMEOUT_SEC}`);
  }
  if (!once && value === 0) return 0;
  if (value < MIN_TIMEOUT_SEC || value > MAX_TIMEOUT_SEC) {
    throw new ApiError(400, `timeoutSec must be between ${MIN_TIMEOUT_SEC} and ${MAX_TIMEOUT_SEC}`);
  }
  return value;
}

function parseAfter(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw new ApiError(400, 'after must be a non-negative integer event id');
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new ApiError(400, 'after event id is out of range');
  return value;
}

function formatSseEvent(event) {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function matchesScope(subEntityId, targetEntityId, inScope) {
  if (subEntityId === null || subEntityId === undefined) return true;
  if (typeof inScope === 'function') return Boolean(inScope(subEntityId, targetEntityId));
  return subEntityId === targetEntityId;
}

function matchesEvent(sub, event) {
  if (!matchesScope(sub.entityId, event.entityId, sub.inScope)) return false;
  if (sub.filename && event.filename !== sub.filename) return false;
  if (sub.events && sub.events.size > 0 && !sub.events.has(event.type)) return false;
  return true;
}

export function createEventHub({ maxHistory = 200, heartbeatMs = 25000, initialEventId = 0, monotonicTimestampIds = false, workingLeaseMs = 120000 } = {}) {
  const historyLimit = Number.isInteger(maxHistory) && maxHistory >= 0 ? maxHistory : 200;
  const heartbeatIntervalMs = Number.isFinite(heartbeatMs) && heartbeatMs >= 0 ? heartbeatMs : 25000;
  const useTimestampIds = Boolean(monotonicTimestampIds);
  const workingGraceMs = Number.isFinite(workingLeaseMs) && workingLeaseMs >= 0 ? workingLeaseMs : 120000;

  let nextEventId = Number.isSafeInteger(initialEventId) && initialEventId > 0
    ? initialEventId
    : (useTimestampIds ? Date.now() * 1000 : (Number.isSafeInteger(initialEventId) && initialEventId >= 0 ? initialEventId : 0));
  let nextSubId = 0;
  const history = [];
  const subscribers = new Set();
  const workingLeases = new Map();
  const detachHandlers = new WeakMap();

  function pruneWorkingLeases(now = Date.now()) {
    for (const [key, lease] of workingLeases) {
      if (lease.expiresAt <= now || (lease.tokenExpiresAtMs !== null && lease.tokenExpiresAtMs <= now)) {
        workingLeases.delete(key);
      }
    }
  }

  function setWorkingLease({ entityId, filename, ip, client, tokenId, inScope, expiresAt: tokenExpiresAt }) {
    if (workingGraceMs <= 0) return;
    const now = Date.now();
    const tokenExpMs = parseExpiresAtMs(tokenExpiresAt);
    let expiresAt = now + workingGraceMs;
    if (tokenExpMs !== null) expiresAt = Math.min(expiresAt, tokenExpMs);
    if (expiresAt <= now) return;
    const key = `${tokenId || ip}:${entityId ?? '*'}:${filename ?? '*'}`;
    const prev = workingLeases.get(key);
    workingLeases.set(key, {
      entityId,
      filename,
      ip,
      client,
      tokenId,
      inScope,
      tokenExpiresAtMs: tokenExpMs,
      startedAt: prev?.startedAt ?? now,
      expiresAt,
    });
  }

  function clearSupersededWorkingLeases({ tokenId, ip, entityId }) {
    for (const [key, lease] of workingLeases) {
      const sameToken = Boolean(tokenId && lease.tokenId && lease.tokenId === tokenId);
      const sameHostEntity = !tokenId && !lease.tokenId && lease.ip === ip && lease.entityId === entityId;
      if (sameToken || sameHostEntity) {
        workingLeases.delete(key);
      }
    }
  }

  function clearExpiryTimer(sub) {
    if (sub.expiryTimer !== null) {
      clearTimeout(sub.expiryTimer);
      sub.expiryTimer = null;
    }
  }

  function cleanup(sub) {
    subscribers.delete(sub);
    if (sub.timer !== null) {
      clearTimeout(sub.timer);
      sub.timer = null;
    }
    if (sub.heartbeat !== null) {
      clearInterval(sub.heartbeat);
      sub.heartbeat = null;
    }
    clearExpiryTimer(sub);
    const detach = detachHandlers.get(sub);
    if (detach) {
      detachHandlers.delete(sub);
      detach();
    }
  }

  function terminateSubscriber(sub, { statusCode = 401, status = 'key_expired', error = 'Token expired' } = {}) {
    if (!subscribers.has(sub)) return false;
    cleanup(sub);
    try {
      if (sub.res.writableEnded || sub.res.destroyed) return true;
      if (!sub.res.headersSent) {
        sub.res.writeHead(statusCode, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        sub.res.end(JSON.stringify({ error }));
      } else {
        sub.res.write(`event: auth.expired\ndata: ${JSON.stringify({ status, error })}\n\n`);
        sub.res.end();
      }
    } catch {
      // Socket already closed during termination write.
    }
    return true;
  }

  function scheduleExpiry(sub, expiresAt) {
    clearExpiryTimer(sub);
    const ms = parseExpiresAtMs(expiresAt);
    sub.expiresAt = ms === null ? null : new Date(ms).toISOString();
    if (ms === null) return;
    const remaining = ms - Date.now();
    if (remaining <= 0) {
      terminateSubscriber(sub, { statusCode: 401, status: 'key_expired', error: 'Token expired' });
      return;
    }
    const delay = Math.min(remaining, MAX_TIMER_MS);
    sub.expiryTimer = setTimeout(() => {
      sub.expiryTimer = null;
      if (!subscribers.has(sub)) return;
      scheduleExpiry(sub, ms);
    }, delay);
  }

  function attachCleanup(req, res, sub) {
    const onResClose = () => cleanup(sub);
    const onResError = () => cleanup(sub);
    const onReqClose = () => {
      // On Node 16+, GET requests may emit req 'close' once body completes while the response stays open.
      if (!req?.complete || res.writableEnded || res.destroyed || req.socket?.destroyed) {
        cleanup(sub);
      }
    };
    res.on?.('close', onResClose);
    res.on?.('error', onResError);
    req?.on?.('close', onReqClose);
    detachHandlers.set(sub, () => {
      res.off?.('close', onResClose);
      res.off?.('error', onResError);
      req?.off?.('close', onReqClose);
    });
  }

  function sendJsonEvent(res, event) {
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }
    res.end(JSON.stringify(event));
  }

  function emit({ type, entityId = null, filename = null, path = '', payload = {} } = {}) {
    if (typeof type !== 'string' || !type) throw new ApiError(400, 'Event type is required');
    nextEventId = useTimestampIds ? Math.max(nextEventId + 1, Date.now() * 1000) : nextEventId + 1;
    const id = String(nextEventId);
    const timestamp = new Date().toISOString();
    const event = { id, type, timestamp, entityId, filename, path };
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      for (const [key, value] of Object.entries(payload)) {
        if (!(key in event)) event[key] = value;
      }
    }

    if (historyLimit > 0) {
      history.push(event);
      if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
    }

    let deliveredConnections = 0;
    const deliveredIps = new Set();
    const frame = formatSseEvent(event);

    for (const sub of [...subscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        cleanup(sub);
        continue;
      }
      if (!matchesEvent(sub, event)) continue;

      const outEvent = sub.transformEvent ? sub.transformEvent(event) : event;
      if (sub.once) {
        cleanup(sub);
        try {
          sendJsonEvent(sub.res, outEvent);
          deliveredConnections += 1;
          deliveredIps.add(sub.ip);
          setWorkingLease(sub);
        } catch {
          // Socket already closed during write.
        }
      } else {
        try {
          sub.res.write(sub.transformEvent ? formatSseEvent(outEvent) : frame);
          deliveredConnections += 1;
          deliveredIps.add(sub.ip);
        } catch {
          cleanup(sub);
        }
      }
    }

    return { event, deliveredConnections, deliveredHosts: deliveredIps.size };
  }

  function subscribe(req, res, options = {}) {
    const {
      entityId = null,
      filename = null,
      path = '',
      events = null,
      after = null,
      once = false,
      timeoutSec,
      client = '',
      ip,
      inScope = null,
      tokenId = null,
      expiresAt = null,
      transformEvent = null,
    } = options;

    const isOnce = Boolean(once);
    const cleanClient = sanitizeClient(client);
    const eventFilter = parseEventsFilter(events);
    const resolvedTimeoutSec = parseTimeoutSec(timeoutSec, isOnce);
    const rawAfter = (after !== null && after !== undefined && String(after).trim() !== '')
      ? after
      : req?.headers?.['last-event-id'];
    const afterId = parseAfter(rawAfter);
    const scopeFn = typeof inScope === 'function' ? inScope : null;
    const transformFn = typeof transformEvent === 'function' ? transformEvent : null;
    const subEntityId = entityId ?? null;
    const subFilename = filename || null;
    const subPath = typeof path === 'string' ? path : '';
    const resolvedIp = normalizeClientIp(ip !== undefined ? ip : (req?.socket?.remoteAddress ?? ''));
    const subTokenId = tokenId ?? null;
    const expiresAtMs = parseExpiresAtMs(expiresAt);

    if (expiresAtMs !== null && expiresAtMs <= Date.now()) {
      try {
        if (!res.writableEnded && !res.destroyed) {
          if (!res.headersSent) {
            res.writeHead(401, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify({ error: 'Token expired' }));
          } else {
            res.end();
          }
        }
      } catch {
        // Ignore write errors on closing sockets.
      }
      return { id: null, replayed: false, event: null };
    }

    const matcher = {
      entityId: subEntityId,
      filename: subFilename,
      events: eventFilter,
      inScope: scopeFn,
    };

    const replay = afterId !== null
      ? history.filter(ev => Number(ev.id) > afterId && matchesEvent(matcher, ev))
      : [];

    if (isOnce && replay.length > 0) {
      const outEvent = transformFn ? transformFn(replay[0]) : replay[0];
      if (!res.writableEnded && !res.destroyed) {
        sendJsonEvent(res, outEvent);
        setWorkingLease({
          entityId: subEntityId,
          filename: subFilename,
          ip: resolvedIp,
          client: cleanClient,
          tokenId: subTokenId,
          inScope: scopeFn,
          expiresAt: expiresAtMs,
        });
      }
      return { id: null, replayed: true, event: outEvent };
    }

    if (res.writableEnded || res.destroyed) {
      return { id: null, replayed: false, event: null };
    }

    req?.setTimeout?.(0);
    res.setTimeout?.(0);

    const sub = {
      id: `sub_${++nextSubId}`,
      entityId: subEntityId,
      filename: subFilename,
      path: subPath,
      events: eventFilter,
      once: isOnce,
      client: cleanClient,
      ip: resolvedIp,
      connectedAt: new Date().toISOString(),
      inScope: scopeFn,
      transformEvent: transformFn,
      tokenId: subTokenId,
      expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
      res,
      timer: null,
      heartbeat: null,
      expiryTimer: null,
    };

    if (isOnce) {
      clearSupersededWorkingLeases(sub);
      subscribers.add(sub);
      attachCleanup(req, res, sub);
      sub.timer = setTimeout(() => {
        if (!subscribers.has(sub)) return;
        cleanup(sub);
        try {
          if (!res.writableEnded && !res.destroyed && !res.headersSent) {
            res.writeHead(204, { 'Cache-Control': 'no-store' });
            res.end();
          }
        } catch {
          // Ignore write errors on closing sockets.
        }
      }, resolvedTimeoutSec * 1000);
      scheduleExpiry(sub, expiresAtMs);
      return { id: sub.id, replayed: false, event: null };
    }

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      res.write(': connected\n\n');
      for (const ev of replay) {
        res.write(formatSseEvent(transformFn ? transformFn(ev) : ev));
      }
    } catch {
      return { id: null, replayed: false, event: null };
    }

    if (res.writableEnded || res.destroyed) {
      return { id: null, replayed: false, event: null };
    }

    clearSupersededWorkingLeases(sub);
    subscribers.add(sub);
    attachCleanup(req, res, sub);

    if (heartbeatIntervalMs > 0) {
      sub.heartbeat = setInterval(() => {
        if (!subscribers.has(sub) || res.writableEnded || res.destroyed) {
          cleanup(sub);
          return;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          cleanup(sub);
        }
      }, heartbeatIntervalMs);
    }

    if (resolvedTimeoutSec > 0) {
      sub.timer = setTimeout(() => {
        if (!subscribers.has(sub)) return;
        cleanup(sub);
        try {
          if (!res.writableEnded && !res.destroyed) res.end();
        } catch {
          // Ignore write errors on closing sockets.
        }
      }, resolvedTimeoutSec * 1000);
    }

    scheduleExpiry(sub, expiresAtMs);

    return { id: sub.id, replayed: replay.length > 0, event: null };
  }

  function touchWorking({ entityId = null, tokenId = null, ip = null } = {}) {
    const now = Date.now();
    pruneWorkingLeases(now);
    if (workingGraceMs <= 0) return 0;
    const resolvedIp = ip !== undefined && ip !== null && ip !== '' ? normalizeClientIp(ip) : null;
    let touched = 0;
    for (const [key, lease] of workingLeases) {
      const actorMatches = tokenId
        ? lease.tokenId === tokenId
        : (resolvedIp !== null && lease.ip === resolvedIp);
      if (!actorMatches) continue;
      const scopeMatches = entityId === null || entityId === undefined
        || matchesScope(lease.entityId, entityId, lease.inScope);
      if (!scopeMatches) continue;
      let nextExp = now + workingGraceMs;
      if (lease.tokenExpiresAtMs !== null) nextExp = Math.min(nextExp, lease.tokenExpiresAtMs);
      if (nextExp <= now) {
        workingLeases.delete(key);
      } else {
        lease.expiresAt = nextExp;
        touched += 1;
      }
    }
    return touched;
  }

  function hostSummary({ entityId = null, filename = null, inScope = null } = {}) {
    const now = Date.now();
    pruneWorkingLeases(now);

    const matching = [];
    for (const sub of [...subscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        cleanup(sub);
        continue;
      }
      const scopeFn = typeof inScope === 'function' ? inScope : sub.inScope;
      const scopeOk = matchesScope(sub.entityId, entityId, scopeFn);
      const fileOk = !sub.filename || !filename || sub.filename === filename;
      if (scopeOk && fileOk) matching.push(sub);
    }

    const matchingLeases = [];
    for (const lease of workingLeases.values()) {
      const scopeFn = typeof inScope === 'function' ? inScope : lease.inScope;
      const scopeOk = matchesScope(lease.entityId, entityId, scopeFn);
      const fileOk = !lease.filename || !filename || lease.filename === filename;
      if (scopeOk && fileOk) matchingLeases.push(lease);
    }

    const byIp = new Map();
    for (const sub of matching) {
      let entry = byIp.get(sub.ip);
      if (!entry) {
        entry = {
          ip: sub.ip,
          state: 'listening',
          connections: 0,
          clients: new Set(),
          scopes: new Set(),
          tokenIds: new Set(),
          connectedAt: sub.connectedAt,
        };
        byIp.set(sub.ip, entry);
      }
      entry.connections += 1;
      entry.state = 'listening';
      if (sub.client) entry.clients.add(sub.client);
      if (sub.tokenId) entry.tokenIds.add(sub.tokenId);
      entry.scopes.add(sub.filename ? 'file' : 'folder');
      if (sub.connectedAt < entry.connectedAt) entry.connectedAt = sub.connectedAt;
    }

    for (const lease of matchingLeases) {
      const startedIso = new Date(lease.startedAt).toISOString();
      let entry = byIp.get(lease.ip);
      if (!entry) {
        entry = {
          ip: lease.ip,
          state: 'working',
          connections: 0,
          clients: new Set(),
          scopes: new Set(),
          tokenIds: new Set(),
          connectedAt: startedIso,
        };
        byIp.set(lease.ip, entry);
      }
      if (lease.client) entry.clients.add(lease.client);
      if (lease.tokenId) entry.tokenIds.add(lease.tokenId);
      entry.scopes.add(lease.filename ? 'file' : 'folder');
      if (startedIso < entry.connectedAt) entry.connectedAt = startedIso;
    }

    const hosts = [...byIp.values()].map(entry => ({
      ip: entry.ip,
      state: entry.state,
      connections: entry.connections,
      clients: [...entry.clients],
      scopes: [...entry.scopes],
      tokenIds: [...entry.tokenIds],
      connectedAt: entry.connectedAt,
    }));

    const listeningCount = hosts.filter(h => h.state === 'listening').length;
    const workingCount = hosts.filter(h => h.state === 'working').length;

    return {
      hostCount: hosts.length,
      connectionCount: matching.length,
      listeningCount,
      workingCount,
      hosts,
    };
  }

  function tokenActivitySummary() {
    pruneWorkingLeases();
    const summary = {};
    for (const sub of [...subscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        cleanup(sub);
        continue;
      }
      if (!sub.tokenId) continue;
      const entry = summary[sub.tokenId] ?? (summary[sub.tokenId] = { listeningCount: 0, workingCount: 0, state: 'listening' });
      entry.listeningCount += 1;
    }
    for (const lease of workingLeases.values()) {
      if (!lease.tokenId) continue;
      const entry = summary[lease.tokenId] ?? (summary[lease.tokenId] = { listeningCount: 0, workingCount: 0, state: 'working' });
      entry.workingCount += 1;
    }
    for (const entry of Object.values(summary)) {
      entry.state = entry.listeningCount > 0 ? 'listening' : 'working';
    }
    return summary;
  }

  function disconnectByToken(tokenId, reason = 'Token revoked') {
    if (!tokenId) return 0;
    let count = 0;
    for (const [key, lease] of workingLeases) {
      if (lease.tokenId === tokenId) workingLeases.delete(key);
    }
    for (const sub of [...subscribers]) {
      if (sub.tokenId === tokenId) {
        if (terminateSubscriber(sub, { statusCode: 401, status: 'key_expired', error: reason })) {
          count += 1;
        }
      }
    }
    return count;
  }

  function updateTokenExpiry(tokenId, expiresAt) {
    if (!tokenId) return 0;
    const ms = parseExpiresAtMs(expiresAt);
    const now = Date.now();
    for (const [key, lease] of workingLeases) {
      if (lease.tokenId !== tokenId) continue;
      lease.tokenExpiresAtMs = ms;
      if (ms !== null) {
        if (ms <= now) workingLeases.delete(key);
        else lease.expiresAt = Math.min(lease.expiresAt, ms);
      }
    }
    let count = 0;
    for (const sub of [...subscribers]) {
      if (sub.tokenId === tokenId) {
        scheduleExpiry(sub, expiresAt);
        count += 1;
      }
    }
    return count;
  }

  function disconnectByEntity(entityId, reason = 'Folder deleted') {
    if (!entityId) return 0;
    let count = 0;
    for (const [key, lease] of workingLeases) {
      if (lease.entityId === null || lease.entityId === undefined) continue;
      const matches = lease.entityId === entityId || (typeof lease.inScope === 'function' && Boolean(lease.inScope(entityId, lease.entityId)));
      if (matches) workingLeases.delete(key);
    }
    for (const sub of [...subscribers]) {
      if (sub.entityId === null || sub.entityId === undefined) continue;
      const matches = sub.entityId === entityId || (typeof sub.inScope === 'function' && Boolean(sub.inScope(entityId, sub.entityId)));
      if (matches) {
        if (terminateSubscriber(sub, { statusCode: 404, status: 'scope_gone', error: reason })) {
          count += 1;
        }
      }
    }
    return count;
  }

  function closeAll() {
    workingLeases.clear();
    for (const sub of [...subscribers]) {
      cleanup(sub);
      try {
        if (!sub.res.writableEnded && !sub.res.destroyed) {
          if (sub.once && !sub.res.headersSent) {
            sub.res.writeHead(204, { 'Cache-Control': 'no-store' });
          }
          sub.res.end();
        }
      } catch {
        // Ignore errors during graceful shutdown.
      }
    }
  }

  return { emit, subscribe, hostSummary, touchWorking, tokenActivitySummary, disconnectByToken, updateTokenExpiry, disconnectByEntity, closeAll };
}
