import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SWARM_TAIL_LIMIT,
  MAX_SWARM_TAIL_LIMIT,
  applyConversationInput,
  applyStructuredPayloadState,
  applySwarmPayloadState,
  buildActionToolArgs,
  buildRefreshToolArgs,
  computeCircularGraphLayout,
  computeDataSignature,
  computeDynamicTabTitle,
  computeSwarmReplayGraph,
  createInitialState,
  detectThemeFromColor,
  filterSwarmMessages,
  formatReceiptAnswer,
  formatShortConversationId,
  formatTime,
  getDraftAnswer,
  getNextSwarmTailLimit,
  getOrCreateDraft,
  isTextEditingTarget,
  mapSidecarCssVariables,
  parseFileUriForAuxPane,
  partitionDecisions,
  resetSessionScopedState,
  resolveEffectiveKind,
  resolveReplayPosition,
  sortSubagentsForDisplay,
  sortTasksForDisplay,
} from '../app/src/inbox-state.mjs';

test('inbox-state: createInitialState returns isolated fresh instances with new metadata defaults', () => {
  const s1 = createInitialState();
  const s2 = createInitialState();

  assert.notStrictEqual(s1, s2);
  assert.notStrictEqual(s1.items, s2.items);
  assert.notStrictEqual(s1.tasks, s2.tasks);
  assert.notStrictEqual(s1.subagents, s2.subagents);
  assert.notStrictEqual(s1.steps, s2.steps);
  assert.notStrictEqual(s1.activeSessions, s2.activeSessions);
  assert.notStrictEqual(s1.drafts, s2.drafts);
  assert.notStrictEqual(s1.busyIds, s2.busyIds);
  assert.notStrictEqual(s1.cardErrors, s2.cardErrors);
  assert.notStrictEqual(s1.confirmClearIds, s2.confirmClearIds);

  assert.equal(s1.goal, null);
  assert.equal(s1.goalSource, null);
  assert.equal(s1.currentFocus, null);
  assert.equal(s1.lastSyncAt, null);
  assert.equal(s1.autoRefresh, true);
  assert.equal(s1.userSelectedTab, false);
  assert.deepEqual(s1.subagents, []);
  assert.deepEqual(s1.steps, []);
  assert.deepEqual(s1.activeSessions, []);

  s1.items.push({ id: 'dec-1' });
  s1.subagents.push({ conversationId: 'sub-1' });
  s1.steps.push({ title: 'step-1', status: 'done' });
  s1.activeSessions.push({ conversationId: 'conv-1' });
  s1.drafts.set('dec-1', { single: 'a', multi: new Set(['a']), text: 'hi' });
  s1.busyIds.add('dec-1');
  s1.cardErrors.set('dec-1', 'err');
  s1.confirmClearIds.add('dec-1');

  assert.equal(s2.items.length, 0);
  assert.equal(s2.subagents.length, 0);
  assert.equal(s2.steps.length, 0);
  assert.equal(s2.activeSessions.length, 0);
  assert.equal(s2.drafts.size, 0);
  assert.equal(s2.busyIds.size, 0);
  assert.equal(s2.cardErrors.size, 0);
  assert.equal(s2.confirmClearIds.size, 0);
});

test('inbox-state: same-session refresh preserves uncommitted drafts and cardErrors', () => {
  const state = createInitialState();

  applyStructuredPayloadState(state, {
    conversationId: 'conv-a',
    active: true,
    effort: 'sprint-1',
    items: [
      { id: 'dec-1', status: 'pending', kind: 'single', options: [{ key: 'a', label: 'A' }] },
    ],
    tasks: [{ id: 'task-1', status: 'pending' }],
  });

  const draft = getOrCreateDraft(state, 'dec-1');
  draft.single = 'a';
  state.cardErrors.set('dec-1', 'Temporary network error');
  state.confirmClearIds.add('dec-1');
  state.highlightedId = 'dec-1';

  // Same-session refresh
  applyStructuredPayloadState(state, {
    conversationId: 'conv-a',
    active: true,
    effort: 'sprint-1',
    items: [
      { id: 'dec-1', status: 'pending', kind: 'single', options: [{ key: 'a', label: 'A' }] },
      { id: 'dec-2', status: 'pending', kind: 'freeform', options: [] },
    ],
  });

  assert.equal(state.conversationId, 'conv-a');
  assert.equal(state.drafts.get('dec-1')?.single, 'a');
  assert.equal(state.cardErrors.get('dec-1'), 'Temporary network error');
  assert.equal(state.confirmClearIds.has('dec-1'), true);
  assert.equal(state.highlightedId, 'dec-1');
  assert.equal(state.items.length, 2);
});

test('inbox-state: switching sessions clears drafts/errors/highlight/busy/confirm and old lists', () => {
  const state = createInitialState();

  applyStructuredPayloadState(state, {
    conversationId: 'conv-a',
    active: true,
    effort: 'eff-a',
    items: [{ id: 'dec-1', status: 'pending', title: 'Session A dec-1' }],
    tasks: [{ id: 'task-1', subject: 'Session A task' }],
  });

  const draftA = getOrCreateDraft(state, 'dec-1');
  draftA.text = 'Uncommitted draft from A';
  state.cardErrors.set('dec-1', 'Error in A');
  state.busyIds.add('dec-1');
  state.confirmClearIds.add('dec-1');
  state.highlightedId = 'dec-1';

  // 1. Switch conv-a -> conv-b via applyStructuredPayloadState
  applyStructuredPayloadState(state, {
    conversationId: 'conv-b',
    active: true,
    effort: 'eff-b',
    items: [{ id: 'dec-1', status: 'pending', title: 'Session B dec-1' }],
  });

  assert.equal(state.conversationId, 'conv-b');
  assert.equal(state.effort, 'eff-b');
  assert.equal(state.drafts.size, 0, 'drafts from conv-a must not leak into conv-b dec-1');
  assert.equal(state.cardErrors.size, 0);
  assert.equal(state.busyIds.size, 0);
  assert.equal(state.confirmClearIds.size, 0);
  assert.equal(state.highlightedId, null);
  assert.deepEqual(state.tasks, [], 'old tasks from conv-a must be cleared on session switch');
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].title, 'Session B dec-1');

  // 2. Switch conv-b -> conv-c via applyConversationInput (before tool result arrives)
  getOrCreateDraft(state, 'dec-1').text = 'Draft from B';
  state.cardErrors.set('dec-1', 'Error in B');
  state.busyIds.add('dec-1');
  state.confirmClearIds.add('dec-1');
  state.highlightedId = 'dec-1';

  applyConversationInput(state, 'conv-c');
  assert.equal(state.conversationId, 'conv-c');
  assert.equal(state.drafts.size, 0);
  assert.equal(state.cardErrors.size, 0);
  assert.equal(state.busyIds.size, 0);
  assert.equal(state.confirmClearIds.size, 0);
  assert.equal(state.highlightedId, null);
  assert.deepEqual(state.items, []);
  assert.deepEqual(state.tasks, []);
  assert.equal(state.active, null);
  assert.equal(state.effort, null);
  assert.equal(state.hydratedMeta, false);

  // Calling applyConversationInput with blank/null or same ID is a no-op
  getOrCreateDraft(state, 'dec-9').text = 'keep';
  applyConversationInput(state, '   ');
  applyConversationInput(state, 'conv-c');
  assert.equal(state.conversationId, 'conv-c');
  assert.equal(state.drafts.get('dec-9')?.text, 'keep');
});

test('inbox-state: statusFilter="pending" supports both full items and filtered subset without wiping resolved tab', () => {
  const state = createInitialState();

  // Case A: Modern server returns full items (pending + answered) alongside statusFilter: 'pending'
  applyStructuredPayloadState(state, {
    conversationId: 'conv-filter',
    active: true,
    statusFilter: 'pending',
    items: [
      { id: 'dec-1', status: 'pending', title: 'P1' },
      { id: 'dec-2', status: 'answered', title: 'A1' },
      { id: 'dec-3', status: 'cleared', title: 'C1' },
    ],
  });

  assert.equal(state.items.length, 3);
  const partA = partitionDecisions(state.items);
  assert.equal(partA.pendingItems.length, 1);
  assert.equal(partA.resolvedItems.length, 2);

  // Case B: Older/subset server returns ONLY pending items with statusFilter: 'pending'
  applyStructuredPayloadState(state, {
    conversationId: 'conv-filter',
    active: true,
    statusFilter: 'pending',
    items: [
      { id: 'dec-1', status: 'pending', title: 'P1 updated' },
      { id: 'dec-4', status: 'pending', title: 'P4 new' },
    ],
  });

  const partB = partitionDecisions(state.items);
  assert.equal(partB.pendingItems.length, 2);
  assert.equal(partB.resolvedItems.length, 2, 'resolved items from same session must be preserved');
  assert.deepEqual(
    partB.resolvedItems.map((i) => i.id),
    ['dec-2', 'dec-3'],
  );
});

