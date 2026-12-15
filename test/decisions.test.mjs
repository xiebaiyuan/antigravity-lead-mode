import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_DECISIONS,
  answerDecision,
  clearDecision,
  getDecisionsPath,
  listDecisions,
  normalizeOptions,
  pendingDecisionCount,
  postDecision,
  resolveDecisionAnswer,
} from '../lib/decisions.mjs';

function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-decisions-test-'));
  try {
    return fn(dataDir);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('decisions: post, list, answer (single by index/key, multi, freeform), clear, pendingCount', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-1';
    assert.equal(pendingDecisionCount(convId, dataDir), 0);

    // 1. Single-choice decision (answer by 1-based index)
    const p1 = postDecision(
      convId,
      {
        title: 'Storage backend',
        question: 'Which storage backend should we use?',
        kind: 'single',
        options: [
          { key: 'sqlite', label: 'SQLite DB', recommended: true },
          { key: 'json', label: 'JSON Files' },
        ],
        reference: 'docs/storage.md',
      },
      dataDir,
    );
    assert.equal(p1.item.id, 'dec-1');
    assert.equal(p1.item.status, 'pending');
    assert.equal(p1.item.reference, 'docs/storage.md');

    // 2. Single-choice decision (answer by key)
    const p2 = postDecision(
      convId,
      {
        title: 'Cache TTL',
        question: 'Pick TTL',
        kind: 'single',
        options: [
          { key: 'short', label: '5m' },
          { key: 'long', label: '60m' },
        ],
      },
      dataDir,
    );
    assert.equal(p2.item.id, 'dec-2');

    // 3. Multi-choice decision
    const p3 = postDecision(
      convId,
      {
        title: 'Target platforms',
        question: 'Select target platforms',
        kind: 'multi',
        options: [
          { key: 'mac', label: 'macOS' },
          { key: 'linux', label: 'Linux' },
          { key: 'win', label: 'Windows' },
        ],
      },
      dataDir,
    );
    assert.equal(p3.item.id, 'dec-3');

    // 4. Freeform decision
    const p4 = postDecision(
      convId,
      {
        title: 'Custom rollout note',
        question: 'Any special rollout instruction?',
        kind: 'freeform',
      },
      dataDir,
    );
    assert.equal(p4.item.id, 'dec-4');

    // 5. Decision to be cleared
    const p5 = postDecision(
      convId,
      {
        title: 'Obsolete question',
        question: 'Still needed?',
        kind: 'freeform',
      },
      dataDir,
    );
    assert.equal(p5.item.id, 'dec-5');

    assert.equal(pendingDecisionCount(convId, dataDir), 5);
    assert.equal(listDecisions(convId, {}, dataDir).length, 5);

    // Answer single by 1-based index ("2" -> key "json")
    const a1 = answerDecision(convId, 'dec-1', 2, dataDir);
    assert.equal(a1.item.status, 'answered');
    assert.equal(a1.item.answer, 'json');
    assert.equal(a1.item.answerLabel, 'JSON Files');
    assert.deepEqual(a1.item.selectedKeys, ['json']);

    // Answer single by key ("short", using numeric id shorthand)
    const a2 = answerDecision(convId, '2', 'SHORT', dataDir);
    assert.equal(a2.item.status, 'answered');
    assert.equal(a2.item.answer, 'short');
    assert.equal(a2.item.answerLabel, '5m');
    assert.deepEqual(a2.item.selectedKeys, ['short']);

    // Answer multi using mixed key and 1-based index
    const a3 = answerDecision(convId, 'dec-3', 'mac, 3', dataDir);
    assert.equal(a3.item.status, 'answered');
    assert.equal(a3.item.answer, 'mac, win');
    assert.equal(a3.item.answerLabel, 'macOS, Windows');
    assert.deepEqual(a3.item.selectedKeys, ['mac', 'win']);

    // Answer freeform
    const a4 = answerDecision(convId, 'dec-4', 'Canary 10% first', dataDir);
    assert.equal(a4.item.status, 'answered');
    assert.equal(a4.item.answer, 'Canary 10% first');

    // Clear dec-5
    const c5 = clearDecision(convId, 'dec-5', 'Requirement dropped', dataDir);
    assert.equal(c5.item.status, 'cleared');
    assert.equal(c5.item.clearReason, 'Requirement dropped');

    assert.equal(pendingDecisionCount(convId, dataDir), 0);
    assert.equal(listDecisions(convId, { status: 'answered' }, dataDir).length, 4);
    assert.equal(listDecisions(convId, { status: 'cleared' }, dataDir).length, 1);
    assert.equal(listDecisions(convId, { status: 'pending' }, dataDir).length, 0);
  });
});

