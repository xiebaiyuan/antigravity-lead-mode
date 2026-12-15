import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  applyConversationInput,
  applyStructuredPayloadState,
  buildActionToolArgs,
  buildRefreshToolArgs,
  computeDataSignature,
  createInitialState,
  formatReceiptAnswer,
  formatShortConversationId,
  getDraftAnswer,
  getOrCreateDraft,
  partitionDecisions,
  resolveEffectiveKind,
  sortSubagentsForDisplay,
  sortTasksForDisplay,
} from './inbox-state.mjs';

const KIND_LABELS = {
  single: '单选',
  multi: '多选',
  freeform: '自由输入',
};

const GOAL_SOURCE_LABELS = {
  session: '目标',
  anchor: '锚点',
  transcript: '首条需求',
};

const TASK_STATUS_META = {
  in_progress: { label: '进行中', cls: 'badge-running', pulsing: true },
  pending: { label: '待开始', cls: 'badge-neutral', pulsing: false },
  blocked: { label: '已阻塞', cls: 'badge-danger', pulsing: false },
  completed: { label: '已完成', cls: 'badge-active', pulsing: false },
};

const SUBAGENT_STATUS_META = {
  running: { label: '运行中', cls: 'badge-running', pulsing: true },
  reported: { label: '已汇报', cls: 'badge-active', pulsing: false },
  idle: { label: '空闲', cls: 'badge-neutral', pulsing: false },
};

const STEP_STATUS_META = {
  done: { symbol: '✓', label: '已完成', cls: 'step-done', pulsing: false },
  in_progress: { symbol: '▶', label: '进行中', cls: 'step-in-progress', pulsing: true },
  pending: { symbol: '○', label: '待开始', cls: 'step-pending', pulsing: false },
  failed: { symbol: '✗', label: '失败', cls: 'step-failed', pulsing: false },
  skipped: { symbol: '–', label: '已跳过', cls: 'step-skipped', pulsing: false },
};

const TASK_PRIORITY_LABELS = {
  main: '主线',
  support: '支撑',
  side: '支线',
};

const TOAST_DURATION_MS = 4200;
const CLEAR_CONFIRM_TIMEOUT_MS = 5000;
const AUTO_REFRESH_INTERVAL_MS = 5000;

const state = createInitialState();

let toastTimer = null;
let autoRefreshTimer = null;
let visibilityListenerBound = false;
let silentSyncInFlight = false;
let refreshRequestSeq = 0;
let mainHost = null;
let toastHost = null;

const confirmClearTimers = new Map(); // decisionId -> timeoutId
const confirmClearUpdaters = new Map(); // decisionId -> () => void

const app = new App(
  { name: 'lead-decision-inbox', version: '1.0.0' },
  {},
  { autoResize: true },
);

function hasMessageCapability() {
  return Boolean(app.getHostCapabilities()?.message);
}

function hasServerToolsCapability() {
  if (!state.connected) return false;
  const caps = app.getHostCapabilities();
  if (!caps) return false;
  return caps.serverTools !== undefined ? Boolean(caps.serverTools) : true;
}

const hostStyles = {
  applyDocumentTheme,
  applyHostStyleVariables,
};

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.theme) {
    hostStyles.applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    hostStyles.applyHostStyleVariables(ctx.styles.variables);
  }
}

function ensureHosts() {
  const root = document.getElementById('app');
  if (!root) return false;
  if (mainHost && toastHost && mainHost.isConnected && toastHost.isConnected) {
    return true;
  }
  mainHost = el('div', { className: 'main-host' });
  toastHost = el('div', {
    className: 'toast-host',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });
  root.replaceChildren(mainHost, toastHost);
  return true;
}

function renderToast() {
  if (!ensureHosts()) return;
  if (!state.toast) {
    toastHost.replaceChildren();
    return;
  }
  const cls = `banner toast-banner banner-${state.toast.type || 'info'}`;
  const banner = el('div', { className: cls, role: 'status' }, [
    el('span', { className: 'toast-text', textContent: state.toast.text }),
    el('button', {
      type: 'button',
      className: 'toast-close',
      'aria-label': '关闭提示',
      textContent: '×',
      onClick: () => clearToast(),
    }),
  ]);
  toastHost.replaceChildren(banner);
}

function clearToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (state.toast !== null) {
    state.toast = null;
    renderToast();
  }
}

function showToast(text, type = 'info') {
  state.toast = { text, type };
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  renderToast();
  toastTimer = setTimeout(() => {
    state.toast = null;
    toastTimer = null;
    renderToast();
  }, TOAST_DURATION_MS);
}

function syncConfirmClearTimers() {
  for (const [id, timer] of confirmClearTimers.entries()) {
    if (!state.confirmClearIds.has(id)) {
      clearTimeout(timer);
      confirmClearTimers.delete(id);
    }
  }
}

function armClearConfirm(id) {
  if (state.busyIds.has(id)) return;
  state.confirmClearIds.add(id);

  const existing = confirmClearTimers.get(id);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    confirmClearTimers.delete(id);
    if (state.confirmClearIds.delete(id)) {
      const updater = confirmClearUpdaters.get(id);
      if (updater) updater();
    }
  }, CLEAR_CONFIRM_TIMEOUT_MS);
  confirmClearTimers.set(id, timer);

  const updater = confirmClearUpdaters.get(id);
  if (updater) updater();
}

function cancelClearConfirm(id, updateDom = true) {
  const existing = confirmClearTimers.get(id);
  if (existing) {
    clearTimeout(existing);
    confirmClearTimers.delete(id);
  }
  state.confirmClearIds.delete(id);
  if (updateDom) {
    const updater = confirmClearUpdaters.get(id);
    if (updater) updater();
  }
}

function extractResultError(result, fallback = '操作失败') {
  if (!result) return fallback;
  if (Array.isArray(result.content)) {
    const textPart = result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
    if (textPart?.text) return textPart.text;
  }
  if (typeof result.message === 'string' && result.message) return result.message;
  return fallback;
}

function applyStructuredPayload(payload) {
  applyStructuredPayloadState(state, payload);
  syncConfirmClearTimers();
}

function formatTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

