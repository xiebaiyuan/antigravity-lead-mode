import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from './mcp-app-client.mjs';
import {
  DEFAULT_SWARM_TAIL_LIMIT,
  MAX_SWARM_TAIL_LIMIT,
  applyConversationInput,
  applyStructuredPayloadState,
  applySwarmPayloadState,
  buildActionToolArgs,
  buildRefreshToolArgs,
  computeDataSignature,
  computeDynamicTabTitle,
  createInitialState,
  detectThemeFromColor,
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
  resolveEffectiveKind,
  sortSubagentsForDisplay,
  sortTasksForDisplay,
} from './inbox-state.mjs';
import { renderSwarmTab, stopSwarmReplay } from './swarm-view.mjs';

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
const MCP_INITIAL_FETCH_FALLBACK_MS = 600;

const state = createInitialState();

let toastTimer = null;
let autoRefreshTimer = null;
let mcpFallbackTimer = null;
let visibilityListenerBound = false;
let silentSyncInFlight = false;
let loadingEarlierSwarm = false;
let refreshRequestSeq = 0;
let hostConversationId = null;
let userSwitchedSession = false;
let lastSidecarTabTitle = null;
let mainHost = null;
let toastHost = null;

const confirmClearTimers = new Map(); // decisionId -> timeoutId
const confirmClearUpdaters = new Map(); // decisionId -> () => void

const SIDECAR_THEME_KEYS = [
  '--background',
  '--card',
  '--muted',
  '--foreground',
  '--secondary-foreground',
  '--muted-foreground',
  '--border',
  '--primary',
  '--font-family',
  '--editor-font-family',
];

let app = null;
let sidecarThemeBound = false;

function isSidecarRuntime() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.sidecar &&
      typeof window.sidecar.fetch === 'function',
  );
}

function hasMessageCapability() {
  return Boolean(app?.getHostCapabilities()?.message);
}

function hasServerToolsCapability() {
  if (!app || !state.connected) return false;
  const caps = app.getHostCapabilities();
  if (!caps) return false;
  return caps.serverTools !== undefined ? Boolean(caps.serverTools) : true;
}

function canCallBackendTools() {
  if (isSidecarRuntime()) {
    return Boolean(state.connected);
  }
  return hasServerToolsCapability();
}

function canSendChatMessage() {
  if (isSidecarRuntime()) {
    return Boolean(
      window.sidecar?.agent && typeof window.sidecar.agent.sendMessage === 'function',
    );
  }
  return hasMessageCapability();
}

function canJumpToConversation() {
  return Boolean(
    isSidecarRuntime() &&
      window.sidecar?.ui &&
      typeof window.sidecar.ui.toggleConversation === 'function',
  );
}

