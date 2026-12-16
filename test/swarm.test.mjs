import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SWARM_TAIL,
  MAX_OVERVIEW_JSON_BYTES,
  MAX_SWARM_TAIL,
  MIN_SWARM_TAIL,
  TRANSCRIPT_TAIL_BYTES,
  clampTail,
  clearSwarmLocatorCache,
  getSwarmSnapshot,
  inspectMemberTranscript,
  isSafeConversationId,
  locateSwarmForConversation,
  parseMessageMentions,
} from '../lib/swarm.mjs';

function withTempAppData(fn) {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-swarm-test-'));
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  clearSwarmLocatorCache();
  try {
    return fn(appDataDir);
  } finally {
    clearSwarmLocatorCache();
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return filePath;
}

function writeLines(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
  fs.writeFileSync(filePath, `${content}\n`, 'utf8');
  return filePath;
}

function createSwarmFixture(appDataDir, coordinatorConvId, { members, title, board, plan, view } = {}) {
  const swarmDir = path.join(appDataDir, 'brain', coordinatorConvId, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });
  writeJson(path.join(swarmDir, 'members.json'), {
    ...(title !== undefined ? { title } : {}),
    members: members || {},
  });
  if (board !== undefined) {
    writeLines(path.join(swarmDir, 'board.jsonl'), board);
  }
  if (plan !== undefined) {
    writeJson(path.join(swarmDir, 'plan.json'), plan);
  }
  if (view !== undefined) {
    writeJson(path.join(swarmDir, 'view.json'), view);
  }
  return swarmDir;
}

function writeMemberTranscript(appDataDir, memberConvId, records, { mtimeMs } = {}) {
  const trPath = path.join(
    appDataDir,
    'brain',
    memberConvId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  writeLines(trPath, records);
  if (Number.isFinite(mtimeMs)) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(trPath, dt, dt);
  }
  return trPath;
}