function isUserEditingControl() {
  const activeEl = document.activeElement;
  if (!activeEl || typeof activeEl.tagName !== 'string') return false;
  const tag = activeEl.tagName.toUpperCase();
  return tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT';
}

async function silentSyncFromServer() {
  if (!state.connected || !state.autoRefresh || state.active !== true) return;
  if (document.hidden || state.refreshing || silentSyncInFlight) return;
  if (!hasServerToolsCapability()) return;
  if (isUserEditingControl()) return;

  silentSyncInFlight = true;
  const reqSeq = refreshRequestSeq;
  const targetConvId = state.conversationId;
  const beforeSig = computeDataSignature(state);

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_list',
      arguments: buildRefreshToolArgs(state),
    });

    if (reqSeq !== refreshRequestSeq) return;
    if (state.conversationId !== targetConvId) return;
    if (isUserEditingControl()) return;

    if (!result?.isError && result?.structuredContent) {
      applyStructuredPayload(result.structuredContent);
      const afterSig = computeDataSignature(state);
      if (afterSig !== beforeSig) {
        render();
      }
    }
  } catch {
    // Silent background sync ignores transient errors to avoid disrupting active work.
  } finally {
    silentSyncInFlight = false;
  }
}

function startAutoRefreshLoop() {
  if (!autoRefreshTimer) {
    autoRefreshTimer = setInterval(() => {
      silentSyncFromServer();
    }, AUTO_REFRESH_INTERVAL_MS);
  }
  if (!visibilityListenerBound) {
    visibilityListenerBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.autoRefresh && state.active === true) {
        silentSyncFromServer();
      }
    });
  }
}

async function switchActiveSession(targetConvId) {
  if (typeof targetConvId !== 'string' || !targetConvId.trim()) return;
  const nextId = targetConvId.trim();
  if (nextId === state.conversationId) return;

  applyConversationInput(state, nextId);
  syncConfirmClearTimers();
  await refreshFromServer({ silent: false, conversationId: nextId });
}

async function refreshFromServer({
  silent = false,
  forceLatest = false,
  conversationId = null,
} = {}) {
  if (!hasServerToolsCapability()) {
    if (!silent) {
      showToast('当前宿主未开放 serverTools 能力，无法主动刷新。', 'warning');
    }
    return;
  }
  if (state.refreshing) return;

  const reqSeq = ++refreshRequestSeq;
  state.refreshing = true;
  if (!silent) {
    state.globalError = null;
  }
  render();

  const explicitConvId =
    typeof conversationId === 'string' && conversationId.trim()
      ? conversationId.trim()
      : null;
  const toolArgs = explicitConvId
    ? { conversation_id: explicitConvId }
    : buildRefreshToolArgs(state, { forceLatest });

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_list',
      arguments: toolArgs,
    });
    if (reqSeq !== refreshRequestSeq) return;

    if (result?.isError) {
      if (!silent) {
        state.globalError = extractResultError(result, '刷新决策箱失败');
      }
    } else if (result?.structuredContent) {
      applyStructuredPayload(result.structuredContent);
      if (!silent) {
        showToast(
          explicitConvId
            ? '已切换活跃会话并同步最新状态。'
            : '已同步最新决策箱与任务板状态。',
          'info',
        );
      }
    }
  } catch (err) {
    if (reqSeq !== refreshRequestSeq) return;
    if (!silent) {
      state.globalError = `刷新失败：${err instanceof Error ? err.message : String(err)}`;
    }
  } finally {
    if (reqSeq === refreshRequestSeq) {
      state.refreshing = false;
      state.loading = false;
      render();
    }
  }
}

