#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pendingDecisionCount } from '../lib/decisions.mjs';
import { detectSourceContext, resolveDataDir } from '../lib/state.mjs';

export function buildLeadRootReminder({ effort, pendingCount }) {
  const effortLabel = effort || 'default';
  const base =
    `[Lead 模式已激活 | effort: ${effortLabel}] 当前为 Lead 根会话：请专注任务拆解、协调与验收，切勿直接改业务文件（仅可写 .scratch/、reports/ 与 artifact 目录，业务改动请通过 invoke_subagent 委派执行成员）。`;
  if (pendingCount > 0) {
    return `${base} 待决策收件箱有 ${pendingCount} 条待拍板项，请优先提示用户拍板或调用 lead_decision_list 查看。`;
  }
  return base;
}

export function buildTeammateClosingSection({ effort }) {
  const effortLabel = effort || 'default';
  return (
    `[TEAMMATE_CLOSING_SECTION | effort: ${effortLabel}] 你是 Lead 派出的执行成员，请直接动手完成指派任务。` +
    `第一步先建立 .scratch/${effortLabel}/worklog-<mate>.md 记录进展与关键发现；` +
    `收尾汇报必须标注 4 态标签之一（DONE / DONE_WITH_CONCERNS / BLOCKED / NEEDS_CONTEXT），并包含四块内容：` +
    `1) 完成了什么 2) 验证证据 3) 改动清单 4) 风险或阻塞项。`
  );
}

/**
 * Evaluate Antigravity PreInvocation hook payload.
 * Returns strict protojson-compatible object:
 *  - {} (no injection)
 *  - { injectSteps: [{ systemMessage: { systemMessage: "..." } }] }
 */
export function evaluatePreInvocation(
  stdinPayload = {},
  env = process.env,
  dataDir = resolveDataDir(env),
) {
  // Only inject at invocationNum === 0 to avoid repeating after tool calls
  if (stdinPayload?.invocationNum !== 0) {
    return {};
  }

  const ctx = detectSourceContext(stdinPayload, env, dataDir);

  if (ctx.isLeadRoot) {
    const pendingCount = pendingDecisionCount(ctx.currentId, dataDir);
    const message = buildLeadRootReminder({
      effort: ctx.state?.effort,
      pendingCount,
    });
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    };
  }

  if (ctx.isLeadTeammate) {
    const message = buildTeammateClosingSection({
      effort: ctx.state?.effort,
    });
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    };
  }

  // Normal inactive session: zero context overhead
  return {};
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}\n');
      return;
    }
    const payload = JSON.parse(raw);
    const result = evaluatePreInvocation(payload, process.env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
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
  main();
}
