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

function resetSessionData(state) {
  state.items = [];
  state.tasks = [];
  state.subagents = [];
  state.steps = [];
  state.active = null;
  state.effort = null;
  state.goal = null;
  state.goalSource = null;
  state.currentFocus = null;
  state.hydratedMeta = false;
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
    goal: null,
    goalSource: null,
    currentFocus: null,
    items: [],
    tasks: [],
    subagents: [],
    steps: [],
    activeSessions: [],
    autoRefresh: true,
    userSelectedTab: false,
    lastSyncAt: null,
    activeTab: 'pending', // 'pending' | 'resolved' | 'tasks'
    highlightedId: null,
    drafts: new Map(), // id -> { single: string, multi: Set<string>, text: string }
    busyIds: new Set(),
    cardErrors: new Map(), // id -> string
    confirmClearIds: new Set(), // decision IDs awaiting second click to clear
    toast: null, // { type: 'info'|'success'|'warning'|'danger', text: string }
    globalError: null,
    hydratedMeta: false,
  };
}

/**
 * Clear per-session ephemeral UI state (drafts, card errors, highlight, busy & clear-confirm sets).
 */
export function resetSessionScopedState(state) {
  if (!state || typeof state !== 'object') return state;
  state.drafts?.clear?.();
  state.cardErrors?.clear?.();
  state.busyIds?.clear?.();
  state.confirmClearIds?.clear?.();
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
      goal: state.goal ?? null,
      goalSource: state.goalSource ?? null,
      currentFocus: state.currentFocus ?? null,
      items: Array.isArray(state.items) ? state.items : [],
      tasks: Array.isArray(state.tasks) ? state.tasks : [],
      subagents: Array.isArray(state.subagents) ? state.subagents : [],
      steps: Array.isArray(state.steps) ? state.steps : [],
      activeSessions: Array.isArray(state.activeSessions) ? state.activeSessions : [],
    }),
  );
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
