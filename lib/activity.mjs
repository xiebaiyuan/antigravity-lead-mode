import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MAX_LINES = 400;
export const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MiB
export const MAX_SUMMARY_LEN = 240;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UNRESOLVED_PLACEHOLDER_RE = /\$\{[A-Z0-9_]+\}/;
const ACTIVITY_CACHE_MAX_ENTRIES = 64;
const RUNNING_WINDOW_MS = 15 * 60 * 1000;
const SUBAGENT_TAIL_BYTES = 32 * 1024;
const SUBAGENT_TAIL_LIMIT = 8;
const SUMMARY_HEAD_BYTES = 32 * 1024;
const SUMMARY_TAIL_BYTES = 256 * 1024;
const REPORT_SUMMARY_MAX_LEN = 140;
const SUBAGENT_SUMMARY_MAX_LEN = 160;
const SESSION_GOAL_MAX_LEN = 180;
const MAX_SESSION_STEPS = 20;
const STEP_TITLE_MAX_LEN = 120;
const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

const discoverSubagentsCache = new Map();
const sessionSummaryCache = new Map();
const activityCacheStats = {
  discoverHits: 0,
  discoverReads: 0,
  summaryHits: 0,
  summaryReads: 0,
};

function lruGet(cache, key) {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, value, maxEntries = ACTIVITY_CACHE_MAX_ENTRIES) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, value);
}

export function clearActivityCache() {
  discoverSubagentsCache.clear();
  sessionSummaryCache.clear();
  activityCacheStats.discoverHits = 0;
  activityCacheStats.discoverReads = 0;
  activityCacheStats.summaryHits = 0;
  activityCacheStats.summaryReads = 0;
}

export function getActivityCacheStats() {
  return { ...activityCacheStats };
}

export function resolveAppDataDir(env = process.env) {
  const candidates = [env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, env?.ANTIGRAVITY_APP_DATA_DIR];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || UNRESOLVED_PLACEHOLDER_RE.test(trimmed)) continue;
    return path.resolve(trimmed);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

/**
 * Safely resolve the transcript.jsonl path for a conversation ID.
 * Rejects path traversal (`/`, `\`, `..`, `.`), control characters,
 * or any resolved path escaping `<appDataDir>/brain`.
 */
