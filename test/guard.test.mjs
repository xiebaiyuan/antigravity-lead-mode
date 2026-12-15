import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateWriteGuard } from '../lib/guard.mjs';
import { activateLeadMode, deactivateLeadMode } from '../lib/state.mjs';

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
    fs.symlinkSync(
      path.resolve(PLUGIN_ROOT),
      symlinkRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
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

test('guard: symlink escape and dangling symlink inside .scratch are denied; legitimate .scratch -> externalDir is allowed', (t) => {
  withTempEnv(({ tmpDir, dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-symlink-escape';
    activateLeadMode({ conversationId: convId, effort: 'sym-sec', cwd: workspaceDir }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    const scratchDir = path.join(workspaceDir, '.scratch');
    const srcDir = path.join(workspaceDir, 'src');
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'index.js'), 'export const x = 1;\n', 'utf8');

    // 1. Directory symlink escape: .scratch/src-link -> ../src (junction on Windows)
    const isWin = process.platform === 'win32';
    fs.symlinkSync(
      isWin ? path.resolve(srcDir) : path.join('..', 'src'),
      path.join(scratchDir, 'src-link'),
      isWin ? 'junction' : 'dir',
    );

    const dirEscapeRes = evaluateWriteGuard(
      {
        conversationId: convId,
        cwd: workspaceDir,
        workspacePaths: [workspaceDir],
        artifactDirectoryPath: artifactDir,
        toolCall: { id: 'call-sym-dir', name: 'write_file', args: { Path: '.scratch/src-link/nested/evil.js' } },
      },
      env,
      dataDir,
    );
    assert.equal(dirEscapeRes.decision, 'deny', 'expected directory symlink escape to be denied');

    // 2. Legitimate .scratch -> externalDir symlink (e.g., obsidian-docs/scratch)
    const externalWorkspace = path.join(tmpDir, 'workspace-ext');
    const externalScratch = path.join(tmpDir, 'external-scratch');
    fs.mkdirSync(externalWorkspace, { recursive: true });
    fs.mkdirSync(externalScratch, { recursive: true });
    fs.symlinkSync(
      path.resolve(externalScratch),
      path.join(externalWorkspace, '.scratch'),
      isWin ? 'junction' : 'dir',
    );

    const convExt = 'conv-lead-ext-scratch';
    activateLeadMode({ conversationId: convExt, effort: 'ext-e', cwd: externalWorkspace }, dataDir);
    const envExt = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convExt,
        rootConversationId: convExt,
      }),
    };

    for (const allowedTarget of [
      '.scratch/ext-e/tasks.json',
      path.join(externalWorkspace, '.scratch', 'ext-e', 'tasks.json'),
      path.join(externalScratch, 'ext-e', 'tasks.json'),
    ]) {
      const res = evaluateWriteGuard(
        {
          conversationId: convExt,
          cwd: externalWorkspace,
          workspacePaths: [externalWorkspace],
          artifactDirectoryPath: artifactDir,
          toolCall: { id: 'call-ext-ok', name: 'write_file', args: { Path: allowedTarget } },
        },
        envExt,
        dataDir,
      );
      assert.deepEqual(
        res,
        { decision: 'allow' },
        `expected external .scratch symlink write "${allowedTarget}" to be allowed`,
      );
    }

    // 3. Existing & dangling file symlink escapes (may require elevated privileges on Windows)
    try {
      // Existing target symlink escape: .scratch/escape -> ../src/index.js
      fs.symlinkSync(path.join('..', 'src', 'index.js'), path.join(scratchDir, 'escape'), 'file');
      // Dangling symlink escape: .scratch/dangling -> ../src/new.js
      fs.symlinkSync(path.join('..', 'src', 'new.js'), path.join(scratchDir, 'dangling'), 'file');
    } catch (err) {
      if (isWin && err?.code === 'EPERM') {
        t.skip('Windows file symlink requires Developer Mode or elevated privileges');
        return;
      }
      throw err;
    }

    for (const target of [
      '.scratch/escape',
      path.join(workspaceDir, '.scratch', 'escape'),
      '.scratch/dangling',
      path.join(workspaceDir, '.scratch', 'dangling'),
    ]) {
      const res = evaluateWriteGuard(
        {
          conversationId: convId,
          cwd: workspaceDir,
          workspacePaths: [workspaceDir],
          artifactDirectoryPath: artifactDir,
          toolCall: { id: 'call-sym', name: 'write_file', args: { Path: target } },
        },
        env,
        dataDir,
      );
      assert.equal(res.decision, 'deny', `expected symlink escape "${target}" to be denied`);
    }
  });
});

