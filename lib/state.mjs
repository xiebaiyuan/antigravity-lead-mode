import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UNRESOLVED_PLACEHOLDER_RE = /\$\{[A-Z0-9_]+\}/;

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

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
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

export function activateLeadMode(
  { conversationId, effort = 'default', cwd = null, allowReports = true } = {},
  dataDir = resolveDataDir(),
) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new Error('activateLeadMode requires a non-empty conversationId');
  }
  const now = new Date().toISOString();
  const prev = readSessionState(conversationId, dataDir);
  const safeEffort = sanitizeEffort(effort || prev?.effort || 'default');
  const resolvedCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : (prev?.cwd || null);
  const allowReportsFlag = allowReports !== false;

  const nextState = {
    conversationId,
    active: true,
    effort: safeEffort,
    cwd: resolvedCwd,
    allowReports: allowReportsFlag,
    activatedAt: prev?.active && prev?.activatedAt ? prev.activatedAt : now,
    updatedAt: now,
    deactivatedAt: null,
  };

  atomicWriteJson(getSessionStatePath(conversationId, dataDir), nextState);
  atomicWriteJson(getLatestActivePath(dataDir), {
    conversationId,
    active: true,
    effort: safeEffort,
    cwd: resolvedCwd,
    allowReports: allowReportsFlag,
    updatedAt: now,
  });

  return nextState;
}

export function deactivateLeadMode(conversationId, dataDir = resolveDataDir()) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new Error('deactivateLeadMode requires a non-empty conversationId');
  }
  const now = new Date().toISOString();
  const prev = readSessionState(conversationId, dataDir);
  const nextState = {
    conversationId,
    active: false,
    effort: prev?.effort || null,
    cwd: prev?.cwd || null,
    allowReports: prev?.allowReports !== false,
    activatedAt: prev?.activatedAt || null,
    updatedAt: now,
    deactivatedAt: now,
  };

  atomicWriteJson(getSessionStatePath(conversationId, dataDir), nextState);

  const latest = readLatestActive(dataDir);
  if (latest && latest.conversationId === conversationId) {
    atomicWriteJson(getLatestActivePath(dataDir), {
      ...latest,
      active: false,
      updatedAt: now,
    });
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
 * Resolve conversation ID for MCP tools:
 *  1. explicit args.conversation_id / args.conversationId
 *  2. env.ANTIGRAVITY_SOURCE_METADATA (rootConversationId || conversationId)
 *  3. latest active session from active-latest.json
 */
export function resolveConversationId(args = {}, env = process.env, dataDir = resolveDataDir(env)) {
  const explicit =
    (typeof args?.conversation_id === 'string' && args.conversation_id.trim()) ||
    (typeof args?.conversationId === 'string' && args.conversationId.trim()) ||
    null;
  if (explicit) return explicit;

  const meta = parseSourceMetadata(env);
  const fromMeta =
    (typeof meta?.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
    (typeof meta?.conversationId === 'string' && meta.conversationId.trim()) ||
    null;
  if (fromMeta) return fromMeta;

  const latest = readLatestActive(dataDir);
  if (latest?.conversationId) return latest.conversationId;

  return null;
}