test('swarm locator: coordinator lookup, worker reverse lookup, fallback coordinator, cache TTL & bypassCache, and traversal rejection', () => {
  withTempAppData((appDataDir) => {
    const coordId = '12d47066-0b10-4aa4-bf87-870175eb18e6';
    const workerId = 'b2e9c398-661d-4f5a-9389-bdb7a5993d0c';
    const fallbackCoordId = 'coord-fallback-no-cid';

    createSwarmFixture(appDataDir, coordId, {
      title: 'Native Swarm Alpha',
      members: {
        coordinator: { conversation_id: coordId, role: 'coordinator', channels: ['*'] },
        parser: { conversation_id: workerId, role: 'worker', channels: ['main', 'backend'] },
      },
    });

    // 1. Direct coordinator lookup
    const coordLoc = locateSwarmForConversation(coordId, appDataDir);
    assert.ok(coordLoc);
    assert.equal(coordLoc.swarmId, coordId);
    assert.equal(coordLoc.member, 'coordinator');
    assert.equal(
      coordLoc.swarmDir,
      fs.realpathSync(path.join(appDataDir, 'brain', coordId, '.system_generated', 'swarm')),
    );

    // 2. Worker reverse lookup
    const workerLoc = locateSwarmForConversation(workerId, appDataDir);
    assert.ok(workerLoc);
    assert.equal(workerLoc.swarmId, coordId);
    assert.equal(workerLoc.member, 'parser');

    // 3. Coordinator fallback to 'coordinator' when conversation_id omitted in members.json
    createSwarmFixture(appDataDir, fallbackCoordId, {
      members: {
        coordinator: { role: 'coordinator' },
        helper: { conversation_id: 'helper-conv-1' },
      },
    });
    const fbLoc = locateSwarmForConversation(fallbackCoordId, appDataDir);
    assert.ok(fbLoc);
    assert.equal(fbLoc.swarmId, fallbackCoordId);
    assert.equal(fbLoc.member, 'coordinator');

    // 4. Not found -> null / found: false
    assert.equal(locateSwarmForConversation('unknown-conv-999', appDataDir), null);
    assert.deepEqual(getSwarmSnapshot('unknown-conv-999', { appDataDir }), {
      found: false,
      conversationId: 'unknown-conv-999',
      swarmId: null,
      member: null,
    });
    assert.deepEqual(getSwarmSnapshot('', { appDataDir }), {
      found: false,
      conversationId: null,
      swarmId: null,
      member: null,
    });

    // 5. Path traversal and control character rejection
    const badIds = ['../etc', '../../etc/passwd', 'a/b', 'a\\b', '.', '..', 'conv\x00null', 'conv\nline'];
    for (const badId of badIds) {
      assert.equal(isSafeConversationId(badId), false, `expected unsafe id: ${JSON.stringify(badId)}`);
      assert.equal(locateSwarmForConversation(badId, appDataDir), null);
      const snap = getSwarmSnapshot(badId, { appDataDir });
      assert.equal(snap.found, false);
      assert.equal(snap.swarmId, null);
      assert.equal(snap.member, null);
    }

    // 6. Symlink escaping brain/ must be rejected
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-swarm-outside-'));
    try {
      const outsideSwarm = path.join(outsideDir, '.system_generated', 'swarm');
      fs.mkdirSync(outsideSwarm, { recursive: true });
      writeJson(path.join(outsideSwarm, 'members.json'), {
        members: { coordinator: { conversation_id: 'symlink-escape' } },
      });
      fs.symlinkSync(outsideDir, path.join(appDataDir, 'brain', 'symlink-escape'));
      assert.equal(locateSwarmForConversation('symlink-escape', appDataDir, { bypassCache: true }), null);
      assert.equal(getSwarmSnapshot('symlink-escape', { appDataDir, bypassCache: true }).found, false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // 7. 3s reverse-scan cache & bypassCache option
    const lateCoordId = 'coord-late-swarm';
    const lateWorkerId = 'worker-late-1';
    fs.mkdirSync(path.join(appDataDir, 'brain', lateCoordId), { recursive: true });

    const t0 = 1_700_000_000_000;
    assert.equal(locateSwarmForConversation(lateWorkerId, appDataDir, { nowMs: t0 }), null);

    // Add swarm inside existing dir (brain dir mtime unchanged) -> cached miss until bypassCache or TTL expiry
    createSwarmFixture(appDataDir, lateCoordId, {
      members: {
        coordinator: { conversation_id: lateCoordId },
        lateWorker: { conversation_id: lateWorkerId },
      },
    });
    assert.equal(locateSwarmForConversation(lateWorkerId, appDataDir, { nowMs: t0 + 500 }), null);
    const bypassed = locateSwarmForConversation(lateWorkerId, appDataDir, {
      bypassCache: true,
      nowMs: t0 + 500,
    });
    assert.ok(bypassed);
    assert.equal(bypassed.swarmId, lateCoordId);
    assert.equal(bypassed.member, 'lateWorker');

    // After 3s TTL expires, cached lookup refreshes automatically
    const afterTtl = locateSwarmForConversation(lateWorkerId, appDataDir, { nowMs: t0 + 3500 });
    assert.ok(afterTtl);
    assert.equal(afterTtl.swarmId, lateCoordId);
    assert.equal(afterTtl.member, 'lateWorker');
  });
});

test('swarm mentions: @name, case-insensitivity, word boundaries, numbered group @worker -> worker-1..N, @all, and @#channel', () => {
  const roster = ['coordinator', 'parser', 'worker-1', 'worker-2', 'worker-10', 'qa_lead'];

  // Exact + case-insensitive + punctuation boundaries + email rejection + non-matching prefix rejection
  const r1 = parseMessageMentions(
    '请 @PARSER 和 (@qa_lead): 确认，忽略 user@parser.io 与 @parser-extra 以及 foo@worker-1',
    roster,
  );
  assert.deepEqual(r1.mentions, ['parser', 'qa_lead']);
  assert.equal(r1.all, false);
  assert.deepEqual(r1.channelMentions, []);

  // Numbered group prefix @worker matches worker-1, worker-2, worker-10 sorted numerically
  const r2 = parseMessageMentions('@Worker 请同步进展，@worker 重复不重算', roster);
  assert.deepEqual(r2.mentions, ['worker-1', 'worker-2', 'worker-10']);
  assert.equal(r2.all, false);

  // Specific numbered member @worker-2 matches only worker-2
  const r3 = parseMessageMentions('@worker-2 单独处理这个用例', roster);
  assert.deepEqual(r3.mentions, ['worker-2']);

  // @all + @#channel (filtering main / all / here, lowercasing, deduplicating, respecting valid channel regex)
  const r4 = parseMessageMentions(
    '@ALL 请关注 @#Backend、@#qa-team、@#main、@#ALL、@#here、@#Backend 和非法 @#bad_ch',
    roster,
  );
  assert.deepEqual(r4.mentions, []);
  assert.equal(r4.all, true);
  assert.deepEqual(r4.channelMentions, ['backend', 'qa-team']);
});

test('swarm board, channels, edges, plan/view overview, and narrator fallback view.json', () => {
  withTempAppData((appDataDir) => {
    const coordId = 'coord-board-1';
    const parserId = 'worker-parser-1';
    const w1Id = 'worker-shard-1';
    const w2Id = 'worker-shard-2';
    const killedId = 'worker-killed-1';
    const narratorId = 'narrator-conv-1';
    const monitorId = 'monitor-conv-1';

    createSwarmFixture(appDataDir, coordId, {
      title: 'Swarm 看板联调',
      members: {
        coordinator: {
          conversation_id: coordId,
          model: 'gemini-4-pro',
          role: 'coordinator',
          wake_mode: 'mention',
          last_read_seq: 9,
          killed: false,
          channels: ['*'],
        },
        parser: {
          conversation_id: parserId,
          model: 'gemini-4-flash',
          role: 'worker',
          wake_mode: 'all',
          last_read_seq: 6,
          killed: false,
          channels: ['main', 'backend'],
        },
        'worker-1': {
          conversation_id: w1Id,
          role: 'worker',
          last_read_seq: 4,
          killed: false,
          channels: ['main', 'backend'],
        },
        'worker-2': {
          conversation_id: w2Id,
          role: 'worker',
          last_read_seq: 9,
          killed: false,
          channels: ['main', 'frontend'],
        },
        retired: {
          conversation_id: killedId,
          role: 'worker',
          last_read_seq: 1,
          killed: true,
          channels: ['main', 'backend'],
        },
        'narrator-1': {
          conversation_id: narratorId,
          role: 'worker', // should be promoted to 'narrator' by name rule
          killed: false,
          channels: ['*'],
        },
        monitor: {
          conversation_id: monitorId,
          killed: false,
          channels: ['*'],
        },
      },
      board: [
        '',
        {
          seq: 1,
          agent: 'coordinator',
          text: '创建后端频道',
          time: '2026-12-16T10:00:00Z',
          control: { op: 'create', channel: 'backend', topic: '后端解析与接口', members: ['parser', 'worker-1'] },
        },
        {
          seq: 2,
          agent: 'coordinator',
          text: '创建临时排查频道',
          time: '2026-12-16T10:00:05Z',
          control: { op: 'create', channel: 'triage', topic: '临时排障' },
        },
        '{corrupted-json-line-in-middle',
        {
          seq: 3,
          agent: 'coordinator',
          channel: '',
          text: '@parser 请先搭好解析骨架，自己不自指 @coordinator，忽略 @narrator-1',
          time: '2026-12-16T10:01:00Z',
        },
        {
          seq: 4,
          agent: 'coordinator',
          channel: 'backend',
          text: '@#backend 请检查契约字段对齐',
          time: '2026-12-16T10:02:00Z',
        },
        {
          seq: 5,
          agent: 'parser',
          channel: 'backend',
          text: '@worker 请并行补齐单测',
          time: '2026-12-16T10:03:00Z',
        },
        {
          seq: 6,
          agent: 'coordinator',
          text: '@all 同步当前进度',
          time: '2026-12-16T10:04:00Z',
        },
        {
          seq: 7,
          agent: 'narrator-1',
          text: '@parser @all 我是 narrator 播报，不进 edges',
          time: '2026-12-16T10:05:00Z',
        },
        {
          seq: 8,
          agent: 'coordinator',
          text: '归档排查频道',
          time: '2026-12-16T10:06:00Z',
          control: { op: 'archive', channel: 'triage' },
        },
        {
          seq: 9,
          agent: 'worker-1',
          channel: 'backend',
          text: '@parser 后端单测已补全',
          time: '2026-12-16T10:07:00Z',
        },
        '{"seq":10,"agent":"worker-2","text":"half-written-truncated-line',
      ],
      plan: {
        goal: { title: '交付原生 Swarm 后端', line: '只读解析 + Sidecar API' },
        tasks: {
          parser: '实现 lib/swarm.mjs',
          'worker-1': '编写 swarm.test.mjs',
        },
        threads: [
          { id: 'backend', title: '后端引擎', goal: '完成解析与接口', tasks: ['解析器', 'HTTP 路由'] },
        ],
      },
    });

    // Without view.json -> overview comes from plan.json
    const snapPlanOnly = getSwarmSnapshot(parserId, { appDataDir, bypassCache: true });
    assert.equal(snapPlanOnly.found, true);
    assert.equal(snapPlanOnly.unchanged, false);
    assert.equal(snapPlanOnly.swarmId, coordId);
    assert.equal(snapPlanOnly.member, 'parser');
    assert.equal(snapPlanOnly.title, 'Swarm 看板联调');
    assert.equal(snapPlanOnly.head, 9);
    assert.equal(snapPlanOnly.totalMessages, 9); // skipped empty, corrupt, and trailing half line
    assert.equal(snapPlanOnly.truncated, false);
    assert.deepEqual(snapPlanOnly.overview, {
      source: 'plan',
      goalTitle: '交付原生 Swarm 后端',
      goalLine: '只读解析 + Sidecar API',
      headline: null,
      runningSummary: null,
      threads: [{ id: 'backend', title: '后端引擎', goal: '完成解析与接口', tasks: ['解析器', 'HTTP 路由'] }],
    });

    // Verify channels: main first, active backend/frontend, archived triage
    const chByName = new Map(snapPlanOnly.channels.map((c) => [c.name, c]));
    assert.equal(snapPlanOnly.channels[0].name, 'main');
    assert.deepEqual(chByName.get('main'), { name: 'main', topic: '', archived: false, messageCount: 3 });
    assert.deepEqual(chByName.get('backend'), {
      name: 'backend',
      topic: '后端解析与接口',
      archived: false,
      messageCount: 3,
    });
    assert.deepEqual(chByName.get('frontend'), { name: 'frontend', topic: '', archived: false, messageCount: 0 });
    assert.deepEqual(chByName.get('triage'), { name: 'triage', topic: '临时排障', archived: true, messageCount: 0 });

    // Verify edges:
    // seq 3: coordinator -> parser (direct) [self & narrator-1 ignored]
    // seq 4: coordinator -> parser, worker-1 (direct via @#backend; retired is killed so excluded)
    // seq 5: parser -> worker-1, worker-2 (direct via @worker)
    // seq 6: coordinator -> parser, worker-1, worker-2 (viaAll via @all; retired/narrator/monitor excluded)
    // seq 7: narrator-1 ignored (isRoleWorker)
    // seq 9: worker-1 -> parser (direct)
    const edgeKey = (e) => `${e.from}->${e.to}`;
    const edgeByKey = new Map(snapPlanOnly.edges.map((e) => [edgeKey(e), e]));
    assert.deepEqual(edgeByKey.get('coordinator->parser'), {
      from: 'coordinator',
      to: 'parser',
      count: 3,
      direct: 2,
      viaAll: 1,
    });
    assert.deepEqual(edgeByKey.get('coordinator->worker-1'), {
      from: 'coordinator',
      to: 'worker-1',
      count: 2,
      direct: 1,
      viaAll: 1,
    });
    assert.deepEqual(edgeByKey.get('coordinator->worker-2'), {
      from: 'coordinator',
      to: 'worker-2',
      count: 1,
      direct: 0,
      viaAll: 1,
    });
    assert.deepEqual(edgeByKey.get('parser->worker-1'), {
      from: 'parser',
      to: 'worker-1',
      count: 1,
      direct: 1,
      viaAll: 0,
    });
    assert.deepEqual(edgeByKey.get('parser->worker-2'), {
      from: 'parser',
      to: 'worker-2',
      count: 1,
      direct: 1,
      viaAll: 0,
    });
    assert.deepEqual(edgeByKey.get('worker-1->parser'), {
      from: 'worker-1',
      to: 'parser',
      count: 1,
      direct: 1,
      viaAll: 0,
    });
    assert.equal(edgeByKey.has('coordinator->retired'), false);
    assert.equal(edgeByKey.has('coordinator->narrator-1'), false);
    assert.equal(edgeByKey.has('narrator-1->parser'), false);
    assert.equal(edgeByKey.has('coordinator->coordinator'), false);
    // Edges sorted descending by count
    for (let i = 1; i < snapPlanOnly.edges.length; i += 1) {
      assert.ok(snapPlanOnly.edges[i - 1].count >= snapPlanOnly.edges[i].count);
    }

    // Verify member fields (posts, unread, taskHint, isSelf, isRoleWorker, counts)
    const memberByName = new Map(snapPlanOnly.members.map((m) => [m.name, m]));
    assert.equal(memberByName.get('parser').isSelf, true);
    assert.equal(memberByName.get('coordinator').isSelf, false);
    assert.equal(memberByName.get('parser').posts, 1);
    assert.equal(memberByName.get('parser').lastPostSeq, 5);
    assert.equal(memberByName.get('parser').lastPostTime, '2026-12-16T10:03:00Z');
    assert.equal(memberByName.get('parser').unread, 3); // head 9 - last_read_seq 6
    assert.equal(memberByName.get('parser').taskHint, '实现 lib/swarm.mjs');
    assert.equal(memberByName.get('retired').status, 'killed');
    assert.equal(memberByName.get('retired').unread, 0); // killed members always 0 unread
    assert.equal(memberByName.get('narrator-1').role, 'narrator');
    assert.equal(memberByName.get('narrator-1').isRoleWorker, true);
    assert.equal(memberByName.get('monitor').role, 'monitor');
    assert.equal(memberByName.get('monitor').isRoleWorker, true);

    // counts excludes narrator-1 and monitor (5 task members: coordinator, parser, worker-1, worker-2, retired)
    assert.deepEqual(snapPlanOnly.counts, {
      working: 0,
      waiting: 4,
      killed: 1,
      total: 5,
      active: 4,
    });

    // Now write narrator fallback view.json (<brain>/<narratorId>/swarm_view/view.json)
    writeJson(path.join(appDataDir, 'brain', narratorId, 'swarm_view', 'view.json'), {
      headline: '核心解析完成，等待联调',
      running_summary: 'parser 与 worker-1 已完成第一轮开发',
    });

    const snapWithNarratorView = getSwarmSnapshot(coordId, { appDataDir });
    assert.notEqual(snapWithNarratorView.etag, snapPlanOnly.etag);
    assert.equal(snapWithNarratorView.overview.source, 'view');
    assert.equal(snapWithNarratorView.overview.headline, '核心解析完成，等待联调');
    assert.equal(snapWithNarratorView.overview.runningSummary, 'parser 与 worker-1 已完成第一轮开发');
    // Missing goal/threads in view.json gracefully fall back to plan.json
    assert.equal(snapWithNarratorView.overview.goalTitle, '交付原生 Swarm 后端');
    assert.equal(snapWithNarratorView.overview.threads.length, 1);

    // Direct swarm/view.json takes precedence over narrator fallback; oversized (> 64 KiB) is ignored safely
    const swarmViewPath = path.join(appDataDir, 'brain', coordId, '.system_generated', 'swarm', 'view.json');
    writeJson(swarmViewPath, {
      headline: '本地 swarm/view.json 覆盖标题',
      running_summary: '全部进入验收',
      goal: { title: '新目标标题', line: '新目标描述' },
      threads: [{ id: 't2', title: '验收', goal: '跑通单测', tasks: ['验收任务'] }],
    });
    const snapDirectView = getSwarmSnapshot(coordId, { appDataDir });
    assert.equal(snapDirectView.overview.source, 'view');
    assert.equal(snapDirectView.overview.headline, '本地 swarm/view.json 覆盖标题');
    assert.equal(snapDirectView.overview.goalTitle, '新目标标题');
    assert.equal(snapDirectView.overview.threads[0].id, 't2');

    // Oversized swarm/view.json (> 64 KiB) must be skipped safely without throwing
    fs.writeFileSync(
      swarmViewPath,
      JSON.stringify({ headline: 'X'.repeat(MAX_OVERVIEW_JSON_BYTES + 2048) }),
      'utf8',
    );
    const snapOversizedView = getSwarmSnapshot(coordId, { appDataDir });
    assert.equal(snapOversizedView.overview.source, 'plan');
    assert.equal(snapOversizedView.overview.headline, null);
  });
});

test('swarm transcript inspection: steps, working/waiting/killed status, activity summaries, failure detection, and 128 KiB tail bound', () => {
  withTempAppData((appDataDir) => {
    const nowMs = Date.now();
    const coordId = 'coord-transcript-1';
    const wWorkingToolId = 'worker-tool-working';
    const wWorkingBgId = 'worker-bg-running';
    const wWakeupId = 'worker-just-woke';
    const wStaleId = 'worker-stale-timeout';
    const wWaitReplyId = 'worker-reply-wait';
    const wWaitSwarmId = 'worker-swarm-wait';
    const wQuotaErrId = 'worker-quota-err';
    const wToolErrId = 'worker-tool-err';
    const wBigLogId = 'worker-big-log';

    createSwarmFixture(appDataDir, coordId, {
      title: 'Status Matrix',
      members: {
        coordinator: { conversation_id: coordId, role: 'coordinator' },
        'a-working-tool': { conversation_id: wWorkingToolId, role: 'worker' },
        'b-working-bg': { conversation_id: wWorkingBgId, role: 'worker' },
        'c-wakeup': { conversation_id: wWakeupId, role: 'worker' },
        'd-stale': { conversation_id: wStaleId, role: 'worker' },
        'e-wait-reply': { conversation_id: wWaitReplyId, role: 'worker' },
        'f-wait-swarm': { conversation_id: wWaitSwarmId, role: 'worker' },
        'g-quota': { conversation_id: wQuotaErrId, role: 'worker' },
        'h-error': { conversation_id: wToolErrId, role: 'worker' },
        'i-big-log': { conversation_id: wBigLogId, role: 'worker' },
        'z-killed': { conversation_id: 'killed-conv', role: 'worker', killed: true },
      },
    });

    // Coordinator: working with run_command (no toolSummary -> mapped Chinese label)
    writeMemberTranscript(
      appDataDir,
      coordId,
      [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run swarm' },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
        },
      ],
      { mtimeMs: nowMs - 10_000 },
    );

    // a-working-tool: double-quoted toolSummary unwrapped, active tool_calls
    writeMemberTranscript(
      appDataDir,
      wWorkingToolId,
      [
        { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wake up' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'run_command',
              args: { toolSummary: JSON.stringify('执行 swarm 单元测试') },
            },
          ],
        },
      ],
      { mtimeMs: nowMs - 5_000 },
    );

    // b-working-bg: swarm_wait DONE, but sibling background command in same batch still RUNNING -> working!
    writeMemberTranscript(
      appDataDir,
      wWorkingBgId,
      [
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: '"node long.mjs"' } },
            { name: 'swarm_wait', args: {} },
          ],
        },
        { step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'Still running...' },
        { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Waiting on board' },
      ],
      { mtimeMs: nowMs - 5_000 },
    );

    // c-wakeup: just received SYSTEM_MESSAGE wakeup within 15m -> working
    writeMemberTranscript(
      appDataDir,
      wWakeupId,
      [
        { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old reply' },
        { step_index: 1, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Board] @c-wakeup wake up' },
      ],
      { mtimeMs: nowMs - 30_000 },
    );

    // d-stale: active tool_calls but mtime > 15 min ago -> waiting (timed out)
    writeMemberTranscript(
      appDataDir,
      wStaleId,
      [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'read_board', args: {} }],
        },
      ],
      { mtimeMs: nowMs - 20 * 60_000 },
    );

    // e-wait-reply: no tool_calls, long thinking truncated to <= 120 chars -> waiting
    const longThinking = `第一行思考摘要：${'字'.repeat(160)}\n第二行不应被取到`;
    writeMemberTranscript(
      appDataDir,
      wWaitReplyId,
      [
        {
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: longThinking,
          content: 'Finished reply',
        },
      ],
      { mtimeMs: nowMs - 2_000 },
    );

    // f-wait-swarm: post_message + swarm_wait both DONE -> waiting, activity mapped to 等待留言板消息
    writeMemberTranscript(
      appDataDir,
      wWaitSwarmId,
      [
        {
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'post_message', args: {} },
            { name: 'swarm_wait', args: {} },
          ],
        },
        { step_index: 11, type: 'GENERIC', status: 'DONE', content: 'Posted' },
        { step_index: 12, type: 'GENERIC', status: 'DONE', content: 'Sleeping' },
      ],
      { mtimeMs: nowMs - 1_000 },
    );

    // g-quota: ends with ERROR_MESSAGE matching quota regex
    writeMemberTranscript(
      appDataDir,
      wQuotaErrId,
      [
        { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'Checking API' },
        {
          step_index: 1,
          type: 'ERROR_MESSAGE',
          status: 'ERROR',
          content: 'HTTP 429 RESOURCE_EXHAUSTED: You have exhausted your capacity',
        },
      ],
      { mtimeMs: nowMs - 2_000 },
    );

    // h-error: ends with failed tool step (non-quota error)
    writeMemberTranscript(
      appDataDir,
      wToolErrId,
      [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: {} }],
        },
        {
          step_index: 1,
          type: 'GENERIC',
          status: 'FAILED',
          error: 'ENOENT: no such file or directory',
        },
      ],
      { mtimeMs: nowMs - 2_000 },
    );

    // i-big-log: transcript > 128 KiB to verify bounded tail read + max(step_index)+1
    const bigLines = [];
    const pad = 'P'.repeat(2048);
    for (let i = 0; i < 90; i += 1) {
      bigLines.push(JSON.stringify({ step_index: i, type: 'GENERIC', status: 'DONE', content: pad }));
    }
    bigLines.push(
      JSON.stringify({
        step_index: 90,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'post_message', args: {} }],
      }),
    );
    const bigPath = writeMemberTranscript(appDataDir, wBigLogId, bigLines, { mtimeMs: nowMs - 1_000 });
    assert.ok(fs.statSync(bigPath).size > TRANSCRIPT_TAIL_BYTES, 'fixture transcript should exceed 128 KiB');

    const snap = getSwarmSnapshot(coordId, { appDataDir, nowMs, bypassCache: true });
    const byName = new Map(snap.members.map((m) => [m.name, m]));

    // Verify statuses, steps, activities, failures
    assert.equal(byName.get('coordinator').status, 'working');
    assert.equal(byName.get('coordinator').steps, 5); // max step_index 4 + 1
    assert.equal(byName.get('coordinator').activity, '执行命令');

    assert.equal(byName.get('a-working-tool').status, 'working');
    assert.equal(byName.get('a-working-tool').activity, '执行 swarm 单元测试');

    assert.equal(byName.get('b-working-bg').status, 'working');
    assert.equal(byName.get('b-working-bg').activity, '等待留言板消息');

    assert.equal(byName.get('c-wakeup').status, 'working');

    assert.equal(byName.get('d-stale').status, 'waiting');
    assert.equal(byName.get('d-stale').activity, '读取留言板');

    assert.equal(byName.get('e-wait-reply').status, 'waiting');
    assert.equal(byName.get('e-wait-reply').steps, 1); // no step_index -> valid record count
    assert.ok(byName.get('e-wait-reply').activity.startsWith('第一行思考摘要：'));
    assert.equal(byName.get('e-wait-reply').activity.length, 120);
    assert.ok(byName.get('e-wait-reply').activity.endsWith('…'));

    assert.equal(byName.get('f-wait-swarm').status, 'waiting');
    assert.equal(byName.get('f-wait-swarm').steps, 13);
    assert.equal(byName.get('f-wait-swarm').activity, '等待留言板消息');

    assert.equal(byName.get('g-quota').status, 'waiting');
    assert.deepEqual(byName.get('g-quota').failure, {
      kind: 'quota',
      detail: 'HTTP 429 RESOURCE_EXHAUSTED: You have exhausted your capacity',
    });

    assert.equal(byName.get('h-error').status, 'waiting');
    assert.deepEqual(byName.get('h-error').failure, {
      kind: 'error',
      detail: 'ENOENT: no such file or directory',
    });

    assert.equal(byName.get('i-big-log').status, 'working');
    assert.equal(byName.get('i-big-log').steps, 91);
    assert.equal(byName.get('i-big-log').activity, '发送留言板消息');

    assert.equal(byName.get('z-killed').status, 'killed');
    assert.equal(byName.get('z-killed').steps, 0);

    // Verify member sort order: working (coordinator first, then alpha) -> waiting (alpha) -> killed
    const orderedNames = snap.members.map((m) => m.name);
    assert.deepEqual(orderedNames, [
      'coordinator',
      'a-working-tool',
      'b-working-bg',
      'c-wakeup',
      'i-big-log',
      'd-stale',
      'e-wait-reply',
      'f-wait-swarm',
      'g-quota',
      'h-error',
      'z-killed',
    ]);

    assert.deepEqual(snap.counts, {
      working: 5,
      waiting: 5,
      killed: 1,
      total: 11,
      active: 10,
    });

    // Direct inspectMemberTranscript handles missing file gracefully
    assert.deepEqual(inspectMemberTranscript(path.join(appDataDir, 'does-not-exist.jsonl')), {
      steps: 0,
      activity: null,
      failure: null,
      status: 'waiting',
      model: null,
    });
  });
});

