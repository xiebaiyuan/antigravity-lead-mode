import {
  DEFAULT_SWARM_TAIL_LIMIT,
  MAX_SWARM_TAIL_LIMIT,
  computeCircularGraphLayout,
  computeSwarmReplayGraph,
  filterSwarmMessages,
  resolveReplayPosition,
} from './inbox-state.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GRAPH_WIDTH = 360;
const GRAPH_HEIGHT = 250;
const REPLAY_INTERVAL_MS = 950;
const HIGHLIGHT_DURATION_MS = 2400;
const LONG_MSG_CHARS = 420;
const LONG_MSG_LINES = 8;

const ROLE_LABELS = {
  coordinator: '协调者',
  worker: '成员',
  narrator: '旁白',
  monitor: '巡检',
};

const STATUS_LABELS = {
  working: '运行中',
  waiting: '等待中',
  killed: '已结束',
};

let replayTimer = null;
let replayPlaying = false;
let activeReplayTick = null;
let highlightTimer = null;
let unloadBound = false;

const expandedSeqKeys = new Set(); // `${swarmId}:${seq}`
const coordinatorDrafts = new Map(); // swarmId -> string
let selectedGraphNode = null;
let selectedGraphSwarmId = null;

function ensureUnloadCleanup() {
  if (unloadBound || typeof window === 'undefined') return;
  unloadBound = true;
  window.addEventListener('pagehide', () => stopSwarmReplay());
  window.addEventListener('beforeunload', () => stopSwarmReplay());
}

/**
 * Stop any active timeline playback timer cleanly (called on tab switch, session switch, or view teardown).
 */
export function stopSwarmReplay() {
  if (replayTimer) {
    clearInterval(replayTimer);
    replayTimer = null;
  }
  replayPlaying = false;
  activeReplayTick = null;
}

function clearHighlightTimer() {
  if (highlightTimer) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
}

