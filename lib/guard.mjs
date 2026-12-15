import fs from 'node:fs';
import path from 'node:path';
import { detectSourceContext, resolveDataDir } from './state.mjs';

export const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

export const TARGET_PATH_KEYS = [
  'Path',
  'TargetFile',
  'AbsolutePath',
  'TargetFilePath',
  'path',
  'file_path',
  'filePath',
  'filepath',
  'target_path',
  'targetPath',
  'destination',
  'Destination',
  'filename',
  'fileName',
];

const IS_CASE_INSENSITIVE_PLATFORM = process.platform === 'darwin' || process.platform === 'win32';
const MAX_SYMLINK_DEPTH = 40;

export function extractTargetPath(args = {}) {
  if (!args || typeof args !== 'object') return null;
  for (const key of TARGET_PATH_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export function normalizeTargetPath(targetPath, baseCwd = null) {
  const normalizedSlashes = String(targetPath).replace(/\\/g, '/');
  if (path.isAbsolute(normalizedSlashes)) {
    return path.resolve(normalizedSlashes);
  }
  if (baseCwd) {
    return path.resolve(String(baseCwd).replace(/\\/g, '/'), normalizedSlashes);
  }
  return path.resolve(normalizedSlashes);
}

/**
 * Resolve realpath for the deepest existing ancestor of `targetPath`,
 * following dangling symlinks along the way, then re-attaching missing tail segments.
 */
export function realpathWithMissingTail(targetPath) {
  const resolved = path.resolve(String(targetPath));
  const tail = [];
  let current = resolved;
  const visitedLinks = new Set();

  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        // Resolve dangling symlink so `.scratch/escape -> ../src/new.js` cannot bypass the guard
        try {
          const lstat = fs.lstatSync(current);
          if (
            lstat.isSymbolicLink() &&
            !visitedLinks.has(current) &&
            visitedLinks.size < MAX_SYMLINK_DEPTH
          ) {
            visitedLinks.add(current);
            const linkTarget = fs.readlinkSync(current);
            current = path.resolve(path.dirname(current), linkTarget);
            continue;
          }
        } catch {
          // Not an existing symlink; walk up to parent
        }

        const parent = path.dirname(current);
        if (parent === current) {
          return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
        }
        tail.push(path.basename(current));
        current = parent;
        continue;
      }
      return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
    }
  }
}

/**
 * Strict containment check using path.relative.
 * Prevents sibling-prefix bypasses such as `.scratch-other` vs `.scratch`
 * and rejects `..` traversal outside dirResolved.
 * Uses case-insensitive comparison on macOS and Windows.
 */
export function isPathInsideDir(targetResolved, dirResolved) {
  const lhs = IS_CASE_INSENSITIVE_PLATFORM ? String(targetResolved).toLowerCase() : String(targetResolved);
  const rhs = IS_CASE_INSENSITIVE_PLATFORM ? String(dirResolved).toLowerCase() : String(dirResolved);
  const rel = path.relative(rhs, lhs);
  if (rel === '') return true;
  if (rel === '..') return false;
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

export function isAllowedLeadWritePath(
  targetPath,
  { cwd = null, workspacePaths = [], artifactDirectoryPath = null, allowReports = true } = {},
) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { allowed: false, matched: null, resolvedPath: null };
  }

  const rootCandidates = [];
  const seenRoots = new Set();
  const addRoot = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    const resolved = path.resolve(candidate.replace(/\\/g, '/'));
    const dedupKey = IS_CASE_INSENSITIVE_PLATFORM ? resolved.toLowerCase() : resolved;
    if (!seenRoots.has(dedupKey)) {
      seenRoots.add(dedupKey);
      rootCandidates.push(resolved);
    }
  };

  addRoot(cwd);
  if (Array.isArray(workspacePaths)) {
    for (const wp of workspacePaths) addRoot(wp);
  }

  const baseCwd = rootCandidates[0] || null;
  const targetNormalized = normalizeTargetPath(targetPath, baseCwd);
  const targetResolved = realpathWithMissingTail(targetNormalized);

  // 1. Allow <root>/.scratch/...
  for (const root of rootCandidates) {
    const scratchDir = realpathWithMissingTail(path.resolve(root, '.scratch'));
    if (isPathInsideDir(targetResolved, scratchDir)) {
      return { allowed: true, matched: 'scratch', resolvedPath: targetResolved };
    }
  }

  // 2. Allow <root>/reports/... when allowReports !== false
  if (allowReports !== false) {
    for (const root of rootCandidates) {
      const reportsDir = realpathWithMissingTail(path.resolve(root, 'reports'));
      if (isPathInsideDir(targetResolved, reportsDir)) {
        return { allowed: true, matched: 'reports', resolvedPath: targetResolved };
      }
    }
  }

  // 3. Allow <artifactDirectoryPath>/...
  if (typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim()) {
    const artifactDir = realpathWithMissingTail(
      path.resolve(artifactDirectoryPath.replace(/\\/g, '/')),
    );
    if (isPathInsideDir(targetResolved, artifactDir)) {
      return { allowed: true, matched: 'artifact', resolvedPath: targetResolved };
    }
  }

  return { allowed: false, matched: null, resolvedPath: targetResolved };
}

/**
 * Evaluate Antigravity PreToolUse hook payload.
 * Returns strict protojson-compatible object:
 *  - { decision: 'allow' } to allow
 *  - { decision: 'deny', reason: '...' } to block
 */
export function evaluateWriteGuard(stdinPayload = {}, env = process.env, dataDir = resolveDataDir(env)) {
  const ctx = detectSourceContext(stdinPayload, env, dataDir);

  // Only guard an active Lead root conversation.
  // Normal sessions and Lead teammates (subagents) are always allowed.
  if (!ctx.isLeadRoot) {
    return { decision: 'allow' };
  }

  const toolName = stdinPayload?.toolCall?.name;
  if (!toolName || !WRITE_TOOL_NAMES.has(toolName)) {
    return { decision: 'allow' };
  }

  const args = stdinPayload?.toolCall?.args || {};
  const targetPath = extractTargetPath(args);
  if (!targetPath) {
    return {
      decision: 'deny',
      reason: `Lead 模式防误写守卫已拦截工具「${toolName}」的写入：无法识别写目标路径（已检查参数键：${TARGET_PATH_KEYS.join(', ')}）。当前为已激活的 Lead 根会话，默认按 fail-closed 拦截；请确认目标路径或使用 invoke_subagent 派执行成员修改业务文件。`,
    };
  }

  const cwd = stdinPayload?.cwd || ctx.state?.cwd || null;
  const workspacePaths = Array.isArray(stdinPayload?.workspacePaths) ? stdinPayload.workspacePaths : [];
  const artifactDirectoryPath = stdinPayload?.artifactDirectoryPath || null;
  const allowReports = ctx.state?.allowReports !== false;

  const check = isAllowedLeadWritePath(targetPath, {
    cwd,
    workspacePaths,
    artifactDirectoryPath,
    allowReports,
  });

  if (check.allowed) {
    return { decision: 'allow' };
  }

  const allowedAreas = allowReports
    ? '.scratch/、reports/ 与 artifact 目录'
    : '.scratch/ 与 artifact 目录';

  return {
    decision: 'deny',
    reason: `Lead 模式防误写守卫已拦截对「${targetPath}」的写入：当前为已激活的 Lead 根会话，仅可维护 ${allowedAreas}。请使用 invoke_subagent 派执行成员修改业务文件，或调用 lead_mode_deactivate 退出 Lead 模式。`,
  };
}
