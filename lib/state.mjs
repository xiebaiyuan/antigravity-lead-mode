import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SIDECAR_ID = 'antigravity-lead-mode/lead_panel';
export const SIDECAR_VIEW_PATH = '/';
export const SIDECAR_PANEL_TITLE = 'Lead 看板';
export const SIDECAR_OPEN_PANEL_LINK = `[打开 ${SIDECAR_PANEL_TITLE}](sidecar://${SIDECAR_ID}${SIDECAR_VIEW_PATH})`;

const UNRESOLVED_PLACEHOLDER_RE = /\$\{[A-Z0-9_]+\}/;
const DEFAULT_LOCK_STALE_MS = 15000;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_INITIAL_WAIT_MS = 10;
const DEFAULT_LOCK_MAX_WAIT_MS = 100;
const DEFAULT_TTL_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const RENAME_MAX_RETRIES = 5;
const UNLINK_MAX_RETRIES = 5;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function syncSleep(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function unlinkWithRetry(filePath) {
  for (let attempt = 0; attempt <= UNLINK_MAX_RETRIES; attempt += 1) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      if (
        attempt < UNLINK_MAX_RETRIES &&
        err &&
        (err.code === 'EPERM' || err.code === 'EBUSY')
      ) {
        syncSleep(20 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Resolve persistent plugin data directory.
 * Priority:
 *   1. env.LEAD_MODE_DATA_DIR
 *   2. env.PLUGIN_DATA (ignoring literal "${PLUGIN_DATA}")
 *   3. ~/.gemini/config/plugin-data/antigravity-lead-mode
 */
export function resolveDataDir(env = process.env) {
  const candidates = [env?.LEAD_MODE_DATA_DIR, env?.PLUGIN_DATA];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (UNRESOLVED_PLACEHOLDER_RE.test(trimmed)) continue;
    return path.resolve(trimmed);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-lead-mode');
}

export function hashConversationId(conversationId) {
  return crypto.createHash('sha256').update(String(conversationId)).digest('hex');
}

export function sanitizeEffort(effort) {
  if (typeof effort !== 'string') return 'default';
  const cleaned = effort
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/\.\.+/g, '-')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'default';
}

export function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === 'ESRCH');
  }
}

/**
 * Zero-dependency synchronous cross-process file lock.
 * Acquires `${targetPath}.lock` atomically via `openSync(..., 'wx')`,
 * detects stale/dead-PID locks, backs off with Atomics.wait, and guarantees release.
 */
