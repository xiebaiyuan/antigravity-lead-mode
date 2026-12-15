import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activateLeadMode } from '../lib/state.mjs';
import {
  createTask,
  detectWriteScopeConflicts,
  listTasks,
  normalizeScopePattern,
  resolveTasksPath,
  scopesOverlap,
  updateTask,
} from '../lib/tasks.mjs';

function withTempEnv(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-tasks-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  try {
    return fn({ tmpDir, dataDir, workspaceDir });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('tasks: storage path uses <cwd>/.scratch/<effort>/tasks.json when cwd+effort exist, else <dataDir>/tasks/', () => {
  withTempEnv(({ dataDir, workspaceDir }) => {
    const convWithCwd = 'conv-tasks-cwd';
    activateLeadMode({ conversationId: convWithCwd, effort: 'release-v1', cwd: workspaceDir }, dataDir);

    const resolved1 = resolveTasksPath({ conversationId: convWithCwd }, dataDir);
    assert.equal(
      resolved1.storagePath,
      path.join(workspaceDir, '.scratch', 'release-v1', 'tasks.json'),
    );

    const created1 = createTask(
      { conversationId: convWithCwd },
      { subject: 'Build package', owner: 'builder', write_scope: ['scripts/'] },
      dataDir,
    );
    assert.equal(created1.storagePath, resolved1.storagePath);
    assert.ok(fs.existsSync(created1.storagePath));

    // Fallback when no cwd is present
    const convNoCwd = 'conv-tasks-nocwd';
    const resolved2 = resolveTasksPath({ conversationId: convNoCwd }, dataDir);
    assert.ok(resolved2.storagePath.startsWith(path.join(dataDir, 'tasks') + path.sep));

    const created2 = createTask(
      { conversationId: convNoCwd },
      { subject: 'Standalone task' },
      dataDir,
    );
    assert.equal(created2.storagePath, resolved2.storagePath);
    assert.ok(fs.existsSync(created2.storagePath));
  });
});

test('tasks: createTask, updateTask, listTasks filtering', () => {
  withTempEnv(({ dataDir, workspaceDir }) => {
    const ctx = { conversationId: 'conv-tasks-crud', cwd: workspaceDir, effort: 'crud' };

    const t1 = createTask(
      ctx,
      {
        subject: 'Implement auth',
        description: 'JWT middleware',
        owner: 'backend',
        priority: 'main',
        write_scope: ['src/auth/'],
      },
      dataDir,
    );
    assert.equal(t1.task.id, 'task-1');
    assert.equal(t1.task.status, 'pending');
    assert.deepEqual(t1.scopeConflicts, []);

    const t2 = createTask(
      ctx,
      {
        subject: 'Add docs',
        owner: 'writer',
        priority: 'side',
        blocked_by: ['1'],
        write_scope: ['docs/auth.md'],
      },
      dataDir,
    );
    assert.equal(t2.task.id, 'task-2');
    assert.deepEqual(t2.task.blocked_by, ['task-1']);

    const upd = updateTask(
      ctx,
      '1',
      { status: 'in_progress', description: 'JWT + refresh tokens' },
      dataDir,
    );
    assert.equal(upd.task.status, 'in_progress');
    assert.equal(upd.task.description, 'JWT + refresh tokens');

    assert.equal(listTasks(ctx, {}, dataDir).tasks.length, 2);
    assert.equal(listTasks(ctx, { status: 'in_progress' }, dataDir).tasks.length, 1);
    assert.equal(listTasks(ctx, { owner: 'WRITER' }, dataDir).tasks.length, 1);
    assert.equal(listTasks(ctx, { priority: 'side' }, dataDir).tasks.length, 1);
  });
});

test('tasks: write_scope conflict detection (parent/child, same file, non-overlapping siblings, completed ignored)', () => {
  withTempEnv(({ dataDir, workspaceDir }) => {
    const ctx = { conversationId: 'conv-tasks-conflict', cwd: workspaceDir, effort: 'scopes' };

    // Task 1 owns src/api/ and lib/utils.mjs
    const t1 = createTask(
      ctx,
      {
        subject: 'API core',
        owner: 'worker-a',
        status: 'in_progress',
        write_scope: ['src/api/**', 'lib/utils.mjs'],
      },
      dataDir,
    );
    assert.deepEqual(t1.scopeConflicts, []);

    // Task 2 owns sibling src/api-v2/ -> NO conflict
    const t2 = createTask(
      ctx,
      {
        subject: 'API v2',
        owner: 'worker-b',
        write_scope: ['src/api-v2/'],
      },
      dataDir,
    );
    assert.deepEqual(t2.scopeConflicts, []);

    // Task 3 owns child file src/api/users.js -> conflict with task-1 (parent/child)
    const t3 = createTask(
      ctx,
      {
        subject: 'Users route',
        owner: 'worker-c',
        write_scope: ['src/api/users.js'],
      },
      dataDir,
    );
    assert.equal(t3.scopeConflicts.length, 1);
    assert.equal(t3.scopeConflicts[0].taskId, 'task-1');

    // Task 4 owns parent dir src/ -> conflicts with task-1, task-2, task-3
    const t4 = createTask(
      ctx,
      {
        subject: 'Refactor src',
        owner: 'worker-d',
        write_scope: ['src'],
      },
      dataDir,
    );
    assert.equal(t4.scopeConflicts.length, 3);

    // Task 5 owns exact same file lib/utils.mjs -> conflict with task-1
    const t5 = createTask(
      ctx,
      {
        subject: 'Utils tweak',
        owner: 'worker-e',
        write_scope: ['./lib/utils.mjs'],
      },
      dataDir,
    );
    assert.equal(t5.scopeConflicts.length, 1);
    assert.equal(t5.scopeConflicts[0].taskId, 'task-1');

    // Complete task-1, task-3, task-4, task-5 -> then a new task on src/api/users.js & lib/utils.mjs has 0 conflicts
    updateTask(ctx, 'task-1', { status: 'completed' }, dataDir);
    updateTask(ctx, 'task-3', { status: 'completed' }, dataDir);
    updateTask(ctx, 'task-4', { status: 'completed' }, dataDir);
    updateTask(ctx, 'task-5', { status: 'completed' }, dataDir);

    const t6 = createTask(
      ctx,
      {
        subject: 'Post-completion work',
        owner: 'worker-f',
        write_scope: ['src/api/users.js', 'lib/utils.mjs'],
      },
      dataDir,
    );
    assert.deepEqual(t6.scopeConflicts, []);
  });
});

test('tasks: scope normalization handles ".", "./", "..", and extension globs without false positives', () => {
  // "." and "./" normalize to whole-repo wildcard and conflict with any repo path
  assert.deepEqual(normalizeScopePattern('.'), { prefix: '', ext: null, isExtGlob: false });
  assert.deepEqual(normalizeScopePattern('./'), { prefix: '', ext: null, isExtGlob: false });
  assert.equal(scopesOverlap('.', 'src/app.ts'), true);
  assert.equal(scopesOverlap('./', 'docs/readme.md'), true);
  assert.equal(scopesOverlap('src/app.ts', '.'), true);

  // ".." normalization collapses segments before comparison
  assert.equal(scopesOverlap('src/api/../auth/a.js', 'src/auth/a.js'), true);
  assert.equal(scopesOverlap('src/api/../auth/a.js', 'src/auth/'), true);
  assert.equal(scopesOverlap('src/api/../auth/a.js', 'src/api/b.js'), false);

  // Extension globs: "**/*.md" does not falsely conflict with "src/app.ts", but conflicts with "docs/readme.md" & "docs/"
  assert.equal(scopesOverlap('**/*.md', 'src/app.ts'), false);
  assert.equal(scopesOverlap('src/app.ts', '**/*.md'), false);
  assert.equal(scopesOverlap('**/*.md', 'docs/readme.md'), true);
  assert.equal(scopesOverlap('docs/readme.md', '**/*.md'), true);
  assert.equal(scopesOverlap('**/*.md', 'docs/'), true);
  assert.equal(scopesOverlap('docs/', '**/*.md'), true);

  // Prefix-scoped extension globs
  assert.equal(scopesOverlap('src/**/*.ts', 'src/core/a.test.ts'), true);
  assert.equal(scopesOverlap('src/**/*.ts', 'src/core/a.js'), false);
  assert.equal(scopesOverlap('src/**/*.ts', 'lib/core/a.ts'), false);
  assert.equal(scopesOverlap('**/*.md', '**/*.ts'), false);
});

test('tasks: direct & transitive blocked_by serial tasks skip conflict, while blocked status is handled symmetrically', () => {
  withTempEnv(({ dataDir, workspaceDir }) => {
    const ctx = { conversationId: 'conv-tasks-deps', cwd: workspaceDir, effort: 'deps' };

    // Task 1: owns src/auth/
    const t1 = createTask(
      ctx,
      { subject: 'Step 1', status: 'in_progress', write_scope: ['src/auth/'] },
      dataDir,
    );
    assert.deepEqual(t1.scopeConflicts, []);

    // Task 2: directly blocked_by task-1, overlaps src/auth/login.js -> NO conflict
    const t2 = createTask(
      ctx,
      {
        subject: 'Step 2',
        status: 'blocked',
        blocked_by: ['task-1'],
        write_scope: ['src/auth/login.js'],
      },
      dataDir,
    );
    assert.deepEqual(t2.scopeConflicts, []);

    // Task 3: transitively blocked_by task-2 (-> task-1), overlaps src/auth/ -> NO conflict with task-1 or task-2
    const t3 = createTask(
      ctx,
      {
        subject: 'Step 3',
        status: 'pending',
        blocked_by: ['2'],
        write_scope: ['src/auth/'],
      },
      dataDir,
    );
    assert.deepEqual(t3.scopeConflicts, []);

    // Updating task-1 should also NOT report conflicts with its downstream dependents task-2/task-3
    const upd1 = updateTask(ctx, 'task-1', { description: 'Updated' }, dataDir);
    assert.deepEqual(upd1.scopeConflicts, []);

    // Symmetric blocked status: an independent blocked task (no blocked_by link) DOES conflict
    const t4 = createTask(
      ctx,
      {
        subject: 'Independent blocked task',
        status: 'blocked',
        write_scope: ['src/billing/'],
      },
      dataDir,
    );
    assert.deepEqual(t4.scopeConflicts, []);

    // Another unrelated task touching src/billing/pay.js conflicts with blocked task-4
    const t5 = createTask(
      ctx,
      {
        subject: 'Parallel billing task',
        status: 'pending',
        write_scope: ['src/billing/pay.js'],
      },
      dataDir,
    );
    assert.equal(t5.scopeConflicts.length, 1);
    assert.equal(t5.scopeConflicts[0].taskId, 'task-4');

    // Creating a blocked task without blocked_by that overlaps an existing active task also detects conflict
    const t6 = createTask(
      ctx,
      {
        subject: 'Unlinked blocked auth task',
        status: 'blocked',
        write_scope: ['src/auth/session.js'],
      },
      dataDir,
    );
    assert.ok(t6.scopeConflicts.length >= 1);

    // Direct helper check with array form of blocked_by
    const directConflicts = detectWriteScopeConflicts(['src/auth/'], t3.tasks, null, ['task-3']);
    assert.equal(
      directConflicts.some((c) => c.taskId === 'task-1' || c.taskId === 'task-2' || c.taskId === 'task-3'),
      false,
    );
  });
});

test('tasks: createTask/updateTask validate status & priority, and updateTask clears owner on null or empty string', () => {
  withTempEnv(({ dataDir, workspaceDir }) => {
    const ctx = { conversationId: 'conv-tasks-validation', cwd: workspaceDir, effort: 'val' };

    assert.throws(() => createTask(ctx, { subject: '   ' }, dataDir), /non-empty subject/);
    assert.throws(
      () => createTask(ctx, { subject: 'Bad status', status: 'done' }, dataDir),
      /Invalid task status/,
    );
    assert.throws(
      () => createTask(ctx, { subject: 'Bad priority', priority: 'urgent' }, dataDir),
      /Invalid task priority/,
    );

    const created = createTask(
      ctx,
      { subject: 'Valid task', owner: 'alice', status: 'pending', priority: 'main' },
      dataDir,
    );
    assert.equal(created.task.owner, 'alice');

    assert.throws(
      () => updateTask(ctx, created.task.id, { status: 'invalid_state' }, dataDir),
      /Invalid task status/,
    );
    assert.throws(
      () => updateTask(ctx, created.task.id, { priority: 'p0' }, dataDir),
      /Invalid task priority/,
    );
    assert.throws(
      () => updateTask(ctx, 'task-999', { status: 'completed' }, dataDir),
      /Task not found/,
    );

    // Clear owner with null
    const clearedNull = updateTask(ctx, created.task.id, { owner: null }, dataDir);
    assert.equal(clearedNull.task.owner, null);

    // Re-assign owner then clear with empty string ""
    const reassigned = updateTask(ctx, created.task.id, { owner: 'bob' }, dataDir);
    assert.equal(reassigned.task.owner, 'bob');

    const clearedEmpty = updateTask(ctx, created.task.id, { owner: '' }, dataDir);
    assert.equal(clearedEmpty.task.owner, null);

    // Re-assign then clear with whitespace
    updateTask(ctx, created.task.id, { owner: 'carol' }, dataDir);
    const clearedSpaces = updateTask(ctx, created.task.id, { owner: '   ' }, dataDir);
    assert.equal(clearedSpaces.task.owner, null);
  });
});