test('inbox-state: transitioning item to answered/cleared prunes confirmClearIds and highlightedId; conversationId=null resets state', () => {
  const state = createInitialState();

  // Post pending item (single item payload without items array)
  applyStructuredPayloadState(state, {
    conversationId: 'conv-trans',
    item: { id: 'dec-1', status: 'pending', title: 'Q1' },
  });
  assert.equal(state.highlightedId, 'dec-1');
  assert.equal(state.activeTab, 'pending');
  assert.equal(state.items.length, 1);

  state.confirmClearIds.add('dec-1');
  getOrCreateDraft(state, 'dec-1').text = 'Draft before external answer';
  state.cardErrors.set('dec-1', 'Stale error before external answer');

  // Item becomes answered
  applyStructuredPayloadState(state, {
    conversationId: 'conv-trans',
    item: { id: 'dec-1', status: 'answered', title: 'Q1', answer: 'yes' },
  });
  assert.equal(state.confirmClearIds.has('dec-1'), false);
  assert.equal(state.drafts.has('dec-1'), false);
  assert.equal(state.cardErrors.has('dec-1'), false);
  assert.equal(state.highlightedId, null);
  assert.equal(state.items[0].status, 'answered');

  // Add second item then mark cleared via items array
  applyStructuredPayloadState(state, {
    conversationId: 'conv-trans',
    item: { id: 'dec-2', status: 'pending', title: 'Q2' },
  });
  state.confirmClearIds.add('dec-2');
  getOrCreateDraft(state, 'dec-2').text = 'Draft before external clear';
  state.cardErrors.set('dec-2', 'Stale error before external clear');
  assert.equal(state.highlightedId, 'dec-2');

  applyStructuredPayloadState(state, {
    conversationId: 'conv-trans',
    items: [
      { id: 'dec-1', status: 'answered', title: 'Q1', answer: 'yes' },
      { id: 'dec-2', status: 'cleared', title: 'Q2', clearReason: 'obsolete' },
    ],
  });
  assert.equal(state.confirmClearIds.has('dec-2'), false);
  assert.equal(state.drafts.has('dec-2'), false);
  assert.equal(state.cardErrors.has('dec-2'), false);
  assert.equal(state.highlightedId, null);

  // conversationId: null resets session state completely
  getOrCreateDraft(state, 'dec-3').text = 'stale';
  state.tasks = [{ id: 'task-1' }];
  applyStructuredPayloadState(state, {
    conversationId: null,
    active: false,
    effort: null,
    items: [],
    tasks: [],
  });
  assert.equal(state.conversationId, null);
  assert.equal(state.drafts.size, 0);
  assert.deepEqual(state.items, []);
  assert.deepEqual(state.tasks, []);
  assert.equal(state.active, false);
  assert.equal(state.effort, null);

  // Direct resetSessionScopedState check
  getOrCreateDraft(state, 'dec-x').text = 'x';
  state.highlightedId = 'dec-x';
  resetSessionScopedState(state);
  assert.equal(state.drafts.size, 0);
  assert.equal(state.highlightedId, null);
});

test('inbox-state: buildRefreshToolArgs and buildActionToolArgs handle active/inactive/forceLatest properly', () => {
  // active: true -> passes conversation_id
  assert.deepEqual(
    buildRefreshToolArgs({ active: true, conversationId: 'conv-123' }),
    { conversation_id: 'conv-123' },
  );

  // active: false / null / forceLatest: true / missing conversationId -> omits conversation_id
  assert.deepEqual(buildRefreshToolArgs({ active: false, conversationId: 'conv-123' }), {});
  assert.deepEqual(buildRefreshToolArgs({ active: null, conversationId: 'conv-123' }), {});
  assert.deepEqual(buildRefreshToolArgs({ active: true, conversationId: '' }), {});
  assert.deepEqual(
    buildRefreshToolArgs({ active: true, conversationId: 'conv-123' }, { forceLatest: true }),
    {},
  );
  assert.deepEqual(buildRefreshToolArgs(null), {});

  // buildActionToolArgs
  assert.deepEqual(
    buildActionToolArgs({ conversationId: 'conv-123' }, { id: 'dec-1', answer: 'ok' }),
    { id: 'dec-1', answer: 'ok', conversation_id: 'conv-123' },
  );
  assert.deepEqual(
    buildActionToolArgs({ conversationId: null }, { id: 'dec-1' }),
    { id: 'dec-1' },
  );
});

test('inbox-state: resolveEffectiveKind, getDraftAnswer, partitionDecisions, formatters', () => {
  // resolveEffectiveKind
  assert.equal(resolveEffectiveKind(null), 'freeform');
  assert.equal(resolveEffectiveKind({ kind: 'single', options: [] }), 'freeform');
  assert.equal(resolveEffectiveKind({ kind: 'multi', options: [] }), 'freeform');
  assert.equal(resolveEffectiveKind({ kind: 'single', options: [{ key: '1', label: 'A' }] }), 'single');
  assert.equal(resolveEffectiveKind({ kind: 'multi', options: [{ key: '1', label: 'A' }] }), 'multi');
  assert.equal(resolveEffectiveKind({ kind: 'freeform', options: [{ key: '1', label: 'A' }] }), 'freeform');

  // getDraftAnswer
  const state = createInitialState();
  const singleItem = { id: 'dec-s', kind: 'single', options: [{ key: 'opt1', label: 'Option 1' }] };
  const multiItem = { id: 'dec-m', kind: 'multi', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] };
  const freeItem = { id: 'dec-f', kind: 'freeform', options: [] };
  const emptyOptsSingle = { id: 'dec-e', kind: 'single', options: [] };

  assert.equal(getDraftAnswer(state, singleItem), null);
  getOrCreateDraft(state, 'dec-s').single = 'opt1';
  assert.equal(getDraftAnswer(state, singleItem), 'opt1');

  assert.equal(getDraftAnswer(state, multiItem), null);
  getOrCreateDraft(state, 'dec-m').multi.add('a');
  getOrCreateDraft(state, 'dec-m').multi.add('b');
  assert.deepEqual(getDraftAnswer(state, multiItem), ['a', 'b']);

  getOrCreateDraft(state, 'dec-f').text = '   ';
  assert.equal(getDraftAnswer(state, freeItem), null);
  getOrCreateDraft(state, 'dec-f').text = '  Ship it  ';
  assert.equal(getDraftAnswer(state, freeItem), 'Ship it');

  getOrCreateDraft(state, 'dec-e').text = 'Fallback freeform';
  assert.equal(getDraftAnswer(state, emptyOptsSingle), 'Fallback freeform');

  // partitionDecisions
  const parts = partitionDecisions([
    null,
    { id: 'dec-1', status: 'pending' },
    { id: 'dec-2', status: 'answered' },
    { id: 'dec-3', status: 'cleared' },
    { id: 'dec-4', status: 'pending' },
  ]);
  assert.deepEqual(parts.pendingItems.map((i) => i.id), ['dec-1', 'dec-4']);
  assert.deepEqual(parts.resolvedItems.map((i) => i.id), ['dec-2', 'dec-3']);
  assert.deepEqual(partitionDecisions(null), { pendingItems: [], resolvedItems: [] });

  // formatShortConversationId
  assert.equal(formatShortConversationId('1234567890abcdef'), '12345678');
  assert.equal(formatShortConversationId('short'), 'short');
  assert.equal(formatShortConversationId('1234567890', 4), '1234');
  assert.equal(formatShortConversationId('1234567890', 0), '1234567890');
  assert.equal(formatShortConversationId('   '), null);
  assert.equal(formatShortConversationId(null), null);

  // formatReceiptAnswer
  assert.equal(
    formatReceiptAnswer(null, { answer: 'sqlite', answerLabel: 'SQLite DB' }, 'sqlite'),
    'sqlite（SQLite DB）',
  );
  assert.equal(
    formatReceiptAnswer(null, { answer: 'sqlite', answerLabel: 'sqlite' }, 'sqlite'),
    'sqlite',
  );
  assert.equal(
    formatReceiptAnswer(null, { answer: 'plain text' }, 'plain text'),
    'plain text',
  );
  assert.equal(formatReceiptAnswer(null, null, ['mac', 'linux']), 'mac, linux');
  assert.equal(formatReceiptAnswer(null, null, 'raw'), 'raw');
});

test('inbox-state: applyStructuredPayloadState syncs goal, focus, subagents, activeSessions, lastSyncAt and normalizes blanks', () => {
  const state = createInitialState();
  const subagentsPayload = [{ conversationId: 'sub-1', role: 'Tester', status: 'running' }];
  const activeSessionsPayload = [{ conversationId: 'conv-1', effort: 'e1', goal: 'G1' }];

  applyStructuredPayloadState(state, {
    conversationId: 'conv-1',
    goal: '  实现多会话目标展示  ',
    goalSource: '  session  ',
    currentFocus: '  正在跑单测  ',
    subagents: subagentsPayload,
    activeSessions: activeSessionsPayload,
  });

  assert.equal(state.goal, '实现多会话目标展示');
  assert.equal(state.goalSource, 'session');
  assert.equal(state.currentFocus, '正在跑单测');
  assert.equal(state.hydratedMeta, true, 'receiving subagents array must set hydratedMeta = true');
  assert.deepEqual(state.subagents, subagentsPayload);
  assert.notStrictEqual(state.subagents, subagentsPayload);
  assert.deepEqual(state.activeSessions, activeSessionsPayload);
  assert.notStrictEqual(state.activeSessions, activeSessionsPayload);
  assert.equal(typeof state.lastSyncAt, 'string');
  assert.ok(Number.isFinite(Date.parse(state.lastSyncAt)), 'lastSyncAt must be a valid ISO timestamp');

  // Blank strings normalize to null
  applyStructuredPayloadState(state, {
    conversationId: 'conv-1',
    goal: '   ',
    goalSource: '',
    currentFocus: '\t\n',
  });
  assert.equal(state.goal, null);
  assert.equal(state.goalSource, null);
  assert.equal(state.currentFocus, null);
});

