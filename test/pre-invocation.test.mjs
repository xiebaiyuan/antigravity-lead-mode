import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { postDecision } from '../lib/decisions.mjs';
import { activateLeadMode } from '../lib/state.mjs';
import { evaluatePreInvocation } from '../scripts/pre-invocation.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PRE_INVOCATION_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'pre-invocation.mjs');

const ALLOWED_PRE_INVOCATION_KEYS = new Set(['injectSteps', 'terminationBehavior']);

function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-pre-inv-test-'));
  try {
    return fn(dataDir);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('pre-invocation: normal inactive session outputs {}', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-normal-pre';
    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    };
    const out = evaluatePreInvocation({ conversationId: convId, invocationNum: 0 }, env, dataDir);
    assert.deepEqual(out, {});
  });
});

test('pre-invocation: active Lead root injects Lead reminder and pending count at invocationNum=0, {} at invocationNum=1', () => {
  withTempDataDir((dataDir) => {
    const rootId = 'conv-lead-pre-root';
    activateLeadMode({ conversationId: rootId, effort: 'sprint-42' }, dataDir);
    postDecision(rootId, { title: 'Choice A', question: 'Pick A or B?' }, dataDir);
    postDecision(rootId, { title: 'Choice B', question: 'Pick X or Y?' }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: rootId,
        rootConversationId: rootId,
      }),
    };

    const out0 = evaluatePreInvocation({ conversationId: rootId, invocationNum: 0 }, env, dataDir);
    assert.ok(Array.isArray(out0.injectSteps));
    assert.equal(out0.injectSteps.length, 1);
    const msg = out0.injectSteps[0]?.systemMessage?.systemMessage;
    assert.equal(typeof msg, 'string');
    assert.match(msg, /Lead/);
    assert.match(msg, /sprint-42/);
    assert.match(msg, /2 条待拍板/);

    const out1 = evaluatePreInvocation({ conversationId: rootId, invocationNum: 1 }, env, dataDir);
    assert.deepEqual(out1, {});
  });
});

test('pre-invocation: Lead subagent gets TEAMMATE_CLOSING_SECTION at invocationNum=0 and {} at invocationNum=1', () => {
  withTempDataDir((dataDir) => {
    const rootId = 'conv-lead-root-parent';
    const subId = 'conv-lead-subagent-child';
    activateLeadMode({ conversationId: rootId, effort: 'feature-x' }, dataDir);

    const env = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: subId,
        rootConversationId: rootId,
      }),
    };

    const out0 = evaluatePreInvocation({ conversationId: subId, invocationNum: 0 }, env, dataDir);
    assert.ok(Array.isArray(out0.injectSteps));
    assert.equal(out0.injectSteps.length, 1);
    const msg = out0.injectSteps[0]?.systemMessage?.systemMessage;
    assert.equal(typeof msg, 'string');
    assert.match(msg, /TEAMMATE_CLOSING_SECTION/);
    assert.match(msg, /worklog/);
    assert.match(msg, /DONE/);
    assert.match(msg, /DONE_WITH_CONCERNS/);
    assert.match(msg, /BLOCKED/);
    assert.match(msg, /NEEDS_CONTEXT/);
    assert.ok(
      msg.includes('1) 结论 2) 文件清单 3) 验收输出 4) 偏离规格的地方'),
      `expected unified 4-section closing template, got: ${msg}`,
    );
    assert.ok(
      msg.includes('具写权限的执行成员第一步先建立 .scratch/feature-x/worklog-<mate>.md；只读成员无需建档'),
      `expected read-only vs write worklog distinction, got: ${msg}`,
    );

    const out1 = evaluatePreInvocation({ conversationId: subId, invocationNum: 1 }, env, dataDir);
    assert.deepEqual(out1, {});
  });
});