/* DOM & SVG helpers */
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
    } else if (k === 'disabled' || k === 'checked' || k === 'value') {
      node[k] = k === 'value' ? String(v) : Boolean(v);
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

function svgEl(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'textContent') {
      node.textContent = String(v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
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

function isRoleWorker(member) {
  if (!member || typeof member !== 'object') return false;
  return (
    member.isRoleWorker === true ||
    member.role === 'narrator' ||
    member.role === 'monitor'
  );
}

function truncateText(text, maxLen) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatShortModel(model) {
  if (typeof model !== 'string') return '';
  const trimmed = model.trim();
  if (!trimmed) return '';
  const parts = trimmed.split('/');
  const leaf = parts[parts.length - 1] || trimmed;
  return truncateText(leaf, 22);
}

function getSwarmCounts(swarm) {
  if (swarm?.counts && typeof swarm.counts === 'object') {
    const working = Number(swarm.counts.working) || 0;
    const waiting = Number(swarm.counts.waiting) || 0;
    const killed = Number(swarm.counts.killed) || 0;
    const total = Number(swarm.counts.total) || working + waiting + killed;
    const active = Number(swarm.counts.active) || working + waiting;
    return { working, waiting, killed, total, active };
  }
  const members = Array.isArray(swarm?.members) ? swarm.members : [];
  let working = 0;
  let waiting = 0;
  let killed = 0;
  for (const m of members) {
    if (!m || isRoleWorker(m)) continue;
    if (m.status === 'working') working += 1;
    else if (m.status === 'killed') killed += 1;
    else waiting += 1;
  }
  return {
    working,
    waiting,
    killed,
    total: working + waiting + killed,
    active: working + waiting,
  };
}

function sortSwarmMembers(members) {
  const statusRank = { working: 0, waiting: 1, killed: 2 };
  return [...members].sort((a, b) => {
    const aCoord = a?.role === 'coordinator' || a?.name === 'coordinator' ? 0 : 1;
    const bCoord = b?.role === 'coordinator' || b?.name === 'coordinator' ? 0 : 1;
    if (aCoord !== bCoord) return aCoord - bCoord;
    const ra = Object.prototype.hasOwnProperty.call(statusRank, a?.status) ? statusRank[a.status] : 1;
    const rb = Object.prototype.hasOwnProperty.call(statusRank, b?.status) ? statusRank[b.status] : 1;
    return ra - rb;
  });
}

/* 1. Swarm Overview Strip */
function renderSwarmOverviewStrip(state, swarm, callbacks) {
  const counts = getSwarmCounts(swarm);
  const headCount =
    typeof swarm.head === 'number'
      ? swarm.head
      : typeof swarm.totalMessages === 'number'
        ? swarm.totalMessages
        : Array.isArray(swarm.messages)
          ? swarm.messages.length
          : 0;

  const titleText =
    typeof swarm.title === 'string' && swarm.title.trim() ? swarm.title.trim() : '原生蜂群协作';

  const headLeft = el('div', { className: 'swarm-overview-head-left' }, [
    el('span', { className: 'swarm-title', textContent: titleText }),
    swarm.member
      ? el('span', {
          className: 'badge badge-info',
          title: `当前会话成员：${swarm.member}`,
          textContent: `本会话 @${swarm.member}`,
        })
      : null,
  ]);

  const statBadges = el('div', { className: 'swarm-stat-badges' }, [
    el('span', { className: counts.working > 0 ? 'badge badge-active' : 'badge badge-neutral' }, [
      counts.working > 0
        ? el('span', { className: 'pulse-dot pulse-dot-subagent', 'aria-hidden': 'true' })
        : null,
      `运行中 ${counts.working}`,
    ]),
    el('span', { className: 'badge badge-neutral', textContent: `等待中 ${counts.waiting}` }),
    counts.killed > 0
      ? el('span', { className: 'badge badge-inactive', textContent: `已结束 ${counts.killed}` })
      : null,
    el('span', { className: 'badge badge-conv', textContent: `共 ${headCount} 帖` }),
  ]);

  const rows = [el('div', { className: 'swarm-overview-top' }, [headLeft, statBadges])];

  // Compact goal / headline / threads summary
  const ov = swarm.overview && typeof swarm.overview === 'object' ? swarm.overview : null;
  if (ov) {
    const primaryLine =
      (typeof ov.goalTitle === 'string' && ov.goalTitle.trim()) ||
      (typeof ov.headline === 'string' && ov.headline.trim()) ||
      null;
    const secondaryLine =
      (typeof ov.goalLine === 'string' && ov.goalLine.trim()) ||
      (typeof ov.runningSummary === 'string' && ov.runningSummary.trim()) ||
      null;

    if (primaryLine) {
      rows.push(
        el('div', { className: 'swarm-overview-goal-row' }, [
          el('span', { className: 'overview-label', textContent: '蜂群目标' }),
          el('span', { className: 'overview-goal-text', textContent: primaryLine }),
        ]),
      );
    }
    if (secondaryLine && secondaryLine !== primaryLine) {
      rows.push(
        el('div', { className: 'swarm-overview-subline', textContent: secondaryLine }),
      );
    }

    if (Array.isArray(ov.threads) && ov.threads.length > 0) {
      const threadChips = ov.threads
        .filter((t) => t && (t.title || t.id))
        .slice(0, 8)
        .map((t) => {
          const label = (typeof t.title === 'string' && t.title.trim()) || String(t.id);
          const taskList = Array.isArray(t.tasks) ? t.tasks.filter(Boolean) : [];
          const tipParts = [label];
          if (t.goal) tipParts.push(t.goal);
          if (taskList.length > 0) tipParts.push(`任务：${taskList.join(' / ')}`);
          return el('span', {
            className: 'swarm-thread-chip',
            title: tipParts.join('\n'),
            textContent: truncateText(label, 24),
          });
        });
      if (threadChips.length > 0) {
        rows.push(
          el('div', { className: 'swarm-thread-strip', 'aria-label': '工作分组' }, threadChips),
        );
      }
    }
  }

  // Channel filter chips (only when >1 channels exist)
  const channels = Array.isArray(swarm.channels) ? swarm.channels.filter((c) => c && c.name) : [];
  if (channels.length > 1) {
    const activeCh = state.swarmUi.channel || 'all';
    const totalChCount = channels.reduce((sum, c) => sum + (Number(c.messageCount) || 0), 0);
    const chChips = [
      el('button', {
        type: 'button',
        className: `swarm-channel-chip${activeCh === 'all' ? ' is-active' : ''}`,
        'aria-pressed': activeCh === 'all' ? 'true' : 'false',
        textContent: `全部 (${totalChCount || headCount})`,
        onClick: () => {
          if (state.swarmUi.channel !== 'all') {
            state.swarmUi.channel = 'all';
            state.swarmUi.replaySeq = null;
            stopSwarmReplay();
            callbacks.onStateChange();
          }
        },
      }),
      ...channels.map((ch) => {
        const isCurrent = activeCh === ch.name;
        const label = ch.name === 'main' ? 'main' : `#${ch.name}`;
        const countSuffix = typeof ch.messageCount === 'number' ? ` (${ch.messageCount})` : '';
        return el('button', {
          type: 'button',
          className: `swarm-channel-chip${isCurrent ? ' is-active' : ''}${ch.archived ? ' is-archived' : ''}`,
          'aria-pressed': isCurrent ? 'true' : 'false',
          title: ch.topic ? `${label} · ${ch.topic}` : label,
          textContent: `${label}${countSuffix}`,
          onClick: () => {
            if (state.swarmUi.channel !== ch.name) {
              state.swarmUi.channel = ch.name;
              state.swarmUi.replaySeq = null;
              stopSwarmReplay();
              callbacks.onStateChange();
            }
          },
        });
      }),
    ];

    rows.push(
      el('div', { className: 'swarm-channel-bar', 'aria-label': '频道筛选' }, chChips),
    );
  }

  return el('section', { className: 'swarm-overview-card', 'aria-label': '蜂群概览' }, rows);
}

/* 2. Sub-tab Switcher */
function renderSwarmSubTabs(state, swarm, callbacks) {
  const counts = getSwarmCounts(swarm);
  const totalMsgs =
    typeof swarm.totalMessages === 'number'
      ? swarm.totalMessages
      : Array.isArray(swarm.messages)
        ? swarm.messages.filter((m) => m && !m.isControl).length
        : 0;

  const activeSub = state.swarmUi.subTab || 'members';
  const defs = [
    { id: 'members', label: '成员', count: counts.active },
    { id: 'board', label: '留言板', count: totalMsgs },
    { id: 'graph', label: '关系图', count: null },
  ];

  return el(
    'div',
    { className: 'swarm-subtabs', role: 'tablist', 'aria-label': '蜂群子视图' },
    defs.map((d) =>
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': activeSub === d.id ? 'true' : 'false',
          className: `swarm-subtab-btn${activeSub === d.id ? ' is-active' : ''}`,
          onClick: () => {
            if (state.swarmUi.subTab === d.id) return;
            if (d.id !== 'graph') {
              stopSwarmReplay();
            }
            state.swarmUi.subTab = d.id;
            callbacks.onStateChange();
          },
        },
        [
          d.label,
          d.count !== null
            ? el('span', { className: 'swarm-subtab-count', textContent: String(d.count) })
            : null,
        ],
      ),
    ),
  );
}

/* 3. Sub-view 1: Members */
function renderMemberCard(state, member, callbacks) {
  const status = member.status || 'waiting';
  const isWorking = status === 'working';
  const isKilled = status === 'killed';
  const isStuck = member.stuck === true;
  const hasFailure = Boolean(member.failure && typeof member.failure === 'object');
  const convId =
    typeof member.conversationId === 'string' && member.conversationId.trim()
      ? member.conversationId.trim()
      : null;
  const shortConvId = convId ? callbacks.formatShortConversationId(convId, 8) : null;
  const roleLabel =
    member.role === 'coordinator' || member.name === 'coordinator'
      ? ROLE_LABELS.coordinator
      : ROLE_LABELS[member.role] || null;

  const statusDotCls = isWorking
    ? 'swarm-status-dot is-working'
    : isKilled
      ? 'swarm-status-dot is-killed'
      : 'swarm-status-dot is-waiting';

  const headLeft = el('div', { className: 'swarm-member-head-left' }, [
    el('span', {
      className: statusDotCls,
      title: STATUS_LABELS[status] || status,
      'aria-label': STATUS_LABELS[status] || status,
    }),
    el('span', { className: 'swarm-member-name', textContent: member.name }),
    member.isSelf
      ? el('span', { className: 'badge badge-active swarm-badge-xs', textContent: '本会话' })
      : null,
    roleLabel && member.role !== 'worker'
      ? el('span', { className: 'badge badge-info swarm-badge-xs', textContent: roleLabel })
      : null,
    isStuck
      ? el('span', {
          className: 'badge badge-stuck swarm-badge-xs',
          title: '该成员长时间无新输出，可能已卡住',
          textContent: '可能卡住',
        })
      : null,
    member.model
      ? el('span', {
          className: 'badge badge-model swarm-badge-xs',
          title: `模型：${member.model}`,
          textContent: formatShortModel(member.model),
        })
      : null,
  ]);

  const actionBtns = [];
  actionBtns.push(
    el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-compact swarm-action-btn',
      title: `查看 @${member.name} 的全部发言`,
      textContent: '看发言',
      onClick: () => {
        state.swarmUi.senderFilter = member.name;
        state.swarmUi.subTab = 'board';
        stopSwarmReplay();
        callbacks.onStateChange();
      },
    }),
  );

  if (callbacks.canJumpConversation && convId) {
    actionBtns.push(
      el('button', {
        type: 'button',
        className: 'btn btn-jump',
        title: `在主界面打开 @${member.name} 会话${shortConvId ? ` (#${shortConvId})` : ''}`,
        'aria-label': `打开成员 ${member.name} 的会话`,
        textContent: '打开会话 ↗',
        onClick: () => callbacks.onJumpConversation(convId),
      }),
    );
  }

  const headRow = el('div', { className: 'swarm-member-head' }, [
    headLeft,
    el('div', { className: 'swarm-member-actions' }, actionBtns),
  ]);

  // Metrics strip
  const metrics = [];
  metrics.push(
    el('span', {
      className: `swarm-metric${isWorking ? ' is-working' : ''}`,
      textContent: STATUS_LABELS[status] || status,
    }),
  );
  if (typeof member.steps === 'number') {
    metrics.push(el('span', { className: 'swarm-metric', textContent: `步数 ${member.steps}` }));
  }
  if (typeof member.posts === 'number') {
    metrics.push(el('span', { className: 'swarm-metric', textContent: `发言 ${member.posts}` }));
  }
  if (typeof member.unread === 'number' && member.unread > 0) {
    metrics.push(
      el('span', {
        className: 'badge badge-pending-alert swarm-badge-xs',
        textContent: `未读 ${member.unread}`,
      }),
    );
  }
  const lastTime = callbacks.formatTime(member.lastPostTimeMs ?? member.lastPostTime);
  if (lastTime || member.lastPostSeq) {
    const postInfo = [
      member.lastPostSeq ? `#${member.lastPostSeq}` : '',
      lastTime || '',
    ]
      .filter(Boolean)
      .join(' · ');
    metrics.push(el('span', { className: 'meta-time', textContent: postInfo }));
  }

  const children = [headRow, el('div', { className: 'swarm-member-metrics' }, metrics)];

  if (typeof member.taskHint === 'string' && member.taskHint.trim()) {
    const hint = member.taskHint.trim();
    children.push(
      el('div', { className: 'swarm-member-hint', title: hint }, [
        el('span', { className: 'swarm-hint-label', textContent: '分工：' }),
        el('span', { className: 'swarm-hint-text', textContent: hint }),
      ]),
    );
  }

  if (typeof member.activity === 'string' && member.activity.trim()) {
    const act = member.activity.trim();
    children.push(
      el('div', { className: `swarm-member-activity${isWorking ? ' is-working' : ''}`, title: act }, [
        isWorking
          ? el('span', { className: 'pulse-dot pulse-dot-subagent', 'aria-hidden': 'true' })
          : el('span', { className: 'swarm-activity-bullet', 'aria-hidden': 'true', textContent: '›' }),
        el('span', { className: 'swarm-activity-text', textContent: act }),
      ]),
    );
  }

  if (hasFailure) {
    const kindLabel = member.failure.kind === 'quota' ? '配额耗尽' : '执行报错';
    const detail =
      typeof member.failure.detail === 'string' && member.failure.detail.trim()
        ? member.failure.detail.trim()
        : '请检查该成员会话日志';
    children.push(
      el('div', { className: 'swarm-failure-bar', role: 'alert' }, [
        el('span', { className: 'swarm-failure-tag', textContent: kindLabel }),
        el('span', { className: 'swarm-failure-detail', textContent: detail }),
      ]),
    );
  }

  const cardCls = [
    'swarm-member-card',
    isWorking ? 'is-working' : '',
    isKilled ? 'is-killed' : '',
    isStuck ? 'is-stuck' : '',
    hasFailure ? 'has-failure' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return el('article', { className: cardCls }, children);
}

function renderCoordinatorQuickComposer(state, swarm, coordinator, callbacks) {
  if (!callbacks.canSendMessage || !coordinator) return null;
  const targetConvId = coordinator.conversationId || swarm.swarmId || null;
  if (!targetConvId) return null;

  const draftKey = swarm.swarmId || swarm.conversationId || 'default';
  if (!(state.sendingCoordinatorSwarmIds instanceof Set)) {
    state.sendingCoordinatorSwarmIds = new Set();
  }
  const sendingSet = state.sendingCoordinatorSwarmIds;
  const isSending = () => sendingSet.has(draftKey);
  const currentlySending = isSending();

  const input = el('input', {
    type: 'text',
    className: 'swarm-composer-input',
    placeholder: `向 @${coordinator.name || 'coordinator'} 发送指令或补充需求…`,
    'aria-label': '给协调者发消息',
    value: coordinatorDrafts.get(draftKey) || '',
    disabled: currentlySending,
  });

  const sendBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-compact swarm-composer-btn',
    disabled: currentlySending || !(coordinatorDrafts.get(draftKey) || '').trim(),
    textContent: currentlySending ? '发送中…' : '发送',
  });

  const syncDisabled = () => {
    sendBtn.disabled = isSending() || !input.value.trim();
  };

  const doSend = async () => {
    const text = input.value.trim();
    if (!text || isSending()) return;
    sendingSet.add(draftKey);
    input.disabled = true;
    sendBtn.disabled = true;
    sendBtn.textContent = '发送中…';
    try {
      const ok = Boolean(await callbacks.onSendCoordinatorMessage(text, targetConvId));
      if (ok) {
        coordinatorDrafts.delete(draftKey);
        if (input.isConnected) {
          input.value = '';
        }
      }
    } finally {
      sendingSet.delete(draftKey);
      if (input.isConnected && sendBtn.isConnected) {
        input.disabled = false;
        sendBtn.textContent = '发送';
        syncDisabled();
      } else {
        callbacks.onStateChange();
      }
    }
  };

  input.addEventListener('input', () => {
    coordinatorDrafts.set(draftKey, input.value);
    syncDisabled();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void doSend();
    }
  });

  sendBtn.addEventListener('click', () => {
    void doSend();
  });

  return el('div', { className: 'swarm-composer-card' }, [
    el('div', { className: 'swarm-composer-header' }, [
      el('span', { className: 'section-label', textContent: '给协调者发消息' }),
      el('span', { className: 'badge badge-info swarm-badge-xs', textContent: `@${coordinator.name || 'coordinator'}` }),
    ]),
    el('div', { className: 'swarm-composer-row' }, [input, sendBtn]),
  ]);
}