export function withFileLock(targetPath, fn, opts = {}) {
  const staleMs =
    typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs >= 0
      ? opts.staleMs
      : DEFAULT_LOCK_STALE_MS;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0
      ? opts.timeoutMs
      : DEFAULT_LOCK_TIMEOUT_MS;
  const initialWaitMs =
    typeof opts.initialWaitMs === 'number' && Number.isFinite(opts.initialWaitMs) && opts.initialWaitMs > 0
      ? opts.initialWaitMs
      : DEFAULT_LOCK_INITIAL_WAIT_MS;
  const maxWaitMs =
    typeof opts.maxWaitMs === 'number' && Number.isFinite(opts.maxWaitMs) && opts.maxWaitMs > 0
      ? opts.maxWaitMs
      : DEFAULT_LOCK_MAX_WAIT_MS;

  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let waitMs = initialWaitMs;
  let lockCreatedAt = null;
  let lockToken = null;

  while (true) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx');
      lockCreatedAt = new Date().toISOString();
      lockToken = crypto.randomBytes(4).toString('hex');
      const payload = `${JSON.stringify({ pid: process.pid, token: lockToken, createdAt: lockCreatedAt })}\n`;
      fs.writeSync(fd, payload, 0, 'utf8');
      fs.closeSync(fd);
      fd = null;
      break;
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
        try {
          unlinkWithRetry(lockPath);
        } catch {
          // ignore cleanup error
        }
        throw err;
      }

      const isRetryableLockErr =
        err &&
        (err.code === 'EEXIST' ||
          err.code === 'EPERM' ||
          err.code === 'EBUSY' ||
          err.code === 'EACCES');
      if (!isRetryableLockErr) {
        throw err;
      }

      // Inspect existing lock for staleness (age or dead PID) when EEXIST
      let reclaimedStale = false;
      if (err.code === 'EEXIST') {
        try {
          const stat = fs.statSync(lockPath);
          const ageMs = Date.now() - stat.mtimeMs;
          const lockInfo = readJsonSafe(lockPath, null);
          const expired = ageMs > staleMs;
          const deadPid = lockInfo ? isPidDead(lockInfo.pid) : false;

          if (expired || deadPid) {
            // Re-verify mtime before unlinking to reduce TOCTOU risk
            try {
              const verifyStat = fs.statSync(lockPath);
              if (verifyStat.mtimeMs === stat.mtimeMs) {
                fs.unlinkSync(lockPath);
                reclaimedStale = true;
              }
            } catch (unlinkErr) {
              if (unlinkErr && unlinkErr.code === 'ENOENT') {
                reclaimedStale = true;
              }
            }
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            // Lock disappeared right as we checked; retry immediately
            reclaimedStale = true;
          }
        }
      }

      if (reclaimedStale) {
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for file lock: ${lockPath}`);
      }
      syncSleep(Math.min(waitMs, remaining));
      waitMs = Math.min(maxWaitMs, waitMs * 2);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const current = readJsonSafe(lockPath, null);
      if (current && current.pid === process.pid && current.token === lockToken) {
        unlinkWithRetry(lockPath);
      }
    } catch {
      // ignore ENOENT or cleanup error
    }
  }
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    let lastRenameErr = null;
    for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastRenameErr = null;
        break;
      } catch (renameErr) {
        lastRenameErr = renameErr;
        if (
          attempt < RENAME_MAX_RETRIES &&
          renameErr &&
          (renameErr.code === 'EPERM' || renameErr.code === 'EBUSY')
        ) {
          syncSleep(20 * (attempt + 1));
          continue;
        }
        throw renameErr;
      }
    }
    if (lastRenameErr) throw lastRenameErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function getSessionStatePath(conversationId, dataDir = resolveDataDir()) {
  return path.join(dataDir, 'sessions', `${hashConversationId(conversationId)}.json`);
}

export function getLatestActivePath(dataDir = resolveDataDir()) {
  return path.join(dataDir, 'active-latest.json');
}

export function getSidecarPanelStatusPath(dataDir = resolveDataDir()) {
  return path.join(dataDir, 'sidecar-panel.json');
}

export function writeSidecarPanelStatus(info = {}, dataDir = resolveDataDir()) {
  const safeInfo = info && typeof info === 'object' ? info : {};
  const sidecarId =
    typeof safeInfo.sidecarId === 'string' && safeInfo.sidecarId.trim()
      ? safeInfo.sidecarId.trim()
      : SIDECAR_ID;
  const viewPath =
    typeof safeInfo.viewPath === 'string' && safeInfo.viewPath.trim()
      ? safeInfo.viewPath.trim()
      : SIDECAR_VIEW_PATH;
  const title =
    typeof safeInfo.title === 'string' && safeInfo.title.trim()
      ? safeInfo.title.trim()
      : SIDECAR_PANEL_TITLE;
  const link =
    typeof safeInfo.link === 'string' && safeInfo.link.trim()
      ? safeInfo.link.trim()
      : `[打开 ${title}](sidecar://${sidecarId}${viewPath})`;
  const pid = Number.isInteger(safeInfo.pid) && safeInfo.pid > 0 ? safeInfo.pid : process.pid;
  const port = Number.isInteger(safeInfo.port) && safeInfo.port > 0 ? safeInfo.port : null;
  const startedAt =
    typeof safeInfo.startedAt === 'string' && safeInfo.startedAt.trim()
      ? safeInfo.startedAt.trim()
      : new Date().toISOString();

  const record = {
    sidecarId,
    viewPath,
    title,
    link,
    pid,
    port,
    startedAt,
  };
  atomicWriteJson(getSidecarPanelStatusPath(dataDir), record);
  return record;
}

export function clearSidecarPanelStatus(pid = process.pid, dataDir = resolveDataDir()) {
  const filePath = getSidecarPanelStatusPath(dataDir);
  if (!fs.existsSync(filePath)) return false;

  if (pid !== null) {
    const current = readJsonSafe(filePath, null);
    if (!current || typeof current !== 'object' || current.pid !== pid) {
      return false;
    }
  }

  try {
    unlinkWithRetry(filePath);
    return true;
  } catch {
    return false;
  }
}

export function readRunningSidecarPanel(dataDir = resolveDataDir(), { isPidAlive } = {}) {
  const record = readJsonSafe(getSidecarPanelStatusPath(dataDir), null);
  const hasCompleteFields =
    Boolean(record) &&
    typeof record === 'object' &&
    typeof record.sidecarId === 'string' &&
    record.sidecarId.trim().length > 0 &&
    typeof record.viewPath === 'string' &&
    record.viewPath.trim().length > 0 &&
    typeof record.title === 'string' &&
    record.title.trim().length > 0 &&
    typeof record.link === 'string' &&
    record.link.trim().length > 0 &&
    Number.isInteger(record.pid) &&
    record.pid > 0 &&
    Number.isInteger(record.port) &&
    record.port > 0;

  if (!hasCompleteFields) {
    return { running: false, link: null };
  }

  const alive =
    typeof isPidAlive === 'function' ? Boolean(isPidAlive(record.pid)) : !isPidDead(record.pid);
  if (!alive) {
    return { running: false, link: null };
  }

  const link = record.link.trim();
  return {
    running: true,
    ...record,
    link,
  };
}

export function readSessionState(conversationId, dataDir = resolveDataDir()) {
  if (!conversationId) return null;
  const state = readJsonSafe(getSessionStatePath(conversationId, dataDir), null);
  if (!state || typeof state !== 'object') return null;
  return state;
}

export function readLatestActive(dataDir = resolveDataDir()) {
  const latest = readJsonSafe(getLatestActivePath(dataDir), null);
  if (!latest || typeof latest !== 'object' || !latest.conversationId) return null;
  return latest;
}

/**
 * Scan sessions/*.json and return all sessions with active === true,
 * sorted by updatedAt descending.
 */
export function listActiveSessions(dataDir = resolveDataDir()) {
  const sessionsDir = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const activeList = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(sessionsDir, entry.name);
    const state = readJsonSafe(filePath, null);
    if (
      state &&
      typeof state === 'object' &&
      state.active === true &&
      typeof state.conversationId === 'string' &&
      state.conversationId.trim()
    ) {
      activeList.push({
        ...state,
        conversationId: state.conversationId,
        effort: state.effort || null,
        goal: typeof state.goal === 'string' && state.goal.trim() ? state.goal.trim() : null,
        updatedAt: state.updatedAt || state.activatedAt || null,
      });
    }
  }

  activeList.sort((a, b) => {
    const tsA = Date.parse(a.updatedAt || a.activatedAt || '') || 0;
    const tsB = Date.parse(b.updatedAt || b.activatedAt || '') || 0;
    if (tsB !== tsA) return tsB - tsA;
    return String(b.conversationId).localeCompare(String(a.conversationId));
  });

  return activeList;
}

