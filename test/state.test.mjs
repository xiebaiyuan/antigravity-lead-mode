import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getDecisionsPath, listDecisions, postDecision } from '../lib/decisions.mjs';
import {
  activateLeadMode,
  atomicWriteJson,
  deactivateLeadMode,
  detectSourceContext,
  getLatestActivePath,
  getSessionStatePath,
  hashConversationId,
  isSubagentMetadata,
  listActiveSessions,
  parseSourceMetadata,
  pruneStaleInactiveFiles,
  readJsonSafe,
  readLatestActive,
  readSessionState,
  resolveConversationId,
  resolveDataDir,
  sanitizeEffort,
  withFileLock,
} from '../lib/state.mjs';
import { createTask, listTasks, resolveTasksPath } from '../lib/tasks.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-state-test-'));
  try {
    return fn(dataDir);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function collectFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

test('state: resolveDataDir respects env priority, derives from appDataDir/execDataDir, ignores placeholders, and probes fallback', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-resolve-datadir-'));
  try {
    const customLead = path.join(tmpRoot, 'custom-lead-data');
    const customPlugin = path.join(tmpRoot, 'custom-plugin-data');
    const customSidecarApp = path.join(tmpRoot, 'custom-sidecar-app');
    const customApp = path.join(tmpRoot, 'custom-app');
    const execApp = path.join(tmpRoot, 'exec-app');
    const execDataDir = path.join(execApp, 'sidecar_data', 'antigravity-lead-mode', 'lead_panel', 'data');
    fs.mkdirSync(execDataDir, { recursive: true });

    // 1. LEAD_MODE_DATA_DIR takes top priority over everything
    assert.equal(
      resolveDataDir({
        LEAD_MODE_DATA_DIR: customLead,
        PLUGIN_DATA: customPlugin,
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: customSidecarApp,
        ANTIGRAVITY_APP_DATA_DIR: customApp,
      }),
      path.resolve(customLead),
    );

    // 2. Falls back to PLUGIN_DATA when LEAD_MODE_DATA_DIR is absent or blank
    assert.equal(
      resolveDataDir({
        LEAD_MODE_DATA_DIR: '   ',
        PLUGIN_DATA: customPlugin,
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: customSidecarApp,
      }),
      path.resolve(customPlugin),
    );

    // 3. ANTIGRAVITY_SIDECAR_APP_DATA_DIR takes precedence over ANTIGRAVITY_APP_DATA_DIR
    assert.equal(
      resolveDataDir({
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: customSidecarApp,
        ANTIGRAVITY_APP_DATA_DIR: customApp,
      }),
      path.join(path.resolve(customSidecarApp), 'plugin_data', 'antigravity-lead-mode'),
    );

    // 4. ANTIGRAVITY_APP_DATA_DIR derives <appDataDir>/plugin_data/antigravity-lead-mode
    assert.equal(
      resolveDataDir({ ANTIGRAVITY_APP_DATA_DIR: customApp }),
      path.join(path.resolve(customApp), 'plugin_data', 'antigravity-lead-mode'),
    );

    // 5. ANTIGRAVITY_EXECUTABLE_DATA_DIR derives via sidecar_data ancestor
    assert.equal(
      resolveDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir }),
      path.join(path.resolve(execApp), 'plugin_data', 'antigravity-lead-mode'),
    );

    // 6. Ignores unresolved placeholders across all env variables
    const cleanHome = path.join(tmpRoot, 'home-clean');
    fs.mkdirSync(cleanHome, { recursive: true });
    const cleanLegacyDefault = path.join(
      cleanHome,
      '.gemini',
      'config',
      'plugin-data',
      'antigravity-lead-mode',
    );
    assert.equal(
      resolveDataDir({ PLUGIN_DATA: '${PLUGIN_DATA}' }, { homeDir: cleanHome }),
      cleanLegacyDefault,
    );
    assert.equal(
      resolveDataDir({ LEAD_MODE_DATA_DIR: '${LEAD_MODE_DATA_DIR}', PLUGIN_DATA: customPlugin }),
      path.resolve(customPlugin),
    );
    assert.equal(
      resolveDataDir(
        {
          LEAD_MODE_DATA_DIR: '/tmp/${PLUGIN_DATA}/sub',
          PLUGIN_DATA: '${PLUGIN_DATA}',
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '${ANTIGRAVITY_SIDECAR_APP_DATA_DIR}',
          ANTIGRAVITY_APP_DATA_DIR: customApp,
        },
        { homeDir: cleanHome },
      ),
      path.join(path.resolve(customApp), 'plugin_data', 'antigravity-lead-mode'),
    );
    assert.equal(resolveDataDir({}, { homeDir: cleanHome }), cleanLegacyDefault);

    // 7. When no env is set and ~/.gemini/antigravity/plugin_data/antigravity-lead-mode exists (and legacy absent), probe finds it
    const probeHome = path.join(tmpRoot, 'home-with-plugin-data');
    const probedAntigravityDir = path.join(
      probeHome,
      '.gemini',
      'antigravity',
      'plugin_data',
      'antigravity-lead-mode',
    );
    fs.mkdirSync(probedAntigravityDir, { recursive: true });
    assert.equal(resolveDataDir({}, { homeDir: probeHome }), probedAntigravityDir);

    // If legacy ~/.gemini/config/plugin-data/antigravity-lead-mode ALSO exists, legacy takes precedence
    const legacyInProbeHome = path.join(
      probeHome,
      '.gemini',
      'config',
      'plugin-data',
      'antigravity-lead-mode',
    );
    fs.mkdirSync(legacyInProbeHome, { recursive: true });
    assert.equal(resolveDataDir({}, { homeDir: probeHome }), legacyInProbeHome);

    // 8. Real os.homedir() fallback matches live host filesystem state deterministically
    const realHome = os.homedir();
    const realLegacy = path.join(realHome, '.gemini', 'config', 'plugin-data', 'antigravity-lead-mode');
    const realAgy = path.join(realHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-lead-mode');
    const realAgyIde = path.join(realHome, '.gemini', 'antigravity-ide', 'plugin_data', 'antigravity-lead-mode');
    const expectedRealDefault = fs.existsSync(realLegacy)
      ? realLegacy
      : fs.existsSync(realAgy)
        ? realAgy
        : fs.existsSync(realAgyIde)
          ? realAgyIde
          : realLegacy;
    assert.equal(resolveDataDir({}), expectedRealDefault);
    assert.equal(resolveDataDir({ PLUGIN_DATA: '${PLUGIN_DATA}' }), expectedRealDefault);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('state: sanitizeEffort blocks path traversal and strips illegal characters', () => {
  assert.equal(sanitizeEffort('sprint-42'), 'sprint-42');
  assert.equal(sanitizeEffort('任务_v1.2'), '任务_v1.2');
  assert.equal(sanitizeEffort('  '), 'default');
  assert.equal(sanitizeEffort(null), 'default');
  assert.equal(sanitizeEffort(undefined), 'default');

  const escaped1 = sanitizeEffort('../../etc/passwd');
  assert.equal(escaped1.includes('..'), false);
  assert.equal(escaped1.includes('/'), false);
  assert.equal(escaped1.includes('\\'), false);
  assert.equal(escaped1, 'etc-passwd');

  const escaped2 = sanitizeEffort('foo\\..\\bar/baz?*:|"<>');
  assert.equal(escaped2.includes('..'), false);
  assert.equal(escaped2.includes('/'), false);
  assert.equal(escaped2.includes('\\'), false);
  assert.equal(escaped2, 'foo---bar-baz');
  assert.match(escaped2, /^[a-zA-Z0-9._\u4e00-\u9fff-]+$/);

  assert.equal(sanitizeEffort('../../../'), 'default');

  // Guard invalid activate/deactivate arguments
  assert.throws(() => activateLeadMode({}), /non-empty conversationId/);
  assert.throws(() => deactivateLeadMode(''), /non-empty conversationId/);
});

test('state: multi-session isolation and deactivate fallback to remaining active session', () => {
  withTempDataDir((dataDir) => {
    const convA = 'conv-multi-A';
    const convB = 'conv-multi-B';
    const convC = 'conv-multi-C';

    // Activate A then B
    activateLeadMode({ conversationId: convA, effort: 'eff-a' }, dataDir);
    assert.equal(readLatestActive(dataDir)?.conversationId, convA);
    assert.equal(readLatestActive(dataDir)?.active, true);

    activateLeadMode({ conversationId: convB, effort: 'eff-b' }, dataDir);
    assert.equal(readLatestActive(dataDir)?.conversationId, convB);
    assert.equal(readLatestActive(dataDir)?.active, true);
    assert.equal(listActiveSessions(dataDir).length, 2);

    // Activate C as well, then deactivate non-latest A -> latest remains C
    activateLeadMode({ conversationId: convC, effort: 'eff-c' }, dataDir);
    assert.equal(readLatestActive(dataDir)?.conversationId, convC);

    deactivateLeadMode(convA, dataDir);
    assert.equal(readSessionState(convA, dataDir)?.active, false);
    assert.equal(readLatestActive(dataDir)?.conversationId, convC);
    assert.equal(readLatestActive(dataDir)?.active, true);

    // Deactivate C (the latest) -> falls back to remaining active B
    deactivateLeadMode(convC, dataDir);
    const afterDeactC = readLatestActive(dataDir);
    assert.equal(afterDeactC?.conversationId, convB);
    assert.equal(afterDeactC?.active, true);
    assert.equal(afterDeactC?.effort, 'eff-b');

    // Deactivate B (last active) -> active-latest.json marked active: false
    deactivateLeadMode(convB, dataDir);
    const afterDeactB = readLatestActive(dataDir);
    assert.equal(afterDeactB?.conversationId, convB);
    assert.equal(afterDeactB?.active, false);
    assert.deepEqual(listActiveSessions(dataDir), []);
  });
});

test('state: resolveConversationId enforces unambiguous write protection across multiple active sessions', () => {
  withTempDataDir((dataDir) => {
    const convA = 'conv-ambig-alpha';
    const convB = 'conv-ambig-beta';
    const emptyEnv = { LEAD_MODE_DATA_DIR: dataDir };

    // No sessions -> null
    assert.equal(resolveConversationId({}, emptyEnv, dataDir), null);

    // Single active session -> auto-resolves even with requireUnambiguousForWrite: true
    activateLeadMode({ conversationId: convA, effort: 'a' }, dataDir);
    assert.equal(
      resolveConversationId({}, emptyEnv, dataDir, { requireUnambiguousForWrite: true }),
      convA,
    );
    // Alternate signature: resolveConversationId(explicitId, dataDir, options)
    assert.equal(
      resolveConversationId(null, dataDir, { requireUnambiguousForWrite: true, env: emptyEnv }),
      convA,
    );

    // Second active session -> ambiguous write throws containing both IDs
    activateLeadMode({ conversationId: convB, effort: 'b' }, dataDir);
    assert.throws(
      () => resolveConversationId({}, emptyEnv, dataDir, { requireUnambiguousForWrite: true }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes(convA), `expected error to include ${convA}: ${err.message}`);
        assert.ok(err.message.includes(convB), `expected error to include ${convB}: ${err.message}`);
        return true;
      },
    );

    // Explicit conversation_id succeeds even when both A and B are active
    assert.equal(
      resolveConversationId(
        { conversation_id: convA },
        emptyEnv,
        dataDir,
        { requireUnambiguousForWrite: true },
      ),
      convA,
    );
    assert.equal(
      resolveConversationId(convA, dataDir, { requireUnambiguousForWrite: true, env: emptyEnv }),
      convA,
    );

    // Read-only fallback (requireUnambiguousForWrite: false) resolves to latest active (convB)
    assert.equal(
      resolveConversationId({}, emptyEnv, dataDir, { requireUnambiguousForWrite: false }),
      convB,
    );

    // Metadata takes precedence over active sessions scan
    const metaEnv = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: 'sub-1',
        rootConversationId: convA,
      }),
    };
    assert.equal(
      resolveConversationId({}, metaEnv, dataDir, { requireUnambiguousForWrite: true }),
      convA,
    );

    // Deactivate B -> back to single active A -> unambiguous write succeeds again
    deactivateLeadMode(convB, dataDir);
    assert.equal(
      resolveConversationId({}, emptyEnv, dataDir, { requireUnambiguousForWrite: true }),
      convA,
    );

    // Deactivate A -> 0 active sessions -> falls back to active-latest.json
    deactivateLeadMode(convA, dataDir);
    assert.equal(resolveConversationId({}, emptyEnv, dataDir), convA);
  });
});

