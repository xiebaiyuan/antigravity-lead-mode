import {
  INBOX_RESOURCE_URI,
  MCP_APP_MIME,
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  errResult,
  handleToolCall,
  readInboxHtml,
} from './mcp-tools.mjs';

export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

const SUPPORTED_PROTOCOL_SET = new Set(SUPPORTED_PROTOCOL_VERSIONS);
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const HEADER_PREFIX_RE = /^(content-length|content-type)\s*:/i;

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string') {
    const trimmed = requested.trim();
    if (SUPPORTED_PROTOCOL_SET.has(trimmed)) {
      return trimmed;
    }
  }
  return LATEST_PROTOCOL_VERSION;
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
  const isNotification =
    !Object.prototype.hasOwnProperty.call(message, 'id') || message.id === undefined;

  if (typeof method !== 'string') {
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Missing method' },
    };
  }

  // Handle JSON-RPC 2.0 notifications (requests without `id` or `notifications/*`) without replying
  if (isNotification || method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize': {
        const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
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
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  } catch (err) {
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

function findHeaderSeparator(buffer) {
  const crlfSep = buffer.indexOf('\r\n\r\n');
  const lfSep = buffer.indexOf('\n\n');
  if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
    return { sepIdx: crlfSep, sepLen: 4 };
  }
  if (lfSep !== -1) {
    return { sepIdx: lfSep, sepLen: 2 };
  }
  return { sepIdx: -1, sepLen: 0 };
}

function extractContentLength(headerText) {
  const lines = headerText.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^content-length\s*:\s*(\d+)\s*$/i);
    if (match) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value >= 0) {
        return value;
      }
    }
  }
  return null;
}

/**
 * Dual-mode Stdio frame parser supporting both:
 *  - Standard MCP newline-delimited JSON (NDJSON)
 *  - LSP-style Content-Length / Content-Type framed JSON-RPC messages
 *
 * Invokes `onMessage(parsed, framing)` and `onParseError(err, framing)`
 * where `framing` is `'content-length'` or `'ndjson'`.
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

      // Detect LSP-style Content-Length / Content-Type header framing (case-insensitive)
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 64)).toString('ascii');
      if (HEADER_PREFIX_RE.test(headPreview)) {
        const { sepIdx, sepLen } = findHeaderSeparator(buffer);
        if (sepIdx === -1) return; // Wait for complete header block

        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const contentLength = extractContentLength(headerText);
        if (contentLength === null) {
          buffer = buffer.subarray(sepIdx + sepLen);
          onParseError?.(new Error('Invalid Content-Length header'), 'content-length');
          continue;
        }

        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLength) return; // Wait for full body bytes

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        try {
          onMessage(JSON.parse(bodyText), 'content-length');
        } catch (err) {
          onParseError?.(err, 'content-length');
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
        onMessage(JSON.parse(lineText), 'ndjson');
      } catch (err) {
        onParseError?.(err, 'ndjson');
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
      if (HEADER_PREFIX_RE.test(remaining)) return;
      try {
        onMessage(JSON.parse(remaining), 'ndjson');
      } catch (err) {
        onParseError?.(err, 'ndjson');
      }
    },
  };
}

export function startStdioServer({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
} = {}) {
  const logErr = (msg) => {
    try {
      stderr.write(`[lead-mode-mcp] ${msg}\n`);
    } catch {
      // ignore stderr write failures
    }
  };

  let lastFraming = 'ndjson';

  const send = (payload, framing = 'ndjson') => {
    const body = JSON.stringify(payload);
    if (framing === 'content-length') {
      stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
    } else {
      stdout.write(`${body}\n`);
    }
  };

  const parser = createStdioParser(
    (msg, framing = 'ndjson') => {
      lastFraming = framing;
      const response = handleJsonRpcMessage(msg, env);
      if (response) send(response, framing);
    },
    (err, framing) => {
      const effectiveFraming = framing || lastFraming;
      lastFraming = effectiveFraming;
      logErr(`JSON parse error: ${err?.message || err}`);
      send(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        },
        effectiveFraming,
      );
    },
  );

  stdin.on('data', (chunk) => parser.push(chunk));
  stdin.on('end', () => parser.flush());
  stdin.on('error', (err) => logErr(`stdin error: ${err?.message || err}`));
  stdout.on('error', (err) => logErr(`stdout error: ${err?.message || err}`));
}
