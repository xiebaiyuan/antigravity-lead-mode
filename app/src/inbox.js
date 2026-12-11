import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const KIND_LABELS = {
  single: '单选',
  multi: '多选',
  freeform: '自由输入',
};

const TASK_STATUS_META = {
  in_progress: { label: '进行中', cls: 'badge-info' },
  pending: { label: '待开始', cls: 'badge-neutral' },
  blocked: { label: '已阻塞', cls: 'badge-danger' },
  completed: { label: '已完成', cls: 'badge-active' },
};

const TASK_PRIORITY_LABELS = {
  main: '主线',
  support: '支撑',
  side: '支线',
};

const state = {
  connected: false,
  loading: true,
  refreshing: false,
  hasData: false,
  conversationId: null,
  active: null, // boolean | null
  effort: null,
  items: [],
  tasks: [],
  activeTab: 'pending', // 'pending' | 'resolved' | 'tasks'
  highlightedId: null,
  drafts: new Map(), // id -> { single?: string, multi?: Set<string>, text?: string }
  busyIds: new Set(),
  cardErrors: new Map(), // id -> string
  toast: null, // { type: 'info'|'success'|'warning'|'danger', text: string }
  globalError: null,
  hydratedMeta: false,
};

let toastTimer = null;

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

function showToast(text, type = 'info') {
  state.toast = { text, type };
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  render();
  toastTimer = setTimeout(() => {
    state.toast = null;
    toastTimer = null;
    render();
  }, 4200);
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

function buildConversationArgs(extra = {}) {
  const args = { ...extra };
  if (state.conversationId) {
    args.conversation_id = state.conversationId;
  }
  return args;
}

function applyStructuredPayload(payload) {
  if (!payload || typeof payload !== 'object') return;

  if ('conversationId' in payload) {
    state.conversationId = payload.conversationId ?? null;
  }
  if (typeof payload.active === 'boolean') {
    state.active = payload.active;
    state.hydratedMeta = true;
  }
  if ('effort' in payload) {
    state.effort = payload.effort ?? null;
  }
  if (Array.isArray(payload.items)) {
    state.items = payload.items;
  }
  if (Array.isArray(payload.tasks)) {
    state.tasks = payload.tasks;
    state.hydratedMeta = true;
  }
  if (payload.item && typeof payload.item === 'object' && payload.item.id) {
    if (!Array.isArray(payload.items)) {
      const idx = state.items.findIndex((it) => it.id === payload.item.id);
      if (idx >= 0) {
        state.items = state.items.map((it, i) => (i === idx ? payload.item : it));
      } else {
        state.items = [...state.items, payload.item];
      }
    }
    if (payload.item.status === 'pending') {
      state.highlightedId = payload.item.id;
      state.activeTab = 'pending';
    }
  }

  state.hasData = true;
  state.loading = false;
  state.globalError = null;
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

function getEffectiveKind(item) {
  const hasOptions = Array.isArray(item.options) && item.options.length > 0;
  if ((item.kind === 'single' || item.kind === 'multi') && hasOptions) {
    return item.kind;
  }
  return 'freeform';
}

function getDraft(item) {
  let draft = state.drafts.get(item.id);
  if (!draft) {
    draft = { single: '', multi: new Set(), text: '' };
    state.drafts.set(item.id, draft);
  }
  return draft;
}

function getDraftAnswer(item) {
  const kind = getEffectiveKind(item);
  const draft = getDraft(item);
  if (kind === 'single') {
    return draft.single ? draft.single : null;
  }
  if (kind === 'multi') {
    const selected = Array.from(draft.multi);
    return selected.length > 0 ? selected : null;
  }
  const text = (draft.text || '').trim();
  return text ? text : null;
}

function formatReceiptAnswer(item, resolvedItem, rawAnswer) {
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

async function refreshFromServer({ silent = false } = {}) {
  if (!hasServerToolsCapability()) {
    if (!silent) {
      showToast('当前宿主未开放 serverTools 能力，无法主动刷新。', 'warning');
    }
    return;
  }
  if (state.refreshing) return;
  state.refreshing = true;
  if (!silent) {
    state.globalError = null;
  }
  render();

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_list',
      arguments: buildConversationArgs(),
    });
    if (result?.isError) {
      if (!silent) {
        state.globalError = extractResultError(result, '刷新决策箱失败');
      }
    } else if (result?.structuredContent) {
      applyStructuredPayload(result.structuredContent);
      if (!silent) {
        showToast('已同步最新决策箱与任务板状态。', 'info');
      }
    }
  } catch (err) {
    if (!silent) {
      state.globalError = `刷新失败：${err instanceof Error ? err.message : String(err)}`;
    }
  } finally {
    state.refreshing = false;
    state.loading = false;
    render();
  }
}

