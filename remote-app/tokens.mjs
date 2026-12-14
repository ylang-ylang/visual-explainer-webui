import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, entityName } from './catalog.mjs';

const MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_APPROVED_BY_CHARS = 80;
const DEFAULT_SWEEP_INTERVAL_MS = 5000;
const DEFAULT_HUB_UPDATE_MIN_ADVANCE_MS = 60_000;
const REQUIRED_ENTRY_KEYS = ['createdAt', 'entityId', 'hash', 'id', 'name'];
const ALLOWED_ENTRY_KEYS = new Set([
  ...REQUIRED_ENTRY_KEYS,
  'expiresAt',
  'ttlSeconds',
  'sliding',
  'approvedBy',
  'requestId',
]);

const digest = secret => createHash('sha256').update(secret).digest('hex');
const isIsoTimestamp = value =>
  typeof value === 'string' &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function validateTtlSeconds(expiresIn, maxTtlSeconds = MAX_TTL_SECONDS) {
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > maxTtlSeconds) {
    throw new ApiError(400, `expiresIn must be null (no expiry) or 1–${maxTtlSeconds} seconds`);
  }
  return expiresIn;
}

function validateApprovedBy(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || /\p{Cc}/u.test(value)) {
    throw new ApiError(400, 'approvedBy must be a non-empty string up to 80 characters');
  }
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > MAX_APPROVED_BY_CHARS) {
    throw new ApiError(400, 'approvedBy must be a non-empty string up to 80 characters');
  }
  return trimmed;
}

function isValidPersistedApprovedBy(value) {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !/\p{Cc}/u.test(value) &&
    value.trim() === value &&
    value.length > 0 &&
    [...value].length <= MAX_APPROVED_BY_CHARS
  );
}

function validateRequestId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value)) {
    throw new ApiError(400, 'requestId must be a 32-character lowercase hex string');
  }
  return value;
}

const active = (entry, nowMs) => entry.expiresAt === undefined || nowMs < Date.parse(entry.expiresAt);

