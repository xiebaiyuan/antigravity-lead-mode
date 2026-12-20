import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getTranscriptPath } from '../lib/activity.mjs';
import {
  INBOX_RESOURCE_URI,
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  handleToolCall,
  readInboxHtml,
} from '../lib/mcp-tools.mjs';
import { activateLeadMode } from '../lib/state.mjs';
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  createStdioParser,
  handleJsonRpcMessage,
  startStdioServer,
} from '../lib/stdio-rpc.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const MCP_SERVER_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
const BUILT_INBOX_HTML_PATH = path.join(PLUGIN_ROOT, 'app', 'inbox.html');

const EXPECTED_TOOLS = [
  'lead_mode_status',
  'lead_mode_activate',
  'lead_mode_deactivate',
  'lead_decision_post',
  'lead_decision_list',
  'lead_decision_answer',
  'lead_decision_clear',
  'lead_task_create',
  'lead_task_update',
  'lead_task_list',
  'lead_activity',
];

function writeTranscript(appDataDir, conversationId, records) {
  const transcriptPath = getTranscriptPath(conversationId, appDataDir);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const lines = records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
  return transcriptPath;
}

function createMcpClient(envOverrides = {}, { scriptPath = MCP_SERVER_SCRIPT, cwd = PLUGIN_ROOT } = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    cwd,
    env: {
      ...process.env,
      PLUGIN_ROOT: cwd,
      ...envOverrides,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let nextId = 1;
  const pending = new Map();

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let closed = false;
  child.once('close', (code) => {
    closed = true;
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(new Error(`MCP server exited early (code=${code}) before responding (stderr: ${stderrBuf})`));
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error(`MCP server already closed before ${method} (stderr: ${stderrBuf})`));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for MCP response to ${method} (stderr: ${stderrBuf})`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const notify = (method, params = {}) => {
    if (!closed) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }
  };

  const close = () =>
    new Promise((resolve) => {
      if (closed || child.exitCode !== null || child.signalCode !== null) {
        resolve({ stderr: stderrBuf });
        return;
      }
      child.once('close', () => resolve({ stderr: stderrBuf }));
      child.stdin.end();
    });

  return { request, notify, close };
}

function encodeContentLengthFrame(bodyStr, extraHeader = '') {
  const byteLen = Buffer.byteLength(bodyStr, 'utf8');
  return `${extraHeader}Content-Length: ${byteLen}\r\n\r\n${bodyStr}`;
}

test('mcp-server e2e over stdio JSON-RPC 2.0: full 11-tool closed loop with clean stderr', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  const appDataDir = path.join(tmpDir, 'app-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  const convId = 'conv-mcp-e2e-1';
  const subConvId = 'sub-mcp-worker-1';

  // Seed root + subagent transcripts for lead_activity E2E
  writeTranscript(appDataDir, convId, [
    {
      timestamp: '2026-12-11T12:00:00Z',
      type: 'tool_call',
      id: 'call-sub-1',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'Auth Worker', Prompt: 'Implement auth' },
    },
    {
      timestamp: '2026-12-11T12:00:01Z',
      type: 'tool_result',
      toolCallId: 'call-sub-1',
      result: { conversationId: subConvId },
    },
  ]);
  writeTranscript(appDataDir, subConvId, [
    {
      timestamp: '2026-12-11T12:00:05Z',
      type: 'tool_call',
      name: 'write_file',
      args: { Path: 'src/auth/login.mjs' },
    },
    {
      timestamp: '2026-12-11T12:00:08Z',
      role: 'assistant',
      text: 'Auth login handler implemented and verified.',
    },
  ]);

  const client = createMcpClient({
    LEAD_MODE_DATA_DIR: dataDir,
    PLUGIN_DATA: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
      conversationId: convId,
      rootConversationId: convId,
    }),
  });

  try {
    // 1. initialize
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-harness', version: '1.0.0' },
    });
    assert.equal(initRes.error, undefined);
    assert.equal(initRes.result.protocolVersion, '2025-03-26');
    assert.equal(initRes.result.serverInfo.name, SERVER_NAME);
    assert.equal(initRes.result.serverInfo.version, SERVER_VERSION);
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);

    // 2. notifications/initialized (no response expected)
    client.notify('notifications/initialized', {});

    // 3. ping
    const pingRes = await client.request('ping', {});
    assert.deepEqual(pingRes.result, {});

    // 4. tools/list
    const toolsRes = await client.request('tools/list', {});
    const tools = toolsRes.result.tools;
    assert.equal(tools.length, 11);
    assert.deepEqual(
      tools.map((t) => t.name),
      EXPECTED_TOOLS,
    );

    const listTool = tools.find((t) => t.name === 'lead_decision_list');
    assert.equal(listTool._meta?.ui?.resourceUri, INBOX_RESOURCE_URI);
    assert.deepEqual(listTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Lead 决策箱' },
    ]);

    // 5. resources/list
    const resList = await client.request('resources/list', {});
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, INBOX_RESOURCE_URI);
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    // 6. resources/read
    const resRead = await client.request('resources/read', { uri: INBOX_RESOURCE_URI });
    assert.equal(resRead.result.contents.length, 1);
    const content = resRead.result.contents[0];
    assert.equal(content.uri, INBOX_RESOURCE_URI);
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    const builtHtml = fs.readFileSync(BUILT_INBOX_HTML_PATH, 'utf8');
    assert.equal(content.text, builtHtml, 'resources/read must return the real built app/inbox.html');
    assert.equal(content.text.includes('UI 占位页'), false);

    // 7. lead_mode_activate
    const actRes = await client.request('tools/call', {
      name: 'lead_mode_activate',
      arguments: {
        effort: 'e2e-effort',
        cwd: workspaceDir,
        allow_reports: true,
      },
    });
    assert.equal(actRes.result.isError, undefined);
    assert.equal(actRes.result.structuredContent.active, true);
    assert.equal(actRes.result.structuredContent.conversationId, convId);
    assert.equal(actRes.result.structuredContent.effort, 'e2e-effort');

    // 8. lead_decision_post (2 items: dec-1 to answer, dec-2 to clear)
    const postRes1 = await client.request('tools/call', {
      name: 'lead_decision_post',
      arguments: {
        title: 'API version strategy',
        question: 'Path prefix or header?',
        kind: 'single',
        options: [
          { key: 'path', label: '/v1/ prefix', recommended: true },
          { key: 'header', label: 'Accept header' },
        ],
      },
    });
    assert.equal(postRes1.result.isError, undefined);
    assert.equal(postRes1.result.structuredContent.item.id, 'dec-1');
    assert.equal(postRes1.result.structuredContent.item.status, 'pending');

    const postRes2 = await client.request('tools/call', {
      name: 'lead_decision_post',
      arguments: {
        title: 'Legacy XML support',
        question: 'Keep XML output?',
        kind: 'freeform',
      },
    });
    assert.equal(postRes2.result.isError, undefined);
    assert.equal(postRes2.result.structuredContent.item.id, 'dec-2');

    // 9. lead_decision_list with empty args {}
    const listRes = await client.request('tools/call', {
      name: 'lead_decision_list',
      arguments: {},
    });
    assert.equal(listRes.result.isError, undefined);
    assert.equal(listRes.result.structuredContent.active, true);
    assert.equal(listRes.result.structuredContent.items.length, 2);

    // 10. lead_decision_answer
    const ansRes = await client.request('tools/call', {
      name: 'lead_decision_answer',
      arguments: { id: 'dec-1', answer: '1' },
    });
    assert.equal(ansRes.result.isError, undefined);
    assert.equal(ansRes.result.structuredContent.item.status, 'answered');
    assert.equal(ansRes.result.structuredContent.item.answer, 'path');

    // 11. lead_decision_clear
    const clearRes = await client.request('tools/call', {
      name: 'lead_decision_clear',
      arguments: { id: 2, reason: 'Dropped from scope' },
    });
    assert.equal(clearRes.result.isError, undefined);
    assert.equal(clearRes.result.structuredContent.item.id, 'dec-2');
    assert.equal(clearRes.result.structuredContent.item.status, 'cleared');
    assert.equal(clearRes.result.structuredContent.item.clearReason, 'Dropped from scope');
    assert.equal(clearRes.result.structuredContent.item.answer, null);

    // 12. lead_task_create with write_scope conflict
    const task1Res = await client.request('tools/call', {
      name: 'lead_task_create',
      arguments: {
        subject: 'Build auth module',
        owner: 'worker-1',
        status: 'in_progress',
        write_scope: ['src/auth/'],
      },
    });
    assert.equal(task1Res.result.isError, undefined);
    assert.equal(task1Res.result.structuredContent.scopeConflicts.length, 0);

    const task2Res = await client.request('tools/call', {
      name: 'lead_task_create',
      arguments: {
        subject: 'Add login endpoint',
        owner: 'worker-2',
        priority: 'support',
        write_scope: ['src/auth/login.mjs'],
      },
    });
    assert.equal(task2Res.result.isError, undefined);
    assert.equal(task2Res.result.structuredContent.scopeConflicts.length, 1);
    assert.equal(task2Res.result.structuredContent.scopeConflicts[0].taskId, 'task-1');
    assert.match(task2Res.result.content[0].text, /写作用域冲突/);

    // 13. lead_task_update (integer id + owner: null clears owner + status completed)
    const taskUpdRes = await client.request('tools/call', {
      name: 'lead_task_update',
      arguments: {
        id: 1,
        owner: null,
        status: 'completed',
      },
    });
    assert.equal(taskUpdRes.result.isError, undefined);
    assert.equal(taskUpdRes.result.structuredContent.task.id, 'task-1');
    assert.equal(taskUpdRes.result.structuredContent.task.owner, null);
    assert.equal(taskUpdRes.result.structuredContent.task.status, 'completed');
    assert.equal(taskUpdRes.result.structuredContent.scopeConflicts.length, 0);

    // 14. lead_task_list (all + filtered)
    const taskListAll = await client.request('tools/call', {
      name: 'lead_task_list',
      arguments: {},
    });
    assert.equal(taskListAll.result.isError, undefined);
    assert.equal(taskListAll.result.structuredContent.tasks.length, 2);

    const taskListFiltered = await client.request('tools/call', {
      name: 'lead_task_list',
      arguments: { status: 'pending', owner: 'worker-2', priority: 'support' },
    });
    assert.equal(taskListFiltered.result.isError, undefined);
    assert.equal(taskListFiltered.result.structuredContent.tasks.length, 1);
    assert.equal(taskListFiltered.result.structuredContent.tasks[0].id, 'task-2');

    // 15. lead_activity (discover_only + target_conversation_id)
    const actDiscover = await client.request('tools/call', {
      name: 'lead_activity',
      arguments: { discover_only: true },
    });
    assert.equal(actDiscover.result.isError, undefined);
    assert.equal(actDiscover.result.structuredContent.subagents.length, 1);
    assert.equal(actDiscover.result.structuredContent.subagents[0].conversationId, subConvId);
    assert.equal(actDiscover.result.structuredContent.activity, null);

    const actDetail = await client.request('tools/call', {
      name: 'lead_activity',
      arguments: { target_conversation_id: subConvId, limit: 10, outcome: 'all' },
    });
    assert.equal(actDetail.result.isError, undefined);
    assert.equal(actDetail.result.structuredContent.activity.exists, true);
    assert.equal(actDetail.result.structuredContent.activity.entries.length, 2);

    // 16. lead_mode_status
    const statusRes = await client.request('tools/call', {
      name: 'lead_mode_status',
      arguments: {},
    });
    assert.equal(statusRes.result.isError, undefined);
    assert.equal(statusRes.result.structuredContent.active, true);
    assert.equal(statusRes.result.structuredContent.pendingDecisions, 0);
    assert.equal(statusRes.result.structuredContent.taskCount, 2);

    // 17. lead_mode_deactivate
    const deactRes = await client.request('tools/call', {
      name: 'lead_mode_deactivate',
      arguments: {},
    });
    assert.equal(deactRes.result.isError, undefined);
    assert.equal(deactRes.result.structuredContent.active, false);

    // Confirm status reflects deactivated state
    const statusAfter = await client.request('tools/call', {
      name: 'lead_mode_status',
      arguments: {},
    });
    assert.equal(statusAfter.result.structuredContent.active, false);
  } finally {
    const { stderr } = await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(stderr, '', `expected zero stderr from clean E2E run, got: ${stderr}`);
  }
});

test('mcp-server e2e: starts and responds to ping when launched via symlinked plugin path', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-symlink-'));
  const symlinkRoot = path.join(tmpDir, 'antigravity-lead-mode');
  fs.symlinkSync(
    path.resolve(PLUGIN_ROOT),
    symlinkRoot,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const symlinkScript = path.join(symlinkRoot, 'scripts', 'mcp-server.mjs');

  const client = createMcpClient(
    { LEAD_MODE_DATA_DIR: path.join(tmpDir, 'data') },
    { scriptPath: symlinkScript, cwd: symlinkRoot },
  );

  try {
    const pingRes = await client.request('ping', {});
    assert.deepEqual(pingRes.result, {});
  } finally {
    const { stderr } = await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(stderr, '');
  }
});

test('mcp-tools: dual active sessions block 6 write tools without conversation_id, allow explicit ID & 4 read tools, and block subagent activate/deactivate', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-multi-'));
  const dataDir = path.join(tmpDir, 'data');
  const appDataDir = path.join(tmpDir, 'app-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  try {
    const noMetaEnv = { LEAD_MODE_DATA_DIR: dataDir, ANTIGRAVITY_APP_DATA_DIR: appDataDir };

    // Missing conversation_id & metadata on activate -> error guides conversation_id and cwd
    const missingIdAct = handleToolCall('lead_mode_activate', {}, noMetaEnv);
    assert.equal(missingIdAct.isError, true);
    assert.match(missingIdAct.content[0].text, /conversation_id/);
    assert.match(missingIdAct.content[0].text, /cwd/);

    // Activate two concurrent sessions conv-a and conv-b
    activateLeadMode({ conversationId: 'conv-a', effort: 'eff-a' }, dataDir);
    activateLeadMode({ conversationId: 'conv-b', effort: 'eff-b' }, dataDir);

    // Seed a decision and a task on conv-a via explicit conversation_id
    const seedDec = handleToolCall(
      'lead_decision_post',
      { conversation_id: 'conv-a', title: 'Seed D1', question: 'Q1' },
      noMetaEnv,
    );
    assert.equal(seedDec.isError, undefined);

    const seedTask = handleToolCall(
      'lead_task_create',
      { conversation_id: 'conv-a', subject: 'Seed T1' },
      noMetaEnv,
    );
    assert.equal(seedTask.isError, undefined);

    // All 6 write tools without conversation_id MUST return isError: true
    const writeCallsWithoutId = [
      ['lead_mode_deactivate', {}],
      ['lead_decision_post', { title: 'Ambig', question: 'Ambig Q' }],
      ['lead_decision_answer', { id: 'dec-1', answer: 'yes' }],
      ['lead_decision_clear', { id: 'dec-1', reason: 'test' }],
      ['lead_task_create', { subject: 'Ambig task' }],
      ['lead_task_update', { id: 'task-1', status: 'in_progress' }],
    ];
    for (const [toolName, toolArgs] of writeCallsWithoutId) {
      const res = handleToolCall(toolName, toolArgs, noMetaEnv);
      assert.equal(res.isError, true, `expected ${toolName} without conversation_id to fail on dual active sessions`);
      assert.match(res.content[0].text, /conv-a/);
      assert.match(res.content[0].text, /conv-b/);
    }

    // Explicit conversation_id succeeds on write tools
    const okAns = handleToolCall(
      'lead_decision_answer',
      { conversation_id: 'conv-a', id: 'dec-1', answer: 'confirmed' },
      noMetaEnv,
    );
    assert.equal(okAns.isError, undefined);

    const okUpd = handleToolCall(
      'lead_task_update',
      { conversation_id: 'conv-a', id: 'task-1', status: 'in_progress' },
      noMetaEnv,
    );
    assert.equal(okUpd.isError, undefined);

    // All 4 read-only tools fall back cleanly without conversation_id
    for (const [toolName, toolArgs] of [
      ['lead_mode_status', {}],
      ['lead_decision_list', {}],
      ['lead_task_list', {}],
      ['lead_activity', { discover_only: true }],
    ]) {
      const res = handleToolCall(toolName, toolArgs, noMetaEnv);
      assert.equal(res.isError, undefined, `expected read-only tool ${toolName} to succeed without conversation_id`);
    }

    // Subagent env blocks lead_mode_activate and lead_mode_deactivate
    const subagentEnv = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: 'sub-worker-9',
        rootConversationId: 'conv-a',
      }),
    };
    const subAct = handleToolCall('lead_mode_activate', { conversation_id: 'conv-a' }, subagentEnv);
    assert.equal(subAct.isError, true);
    assert.match(subAct.content[0].text, /子代理/);

    const subDeact = handleToolCall('lead_mode_deactivate', { conversation_id: 'conv-a' }, subagentEnv);
    assert.equal(subDeact.isError, true);
    assert.match(subDeact.content[0].text, /子代理/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mcp-tools: lead_decision_list with status="pending" keeps all items in structuredContent while filtering text', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-filter-'));
  try {
    const convId = 'conv-filter-tab';
    const env = { LEAD_MODE_DATA_DIR: dataDir };
    activateLeadMode({ conversationId: convId, effort: 'tab' }, dataDir);

    handleToolCall(
      'lead_decision_post',
      { conversation_id: convId, title: 'Pending Item One', question: 'Q1' },
      env,
    );
    handleToolCall(
      'lead_decision_post',
      { conversation_id: convId, title: 'Answered Item Two', question: 'Q2' },
      env,
    );
    handleToolCall(
      'lead_decision_answer',
      { conversation_id: convId, id: 'dec-2', answer: 'done' },
      env,
    );

    const res = handleToolCall(
      'lead_decision_list',
      { conversation_id: convId, status: 'pending' },
      env,
    );
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.statusFilter, 'pending');
    assert.equal(res.structuredContent.items.length, 2, 'structuredContent.items must retain full list for UI tabs');

    const text = res.content[0].text;
    assert.ok(text.includes('Pending Item One'), 'text summary must include pending item');
    assert.equal(text.includes('Answered Item Two'), false, 'text summary must only list pending items');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('stdio-rpc: createStdioParser handles Content-Type before Content-Length, UTF-8 Chinese, chunk splits, sticky frames, and parse errors', () => {
  const received = [];
  const errors = [];
  const parser = createStdioParser(
    (msg, framing) => received.push({ msg, framing }),
    (err, framing) => errors.push({ err, framing }),
  );

  // 1. Content-Type preceding Content-Length + multi-byte Chinese UTF-8 payload, split across tiny byte chunks
  const msg1 = { jsonrpc: '2.0', id: 1, method: 'ping', params: { note: '中文载荷测试🚀' } };
  const body1 = JSON.stringify(msg1);
  const frame1 = encodeContentLengthFrame(body1, 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n');
  const frame1Buf = Buffer.from(frame1, 'utf8');

  // Split mid-header, mid-CRLF, and mid-UTF-8 multibyte character
  parser.push(frame1Buf.subarray(0, 15));
  parser.push(frame1Buf.subarray(15, 65));
  parser.push(frame1Buf.subarray(65, frame1Buf.length - 10));
  parser.push(frame1Buf.subarray(frame1Buf.length - 10));

  assert.equal(received.length, 1);
  assert.equal(received[0].framing, 'content-length');
  assert.deepEqual(received[0].msg, msg1);

  // 2. Sticky frames: two Content-Length frames concatenated in a single chunk
  const msg2 = { jsonrpc: '2.0', id: 2, method: 'ping', params: { label: '粘包第一帧' } };
  const msg3 = { jsonrpc: '2.0', id: 3, method: 'ping', params: { label: '粘包第二帧' } };
  const sticky =
    encodeContentLengthFrame(JSON.stringify(msg2)) + encodeContentLengthFrame(JSON.stringify(msg3));
  parser.push(Buffer.from(sticky, 'utf8'));

  assert.equal(received.length, 3);
  assert.deepEqual(received[1].msg, msg2);
  assert.deepEqual(received[2].msg, msg3);
  assert.equal(received[1].framing, 'content-length');
  assert.equal(received[2].framing, 'content-length');

  // 3. Malformed JSON inside Content-Length frame
  const badBody = '{invalid json中文';
  parser.push(Buffer.from(encodeContentLengthFrame(badBody), 'utf8'));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].framing, 'content-length');

  // 4. Header block missing Content-Length
  parser.push(Buffer.from('Content-Type: application/json\r\n\r\n', 'utf8'));
  assert.equal(errors.length, 2);
  assert.equal(errors[1].framing, 'content-length');

  // 5. NDJSON followed by flush
  parser.push('{"jsonrpc":"2.0","id":4,"method":"ping"}');
  parser.flush();
  assert.equal(received.length, 4);
  assert.equal(received[3].framing, 'ndjson');
  assert.equal(received[3].msg.id, 4);
});

test('mcp-server e2e: Content-Length framing with Content-Type, Chinese UTF-8, fragmented writes, and -32700 symmetric error frame', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-cl-e2e-'));
  const convId = 'conv-cl-e2e';
  const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      PLUGIN_ROOT,
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convId,
        rootConversationId: convId,
      }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const frames = [];
  let rawOut = Buffer.alloc(0);
  const waiters = [];

  const drainOut = () => {
    while (true) {
      const sep = rawOut.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const header = rawOut.subarray(0, sep).toString('ascii');
      const m = header.match(/^Content-Length:\s*(\d+)$/im);
      assert.ok(m, `expected Content-Length response header, got: ${header}`);
      const len = Number(m[1]);
      const start = sep + 4;
      if (rawOut.length < start + len) return;
      const bodyBuf = rawOut.subarray(start, start + len);
      assert.equal(bodyBuf.length, len);
      const parsed = JSON.parse(bodyBuf.toString('utf8'));
      rawOut = rawOut.subarray(start + len);
      if (waiters.length > 0) {
        waiters.shift()(parsed);
      } else {
        frames.push(parsed);
      }
    }
  };

  child.stdout.on('data', (chunk) => {
    rawOut = Buffer.concat([rawOut, chunk]);
    drainOut();
  });

  const nextFrame = () =>
    new Promise((resolve, reject) => {
      if (frames.length > 0) {
        resolve(frames.shift());
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timeout waiting for Content-Length response')), 5000);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });

  try {
    // 1. Send Content-Type + Content-Length framed initialize (split into two chunks)
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    });
    const initFrame = Buffer.from(
      encodeContentLengthFrame(initBody, 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n'),
      'utf8',
    );
    child.stdin.write(initFrame.subarray(0, 32));
    child.stdin.write(initFrame.subarray(32));

    const initResp = await nextFrame();
    assert.equal(initResp.id, 1);
    assert.equal(initResp.result.protocolVersion, '2025-11-25');

    // 2. Send Chinese UTF-8 payload via Content-Length
    const postBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'lead_decision_post',
        arguments: {
          title: '数据库选型决策',
          question: '使用 SQLite 还是 JSON 文件？',
          kind: 'freeform',
        },
      },
    });
    child.stdin.write(Buffer.from(encodeContentLengthFrame(postBody), 'utf8'));

    const postResp = await nextFrame();
    assert.equal(postResp.id, 2);
    assert.equal(postResp.result.isError, undefined);
    assert.equal(postResp.result.structuredContent.item.title, '数据库选型决策');

    // 3. Send malformed JSON in Content-Length frame -> symmetric Content-Length -32700 response
    child.stdin.write(Buffer.from(encodeContentLengthFrame('{broken json'), 'utf8'));
    const errResp = await nextFrame();
    assert.equal(errResp.id, null);
    assert.equal(errResp.error.code, -32700);
  } finally {
    await new Promise((resolve) => {
      child.once('close', resolve);
      child.stdin.end();
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('stdio-rpc: JSON-RPC error codes (-32600, -32601, -32602, -32700) and protocol version negotiation', () => {
  // -32600: invalid jsonrpc or missing method
  const badVer = handleJsonRpcMessage({ jsonrpc: '1.0', id: 1, method: 'ping' });
  assert.equal(badVer.error.code, -32600);

  const missingMethod = handleJsonRpcMessage({ jsonrpc: '2.0', id: 2 });
  assert.equal(missingMethod.error.code, -32600);

  // Notification without method returns null
  assert.equal(handleJsonRpcMessage({ jsonrpc: '2.0' }), null);

  // Valid JSON-RPC 2.0 notifications (omitted or undefined id) return null without replying
  assert.equal(handleJsonRpcMessage({ jsonrpc: '2.0', method: 'ping' }), null);
  assert.equal(handleJsonRpcMessage({ jsonrpc: '2.0', id: undefined, method: 'tools/list' }), null);
  assert.equal(handleJsonRpcMessage({ jsonrpc: '2.0', method: 'custom/notification' }), null);

  // Requests with falsy non-undefined id (0, null) still receive a response
  assert.deepEqual(handleJsonRpcMessage({ jsonrpc: '2.0', id: 0, method: 'ping' }), {
    jsonrpc: '2.0',
    id: 0,
    result: {},
  });
  assert.deepEqual(handleJsonRpcMessage({ jsonrpc: '2.0', id: null, method: 'ping' }), {
    jsonrpc: '2.0',
    id: null,
    result: {},
  });

  // -32601: unknown method
  const unknownMethod = handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'custom/doesNotExist' });
  assert.equal(unknownMethod.error.code, -32601);

  // -32602: missing params.name on tools/call & unknown resource URI
  const missingToolName = handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { arguments: {} },
  });
  assert.equal(missingToolName.error.code, -32602);

  const unknownResource = handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'resources/read',
    params: { uri: 'ui://lead-mode/missing.html' },
  });
  assert.equal(unknownResource.error.code, -32602);

  // Unknown tool name via tools/call returns tool-level isError: true
  const unknownTool = handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'lead_nonexistent_tool', arguments: {} },
  });
  assert.equal(unknownTool.error, undefined);
  assert.equal(unknownTool.result.isError, true);
  assert.match(unknownTool.result.content[0].text, /未知工具/);

  // initialize protocol negotiation: known versions echoed, unknown falls back to SUPPORTED_PROTOCOL_VERSIONS[0]
  for (const ver of SUPPORTED_PROTOCOL_VERSIONS) {
    const res = handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: ver },
    });
    assert.equal(res.result.protocolVersion, ver);
  }
  const fallbackRes = handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'initialize',
    params: { protocolVersion: '2099-01-01' },
  });
  assert.equal(fallbackRes.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);

  const omittedRes = handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'initialize',
    params: {},
  });
  assert.equal(omittedRes.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);

  // -32700 via startStdioServer in-process streams (NDJSON)
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outStr = '';
  let errStr = '';
  stdout.setEncoding('utf8');
  stderr.setEncoding('utf8');
  stdout.on('data', (c) => {
    outStr += c;
  });
  stderr.on('data', (c) => {
    errStr += c;
  });
  startStdioServer({ stdin, stdout, stderr, env: {} });
  stdin.write('{malformed-ndjson\n');
  stdin.end();

  const parsedErr = JSON.parse(outStr.trim());
  assert.equal(parsedErr.error.code, -32700);
  assert.match(errStr, /JSON parse error/);
});

test('mcp-tools: readInboxHtml caches file content, invalidates on modification, and falls back when missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-inbox-cache-'));
  const htmlFile = path.join(tmpDir, 'custom-inbox.html');
  const emptyPluginRoot = path.join(tmpDir, 'empty-plugin');
  fs.mkdirSync(emptyPluginRoot, { recursive: true });

  try {
    const v1 = '<!doctype html><html><body>V1 Inbox</body></html>';
    fs.writeFileSync(htmlFile, v1, 'utf8');

    const env = { LEAD_MODE_APP_HTML: htmlFile, PLUGIN_ROOT: emptyPluginRoot };
    // First read populates cache; second read hits cache
    assert.equal(readInboxHtml(env), v1);
    assert.equal(readInboxHtml(env), v1);

    // Modify file (different size & bumped mtime) -> cache invalidates and re-reads
    const v2 = '<!doctype html><html><body>V2 Updated Inbox Content</body></html>';
    fs.writeFileSync(htmlFile, v2, 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(htmlFile, future, future);
    assert.equal(readInboxHtml(env), v2);

    // Delete file and have empty PLUGIN_ROOT -> returns built-in fallback placeholder page
    fs.unlinkSync(htmlFile);
    const fallback = readInboxHtml(env);
    assert.match(fallback, /UI 占位页/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mcp-tools: TOOLS schemas define non-empty descriptions for every top-level property, anti-polling hint, and nullable owner', () => {
  assert.equal(TOOLS.length, 11);

  for (const tool of TOOLS) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.trim().length > 0, `tool ${tool.name} must have non-empty description`);
    const props = tool.inputSchema?.properties || {};
    for (const [propName, schema] of Object.entries(props)) {
      assert.equal(
        typeof schema.description,
        'string',
        `tool ${tool.name}.${propName} must have a string description`,
      );
      assert.ok(
        schema.description.trim().length > 0,
        `tool ${tool.name}.${propName} must have a non-empty description`,
      );
    }
  }

  const activityTool = TOOLS.find((t) => t.name === 'lead_activity');
  assert.ok(activityTool);
  assert.match(activityTool.description, /严禁.*轮询|禁.*轮询/);

  const taskUpdateTool = TOOLS.find((t) => t.name === 'lead_task_update');
  assert.ok(taskUpdateTool);
  const ownerType = taskUpdateTool.inputSchema.properties.owner.type;
  assert.ok(Array.isArray(ownerType), 'lead_task_update.owner.type must be an array');
  assert.ok(ownerType.includes('string'));
  assert.ok(ownerType.includes('null'), 'lead_task_update.owner must allow null');
});

test('mcp-tools: goal resolution priority (session -> anchor.md -> transcript.jsonl) plus currentFocus and real subagents', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-goal-'));
  const dataDir = path.join(tmpDir, 'data');
  const appDataDir = path.join(tmpDir, 'app-data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  try {
    // Case 1: lead_mode_activate with explicit goal -> goalSource === 'session'
    const convSession = 'conv-goal-session';
    const envSession = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: convSession,
        rootConversationId: convSession,
      }),
    };
    const actSession = handleToolCall(
      'lead_mode_activate',
      {
        effort: 'eff-session',
        cwd: workspaceDir,
        goal: '完成 Lead 决策箱目标展示',
      },
      envSession,
    );
    assert.equal(actSession.isError, undefined);
    assert.equal(actSession.structuredContent.goal, '完成 Lead 决策箱目标展示');

    const listSession = handleToolCall('lead_decision_list', { conversation_id: convSession }, envSession);
    assert.equal(listSession.isError, undefined);
    assert.equal(listSession.structuredContent.goal, '完成 Lead 决策箱目标展示');
    assert.equal(listSession.structuredContent.goalSource, 'session');
    assert.match(listSession.content[0].text, /目标：完成 Lead 决策箱目标展示/);

    const statusSession = handleToolCall('lead_mode_status', { conversation_id: convSession }, envSession);
    assert.equal(statusSession.isError, undefined);
    assert.equal(statusSession.structuredContent.goal, '完成 Lead 决策箱目标展示');
    assert.equal(statusSession.structuredContent.goalSource, 'session');
    assert.match(statusSession.content[0].text, /目标：完成 Lead 决策箱目标展示/);

    // Case 2: No state.goal, but <cwd>/.scratch/<effort>/anchor.md exists -> goalSource === 'anchor'
    const convAnchor = 'conv-goal-anchor';
    const anchorDir = path.join(workspaceDir, '.scratch', 'eff-anchor');
    fs.mkdirSync(anchorDir, { recursive: true });
    fs.writeFileSync(
      path.join(anchorDir, 'anchor.md'),
      '---\ntitle: Anchor\n---\n\n## 当前目标\n- 从 anchor.md 自动提取本轮任务目标\n\n## 约束\n只读验证\n',
      'utf8',
    );
    activateLeadMode({ conversationId: convAnchor, effort: 'eff-anchor', cwd: workspaceDir }, dataDir);

    const listAnchor = handleToolCall(
      'lead_decision_list',
      { conversation_id: convAnchor },
      { LEAD_MODE_DATA_DIR: dataDir, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    );
    assert.equal(listAnchor.isError, undefined);
    assert.equal(listAnchor.structuredContent.goal, '从 anchor.md 自动提取本轮任务目标');
    assert.equal(listAnchor.structuredContent.goalSource, 'anchor');

    // Case 3: Neither state.goal nor anchor.md, with root transcript.jsonl -> goalSource === 'transcript' + currentFocus + real subagents
    const convTranscript = 'conv-goal-transcript';
    const subId = 'sub-real-mcp-1';
    const now = Date.now();
    const tUser = new Date(now - 3 * 60_000).toISOString();
    const tInvoke = new Date(now - 2 * 60_000).toISOString();
    const tSubActivity = new Date(now - 20_000).toISOString();

    activateLeadMode({ conversationId: convTranscript, effort: 'eff-transcript', cwd: workspaceDir }, dataDir);
    writeTranscript(appDataDir, convTranscript, [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: tUser,
        content:
          '<USER_REQUEST>\n/lead-mode 自动从根会话日志提取目标与实时子代理\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ncwd: /tmp\n</ADDITIONAL_METADATA>',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tInvoke,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('核对子代理实时运行状态') },
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: JSON.stringify('self'),
              Role: JSON.stringify('集成测试工程师'),
              Model: JSON.stringify('pro'),
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        created_at: tInvoke,
        content: `Created the following subagent:\n{\n  "conversationId":  "${subId}"\n}`,
      },
    ]);
    writeTranscript(appDataDir, subId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: tSubActivity,
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: JSON.stringify('正在执行 MCP 集成测试') },
          },
        ],
      },
    ]);

    const listTranscript = handleToolCall(
      'lead_decision_list',
      { conversation_id: convTranscript },
      { LEAD_MODE_DATA_DIR: dataDir, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    );
    assert.equal(listTranscript.isError, undefined);
    assert.equal(listTranscript.structuredContent.goal, '自动从根会话日志提取目标与实时子代理');
    assert.equal(listTranscript.structuredContent.goalSource, 'transcript');
    assert.equal(listTranscript.structuredContent.currentFocus, '核对子代理实时运行状态');
    assert.equal(listTranscript.structuredContent.subagents.length, 1);
    assert.equal(listTranscript.structuredContent.subagents[0].conversationId, subId);
    assert.equal(listTranscript.structuredContent.subagents[0].role, '集成测试工程师');
    assert.equal(listTranscript.structuredContent.subagents[0].status, 'running');
    assert.equal(listTranscript.structuredContent.subagents[0].lastSummary, '正在执行 MCP 集成测试');
    assert.match(listTranscript.content[0].text, /当前焦点：核对子代理实时运行状态/);
    assert.match(listTranscript.content[0].text, /实时子代理（1）/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mcp-tools: lead_decision_list auto-switches from inactive metadata session to active Lead session unless explicit conversation_id is passed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-autoswitch-'));
  const dataDir = path.join(tmpDir, 'data');
  const appDataDir = path.join(tmpDir, 'app-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  try {
    const inactiveConv = 'conv-inactive-tab';
    const activeConv = 'conv-active-lead';

    activateLeadMode(
      { conversationId: activeConv, effort: 'live-effort', goal: '推进核心功能验收' },
      dataDir,
    );

    const inactiveMetaEnv = {
      LEAD_MODE_DATA_DIR: dataDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
        conversationId: inactiveConv,
        rootConversationId: inactiveConv,
      }),
    };

    // 1. Without explicit conversation_id -> auto-switches to activeConv and returns activeSessions
    const autoSwitched = handleToolCall('lead_decision_list', {}, inactiveMetaEnv);
    assert.equal(autoSwitched.isError, undefined);
    assert.equal(autoSwitched.structuredContent.conversationId, activeConv);
    assert.equal(autoSwitched.structuredContent.active, true);
    assert.equal(autoSwitched.structuredContent.effort, 'live-effort');
    assert.equal(autoSwitched.structuredContent.goal, '推进核心功能验收');
    assert.equal(autoSwitched.structuredContent.activeSessions.length, 1);
    assert.equal(autoSwitched.structuredContent.activeSessions[0].conversationId, activeConv);
    assert.equal(autoSwitched.structuredContent.activeSessions[0].goal, '推进核心功能验收');

    // 2. With explicit inactive conversation_id -> respects explicit arg and returns active: false
    const explicitInactive = handleToolCall(
      'lead_decision_list',
      { conversation_id: inactiveConv },
      inactiveMetaEnv,
    );
    assert.equal(explicitInactive.isError, undefined);
    assert.equal(explicitInactive.structuredContent.conversationId, inactiveConv);
    assert.equal(explicitInactive.structuredContent.active, false);
    assert.equal(explicitInactive.structuredContent.activeSessions.length, 1);
    assert.equal(explicitInactive.structuredContent.activeSessions[0].conversationId, activeConv);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mcp-tools: lead_decision_list and lead_mode_status pass through steps and stepCount', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-steps-'));
  const dataDir = path.join(tmpDir, 'data');
  const appDataDir = path.join(tmpDir, 'app-data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const env = {
    LEAD_MODE_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };

  try {
    // 1. No active session -> lead_decision_list.steps is [], cwd is null, and lead_mode_status.stepCount is 0
    const emptyList = handleToolCall('lead_decision_list', {}, env);
    assert.equal(emptyList.isError, undefined);
    assert.equal(emptyList.structuredContent.conversationId, null);
    assert.equal(emptyList.structuredContent.cwd, null);
    assert.deepEqual(emptyList.structuredContent.steps, []);

    const emptyStatus = handleToolCall('lead_mode_status', {}, env);
    assert.equal(emptyStatus.isError, undefined);
    assert.equal(emptyStatus.structuredContent.stepCount, 0);

    // 2. Active session with update_steps in transcript and empty tasks.json
    const convId = 'conv-steps-passthrough';
    activateLeadMode({ conversationId: convId, effort: 'eff-steps', cwd: workspaceDir }, dataDir);

    const expectedSteps = [
      { title: '整理接口契约', status: 'done' },
      { title: '补齐单测与集成测试', status: 'in_progress' },
      { title: '运行打包冒烟验证', status: 'pending' },
    ];
    writeTranscript(appDataDir, convId, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T12:00:00Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: JSON.stringify(expectedSteps) },
          },
        ],
      },
    ]);

    const listRes = handleToolCall('lead_decision_list', { conversation_id: convId }, env);
    assert.equal(listRes.isError, undefined);
    assert.equal(listRes.structuredContent.cwd, path.resolve(workspaceDir));
    assert.deepEqual(listRes.structuredContent.tasks, []);
    assert.deepEqual(listRes.structuredContent.steps, expectedSteps);
    assert.match(listRes.content[0].text, /进度清单（1\/3）：/);
    assert.match(listRes.content[0].text, /\[已完成\] 整理接口契约/);
    assert.match(listRes.content[0].text, /\[进行中\] 补齐单测与集成测试/);
    assert.match(listRes.content[0].text, /\[待开始\] 运行打包冒烟验证/);

    const statusRes = handleToolCall('lead_mode_status', { conversation_id: convId }, env);
    assert.equal(statusRes.isError, undefined);
    assert.equal(statusRes.structuredContent.taskCount, 0);
    assert.equal(statusRes.structuredContent.stepCount, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