test('state: isSubagentMetadata, parseSourceMetadata, and detectSourceContext classify roles accurately', () => {
  assert.equal(isSubagentMetadata(null), false);
  assert.equal(isSubagentMetadata({}), false);
  assert.equal(isSubagentMetadata({ conversationId: 'conv-1' }), false);
  assert.equal(isSubagentMetadata({ conversationId: 'conv-1', rootConversationId: 'conv-1' }), false);
  assert.equal(isSubagentMetadata({ conversationId: '  conv-1  ', rootConversationId: 'conv-1' }), false);
  assert.equal(isSubagentMetadata({ conversationId: 'sub-1', rootConversationId: 'root-1' }), true);

  assert.equal(parseSourceMetadata({ ANTIGRAVITY_SOURCE_METADATA: 'not-json' }), null);
  assert.deepEqual(
    parseSourceMetadata({ ANTIGRAVITY_SOURCE_METADATA: '{"conversationId":"c1"}' }),
    { conversationId: 'c1' },
  );

  withTempDataDir((dataDir) => {
    const rootId = 'conv-ctx-root';
    const subId = 'conv-ctx-sub';
    activateLeadMode({ conversationId: rootId, effort: 'ctx' }, dataDir);

    const rootCtx = detectSourceContext(
      { conversationId: rootId },
      {
        ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
          conversationId: rootId,
          rootConversationId: rootId,
        }),
      },
      dataDir,
    );
    assert.equal(rootCtx.role, 'lead_root');
    assert.equal(rootCtx.isLeadRoot, true);
    assert.equal(rootCtx.isSubagent, false);

    const subCtx = detectSourceContext(
      { conversationId: subId },
      {
        ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
          conversationId: subId,
          rootConversationId: rootId,
        }),
      },
      dataDir,
    );
    assert.equal(subCtx.role, 'lead_teammate');
    assert.equal(subCtx.isLeadTeammate, true);
    assert.equal(subCtx.isSubagent, true);
    assert.equal(subCtx.isLeadRoot, false);

    // Fallback to ANTIGRAVITY_CONVERSATION_ID / ANTIGRAVITY_ROOT_CONVERSATION_ID when SOURCE_METADATA is absent
    const envRootCtx = detectSourceContext(
      {},
      { ANTIGRAVITY_CONVERSATION_ID: rootId },
      dataDir,
    );
    assert.equal(envRootCtx.role, 'lead_root');
    assert.equal(envRootCtx.currentId, rootId);
    assert.equal(envRootCtx.rootId, rootId);
    assert.equal(envRootCtx.isLeadRoot, true);

    const envSubCtx = detectSourceContext(
      {},
      {
        ANTIGRAVITY_CONVERSATION_ID: subId,
        ANTIGRAVITY_ROOT_CONVERSATION_ID: rootId,
      },
      dataDir,
    );
    assert.equal(envSubCtx.role, 'lead_teammate');
    assert.equal(envSubCtx.currentId, subId);
    assert.equal(envSubCtx.rootId, rootId);
    assert.equal(envSubCtx.isLeadTeammate, true);
    assert.equal(envSubCtx.isSubagent, true);

    // Unresolved placeholders in env fallback IDs are ignored safely
    const placeholderCtx = detectSourceContext(
      {},
      {
        ANTIGRAVITY_CONVERSATION_ID: '${ANTIGRAVITY_CONVERSATION_ID}',
        ANTIGRAVITY_ROOT_CONVERSATION_ID: '${ANTIGRAVITY_ROOT_CONVERSATION_ID}',
      },
      dataDir,
    );
    assert.equal(placeholderCtx.role, 'normal');
    assert.equal(placeholderCtx.currentId, null);
    assert.equal(placeholderCtx.rootId, null);
  });
});