async function handleSubmitDecision(item) {
  if (state.busyIds.has(item.id)) return;
  const answerPayload = getDraftAnswer(state, item);
  if (!answerPayload) {
    state.cardErrors.set(item.id, '请先选择选项或填写拍板内容。');
    render();
    return;
  }
  if (!hasServerToolsCapability()) {
    state.cardErrors.set(item.id, '当前宿主不支持调用服务端工具（serverTools）。');
    render();
    return;
  }

  cancelClearConfirm(item.id, false);
  state.busyIds.add(item.id);
  state.cardErrors.delete(item.id);
  render();

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_answer',
      arguments: buildActionToolArgs(state, {
        id: item.id,
        answer: answerPayload,
      }),
    });

    if (result?.isError) {
      state.cardErrors.set(item.id, extractResultError(result, '提交拍板失败'));
      return;
    }

    const sc = result?.structuredContent;
    const resolvedItem = sc?.item || null;
    if (sc) {
      applyStructuredPayload(sc);
    }
    state.drafts.delete(item.id);
    if (state.highlightedId === item.id) {
      state.highlightedId = null;
    }

    const answerDisplay = formatReceiptAnswer(item, resolvedItem, answerPayload);
    if (hasMessageCapability()) {
      const receiptText = `[决策回执 ${item.id}] ${item.title}\n用户拍板：${answerDisplay}`;
      try {
        const msgRes = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: receiptText }],
        });
        if (msgRes?.isError) {
          showToast(`已保存拍板（${item.id}），但回执发送被宿主拒绝，请在对话中告知 Lead。`, 'warning');
        } else {
          showToast(`已拍板并通知 Lead（${item.id}）。`, 'success');
        }
      } catch {
        showToast(`已保存拍板（${item.id}），回执发送未完成，请在对话中确认。`, 'warning');
      }
    } else {
      showToast(`已保存拍板结果（${item.id}），当前视图无对话通道，无需发消息。`, 'success');
    }
  } catch (err) {
    state.cardErrors.set(
      item.id,
      `提交失败：${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    state.busyIds.delete(item.id);
    render();
  }
}

async function handleClearDecision(item) {
  if (state.busyIds.has(item.id)) return;
  if (!hasServerToolsCapability()) {
    state.cardErrors.set(item.id, '当前宿主不支持调用服务端工具（serverTools）。');
    render();
    return;
  }

  cancelClearConfirm(item.id, false);
  state.busyIds.add(item.id);
  state.cardErrors.delete(item.id);
  render();

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_clear',
      arguments: buildActionToolArgs(state, {
        id: item.id,
        reason: '由决策箱面板清理',
      }),
    });

    if (result?.isError) {
      state.cardErrors.set(item.id, extractResultError(result, '清理决策项失败'));
      return;
    }

    if (result?.structuredContent) {
      applyStructuredPayload(result.structuredContent);
    }
    state.drafts.delete(item.id);
    if (state.highlightedId === item.id) {
      state.highlightedId = null;
    }
    showToast(`已清理决策项 ${item.id}。`, 'info');
  } catch (err) {
    state.cardErrors.set(
      item.id,
      `清理失败：${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    state.busyIds.delete(item.id);
    render();
  }
}

/* DOM Helpers */
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') {
      node.className = v;
    } else if (k === 'textContent') {
      node.textContent = v;
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'disabled' || k === 'checked') {
      node[k] = Boolean(v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string') {
      node.appendChild(document.createTextNode(child));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function createRefreshIcon(spinning) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('class', spinning ? 'icon spinning' : 'icon');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.42-3.68M13.5 2.5v2.8h-2.8');
  svg.appendChild(path);
  return svg;
}

function createEmptyRefreshButton() {
  if (!hasServerToolsCapability()) return null;
  const label = state.refreshing
    ? '刷新中…'
    : state.active === false
      ? '刷新并定位最新会话'
      : '刷新最新状态';
  return el(
    'button',
    {
      type: 'button',
      className: 'btn btn-compact empty-refresh-btn',
      disabled: state.refreshing,
      title:
        state.active === false
          ? '当前会话未激活，点击自动定位最新活跃 Lead 会话'
          : '重新拉取当前会话最新数据',
      onClick: () => refreshFromServer({ silent: false }),
    },
    [createRefreshIcon(state.refreshing), label],
  );
}

function renderTopbar(pendingCount) {
  const left = el('div', { className: 'topbar-left' }, [
    el('span', { className: 'app-title', textContent: 'Lead 决策箱' }),
  ]);

  if (state.active === true) {
    left.appendChild(
      el('span', { className: 'badge badge-active' }, [
        el('span', { className: 'badge-dot' }),
        'Lead 已激活',
      ]),
    );
  } else if (state.active === false) {
    left.appendChild(
      el('span', { className: 'badge badge-inactive' }, [
        el('span', { className: 'badge-dot' }),
        '未激活',
      ]),
    );
  } else {
    left.appendChild(
      el('span', { className: 'badge badge-neutral' }, [
        el('span', { className: 'badge-dot' }),
        state.loading ? '连接中' : '状态未知',
      ]),
    );
  }

  const sessions = Array.isArray(state.activeSessions)
    ? state.activeSessions.filter((s) => s && typeof s.conversationId === 'string' && s.conversationId.trim())
    : [];
  const shortConvId = formatShortConversationId(state.conversationId, 8);

  if (sessions.length > 1) {
    const hasCurrentInSessions = sessions.some((s) => s.conversationId === state.conversationId);
    const select = el('select', {
      className: 'session-select',
      'aria-label': '切换活跃 Lead 会话',
      title: '切换活跃 Lead 会话',
      disabled: state.refreshing || !hasServerToolsCapability(),
    });

    if (!hasCurrentInSessions) {
      const placeholderLabel = shortConvId
        ? `#${shortConvId} · 当前会话`
        : `选择活跃会话 (${sessions.length})`;
      select.appendChild(
        el('option', {
          value: '',
          disabled: true,
          textContent: placeholderLabel,
        }),
      );
    }

    for (const sess of sessions) {
      const sessShortId = formatShortConversationId(sess.conversationId, 8) || sess.conversationId;
      const effLabel = sess.effort || 'default';
      select.appendChild(
        el('option', {
          value: sess.conversationId,
          title: sess.goal ? `${sess.conversationId} · ${sess.goal}` : sess.conversationId,
          textContent: `#${sessShortId} · ${effLabel}`,
        }),
      );
    }

    select.value = hasCurrentInSessions ? state.conversationId : '';
    select.addEventListener('change', () => {
      if (select.value) {
        switchActiveSession(select.value);
      }
    });
    left.appendChild(select);
  } else {
    if (shortConvId) {
      left.appendChild(
        el('span', {
          className: 'badge badge-conv',
          title: `会话 ID: ${state.conversationId}`,
          textContent: `#${shortConvId}`,
        }),
      );
    }

    if (state.effort) {
      left.appendChild(
        el('span', {
          className: 'badge badge-effort',
          title: `effort: ${state.effort}`,
          textContent: `effort: ${state.effort}`,
        }),
      );
    }
  }

  left.appendChild(
    el('span', {
      className: pendingCount > 0 ? 'badge badge-pending-alert' : 'badge badge-neutral',
      textContent: pendingCount > 0 ? `${pendingCount} 项待拍板` : '0 项待决',
    }),
  );

  const lastSyncLabel = formatTime(state.lastSyncAt);
  const autoSyncBtn = el(
    'button',
    {
      type: 'button',
      className: `btn btn-compact auto-sync-btn${state.autoRefresh ? ' is-on' : ' is-off'}`,
      'aria-pressed': state.autoRefresh ? 'true' : 'false',
      title: state.autoRefresh
        ? `已开启 5 秒静默自动同步${lastSyncLabel ? `（上次同步 ${lastSyncLabel}）` : ''}，点击暂停`
        : '已暂停自动同步，点击恢复 5 秒静默自动同步',
      onClick: () => {
        state.autoRefresh = !state.autoRefresh;
        render();
        if (state.autoRefresh) {
          silentSyncFromServer();
        }
      },
    },
    [
      el('span', { className: 'sync-dot', 'aria-hidden': 'true' }),
      state.autoRefresh ? '自动' : '暂停',
    ],
  );

  const refreshBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-compact',
      disabled: state.refreshing || !hasServerToolsCapability(),
      title:
        state.active === false
          ? '当前会话未激活，点击将自动定位最新活跃 Lead 会话并刷新'
          : '从服务端重新拉取最新决策与任务状态',
      onClick: () => refreshFromServer({ silent: false }),
    },
    [
      createRefreshIcon(state.refreshing),
      state.refreshing ? '刷新中' : '刷新',
    ],
  );

  return el('header', { className: 'topbar' }, [
    left,
    el('div', { className: 'topbar-right' }, [autoSyncBtn, refreshBtn]),
  ]);
}