test('decisions: enforces MAX_DECISIONS (200) limit, evicting resolved first, and writes atomically', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-limit';
    assert.equal(MAX_DECISIONS, 200);

    // Post 205 items, answering the first 5 so they should be evicted first
    for (let i = 1; i <= 205; i += 1) {
      postDecision(convId, { title: `Item ${i}`, question: `Q ${i}`, kind: 'freeform' }, dataDir);
      if (i <= 5) {
        answerDecision(convId, `dec-${i}`, `Ans ${i}`, dataDir);
      }
    }

    const all = listDecisions(convId, { status: 'all' }, dataDir);
    assert.equal(all.length, MAX_DECISIONS);
    assert.equal(all[0].id, 'dec-6');
    assert.equal(all[all.length - 1].id, 'dec-205');
    assert.equal(pendingDecisionCount(convId, dataDir), MAX_DECISIONS);

    // Verify atomic persistence: target JSON is valid and no leftover .tmp files exist
    const targetFile = getDecisionsPath(convId, dataDir);
    assert.ok(fs.existsSync(targetFile));
    const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    assert.equal(parsed.items.length, MAX_DECISIONS);

    const dirEntries = fs.readdirSync(path.dirname(targetFile));
    const tmpFiles = dirEntries.filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(tmpFiles, []);
  });
});

test('decisions: normalizeOptions generates contiguous keys after blanks and rejects duplicate keys', () => {
  const opts = normalizeOptions(['', '   ', 'SQLite', 'Postgres']);
  assert.deepEqual(opts, [
    { key: '1', label: 'SQLite' },
    { key: '2', label: 'Postgres' },
  ]);

  // Duplicate explicit keys (case-insensitive) throw
  assert.throws(
    () =>
      normalizeOptions([
        { key: 'db', label: 'SQLite' },
        { key: 'DB', label: 'Postgres' },
      ]),
    /Duplicate decision option key/,
  );

  // Duplicate between auto-numbered string and explicit object key throws
  assert.throws(
    () => normalizeOptions(['First', { key: '1', label: 'Conflict' }]),
    /Duplicate decision option key/,
  );
});

test('decisions: single/multi with empty options auto-normalize to freeform', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-freeform-norm';

    const d1 = postDecision(
      convId,
      { title: 'Empty single', question: 'Q1', kind: 'single', options: [] },
      dataDir,
    );
    assert.equal(d1.item.kind, 'freeform');
    assert.deepEqual(d1.item.options, []);

    const d2 = postDecision(
      convId,
      { title: 'Empty multi', question: 'Q2', kind: 'multi', options: ['', '   '] },
      dataDir,
    );
    assert.equal(d2.item.kind, 'freeform');
    assert.deepEqual(d2.item.options, []);
  });
});

test('decisions: multi answerLabel maps mixed option + freeform clearly and omits label for pure freeform', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-multi-mixed';

    const posted = postDecision(
      convId,
      {
        title: 'OS support',
        question: 'Which OS?',
        kind: 'multi',
        options: [
          { key: 'mac', label: 'macOS' },
          { key: 'linux', label: 'Linux' },
        ],
      },
      dataDir,
    );

    // Mixed option + freeform
    const mixed = answerDecision(convId, posted.item.id, 'mac, freebsd', dataDir);
    assert.equal(mixed.item.answer, 'mac, freebsd');
    assert.deepEqual(mixed.item.selectedKeys, ['mac']);
    assert.equal(mixed.item.answerLabel, 'macOS, freebsd');

    // Pure freeform on multi -> answerLabel must NOT be fabricated
    const pureFree = answerDecision(convId, posted.item.id, 'freebsd, solaris', dataDir);
    assert.equal(pureFree.item.answer, 'freebsd, solaris');
    assert.equal('selectedKeys' in pureFree.item, false);
    assert.equal('answerLabel' in pureFree.item, false);

    // Direct resolveDecisionAnswer check for pure freeform multi & single
    const resolvedMultiFree = resolveDecisionAnswer(posted.item, 'freebsd, solaris');
    assert.deepEqual(resolvedMultiFree, {
      answer: 'freebsd, solaris',
      selectedKeys: [],
      answerLabel: null,
    });
  });
});