test('inbox-state: smart default tab switches to tasks when 0 pending with tasks/subagents, returns to pending on new pending, and respects userSelectedTab', () => {
  // 1. 0 pending + tasks -> switches to 'tasks'
  const s1 = createInitialState();
  applyStructuredPayloadState(s1, {
    conversationId: 'conv-smart-1',
    items: [{ id: 'dec-1', status: 'answered', title: 'Done' }],
    tasks: [{ id: 'task-1', status: 'in_progress', subject: 'Build' }],
    subagents: [],
  });
  assert.equal(s1.activeTab, 'tasks');

  // New pending arrives while !userSelectedTab -> switches back to 'pending'
  applyStructuredPayloadState(s1, {
    conversationId: 'conv-smart-1',
    items: [
      { id: 'dec-1', status: 'answered', title: 'Done' },
      { id: 'dec-2', status: 'pending', title: 'Need approval' },
    ],
    tasks: [{ id: 'task-1', status: 'in_progress', subject: 'Build' }],
  });
  assert.equal(s1.activeTab, 'pending');

  // 2. 0 pending + 0 tasks + subagents -> switches to 'tasks'
  const s2 = createInitialState();
  applyStructuredPayloadState(s2, {
    conversationId: 'conv-smart-2',
    items: [],
    tasks: [],
    subagents: [{ conversationId: 'sub-1', status: 'running', role: 'Worker' }],
  });
  assert.equal(s2.activeTab, 'tasks');

  // 3. userSelectedTab === true prevents auto-override in both directions
  const s3 = createInitialState();
  s3.userSelectedTab = true;
  s3.activeTab = 'resolved';
  applyStructuredPayloadState(s3, {
    conversationId: 'conv-smart-3',
    items: [],
    tasks: [{ id: 'task-1', status: 'pending' }],
    subagents: [{ conversationId: 'sub-1', status: 'running' }],
  });
  assert.equal(s3.activeTab, 'resolved');

  applyStructuredPayloadState(s3, {
    conversationId: 'conv-smart-3',
    items: [{ id: 'dec-9', status: 'pending', title: 'Urgent' }],
  });
  assert.equal(s3.activeTab, 'resolved');
});

test('inbox-state: cross-session switches clear goal/goalSource/currentFocus/subagents while preserving activeSessions', () => {
  const state = createInitialState();
  const activeSessions = [
    { conversationId: 'conv-a', effort: 'eff-a', goal: 'Goal A' },
    { conversationId: 'conv-b', effort: 'eff-b', goal: 'Goal B' },
  ];

  applyStructuredPayloadState(state, {
    conversationId: 'conv-a',
    active: true,
    effort: 'eff-a',
    goal: 'Goal A',
    goalSource: 'session',
    currentFocus: 'Focus A',
    subagents: [{ conversationId: 'sub-a', status: 'running' }],
    activeSessions,
  });

  // 1. Switch conv-a -> conv-b via applyStructuredPayloadState without new goal/subagents/activeSessions
  applyStructuredPayloadState(state, {
    conversationId: 'conv-b',
    active: true,
    effort: 'eff-b',
  });
  assert.equal(state.conversationId, 'conv-b');
  assert.equal(state.goal, null);
  assert.equal(state.goalSource, null);
  assert.equal(state.currentFocus, null);
  assert.deepEqual(state.subagents, []);
  assert.deepEqual(state.activeSessions, activeSessions, 'activeSessions must be preserved across session switch');

  // Populate conv-b metadata then switch via applyConversationInput
  applyStructuredPayloadState(state, {
    conversationId: 'conv-b',
    goal: 'Goal B',
    goalSource: 'anchor',
    currentFocus: 'Focus B',
    subagents: [{ conversationId: 'sub-b', status: 'reported' }],
  });
  applyConversationInput(state, 'conv-c');
  assert.equal(state.conversationId, 'conv-c');
  assert.equal(state.goal, null);
  assert.equal(state.goalSource, null);
  assert.equal(state.currentFocus, null);
  assert.deepEqual(state.subagents, []);
  assert.deepEqual(state.activeSessions, activeSessions);

  // Populate conv-c metadata then reset via conversationId: null
  applyStructuredPayloadState(state, {
    conversationId: 'conv-c',
    goal: 'Goal C',
    goalSource: 'transcript',
    currentFocus: 'Focus C',
    subagents: [{ conversationId: 'sub-c', status: 'idle' }],
  });
  applyStructuredPayloadState(state, {
    conversationId: null,
    active: false,
  });
  assert.equal(state.conversationId, null);
  assert.equal(state.goal, null);
  assert.equal(state.goalSource, null);
  assert.equal(state.currentFocus, null);
  assert.deepEqual(state.subagents, []);
  assert.deepEqual(state.activeSessions, activeSessions);
});

test('inbox-state: sortTasksForDisplay and sortSubagentsForDisplay perform immutable stable operational sorting', () => {
  const rawTasks = [
    { id: 't-comp-1', status: 'completed' },
    { id: 't-pend-1', status: 'pending' },
    { id: 't-blk-1', status: 'blocked' },
    { id: 't-prog-1', status: 'in_progress' },
    { id: 't-unk-1', status: 'archived' },
    { id: 't-pend-2', status: 'pending' },
    { id: 't-prog-2', status: 'in_progress' },
    { id: 't-blk-2', status: 'blocked' },
    { id: 't-comp-2', status: 'completed' },
  ];
  const originalTaskIds = rawTasks.map((t) => t.id);

  const sortedTasks = sortTasksForDisplay(rawTasks);
  assert.notStrictEqual(sortedTasks, rawTasks);
  assert.deepEqual(rawTasks.map((t) => t.id), originalTaskIds, 'sortTasksForDisplay must not mutate input');
  assert.deepEqual(
    sortedTasks.map((t) => t.id),
    ['t-prog-1', 't-prog-2', 't-blk-1', 't-blk-2', 't-pend-1', 't-pend-2', 't-comp-1', 't-comp-2', 't-unk-1'],
  );
  assert.deepEqual(sortTasksForDisplay(null), []);

  const rawSubagents = [
    { conversationId: 's-rep-1', status: 'reported' },
    { conversationId: 's-idle-1', status: 'idle' },
    { conversationId: 's-run-1', status: 'running' },
    { conversationId: 's-unk-1', status: 'unknown' },
    { conversationId: 's-rep-2', status: 'reported' },
    { conversationId: 's-run-2', status: 'running' },
    { conversationId: 's-idle-2', status: 'idle' },
  ];
  const originalSubIds = rawSubagents.map((s) => s.conversationId);

  const sortedSubagents = sortSubagentsForDisplay(rawSubagents);
  assert.notStrictEqual(sortedSubagents, rawSubagents);
  assert.deepEqual(
    rawSubagents.map((s) => s.conversationId),
    originalSubIds,
    'sortSubagentsForDisplay must not mutate input',
  );
  assert.deepEqual(
    sortedSubagents.map((s) => s.conversationId),
    ['s-run-1', 's-run-2', 's-idle-1', 's-idle-2', 's-rep-1', 's-rep-2', 's-unk-1'],
  );
  assert.deepEqual(sortSubagentsForDisplay(undefined), []);
});

test('inbox-state: computeDataSignature ignores key order and transient UI fields, reacts to core data changes', () => {
  assert.equal(computeDataSignature(null), '');

  const s1 = createInitialState();
  s1.conversationId = 'conv-sig';
  s1.active = true;
  s1.effort = 'eff-sig';
  s1.goal = '交付稳定签名';
  s1.goalSource = 'session';
  s1.currentFocus = '核对渲染';
  s1.items = [{ id: 'dec-1', status: 'pending', title: 'T1' }];
  s1.tasks = [{ id: 'task-1', status: 'in_progress', subject: 'S1' }];
  s1.subagents = [{ conversationId: 'sub-1', status: 'running', role: 'Dev' }];
  s1.activeSessions = [{ conversationId: 'conv-sig', effort: 'eff-sig', goal: '交付稳定签名' }];

  const sigBase = computeDataSignature(s1);
  assert.ok(sigBase.length > 0);

  // Different object key ordering inside nested objects produces identical signature
  const s2 = createInitialState();
  s2.conversationId = 'conv-sig';
  s2.active = true;
  s2.effort = 'eff-sig';
  s2.goal = '交付稳定签名';
  s2.goalSource = 'session';
  s2.currentFocus = '核对渲染';
  s2.items = [{ title: 'T1', status: 'pending', id: 'dec-1' }];
  s2.tasks = [{ subject: 'S1', id: 'task-1', status: 'in_progress' }];
  s2.subagents = [{ role: 'Dev', conversationId: 'sub-1', status: 'running' }];
  s2.activeSessions = [{ goal: '交付稳定签名', effort: 'eff-sig', conversationId: 'conv-sig' }];

  // Transient UI state mutations must NOT change signature
  s2.lastSyncAt = '2026-12-12T16:30:00.000Z';
  s2.refreshing = true;
  s2.autoRefresh = false;
  s2.userSelectedTab = true;
  s2.activeTab = 'tasks';
  s2.drafts.set('dec-1', { single: 'opt1', multi: new Set(['opt1']), text: 'draft' });
  s2.cardErrors.set('dec-1', 'temp error');
  s2.busyIds.add('dec-1');
  s2.confirmClearIds.add('dec-1');
  s2.highlightedId = 'dec-1';
  s2.toast = { type: 'info', text: 'synced' };

  assert.equal(computeDataSignature(s2), sigBase);

  // Core data mutations MUST change signature
  const coreMutations = [
    (s) => { s.conversationId = 'conv-other'; },
    (s) => { s.active = false; },
    (s) => { s.effort = 'eff-2'; },
    (s) => { s.goal = '新目标'; },
    (s) => { s.goalSource = 'anchor'; },
    (s) => { s.currentFocus = '新焦点'; },
    (s) => { s.items = [{ id: 'dec-1', status: 'answered', title: 'T1' }]; },
    (s) => { s.tasks = [{ id: 'task-1', status: 'completed', subject: 'S1' }]; },
    (s) => { s.subagents = [{ conversationId: 'sub-1', status: 'reported', role: 'Dev' }]; },
    (s) => { s.activeSessions = []; },
  ];

  for (const mutate of coreMutations) {
    const clone = {
      ...s1,
      items: [...s1.items],
      tasks: [...s1.tasks],
      subagents: [...s1.subagents],
      activeSessions: [...s1.activeSessions],
    };
    mutate(clone);
    assert.notEqual(computeDataSignature(clone), sigBase);
  }
});