function renderMembersSubTab(state, swarm, callbacks) {
  const allMembers = Array.isArray(swarm.members) ? swarm.members.filter((m) => m && m.name) : [];
  const taskMembers = sortSwarmMembers(allMembers.filter((m) => !isRoleWorker(m)));
  const killedMembers = taskMembers.filter((m) => m.status === 'killed');
  const activeMembers = taskMembers.filter((m) => m.status !== 'killed');
  const visibleMembers = state.swarmUi.showKilled ? taskMembers : activeMembers;

  const coordinator =
    taskMembers.find((m) => m.role === 'coordinator' || m.name === 'coordinator') || null;

  const children = [];

  // Toolbar
  const toolbarLeft = el('span', {
    className: 'section-label',
    textContent: `协作团队 · ${activeMembers.length} 名活跃`,
  });

  const killedToggle =
    killedMembers.length > 0
      ? el('label', { className: 'swarm-toggle-label' }, [
          el('input', {
            type: 'checkbox',
            className: 'swarm-toggle-checkbox',
            checked: Boolean(state.swarmUi.showKilled),
            onChange: (e) => {
              state.swarmUi.showKilled = Boolean(e.target.checked);
              callbacks.onStateChange();
            },
          }),
          el('span', { textContent: `显示已结束 (${killedMembers.length})` }),
        ])
      : null;

  children.push(el('div', { className: 'swarm-toolbar' }, [toolbarLeft, killedToggle]));

  if (visibleMembers.length === 0) {
    children.push(
      el('div', { className: 'empty-state' }, [
        el('p', { className: 'empty-title', textContent: '当前没有活跃蜂群成员' }),
        el('p', {
          className: 'empty-desc',
          textContent:
            killedMembers.length > 0
              ? '所有历史成员均已结束，可勾选上方「显示已结束」查看记录。'
              : '等待协调者拉起协作 worker 后，成员实时状态将在此展示。',
        }),
      ]),
    );
  } else {
    children.push(
      el(
        'div',
        { className: 'swarm-member-list' },
        visibleMembers.map((m) => renderMemberCard(state, m, callbacks)),
      ),
    );
  }

  const composer = renderCoordinatorQuickComposer(state, swarm, coordinator, callbacks);
  if (composer) {
    children.push(composer);
  }

  return el('div', { className: 'section-block', 'aria-label': '蜂群成员列表' }, children);
}

/* 4. Sub-view 2: Board */
function buildBoardTokenWhitelist(swarm) {
  const lowerToCanonical = new Map();
  const numberedGroups = new Map();
  const knownChannels = new Map();

  const registerMemberName = (rawName) => {
    if (typeof rawName !== 'string' || !rawName.trim()) return;
    const canonical = rawName.trim();
    const lower = canonical.toLowerCase();
    if (!lowerToCanonical.has(lower)) {
      lowerToCanonical.set(lower, canonical);
    }
    const groupMatch = lower.match(/^(.+)-(\d+)$/);
    if (groupMatch) {
      const base = groupMatch[1];
      let bucket = numberedGroups.get(base);
      if (!bucket) {
        bucket = [];
        numberedGroups.set(base, bucket);
      }
      if (!bucket.includes(canonical)) {
        bucket.push(canonical);
      }
    }
  };

  if (Array.isArray(swarm?.members)) {
    for (const m of swarm.members) {
      if (m && typeof m.name === 'string') registerMemberName(m.name);
    }
  }
  if (typeof swarm?.member === 'string') {
    registerMemberName(swarm.member);
  }

  if (Array.isArray(swarm?.channels)) {
    for (const ch of swarm.channels) {
      if (ch && typeof ch.name === 'string' && ch.name.trim()) {
        const canonical = ch.name.trim();
        const lower = canonical.toLowerCase();
        if (!knownChannels.has(lower)) {
          knownChannels.set(lower, canonical);
        }
      }
    }
  }

  return { lowerToCanonical, numberedGroups, knownChannels };
}