/**
 * Prune expired inactive session files and their corresponding decisions/tasks files.
 * Never deletes active sessions or active-latest.json.
 * Default TTL: 30 days (overridable via LEAD_MODE_TTL_DAYS; 0 disables cleanup).
 */
export function pruneStaleInactiveFiles(dataDir = resolveDataDir(), { maxAgeMs, env = process.env } = {}) {
  let effectiveMaxAgeMs;
  if (typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs)) {
    if (maxAgeMs <= 0) return { prunedSessions: 0, prunedFiles: [] };
    effectiveMaxAgeMs = maxAgeMs;
  } else {
    const rawDays = env?.LEAD_MODE_TTL_DAYS;
    if (rawDays !== undefined && String(rawDays).trim() !== '') {
      const parsedDays = Number(String(rawDays).trim());
      if (Number.isFinite(parsedDays)) {
        if (parsedDays <= 0) return { prunedSessions: 0, prunedFiles: [] };
        effectiveMaxAgeMs = parsedDays * MS_PER_DAY;
      } else {
        effectiveMaxAgeMs = DEFAULT_TTL_DAYS * MS_PER_DAY;
      }
    } else {
      effectiveMaxAgeMs = DEFAULT_TTL_DAYS * MS_PER_DAY;
    }
  }

  const sessionsDir = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) {
    return { prunedSessions: 0, prunedFiles: [] };
  }

  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return { prunedSessions: 0, prunedFiles: [] };
  }

  const nowMs = Date.now();
  const prunedFiles = [];
  let prunedSessions = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const sessionPath = path.join(sessionsDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(sessionPath);
    } catch {
      continue;
    }
    if (nowMs - stat.mtimeMs <= effectiveMaxAgeMs) continue;

    const state = readJsonSafe(sessionPath, null);
    // Only delete explicitly inactive session files; never touch active or unreadable files
    if (!state || typeof state !== 'object' || state.active !== false) continue;

    const hash = entry.name.slice(0, -'.json'.length);
    const targets = [
      sessionPath,
      path.join(dataDir, 'decisions', `${hash}.json`),
      path.join(dataDir, 'tasks', `${hash}.json`),
    ];

    try {
      withFileLock(
        sessionPath,
        () => {
          let freshStat;
          try {
            freshStat = fs.statSync(sessionPath);
          } catch {
            return;
          }
          if (Date.now() - freshStat.mtimeMs <= effectiveMaxAgeMs) return;

          const freshState = readJsonSafe(sessionPath, null);
          if (!freshState || typeof freshState !== 'object' || freshState.active !== false) {
            return;
          }

          let sessionRemoved = false;
          for (const target of targets) {
            try {
              if (fs.existsSync(target)) {
                fs.unlinkSync(target);
                prunedFiles.push(target);
                if (target === sessionPath) sessionRemoved = true;
              }
            } catch {
              // ignore individual cleanup errors
            }
          }
          if (sessionRemoved) prunedSessions += 1;
        },
        { timeoutMs: 100 },
      );
    } catch {
      // Lock contention / timeout / I/O error -> skip this session file
    }
  }

  return { prunedSessions, prunedFiles };
}

