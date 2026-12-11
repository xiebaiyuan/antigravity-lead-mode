import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_SUMMARY_LEN,
  discoverSubagents,
  getTranscriptPath,
  readRecentActivity,
} from '../lib/activity.mjs';

function withTempAppData(fn) {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-activity-test-'));
  try {
    return fn(appDataDir);
  } finally {
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
}

function writeTranscript(appDataDir, conversationId, records) {
  const transcriptPath = getTranscriptPath(conversationId, appDataDir);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const lines = records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
  return transcriptPath;
}

test('activity: discoverSubagents finds subagents from invoke_subagent call/result pairs and inline records', () => {
  withTempAppData((appDataDir) => {
    const rootId = 'root-conv-100';
    writeTranscript(appDataDir, rootId, [
      {
        timestamp: '2026-12-11T10:00:00Z',
        type: 'user',
        role: 'user',
        text: 'Start parallel work',
      },
      {
        timestamp: '2026-12-11T10:00:01Z',
        type: 'tool_call',
        id: 'tc-1',
        name: 'invoke_subagent',
        args: { TypeName: 'self', Role: 'Backend Worker', Prompt: 'Implement API' },
      },
      {
        timestamp: '2026-12-11T10:00:02Z',
        type: 'tool_result',
        toolCallId: 'tc-1',
        result: { conversationId: 'sub-conv-aaa' },
      },
      {
        timestamp: '2026-12-11T10:00:03Z',
        type: 'tool_call',
        id: 'tc-2',
        name: 'invoke_subagent',
        args: { TypeName: 'research', Role: 'QA Reviewer', Prompt: 'Audit code' },
        result: { conversationId: 'sub-conv-bbb' },
      },
    ]);

    const res = discoverSubagents(rootId, appDataDir);
    assert.equal(res.exists, true);
    assert.equal(res.subagents.length, 2);

    const byId = new Map(res.subagents.map((s) => [s.conversationId, s]));
    assert.deepEqual(byId.get('sub-conv-aaa'), {
      conversationId: 'sub-conv-aaa',
      role: 'Backend Worker',
      typeName: 'self',
      invokedAt: '2026-12-11T10:00:01Z',
    });
    assert.deepEqual(byId.get('sub-conv-bbb'), {
      conversationId: 'sub-conv-bbb',
      role: 'QA Reviewer',
      typeName: 'research',
      invokedAt: '2026-12-11T10:00:03Z',
    });
  });
});

test('activity: readRecentActivity filters errors, truncates summaries <= 240 chars, handles tools and messages', () => {
  withTempAppData((appDataDir) => {
    const subId = 'sub-conv-aaa';
    const veryLongText = 'A'.repeat(400);

    writeTranscript(appDataDir, subId, [
      {
        timestamp: '2026-12-11T10:01:00Z',
        role: 'assistant',
        text: veryLongText,
      },
      {
        timestamp: '2026-12-11T10:01:05Z',
        type: 'tool_call',
        name: 'run_command',
        args: { CommandLine: 'npm test' },
      },
      {
        timestamp: '2026-12-11T10:01:06Z',
        type: 'tool_result',
        name: 'run_command',
        error: `Test failed: ${'E'.repeat(300)}`,
      },
      {
        timestamp: '2026-12-11T10:01:10Z',
        type: 'tool_result',
        name: 'write_file',
        output: 'Wrote src/app.js',
      },
      'not-valid-json-line-should-be-skipped',
      {
        timestamp: '2026-12-11T10:01:12Z',
        role: 'assistant',
        text: 'All checks passed.',
      },
    ]);

    const allRes = readRecentActivity(subId, { limit: 20, outcome: 'all', appDataDir });
    assert.equal(allRes.exists, true);
    assert.equal(allRes.entries.length, 5);

    // Every summary must be <= 240 chars
    for (const entry of allRes.entries) {
      assert.ok(
        entry.summary.length <= MAX_SUMMARY_LEN,
        `expected summary <= ${MAX_SUMMARY_LEN}, got ${entry.summary.length}`,
      );
    }
    assert.equal(allRes.entries[0].summary.length, 240);
    assert.ok(allRes.entries[0].summary.endsWith('…'));

    // outcome: 'errors'
    const errRes = readRecentActivity(subId, { limit: 20, outcome: 'errors', appDataDir });
    assert.equal(errRes.exists, true);
    assert.equal(errRes.entries.length, 1);
    assert.equal(errRes.entries[0].kind, 'error');
    assert.equal(errRes.entries[0].isError, true);
    assert.equal(errRes.entries[0].tool, 'run_command');
    assert.ok(errRes.entries[0].summary.length <= 240);

    // outcome: 'tools'
    const toolRes = readRecentActivity(subId, { limit: 20, outcome: 'tools', appDataDir });
    assert.equal(toolRes.entries.length, 3);

    // outcome: 'messages'
    const msgRes = readRecentActivity(subId, { limit: 20, outcome: 'messages', appDataDir });
    assert.equal(msgRes.entries.length, 2);
  });
});

test('activity: missing transcript degrades gracefully without throwing', () => {
  withTempAppData((appDataDir) => {
    const missingDisc = discoverSubagents('non-existent-root', appDataDir);
    assert.equal(missingDisc.exists, false);
    assert.deepEqual(missingDisc.subagents, []);
    assert.equal(typeof missingDisc.note, 'string');

    const missingAct = readRecentActivity('non-existent-sub', { appDataDir });
    assert.equal(missingAct.exists, false);
    assert.deepEqual(missingAct.entries, []);
    assert.equal(missingAct.totalScanned, 0);
    assert.equal(typeof missingAct.note, 'string');

    const emptyAct = readRecentActivity('', { appDataDir });
    assert.equal(emptyAct.exists, false);
    assert.deepEqual(emptyAct.entries, []);
  });
});