function renderOverviewCard(tasks, subagents, steps) {
  const stepList = Array.isArray(steps) ? steps : [];
  const runningTasks = tasks.filter((t) => t && t.status === 'in_progress');
  const runningSubagents = subagents.filter((s) => s && s.status === 'running');
  const runningSteps = stepList.filter((s) => s && s.status === 'in_progress');
  const doneStepsCount = stepList.filter((s) => s && s.status === 'done').length;
  const failedStepsCount = stepList.filter((s) => s && s.status === 'failed').length;

  const shouldShow =
    state.active === true ||
    Boolean(state.goal) ||
    Boolean(state.currentFocus) ||
    runningTasks.length > 0 ||
    runningSubagents.length > 0 ||
    stepList.length > 0;
  if (!shouldShow) return null;

  const rows = [];

  // Goal row
  if (state.goal) {
    const goalLabel = GOAL_SOURCE_LABELS[state.goalSource] || '目标';
    rows.push(
      el('div', { className: 'overview-row overview-goal-row' }, [
        el('span', { className: 'overview-label', textContent: goalLabel }),
        el('span', { className: 'overview-goal-text', textContent: state.goal }),
      ]),
    );
  } else if (state.active === true) {
    const effortHint = state.effort || '<effort>';
    rows.push(
      el('div', { className: 'overview-row overview-goal-row' }, [
        el('span', { className: 'overview-label', textContent: '目标' }),
        el('span', {
          className: 'overview-goal-empty',
          textContent: `未设置目标（激活时可传 goal 或写 .scratch/${effortHint}/anchor.md）`,
        }),
      ]),
    );
  }

  // Current focus row
  if (state.currentFocus) {
    rows.push(
      el('div', { className: 'overview-row overview-focus-row' }, [
        el('span', { className: 'overview-label overview-label-focus', textContent: '焦点：' }),
        el('span', { className: 'overview-focus-text', textContent: state.currentFocus }),
      ]),
    );
  }

  // Running activity strip
  const jumpToTasksTab = () => {
    state.activeTab = 'tasks';
    state.userSelectedTab = true;
    render();
  };

  const hasActivityStrip =
    runningTasks.length > 0 || runningSubagents.length > 0 || stepList.length > 0;

  if (hasActivityStrip) {
    const chips = [];

    for (const task of runningTasks) {
      const taskText = task.subject ? `▶ ${task.id || 'task'} ${task.subject}` : `▶ ${task.id || 'task'}`;
      const fullTitle = [
        task.id || 'task',
        task.subject || '',
        task.owner ? `(@${task.owner})` : '',
      ]
        .filter(Boolean)
        .join(' ');
      chips.push(
        el(
          'button',
          {
            type: 'button',
            className: 'activity-chip activity-chip-task',
            title: `${fullTitle}（点击查看任务与成员）`,
            onClick: jumpToTasksTab,
          },
          [
            el('span', { className: 'pulse-dot', 'aria-hidden': 'true' }),
            el('span', { className: 'activity-chip-text', textContent: taskText }),
          ],
        ),
      );
    }

    for (const sub of runningSubagents) {
      const roleName = sub.role || sub.typeName || '子代理';
      const titleParts = [roleName];
      if (sub.lastSummary) titleParts.push(sub.lastSummary);
      chips.push(
        el(
          'button',
          {
            type: 'button',
            className: 'activity-chip activity-chip-subagent',
            title: `${titleParts.join(' · ')}（点击查看任务与成员）`,
            onClick: jumpToTasksTab,
          },
          [
            el('span', { className: 'pulse-dot pulse-dot-subagent', 'aria-hidden': 'true' }),
            el('span', { className: 'activity-chip-text', textContent: roleName }),
          ],
        ),
      );
    }

    for (const step of runningSteps) {
      const stepTitle =
        typeof step.title === 'string' && step.title.trim() ? step.title.trim() : '进行中步骤';
      chips.push(
        el(
          'button',
          {
            type: 'button',
            className: 'activity-chip activity-chip-step',
            title: `${stepTitle}（点击查看任务与成员）`,
            onClick: jumpToTasksTab,
          },
          [
            el('span', { className: 'pulse-dot', 'aria-hidden': 'true' }),
            el('span', { className: 'activity-chip-text', textContent: `▶ ${stepTitle}` }),
          ],
        ),
      );
    }

    if (stepList.length > 0) {
      const allDone = doneStepsCount === stepList.length;
      const progressText = allDone
        ? `✓ 步骤 ${doneStepsCount}/${stepList.length}`
        : failedStepsCount > 0
          ? `步骤 ${doneStepsCount}/${stepList.length} · ${failedStepsCount} 失败`
          : `步骤 ${doneStepsCount}/${stepList.length}`;
      const progressCls = allDone
        ? 'activity-chip activity-chip-step-progress is-done'
        : failedStepsCount > 0
          ? 'activity-chip activity-chip-step-progress is-failed'
          : 'activity-chip activity-chip-step-progress';
      chips.push(
        el(
          'button',
          {
            type: 'button',
            className: progressCls,
            title: `执行步骤进度 ${doneStepsCount}/${stepList.length}（点击查看任务与成员）`,
            onClick: jumpToTasksTab,
          },
          [el('span', { className: 'activity-chip-text', textContent: progressText })],
        ),
      );
    }

    rows.push(el('div', { className: 'activity-strip', 'aria-label': '正在执行速览' }, chips));
  }

  if (runningTasks.length === 0 && runningSubagents.length === 0 && runningSteps.length === 0) {
    const reportedCount = subagents.filter((s) => s && s.status === 'reported').length;
    const idleCount = subagents.filter((s) => s && s.status === 'idle').length;
    const completedTasksCount = tasks.filter((t) => t && t.status === 'completed').length;

    if (reportedCount > 0 || idleCount > 0 || completedTasksCount > 0) {
      const parts = [];
      if (reportedCount > 0) parts.push(`${reportedCount} 名成员已汇报`);
      if (idleCount > 0) parts.push(`${idleCount} 名成员空闲`);
      if (completedTasksCount > 0) parts.push(`${completedTasksCount} 项任务已完成`);
      parts.push('0 项进行中');

      rows.push(
        el('div', { className: 'overview-idle-summary', textContent: parts.join(' · ') }),
      );
    }
  }

  return el('section', { className: 'overview-card', 'aria-label': '当前目标与运行概览' }, rows);
}

