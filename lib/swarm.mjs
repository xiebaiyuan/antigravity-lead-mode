import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  readTailLines,
  resolveAppDataDir,
  truncateText,
  unwrapTranscriptArg,
} from './activity.mjs';

export const DEFAULT_SWARM_TAIL = 160;
export const MIN_SWARM_TAIL = 1;
export const MAX_SWARM_TAIL = 1000;
export const MAX_OVERVIEW_JSON_BYTES = 64 * 1024;
export const MAX_MEMBERS_JSON_BYTES = 512 * 1024;
export const MAX_BOARD_BYTES = 16 * 1024 * 1024;
export const TRANSCRIPT_TAIL_BYTES = 128 * 1024;
export const TRANSCRIPT_TAIL_MAX_LINES = 2000;
export const LOCATOR_CACHE_TTL_MS = 3000;
export const STEP_ERROR_SETTLE_MS = 60_000;
export const STUCK_WINDOW_MS = 10 * 60 * 1000;

const BOARD_CACHE_MAX_ENTRIES = 32;
const TRANSCRIPT_CACHE_MAX_ENTRIES = 256;
const BOARD_FINGERPRINT_BYTES = 64;
const ACTIVITY_MAX_LEN = 120;
const ERROR_DETAIL_MAX_LEN = 200;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ROLE_WORKER_NAME_RE = /^(narrator|monitor)(?:-\d+)?$/i;
const MENTION_TOKEN_RE = /(?<![\p{L}\p{Nd}_-])@([\p{L}\p{Nd}_-]+)(?![\p{L}\p{Nd}_-])/gu;
const CHANNEL_MENTION_RE = /(?<![a-z0-9_-])@#([a-z][a-z0-9-]{0,23})(?![a-z0-9_-])/gi;
const RESERVED_CHANNEL_MENTIONS = new Set(['main', 'all', 'here']);
const QUOTA_ERROR_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;

const RUNNING_STATUSES = new Set(['RUNNING', 'IN_PROGRESS', 'PENDING', 'GENERATING']);
const FAILURE_STATUSES = new Set(['ERROR', 'FAILED']);
const STATUS_ORDER = { working: 0, waiting: 1, killed: 2 };

const FILE_TOOL_VERBS = {
  read_file: '读取',
  write_file: '写入',
  edit_file: '编辑',
  replace_file_content: '编辑',
  multi_replace_file_content: '编辑',
};

const TOOL_LABELS = {
  swarm_wait: '等待留言板消息',
  read_board: '读取留言板',
  post_message: '发送留言板消息',
  run_command: '执行命令',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  replace_file_content: '编辑文件',
  multi_replace_file_content: '编辑文件',
  grep_search: '搜索代码',
  find_by_name: '查找文件',
  list_dir: '查看目录',
  search_web: '检索网页',
  swarm: '调度 Swarm 成员',
  invoke_subagent: '派发子代理',
  send_message: '发送消息',
  update_focus: '更新工作焦点',
  update_steps: '更新进度步骤',
  manage_task: '管理后台任务',
  schedule: '设置定时任务',
};

/** @type {Map<string, { expiresAt: number, brainMtimeMs: number, byMemberConvId: Map<string, { swarmId: string, swarmDir: string, member: string | null, mtimeMs: number }> }>} */
const locatorCache = new Map();
const boardCache = new Map();
const transcriptCache = new Map();

const cacheStats = {
  boardHits: 0,
  boardIncrementalHits: 0,
  boardFullReads: 0,
  transcriptHits: 0,
  transcriptReads: 0,
};

function lruGet(cache, key) {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, val, maxEntries) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, val);
}

export function clearSwarmLocatorCache() {
  locatorCache.clear();
  boardCache.clear();
  transcriptCache.clear();
  cacheStats.boardHits = 0;
  cacheStats.boardIncrementalHits = 0;
  cacheStats.boardFullReads = 0;
  cacheStats.transcriptHits = 0;
  cacheStats.transcriptReads = 0;
}

export function getSwarmCacheStats() {
  return { ...cacheStats };
}

/**
 * Parse a Swarm board timestamp into epoch milliseconds.
 * Supports ISO-8601 strings, epoch ms numbers/numeric strings,
 * and space-separated "YYYY-MM-DD HH:MM:SS" strings from real board.jsonl files.
 */
export function parseBoardTimeMs(time) {
  if (time === null || time === undefined) return null;
  if (typeof time === 'number') {
    return Number.isFinite(time) ? Math.trunc(time) : null;
  }
  if (typeof time !== 'string') return null;
  const trimmed = time.trim();
  if (!trimmed) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) ? Math.trunc(num) : null;
  }
  const normalized = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, '$1T$2');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeBoardTime(rawTime) {
  if (typeof rawTime === 'string') {
    const trimmed = rawTime.trim();
    if (!trimmed) return { time: null, timeMs: null };
    return { time: trimmed, timeMs: parseBoardTimeMs(trimmed) };
  }
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    const timeMs = Math.trunc(rawTime);
    return { time: new Date(timeMs).toISOString(), timeMs };
  }
  return { time: null, timeMs: null };
}

export function isSafeConversationId(conversationId) {
  if (typeof conversationId !== 'string') return false;
  const trimmed = conversationId.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return false;
  }
  return true;
}

export function clampTail(raw, defaultTail = DEFAULT_SWARM_TAIL) {
  if (raw === undefined || raw === null || raw === '') return defaultTail;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed)) return defaultTail;
  return Math.max(MIN_SWARM_TAIL, Math.min(MAX_SWARM_TAIL, parsed));
}

