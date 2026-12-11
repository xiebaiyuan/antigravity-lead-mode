import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('mcp-server e2e over stdio JSON-RPC 2.0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const convId = 'conv-mcp-e2e-1';
  const client = createMcpClient({
    LEAD_MODE_DATA_DIR: dataDir,
    PLUGIN_DATA: dataDir,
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
    assert.equal(initRes.result.serverInfo.name, 'antigravity-lead-mode');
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
    assert.equal(listTool._meta?.ui?.resourceUri, 'ui://lead-mode/inbox.html');
    assert.deepEqual(listTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Lead 决策箱' },
    ]);

    // 5. resources/list
    const resList = await client.request('resources/list', {});
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, 'ui://lead-mode/inbox.html');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    // 6. resources/read
    const resRead = await client.request('resources/read', { uri: 'ui://lead-mode/inbox.html' });
    assert.equal(resRead.result.contents.length, 1);
    const content = resRead.result.contents[0];
    assert.equal(content.uri, 'ui://lead-mode/inbox.html');
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    const builtHtml = fs.readFileSync(BUILT_INBOX_HTML_PATH, 'utf8');
    assert.equal(content.text, builtHtml, 'resources/read must return the real built app/inbox.html');
    assert.equal(content.text.includes('UI 占位页'), false);

    // 7. tools/call: activate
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

    // 8. tools/call: post decision
    const postRes = await client.request('tools/call', {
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
    assert.equal(postRes.result.isError, undefined);
    assert.equal(postRes.result.structuredContent.item.id, 'dec-1');
    assert.equal(postRes.result.structuredContent.item.status, 'pending');

    // 9. tools/call: list decision with empty args {}
    const listRes = await client.request('tools/call', {
      name: 'lead_decision_list',
      arguments: {},
    });
    assert.equal(listRes.result.isError, undefined);
    assert.equal(listRes.result.structuredContent.active, true);
    assert.equal(listRes.result.structuredContent.items.length, 1);
    assert.equal(listRes.result.structuredContent.items[0].id, 'dec-1');

    // 10. tools/call: answer decision
    const ansRes = await client.request('tools/call', {
      name: 'lead_decision_answer',
      arguments: { id: 'dec-1', answer: '1' },
    });
    assert.equal(ansRes.result.isError, undefined);
    assert.equal(ansRes.result.structuredContent.item.status, 'answered');
    assert.equal(ansRes.result.structuredContent.item.answer, 'path');

    // 11. tools/call: create tasks with write_scope conflict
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
        write_scope: ['src/auth/login.mjs'],
      },
    });
    assert.equal(task2Res.result.isError, undefined);
    assert.equal(task2Res.result.structuredContent.scopeConflicts.length, 1);
    assert.equal(task2Res.result.structuredContent.scopeConflicts[0].taskId, 'task-1');
    assert.match(task2Res.result.content[0].text, /写作用域冲突/);

    // 12. tools/call: status
    const statusRes = await client.request('tools/call', {
      name: 'lead_mode_status',
      arguments: {},
    });
    assert.equal(statusRes.result.isError, undefined);
    assert.equal(statusRes.result.structuredContent.active, true);
    assert.equal(statusRes.result.structuredContent.pendingDecisions, 0);
    assert.equal(statusRes.result.structuredContent.taskCount, 2);

    // 13. tools/call: deactivate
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
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mcp-server e2e: starts and responds to ping when launched via symlinked plugin path', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-mcp-symlink-'));
  const symlinkRoot = path.join(tmpDir, 'antigravity-lead-mode');
  fs.symlinkSync(PLUGIN_ROOT, symlinkRoot);
  const symlinkScript = path.join(symlinkRoot, 'scripts', 'mcp-server.mjs');

  const client = createMcpClient(
    { LEAD_MODE_DATA_DIR: path.join(tmpDir, 'data') },
    { scriptPath: symlinkScript, cwd: symlinkRoot },
  );

  try {
    const pingRes = await client.request('ping', {});
    assert.deepEqual(pingRes.result, {});
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