function renderTabs(pendingCount, resolvedCount, taskCount, subagentCount, stepCount, hasRunning) {
  const tasksTabCount = taskCount + subagentCount + (taskCount === 0 ? stepCount : 0);
  const defs = [
    { id: 'pending', label: '待决策', count: pendingCount, alert: pendingCount > 0, running: false },
    { id: 'resolved', label: '已处理', count: resolvedCount, alert: false, running: false },
    {
      id: 'tasks',
      label: '任务与成员',
      count: tasksTabCount,
      alert: false,
      running: hasRunning,
    },
  ];

  return el(
    'nav',
    { className: 'tabs', role: 'tablist', 'aria-label': '决策箱视图切换' },
    defs.map((tab) =>
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': state.activeTab === tab.id ? 'true' : 'false',
          className: `tab-btn${state.activeTab === tab.id ? ' is-active' : ''}`,
          onClick: () => {
            state.activeTab = tab.id;
            state.userSelectedTab = true;
            render();
          },
        },
        [
          tab.label,
          el('span', {
            className: `tab-count${tab.alert ? ' has-pending' : ''}${tab.running ? ' is-running' : ''}`,
            textContent: String(tab.count),
          }),
        ],
      ),
    ),
  );
}

function renderPendingCard(item) {
  const kind = resolveEffectiveKind(item);
  const draft = getOrCreateDraft(state, item.id);
  const busy = state.busyIds.has(item.id);
  const errMsg = state.cardErrors.get(item.id);
  const canMsg = hasMessageCapability();
  const canSubmit = !busy && Boolean(getDraftAnswer(state, item));

  const card = el('article', {
    className: `card${state.highlightedId === item.id ? ' is-highlighted' : ''}`,
    'data-decision-id': item.id,
  });

  // Meta row
  const metaLeft = el('div', { className: 'card-meta-left' }, [
    el('span', { className: 'id-chip', textContent: item.id }),
    el('span', { className: 'badge badge-info', textContent: KIND_LABELS[kind] || kind }),
  ]);

  const timeText = formatTime(item.createdAt || item.updatedAt);
  const metaRow = el('div', { className: 'card-meta' }, [
    metaLeft,
    timeText ? el('span', { className: 'meta-time', textContent: timeText }) : null,
  ]);
  card.appendChild(metaRow);

  // Title & question
  card.appendChild(el('h3', { className: 'card-title', textContent: item.title || item.id }));
  if (item.question && item.question !== item.title) {
    card.appendChild(el('p', { className: 'card-question', textContent: item.question }));
  }

  // Reference
  if (item.reference) {
    card.appendChild(
      el('div', {
        className: 'ref-chip',
        title: item.reference,
        textContent: `关联：${item.reference}`,
      }),
    );
  }

  // Submit button ref so input handlers can toggle disabled state without re-rendering DOM
  const submitBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    disabled: !canSubmit,
    textContent: busy
      ? '提交中…'
      : canMsg
        ? '拍板并通知 Lead'
        : '拍板保存',
    onClick: () => handleSubmitDecision(item),
  });

  const syncSubmitState = () => {
    submitBtn.disabled = state.busyIds.has(item.id) || !getDraftAnswer(state, item);
  };

  // Interactive controls
  if (kind === 'single' || kind === 'multi') {
    const optionList = el('div', { className: 'option-list' });
    const options = Array.isArray(item.options) ? item.options : [];

    options.forEach((opt) => {
      const key = String(opt.key ?? '');
      const labelText = String(opt.label ?? key);
      const isSelected =
        kind === 'single' ? draft.single === key : draft.multi.has(key);

      const input = el('input', {
        type: kind === 'single' ? 'radio' : 'checkbox',
        className: 'option-input',
        name: `dec-${item.id}`,
        value: key,
        checked: isSelected,
        disabled: busy,
      });

      const row = el(
        'label',
        { className: `option-row${isSelected ? ' is-selected' : ''}` },
        [
          input,
          el('span', { className: 'option-body' }, [
            el('span', { className: 'option-key', textContent: key }),
            el('span', { className: 'option-label', textContent: labelText }),
            opt.recommended === true
              ? el('span', { className: 'badge badge-rec', textContent: '推荐' })
              : null,
          ]),
        ],
      );

      input.addEventListener('change', () => {
        if (kind === 'single') {
          draft.single = key;
          optionList.querySelectorAll('.option-row').forEach((r) => {
            r.classList.toggle('is-selected', r === row);
          });
        } else {
          if (input.checked) {
            draft.multi.add(key);
          } else {
            draft.multi.delete(key);
          }
          row.classList.toggle('is-selected', input.checked);
        }
        state.cardErrors.delete(item.id);
        syncSubmitState();
      });

      optionList.appendChild(row);
    });

    card.appendChild(optionList);
  } else {
    const textarea = el('textarea', {
      className: 'freeform-input',
      placeholder: '输入你的拍板结论、方案偏好或补充约束…（Cmd/Ctrl + Enter 提交）',
      disabled: busy,
    });
    textarea.value = draft.text || '';
    textarea.addEventListener('input', () => {
      draft.text = textarea.value;
      state.cardErrors.delete(item.id);
      syncSubmitState();
    });
    textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitBtn.disabled) {
        e.preventDefault();
        handleSubmitDecision(item);
      }
    });
    card.appendChild(textarea);
  }

  if (errMsg) {
    card.appendChild(el('div', { className: 'card-error', textContent: errMsg }));
  }

  // Two-step clear confirmation group updated locally without triggering full render()
  const clearGroup = el('span', { className: 'clear-confirm-group' });
  const renderClearControls = () => {
    const isBusy = state.busyIds.has(item.id);
    const isConfirming = state.confirmClearIds.has(item.id);

    if (isConfirming) {
      const confirmBtn = el('button', {
        type: 'button',
        className: 'btn btn-danger',
        disabled: isBusy,
        textContent: isBusy ? '清理中…' : '确认清理？',
        onClick: () => {
          cancelClearConfirm(item.id, false);
          handleClearDecision(item);
        },
      });
      const cancelBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-compact',
        disabled: isBusy,
        textContent: '取消',
        onClick: () => cancelClearConfirm(item.id, true),
      });
      clearGroup.replaceChildren(confirmBtn, cancelBtn);
    } else {
      const clearBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost',
        disabled: isBusy,
        textContent: '跳过 / 清理',
        onClick: () => armClearConfirm(item.id),
      });
      clearGroup.replaceChildren(clearBtn);
    }
  };
  confirmClearUpdaters.set(item.id, renderClearControls);
  renderClearControls();

  const hintText = canMsg
    ? '拍板后将自动落盘并回执至当前对话'
    : '全局视图模式：拍板后直接落盘保存';

  card.appendChild(
    el('div', { className: 'card-actions' }, [
      el('div', { className: 'card-actions-left' }, [submitBtn, clearGroup]),
      el('span', { className: 'card-hint', textContent: hintText }),
    ]),
  );

  return card;
}