function readString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPathInside(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  if (!rel) return false;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

function getBrainInfo(appDataDir) {
  if (typeof appDataDir !== 'string' || !appDataDir.trim()) return null;
  const brainRoot = path.resolve(appDataDir.trim(), 'brain');
  try {
    const real = fs.realpathSync(brainRoot);
    const stat = fs.statSync(real);
    return stat.isDirectory() ? { path: real, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

function resolveSafeExistingPath(brainReal, segments, expectType) {
  if (!brainReal || !Array.isArray(segments) || segments.length === 0) return null;
  for (const seg of segments) {
    if (
      typeof seg !== 'string' ||
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\\') ||
      CONTROL_CHAR_RE.test(seg)
    ) {
      return null;
    }
  }
  const lexical = path.resolve(brainReal, ...segments);
  if (!isPathInside(brainReal, lexical)) return null;
  try {
    const realPath = fs.realpathSync(lexical);
    if (!isPathInside(brainReal, realPath)) return null;
    const stat = fs.statSync(realPath);
    if (expectType === 'file' && !stat.isFile()) return null;
    if (expectType === 'dir' && !stat.isDirectory()) return null;
    return { path: realPath, stat };
  } catch {
    return null;
  }
}

function readBoundedJsonFile(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let totalRead = 0;
    while (totalRead < stat.size) {
      const n = fs.readSync(fd, buf, totalRead, stat.size - totalRead, totalRead);
      if (n === 0) break;
      totalRead += n;
    }
    if (totalRead === 0) return null;
    const parsed = tryParseJson(buf.subarray(0, totalRead).toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function readBoundedTextFile(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return '';
    const readSize = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    let totalRead = 0;
    while (totalRead < readSize) {
      const n = fs.readSync(fd, buf, totalRead, readSize - totalRead, startOffset + totalRead);
      if (n === 0) break;
      totalRead += n;
    }
    if (totalRead === 0) return '';
    let text = buf.subarray(0, totalRead).toString('utf8');
    if (startOffset > 0) {
      const nl = text.indexOf('\n');
      if (nl < 0) return '';
      text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function resolveMemberRole(name, rawRole) {
  const normalizedRole = readString(rawRole)?.toLowerCase() ?? '';
  if (normalizedRole && normalizedRole !== 'worker') {
    return normalizedRole;
  }
  const nameLower = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (nameLower === 'coordinator') {
    return 'coordinator';
  }
  const roleMatch = nameLower.match(ROLE_WORKER_NAME_RE);
  if (roleMatch) {
    return roleMatch[1].toLowerCase();
  }
  return 'worker';
}

function extractMemberConvId(memberInfo) {
  if (!isPlainObject(memberInfo)) return null;
  return readString(memberInfo.conversation_id) ?? readString(memberInfo.conversationId);
}

function findCoordinatorMemberName(membersObj, coordinatorConvId) {
  for (const [name, info] of Object.entries(membersObj)) {
    const cid = extractMemberConvId(info);
    if (cid && cid === coordinatorConvId) {
      return name;
    }
  }
  if (Object.prototype.hasOwnProperty.call(membersObj, 'coordinator')) {
    return 'coordinator';
  }
  return null;
}

function buildLocatorIndex(brainReal, brainMtimeMs, nowMs) {
  const byMemberConvId = new Map();
  let entries;
  try {
    entries = fs.readdirSync(brainReal, { withFileTypes: true });
  } catch {
    return { expiresAt: nowMs + LOCATOR_CACHE_TTL_MS, brainMtimeMs, byMemberConvId };
  }

  for (const entry of entries) {
    const candidateConvId = entry.name;
    if (!isSafeConversationId(candidateConvId)) continue;

    const swarmDirInfo = resolveSafeExistingPath(
      brainReal,
      [candidateConvId, '.system_generated', 'swarm'],
      'dir',
    );
    if (!swarmDirInfo) continue;

    const membersFile = resolveSafeExistingPath(
      brainReal,
      [candidateConvId, '.system_generated', 'swarm', 'members.json'],
      'file',
    );
    if (!membersFile) continue;

    const parsed = readBoundedJsonFile(membersFile.path, MAX_MEMBERS_JSON_BYTES);
    if (!parsed || !isPlainObject(parsed.members)) continue;

    const mtimeMs = membersFile.stat.mtimeMs;
    const coordMember = findCoordinatorMemberName(parsed.members, candidateConvId);

    const recordHit = (cid, memberName) => {
      const existing = byMemberConvId.get(cid);
      if (!existing || mtimeMs >= existing.mtimeMs) {
        byMemberConvId.set(cid, {
          swarmId: candidateConvId,
          swarmDir: swarmDirInfo.path,
          member: memberName,
          mtimeMs,
        });
      }
    };

    recordHit(candidateConvId, coordMember);

    for (const [name, info] of Object.entries(parsed.members)) {
      const cid = extractMemberConvId(info);
      if (cid && isSafeConversationId(cid)) {
        recordHit(cid, name);
      }
    }
  }

  return { expiresAt: nowMs + LOCATOR_CACHE_TTL_MS, brainMtimeMs, byMemberConvId };
}

/**
 * Bidirectionally locate the Swarm directory for either a coordinator conversation
 * or any member conversation inside `<appDataDir>/brain`.
 */
export function locateSwarmForConversation(
  conversationId,
  appDataDir = resolveAppDataDir(),
  options = {},
) {
  if (!isSafeConversationId(conversationId)) return null;
  const convId = conversationId.trim();
  const brainInfo = getBrainInfo(appDataDir);
  if (!brainInfo) return null;
  const brainReal = brainInfo.path;

  // 1. Direct check: is `conversationId` itself a coordinator?
  const directSwarmDir = resolveSafeExistingPath(
    brainReal,
    [convId, '.system_generated', 'swarm'],
    'dir',
  );
  if (directSwarmDir) {
    const directMembers = resolveSafeExistingPath(
      brainReal,
      [convId, '.system_generated', 'swarm', 'members.json'],
      'file',
    );
    if (directMembers) {
      const parsed = readBoundedJsonFile(directMembers.path, MAX_MEMBERS_JSON_BYTES);
      if (parsed && isPlainObject(parsed.members)) {
        return {
          swarmId: convId,
          swarmDir: directSwarmDir.path,
          member: findCoordinatorMemberName(parsed.members, convId),
        };
      }
    }
  }

  // 2. Reverse scan across `<brain>/*/.system_generated/swarm/members.json` with 3s TTL cache
  const bypassCache = Boolean(options?.bypassCache);
  const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now();
  let index = !bypassCache ? locatorCache.get(brainReal) : null;
  if (!index || nowMs >= index.expiresAt || index.brainMtimeMs !== brainInfo.mtimeMs) {
    index = buildLocatorIndex(brainReal, brainInfo.mtimeMs, nowMs);
    if (!bypassCache) {
      locatorCache.set(brainReal, index);
    }
  }

  const hit = index.byMemberConvId.get(convId);
  if (!hit) return null;

  // Verify the cached target still exists inside brainReal
  const verifyMembers = resolveSafeExistingPath(
    brainReal,
    [hit.swarmId, '.system_generated', 'swarm', 'members.json'],
    'file',
  );
  if (!verifyMembers) {
    locatorCache.delete(brainReal);
    return null;
  }

  return {
    swarmId: hit.swarmId,
    swarmDir: hit.swarmDir,
    member: hit.member,
  };
}

/**
 * Parse `@name`, numbered group prefix `@worker` -> `worker-1..N`, `@all`,
 * and `@#channel` mentions from a board message.
 */
export function parseMessageMentions(text, rosterNames = []) {
  if (typeof text !== 'string' || !text) {
    return { mentions: [], all: false, channelMentions: [] };
  }

  const lowerToCanonical = new Map();
  const numberedGroups = new Map();

  for (const rawName of rosterNames) {
    if (typeof rawName !== 'string' || !rawName.trim()) continue;
    const canonical = rawName.trim();
    const lower = canonical.toLowerCase();
    if (!lowerToCanonical.has(lower)) {
      lowerToCanonical.set(lower, canonical);
    }
    const groupMatch = lower.match(/^(.+)-(\d+)$/);
    if (groupMatch) {
      const base = groupMatch[1];
      const num = Number.parseInt(groupMatch[2], 10);
      let bucket = numberedGroups.get(base);
      if (!bucket) {
        bucket = [];
        numberedGroups.set(base, bucket);
      }
      bucket.push({ name: canonical, num });
    }
  }

  for (const bucket of numberedGroups.values()) {
    bucket.sort((a, b) => a.num - b.num || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  const mentions = [];
  const seenMentions = new Set();
  let all = false;

  MENTION_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = MENTION_TOKEN_RE.exec(text)) !== null) {
    const tokenLower = match[1].toLowerCase();
    if (tokenLower === 'all') {
      all = true;
      continue;
    }
    const exact = lowerToCanonical.get(tokenLower);
    if (exact) {
      if (!seenMentions.has(exact)) {
        seenMentions.add(exact);
        mentions.push(exact);
      }
      continue;
    }
    const group = numberedGroups.get(tokenLower);
    if (group && group.length > 0) {
      for (const item of group) {
        if (!seenMentions.has(item.name)) {
          seenMentions.add(item.name);
          mentions.push(item.name);
        }
      }
    }
  }

  const channelMentions = [];
  const seenChannels = new Set();
  CHANNEL_MENTION_RE.lastIndex = 0;
  while ((match = CHANNEL_MENTION_RE.exec(text)) !== null) {
    const ch = match[1].toLowerCase();
    if (RESERVED_CHANNEL_MENTIONS.has(ch)) continue;
    if (!seenChannels.has(ch)) {
      seenChannels.add(ch);
      channelMentions.push(ch);
    }
  }

  return { mentions, all, channelMentions };
}

function firstLineSummary(raw, maxLen = ACTIVITY_MAX_LEN) {
  if (typeof raw !== 'string') return null;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  return truncateText(lines[0], maxLen);
}

function isImmediateFailureRecord(record) {
  if (!isPlainObject(record)) return false;
  const typeUpper = typeof record.type === 'string' ? record.type.toUpperCase() : '';
  return typeUpper === 'ERROR_MESSAGE' || typeUpper === 'ERROR';
}

function isFailureRecord(record) {
  if (!isPlainObject(record)) return false;
  if (isImmediateFailureRecord(record)) return true;
  const statusUpper = typeof record.status === 'string' ? record.status.toUpperCase() : '';
  if (FAILURE_STATUSES.has(statusUpper)) return true;
  if (record.isError === true || record.is_error === true) return true;
  if (
    record.error !== undefined &&
    record.error !== null &&
    record.error !== false &&
    record.error !== ''
  ) {
    return true;
  }
  return false;
}

function extractFailureInfo(record) {
  if (!isFailureRecord(record)) return null;
  const rawParts = [];
  const pushStr = (val) => {
    if (typeof val === 'string' && val.trim()) {
      rawParts.push(val.trim());
    }
  };
  pushStr(record.error_message);
  pushStr(record.errorMessage);
  if (typeof record.error === 'string') {
    pushStr(record.error);
  } else if (isPlainObject(record.error)) {
    pushStr(record.error.message);
    pushStr(record.error.detail);
    pushStr(record.error.code);
  }
  pushStr(record.message);
  pushStr(record.content);
  pushStr(record.text);
  pushStr(record.output);
  if (rawParts.length === 0 && isPlainObject(record.error)) {
    pushStr(JSON.stringify(record.error));
  }

  const fullText = rawParts.join('\n') || 'Unknown error';
  const detail = firstLineSummary(rawParts[0] || fullText, ERROR_DETAIL_MAX_LEN) || 'Unknown error';
  const kind = QUOTA_ERROR_RE.test(fullText) ? 'quota' : 'error';
  return { kind, detail };
}

function getToolCalls(record) {
  if (!isPlainObject(record)) return [];
  if (Array.isArray(record.tool_calls)) return record.tool_calls;
  if (Array.isArray(record.toolCalls)) return record.toolCalls;
  return [];
}

function isPlannerRecord(record) {
  if (!isPlainObject(record)) return false;
  const typeUpper = typeof record.type === 'string' ? record.type.toUpperCase() : '';
  if (typeUpper === 'PLANNER_RESPONSE') return true;
  return record.role === 'assistant' || record.role === 'model';
}

function isUserInputRecord(record) {
  if (!isPlainObject(record)) return false;
  const typeUpper = typeof record.type === 'string' ? record.type.toUpperCase() : '';
  if (typeUpper === 'USER_INPUT') return true;
  return record.role === 'user';
}

function isSystemMessageRecord(record) {
  if (!isPlainObject(record)) return false;
  const typeUpper = typeof record.type === 'string' ? record.type.toUpperCase() : '';
  if (typeUpper === 'SYSTEM_MESSAGE') return true;
  return record.role === 'system';
}

function isWakeupRecord(record) {
  return isUserInputRecord(record) || isSystemMessageRecord(record);
}

function plannerHasSwarmWaitCall(record) {
  const calls = getToolCalls(record);
  for (const tc of calls) {
    const tcName = readString(tc?.name) ?? readString(tc?.toolName) ?? readString(tc?.tool_name);
    if (tcName === 'swarm_wait') return true;
  }
  return false;
}

function extractThinkingSummary(thinking, maxLen = ACTIVITY_MAX_LEN) {
  if (typeof thinking !== 'string' || !thinking.trim()) return null;

  // Prefer the last standalone **bold heading** line
  const headingLineRe = /^\s*(?:#{1,6}\s+)?\*\*([^*\r\n]+?)\*\*\s*$/gm;
  let lastHeading = null;
  let match;
  while ((match = headingLineRe.exec(thinking)) !== null) {
    const candidate = match[1].trim();
    if (candidate) lastHeading = candidate;
  }
  if (lastHeading) {
    return truncateText(lastHeading, maxLen);
  }

  // Fallback to the last inline **bold** phrase
  const inlineBoldRe = /\*\*([^*\r\n]+?)\*\*/g;
  while ((match = inlineBoldRe.exec(thinking)) !== null) {
    const candidate = match[1].trim();
    if (candidate) lastHeading = candidate;
  }
  if (lastHeading) {
    return truncateText(lastHeading, maxLen);
  }

  return firstLineSummary(thinking, maxLen);
}

function formatToolCallActivity(tc) {
  if (!isPlainObject(tc)) return null;
  const args = isPlainObject(tc.args)
    ? tc.args
    : isPlainObject(tc.arguments)
      ? tc.arguments
      : isPlainObject(tc.input)
        ? tc.input
        : {};

  const summaryRaw = unwrapTranscriptArg(args.toolSummary ?? args.tool_summary);
  if (typeof summaryRaw === 'string' && summaryRaw.trim()) {
    return truncateText(summaryRaw.trim(), ACTIVITY_MAX_LEN);
  }

  const name = readString(tc.name) ?? readString(tc.toolName) ?? readString(tc.tool_name);
  if (name === 'update_focus') {
    const focus = unwrapTranscriptArg(args.focus);
    if (typeof focus === 'string' && focus.trim()) {
      return truncateText(focus.trim(), ACTIVITY_MAX_LEN);
    }
  }

  if (name && Object.prototype.hasOwnProperty.call(FILE_TOOL_VERBS, name)) {
    const rawPath = unwrapTranscriptArg(
      args.Path ??
        args.TargetFile ??
        args.AbsolutePath ??
        args.TargetFilePath ??
        args.path ??
        args.file_path ??
        args.filePath,
    );
    if (typeof rawPath === 'string' && rawPath.trim()) {
      const normalizedPath = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
      const base = path.posix.basename(normalizedPath);
      if (base && base !== '.' && base !== '..') {
        return truncateText(`${FILE_TOOL_VERBS[name]} ${base}`, ACTIVITY_MAX_LEN);
      }
    }
  }

  if (name && Object.prototype.hasOwnProperty.call(TOOL_LABELS, name)) {
    return TOOL_LABELS[name];
  }
  if (name) {
    return truncateText(`调用 ${name}`, ACTIVITY_MAX_LEN);
  }
  return null;
}

function extractActivityFromPlanner(record) {
  if (!isPlainObject(record)) return null;
  const calls = getToolCalls(record);
  if (calls.length > 0) {
    for (let i = calls.length - 1; i >= 0; i -= 1) {
      const label = formatToolCallActivity(calls[i]);
      if (label) return label;
    }
  }
  const thinkingSummary = extractThinkingSummary(record.thinking, ACTIVITY_MAX_LEN);
  if (thinkingSummary) return thinkingSummary;

  const contentSummary = firstLineSummary(record.content ?? record.text, ACTIVITY_MAX_LEN);
  if (contentSummary) return contentSummary;
  return null;
}

function isSwarmWaitStep(record) {
  if (!isPlainObject(record)) return false;
  const typeUpper = typeof record.type === 'string' ? record.type.toUpperCase() : '';
  if (typeUpper === 'SWARM_WAIT') return true;
  const name = readString(record.name) ?? readString(record.tool_name) ?? readString(record.toolName) ?? readString(record.tool);
  return name === 'swarm_wait';
}

function deriveFallbackStatusFromWakeMode(wakeMode) {
  const normalized = readString(wakeMode)?.toLowerCase() ?? null;
  if (!normalized || normalized === 'none' || normalized === 'off' || normalized === 'working') {
    return 'working';
  }
  return 'waiting';
}

function deriveStatusFromRecords(records, { treatLastFailureAsSettled = true } = {}) {
  if (records.length === 0) return 'waiting';

  const last = records[records.length - 1];
  if (isFailureRecord(last)) {
    if (isImmediateFailureRecord(last) || treatLastFailureAsSettled) {
      return 'waiting';
    }
    return 'working';
  }

  let lastPlannerIdx = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (isPlannerRecord(records[i])) {
      lastPlannerIdx = i;
      break;
    }
  }

  // Latest step is user input or system wakeup -> member just woke up
  if (isWakeupRecord(last)) {
    return 'working';
  }

  if (lastPlannerIdx < 0) {
    // No PLANNER_RESPONSE inside tail window
    if (isSwarmWaitStep(last)) {
      const st = typeof last.status === 'string' ? last.status.toUpperCase() : '';
      return st === 'DONE' ? 'waiting' : 'working';
    }
    const lastStatus = typeof last.status === 'string' ? last.status.toUpperCase() : '';
    const lastType = typeof last.type === 'string' ? last.type.toUpperCase() : '';
    if (RUNNING_STATUSES.has(lastStatus) || lastType === 'TOOL_CALL') {
      return 'working';
    }
    return 'waiting';
  }

  const planner = records[lastPlannerIdx];
  const batchSteps = records.slice(lastPlannerIdx + 1);

  // If a wakeup occurred after the latest planner response (even if followed by something non-failure)
  if (batchSteps.some((step) => isWakeupRecord(step))) {
    return 'working';
  }

  const calls = getToolCalls(planner);
  const plannerStatus = typeof planner.status === 'string' ? planner.status.toUpperCase() : '';

  if (calls.length === 0) {
    if (RUNNING_STATUSES.has(plannerStatus)) {
      return 'working';
    }
    return 'waiting';
  }

  // Planner issued one or more tool_calls
  const swarmWaitCallIndices = [];
  for (let i = 0; i < calls.length; i += 1) {
    const tc = calls[i];
    const tcName = readString(tc?.name) ?? readString(tc?.toolName) ?? readString(tc?.tool_name);
    if (tcName === 'swarm_wait') {
      swarmWaitCallIndices.push(i);
    }
  }

  const hasSwarmWait =
    swarmWaitCallIndices.length > 0 || batchSteps.some((step) => isSwarmWaitStep(step));

  if (hasSwarmWait) {
    let swarmWaitDone = false;

    for (const step of batchSteps) {
      if (isSwarmWaitStep(step) && String(step.status || '').toUpperCase() === 'DONE') {
        swarmWaitDone = true;
      }
    }
    for (const idx of swarmWaitCallIndices) {
      const tc = calls[idx];
      if (String(tc?.status || '').toUpperCase() === 'DONE') {
        swarmWaitDone = true;
      }
      const positionalStep = batchSteps[idx];
      if (positionalStep && String(positionalStep.status || '').toUpperCase() === 'DONE') {
        swarmWaitDone = true;
      }
    }

    const hasRunningStep = batchSteps.some((step) =>
      RUNNING_STATUSES.has(String(step?.status || '').toUpperCase()),
    );
    const hasRunningOtherCall = calls.some((tc, idx) => {
      if (swarmWaitCallIndices.includes(idx)) return false;
      return RUNNING_STATUSES.has(String(tc?.status || '').toUpperCase());
    });
    const hasUnfinishedOtherCall =
      batchSteps.length > 0 &&
      batchSteps.length < calls.length &&
      calls.some((tc, idx) => {
        if (swarmWaitCallIndices.includes(idx)) return false;
        return String(tc?.status || '').toUpperCase() !== 'DONE';
      });

    if (swarmWaitDone && !hasRunningStep && !hasRunningOtherCall && !hasUnfinishedOtherCall) {
      return 'waiting';
    }
    return 'working';
  }

  // Non-swarm_wait tool calls are in progress or awaiting next planner step within working window
  return 'working';
}

function parseTranscriptTailFacts(transcriptPath, stat) {
  const cached = lruGet(transcriptCache, transcriptPath);
  if (
    cached &&
    cached.ino === stat.ino &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    cacheStats.transcriptHits += 1;
    return cached;
  }

  cacheStats.transcriptReads += 1;
  let lines;
  try {
    lines = readTailLines(transcriptPath, TRANSCRIPT_TAIL_MAX_LINES, TRANSCRIPT_TAIL_BYTES);
  } catch {
    return null;
  }

  const records = [];
  let maxStepIndex = -1;
  for (const line of lines) {
    const parsed = tryParseJson(line);
    if (!isPlainObject(parsed)) continue;
    records.push(parsed);
    if (typeof parsed.step_index === 'number' && Number.isFinite(parsed.step_index) && parsed.step_index >= 0) {
      const idx = Math.floor(parsed.step_index);
      if (idx > maxStepIndex) maxStepIndex = idx;
    }
  }

  if (records.length === 0) {
    const emptyFacts = {
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hasRecords: false,
      steps: 0,
      activity: null,
      model: null,
      lastFailure: null,
      isImmediateFailure: false,
      statusWhenSettled: 'waiting',
      statusWhenUnsettled: 'waiting',
    };
    lruSet(transcriptCache, transcriptPath, emptyFacts, TRANSCRIPT_CACHE_MAX_ENTRIES);
    return emptyFacts;
  }

  const steps = maxStepIndex >= 0 ? maxStepIndex + 1 : records.length;

  let activity = null;
  let activityStopped = false;
  let sawSystemWakeup = false;
  let observedModel = null;

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (!observedModel && typeof rec.model === 'string' && rec.model.trim()) {
      observedModel = rec.model.trim();
    }
    if (!activityStopped) {
      if (isUserInputRecord(rec)) {
        activityStopped = true;
      } else if (isSwarmWaitStep(rec) && String(rec.status || '').toUpperCase() === 'DONE') {
        activityStopped = true;
      } else if (isSystemMessageRecord(rec)) {
        sawSystemWakeup = true;
      } else if (isPlannerRecord(rec)) {
        if (sawSystemWakeup && plannerHasSwarmWaitCall(rec)) {
          activityStopped = true;
        } else {
          const candidate = extractActivityFromPlanner(rec);
          if (candidate !== null) {
            activity = candidate;
            activityStopped = true;
          }
        }
      }
    }
    if (activityStopped && observedModel !== null) break;
  }

  const last = records[records.length - 1];
  const lastFailure = extractFailureInfo(last);
  const isImmediateFailure = isImmediateFailureRecord(last);
  const statusWhenSettled = deriveStatusFromRecords(records, { treatLastFailureAsSettled: true });
  const statusWhenUnsettled = deriveStatusFromRecords(records, { treatLastFailureAsSettled: false });

  const facts = {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    hasRecords: true,
    steps,
    activity,
    model: observedModel,
    lastFailure,
    isImmediateFailure,
    statusWhenSettled,
    statusWhenUnsettled,
  };
  lruSet(transcriptCache, transcriptPath, facts, TRANSCRIPT_CACHE_MAX_ENTRIES);
  return facts;
}

/**
 * Inspect a surviving member's transcript.jsonl via bounded 128 KiB tail read
 * with (path, ino, mtimeMs, size) LRU caching.
 */
export function inspectMemberTranscript(transcriptPath, options = {}) {
  const hasWakeModeOption = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'wakeMode'));
  const fallbackStatus = hasWakeModeOption
    ? deriveFallbackStatusFromWakeMode(options.wakeMode)
    : 'waiting';
  const empty = {
    steps: 0,
    activity: null,
    failure: null,
    status: fallbackStatus,
    stuck: false,
    model: null,
  };
  if (!transcriptPath) return empty;

  let stat = options?.stat || null;
  if (!stat) {
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      transcriptCache.delete(transcriptPath);
      return empty;
    }
  }
  if (!stat || !stat.isFile()) {
    transcriptCache.delete(transcriptPath);
    return empty;
  }

  const facts = parseTranscriptTailFacts(transcriptPath, stat);
  if (!facts || !facts.hasRecords) return empty;

  const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now();
  const ageMs = Number.isFinite(stat.mtimeMs) ? nowMs - stat.mtimeMs : Infinity;
  const isSettled = ageMs > STEP_ERROR_SETTLE_MS;
  const failure =
    facts.lastFailure && (facts.isImmediateFailure || isSettled) ? facts.lastFailure : null;
  const status = isSettled ? facts.statusWhenSettled : facts.statusWhenUnsettled;
  const stuck = status === 'working' && ageMs > STUCK_WINDOW_MS;

  return {
    steps: facts.steps,
    activity: facts.activity,
    failure,
    status,
    stuck,
    model: facts.model,
  };
}

function statToken(fileInfo) {
  if (!fileInfo || !fileInfo.stat) return 'missing';
  return `${fileInfo.stat.mtimeMs}:${fileInfo.stat.size}`;
}

function transcriptTimeBucket(fileInfo, nowMs) {
  if (!fileInfo || !fileInfo.stat || !Number.isFinite(fileInfo.stat.mtimeMs)) return 'missing';
  const ageMs = nowMs - fileInfo.stat.mtimeMs;
  if (ageMs > STUCK_WINDOW_MS) return 'stuck';
  if (ageMs > STEP_ERROR_SETTLE_MS) return 'settled';
  return 'fresh';
}

function readExactBytes(fd, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (n === 0) break;
    totalRead += n;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

function parseRawBoardLine(rawLine, currentHead) {
  const trimmedLine = rawLine.trim();
  if (!trimmedLine) return null;
  const parsed = tryParseJson(trimmedLine);
  if (!isPlainObject(parsed)) return null;

  const parsedSeq =
    typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)
      ? Math.floor(parsed.seq)
      : typeof parsed.seq === 'string' && /^\d+$/.test(parsed.seq.trim())
        ? Number.parseInt(parsed.seq.trim(), 10)
        : currentHead + 1;

  const agent = typeof parsed.agent === 'string' ? parsed.agent.trim() : '';
  const rawChannel = readString(parsed.channel);
  const channel = rawChannel ? rawChannel.toLowerCase() : 'main';
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  const { time, timeMs } = normalizeBoardTime(parsed.time);
  const isControl = isPlainObject(parsed.control) && Object.keys(parsed.control).length > 0;
  const control = isControl ? { ...parsed.control } : null;

  return {
    seq: parsedSeq,
    agent,
    channel,
    text,
    time,
    timeMs,
    isControl,
    control,
  };
}

function parseBoardBufferChunk(buf, startHead) {
  const lastNl = buf.lastIndexOf(0x0a);
  const completeBytes = lastNl >= 0 ? lastNl + 1 : 0;
  let completeHead = startHead;
  const completeRecords = [];

  if (completeBytes > 0) {
    const completeText = buf.subarray(0, completeBytes).toString('utf8');
    const lines = completeText.split(/\r?\n/);
    for (const rawLine of lines) {
      const entry = parseRawBoardLine(rawLine, completeHead);
      if (!entry) continue;
      if (entry.seq > completeHead) completeHead = entry.seq;
      completeRecords.push(entry);
    }
  }

  let trailingRecord = null;
  let effectiveHead = completeHead;
  if (completeBytes < buf.length) {
    const trailingText = buf.subarray(completeBytes).toString('utf8');
    const entry = parseRawBoardLine(trailingText, completeHead);
    if (entry) {
      trailingRecord = entry;
      if (entry.seq > effectiveHead) effectiveHead = entry.seq;
    }
  }

  return {
    completeRecords,
    completeBytes,
    completeHead,
    trailingRecord,
    effectiveHead,
  };
}

function readParsedBoard(boardPath, stat) {
  const cached = lruGet(boardCache, boardPath);
  if (
    cached &&
    cached.ino === stat.ino &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    cacheStats.boardHits += 1;
    return cached;
  }

  // Incremental append fast path: same inode, file grew within MAX_BOARD_BYTES, head+tail intact
  if (
    cached &&
    cached.canIncremental &&
    cached.ino === stat.ino &&
    stat.size > cached.size &&
    stat.size <= MAX_BOARD_BYTES &&
    cached.parsedOffset <= stat.size
  ) {
    let fd;
    try {
      fd = fs.openSync(boardPath, 'r');
      const fstat = fs.fstatSync(fd);
      if (fstat.isFile() && fstat.ino === cached.ino && fstat.size === stat.size) {
        let fingerprintsMatch = true;
        if (cached.parsedOffset > 0) {
          const headCheck = readExactBytes(fd, 0, cached.headFingerprint.length);
          if (!headCheck.equals(cached.headFingerprint)) {
            fingerprintsMatch = false;
          } else {
            const tailStart = cached.parsedOffset - cached.tailFingerprint.length;
            const tailCheck = readExactBytes(fd, tailStart, cached.tailFingerprint.length);
            if (!tailCheck.equals(cached.tailFingerprint)) {
              fingerprintsMatch = false;
            }
          }
        }

        if (fingerprintsMatch) {
          const deltaLen = stat.size - cached.parsedOffset;
          const deltaBuf = readExactBytes(fd, cached.parsedOffset, deltaLen);
          const delta = parseBoardBufferChunk(deltaBuf, cached.completeHead);
          const newParsedOffset = cached.parsedOffset + delta.completeBytes;

          let headFingerprint = cached.headFingerprint;
          if (newParsedOffset > 0 && headFingerprint.length < Math.min(BOARD_FINGERPRINT_BYTES, newParsedOffset)) {
            headFingerprint = readExactBytes(fd, 0, Math.min(BOARD_FINGERPRINT_BYTES, newParsedOffset));
          }
          const tailFingerprint =
            newParsedOffset > 0
              ? readExactBytes(
                  fd,
                  Math.max(0, newParsedOffset - BOARD_FINGERPRINT_BYTES),
                  Math.min(BOARD_FINGERPRINT_BYTES, newParsedOffset),
                )
              : Buffer.alloc(0);

          if (delta.completeRecords.length > 0) {
            cached.records.push(...delta.completeRecords);
            if (cached.mentionsCache) {
              const { rosterNames, completeMentions } = cached.mentionsCache;
              for (const entry of delta.completeRecords) {
                completeMentions.push(
                  entry.isControl
                    ? { mentions: [], all: false, channelMentions: [] }
                    : parseMessageMentions(entry.text, rosterNames),
                );
              }
            }
          }

          cached.mtimeMs = stat.mtimeMs;
          cached.size = stat.size;
          cached.parsedOffset = newParsedOffset;
          cached.completeHead = delta.completeHead;
          cached.head = delta.effectiveHead;
          cached.trailingRecord = delta.trailingRecord;
          cached.headFingerprint = headFingerprint;
          cached.tailFingerprint = tailFingerprint;

          cacheStats.boardIncrementalHits += 1;
          return cached;
        }
      }
    } catch {
      // Fall through to full read on error
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  // Full parse path
  cacheStats.boardFullReads += 1;
  if (stat.size <= 0) {
    const emptyEntry = {
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      canIncremental: true,
      parsedOffset: 0,
      completeHead: 0,
      head: 0,
      records: [],
      trailingRecord: null,
      headFingerprint: Buffer.alloc(0),
      tailFingerprint: Buffer.alloc(0),
      mentionsCache: null,
    };
    lruSet(boardCache, boardPath, emptyEntry, BOARD_CACHE_MAX_ENTRIES);
    return emptyEntry;
  }

  if (stat.size <= MAX_BOARD_BYTES) {
    let fd;
    try {
      fd = fs.openSync(boardPath, 'r');
      const fstat = fs.fstatSync(fd);
      const readLen = Math.min(fstat.size, MAX_BOARD_BYTES);
      const fullBuf = readExactBytes(fd, 0, readLen);
      const parsed = parseBoardBufferChunk(fullBuf, 0);
      const parsedOffset = parsed.completeBytes;
      const headFingerprint =
        parsedOffset > 0
          ? Buffer.from(fullBuf.subarray(0, Math.min(BOARD_FINGERPRINT_BYTES, parsedOffset)))
          : Buffer.alloc(0);
      const tailFingerprint =
        parsedOffset > 0
          ? Buffer.from(
              fullBuf.subarray(Math.max(0, parsedOffset - BOARD_FINGERPRINT_BYTES), parsedOffset),
            )
          : Buffer.alloc(0);

      const entry = {
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        canIncremental: fstat.size <= MAX_BOARD_BYTES,
        parsedOffset,
        completeHead: parsed.completeHead,
        head: parsed.effectiveHead,
        records: parsed.completeRecords,
        trailingRecord: parsed.trailingRecord,
        headFingerprint,
        tailFingerprint,
        mentionsCache: null,
      };
      lruSet(boardCache, boardPath, entry, BOARD_CACHE_MAX_ENTRIES);
      return entry;
    } catch {
      return {
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        canIncremental: false,
        parsedOffset: 0,
        completeHead: 0,
        head: 0,
        records: [],
        trailingRecord: null,
        headFingerprint: Buffer.alloc(0),
        tailFingerprint: Buffer.alloc(0),
        mentionsCache: null,
      };
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  // Bounded tail read for oversized board.jsonl (> MAX_BOARD_BYTES)
  const rawBoard = readBoundedTextFile(boardPath, MAX_BOARD_BYTES);
  const lines = rawBoard.split(/\r?\n/);
  const records = [];
  let head = 0;
  for (const rawLine of lines) {
    const parsedEntry = parseRawBoardLine(rawLine, head);
    if (!parsedEntry) continue;
    if (parsedEntry.seq > head) head = parsedEntry.seq;
    records.push(parsedEntry);
  }
  const entry = {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    canIncremental: false,
    parsedOffset: 0,
    completeHead: head,
    head,
    records,
    trailingRecord: null,
    headFingerprint: Buffer.alloc(0),
    tailFingerprint: Buffer.alloc(0),
    mentionsCache: null,
  };
  lruSet(boardCache, boardPath, entry, BOARD_CACHE_MAX_ENTRIES);
  return entry;
}

function getBoardEntriesWithMentions(boardEntry, rosterNames) {
  const rosterKey = rosterNames.join('\0');
  if (!boardEntry.mentionsCache || boardEntry.mentionsCache.rosterKey !== rosterKey) {
    const completeMentions = boardEntry.records.map((entry) =>
      entry.isControl
        ? { mentions: [], all: false, channelMentions: [] }
        : parseMessageMentions(entry.text, rosterNames),
    );
    boardEntry.mentionsCache = {
      rosterKey,
      rosterNames: [...rosterNames],
      completeMentions,
    };
  }
  const trailingMention = boardEntry.trailingRecord
    ? boardEntry.trailingRecord.isControl
      ? { mentions: [], all: false, channelMentions: [] }
      : parseMessageMentions(boardEntry.trailingRecord.text, rosterNames)
    : null;

  return {
    completeRecords: boardEntry.records,
    completeMentions: boardEntry.mentionsCache.completeMentions,
    trailingRecord: boardEntry.trailingRecord,
    trailingMention,
    head: boardEntry.head,
  };
}

function findViewFile(brainReal, swarmId, membersObj) {
  const inSwarm = resolveSafeExistingPath(
    brainReal,
    [swarmId, '.system_generated', 'swarm', 'view.json'],
    'file',
  );
  if (inSwarm) {
    return { sourceTag: 'swarm', ...inSwarm };
  }

  // Fallback to narrator member's `<brain>/<narratorConvId>/swarm_view/view.json`
  const narrators = [];
  for (const [name, info] of Object.entries(membersObj)) {
    if (!isPlainObject(info)) continue;
    if (resolveMemberRole(name, info.role) !== 'narrator') continue;
    const cid = extractMemberConvId(info);
    if (!cid || !isSafeConversationId(cid)) continue;
    narrators.push({ cid, killed: info.killed === true, name });
  }
  narrators.sort((a, b) => Number(a.killed) - Number(b.killed) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const n of narrators) {
    const fallback = resolveSafeExistingPath(brainReal, [n.cid, 'swarm_view', 'view.json'], 'file');
    if (fallback) {
      return { sourceTag: `narrator:${n.cid}`, ...fallback };
    }
  }
  return null;
}

function computeSwarmEtag({
  swarmId,
  conversationId,
  tail,
  nowMs,
  membersFile,
  boardFile,
  planFile,
  viewFile,
  survivingTranscripts,
}) {
  const hash = crypto.createHash('sha1');
  hash.update(`swarm=${swarmId}\n`);
  hash.update(`conv=${conversationId}\n`);
  hash.update(`tail=${tail}\n`);
  hash.update(`members=${statToken(membersFile)}\n`);
  hash.update(`board=${statToken(boardFile)}\n`);
  hash.update(`plan=${statToken(planFile)}\n`);
  hash.update(`view=${viewFile ? `${viewFile.sourceTag}:${statToken(viewFile)}` : 'missing'}\n`);

  const sortedNames = Array.from(survivingTranscripts.keys()).sort();
  for (const name of sortedNames) {
    const info = survivingTranscripts.get(name);
    hash.update(
      `tr:${name}=${info ? `${statToken(info)}:${transcriptTimeBucket(info, nowMs)}` : 'missing'}\n`,
    );
  }
  return hash.digest('hex').slice(0, 16);
}

function extractGoalFields(goal) {
  if (!goal) return { title: null, line: null };
  if (typeof goal === 'string') {
    const trimmed = goal.trim();
    return { title: trimmed || null, line: null };
  }
  if (isPlainObject(goal)) {
    return {
      title: readString(goal.title),
      line: readString(goal.line),
    };
  }
  return { title: null, line: null };
}

function normalizeThreads(rawThreads) {
  if (!Array.isArray(rawThreads)) return [];
  const result = [];
  for (let i = 0; i < rawThreads.length; i += 1) {
    const t = rawThreads[i];
    if (!isPlainObject(t)) continue;
    const id = readString(t.id) ?? `thread-${i + 1}`;
    const title = typeof t.title === 'string' ? t.title.trim() : '';
    const goal = typeof t.goal === 'string' ? t.goal.trim() : '';
    const tasks = Array.isArray(t.tasks)
      ? t.tasks
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (isPlainObject(item) && typeof item.title === 'string') return item.title.trim();
            return '';
          })
          .filter(Boolean)
      : [];
    result.push({ id, title, goal, tasks });
  }
  return result;
}

function buildOverview(plan, view) {
  const planGoal = extractGoalFields(plan?.goal);
  const viewGoal = extractGoalFields(view?.goal);
  const headline = readString(view?.headline);
  const runningSummary = readString(view?.running_summary) ?? readString(view?.runningSummary);
  const viewThreads = normalizeThreads(view?.threads);
  const planThreads = normalizeThreads(plan?.threads);

  const hasView = Boolean(
    view && (headline || runningSummary || viewGoal.title || viewGoal.line || viewThreads.length > 0),
  );
  const hasPlan = Boolean(
    plan &&
      (planGoal.title ||
        planGoal.line ||
        planThreads.length > 0 ||
        (isPlainObject(plan.tasks) && Object.keys(plan.tasks).length > 0)),
  );

  return {
    source: hasView ? 'view' : hasPlan ? 'plan' : null,
    goalTitle: viewGoal.title ?? planGoal.title ?? null,
    goalLine: viewGoal.line ?? planGoal.line ?? null,
    headline,
    runningSummary,
    threads: viewThreads.length > 0 ? viewThreads : planThreads,
  };
}

function normalizeExplicitChannels(rawChannels) {
  if (!Array.isArray(rawChannels)) return null;
  const out = [];
  const seen = new Set();
  for (const item of rawChannels) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const norm = trimmed === '*' ? '*' : trimmed.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Read a complete or ETag-short-circuited snapshot of the native Swarm associated with `conversationId`.
 */
export function getSwarmSnapshot(conversationId, options = {}) {
  const normalizedConvId = typeof conversationId === 'string' && conversationId.trim()
    ? conversationId.trim()
    : null;

  const notFound = () => ({
    found: false,
    conversationId: normalizedConvId,
    swarmId: null,
    member: null,
  });

  if (!normalizedConvId || !isSafeConversationId(normalizedConvId)) {
    return notFound();
  }

  const appDataDir = options.appDataDir ?? resolveAppDataDir();
  const tail = clampTail(options.tail, DEFAULT_SWARM_TAIL);
  const requestedEtag = readString(options.etag);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  const brainInfo = getBrainInfo(appDataDir);
  if (!brainInfo) return notFound();
  const brainReal = brainInfo.path;

  const loc = locateSwarmForConversation(normalizedConvId, appDataDir, {
    bypassCache: Boolean(options.bypassCache),
    nowMs,
  });
  if (!loc) return notFound();

  const membersFile = resolveSafeExistingPath(
    brainReal,
    [loc.swarmId, '.system_generated', 'swarm', 'members.json'],
    'file',
  );
  if (!membersFile) return notFound();

  const membersJson = readBoundedJsonFile(membersFile.path, MAX_MEMBERS_JSON_BYTES);
  if (!membersJson || !isPlainObject(membersJson.members)) return notFound();

  const rawMembers = membersJson.members;
  const memberEntries = Object.entries(rawMembers).filter(
    ([name, info]) => Boolean(readString(name)) && isPlainObject(info),
  );

  // Stat board, plan, view, and surviving members' transcripts for ETag calculation
  const boardFile = resolveSafeExistingPath(
    brainReal,
    [loc.swarmId, '.system_generated', 'swarm', 'board.jsonl'],
    'file',
  );
  const planFile = resolveSafeExistingPath(
    brainReal,
    [loc.swarmId, '.system_generated', 'swarm', 'plan.json'],
    'file',
  );
  const viewFile = findViewFile(brainReal, loc.swarmId, rawMembers);

  const survivingTranscripts = new Map();
  for (const [name, info] of memberEntries) {
    if (info.killed === true) continue;
    const cid = extractMemberConvId(info);
    if (cid && isSafeConversationId(cid)) {
      const tr = resolveSafeExistingPath(
        brainReal,
        [cid, '.system_generated', 'logs', 'transcript.jsonl'],
        'file',
      );
      survivingTranscripts.set(name, tr);
    } else {
      survivingTranscripts.set(name, null);
    }
  }

  const etag = computeSwarmEtag({
    swarmId: loc.swarmId,
    conversationId: normalizedConvId,
    tail,
    nowMs,
    membersFile,
    boardFile,
    planFile,
    viewFile,
    survivingTranscripts,
  });

  if (requestedEtag && requestedEtag === etag) {
    return {
      found: true,
      unchanged: true,
      etag,
      conversationId: normalizedConvId,
      swarmId: loc.swarmId,
      member: loc.member,
    };
  }

  // Read optional plan.json and view.json (<= 64 KiB each)
  const plan = planFile ? readBoundedJsonFile(planFile.path, MAX_OVERVIEW_JSON_BYTES) : null;
  const view = viewFile ? readBoundedJsonFile(viewFile.path, MAX_OVERVIEW_JSON_BYTES) : null;
  const overview = buildOverview(plan, view);

  // Build preliminary member metadata
  const rosterNames = memberEntries.map(([name]) => name);
  const memberMetaByName = new Map();
  const memberMetaByLower = new Map();
  const memberChannelSets = new Map();

  for (const [name, info] of memberEntries) {
    const role = resolveMemberRole(name, info.role);
    const isRoleWorker = role === 'narrator' || role === 'monitor';
    const explicitChannels = normalizeExplicitChannels(info.channels);
    const initialChannels =
      explicitChannels ?? (role === 'coordinator' || isRoleWorker ? ['*'] : ['main']);

    const meta = {
      name,
      info,
      conversationId: extractMemberConvId(info),
      role,
      isRoleWorker,
      killed: info.killed === true,
      channels: initialChannels,
      posts: 0,
      lastPostSeq: null,
      lastPostTime: null,
    };
    memberMetaByName.set(name, meta);
    if (!memberMetaByLower.has(name.toLowerCase())) {
      memberMetaByLower.set(name.toLowerCase(), meta);
    }
    memberChannelSets.set(name, new Set(initialChannels));
  }

  const lookupMemberMeta = (agentName) => {
    if (!agentName) return null;
    return memberMetaByName.get(agentName) ?? memberMetaByLower.get(agentName.toLowerCase()) ?? null;
  };

  // Parse full board.jsonl via incremental cache (skip empty, malformed, and trailing half-written lines)
  const channelsMap = new Map();
  channelsMap.set('main', { name: 'main', topic: '', archived: false, messageCount: 0 });

  const ensureChannel = (rawName) => {
    if (typeof rawName !== 'string') return null;
    const norm = rawName.trim().toLowerCase();
    if (!norm || norm === '*') return null;
    let entry = channelsMap.get(norm);
    if (!entry) {
      entry = { name: norm, topic: '', archived: false, messageCount: 0 };
      channelsMap.set(norm, entry);
    }
    return entry;
  };

  const allMessages = [];
  let head = 0;

  if (boardFile) {
    const parsedBoard = readParsedBoard(boardFile.path, boardFile.stat);
    const boardData = getBoardEntriesWithMentions(parsedBoard, rosterNames);
    head = boardData.head;

    const processBoardRecord = (entry, mentionInfo) => {
      if (entry.isControl) {
        const control = entry.control;
        const op = readString(control.op)?.toLowerCase() ?? '';
        const ctrlChannel = readString(control.channel)?.toLowerCase() ?? '';
        if (ctrlChannel && ctrlChannel !== '*') {
          if (op === 'create') {
            const chEntry = ensureChannel(ctrlChannel);
            if (chEntry) {
              if (typeof control.topic === 'string') {
                chEntry.topic = control.topic.trim();
              }
              chEntry.archived = false;
            }
          } else if (op === 'archive') {
            const chEntry = ensureChannel(ctrlChannel);
            if (chEntry) {
              chEntry.archived = true;
              if (typeof control.topic === 'string' && control.topic.trim()) {
                chEntry.topic = control.topic.trim();
              }
            }
          } else if (op === 'subscribe') {
            ensureChannel(ctrlChannel);
          }

          let targetMembers = [];
          if (Array.isArray(control.members)) {
            targetMembers = control.members;
          } else if (typeof control.member === 'string' && control.member.trim()) {
            targetMembers = [control.member];
          } else if ((op === 'subscribe' || op === 'unsubscribe') && entry.agent) {
            targetMembers = [entry.agent];
          }

          for (const targetMember of targetMembers) {
            if (typeof targetMember !== 'string' || !targetMember.trim()) continue;
            const targetMeta = lookupMemberMeta(targetMember.trim());
            if (!targetMeta) continue;
            const chSet = memberChannelSets.get(targetMeta.name);
            if (!chSet || chSet.has('*')) continue;
            if (op === 'create' || op === 'subscribe') {
              chSet.add(ctrlChannel);
            } else if (op === 'unsubscribe' && ctrlChannel !== 'main') {
              chSet.delete(ctrlChannel);
            }
          }
        }

        allMessages.push({
          seq: entry.seq,
          agent: entry.agent,
          channel: entry.channel,
          text: entry.text,
          time: entry.time,
          timeMs: entry.timeMs,
          mentions: [],
          all: false,
          channelMentions: [],
          isControl: true,
          control,
        });
      } else {
        const chEntry = ensureChannel(entry.channel);
        if (chEntry) {
          chEntry.messageCount += 1;
        }

        const posterMeta = lookupMemberMeta(entry.agent);
        if (posterMeta) {
          posterMeta.posts += 1;
          posterMeta.lastPostSeq = entry.seq;
          posterMeta.lastPostTime = entry.time;
        }

        allMessages.push({
          seq: entry.seq,
          agent: entry.agent,
          channel: entry.channel,
          text: entry.text,
          time: entry.time,
          timeMs: entry.timeMs,
          mentions: mentionInfo.mentions,
          all: mentionInfo.all,
          channelMentions: mentionInfo.channelMentions,
          isControl: false,
          control: null,
        });
      }
    };

    for (let i = 0; i < boardData.completeRecords.length; i += 1) {
      processBoardRecord(boardData.completeRecords[i], boardData.completeMentions[i]);
    }
    if (boardData.trailingRecord) {
      processBoardRecord(boardData.trailingRecord, boardData.trailingMention);
    }
  }

  // Finalize member channel lists and add any non-* member channels to channelsMap
  for (const meta of memberMetaByName.values()) {
    const chSet = memberChannelSets.get(meta.name);
    if (chSet) {
      meta.channels = Array.from(chSet);
    }
    for (const ch of meta.channels) {
      if (ch !== '*') {
        ensureChannel(ch);
      }
    }
  }

  // Compute interaction edges over all non-control messages
  const activeTaskMembers = [];
  const channelSubscribers = new Map();
  for (const meta of memberMetaByName.values()) {
    if (!meta.killed && !meta.isRoleWorker) {
      activeTaskMembers.push(meta.name);
      for (const ch of meta.channels) {
        if (ch === '*') continue;
        let subs = channelSubscribers.get(ch);
        if (!subs) {
          subs = new Set();
          channelSubscribers.set(ch, subs);
        }
        subs.add(meta.name);
      }
    }
  }

  const edgeMap = new Map();
  const bumpEdge = (from, to, kind) => {
    const key = `${from}\0${to}`;
    let edge = edgeMap.get(key);
    if (!edge) {
      edge = { from, to, count: 0, direct: 0, viaAll: 0 };
      edgeMap.set(key, edge);
    }
    edge.count += 1;
    if (kind === 'direct') {
      edge.direct += 1;
    } else {
      edge.viaAll += 1;
    }
  };

  for (const msg of allMessages) {
    if (msg.isControl || !msg.agent) continue;
    const senderMeta = lookupMemberMeta(msg.agent);
    if (senderMeta?.isRoleWorker) continue;
    const senderName = senderMeta ? senderMeta.name : msg.agent;

    const directTargets = new Set();
    for (const target of msg.mentions) {
      if (target === senderName) continue;
      const targetMeta = lookupMemberMeta(target);
      if (targetMeta?.isRoleWorker) continue;
      directTargets.add(targetMeta ? targetMeta.name : target);
    }

    for (const ch of msg.channelMentions) {
      const subs = channelSubscribers.get(ch);
      if (!subs) continue;
      for (const target of subs) {
        if (target === senderName) continue;
        directTargets.add(target);
      }
    }

    for (const target of directTargets) {
      bumpEdge(senderName, target, 'direct');
    }

    if (msg.all) {
      for (const target of activeTaskMembers) {
        if (target === senderName || directTargets.has(target)) continue;
        bumpEdge(senderName, target, 'viaAll');
      }
    }
  }

  const edges = Array.from(edgeMap.values()).sort(
    (a, b) =>
      b.count - a.count ||
      b.direct - a.direct ||
      (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) ||
      (a.to < b.to ? -1 : a.to > b.to ? 1 : 0),
  );

  // Inspect surviving members' transcripts and assemble final member objects
  const planTasks = isPlainObject(plan?.tasks) ? plan.tasks : {};
  const members = [];
  for (const meta of memberMetaByName.values()) {
    const { info } = meta;
    const wakeMode = readString(info.wake_mode) ?? readString(info.wakeMode) ?? null;
    let status = 'killed';
    let stuck = false;
    let steps = 0;
    let activity = null;
    let failure = null;
    let transcriptModel = null;

    if (!meta.killed) {
      const trInfo = survivingTranscripts.get(meta.name);
      if (trInfo) {
        const inspected = inspectMemberTranscript(trInfo.path, {
          nowMs,
          stat: trInfo.stat,
          wakeMode,
        });
        status = inspected.status;
        stuck = inspected.stuck;
        steps = inspected.steps;
        activity = inspected.activity;
        failure = inspected.failure;
        transcriptModel = inspected.model;
      } else {
        status = deriveFallbackStatusFromWakeMode(wakeMode);
      }
    }

    const rawLastRead = info.last_read_seq ?? info.lastReadSeq;
    const lastReadSeq =
      rawLastRead !== undefined && rawLastRead !== null && Number.isFinite(Number(rawLastRead))
        ? Math.floor(Number(rawLastRead))
        : 0;
    let unread = 0;
    if (!meta.killed && lastReadSeq < head) {
      const seesAll = meta.channels.includes('*');
      const visibleSet = seesAll ? null : new Set(['main', ...meta.channels]);
      for (const msg of allMessages) {
        if (msg.isControl) continue;
        if (msg.seq <= lastReadSeq) continue;
        if (seesAll || visibleSet.has(msg.channel)) {
          unread += 1;
        }
      }
    }

    const model = readString(info.model) ?? transcriptModel ?? null;
    const taskHint = readString(planTasks[meta.name]);
    const isSelf =
      (loc.member !== null && meta.name === loc.member) ||
      (Boolean(meta.conversationId) && meta.conversationId === normalizedConvId);

    members.push({
      name: meta.name,
      conversationId: meta.conversationId,
      role: meta.role,
      isRoleWorker: meta.isRoleWorker,
      model,
      status,
      stuck,
      wakeMode,
      channels: meta.channels,
      posts: meta.posts,
      unread,
      lastPostSeq: meta.lastPostSeq,
      lastPostTime: meta.lastPostTime,
      steps,
      activity,
      failure,
      taskHint,
      isSelf,
    });
  }

  members.sort((a, b) => {
    const sa = STATUS_ORDER[a.status] ?? 3;
    const sb = STATUS_ORDER[b.status] ?? 3;
    if (sa !== sb) return sa - sb;
    const aCoord = a.name === 'coordinator' || a.role === 'coordinator' ? 0 : 1;
    const bCoord = b.name === 'coordinator' || b.role === 'coordinator' ? 0 : 1;
    if (aCoord !== bCoord) return aCoord - bCoord;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  // Counts cover task members only (excluding narrator/monitor role workers)
  const counts = { working: 0, waiting: 0, killed: 0, total: 0, active: 0 };
  for (const m of members) {
    if (m.isRoleWorker) continue;
    counts.total += 1;
    if (m.status === 'working') {
      counts.working += 1;
      counts.active += 1;
    } else if (m.status === 'waiting') {
      counts.waiting += 1;
      counts.active += 1;
    } else if (m.status === 'killed') {
      counts.killed += 1;
    }
  }

  // Sort channels: main first, then active channels alphabetically, then archived alphabetically
  const channels = Array.from(channelsMap.values()).sort((a, b) => {
    if (a.name === 'main') return -1;
    if (b.name === 'main') return 1;
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const totalMessages = allMessages.length;
  const truncated = totalMessages > tail;
  const messages = truncated ? allMessages.slice(totalMessages - tail) : allMessages;
  const title = typeof membersJson.title === 'string' ? membersJson.title.trim() : '';

  return {
    found: true,
    unchanged: false,
    etag,
    conversationId: normalizedConvId,
    swarmId: loc.swarmId,
    member: loc.member,
    title,
    head,
    totalMessages,
    truncated,
    channels,
    overview,
    counts,
    members,
    messages,
    edges,
  };
}