function buildTokenizedBodyNodes(text, handlers, whitelist) {
  const frag = document.createDocumentFragment();
  if (typeof text !== 'string' || !text) return frag;

  const lowerToCanonical = whitelist?.lowerToCanonical || new Map();
  const numberedGroups = whitelist?.numberedGroups || new Map();
  const knownChannels = whitelist?.knownChannels || new Map();

  // Match @#channel, @member (Unicode-aware), #<digits>, or #<channel> at start or after safe boundary
  const tokenRe =
    /(^|[^\p{L}\p{Nd}_/.-])(@#[\p{L}\p{Nd}_-]+|@[\p{L}\p{Nd}_-]+|#\d+(?![\p{L}\p{Nd}_-])|#[\p{L}\p{Nd}_-]+(?![\p{L}\p{Nd}_-]))/gu;
  let lastIndex = 0;
  let match;

  while ((match = tokenRe.exec(text)) !== null) {
    const prefix = match[1];
    const token = match[2];
    const tokenStart = match.index + prefix.length;

    if (tokenStart > lastIndex) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex, tokenStart)));
    }

    if (token.toLowerCase() === '@all') {
      frag.appendChild(el('span', { className: 'swarm-mention swarm-mention-all', textContent: token }));
    } else if (token.startsWith('@#')) {
      const chName = token.slice(2);
      const canonicalCh = knownChannels.get(chName.toLowerCase());
      if (canonicalCh) {
        frag.appendChild(
          el('button', {
            type: 'button',
            className: 'swarm-mention swarm-mention-channel',
            title: `切换到频道 #${canonicalCh}`,
            textContent: token,
            onClick: () => handlers.onChannelClick(canonicalCh),
          }),
        );
      } else {
        frag.appendChild(document.createTextNode(token));
      }
    } else if (token.startsWith('@')) {
      const targetName = token.slice(1);
      const lower = targetName.toLowerCase();
      const canonical = lowerToCanonical.get(lower);
      const groupMembers = !canonical ? numberedGroups.get(lower) : null;

      if (canonical) {
        frag.appendChild(
          el('button', {
            type: 'button',
            className: 'swarm-mention',
            title: `筛选 @${canonical} 的发言`,
            textContent: token,
            onClick: () => handlers.onMentionClick(canonical),
          }),
        );
      } else if (groupMembers && groupMembers.length > 0) {
        const groupFilter = `${lower}-*`;
        frag.appendChild(
          el('button', {
            type: 'button',
            className: 'swarm-mention',
            title: `筛选分组 @${targetName} (${groupMembers.join(', ')}) 的发言`,
            textContent: token,
            onClick: () => handlers.onMentionClick(groupFilter),
          }),
        );
      } else {
        frag.appendChild(document.createTextNode(token));
      }
    } else if (token.startsWith('#')) {
      if (/^#\d+$/.test(token)) {
        const targetSeq = Number(token.slice(1));
        frag.appendChild(
          el('button', {
            type: 'button',
            className: 'swarm-seq-ref',
            title: `跳转到留言 ${token}`,
            textContent: token,
            onClick: () => handlers.onSeqJump(targetSeq),
          }),
        );
      } else {
        const chName = token.slice(1);
        const canonicalCh = knownChannels.get(chName.toLowerCase());
        if (canonicalCh) {
          frag.appendChild(
            el('button', {
              type: 'button',
              className: 'swarm-mention swarm-mention-channel',
              title: `切换到频道 #${canonicalCh}`,
              textContent: token,
              onClick: () => handlers.onChannelClick(canonicalCh),
            }),
          );
        } else {
          frag.appendChild(document.createTextNode(token));
        }
      }
    } else {
      frag.appendChild(document.createTextNode(token));
    }

    lastIndex = tokenStart + token.length;
  }

  if (lastIndex < text.length) {
    frag.appendChild(document.createTextNode(text.slice(lastIndex)));
  }

  return frag;
}

function isLongMessageText(text) {
  if (typeof text !== 'string') return false;
  if (text.length > LONG_MSG_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > LONG_MSG_LINES) return true;
    }
  }
  return false;
}

function getCollapsedPreviewText(text) {
  const lines = text.split('\n');
  let clipped = lines.length > LONG_MSG_LINES ? lines.slice(0, LONG_MSG_LINES).join('\n') : text;
  if (clipped.length > LONG_MSG_CHARS) {
    clipped = clipped.slice(0, LONG_MSG_CHARS);
  }
  return `${clipped.trimEnd()}…`;
}

function renderMessageCard(state, swarm, msg, callbacks, handlers, whitelist) {
  const swarmKey = swarm.swarmId || swarm.conversationId || 'swarm';
  const expandKey = `${swarmKey}:${msg.seq}`;
  const isHighlighted = state.swarmUi.highlightedSeq === msg.seq;
  const fullText = typeof msg.text === 'string' ? msg.text : '';
  const isLong = isLongMessageText(fullText);

  const metaLeft = el('div', { className: 'swarm-msg-meta-left' }, [
    el('span', { className: 'id-chip swarm-seq-chip', textContent: `#${msg.seq}` }),
    el('button', {
      type: 'button',
      className: 'swarm-msg-sender',
      title: `按 @${msg.agent} 筛选留言`,
      textContent: msg.agent || 'unknown',
      onClick: () => handlers.onMentionClick(msg.agent),
    }),
    msg.channel && msg.channel !== 'main'
      ? el('span', { className: 'badge badge-neutral swarm-badge-xs', textContent: `#${msg.channel}` })
      : null,
  ]);

  // Recipient targets pill
  const targetParts = [];
  if (msg.all === true) targetParts.push('@all');
  if (Array.isArray(msg.mentions)) {
    for (const m of msg.mentions) {
      if (m) targetParts.push(`@${m}`);
    }
  }
  if (targetParts.length > 0) {
    metaLeft.appendChild(
      el('span', {
        className: 'swarm-msg-targets',
        title: `提及：${targetParts.join(', ')}`,
        textContent: `→ ${truncateText(targetParts.join(' '), 30)}`,
      }),
    );
  }

  const timeText = callbacks.formatTime(msg.timeMs ?? msg.time);
  const metaRow = el('div', { className: 'swarm-msg-meta' }, [
    metaLeft,
    timeText ? el('span', { className: 'meta-time', textContent: timeText }) : null,
  ]);

  const bodyEl = el('div', { className: 'swarm-msg-body' });
  const toggleWrap = el('div', { className: 'swarm-msg-expand-row' });

  const renderBodyContent = () => {
    const expanded = expandedSeqKeys.has(expandKey);
    const displayText = isLong && !expanded ? getCollapsedPreviewText(fullText) : fullText;
    bodyEl.replaceChildren(buildTokenizedBodyNodes(displayText, handlers, whitelist));

    if (isLong) {
      const btn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-compact swarm-expand-btn',
        textContent: expanded ? '收起' : `展开全文 (${fullText.length} 字)`,
        onClick: () => {
          if (expandedSeqKeys.has(expandKey)) {
            expandedSeqKeys.delete(expandKey);
          } else {
            expandedSeqKeys.add(expandKey);
          }
          renderBodyContent();
        },
      });
      toggleWrap.replaceChildren(btn);
    }
  };

  renderBodyContent();

  const cardChildren = [metaRow, bodyEl];
  if (isLong) cardChildren.push(toggleWrap);

  return el(
    'article',
    {
      className: `swarm-msg-card${isHighlighted ? ' is-highlighted' : ''}`,
      'data-seq': String(msg.seq),
    },
    cardChildren,
  );
}