export function activateLeadMode(
  { conversationId, effort = 'default', cwd = null, allowReports = true, goal = undefined } = {},
  dataDir = resolveDataDir(),
) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new Error('activateLeadMode requires a non-empty conversationId');
  }

  const sessionPath = getSessionStatePath(conversationId, dataDir);
  const latestPath = getLatestActivePath(dataDir);

  const nextState = withFileLock(sessionPath, () => {
    const now = new Date().toISOString();
    const prev = readSessionState(conversationId, dataDir);
    const safeEffort = sanitizeEffort(effort || prev?.effort || 'default');
    const resolvedCwd =
      typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : prev?.cwd || null;
    const allowReportsFlag = allowReports !== false;
    const resolvedGoal =
      typeof goal === 'string' && goal.trim()
        ? goal.trim()
        : typeof prev?.goal === 'string' && prev.goal.trim()
          ? prev.goal.trim()
          : null;

    const state = {
      conversationId,
      active: true,
      effort: safeEffort,
      cwd: resolvedCwd,
      allowReports: allowReportsFlag,
      goal: resolvedGoal,
      activatedAt: prev?.active && prev?.activatedAt ? prev.activatedAt : now,
      updatedAt: now,
      deactivatedAt: null,
    };

    atomicWriteJson(sessionPath, state);
    withFileLock(latestPath, () => {
      atomicWriteJson(latestPath, {
        conversationId,
        active: true,
        effort: safeEffort,
        cwd: resolvedCwd,
        allowReports: allowReportsFlag,
        goal: resolvedGoal,
        updatedAt: now,
      });
    });

    return state;
  });

  try {
    pruneStaleInactiveFiles(dataDir);
  } catch {
    // silent best-effort cleanup
  }

  return nextState;
}

