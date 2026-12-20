/**
 * Pure state management and helper functions for Lead Decision Inbox.
 * Zero DOM / browser API dependencies so Node unit tests can import directly.
 */

function normalizeConversationId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export const DEFAULT_SWARM_TAIL_LIMIT = 160;
export const MAX_SWARM_TAIL_LIMIT = 1000;
const SWARM_TAIL_STEPS = [160, 320, 500, 1000];

/**
 * Return the next swarm message tail window size in the step ladder
 * (160 -> 320 -> 500 -> 1000), optionally jumping straight to a step covering desiredMin.
 */
export function getNextSwarmTailLimit(currentLimit = DEFAULT_SWARM_TAIL_LIMIT, desiredMin = null) {
  const current = Number.isFinite(Number(currentLimit))
    ? Number(currentLimit)
    : DEFAULT_SWARM_TAIL_LIMIT;
  const minTarget =
    desiredMin !== null && desiredMin !== undefined && Number.isFinite(Number(desiredMin))
      ? Math.max(current + 1, Number(desiredMin))
      : current + 1;
  for (const step of SWARM_TAIL_STEPS) {
    if (step >= minTarget) return step;
  }
  return MAX_SWARM_TAIL_LIMIT;
}

function createDefaultSwarmUi() {
  return {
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
  };
}

function resetSessionData(state) {
  state.items = [];
  state.tasks = [];
  state.subagents = [];
  state.steps = [];
  state.active = null;
  state.effort = null;
  state.cwd = null;
  state.goal = null;
  state.goalSource = null;
  state.currentFocus = null;
  state.hydratedMeta = false;
  state.swarm = null;
  state.swarmEtag = null;
  if (state.swarmUi && typeof state.swarmUi === 'object') {
    state.swarmUi.channel = 'all';
    state.swarmUi.senderFilter = null;
    state.swarmUi.replaySeq = null;
    state.swarmUi.highlightedSeq = null;
    state.swarmUi.tailLimit = DEFAULT_SWARM_TAIL_LIMIT;
  } else {
    state.swarmUi = createDefaultSwarmUi();
  }
}

/**
 * Create a fresh initial state object for the Lead Decision Inbox UI.
 */
export function createInitialState() {
  return {
    connected: false,
    loading: true,
    refreshing: false,
    hasData: false,
    conversationId: null,
    active: null, // boolean | null
    effort: null,
    cwd: null,
    goal: null,
    goalSource: null,
    currentFocus: null,
    items: [],
    tasks: [],
    subagents: [],
    steps: [],
    activeSessions: [],
    swarm: null,
    swarmEtag: null,
    swarmUi: createDefaultSwarmUi(),
    autoRefresh: true,
    userSelectedTab: false,
    lastSyncAt: null,
    activeTab: 'pending', // 'pending' | 'resolved' | 'tasks' | 'swarm'
    highlightedId: null,
    drafts: new Map(), // id -> { single: string, multi: Set<string>, text: string }
    busyIds: new Set(),
    cardErrors: new Map(), // id -> string
    confirmClearIds: new Set(), // decision IDs awaiting second click to clear
    expandedTaskIds: new Set(), // task keys whose <details class="task-desc"> is open
    sendingCoordinatorSwarmIds: new Set(), // swarmKeys currently sending a coordinator message
    toast: null, // { type: 'info'|'success'|'warning'|'danger', text: string }
    globalError: null,
    hydratedMeta: false,
  };
}

/**
 * Clear per-session ephemeral UI state (drafts, card errors, highlight, busy, clear-confirm & expanded task sets).
 */
export function resetSessionScopedState(state) {
  if (!state || typeof state !== 'object') return state;
  state.drafts?.clear?.();
  state.cardErrors?.clear?.();
  state.busyIds?.clear?.();
  state.confirmClearIds?.clear?.();
  state.expandedTaskIds?.clear?.();
  state.highlightedId = null;
  return state;
}

/**
 * Handle a conversation_id observed from host tool input before tool result arrives.
 * Resets session-scoped state if switching to a different non-empty conversationId.
 */
export function applyConversationInput(state, rawConversationId) {
  if (!state || typeof state !== 'object') return state;
  const nextConvId = normalizeConversationId(rawConversationId);
  if (!nextConvId) return state;

  const prevConvId = normalizeConversationId(state.conversationId);
  if (nextConvId !== prevConvId) {
    resetSessionScopedState(state);
    if (prevConvId !== null) {
      resetSessionData(state);
    }
    state.conversationId = nextConvId;
  }
  return state;
}

/**
 * Apply structuredContent returned by MCP server tools onto inbox state.
 * - Resets drafts/cardErrors/highlightedId/busyIds/confirmClearIds on session switch.
 * - Preserves full pending/resolved lists even when payload includes statusFilter metadata.
 */