test('inbox-state: steps sync sets hydratedMeta, resets on session switches, triggers smart default tasks tab, and affects computeDataSignature', () => {
  // 1. Syncing steps alone sets hydratedMeta = true and clones input array
  const state = createInitialState();
  const stepsPayload = [
    { title: '步骤 1', status: 'done' },
    { title: '步骤 2', status: 'in_progress' },
  ];
  applyStructuredPayloadState(state, {
    conversationId: 'conv-steps-a',
    items: [],
    tasks: [],
    subagents: [],
    steps: stepsPayload,
  });
  assert.equal(state.hydratedMeta, true);
  assert.deepEqual(state.steps, stepsPayload);
  assert.notStrictEqual(state.steps, stepsPayload);
  // 0 pending + 0 tasks + 0 subagents + steps.length > 0 -> smart default switches to 'tasks'
  assert.equal(state.activeTab, 'tasks');

  // Verify hydratedMeta = true when ONLY steps is provided (no active/tasks/subagents)
  const stepsOnlyState = createInitialState();
  assert.equal(stepsOnlyState.hydratedMeta, false);
  applyStructuredPayloadState(stepsOnlyState, {
    conversationId: 'conv-steps-only',
    steps: [{ title: '仅步骤同步', status: 'pending' }],
  });
  assert.equal(stepsOnlyState.hydratedMeta, true);
  assert.equal(stepsOnlyState.activeTab, 'tasks');

  // 2. Cross-session switches reset steps = [] across all three transition paths
  // 2a. applyStructuredPayloadState to conv-steps-b without steps
  applyStructuredPayloadState(state, {
    conversationId: 'conv-steps-b',
    active: true,
  });
  assert.equal(state.conversationId, 'conv-steps-b');
  assert.deepEqual(state.steps, []);

  // 2b. Populate steps then switch via applyConversationInput
  applyStructuredPayloadState(state, {
    conversationId: 'conv-steps-b',
    steps: [{ title: 'B 会话步骤', status: 'in_progress' }],
  });
  assert.equal(state.steps.length, 1);
  applyConversationInput(state, 'conv-steps-c');
  assert.equal(state.conversationId, 'conv-steps-c');
  assert.deepEqual(state.steps, []);

  // 2c. Populate steps then reset via conversationId: null
  applyStructuredPayloadState(state, {
    conversationId: 'conv-steps-c',
    steps: [{ title: 'C 会话步骤', status: 'done' }],
  });
  assert.equal(state.steps.length, 1);
  applyStructuredPayloadState(state, {
    conversationId: null,
    active: false,
  });
  assert.equal(state.conversationId, null);
  assert.deepEqual(state.steps, []);

  // 3. computeDataSignature ignores key order in steps and reacts to steps mutations
  const sigState1 = createInitialState();
  sigState1.conversationId = 'conv-sig-steps';
  sigState1.steps = [{ title: '构建', status: 'in_progress' }];

  const sigState2 = createInitialState();
  sigState2.conversationId = 'conv-sig-steps';
  sigState2.steps = [{ status: 'in_progress', title: '构建' }];

  const sig1 = computeDataSignature(sigState1);
  assert.equal(computeDataSignature(sigState2), sig1);

  const sigStateChanged = createInitialState();
  sigStateChanged.conversationId = 'conv-sig-steps';
  sigStateChanged.steps = [{ title: '构建', status: 'done' }];
  assert.notEqual(computeDataSignature(sigStateChanged), sig1);

  const sigStateAdded = createInitialState();
  sigStateAdded.conversationId = 'conv-sig-steps';
  sigStateAdded.steps = [
    { title: '构建', status: 'in_progress' },
    { title: '测试', status: 'pending' },
  ];
  assert.notEqual(computeDataSignature(sigStateAdded), sig1);
});

test('inbox-state: detectThemeFromColor parses hex, rgb/rgba, color(srgb) and rejects invalid or transparent inputs', () => {
  // Short hex (#rgb, #rgba)
  assert.equal(detectThemeFromColor('#000'), 'dark');
  assert.equal(detectThemeFromColor('#123'), 'dark');
  assert.equal(detectThemeFromColor('#fff'), 'light');
  assert.equal(detectThemeFromColor('  #EEE  '), 'light');
  assert.equal(detectThemeFromColor('#111f'), 'dark');
  assert.equal(detectThemeFromColor('#ffff'), 'light');
  assert.equal(detectThemeFromColor('#0000'), null);

  // Full hex (#rrggbb, #rrggbbaa)
  assert.equal(detectThemeFromColor('#16171a'), 'dark');
  assert.equal(detectThemeFromColor('#1E2025'), 'dark');
  assert.equal(detectThemeFromColor('#2563eb'), 'dark');
  assert.equal(detectThemeFromColor('#ffffff'), 'light');
  assert.equal(detectThemeFromColor('#f6f7f9'), 'light');
  assert.equal(detectThemeFromColor('#fde68a'), 'light');
  assert.equal(detectThemeFromColor('#16171aff'), 'dark');
  assert.equal(detectThemeFromColor('#00000000'), null);

  // rgb(...) and rgba(...) comma & CSS Color 4 space syntax
  assert.equal(detectThemeFromColor('rgb(22, 23, 26)'), 'dark');
  assert.equal(detectThemeFromColor('rgb(248, 249, 250)'), 'light');
  assert.equal(detectThemeFromColor('rgba(24, 24, 27, 0.92)'), 'dark');
  assert.equal(detectThemeFromColor('rgba(255, 255, 255, 0.85)'), 'light');
  assert.equal(detectThemeFromColor('rgba(0, 0, 0, 0)'), null);
  assert.equal(detectThemeFromColor('rgb(24 24 27 / 0.8)'), 'dark');
  assert.equal(detectThemeFromColor('rgb(245 247 250 / 100%)'), 'light');
  assert.equal(detectThemeFromColor('rgb(100%, 100%, 100%)'), 'light');
  assert.equal(detectThemeFromColor('rgb(10%, 10%, 12%)'), 'dark');
  assert.equal(detectThemeFromColor('rgb(20 20 20 / 0%)'), null);

  // color(srgb ...)
  assert.equal(detectThemeFromColor('color(srgb 0.1 0.11 0.13)'), 'dark');
  assert.equal(detectThemeFromColor('color(srgb 0.96 0.97 0.98)'), 'light');
  assert.equal(detectThemeFromColor('color(srgb 0.1 0.1 0.1 / 0)'), null);

  // Invalid / unparseable inputs
  assert.equal(detectThemeFromColor(''), null);
  assert.equal(detectThemeFromColor('   '), null);
  assert.equal(detectThemeFromColor('transparent'), null);
  assert.equal(detectThemeFromColor('var(--background)'), null);
  assert.equal(detectThemeFromColor('#12'), null);
  assert.equal(detectThemeFromColor('#12345'), null);
  assert.equal(detectThemeFromColor('#gggggg'), null);
  assert.equal(detectThemeFromColor('rgb(1, 2)'), null);
  assert.equal(detectThemeFromColor('rgb(1, 2, 3, )'), null);
  assert.equal(detectThemeFromColor('rgb(300, 0, 0)'), null);
  assert.equal(detectThemeFromColor(null), null);
  assert.equal(detectThemeFromColor(undefined), null);
  assert.equal(detectThemeFromColor(123), null);
});

test('inbox-state: mapSidecarCssVariables maps Sidecar host tokens, trims values, and handles fallbacks/invalid inputs', () => {
  // Full Sidecar host theme payload
  const full = mapSidecarCssVariables({
    '--background': ' #1e1e1e ',
    '--card': '#252526',
    '--muted': '#2d2d30',
    '--foreground': '#f4f4f5',
    '--secondary-foreground': '#d4d4d8',
    '--muted-foreground': '#a1a1aa',
    '--border': '#3f3f46',
    '--primary': '#60a5fa',
    '--font-family': '"Google Sans", sans-serif',
    '--editor-font-family': '"Google Sans Code", monospace',
    '--unrelated-token': 'ignored',
  });

  assert.deepEqual(full, {
    '--color-background-primary': '#1e1e1e',
    '--color-background-secondary': '#252526',
    '--color-background-tertiary': '#2d2d30',
    '--color-text-primary': '#f4f4f5',
    '--color-text-secondary': '#a1a1aa',
    '--color-border-primary': '#3f3f46',
    '--color-ring-primary': '#60a5fa',
    '--font-sans': '"Google Sans", sans-serif',
    '--font-mono': '"Google Sans Code", monospace',
  });

  // Fallback to --secondary-foreground when --muted-foreground is absent or blank
  assert.deepEqual(
    mapSidecarCssVariables({
      '--background': '#ffffff',
      '--muted-foreground': '   ',
      '--secondary-foreground': ' #3d4348 ',
    }),
    {
      '--color-background-primary': '#ffffff',
      '--color-text-secondary': '#3d4348',
    },
  );

  // Ignore blank/non-string entries and handle invalid container inputs safely
  assert.deepEqual(
    mapSidecarCssVariables({
      '--background': '',
      '--card': 42,
      '--border': null,
      '--primary': '  #1a73e8  ',
    }),
    { '--color-ring-primary': '#1a73e8' },
  );
  assert.deepEqual(mapSidecarCssVariables(null), {});
  assert.deepEqual(mapSidecarCssVariables(undefined), {});
  assert.deepEqual(mapSidecarCssVariables(['--background']), {});
});