test('state: withFileLock auto-reclaims stale mtime lock and dead-PID (ESRCH) lock, and times out on live lock', () => {
  withTempDataDir((dataDir) => {
    const target = path.join(dataDir, 'resource.json');
    const lockPath = `${target}.lock`;

    // 1. Stale mtime lock (even with live PID = process.pid) is reclaimed when age > staleMs
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: new Date(Date.now() - 60000).toISOString() }),
      'utf8',
    );
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, past, past);

    let ranStale = false;
    const staleVal = withFileLock(
      target,
      () => {
        ranStale = true;
        return 'ok-stale';
      },
      { staleMs: 100, timeoutMs: 2000 },
    );
    assert.equal(ranStale, true);
    assert.equal(staleVal, 'ok-stale');
    assert.equal(fs.existsSync(lockPath), false, 'lock file should be removed after release');

    // 2. Dead PID (ESRCH) lock with fresh mtime and large staleMs is reclaimed immediately
    const shortChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
    const deadPid = shortChild.pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);
    // Verify the spawned PID is indeed dead (ESRCH)
    assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' });

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, createdAt: new Date().toISOString() }),
      'utf8',
    );

    let ranDeadPid = false;
    const deadVal = withFileLock(
      target,
      () => {
        ranDeadPid = true;
        return 'ok-dead-pid';
      },
      { staleMs: 60000, timeoutMs: 2000 },
    );
    assert.equal(ranDeadPid, true);
    assert.equal(deadVal, 'ok-dead-pid');
    assert.equal(fs.existsSync(lockPath), false, 'lock file should be cleaned after dead-PID recovery');

    // 3. Fresh lock held by live PID (process.pid) times out cleanly
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'live-other', createdAt: new Date().toISOString() }),
      'utf8',
    );
    try {
      assert.throws(
        () => withFileLock(target, () => 'never', { staleMs: 60000, timeoutMs: 60, initialWaitMs: 10 }),
        /Timed out/,
      );
    } finally {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    }

    // 4. Token ownership prevents finally from deleting another holder's lock or an unreadable/empty lock
    let observedToken = null;
    withFileLock(target, () => {
      const info = readJsonSafe(lockPath, null);
      assert.equal(info?.pid, process.pid);
      assert.match(String(info?.token || ''), /^[a-f0-9]{8}$/);
      observedToken = info.token;
      // Simulate lock replaced by another holder with different token
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, token: 'replaced-token', createdAt: new Date().toISOString() }),
        'utf8',
      );
    });
    assert.ok(observedToken);
    assert.equal(fs.existsSync(lockPath), true, 'finally must not delete a lock whose token does not match');
    assert.equal(readJsonSafe(lockPath, null)?.token, 'replaced-token');
    fs.unlinkSync(lockPath);

    withFileLock(target, () => {
      // Simulate empty/corrupt lock file (another process mid-write)
      fs.writeFileSync(lockPath, '', 'utf8');
    });
    assert.equal(fs.existsSync(lockPath), true, 'finally must not delete an empty/unreadable lock file');
    fs.unlinkSync(lockPath);
  });
});