export function applyStructuredPayloadState(state, payload) {
  if (!state || typeof state !== 'object') return state;
  if (!payload || typeof payload !== 'object') return state;

  if ('conversationId' in payload) {
    const incomingConvId = normalizeConversationId(payload.conversationId);
    const prevConvId = normalizeConversationId(state.conversationId);

    if (incomingConvId && incomingConvId !== prevConvId) {
      resetSessionScopedState(state);
      if (prevConvId !== null) {
        resetSessionData(state);
      }
      state.conversationId = incomingConvId;
    } else if (incomingConvId === null) {
      if (prevConvId !== null) {
        resetSessionScopedState(state);
        resetSessionData(state);
      }
      state.conversationId = null;
    }
  }

  if (typeof payload.active === 'boolean') {
    state.active = payload.active;
    state.hydratedMeta = true;
  }

  if ('effort' in payload) {
    state.effort = payload.effort ?? null;
  }

  if ('cwd' in payload) {
    state.cwd = normalizeOptionalText(payload.cwd);
  }

  if ('goal' in payload) {
    state.goal = normalizeOptionalText(payload.goal);
  }

  if ('goalSource' in payload) {
    state.goalSource = normalizeOptionalText(payload.goalSource);
  }

  if ('currentFocus' in payload) {
    state.currentFocus = normalizeOptionalText(payload.currentFocus);
  }

  if (Array.isArray(payload.items)) {
    const statusFilter =
      typeof payload.statusFilter === 'string' && payload.statusFilter.trim()
        ? payload.statusFilter.trim()
        : null;

    if (statusFilter && statusFilter !== 'all') {
      // Modern server always returns full items even when statusFilter is set.
      // If an older/filtered payload only includes matching items, preserve other statuses
      // from the same session so the Resolved/Pending tabs are never wiped by mistake.
      const hasOtherStatus = payload.items.some((it) => it && it.status !== statusFilter);
      if (hasOtherStatus || !Array.isArray(state.items) || state.items.length === 0) {
        state.items = [...payload.items];
      } else {
        const incomingIds = new Set(payload.items.map((it) => it?.id).filter(Boolean));
        const preserved = state.items.filter(
          (it) => it && it.status !== statusFilter && !incomingIds.has(it.id),
        );
        state.items = [...payload.items, ...preserved];
      }
    } else {
      state.items = [...payload.items];
    }
  }

  if (Array.isArray(payload.tasks)) {
    state.tasks = [...payload.tasks];
    state.hydratedMeta = true;
    if (state.expandedTaskIds && state.expandedTaskIds.size > 0) {
      const liveKeys = new Set(
        state.tasks
          .map((t) => (t && typeof t === 'object' ? t.id || t.subject || '' : ''))
          .filter(Boolean),
      );
      for (const key of Array.from(state.expandedTaskIds)) {
        if (!liveKeys.has(key)) {
          state.expandedTaskIds.delete(key);
        }
      }
    }
  }

  if (Array.isArray(payload.subagents)) {
    state.subagents = [...payload.subagents];
    state.hydratedMeta = true;
  }

  if (Array.isArray(payload.steps)) {
    state.steps = [...payload.steps];
    state.hydratedMeta = true;
  }

  if (Array.isArray(payload.activeSessions)) {
    state.activeSessions = [...payload.activeSessions];
  }

  let highlightedPendingItem = false;
  if (payload.item && typeof payload.item === 'object' && payload.item.id) {
    if (!Array.isArray(payload.items)) {
      const idx = state.items.findIndex((it) => it && it.id === payload.item.id);
      if (idx >= 0) {
        state.items = state.items.map((it, i) => (i === idx ? payload.item : it));
      } else {
        state.items = [...state.items, payload.item];
      }
    }
    if (payload.item.status === 'pending') {
      state.highlightedId = payload.item.id;
      state.activeTab = 'pending';
      highlightedPendingItem = true;
    }
  }

  // Prune stale confirmClearIds / drafts / cardErrors / highlightedId if items are no longer pending
  if (Array.isArray(payload.items) || payload.item) {
    const pendingIds = new Set(
      (Array.isArray(state.items) ? state.items : [])
        .filter((it) => it && it.status === 'pending' && it.id)
        .map((it) => it.id),
    );
    if (state.confirmClearIds && state.confirmClearIds.size > 0) {
      for (const id of Array.from(state.confirmClearIds)) {
        if (!pendingIds.has(id)) {
          state.confirmClearIds.delete(id);
        }
      }
    }
    if (state.drafts && state.drafts.size > 0) {
      for (const id of Array.from(state.drafts.keys())) {
        if (!pendingIds.has(id)) {
          state.drafts.delete(id);
        }
      }
    }
    if (state.cardErrors && state.cardErrors.size > 0) {
      for (const id of Array.from(state.cardErrors.keys())) {
        if (!pendingIds.has(id)) {
          state.cardErrors.delete(id);
        }
      }
    }
    if (state.highlightedId && !pendingIds.has(state.highlightedId)) {
      state.highlightedId = null;
    }
  }

  if (!state.userSelectedTab && !highlightedPendingItem) {
    const { pendingItems } = partitionDecisions(state.items);
    if (pendingItems.length > 0) {
      state.activeTab = 'pending';
    } else if (
      (Array.isArray(state.tasks) && state.tasks.length > 0) ||
      (Array.isArray(state.subagents) && state.subagents.length > 0) ||
      (Array.isArray(state.steps) && state.steps.length > 0)
    ) {
      state.activeTab = 'tasks';
    } else if (state.swarm?.found === true) {
      state.activeTab = 'swarm';
    }
  }

  state.lastSyncAt = new Date().toISOString();
  state.hasData = true;
  state.loading = false;
  state.globalError = null;
  return state;
}

/**
 * Build arguments for `lead_decision_list` refresh calls.
 * - When `forceLatest === true`, always omit `conversation_id`.
 * - By default (`preserveInactiveConversation === false`), omit `conversation_id` when
 *   `state.active !== true` so manual refresh resolves the latest active session instead
 *   of locking onto an inactive one.
 * - When `preserveInactiveConversation === true` (e.g. Sidecar background poll), keep
 *   polling the currently bound `state.conversationId` so newly activated sessions surface
 *   without unexpectedly hijacking the panel to another conversation.
 */
export function buildRefreshToolArgs(
  state,
  { forceLatest = false, preserveInactiveConversation = false } = {},
) {
  if (forceLatest === true) return {};
  if (!state) return {};
  if (!preserveInactiveConversation && state.active !== true) return {};
  const convId = normalizeConversationId(state.conversationId);
  if (!convId) return {};
  return { conversation_id: convId };
}

/**
 * Build arguments for mutation tools (`lead_decision_answer`, `lead_decision_clear`)
 * targeting the currently displayed conversation.
 */
export function buildActionToolArgs(state, extra = {}) {
  const args = { ...extra };
  const convId = normalizeConversationId(state?.conversationId);
  if (convId) {
    args.conversation_id = convId;
  }
  return args;
}

/**
 * Determine effective input kind for a decision item.
 * Falls back to 'freeform' if options are missing/empty.
 */
export function resolveEffectiveKind(item) {
  if (!item || typeof item !== 'object') return 'freeform';
  const hasOptions = Array.isArray(item.options) && item.options.length > 0;
  if ((item.kind === 'single' || item.kind === 'multi') && hasOptions) {
    return item.kind;
  }
  return 'freeform';
}

/**
 * Get or initialize draft state for a decision ID.
 */
export function getOrCreateDraft(state, itemId) {
  let draft = state.drafts.get(itemId);
  if (!draft) {
    draft = { single: '', multi: new Set(), text: '' };
    state.drafts.set(itemId, draft);
  }
  return draft;
}

/**
 * Extract the current answer payload from a decision's draft, or null if incomplete.
 */