function renderBoardSubTab(state, swarm, callbacks) {
  const allMessages = Array.isArray(swarm.messages) ? swarm.messages : [];
  const whitelist = buildBoardTokenWhitelist(swarm);
  const listHost = el('div', { className: 'swarm-board-list' });
  const countBadge = el('span', { className: 'meta-time swarm-board-count' });

  const scrollToSeqCard = (targetSeq) => {
    const targetEl = listHost.querySelector(`[data-seq="${targetSeq}"]`);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return true;
    }
    return false;
  };

  const triggerHighlight = (targetSeq) => {
    clearHighlightTimer();
    state.swarmUi.highlightedSeq = targetSeq;
    listHost.querySelectorAll('.swarm-msg-card.is-highlighted').forEach((n) => {
      n.classList.remove('is-highlighted');
    });
    const cardEl = listHost.querySelector(`[data-seq="${targetSeq}"]`);
    if (cardEl) {
      cardEl.classList.add('is-highlighted');
    }
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (state.swarmUi.highlightedSeq === targetSeq) {
        state.swarmUi.highlightedSeq = null;
        const staleEl = listHost.querySelector(`[data-seq="${targetSeq}"]`);
        if (staleEl) staleEl.classList.remove('is-highlighted');
      }
    }, HIGHLIGHT_DURATION_MS);
  };

  const handlers = {
    onMentionClick: (name) => {
      if (!name) return;
      state.swarmUi.senderFilter = state.swarmUi.senderFilter === name ? null : name;
      callbacks.onStateChange();
    },
    onChannelClick: (chName) => {
      const channels = Array.isArray(swarm.channels) ? swarm.channels : [];
      if (channels.some((c) => c && c.name === chName)) {
        state.swarmUi.channel = chName;
        callbacks.onStateChange();
      }
    },
    onSeqJump: (targetSeq) => {
      if (!Number.isFinite(targetSeq)) return;
      if (scrollToSeqCard(targetSeq)) {
        triggerHighlight(targetSeq);
        return;
      }
      // Check if message exists in loaded window under different filter
      const targetMsg = allMessages.find((m) => m && !m.isControl && Number(m.seq) === targetSeq);
      if (!targetMsg) {
        const currentTail = Number(state.swarmUi.tailLimit) || DEFAULT_SWARM_TAIL_LIMIT;
        if (
          swarm.truncated === true &&
          currentTail < MAX_SWARM_TAIL_LIMIT &&
          typeof callbacks.onLoadEarlierMessages === 'function'
        ) {
          callbacks.onNotify?.(`留言 #${targetSeq} 在更早记录中，正在扩大窗口加载…`, 'info');
          void callbacks.onLoadEarlierMessages({ targetSeq });
          return;
        }
        callbacks.onNotify?.(`留言 #${targetSeq} 不在当前加载窗口内。`, 'info');
        return;
      }
      // Relax conflicting filters so the target message becomes visible
      state.swarmUi.search = '';
      state.swarmUi.senderFilter = null;
      if (state.swarmUi.channel !== 'all') {
        const msgCh = targetMsg.channel || 'main';
        if (msgCh !== state.swarmUi.channel) {
          state.swarmUi.channel = 'all';
        }
      }
      state.swarmUi.highlightedSeq = targetSeq;
      callbacks.onStateChange();
      // Scroll after full re-render completes
      requestAnimationFrame(() => {
        const found = document.querySelector(`.swarm-msg-card[data-seq="${targetSeq}"]`);
        if (found && typeof found.scrollIntoView === 'function') {
          found.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        clearHighlightTimer();
        highlightTimer = setTimeout(() => {
          highlightTimer = null;
          if (state.swarmUi.highlightedSeq === targetSeq) {
            state.swarmUi.highlightedSeq = null;
            const stale = document.querySelector(`.swarm-msg-card[data-seq="${targetSeq}"]`);
            if (stale) stale.classList.remove('is-highlighted');
          }
        }, HIGHLIGHT_DURATION_MS);
      });
    },
  };

  const renderMessageListInPlace = () => {
    const filtered = filterSwarmMessages(allMessages, {
      channel: state.swarmUi.channel,
      search: state.swarmUi.search,
      sender: state.swarmUi.senderFilter,
      includeControl: false,
    });
    const totalNonControl = allMessages.filter((m) => m && !m.isControl).length;
    countBadge.textContent =
      filtered.length === totalNonControl
        ? `${filtered.length} 条`
        : `${filtered.length} / ${totalNonControl} 条`;

    if (filtered.length === 0) {
      const hasAnyFilter =
        Boolean(state.swarmUi.search?.trim()) ||
        Boolean(state.swarmUi.senderFilter) ||
        (state.swarmUi.channel && state.swarmUi.channel !== 'all');
      listHost.replaceChildren(
        el('div', { className: 'empty-state' }, [
          el('p', {
            className: 'empty-title',
            textContent: hasAnyFilter ? '没有符合筛选条件的留言' : '留言板暂无消息',
          }),
          hasAnyFilter
            ? el('button', {
                type: 'button',
                className: 'btn btn-compact empty-refresh-btn',
                textContent: '清除全部筛选',
                onClick: () => {
                  state.swarmUi.search = '';
                  state.swarmUi.senderFilter = null;
                  state.swarmUi.channel = 'all';
                  callbacks.onStateChange();
                },
              })
            : null,
        ]),
      );
      return;
    }

    const cards = filtered.map((msg) =>
      renderMessageCard(state, swarm, msg, callbacks, handlers, whitelist),
    );
    listHost.replaceChildren(...cards);
  };

  // Search bar (in-place list filtering keeps input focus and IME unbroken)
  const searchInput = el('input', {
    type: 'search',
    className: 'swarm-search-input',
    placeholder: '搜索成员、内容或 #序号…',
    'aria-label': '搜索蜂群留言',
    value: state.swarmUi.search || '',
    onInput: (e) => {
      state.swarmUi.search = e.target.value;
      renderMessageListInPlace();
    },
  });

  const scrollLatestBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost btn-compact swarm-scroll-latest-btn',
    title: '滚动到最新留言',
    textContent: '滚至最新 ↓',
    onClick: () => {
      const lastCard = listHost.lastElementChild;
      if (lastCard && typeof lastCard.scrollIntoView === 'function') {
        lastCard.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }
    },
  });

  const filterBar = el('div', { className: 'swarm-board-toolbar' }, [
    searchInput,
    countBadge,
    scrollLatestBtn,
  ]);

  const children = [filterBar];

  if (state.swarmUi.senderFilter) {
    const senderLabel = state.swarmUi.senderFilter.endsWith('-*')
      ? `分组：@${state.swarmUi.senderFilter.slice(0, -2)} (全部)`
      : `发送者：@${state.swarmUi.senderFilter}`;
    children.push(
      el('div', { className: 'swarm-active-filters' }, [
        el('button', {
          type: 'button',
          className: 'swarm-filter-pill',
          title: '点击取消发送者筛选',
          onClick: () => {
            state.swarmUi.senderFilter = null;
            callbacks.onStateChange();
          },
        }, [
          el('span', { textContent: senderLabel }),
          el('span', { className: 'swarm-filter-pill-x', 'aria-hidden': 'true', textContent: '×' }),
        ]),
      ]),
    );
  }

  if (swarm.truncated === true) {
    const loadedNonControl = allMessages.filter((m) => m && !m.isControl).length;
    const totalAll = swarm.totalMessages || swarm.head || loadedNonControl;
    const currentTail = Number(state.swarmUi.tailLimit) || DEFAULT_SWARM_TAIL_LIMIT;
    const canLoadMore =
      currentTail < MAX_SWARM_TAIL_LIMIT && typeof callbacks.onLoadEarlierMessages === 'function';
    const isLoadingMore = Boolean(callbacks.isLoadingEarlierMessages);
    children.push(
      el('div', { className: 'inline-notice swarm-truncated-notice' }, [
        el('span', {
          className: 'swarm-truncated-text',
          textContent: `显示最近 ${loadedNonControl} / 总计 ${totalAll} 条留言（更早记录已折叠）`,
        }),
        canLoadMore
          ? el('button', {
              type: 'button',
              className: 'btn btn-compact swarm-load-more-btn',
              disabled: isLoadingMore,
              textContent: isLoadingMore ? '加载中…' : '加载更早消息',
              onClick: () => callbacks.onLoadEarlierMessages(),
            })
          : null,
      ]),
    );
  }

  renderMessageListInPlace();
  children.push(listHost);

  // If entering Board with a highlightedSeq already set (e.g. from Graph "看此帖"), scroll to it and auto-clear highlight
  if (state.swarmUi.highlightedSeq !== null) {
    const seqToFocus = state.swarmUi.highlightedSeq;
    requestAnimationFrame(() => {
      if (scrollToSeqCard(seqToFocus)) {
        triggerHighlight(seqToFocus);
      }
    });
  }

  return el('div', { className: 'section-block', 'aria-label': '蜂群留言板' }, children);
}

/* 5. Sub-view 3: Communication Graph & Timeline Replay */
function getPillDimensions(name) {
  const label = truncateText(name, 14);
  const width = Math.min(106, Math.max(58, Math.round(label.length * 6.5 + 26)));
  const height = 26;
  return { label, width, height };
}