test('inbox-state: buildRefreshToolArgs preserveInactiveConversation supports Sidecar inactive polling without breaking forceLatest', () => {
  assert.deepEqual(
    buildRefreshToolArgs(
      { active: false, conversationId: 'conv-sidecar-bound' },
      { preserveInactiveConversation: true },
    ),
    { conversation_id: 'conv-sidecar-bound' },
  );
  assert.deepEqual(
    buildRefreshToolArgs(
      { active: null, conversationId: 'conv-sidecar-bound' },
      { preserveInactiveConversation: true },
    ),
    { conversation_id: 'conv-sidecar-bound' },
  );
  assert.deepEqual(
    buildRefreshToolArgs(
      { active: false, conversationId: '   ' },
      { preserveInactiveConversation: true },
    ),
    {},
  );
  assert.deepEqual(
    buildRefreshToolArgs(
      { active: false, conversationId: 'conv-sidecar-bound' },
      { forceLatest: true, preserveInactiveConversation: true },
    ),
    {},
  );
});

test('inbox-state: Sidecar first-load auto-focuses tasks tab when 0 pending and tasks/subagents/steps exist', () => {
  // 1. Sidecar binds window.sidecar.conversationId before first fetch, then receives tasks + subagents + steps with 0 pending
  const s1 = createInitialState();
  applyConversationInput(s1, 'conv-sidecar-1');
  assert.equal(s1.activeTab, 'pending');
  applyStructuredPayloadState(s1, {
    conversationId: 'conv-sidecar-1',
    active: true,
    effort: 'sidecar-ui',
    goal: '升级双运行时侧边看板',
    items: [],
    tasks: [{ id: 'task-1', status: 'in_progress', subject: '实现双运行时适配' }],
    subagents: [{ conversationId: 'sub-fe-1', role: '前端工程师', status: 'running' }],
    steps: [{ title: '适配 Sidecar 运行时', status: 'in_progress' }],
  });
  assert.equal(s1.activeTab, 'tasks');
  assert.equal(s1.hasData, true);
  assert.equal(s1.loading, false);

  // 2. Sidecar first-load with answered-only decisions (0 pending) + running subagent only
  const s2 = createInitialState();
  applyConversationInput(s2, 'conv-sidecar-2');
  applyStructuredPayloadState(s2, {
    conversationId: 'conv-sidecar-2',
    active: true,
    items: [{ id: 'dec-1', status: 'answered', title: '确认方案', answer: 'A' }],
    tasks: [],
    subagents: [{ conversationId: 'sub-be-1', role: '后端工程师', status: 'running' }],
    steps: [],
  });
  assert.equal(s2.activeTab, 'tasks');

  // 3. Sidecar opens on an inactive/empty session, then background poll detects lead_mode_activate + steps
  const s3 = createInitialState();
  applyConversationInput(s3, 'conv-sidecar-3');
  applyStructuredPayloadState(s3, {
    conversationId: 'conv-sidecar-3',
    active: false,
    items: [],
    tasks: [],
    subagents: [],
    steps: [],
    activeSessions: [],
  });
  assert.equal(s3.activeTab, 'pending');
  applyStructuredPayloadState(s3, {
    conversationId: 'conv-sidecar-3',
    active: true,
    effort: 'fresh',
    items: [],
    tasks: [],
    subagents: [],
    steps: [{ title: '拆解任务', status: 'in_progress' }],
  });
  assert.equal(s3.activeTab, 'tasks');

  // 4. Sidecar first-load with pending decisions alongside tasks stays on 'pending'
  const s4 = createInitialState();
  applyConversationInput(s4, 'conv-sidecar-4');
  applyStructuredPayloadState(s4, {
    conversationId: 'conv-sidecar-4',
    active: true,
    items: [{ id: 'dec-p1', status: 'pending', title: '需拍板' }],
    tasks: [{ id: 'task-1', status: 'in_progress', subject: '执行中' }],
    subagents: [{ conversationId: 'sub-1', status: 'running' }],
  });
  assert.equal(s4.activeTab, 'pending');
});

test('inbox-state: applySwarmPayloadState handles found/unchanged, pure-swarm auto-focus, Lead non-hijack, channel reset, and session reset', () => {
  const s1 = createInitialState();
  const s2 = createInitialState();
  assert.equal(s1.swarm, null);
  assert.equal(s1.swarmEtag, null);
  assert.notStrictEqual(s1.swarmUi, s2.swarmUi);
  assert.deepEqual(s1.swarmUi, {
    subTab: 'members',
    channel: 'all',
    search: '',
    senderFilter: null,
    showKilled: false,
    expandAllEdges: false,
    hideInactiveGraph: false,
    replaySeq: null,
    highlightedSeq: null,
    tailLimit: DEFAULT_SWARM_TAIL_LIMIT,
  });

  // 1. found: false on empty state -> changed: false
  const noSwarmRes = applySwarmPayloadState(s1, {
    found: false,
    conversationId: 'conv-1',
    swarmId: null,
    member: null,
  });
  assert.deepEqual(noSwarmRes, { changed: false });
  assert.equal(s1.swarm, null);
  assert.equal(s1.activeTab, 'pending');

  // 2. Pure /swarm session (active === false, 0 pending, 0 lead tasks) -> auto-switches to 'swarm'
  applyStructuredPayloadState(s1, {
    conversationId: 'conv-swarm-only',
    active: false,
    items: [],
    tasks: [],
    subagents: [],
    steps: [],
  });
  const sigBeforeSwarm = computeDataSignature(s1);
  const fullPayload = {
    found: true,
    unchanged: false,
    etag: 'etag-1',
    conversationId: 'conv-swarm-only',
    swarmId: 'conv-swarm-only',
    member: 'coordinator',
    title: '重构蜂群',
    head: 2,
    totalMessages: 2,
    truncated: false,
    channels: [
      { name: 'main', topic: '', archived: false, messageCount: 1 },
      { name: 'design', topic: '架构讨论', archived: false, messageCount: 1 },
    ],
    overview: { source: 'plan', goalTitle: '完成前后端联调', threads: [] },
    counts: { working: 1, waiting: 1, killed: 0, total: 2, active: 2 },
    members: [
      { name: 'coordinator', role: 'coordinator', status: 'waiting', isSelf: true },
      { name: 'fe', role: 'worker', status: 'working', isSelf: false },
    ],
    messages: [
      { seq: 1, agent: 'coordinator', channel: 'main', text: '@fe 开工', mentions: ['fe'], all: false, isControl: false },
      { seq: 2, agent: 'fe', channel: 'design', text: '@coordinator 收到', mentions: ['coordinator'], all: false, isControl: false },
    ],
    edges: [{ from: 'coordinator', to: 'fe', count: 1, direct: 1, viaAll: 0 }],
  };

  const applyRes = applySwarmPayloadState(s1, fullPayload);
  assert.deepEqual(applyRes, { changed: true });
  assert.equal(s1.activeTab, 'swarm', 'pure /swarm session must auto-focus swarm tab');
  assert.equal(s1.swarmEtag, 'etag-1');
  assert.equal(s1.swarm?.title, '重构蜂群');
  assert.notEqual(computeDataSignature(s1), sigBeforeSwarm, 'computeDataSignature must react to swarmEtag');

  // Transient swarmUi mutations must NOT alter computeDataSignature
  const sigWithSwarm = computeDataSignature(s1);
  s1.swarmUi.channel = 'design';
  s1.swarmUi.senderFilter = 'fe';
  s1.swarmUi.replaySeq = 2;
  s1.swarmUi.highlightedSeq = 2;
  assert.equal(computeDataSignature(s1), sigWithSwarm);

  // 3. unchanged: true preserves snapshot, updates etag, returns changed: false
  const unchangedRes = applySwarmPayloadState(s1, {
    found: true,
    unchanged: true,
    etag: 'etag-1',
    conversationId: 'conv-swarm-only',
    swarmId: 'conv-swarm-only',
    member: 'coordinator',
  });
  assert.deepEqual(unchangedRes, { changed: false });
  assert.equal(s1.swarm?.title, '重构蜂群');
  assert.equal(s1.swarmUi.channel, 'design');

  // 4. Channel disappears on next snapshot -> channel resets back to 'all'
  applySwarmPayloadState(s1, {
    ...fullPayload,
    etag: 'etag-2',
    channels: [{ name: 'main', topic: '', archived: false, messageCount: 2 }],
  });
  assert.equal(s1.swarmEtag, 'etag-2');
  assert.equal(s1.swarmUi.channel, 'all');
  assert.notEqual(computeDataSignature(s1), sigWithSwarm);

  // 5. found: false while on 'swarm' tab -> switches back to 'tasks' (when tasks exist) or 'pending'
  s1.tasks = [{ id: 'task-1', status: 'in_progress' }];
  const clearToTasks = applySwarmPayloadState(s1, { found: false });
  assert.deepEqual(clearToTasks, { changed: true });
  assert.equal(s1.swarm, null);
  assert.equal(s1.swarmEtag, null);
  assert.equal(s1.activeTab, 'tasks');

  // And when no tasks/subagents/steps -> switches back to 'pending'
  s1.tasks = [];
  s1.activeTab = 'swarm';
  applySwarmPayloadState(s1, { found: false });
  assert.equal(s1.activeTab, 'pending');

  // 6a. Lead already active (active === true) with EMPTY decisions/tasks/subagents/steps -> auto-switches to 'swarm'
  const leadEmptyState = createInitialState();
  applyStructuredPayloadState(leadEmptyState, {
    conversationId: 'conv-lead-empty-and-swarm',
    active: true,
    items: [],
    tasks: [],
    subagents: [],
    steps: [],
  });
  assert.equal(leadEmptyState.activeTab, 'pending');
  applySwarmPayloadState(leadEmptyState, fullPayload);
  assert.equal(
    leadEmptyState.activeTab,
    'swarm',
    'active Lead session with no decisions/tasks/subagents/steps must auto-focus swarm tab',
  );
  assert.equal(leadEmptyState.swarm?.found, true);

  // 6b. Lead active WITH tasks or pending decisions -> applySwarmPayloadState must NOT hijack activeTab
  const leadBusyState = createInitialState();
  applyStructuredPayloadState(leadBusyState, {
    conversationId: 'conv-lead-busy-and-swarm',
    active: true,
    items: [],
    tasks: [{ id: 'task-1', status: 'in_progress', subject: 'Core task' }],
    subagents: [],
    steps: [],
  });
  assert.equal(leadBusyState.activeTab, 'tasks');
  applySwarmPayloadState(leadBusyState, fullPayload);
  assert.equal(leadBusyState.activeTab, 'tasks', 'Lead session with active tasks must not have tab hijacked');

  // 7. userSelectedTab === true prevents auto-switching even in pure /swarm
  const manualTabState = createInitialState();
  manualTabState.userSelectedTab = true;
  manualTabState.activeTab = 'resolved';
  applySwarmPayloadState(manualTabState, fullPayload);
  assert.equal(manualTabState.activeTab, 'resolved');

  // 8. Session switch via applyConversationInput resets swarm, swarmEtag, and session-scoped swarmUi (including tailLimit)
  const switchState = createInitialState();
  applyConversationInput(switchState, 'conv-sw-a');
  applySwarmPayloadState(switchState, fullPayload);
  switchState.swarmUi.channel = 'design';
  switchState.swarmUi.senderFilter = 'fe';
  switchState.swarmUi.replaySeq = 2;
  switchState.swarmUi.highlightedSeq = 2;
  switchState.swarmUi.tailLimit = 500;
  switchState.swarmUi.showKilled = true; // display pref preserved
  applyConversationInput(switchState, 'conv-sw-b');
  assert.equal(switchState.swarm, null);
  assert.equal(switchState.swarmEtag, null);
  assert.equal(switchState.swarmUi.channel, 'all');
  assert.equal(switchState.swarmUi.senderFilter, null);
  assert.equal(switchState.swarmUi.replaySeq, null);
  assert.equal(switchState.swarmUi.highlightedSeq, null);
  assert.equal(switchState.swarmUi.tailLimit, DEFAULT_SWARM_TAIL_LIMIT);
  assert.equal(switchState.swarmUi.showKilled, true);
});

