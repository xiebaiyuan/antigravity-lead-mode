import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MAX_LINES = 400;
export const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MiB
export const MAX_SUMMARY_LEN = 240;

export function resolveAppDataDir(env = process.env) {
  if (typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    return path.resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getTranscriptPath(conversationId, appDataDir = resolveAppDataDir()) {
  return path.join(
    appDataDir,
    'brain',
    String(conversationId),
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
}

export function truncateText(input, maxLen = MAX_SUMMARY_LEN) {
  if (input === null || input === undefined) return '';
  const text = (typeof input === 'string' ? input : JSON.stringify(input))
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Bounded tail reader for large JSONL transcripts.
 */
export function readTailLines(filePath, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize === 0) return [];
    const readSize = Math.min(fileSize, maxBytes);
    const startOffset = fileSize - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    fs.readSync(fd, buffer, 0, readSize, startOffset);

    let text = buffer.toString('utf8');
    // If we started mid-file, drop the first potentially truncated line
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length <= maxLines) return lines;
    return lines.slice(lines.length - maxLines);
  } finally {
    fs.closeSync(fd);
  }
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractSubagentInfoFromObject(obj, out, pendingInvocations) {
  if (!obj || typeof obj !== 'object') return;

  // Check if this object represents an invoke_subagent tool call
  const toolName = obj.name || obj.toolName || obj.tool_name || obj.tool;
  const callId = obj.id || obj.toolCallId || obj.tool_call_id || obj.callId;
  const args = obj.args || obj.arguments || obj.input;
  const timestamp = obj.timestamp || obj.createdAt || obj.time || null;

  if (toolName === 'invoke_subagent' && args && typeof args === 'object') {
    const meta = {
      role: args.Role || args.role || null,
      typeName: args.TypeName || args.typeName || args.type_name || null,
      invokedAt: timestamp,
    };
    if (callId) {
      pendingInvocations.set(String(callId), meta);
    }
    const directConvId =
      obj.result?.conversationId ||
      obj.output?.conversationId ||
      obj.conversationId;
    if (typeof directConvId === 'string' && directConvId.trim()) {
      out.set(directConvId.trim(), {
        conversationId: directConvId.trim(),
        role: meta.role,
        typeName: meta.typeName,
        invokedAt: meta.invokedAt,
      });
    }
  }

  // Check if this object represents a tool result matching an invoke_subagent call
  const resultCallId = obj.toolCallId || obj.tool_call_id || obj.callId || obj.id;
  if (resultCallId && pendingInvocations.has(String(resultCallId))) {
    const meta = pendingInvocations.get(String(resultCallId));
    const candidatePayload = obj.result ?? obj.output ?? obj.response ?? obj.content ?? obj;
    let convId = null;
    if (candidatePayload && typeof candidatePayload === 'object' && typeof candidatePayload.conversationId === 'string') {
      convId = candidatePayload.conversationId;
    } else if (typeof candidatePayload === 'string') {
      const parsed = tryParseJson(candidatePayload);
      if (parsed && typeof parsed.conversationId === 'string') {
        convId = parsed.conversationId;
      } else {
        const match = candidatePayload.match(/conversationId["'\s:=]+([a-zA-Z0-9_-]{8,})/i);
        if (match) convId = match[1];
      }
    }
    if (convId) {
      out.set(convId, {
        conversationId: convId,
        role: meta.role,
        typeName: meta.typeName,
        invokedAt: meta.invokedAt || timestamp,
      });
    }
  }

  // Recurse into nested arrays / objects
  if (Array.isArray(obj)) {
    for (const item of obj) {
      extractSubagentInfoFromObject(item, out, pendingInvocations);
    }
    return;
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val && typeof val === 'object') {
      extractSubagentInfoFromObject(val, out, pendingInvocations);
    }
  }
}

/**
 * Discover subagents invoked from a root conversation by bounded scanning of transcript.jsonl.
 */
export function discoverSubagents(rootConversationId, appDataDir = resolveAppDataDir()) {
  if (!rootConversationId) {
    return {
      exists: false,
      transcriptPath: null,
      subagents: [],
      note: '未提供 rootConversationId。',
    };
  }
  const transcriptPath = getTranscriptPath(rootConversationId, appDataDir);
  if (!fs.existsSync(transcriptPath)) {
    return {
      exists: false,
      transcriptPath,
      subagents: [],
      note: `未找到根会话日志：${transcriptPath}`,
    };
  }

  const lines = readTailLines(transcriptPath, 2000, 4 * 1024 * 1024);
  const found = new Map();
  const pendingInvocations = new Map();

  for (const line of lines) {
    if (!line.includes('invoke_subagent') && pendingInvocations.size === 0) {
      continue;
    }
    const parsed = tryParseJson(line);
    if (!parsed) continue;
    extractSubagentInfoFromObject(parsed, found, pendingInvocations);

    // Fallback regex extraction when tool result text embeds conversationId alongside Role/TypeName
    if (line.includes('invoke_subagent')) {
      const idMatch = line.match(/"conversationId"\s*:\s*"([^"]+)"/);
      if (idMatch && idMatch[1] && idMatch[1] !== rootConversationId && !found.has(idMatch[1])) {
        const roleMatch = line.match(/"Role"\s*:\s*"([^"]+)"/);
        const typeMatch = line.match(/"TypeName"\s*:\s*"([^"]+)"/);
        found.set(idMatch[1], {
          conversationId: idMatch[1],
          role: roleMatch ? roleMatch[1] : null,
          typeName: typeMatch ? typeMatch[1] : null,
          invokedAt: parsed.timestamp || null,
        });
      }
    }
  }

  return {
    exists: true,
    transcriptPath,
    subagents: Array.from(found.values()),
  };
}

function classifyTranscriptRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const timestamp = record.timestamp || record.createdAt || record.time || null;
  const rawError = record.error || record.err || (record.isError ? (record.message || record.output || 'error') : null);
  const toolName =
    record.toolName ||
    record.tool_name ||
    record.toolCall?.name ||
    record.tool?.name ||
    (record.type === 'tool_call' || record.type === 'tool_result' ? record.name : null) ||
    null;

  if (rawError) {
    return {
      kind: 'error',
      timestamp,
      tool: toolName,
      isError: true,
      summary: truncateText(
        `${toolName ? `[${toolName}] ` : ''}${typeof rawError === 'string' ? rawError : JSON.stringify(rawError)}`,
      ),
    };
  }

  if (toolName) {
    const argsOrOutput =
      record.toolCall?.args ??
      record.args ??
      record.arguments ??
      record.result ??
      record.output ??
      record.summary ??
      '';
    const isResult = record.type === 'tool_result' || record.result !== undefined || record.output !== undefined;
    return {
      kind: isResult ? 'tool_result' : 'tool_call',
      timestamp,
      tool: toolName,
      isError: false,
      summary: truncateText(`[${toolName}] ${typeof argsOrOutput === 'string' ? argsOrOutput : JSON.stringify(argsOrOutput)}`),
    };
  }

  // Handle nested toolCalls array in a single transcript line
  if (Array.isArray(record.toolCalls) && record.toolCalls.length > 0) {
    const names = record.toolCalls.map((tc) => tc?.name || tc?.toolName || 'tool').join(', ');
    return {
      kind: 'tool_call',
      timestamp,
      tool: names,
      isError: false,
      summary: truncateText(`调用工具：${names}`),
    };
  }

  const role = record.role || record.author || record.type || null;
  const textContent =
    (typeof record.text === 'string' && record.text) ||
    (typeof record.message === 'string' && record.message) ||
    (typeof record.content === 'string' && record.content) ||
    (Array.isArray(record.content)
      ? record.content
          .map((part) => (typeof part === 'string' ? part : part?.text || ''))
          .filter(Boolean)
          .join(' ')
      : '');

  if (textContent) {
    const kind =
      role === 'assistant' || role === 'model'
        ? 'assistant_message'
        : role === 'user'
          ? 'user_message'
          : 'event';
    return {
      kind,
      timestamp,
      tool: null,
      isError: false,
      summary: truncateText(textContent),
    };
  }

  return {
    kind: 'event',
    timestamp,
    tool: null,
    isError: false,
    summary: truncateText(record),
  };
}

function matchesOutcomeFilter(entry, outcome) {
  if (!outcome || outcome === 'all') return true;
  if (outcome === 'error' || outcome === 'errors') return entry.isError || entry.kind === 'error';
  if (outcome === 'tool' || outcome === 'tools') {
    return entry.kind === 'tool_call' || entry.kind === 'tool_result' || Boolean(entry.tool);
  }
  if (outcome === 'message' || outcome === 'messages' || outcome === 'reply') {
    return entry.kind === 'assistant_message' || entry.kind === 'user_message';
  }
  return true;
}

/**
 * Read bounded recent activity from a conversation's transcript.jsonl.
 * Scans at most 400 lines from the tail, truncates each entry to <= 240 chars.
 */
export function readRecentActivity(
  targetConversationId,
  { limit = 20, outcome = 'all', appDataDir = resolveAppDataDir() } = {},
) {
  if (!targetConversationId) {
    return {
      exists: false,
      conversationId: null,
      transcriptPath: null,
      totalScanned: 0,
      entries: [],
      note: '未指定目标会话 ID。',
    };
  }

  const transcriptPath = getTranscriptPath(targetConversationId, appDataDir);
  if (!fs.existsSync(transcriptPath)) {
    return {
      exists: false,
      conversationId: targetConversationId,
      transcriptPath,
      totalScanned: 0,
      entries: [],
      note: `未找到会话日志（可能尚未落盘或路径不同）：${transcriptPath}`,
    };
  }

  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const lines = readTailLines(transcriptPath, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES);
  const entries = [];

  for (const line of lines) {
    const parsed = tryParseJson(line);
    if (!parsed) continue;
    const item = classifyTranscriptRecord(parsed);
    if (!item) continue;
    if (matchesOutcomeFilter(item, outcome)) {
      entries.push(item);
    }
  }

  const sliced = entries.length > safeLimit ? entries.slice(entries.length - safeLimit) : entries;
  return {
    exists: true,
    conversationId: targetConversationId,
    transcriptPath,
    totalScanned: lines.length,
    entries: sliced,
  };
}
