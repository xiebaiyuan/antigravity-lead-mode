import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateWriteGuard } from '../lib/guard.mjs';
import { activateLeadMode } from '../lib/state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const GUARD_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'guard-write.mjs');

const ALLOWED_PRE_TOOL_USE_KEYS = new Set([
  'decision',
  'reason',
  'permissionOverrides',
  'overwrite',
]);

function withTempEnv(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-guard-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  const artifactDir = path.join(tmpDir, 'artifacts');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  try {
    return fn({ tmpDir, dataDir, workspaceDir, artifactDir });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('guard: inactive normal root session calling write_file is allowed ({ decision: "allow" })', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-normal-1';
    const payload = {
      conversationId: convId,
      cwd: workspaceDir,
      workspacePaths: [workspaceDir],
      artifactDirectoryPath: artifactDir,
      toolCall: {
        id: 'call-1',
        name: 'write_file',
        args: { Path: path.join(workspaceDir, 'src', 'index.js') },
      },
    };
    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };
    const result = evaluateWriteGuard(payload, env, dataDir);
    assert.deepEqual(result, { decision: 'allow' });
  });
});

test('guard: active Lead root session is denied on all write tools for business files', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-root-1';
    activateLeadMode({ conversationId: convId, effort: 'effort1', cwd: workspaceDir }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    const cases = [
      { tool: 'write_file', args: { Path: path.join(workspaceDir, 'src', 'index.js') } },
      { tool: 'edit_file', args: { Path: 'src/index.js' } },
      { tool: 'replace_file_content', args: { TargetFile: path.join(workspaceDir, 'src', 'app.ts') } },
      { tool: 'multi_replace_file_content', args: { TargetFile: 'lib/core.mjs' } },
    ];

    for (const tc of cases) {
      const payload = {
        conversationId: convId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: { id: `call-${tc.tool}`, name: tc.tool, args: tc.args },
      };
      const result = evaluateWriteGuard(payload, env, dataDir);
      assert.equal(result.decision, 'deny', `expected deny for ${tc.tool}`);
      assert.equal(typeof result.reason, 'string');
      assert.ok(result.reason.length > 0);
    }
  });
});

test('guard: path traversal and sibling-prefix bypasses are all denied', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-traversal';
    activateLeadMode({ conversationId: convId, effort: 'effort1', cwd: workspaceDir }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    const attackPaths = [
      '.scratch/../src/a.js',
      '.scratch\\..\\src\\a.js',
      '.scratch-other/a.js',
      '../.scratch/a.js',
      path.join(workspaceDir, '.scratch', '..', 'src', 'a.js'),
      path.join(workspaceDir, '.scratch-other', 'a.js'),
      path.join(workspaceDir, '..', '.scratch', 'a.js'),
      path.join(workspaceDir, 'reports-other', 'fake.md'),
      path.join(artifactDir, '..', 'workspace', 'src', 'a.js'),
    ];

    for (const target of attackPaths) {
      const payload = {
        conversationId: convId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-attack',
          name: 'write_file',
          args: { Path: target },
        },
      };
      const result = evaluateWriteGuard(payload, env, dataDir);
      assert.equal(result.decision, 'deny', `expected traversal path "${target}" to be denied`);
    }
  });
});

test('guard: allowed paths (.scratch, reports when enabled, artifact dir) pass; reports denied when allowReports=false', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-allowed';
    activateLeadMode(
      { conversationId: convId, effort: 'effort1', cwd: workspaceDir, allowReports: true },
      dataDir,
    );

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    const allowedPaths = [
      path.join(workspaceDir, '.scratch', 'effort1', 'anchor.md'),
      '.scratch/effort1/leftovers.md',
      path.join(workspaceDir, 'reports', '2026-12-11-effort1.md'),
      'reports/2026-12-11-effort1.md',
      path.join(artifactDir, 'notes.md'),
    ];

    for (const target of allowedPaths) {
      const payload = {
        conversationId: convId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-ok',
          name: 'write_file',
          args: { Path: target },
        },
      };
      const result = evaluateWriteGuard(payload, env, dataDir);
      assert.deepEqual(result, { decision: 'allow' }, `expected allowed path "${target}" to return { decision: "allow" }`);
    }

    // Now disable allowReports and verify reports/ is blocked while .scratch/ and artifacts remain allowed
    activateLeadMode(
      { conversationId: convId, effort: 'effort1', cwd: workspaceDir, allowReports: false },
      dataDir,
    );

    const reportResult = evaluateWriteGuard(
      {
        conversationId: convId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-report-blocked',
          name: 'write_file',
          args: { Path: path.join(workspaceDir, 'reports', '2026-12-11-effort1.md') },
        },
      },
      env,
      dataDir,
    );
    assert.equal(reportResult.decision, 'deny');

    const scratchStillAllowed = evaluateWriteGuard(
      {
        conversationId: convId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-scratch-still-ok',
          name: 'write_file',
          args: { Path: path.join(workspaceDir, '.scratch', 'effort1', 'anchor.md') },
        },
      },
      env,
      dataDir,
    );
    assert.deepEqual(scratchStillAllowed, { decision: 'allow' });
  });
});