test('guard: symlinked workspace root and macOS /var vs /private/var path normalization do not falsely deny', () => {
  withTempEnv(({ tmpDir, dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-path-norm';
    const wsLink = path.join(tmpDir, 'ws-symlink');
    fs.symlinkSync(
      path.resolve(workspaceDir),
      wsLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    fs.mkdirSync(path.join(workspaceDir, '.scratch'), { recursive: true });

    activateLeadMode({ conversationId: convId, effort: 'norm', cwd: wsLink }, dataDir);
    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    // Real path target when cwd is symlinked workspace root
    const realTarget = path.join(fs.realpathSync(workspaceDir), '.scratch', 'norm', 'tasks.json');
    const res1 = evaluateWriteGuard(
      {
        conversationId: convId,
        cwd: wsLink,
        workspacePaths: [wsLink],
        artifactDirectoryPath: artifactDir,
        toolCall: { id: 'call-norm-1', name: 'write_file', args: { Path: realTarget } },
      },
      env,
      dataDir,
    );
    assert.deepEqual(res1, { decision: 'allow' });

    // Symlink target when cwd is real path
    const symTarget = path.join(wsLink, '.scratch', 'norm', 'tasks.json');
    const res2 = evaluateWriteGuard(
      {
        conversationId: convId,
        cwd: fs.realpathSync(workspaceDir),
        workspacePaths: [fs.realpathSync(workspaceDir)],
        artifactDirectoryPath: artifactDir,
        toolCall: { id: 'call-norm-2', name: 'write_file', args: { Path: symTarget } },
      },
      env,
      dataDir,
    );
    assert.deepEqual(res2, { decision: 'allow' });

    // On macOS, explicitly mix /var/... and /private/var/... prefixes when tmpdir resides under /var
    if (process.platform === 'darwin') {
      const realWs = fs.realpathSync(workspaceDir);
      if (realWs.startsWith('/private/var/')) {
        const varWs = realWs.slice('/private'.length);
        const resMac = evaluateWriteGuard(
          {
            conversationId: convId,
            cwd: varWs,
            workspacePaths: [varWs],
            artifactDirectoryPath: artifactDir,
            toolCall: {
              id: 'call-norm-mac',
              name: 'write_file',
              args: { Path: path.join(realWs, '.scratch', 'norm', 'mac.md') },
            },
          },
          env,
          dataDir,
        );
        assert.deepEqual(resMac, { decision: 'allow' });
      }
    }
  });
});

test('guard: write tools with missing path argument fail closed (deny), and non-write tools are allowed', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-fail-closed';
    activateLeadMode({ conversationId: convId, effort: 'fc', cwd: workspaceDir }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    for (const toolName of ['write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content']) {
      for (const badArgs of [{}, { content: 'hello' }, { unknownKey: '.scratch/ok.md' }, { Path: '   ' }]) {
        const res = evaluateWriteGuard(
          {
            conversationId: convId,
            cwd: workspaceDir,
            workspacePaths: [workspaceDir],
            artifactDirectoryPath: artifactDir,
            toolCall: { id: 'call-missing-path', name: toolName, args: badArgs },
          },
          env,
          dataDir,
        );
        assert.equal(res.decision, 'deny', `expected fail-closed deny for ${toolName} with ${JSON.stringify(badArgs)}`);
        assert.match(res.reason, /fail-closed|无法识别写目标路径/);
      }
    }

    // Non-write tool is allowed
    const readRes = evaluateWriteGuard(
      {
        conversationId: convId,
        cwd: workspaceDir,
        toolCall: { id: 'call-read', name: 'read_file', args: { Path: 'src/index.js' } },
      },
      env,
      dataDir,
    );
    assert.deepEqual(readRes, { decision: 'allow' });
  });
});

test('guard: deactivating Lead mode restores allow for business files; malformed stdin to guard-write.mjs does not crash', () => {
  withTempEnv(({ dataDir, workspaceDir, artifactDir }) => {
    const convId = 'conv-lead-deact-allow';
    activateLeadMode({ conversationId: convId, effort: 'deact', cwd: workspaceDir }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };

    const payload = {
      conversationId: convId,
      cwd: workspaceDir,
      workspacePaths: [workspaceDir],
      artifactDirectoryPath: artifactDir,
      toolCall: {
        id: 'call-biz',
        name: 'write_file',
        args: { Path: path.join(workspaceDir, 'src', 'index.js') },
      },
    };

    assert.equal(evaluateWriteGuard(payload, env, dataDir).decision, 'deny');

    deactivateLeadMode(convId, dataDir);
    assert.deepEqual(evaluateWriteGuard(payload, env, dataDir), { decision: 'allow' });

    // Malformed / empty stdin to scripts/guard-write.mjs
    for (const rawInput of ['{not valid json', '', '   \n']) {
      const proc = spawnSync(process.execPath, [GUARD_SCRIPT], {
        cwd: PLUGIN_ROOT,
        input: rawInput,
        encoding: 'utf8',
        env: { ...process.env, LEAD_MODE_DATA_DIR: dataDir },
      });
      assert.equal(proc.status, 0, `expected exit 0 for malformed stdin: ${proc.stderr}`);
      const parsed = JSON.parse(proc.stdout.trim());
      assert.deepEqual(parsed, { decision: 'allow' });
    }
  });
});
