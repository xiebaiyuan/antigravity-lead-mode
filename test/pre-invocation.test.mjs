import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
      fs.symlinkSync(PLUGIN_ROOT, symlinkRoot);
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