test('swarm tail truncation, role-only swarm counts safety, and ETag hit/invalidation', () => {
  withTempAppData((appDataDir) => {
    assert.equal(clampTail(undefined), DEFAULT_SWARM_TAIL);
    assert.equal(clampTail('not-a-num'), DEFAULT_SWARM_TAIL);
    assert.equal(clampTail('0'), MIN_SWARM_TAIL);
    assert.equal(clampTail('-9'), MIN_SWARM_TAIL);
    assert.equal(clampTail('9999'), MAX_SWARM_TAIL);
    assert.equal(clampTail('25'), 25);

    const coordId = 'coord-tail-etag';
    const workerId = 'worker-tail-etag';
    const board = [];
    for (let i = 1; i <= 12; i += 1) {
      board.push({
        seq: i,
        agent: 'coordinator',
        text: `@parser message #${i}`,
        time: `2026-12-16T11:${String(i).padStart(2, '0')}:00Z`,
      });
    }

    const swarmDir = createSwarmFixture(appDataDir, coordId, {
      title: 'Tail & ETag Test',
      members: {
        coordinator: { conversation_id: coordId, role: 'coordinator' },
        parser: { conversation_id: workerId, role: 'worker' },
      },
      board,
    });

    // Tail truncation keeps full edges & counts while returning only last 4 messages
    const snap1 = getSwarmSnapshot(coordId, { appDataDir, tail: 4, bypassCache: true });
    assert.equal(snap1.found, true);
    assert.equal(snap1.unchanged, false);
    assert.equal(snap1.totalMessages, 12);
    assert.equal(snap1.head, 12);
    assert.equal(snap1.truncated, true);
    assert.equal(snap1.messages.length, 4);
    assert.deepEqual(
      snap1.messages.map((m) => m.seq),
      [9, 10, 11, 12],
    );
    assert.deepEqual(snap1.edges, [
      { from: 'coordinator', to: 'parser', count: 12, direct: 12, viaAll: 0 },
    ]);
    assert.match(snap1.etag, /^[0-9a-f]{16}$/);

    // ETag hit returns unchanged: true immediately without payload arrays
    const hit = getSwarmSnapshot(coordId, { appDataDir, tail: 4, etag: snap1.etag });
    assert.deepEqual(hit, {
      found: true,
      unchanged: true,
      etag: snap1.etag,
      conversationId: coordId,
      swarmId: coordId,
      member: 'coordinator',
    });

    // Changing tail invalidates ETag
    const diffTail = getSwarmSnapshot(coordId, { appDataDir, tail: 6, etag: snap1.etag });
    assert.equal(diffTail.unchanged, false);
    assert.notEqual(diffTail.etag, snap1.etag);
    assert.equal(diffTail.messages.length, 6);

    // Appending to board.jsonl refreshes ETag and returns full snapshot
    fs.appendFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 13, agent: 'parser', text: '@coordinator ack' })}\n`,
      'utf8',
    );
    const afterBoard = getSwarmSnapshot(coordId, { appDataDir, tail: 4, etag: snap1.etag });
    assert.equal(afterBoard.unchanged, false);
    assert.notEqual(afterBoard.etag, snap1.etag);
    assert.equal(afterBoard.head, 13);
    assert.equal(afterBoard.totalMessages, 13);

    // Updating a surviving member transcript also refreshes ETag
    writeMemberTranscript(appDataDir, workerId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { toolSummary: '"Checking diff"' } }],
      },
    ]);
    const afterTranscript = getSwarmSnapshot(coordId, {
      appDataDir,
      tail: 4,
      etag: afterBoard.etag,
    });
    assert.equal(afterTranscript.unchanged, false);
    assert.notEqual(afterTranscript.etag, afterBoard.etag);
    const parserMember = afterTranscript.members.find((m) => m.name === 'parser');
    assert.equal(parserMember.status, 'working');
    assert.equal(parserMember.activity, 'Checking diff');

    // Role-only swarm (only narrator + monitor) does not crash and reports zero task counts
    const roleOnlyId = 'coord-role-only';
    createSwarmFixture(appDataDir, roleOnlyId, {
      members: {
        narrator: { conversation_id: roleOnlyId, role: 'narrator' },
        monitor: { conversation_id: 'mon-only', role: 'monitor' },
      },
    });
    const roleOnlySnap = getSwarmSnapshot(roleOnlyId, { appDataDir, bypassCache: true });
    assert.equal(roleOnlySnap.found, true);
    assert.deepEqual(roleOnlySnap.counts, { working: 0, waiting: 0, killed: 0, total: 0, active: 0 });
  });
});