test('pre-invocation subprocess: scripts/pre-invocation.mjs emits strict protojson', () => {
  withTempDataDir((dataDir) => {
    const rootId = 'conv-subproc-pre-root';
    const subId = 'conv-subproc-pre-sub';
    activateLeadMode({ conversationId: rootId, effort: 'alpha' }, dataDir);
    postDecision(rootId, { title: 'Pending 1', question: 'Confirm?' }, dataDir);

    const runHook = (payload, sourceMeta) => {
      const proc = spawnSync(process.execPath, [PRE_INVOCATION_SCRIPT], {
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
        assert.ok(ALLOWED_PRE_INVOCATION_KEYS.has(key), `unexpected top-level protojson key: ${key}`);
      }
      return parsed;
    };

    // Lead root invocationNum: 0
    const rootRes0 = runHook(
      { conversationId: rootId, invocationNum: 0 },
      { conversationId: rootId, rootConversationId: rootId },
    );
    assert.equal(rootRes0.injectSteps.length, 1);
    assert.deepEqual(Object.keys(rootRes0.injectSteps[0]), ['systemMessage']);
    assert.deepEqual(Object.keys(rootRes0.injectSteps[0].systemMessage), ['systemMessage']);
    assert.match(rootRes0.injectSteps[0].systemMessage.systemMessage, /1 条待拍板/);

    // Lead root invocationNum: 1 -> {}
    const rootRes1 = runHook(
      { conversationId: rootId, invocationNum: 1 },
      { conversationId: rootId, rootConversationId: rootId },
    );
    assert.deepEqual(rootRes1, {});

    // Subagent invocationNum: 0
    const subRes0 = runHook(
      { conversationId: subId, invocationNum: 0 },
      { conversationId: subId, rootConversationId: rootId },
    );
    assert.equal(subRes0.injectSteps.length, 1);
    assert.match(subRes0.injectSteps[0].systemMessage.systemMessage, /TEAMMATE_CLOSING_SECTION/);
  });
});

test('pre-invocation subprocess: invoking scripts/pre-invocation.mjs through a symlinked plugin root still executes', () => {
  withTempDataDir((dataDir) => {
    const rootId = 'conv-symlink-pre-root';
    activateLeadMode({ conversationId: rootId, effort: 'sym' }, dataDir);

    const tmpLinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-pre-sym-'));
    try {
      const symlinkRoot = path.join(tmpLinkDir, 'symlinked-plugin');
      fs.symlinkSync(
        path.resolve(PLUGIN_ROOT),
        symlinkRoot,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const symlinkScript = path.join(symlinkRoot, 'scripts', 'pre-invocation.mjs');

      const proc = spawnSync(process.execPath, [symlinkScript], {
        cwd: symlinkRoot,
        input: JSON.stringify({ conversationId: rootId, invocationNum: 0 }),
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
      assert.ok(proc.stdout.trim().length > 0, 'pre-invocation.mjs emitted empty stdout when invoked via symlink');
      const parsed = JSON.parse(proc.stdout.trim());
      assert.equal(parsed.injectSteps.length, 1);
      assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /Lead/);
    } finally {
      fs.rmSync(tmpLinkDir, { recursive: true, force: true });
    }
  });
});

test('pre-invocation subprocess: fast-prune at invocationNum=1 or missing sessions/ returns {} without loading state.mjs/decisions.mjs', () => {
  withTempDataDir((dataDir) => {
    const hookTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-pre-lazy-hook-'));
    try {
      const preloadPath = path.join(hookTmpDir, 'track-preload.mjs');
      const loaderPath = path.join(hookTmpDir, 'track-loader.mjs');

      fs.writeFileSync(
        loaderPath,
        `import fs from 'node:fs';
export async function resolve(specifier, context, nextResolve) {
  const res = await nextResolve(specifier, context);
  if (process.env.MODULE_LOG_FILE && res?.url) {
    fs.appendFileSync(process.env.MODULE_LOG_FILE, res.url + '\\n');
  }
  return res;
}
`,
        'utf8',
      );

      fs.writeFileSync(
        preloadPath,
        `import fs from 'node:fs';
import module from 'node:module';
import { pathToFileURL } from 'node:url';
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const res = nextResolve(specifier, context);
      if (process.env.MODULE_LOG_FILE && res?.url) {
        fs.appendFileSync(process.env.MODULE_LOG_FILE, res.url + '\\n');
      }
      return res;
    },
  });
} else if (typeof module.register === 'function') {
  module.register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
}
`,
        'utf8',
      );

      const runWithTracking = (payload, targetDataDir, sourceMeta = null) => {
        const logFile = path.join(hookTmpDir, `loaded-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
        const env = {
          ...process.env,
          LEAD_MODE_DATA_DIR: targetDataDir,
          MODULE_LOG_FILE: logFile,
        };
        if (sourceMeta) {
          env.ANTIGRAVITY_SOURCE_METADATA = JSON.stringify(sourceMeta);
        } else {
          delete env.ANTIGRAVITY_SOURCE_METADATA;
        }
        const proc = spawnSync(
          process.execPath,
          ['--import', pathToFileURL(preloadPath).href, PRE_INVOCATION_SCRIPT],
          {
            cwd: PLUGIN_ROOT,
            input: JSON.stringify(payload),
            encoding: 'utf8',
            env,
          },
        );
        assert.equal(proc.status, 0, `hook exited non-zero: ${proc.stderr}`);
        const output = JSON.parse(proc.stdout.trim());
        const loaded = fs.existsSync(logFile)
          ? fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
          : [];
        return { output, loaded };
      };

      // Case 1: sessions/ directory does NOT exist at invocationNum=0 -> fast prune, no state/decisions loaded
      const emptyDataDir = path.join(hookTmpDir, 'empty-data-no-sessions');
      fs.mkdirSync(emptyDataDir, { recursive: true });
      const resNoSessions = runWithTracking(
        { conversationId: 'conv-fresh', invocationNum: 0 },
        emptyDataDir,
      );
      assert.deepEqual(resNoSessions.output, {});
      assert.ok(
        resNoSessions.loaded.some((u) => u.endsWith('/lib/cli-utils.mjs')),
        'tracker hook should observe cli-utils.mjs',
      );
      assert.equal(
        resNoSessions.loaded.some((u) => u.endsWith('/lib/state.mjs') || u.endsWith('/lib/decisions.mjs')),
        false,
        `expected state.mjs/decisions.mjs not to be loaded when sessions/ is absent, got: ${resNoSessions.loaded.join(', ')}`,
      );

      // Activate a Lead session so sessions/ now exists
      const rootId = 'conv-lazy-active';
      activateLeadMode({ conversationId: rootId, effort: 'lazy-e' }, dataDir);
      const rootMeta = { conversationId: rootId, rootConversationId: rootId };

      // Case 2: invocationNum=1 with active Lead session -> fast prune, no state/decisions loaded
      const resInv1 = runWithTracking(
        { conversationId: rootId, invocationNum: 1 },
        dataDir,
        rootMeta,
      );
      assert.deepEqual(resInv1.output, {});
      assert.equal(
        resInv1.loaded.some((u) => u.endsWith('/lib/state.mjs') || u.endsWith('/lib/decisions.mjs')),
        false,
        `expected state.mjs/decisions.mjs not to be loaded at invocationNum=1, got: ${resInv1.loaded.join(', ')}`,
      );

      // Case 3 (positive control): invocationNum=0 with active Lead session DOES load state.mjs & decisions.mjs
      const resInv0 = runWithTracking(
        { conversationId: rootId, invocationNum: 0 },
        dataDir,
        rootMeta,
      );
      assert.equal(resInv0.output.injectSteps.length, 1);
      assert.ok(
        resInv0.loaded.some((u) => u.endsWith('/lib/state.mjs')),
        'expected state.mjs to be loaded on active invocationNum=0',
      );
      assert.ok(
        resInv0.loaded.some((u) => u.endsWith('/lib/decisions.mjs')),
        'expected decisions.mjs to be loaded on active invocationNum=0',
      );
    } finally {
      fs.rmSync(hookTmpDir, { recursive: true, force: true });
    }
  });
});

test('pre-invocation subprocess: resolves dataDir via ANTIGRAVITY_APP_DATA_DIR & ANTIGRAVITY_SIDECAR_APP_DATA_DIR and honors ANTIGRAVITY_CONVERSATION_ID fallback', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-pre-appdata-'));
  try {
    const appDataA = path.join(tmpRoot, 'app-data-a');
    const sidecarAppDataB = path.join(tmpRoot, 'sidecar-app-data-b');
    const dataDirA = path.join(appDataA, 'plugin_data', 'antigravity-lead-mode');
    const dataDirB = path.join(sidecarAppDataB, 'plugin_data', 'antigravity-lead-mode');
    const convA = 'conv-pre-appdata-a';
    const convB = 'conv-pre-sidecar-b';

    activateLeadMode({ conversationId: convA, effort: 'eff-appdata' }, dataDirA);
    activateLeadMode({ conversationId: convB, effort: 'eff-sidecar-app' }, dataDirB);

    const buildCleanEnv = (overrides) => {
      const env = { ...process.env };
      delete env.LEAD_MODE_DATA_DIR;
      delete env.PLUGIN_DATA;
      delete env.ANTIGRAVITY_APP_DATA_DIR;
      delete env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
      delete env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      delete env.ANTIGRAVITY_SOURCE_METADATA;
      delete env.ANTIGRAVITY_CONVERSATION_ID;
      delete env.ANTIGRAVITY_ROOT_CONVERSATION_ID;
      return { ...env, ...overrides };
    };

    // 1. ANTIGRAVITY_APP_DATA_DIR derivation + ANTIGRAVITY_CONVERSATION_ID fallback
    const procA = spawnSync(process.execPath, [PRE_INVOCATION_SCRIPT], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify({ invocationNum: 0 }),
      encoding: 'utf8',
      env: buildCleanEnv({
        ANTIGRAVITY_APP_DATA_DIR: appDataA,
        ANTIGRAVITY_CONVERSATION_ID: convA,
      }),
    });
    assert.equal(procA.status, 0, procA.stderr);
    const outA = JSON.parse(procA.stdout.trim());
    assert.equal(outA.injectSteps?.length, 1);
    assert.match(outA.injectSteps[0].systemMessage.systemMessage, /eff-appdata/);

    // 2. ANTIGRAVITY_SIDECAR_APP_DATA_DIR takes priority over ANTIGRAVITY_APP_DATA_DIR
    const procB = spawnSync(process.execPath, [PRE_INVOCATION_SCRIPT], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify({ conversationId: convB, invocationNum: 0 }),
      encoding: 'utf8',
      env: buildCleanEnv({
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: sidecarAppDataB,
        ANTIGRAVITY_APP_DATA_DIR: appDataA,
      }),
    });
    assert.equal(procB.status, 0, procB.stderr);
    const outB = JSON.parse(procB.stdout.trim());
    assert.equal(outB.injectSteps?.length, 1);
    assert.match(outB.injectSteps[0].systemMessage.systemMessage, /eff-sidecar-app/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