test('state: cross-process file lock concurrency stress (8 workers × 5 tasks + 5 decisions)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-stress-test-'));
  try {
    const convId = 'conv-stress-lock';
    const workerCount = 8;
    const itemsPerWorker = 5;

    const tasksModuleUrl = pathToFileURL(path.join(PLUGIN_ROOT, 'lib', 'tasks.mjs')).href;
    const decisionsModuleUrl = pathToFileURL(path.join(PLUGIN_ROOT, 'lib', 'decisions.mjs')).href;

    const workerScript = `
      import { createTask } from ${JSON.stringify(tasksModuleUrl)};
      import { postDecision } from ${JSON.stringify(decisionsModuleUrl)};
      const dataDir = process.argv[1];
      const convId = process.argv[2];
      const workerIdx = process.argv[3];
      const count = Number(process.argv[4]);
      for (let i = 0; i < count; i += 1) {
        createTask(
          { conversationId: convId },
          { subject: \`W\${workerIdx}-Task-\${i}\`, owner: \`worker-\${workerIdx}\` },
          dataDir,
        );
        postDecision(
          convId,
          { title: \`W\${workerIdx}-Dec-\${i}\`, question: \`Q-\${workerIdx}-\${i}\`, kind: 'freeform' },
          dataDir,
        );
      }
    `;

    const children = [];
    for (let w = 0; w < workerCount; w += 1) {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', workerScript, dataDir, convId, String(w), String(itemsPerWorker)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      children.push(
        new Promise((resolve, reject) => {
          let stderr = '';
          child.stderr.setEncoding('utf8');
          child.stderr.on('data', (chunk) => {
            stderr += chunk;
          });
          child.on('error', reject);
          child.on('close', (code) => resolve({ worker: w, code, stderr }));
        }),
      );
    }

    const results = await Promise.all(children);
    for (const res of results) {
      assert.equal(res.code, 0, `worker ${res.worker} failed (code=${res.code}): ${res.stderr}`);
      assert.equal(res.stderr, '', `worker ${res.worker} wrote stderr: ${res.stderr}`);
    }

    const expectedTotal = workerCount * itemsPerWorker;

    // Verify tasks
    const { tasks } = listTasks({ conversationId: convId }, {}, dataDir);
    assert.equal(tasks.length, expectedTotal);
    const taskIds = new Set(tasks.map((t) => t.id));
    assert.equal(taskIds.size, expectedTotal, 'all task IDs must be strictly unique');

    // Verify decisions
    const decisions = listDecisions(convId, { status: 'all' }, dataDir);
    assert.equal(decisions.length, expectedTotal);
    const decIds = new Set(decisions.map((d) => d.id));
    assert.equal(decIds.size, expectedTotal, 'all decision IDs must be strictly unique');

    // Verify zero leftover .lock or .tmp files anywhere in dataDir
    const allFiles = collectFilesRecursive(dataDir);
    const leftovers = allFiles.filter((f) => f.endsWith('.lock') || f.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], `found leftover lock/tmp files: ${leftovers.join(', ')}`);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('state: pruneStaleInactiveFiles cleans expired inactive sessions + orphans, keeps active/fresh/latest, respects TTL=0', () => {
  withTempDataDir((dataDir) => {
    const expiredInactive = 'conv-expired-inactive';
    const freshInactive = 'conv-fresh-inactive';
    const expiredActive = 'conv-expired-active';

    // 1. Setup expired inactive session with decisions + tasks
    activateLeadMode({ conversationId: expiredInactive, effort: 'old' }, dataDir);
    postDecision(expiredInactive, { title: 'Old dec', question: 'Q' }, dataDir);
    createTask({ conversationId: expiredInactive }, { subject: 'Old task' }, dataDir);
    deactivateLeadMode(expiredInactive, dataDir);

    // 2. Setup fresh inactive session with decisions + tasks
    activateLeadMode({ conversationId: freshInactive, effort: 'fresh' }, dataDir);
    postDecision(freshInactive, { title: 'Fresh dec', question: 'Q' }, dataDir);
    createTask({ conversationId: freshInactive }, { subject: 'Fresh task' }, dataDir);
    deactivateLeadMode(freshInactive, dataDir);

    // 3. Setup active session (whose session file mtime will also be backdated to prove active is never deleted)
    activateLeadMode({ conversationId: expiredActive, effort: 'live' }, dataDir);
    postDecision(expiredActive, { title: 'Live dec', question: 'Q' }, dataDir);
    createTask({ conversationId: expiredActive }, { subject: 'Live task' }, dataDir);

    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000); // 40 days ago
    const expiredInactiveSessionPath = getSessionStatePath(expiredInactive, dataDir);
    const expiredActiveSessionPath = getSessionStatePath(expiredActive, dataDir);
    fs.utimesSync(expiredInactiveSessionPath, oldDate, oldDate);
    fs.utimesSync(expiredActiveSessionPath, oldDate, oldDate);

    const expiredDecPath = getDecisionsPath(expiredInactive, dataDir);
    const expiredTaskPath = resolveTasksPath({ conversationId: expiredInactive }, dataDir).storagePath;
    const latestPath = getLatestActivePath(dataDir);

    assert.ok(fs.existsSync(expiredInactiveSessionPath));
    assert.ok(fs.existsSync(expiredDecPath));
    assert.ok(fs.existsSync(expiredTaskPath));
    assert.ok(fs.existsSync(latestPath));

    // When LEAD_MODE_TTL_DAYS=0, cleanup is disabled and nothing is deleted
    const disabledRes = pruneStaleInactiveFiles(dataDir, { env: { LEAD_MODE_TTL_DAYS: '0' } });
    assert.equal(disabledRes.prunedSessions, 0);
    assert.deepEqual(disabledRes.prunedFiles, []);
    assert.ok(fs.existsSync(expiredInactiveSessionPath));

    // Default TTL (30 days): prunes expiredInactive + its decisions/tasks, preserves everything else
    const prunedRes = pruneStaleInactiveFiles(dataDir, { env: {} });
    assert.equal(prunedRes.prunedSessions, 1);
    assert.equal(prunedRes.prunedFiles.length, 3);
    assert.equal(fs.existsSync(expiredInactiveSessionPath), false);
    assert.equal(fs.existsSync(expiredDecPath), false);
    assert.equal(fs.existsSync(expiredTaskPath), false);

    // Active session (even old mtime), fresh inactive session, and active-latest.json must remain
    assert.ok(fs.existsSync(expiredActiveSessionPath));
    assert.ok(fs.existsSync(getDecisionsPath(expiredActive, dataDir)));
    assert.ok(fs.existsSync(resolveTasksPath({ conversationId: expiredActive }, dataDir).storagePath));
    assert.ok(fs.existsSync(getSessionStatePath(freshInactive, dataDir)));
    assert.ok(fs.existsSync(getDecisionsPath(freshInactive, dataDir)));
    assert.ok(fs.existsSync(resolveTasksPath({ conversationId: freshInactive }, dataDir).storagePath));
    assert.ok(fs.existsSync(latestPath));

    // Locked expired inactive session is skipped cleanly without deleting
    const lockedInactive = 'conv-expired-locked';
    activateLeadMode({ conversationId: lockedInactive, effort: 'locked' }, dataDir);
    deactivateLeadMode(lockedInactive, dataDir);
    const lockedSessionPath = getSessionStatePath(lockedInactive, dataDir);
    fs.utimesSync(lockedSessionPath, oldDate, oldDate);
    const lockPath = `${lockedSessionPath}.lock`;
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'held-live', createdAt: new Date().toISOString() }),
      'utf8',
    );
    try {
      const skippedRes = pruneStaleInactiveFiles(dataDir, { env: {} });
      assert.equal(skippedRes.prunedSessions, 0);
      assert.equal(fs.existsSync(lockedSessionPath), true, 'locked expired session must be skipped');
    } finally {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    }
  });
});