function renderResolvedCard(item) {
  const isAnswered = item.status === 'answered';
  const card = el('article', { className: 'card' });

  const timeText = formatTime(item.updatedAt || item.createdAt);
  card.appendChild(
    el('div', { className: 'card-meta' }, [
      el('div', { className: 'card-meta-left' }, [
        el('span', { className: 'id-chip', textContent: item.id }),
        el('span', {
          className: isAnswered ? 'badge badge-active' : 'badge badge-neutral',
          textContent: isAnswered ? '已拍板' : '已清理',
        }),
      ]),
      timeText ? el('span', { className: 'meta-time', textContent: timeText }) : null,
    ]),
  );

  card.appendChild(el('h3', { className: 'card-title', textContent: item.title || item.id }));
  if (item.question && item.question !== item.title) {
    card.appendChild(el('p', { className: 'card-question', textContent: item.question }));
  }

  if (isAnswered) {
    const display =
      item.answerLabel && item.answerLabel !== item.answer
        ? `${item.answer}（${item.answerLabel}）`
        : String(item.answer ?? '');
    card.appendChild(
      el('div', { className: 'resolved-box' }, [
        el('span', { className: 'resolved-label', textContent: '拍板结论' }),
        el('span', { className: 'resolved-value', textContent: display || '（空）' }),
      ]),
    );
  } else {
    card.appendChild(
      el('div', { className: 'resolved-box' }, [
        el('span', { className: 'resolved-label', textContent: '清理说明' }),
        el('span', { className: 'resolved-value', textContent: item.clearReason || '已清理' }),
      ]),
    );
  }

  return card;
}

function renderPendingTab(pendingItems) {
  if (state.loading && !state.hasData) {
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '正在加载决策箱…' }),
      el('p', { className: 'empty-desc', textContent: '等待宿主传入初始数据或完成握手同步。' }),
    ]);
  }

  if (pendingItems.length === 0) {
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '当前没有待拍板的决策项' }),
      el('p', { className: 'empty-desc' }, [
        '当 Lead 需要你拍板架构、范围或取舍时，可在对话中调用 ',
        el('code', { className: 'code-inline', textContent: 'lead_decision_post' }),
        ' 登记待决策项，卡片会自动出现在这里。',
      ]),
      el('div', {
        className: 'empty-example',
        textContent:
          'lead_decision_post({ title: "选择存储方案", question: "...", kind: "single", options: [{ key: "1", label: "SQLite", recommended: true }, { key: "2", label: "JSON 文件" }] })',
      }),
      createEmptyRefreshButton(),
    ]);
  }

  return el(
    'section',
    { className: 'panel-list', 'aria-label': '待决策列表' },
    pendingItems.map(renderPendingCard),
  );
}

function renderResolvedTab(resolvedItems) {
  if (resolvedItems.length === 0) {
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '暂无已处理记录' }),
      el('p', {
        className: 'empty-desc',
        textContent: '你在「待决策」中拍板或清理的条目会归档在这里，便于随时回查。',
      }),
    ]);
  }

  const sorted = [...resolvedItems].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')),
  );

  return el(
    'section',
    { className: 'panel-list', 'aria-label': '已处理决策列表' },
    sorted.map(renderResolvedCard),
  );
}

function renderSubagentCard(sub) {
  const statusInfo = SUBAGENT_STATUS_META[sub?.status] || {
    label: sub?.status || '未知',
    cls: 'badge-neutral',
    pulsing: false,
  };
  const isRunning = sub?.status === 'running';
  const roleName = sub?.role || sub?.typeName || '子代理';
  const shortId = formatShortConversationId(sub?.conversationId, 8);
  const timeText = formatTime(sub?.lastActivityAt || sub?.reportedAt || sub?.startedAt);

  const statusBadge = statusInfo.pulsing
    ? el('span', { className: `badge ${statusInfo.cls}` }, [
        el('span', { className: 'pulse-dot', 'aria-hidden': 'true' }),
        statusInfo.label,
      ])
    : el('span', { className: `badge ${statusInfo.cls}`, textContent: statusInfo.label });

  const headLeft = el('div', { className: 'subagent-head-left' }, [
    el('span', { className: 'subagent-role', textContent: roleName }),
    statusBadge,
    sub?.model ? el('span', { className: 'badge badge-model', textContent: sub.model }) : null,
    shortId
      ? el('span', {
          className: 'id-chip',
          title: `子代理会话 ID: ${sub.conversationId}`,
          textContent: `#${shortId}`,
        })
      : null,
  ]);

  const head = el('div', { className: 'subagent-head' }, [
    headLeft,
    timeText ? el('span', { className: 'meta-time', textContent: timeText }) : null,
  ]);

  const children = [head];
  const summaryText = typeof sub?.lastSummary === 'string' ? sub.lastSummary.trim() : '';
  if (summaryText) {
    children.push(
      el('p', {
        className: 'subagent-summary-text',
        title: summaryText,
        textContent: summaryText,
      }),
    );
  }

  return el('article', { className: `subagent-card${isRunning ? ' is-running' : ''}` }, children);
}