export function getDraftAnswer(state, item) {
  if (!state || !item || !item.id) return null;
  const kind = resolveEffectiveKind(item);
  const draft = state.drafts?.get(item.id);
  if (!draft) return null;

  if (kind === 'single') {
    return draft.single ? draft.single : null;
  }
  if (kind === 'multi') {
    const selected = draft.multi instanceof Set ? Array.from(draft.multi) : [];
    return selected.length > 0 ? selected : null;
  }
  const text = typeof draft.text === 'string' ? draft.text.trim() : '';
  return text ? text : null;
}

/**
 * Partition decision items into pending and resolved buckets.
 */
export function partitionDecisions(items) {
  const list = Array.isArray(items) ? items : [];
  const pendingItems = [];
  const resolvedItems = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    if (it.status === 'pending') {
      pendingItems.push(it);
    } else {
      resolvedItems.push(it);
    }
  }
  return { pendingItems, resolvedItems };
}

/**
 * Format an abbreviated conversation ID for topbar display (default first 8 chars).
 */
export function formatShortConversationId(conversationId, maxLen = 8) {
  const normalized = normalizeConversationId(conversationId);
  if (!normalized) return null;
  if (maxLen <= 0) return normalized;
  return normalized.length > maxLen ? normalized.slice(0, maxLen) : normalized;
}

/**
 * Format decision answer text for user receipt message.
 */
export function formatReceiptAnswer(item, resolvedItem, rawAnswer) {
  if (resolvedItem && typeof resolvedItem === 'object') {
    const ans = resolvedItem.answer ?? '';
    const lbl = resolvedItem.answerLabel;
    if (lbl && lbl !== ans) {
      return `${ans}（${lbl}）`;
    }
    if (ans) return String(ans);
  }
  if (Array.isArray(rawAnswer)) {
    return rawAnswer.join(', ');
  }
  return String(rawAnswer ?? '');
}

const TASK_STATUS_ORDER = {
  in_progress: 0,
  blocked: 1,
  pending: 2,
  completed: 3,
};

/**
 * Return a new array of tasks stably sorted by operational priority:
 * in_progress -> blocked -> pending -> completed -> others.
 */
export function sortTasksForDisplay(tasks) {
  if (!Array.isArray(tasks)) return [];
  return [...tasks].sort((a, b) => {
    const ra = Object.prototype.hasOwnProperty.call(TASK_STATUS_ORDER, a?.status)
      ? TASK_STATUS_ORDER[a.status]
      : 4;
    const rb = Object.prototype.hasOwnProperty.call(TASK_STATUS_ORDER, b?.status)
      ? TASK_STATUS_ORDER[b.status]
      : 4;
    return ra - rb;
  });
}

const SUBAGENT_STATUS_ORDER = {
  running: 0,
  idle: 1,
  reported: 2,
};

/**
 * Return a new array of subagents stably sorted by liveness:
 * running -> idle -> reported -> others.
 */