async function callBackendTool(name, args = {}) {
  if (isSidecarRuntime()) {
    const res = await window.sidecar.fetch('/api/tool', {
      method: 'POST',
      body: JSON.stringify({ name, arguments: args }),
    });

    let bodyText = '';
    try {
      bodyText = await res.text();
    } catch {
      bodyText = '';
    }

    let parsed = null;
    if (bodyText) {
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errMsg =
        (parsed && typeof parsed.error === 'string' && parsed.error.trim()) ||
        (parsed && typeof parsed.message === 'string' && parsed.message.trim()) ||
        (parsed && extractResultError(parsed, '')) ||
        (bodyText && bodyText.trim().slice(0, 200)) ||
        `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
      throw new Error(errMsg);
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`服务端返回无效响应（HTTP ${res.status}）`);
    }
    return parsed;
  }

  if (!app) {
    throw new Error('MCP App 宿主尚未初始化');
  }
  return app.callServerTool({ name, arguments: args });
}

async function sendChatMessage(text, convId) {
  if (isSidecarRuntime()) {
    const targetConvId = convId || window.sidecar?.conversationId || undefined;
    try {
      const res = await window.sidecar.agent.sendMessage(text, targetConvId);
      if (res && typeof res === 'object' && (res.isError || res.error)) {
        return {
          isError: true,
          error: typeof res.error === 'string' ? res.error : undefined,
        };
      }
      return res || {};
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      let cleanMsg = rawMsg;
      if (rawMsg && rawMsg.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(rawMsg);
          if (typeof parsed?.error === 'string' && parsed.error.trim()) {
            cleanMsg = parsed.error.trim();
          }
        } catch {
          // Keep original error message
        }
      }
      throw new Error(cleanMsg);
    }
  }

  return app.sendMessage({
    role: 'user',
    content: [{ type: 'text', text }],
  });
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

function syncSidecarBodyStyles() {
  if (!document.body) return;
  document.body.style.background = '';
  document.body.style.color = '';
  document.body.style.fontFamily = '';
}

function applySidecarThemeVars(rawVars) {
  if (!rawVars || typeof rawVars !== 'object') return;
  const mapped = mapSidecarCssVariables(rawVars);
  const rootStyle = document.documentElement.style;
  for (const [key, value] of Object.entries(mapped)) {
    rootStyle.setProperty(key, value);
  }

  const rawBg = typeof rawVars['--background'] === 'string' ? rawVars['--background'].trim() : '';
  let detectedTheme = detectThemeFromColor(rawBg);
  if (!detectedTheme && rawBg && typeof getComputedStyle === 'function' && document.documentElement) {
    const probe = document.createElement('span');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.color = rawBg;
    document.documentElement.appendChild(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    detectedTheme = detectThemeFromColor(resolved);
  }
  if (detectedTheme) {
    document.documentElement.dataset.theme = detectedTheme;
    rootStyle.colorScheme = detectedTheme;
  }
}

function readComputedSidecarVars() {
  if (typeof getComputedStyle !== 'function' || !document.documentElement) return {};
  const computed = getComputedStyle(document.documentElement);
  const vars = {};
  for (const key of SIDECAR_THEME_KEYS) {
    const val = computed.getPropertyValue(key)?.trim();
    if (val) {
      vars[key] = val;
    }
  }
  return vars;
}

function setupSidecarThemeSync() {
  if (sidecarThemeBound) return;
  sidecarThemeBound = true;

  syncSidecarBodyStyles();
  applySidecarThemeVars(readComputedSidecarVars());

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        syncSidecarBodyStyles();
        applySidecarThemeVars(readComputedSidecarVars());
      },
      { once: true },
    );
  }

  window.addEventListener('message', (event) => {
    if (event?.data?.type !== 'theme-change') return;
    const cssVars = event.data?.payload?.cssVariables;
    if (cssVars && typeof cssVars === 'object') {
      applySidecarThemeVars(cssVars);
    }
  });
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

function clearMcpFallbackTimer() {
  if (mcpFallbackTimer) {
    clearTimeout(mcpFallbackTimer);
    mcpFallbackTimer = null;
  }
}

function isUserEditingControl() {
  return isTextEditingTarget(document.activeElement);
}

function getEffectiveCwd() {
  if (typeof state.cwd === 'string' && state.cwd.trim()) {
    return state.cwd.trim();
  }
  if (isSidecarRuntime()) {
    if (typeof window.sidecar?.cwd === 'string' && window.sidecar.cwd.trim()) {
      return window.sidecar.cwd.trim();
    }
    if (typeof window.sidecar?.workspacePath === 'string' && window.sidecar.workspacePath.trim()) {
      return window.sidecar.workspacePath.trim();
    }
  }
  return null;
}

function resolveOpenableReference(rawRef, cwd = getEffectiveCwd()) {
  if (typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { type: 'url', url: parsed.href };
      }
    } catch {
      return null;
    }
    return null;
  }

  const uri = parseFileUriForAuxPane(trimmed, cwd);
  if (uri) {
    return { type: 'file', uri };
  }
  return null;
}

function canOpenTarget(target) {
  if (!target) return false;
  if (target.type === 'url') {
    if (isSidecarRuntime()) {
      return typeof window.sidecar?.ui?.openExternal === 'function';
    }
    return Boolean(app && state.connected);
  }
  if (target.type === 'file') {
    if (isSidecarRuntime()) {
      return typeof window.sidecar?.ui?.toggleAuxPane === 'function';
    }
    return Boolean(app && state.connected);
  }
  return false;
}

async function openReferenceTarget(rawRef, cwd = getEffectiveCwd()) {
  const target = resolveOpenableReference(rawRef, cwd);
  if (!target) return false;

  if (target.type === 'url') {
    if (isSidecarRuntime()) {
      if (typeof window.sidecar?.ui?.openExternal !== 'function') {
        showToast('当前宿主未开放外部链接打开能力。', 'warning');
        return false;
      }
      try {
        await window.sidecar.ui.openExternal(target.url);
        return true;
      } catch (err) {
        showToast(
          `打开外部链接失败：${err instanceof Error ? err.message : String(err)}`,
          'warning',
        );
        return false;
      }
    }

    if (!app || !state.connected) {
      showToast('MCP App 尚未连接宿主。', 'warning');
      return false;
    }
    try {
      const res = await app.openLink({ url: target.url });
      if (res?.isError) {
        showToast('宿主拒绝打开该外部链接。', 'warning');
        return false;
      }
      return true;
    } catch (err) {
      showToast(
        `打开外部链接失败：${err instanceof Error ? err.message : String(err)}`,
        'warning',
      );
      return false;
    }
  }

  if (target.type === 'file') {
    if (isSidecarRuntime()) {
      if (typeof window.sidecar?.ui?.toggleAuxPane !== 'function') {
        showToast('当前宿主未开放侧边栏文件预览能力。', 'warning');
        return false;
      }
      try {
        await window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: target.uri });
        return true;
      } catch (err) {
        showToast(
          `打开文件失败：${err instanceof Error ? err.message : String(err)}`,
          'warning',
        );
        return false;
      }
    }

    if (!app || !state.connected) {
      showToast('MCP App 尚未连接宿主。', 'warning');
      return false;
    }
    try {
      await app.request('com.google.antigravity/toggle-aux-pane', {
        tabType: 'fileView',
        uri: target.uri,
      });
      return true;
    } catch (err) {
      showToast(
        `打开文件失败：${err instanceof Error ? err.message : String(err)}`,
        'warning',
      );
      return false;
    }
  }

  return false;
}

function syncSidecarTabTitle() {
  if (!isSidecarRuntime()) return;
  if (typeof window.sidecar?.ui?.setTabTitle !== 'function') return;
  const nextTitle = computeDynamicTabTitle(state);
  if (nextTitle === lastSidecarTabTitle) return;
  lastSidecarTabTitle = nextTitle;
  try {
    window.sidecar.ui.setTabTitle(nextTitle);
  } catch {
    // Ignore host errors when dynamic tab title is unsupported
  }
}

async function fetchSwarmFromSidecar(
  explicitConvId = null,
  { ignoreEtag = false, tailLimit = null } = {},
) {
  if (!isSidecarRuntime()) return null;

  const convId =
    (typeof explicitConvId === 'string' && explicitConvId.trim()) ||
    (typeof state.conversationId === 'string' && state.conversationId.trim()) ||
    (typeof window.sidecar?.conversationId === 'string' && window.sidecar.conversationId.trim()) ||
    null;

  const params = new URLSearchParams();
  if (convId) {
    params.set('conversationId', convId);
  }
  const effectiveTail =
    tailLimit !== null && tailLimit !== undefined && Number.isFinite(Number(tailLimit)) && Number(tailLimit) > 0
      ? Math.floor(Number(tailLimit))
      : Number.isFinite(Number(state.swarmUi?.tailLimit)) && Number(state.swarmUi.tailLimit) > 0
        ? Math.floor(Number(state.swarmUi.tailLimit))
        : DEFAULT_SWARM_TAIL_LIMIT;

  const canReuseEtag =
    !ignoreEtag &&
    Boolean(state.swarm?.found) &&
    typeof state.swarmEtag === 'string' &&
    Boolean(state.swarmEtag.trim()) &&
    (!convId || convId === state.conversationId);
  if (canReuseEtag) {
    params.set('etag', state.swarmEtag.trim());
  }
  params.set('tail', String(effectiveTail));

  try {
    const res = await window.sidecar.fetch(`/api/swarm?${params.toString()}`, {
      method: 'GET',
    });
    if (!res || !res.ok) return null;
    const bodyText = await res.text();
    if (!bodyText) return null;
    const parsed = JSON.parse(bodyText);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // Gracefully ignore missing /api/swarm endpoint or transient errors so Lead panel is unaffected.
    return null;
  }
}

async function loadEarlierSwarmMessages({ targetSeq = null } = {}) {
  if (!isSidecarRuntime() || loadingEarlierSwarm) return false;
  const currentTail = Number(state.swarmUi?.tailLimit) || DEFAULT_SWARM_TAIL_LIMIT;
  if (currentTail >= MAX_SWARM_TAIL_LIMIT) return false;

  const desiredMin =
    targetSeq !== null &&
    Number.isFinite(Number(targetSeq)) &&
    typeof state.swarm?.head === 'number' &&
    state.swarm.head >= Number(targetSeq)
      ? state.swarm.head - Number(targetSeq) + 20
      : null;

  const nextTail = getNextSwarmTailLimit(currentTail, desiredMin);
  if (nextTail <= currentTail) return false;

  const reqConvId = state.conversationId;
  loadingEarlierSwarm = true;
  state.swarmUi.tailLimit = nextTail;
  render();

  try {
    const payload = await fetchSwarmFromSidecar(reqConvId, {
      ignoreEtag: true,
      tailLimit: nextTail,
    });
    if (state.conversationId !== reqConvId) return false;
    if (payload !== null) {
      applySwarmPayloadState(state, payload);
      if (state.swarm?.found === true) {
        state.hasData = true;
        state.loading = false;
      }
    }

    if (targetSeq !== null && Number.isFinite(Number(targetSeq))) {
      const messages = Array.isArray(state.swarm?.messages) ? state.swarm.messages : [];
      const found = messages.find((m) => m && !m.isControl && Number(m.seq) === Number(targetSeq));
      if (found) {
        state.swarmUi.search = '';
        state.swarmUi.senderFilter = null;
        if (state.swarmUi.channel !== 'all') {
          const msgCh = found.channel || 'main';
          if (msgCh !== state.swarmUi.channel) {
            state.swarmUi.channel = 'all';
          }
        }
        state.swarmUi.highlightedSeq = Number(targetSeq);
      } else {
        const loadedCount = messages.filter((m) => m && !m.isControl).length;
        showToast(
          `留言 #${targetSeq} 仍不在当前窗口内（已加载最近 ${loadedCount} 条）。`,
          'info',
        );
      }
    }
    return true;
  } catch {
    showToast('加载更早留言失败，请稍后重试。', 'warning');
    return false;
  } finally {
    loadingEarlierSwarm = false;
    render();
  }
}