function intersectPillBoundary(cx, cy, halfW, halfH, targetX, targetY, margin = 4) {
  const dx = targetX - cx;
  const dy = targetY - cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
    return { x: cx, y: cy };
  }
  const rx = halfW + margin;
  const ry = halfH + margin;
  const tx = Math.abs(dx) > 0.001 ? rx / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 0.001 ? ry / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty, 0.45);
  return {
    x: cx + dx * t,
    y: cy + dy * t,
  };
}

function buildGraphSvg(graph, state, onNodeClick) {
  const laidOut = computeCircularGraphLayout(graph.nodes, {
    width: GRAPH_WIDTH,
    height: GRAPH_HEIGHT,
  });

  if (laidOut.length === 0) {
    return el('div', { className: 'empty-state swarm-graph-empty' }, [
      el('p', { className: 'empty-title', textContent: '当前没有可展示的成员关系节点' }),
      el('p', {
        className: 'empty-desc',
        textContent: '可取消「隐藏不活跃」或等待成员在留言板产生 @mention 互动。',
      }),
    ]);
  }

  const nodeByName = new Map();
  for (const n of laidOut) {
    const dims = getPillDimensions(n.name);
    nodeByName.set(n.name, { ...n, ...dims });
  }

  const edgeLookup = new Set(graph.edges.map((e) => `${e.from}\u0000${e.to}`));
  const focused = selectedGraphNode && nodeByName.has(selectedGraphNode) ? selectedGraphNode : null;

  const defs = svgEl('defs', {}, [
    svgEl(
      'marker',
      {
        id: 'swarm-arrow',
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '6',
        markerHeight: '6',
        orient: 'auto-start-reverse',
      },
      [svgEl('path', { d: 'M 0 1.2 L 9 5 L 0 8.8 z', class: 'swarm-svg-arrow' })],
    ),
    svgEl(
      'marker',
      {
        id: 'swarm-arrow-all',
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '5.5',
        markerHeight: '5.5',
        orient: 'auto-start-reverse',
      },
      [svgEl('path', { d: 'M 0 1.2 L 9 5 L 0 8.8 z', class: 'swarm-svg-arrow-all' })],
    ),
    svgEl(
      'marker',
      {
        id: 'swarm-arrow-active',
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '6.5',
        markerHeight: '6.5',
        orient: 'auto-start-reverse',
      },
      [svgEl('path', { d: 'M 0 1.2 L 9 5 L 0 8.8 z', class: 'swarm-svg-arrow-active' })],
    ),
  ]);

  const edgeLayer = svgEl('g', { class: 'swarm-svg-edges' });
  const labelLayer = svgEl('g', { class: 'swarm-svg-edge-labels' });

  // Draw inactive/normal edges first so active/focused edges layer cleanly on top
  const sortedEdges = [...graph.edges].sort((a, b) => {
    const sa = (a.isActive ? 2 : 0) + (focused && (a.from === focused || a.to === focused) ? 1 : 0);
    const sb = (b.isActive ? 2 : 0) + (focused && (b.from === focused || b.to === focused) ? 1 : 0);
    return sa - sb;
  });

  for (const edge of sortedEdges) {
    const src = nodeByName.get(edge.from);
    const dst = nodeByName.get(edge.to);
    if (!src || !dst || src.name === dst.name) continue;

    const dx = dst.x - src.x;
    const dy = dst.y - src.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) continue;

    const hasReverse = edgeLookup.has(`${edge.to}\u0000${edge.from}`);
    const curveOffset = hasReverse ? 22 : 12;
    const nx = -dy / dist;
    const ny = dx / dist;
    const cpx = (src.x + dst.x) / 2 + nx * curveOffset;
    const cpy = (src.y + dst.y) / 2 + ny * curveOffset;

    const startPt = intersectPillBoundary(src.x, src.y, src.width / 2, src.height / 2, cpx, cpy, 2);
    const endPt = intersectPillBoundary(dst.x, dst.y, dst.width / 2, dst.height / 2, cpx, cpy, 5);

    const strokeW =
      Math.min(3.4, 1.25 + Math.log2(Math.max(1, edge.count)) * 0.78) +
      (edge.isActive ? 0.75 : 0);
    const isConnectedToFocus = focused ? edge.from === focused || edge.to === focused : false;
    const isDimmed = Boolean(focused && !isConnectedToFocus && !edge.isActive);

    const edgeCls = [
      'swarm-svg-edge',
      edge.isAllOnly ? 'is-all-only' : '',
      edge.isActive ? 'is-active' : '',
      isConnectedToFocus ? 'is-focused' : '',
      isDimmed ? 'is-dimmed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const markerId = edge.isActive
      ? 'url(#swarm-arrow-active)'
      : edge.isAllOnly
        ? 'url(#swarm-arrow-all)'
        : 'url(#swarm-arrow)';

    const dPath = `M ${startPt.x.toFixed(1)} ${startPt.y.toFixed(1)} Q ${cpx.toFixed(1)} ${cpy.toFixed(1)} ${endPt.x.toFixed(1)} ${endPt.y.toFixed(1)}`;
    const tipText = `${edge.from} → ${edge.to}：共 ${edge.count} 次（直连 ${edge.direct}，@all ${edge.viaAll}）`;

    edgeLayer.appendChild(
      svgEl('g', {}, [
        svgEl('title', { textContent: tipText }),
        svgEl('path', {
          d: dPath,
          class: edgeCls,
          'stroke-width': strokeW.toFixed(2),
          'stroke-dasharray': edge.isAllOnly ? '4 3' : null,
          'marker-end': markerId,
        }),
      ]),
    );

    // Count pill at quadratic Bezier midpoint (t = 0.5)
    const lx = 0.25 * startPt.x + 0.5 * cpx + 0.25 * endPt.x;
    const ly = 0.25 * startPt.y + 0.5 * cpy + 0.25 * endPt.y;
    const countText = String(edge.count);
    const pillW = Math.max(16, countText.length * 6.5 + 8);
    const labelCls = [
      'swarm-svg-count-group',
      edge.isActive ? 'is-active' : '',
      isDimmed ? 'is-dimmed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    labelLayer.appendChild(
      svgEl('g', { class: labelCls }, [
        svgEl('rect', {
          x: (lx - pillW / 2).toFixed(1),
          y: (ly - 7.5).toFixed(1),
          width: pillW.toFixed(1),
          height: '15',
          rx: '7.5',
          class: 'swarm-svg-count-bg',
        }),
        svgEl('text', {
          x: lx.toFixed(1),
          y: (ly + 3.5).toFixed(1),
          'text-anchor': 'middle',
          class: 'swarm-svg-count-text',
          textContent: countText,
        }),
      ]),
    );
  }

  const nodeLayer = svgEl('g', { class: 'swarm-svg-nodes' });
  const connectedToFocus = new Set();
  if (focused) {
    connectedToFocus.add(focused);
    for (const e of graph.edges) {
      if (e.from === focused) connectedToFocus.add(e.to);
      if (e.to === focused) connectedToFocus.add(e.from);
    }
  }

  for (const node of nodeByName.values()) {
    const isCoord = node.role === 'coordinator' || node.name === 'coordinator';
    const isSelected = focused === node.name;
    const isNodeDimmed = Boolean(
      focused && !connectedToFocus.has(node.name) && !node.isActiveSender && !node.isActiveTarget,
    );

    const nodeCls = [
      'swarm-svg-node',
      `status-${node.status || 'waiting'}`,
      isCoord ? 'is-coordinator' : '',
      isSelected ? 'is-selected' : '',
      node.isActiveSender ? 'is-active-sender' : '',
      node.isActiveTarget ? 'is-active-target' : '',
      isNodeDimmed ? 'is-dimmed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const x = node.x - node.width / 2;
    const y = node.y - node.height / 2;
    const dotX = x + 11;
    const dotY = node.y;
    const textX = x + 20 + (node.width - 24) / 2;

    const tipParts = [
      `${node.name} (${STATUS_LABELS[node.status] || node.status})`,
      `窗口内发言 ${node.windowPosts} 次`,
    ];
    if (node.allPosts > 0) tipParts.push(`@all 广播 ${node.allPosts} 次`);
    tipParts.push('点击聚焦连线与操作');

    const groupChildren = [
      svgEl('title', { textContent: tipParts.join(' · ') }),
      svgEl('rect', {
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: node.width.toFixed(1),
        height: node.height.toFixed(1),
        rx: '13',
        class: 'swarm-svg-node-box',
      }),
      svgEl('circle', {
        cx: dotX.toFixed(1),
        cy: dotY.toFixed(1),
        r: '3.6',
        class: `swarm-svg-node-dot status-${node.status || 'waiting'}`,
      }),
      svgEl('text', {
        x: textX.toFixed(1),
        y: (node.y + 3.6).toFixed(1),
        'text-anchor': 'middle',
        class: 'swarm-svg-node-label',
        textContent: node.label,
      }),
    ];

    // Show @all×N badge on node when @all edges are collapsed
    if (!state.swarmUi.expandAllEdges && node.allPosts > 0) {
      const badgeText = `@all×${node.allPosts}`;
      const badgeW = Math.max(34, badgeText.length * 5.6 + 8);
      const bx = x + node.width - badgeW + 6;
      const by = y - 8;
      groupChildren.push(
        svgEl('rect', {
          x: bx.toFixed(1),
          y: by.toFixed(1),
          width: badgeW.toFixed(1),
          height: '14',
          rx: '7',
          class: 'swarm-svg-all-badge-bg',
        }),
        svgEl('text', {
          x: (bx + badgeW / 2).toFixed(1),
          y: (by + 9.8).toFixed(1),
          'text-anchor': 'middle',
          class: 'swarm-svg-all-badge-text',
          textContent: badgeText,
        }),
      );
    }

    const g = svgEl(
      'g',
      {
        class: nodeCls,
        tabindex: '0',
        role: 'button',
        'aria-label': `节点 ${node.name}，点击筛选`,
        onClick: () => onNodeClick(node.name),
        onKeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onNodeClick(node.name);
          }
        },
      },
      groupChildren,
    );

    nodeLayer.appendChild(g);
  }

  return svgEl(
    'svg',
    {
      class: 'swarm-graph-svg',
      viewBox: `0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`,
      role: 'img',
      'aria-label': '蜂群成员 @mention 通信关系图',
    },
    [defs, edgeLayer, labelLayer, nodeLayer],
  );
}