test('inbox-state: filterSwarmMessages filters control messages, channel, sender, and keyword (agent/text/#seq)', () => {
  const msgs = [
    { seq: 1, agent: 'coordinator', channel: 'main', text: '任务分配给 @parser', isControl: false },
    { seq: 2, agent: 'system', channel: 'main', text: 'joined swarm', isControl: true },
    { seq: 3, agent: 'parser', channel: 'backend', text: '完成 AST 解析，见 #1', isControl: false },
    { seq: 4, agent: 'reviewer', text: 'LGTM on parser output', isControl: false }, // omitted channel -> defaults to 'main'
    { seq: 12, agent: 'tester', channel: 'backend', text: '全部单测通过', isControl: false },
  ];

  // Default hides control messages
  assert.deepEqual(
    filterSwarmMessages(msgs).map((m) => m.seq),
    [1, 3, 4, 12],
  );
  assert.deepEqual(
    filterSwarmMessages(msgs, { includeControl: true }).map((m) => m.seq),
    [1, 2, 3, 4, 12],
  );

  // Channel filtering (omitted channel counts as 'main')
  assert.deepEqual(
    filterSwarmMessages(msgs, { channel: 'main' }).map((m) => m.seq),
    [1, 4],
  );
  assert.deepEqual(
    filterSwarmMessages(msgs, { channel: 'backend' }).map((m) => m.seq),
    [3, 12],
  );

  // Sender filtering
  assert.deepEqual(
    filterSwarmMessages(msgs, { sender: 'parser' }).map((m) => m.seq),
    [3],
  );

  // Keyword matching: agent, text (case-insensitive), and #<seq>
  assert.deepEqual(
    filterSwarmMessages(msgs, { search: 'REVIEWER' }).map((m) => m.seq),
    [4],
  );
  assert.deepEqual(
    filterSwarmMessages(msgs, { search: 'ast' }).map((m) => m.seq),
    [3],
  );
  assert.deepEqual(
    filterSwarmMessages(msgs, { search: '#12' }).map((m) => m.seq),
    [12],
  );
  // '#1' matches #1 directly, #12 (prefix), and #3 whose text references '#1'
  assert.deepEqual(
    filterSwarmMessages(msgs, { search: '#1' }).map((m) => m.seq),
    [1, 3, 12],
  );

  // Combined filters & invalid inputs
  assert.deepEqual(
    filterSwarmMessages(msgs, { channel: 'backend', sender: 'tester', search: '单测' }).map((m) => m.seq),
    [12],
  );
  assert.deepEqual(filterSwarmMessages(null), []);
});

test('inbox-state: computeSwarmReplayGraph supports full & maxSeq replay, expandAll, hideInactive, and activeEdge marking', () => {
  const members = [
    { name: 'coordinator', role: 'coordinator', status: 'waiting', isRoleWorker: false },
    { name: 'parser', role: 'worker', status: 'working', isRoleWorker: false },
    { name: 'tester', role: 'worker', status: 'waiting', isRoleWorker: false },
    { name: 'ghost', role: 'worker', status: 'killed', isRoleWorker: false },
    { name: 'early-done', role: 'worker', status: 'killed', isRoleWorker: false },
    { name: 'narrator', role: 'narrator', status: 'waiting', isRoleWorker: true },
  ];

  const messages = [
    { seq: 1, agent: 'coordinator', mentions: ['parser'], all: false, isControl: false, text: '@parser 开始' },
    { seq: 2, agent: 'system', mentions: ['parser'], all: false, isControl: true, text: 'control ignored' },
    { seq: 3, agent: 'coordinator', mentions: [], all: true, isControl: false, text: '@all 同步进度' },
    { seq: 4, agent: 'parser', mentions: ['coordinator', 'tester'], all: false, isControl: false, text: '@coordinator @tester 好了' },
    { seq: 5, agent: 'early-done', mentions: ['coordinator'], all: false, isControl: false, text: '@coordinator 我先收尾' },
  ];

  // 1. Full graph, expandAll = false, hideInactive = false
  const fullCollapsed = computeSwarmReplayGraph(members, messages, {
    maxSeq: null,
    expandAll: false,
    hideInactive: false,
  });
  assert.equal(fullCollapsed.activeSeq, null);
  assert.equal(fullCollapsed.activeMessage, null);
  // Silent narrator is excluded, killed members remain when hideInactive = false
  assert.equal(fullCollapsed.nodes.some((n) => n.name === 'narrator'), false);
  assert.equal(fullCollapsed.nodes.some((n) => n.name === 'ghost'), true);
  // coordinator allPosts badge count = 1, and only direct > 0 edges exist
  const coordNode = fullCollapsed.nodes.find((n) => n.name === 'coordinator');
  assert.equal(coordNode?.allPosts, 1);
  assert.equal(fullCollapsed.edges.every((e) => e.direct > 0 && !e.isAllOnly && !e.isActive), true);
  assert.equal(
    fullCollapsed.edges.some((e) => e.from === 'coordinator' && e.to === 'tester'),
    false,
    '@all edge coordinator->tester must be hidden when expandAll=false',
  );
  // coordinator->parser had 1 direct mention and 1 viaAll; with expandAll=false count === direct (1)
  const coordToParserCollapsed = fullCollapsed.edges.find(
    (e) => e.from === 'coordinator' && e.to === 'parser',
  );
  assert.equal(coordToParserCollapsed?.direct, 1);
  assert.equal(coordToParserCollapsed?.viaAll, 1);
  assert.equal(coordToParserCollapsed?.count, 1);

  // 2. Full graph, expandAll = true -> exposes dashed @all edges and sums count = direct + viaAll
  const fullExpanded = computeSwarmReplayGraph(members, messages, {
    maxSeq: null,
    expandAll: true,
    hideInactive: false,
  });
  const coordToParserExpanded = fullExpanded.edges.find(
    (e) => e.from === 'coordinator' && e.to === 'parser',
  );
  assert.equal(coordToParserExpanded?.count, 2);
  assert.equal(coordToParserExpanded?.isAllOnly, false);

  const coordToTesterExpanded = fullExpanded.edges.find(
    (e) => e.from === 'coordinator' && e.to === 'tester',
  );
  assert.ok(coordToTesterExpanded, 'expandAll=true must emit @all-only edge coordinator->tester');
  assert.equal(coordToTesterExpanded.direct, 0);
  assert.equal(coordToTesterExpanded.viaAll, 1);
  assert.equal(coordToTesterExpanded.count, 1);
  assert.equal(coordToTesterExpanded.isAllOnly, true);

  // 3. hideInactive = true filters out killed member with zero posts & zero mentions ('ghost'),
  //    while keeping killed member 'early-done' who posted at seq 5
  const filteredFull = computeSwarmReplayGraph(members, messages, {
    maxSeq: null,
    expandAll: false,
    hideInactive: true,
  });
  assert.equal(filteredFull.nodes.some((n) => n.name === 'ghost'), false);
  assert.equal(filteredFull.nodes.some((n) => n.name === 'early-done'), true);

  // 4. Time-travel replay at maxSeq = 4 -> excludes seq 5 ('early-done' not spoken yet!),
  //    marks edges emitted by seq 4 (parser->coordinator, parser->tester) as isActive
  const replayAt4 = computeSwarmReplayGraph(members, messages, {
    maxSeq: 4,
    expandAll: false,
    hideInactive: true,
  });
  assert.equal(replayAt4.activeSeq, 4);
  assert.equal(replayAt4.activeMessage?.seq, 4);
  assert.equal(replayAt4.nodes.some((n) => n.name === 'early-done'), false, 'early-done had no activity <= seq 4');
  assert.equal(
    replayAt4.edges.some((e) => e.from === 'early-done'),
    false,
    'edges from seq > maxSeq must not exist at maxSeq = 4',
  );
  const activeEdgesAt4 = replayAt4.edges.filter((e) => e.isActive);
  assert.deepEqual(
    activeEdgesAt4.map((e) => `${e.from}->${e.to}`).sort(),
    ['parser->coordinator', 'parser->tester'],
  );
  assert.equal(
    replayAt4.nodes.find((n) => n.name === 'parser')?.isActiveSender,
    true,
  );
  assert.equal(
    replayAt4.nodes.find((n) => n.name === 'tester')?.isActiveTarget,
    true,
  );

  // 5. Replay at maxSeq = 5 with hideInactive = true preserves active killed sender 'early-done' and marks its edge active
  const replayAt5 = computeSwarmReplayGraph(members, messages, {
    maxSeq: 5,
    expandAll: false,
    hideInactive: true,
  });
  assert.equal(replayAt5.nodes.some((n) => n.name === 'early-done'), true);
  assert.deepEqual(
    replayAt5.edges.filter((e) => e.isActive).map((e) => `${e.from}->${e.to}`),
    ['early-done->coordinator'],
  );

  // 6. Replay at seq 3 (@all) with expandAll = true marks all @all broadcast edges as isActive
  const replayAt3Expanded = computeSwarmReplayGraph(members, messages, {
    maxSeq: 3,
    expandAll: true,
    hideInactive: true,
  });
  const activeAt3 = replayAt3Expanded.edges.filter((e) => e.isActive);
  assert.deepEqual(
    activeAt3.map((e) => `${e.from}->${e.to}`).sort(),
    ['coordinator->parser', 'coordinator->tester'],
  );
});

