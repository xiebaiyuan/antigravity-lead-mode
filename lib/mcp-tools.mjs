import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractSessionSummaryFromTranscript,
  inspectSubagentsStatus,
  readRecentActivity,
  resolveAppDataDir,
  truncateText,
} from './activity.mjs';
import {
  answerDecision,
  clearDecision,
  listDecisions,
  pendingDecisionCount,
  postDecision,
} from './decisions.mjs';
import {
  activateLeadMode,
  deactivateLeadMode,
  isSubagentMetadata,
  listActiveSessions,
  parseSourceMetadata,
  readLatestActive,
  readRunningSidecarPanel,
  readSessionState,
  resolveConversationId,
  resolveDataDir,
  sanitizeEffort,
} from './state.mjs';
import {
  createTask,
  listTasks,
  updateTask,
} from './tasks.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall through to safe default
  }
  return '0.0.0';
}

export const SERVER_NAME = 'antigravity-lead-mode';
export const SERVER_VERSION = readPackageVersion();
export const INBOX_RESOURCE_URI = 'ui://lead-mode/inbox.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

const inboxHtmlCache = new Map();

function resolvePluginRoot(env = process.env) {
  const raw = env?.PLUGIN_ROOT;
  if (typeof raw === 'string' && raw.trim() && !/\$\{[A-Z0-9_]+\}/.test(raw)) {
    return path.resolve(raw.trim());
  }
  return path.resolve(__dirname, '..');
}

function getFallbackInboxHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Lead 决策箱</title>
  <style>
    body {
      margin: 0;
      padding: 20px;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #1f2937);
    }
    .card {
      border: 1px solid var(--color-border-primary, #e5e7eb);
      border-radius: 10px;
      padding: 16px;
      background: var(--color-background-secondary, #f9fafb);
    }
    h1 { font-size: 16px; margin: 0 0 8px; }
    p { font-size: 13px; margin: 0; color: var(--color-text-secondary, #4b5563); line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Lead 决策箱（UI 占位页）</h1>
    <p>未找到 app/inbox.html。请确认前端单文件 MCP App 已构建到插件目录的 app/inbox.html。</p>
  </div>
</body>
</html>
`;
}

/**
 * Read single-file MCP App inbox HTML with an in-memory cache keyed by
 * (filePath, stat.mtimeMs, stat.size). Invalidates automatically when the file
 * changes or is deleted, and falls back to the built-in placeholder page when missing.
 */
export function readInboxHtml(env = process.env) {
  const overridePath = env?.LEAD_MODE_APP_HTML;
  const candidates = [];
  if (typeof overridePath === 'string' && overridePath.trim()) {
    candidates.push(path.resolve(overridePath.trim()));
  }
  candidates.push(path.join(resolvePluginRoot(env), 'app', 'inbox.html'));

  for (const filePath of candidates) {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        inboxHtmlCache.delete(filePath);
        continue;
      }

      const cached = inboxHtmlCache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.html;
      }

      const html = fs.readFileSync(filePath, 'utf8');
      if (html.trim()) {
        inboxHtmlCache.set(filePath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          html,
        });
        return html;
      }
      inboxHtmlCache.delete(filePath);
    } catch {
      inboxHtmlCache.delete(filePath);
    }
  }

  return getFallbackInboxHtml();
}

export const TOOLS = [
  {
    name: 'lead_mode_status',
    description: '查询当前会话（或指定 conversation_id）的 Lead 模式激活状态、effort、待决策数量与任务概览。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；省略时自动从上下文或最近激活会话解析。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lead_mode_activate',
    description: '在当前根会话激活 Lead 模式：开启防误写守卫与 PreInvocation 提醒，并记录 effort 与工作目录（仅限根会话调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，根会话 ID；省略时尝试从 ANTIGRAVITY_SOURCE_METADATA 自动读取。',
        },
        effort: {
          type: 'string',
          description: '可选，当前任务代号/目录名（用于 .scratch/<effort>/），默认 default。',
        },
        cwd: {
          type: 'string',
          description: '可选，当前项目工作目录绝对路径（用于将任务板落盘到 .scratch/<effort>/tasks.json）。',
        },
        goal: {
          type: 'string',
          description: '可选，本轮一句话目标描述（显示在 Lead 决策箱顶部概览区）。',
        },
        allow_reports: {
          type: 'boolean',
          description: '可选，是否允许 Lead 根会话写入 reports/ 目录，默认 true。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lead_mode_deactivate',
    description: '退出当前会话的 Lead 模式，关闭防误写守卫与上下文注入（仅限根会话调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，根会话 ID；省略时自动解析当前唯一活跃会话，多活跃会话时必须显式传入。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lead_decision_post',
    description: '向待决策收件箱投递一条需要用户拍板的决策项，并在对话中渲染 Lead 决策箱卡片。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '决策简短标题。',
        },
        question: {
          type: 'string',
          description: '需要拍板的具体问题与背景说明。',
        },
        kind: {
          type: 'string',
          enum: ['single', 'multi', 'freeform'],
          description: '决策类型：single（单选）、multi（多选）、freeform（自由文本），默认 single。',
        },
        options: {
          type: 'array',
          description: '可选项列表（字符串或 { key, label, recommended } 对象）。',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  key: { type: 'string' },
                  label: { type: 'string' },
                  recommended: { type: 'boolean' },
                },
                required: ['label'],
              },
            ],
          },
        },
        reference: {
          type: 'string',
          description: '可选，相关文档、文件或设计链接参考。',
        },
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；多活跃会话时必须显式传入以防串台。',
        },
      },
      required: ['title', 'question'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: INBOX_RESOURCE_URI,
      },
    },
  },
  {
    name: 'lead_decision_list',
    description: '列出待决策收件箱与共享任务板状态，同时作为侧边栏「Lead 决策箱」入口。所有参数可选。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；省略时自动定位当前或最近激活会话。',
        },
        status: {
          type: 'string',
          enum: ['all', 'pending', 'answered', 'cleared'],
          description: '可选，按决策状态过滤文本摘要（structuredContent.items 始终返回完整列表），默认 all。',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: INBOX_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'Lead 决策箱',
          },
        ],
      },
    },
  },
  {
    name: 'lead_decision_answer',
    description: '回答一条待决策项（支持选项 key、1-based 序号或自由文本）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: ['string', 'integer'],
          description: '决策 ID（如 dec-1 或 1）。',
        },
        answer: {
          description: '回答内容（选项 key、1-based 序号、多选逗号分隔或数组、或自由文本）。',
          oneOf: [
            { type: 'string' },
            { type: 'number' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；多活跃会话时必须显式传入以防串台。',
        },
      },
      required: ['id', 'answer'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'lead_decision_clear',
    description: '清除或归档一条不再需要拍板的决策项。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: ['string', 'integer'],
          description: '决策 ID（如 dec-1 或 1）。',
        },
        reason: {
          type: 'string',
          description: '可选，清除原因说明。',
        },
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；多活跃会话时必须显式传入以防串台。',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'lead_task_create',
    description: '在共享任务板创建一条新任务，并自动检测与其他未完成任务的 write_scope 写作用域冲突。',
    inputSchema: {
      type: 'object',
      properties: {
        subject: {
          type: 'string',
          description: '任务标题。',
        },
        description: {
          type: 'string',
          description: '可选，任务详细说明与验收标准。',
        },
        owner: {
          type: 'string',
          description: '可选，负责该任务的子代理角色或成员名。',
        },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed', 'blocked'],
          description: '可选，初始状态，默认 pending。',
        },
        blocked_by: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，前置依赖任务 ID 列表。',
        },
        write_scope: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，允许该任务修改的文件或目录路径列表，用于写作用域冲突检测。',
        },
        priority: {
          type: 'string',
          enum: ['main', 'support', 'side'],
          description: '可选，任务优先级主次（main / support / side），默认 main。',
        },
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；多活跃会话时必须显式传入以防串台。',
        },
        cwd: {
          type: 'string',
          description: '可选，项目工作目录（覆盖会话默认值）。',
        },
        effort: {
          type: 'string',
          description: '可选，effort 目录名（覆盖会话默认值）。',
        },
      },
      required: ['subject'],
      additionalProperties: false,
    },
  },
  {
    name: 'lead_task_update',
    description: '更新共享任务板中的任务状态、负责人、依赖或写作用域，并检查未完成任务间的写作用域冲突。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: ['string', 'integer'],
          description: '任务 ID（如 task-1 或 1）。',
        },
        subject: {
          type: 'string',
          description: '可选，更新后的任务标题。',
        },
        description: {
          type: 'string',
          description: '可选，更新后的任务详细说明与验收标准。',
        },
        owner: {
          type: ['string', 'null'],
          description: '可选，更新后的负责成员名；传 null 或空字符串 "" 可清空旧归属。',
        },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed', 'blocked'],
          description: '可选，更新后的任务状态（pending / in_progress / completed / blocked）。',
        },
        blocked_by: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，覆盖更新的前置依赖任务 ID 列表。',
        },
        write_scope: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，覆盖更新的写作用域路径列表，并自动复查冲突。',
        },
        priority: {
          type: 'string',
          enum: ['main', 'support', 'side'],
          description: '可选，更新后的任务优先级（main / support / side）。',
        },
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；多活跃会话时必须显式传入以防串台。',
        },
        cwd: {
          type: 'string',
          description: '可选，项目工作目录（覆盖会话默认值）。',
        },
        effort: {
          type: 'string',
          description: '可选，effort 目录名（覆盖会话默认值）。',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'lead_task_list',
    description: '列出共享任务板中的任务，可按状态、负责人或优先级过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID；省略时自动解析当前或最近激活会话。',
        },
        status: {
          type: 'string',
          enum: ['all', 'pending', 'in_progress', 'completed', 'blocked'],
          description: '可选，按任务状态过滤，默认 all。',
        },
        owner: {
          type: 'string',
          description: '可选，按负责人名称过滤（不区分大小写）。',
        },
        priority: {
          type: 'string',
          enum: ['all', 'main', 'support', 'side'],
          description: '可选，按任务优先级过滤，默认 all。',
        },
        cwd: {
          type: 'string',
          description: '可选，项目工作目录（覆盖会话默认值）。',
        },
        effort: {
          type: 'string',
          description: '可选，effort 目录名（覆盖会话默认值）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lead_activity',
    description: '观测 Lead 根会话派出的子代理列表，或有界读取指定会话 transcript.jsonl 的最近活动摘要。仅在怀疑成员卡死需要排障时调用，严禁用于轮询进度。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，根会话 ID；省略时自动解析当前或最近激活会话。',
        },
        target_conversation_id: {
          type: 'string',
          description: '可选，要查看活动详情的具体子代理会话 ID。',
        },
        discover_only: {
          type: 'boolean',
          description: '可选，若为 true 仅发现子代理列表而不读取明细。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '可选，返回最近活动条数，默认 20。',
        },
        outcome: {
          type: 'string',
          enum: ['all', 'errors', 'tools', 'messages'],
          description: '可选，按事件类别过滤，默认 all。',
        },
      },
      additionalProperties: false,
    },
  },
];

const ANCHOR_MAX_BYTES = 16 * 1024;
const GOAL_MAX_LEN = 180;

function readBoundedFileText(filePath, maxBytes = ANCHOR_MAX_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return '';
    const readSize = Math.min(stat.size, maxBytes);
    const buffer = Buffer.allocUnsafe(readSize);
    let totalRead = 0;
    while (totalRead < readSize) {
      const n = fs.readSync(fd, buffer, totalRead, readSize - totalRead, totalRead);
      if (n === 0) break;
      totalRead += n;
    }
    return buffer.subarray(0, totalRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function extractGoalFromAnchorMarkdown(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  // Strip optional YAML frontmatter
  const content = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const lines = content.split(/\r?\n/);

  const cleanLine = (line) =>
    line
      .trim()
      .replace(/^[-*+]\s+/, '')
      .replace(/^>\s*/, '')
      .trim();

  const isIgnorable = (line) => {
    const t = line.trim();
    if (!t) return true;
    if (/^[-=*_`~]+$/.test(t)) return true;
    if (/^<!--.*-->$/.test(t)) return true;
    return false;
  };

  // 1. Look for heading: ## 目标 / ## 当前目标 / ## Goal
  for (let i = 0; i < lines.length; i += 1) {
    if (/^#{1,3}\s*(?:当前)?(?:目标|Goal)\s*$/i.test(lines[i].trim())) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const t = lines[j].trim();
        if (/^#{1,6}\s+/.test(t)) break;
        if (isIgnorable(t)) continue;
        const cleaned = cleanLine(t);
        if (cleaned) return truncateText(cleaned, GOAL_MAX_LEN);
      }
    }
  }

  // 2. Look for inline "目标：" / "当前目标：" / "Goal:"
  for (const line of lines) {
    const m = line.trim().match(/^(?:[-*+]\s*)?(?:\*\*)?(?:当前)?(?:目标|Goal)(?:\*\*)?\s*[：:]\s*(.+)$/i);
    if (m && m[1] && m[1].trim()) {
      return truncateText(m[1].trim(), GOAL_MAX_LEN);
    }
  }

  // 3. Fallback to first non-heading body line
  for (const line of lines) {
    const t = line.trim();
    if (isIgnorable(t) || /^#{1,6}\s+/.test(t)) continue;
    const cleaned = cleanLine(t);
    if (cleaned) return truncateText(cleaned, GOAL_MAX_LEN);
  }

  return null;
}

function resolveSessionGoalAndFocus(conversationId, state, appDataDir) {
  const transcriptSummary = conversationId
    ? extractSessionSummaryFromTranscript(conversationId, appDataDir)
    : { firstUserRequest: null, currentFocus: null, steps: [] };
  const currentFocus = transcriptSummary.currentFocus || null;
  const steps = Array.isArray(transcriptSummary.steps) ? transcriptSummary.steps : [];

  if (typeof state?.goal === 'string' && state.goal.trim()) {
    return {
      goal: truncateText(state.goal.trim(), GOAL_MAX_LEN),
      goalSource: 'session',
      currentFocus,
      steps,
    };
  }

  if (typeof state?.cwd === 'string' && state.cwd.trim() && typeof state?.effort === 'string' && state.effort.trim()) {
    const safeEffort = sanitizeEffort(state.effort);
    const anchorPath = path.join(state.cwd.trim(), '.scratch', safeEffort, 'anchor.md');
    try {
      if (fs.existsSync(anchorPath)) {
        const anchorText = readBoundedFileText(anchorPath, ANCHOR_MAX_BYTES);
        const anchorGoal = extractGoalFromAnchorMarkdown(anchorText);
        if (anchorGoal) {
          return {
            goal: anchorGoal,
            goalSource: 'anchor',
            currentFocus,
            steps,
          };
        }
      }
    } catch {
      // Fall through to transcript fallback
    }
  }

  if (transcriptSummary.firstUserRequest) {
    return {
      goal: transcriptSummary.firstUserRequest,
      goalSource: 'transcript',
      currentFocus,
      steps,
    };
  }

  return {
    goal: null,
    goalSource: null,
    currentFocus,
    steps,
  };
}

function formatStepStatusLabel(status) {
  if (status === 'done') return '已完成';
  if (status === 'in_progress') return '进行中';
  if (status === 'skipped') return '已跳过';
  if (status === 'failed') return '失败';
  return '待开始';
}

function formatSubagentStatusLabel(status) {
  if (status === 'running') return '运行中';
  if (status === 'reported') return '已汇报';
  return '空闲';
}

function formatActiveSessionsList(dataDir) {
  return listActiveSessions(dataDir).map((s) => ({
    conversationId: s.conversationId,
    effort: s.effort || null,
    goal: s.goal || null,
    updatedAt: s.updatedAt || null,
  }));
}

function formatDecisionLine(item) {
  const badge =
    item.status === 'pending'
      ? '[待拍板]'
      : item.status === 'answered'
        ? `[已拍板: ${item.answer}${item.answerLabel && item.answerLabel !== item.answer ? ` (${item.answerLabel})` : ''}]`
        : `[已清除: ${item.clearReason || ''}]`;
  return `- ${item.id} ${badge} ${item.title}`;
}

function formatTaskLine(task) {
  const owner = task.owner ? ` @${task.owner}` : '';
  const scope = task.write_scope?.length ? ` scope=[${task.write_scope.join(', ')}]` : '';
  return `- ${task.id} [${task.status}|${task.priority}] ${task.subject}${owner}${scope}`;
}

function formatConflictsText(conflicts) {
  if (!conflicts || conflicts.length === 0) return '';
  const lines = conflicts.map(
    (c) => `  - 与 ${c.taskId} (${c.subject}, ${c.status}${c.owner ? `, @${c.owner}` : ''}) 写作用域重叠：「${c.scopeA}」↔「${c.scopeB}」`,
  );
  return `\n警告：检测到 ${conflicts.length} 处写作用域冲突：\n${lines.join('\n')}`;
}

function getOpenPanelHint(dataDir) {
  const status = readRunningSidecarPanel(dataDir);
  return {
    openPanel: status.running ? status.link : null,
    sidecarRunning: status.running,
  };
}

function appendOpenPanelHint(text, openPanel) {
  if (!openPanel) return text;
  return `${text}\n侧边看板快捷入口：${openPanel}`;
}

export function okResult(text, structuredContent = undefined) {
  const res = {
    content: [{ type: 'text', text }],
  };
  if (structuredContent !== undefined) {
    res.structuredContent = structuredContent;
  }
  return res;
}

export function errResult(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: `错误：${message}` }],
  };
}

