import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAppDataDir } from './activity.mjs';
import { SERVER_VERSION, handleToolCall, readInboxHtml } from './mcp-tools.mjs';
import { getSwarmSnapshot } from './swarm.mjs';
import {
  SIDECAR_ID,
  SIDECAR_OPEN_PANEL_LINK,
  SIDECAR_PANEL_TITLE,
  SIDECAR_VIEW_PATH,
  clearSidecarPanelStatus,
  resolveDataDir,
  writeSidecarPanelStatus,
} from './state.mjs';

export {
  SIDECAR_ID,
  SIDECAR_OPEN_PANEL_LINK,
  SIDECAR_PANEL_TITLE,
  SIDECAR_VIEW_PATH,
};

export const BIND_HOST = '127.0.0.1';
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;
export const AGENTAPI_TIMEOUT_MS = 15_000;
export const AGENTAPI_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const SIDECAR_ALLOWED_TOOLS = new Set([
  'lead_decision_list',
  'lead_decision_answer',
  'lead_decision_clear',
  'lead_mode_status',
]);

const UNRESOLVED_PLACEHOLDER_RE = /\$\{[A-Z0-9_]+\}/;
const MAX_EXEC_DATA_DIR_ASCENT = 6;
const PLUGIN_DATA_DIR_NAME = 'antigravity-lead-mode';

function cleanEnvPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || UNRESOLVED_PLACEHOLDER_RE.test(trimmed)) return null;
  return path.resolve(trimmed);
}

