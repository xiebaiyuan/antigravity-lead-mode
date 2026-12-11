import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activateLeadMode } from '../lib/state.mjs';
import { createTask, listTasks, resolveTasksPath, updateTask } from '../lib/tasks.mjs';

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