test('state: readJsonSafe and atomicWriteJson handle missing, empty, invalid, and valid files cleanly', () => {
  withTempDataDir((dataDir) => {
    const filePath = path.join(dataDir, 'nested', 'sample.json');
    assert.equal(readJsonSafe(filePath, 'fallback'), 'fallback');

    atomicWriteJson(filePath, { hello: 'world', count: 42 });
    assert.deepEqual(readJsonSafe(filePath, null), { hello: 'world', count: 42 });

    // Empty file and corrupt JSON return fallback
    fs.writeFileSync(filePath, '   \n', 'utf8');
    assert.deepEqual(readJsonSafe(filePath, { empty: true }), { empty: true });

    fs.writeFileSync(filePath, '{corrupt', 'utf8');
    assert.equal(readJsonSafe(filePath, null), null);

    // hashConversationId deterministic 64-hex sha256
    assert.match(hashConversationId('conv-1'), /^[a-f0-9]{64}$/);
  });
});

test('state: activateLeadMode, deactivateLeadMode, and listActiveSessions persist, preserve, and fall back goal cleanly', () => {
  withTempDataDir((dataDir) => {
    const convA = 'conv-goal-A';
    const convB = 'conv-goal-B';
    const convNoGoal = 'conv-goal-none';

    // 1. Activate A with goal (trimmed) -> persisted to session JSON and active-latest.json
    const stateA1 = activateLeadMode(
      { conversationId: convA, effort: 'eff-a', goal: '  交付多会话目标展示与日志发现  ' },
      dataDir,
    );
    assert.equal(stateA1.goal, '交付多会话目标展示与日志发现');
    assert.equal(readSessionState(convA, dataDir)?.goal, '交付多会话目标展示与日志发现');
    assert.equal(readLatestActive(dataDir)?.goal, '交付多会话目标展示与日志发现');

    // 2. Re-activate A without goal (undefined / blank) -> preserves existing goal
    const stateA2 = activateLeadMode({ conversationId: convA, effort: 'eff-a' }, dataDir);
    assert.equal(stateA2.goal, '交付多会话目标展示与日志发现');
    assert.equal(readSessionState(convA, dataDir)?.goal, '交付多会话目标展示与日志发现');
    assert.equal(readLatestActive(dataDir)?.goal, '交付多会话目标展示与日志发现');

    const stateA3 = activateLeadMode({ conversationId: convA, effort: 'eff-a', goal: '   ' }, dataDir);
    assert.equal(stateA3.goal, '交付多会话目标展示与日志发现');

    // 3. Activate B with its own goal, and convNoGoal without goal
    activateLeadMode({ conversationId: convNoGoal, effort: 'eff-none' }, dataDir);
    activateLeadMode({ conversationId: convB, effort: 'eff-b', goal: '重构决策箱前端状态管理' }, dataDir);
    assert.equal(readLatestActive(dataDir)?.conversationId, convB);
    assert.equal(readLatestActive(dataDir)?.goal, '重构决策箱前端状态管理');

    // 4. listActiveSessions includes goal for every active session (null when unset)
    const activeList = listActiveSessions(dataDir);
    assert.equal(activeList.length, 3);
    const byId = new Map(activeList.map((s) => [s.conversationId, s]));
    assert.equal(byId.get(convA)?.goal, '交付多会话目标展示与日志发现');
    assert.equal(byId.get(convB)?.goal, '重构决策箱前端状态管理');
    assert.equal(byId.get(convNoGoal)?.goal, null);

    // Deactivate convNoGoal first so only convA and convB remain active
    deactivateLeadMode(convNoGoal, dataDir);
    assert.equal(readSessionState(convNoGoal, dataDir)?.goal, null);

    // 5. Deactivate B (latest) -> B preserves historical goal, active-latest.json falls back to A with A's goal
    const deactB = deactivateLeadMode(convB, dataDir);
    assert.equal(deactB.active, false);
    assert.equal(deactB.goal, '重构决策箱前端状态管理');
    assert.equal(readSessionState(convB, dataDir)?.goal, '重构决策箱前端状态管理');

    const latestAfterB = readLatestActive(dataDir);
    assert.equal(latestAfterB?.conversationId, convA);
    assert.equal(latestAfterB?.active, true);
    assert.equal(latestAfterB?.goal, '交付多会话目标展示与日志发现');

    // 6. Deactivate A (last active) -> preserves historical goal on session JSON and marks latest inactive
    const deactA = deactivateLeadMode(convA, dataDir);
    assert.equal(deactA.active, false);
    assert.equal(deactA.goal, '交付多会话目标展示与日志发现');
    assert.equal(readSessionState(convA, dataDir)?.goal, '交付多会话目标展示与日志发现');
    const latestAfterA = readLatestActive(dataDir);
    assert.equal(latestAfterA?.conversationId, convA);
    assert.equal(latestAfterA?.active, false);
    assert.equal(latestAfterA?.goal, '交付多会话目标展示与日志发现');
  });
});