function deriveExplicitAppDataDir(env = process.env) {
  const explicitSidecarAppData = cleanEnvPath(env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);
  if (explicitSidecarAppData) return explicitSidecarAppData;

  const explicitAppData = cleanEnvPath(env?.ANTIGRAVITY_APP_DATA_DIR);
  if (explicitAppData) return explicitAppData;

  const execDataDir = cleanEnvPath(env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (execDataDir) {
    let current = execDataDir;
    for (let depth = 0; depth <= MAX_EXEC_DATA_DIR_ASCENT; depth += 1) {
      if (path.basename(current) === 'sidecar_data') {
        const parent = path.dirname(current);
        if (parent && parent !== current) {
          return parent;
        }
      }
      try {
        const brainPath = path.join(current, 'brain');
        if (fs.existsSync(brainPath) && fs.statSync(brainPath).isDirectory()) {
          return current;
        }
      } catch {
        // Ignore filesystem stat errors while probing ancestors
      }
      const parent = path.dirname(current);
      if (!parent || parent === current) break;
      current = parent;
    }
  }

  return null;
}

export function resolveSidecarAppDataDir(env = process.env) {
  const derived = deriveExplicitAppDataDir(env);
  if (derived) return derived;
  return resolveAppDataDir(env);
}

export function resolveSidecarDataDir(env = process.env) {
  const explicitLeadData = cleanEnvPath(env?.LEAD_MODE_DATA_DIR);
  if (explicitLeadData) return explicitLeadData;

  const explicitPluginData = cleanEnvPath(env?.PLUGIN_DATA);
  if (explicitPluginData) return explicitPluginData;

  const derivedAppData = deriveExplicitAppDataDir(env);
  if (derivedAppData) {
    return path.join(derivedAppData, 'plugin_data', PLUGIN_DATA_DIR_NAME);
  }

  return resolveDataDir(env);
}

export function resolveSidecarEnv(env = process.env) {
  const appDataDir = resolveSidecarAppDataDir(env);
  const dataDir = resolveSidecarDataDir(env);
  const toolEnv = {
    ...(env && typeof env === 'object' ? env : {}),
    LEAD_MODE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };
  return { appDataDir, dataDir, toolEnv };
}

export function injectPreloadScript(html) {
  const preloadTag = '<script src="/preload.js"></script>';
  if (typeof html !== 'string' || !html) {
    return `${preloadTag}\n`;
  }
  if (/<script\b[^>]*\bsrc\s*=\s*["']\/preload\.js["'][^>]*>/i.test(html)) {
    return html;
  }
  const headClose = /<\/head\s*>/i.exec(html);
  if (headClose) {
    const idx = headClose.index;
    return `${html.slice(0, idx)}${preloadTag}\n${html.slice(idx)}`;
  }
  const firstScript = /<script\b/i.exec(html);
  if (firstScript) {
    const idx = firstScript.index;
    return `${html.slice(0, idx)}${preloadTag}\n${html.slice(idx)}`;
  }
  return `${preloadTag}\n${html}`;
}

export function getFallbackPreloadJs() {
  return `(function () {
  var injected =
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' &&
    window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
      ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
      : null;
  var rawSearch =
    typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
    window.__ANTIGRAVITY_SIDECAR_SEARCH__
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : (window.location && window.location.search) || '';
  var search = rawSearch && !rawSearch.startsWith('?') ? '?' + rawSearch : rawSearch;
  var params = new URLSearchParams(search);
  var token =
    (injected && typeof injected.token === 'string' ? injected.token : null) ??
    params.get('token');
  var conversationId =
    (injected && typeof injected.conversationId === 'string'
      ? injected.conversationId
      : null) ?? params.get('conversationId');

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('message', function (event) {
      if (event && event.data && event.data.type === 'theme-change') {
        var vars = event.data.payload && event.data.payload.cssVariables;
        if (vars && typeof vars === 'object' && document && document.documentElement) {
          Object.keys(vars).forEach(function (key) {
            document.documentElement.style.setProperty(key, vars[key]);
          });
        }
      }
    });
  }

  function secureFetch(url, options) {
    var opts = options && typeof options === 'object' ? Object.assign({}, options) : {};
    var headers = new Headers(opts.headers || {});
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (token) {
      headers.set('X-Sidecar-Token', token);
    }
    opts.headers = headers;
    return fetch(url, opts);
  }

  async function postSidecar(endpoint, payload) {
    var res = await secureFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
    if (!res.ok) {
      throw new Error(await res.text());
    }
    return res.json();
  }

  window.sidecar = {
    conversationId: conversationId,
    fetch: secureFetch,
    agent: {
      sendMessage: function (message, convId, opts) {
        var extra = opts && typeof opts === 'object' ? opts : {};
        return postSidecar('/_sidecar/send-message', {
          conversationId: convId || conversationId,
          message: message,
          title: extra.title,
          projectId: extra.projectId,
        });
      },
      startConversation: function (message, title, opts) {
        var extra = opts && typeof opts === 'object' ? opts : {};
        return postSidecar('/_sidecar/new-conversation', {
          message: message,
          title: title,
          model: extra.model,
          projectId: extra.projectId,
        });
      },
      getConversationMetadata: function (convId) {
        return postSidecar('/_sidecar/get-conversation-metadata', {
          conversationId: convId || conversationId,
        });
      },
    },
    ui: {
      toggleConversation: function (convId, options) {
        var payload =
          options && typeof options === 'object'
            ? Object.assign({ conversationId: convId }, options)
            : { conversationId: convId };
        if (window.parent) {
          window.parent.postMessage({ type: 'toggle-conversation', payload: payload }, '*');
        }
      },
      toggleAuxPane: function (request) {
        if (window.parent) {
          window.parent.postMessage({ type: 'toggle-aux-pane', payload: request }, '*');
        }
      },
    },
  };
})();
`;
}

export function loadPreloadJs({ appDataDir, skipSdk = false } = {}) {
  if (!skipSdk) {
    const candidates = [];
    if (typeof import.meta.resolve === 'function') {
      try {
        const resolvedUrl = import.meta.resolve('sidecar_sdk/preload.js');
        if (typeof resolvedUrl === 'string' && resolvedUrl.startsWith('file://')) {
          candidates.push(fileURLToPath(resolvedUrl));
        }
      } catch {
        // sidecar_sdk not resolvable via Node module resolution
      }
    }

    if (typeof appDataDir === 'string' && appDataDir.trim()) {
      candidates.push(
        path.join(appDataDir.trim(), 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
      );
    }

    const homeDir = os.homedir();
    candidates.push(
      path.join(homeDir, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
      path.join(homeDir, '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
    );

    const seen = new Set();
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const content = fs.readFileSync(candidate, 'utf8');
          if (content.trim()) {
            return content;
          }
        }
      } catch {
        // Try next candidate
      }
    }
  }

  return getFallbackPreloadJs();
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractRequestToken(req, url) {
  const headerVal = req.headers?.['x-sidecar-token'];
  if (Array.isArray(headerVal)) {
    const first = headerVal[0];
    if (typeof first === 'string' && first.length > 0) return first;
  } else if (typeof headerVal === 'string' && headerVal.length > 0) {
    return headerVal;
  }
  const queryToken = url.searchParams.get('token');
  return typeof queryToken === 'string' && queryToken.length > 0 ? queryToken : null;
}

function requiresTokenAuth(method, pathname) {
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  if (pathname === '/_sidecar' || pathname.startsWith('/_sidecar/')) return true;
  if (method !== 'GET' && method !== 'HEAD') return true;
  return false;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        const err = new Error(`Request body exceeds ${maxBytes} bytes`);
        err.code = 'PAYLOAD_TOO_LARGE';
        fail(err);
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
    });

    req.on('error', (err) => {
      fail(err);
    });
  });
}