test('inbox-state: computeCircularGraphLayout produces finite in-bounds coordinates for all graph sizes', () => {
  assert.deepEqual(computeCircularGraphLayout([]), []);
  assert.deepEqual(computeCircularGraphLayout(null), []);

  const W = 340;
  const H = 240;

  // Single node -> centered
  const single = computeCircularGraphLayout([{ name: 'coordinator', role: 'coordinator' }], {
    width: W,
    height: H,
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].x, W / 2);
  assert.equal(single[0].y, H / 2);

  // 2 nodes, 3 nodes, 5 nodes (with coordinator), and 4 nodes (without coordinator)
  const cases = [
    [
      { name: 'coordinator', role: 'coordinator' },
      { name: 'fe', role: 'worker' },
    ],
    [
      { name: 'coordinator', role: 'coordinator' },
      { name: 'fe', role: 'worker' },
      { name: 'be', role: 'worker' },
    ],
    [
      { name: 'coordinator', role: 'coordinator' },
      { name: 'fe', role: 'worker' },
      { name: 'be', role: 'worker' },
      { name: 'qa', role: 'worker' },
      { name: 'docs', role: 'worker' },
    ],
    [
      { name: 'alpha', role: 'worker' },
      { name: 'beta', role: 'worker' },
      { name: 'gamma', role: 'worker' },
      { name: 'delta', role: 'worker' },
    ],
  ];

  for (const group of cases) {
    const laidOut = computeCircularGraphLayout(group, { width: W, height: H });
    assert.equal(laidOut.length, group.length);

    const coords = new Set();
    for (const node of laidOut) {
      assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), 'coordinates must be finite');
      assert.ok(node.x > 0 && node.x < W, `x=${node.x} must stay within (0, ${W})`);
      assert.ok(node.y > 0 && node.y < H, `y=${node.y} must stay within (0, ${H})`);
      const key = `${node.x},${node.y}`;
      assert.equal(coords.has(key), false, `duplicate coordinate ${key} detected`);
      coords.add(key);
    }
  }

  // 5-node layout places coordinator at exact center
  const star = computeCircularGraphLayout(cases[2], { width: W, height: H });
  const centerCoord = star.find((n) => n.name === 'coordinator');
  assert.equal(centerCoord.x, W / 2);
  assert.equal(centerCoord.y, H / 2);
});

test('inbox-state: formatTime handles epoch ms, ISO strings, and space-separated datetimes (Safari-safe)', () => {
  const refNow = new Date(2026, 11, 20, 15, 0, 0); // local 2026-12-20 15:00:00

  // Space-separated same day -> HH:MM
  assert.equal(formatTime('2026-12-20 09:05:12', refNow), '09:05');
  assert.equal(formatTime('2026-12-20 09:05:12.456', refNow), '09:05');

  // Space-separated different day -> MM-DD HH:MM
  assert.equal(formatTime('2026-12-19 23:45:00', refNow), '12-19 23:45');

  // Epoch milliseconds (same day vs different day)
  const sameDayMs = new Date(2026, 11, 20, 8, 30, 0).getTime();
  const prevDayMs = new Date(2026, 11, 18, 14, 7, 0).getTime();
  assert.equal(formatTime(sameDayMs, refNow), '08:30');
  assert.equal(formatTime(prevDayMs, refNow), '12-18 14:07');

  // Standard ISO string (local without Z)
  assert.equal(formatTime('2026-12-20T11:22:33', refNow), '11:22');
  // Space-separated with UTC suffix parses cleanly
  const utcFormatted = formatTime('2026-12-20 06:00:00 UTC', refNow);
  assert.match(utcFormatted, /^(\d{2}-\d{2} )?\d{2}:\d{2}$/);

  // Invalid inputs return empty string
  assert.equal(formatTime(null, refNow), '');
  assert.equal(formatTime(undefined, refNow), '');
  assert.equal(formatTime('', refNow), '');
  assert.equal(formatTime(0, refNow), '');
  assert.equal(formatTime(Number.NaN, refNow), '');
  assert.equal(formatTime('not-a-date', refNow), '');
});

test('inbox-state: replay anchored by replaySeq stays locked when sliding window shifts left and clamps safely on eviction', () => {
  const window1 = [
    { seq: 10, agent: 'coordinator', channel: 'main', text: 'm10', isControl: false },
    { seq: 11, agent: 'fe', channel: 'main', text: 'm11', isControl: false },
    { seq: 12, agent: 'be', channel: 'main', text: 'm12', isControl: false },
  ];

  // Live mode when replaySeq is null
  assert.deepEqual(resolveReplayPosition(window1, null), {
    isReplaying: false,
    index: 2,
    seq: null,
    message: null,
  });

  // Anchored on seq 11 (index 1 in window1)
  const pos1 = resolveReplayPosition(window1, 11);
  assert.equal(pos1.isReplaying, true);
  assert.equal(pos1.index, 1);
  assert.equal(pos1.seq, 11);

  // Window shifts left by 1 when new post seq 13 arrives (seq 10 dropped)
  const state = createInitialState();
  applySwarmPayloadState(state, {
    found: true,
    etag: 'e1',
    messages: window1,
    members: [],
    channels: [{ name: 'main' }],
  });
  state.swarmUi.replaySeq = 11;

  const window2 = [
    { seq: 11, agent: 'fe', channel: 'main', text: 'm11', isControl: false },
    { seq: 12, agent: 'be', channel: 'main', text: 'm12', isControl: false },
    { seq: 13, agent: 'qa', channel: 'main', text: 'm13', isControl: false },
  ];
  applySwarmPayloadState(state, {
    found: true,
    etag: 'e2',
    messages: window2,
    members: [],
    channels: [{ name: 'main' }],
  });
  // Must stay pinned to seq 11 (now at index 0) instead of jumping to seq 12!
  assert.equal(state.swarmUi.replaySeq, 11);
  const pos2 = resolveReplayPosition(window2, state.swarmUi.replaySeq);
  assert.equal(pos2.index, 0);
  assert.equal(pos2.seq, 11);

  // Window shifts further so seq 11 is evicted -> clamps cleanly to earliest remaining seq (12)
  const window3 = [
    { seq: 12, agent: 'be', channel: 'main', text: 'm12', isControl: false },
    { seq: 13, agent: 'qa', channel: 'main', text: 'm13', isControl: false },
    { seq: 14, agent: 'coordinator', channel: 'main', text: 'm14', isControl: false },
  ];
  applySwarmPayloadState(state, {
    found: true,
    etag: 'e3',
    messages: window3,
    members: [],
    channels: [{ name: 'main' }],
  });
  assert.equal(state.swarmUi.replaySeq, 12);
  assert.equal(resolveReplayPosition(window3, 999).seq, 14);
});

test('inbox-state: computeSwarmReplayGraph reuses backend snapshotEdges in live mode and falls back to messages in replay mode', () => {
  const members = [
    { name: 'coordinator', role: 'coordinator', status: 'waiting', posts: 5, isRoleWorker: false },
    { name: 'fe', role: 'worker', status: 'working', posts: 4, isRoleWorker: false },
    { name: 'legacy', role: 'worker', status: 'killed', posts: 2, isRoleWorker: false },
    { name: 'silent-killed', role: 'worker', status: 'killed', posts: 0, isRoleWorker: false },
  ];

  // Tail window only has recent seq 201 (early seq 1..50 truncated!)
  const truncatedMessages = [
    { seq: 201, agent: 'fe', mentions: ['coordinator'], all: false, isControl: false, text: '@coordinator 更新' },
  ];

  // Backend full snapshot.edges retains early coordinator->legacy and coordinator->fe (@all) edges
  const snapshotEdges = [
    { from: 'coordinator', to: 'legacy', count: 3, direct: 3, viaAll: 0 },
    { from: 'coordinator', to: 'fe', count: 2, direct: 0, viaAll: 2 },
    { from: 'fe', to: 'coordinator', count: 4, direct: 4, viaAll: 0 },
  ];

  // 1. Live mode, expandAll = false, hideInactive = true -> keeps early direct edge coordinator->legacy, hides @all-only coordinator->fe and silent-killed
  const liveCollapsed = computeSwarmReplayGraph(members, truncatedMessages, {
    maxSeq: null,
    expandAll: false,
    hideInactive: true,
    snapshotEdges,
  });
  assert.equal(liveCollapsed.nodes.some((n) => n.name === 'legacy'), true);
  assert.equal(liveCollapsed.nodes.some((n) => n.name === 'silent-killed'), false);
  assert.deepEqual(
    liveCollapsed.edges.map((e) => `${e.from}->${e.to}:${e.count}`).sort(),
    ['coordinator->legacy:3', 'fe->coordinator:4'],
  );
  // coordinator preserves allPosts >= viaAll (2) so @all×2 badge still renders
  assert.equal(liveCollapsed.nodes.find((n) => n.name === 'coordinator')?.allPosts, 2);

  // 2. Live mode, expandAll = true -> exposes @all-only edge coordinator->fe
  const liveExpanded = computeSwarmReplayGraph(members, truncatedMessages, {
    maxSeq: null,
    expandAll: true,
    hideInactive: true,
    snapshotEdges,
  });
  const allOnlyEdge = liveExpanded.edges.find((e) => e.from === 'coordinator' && e.to === 'fe');
  assert.ok(allOnlyEdge);
  assert.equal(allOnlyEdge.isAllOnly, true);
  assert.equal(allOnlyEdge.viaAll, 2);
  assert.equal(allOnlyEdge.count, 2);

  // 3. Replay mode (maxSeq = 201) ignores snapshotEdges and computes strictly from messages
  const replay = computeSwarmReplayGraph(members, truncatedMessages, {
    maxSeq: 201,
    expandAll: true,
    hideInactive: true,
    snapshotEdges,
  });
  assert.deepEqual(
    replay.edges.map((e) => `${e.from}->${e.to}:${e.count}`),
    ['fe->coordinator:1'],
  );
});

