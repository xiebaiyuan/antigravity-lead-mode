import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MAX_BYTES,
  MAX_SUMMARY_LEN,
  clearActivityCache,
  discoverSubagents,
  extractFirstMeaningfulLine,
  extractSessionSummaryFromTranscript,
  getActivityCacheStats,
  getTranscriptPath,
  inspectSubagentsStatus,
  readRecentActivity,
  readTailLines,
  resolveAppDataDir,
  unwrapTranscriptArg,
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

test('activity: getTranscriptPath rejects path traversal and discoverSubagents/readRecentActivity degrade gracefully', () => {
  withTempAppData((appDataDir) => {
    for (const badId of ['../escape', 'a/b', 'a\\b', '.', '..', 'conv\x00null', '', '   ', null]) {
      assert.equal(
        getTranscriptPath(badId, appDataDir),
        null,
        `expected getTranscriptPath(${JSON.stringify(badId)}) to return null`,
      );
    }

    const disc1 = discoverSubagents('../escape', appDataDir);
    assert.equal(disc1.exists, false);
    assert.equal(disc1.transcriptPath, null);
    assert.deepEqual(disc1.subagents, []);
    assert.match(disc1.note, /无效/);

    const act1 = readRecentActivity('a/b', { appDataDir });
    assert.equal(act1.exists, false);
    assert.equal(act1.transcriptPath, null);
    assert.deepEqual(act1.entries, []);
    assert.match(act1.note, /无效/);
  });
});

test('activity: discoverSubagents never self-matches rootConversationId and deletes pendingInvocations after tool_result', () => {
  withTempAppData((appDataDir) => {
    const rootId = 'root-conv-selfcheck';
    writeTranscript(appDataDir, rootId, [
      // tool_call carries root conversationId on the outer object; must NOT match rootId as a subagent
      {
        timestamp: '2026-12-11T11:00:00Z',
        type: 'tool_call',
        id: 'tc-shared-1',
        conversationId: rootId,
        name: 'invoke_subagent',
        args: { TypeName: 'self', Role: 'Impl Worker', Prompt: 'Do work' },
      },
      // Matching tool_result resolves sub-conv-real and deletes tc-shared-1 from pendingInvocations
      {
        timestamp: '2026-12-11T11:00:01Z',
        type: 'tool_result',
        toolCallId: 'tc-shared-1',
        result: { conversationId: 'sub-conv-real' },
      },
      // Subsequent spurious record with the same toolCallId must NOT register a second subagent
      {
        timestamp: '2026-12-11T11:00:02Z',
        type: 'tool_result',
        toolCallId: 'tc-shared-1',
        result: { conversationId: 'sub-conv-spurious' },
      },
      // An inline tool_call whose result somehow echoes rootId must still be ignored
      {
        timestamp: '2026-12-11T11:00:03Z',
        type: 'tool_call',
        id: 'tc-echo-root',
        name: 'invoke_subagent',
        args: { TypeName: 'self', Role: 'Echo', Prompt: 'Noop' },
        result: { conversationId: rootId },
      },
    ]);

    const res = discoverSubagents(rootId, appDataDir);
    assert.equal(res.exists, true);
    assert.equal(res.subagents.length, 1);
    assert.equal(res.subagents[0].conversationId, 'sub-conv-real');
    assert.equal(res.subagents[0].role, 'Impl Worker');
  });
});