function jumpToConversation(convId) {
  if (!canJumpToConversation() || !convId) return;
  try {
    window.sidecar.ui.toggleConversation(convId);
  } catch (err) {
    showToast(
      `打开会话失败：${err instanceof Error ? err.message : String(err)}`,
      'warning',
    );
  }
}

async function sendMessageToSwarmCoordinator(text, coordinatorConvId) {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!cleanText) return false;
  if (!canSendChatMessage()) {
    showToast('当前视图未开放消息发送能力。', 'warning');
    return false;
  }

  try {
    const msgRes = await sendChatMessage(cleanText, coordinatorConvId);
    if (msgRes?.isError) {
      const detail = msgRes.error ? `（${msgRes.error}）` : '';
      showToast(`发送消息被宿主拒绝${detail}。`, 'warning');
      return false;
    }
    showToast('已发送消息至蜂群协调者。', 'success');
    setTimeout(() => {
      if (!state.refreshing) {
        silentSyncFromServer();
      }
    }, 1200);
    return true;
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message.slice(0, 80) : String(err);
    showToast(`发送消息失败：${detail}`, 'warning');
    return false;
  }
}

async function silentSyncFromServer() {
  const sidecarMode = isSidecarRuntime();
  if (!state.connected || !state.autoRefresh) return;
  if (!sidecarMode && state.active !== true) return;
  if (document.hidden || state.refreshing || silentSyncInFlight) return;
  if (!canCallBackendTools()) return;
  if (isUserEditingControl()) return;

  silentSyncInFlight = true;
  const reqSeq = refreshRequestSeq;
  const targetConvId = state.conversationId;
  const wasWithoutData = !state.hasData;
  const beforeSig = computeDataSignature(state);

  const pinHostConv = Boolean(sidecarMode && !userSwitchedSession && hostConversationId && !targetConvId);
  const leadArgs = pinHostConv
    ? { conversation_id: hostConversationId }
    : buildRefreshToolArgs(state, { preserveInactiveConversation: sidecarMode });
  const swarmFetchConvId = targetConvId || (sidecarMode && !userSwitchedSession ? hostConversationId : null);

  try {
    const [leadSettled, swarmSettled] = await Promise.allSettled([
      callBackendTool('lead_decision_list', leadArgs),
      sidecarMode ? fetchSwarmFromSidecar(swarmFetchConvId) : Promise.resolve(null),
    ]);

    if (reqSeq !== refreshRequestSeq) return;
    if (state.conversationId !== targetConvId) return;
    if (isUserEditingControl()) return;

    if (
      leadSettled.status === 'fulfilled' &&
      !leadSettled.value?.isError &&
      leadSettled.value?.structuredContent
    ) {
      applyStructuredPayload(leadSettled.value.structuredContent);
    }

    let swarmChanged = false;
    if (sidecarMode) {
      const nextConvId = state.conversationId;
      let swarmPayload = null;

      if (nextConvId !== targetConvId || nextConvId !== swarmFetchConvId) {
        // Discard stale swarmSettled from previous conversationId; re-fetch if a new session is active
        if (nextConvId) {
          const refetched = await fetchSwarmFromSidecar(nextConvId, { ignoreEtag: true });
          if (reqSeq !== refreshRequestSeq) return;
          if (state.conversationId !== nextConvId) return;
          if (isUserEditingControl()) return;
          swarmPayload = refetched;
        }
      } else if (swarmSettled.status === 'fulfilled') {
        swarmPayload = swarmSettled.value;
      }

      if (swarmPayload !== null) {
        const res = applySwarmPayloadState(state, swarmPayload);
        swarmChanged = Boolean(res?.changed);
        if (state.swarm?.found === true) {
          state.hasData = true;
          state.loading = false;
        }
      }
    }

    const afterSig = computeDataSignature(state);
    if (afterSig !== beforeSig || swarmChanged || wasWithoutData) {
      render();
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
      if (!document.hidden && state.autoRefresh && (state.active === true || isSidecarRuntime())) {
        silentSyncFromServer();
      }
    });
  }
}