export function handleToolCall(name, args = {}, env = process.env) {
  const dataDir = resolveDataDir(env);
  const safeArgs = args && typeof args === 'object' ? args : {};

  try {
    switch (name) {
      case 'lead_mode_status': {
        const appDataDir = resolveAppDataDir(env);
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: false,
        });
        const state = conversationId ? readSessionState(conversationId, dataDir) : null;
        const active = Boolean(state?.active === true);
        const pendingCount = conversationId ? pendingDecisionCount(conversationId, dataDir) : 0;
        const { tasks, storagePath } = conversationId
          ? listTasks({ conversationId }, {}, dataDir)
          : { tasks: [], storagePath: null };
        const latest = readLatestActive(dataDir);
        const activeSessions = formatActiveSessionsList(dataDir);
        const { goal, goalSource, currentFocus, steps } = conversationId
          ? resolveSessionGoalAndFocus(conversationId, state, appDataDir)
          : { goal: null, goalSource: null, currentFocus: null, steps: [] };
        const subagentReport = conversationId
          ? inspectSubagentsStatus(conversationId, appDataDir)
          : { subagents: [] };
        const subagentCount = Array.isArray(subagentReport?.subagents)
          ? subagentReport.subagents.length
          : 0;

        const { openPanel, sidecarRunning } = getOpenPanelHint(dataDir);
        const summary = conversationId
          ? [
              `Lead 模式状态：${active ? '已激活' : '未激活'}`,
              `会话 ID：${conversationId}`,
              `effort：${state?.effort || '未设置'}`,
              ...(goal ? [`目标：${goal}`] : []),
              ...(currentFocus ? [`当前焦点：${currentFocus}`] : []),
              `cwd：${state?.cwd || '未设置'}`,
              `允许写 reports/：${state?.allowReports !== false ? '是' : '否'}`,
              `待决策项：${pendingCount} 条`,
              `任务板：共 ${tasks.length} 条`,
              `已发现子代理：${subagentCount} 个`,
              `活跃 Lead 会话：${activeSessions.length} 个`,
            ].join('\n')
          : '当前尚无任何 Lead 模式会话记录。调用 lead_mode_activate 可开启 Lead 模式。';

        return okResult(appendOpenPanelHint(summary, openPanel), {
          conversationId,
          active,
          effort: state?.effort || null,
          cwd: state?.cwd || null,
          allowReports: state?.allowReports !== false,
          goal,
          goalSource,
          currentFocus,
          pendingDecisions: pendingCount,
          taskCount: tasks.length,
          stepCount: steps.length,
          subagentCount,
          tasksStoragePath: storagePath,
          latestActive: latest,
          activeSessions,
          openPanel,
          sidecarRunning,
        });
      }

      case 'lead_mode_activate': {
        const meta = parseSourceMetadata(env);
        if (isSubagentMetadata(meta)) {
          return errResult(
            '禁止子代理调用 lead_mode_activate：当前会话为子代理（conversationId !== rootConversationId），不能修改 Lead 根会话状态。请在 Lead 根会话中激活。',
          );
        }

        const conversationId =
          (typeof safeArgs.conversation_id === 'string' && safeArgs.conversation_id.trim()) ||
          (typeof meta?.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
          (typeof meta?.conversationId === 'string' && meta.conversationId.trim()) ||
          null;

        if (!conversationId) {
          return errResult(
            '无法自动识别当前会话 ID（未设置 ANTIGRAVITY_SOURCE_METADATA）。请显式传入当前会话的 conversation_id 与工作区路径 cwd（例如：{ "conversation_id": "<当前会话ID>", "cwd": "<工作区绝对路径>" }）。',
          );
        }

        const state = activateLeadMode(
          {
            conversationId,
            effort: safeArgs.effort || 'default',
            cwd: safeArgs.cwd || null,
            allowReports: safeArgs.allow_reports !== false,
            goal: safeArgs.goal,
          },
          dataDir,
        );

        const { openPanel, sidecarRunning } = getOpenPanelHint(dataDir);
        const goalNote = state.goal ? `，goal: ${state.goal}` : '';
        return okResult(
          appendOpenPanelHint(
            `已在会话 ${state.conversationId} 激活 Lead 模式（effort: ${state.effort}${goalNote}，allowReports: ${state.allowReports}）。防误写守卫与 PreInvocation 上下文提醒已生效。`,
            openPanel,
          ),
          {
            conversationId: state.conversationId,
            active: state.active,
            effort: state.effort,
            cwd: state.cwd,
            goal: state.goal || null,
            allowReports: state.allowReports,
            activatedAt: state.activatedAt,
            openPanel,
            sidecarRunning,
          },
        );
      }

      case 'lead_mode_deactivate': {
        const meta = parseSourceMetadata(env);
        if (isSubagentMetadata(meta)) {
          return errResult(
            '禁止子代理调用 lead_mode_deactivate：当前会话为子代理（conversationId !== rootConversationId），不能关闭 Lead 根会话状态。请在 Lead 根会话中退出。',
          );
        }

        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: true,
        });
        if (!conversationId) {
          return errResult('未找到可退出的 Lead 会话，请显式传入 conversation_id。');
        }
        const state = deactivateLeadMode(conversationId, dataDir);
        return okResult(
          `已在会话 ${state.conversationId} 退出 Lead 模式。防误写守卫与上下文提醒已关闭。`,
          {
            conversationId: state.conversationId,
            active: state.active,
            deactivatedAt: state.deactivatedAt,
          },
        );
      }

      case 'lead_decision_post': {
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: true,
        });
        if (!conversationId) {
          return errResult('未找到目标会话 ID，请先激活 Lead 模式或传入 conversation_id。');
        }
        const { item, items } = postDecision(
          conversationId,
          {
            title: safeArgs.title,
            question: safeArgs.question,
            kind: safeArgs.kind || 'single',
            options: safeArgs.options || [],
            reference: safeArgs.reference || null,
          },
          dataDir,
        );
        const { openPanel, sidecarRunning } = getOpenPanelHint(dataDir);
        const pending = items.filter((d) => d.status === 'pending').length;
        const optLines = item.options.length
          ? `\n选项：\n${item.options.map((o, i) => `  ${i + 1}. [${o.key}] ${o.label}${o.recommended ? '（推荐）' : ''}`).join('\n')}`
          : '';
        return okResult(
          appendOpenPanelHint(
            `已投递决策项 ${item.id}：${item.title}\n问题：${item.question}${optLines}\n当前共有 ${pending} 条待拍板项。`,
            openPanel,
          ),
          {
            conversationId,
            item,
            items,
            openPanel,
            sidecarRunning,
          },
        );
      }

      case 'lead_decision_list': {
        const appDataDir = resolveAppDataDir(env);
        const hasExplicitConvId = Boolean(
          (typeof safeArgs.conversation_id === 'string' && safeArgs.conversation_id.trim()) ||
            (typeof safeArgs.conversationId === 'string' && safeArgs.conversationId.trim()),
        );
        const activeSessions = formatActiveSessionsList(dataDir);

        let conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: false,
        });
        let state = conversationId ? readSessionState(conversationId, dataDir) : null;

        // When no explicit conversation_id was passed and the resolved session is not active,
        // automatically switch to the latest active Lead session so the aux pane opened from
        // another tab still shows the running Lead session.
        if (!hasExplicitConvId && state?.active !== true && activeSessions.length > 0) {
          conversationId = activeSessions[0].conversationId;
          state = readSessionState(conversationId, dataDir);
        }

        const { openPanel, sidecarRunning } = getOpenPanelHint(dataDir);
        const rawStatus = typeof safeArgs.status === 'string' ? safeArgs.status.trim().toLowerCase() : '';
        const normalizedStatus = rawStatus && rawStatus !== 'all' ? rawStatus : null;

        if (!conversationId) {
          return okResult(
            '当前尚无激活的 Lead 会话或决策记录。可在对话中开启 Lead 模式后刷新此面板。',
            {
              conversationId: null,
              active: false,
              effort: null,
              cwd: null,
              goal: null,
              goalSource: null,
              currentFocus: null,
              statusFilter: normalizedStatus || null,
              items: [],
              tasks: [],
              steps: [],
              subagents: [],
              activeSessions,
              openPanel,
              sidecarRunning,
            },
          );
        }

        const active = Boolean(state?.active === true);
        const effort = state?.effort || null;
        const { goal, goalSource, currentFocus, steps } = resolveSessionGoalAndFocus(
          conversationId,
          state,
          appDataDir,
        );
        const subagentReport = inspectSubagentsStatus(conversationId, appDataDir);
        const subagents = Array.isArray(subagentReport?.subagents) ? subagentReport.subagents : [];

        // Always return the complete list in structuredContent.items so the MCP App UI
        // never drops resolved/pending tabs when a status filter is requested.
        const allItems = listDecisions(conversationId, { status: 'all' }, dataDir);
        const displayItems = normalizedStatus
          ? allItems.filter((item) => item.status === normalizedStatus)
          : allItems;
        const { tasks } = listTasks({ conversationId }, {}, dataDir);

        const headerLines = [
          `Lead 决策箱（会话 ${conversationId} | 状态：${active ? '已激活' : '未激活'} | effort：${effort || '未设置'}）`,
        ];
        if (goal) headerLines.push(`目标：${goal}`);
        if (currentFocus) headerLines.push(`当前焦点：${currentFocus}`);

        const decTitle = normalizedStatus
          ? `决策项（${displayItems.length}/${allItems.length}，过滤：${normalizedStatus}）`
          : `决策项（${displayItems.length}）`;
        const decBody = displayItems.length
          ? displayItems.map(formatDecisionLine).join('\n')
          : '（暂无决策项）';
        const taskBody = tasks.length
          ? tasks.map(formatTaskLine).join('\n')
          : '（暂无任务）';
        const doneStepsCount = steps.filter((s) => s.status === 'done').length;
        const stepsSection =
          steps.length > 0 && tasks.length === 0
            ? `\n\n进度清单（${doneStepsCount}/${steps.length}）：\n${steps
                .map((s) => `- [${formatStepStatusLabel(s.status)}] ${s.title}`)
                .join('\n')}`
            : '';
        const subagentSection = subagents.length
          ? `\n\n实时子代理（${subagents.length}）：\n${subagents
              .map(
                (s) =>
                  `- ${s.role || s.conversationId} [${formatSubagentStatusLabel(s.status)}]${s.lastSummary ? ` ${s.lastSummary}` : ''}`,
              )
              .join('\n')}`
          : '';

        return okResult(
          `${headerLines.join('\n')}\n\n${decTitle}：\n${decBody}\n\n共享任务板（${tasks.length}）：\n${taskBody}${stepsSection}${subagentSection}`,
          {
            conversationId,
            active,
            effort,
            cwd: state?.cwd || null,
            goal,
            goalSource,
            currentFocus,
            statusFilter: normalizedStatus || null,
            items: allItems,
            tasks,
            steps,
            subagents,
            activeSessions,
            openPanel,
            sidecarRunning,
          },
        );
      }

      case 'lead_decision_answer': {
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: true,
        });
        if (!conversationId) {
          return errResult('未找到目标会话 ID，请传入 conversation_id。');
        }
        const { item, items } = answerDecision(conversationId, safeArgs.id, safeArgs.answer, dataDir);
        const answerDisplay =
          item.answerLabel && item.answerLabel !== item.answer
            ? `${item.answer} (${item.answerLabel})`
            : item.answer;
        return okResult(
          `已记录决策 ${item.id}（${item.title}）的拍板结果：${answerDisplay}`,
          {
            conversationId,
            item,
            items,
          },
        );
      }

      case 'lead_decision_clear': {
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: true,
        });
        if (!conversationId) {
          return errResult('未找到目标会话 ID，请传入 conversation_id。');
        }
        const { item, items } = clearDecision(conversationId, safeArgs.id, safeArgs.reason || '', dataDir);
        return okResult(
          `已清除决策项 ${item.id}（${item.title}），原因：${item.clearReason}`,
          {
            conversationId,
            item,
            items,
          },
        );
      }

      case 'lead_task_create': {
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: true,
        });
        const { task, tasks, scopeConflicts, storagePath } = createTask(
          {
            conversationId,
            cwd: safeArgs.cwd || null,
            effort: safeArgs.effort || null,
          },
          {
            subject: safeArgs.subject,
            description: safeArgs.description || '',
            owner: safeArgs.owner || null,
            status: safeArgs.status || 'pending',
            blocked_by: safeArgs.blocked_by || [],
            write_scope: safeArgs.write_scope || [],
            priority: safeArgs.priority || 'main',
          },
          dataDir,
        );
        const { openPanel, sidecarRunning } = getOpenPanelHint(dataDir);
        return okResult(
          appendOpenPanelHint(
            `已创建任务 ${task.id}：${task.subject} [${task.status}|${task.priority}]${task.owner ? ` @${task.owner}` : ''}${formatConflictsText(scopeConflicts)}`,
            openPanel,
          ),
          {
            conversationId,
            task,
            tasks,
            scopeConflicts,
            storagePath,
            openPanel,
            sidecarRunning,
          },
        );
      }

      case 'lead_task_update': {
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: true,
        });
        const patch = {};
        for (const key of ['subject', 'description', 'owner', 'status', 'blocked_by', 'write_scope', 'priority']) {
          if (safeArgs[key] !== undefined) patch[key] = safeArgs[key];
        }
        const { task, tasks, scopeConflicts, storagePath } = updateTask(
          {
            conversationId,
            cwd: safeArgs.cwd || null,
            effort: safeArgs.effort || null,
          },
          safeArgs.id,
          patch,
          dataDir,
        );
        const { openPanel, sidecarRunning } = getOpenPanelHint(dataDir);
        return okResult(
          `已更新任务 ${task.id}：${task.subject} [${task.status}|${task.priority}]${task.owner ? ` @${task.owner}` : ''}${formatConflictsText(scopeConflicts)}`,
          {
            conversationId,
            task,
            tasks,
            scopeConflicts,
            storagePath,
            openPanel,
            sidecarRunning,
          },
        );
      }

      case 'lead_task_list': {
        const conversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: false,
        });
        const { tasks, effort, storagePath } = listTasks(
          {
            conversationId,
            cwd: safeArgs.cwd || null,
            effort: safeArgs.effort || null,
          },
          {
            status: safeArgs.status || 'all',
            owner: safeArgs.owner || null,
            priority: safeArgs.priority || 'all',
          },
          dataDir,
        );
        const body = tasks.length ? tasks.map(formatTaskLine).join('\n') : '（当前无匹配任务）';
        return okResult(
          `共享任务板（共 ${tasks.length} 条${effort ? ` | effort: ${effort}` : ''}）：\n${body}`,
          {
            conversationId,
            effort,
            tasks,
            storagePath,
          },
        );
      }

      case 'lead_activity': {
        const appDataDir = resolveAppDataDir(env);
        const rootConversationId = resolveConversationId(safeArgs, env, dataDir, {
          requireUnambiguousForWrite: false,
        });
        const discovery = rootConversationId
          ? inspectSubagentsStatus(rootConversationId, appDataDir)
          : { exists: false, transcriptPath: null, subagents: [], note: '未解析到根会话 ID。' };

        const targetId =
          (typeof safeArgs.target_conversation_id === 'string' && safeArgs.target_conversation_id.trim()) ||
          rootConversationId ||
          null;

        const activity =
          safeArgs.discover_only === true
            ? null
            : readRecentActivity(targetId, {
                limit: safeArgs.limit || 20,
                outcome: safeArgs.outcome || 'all',
                appDataDir,
              });

        const discoveredSubagents = Array.isArray(discovery?.subagents) ? discovery.subagents : [];
        const subagentLines = discoveredSubagents.length
          ? discoveredSubagents
              .map(
                (s) =>
                  `- ${s.conversationId} (${s.role || '未知角色'} / ${s.typeName || 'subagent'}) [${formatSubagentStatusLabel(s.status)}]${s.lastSummary ? ` ${s.lastSummary}` : ''}`,
              )
              .join('\n')
          : `（未在根会话日志中发现子代理${discovery?.note ? `：${discovery.note}` : ''}）`;

        let activitySection = '';
        if (activity) {
          const entries = Array.isArray(activity.entries) ? activity.entries : [];
          if (!activity.exists) {
            activitySection = `\n\n最近活动（${targetId || '无'}）：${activity.note || '未找到会话日志。'}`;
          } else if (entries.length === 0) {
            activitySection = `\n\n最近活动（${targetId}，扫描 ${activity.totalScanned || 0} 行）：无匹配条目`;
          } else {
            const lines = entries.map(
              (e) => `- [${e.kind}${e.isError ? ':ERR' : ''}] ${e.summary}`,
            );
            activitySection = `\n\n最近活动（${targetId}，展示 ${entries.length}/${activity.totalScanned || 0} 行）：\n${lines.join('\n')}`;
          }
        }

        return okResult(
          `已发现子代理（${discoveredSubagents.length}）：\n${subagentLines}${activitySection}`,
          {
            rootConversationId: rootConversationId || null,
            targetConversationId: targetId,
            subagents: discoveredSubagents,
            discoveryNote: discovery?.note || null,
            activity,
          },
        );
      }

      default:
        return errResult(`未知工具：${name}`);
    }
  } catch (err) {
    return errResult(err instanceof Error ? err.message : String(err));
  }
}