function renderStepsSection(stepList) {
  const counts = { done: 0, in_progress: 0, pending: 0, failed: 0, skipped: 0 };
  for (const step of stepList) {
    if (step && step.status in counts) {
      counts[step.status] += 1;
    }
  }
  const total = stepList.length;
  const progressPct = total > 0 ? Math.round((counts.done / total) * 100) : 0;

  const fillCls =
    counts.done === total
      ? 'steps-progress-fill is-complete'
      : counts.failed > 0 && counts.in_progress === 0
        ? 'steps-progress-fill is-failed'
        : 'steps-progress-fill';
  const progressFill = el('div', { className: fillCls });
  progressFill.style.width = `${progressPct}%`;

  const summary = el('div', { className: 'steps-summary' }, [
    el('div', { className: 'steps-summary-row' }, [
      el('span', { className: 'section-label', textContent: `执行步骤（${counts.done}/${total}）` }),
      el('div', { className: 'steps-summary-badges' }, [
        el('span', {
          className: counts.done > 0 ? 'badge badge-active' : 'badge badge-neutral',
          textContent: `已完成 ${counts.done}`,
        }),
        el('span', {
          className: counts.in_progress > 0 ? 'badge badge-running' : 'badge badge-neutral',
          textContent: `进行中 ${counts.in_progress}`,
        }),
        el('span', {
          className: 'badge badge-neutral',
          textContent: `待开始 ${counts.pending}`,
        }),
        counts.failed > 0
          ? el('span', { className: 'badge badge-danger', textContent: `失败 ${counts.failed}` })
          : null,
        counts.skipped > 0
          ? el('span', { className: 'badge badge-neutral', textContent: `已跳过 ${counts.skipped}` })
          : null,
      ]),
    ]),
    el(
      'div',
      {
        className: 'steps-progress-track',
        role: 'progressbar',
        'aria-label': '执行步骤完成进度',
        'aria-valuemin': '0',
        'aria-valuemax': String(total),
        'aria-valuenow': String(counts.done),
      },
      [progressFill],
    ),
  ]);

  const listItems = stepList.map((step) => {
    const meta = STEP_STATUS_META[step?.status] || {
      symbol: '○',
      label: step?.status || '未知',
      cls: 'step-pending',
      pulsing: false,
    };
    const titleText =
      typeof step?.title === 'string' && step.title.trim() ? step.title.trim() : '(无标题)';

    const indicator = el(
      'span',
      {
        className: 'step-indicator',
        'aria-label': meta.label,
        title: meta.label,
      },
      meta.pulsing
        ? [
            el('span', { className: 'pulse-dot', 'aria-hidden': 'true' }),
            el('span', { className: 'step-symbol', 'aria-hidden': 'true', textContent: meta.symbol }),
          ]
        : [el('span', { className: 'step-symbol', 'aria-hidden': 'true', textContent: meta.symbol })],
    );

    const showStatusTag =
      step?.status === 'in_progress' || step?.status === 'failed' || step?.status === 'skipped';

    return el('li', { className: `step-item ${meta.cls}` }, [
      indicator,
      el('span', { className: 'step-title', textContent: titleText }),
      showStatusTag
        ? el('span', { className: 'step-status-tag', textContent: meta.label })
        : null,
    ]);
  });

  return el('div', { className: 'section-block steps-section', 'aria-label': '执行步骤' }, [
    summary,
    el('ol', { className: 'steps-list' }, listItems),
  ]);
}

