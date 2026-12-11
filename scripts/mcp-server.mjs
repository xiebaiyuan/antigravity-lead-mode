#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  discoverSubagents,
  readRecentActivity,
  resolveAppDataDir,
} from '../lib/activity.mjs';
import {
  answerDecision,
  clearDecision,
  listDecisions,
  pendingDecisionCount,
  postDecision,
} from '../lib/decisions.mjs';
import {
  activateLeadMode,
  deactivateLeadMode,
  parseSourceMetadata,
  readLatestActive,
  readSessionState,
  resolveConversationId,
  resolveDataDir,
} from '../lib/state.mjs';
import {
  createTask,
  listTasks,
  updateTask,
} from '../lib/tasks.mjs';

const SERVER_NAME = 'antigravity-lead-mode';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const INBOX_RESOURCE_URI = 'ui://lead-mode/inbox.html';
const MCP_APP_MIME = 'text/html;profile=mcp-app';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePluginRoot(env = process.env) {
  const raw = env?.PLUGIN_ROOT;
  if (typeof raw === 'string' && raw.trim() && !/\$\{[A-Z0-9_]+\}/.test(raw)) {
    return path.resolve(raw.trim());
  }
  return path.resolve(__dirname, '..');
}

function logErr(msg) {
  process.stderr.write(`[lead-mode-mcp] ${msg}\n`);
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

function readInboxHtml(env = process.env) {
  const overridePath = env?.LEAD_MODE_APP_HTML;
  const candidates = [];
  if (typeof overridePath === 'string' && overridePath.trim()) {
    candidates.push(path.resolve(overridePath.trim()));
  }
  candidates.push(path.join(resolvePluginRoot(env), 'app', 'inbox.html'));

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const html = fs.readFileSync(filePath, 'utf8');
        if (html.trim()) return html;
      }
    } catch {
      // fall through to next candidate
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
    description: '在当前根会话激活 Lead 模式：开启防误写守卫与 PreInvocation 提醒，并记录 effort 与工作目录。',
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
          description: '可选，当前项目工作目录绝对路径。',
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
    description: '退出当前会话的 Lead 模式，关闭防误写守卫与上下文注入。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: '可选，根会话 ID；省略时自动解析当前或最近激活会话。',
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
          description: '可选，目标会话 ID。',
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
          description: '可选，按决策状态过滤，默认 all。',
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
          type: 'string',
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
          description: '可选，目标会话 ID。',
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
          type: 'string',
          description: '决策 ID（如 dec-1 或 1）。',
        },
        reason: {
          type: 'string',
          description: '可选，清除原因说明。',
        },
        conversation_id: {
          type: 'string',
          description: '可选，目标会话 ID。',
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
          description: '可选，目标会话 ID。',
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
          type: 'string',
          description: '任务 ID（如 task-1 或 1）。',
        },
        subject: { type: 'string' },
        description: { type: 'string' },
        owner: { type: 'string' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed', 'blocked'],
        },
        blocked_by: {
          type: 'array',
          items: { type: 'string' },
        },
        write_scope: {
          type: 'array',
          items: { type: 'string' },
        },
        priority: {
          type: 'string',
          enum: ['main', 'support', 'side'],
        },
        conversation_id: { type: 'string' },
        cwd: { type: 'string' },
        effort: { type: 'string' },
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
        conversation_id: { type: 'string' },
        status: {
          type: 'string',
          enum: ['all', 'pending', 'in_progress', 'completed', 'blocked'],
        },
        owner: { type: 'string' },
        priority: {
          type: 'string',
          enum: ['all', 'main', 'support', 'side'],
        },
        cwd: { type: 'string' },
        effort: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lead_activity',
    description: '观测 Lead 根会话派出的子代理列表，或有界读取指定会话 transcript.jsonl 的最近活动摘要。',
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

function okResult(text, structuredContent = undefined) {
  const res = {
    content: [{ type: 'text', text }],
  };
  if (structuredContent !== undefined) {
    res.structuredContent = structuredContent;
  }
  return res;
}

function errResult(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: `错误：${message}` }],
  };
}