export function sortSubagentsForDisplay(subagents) {
  if (!Array.isArray(subagents)) return [];
  return [...subagents].sort((a, b) => {
    const ra = Object.prototype.hasOwnProperty.call(SUBAGENT_STATUS_ORDER, a?.status)
      ? SUBAGENT_STATUS_ORDER[a.status]
      : 3;
    const rb = Object.prototype.hasOwnProperty.call(SUBAGENT_STATUS_ORDER, b?.status)
      ? SUBAGENT_STATUS_ORDER[b.status]
      : 3;
    return ra - rb;
  });
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Compute a deterministic JSON signature of rendered server data
 * so silent auto-refresh only re-renders the DOM when data actually changed.
 */
export function computeDataSignature(state) {
  if (!state || typeof state !== 'object') return '';
  return JSON.stringify(
    canonicalizeValue({
      conversationId: state.conversationId ?? null,
      active: state.active ?? null,
      effort: state.effort ?? null,
      cwd: state.cwd ?? null,
      goal: state.goal ?? null,
      goalSource: state.goalSource ?? null,
      currentFocus: state.currentFocus ?? null,
      items: Array.isArray(state.items) ? state.items : [],
      tasks: Array.isArray(state.tasks) ? state.tasks : [],
      subagents: Array.isArray(state.subagents) ? state.subagents : [],
      steps: Array.isArray(state.steps) ? state.steps : [],
      activeSessions: Array.isArray(state.activeSessions) ? state.activeSessions : [],
      swarmFound: Boolean(state.swarm?.found),
      swarmEtag: state.swarmEtag ?? null,
    }),
  );
}

function isSwarmRoleWorker(member) {
  if (!member || typeof member !== 'object') return false;
  return (
    member.isRoleWorker === true ||
    member.role === 'narrator' ||
    member.role === 'monitor'
  );
}

/**
 * Apply GET /api/swarm response payload onto unified inbox state.
 * Returns { changed: boolean } indicating whether UI-relevant Swarm data changed.
 */
export function applySwarmPayloadState(state, payload) {
  if (!state || typeof state !== 'object') return { changed: false };
  if (!state.swarmUi || typeof state.swarmUi !== 'object') {
    state.swarmUi = createDefaultSwarmUi();
  }

  if (!payload || typeof payload !== 'object' || payload.found !== true) {
    const hadSwarm = Boolean(state.swarm || state.swarmEtag);
    state.swarm = null;
    state.swarmEtag = null;
    state.swarmUi.channel = 'all';
    state.swarmUi.senderFilter = null;
    state.swarmUi.replaySeq = null;
    state.swarmUi.highlightedSeq = null;
    state.swarmUi.tailLimit = DEFAULT_SWARM_TAIL_LIMIT;

    if (state.activeTab === 'swarm') {
      const { pendingItems } = partitionDecisions(state.items);
      const hasLeadWork =
        (Array.isArray(state.tasks) && state.tasks.length > 0) ||
        (Array.isArray(state.subagents) && state.subagents.length > 0) ||
        (Array.isArray(state.steps) && state.steps.length > 0);
      state.activeTab = pendingItems.length > 0 ? 'pending' : hasLeadWork ? 'tasks' : 'pending';
    }
    return { changed: hadSwarm };
  }

  if (payload.unchanged === true) {
    const nextEtag = normalizeOptionalText(payload.etag);
    if (nextEtag) {
      state.swarmEtag = nextEtag;
    }
    return { changed: false };
  }

  const nextEtag = normalizeOptionalText(payload.etag);
  state.swarmEtag = nextEtag;

  const channels = Array.isArray(payload.channels) ? [...payload.channels] : [];
  const members = Array.isArray(payload.members) ? [...payload.members] : [];
  const messages = Array.isArray(payload.messages) ? [...payload.messages] : [];
  const edges = Array.isArray(payload.edges) ? [...payload.edges] : [];

  state.swarm = {
    found: true,
    etag: nextEtag,
    conversationId: normalizeConversationId(payload.conversationId),
    swarmId: normalizeConversationId(payload.swarmId),
    member: normalizeOptionalText(payload.member),
    title: typeof payload.title === 'string' ? payload.title : '',
    head: typeof payload.head === 'number' ? payload.head : messages.length,
    totalMessages:
      typeof payload.totalMessages === 'number' ? payload.totalMessages : messages.length,
    truncated: Boolean(payload.truncated),
    channels,
    overview: payload.overview && typeof payload.overview === 'object' ? { ...payload.overview } : null,
    counts: payload.counts && typeof payload.counts === 'object' ? { ...payload.counts } : null,
    members,
    messages,
    edges,
  };

  if (state.swarmUi.channel && state.swarmUi.channel !== 'all') {
    const validChannels = new Set(
      channels
        .map((ch) => (ch && typeof ch.name === 'string' ? ch.name.trim() : ''))
        .filter(Boolean),
    );
    if (!validChannels.has(state.swarmUi.channel)) {
      state.swarmUi.channel = 'all';
    }
  }

  if (typeof state.swarmUi.replaySeq === 'number' && Number.isFinite(state.swarmUi.replaySeq)) {
    const channelMsgs = filterSwarmMessages(messages, {
      channel: state.swarmUi.channel,
      includeControl: false,
    });
    const pos = resolveReplayPosition(channelMsgs, state.swarmUi.replaySeq);
    state.swarmUi.replaySeq = pos.isReplaying ? pos.seq : null;
  }

  const { pendingItems } = partitionDecisions(state.items);
  const hasLeadTasks =
    (Array.isArray(state.tasks) && state.tasks.length > 0) ||
    (Array.isArray(state.subagents) && state.subagents.length > 0) ||
    (Array.isArray(state.steps) && state.steps.length > 0);
  if (!state.userSelectedTab && pendingItems.length === 0 && !hasLeadTasks) {
    state.activeTab = 'swarm';
  }

  return { changed: true };
}

/**
 * Resolve replay anchor `replaySeq` against the current channel's non-control messages.
 * Anchoring by `seq` keeps time-travel playback locked on the same message even when
 * a sliding window (>160 messages) shifts left as new posts arrive.
 */
export function resolveReplayPosition(channelMessages, replaySeq) {
  const list = Array.isArray(channelMessages) ? channelMessages : [];
  if (list.length === 0) {
    return { isReplaying: false, index: -1, seq: null, message: null };
  }

  if (replaySeq === null || replaySeq === undefined || !Number.isFinite(Number(replaySeq))) {
    return { isReplaying: false, index: list.length - 1, seq: null, message: null };
  }

  const target = Number(replaySeq);
  const exactIdx = list.findIndex((m) => m && Number.isFinite(Number(m.seq)) && Number(m.seq) === target);
  if (exactIdx >= 0) {
    return {
      isReplaying: true,
      index: exactIdx,
      seq: Number(list[exactIdx].seq),
      message: list[exactIdx],
    };
  }

  const firstSeq = Number(list[0]?.seq);
  const lastSeq = Number(list[list.length - 1]?.seq);
  if (Number.isFinite(firstSeq) && target < firstSeq) {
    return { isReplaying: true, index: 0, seq: firstSeq, message: list[0] };
  }
  if (Number.isFinite(lastSeq) && target > lastSeq) {
    return {
      isReplaying: true,
      index: list.length - 1,
      seq: lastSeq,
      message: list[list.length - 1],
    };
  }

  let clampedIdx = 0;
  for (let i = 0; i < list.length; i += 1) {
    const seq = Number(list[i]?.seq);
    if (Number.isFinite(seq) && seq <= target) {
      clampedIdx = i;
    } else if (Number.isFinite(seq) && seq > target) {
      break;
    }
  }
  return {
    isReplaying: true,
    index: clampedIdx,
    seq: Number(list[clampedIdx]?.seq),
    message: list[clampedIdx],
  };
}

/**
 * Filter Swarm board messages by control flag, channel, sender, and keyword
 * (matches agent name, text content, or #<seq>).
 */
export function filterSwarmMessages(
  messages,
  { channel = 'all', search = '', sender = null, includeControl = false } = {},
) {
  if (!Array.isArray(messages)) return [];

  const channelFilter =
    typeof channel === 'string' && channel.trim() && channel.trim() !== 'all'
      ? channel.trim()
      : null;
  const senderFilter =
    typeof sender === 'string' && sender.trim() ? sender.trim() : null;
  const query =
    typeof search === 'string' && search.trim() ? search.trim().toLowerCase() : null;

  const result = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (!includeControl && msg.isControl === true) continue;

    if (channelFilter) {
      const msgChannel =
        typeof msg.channel === 'string' && msg.channel.trim() ? msg.channel.trim() : 'main';
      if (msgChannel !== channelFilter) continue;
    }

    if (senderFilter && msg.agent !== senderFilter) {
      if (senderFilter.endsWith('-*')) {
        const prefix = senderFilter.slice(0, -1).toLowerCase();
        const agentLower = typeof msg.agent === 'string' ? msg.agent.toLowerCase() : '';
        if (!agentLower.startsWith(prefix) || !/^\d+$/.test(agentLower.slice(prefix.length))) {
          continue;
        }
      } else {
        continue;
      }
    }

    if (query) {
      const agentStr = typeof msg.agent === 'string' ? msg.agent.toLowerCase() : '';
      const textStr = typeof msg.text === 'string' ? msg.text.toLowerCase() : '';
      const seqStr =
        msg.seq !== undefined && msg.seq !== null ? `#${String(msg.seq).toLowerCase()}` : '';
      if (!agentStr.includes(query) && !textStr.includes(query) && !seqStr.includes(query)) {
        continue;
      }
    }

    result.push(msg);
  }

  return result;
}