export function getTranscriptPath(conversationId, appDataDir = resolveAppDataDir()) {
  if (typeof conversationId !== 'string') return null;
  const trimmed = conversationId.trim();
  if (!trimmed) return null;
  if (
    trimmed === '.' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }

  const brainRoot = path.resolve(appDataDir, 'brain');
  const resolved = path.resolve(
    brainRoot,
    trimmed,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const rel = path.relative(brainRoot, resolved);
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  return resolved;
}

export function truncateText(input, maxLen = MAX_SUMMARY_LEN) {
  if (input === null || input === undefined) return '';
  const text = (typeof input === 'string' ? input : JSON.stringify(input))
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

function hasTrailingUnescapedQuote(str) {
  if (!str.endsWith('"')) return false;
  let backslashes = 0;
  for (let i = str.length - 2; i >= 0 && str[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

/**
 * Unwrap Antigravity transcript tool_calls argument strings that are often
 * JSON-stringified an extra time (e.g. "\"Vivi与工具链探路员\"").
 * Also recovers truncated JSON-quoted strings (missing closing quote in compact logs)
 * by stripping outer quotes and unescaping common JSON escape sequences.
 */
export function unwrapTranscriptArg(val) {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed.trim();
      }
    } catch {
      let inner = trimmed.slice(1);
      if (hasTrailingUnescapedQuote(inner)) {
        inner = inner.slice(0, -1);
      }
      return inner
        .replace(/\\([nrt"\\])/g, (_, ch) => {
          if (ch === 'n') return '\n';
          if (ch === 'r') return '\r';
          if (ch === 't') return '\t';
          if (ch === '"') return '"';
          if (ch === '\\') return '\\';
          return `\\${ch}`;
        })
        .trim();
    }
  }
  return trimmed;
}

/**
 * Bounded head reader for large JSONL transcripts.
 */
function readHeadChunk(filePath, maxBytes = SUMMARY_HEAD_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize === 0 || maxBytes <= 0) return '';
    const readSize = Math.min(fileSize, maxBytes);
    const buffer = Buffer.allocUnsafe(readSize);

    let totalRead = 0;
    while (totalRead < readSize) {
      const bytesRead = fs.readSync(fd, buffer, totalRead, readSize - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    if (totalRead === 0) return '';
    return buffer.subarray(0, totalRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Bounded tail reader for large JSONL transcripts.
 * Loops `fs.readSync` until full target bytes or EOF to handle short reads safely.
 * Returns `[]` if `startOffset > 0` and no newline exists in the tail chunk
 * (entire chunk is a middle fragment of an oversized single line).
 */
export function readTailLines(filePath, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize === 0 || maxBytes <= 0 || maxLines <= 0) return [];
    const readSize = Math.min(fileSize, maxBytes);
    const startOffset = fileSize - readSize;
    const buffer = Buffer.allocUnsafe(readSize);

    let totalRead = 0;
    while (totalRead < readSize) {
      const bytesRead = fs.readSync(
        fd,
        buffer,
        totalRead,
        readSize - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    if (totalRead === 0) return [];
    let text = buffer.subarray(0, totalRead).toString('utf8');
    // If we started mid-file, drop the first potentially truncated line
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline < 0) {
        return [];
      }
      text = text.slice(firstNewline + 1);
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

function extractConversationIdFromPayload(candidatePayload) {
  if (!candidatePayload) return null;
  if (Array.isArray(candidatePayload)) {
    for (const part of candidatePayload) {
      const found = extractConversationIdFromPayload(part);
      if (found) return found;
    }
    return null;
  }
  if (typeof candidatePayload === 'object') {
    if (typeof candidatePayload.conversationId === 'string' && candidatePayload.conversationId.trim()) {
      return candidatePayload.conversationId.trim();
    }
    if (typeof candidatePayload.text === 'string' && candidatePayload.text.trim()) {
      return extractConversationIdFromPayload(candidatePayload.text);
    }
    return null;
  }
  if (typeof candidatePayload === 'string') {
    const parsed = tryParseJson(candidatePayload);
    if (parsed && typeof parsed.conversationId === 'string' && parsed.conversationId.trim()) {
      return parsed.conversationId.trim();
    }
    const match = candidatePayload.match(/conversationId["'\s:=]+([a-zA-Z0-9_-]{8,})/i);
    if (match && match[1]) return match[1].trim();
  }
  return null;
}

function isBoilerplateSummaryLine(line) {
  if (!line) return true;
  if (/^<\/?[A-Z_]+>$/.test(line)) return true;
  if (/^[-=*_~`#]+$/.test(line)) return true;

  const norm = line
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/\*\*/g, '')
    .trim();
  if (!norm) return true;
  if (/^[-=*_~`#]+$/.test(norm)) return true;

  // Pure status boilerplate lines: "状态：DONE", "状态: DONE", "[DONE]", "DONE_WITH_CONCERNS", etc.
  if (
    /^(?:状态|status)\s*[：:]\s*(?:[\[【]?\s*(?:DONE|DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT|COMPLETED|OK|PASS|PASSED|FAILED|IN_PROGRESS)\s*[\]】]?|已完成|完成|已阻塞|阻塞|需要上下文)\s*$/i.test(
      norm,
    )
  ) {
    return true;
  }
  if (/^(?:[\[【])?\s*(?:DONE|DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT)\s*(?:[\]】])?\s*[：:]?\s*$/i.test(norm)) {
    return true;
  }

  // Pure section heading boilerplate: "结论", "1) 结论", "1. 结论", "总结", "摘要", etc.
  if (
    /^(?:(?:\d+[.)、]|[(（]\d+[)）]|[一二三四五六七八九十]+[、.）)])\s*)?(?:结论|总结|摘要|概述|汇报|报告|结果|summary|conclusion|result|status|overview)\s*[：:]?\s*$/i.test(
      norm,
    )
  ) {
    return true;
  }

  return false;
}

function cleanSummaryLine(line) {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractFirstMeaningfulLine(raw, maxLen = REPORT_SUMMARY_MAX_LEN) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
  if (!cleaned) return null;

  const nonEmptyLines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^<\/?[A-Z_]+>$/.test(line)) return false;
      return true;
    });

  if (nonEmptyLines.length === 0) return null;

  for (const line of nonEmptyLines) {
    if (isBoilerplateSummaryLine(line)) continue;
    const normalized = cleanSummaryLine(line);
    if (normalized) {
      return truncateText(normalized, maxLen);
    }
  }

  const fallback = cleanSummaryLine(nonEmptyLines[0]) || nonEmptyLines[0];
  return truncateText(fallback, maxLen) || null;
}

function extractSubagentInfoFromObject(obj, out, pendingInvocations, rootConversationId) {
  if (!obj || typeof obj !== 'object') return;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      extractSubagentInfoFromObject(item, out, pendingInvocations, rootConversationId);
    }
    return;
  }

  const toolName = obj.name || obj.toolName || obj.tool_name || obj.tool;
  const callId = obj.id || obj.toolCallId || obj.tool_call_id || obj.callId;
  const args = obj.args || obj.arguments || obj.input;
  const timestamp = obj.timestamp || obj.created_at || obj.createdAt || obj.time || null;

  const isInvokeCall = toolName === 'invoke_subagent' && args && typeof args === 'object';

  if (isInvokeCall) {
    const roleVal = unwrapTranscriptArg(args.Role ?? args.role);
    const typeVal = unwrapTranscriptArg(args.TypeName ?? args.typeName ?? args.type_name);
    const meta = {
      role: typeof roleVal === 'string' && roleVal ? roleVal : null,
      typeName: typeof typeVal === 'string' && typeVal ? typeVal : null,
      invokedAt: timestamp,
    };

    // Only extract inline subagent ID from explicit result/output/response payload (not obj.conversationId)
    const inlinePayload = obj.result ?? obj.output ?? obj.response;
    const directConvId = extractConversationIdFromPayload(inlinePayload);

    if (directConvId && directConvId !== rootConversationId) {
      out.set(directConvId, {
        conversationId: directConvId,
        role: meta.role,
        typeName: meta.typeName,
        invokedAt: meta.invokedAt,
      });
    } else if (callId) {
      pendingInvocations.set(String(callId), meta);
    }
  } else {
    // Resolve tool_result matching an earlier invoke_subagent tool_call;
    // kept strictly separate from tool_call branch to prevent same-object self-matching.
    const resultCallId = obj.toolCallId || obj.tool_call_id || obj.callId || obj.id;
    if (resultCallId && pendingInvocations.has(String(resultCallId))) {
      const meta = pendingInvocations.get(String(resultCallId));
      const candidatePayload = obj.result ?? obj.output ?? obj.response ?? obj.content ?? obj;
      const convId = extractConversationIdFromPayload(candidatePayload);
      if (convId && convId !== rootConversationId) {
        out.set(convId, {
          conversationId: convId,
          role: meta.role,
          typeName: meta.typeName,
          invokedAt: meta.invokedAt || timestamp,
        });
        pendingInvocations.delete(String(resultCallId));
      }
    }
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val && typeof val === 'object') {
      extractSubagentInfoFromObject(val, out, pendingInvocations, rootConversationId);
    }
  }
}

/**
 * Discover subagents invoked from a root conversation by bounded scanning of transcript.jsonl.
 * Supports both real Antigravity transcript.jsonl records (PLANNER_RESPONSE / GENERIC / SYSTEM_MESSAGE)
 * and legacy tool_call / tool_result formats with full backward compatibility.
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
  if (!transcriptPath) {
    return {
      exists: false,
      transcriptPath: null,
      subagents: [],
      note: `无效的 rootConversationId：${String(rootConversationId)}`,
    };
  }
  const cacheKey = `${transcriptPath}\0${rootConversationId}`;
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) {
      discoverSubagentsCache.delete(cacheKey);
      return {
        exists: false,
        transcriptPath,
        subagents: [],
        note: `未找到根会话日志：${transcriptPath}`,
      };
    }
  } catch {
    discoverSubagentsCache.delete(cacheKey);
    return {
      exists: false,
      transcriptPath,
      subagents: [],
      note: `未找到根会话日志：${transcriptPath}`,
    };
  }

  const cached = lruGet(discoverSubagentsCache, cacheKey);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    activityCacheStats.discoverHits += 1;
    return {
      exists: true,
      transcriptPath,
      subagents: cached.subagents.map((s) => ({ ...s })),
    };
  }

  activityCacheStats.discoverReads += 1;
  const lines = readTailLines(transcriptPath, 2000, 4 * 1024 * 1024);
  const found = new Map();
  const pendingInvocations = new Map();
  const pendingPositionalInvocations = [];
  const lastSentToSubagentAt = new Map();
  const reportedBySubagent = new Map();

  for (const line of lines) {
    const shouldInspect =
      pendingInvocations.size > 0 ||
      pendingPositionalInvocations.length > 0 ||
      line.includes('invoke_subagent') ||
      line.includes('Created the following subagent') ||
      line.includes('[Message]') ||
      line.includes('send_message') ||
      line.includes('update_focus');
    if (!shouldInspect) {
      continue;
    }

    const parsed = tryParseJson(line);
    if (!parsed) continue;

    // 1. Real Antigravity PLANNER_RESPONSE tool_calls (positional invoke_subagent without call_id + send_message)
    if (Array.isArray(parsed.tool_calls)) {
      const recordTime = parsed.created_at || parsed.timestamp || parsed.createdAt || null;
      for (const tc of parsed.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const tcArgs = tc.args || tc.arguments || tc.input;
        if (tc.name === 'invoke_subagent') {
          const hasCallId = Boolean(tc.id || tc.call_id || tc.toolCallId || tc.tool_call_id || tc.callId);
          if (!hasCallId && tcArgs && typeof tcArgs === 'object') {
            const roleVal = unwrapTranscriptArg(tcArgs.Role ?? tcArgs.role);
            const typeVal = unwrapTranscriptArg(tcArgs.TypeName ?? tcArgs.typeName ?? tcArgs.type_name);
            const modelVal = unwrapTranscriptArg(tcArgs.Model ?? tcArgs.model);
            pendingPositionalInvocations.push({
              role: typeof roleVal === 'string' && roleVal ? roleVal : null,
              typeName: typeof typeVal === 'string' && typeVal ? typeVal : null,
              model: typeof modelVal === 'string' && modelVal ? modelVal : null,
              startedAt: recordTime,
            });
          }
        } else if (tc.name === 'send_message' && tcArgs && typeof tcArgs === 'object') {
          const recipient = unwrapTranscriptArg(tcArgs.Recipient ?? tcArgs.recipient);
          if (typeof recipient === 'string' && recipient && recipient !== rootConversationId && recordTime) {
            lastSentToSubagentAt.set(recipient, recordTime);
          }
        }
      }
    }

    // 2. Real Antigravity GENERIC record containing "Created the following subagent"
    if (
      parsed.type === 'GENERIC' &&
      typeof parsed.content === 'string' &&
      parsed.content.includes('Created the following subagent')
    ) {
      const idMatch = parsed.content.match(/["']conversationId["']\s*:\s*["']([^"']+)["']/);
      const convId = idMatch && idMatch[1] ? idMatch[1].trim() : null;
      if (convId && convId !== rootConversationId) {
        const meta = pendingPositionalInvocations.shift() || {};
        const startedAt = meta.startedAt || parsed.created_at || parsed.timestamp || null;
        const existing = found.get(convId);
        const entry = {
          ...(existing || {}),
          conversationId: convId,
          role: meta.role ?? existing?.role ?? null,
          typeName: meta.typeName ?? existing?.typeName ?? null,
          invokedAt: startedAt ?? existing?.invokedAt ?? null,
        };
        if (meta.model) entry.model = meta.model;
        if (startedAt) entry.startedAt = startedAt;
        found.set(convId, entry);
      }
    }

    // 3. Real Antigravity SYSTEM_MESSAGE record carrying subagent [Message] report
    if (
      parsed.type === 'SYSTEM_MESSAGE' &&
      typeof parsed.content === 'string' &&
      parsed.content.includes('[Message]')
    ) {
      const senderMatch = parsed.content.match(/\[Message\][^\n]*\bsender=([^\s\]]+)/);
      if (senderMatch && senderMatch[1]) {
        const senderId = senderMatch[1].trim();
        if (senderId && senderId !== rootConversationId) {
          const tsMatch = parsed.content.match(/\[Message\][^\n]*\btimestamp=([^\s\]]+)/);
          const reportedAt =
            (tsMatch && tsMatch[1] ? tsMatch[1].trim() : null) ||
            parsed.created_at ||
            parsed.timestamp ||
            null;
          const contentMatch = parsed.content.match(/\[Message\][^\n]*\bcontent=([\s\S]*)/);
          const reportSummary = contentMatch
            ? extractFirstMeaningfulLine(contentMatch[1], REPORT_SUMMARY_MAX_LEN)
            : null;
          reportedBySubagent.set(senderId, { reportedAt, reportSummary });
        }
      }
    }

    // 4. Legacy tool_call / tool_result / inline format extraction
    extractSubagentInfoFromObject(parsed, found, pendingInvocations, rootConversationId);

    // Fallback regex extraction when tool result text embeds conversationId alongside Role/TypeName
    if (line.includes('invoke_subagent')) {
      const idMatch = line.match(/"conversationId"\s*:\s*"([^"]+)"/);
      if (idMatch && idMatch[1] && idMatch[1] !== rootConversationId && !found.has(idMatch[1])) {
        const roleMatch = line.match(/"Role"\s*:\s*"([^"]+)"/);
        const typeMatch = line.match(/"TypeName"\s*:\s*"([^"]+)"/);
        found.set(idMatch[1], {
          conversationId: idMatch[1],
          role: roleMatch ? unwrapTranscriptArg(roleMatch[1]) || null : null,
          typeName: typeMatch ? unwrapTranscriptArg(typeMatch[1]) || null : null,
          invokedAt: parsed.timestamp || parsed.created_at || null,
        });
      }
    }
  }

  for (const [convId, entry] of found.entries()) {
    const report = reportedBySubagent.get(convId);
    if (report) {
      entry.reportedAt = report.reportedAt;
      entry.reportSummary = report.reportSummary;
    }
    const lastSentAt = lastSentToSubagentAt.get(convId);
    if (lastSentAt) {
      entry.lastSentAt = lastSentAt;
    }
  }

  const subagentsList = Array.from(found.values());
  lruSet(discoverSubagentsCache, cacheKey, {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    subagents: subagentsList.map((s) => ({ ...s })),
  });

  return {
    exists: true,
    transcriptPath,
    subagents: subagentsList,
  };
}

function classifyTranscriptRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const timestamp = record.timestamp || record.created_at || record.createdAt || record.time || null;
  const rawError =
    record.error || record.err || (record.isError ? record.message || record.output || 'error' : null);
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
    const isResult =
      record.type === 'tool_result' || record.result !== undefined || record.output !== undefined;
    return {
      kind: isResult ? 'tool_result' : 'tool_call',
      timestamp,
      tool: toolName,
      isError: false,
      summary: truncateText(
        `[${toolName}] ${typeof argsOrOutput === 'string' ? argsOrOutput : JSON.stringify(argsOrOutput)}`,
      ),
    };
  }

  // Handle nested toolCalls / tool_calls array in a single transcript line
  const nestedCalls = Array.isArray(record.toolCalls)
    ? record.toolCalls
    : Array.isArray(record.tool_calls)
      ? record.tool_calls
      : null;
  if (nestedCalls && nestedCalls.length > 0) {
    const names = nestedCalls.map((tc) => tc?.name || tc?.toolName || 'tool').join(', ');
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
      role === 'assistant' || role === 'model' || record.type === 'PLANNER_RESPONSE'
        ? 'assistant_message'
        : role === 'user' || record.type === 'USER_INPUT'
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
  if (!transcriptPath) {
    return {
      exists: false,
      conversationId: targetConversationId,
      transcriptPath: null,
      totalScanned: 0,
      entries: [],
      note: `无效的会话 ID：${String(targetConversationId)}`,
    };
  }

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

function extractUpdateFocusFromRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const calls = Array.isArray(record.tool_calls)
    ? record.tool_calls
    : Array.isArray(record.toolCalls)
      ? record.toolCalls
      : null;
  if (!calls) return null;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const tc = calls[i];
    if (!tc || tc.name !== 'update_focus') continue;
    const tcArgs = tc.args || tc.arguments || tc.input;
    const focus = unwrapTranscriptArg(tcArgs?.focus);
    if (typeof focus === 'string' && focus.trim()) {
      return focus.trim();
    }
  }
  return null;
}

function normalizeStepsArray(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    let parsed = tryParseJson(raw.trim());
    if (!Array.isArray(parsed)) {
      const unwrapped = unwrapTranscriptArg(raw);
      if (typeof unwrapped === 'string') {
        parsed = tryParseJson(unwrapped);
      }
    }
    arr = parsed;
  }
  if (!Array.isArray(arr)) return null;

  const normalized = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
    if (!rawTitle) continue;
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    const status = VALID_STEP_STATUSES.has(rawStatus) ? rawStatus : 'pending';
    normalized.push({
      title: truncateText(rawTitle, STEP_TITLE_MAX_LEN),
      status,
    });
    if (normalized.length >= MAX_SESSION_STEPS) break;
  }
  return normalized;
}

function extractUpdateStepsFromRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const calls = Array.isArray(record.tool_calls)
    ? record.tool_calls
    : Array.isArray(record.toolCalls)
      ? record.toolCalls
      : null;
  if (!calls) return null;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const tc = calls[i];
    if (!tc || tc.name !== 'update_steps') continue;
    const tcArgs = tc.args || tc.arguments || tc.input;
    if (!tcArgs || typeof tcArgs !== 'object') continue;
    const steps = normalizeStepsArray(tcArgs.steps);
    if (steps !== null) {
      return steps;
    }
  }
  return null;
}

function extractSubagentActionSummary(record) {
  if (!record || typeof record !== 'object') return null;

  // Prefer assistant reply text (PLANNER_RESPONSE or role === 'assistant')
  if (
    (record.type === 'PLANNER_RESPONSE' || record.role === 'assistant' || record.role === 'model') &&
    typeof (record.content || record.text) === 'string'
  ) {
    const text = (record.content || record.text).trim();
    if (text) {
      const cleaned = extractFirstMeaningfulLine(text, SUBAGENT_SUMMARY_MAX_LEN) || text;
      return { kind: 'reply', summary: cleaned };
    }
  }

  const calls = Array.isArray(record.tool_calls)
    ? record.tool_calls
    : Array.isArray(record.toolCalls)
      ? record.toolCalls
      : null;
  if (calls && calls.length > 0) {
    for (let i = calls.length - 1; i >= 0; i -= 1) {
      const tc = calls[i];
      if (!tc || typeof tc !== 'object') continue;
      if (tc.name === 'update_focus') continue;
      const tcArgs = tc.args || tc.arguments || tc.input || {};
      const toolSummary = unwrapTranscriptArg(tcArgs.toolSummary);
      if (typeof toolSummary === 'string' && toolSummary) {
        return { kind: 'tool', summary: `[${tc.name}] ${toolSummary}` };
      }
      if (tc.name === 'send_message') {
        const msg = unwrapTranscriptArg(tcArgs.Message ?? tcArgs.message);
        if (typeof msg === 'string' && msg) {
          const line = extractFirstMeaningfulLine(msg, SUBAGENT_SUMMARY_MAX_LEN);
          if (line) return { kind: 'reply', summary: line };
        }
      }
      const pathArg = unwrapTranscriptArg(tcArgs.Path ?? tcArgs.path);
      if (typeof pathArg === 'string' && pathArg) {
        return { kind: 'tool', summary: `[${tc.name}] ${path.basename(pathArg)}` };
      }
      if (tc.name) {
        return { kind: 'tool', summary: `调用工具：${tc.name}` };
      }
    }
  }

  // Legacy single tool_call / tool_result / message
  const classified = classifyTranscriptRecord(record);
  if (classified && classified.summary) {
    if (record.type === 'GENERIC' && /^Created At:\s*/.test(classified.summary)) {
      return null;
    }
    return {
      kind: classified.kind === 'assistant_message' ? 'reply' : 'other',
      summary: classified.summary,
    };
  }
  return null;
}