test('activity: readTailLines truncates to tail complete lines beyond maxBytes and returns [] for newline-free oversized fragment', () => {
  withTempAppData((appDataDir) => {
    // 1. Multi-line file exceeding maxBytes drops partial first line and returns trailing complete lines
    const multiPath = path.join(appDataDir, 'multi.jsonl');
    const lines = [];
    for (let i = 1; i <= 50; i += 1) {
      lines.push(JSON.stringify({ idx: i, pad: 'x'.repeat(40) }));
    }
    fs.writeFileSync(multiPath, `${lines.join('\n')}\n`, 'utf8');

    const tail = readTailLines(multiPath, 100, 260);
    assert.ok(tail.length > 0 && tail.length < 50);
    // Every returned line must be complete, valid JSON ending with idx=50
    const parsed = tail.map((l) => JSON.parse(l));
    assert.equal(parsed[parsed.length - 1].idx, 50);
    for (let i = 1; i < parsed.length; i += 1) {
      assert.equal(parsed[i].idx, parsed[i - 1].idx + 1);
    }

    // 2. Oversized file > DEFAULT_MAX_BYTES with valid JSONL lines reads tail cleanly
    const bigPath = path.join(appDataDir, 'big.jsonl');
    const bigChunk = `${JSON.stringify({ msg: 'A'.repeat(200) })}\n`;
    const repeatCount = Math.ceil((DEFAULT_MAX_BYTES + 65536) / Buffer.byteLength(bigChunk, 'utf8'));
    const fd = fs.openSync(bigPath, 'w');
    try {
      for (let i = 0; i < repeatCount; i += 1) {
        fs.writeSync(fd, bigChunk);
      }
      fs.writeSync(fd, `${JSON.stringify({ msg: 'FINAL_LINE' })}\n`);
    } finally {
      fs.closeSync(fd);
    }
    const bigTail = readTailLines(bigPath, 5, DEFAULT_MAX_BYTES);
    assert.equal(bigTail.length, 5);
    assert.equal(JSON.parse(bigTail[bigTail.length - 1]).msg, 'FINAL_LINE');

    // 3. Entire tail chunk contains no newline (single oversized line > maxBytes) -> returns []
    const noNlPath = path.join(appDataDir, 'single-giant-line.jsonl');
    fs.writeFileSync(noNlPath, 'Z'.repeat(2000), 'utf8');
    assert.deepEqual(readTailLines(noNlPath, 10, 256), []);

    // 4. Empty file / non-positive bounds -> []
    const emptyPath = path.join(appDataDir, 'empty.jsonl');
    fs.writeFileSync(emptyPath, '', 'utf8');
    assert.deepEqual(readTailLines(emptyPath, 10, 256), []);
    assert.deepEqual(readTailLines(multiPath, 0, 256), []);
    assert.deepEqual(readTailLines(multiPath, 10, 0), []);
  });
});

test('activity: discoverSubagents parses nested content array/text payloads and readRecentActivity classifies toolCalls, array content, and generic events', () => {
  withTempAppData((appDataDir) => {
    const rootId = 'root-conv-nested';
    writeTranscript(appDataDir, rootId, [
      {
        timestamp: '2026-12-11T12:00:00Z',
        type: 'tool_call',
        id: 'tc-arr',
        name: 'invoke_subagent',
        args: { TypeName: 'research', Role: 'Scout', Prompt: 'Scan' },
      },
      {
        timestamp: '2026-12-11T12:00:01Z',
        type: 'tool_result',
        toolCallId: 'tc-arr',
        content: [{ text: 'Spawned subagent conversationId: sub-conv-nested-123' }],
      },
      {
        timestamp: '2026-12-11T12:00:02Z',
        toolCalls: [{ name: 'read_file' }, { name: 'grep_search' }],
      },
      {
        timestamp: '2026-12-11T12:00:03Z',
        role: 'user',
        content: [{ text: 'Part 1' }, { text: 'Part 2' }],
      },
      {
        timestamp: '2026-12-11T12:00:04Z',
        customEvent: 'heartbeat',
      },
    ]);

    const disc = discoverSubagents(rootId, appDataDir);
    assert.equal(disc.exists, true);
    assert.equal(disc.subagents.length, 1);
    assert.equal(disc.subagents[0].conversationId, 'sub-conv-nested-123');
    assert.equal(disc.subagents[0].role, 'Scout');

    const act = readRecentActivity(rootId, { limit: 20, outcome: 'all', appDataDir });
    assert.equal(act.exists, true);
    assert.ok(act.entries.some((e) => e.kind === 'tool_call' && e.tool === 'read_file, grep_search'));
    assert.ok(act.entries.some((e) => e.kind === 'user_message' && e.summary === 'Part 1 Part 2'));
    assert.ok(act.entries.some((e) => e.kind === 'event' && e.summary.includes('heartbeat')));
  });
});