/**
 * Compute directed communication graph (and optional time-travel replay state)
 * from Swarm members and non-control board messages.
 * In live mode (`maxSeq == null`) when full backend `snapshotEdges` are provided,
 * reuses `snapshotEdges` directly (preserving early edges beyond the 160-message tail).
 */
export function computeSwarmReplayGraph(
  members,
  messages,
  { maxSeq = null, expandAll = false, hideInactive = false, snapshotEdges = null } = {},
) {
  const validMessages = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && typeof m === 'object' && m.isControl !== true,
  );

  const hasMaxSeq = maxSeq !== null && maxSeq !== undefined && Number.isFinite(Number(maxSeq));
  const limitSeq = hasMaxSeq ? Number(maxSeq) : null;
  const useSnapshotEdges = !hasMaxSeq && Array.isArray(snapshotEdges) && snapshotEdges.length > 0;

  const windowMessages = hasMaxSeq
    ? validMessages.filter((m) => Number.isFinite(Number(m.seq)) && Number(m.seq) <= limitSeq)
    : validMessages;

  const activeMessage = hasMaxSeq
    ? windowMessages.find((m) => Number(m.seq) === limitSeq) || null
    : null;
  const activeSeq = activeMessage ? activeMessage.seq : null;

  // Build ordered node map from members first
  const nodeMap = new Map();
  if (Array.isArray(members)) {
    for (const m of members) {
      if (!m || typeof m !== 'object' || typeof m.name !== 'string' || !m.name.trim()) continue;
      const name = m.name.trim();
      if (!nodeMap.has(name)) {
        nodeMap.set(name, {
          ...m,
          name,
          role: m.role || (name === 'coordinator' ? 'coordinator' : 'worker'),
          status: m.status || 'waiting',
          isRoleWorker: isSwarmRoleWorker(m),
          allPosts: 0,
          windowPosts: 0,
          isActiveSender: false,
          isActiveTarget: false,
        });
      }
    }
  }

  const ensureNode = (rawName) => {
    if (typeof rawName !== 'string') return null;
    const name = rawName.trim();
    if (!name) return null;
    if (!nodeMap.has(name)) {
      nodeMap.set(name, {
        name,
        conversationId: null,
        role: name === 'coordinator' ? 'coordinator' : 'worker',
        isRoleWorker: false,
        model: null,
        status: 'waiting',
        posts: 0,
        unread: 0,
        steps: 0,
        activity: null,
        failure: null,
        isSelf: false,
        allPosts: 0,
        windowPosts: 0,
        isActiveSender: false,
        isActiveTarget: false,
      });
    }
    return nodeMap.get(name);
  };

  // First pass: collect spoken and directly mentioned members in the window
  const spokenInWindow = new Set();
  const directMentionedInWindow = new Set();

  for (const msg of windowMessages) {
    const from = typeof msg.agent === 'string' ? msg.agent.trim() : '';
    if (from) {
      const fromNode = ensureNode(from);
      if (fromNode) {
        spokenInWindow.add(from);
        fromNode.windowPosts += 1;
        if (msg.all === true) {
          fromNode.allPosts += 1;
        }
      }
    }

    if (Array.isArray(msg.mentions)) {
      for (const rawTarget of msg.mentions) {
        const target = typeof rawTarget === 'string' ? rawTarget.trim() : '';
        if (!target || target === from) continue;
        ensureNode(target);
        directMentionedInWindow.add(target);
      }
    }
  }

  // Second pass: accumulate edges either from backend full snapshotEdges (live mode)
  // or directly from windowMessages (replay / single-channel mode).
  const edgeMap = new Map();
  const getOrCreateEdge = (from, to) => {
    const key = `${from}\u0000${to}`;
    let entry = edgeMap.get(key);
    if (!entry) {
      entry = {
        from,
        to,
        direct: 0,
        viaAll: 0,
        activeDirect: false,
        activeViaAll: false,
      };
      edgeMap.set(key, entry);
    }
    return entry;
  };

  if (useSnapshotEdges) {
    for (const raw of snapshotEdges) {
      if (!raw || typeof raw !== 'object') continue;
      const from = typeof raw.from === 'string' ? raw.from.trim() : '';
      const to = typeof raw.to === 'string' ? raw.to.trim() : '';
      if (!from || !to || from === to) continue;

      const directVal = Number.isFinite(Number(raw.direct)) ? Math.max(0, Number(raw.direct)) : 0;
      const viaAllVal = Number.isFinite(Number(raw.viaAll)) ? Math.max(0, Number(raw.viaAll)) : 0;
      const countVal = Number.isFinite(Number(raw.count)) ? Math.max(0, Number(raw.count)) : directVal + viaAllVal;
      const effDirect = directVal === 0 && viaAllVal === 0 && countVal > 0 ? countVal : directVal;
      const effViaAll = viaAllVal;

      const fromNode = ensureNode(from);
      ensureNode(to);
      if (effDirect > 0) {
        spokenInWindow.add(from);
        directMentionedInWindow.add(to);
      }
      if (effViaAll > 0 && fromNode && effViaAll > fromNode.allPosts) {
        fromNode.allPosts = effViaAll;
      }

      const entry = getOrCreateEdge(from, to);
      entry.direct += effDirect;
      entry.viaAll += effViaAll;
    }
  }

  const allKnownNodes = Array.from(nodeMap.values());

  if (!useSnapshotEdges) {
    const channelSubscribers = new Map();
    for (const node of allKnownNodes) {
      if (node.status === 'killed' || node.isRoleWorker || !Array.isArray(node.channels)) continue;
      for (const rawCh of node.channels) {
        if (typeof rawCh !== 'string') continue;
        const ch = rawCh.trim();
        if (!ch || ch === '*') continue;
        let subs = channelSubscribers.get(ch);
        if (!subs) {
          subs = new Set();
          channelSubscribers.set(ch, subs);
        }
        subs.add(node.name);
      }
    }

    for (const msg of windowMessages) {
      const from = typeof msg.agent === 'string' ? msg.agent.trim() : '';
      if (!from) continue;
      const isCurrentStep = activeMessage !== null && msg === activeMessage;

      const directTargets = new Set();
      if (Array.isArray(msg.mentions)) {
        for (const rawTarget of msg.mentions) {
          const target = typeof rawTarget === 'string' ? rawTarget.trim() : '';
          if (!target || target === from || directTargets.has(target)) continue;
          directTargets.add(target);
        }
      }
      if (Array.isArray(msg.channelMentions)) {
        for (const rawCh of msg.channelMentions) {
          const ch = typeof rawCh === 'string' ? rawCh.trim() : '';
          const subs = ch ? channelSubscribers.get(ch) : null;
          if (!subs) continue;
          for (const target of subs) {
            if (target !== from) {
              directTargets.add(target);
            }
          }
        }
      }

      for (const target of directTargets) {
        const edge = getOrCreateEdge(from, target);
        edge.direct += 1;
        if (isCurrentStep) {
          edge.activeDirect = true;
        }
      }

      if (msg.all === true) {
        for (const candidate of allKnownNodes) {
          const target = candidate.name;
          if (target === from || directTargets.has(target)) continue;
          if (candidate.isRoleWorker) continue;
          // Skip killed members that had zero direct participation in the window
          if (
            candidate.status === 'killed' &&
            !spokenInWindow.has(target) &&
            !directMentionedInWindow.has(target)
          ) {
            continue;
          }
          const edge = getOrCreateEdge(from, target);
          edge.viaAll += 1;
          if (isCurrentStep) {
            edge.activeViaAll = true;
          }
        }
      }
    }
  }

  // Build visible edges according to expandAll flag
  const candidateEdges = [];
  for (const raw of edgeMap.values()) {
    if (expandAll) {
      const count = raw.direct + raw.viaAll;
      if (count <= 0) continue;
      candidateEdges.push({
        from: raw.from,
        to: raw.to,
        direct: raw.direct,
        viaAll: raw.viaAll,
        count,
        isAllOnly: raw.direct === 0 && raw.viaAll > 0,
        isActive: raw.activeDirect || raw.activeViaAll,
      });
    } else {
      if (raw.direct <= 0) continue;
      candidateEdges.push({
        from: raw.from,
        to: raw.to,
        direct: raw.direct,
        viaAll: raw.viaAll,
        count: raw.direct,
        isAllOnly: false,
        isActive: raw.activeDirect,
      });
    }
  }

  // Track nodes involved in active step / active edges
  const activeNodeNames = new Set();
  const activeTargetNames = new Set();
  if (activeMessage && typeof activeMessage.agent === 'string' && activeMessage.agent.trim()) {
    activeNodeNames.add(activeMessage.agent.trim());
  }
  for (const edge of candidateEdges) {
    if (edge.isActive) {
      activeNodeNames.add(edge.from);
      activeNodeNames.add(edge.to);
      activeTargetNames.add(edge.to);
    }
  }

  // Filter nodes
  const visibleNodes = [];
  const visibleNodeNames = new Set();
  for (const node of allKnownNodes) {
    const hasHistoricalPosts = useSnapshotEdges && Number(node.posts) > 0;
    const participated =
      spokenInWindow.has(node.name) ||
      directMentionedInWindow.has(node.name) ||
      hasHistoricalPosts;
    const isActiveNode = activeNodeNames.has(node.name);

    // Hide narrator/monitor role workers unless they actually participated or are active
    if (node.isRoleWorker && !participated && !isActiveNode) {
      continue;
    }

    if (hideInactive && node.status === 'killed' && !participated && !isActiveNode) {
      continue;
    }

    const enriched = {
      ...node,
      isActiveSender: Boolean(activeMessage && activeMessage.agent === node.name),
      isActiveTarget: activeTargetNames.has(node.name),
    };
    visibleNodes.push(enriched);
    visibleNodeNames.add(node.name);
  }

  // Ensure no dangling edges reference filtered-out nodes
  const visibleEdges = candidateEdges.filter(
    (e) => visibleNodeNames.has(e.from) && visibleNodeNames.has(e.to),
  );

  return {
    nodes: visibleNodes,
    edges: visibleEdges,
    activeSeq,
    activeMessage,
  };
}

