#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMainModule, readStdin } from '../lib/cli-utils.mjs';

const UNRESOLVED_PLACEHOLDER_RE = /\$\{[A-Z0-9_]+\}/;

let stateMod = null;
let decisionsMod = null;

function resolveDataDirFast(env = process.env) {
  const candidates = [env?.LEAD_MODE_DATA_DIR, env?.PLUGIN_DATA];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || UNRESOLVED_PLACEHOLDER_RE.test(trimmed)) continue;
    return path.resolve(trimmed);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-lead-mode');
}

function hasSessionsDir(dataDir) {
  if (!dataDir) return false;
  try {
    return fs.existsSync(path.join(dataDir, 'sessions'));
  } catch {
    return false;
  }
}

async function ensureDepsLoaded() {
  if (!stateMod || !decisionsMod) {
    [stateMod, decisionsMod] = await Promise.all([
      import('../lib/state.mjs'),
      import('../lib/decisions.mjs'),
    ]);
  }
}

const IS_MAIN = isMainModule(import.meta.url);

// When imported as a module (e.g., by tests), eagerly load dependencies so
// synchronous callers of `evaluatePreInvocation` continue working seamlessly.
// When invoked directly as a CLI hook, defer loading until invocationNum === 0
// and `sessions/` exists so hot-path calls never load state/decisions/crypto.
if (!IS_MAIN) {
  await ensureDepsLoaded();
}

export function buildLeadRootReminder({ effort, pendingCount, openPanelLink = null }) {
  const effortLabel = effort || 'default';
  let message =
    `[Lead 模式已激活 | effort: ${effortLabel}] 当前为 Lead 根会话：请专注任务拆解、协调与验收，切勿直接改业务文件（仅可写 .scratch/、reports/ 与 artifact 目录，业务改动请通过 invoke_subagent 委派执行成员）。`;
  if (pendingCount > 0) {
    message += ` 待决策收件箱有 ${pendingCount} 条待拍板项，请优先提示用户拍板或调用 lead_decision_list 查看。`;
  }
  if (typeof openPanelLink === 'string' && openPanelLink.trim()) {
    message += ` 派发子代理、建任务或投决策后，在回复末尾单独一行附上 ${openPanelLink.trim()} 供用户一键打开侧边看板。`;
  }
  return message;
}

export function buildTeammateClosingSection({ effort }) {
  const effortLabel = effort || 'default';
  return (
    `[TEAMMATE_CLOSING_SECTION | effort: ${effortLabel}] 你是 Lead 派出的执行成员，请直接动手完成指派任务。` +
    `具写权限的执行成员第一步先建立 .scratch/${effortLabel}/worklog-<mate>.md；只读成员无需建档。` +
    `收尾汇报必须标注 4 态标签之一（DONE / DONE_WITH_CONCERNS / BLOCKED / NEEDS_CONTEXT），并包含四块内容：` +
    `1) 结论 2) 文件清单 3) 验收输出 4) 偏离规格的地方。`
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
  dataDir = undefined,
) {
  // Only inject at invocationNum === 0 to avoid repeating after tool calls
  if (stdinPayload?.invocationNum !== 0) {
    return {};
  }

  const effectiveDataDir =
    dataDir ?? (stateMod ? stateMod.resolveDataDir(env) : resolveDataDirFast(env));

  // Fast prune when Lead mode has never been activated in this dataDir
  if (!hasSessionsDir(effectiveDataDir)) {
    return {};
  }

  const ctx = stateMod.detectSourceContext(stdinPayload, env, effectiveDataDir);

  if (ctx.isLeadRoot) {
    const pendingCount = decisionsMod.pendingDecisionCount(ctx.currentId, effectiveDataDir);
    const panel = stateMod.readRunningSidecarPanel(effectiveDataDir);
    const message = buildLeadRootReminder({
      effort: ctx.state?.effort,
      pendingCount,
      openPanelLink: panel.running ? panel.link : null,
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

async function main() {
  try {
    const raw = await readStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}\n');
      return;
    }
    const payload = JSON.parse(raw);

    // Cold-start fast prune: exit immediately without loading state.mjs / decisions.mjs
    if (payload?.invocationNum !== 0) {
      process.stdout.write('{}\n');
      return;
    }

    const dataDir = resolveDataDirFast(process.env);
    if (!hasSessionsDir(dataDir)) {
      process.stdout.write('{}\n');
      return;
    }

    await ensureDepsLoaded();
    const result = evaluatePreInvocation(payload, process.env, dataDir);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

if (IS_MAIN) {
  main();
}