function renderGraphSubTab(state, swarm, callbacks) {
  ensureUnloadCleanup();

  const swarmKey = swarm.swarmId || swarm.conversationId || null;
  if (selectedGraphSwarmId !== swarmKey) {
    selectedGraphSwarmId = swarmKey;
    selectedGraphNode = null;
  }

  const members = Array.isArray(swarm.members) ? swarm.members : [];
  const channelMessages = filterSwarmMessages(swarm.messages, {
    channel: state.swarmUi.channel,
    includeControl: false,
  });

  // Clamp replaySeq cleanly against the active channel's messages
  if (channelMessages.length === 0) {
    state.swarmUi.replaySeq = null;
    stopSwarmReplay();
  } else if (typeof state.swarmUi.replaySeq === 'number') {
    const resolved = resolveReplayPosition(channelMessages, state.swarmUi.replaySeq);
    state.swarmUi.replaySeq = resolved.isReplaying ? resolved.seq : null;
  }

  const root = el('div', { className: 'section-block swarm-graph-section', 'aria-label': '蜂群通信关系图' });
  const canvasHost = el('div', { className: 'swarm-graph-canvas-wrap' });
  const inspectorHost = el('div', { className: 'swarm-graph-inspector-host' });
  const replayHost = el('div', { className: 'swarm-replay-bar' });
  const statsLabel = el('span', { className: 'meta-time swarm-graph-stats' });

  const len = channelMessages.length;
  let playBtn = null;
  let prevBtn = null;
  let nextBtn = null;
  let slider = null;
  let liveBtn = null;
  let captionHost = null;

  let renderGraphDynamicParts = () => {};

  const stepReplayForward = () => {
    if (!root.isConnected || state.activeTab !== 'swarm' || state.swarmUi.subTab !== 'graph') {
      stopSwarmReplay();
      return;
    }
    const pos = resolveReplayPosition(channelMessages, state.swarmUi.replaySeq);
    const cur = pos.isReplaying ? pos.index : 0;
    if (cur >= len - 1) {
      stopSwarmReplay();
      renderGraphDynamicParts();
      return;
    }
    state.swarmUi.replaySeq = channelMessages[cur + 1].seq;
    renderGraphDynamicParts();
  };

  const startReplay = () => {
    if (len === 0) return;
    stopSwarmReplay();
    const pos = resolveReplayPosition(channelMessages, state.swarmUi.replaySeq);
    if (!pos.isReplaying || pos.index >= len - 1) {
      state.swarmUi.replaySeq = channelMessages[0].seq;
    }
    replayPlaying = true;
    renderGraphDynamicParts();

    activeReplayTick = stepReplayForward;

    replayTimer = setInterval(() => {
      if (activeReplayTick) activeReplayTick();
    }, REPLAY_INTERVAL_MS);
  };

  if (len === 0) {
    replayHost.appendChild(
      el('div', { className: 'swarm-replay-caption', textContent: '暂无非控制留言可回放' }),
    );
  } else {
    playBtn = el('button', {
      type: 'button',
      className: 'btn btn-compact',
      textContent: '▶ 播放',
      onClick: () => {
        if (replayPlaying) {
          stopSwarmReplay();
          renderGraphDynamicParts();
        } else {
          startReplay();
        }
      },
    });

    prevBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-compact swarm-step-btn',
      title: '上一步',
      'aria-label': '回放上一步',
      textContent: '◀',
      onClick: () => {
        stopSwarmReplay();
        const pos = resolveReplayPosition(channelMessages, state.swarmUi.replaySeq);
        const nextIdx = pos.isReplaying ? Math.max(0, pos.index - 1) : Math.max(0, len - 2);
        state.swarmUi.replaySeq = channelMessages[nextIdx].seq;
        renderGraphDynamicParts();
      },
    });

    nextBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-compact swarm-step-btn',
      title: '下一步',
      'aria-label': '回放下一步',
      textContent: '▶',
      onClick: () => {
        stopSwarmReplay();
        const pos = resolveReplayPosition(channelMessages, state.swarmUi.replaySeq);
        if (pos.isReplaying && pos.index < len - 1) {
          state.swarmUi.replaySeq = channelMessages[pos.index + 1].seq;
          renderGraphDynamicParts();
        }
      },
    });

    slider = el('input', {
      type: 'range',
      className: 'swarm-replay-slider',
      min: '0',
      max: String(Math.max(0, len - 1)),
      value: String(Math.max(0, len - 1)),
      'aria-label': '通信回放时间轴',
      onInput: (e) => {
        stopSwarmReplay();
        const idx = Math.max(0, Math.min(len - 1, Number(e.target.value)));
        state.swarmUi.replaySeq = channelMessages[idx].seq;
        renderGraphDynamicParts();
      },
    });

    liveBtn = el('button', {
      type: 'button',
      className: 'btn btn-compact btn-primary',
      title: '切回全量实时视图',
      textContent: '实时',
      onClick: () => {
        stopSwarmReplay();
        if (state.swarmUi.replaySeq !== null) {
          state.swarmUi.replaySeq = null;
          renderGraphDynamicParts();
        }
      },
    });

    captionHost = el('div', { className: 'swarm-replay-caption-host' });
    replayHost.append(
      el('div', { className: 'swarm-replay-controls' }, [
        playBtn,
        prevBtn,
        nextBtn,
        slider,
        liveBtn,
      ]),
      captionHost,
    );
  }

  renderGraphDynamicParts = () => {
    const pos = resolveReplayPosition(channelMessages, state.swarmUi.replaySeq);
    const isReplaying = pos.isReplaying;
    const currentIdx = pos.index >= 0 ? pos.index : 0;
    const maxSeq = isReplaying ? pos.seq : null;

    const useSnapshotEdges =
      !isReplaying &&
      (state.swarmUi.channel || 'all') === 'all' &&
      Array.isArray(swarm.edges) &&
      swarm.edges.length > 0;

    const graph = computeSwarmReplayGraph(members, channelMessages, {
      maxSeq,
      expandAll: Boolean(state.swarmUi.expandAllEdges),
      hideInactive: Boolean(state.swarmUi.hideInactiveGraph),
      snapshotEdges: useSnapshotEdges ? swarm.edges : null,
    });

    statsLabel.textContent = `${graph.nodes.length} 节点 · ${graph.edges.length} 连线`;

    const svgOrEmpty = buildGraphSvg(graph, state, (nodeName) => {
      selectedGraphNode = selectedGraphNode === nodeName ? null : nodeName;
      renderGraphDynamicParts();
    });
    canvasHost.replaceChildren(svgOrEmpty);

    // Selected node quick action bar
    const focusedNode = selectedGraphNode
      ? graph.nodes.find((n) => n.name === selectedGraphNode) || null
      : null;
    if (focusedNode) {
      const outEdges = graph.edges.filter((e) => e.from === focusedNode.name).length;
      const inEdges = graph.edges.filter((e) => e.to === focusedNode.name).length;
      const nodeConvId =
        typeof focusedNode.conversationId === 'string' && focusedNode.conversationId.trim()
          ? focusedNode.conversationId.trim()
          : null;
      const displayPosts =
        useSnapshotEdges && typeof focusedNode.posts === 'number' && focusedNode.posts > focusedNode.windowPosts
          ? focusedNode.posts
          : focusedNode.windowPosts;

      inspectorHost.replaceChildren(
        el('div', { className: 'swarm-graph-inspector' }, [
          el('div', { className: 'swarm-graph-inspector-info' }, [
            el('span', { className: 'swarm-member-name', textContent: `@${focusedNode.name}` }),
            el('span', {
              className: 'meta-time',
              textContent: `${STATUS_LABELS[focusedNode.status] || focusedNode.status} · 发言 ${displayPosts} · 发出 ${outEdges} / 收到 ${inEdges}`,
            }),
          ]),
          el('div', { className: 'swarm-graph-inspector-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-compact',
              textContent: '筛选发言',
              onClick: () => {
                state.swarmUi.senderFilter = focusedNode.name;
                state.swarmUi.subTab = 'board';
                stopSwarmReplay();
                callbacks.onStateChange();
              },
            }),
            callbacks.canJumpConversation && nodeConvId
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-jump',
                  textContent: '打开会话 ↗',
                  onClick: () => callbacks.onJumpConversation(nodeConvId),
                })
              : null,
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-compact',
              'aria-label': '取消选中节点',
              textContent: '×',
              onClick: () => {
                selectedGraphNode = null;
                renderGraphDynamicParts();
              },
            }),
          ]),
        ]),
      );
    } else {
      inspectorHost.replaceChildren();
    }

    // Update persistent replay controls in-place (preserving range slider drag & focus)
    if (len === 0 || !playBtn || !prevBtn || !nextBtn || !slider || !liveBtn || !captionHost) {
      return;
    }

    playBtn.className = `btn btn-compact${replayPlaying ? ' btn-primary' : ''}`;
    playBtn.title = replayPlaying ? '暂停时间轴回放' : '按留言时间顺序回放通信演变';
    playBtn.textContent = replayPlaying ? '⏸ 暂停' : '▶ 播放';

    prevBtn.disabled = isReplaying ? currentIdx <= 0 : len <= 1;
    nextBtn.disabled = !isReplaying || currentIdx >= len - 1;
    slider.value = String(Math.max(0, currentIdx));
    liveBtn.className = `btn btn-compact${!isReplaying ? ' btn-primary' : ' btn-ghost'}`;

    if (isReplaying && graph.activeMessage) {
      const msg = graph.activeMessage;
      const snippet = truncateText(
        String(msg.text || '').replace(/\s+/g, ' ').trim(),
        68,
      );
      captionHost.replaceChildren(
        el('div', { className: 'swarm-replay-caption is-replaying' }, [
          el('span', { className: 'swarm-replay-step-badge', textContent: `${currentIdx + 1}/${len}` }),
          el('span', { className: 'id-chip swarm-seq-chip', textContent: `#${msg.seq}` }),
          el('span', { className: 'swarm-replay-agent', textContent: `@${msg.agent}` }),
          el('span', { className: 'swarm-replay-snippet', title: msg.text || '', textContent: snippet || '（空消息）' }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-compact swarm-replay-jump',
            textContent: '看此帖',
            onClick: () => {
              stopSwarmReplay();
              state.swarmUi.highlightedSeq = msg.seq;
              state.swarmUi.senderFilter = null;
              state.swarmUi.search = '';
              state.swarmUi.subTab = 'board';
              callbacks.onStateChange();
            },
          }),
        ]),
      );
    } else {
      const liveMsgTotal = useSnapshotEdges ? swarm.totalMessages || len : len;
      captionHost.replaceChildren(
        el('div', {
          className: 'swarm-replay-caption',
          textContent: `实时全量 · 共 ${liveMsgTotal} 条留言 · 点击节点聚焦连线或拖动时间轴回放`,
        }),
      );
    }
  };

  // Re-bind active playback tick if background poll re-rendered while playing
  if (replayPlaying && replayTimer) {
    activeReplayTick = stepReplayForward;
  }

  // Top controls bar
  const expandAllToggle = el('label', { className: 'swarm-toggle-label' }, [
    el('input', {
      type: 'checkbox',
      className: 'swarm-toggle-checkbox',
      checked: Boolean(state.swarmUi.expandAllEdges),
      onChange: (e) => {
        state.swarmUi.expandAllEdges = Boolean(e.target.checked);
        renderGraphDynamicParts();
      },
    }),
    el('span', { textContent: '展开 @all' }),
  ]);

  const hideInactiveToggle = el('label', { className: 'swarm-toggle-label' }, [
    el('input', {
      type: 'checkbox',
      className: 'swarm-toggle-checkbox',
      checked: Boolean(state.swarmUi.hideInactiveGraph),
      onChange: (e) => {
        state.swarmUi.hideInactiveGraph = Boolean(e.target.checked);
        renderGraphDynamicParts();
      },
    }),
    el('span', { textContent: '隐藏不活跃' }),
  ]);

  const controlsBar = el('div', { className: 'swarm-toolbar swarm-graph-toolbar' }, [
    el('div', { className: 'swarm-graph-toggles' }, [expandAllToggle, hideInactiveToggle]),
    statsLabel,
  ]);

  renderGraphDynamicParts();

  root.append(controlsBar, canvasHost, inspectorHost, replayHost);
  return root;
}

