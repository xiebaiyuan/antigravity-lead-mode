#!/usr/bin/env node
import { isMainModule } from '../lib/cli-utils.mjs';
import {
  INBOX_RESOURCE_URI,
  MCP_APP_MIME,
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  handleToolCall,
  readInboxHtml,
} from '../lib/mcp-tools.mjs';
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  createStdioParser,
  handleJsonRpcMessage,
  startStdioServer,
} from '../lib/stdio-rpc.mjs';

export {
  INBOX_RESOURCE_URI,
  MCP_APP_MIME,
  SERVER_NAME,
  SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOLS,
  createStdioParser,
  handleJsonRpcMessage,
  handleToolCall,
  readInboxHtml,
  startStdioServer,
};

if (isMainModule(import.meta.url)) {
  startStdioServer();
}
