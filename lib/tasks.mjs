import path from 'node:path';
import {
  atomicWriteJson,
  hashConversationId,
  readJsonSafe,
  readSessionState,
  resolveDataDir,
  sanitizeEffort,
  withFileLock,
} from './state.mjs';

export const VALID_TASK_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked']);
export const VALID_TASK_PRIORITIES = new Set(['main', 'support', 'side']);

const VALID_STATUS_LIST = Array.from(VALID_TASK_STATUSES).join(', ');
const VALID_PRIORITY_LIST = Array.from(VALID_TASK_PRIORITIES).join(', ');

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

function stripWildcardPrefix(rawPrefix) {
  if (!rawPrefix) return '';
  const segments = rawPrefix.split('/');
  const clean = [];
  for (const seg of segments) {
    if (seg.includes('*') || seg.includes('?')) break;
    clean.push(seg);
  }
  return clean.join('/').replace(/\/+$/, '');
}

// Normalize a write_scope pattern into `{ prefix, ext, isExtGlob }`.
// - Normalizes backslashes to `/` and runs `path.posix.normalize` to collapse `..` traversal.
// - Normalizes `.`, `./`, `/`, `**`, `**/*` to whole-repo wildcard `{ prefix: '', ext: null }`.
// - Preserves extension glob filters such as `**/*.md` -> `{ prefix: '', ext: '.md' }`
//   and `src/**/*.ts` -> `{ prefix: 'src', ext: '.ts' }`.
export function normalizeScopePattern(scope) {
  if (typeof scope !== 'string') {
    return { prefix: '', ext: null, isExtGlob: false };
  }
  const trimmed = scope.trim().replace(/\\/g, '/');
  if (!trimmed) {
    return { prefix: '', ext: null, isExtGlob: false };
  }

  let s = path.posix.normalize(trimmed);
  if (s === '.' || s === './' || s === '/') {
    return { prefix: '', ext: null, isExtGlob: false };
  }

  s = s.replace(/^\.\//, '');
  const hadTrailingSlash = s.endsWith('/');
  s = s.replace(/\/+$/, '');
  if (!s || s === '.') {
    return { prefix: '', ext: null, isExtGlob: false };
  }

  // Extension glob pattern: e.g. "**/*.md", "*.md", "src/**/*.ts", "src/api/user*.js"
  const extGlobMatch = s.match(/^(?:(.+?)\/)?(?:\*\*\/)*[^/]*\*[^/]*(\.[a-zA-Z0-9._-]+)$/);
  if (extGlobMatch) {
    const rawPrefix = extGlobMatch[1] || '';
    const ext = extGlobMatch[2].toLowerCase();
    const prefix = stripWildcardPrefix(rawPrefix);
    return { prefix, ext, isExtGlob: true };
  }

  // Non-extension glob pattern: e.g. "**", "**/*", "src/**", "src/api/*"
  if (s.includes('*') || s.includes('?')) {
    const prefix = stripWildcardPrefix(s);
    return { prefix, ext: null, isExtGlob: false };
  }

  // Concrete path (directory or file)
  if (hadTrailingSlash) {
    return { prefix: s, ext: null, isExtGlob: false };
  }

  const base = path.posix.basename(s);
  const dotIdx = base.lastIndexOf('.');
  const ext = dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : null;
  return { prefix: s, ext, isExtGlob: false };
}

function prefixesOverlap(prefixA, prefixB) {
  if (prefixA === '' || prefixB === '') return true;
  if (prefixA === prefixB) return true;
  if (prefixA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${prefixA}/`)) return true;
  return false;
}

function extensionsCompatible(a, b) {
  // If either side has no extension restriction (directory or whole-repo wildcard), they overlap
  if (a.ext === null || b.ext === null) return true;

  // If one side is a non-glob parent directory of the other (e.g. "v1.0" and "v1.0/app.ts"), they overlap
  if (!a.isExtGlob && a.prefix && b.prefix.startsWith(`${a.prefix}/`)) return true;
  if (!b.isExtGlob && b.prefix && a.prefix.startsWith(`${b.prefix}/`)) return true;

  // Concrete file vs extension glob: check full path suffix so ".test.ts" matches ".ts"
  if (a.isExtGlob && !b.isExtGlob) {
    return b.prefix.toLowerCase().endsWith(a.ext);
  }
  if (b.isExtGlob && !a.isExtGlob) {
    return a.prefix.toLowerCase().endsWith(b.ext);
  }

  // Two extension globs or two concrete paths
  return a.ext === b.ext || a.ext.endsWith(b.ext) || b.ext.endsWith(a.ext);
}

export function scopesOverlap(scopeA, scopeB) {
  const a = normalizeScopePattern(scopeA);
  const b = normalizeScopePattern(scopeB);
  if (!prefixesOverlap(a.prefix, b.prefix)) return false;
  return extensionsCompatible(a, b);
}

function buildDependencyGraph(existingTasks, candidateId, candidateBlockedBy) {
  const depsOf = new Map();
  for (const task of existingTasks || []) {
    if (!task || !task.id) continue;
    const tid = normalizeTaskId(task.id);
    const deps = new Set(
      (Array.isArray(task.blocked_by) ? task.blocked_by : [])
        .map((id) => normalizeTaskId(id))
        .filter(Boolean),
    );
    depsOf.set(tid, deps);
  }

  if (candidateId) {
    if (Array.isArray(candidateBlockedBy)) {
      depsOf.set(
        candidateId,
        new Set(candidateBlockedBy.map((id) => normalizeTaskId(id)).filter(Boolean)),
      );
    } else if (!depsOf.has(candidateId)) {
      depsOf.set(candidateId, new Set());
    }
  }

  return depsOf;
}

function hasTransitiveDependency(depsOf, fromId, targetId) {
  if (!fromId || !targetId || fromId === targetId) return false;
  const startDeps = depsOf.get(fromId);
  if (!startDeps || startDeps.size === 0) return false;

  const visited = new Set([fromId]);
  const stack = Array.from(startDeps);
  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr === targetId) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    const nextDeps = depsOf.get(curr);
    if (nextDeps) {
      for (const dep of nextDeps) {
        if (!visited.has(dep)) stack.push(dep);
      }
    }
  }
  return false;
}

/**
 * Check whether candidateScopes overlap with any other unfinished task's write_scope.
 * Tasks with a direct or transitive `blocked_by` serial dependency with the candidate are excluded.
 */
export function detectWriteScopeConflicts(
  candidateScopes,
  existingTasks,
  excludeTaskId = null,
  candidateBlockedByOrOpts = null,
) {
  if (!Array.isArray(candidateScopes) || candidateScopes.length === 0) return [];
  const normalizedExclude = excludeTaskId ? normalizeTaskId(excludeTaskId) : null;

  let candidateTaskId = normalizedExclude;
  let explicitBlockedBy = null;
  if (Array.isArray(candidateBlockedByOrOpts)) {
    explicitBlockedBy = candidateBlockedByOrOpts;
  } else if (candidateBlockedByOrOpts && typeof candidateBlockedByOrOpts === 'object') {
    if (candidateBlockedByOrOpts.taskId) {
      candidateTaskId = normalizeTaskId(candidateBlockedByOrOpts.taskId);
    }
    const rawDeps = candidateBlockedByOrOpts.blockedBy ?? candidateBlockedByOrOpts.blocked_by;
    if (Array.isArray(rawDeps)) {
      explicitBlockedBy = rawDeps;
    }
  }

  const graphCandidateId = candidateTaskId || '__candidate__';
  const depsOf = buildDependencyGraph(existingTasks, graphCandidateId, explicitBlockedBy);

  const conflicts = [];

  for (const task of existingTasks || []) {
    if (!task || task.status === 'completed') continue;
    const taskId = normalizeTaskId(task.id);
    if (normalizedExclude && taskId === normalizedExclude) continue;
    if (!Array.isArray(task.write_scope) || task.write_scope.length === 0) continue;

    // Skip tasks that are serialized with the candidate via direct or transitive blocked_by
    if (
      hasTransitiveDependency(depsOf, graphCandidateId, taskId) ||
      hasTransitiveDependency(depsOf, taskId, graphCandidateId)
    ) {
      continue;
    }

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
  const nextSeq =
    Number.isInteger(store.nextSeq) && store.nextSeq > maxSeq ? store.nextSeq : maxSeq + 1;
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
  return arr.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
}

export function createTask(
  ctx = {},
  {
    subject,
    description = '',
    owner = null,
    status,
    blocked_by = [],
    write_scope = [],
    priority,
  } = {},
  dataDir = resolveDataDir(),
) {
  const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
  if (!cleanSubject) {
    throw new Error('createTask requires a non-empty subject');
  }
  if (status !== undefined && !VALID_TASK_STATUSES.has(status)) {
    throw new Error(`Invalid task status: ${status} (valid values: ${VALID_STATUS_LIST})`);
  }
  if (priority !== undefined && !VALID_TASK_PRIORITIES.has(priority)) {
    throw new Error(`Invalid task priority: ${priority} (valid values: ${VALID_PRIORITY_LIST})`);
  }

  const cleanStatus = status === undefined ? 'pending' : status;
  const cleanPriority = priority === undefined ? 'main' : priority;
  const cleanScope = normalizeStringArray(write_scope);
  const cleanBlockedBy = normalizeStringArray(blocked_by).map((id) => normalizeTaskId(id));

  const { storagePath } = resolveTasksPath(ctx, dataDir);

  return withFileLock(storagePath, () => {
    const { store } = loadTaskStore(ctx, dataDir);
    const nextTaskId = `task-${store.nextSeq}`;

    // Symmetric handling: all non-completed tasks (pending, in_progress, blocked) check conflicts,
    // while direct/transitive blocked_by dependencies are excluded inside detectWriteScopeConflicts.
    const scopeConflicts =
      cleanStatus !== 'completed'
        ? detectWriteScopeConflicts(cleanScope, store.tasks, null, {
            taskId: nextTaskId,
            blockedBy: cleanBlockedBy,
          })
        : [];

    const now = new Date().toISOString();
    const task = {
      id: nextTaskId,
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
  });
}

export function updateTask(ctx = {}, id, patch = {}, dataDir = resolveDataDir()) {
  const targetId = normalizeTaskId(id);
  if (patch.status !== undefined && !VALID_TASK_STATUSES.has(patch.status)) {
    throw new Error(`Invalid task status: ${patch.status} (valid values: ${VALID_STATUS_LIST})`);
  }
  if (patch.priority !== undefined && !VALID_TASK_PRIORITIES.has(patch.priority)) {
    throw new Error(`Invalid task priority: ${patch.priority} (valid values: ${VALID_PRIORITY_LIST})`);
  }

  const { storagePath } = resolveTasksPath(ctx, dataDir);

  return withFileLock(storagePath, () => {
    const { store } = loadTaskStore(ctx, dataDir);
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
      task.owner =
        patch.owner === null || patch.owner === ''
          ? null
          : typeof patch.owner === 'string' && patch.owner.trim()
            ? patch.owner.trim()
            : null;
    }
    if (patch.status !== undefined) {
      task.status = patch.status;
    }
    if (patch.priority !== undefined) {
      task.priority = patch.priority;
    }
    if (patch.blocked_by !== undefined) {
      task.blocked_by = normalizeStringArray(patch.blocked_by).map((bid) => normalizeTaskId(bid));
    }
    if (patch.write_scope !== undefined) {
      task.write_scope = normalizeStringArray(patch.write_scope);
    }

    const scopeConflicts =
      task.status !== 'completed'
        ? detectWriteScopeConflicts(task.write_scope, store.tasks, task.id, {
            taskId: task.id,
            blockedBy: task.blocked_by,
          })
        : [];

    task.updatedAt = new Date().toISOString();
    atomicWriteJson(storagePath, store);

    return {
      task,
      tasks: store.tasks,
      scopeConflicts,
      storagePath,
    };
  });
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