export function handleToolCall(name, args = {}, env = process.env) {
  const dataDir = resolveDataDir(env);
  const safeArgs = args && typeof args === 'object' ? args : {};

  switch (name) {
    case 'lead_mode_status': {
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
      const state = conversationId ? readSessionState(conversationId, dataDir) : null;
      const active = Boolean(state?.active === true);
      const pendingCount = conversationId ? pendingDecisionCount(conversationId, dataDir) : 0;
      const { tasks, storagePath } = conversationId
        ? listTasks({ conversationId }, {}, dataDir)
        : { tasks: [], storagePath: null };
      const latest = readLatestActive(dataDir);

      const summary = conversationId
        ? [
            `Lead 模式状态：${active ? '已激活' : '未激活'}`,
            `会话 ID：${conversationId}`,
            `effort：${state?.effort || '未设置'}`,
            `cwd：${state?.cwd || '未设置'}`,
            `允许写 reports/：${state?.allowReports !== false ? '是' : '否'}`,
            `待决策项：${pendingCount} 条`,
            `任务板：共 ${tasks.length} 条`,
          ].join('\n')
        : '当前尚无任何 Lead 模式会话记录。调用 lead_mode_activate 可开启 Lead 模式。';

      return okResult(summary, {
        conversationId,
        active,
        effort: state?.effort || null,
        cwd: state?.cwd || null,
        allowReports: state?.allowReports !== false,
        pendingDecisions: pendingCount,
        taskCount: tasks.length,
        tasksStoragePath: storagePath,
        latestActive: latest,
      });
    }

    case 'lead_mode_activate': {
      const meta = parseSourceMetadata(env);
      const conversationId =
        (typeof safeArgs.conversation_id === 'string' && safeArgs.conversation_id.trim()) ||
        (typeof meta?.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
        (typeof meta?.conversationId === 'string' && meta.conversationId.trim()) ||
        null;

      if (!conversationId) {
        return errResult('无法自动识别 conversation_id（未设置 ANTIGRAVITY_SOURCE_METADATA），请显式传入 conversation_id 参数。');
      }

      const state = activateLeadMode(
        {
          conversationId,
          effort: safeArgs.effort || 'default',
          cwd: safeArgs.cwd || null,
          allowReports: safeArgs.allow_reports !== false,
        },
        dataDir,
      );

      return okResult(
        `已在会话 ${state.conversationId} 激活 Lead 模式（effort: ${state.effort}，allowReports: ${state.allowReports}）。防误写守卫与 PreInvocation 上下文提醒已生效。`,
        {
          conversationId: state.conversationId,
          active: state.active,
          effort: state.effort,
          cwd: state.cwd,
          allowReports: state.allowReports,
          activatedAt: state.activatedAt,
        },
      );
    }

    case 'lead_mode_deactivate': {
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      const pending = items.filter((d) => d.status === 'pending').length;
      const optLines = item.options.length
        ? `\n选项：\n${item.options.map((o, i) => `  ${i + 1}. [${o.key}] ${o.label}${o.recommended ? '（推荐）' : ''}`).join('\n')}`
        : '';
      return okResult(
        `已投递决策项 ${item.id}：${item.title}\n问题：${item.question}${optLines}\n当前共有 ${pending} 条待拍板项。`,
        {
          conversationId,
          item,
          items,
        },
      );
    }

    case 'lead_decision_list': {
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
      const statusFilter = safeArgs.status || 'all';
      if (!conversationId) {
        return okResult(
          '当前尚无激活的 Lead 会话或决策记录。可在对话中开启 Lead 模式后刷新此面板。',
          {
            conversationId: null,
            active: false,
            effort: null,
            items: [],
            tasks: [],
          },
        );
      }

      const state = readSessionState(conversationId, dataDir);
      const active = Boolean(state?.active === true);
      const effort = state?.effort || null;
      const items = listDecisions(conversationId, { status: statusFilter }, dataDir);
      const { tasks } = listTasks({ conversationId }, {}, dataDir);

      const header = `Lead 决策箱（会话 ${conversationId} | 状态：${active ? '已激活' : '未激活'} | effort：${effort || '未设置'}）`;
      const decBody = items.length
        ? items.map(formatDecisionLine).join('\n')
        : '（暂无决策项）';
      const taskBody = tasks.length
        ? tasks.map(formatTaskLine).join('\n')
        : '（暂无任务）';

      return okResult(
        `${header}\n\n决策项（${items.length}）：\n${decBody}\n\n共享任务板（${tasks.length}）：\n${taskBody}`,
        {
          conversationId,
          active,
          effort,
          items,
          tasks,
        },
      );
    }

    case 'lead_decision_answer': {
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      return okResult(
        `已创建任务 ${task.id}：${task.subject} [${task.status}|${task.priority}]${task.owner ? ` @${task.owner}` : ''}${formatConflictsText(scopeConflicts)}`,
        {
          conversationId,
          task,
          tasks,
          scopeConflicts,
          storagePath,
        },
      );
    }

    case 'lead_task_update': {
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      return okResult(
        `已更新任务 ${task.id}：${task.subject} [${task.status}|${task.priority}]${task.owner ? ` @${task.owner}` : ''}${formatConflictsText(scopeConflicts)}`,
        {
          conversationId,
          task,
          tasks,
          scopeConflicts,
          storagePath,
        },
      );
    }

    case 'lead_task_list': {
      const conversationId = resolveConversationId(safeArgs, env, dataDir);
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
      const rootConversationId = resolveConversationId(safeArgs, env, dataDir);
      const discovery = rootConversationId
        ? discoverSubagents(rootConversationId, appDataDir)
        : { exists: false, transcriptPath: null, subagents: [], note: '未解析到根会话 ID。' };

      const targetId =
        (typeof safeArgs.target_conversation_id === 'string' && safeArgs.target_conversation_id.trim()) ||
        rootConversationId;

      const activity =
        safeArgs.discover_only === true
          ? null
          : readRecentActivity(targetId, {
              limit: safeArgs.limit || 20,
              outcome: safeArgs.outcome || 'all',
              appDataDir,
            });

      const subagentLines = discovery.subagents.length
        ? discovery.subagents
            .map((s) => `- ${s.conversationId} (${s.role || '未知角色'} / ${s.typeName || 'subagent'})`)
            .join('\n')
        : `（未在根会话日志中发现子代理${discovery.note ? `：${discovery.note}` : ''}）`;

      let activitySection = '';
      if (activity) {
        if (!activity.exists) {
          activitySection = `\n\n最近活动（${targetId || '无'}）：${activity.note}`;
        } else if (activity.entries.length === 0) {
          activitySection = `\n\n最近活动（${targetId}，扫描 ${activity.totalScanned} 行）：无匹配条目`;
        } else {
          const lines = activity.entries.map(
            (e) => `- [${e.kind}${e.isError ? ':ERR' : ''}] ${e.summary}`,
          );
          activitySection = `\n\n最近活动（${targetId}，展示 ${activity.entries.length}/${activity.totalScanned} 行）：\n${lines.join('\n')}`;
        }
      }

      return okResult(
        `已发现子代理（${discovery.subagents.length}）：\n${subagentLines}${activitySection}`,
        {
          rootConversationId,
          targetConversationId: targetId,
          subagents: discovery.subagents,
          discoveryNote: discovery.note || null,
          activity,
        },
      );
    }

    default:
      return errResult(`未知工具：${name}`);
  }
}

export function handleJsonRpcMessage(message, env = process.env) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: message?.id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const { id, method, params } = message;
  const isNotification = id === undefined;

  if (typeof method !== 'string') {
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Missing method' },
    };
  }

  // Handle notifications without sending a response
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientVersion = typeof params?.protocolVersion === 'string'
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          },
        };
      }

      case 'ping':
        return {
          jsonrpc: '2.0',
          id,
          result: {},
        };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOLS,
          },
        };

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof toolName !== 'string' || !toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'tools/call requires params.name' },
          };
        }
        const toolResult = handleToolCall(toolName, toolArgs, env);
        return {
          jsonrpc: '2.0',
          id,
          result: toolResult,
        };
      }

      case 'resources/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: INBOX_RESOURCE_URI,
                name: 'Lead 决策箱',
                description: 'Antigravity Lead Mode 交互式待决策收件箱与共享任务板面板。',
                mimeType: MCP_APP_MIME,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        };

      case 'resources/read': {
        const uri = params?.uri;
        if (uri !== INBOX_RESOURCE_URI) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown resource URI: ${uri}` },
          };
        }
        const html = readInboxHtml(env);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: INBOX_RESOURCE_URI,
                mimeType: MCP_APP_MIME,
                text: html,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        };
      }

      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  } catch (err) {
    if (isNotification) return null;
    if (method === 'tools/call') {
      return {
        jsonrpc: '2.0',
        id,
        result: errResult(err instanceof Error ? err.message : String(err)),
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Dual-mode Stdio frame parser supporting both:
 *  - Standard MCP newline-delimited JSON (NDJSON)
 *  - LSP-style Content-Length framed JSON-RPC messages
 */
export function createStdioParser(onMessage, onParseError) {
  let buffer = Buffer.alloc(0);

  function trimLeadingWhitespace() {
    let offset = 0;
    while (offset < buffer.length) {
      const b = buffer[offset];
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
        offset += 1;
      } else {
        break;
      }
    }
    if (offset > 0) {
      buffer = buffer.subarray(offset);
    }
  }

  function drain() {
    while (buffer.length > 0) {
      trimLeadingWhitespace();
      if (buffer.length === 0) return;

      // Check for Content-Length header framing
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        let sepIdx = buffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buffer.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) return; // Wait for full headers

        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const match = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          onParseError?.(new Error('Invalid Content-Length header'));
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLength) return; // Wait for full body

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        try {
          onMessage(JSON.parse(bodyText));
        } catch (err) {
          onParseError?.(err);
        }
        continue;
      }

      // Standard NDJSON line framing
      const nlIdx = buffer.indexOf(0x0a); // '\n'
      if (nlIdx === -1) return; // Wait for newline
      const lineText = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!lineText) continue;
      try {
        onMessage(JSON.parse(lineText));
      } catch (err) {
        onParseError?.(err);
      }
    }
  }

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buffer = Buffer.concat([buffer, buf]);
      drain();
    },
    flush() {
      const remaining = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (!remaining) return;
      if (/^content-length\s*:/i.test(remaining)) return;
      try {
        onMessage(JSON.parse(remaining));
      } catch (err) {
        onParseError?.(err);
      }
    },
  };
}

function startStdioServer() {
  const send = (payload) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const parser = createStdioParser(
    (msg) => {
      const response = handleJsonRpcMessage(msg, process.env);
      if (response) send(response);
    },
    (err) => {
      logErr(`JSON parse error: ${err?.message || err}`);
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
    },
  );

  process.stdin.on('data', (chunk) => parser.push(chunk));
  process.stdin.on('end', () => parser.flush());
  process.stdin.on('error', (err) => logErr(`stdin error: ${err?.message || err}`));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  startStdioServer();
}