test('activity: unwrapTranscriptArg unwraps JSON-quoted strings and handles edge cases cleanly', () => {
  assert.equal(unwrapTranscriptArg('"后端开发工程师"'), '后端开发工程师');
  assert.equal(unwrapTranscriptArg('  "  前端架构师  "  '), '前端架构师');
  assert.equal(unwrapTranscriptArg('"line1\\nline2"'), 'line1\nline2');
  assert.equal(unwrapTranscriptArg('plain-role'), 'plain-role');
  assert.equal(unwrapTranscriptArg('   '), '');
  assert.equal(unwrapTranscriptArg(''), '');
  assert.equal(unwrapTranscriptArg(null), null);
  assert.equal(unwrapTranscriptArg(undefined), null);
  assert.equal(unwrapTranscriptArg(42), 42);
  assert.deepEqual(unwrapTranscriptArg({ a: 1 }), { a: 1 });
  // Truncated / malformed quoted strings are recovered by unescaping common JSON sequences without throwing
  assert.equal(unwrapTranscriptArg('"unterminated \\"bad'), 'unterminated "bad');
  assert.equal(
    unwrapTranscriptArg('"line1\\n\\tcol2\\\\nend\\"'),
    'line1\n\tcol2\\nend"',
  );
  assert.equal(
    unwrapTranscriptArg('"multi\\r\\nline\\twith \\\\n literal and trailing \\"'),
    'multi\r\nline\twith \\n literal and trailing "',
  );
  assert.equal(
    unwrapTranscriptArg('"raw\nnewline\\twith \\"quote\\""'),
    'raw\nnewline\twith "quote"',
  );
});