/**
 * Compute deterministic circular/hub-and-spoke layout coordinates for Swarm graph nodes.
 * Places coordinator at the center (or top anchor for 2-3 nodes) and distributes peers evenly.
 */
export function computeCircularGraphLayout(nodes, { width = 340, height = 240 } = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];

  const safeW = Number.isFinite(width) && width > 40 ? width : 340;
  const safeH = Number.isFinite(height) && height > 40 ? height : 240;
  const padX = Math.min(54, Math.max(24, safeW * 0.16));
  const padY = Math.min(34, Math.max(20, safeH * 0.14));
  const cx = safeW / 2;
  const cy = safeH / 2;
  const rx = Math.max(16, cx - padX);
  const ry = Math.max(16, cy - padY);
  const round1 = (v) => Math.round(v * 10) / 10;

  if (nodes.length === 1) {
    return [{ ...nodes[0], x: round1(cx), y: round1(cy) }];
  }

  const coordIdx = nodes.findIndex(
    (n) => n && (n.role === 'coordinator' || n.name === 'coordinator'),
  );

  if (coordIdx >= 0) {
    const coordinator = nodes[coordIdx];
    const others = nodes.filter((_, idx) => idx !== coordIdx);

    if (others.length === 1) {
      return [
        { ...coordinator, x: round1(cx), y: round1(padY + ry * 0.25) },
        { ...others[0], x: round1(cx), y: round1(safeH - padY - ry * 0.25) },
      ];
    }

    if (others.length === 2) {
      return [
        { ...coordinator, x: round1(cx), y: round1(padY + ry * 0.2) },
        { ...others[0], x: round1(cx - rx * 0.72), y: round1(safeH - padY - ry * 0.2) },
        { ...others[1], x: round1(cx + rx * 0.72), y: round1(safeH - padY - ry * 0.2) },
      ];
    }

    const laidOut = [{ ...coordinator, x: round1(cx), y: round1(cy) }];
    const stepAngle = (Math.PI * 2) / others.length;
    for (let i = 0; i < others.length; i += 1) {
      const angle = -Math.PI / 2 + i * stepAngle;
      laidOut.push({
        ...others[i],
        x: round1(cx + rx * Math.cos(angle)),
        y: round1(cy + ry * Math.sin(angle)),
      });
    }
    return laidOut;
  }

  const stepAngle = (Math.PI * 2) / nodes.length;
  return nodes.map((node, i) => {
    const angle = -Math.PI / 2 + i * stepAngle;
    return {
      ...node,
      x: round1(cx + rx * Math.cos(angle)),
      y: round1(cy + ry * Math.sin(angle)),
    };
  });
}