export function createDefaultAgentApiRunner(
  env,
  { timeoutMs = AGENTAPI_TIMEOUT_MS, maxBuffer = AGENTAPI_MAX_BUFFER_BYTES, cwd } = {},
) {
  const effectiveTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : AGENTAPI_TIMEOUT_MS;
  const effectiveMaxBuffer =
    typeof maxBuffer === 'number' && Number.isFinite(maxBuffer) && maxBuffer > 0
      ? maxBuffer
      : AGENTAPI_MAX_BUFFER_BYTES;

  return (args, { projectId } = {}) =>
    new Promise((resolve, reject) => {
      const execEnv = { ...(env && typeof env === 'object' ? env : process.env) };
      if (projectId) {
        execEnv.ANTIGRAVITY_PROJECT_ID = projectId;
      }
      const exe =
        typeof execEnv.ANTIGRAVITY_AGENTAPI_EXE === 'string' && execEnv.ANTIGRAVITY_AGENTAPI_EXE.trim()
          ? execEnv.ANTIGRAVITY_AGENTAPI_EXE.trim()
          : null;
      const file = exe || 'agentapi';
      const execArgs = exe ? ['agentapi', ...args] : args;
      const execOpts = {
        encoding: 'utf8',
        env: execEnv,
        timeout: effectiveTimeout,
        maxBuffer: effectiveMaxBuffer,
        windowsHide: true,
      };
      if (typeof cwd === 'string' && cwd.trim()) {
        execOpts.cwd = cwd.trim();
      }

      execFile(file, execArgs, execOpts, (err, stdout, stderr) => {
        if (err) {
          if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
            reject(new Error(`agentapi timed out after ${effectiveTimeout}ms`));
            return;
          }
          const stderrText = typeof stderr === 'string' ? stderr.trim() : '';
          const msg = stderrText || (err instanceof Error ? err.message : String(err));
          reject(new Error(`agentapi failed: ${msg}`));
          return;
        }

        const trimmed = typeof stdout === 'string' ? stdout.trim() : '';
        if (!trimmed) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(trimmed));
        } catch (parseErr) {
          reject(
            new Error(
              `agentapi returned invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            ),
          );
        }
      });
    });
}

function parsePort(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return null;
  return parsed;
}

function resolveListenPort(optionsPort, env) {
  const fromOpt = parsePort(optionsPort);
  if (fromOpt !== null) return fromOpt;
  const fromSidecarEnv = parsePort(env?.ANTIGRAVITY_SIDECAR_WEB_PORT);
  if (fromSidecarEnv !== null) return fromSidecarEnv;
  const fromPortEnv = parsePort(env?.PORT);
  if (fromPortEnv !== null) return fromPortEnv;
  return 0;
}

function toolErrorPayload(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

async function parseJsonObjectBody(req, res, { toolFormat = false } = {}) {
  let raw;
  try {
    raw = await readRequestBody(req, MAX_REQUEST_BODY_BYTES);
  } catch (err) {
    if (err && err.code === 'PAYLOAD_TOO_LARGE') {
      sendJson(
        res,
        413,
        toolFormat
          ? toolErrorPayload('错误：请求体过大，超过 256 KiB 限制')
          : { error: 'Payload Too Large' },
      );
      return null;
    }
    sendJson(
      res,
      400,
      toolFormat
        ? toolErrorPayload(`错误：读取请求体失败：${err instanceof Error ? err.message : String(err)}`)
        : { error: 'Failed to read request body' },
    );
    return null;
  }

  let parsed;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    sendJson(
      res,
      400,
      toolFormat ? toolErrorPayload('错误：请求体必须是合法 JSON') : { error: 'Invalid JSON body' },
    );
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    sendJson(
      res,
      400,
      toolFormat
        ? toolErrorPayload('错误：请求体必须是 JSON 对象')
        : { error: 'Request body must be a JSON object' },
    );
    return null;
  }

  return parsed;
}

export function createSidecarRequestHandler(options = {}) {
  const baseEnv = options.env && typeof options.env === 'object' ? options.env : process.env;
  const resolved = resolveSidecarEnv(baseEnv);
  const appDataDir =
    typeof options.appDataDir === 'string' && options.appDataDir.trim()
      ? path.resolve(options.appDataDir.trim())
      : resolved.appDataDir;
  const dataDir =
    typeof options.dataDir === 'string' && options.dataDir.trim()
      ? path.resolve(options.dataDir.trim())
      : resolved.dataDir;
  const toolEnv = {
    ...resolved.toolEnv,
    LEAD_MODE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };

  const expectedToken =
    options.token !== undefined
      ? typeof options.token === 'string'
        ? options.token
        : ''
      : typeof baseEnv?.ANTIGRAVITY_SIDECAR_UI_TOKEN === 'string'
        ? baseEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN
        : '';

  const runAgentApi =
    typeof options.agentApiRunner === 'function'
      ? options.agentApiRunner
      : createDefaultAgentApiRunner(toolEnv, {
          timeoutMs: options.agentApiTimeoutMs,
          cwd: options.agentApiCwd,
        });

  const readHtml =
    typeof options.readHtml === 'function' ? options.readHtml : () => readInboxHtml(toolEnv);

  const getPreload =
    typeof options.preloadJs === 'string'
      ? () => options.preloadJs
      : () => loadPreloadJs({ appDataDir, skipSdk: Boolean(options.skipSdkPreload) });

  return async function handleSidecarRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', `http://${BIND_HOST}`);
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }

    const pathname = url.pathname;

    if (expectedToken && requiresTokenAuth(method, pathname)) {
      const provided = extractRequestToken(req, url);
      if (!timingSafeTokenEqual(provided, expectedToken)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
    }

    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET, HEAD' });
        return;
      }
      const html = injectPreloadScript(readHtml(toolEnv));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? '' : html);
      return;
    }

    if (pathname === '/preload.js') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET, HEAD' });
        return;
      }
      const js = getPreload();
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? '' : js);
      return;
    }

    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET, HEAD' });
        return;
      }
      const body = JSON.stringify({
        ok: true,
        sidecarId: SIDECAR_ID,
        version: SERVER_VERSION,
        dataDir,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? '' : body);
      return;
    }

    if (pathname === '/api/swarm') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
        return;
      }
      const conversationId = url.searchParams.get('conversationId');
      const etag = url.searchParams.get('etag');
      const tail = url.searchParams.get('tail');
      const snapshot = getSwarmSnapshot(conversationId, {
        appDataDir,
        etag,
        tail,
      });
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname === '/api/tool') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, res, { toolFormat: true });
      if (!body) return;

      const toolName = typeof body.name === 'string' ? body.name.trim() : '';
      if (!toolName) {
        sendJson(res, 400, toolErrorPayload('错误：缺少工具名 name'));
        return;
      }

      if (
        body.arguments !== undefined &&
        (body.arguments === null || typeof body.arguments !== 'object' || Array.isArray(body.arguments))
      ) {
        sendJson(res, 400, toolErrorPayload('错误：arguments 必须为对象'));
        return;
      }

      if (!SIDECAR_ALLOWED_TOOLS.has(toolName)) {
        sendJson(res, 403, toolErrorPayload('错误：不允许通过 Sidecar 调用该工具'));
        return;
      }

      const toolArgs = body.arguments || {};
      const result = handleToolCall(toolName, toolArgs, toolEnv);
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/_sidecar/send-message') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, res);
      if (!body) return;

      const conversationId =
        typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
      const message = typeof body.message === 'string' ? body.message : '';
      if (!conversationId || !message.trim()) {
        sendJson(res, 400, { error: 'conversationId and message must be non-empty strings' });
        return;
      }

      const args = ['send-message'];
      if (typeof body.title === 'string' && body.title.trim()) {
        args.push('--title', body.title.trim());
      }
      args.push(conversationId, message);
      const projectId =
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;

      try {
        const result = await runAgentApi(args, { projectId });
        sendJson(res, 200, result ?? {});
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (pathname === '/_sidecar/new-conversation') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, res);
      if (!body) return;

      const message = typeof body.message === 'string' ? body.message : '';
      if (!message.trim()) {
        sendJson(res, 400, { error: 'message must be a non-empty string' });
        return;
      }

      const model =
        typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'flash';
      const projectId =
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;
      const args = ['new-conversation', '--model', model];
      if (typeof body.title === 'string' && body.title.trim()) {
        args.push('--title', body.title.trim());
      }
      args.push(message);

      try {
        const result = await runAgentApi(args, {
          projectId,
        });
        sendJson(res, 200, result ?? {});
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (pathname === '/_sidecar/get-conversation-metadata') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, res);
      if (!body) return;

      const conversationId =
        typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
      if (!conversationId) {
        sendJson(res, 400, { error: 'conversationId must be a non-empty string' });
        return;
      }

      const projectId =
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;

      try {
        const result = await runAgentApi(['get-conversation-metadata', conversationId], {
          projectId,
        });
        sendJson(res, 200, result ?? {});
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  };
}