test('activity: real Antigravity transcript.jsonl supports subagent discovery, report/re-dispatch status, and session summary', () => {
  withTempAppData((appDataDir) => {
    const rootId = 'root-real-transcript-1';
    const subReportedId = 'sub-real-reported-1';
    const subRedispatchedId = 'sub-real-redispatch-2';

    const now = Date.now();
    const tUser = new Date(now - 5 * 60_000).toISOString();
    const tInvoke = new Date(now - 4 * 60_000).toISOString();
    const tGeneric1 = new Date(now - 3 * 60_000 - 55_000).toISOString();
    const tGeneric2 = new Date(now - 3 * 60_000 - 50_000).toISOString();
    const tReport1 = new Date(now - 2 * 60_000).toISOString();
    const tReport2 = new Date(now - 90_000).toISOString();
    const tRedispatch = new Date(now - 30_000).toISOString();
    const tSub2Act = new Date(now - 10_000).toISOString();

    writeTranscript(appDataDir, rootId, [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: tUser,
        content:
          '<USER_REQUEST>\n/lead-mode 请帮我实现 Lead 决策箱的目标展示与真实子代理状态发现\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nworkspace: /tmp/demo\n</ADDITIONAL_METADATA>',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tInvoke,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('第一阶段：拆分子代理并行开发') },
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: JSON.stringify('self'),
              Role: JSON.stringify('后端接口工程师'),
              Model: JSON.stringify('pro'),
              Prompt: JSON.stringify('实现 state 与 activity 扩展'),
            },
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: JSON.stringify('research'),
              Role: JSON.stringify('测试验收工程师'),
              Model: JSON.stringify('inherit'),
              Prompt: JSON.stringify('补充单测与集成测试'),
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        created_at: tGeneric1,
        content: `Created the following subagent:\n{\n  "conversationId":  "${subReportedId}"\n}`,
      },
      {
        type: 'GENERIC',
        created_at: tGeneric2,
        content: `Created the following subagent:\n{\n  "conversationId":  "${subRedispatchedId}"\n}`,
      },
      {
        type: 'SYSTEM_MESSAGE',
        created_at: tReport1,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${tReport1} sender=${subReportedId} priority=MESSAGE_PRIORITY_HIGH content=状态：已完成\n## 结论\n后端接口与状态持久化改造已完成\n</SYSTEM_MESSAGE>`,
      },
      {
        type: 'SYSTEM_MESSAGE',
        created_at: tReport2,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${tReport2} sender=${subRedispatchedId} priority=MESSAGE_PRIORITY_HIGH content=第一轮测试报告已提交\n</SYSTEM_MESSAGE>`,
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tRedispatch,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('第二阶段：续派测试工程师补齐回归用例') },
          },
          {
            name: 'send_message',
            args: {
              Recipient: JSON.stringify(subRedispatchedId),
              Message: JSON.stringify('请再补充边界场景测试'),
            },
          },
        ],
      },
    ]);

    // Write subagent transcripts for tail probing
    writeTranscript(appDataDir, subReportedId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: tReport1,
        content: '后端接口改造完成并通过全部本地单测。',
      },
    ]);
    writeTranscript(appDataDir, subRedispatchedId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: tSub2Act,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('正在补充多会话边界单测') },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('npm test'),
              toolSummary: JSON.stringify('Run full unit test suite'),
            },
          },
        ],
      },
    ]);

    // 1. discoverSubagents verifies both subagents with full metadata
    const discovered = discoverSubagents(rootId, appDataDir);
    assert.equal(discovered.exists, true);
    assert.equal(discovered.subagents.length, 2);

    const byId = new Map(discovered.subagents.map((s) => [s.conversationId, s]));
    const sub1 = byId.get(subReportedId);
    assert.ok(sub1);
    assert.equal(sub1.role, '后端接口工程师');
    assert.equal(sub1.typeName, 'self');
    assert.equal(sub1.model, 'pro');
    assert.equal(sub1.startedAt, tInvoke);
    assert.equal(sub1.reportedAt, tReport1);
    assert.doesNotMatch(sub1.reportSummary, /状态：已完成/);
    assert.equal(sub1.reportSummary, '后端接口与状态持久化改造已完成');

    const sub2 = byId.get(subRedispatchedId);
    assert.ok(sub2);
    assert.equal(sub2.role, '测试验收工程师');
    assert.equal(sub2.typeName, 'research');
    assert.equal(sub2.model, 'inherit');
    assert.equal(sub2.startedAt, tInvoke);
    assert.equal(sub2.reportedAt, tReport2);
    assert.equal(sub2.lastSentAt, tRedispatch);

    // 2. inspectSubagentsStatus verifies reported vs re-dispatched running
    const inspected = inspectSubagentsStatus(rootId, appDataDir);
    assert.equal(inspected.exists, true);
    assert.equal(inspected.subagents.length, 2);

    const statusById = new Map(inspected.subagents.map((s) => [s.conversationId, s]));
    const st1 = statusById.get(subReportedId);
    assert.equal(st1.status, 'reported');
    assert.equal(st1.reportedAt, tReport1);
    assert.equal(st1.lastSummary, '后端接口改造完成并通过全部本地单测。');

    const st2 = statusById.get(subRedispatchedId);
    assert.equal(st2.status, 'running');
    assert.equal(st2.reportedAt, tReport2);
    assert.equal(st2.lastActivityAt, tSub2Act);
    assert.equal(st2.lastSummary, '正在补充多会话边界单测');

    // 3. extractSessionSummaryFromTranscript strips tags & slash command and extracts latest update_focus
    const summary = extractSessionSummaryFromTranscript(rootId, appDataDir);
    assert.equal(summary.firstUserRequest, '请帮我实现 Lead 决策箱的目标展示与真实子代理状态发现');
    assert.equal(summary.currentFocus, '第二阶段：续派测试工程师补齐回归用例');
  });
});

test('activity: inspectSubagentsStatus detects unreported running subagent with tail summary and stale idle subagent', () => {
  withTempAppData((appDataDir) => {
    const rootId = 'root-unreported-probe';
    const activeSubId = 'sub-unreported-running';
    const staleSubId = 'sub-unreported-idle';

    const now = Date.now();
    const tRecentStart = new Date(now - 2 * 60_000).toISOString();
    const tRecentTool = new Date(now - 15_000).toISOString();
    const tStale = new Date(now - 45 * 60_000).toISOString();

    writeTranscript(appDataDir, rootId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: tRecentStart,
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: {
              TypeName: JSON.stringify('self'),
              Role: JSON.stringify('日志探测员'),
              Model: JSON.stringify('inherit'),
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        created_at: tRecentStart,
        content: `Created the following subagent:\n{\n  "conversationId":  "${activeSubId}"\n}`,
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tStale,
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: {
              TypeName: JSON.stringify('self'),
              Role: JSON.stringify('历史空闲成员'),
              Model: JSON.stringify('inherit'),
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        created_at: tStale,
        content: `Created the following subagent:\n{\n  "conversationId":  "${staleSubId}"\n}`,
      },
    ]);

    // Unreported running subagent with recent tool call (no update_focus -> extracts toolSummary)
    writeTranscript(appDataDir, activeSubId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: tRecentTool,
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('node --test'),
              toolSummary: JSON.stringify('执行真实日志回归测试'),
            },
          },
        ],
      },
    ]);

    // Stale unreported subagent whose transcript last activity is 45m ago
    const staleSubPath = writeTranscript(appDataDir, staleSubId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: tStale,
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: JSON.stringify('/repo/lib/activity.mjs') },
          },
        ],
      },
    ]);
    const staleDate = new Date(tStale);
    fs.utimesSync(staleSubPath, staleDate, staleDate);

    const res = inspectSubagentsStatus(rootId, appDataDir);
    assert.equal(res.exists, true);
    assert.equal(res.subagents.length, 2);

    const byId = new Map(res.subagents.map((s) => [s.conversationId, s]));
    const activeSub = byId.get(activeSubId);
    assert.equal(activeSub.status, 'running');
    assert.equal(activeSub.reportedAt, null);
    assert.equal(activeSub.lastActivityAt, tRecentTool);
    assert.equal(activeSub.lastSummary, '[run_command] 执行真实日志回归测试');

    const staleSub = byId.get(staleSubId);
    assert.equal(staleSub.status, 'idle');
    assert.equal(staleSub.reportedAt, null);
    assert.equal(staleSub.lastSummary, '[read_file] activity.mjs');

    // Missing root transcript degrades gracefully
    const missing = inspectSubagentsStatus('non-existent-root-id', appDataDir);
    assert.equal(missing.exists, false);
    assert.deepEqual(missing.subagents, []);
    assert.deepEqual(extractSessionSummaryFromTranscript('non-existent-root-id', appDataDir), {
      firstUserRequest: null,
      currentFocus: null,
      steps: [],
    });
  });
});

test('activity: extractFirstMeaningfulLine skips boilerplate lines, cleans Markdown, and falls back when all lines are boilerplate', () => {
  const reportText = [
    '状态：DONE',
    '**状态**：DONE_WITH_CONCERNS',
    '### 结论',
    '1) 结论',
    '---',
    '### **核心改动**已完成并通过全部单测',
    '- 补充说明行',
  ].join('\n');
  assert.equal(extractFirstMeaningfulLine(reportText), '核心改动已完成并通过全部单测');

  const bulletText = [
    '[DONE]',
    '## 总结',
    '- **修复**了 transcript 多行字符串解包逻辑',
  ].join('\n');
  assert.equal(extractFirstMeaningfulLine(bulletText), '修复了 transcript 多行字符串解包逻辑');

  // All lines are boilerplate -> falls back to first non-empty line
  assert.equal(extractFirstMeaningfulLine('DONE'), 'DONE');
  assert.equal(extractFirstMeaningfulLine('状态：DONE\n---\n### 结论'), '状态：DONE');

  // Truncation and empty/invalid inputs
  assert.equal(extractFirstMeaningfulLine('   \n</SYSTEM_MESSAGE>\n  '), null);
  assert.equal(extractFirstMeaningfulLine(null), null);
  const longLine = extractFirstMeaningfulLine('状态：DONE\n' + '甲'.repeat(60), 20);
  assert.equal(longLine.length, 20);
  assert.ok(longLine.endsWith('…'));
});

test('activity: extractSessionSummaryFromTranscript extracts and normalizes update_steps across formats and multiple calls', () => {
  withTempAppData((appDataDir) => {
    // 1. Direct array format + filtering empty titles + unknown status normalization + length/count truncation
    const convArray = 'root-steps-array';
    const longTitle = '步骤标题'.repeat(40); // 160 chars > 120
    const rawSteps = [
      { title: '   ', status: 'done' },
      { status: 'in_progress' },
      null,
      { title: '  第一步：分析需求  ', status: 'DONE' },
      { title: '第二步：未知状态归一', status: 'mystery_status' },
      { title: longTitle, status: 'in_progress' },
    ];
    for (let i = 4; i <= 25; i += 1) {
      rawSteps.push({ title: `后续步骤 ${i}`, status: i % 2 === 0 ? 'skipped' : 'failed' });
    }

    writeTranscript(appDataDir, convArray, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T10:00:00Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: rawSteps },
          },
        ],
      },
    ]);

    const resArray = extractSessionSummaryFromTranscript(convArray, appDataDir);
    assert.equal(resArray.steps.length, 20, 'steps must be capped at 20 items');
    assert.deepEqual(resArray.steps[0], { title: '第一步：分析需求', status: 'done' });
    assert.deepEqual(resArray.steps[1], { title: '第二步：未知状态归一', status: 'pending' });
    assert.equal(resArray.steps[2].status, 'in_progress');
    assert.equal(resArray.steps[2].title.length, 120);
    assert.ok(resArray.steps[2].title.endsWith('…'));
    assert.deepEqual(resArray.steps[3], { title: '后续步骤 4', status: 'skipped' });
    assert.deepEqual(resArray.steps[4], { title: '后续步骤 5', status: 'failed' });

    // 2. JSON string format
    const convJsonStr = 'root-steps-json-str';
    const jsonSteps = [
      { title: '拉取分支', status: 'done' },
      { title: '运行单测', status: 'in_progress' },
    ];
    writeTranscript(appDataDir, convJsonStr, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T10:05:00Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: JSON.stringify(jsonSteps) },
          },
        ],
      },
    ]);
    assert.deepEqual(extractSessionSummaryFromTranscript(convJsonStr, appDataDir).steps, jsonSteps);

    // 3. Double-escaped JSON string format + multiple update_steps calls take the last one
    const convMulti = 'root-steps-multi-double';
    const firstSteps = [
      { title: '旧步骤 1', status: 'in_progress' },
      { title: '旧步骤 2', status: 'pending' },
    ];
    const finalSteps = [
      { title: '最终步骤 1', status: 'done' },
      { title: '最终步骤 2', status: 'done' },
      { title: '最终步骤 3', status: 'in_progress' },
    ];
    writeTranscript(appDataDir, convMulti, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T10:10:00Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: firstSteps },
          },
        ],
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T10:15:00Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: JSON.stringify(JSON.stringify(finalSteps)) },
          },
        ],
      },
    ]);

    const resMulti = extractSessionSummaryFromTranscript(convMulti, appDataDir);
    assert.deepEqual(resMulti.steps, finalSteps);
  });
});

test('activity: resolveAppDataDir prioritizes ANTIGRAVITY_SIDECAR_APP_DATA_DIR and ignores unresolved placeholders', () => {
  const sidecarDir = path.join(os.tmpdir(), 'agy-sidecar-app-data');
  const appDir = path.join(os.tmpdir(), 'agy-regular-app-data');
  const defaultDir = path.join(os.homedir(), '.gemini', 'antigravity');

  assert.equal(
    resolveAppDataDir({
      ANTIGRAVITY_SIDECAR_APP_DATA_DIR: sidecarDir,
      ANTIGRAVITY_APP_DATA_DIR: appDir,
    }),
    path.resolve(sidecarDir),
  );
  assert.equal(
    resolveAppDataDir({
      ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '${ANTIGRAVITY_SIDECAR_APP_DATA_DIR}',
      ANTIGRAVITY_APP_DATA_DIR: appDir,
    }),
    path.resolve(appDir),
  );
  assert.equal(
    resolveAppDataDir({
      ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
      ANTIGRAVITY_APP_DATA_DIR: '${ANTIGRAVITY_APP_DATA_DIR}',
    }),
    defaultDir,
  );
  assert.equal(resolveAppDataDir({}), defaultDir);
});

test('activity: discoverSubagents & extractSessionSummaryFromTranscript cache by (path, mtimeMs, size), clone results, and invalidate on change/delete', () => {
  withTempAppData((appDataDir) => {
    clearActivityCache();
    const rootId = 'root-cache-test';
    const trPath = writeTranscript(appDataDir, rootId, [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-16T10:00:00Z',
        content: '<USER_REQUEST>缓存校验任务</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T10:00:01Z',
        tool_calls: [
          { name: 'update_focus', args: { focus: JSON.stringify('初始焦点') } },
          {
            name: 'invoke_subagent',
            args: { TypeName: JSON.stringify('self'), Role: JSON.stringify('Worker A') },
          },
        ],
      },
      {
        type: 'GENERIC',
        created_at: '2026-12-16T10:00:02Z',
        content: 'Created the following subagent:\n{"conversationId":"sub-cache-1"}',
      },
    ]);

    // 1. First calls read from disk
    const d1 = discoverSubagents(rootId, appDataDir);
    const s1 = extractSessionSummaryFromTranscript(rootId, appDataDir);
    assert.equal(d1.subagents.length, 1);
    assert.equal(s1.currentFocus, '初始焦点');
    const st1 = getActivityCacheStats();
    assert.equal(st1.discoverReads, 1);
    assert.equal(st1.discoverHits, 0);
    assert.equal(st1.summaryReads, 1);
    assert.equal(st1.summaryHits, 0);

    // Mutate returned objects to confirm defensive cloning protects cache
    d1.subagents[0].role = 'MUTATED';
    s1.steps.push({ title: 'injected', status: 'done' });

    // 2. Second calls hit cache without re-reading
    const d2 = discoverSubagents(rootId, appDataDir);
    const s2 = extractSessionSummaryFromTranscript(rootId, appDataDir);
    assert.equal(d2.subagents[0].role, 'Worker A');
    assert.deepEqual(s2.steps, []);
    const st2 = getActivityCacheStats();
    assert.equal(st2.discoverReads, 1);
    assert.equal(st2.discoverHits, 1);
    assert.equal(st2.summaryReads, 1);
    assert.equal(st2.summaryHits, 1);

    // 3. Appending to transcript invalidates cache and re-reads
    fs.appendFileSync(
      trPath,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T10:01:00Z',
        tool_calls: [
          { name: 'update_focus', args: { focus: JSON.stringify('更新后的焦点') } },
          {
            name: 'invoke_subagent',
            args: { TypeName: JSON.stringify('research'), Role: JSON.stringify('Worker B') },
          },
        ],
      })}\n${JSON.stringify({
        type: 'GENERIC',
        created_at: '2026-12-16T10:01:01Z',
        content: 'Created the following subagent:\n{"conversationId":"sub-cache-2"}',
      })}\n`,
      'utf8',
    );
    const d3 = discoverSubagents(rootId, appDataDir);
    const s3 = extractSessionSummaryFromTranscript(rootId, appDataDir);
    assert.equal(d3.subagents.length, 2);
    assert.equal(s3.currentFocus, '更新后的焦点');
    const st3 = getActivityCacheStats();
    assert.equal(st3.discoverReads, 2);
    assert.equal(st3.summaryReads, 2);

    // 4. Deleting file invalidates cache and degrades cleanly
    fs.unlinkSync(trPath);
    assert.equal(discoverSubagents(rootId, appDataDir).exists, false);
    assert.deepEqual(extractSessionSummaryFromTranscript(rootId, appDataDir), {
      firstUserRequest: null,
      currentFocus: null,
      steps: [],
    });
  });
});