function parseCssChannel(token, maxVal) {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return (pct / 100) * maxVal;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > maxVal) return null;
  return num;
}

function parseCssAlpha(token) {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return Math.min(1, Math.max(0, pct / 100));
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return Math.min(1, Math.max(0, num));
}

/**
 * Detect 'dark' or 'light' theme from a CSS color string
 * (#rgb, #rgba, #rrggbb, #rrggbbaa, rgb(...), rgba(...), color(srgb ...)).
 * Returns null if the color cannot be parsed or is fully transparent.
 */
export function detectThemeFromColor(colorStr) {
  if (typeof colorStr !== 'string') return null;
  const raw = colorStr.trim().toLowerCase();
  if (!raw) return null;

  let rNorm = null;
  let gNorm = null;
  let bNorm = null;

  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if (hex.length === 4 && parseInt(hex[3] + hex[3], 16) === 0) return null;
      rNorm = r / 255;
      gNorm = g / 255;
      bNorm = b / 255;
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (hex.length === 8 && parseInt(hex.slice(6, 8), 16) === 0) return null;
      rNorm = r / 255;
      gNorm = g / 255;
      bNorm = b / 255;
    } else {
      return null;
    }
  } else {
    const rgbMatch = raw.match(/^rgba?\(\s*([^)]+?)\s*\)$/);
    if (rgbMatch) {
      const inner = rgbMatch[1];
      let channels = [];
      let alphaStr = null;

      if (inner.includes(',')) {
        const parts = inner.split(',').map((s) => s.trim());
        if (parts.length !== 3 && parts.length !== 4) return null;
        channels = parts.slice(0, 3);
        if (parts.length === 4) alphaStr = parts[3];
      } else {
        const slashParts = inner.split('/');
        if (slashParts.length > 2) return null;
        channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
        if (channels.length !== 3) return null;
        if (slashParts.length === 2) {
          alphaStr = slashParts[1].trim();
          if (!alphaStr) return null;
        }
      }

      if (alphaStr !== null) {
        const alpha = parseCssAlpha(alphaStr);
        if (alpha === null || alpha <= 0) return null;
      }

      const r = parseCssChannel(channels[0], 255);
      const g = parseCssChannel(channels[1], 255);
      const b = parseCssChannel(channels[2], 255);
      if (r === null || g === null || b === null) return null;
      rNorm = r / 255;
      gNorm = g / 255;
      bNorm = b / 255;
    } else {
      const srgbMatch = raw.match(/^color\(\s*srgb\s+([^)]+?)\s*\)$/);
      if (!srgbMatch) return null;
      const slashParts = srgbMatch[1].split('/');
      if (slashParts.length > 2) return null;
      const channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      if (slashParts.length === 2) {
        const alpha = parseCssAlpha(slashParts[1].trim());
        if (alpha === null || alpha <= 0) return null;
      }
      const r = parseCssChannel(channels[0], 1);
      const g = parseCssChannel(channels[1], 1);
      const b = parseCssChannel(channels[2], 1);
      if (r === null || g === null || b === null) return null;
      rNorm = r;
      gNorm = g;
      bNorm = b;
    }
  }

  if (rNorm === null || gNorm === null || bNorm === null) return null;
  const luminance = 0.2126 * rNorm + 0.7152 * gNorm + 0.0722 * bNorm;
  return luminance < 0.5 ? 'dark' : 'light';
}

const SIDECAR_CSS_VAR_MAP = [
  ['--background', '--color-background-primary'],
  ['--card', '--color-background-secondary'],
  ['--muted', '--color-background-tertiary'],
  ['--foreground', '--color-text-primary'],
  ['--muted-foreground', '--color-text-secondary'],
  ['--border', '--color-border-primary'],
  ['--primary', '--color-ring-primary'],
  ['--font-family', '--font-sans'],
  ['--editor-font-family', '--font-mono'],
];

/**
 * Map Antigravity Sidecar host CSS variables (--background, --card, etc.)
 * to Lead Decision Inbox CSS custom properties (--color-*, --font-*).
 */
export function mapSidecarCssVariables(cssVars) {
  const mapped = {};
  if (!cssVars || typeof cssVars !== 'object' || Array.isArray(cssVars)) {
    return mapped;
  }

  for (const [srcKey, dstKey] of SIDECAR_CSS_VAR_MAP) {
    const raw = cssVars[srcKey];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) {
        mapped[dstKey] = trimmed;
      }
    }
  }

  if (!mapped['--color-text-secondary'] && typeof cssVars['--secondary-foreground'] === 'string') {
    const fallbackSecondary = cssVars['--secondary-foreground'].trim();
    if (fallbackSecondary) {
      mapped['--color-text-secondary'] = fallbackSecondary;
    }
  }

  return mapped;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
]);

/**
 * Return true only when `el` is an active text-editing control (textarea, contentEditable,
 * or text-like <input>). Returns false for checkboxes, radios, range sliders, selects, etc.
 */
export function isTextEditingTarget(el) {
  if (!el || typeof el !== 'object') return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const rawType =
      typeof el.type === 'string' && el.type.trim()
        ? el.type
        : typeof el.getAttribute === 'function'
          ? el.getAttribute('type') || 'text'
          : 'text';
    const inputType = String(rawType).trim().toLowerCase() || 'text';
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

/**
 * Format timestamp (epoch ms, Date, ISO 8601, or space-separated "YYYY-MM-DD HH:MM:SS")
 * for compact display ("HH:MM" if same day, else "MM-DD HH:MM").
 * Replaces the space separator with "T" so Safari/WebKit never produces Invalid Date.
 */
export function formatTime(input, now = new Date()) {
  if (input === null || input === undefined || input === '') return '';

  let d;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return '';
    d = new Date(input);
  } else if (input instanceof Date) {
    d = input;
  } else if (typeof input === 'string') {
    let s = input.trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
      s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
      s = s.replace(/\s+UTC$/i, 'Z');
      s = s.replace(/\s+([+-]\d{2}:?\d{2}|[Zz])$/, '$1');
    }
    d = new Date(s);
  } else {
    return '';
  }

  if (Number.isNaN(d.getTime())) return '';

  const refNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === refNow.getFullYear() &&
    d.getMonth() === refNow.getMonth() &&
    d.getDate() === refNow.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