test('inbox-state: computeDynamicTabTitle follows priority rules and returns null for default state', () => {
  // 1. Pending decisions take highest priority
  const sPending = createInitialState();
  sPending.active = true;
  sPending.items = [
    { id: 'dec-1', status: 'pending' },
    { id: 'dec-2', status: 'pending' },
    { id: 'dec-3', status: 'answered' },
  ];
  sPending.swarm = { found: true, counts: { working: 3, active: 4 } };
  assert.equal(computeDynamicTabTitle(sPending), 'Lead · 2 待拍板');

  // 2. Swarm working (even while viewing another tab)
  const sSwarmWorking = createInitialState();
  sSwarmWorking.active = true;
  sSwarmWorking.activeTab = 'tasks';
  sSwarmWorking.swarm = { found: true, counts: { working: 2, active: 5 } };
  assert.equal(computeDynamicTabTitle(sSwarmWorking), '蜂群 · 2 运行中');

  // 3. Swarm tab active with 0 working -> shows member count
  const sSwarmIdle = createInitialState();
  sSwarmIdle.activeTab = 'swarm';
  sSwarmIdle.swarm = { found: true, counts: { working: 0, active: 3 } };
  assert.equal(computeDynamicTabTitle(sSwarmIdle), '蜂群 · 3 人');

  // 4. Active Lead with running tasks & subagents (no swarm working / not on swarm tab)
  const sLeadRunning = createInitialState();
  sLeadRunning.active = true;
  sLeadRunning.activeTab = 'tasks';
  sLeadRunning.tasks = [
    { id: 't1', status: 'in_progress' },
    { id: 't2', status: 'completed' },
  ];
  sLeadRunning.subagents = [
    { conversationId: 'sub-1', status: 'running' },
    { conversationId: 'sub-2', status: 'reported' },
  ];
  assert.equal(computeDynamicTabTitle(sLeadRunning), 'Lead · 2 运行中');

  // 5. Idle / inactive -> null restores default "Lead 看板"
  const sIdle = createInitialState();
  sIdle.active = true;
  sIdle.tasks = [{ id: 't1', status: 'completed' }];
  assert.equal(computeDynamicTabTitle(sIdle), null);
  assert.equal(computeDynamicTabTitle(null), null);
});

test('inbox-state: parseFileUriForAuxPane resolves absolute/relative files, strips line anchors, and rejects dirs/globs/URLs', () => {
  const cwd = '/Users/dev/project';

  // Absolute POSIX + line suffixes + spaces/Unicode
  assert.equal(
    parseFileUriForAuxPane('/Users/dev/project/app/src/inbox.js'),
    'file:///Users/dev/project/app/src/inbox.js',
  );
  assert.equal(
    parseFileUriForAuxPane('/Users/dev/project/app/src/inbox.js#L10-L20'),
    'file:///Users/dev/project/app/src/inbox.js',
  );
  assert.equal(
    parseFileUriForAuxPane('/Users/dev/project/app/src/inbox.js:42'),
    'file:///Users/dev/project/app/src/inbox.js',
  );
  assert.equal(
    parseFileUriForAuxPane('/Users/dev/project/app/src/inbox.js:42:8'),
    'file:///Users/dev/project/app/src/inbox.js',
  );
  assert.equal(
    parseFileUriForAuxPane('/Users/dev/my folder/设计.md#L5'),
    'file:///Users/dev/my%20folder/%E8%AE%BE%E8%AE%A1.md',
  );

  // Relative paths with cwd
  assert.equal(
    parseFileUriForAuxPane('app/src/inbox.js', cwd),
    'file:///Users/dev/project/app/src/inbox.js',
  );
  assert.equal(
    parseFileUriForAuxPane('./docs/spec.md#L1-L9', `${cwd}/`),
    'file:///Users/dev/project/docs/spec.md',
  );
  assert.equal(
    parseFileUriForAuxPane('Makefile', cwd),
    'file:///Users/dev/project/Makefile',
  );
  // Relative path without cwd -> null
  assert.equal(parseFileUriForAuxPane('app/src/inbox.js', null), null);

  // Windows path & existing file:// URI
  assert.equal(
    parseFileUriForAuxPane('C:\\repo\\src\\index.ts:18'),
    'file:///C:/repo/src/index.ts',
  );
  assert.equal(
    parseFileUriForAuxPane('file:///Users/dev/my%20repo/a.mjs#L12'),
    'file:///Users/dev/my%20repo/a.mjs',
  );

  // Reject directories, globs, URLs, and plain prose
  assert.equal(parseFileUriForAuxPane('src/', cwd), null);
  assert.equal(parseFileUriForAuxPane('/Users/dev/project/src/', cwd), null);
  assert.equal(parseFileUriForAuxPane('app/src/*.mjs', cwd), null);
  assert.equal(parseFileUriForAuxPane('app/**/*.js', cwd), null);
  assert.equal(parseFileUriForAuxPane('https://example.com/docs#L1', cwd), null);
  assert.equal(parseFileUriForAuxPane('http://localhost:3000/app', cwd), null);
  assert.equal(parseFileUriForAuxPane('见设计评审文档', cwd), null);
  assert.equal(parseFileUriForAuxPane('.', cwd), null);
  assert.equal(parseFileUriForAuxPane('..', cwd), null);
  assert.equal(parseFileUriForAuxPane('', cwd), null);
});

test('inbox-state: isTextEditingTarget returns true only for text inputs/textarea/contentEditable and false for checkbox/radio/range/select', () => {
  // True cases
  assert.equal(isTextEditingTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTextEditingTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'email' }), true);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT' }), true);

  // False cases (must NOT freeze 5-second auto-refresh!)
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'radio' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'range' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'button' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'submit' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'reset' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'color' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'INPUT', type: 'file' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'SELECT' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isTextEditingTarget({ tagName: 'BODY' }), false);
  assert.equal(isTextEditingTarget(null), false);
});

test('inbox-state: getNextSwarmTailLimit steps 160->320->500->1000, filterSwarmMessages supports worker-* groups, and expandedTaskIds/cwd sync cleanly', () => {
  assert.equal(getNextSwarmTailLimit(160), 320);
  assert.equal(getNextSwarmTailLimit(320), 500);
  assert.equal(getNextSwarmTailLimit(500), 1000);
  assert.equal(getNextSwarmTailLimit(1000), MAX_SWARM_TAIL_LIMIT);
  assert.equal(getNextSwarmTailLimit(160, 420), 500);
  assert.equal(getNextSwarmTailLimit(160, 800), 1000);

  // Numbered group prefix filter (e.g. clicking @worker highlights worker-1, worker-2)
  const msgs = [
    { seq: 1, agent: 'worker-1', text: 'part 1', isControl: false },
    { seq: 2, agent: 'worker-2', text: 'part 2', isControl: false },
    { seq: 3, agent: 'worker-extra', text: 'not numbered', isControl: false },
    { seq: 4, agent: 'coordinator', text: 'done', isControl: false },
  ];
  assert.deepEqual(
    filterSwarmMessages(msgs, { sender: 'worker-*' }).map((m) => m.seq),
    [1, 2],
  );

  // expandedTaskIds & cwd lifecycle
  const st = createInitialState();
  applyStructuredPayloadState(st, {
    conversationId: 'conv-exp-1',
    cwd: '  /Users/dev/repo  ',
    tasks: [
      { id: 'task-1', subject: 'A', status: 'in_progress' },
      { id: 'task-2', subject: 'B', status: 'pending' },
    ],
  });
  assert.equal(st.cwd, '/Users/dev/repo');
  st.expandedTaskIds.add('task-1');
  st.expandedTaskIds.add('task-2');

  // Same-session refresh preserves live expandedTaskIds and prunes removed tasks
  applyStructuredPayloadState(st, {
    conversationId: 'conv-exp-1',
    tasks: [{ id: 'task-1', subject: 'A', status: 'in_progress' }],
  });
  assert.equal(st.expandedTaskIds.has('task-1'), true);
  assert.equal(st.expandedTaskIds.has('task-2'), false);

  // Session switch clears expandedTaskIds & cwd
  applyConversationInput(st, 'conv-exp-2');
  assert.equal(st.expandedTaskIds.size, 0);
  assert.equal(st.cwd, null);
});