test('decisions: clearDecision on an answered item wipes answer, answerLabel, selectedKeys, and answeredAt', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-clear-answered';
    const posted = postDecision(
      convId,
      {
        title: 'Engine choice',
        question: 'Pick engine',
        kind: 'single',
        options: [
          { key: 'v8', label: 'V8 Engine' },
          { key: 'jsc', label: 'JavaScriptCore' },
        ],
      },
      dataDir,
    );

    const answered = answerDecision(convId, posted.item.id, 'v8', dataDir);
    assert.equal(answered.item.status, 'answered');
    assert.equal(answered.item.answer, 'v8');
    assert.equal(answered.item.answerLabel, 'V8 Engine');
    assert.deepEqual(answered.item.selectedKeys, ['v8']);
    assert.ok(answered.item.answeredAt);

    const cleared = clearDecision(convId, posted.item.id, 'Superseded by new design', dataDir);
    assert.equal(cleared.item.status, 'cleared');
    assert.equal(cleared.item.answer, null);
    assert.equal('answerLabel' in cleared.item, false);
    assert.equal('selectedKeys' in cleared.item, false);
    assert.equal('answeredAt' in cleared.item, false);
    assert.equal(cleared.item.clearReason, 'Superseded by new design');

    // Confirm persisted on disk without stale answer fields
    const reloaded = listDecisions(convId, { status: 'all' }, dataDir)[0];
    assert.equal(reloaded.status, 'cleared');
    assert.equal(reloaded.answer, null);
    assert.equal('answerLabel' in reloaded, false);
    assert.equal('selectedKeys' in reloaded, false);
    assert.equal('answeredAt' in reloaded, false);
  });
});

test('decisions: MAX_DECISIONS (200) saturation with all-pending items evicts oldest pending items', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-all-pending-limit';

    // Post 204 pending items (none answered/cleared)
    for (let i = 1; i <= MAX_DECISIONS + 4; i += 1) {
      postDecision(convId, { title: `Pending ${i}`, question: `Q ${i}`, kind: 'freeform' }, dataDir);
    }

    const all = listDecisions(convId, { status: 'all' }, dataDir);
    assert.equal(all.length, MAX_DECISIONS);
    assert.equal(all[0].id, 'dec-5');
    assert.equal(all[all.length - 1].id, `dec-${MAX_DECISIONS + 4}`);
    assert.equal(pendingDecisionCount(convId, dataDir), MAX_DECISIONS);

    // Next decision continues monotonic sequence
    const next = postDecision(convId, { title: 'Next', question: 'Q next' }, dataDir);
    assert.equal(next.item.id, `dec-${MAX_DECISIONS + 5}`);
    assert.equal(next.items.length, MAX_DECISIONS);
    assert.equal(next.items[0].id, 'dec-6');
  });
});

test('decisions: validation errors on missing conversationId, empty prompt/answer, or unknown ID', () => {
  withTempDataDir((dataDir) => {
    const convId = 'conv-dec-errors';
    assert.throws(() => postDecision('', { title: 'T' }, dataDir), /requires a conversationId/);
    assert.throws(() => postDecision(convId, {}, dataDir), /requires title or question/);
    assert.throws(() => answerDecision('', 'dec-1', 'x', dataDir), /requires a conversationId/);
    assert.throws(() => answerDecision(convId, 'dec-999', 'x', dataDir), /Decision not found/);
    assert.throws(() => clearDecision('', 'dec-1', '', dataDir), /requires a conversationId/);
    assert.throws(() => clearDecision(convId, 'dec-999', '', dataDir), /Decision not found/);

    const posted = postDecision(convId, { title: 'Need input', question: 'Q' }, dataDir);
    assert.throws(() => answerDecision(convId, posted.item.id, '', dataDir), /answer cannot be empty/);
    assert.throws(() => answerDecision(convId, posted.item.id, null, dataDir), /answer cannot be empty/);
  });
});
