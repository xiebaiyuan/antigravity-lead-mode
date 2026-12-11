import path from 'node:path';
import {
  atomicWriteJson,
  hashConversationId,
  readJsonSafe,
  readSessionState,
  resolveDataDir,
  sanitizeEffort,
} from './state.mjs';

export const VALID_TASK_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked']);
export const VALID_TASK_PRIORITIES = new Set(['main', 'support', 'side']);

export function normalizeTaskId(id) {
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) {
    return `task-${id}`;
  }
  const str = String(id ?? '').trim().toLowerCase();
  if (!str) return '';
  if (/^\d+$/.test(str)) return `task-${Number(str)}`;
  if (/^task-\d+$/.test(str)) return str;
  return str;
}

export function resolveTasksPath(
  { conversationId = null, cwd = null, effort = null } = {},
  dataDir = resolveDataDir(),
) {
  const sessionState = conversationId ? readSessionState(conversationId, dataDir) : null;
  const effectiveCwd =
    (typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : null) ||
    sessionState?.cwd ||
    null;
  const effectiveEffort =
    (typeof effort === 'string' && effort.trim() ? sanitizeEffort(effort) : null) ||
    (sessionState?.effort ? sanitizeEffort(sessionState.effort) : null);

  if (effectiveCwd && effectiveEffort) {
    return {
      storagePath: path.join(effectiveCwd, '.scratch', effectiveEffort, 'tasks.json'),
      cwd: effectiveCwd,
      effort: effectiveEffort,
    };
  }

  const key = conversationId || 'default';
  return {
    storagePath: path.join(dataDir, 'tasks', `${hashConversationId(key)}.json`),
    cwd: effectiveCwd,
    effort: effectiveEffort,
  };
}

function normalizeScopePattern(scope) {
  if (typeof scope !== 'string') return '';
  let s = scope.trim().replace(/\\/g, '/');
  // Strip leading ./ and duplicate slashes
  s = s.replace(/^\.\/+/, '').replace(/\/+/g, '/');
  // Strip trailing glob wildcards to compare base path prefix
  s = s.replace(/\/?\*\*.*$/, '').replace(/\/\*+$/, '');
  // Strip trailing slash
  s = s.replace(/\/+$/, '');
  return s;
}

export function scopesOverlap(scopeA, scopeB) {
  const a = normalizeScopePattern(scopeA);
  const b = normalizeScopePattern(scopeB);
  if (a === '' && b === '') return true;
  if (a === '' || b === '') return true;
  if (a === b) return true;
  if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
  return false;
}

/**
 * Check whether candidateScopes overlap with any other unfinished task's write_scope.
 */
export function detectWriteScopeConflicts(candidateScopes, existingTasks, excludeTaskId = null) {
  if (!Array.isArray(candidateScopes) || candidateScopes.length === 0) return [];
  const normalizedExclude = excludeTaskId ? normalizeTaskId(excludeTaskId) : null;
  const conflicts = [];

  for (const task of existingTasks || []) {
    if (!task || task.status === 'completed') continue;
    if (normalizedExclude && task.id === normalizedExclude) continue;
    if (!Array.isArray(task.write_scope) || task.write_scope.length === 0) continue;

    for (const scopeA of candidateScopes) {
      if (typeof scopeA !== 'string' || !scopeA.trim()) continue;
      for (const scopeB of task.write_scope) {
        if (typeof scopeB !== 'string' || !scopeB.trim()) continue;
        if (scopesOverlap(scopeA, scopeB)) {
          conflicts.push({
            taskId: task.id,
            subject: task.subject,
            owner: task.owner || null,
            status: task.status,
            scopeA: scopeA.trim(),
            scopeB: scopeB.trim(),
          });
        }
      }
    }
  }

  return conflicts;
}

function loadTaskStore(ctx, dataDir) {
  const resolved = resolveTasksPath(ctx, dataDir);
  const store = readJsonSafe(resolved.storagePath, null);
  if (!store || typeof store !== 'object' || !Array.isArray(store.tasks)) {
    return {
      ...resolved,
      store: {
        conversationId: ctx?.conversationId || null,
        effort: resolved.effort || null,
        nextSeq: 1,
        tasks: [],
      },
    };
  }
  const maxSeq = store.tasks.reduce((acc, t) => {
    const m = typeof t?.id === 'string' ? t.id.match(/^task-(\d+)$/) : null;
    return m ? Math.max(acc, Number(m[1])) : acc;
  }, 0);
  const nextSeq = Number.isInteger(store.nextSeq) && store.nextSeq > maxSeq
    ? store.nextSeq
    : maxSeq + 1;
  return {
    ...resolved,
    store: {
      conversationId: store.conversationId || ctx?.conversationId || null,
      effort: store.effort || resolved.effort || null,
      nextSeq,
      tasks: store.tasks,
    },
  };
}

function normalizeStringArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);
}

export function createTask(
  ctx = {},
  {
    subject,
    description = '',
    owner = null,
    status = 'pending',
    blocked_by = [],
    write_scope = [],
    priority = 'main',
  } = {},
  dataDir = resolveDataDir(),
) {
  const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
  if (!cleanSubject) {
    throw new Error('createTask requires a non-empty subject');
  }
  const cleanStatus = VALID_TASK_STATUSES.has(status) ? status : 'pending';
  const cleanPriority = VALID_TASK_PRIORITIES.has(priority) ? priority : 'main';
  const cleanScope = normalizeStringArray(write_scope);
  const cleanBlockedBy = normalizeStringArray(blocked_by).map((id) => normalizeTaskId(id));

  const { storagePath, store } = loadTaskStore(ctx, dataDir);
  const scopeConflicts =
    cleanStatus === 'pending' || cleanStatus === 'in_progress'
      ? detectWriteScopeConflicts(cleanScope, store.tasks, null)
      : [];

  const now = new Date().toISOString();
  const task = {
    id: `task-${store.nextSeq}`,
    subject: cleanSubject,
    description: typeof description === 'string' ? description.trim() : '',
    owner: typeof owner === 'string' && owner.trim() ? owner.trim() : null,
    status: cleanStatus,
    blocked_by: cleanBlockedBy,
    write_scope: cleanScope,
    priority: cleanPriority,
    createdAt: now,
    updatedAt: now,
  };

  store.nextSeq += 1;
  store.tasks.push(task);
  atomicWriteJson(storagePath, store);

  return {
    task,
    tasks: store.tasks,
    scopeConflicts,
    storagePath,
  };
}

export function updateTask(ctx = {}, id, patch = {}, dataDir = resolveDataDir()) {
  const targetId = normalizeTaskId(id);
  const { storagePath, store } = loadTaskStore(ctx, dataDir);
  const task = store.tasks.find((entry) => entry.id === targetId);
  if (!task) {
    throw new Error(`Task not found: ${id}`);
  }

  if (typeof patch.subject === 'string' && patch.subject.trim()) {
    task.subject = patch.subject.trim();
  }
  if (typeof patch.description === 'string') {
    task.description = patch.description.trim();
  }
  if (patch.owner !== undefined) {
    task.owner = typeof patch.owner === 'string' && patch.owner.trim() ? patch.owner.trim() : null;
  }
  if (patch.status !== undefined) {
    if (!VALID_TASK_STATUSES.has(patch.status)) {
      throw new Error(`Invalid task status: ${patch.status}`);
    }
    task.status = patch.status;
  }
  if (patch.priority !== undefined) {
    if (!VALID_TASK_PRIORITIES.has(patch.priority)) {
      throw new Error(`Invalid task priority: ${patch.priority}`);
    }
    task.priority = patch.priority;
  }
  if (patch.blocked_by !== undefined) {
    task.blocked_by = normalizeStringArray(patch.blocked_by).map((bid) => normalizeTaskId(bid));
  }
  if (patch.write_scope !== undefined) {
    task.write_scope = normalizeStringArray(patch.write_scope);
  }

  const scopeConflicts =
    task.status === 'pending' || task.status === 'in_progress'
      ? detectWriteScopeConflicts(task.write_scope, store.tasks, task.id)
      : [];

  task.updatedAt = new Date().toISOString();
  atomicWriteJson(storagePath, store);

  return {
    task,
    tasks: store.tasks,
    scopeConflicts,
    storagePath,
  };
}

export function listTasks(
  ctx = {},
  { status = 'all', owner = null, priority = 'all' } = {},
  dataDir = resolveDataDir(),
) {
  const { storagePath, effort, store } = loadTaskStore(ctx, dataDir);
  let tasks = store.tasks;
  if (status && status !== 'all') {
    tasks = tasks.filter((t) => t.status === status);
  }
  if (owner && typeof owner === 'string' && owner.trim()) {
    const needle = owner.trim().toLowerCase();
    tasks = tasks.filter((t) => (t.owner || '').toLowerCase() === needle);
  }
  if (priority && priority !== 'all') {
    tasks = tasks.filter((t) => t.priority === priority);
  }
  return {
    tasks,
    effort,
    storagePath,
  };
}