test('guard: subagent (conversationId !== rootConversationId) modifying business code is allowed ({ decision: "allow" })', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const rootId = 'conv-lead-root-active';
    const subagentId = 'conv-subagent-worker-1';
    activateLeadMode({ conversationId: rootId, effort: 'effort1', cwd: workspaceDir }, dataDir);

    const payload = {
      conversationId: subagentId,
      cwd: workspaceDir,
      workspacePaths: [workspaceDir],
      artifactDirectoryPath: artifactDir,
      toolCall: {
        id: 'call-sub-write',
        name: 'write_file',
        args: { Path: path.join(workspaceDir, 'src', 'app.js') },
      },
    };
    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: subagentId,
        rootConversationId: rootId,
      }),
    };

    const result = evaluateWriteGuard(payload, env, dataDir);
    assert.deepEqual(result, { decision: 'allow' });
  });
});

test('guard subprocess: scripts/guard-write.mjs outputs valid single-line strict protojson', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const rootId = 'conv-subproc-root';
    const subId = 'conv-subproc-worker';
    activateLeadMode({ conversationId: rootId, effort: 'e2e', cwd: workspaceDir }, dataDir);

    const runHook = (payload, sourceMeta) => {
      const proc = spawnSync(process.execPath, [GUARD_SCRIPT], {
        cwd: PLUGIN_ROOT,
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: {
          ...process.env,
          LEAD_MODE_DATA_DIR: dataDir,
          ANTIGRAVITY_SOURCE_METADATA: JSON.stringify(sourceMeta),
        },
      });
      assert.equal(proc.status, 0, `hook exited non-zero: ${proc.stderr}`);
      const trimmed = proc.stdout.trim();
      assert.equal(trimmed.includes('\n'), false, 'stdout must be single-line JSON');
      const parsed = JSON.parse(trimmed);
      for (const key of Object.keys(parsed)) {
        assert.ok(ALLOWED_PRE_TOOL_USE_KEYS.has(key), `unexpected protojson top-level key: ${key}`);
      }
      return parsed;
    };

    // Denied root write
    const denyOut = runHook(
      {
        conversationId: rootId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-deny',
          name: 'write_file',
          args: { Path: path.join(workspaceDir, 'src', 'index.js') },
        },
      },
      { conversationId: rootId, rootConversationId: rootId },
    );
    assert.equal(denyOut.decision, 'deny');
    assert.equal(typeof denyOut.reason, 'string');

    // Allowed subagent write
    const allowSubOut = runHook(
      {
        conversationId: subId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-allow-sub',
          name: 'write_file',
          args: { Path: path.join(workspaceDir, 'src', 'app.js') },
        },
      },
      { conversationId: subId, rootConversationId: rootId },
    );
    assert.deepEqual(allowSubOut, { decision: 'allow' });
  });
});

test('guard subprocess: invoking scripts/guard-write.mjs through a symlinked plugin root still executes', () => {
  withTempEnv(({ tmpDir, dataDir, workspaceDir, artifactDir }) => {
    const rootId = 'conv-symlink-guard-root';
    activateLeadMode({ conversationId: rootId, effort: 'sym', cwd: workspaceDir }, dataDir);

    const symlinkRoot = path.join(tmpDir, 'symlinked-plugin');
    fs.symlinkSync(PLUGIN_ROOT, symlinkRoot);
    const symlinkScript = path.join(symlinkRoot, 'scripts', 'guard-write.mjs');

    const proc = spawnSync(process.execPath, [symlinkScript], {
      cwd: symlinkRoot,
      input: JSON.stringify({
        conversationId: rootId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: {
          id: 'call-sym-deny',
          name: 'write_file',
          args: { Path: path.join(workspaceDir, 'src', 'index.js') },
        },
      }),
      encoding: 'utf8',
      env: {
        ...process.env,
        LEAD_MODE_DATA_DIR: dataDir,
        ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
          conversationId: rootId,
          rootConversationId: rootId,
        }),
      },
    });
    assert.equal(proc.status, 0);
    assert.ok(proc.stdout.trim().length > 0, 'guard-write.mjs emitted empty stdout when invoked via symlink');
    const parsed = JSON.parse(proc.stdout.trim());
    assert.equal(parsed.decision, 'deny');
  });
});