async function handleSubmitDecision(item) {
  if (state.busyIds.has(item.id)) return;
  const answerPayload = getDraftAnswer(item);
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

  state.busyIds.add(item.id);
  state.cardErrors.delete(item.id);
  render();

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_answer',
      arguments: buildConversationArgs({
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

  state.busyIds.add(item.id);
  state.cardErrors.delete(item.id);
  render();

  try {
    const result = await app.callServerTool({
      name: 'lead_decision_clear',
      arguments: buildConversationArgs({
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

  if (state.effort) {
    left.appendChild(
      el('span', {
        className: 'badge badge-effort',
        title: `effort: ${state.effort}`,
        textContent: `effort: ${state.effort}`,
      }),
    );
  }

  left.appendChild(
    el('span', {
      className: pendingCount > 0 ? 'badge badge-pending-alert' : 'badge badge-neutral',
      textContent: pendingCount > 0 ? `${pendingCount} 项待拍板` : '0 项待决',
    }),
  );

  const refreshBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-compact',
      disabled: state.refreshing || !hasServerToolsCapability(),
      title: '从服务端重新拉取最新决策与任务状态',
      onClick: () => refreshFromServer({ silent: false }),
    },
    [
      createRefreshIcon(state.refreshing),
      state.refreshing ? '刷新中' : '刷新',
    ],
  );

  return el('header', { className: 'topbar' }, [
    left,
    el('div', { className: 'topbar-right' }, [refreshBtn]),
  ]);
}

function renderTabs(pendingCount, resolvedCount, taskCount) {
  const defs = [
    { id: 'pending', label: '待决策', count: pendingCount, alert: pendingCount > 0 },
    { id: 'resolved', label: '已处理', count: resolvedCount, alert: false },
    { id: 'tasks', label: '任务板', count: taskCount, alert: false },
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
            render();
          },
        },
        [
          tab.label,
          el('span', {
            className: `tab-count${tab.alert ? ' has-pending' : ''}`,
            textContent: String(tab.count),
          }),
        ],
      ),
    ),
  );
}

function renderPendingCard(item) {
  const kind = getEffectiveKind(item);
  const draft = getDraft(item);
  const busy = state.busyIds.has(item.id);
  const errMsg = state.cardErrors.get(item.id);
  const canMsg = hasMessageCapability();
  const canSubmit = !busy && Boolean(getDraftAnswer(item));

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
    submitBtn.disabled = state.busyIds.has(item.id) || !getDraftAnswer(item);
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

  const clearBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost',
    disabled: busy,
    textContent: '跳过 / 清理',
    onClick: () => handleClearDecision(item),
  });

  const hintText = canMsg
    ? '拍板后将自动落盘并回执至当前对话'
    : '全局视图模式：拍板后直接落盘保存';

  card.appendChild(
    el('div', { className: 'card-actions' }, [
      el('div', { className: 'card-actions-left' }, [submitBtn, clearBtn]),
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

function renderTasksTab(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '共享任务板为空' }),
      el('p', { className: 'empty-desc' }, [
        'Lead 拆解任务并调用 ',
        el('code', { className: 'code-inline', textContent: 'lead_task_create' }),
        ' 后，各子代理的任务状态、负责人与写作用域会实时汇总于此。',
      ]),
    ]);
  }

  const counts = { in_progress: 0, pending: 0, blocked: 0, completed: 0 };
  for (const t of tasks) {
    if (t.status in counts) counts[t.status] += 1;
  }

  const summary = el('div', { className: 'task-summary' }, [
    el('span', { textContent: `共 ${tasks.length} 项：` }),
    el('span', { className: 'badge badge-info', textContent: `进行中 ${counts.in_progress}` }),
    el('span', { className: 'badge badge-neutral', textContent: `待开始 ${counts.pending}` }),
    counts.blocked > 0
      ? el('span', { className: 'badge badge-danger', textContent: `已阻塞 ${counts.blocked}` })
      : null,
    el('span', { className: 'badge badge-active', textContent: `已完成 ${counts.completed}` }),
  ]);

  const cards = tasks.map((task) => {
    const statusInfo = TASK_STATUS_META[task.status] || {
      label: task.status || '未知',
      cls: 'badge-neutral',
    };
    const priorityLabel = task.priority ? TASK_PRIORITY_LABELS[task.priority] : null;

    const headLeft = el('div', { className: 'task-head-left' }, [
      el('span', { className: 'id-chip', textContent: task.id || 'task' }),
      el('span', { className: `badge ${statusInfo.cls}`, textContent: statusInfo.label }),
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

    return el('article', { className: 'task-card' }, children);
  });

  return el('section', { className: 'panel-list', 'aria-label': '共享任务板' }, [
    summary,
    ...cards,
  ]);
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const pendingItems = state.items.filter((it) => it && it.status === 'pending');
  const resolvedItems = state.items.filter((it) => it && it.status !== 'pending');
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];

  const shell = el('div', { className: 'app-shell' }, [
    renderTopbar(pendingItems.length),
    renderTabs(pendingItems.length, resolvedItems.length, tasks.length),
  ]);

  if (state.globalError) {
    shell.appendChild(
      el('div', { className: 'banner banner-danger', role: 'alert' }, [
        el('span', { textContent: state.globalError }),
      ]),
    );
  }

  if (state.toast) {
    const cls = `banner banner-${state.toast.type || 'info'}`;
    shell.appendChild(
      el('div', { className: cls, role: 'status' }, [
        el('span', { textContent: state.toast.text }),
        el('button', {
          type: 'button',
          className: 'toast-close',
          'aria-label': '关闭提示',
          textContent: '×',
          onClick: () => {
            state.toast = null;
            render();
          },
        }),
      ]),
    );
  }

  if (state.activeTab === 'pending') {
    shell.appendChild(renderPendingTab(pendingItems));
  } else if (state.activeTab === 'resolved') {
    shell.appendChild(renderResolvedTab(resolvedItems));
  } else {
    shell.appendChild(renderTasksTab(tasks));
  }

  root.replaceChildren(shell);
}

/* Register MCP App lifecycle handlers BEFORE connect() */
app.ontoolinput = ({ arguments: args } = {}) => {
  if (args && typeof args.conversation_id === 'string' && args.conversation_id.trim()) {
    state.conversationId = args.conversation_id.trim();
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
  state.loading = false;
  state.refreshing = false;
  if (reason) {
    showToast(`工具调用已取消：${reason}`, 'warning');
  } else {
    render();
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