/**
 * Render the complete top-level "蜂群" (Swarm) tab content.
 */
export function renderSwarmTab(state, callbacks) {
  const swarm = state?.swarm;
  if (!swarm || swarm.found !== true) {
    stopSwarmReplay();
    return el('div', { className: 'empty-state' }, [
      el('p', { className: 'empty-title', textContent: '当前会话未检测到原生蜂群' }),
      el('p', {
        className: 'empty-desc',
        textContent: '当会话运行 /swarm 多代理协作时，成员、留言板与关系图将自动出现在此。',
      }),
    ]);
  }

  const activeSub = state.swarmUi?.subTab || 'members';
  if (activeSub !== 'graph') {
    stopSwarmReplay();
  }

  let body;
  if (activeSub === 'board') {
    body = renderBoardSubTab(state, swarm, callbacks);
  } else if (activeSub === 'graph') {
    body = renderGraphSubTab(state, swarm, callbacks);
  } else {
    body = renderMembersSubTab(state, swarm, callbacks);
  }

  return el('section', { className: 'panel-list swarm-panel', 'aria-label': '蜂群协作面板' }, [
    renderSwarmOverviewStrip(state, swarm, callbacks),
    renderSwarmSubTabs(state, swarm, callbacks),
    body,
  ]);
}