export function deactivateLeadMode(conversationId, dataDir = resolveDataDir()) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new Error('deactivateLeadMode requires a non-empty conversationId');
  }

  const sessionPath = getSessionStatePath(conversationId, dataDir);
  const latestPath = getLatestActivePath(dataDir);

  const nextState = withFileLock(sessionPath, () => {
    const now = new Date().toISOString();
    const prev = readSessionState(conversationId, dataDir);
    const state = {
      conversationId,
      active: false,
      effort: prev?.effort || null,
      cwd: prev?.cwd || null,
      allowReports: prev?.allowReports !== false,
      goal: typeof prev?.goal === 'string' && prev.goal.trim() ? prev.goal.trim() : null,
      activatedAt: prev?.activatedAt || null,
      updatedAt: now,
      deactivatedAt: now,
    };

    atomicWriteJson(sessionPath, state);

    withFileLock(latestPath, () => {
      const latest = readLatestActive(dataDir);
      if (latest && latest.conversationId === conversationId) {
        const remainingActive = listActiveSessions(dataDir);
        if (remainingActive.length > 0) {
          const top = remainingActive[0];
          atomicWriteJson(latestPath, {
            conversationId: top.conversationId,
            active: true,
            effort: top.effort || 'default',
            cwd: top.cwd || null,
            allowReports: top.allowReports !== false,
            goal: top.goal || null,
            updatedAt: top.updatedAt || now,
          });
        } else {
          atomicWriteJson(latestPath, {
            ...latest,
            active: false,
            updatedAt: now,
          });
        }
      }
    });

    return state;
  });

  try {
    pruneStaleInactiveFiles(dataDir);
  } catch {
    // silent best-effort cleanup
  }

  return nextState;
}