export function startSidecarServer(options = {}) {
  const baseEnv = options.env && typeof options.env === 'object' ? options.env : process.env;
  const resolved = resolveSidecarEnv(baseEnv);
  const appDataDir =
    typeof options.appDataDir === 'string' && options.appDataDir.trim()
      ? path.resolve(options.appDataDir.trim())
      : resolved.appDataDir;
  const dataDir =
    typeof options.dataDir === 'string' && options.dataDir.trim()
      ? path.resolve(options.dataDir.trim())
      : resolved.dataDir;

  const listenPort = resolveListenPort(options.port, baseEnv);
  const handler = createSidecarRequestHandler({
    ...options,
    env: baseEnv,
    appDataDir,
    dataDir,
  });

  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, BIND_HOST, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : listenPort;
      const startedAt = new Date().toISOString();

      writeSidecarPanelStatus(
        {
          sidecarId: SIDECAR_ID,
          viewPath: SIDECAR_VIEW_PATH,
          title: SIDECAR_PANEL_TITLE,
          link: SIDECAR_OPEN_PANEL_LINK,
          pid: process.pid,
          port,
          startedAt,
        },
        dataDir,
      );

      let closed = false;
      const close = () => {
        if (closed) return Promise.resolve();
        closed = true;
        return new Promise((resolveClose) => {
          server.close(() => {
            try {
              clearSidecarPanelStatus(process.pid, dataDir);
            } finally {
              resolveClose();
            }
          });
          if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections();
          }
        });
      };

      resolve({
        server,
        port,
        url: `http://${BIND_HOST}:${port}`,
        dataDir,
        appDataDir,
        close,
      });
    });
  });
}