/**
 * Compute dynamic Sidecar aux-pane tab title based on current inbox & Swarm status.
 * Returns null to restore the default tab title ("Lead 看板").
 */
export function computeDynamicTabTitle(state) {
  if (!state || typeof state !== 'object') return null;

  const { pendingItems } = partitionDecisions(state.items);
  if (pendingItems.length > 0) {
    return `Lead · ${pendingItems.length} 待拍板`;
  }

  const swarm = state.swarm;
  if (swarm && swarm.found === true) {
    let working = 0;
    let active = 0;
    if (swarm.counts && typeof swarm.counts === 'object') {
      working = Number(swarm.counts.working) || 0;
      active = Number(swarm.counts.active) || 0;
    } else if (Array.isArray(swarm.members)) {
      for (const m of swarm.members) {
        if (!m || isSwarmRoleWorker(m)) continue;
        if (m.status === 'working') working += 1;
        if (m.status !== 'killed') active += 1;
      }
    }
    if (state.activeTab === 'swarm' || working > 0) {
      return working > 0 ? `蜂群 · ${working} 运行中` : `蜂群 · ${active} 人`;
    }
  }

  if (state.active === true) {
    const runningTasks = (Array.isArray(state.tasks) ? state.tasks : []).filter(
      (t) => t && t.status === 'in_progress',
    ).length;
    const runningSubagents = (Array.isArray(state.subagents) ? state.subagents : []).filter(
      (s) => s && s.status === 'running',
    ).length;
    const runningTotal = runningTasks + runningSubagents;
    if (runningTotal > 0) {
      return `Lead · ${runningTotal} 运行中`;
    }
  }

  return null;
}

const GLOB_CHAR_RE = /[*?[\]{}]/;
const OTHER_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;
const EXTENSIONLESS_FILENAMES = new Set([
  'Makefile',
  'Dockerfile',
  'LICENSE',
  'README',
  'CHANGELOG',
  'Procfile',
  'Justfile',
  'Gemfile',
  'Rakefile',
  'Jenkinsfile',
]);

function normalizePathSegments(rawPath, { decode = false } = {}) {
  const parts = rawPath.split(/[\\/]+/);
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    if (decode) {
      try {
        stack.push(decodeURIComponent(part));
      } catch {
        stack.push(part);
      }
    } else {
      stack.push(part);
    }
  }
  return stack;
}

function stripLineLocationSuffix(raw) {
  let out = raw;
  // Strip #L10, #L10-L20, #L10-20, #10
  out = out.replace(/#L?\d+(?:-L?\d+)?$/i, '');
  // Strip :42 or :42:10 (while preserving Windows drive letter like C:\foo)
  out = out.replace(/(?<!^[a-zA-Z]):\d+(?::\d+)?$/, '');
  return out.trim();
}

/**
 * Parse a reference string into a `file://` URI suitable for `toggleAuxPane({ tabType: 'fileView', uri })`.
 * Supports absolute POSIX/Windows paths, existing `file://` URIs, and relative file paths resolved against `cwd`.
 * Strips `#L10-L20` / `:42` suffixes; rejects URLs, pure directories (ending with `/`), `.`/`..`, and glob patterns.
 */
export function parseFileUriForAuxPane(rawRef, cwd = null) {
  if (typeof rawRef !== 'string') return null;
  let ref = rawRef.trim();
  if (!ref || /[\r\n\0]/.test(ref)) return null;

  if (/^https?:\/\//i.test(ref)) return null;

  let fromFileUri = false;
  if (/^file:\/\//i.test(ref)) {
    fromFileUri = true;
    ref = ref.slice(7);
    if (ref.startsWith('localhost/')) {
      ref = ref.slice('localhost'.length);
    }
    // file:///C:/... -> C:/...
    if (/^\/[a-zA-Z]:[\\/]/.test(ref)) {
      ref = ref.slice(1);
    }
  } else if (OTHER_URI_SCHEME_RE.test(ref)) {
    return null;
  }

  ref = stripLineLocationSuffix(ref);
  if (!ref) return null;

  if (GLOB_CHAR_RE.test(ref)) return null;
  if (ref.endsWith('/') || ref.endsWith('\\')) return null;
  if (ref === '.' || ref === '..' || /(?:^|[\\/])\.\.?$/.test(ref)) return null;

  // Absolute Windows path
  if (WINDOWS_ABS_RE.test(ref)) {
    const drive = ref.slice(0, 2);
    const rest = ref.slice(2);
    const segments = normalizePathSegments(rest, { decode: fromFileUri });
    if (segments.length === 0) return null;
    return `file:///${drive}/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
  }

  // Absolute POSIX path
  if (ref.startsWith('/')) {
    const segments = normalizePathSegments(ref, { decode: fromFileUri });
    if (segments.length === 0) return null;
    return `file:///${segments.map((s) => encodeURIComponent(s)).join('/')}`;
  }

  if (fromFileUri) return null;

  // Reject bare prose without path separators or file extensions (e.g. "设计评审" or "RFC 123")
  if (!ref.includes('/') && !ref.includes('\\') && !ref.includes('.') && !EXTENSIONLESS_FILENAMES.has(ref)) {
    return null;
  }

  // Relative path requires a valid absolute cwd
  if (typeof cwd !== 'string') return null;
  const cleanCwd = cwd.trim();
  if (!cleanCwd || /[\r\n\0]/.test(cleanCwd)) return null;

  if (WINDOWS_ABS_RE.test(cleanCwd)) {
    const drive = cleanCwd.slice(0, 2);
    const combined = `${cleanCwd.slice(2)}/${ref}`;
    const segments = normalizePathSegments(combined);
    if (segments.length === 0) return null;
    return `file:///${drive}/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
  }

  if (cleanCwd.startsWith('/')) {
    const combined = `${cleanCwd}/${ref}`;
    const segments = normalizePathSegments(combined);
    if (segments.length === 0) return null;
    return `file:///${segments.map((s) => encodeURIComponent(s)).join('/')}`;
  }

  return null;
}