function renderTasksTab(tasks, subagents, steps) {
  const taskList = Array.isArray(tasks) ? tasks : [];
  const subagentList = Array.isArray(subagents) ? subagents : [];
  const stepList = Array.isArray(steps) ? steps : [];

  if (taskList.length === 0 && subagentList.length === 0 && stepList.length === 0) {
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '共享任务板与子代理列表为空' }),
      el('p', { className: 'empty-desc' }, [
        'Lead 拆解任务并调用 ',
        el('code', { className: 'code-inline', textContent: 'lead_task_create' }),
        ' 或派发子代理后，任务进度、负责人与实时成员状态会汇总于此。',
      ]),
      createEmptyRefreshButton(),
    ]);
  }

  const sections = [];

  // Region 0: Live Execution Steps (update_steps)
  if (stepList.length > 0) {
    sections.push(renderStepsSection(stepList));
  }

  // Region 1: Shared Task Board
  if (taskList.length > 0) {
    const sortedTasks = sortTasksForDisplay(taskList);
    const counts = { in_progress: 0, pending: 0, blocked: 0, completed: 0 };
    for (const t of sortedTasks) {
      if (t && t.status in counts) counts[t.status] += 1;
    }

    const summary = el('div', { className: 'task-summary' }, [
      el('span', { className: 'section-label', textContent: `共享任务板 · 共 ${sortedTasks.length} 项：` }),
      el('span', {
        className: counts.in_progress > 0 ? 'badge badge-running' : 'badge badge-neutral',
        textContent: `进行中 ${counts.in_progress}`,
      }),
      el('span', { className: 'badge badge-neutral', textContent: `待开始 ${counts.pending}` }),
      counts.blocked > 0
        ? el('span', { className: 'badge badge-danger', textContent: `已阻塞 ${counts.blocked}` })
        : null,
      el('span', { className: 'badge badge-active', textContent: `已完成 ${counts.completed}` }),
    ]);

    const cards = sortedTasks.map((task) => {
      const statusInfo = TASK_STATUS_META[task.status] || {
        label: task.status || '未知',
        cls: 'badge-neutral',
        pulsing: false,
      };
      const priorityLabel = task.priority ? TASK_PRIORITY_LABELS[task.priority] : null;
      const statusBadge = statusInfo.pulsing
        ? el('span', { className: `badge ${statusInfo.cls}` }, [
            el('span', { className: 'pulse-dot', 'aria-hidden': 'true' }),
            statusInfo.label,
          ])
        : el('span', { className: `badge ${statusInfo.cls}`, textContent: statusInfo.label });

      const headLeft = el('div', { className: 'task-head-left' }, [
        el('span', { className: 'id-chip', textContent: task.id || 'task' }),
        statusBadge,
        priorityLabel
          ? el('span', { className: 'badge badge-neutral', textContent: priorityLabel })
          : null,
      ]);

      const head = el('div', { className: 'task-head' }, [
        headLeft,
        task.owner
          ? el('span', { className: 'task-owner', textContent: `@${task.owner}` })
          : null,
      ]);

      const children = [
        head,
        el('div', { className: 'task-subject', textContent: task.subject || '(无标题)' }),
      ];

      const descText = typeof task.description === 'string' ? task.description.trim() : '';
      if (descText) {
        children.push(
          el('details', { className: 'task-desc' }, [
            el('summary', {
              className: 'task-desc-summary',
              textContent: '查看任务说明 / 验收标准',
            }),
            el('div', { className: 'task-desc-body', textContent: descText }),
          ]),
        );
      }

      if (Array.isArray(task.write_scope) && task.write_scope.length > 0) {
        children.push(
          el('div', { className: 'scope-list' }, [
            el('span', { className: 'scope-label', textContent: '写作用域：' }),
            ...task.write_scope.map((s) => el('span', { className: 'scope-chip', textContent: s })),
          ]),
        );
      }

      if (Array.isArray(task.blocked_by) && task.blocked_by.length > 0) {
        children.push(
          el('div', { className: 'scope-list' }, [
            el('span', { className: 'scope-label', textContent: '依赖：' }),
            ...task.blocked_by.map((b) => el('span', { className: 'scope-chip', textContent: b })),
          ]),
        );
      }

      return el(
        'article',
        { className: `task-card${task.status === 'in_progress' ? ' is-running' : ''}` },
        children,
      );
    });

    sections.push(
      el('div', { className: 'section-block', 'aria-label': '共享任务板' }, [summary, ...cards]),
    );
  } else if (subagentList.length > 0 && stepList.length === 0) {
    sections.push(
      el('div', {
        className: 'inline-notice',
        textContent: '尚未在任务板建单（探路期或单步委派），下方展示实时子代理成员',
      }),
    );
  }

  // Region 2: Live Subagent Members
  if (subagentList.length > 0) {
    const sortedSubagents = sortSubagentsForDisplay(subagentList);
    const subCounts = { running: 0, reported: 0, idle: 0 };
    for (const s of sortedSubagents) {
      if (s && s.status in subCounts) subCounts[s.status] += 1;
    }

    const subSummary = el('div', { className: 'task-summary subagent-header' }, [
      el('span', {
        className: 'section-label',
        textContent: `实时子代理成员 · 共 ${sortedSubagents.length} 名：`,
      }),
      el('span', {
        className: subCounts.running > 0 ? 'badge badge-running' : 'badge badge-neutral',
        textContent: `运行中 ${subCounts.running}`,
      }),
      el('span', {
        className: subCounts.reported > 0 ? 'badge badge-active' : 'badge badge-neutral',
        textContent: `已汇报 ${subCounts.reported}`,
      }),
      subCounts.idle > 0
        ? el('span', { className: 'badge badge-neutral', textContent: `空闲 ${subCounts.idle}` })
        : null,
    ]);

    sections.push(
      el('div', { className: 'section-block', 'aria-label': '实时子代理成员' }, [
        subSummary,
        ...sortedSubagents.map(renderSubagentCard),
      ]),
    );
  }

  return el('section', { className: 'panel-list', 'aria-label': '任务与成员' }, sections);
}

function render() {
  if (!ensureHosts()) return;

  confirmClearUpdaters.clear();

  const { pendingItems, resolvedItems } = partitionDecisions(state.items);
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const subagents = Array.isArray(state.subagents) ? state.subagents : [];
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const hasRunning =
    tasks.some((t) => t && t.status === 'in_progress') ||
    subagents.some((s) => s && s.status === 'running') ||
    steps.some((s) => s && s.status === 'in_progress');

  const shell = el('div', { className: 'app-shell' }, [
    renderTopbar(pendingItems.length),
    renderOverviewCard(tasks, subagents, steps),
    renderTabs(
      pendingItems.length,
      resolvedItems.length,
      tasks.length,
      subagents.length,
      steps.length,
      hasRunning,
    ),
  ]);

  if (state.globalError) {
    shell.appendChild(
      el('div', { className: 'banner banner-danger', role: 'alert' }, [
        el('span', { textContent: state.globalError }),
      ]),
    );
  }

  if (state.activeTab === 'pending') {
    shell.appendChild(renderPendingTab(pendingItems));
  } else if (state.activeTab === 'resolved') {
    shell.appendChild(renderResolvedTab(resolvedItems));
  } else {
    shell.appendChild(renderTasksTab(tasks, subagents, steps));
  }

  mainHost.replaceChildren(shell);
}

/* Register MCP App lifecycle handlers BEFORE connect() */
app.ontoolinput = ({ arguments: args } = {}) => {
  if (args && typeof args.conversation_id === 'string' && args.conversation_id.trim()) {
    applyConversationInput(state, args.conversation_id);
    syncConfirmClearTimers();
  }
  if (!state.hasData) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = (result) => {
  if (result?.isError) {
    state.loading = false;
    state.globalError = extractResultError(result, '工具执行失败');
    render();
    return;
  }
  if (result?.structuredContent) {
    applyStructuredPayload(result.structuredContent);
    render();
    // If initial payload came from lead_decision_post (without active/tasks), hydrate metadata silently
    if (!state.hydratedMeta && state.connected && hasServerToolsCapability()) {
      refreshFromServer({ silent: true });
    }
  } else {
    state.loading = false;
    render();
  }
};

app.ontoolcancelled = ({ reason } = {}) => {
  const wasBusy = state.loading || state.refreshing;
  state.loading = false;
  state.refreshing = false;
  if (wasBusy) {
    render();
  }
  if (reason) {
    showToast(`工具调用已取消：${reason}`, 'warning');
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function init() {
  render();
  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    applyHostContext(ctx);
    startAutoRefreshLoop();
    render();

    // If lead_decision_post arrived before connect finished without tasks/active metadata, hydrate now
    if (state.hasData && !state.hydratedMeta && hasServerToolsCapability()) {
      refreshFromServer({ silent: true });
    }
  } catch (err) {
    state.loading = false;
    state.globalError = `无法连接到 MCP App 宿主：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

init();