// Mutations are serialized by the catalog queue, including entity deletion;
// an internal write queue also protects against concurrent sliding-renewal flushes.
export async function createTokens(outputDir, catalog, options = {}) {
  const onExpiryUpdated = typeof options.onExpiryUpdated === 'function' ? options.onExpiryUpdated : null;
  const onSlidingGrantUpdated = typeof options.onSlidingGrantUpdated === 'function' ? options.onSlidingGrantUpdated : null;
  const onGrantExpired = typeof options.onGrantExpired === 'function' ? options.onGrantExpired : null;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const sweepIntervalMs = Number.isInteger(options.sweepIntervalMs) && options.sweepIntervalMs >= 0
    ? options.sweepIntervalMs
    : DEFAULT_SWEEP_INTERVAL_MS;
  const hubUpdateMinAdvanceMs = Number.isInteger(options.hubUpdateMinAdvanceMs) && options.hubUpdateMinAdvanceMs >= 0
    ? options.hubUpdateMinAdvanceMs
    : DEFAULT_HUB_UPDATE_MIN_ADVANCE_MS;

  const path = join(outputDir, '.tokens.json');
  let entries = [];
  const stats = new Map();
  const notifiedExpiryMs = new Map();
  const expiredNotifiedIds = new Set();

  const status = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (status) {
    if (!status.isFile() || status.isSymbolicLink()) throw new Error('Token registry must be a regular private file');
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (data?.version !== 1 || Object.keys(data).sort().join(',') !== 'tokens,version' || !Array.isArray(data.tokens)) {
      throw new Error('Malformed token registry');
    }
    const ids = new Set();
    for (const entry of data.tokens) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Malformed token registry');
      const keys = Object.keys(entry);
      if (keys.some(key => !ALLOWED_ENTRY_KEYS.has(key)) ||
          REQUIRED_ENTRY_KEYS.some(key => !Object.hasOwn(entry, key)) ||
          typeof entry.id !== 'string' || !/^[0-9a-f-]{36}$/.test(entry.id) || ids.has(entry.id) ||
          typeof entry.hash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.hash) ||
          entityName(entry.name) !== entry.name || !Number.isFinite(Date.parse(entry.createdAt)) ||
          (Object.hasOwn(entry, 'expiresAt') && !isIsoTimestamp(entry.expiresAt)) ||
          (Object.hasOwn(entry, 'ttlSeconds') && (!Number.isInteger(entry.ttlSeconds) || entry.ttlSeconds < 1 || entry.ttlSeconds > MAX_TTL_SECONDS)) ||
          (Object.hasOwn(entry, 'sliding') && (entry.sliding !== true || !Object.hasOwn(entry, 'expiresAt') || !Object.hasOwn(entry, 'ttlSeconds'))) ||
          (Object.hasOwn(entry, 'approvedBy') && !isValidPersistedApprovedBy(entry.approvedBy)) ||
          (Object.hasOwn(entry, 'requestId') && (typeof entry.requestId !== 'string' || !/^[0-9a-f]{32}$/.test(entry.requestId)))) {
        throw new Error('Malformed token registry');
      }
      catalog.entity(entry.entityId);
      ids.add(entry.id);
    }
    entries = data.tokens;
    const startupNowMs = nowFn();
    for (const entry of entries) {
      if (entry.expiresAt !== undefined) {
        const expMs = Date.parse(entry.expiresAt);
        if (startupNowMs >= expMs) {
          expiredNotifiedIds.add(entry.id);
        } else {
          notifiedExpiryMs.set(entry.id, expMs);
        }
      }
    }
    await chmod(path, 0o600);
  }

  let writeQueue = Promise.resolve();
  let flushPending = false;
  let sweepTimer = null;

  async function writeFileAtomic(snapshot) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, tokens: snapshot }) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true }).catch(() => console.error('Token registry temporary cleanup failed'));
    }
  }

  function enqueueMutation(computeNext) {
    const run = writeQueue.then(async () => {
      const next = computeNext();
      if (next === null) return null;
      await writeFileAtomic(next);
      entries = next;
      return next;
    });
    writeQueue = run.catch(() => {});
    return run;
  }

  function scheduleSlidingFlush() {
    if (flushPending) return;
    flushPending = true;
    const run = writeQueue.then(async () => {
      flushPending = false;
      await writeFileAtomic(entries);
    });
    writeQueue = run.catch(error => {
      flushPending = false;
      console.error('Token sliding expiry persistence failed:', error?.message || error);
    });
  }

  function metadata(entry) {
    const stat = stats.get(entry.id);
    return {
      id: entry.id,
      name: entry.name,
      createdAt: entry.createdAt,
      ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
      ttlSeconds: entry.ttlSeconds ?? null,
      sliding: entry.sliding === true,
      ...(entry.approvedBy === undefined ? {} : { approvedBy: entry.approvedBy }),
      ...(entry.requestId === undefined ? {} : { requestId: entry.requestId }),
      accessCount: stat?.accessCount ?? 0,
      lastUsedAt: stat?.lastUsedAt ?? null,
    };
  }

  function metadataWithEntity(entry) {
    return { ...metadata(entry), entityId: entry.entityId };
  }

  function notifyIfExpired(entry, nowMs) {
    if (!entry || entry.expiresAt === undefined) return false;
    const expMs = Date.parse(entry.expiresAt);
    if (nowMs < expMs) return false;
    if (expiredNotifiedIds.has(entry.id)) return true;
    expiredNotifiedIds.add(entry.id);
    notifiedExpiryMs.delete(entry.id);
    if (onGrantExpired) {
      try { onGrantExpired(metadataWithEntity(entry)); } catch {}
    }
    return true;
  }

  function sweepExpired() {
    const nowMs = nowFn();
    for (const entry of entries) {
      notifyIfExpired(entry, nowMs);
    }
  }

  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(sweepExpired, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  function findBySecret(secret) {
    if (typeof secret !== 'string' || !secret) return null;
    const hash = Buffer.from(digest(secret), 'hex');
    return entries.find(item => timingSafeEqual(hash, Buffer.from(item.hash, 'hex'))) ?? null;
  }

  async function applyExpiryUpdate(findEntry, expiresIn, opts = {}, includeEntityId = false) {
    const hasSliding = opts && typeof opts === 'object' && opts.sliding !== undefined;
    if (hasSliding && typeof opts.sliding !== 'boolean') {
      throw new ApiError(400, 'sliding must be a boolean');
    }
    if (expiresIn === undefined && !hasSliding) {
      throw new ApiError(400, 'expiresIn or sliding is required');
    }
    const maxTtl = Number.isInteger(opts?.maxTtlSeconds) && opts.maxTtlSeconds >= 1
      ? opts.maxTtlSeconds
      : MAX_TTL_SECONDS;
    const allowNull = opts?.allowNull !== false;
    let updatedEntry = null;
    await enqueueMutation(() => {
      const nowMs = nowFn();
      const entry = findEntry();
      if (!entry) throw new ApiError(404, 'Token not found');
      if (!active(entry, nowMs)) {
        notifyIfExpired(entry, nowMs);
        throw new ApiError(409, 'Token has expired; create a new key');
      }

      const { expiresAt: _oldExp, ttlSeconds: _oldTtl, sliding: _oldSliding, ...base } = entry;

      if (expiresIn === null) {
        if (!allowNull) {
          throw new ApiError(400, `ttl_seconds must be an integer between 1 and ${maxTtl}`);
        }
        if (hasSliding && opts.sliding === true) {
          throw new ApiError(400, 'Sliding expiry requires a finite validity duration');
        }
        updatedEntry = { ...base };
      } else if (expiresIn !== undefined) {
        const ttl = validateTtlSeconds(expiresIn, maxTtl);
        const nextSliding = hasSliding ? opts.sliding : entry.sliding === true;
        updatedEntry = {
          ...base,
          expiresAt: new Date(nowMs + ttl * 1000).toISOString(),
          ttlSeconds: ttl,
          ...(nextSliding ? { sliding: true } : {}),
        };
      } else {
        // Only sliding was modified
        const nextSliding = opts.sliding;
        if (nextSliding) {
          if (entry.expiresAt === undefined || !Number.isInteger(entry.ttlSeconds) || entry.ttlSeconds < 1) {
            throw new ApiError(400, 'Sliding expiry requires a finite validity duration');
          }
          updatedEntry = {
            ...base,
            expiresAt: entry.expiresAt,
            ttlSeconds: entry.ttlSeconds,
            sliding: true,
          };
        } else {
          updatedEntry = {
            ...base,
            ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
            ...(entry.ttlSeconds === undefined ? {} : { ttlSeconds: entry.ttlSeconds }),
          };
        }
      }
      return entries.map(value => (value === entry ? updatedEntry : value));
    });
    if (updatedEntry.expiresAt !== undefined) {
      notifiedExpiryMs.set(updatedEntry.id, Date.parse(updatedEntry.expiresAt));
    } else {
      notifiedExpiryMs.delete(updatedEntry.id);
    }
    return { token: includeEntityId ? metadataWithEntity(updatedEntry) : metadata(updatedEntry) };
  }

  async function setExpiry(entityId, id, expiresIn, opts = {}) {
    catalog.entity(entityId);
    return applyExpiryUpdate(
      () => entries.find(item => item.entityId === entityId && item.id === id),
      expiresIn,
      opts,
      false,
    );
  }

  async function setExpiryById(id, expiresIn, opts = {}) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
      throw new ApiError(404, 'Token not found');
    }
    return applyExpiryUpdate(
      () => {
        const found = entries.find(item => item.id === id);
        if (!found || !catalog.entities().some(entity => entity.id === found.entityId)) return null;
        return found;
      },
      expiresIn,
      opts,
      true,
    );
  }

  async function setLabelById(id, label, { entityId } = {}) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
      throw new ApiError(404, 'Token not found');
    }
    const cleanName = entityName(label);
    let updatedEntry = null;
    await enqueueMutation(() => {
      const nowMs = nowFn();
      const entry = entries.find(item => item.id === id);
      if (!entry || !catalog.entities().some(entity => entity.id === entry.entityId)) {
        throw new ApiError(404, 'Token not found');
      }
      if (entityId !== undefined && entry.entityId !== entityId) {
        throw new ApiError(403, 'Entity-scoped access only');
      }
      if (!active(entry, nowMs)) {
        notifyIfExpired(entry, nowMs);
        throw new ApiError(409, 'Token has expired; create a new key');
      }
      updatedEntry = { ...entry, name: cleanName };
      return entries.map(value => (value === entry ? updatedEntry : value));
    });
    return { token: metadataWithEntity(updatedEntry) };
  }

  return {
    authenticate(secret) {
      const entry = findBySecret(secret);
      if (!entry) return null;
      const nowMs = nowFn();
      if (!active(entry, nowMs)) {
        notifyIfExpired(entry, nowMs);
        return null;
      }
      if (!catalog.entities().some(entity => entity.id === entry.entityId)) {
        return null;
      }

      const stat = stats.get(entry.id) ?? { accessCount: 0, lastUsedAt: null };
      stat.accessCount += 1;
      stat.lastUsedAt = new Date(nowMs).toISOString();
      stats.set(entry.id, stat);

      if (entry.sliding === true && Number.isInteger(entry.ttlSeconds) && entry.ttlSeconds > 0 && entry.expiresAt !== undefined) {
        const currentExpiresAtMs = Date.parse(entry.expiresAt);
        const newExpiresAtMs = nowMs + entry.ttlSeconds * 1000;
        const minAdvanceMs = Math.min(Math.floor(entry.ttlSeconds * 1000 / 4), 5000);
        if (newExpiresAtMs - currentExpiresAtMs >= minAdvanceMs) {
          entry.expiresAt = new Date(newExpiresAtMs).toISOString();
          scheduleSlidingFlush();
          if (onExpiryUpdated) {
            try { onExpiryUpdated(entry.id, entry.expiresAt); } catch {}
          }
          const lastHubNotified = notifiedExpiryMs.get(entry.id) ?? currentExpiresAtMs;
          if (newExpiresAtMs - lastHubNotified >= hubUpdateMinAdvanceMs) {
            notifiedExpiryMs.set(entry.id, newExpiresAtMs);
            if (onSlidingGrantUpdated) {
              try { onSlidingGrantUpdated(metadataWithEntity(entry)); } catch {}
            }
          }
        }
      }

      return {
        role: 'agent',
        entityId: entry.entityId,
        tokenId: entry.id,
        name: entry.name,
        expiresAt: entry.expiresAt ?? null,
      };
    },
    inspect(secret) {
      const entry = findBySecret(secret);
      if (!entry) return null;
      const nowMs = nowFn();
      if (!active(entry, nowMs)) {
        notifyIfExpired(entry, nowMs);
        return null;
      }
      if (!catalog.entities().some(entity => entity.id === entry.entityId)) {
        return null;
      }
      return {
        role: 'agent',
        entityId: entry.entityId,
        tokenId: entry.id,
        name: entry.name,
        expiresAt: entry.expiresAt ?? null,
        ttlSeconds: entry.ttlSeconds ?? null,
        sliding: entry.sliding === true,
        token: metadataWithEntity(entry),
      };
    },
    getById(tokenId) {
      if (typeof tokenId !== 'string' || !/^[0-9a-f-]{36}$/.test(tokenId)) return null;
      const entry = entries.find(item => item.id === tokenId);
      if (!entry || !catalog.entities().some(entity => entity.id === entry.entityId)) return null;
      const nowMs = nowFn();
      const isActive = active(entry, nowMs);
      if (!isActive) notifyIfExpired(entry, nowMs);
      return { ...metadataWithEntity(entry), active: isActive };
    },
    resolveById(tokenId) {
      if (typeof tokenId !== 'string' || !/^[0-9a-f-]{36}$/.test(tokenId)) {
        return { status: 'not_found' };
      }
      const entry = entries.find(item => item.id === tokenId);
      if (!entry || !catalog.entities().some(entity => entity.id === entry.entityId)) {
        return { status: 'not_found' };
      }
      const nowMs = nowFn();
      const token = metadataWithEntity(entry);
      if (!active(entry, nowMs)) {
        notifyIfExpired(entry, nowMs);
        return { status: 'expired', token };
      }
      return { status: 'ok', token };
    },
    list(entityId) {
      catalog.entity(entityId);
      return entries.filter(entry => entry.entityId === entityId).map(metadata);
    },
    listActive() {
      const nowMs = nowFn();
      const validEntities = new Set(catalog.entities().map(entity => entity.id));
      return entries
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => validEntities.has(entry.entityId) && active(entry, nowMs))
        .sort((a, b) => {
          const diff = Date.parse(b.entry.createdAt) - Date.parse(a.entry.createdAt);
          return diff !== 0 ? diff : b.index - a.index;
        })
        .map(({ entry }) => metadataWithEntity(entry));
    },
    listAll() {
      const nowMs = nowFn();
      return entries
        .map((entry, index) => ({
          index,
          item: {
            ...metadata(entry),
            entityId: entry.entityId,
            active: active(entry, nowMs),
          },
        }))
        .sort((a, b) => {
          if (a.item.active !== b.item.active) return a.item.active ? -1 : 1;
          const diff = Date.parse(b.item.createdAt) - Date.parse(a.item.createdAt);
          return diff !== 0 ? diff : b.index - a.index;
        })
        .map(({ item }) => item);
    },
    async create(entityId, name, expiresIn, opts = {}) {
      catalog.entity(entityId);
      const sliding = opts?.sliding === undefined ? false : opts.sliding;
      if (typeof sliding !== 'boolean') {
        throw new ApiError(400, 'sliding must be a boolean');
      }
      let approvedBy;
      if (opts?.approvedBy !== undefined && opts?.approvedBy !== null) {
        approvedBy = validateApprovedBy(opts.approvedBy);
      }
      let requestId;
      if (opts?.requestId !== undefined && opts?.requestId !== null) {
        requestId = validateRequestId(opts.requestId);
      }
      const hasFiniteExpiry = expiresIn !== undefined && expiresIn !== null;
      if (!hasFiniteExpiry && sliding) {
        throw new ApiError(400, 'Sliding expiry requires a finite validity duration');
      }
      const ttl = hasFiniteExpiry ? validateTtlSeconds(expiresIn) : null;

      const id = randomUUID();
      const resolvedName = name === undefined ? `API ${id.slice(0, 8)}` : entityName(name);
      const secret = `ve_${randomBytes(32).toString('base64url')}`;
      let createdEntry = null;
      await enqueueMutation(() => {
        const nowMs = nowFn();
        createdEntry = {
          id,
          entityId,
          name: resolvedName,
          createdAt: new Date(nowMs).toISOString(),
          hash: digest(secret),
          ...(ttl !== null ? {
            expiresAt: new Date(nowMs + ttl * 1000).toISOString(),
            ttlSeconds: ttl,
          } : {}),
          ...(sliding ? { sliding: true } : {}),
          ...(approvedBy !== undefined ? { approvedBy } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
        };
        return [...entries, createdEntry];
      });
      if (createdEntry.expiresAt !== undefined) {
        notifiedExpiryMs.set(createdEntry.id, Date.parse(createdEntry.expiresAt));
      }
      return { token: metadata(createdEntry), secret };
    },
    setExpiry,
    setExpiryById,
    setLabelById,
    update(entityId, id, patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new ApiError(400, 'Expected a JSON object');
      }
      return setExpiry(entityId, id, patch.expiresIn, Object.hasOwn(patch, 'sliding') ? { sliding: patch.sliding } : {});
    },
    async revoke(entityId, id) {
      catalog.entity(entityId);
      let removedMeta = null;
      await enqueueMutation(() => {
        const nowMs = nowFn();
        const target = entries.find(entry => entry.entityId === entityId && entry.id === id);
        if (!target) {
          throw new ApiError(404, 'Token not found');
        }
        removedMeta = { ...metadataWithEntity(target), active: active(target, nowMs) };
        return entries.filter(entry => entry !== target);
      });
      stats.delete(id);
      notifiedExpiryMs.delete(id);
      expiredNotifiedIds.delete(id);
      return removedMeta;
    },
    async revokeById(id) {
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
        return null;
      }
      let removedMeta = null;
      await enqueueMutation(() => {
        const nowMs = nowFn();
        const target = entries.find(entry => entry.id === id);
        if (!target) return null;
        removedMeta = { ...metadataWithEntity(target), active: active(target, nowMs) };
        return entries.filter(entry => entry !== target);
      });
      if (removedMeta) {
        stats.delete(id);
        notifiedExpiryMs.delete(id);
        expiredNotifiedIds.delete(id);
      }
      return removedMeta;
    },
    async revokeEntity(entityId) {
      let removedIds = [];
      let removedActive = [];
      await enqueueMutation(() => {
        const nowMs = nowFn();
        const removed = entries.filter(entry => entry.entityId === entityId);
        if (!removed.length) return null;
        removedIds = removed.map(entry => entry.id);
        removedActive = removed.filter(entry => active(entry, nowMs)).map(metadataWithEntity);
        return entries.filter(entry => entry.entityId !== entityId);
      });
      for (const id of removedIds) {
        stats.delete(id);
        notifiedExpiryMs.delete(id);
        expiredNotifiedIds.delete(id);
      }
      return removedActive;
    },
    sweepExpired,
    flush() {
      return writeQueue;
    },
    close() {
      if (sweepTimer !== null) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
    },
  };
}