export function parseSourceMetadata(env = process.env) {
  const raw = env?.ANTIGRAVITY_SOURCE_METADATA;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isSubagentMetadata(meta) {
  const convId = typeof meta?.conversationId === 'string' ? meta.conversationId.trim() : '';
  const rootId = typeof meta?.rootConversationId === 'string' ? meta.rootConversationId.trim() : '';
  return Boolean(convId && rootId && convId !== rootId);
}

/**
 * Determine whether the current invocation is:
 *  - 'lead_root': active Lead root conversation
 *  - 'lead_teammate': subagent spawned by an active Lead root conversation
 *  - 'normal': regular inactive session
 */
export function detectSourceContext(stdinPayload = {}, env = process.env, dataDir = resolveDataDir(env)) {
  const meta = parseSourceMetadata(env);
  const currentId =
    (typeof stdinPayload?.conversationId === 'string' && stdinPayload.conversationId.trim()) ||
    (typeof meta?.conversationId === 'string' && meta.conversationId.trim()) ||
    null;
  const rootId =
    (typeof meta?.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
    currentId ||
    null;
  const isSubagent = Boolean(currentId && rootId && currentId !== rootId);

  if (!isSubagent) {
    const state = currentId ? readSessionState(currentId, dataDir) : null;
    const isLeadRoot = Boolean(state && state.active === true);
    return {
      role: isLeadRoot ? 'lead_root' : 'normal',
      currentId,
      rootId,
      isSubagent: false,
      isLeadRoot,
      isLeadTeammate: false,
      state: isLeadRoot ? state : state || null,
      meta,
    };
  }

  const rootState = rootId ? readSessionState(rootId, dataDir) : null;
  const isLeadTeammate = Boolean(rootState && rootState.active === true);
  return {
    role: isLeadTeammate ? 'lead_teammate' : 'normal',
    currentId,
    rootId,
    isSubagent: true,
    isLeadRoot: false,
    isLeadTeammate,
    state: rootState || null,
    meta,
  };
}

/**
 * Resolve conversation ID for MCP tools & callers.
 * Supports both calling conventions for full backward compatibility:
 *   1. resolveConversationId(args, env, dataDir, options)
 *   2. resolveConversationId(explicitId, dataDir, options)
 *
 * Resolution priority:
 *   1. explicit ID (string or args.conversation_id / args.conversationId)
 *   2. env.ANTIGRAVITY_SOURCE_METADATA (rootConversationId || conversationId)
 *   3. active sessions scan (listActiveSessions):
 *      - >= 2 active & options.requireUnambiguousForWrite === true -> throws clear error
 *      - === 1 active -> returns that active session ID
 *      - === 0 active -> falls back to active-latest.json
 */
export function resolveConversationId(arg1 = {}, arg2 = undefined, arg3 = undefined, arg4 = undefined) {
  let explicit = null;
  if (typeof arg1 === 'string' && arg1.trim()) {
    explicit = arg1.trim();
  } else if (arg1 && typeof arg1 === 'object') {
    explicit =
      (typeof arg1.conversation_id === 'string' && arg1.conversation_id.trim()) ||
      (typeof arg1.conversationId === 'string' && arg1.conversationId.trim()) ||
      null;
  }
  if (explicit) return explicit;

  let env = process.env;
  let dataDir;
  let options = {};

  if (typeof arg2 === 'string') {
    // Signature: resolveConversationId(explicitId, dataDir, options)
    dataDir = arg2;
    options = arg3 && typeof arg3 === 'object' ? arg3 : {};
    if (options.env && typeof options.env === 'object') {
      env = options.env;
    }
  } else if (
    arg2 &&
    typeof arg2 === 'object' &&
    ('requireUnambiguousForWrite' in arg2 || 'env' in arg2) &&
    arg3 === undefined &&
    arg4 === undefined
  ) {
    // Signature: resolveConversationId(explicitId, options)
    options = arg2;
    env = options.env && typeof options.env === 'object' ? options.env : process.env;
    dataDir = resolveDataDir(env);
  } else {
    // Signature: resolveConversationId(args, env, dataDir, options)
    env = arg2 !== undefined ? arg2 : process.env;
    if (typeof arg3 === 'string') {
      dataDir = arg3;
      options = arg4 && typeof arg4 === 'object' ? arg4 : {};
    } else if (arg3 && typeof arg3 === 'object') {
      options = arg3;
      if (options.env && typeof options.env === 'object') {
        env = options.env;
      }
      dataDir = resolveDataDir(env);
    } else {
      dataDir = resolveDataDir(env);
      options = arg4 && typeof arg4 === 'object' ? arg4 : {};
    }
  }

  const meta = parseSourceMetadata(env);
  const fromMeta =
    (typeof meta?.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
    (typeof meta?.conversationId === 'string' && meta.conversationId.trim()) ||
    null;
  if (fromMeta) return fromMeta;

  const activeSessions = listActiveSessions(dataDir);
  if (activeSessions.length >= 2) {
    if (options?.requireUnambiguousForWrite === true) {
      const ids = activeSessions.map((s) => s.conversationId).join(', ');
      throw new Error(
        `检测到多个活跃 Lead 会话（${ids}），无法自动确定目标会话；请显式传入 conversation_id 参数以避免多会话串台。`,
      );
    }
    const latest = readLatestActive(dataDir);
    if (
      latest?.active &&
      latest.conversationId &&
      activeSessions.some((s) => s.conversationId === latest.conversationId)
    ) {
      return latest.conversationId;
    }
    return activeSessions[0].conversationId;
  }

  if (activeSessions.length === 1) {
    return activeSessions[0].conversationId;
  }

  const latest = readLatestActive(dataDir);
  if (latest?.conversationId) return latest.conversationId;

  return null;
}