/**
 * Inspect subagents discovered from a root conversation along with bounded status
 * and latest summary probed from each subagent's own transcript.jsonl (<= 32 KiB tail).
 */
export function inspectSubagentsStatus(rootConversationId, appDataDir = resolveAppDataDir()) {
  const discovery = discoverSubagents(rootConversationId, appDataDir);
  if (!discovery.exists) {
    return {
      exists: false,
      transcriptPath: discovery.transcriptPath,
      subagents: [],
      ...(discovery.note ? { note: discovery.note } : {}),
    };
  }

  const nowMs = Date.now();
  const subagents = discovery.subagents.map((sub) => {
    const startedAt = sub.startedAt || sub.invokedAt || null;
    const reportedAt = sub.reportedAt || null;
    const lastSentAt = sub.lastSentAt || null;
    const subTranscriptPath = getTranscriptPath(sub.conversationId, appDataDir);

    let subFileExists = false;
    let fileMtimeIso = null;
    let lastActivityAt = null;
    let latestUpdateFocus = null;
    let latestUpdateFocusAt = null;
    let latestReplySummary = null;
    let latestActionSummary = null;

    if (subTranscriptPath && fs.existsSync(subTranscriptPath)) {
      subFileExists = true;
      try {
        const stat = fs.statSync(subTranscriptPath);
        fileMtimeIso = stat.mtime.toISOString();
      } catch {
        fileMtimeIso = null;
      }

      try {
        // Bounded read: at most 32 KiB from tail; inspect up to last 8 parsed records for action summary
        const tailLines = readTailLines(subTranscriptPath, 60, SUBAGENT_TAIL_BYTES);
        const parsedRecords = [];
        for (const line of tailLines) {
          const parsed = tryParseJson(line);
          if (!parsed) continue;
          parsedRecords.push(parsed);
          const focus = extractUpdateFocusFromRecord(parsed);
          if (focus) {
            latestUpdateFocus = focus;
            latestUpdateFocusAt =
              parsed.created_at || parsed.timestamp || parsed.createdAt || parsed.time || null;
          }
        }

        const recentRecords =
          parsedRecords.length > SUBAGENT_TAIL_LIMIT
            ? parsedRecords.slice(parsedRecords.length - SUBAGENT_TAIL_LIMIT)
            : parsedRecords;

        for (let i = recentRecords.length - 1; i >= 0; i -= 1) {
          const rec = recentRecords[i];
          if (!lastActivityAt) {
            const ts = rec.created_at || rec.timestamp || rec.createdAt || rec.time || null;
            if (ts) lastActivityAt = ts;
          }
          const action = extractSubagentActionSummary(rec);
          if (action && action.summary) {
            if (!latestActionSummary) {
              latestActionSummary = action.summary;
            }
            if (action.kind === 'reply' && !latestReplySummary) {
              latestReplySummary = action.summary;
            }
          }
          if (lastActivityAt && latestActionSummary && latestReplySummary) break;
        }
      } catch {
        // Graceful degradation if subagent transcript cannot be read
      }
    }

    if (!lastActivityAt) {
      lastActivityAt = fileMtimeIso || reportedAt || startedAt || null;
    }

    const reportedMs = reportedAt ? Date.parse(reportedAt) : NaN;
    const lastSentMs = lastSentAt ? Date.parse(lastSentAt) : NaN;
    const isReported =
      Boolean(reportedAt) &&
      (!lastSentAt || (Number.isFinite(lastSentMs) && Number.isFinite(reportedMs) && lastSentMs <= reportedMs));

    let status;
    if (isReported) {
      status = 'reported';
    } else {
      const refIso = lastActivityAt || startedAt;
      const refMs = refIso ? Date.parse(refIso) : NaN;
      const startedMs = startedAt ? Date.parse(startedAt) : NaN;
      if (
        (!subFileExists && Number.isFinite(startedMs) && nowMs - startedMs <= RUNNING_WINDOW_MS) ||
        (Number.isFinite(refMs) && nowMs - refMs <= RUNNING_WINDOW_MS)
      ) {
        status = 'running';
      } else {
        status = 'idle';
      }
    }

    const focusAfterReport =
      Boolean(latestUpdateFocus) &&
      (!isReported ||
        (latestUpdateFocusAt &&
          Number.isFinite(Date.parse(latestUpdateFocusAt)) &&
          Number.isFinite(reportedMs) &&
          Date.parse(latestUpdateFocusAt) > reportedMs));

    let rawSummary = null;
    if (isReported && !focusAfterReport) {
      rawSummary =
        latestReplySummary || sub.reportSummary || latestUpdateFocus || latestActionSummary || null;
    } else {
      rawSummary =
        latestUpdateFocus || latestActionSummary || sub.reportSummary || latestReplySummary || null;
    }

    return {
      conversationId: sub.conversationId,
      role: sub.role || null,
      typeName: sub.typeName || null,
      model: sub.model || null,
      status,
      startedAt,
      reportedAt,
      lastActivityAt,
      lastSummary: rawSummary ? truncateText(rawSummary, SUBAGENT_SUMMARY_MAX_LEN) : null,
    };
  });

  return {
    exists: true,
    transcriptPath: discovery.transcriptPath,
    subagents,
  };
}