async function switchActiveSession(targetConvId) {
  if (typeof targetConvId !== 'string' || !targetConvId.trim()) return;
  const nextId = targetConvId.trim();
  if (nextId === state.conversationId) return;

  userSwitchedSession = hostConversationId ? nextId !== hostConversationId : true;
  stopSwarmReplay();
  applyConversationInput(state, nextId);
  syncConfirmClearTimers();
  await refreshFromServer({ silent: false, conversationId: nextId });
}

async function refreshFromServer({
  silent = false,
  forceLatest = false,
  conversationId = null,
} = {}) {
  clearMcpFallbackTimer();
  if (!canCallBackendTools()) {
    if (!silent) {
      showToast('当前宿主未开放 serverTools 能力，无法主动刷新。', 'warning');
    }
    return;
  }
  if (state.refreshing) return;

  const reqSeq = ++refreshRequestSeq;
  const sidecarMode = isSidecarRuntime();
  state.refreshing = true;
  if (!silent) {
    state.globalError = null;
  }
  render();

  const explicitConvId =
    typeof conversationId === 'string' && conversationId.trim()
      ? conversationId.trim()
      : null;
  const pinHostConversation = Boolean(
    sidecarMode && !forceLatest && !userSwitchedSession && hostConversationId,
  );
  const keepCurrentConv = Boolean(sidecarMode && state.swarm?.found === true);
  const toolArgs = explicitConvId
    ? { conversation_id: explicitConvId }
    : pinHostConversation
      ? { conversation_id: hostConversationId }
      : buildRefreshToolArgs(state, {
          forceLatest,
          preserveInactiveConversation: keepCurrentConv,
        });

  const initialSwarmConvId =
    explicitConvId ||
    (pinHostConversation ? hostConversationId : null) ||
    (typeof state.conversationId === 'string' && state.conversationId.trim()
      ? state.conversationId.trim()
      : null) ||
    (sidecarMode && typeof window.sidecar?.conversationId === 'string' && window.sidecar.conversationId.trim()
      ? window.sidecar.conversationId.trim()
      : null);

  try {
    const [leadSettled, swarmSettled] = await Promise.allSettled([
      callBackendTool('lead_decision_list', toolArgs),
      sidecarMode
        ? fetchSwarmFromSidecar(initialSwarmConvId, { ignoreEtag: !state.swarm?.found })
        : Promise.resolve(null),
    ]);
    if (reqSeq !== refreshRequestSeq) return;

    let leadOk = false;
    if (leadSettled.status === 'rejected') {
      const err = leadSettled.reason;
      if (!silent || !state.hasData) {
        state.globalError = `刷新失败：${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      const result = leadSettled.value;
      if (result?.isError) {
        if (!silent || !state.hasData) {
          state.globalError = extractResultError(result, '刷新决策箱失败');
        }
      } else if (result?.structuredContent) {
        applyStructuredPayload(result.structuredContent);
        if (forceLatest && sidecarMode && hostConversationId && state.conversationId && state.conversationId !== hostConversationId) {
          userSwitchedSession = true;
        }
        leadOk = true;
      } else if (!state.hasData) {
        state.globalError = '服务端未返回有效状态数据，请点击刷新重试。';
      }
    }

    if (sidecarMode) {
      let swarmPayload = swarmSettled.status === 'fulfilled' ? swarmSettled.value : null;
      if (state.conversationId && state.conversationId !== initialSwarmConvId) {
        swarmPayload = await fetchSwarmFromSidecar(state.conversationId, { ignoreEtag: true });
        if (reqSeq !== refreshRequestSeq) return;
      }
      if (swarmPayload !== null) {
        applySwarmPayloadState(state, swarmPayload);
        if (state.swarm?.found === true) {
          state.hasData = true;
          state.loading = false;
        }
      }
    }

    if (!silent && (leadOk || state.swarm?.found === true)) {
      const toastMsg = explicitConvId
        ? '已切换活跃会话并同步最新状态。'
        : state.swarm?.found === true && state.active !== true
          ? '已同步最新蜂群协作状态。'
          : state.swarm?.found === true
            ? '已同步最新决策箱、任务板与蜂群状态。'
            : '已同步最新决策箱与任务板状态。';
      showToast(toastMsg, 'info');
    }
  } catch (err) {
    if (reqSeq !== refreshRequestSeq) return;
    if (!silent || !state.hasData) {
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
  if (!canCallBackendTools()) {
    state.cardErrors.set(item.id, '当前宿主不支持调用服务端工具（serverTools）。');
    render();
    return;
  }

  cancelClearConfirm(item.id, false);
  state.busyIds.add(item.id);
  state.cardErrors.delete(item.id);
  render();

  try {
    const result = await callBackendTool(
      'lead_decision_answer',
      buildActionToolArgs(state, {
        id: item.id,
        answer: answerPayload,
      }),
    );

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
    if (canSendChatMessage()) {
      const receiptText = `[决策回执 ${item.id}] ${item.title}\n用户拍板：${answerDisplay}`;
      try {
        const msgRes = await sendChatMessage(receiptText, state.conversationId);
        if (msgRes?.isError) {
          showToast(`已保存拍板（${item.id}），但回执发送被宿主拒绝，请在对话中告知 Lead。`, 'warning');
        } else {
          showToast(`已拍板并通知 Lead（${item.id}）。`, 'success');
        }
      } catch (msgErr) {
        const detail =
          isSidecarRuntime() && msgErr instanceof Error && msgErr.message
            ? `（${msgErr.message.slice(0, 60)}）`
            : '';
        showToast(`已保存拍板（${item.id}），回执发送未完成${detail}，请在对话中确认。`, 'warning');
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
  if (!canCallBackendTools()) {
    state.cardErrors.set(item.id, '当前宿主不支持调用服务端工具（serverTools）。');
    render();
    return;
  }

  cancelClearConfirm(item.id, false);
  state.busyIds.add(item.id);
  state.cardErrors.delete(item.id);
  render();

  try {
    const result = await callBackendTool(
      'lead_decision_clear',
      buildActionToolArgs(state, {
        id: item.id,
        reason: '由决策箱面板清理',
      }),
    );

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

function createEmptyRefreshButton({ forceLatest = false } = {}) {
  if (!canCallBackendTools()) return null;
  const pinnedHost = Boolean(isSidecarRuntime() && !forceLatest && !userSwitchedSession && hostConversationId);
  const locateLatest = forceLatest || (state.active === false && !pinnedHost);
  const label = state.refreshing
    ? '刷新中…'
    : locateLatest
      ? '刷新并定位最新会话'
      : '刷新最新状态';
  return el(
    'button',
    {
      type: 'button',
      className: 'btn btn-compact empty-refresh-btn',
      disabled: state.refreshing,
      title: locateLatest
        ? '当前会话未激活，点击自动定位最新活跃 Lead 会话'
        : '重新拉取当前会话最新数据',
      onClick: () => refreshFromServer({ silent: false, forceLatest }),
    },
    [createRefreshIcon(state.refreshing), label],
  );
}

function getOtherActiveSessions() {
  if (!Array.isArray(state.activeSessions)) return [];
  return state.activeSessions.filter(
    (s) =>
      s &&
      typeof s.conversationId === 'string' &&
      s.conversationId.trim() &&
      s.conversationId.trim() !== state.conversationId,
  );
}

function getSwarmSummaryStats() {
  const swarm = state.swarm;
  if (!swarm || swarm.found !== true) {
    return { found: false, working: 0, active: 0 };
  }
  const counts = swarm.counts && typeof swarm.counts === 'object' ? swarm.counts : null;
  if (counts) {
    return {
      found: true,
      working: Number(counts.working) || 0,
      active: Number(counts.active) || 0,
    };
  }
  const members = Array.isArray(swarm.members) ? swarm.members : [];
  let working = 0;
  let active = 0;
  for (const m of members) {
    if (!m || m.isRoleWorker || m.role === 'narrator' || m.role === 'monitor') continue;
    if (m.status === 'working') working += 1;
    if (m.status !== 'killed') active += 1;
  }
  return { found: true, working, active };
}

function renderTopbar(pendingCount) {
  const swarmStats = getSwarmSummaryStats();
  const isPureSwarm = swarmStats.found && state.active !== true;
  const appTitle = isPureSwarm
    ? '蜂群看板'
    : swarmStats.found
      ? 'Lead · 蜂群'
      : 'Lead 决策箱';

  const left = el('div', { className: 'topbar-left' }, [
    el('span', { className: 'app-title', textContent: appTitle }),
  ]);

  if (state.active === true) {
    left.appendChild(
      el('span', { className: 'badge badge-active' }, [
        el('span', { className: 'badge-dot' }),
        'Lead 已激活',
      ]),
    );
    if (swarmStats.found) {
      left.appendChild(
        el('span', { className: swarmStats.working > 0 ? 'badge badge-running' : 'badge badge-info' }, [
          swarmStats.working > 0
            ? el('span', { className: 'pulse-dot pulse-dot-subagent', 'aria-hidden': 'true' })
            : el('span', { className: 'badge-dot' }),
          swarmStats.working > 0 ? `蜂群 ${swarmStats.working} 运行中` : `蜂群 ${swarmStats.active} 成员`,
        ]),
      );
    }
  } else if (isPureSwarm) {
    left.appendChild(
      el('span', { className: swarmStats.working > 0 ? 'badge badge-running' : 'badge badge-active' }, [
        swarmStats.working > 0
          ? el('span', { className: 'pulse-dot pulse-dot-subagent', 'aria-hidden': 'true' })
          : el('span', { className: 'badge-dot' }),
        swarmStats.working > 0 ? `蜂群运行中 · ${swarmStats.working}` : '蜂群已连接',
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
  const hasCurrentInSessions = sessions.some((s) => s.conversationId === state.conversationId);
  const showSessionSwitcher =
    sessions.length > 1 || (sessions.length === 1 && !hasCurrentInSessions);

  if (showSessionSwitcher) {
    const select = el('select', {
      className: 'session-select',
      'aria-label': '切换活跃 Lead 会话',
      title: '切换活跃 Lead 会话',
      disabled: state.refreshing || !canCallBackendTools(),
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
      const nextVal = select.value;
      select.blur();
      if (nextVal) {
        switchActiveSession(nextVal);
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

  if (pendingCount > 0 || !isPureSwarm) {
    left.appendChild(
      el('span', {
        className: pendingCount > 0 ? 'badge badge-pending-alert' : 'badge badge-neutral',
        textContent: pendingCount > 0 ? `${pendingCount} 项待拍板` : '0 项待决',
      }),
    );
  }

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

  const isPinnedHost = Boolean(isSidecarRuntime() && !userSwitchedSession && hostConversationId);
  const refreshBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-compact',
      disabled: state.refreshing || !canCallBackendTools(),
      title: isPureSwarm
        ? '从服务端重新拉取最新蜂群与会话状态'
        : isPinnedHost
          ? '从服务端重新拉取当前会话最新状态（可通过顶部下拉框切换其他活跃会话）'
          : state.active === false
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

  // In pure /swarm view, Swarm tab renders its own dedicated goal/overview strip;
  // avoid showing a duplicate or empty Lead overview card unless Lead tasks/steps exist.
  const isPureSwarmTab =
    state.activeTab === 'swarm' && state.swarm?.found === true && state.active !== true;
  const hasLeadActivity =
    runningTasks.length > 0 || runningSubagents.length > 0 || stepList.length > 0;
  if (isPureSwarmTab && !hasLeadActivity) {
    return null;
  }

  const shouldShow =
    state.active === true ||
    Boolean(state.goal) ||
    Boolean(state.currentFocus) ||
    hasLeadActivity;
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
    { id: 'pending', label: '待决策', count: pendingCount, alert: pendingCount > 0, running: false, pulsing: false },
    { id: 'resolved', label: '已处理', count: resolvedCount, alert: false, running: false, pulsing: false },
    {
      id: 'tasks',
      label: '任务与成员',
      count: tasksTabCount,
      alert: false,
      running: hasRunning,
      pulsing: false,
    },
  ];

  const swarmStats = getSwarmSummaryStats();
  if (swarmStats.found) {
    defs.push({
      id: 'swarm',
      label: '蜂群',
      count: swarmStats.active,
      alert: false,
      running: swarmStats.working > 0,
      pulsing: swarmStats.working > 0,
    });
  }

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
            if (tab.id !== 'swarm') {
              stopSwarmReplay();
            }
            state.activeTab = tab.id;
            state.userSelectedTab = true;
            render();
          },
        },
        [
          tab.pulsing
            ? el('span', { className: 'pulse-dot pulse-dot-subagent', 'aria-hidden': 'true' })
            : null,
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

function renderReferenceChip(rawRef) {
  if (typeof rawRef !== 'string' || !rawRef.trim()) return null;
  const text = rawRef.trim();
  const target = resolveOpenableReference(text);
  if (target && canOpenTarget(target)) {
    const hoverHint =
      target.type === 'url'
        ? `点击打开外部链接：${text}`
        : `点击在侧边栏打开文件：${text}`;
    return el('button', {
      type: 'button',
      className: 'ref-chip is-clickable',
      title: hoverHint,
      onClick: () => void openReferenceTarget(text),
    }, [
      el('span', { className: 'ref-chip-text', textContent: `关联：${text}` }),
      el('span', { className: 'chip-open-icon', 'aria-hidden': 'true', textContent: '↗' }),
    ]);
  }
  return el('div', {
    className: 'ref-chip',
    title: text,
    textContent: `关联：${text}`,
  });
}

function renderPendingCard(item) {
  const kind = resolveEffectiveKind(item);
  const draft = getOrCreateDraft(state, item.id);
  const busy = state.busyIds.has(item.id);
  const errMsg = state.cardErrors.get(item.id);
  const canMsg = canSendChatMessage();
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
  const refChip = renderReferenceChip(item.reference);
  if (refChip) {
    card.appendChild(refChip);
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

  const refChip = renderReferenceChip(item.reference);
  if (refChip) {
    card.appendChild(refChip);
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
      el('p', {
        className: 'empty-desc',
        textContent: isSidecarRuntime()
          ? '正在从本地控制面同步当前会话的任务与决策状态。'
          : '等待宿主传入初始数据或完成握手同步。',
      }),
    ]);
  }

  if (!state.hasData && state.globalError) {
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '暂未获取到决策箱数据' }),
      el('p', {
        className: 'empty-desc',
        textContent: '请检查上方错误信息，或点击下方按钮重新拉取最新状态。',
      }),
      createEmptyRefreshButton(),
    ]);
  }

  if (pendingItems.length === 0) {
    const otherSessions = getOtherActiveSessions();
    const hasTasksOrMembers =
      (Array.isArray(state.tasks) && state.tasks.length > 0) ||
      (Array.isArray(state.subagents) && state.subagents.length > 0) ||
      (Array.isArray(state.steps) && state.steps.length > 0);
    if (state.active === false && !hasTasksOrMembers && otherSessions.length > 0) {
      return el('div', { className: 'empty-state' }, [
        el('p', { className: 'empty-title', textContent: '当前会话未开启 Lead 模式' }),
        el('p', {
          className: 'empty-desc',
          textContent: `检测到 ${otherSessions.length} 个其他活跃 Lead 会话，可从顶部切换其他活跃会话，或点击下方按钮直接定位最新活跃会话。`,
        }),
        createEmptyRefreshButton({ forceLatest: true }),
      ]);
    }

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
  const subConvId =
    typeof sub?.conversationId === 'string' && sub.conversationId.trim()
      ? sub.conversationId.trim()
      : null;
  const shortId = formatShortConversationId(subConvId, 8);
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
          title: `子代理会话 ID: ${subConvId}`,
          textContent: `#${shortId}`,
        })
      : null,
  ]);

  const jumpBtn =
    canJumpToConversation() && subConvId
      ? el('button', {
          type: 'button',
          className: 'btn btn-jump',
          title: `在主界面打开子代理会话 #${shortId || subConvId}`,
          'aria-label': `打开子代理 ${roleName} 的会话`,
          textContent: '打开会话 ↗',
          onClick: () => {
            try {
              window.sidecar.ui.toggleConversation(subConvId);
            } catch (err) {
              showToast(
                `打开子代理会话失败：${err instanceof Error ? err.message : String(err)}`,
                'warning',
              );
            }
          },
        })
      : null;

  const headRight =
    jumpBtn
      ? el('div', { className: 'subagent-head-right' }, [
          timeText ? el('span', { className: 'meta-time', textContent: timeText }) : null,
          jumpBtn,
        ])
      : timeText
        ? el('span', { className: 'meta-time', textContent: timeText })
        : null;

  const head = el('div', { className: 'subagent-head' }, [headLeft, headRight]);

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
    const otherSessions = getOtherActiveSessions();
    if (state.active === false && otherSessions.length > 0) {
      return el('div', { className: 'empty-state' }, [
        el('p', { className: 'empty-title', textContent: '当前会话未开启 Lead 模式' }),
        el('p', {
          className: 'empty-desc',
          textContent: `检测到 ${otherSessions.length} 个其他活跃 Lead 会话，可从顶部切换其他活跃会话，或点击下方按钮直接定位最新活跃会话。`,
        }),
        createEmptyRefreshButton({ forceLatest: true }),
      ]);
    }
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
        const taskKey = task.id || task.subject || '';
        const isOpen = Boolean(taskKey && state.expandedTaskIds?.has(taskKey));
        const detailsEl = el(
          'details',
          {
            className: 'task-desc',
            open: isOpen ? '' : false,
          },
          [
            el('summary', {
              className: 'task-desc-summary',
              textContent: '查看任务说明 / 验收标准',
            }),
            el('div', { className: 'task-desc-body', textContent: descText }),
          ],
        );
        if (isOpen) {
          detailsEl.open = true;
        }
        if (taskKey) {
          detailsEl.addEventListener('toggle', () => {
            if (!(state.expandedTaskIds instanceof Set)) {
              state.expandedTaskIds = new Set();
            }
            if (detailsEl.open) {
              state.expandedTaskIds.add(taskKey);
            } else {
              state.expandedTaskIds.delete(taskKey);
            }
          });
        }
        children.push(detailsEl);
      }

      if (Array.isArray(task.write_scope) && task.write_scope.length > 0) {
        children.push(
          el('div', { className: 'scope-list' }, [
            el('span', { className: 'scope-label', textContent: '写作用域：' }),
            ...task.write_scope.map((s) => {
              const target = resolveOpenableReference(s);
              if (target && target.type === 'file' && canOpenTarget(target)) {
                return el(
                  'button',
                  {
                    type: 'button',
                    className: 'scope-chip scope-chip-clickable',
                    title: `点击在侧边栏打开文件：${s}`,
                    onClick: () => void openReferenceTarget(s),
                  },
                  [
                    el('span', { textContent: s }),
                    el('span', { className: 'chip-open-icon', 'aria-hidden': 'true', textContent: '↗' }),
                  ],
                );
              }
              return el('span', { className: 'scope-chip', textContent: s });
            }),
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

  if (state.activeTab !== 'swarm') {
    stopSwarmReplay();
  }

  if (state.activeTab === 'swarm' && state.swarm?.found === true) {
    shell.appendChild(
      renderSwarmTab(state, {
        onStateChange: () => render(),
        onJumpConversation: (convId) => jumpToConversation(convId),
        onSendCoordinatorMessage: (text, coordConvId) =>
          sendMessageToSwarmCoordinator(text, coordConvId),
        onLoadEarlierMessages: (opts) => loadEarlierSwarmMessages(opts),
        isLoadingEarlierMessages: loadingEarlierSwarm,
        onNotify: (msg, type) => showToast(msg, type),
        canJumpConversation: canJumpToConversation(),
        canSendMessage: canSendChatMessage(),
        formatTime,
        formatShortConversationId,
      }),
    );
  } else if (state.activeTab === 'pending') {
    shell.appendChild(renderPendingTab(pendingItems));
  } else if (state.activeTab === 'resolved') {
    shell.appendChild(renderResolvedTab(resolvedItems));
  } else {
    shell.appendChild(renderTasksTab(tasks, subagents, steps));
  }

  mainHost.replaceChildren(shell);
  syncSidecarTabTitle();
}

/* Register MCP App lifecycle handlers BEFORE connect() */
function bindMcpAppHandlers(mcpApp) {
  mcpApp.ontoolinput = ({ arguments: args } = {}) => {
    if (args && typeof args.conversation_id === 'string' && args.conversation_id.trim()) {
      applyConversationInput(state, args.conversation_id);
      syncConfirmClearTimers();
    }
    if (!state.hasData) {
      state.loading = true;
      render();
    }
  };

  mcpApp.ontoolresult = (result) => {
    clearMcpFallbackTimer();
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
      if (!state.hydratedMeta && state.connected && canCallBackendTools()) {
        refreshFromServer({ silent: true });
      }
    } else {
      state.loading = false;
      render();
    }
  };

  mcpApp.ontoolcancelled = ({ reason } = {}) => {
    clearMcpFallbackTimer();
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

  mcpApp.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };
}

async function initSidecar() {
  state.connected = true;
  state.loading = true;
  setupSidecarThemeSync();

  const initialConvId =
    typeof window.sidecar?.conversationId === 'string' && window.sidecar.conversationId.trim()
      ? window.sidecar.conversationId.trim()
      : null;
  hostConversationId = initialConvId;
  userSwitchedSession = false;
  if (initialConvId) {
    applyConversationInput(state, initialConvId);
  }

  render();

  await refreshFromServer({
    silent: true,
    conversationId: initialConvId,
  });

  startAutoRefreshLoop();
}

async function initMcpApp() {
  render();
  app = new App(
    { name: 'lead-decision-inbox', version: '1.0.0' },
    {},
    { autoResize: true },
  );
  bindMcpAppHandlers(app);
  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    applyHostContext(ctx);
    startAutoRefreshLoop();
    render();

    // If lead_decision_post arrived before connect finished without tasks/active metadata, hydrate now
    if (state.hasData && !state.hydratedMeta && canCallBackendTools()) {
      refreshFromServer({ silent: true });
    } else if (!state.hasData && canCallBackendTools()) {
      // Fallback fetch in case host did not push initial tool-result after ui/initialize
      clearMcpFallbackTimer();
      mcpFallbackTimer = setTimeout(() => {
        mcpFallbackTimer = null;
        if (!state.hasData && !state.refreshing && state.connected && canCallBackendTools()) {
          refreshFromServer({ silent: true });
        }
      }, MCP_INITIAL_FETCH_FALLBACK_MS);
    }
  } catch (err) {
    clearMcpFallbackTimer();
    state.loading = false;
    state.globalError = `无法连接到 MCP App 宿主：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

async function init() {
  if (isSidecarRuntime()) {
    await initSidecar();
  } else {
    await initMcpApp();
  }
}

init();