function cleanUserRequestText(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .trim();

  // Strip leading slash commands such as "/lead-mode"
  text = text.replace(/^(?:\/[a-zA-Z0-9_-]+(?:\s+|$))+/, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return truncateText(text, SESSION_GOAL_MAX_LEN);
}

/**
 * Extract first user request (bounded 32 KiB head scan) and latest update_focus / update_steps
 * (bounded 256 KiB tail scan) from the root conversation's transcript.jsonl.
 */
export function extractSessionSummaryFromTranscript(
  rootConversationId,
  appDataDir = resolveAppDataDir(),
) {
  const empty = { firstUserRequest: null, currentFocus: null, steps: [] };
  if (!rootConversationId) return empty;
  const transcriptPath = getTranscriptPath(rootConversationId, appDataDir);
  if (!transcriptPath) return empty;

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) {
      sessionSummaryCache.delete(transcriptPath);
      return empty;
    }
  } catch {
    sessionSummaryCache.delete(transcriptPath);
    return empty;
  }

  const cached = lruGet(sessionSummaryCache, transcriptPath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    activityCacheStats.summaryHits += 1;
    return {
      firstUserRequest: cached.firstUserRequest,
      currentFocus: cached.currentFocus,
      steps: cached.steps.map((s) => ({ ...s })),
    };
  }

  activityCacheStats.summaryReads += 1;
  let firstUserRequest = null;
  let currentFocus = null;
  let steps = null;

  try {
    const headText = readHeadChunk(transcriptPath, SUMMARY_HEAD_BYTES);
    if (headText) {
      const headLines = headText.split(/\r?\n/).filter((line) => line.trim().length > 0);
      for (const line of headLines) {
        const parsed = tryParseJson(line);
        if (parsed) {
          if (parsed.type === 'USER_INPUT' || parsed.source === 'USER_EXPLICIT') {
            const rawContent =
              typeof parsed.content === 'string'
                ? parsed.content
                : typeof parsed.text === 'string'
                  ? parsed.text
                  : null;
            const cleaned = cleanUserRequestText(rawContent);
            if (cleaned) {
              firstUserRequest = cleaned;
              break;
            }
          }
        } else if (
          (line.includes('"USER_INPUT"') || line.includes('"USER_EXPLICIT"')) &&
          line.includes('<USER_REQUEST>')
        ) {
          // Graceful fallback if first line exceeded 32 KiB due to huge ADDITIONAL_METADATA
          const m = line.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
          if (m && m[1]) {
            const unescaped = m[1].replace(/\\n/g, ' ').replace(/\\t/g, ' ').replace(/\\"/g, '"');
            const cleaned = cleanUserRequestText(unescaped);
            if (cleaned) {
              firstUserRequest = cleaned;
              break;
            }
          }
        }
      }
    }
  } catch {
    // Graceful degradation
  }

  try {
    const tailLines = readTailLines(transcriptPath, 2000, SUMMARY_TAIL_BYTES);
    for (let i = tailLines.length - 1; i >= 0; i -= 1) {
      if (currentFocus !== null && steps !== null) break;
      const line = tailLines[i];
      const needFocus = currentFocus === null && line.includes('update_focus');
      const needSteps = steps === null && line.includes('update_steps');
      if (!needFocus && !needSteps) continue;
      const parsed = tryParseJson(line);
      if (!parsed) continue;
      if (needFocus) {
        const focus = extractUpdateFocusFromRecord(parsed);
        if (focus) {
          currentFocus = truncateText(focus, SESSION_GOAL_MAX_LEN);
        }
      }
      if (needSteps) {
        const extractedSteps = extractUpdateStepsFromRecord(parsed);
        if (extractedSteps !== null) {
          steps = extractedSteps;
        }
      }
    }
  } catch {
    // Graceful degradation
  }

  const finalSteps = steps ?? [];
  lruSet(sessionSummaryCache, transcriptPath, {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    firstUserRequest,
    currentFocus,
    steps: finalSteps.map((s) => ({ ...s })),
  });

  return { firstUserRequest, currentFocus, steps: finalSteps };
}
