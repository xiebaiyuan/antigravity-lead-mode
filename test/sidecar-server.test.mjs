import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SERVER_VERSION, handleToolCall } from '../lib/mcp-tools.mjs';
import {
  MAX_REQUEST_BODY_BYTES,
  SIDECAR_ID,
  SIDECAR_OPEN_PANEL_LINK,
  createDefaultAgentApiRunner,
  getFallbackPreloadJs,
  injectPreloadScript,
  loadPreloadJs,
  resolveSidecarAppDataDir,
  resolveSidecarDataDir,
  resolveSidecarEnv,
  startSidecarServer,
} from '../lib/sidecar-server.mjs';
import {
  activateLeadMode,
  clearSidecarPanelStatus,
  getSidecarPanelStatusPath,
  isPidDead,
  readJsonSafe,
  readRunningSidecarPanel,
  writeSidecarPanelStatus,
} from '../lib/state.mjs';
import { evaluatePreInvocation } from '../scripts/pre-invocation.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SIDECAR_MAIN_SCRIPT = path.join(PLUGIN_ROOT, 'sidecars', 'lead_panel', 'main.mjs');

function createTempWorkspace(prefix = 'lead-sidecar-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'data');
  const appDataDir = path.join(root, 'app-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  return {
    root,
    dataDir,
    appDataDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('sidecar env resolution: resolveSidecarAppDataDir & resolveSidecarDataDir priority and derivation', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-sidecar-env-'));
  try {
    // 1. Derive appDataDir & plugin_data from ANTIGRAVITY_EXECUTABLE_DATA_DIR via sidecar_data ancestor
    const fakeAppData = path.join(tmpRoot, 'antigravity-home');
    const execDataDir = path.join(
      fakeAppData,
      'sidecar_data',
      'antigravity-lead-mode',
      'lead_panel',
      'data',
    );
    fs.mkdirSync(execDataDir, { recursive: true });

    const envFromExec = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir };
    assert.equal(resolveSidecarAppDataDir(envFromExec), path.resolve(fakeAppData));
    assert.equal(
      resolveSidecarDataDir(envFromExec),
      path.join(path.resolve(fakeAppData), 'plugin_data', 'antigravity-lead-mode'),
    );

    const resolvedEnv = resolveSidecarEnv(envFromExec);
    assert.equal(resolvedEnv.appDataDir, path.resolve(fakeAppData));
    assert.equal(
      resolvedEnv.dataDir,
      path.join(path.resolve(fakeAppData), 'plugin_data', 'antigravity-lead-mode'),
    );
    assert.equal(resolvedEnv.toolEnv.LEAD_MODE_DATA_DIR, resolvedEnv.dataDir);
    assert.equal(resolvedEnv.toolEnv.ANTIGRAVITY_APP_DATA_DIR, resolvedEnv.appDataDir);

    // 2. Derive appDataDir from ancestor containing brain/ directory when sidecar_data segment is absent
    const brainAppData = path.join(tmpRoot, 'brain-based-app');
    const brainNestedExec = path.join(brainAppData, 'custom_sidecars', 'lead_panel', 'data');
    fs.mkdirSync(path.join(brainAppData, 'brain'), { recursive: true });
    fs.mkdirSync(brainNestedExec, { recursive: true });

    assert.equal(
      resolveSidecarAppDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: brainNestedExec }),
      path.resolve(brainAppData),
    );
    assert.equal(
      resolveSidecarDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: brainNestedExec }),
      path.join(path.resolve(brainAppData), 'plugin_data', 'antigravity-lead-mode'),
    );

    // 3. ANTIGRAVITY_SIDECAR_APP_DATA_DIR > ANTIGRAVITY_APP_DATA_DIR > ANTIGRAVITY_EXECUTABLE_DATA_DIR
    const explicitSidecarAppData = path.join(tmpRoot, 'explicit-sidecar-app-data');
    const explicitAppData = path.join(tmpRoot, 'explicit-app-data');
    assert.equal(
      resolveSidecarAppDataDir({
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: explicitSidecarAppData,
        ANTIGRAVITY_APP_DATA_DIR: explicitAppData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.resolve(explicitSidecarAppData),
    );
    assert.equal(
      resolveSidecarDataDir({
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: explicitSidecarAppData,
        ANTIGRAVITY_APP_DATA_DIR: explicitAppData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.join(path.resolve(explicitSidecarAppData), 'plugin_data', 'antigravity-lead-mode'),
    );
    assert.equal(
      resolveSidecarAppDataDir({
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '${ANTIGRAVITY_SIDECAR_APP_DATA_DIR}',
        ANTIGRAVITY_APP_DATA_DIR: explicitAppData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.resolve(explicitAppData),
    );
    assert.equal(
      resolveSidecarDataDir({
        ANTIGRAVITY_APP_DATA_DIR: explicitAppData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.join(path.resolve(explicitAppData), 'plugin_data', 'antigravity-lead-mode'),
    );

    // 4. PLUGIN_DATA overrides ANTIGRAVITY_EXECUTABLE_DATA_DIR & ANTIGRAVITY_APP_DATA_DIR
    const customPluginData = path.join(tmpRoot, 'custom-plugin-data');
    assert.equal(
      resolveSidecarDataDir({
        PLUGIN_DATA: customPluginData,
        ANTIGRAVITY_APP_DATA_DIR: explicitAppData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.resolve(customPluginData),
    );

    // 5. LEAD_MODE_DATA_DIR takes top priority over PLUGIN_DATA; unresolved placeholders ignored
    const customLeadData = path.join(tmpRoot, 'custom-lead-data');
    assert.equal(
      resolveSidecarDataDir({
        LEAD_MODE_DATA_DIR: customLeadData,
        PLUGIN_DATA: customPluginData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.resolve(customLeadData),
    );
    assert.equal(
      resolveSidecarDataDir({
        LEAD_MODE_DATA_DIR: '${LEAD_MODE_DATA_DIR}',
        PLUGIN_DATA: '${PLUGIN_DATA}',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      }),
      path.join(path.resolve(fakeAppData), 'plugin_data', 'antigravity-lead-mode'),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sidecar helpers: injectPreloadScript and fallback preload.js are valid and idempotent', () => {
  const withHead = '<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>';
  const injectedHead = injectPreloadScript(withHead);
  assert.ok(injectedHead.includes('<script src="/preload.js"></script>\n</head>'));
  assert.equal(injectPreloadScript(injectedHead), injectedHead, 'must not inject preload twice');

  const noHead = '<html><body><script>console.log(1)</script></body></html>';
  const injectedScript = injectPreloadScript(noHead);
  assert.ok(injectedScript.includes('<script src="/preload.js"></script>\n<script>'));

  const fallbackJs = getFallbackPreloadJs();
  assert.doesNotThrow(() => new Function(fallbackJs), 'fallback preload.js must be syntactically valid JS');
  assert.match(fallbackJs, /window\.sidecar/);
  assert.match(fallbackJs, /sendMessage/);
  assert.match(fallbackJs, /startConversation/);
  assert.match(fallbackJs, /getConversationMetadata/);
  assert.match(fallbackJs, /toggleConversation/);
  assert.match(fallbackJs, /toggleAuxPane/);

  const skippedSdkJs = loadPreloadJs({ skipSdk: true });
  assert.equal(skippedSdkJs, fallbackJs);
});

test('sidecar HTTP server: HTML injection, /preload.js, /healthz, token auth, tool whitelist, and shared dataDir', async () => {
  const ws = createTempWorkspace('lead-sidecar-http-');
  const token = 'secret-sidecar-token-123';
  const convId = 'conv-sidecar-shared-1';
  const agentApiCalls = [];

  const serverInfo = await startSidecarServer({
    port: 0,
    token,
    dataDir: ws.dataDir,
    appDataDir: ws.appDataDir,
    env: {
      LEAD_MODE_DATA_DIR: ws.dataDir,
      ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
      PLUGIN_ROOT,
    },
    agentApiRunner: (args, opts) => {
      agentApiCalls.push({ args, opts });
      return { ok: true, forwardedArgs: args, projectId: opts?.projectId || null };
    },
  });

  try {
    // 1. GET / & GET /index.html inject /preload.js with Cache-Control: no-store (allowed without token header)
    const rootRes = await fetch(`${serverInfo.url}/?token=${token}&conversationId=${convId}`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') || '', /text\/html/i);
    assert.equal(rootRes.headers.get('cache-control'), 'no-store');
    const rootHtml = await rootRes.text();
    assert.ok(rootHtml.includes('<script src="/preload.js"></script>'), 'GET / must inject preload script');

    const indexRes = await fetch(`${serverInfo.url}/index.html`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('cache-control'), 'no-store');

    // 2. GET /preload.js returns valid executable JS
    const preloadRes = await fetch(`${serverInfo.url}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.headers.get('content-type') || '', /application\/javascript/i);
    assert.equal(preloadRes.headers.get('cache-control'), 'no-store');
    const preloadBody = await preloadRes.text();
    assert.doesNotThrow(() => new Function(preloadBody), '/preload.js must parse as valid JavaScript');
    assert.match(preloadBody, /window\.sidecar/);

    // 3. GET /healthz returns ok: true with sidecarId, version, dataDir
    const healthRes = await fetch(`${serverInfo.url}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('cache-control'), 'no-store');
    const healthJson = await healthRes.json();
    assert.deepEqual(healthJson, {
      ok: true,
      sidecarId: SIDECAR_ID,
      version: SERVER_VERSION,
      dataDir: ws.dataDir,
    });

    // 4. Token authentication on /api/*, /_sidecar/*, and non-GET/HEAD requests
    const unauthTool = await fetch(`${serverInfo.url}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'lead_mode_status', arguments: {} }),
    });
    assert.equal(unauthTool.status, 401);
    assert.deepEqual(await unauthTool.json(), { error: 'unauthorized' });

    const wrongTokenTool = await fetch(`${serverInfo.url}/api/tool`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'wrong-token-value',
      },
      body: JSON.stringify({ name: 'lead_mode_status', arguments: {} }),
    });
    assert.equal(wrongTokenTool.status, 401);
    assert.deepEqual(await wrongTokenTool.json(), { error: 'unauthorized' });

    const unauthSidecar = await fetch(`${serverInfo.url}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: convId, message: 'hi' }),
    });
    assert.equal(unauthSidecar.status, 401);

    const unauthGetApi = await fetch(`${serverInfo.url}/api/tool`);
    assert.equal(unauthGetApi.status, 401);

    // 5. Seed state & decisions via MCP handleToolCall, then read/mutate via Sidecar POST /api/tool
    const mcpEnv = {
      LEAD_MODE_DATA_DIR: ws.dataDir,
      ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
    };
    const actRes = handleToolCall(
      'lead_mode_activate',
      { conversation_id: convId, effort: 'sidecar-e2e', goal: '打通 Sidecar 看板' },
      mcpEnv,
    );
    assert.equal(actRes.isError, undefined);

    const post1 = handleToolCall(
      'lead_decision_post',
      {
        conversation_id: convId,
        title: 'UI 方案选择',
        question: '选择哪个主题？',
        kind: 'single',
        options: [
          { key: 'light', label: '浅色' },
          { key: 'dark', label: '深色', recommended: true },
        ],
      },
      mcpEnv,
    );
    assert.equal(post1.isError, undefined);

    const post2 = handleToolCall(
      'lead_decision_post',
      {
        conversation_id: convId,
        title: '临时清理项',
        question: '是否保留旧按钮？',
        kind: 'freeform',
      },
      mcpEnv,
    );
    assert.equal(post2.isError, undefined);

    const callTool = (payload, viaQuery = false) =>
      fetch(viaQuery ? `${serverInfo.url}/api/tool?token=${token}` : `${serverInfo.url}/api/tool`, {
        method: 'POST',
        headers: viaQuery
          ? { 'Content-Type': 'application/json' }
          : { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
        body: JSON.stringify(payload),
      });

    // Allowed tool: lead_mode_status
    const statusRes = await callTool({ name: 'lead_mode_status', arguments: { conversation_id: convId } });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.isError, undefined);
    assert.equal(statusJson.structuredContent.conversationId, convId);
    assert.equal(statusJson.structuredContent.active, true);
    assert.equal(statusJson.structuredContent.pendingDecisions, 2);

    // Allowed tool: lead_decision_list (via ?token= query param)
    const listRes = await callTool({ name: 'lead_decision_list', arguments: { conversation_id: convId } }, true);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.structuredContent.items.length, 2);
    assert.equal(listJson.structuredContent.goal, '打通 Sidecar 看板');

    // Allowed tool: lead_decision_answer
    const answerRes = await callTool({
      name: 'lead_decision_answer',
      arguments: { conversation_id: convId, id: 'dec-1', answer: 'dark' },
    });
    assert.equal(answerRes.status, 200);
    const answerJson = await answerRes.json();
    assert.equal(answerJson.isError, undefined);
    assert.equal(answerJson.structuredContent.item.status, 'answered');
    assert.equal(answerJson.structuredContent.item.answer, 'dark');

    // Allowed tool: lead_decision_clear
    const clearRes = await callTool({
      name: 'lead_decision_clear',
      arguments: { conversation_id: convId, id: 'dec-2', reason: '不再需要' },
    });
    assert.equal(clearRes.status, 200);
    const clearJson = await clearRes.json();
    assert.equal(clearJson.isError, undefined);
    assert.equal(clearJson.structuredContent.item.status, 'cleared');

    // Verify MCP side immediately observes the mutations in the exact same dataDir
    const mcpStatusAfter = handleToolCall('lead_mode_status', { conversation_id: convId }, mcpEnv);
    assert.equal(mcpStatusAfter.structuredContent.pendingDecisions, 0);

    // 6. Non-whitelisted tools MUST return 403
    for (const blockedTool of [
      'lead_mode_activate',
      'lead_mode_deactivate',
      'lead_task_create',
      'lead_task_update',
      'lead_task_list',
      'lead_decision_post',
      'lead_activity',
    ]) {
      const blockedRes = await callTool({ name: blockedTool, arguments: {} });
      assert.equal(blockedRes.status, 403, `expected 403 for non-whitelisted tool ${blockedTool}`);
      const blockedJson = await blockedRes.json();
      assert.equal(blockedJson.isError, true);
      assert.equal(blockedJson.content[0].text, '错误：不允许通过 Sidecar 调用该工具');
    }

    // 7. Malformed JSON, missing name, invalid arguments, payload too large, 405, 404
    const badJsonRes = await fetch(`${serverInfo.url}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).isError, true);

    const missingNameRes = await callTool({ arguments: {} });
    assert.equal(missingNameRes.status, 400);
    assert.equal((await missingNameRes.json()).isError, true);

    const hugeRes = await fetch(`${serverInfo.url}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ name: 'lead_mode_status', arguments: { pad: 'x'.repeat(MAX_REQUEST_BODY_BYTES + 1024) } }),
    });
    assert.equal(hugeRes.status, 413);

    const methodNotAllowed = await fetch(`${serverInfo.url}/api/tool?token=${token}`, { method: 'GET' });
    assert.equal(methodNotAllowed.status, 405);

    const notFound = await fetch(`${serverInfo.url}/does-not-exist`);
    assert.equal(notFound.status, 404);

    // 8. /_sidecar/send-message, /_sidecar/get-conversation-metadata, /_sidecar/new-conversation via mock runner
    const badSendRes = await fetch(`${serverInfo.url}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ conversationId: convId, message: '   ' }),
    });
    assert.equal(badSendRes.status, 400);

    const sendRes = await fetch(`${serverInfo.url}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({
        conversationId: convId,
        message: '已拍板：选择深色主题',
        title: '决策回复',
        projectId: 'proj-99',
      }),
    });
    assert.equal(sendRes.status, 200);
    const sendJson = await sendRes.json();
    assert.deepEqual(sendJson.forwardedArgs, [
      'send-message',
      '--title',
      '决策回复',
      convId,
      '已拍板：选择深色主题',
    ]);
    assert.equal(sendJson.projectId, 'proj-99');

    const metaRes = await fetch(`${serverInfo.url}/_sidecar/get-conversation-metadata`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ conversationId: convId }),
    });
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.deepEqual(metaJson.forwardedArgs, ['get-conversation-metadata', convId]);

    const newConvRes = await fetch(`${serverInfo.url}/_sidecar/new-conversation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ message: '启动新会话', model: 'pro', projectId: 'proj-99' }),
    });
    assert.equal(newConvRes.status, 200);
    const newConvJson = await newConvRes.json();
    assert.deepEqual(newConvJson.forwardedArgs, ['new-conversation', '--model', 'pro', '启动新会话']);

    const newConvTitledRes = await fetch(`${serverInfo.url}/_sidecar/new-conversation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ message: '启动带标题会话', title: '并行研发', model: 'flash' }),
    });
    assert.equal(newConvTitledRes.status, 200);
    const newConvTitledJson = await newConvTitledRes.json();
    assert.deepEqual(newConvTitledJson.forwardedArgs, [
      'new-conversation',
      '--model',
      'flash',
      '--title',
      '并行研发',
      '启动带标题会话',
    ]);
    assert.equal(agentApiCalls.length, 4);
  } finally {
    await serverInfo.close();
    ws.cleanup();
  }
});

test('sidecar lifecycle: sidecar-panel.json, openPanel in MCP tools & PreInvocation, close cleanup, and dead PID detection', async () => {
  const ws = createTempWorkspace('lead-sidecar-lifecycle-');
  const convId = 'conv-lifecycle-1';
  const mcpEnv = {
    LEAD_MODE_DATA_DIR: ws.dataDir,
    ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
    ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({
      conversationId: convId,
      rootConversationId: convId,
    }),
  };

  try {
    // Before start: no sidecar running -> openPanel is null
    assert.deepEqual(readRunningSidecarPanel(ws.dataDir), { running: false, link: null });
    const preStartStatus = handleToolCall('lead_mode_status', {}, mcpEnv);
    assert.equal(preStartStatus.structuredContent.openPanel, null);
    assert.equal(preStartStatus.structuredContent.sidecarRunning, false);

    // Start sidecar -> sidecar-panel.json written automatically
    const instance = await startSidecarServer({
      port: 0,
      dataDir: ws.dataDir,
      appDataDir: ws.appDataDir,
      env: mcpEnv,
    });

    const statusPath = getSidecarPanelStatusPath(ws.dataDir);
    assert.ok(fs.existsSync(statusPath), 'sidecar-panel.json must be written on startup');
    const runningPanel = readRunningSidecarPanel(ws.dataDir);
    assert.equal(runningPanel.running, true);
    assert.equal(runningPanel.pid, process.pid);
    assert.equal(runningPanel.port, instance.port);
    assert.equal(runningPanel.link, SIDECAR_OPEN_PANEL_LINK);

    // Clearing with another PID must NOT delete the running instance's status file
    assert.equal(clearSidecarPanelStatus(process.pid + 999999, ws.dataDir), false);
    assert.ok(fs.existsSync(statusPath), 'clearSidecarPanelStatus with mismatched PID must keep file');

    // While running: MCP tools expose openPanel and sidecarRunning: true
    const actRes = handleToolCall(
      'lead_mode_activate',
      { conversation_id: convId, effort: 'panel-test' },
      mcpEnv,
    );
    assert.equal(actRes.structuredContent.openPanel, SIDECAR_OPEN_PANEL_LINK);
    assert.equal(actRes.structuredContent.sidecarRunning, true);
    assert.ok(actRes.content[0].text.includes(`侧边看板快捷入口：${SIDECAR_OPEN_PANEL_LINK}`));

    const statusRes = handleToolCall('lead_mode_status', { conversation_id: convId }, mcpEnv);
    assert.equal(statusRes.structuredContent.openPanel, SIDECAR_OPEN_PANEL_LINK);
    assert.equal(statusRes.structuredContent.sidecarRunning, true);
    assert.ok(statusRes.content[0].text.includes(`侧边看板快捷入口：${SIDECAR_OPEN_PANEL_LINK}`));

    const taskCreateRes = handleToolCall(
      'lead_task_create',
      { conversation_id: convId, subject: '验证看板链接' },
      mcpEnv,
    );
    assert.equal(taskCreateRes.structuredContent.openPanel, SIDECAR_OPEN_PANEL_LINK);
    assert.equal(taskCreateRes.structuredContent.sidecarRunning, true);
    assert.ok(taskCreateRes.content[0].text.includes(`侧边看板快捷入口：${SIDECAR_OPEN_PANEL_LINK}`));

    const taskUpdateRes = handleToolCall(
      'lead_task_update',
      { conversation_id: convId, id: 'task-1', status: 'in_progress' },
      mcpEnv,
    );
    assert.equal(taskUpdateRes.structuredContent.openPanel, SIDECAR_OPEN_PANEL_LINK);
    assert.equal(taskUpdateRes.structuredContent.sidecarRunning, true);

    const postRes = handleToolCall(
      'lead_decision_post',
      { conversation_id: convId, title: '确认方案', question: '继续吗？' },
      mcpEnv,
    );
    assert.equal(postRes.structuredContent.openPanel, SIDECAR_OPEN_PANEL_LINK);
    assert.equal(postRes.structuredContent.sidecarRunning, true);
    assert.ok(postRes.content[0].text.includes(`侧边看板快捷入口：${SIDECAR_OPEN_PANEL_LINK}`));

    const listRes = handleToolCall('lead_decision_list', { conversation_id: convId }, mcpEnv);
    assert.equal(listRes.structuredContent.openPanel, SIDECAR_OPEN_PANEL_LINK);
    assert.equal(listRes.structuredContent.sidecarRunning, true);

    // PreInvocation reminder appends one-click panel hint when Sidecar is running
    const preInvRunning = evaluatePreInvocation(
      { conversationId: convId, invocationNum: 0 },
      mcpEnv,
      ws.dataDir,
    );
    const runningMsg = preInvRunning.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(
      runningMsg.includes(`派发子代理、建任务或投决策后，在回复末尾单独一行附上 ${SIDECAR_OPEN_PANEL_LINK} 供用户一键打开侧边看板。`),
      `expected PreInvocation reminder to include sidecar link, got: ${runningMsg}`,
    );

    // Close server -> sidecar-panel.json removed and openPanel reverts to null
    await instance.close();
    assert.equal(fs.existsSync(statusPath), false, 'close() must remove sidecar-panel.json');

    const afterCloseList = handleToolCall('lead_decision_list', { conversation_id: convId }, mcpEnv);
    assert.equal(afterCloseList.structuredContent.openPanel, null);
    assert.equal(afterCloseList.structuredContent.sidecarRunning, false);

    const afterCloseTask = handleToolCall(
      'lead_task_create',
      { conversation_id: convId, subject: '关闭后新建任务' },
      mcpEnv,
    );
    assert.equal(afterCloseTask.structuredContent.openPanel, null);
    assert.equal(afterCloseTask.structuredContent.sidecarRunning, false);
    assert.equal(afterCloseTask.content[0].text.includes('侧边看板快捷入口'), false);

    const preInvStopped = evaluatePreInvocation(
      { conversationId: convId, invocationNum: 0 },
      mcpEnv,
      ws.dataDir,
    );
    const stoppedMsg = preInvStopped.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.equal(stoppedMsg.includes('sidecar://'), false);

    // Dead PID (exited child process) MUST be detected as running: false
    const exitedChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
    const deadPid = exitedChild.pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);
    assert.equal(isPidDead(deadPid), true, 'exited child PID must be dead (ESRCH)');

    writeSidecarPanelStatus({ pid: deadPid, port: 41234 }, ws.dataDir);
    assert.deepEqual(readRunningSidecarPanel(ws.dataDir), { running: false, link: null });

    const deadStatusRes = handleToolCall('lead_mode_status', { conversation_id: convId }, mcpEnv);
    assert.equal(deadStatusRes.structuredContent.openPanel, null);
    assert.equal(deadStatusRes.structuredContent.sidecarRunning, false);
  } finally {
    ws.cleanup();
  }
});

test('sidecar subprocess: sidecars/lead_panel/main.mjs starts, answers /healthz, and cleans up gracefully on POSIX SIGTERM / Windows stdin end', async () => {
  const ws = createTempWorkspace('lead-sidecar-subproc-');
  const isWin = process.platform === 'win32';
  const child = spawn(process.execPath, [SIDECAR_MAIN_SCRIPT], {
    cwd: path.dirname(SIDECAR_MAIN_SCRIPT),
    env: {
      ...process.env,
      LEAD_MODE_DATA_DIR: ws.dataDir,
      ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'subproc-token',
      ...(isWin ? { LEAD_MODE_SIDECAR_EXIT_ON_STDIN_END: '1' } : {}),
    },
    stdio: [isWin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });

  try {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    const listenPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timeout waiting for sidecar stdout (stdout=${stdout}, stderr=${stderr})`));
      }, 5000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const match = stdout.match(/\[lead-panel-sidecar\] listening on 127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Sidecar exited early with code ${code} (stderr=${stderr})`));
      });
    });

    assert.ok(listenPort > 0);
    const healthRes = await fetch(`http://127.0.0.1:${listenPort}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.dataDir, ws.dataDir);

    const status = readRunningSidecarPanel(ws.dataDir);
    assert.equal(status.running, true);
    assert.equal(status.pid, child.pid);
    assert.equal(status.port, listenPort);

    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    if (isWin) {
      child.stdin.end();
    } else {
      child.kill('SIGTERM');
    }
    const exitInfo = await exitPromise;
    assert.equal(
      exitInfo.code,
      0,
      `expected graceful exit 0, got code=${exitInfo.code} signal=${exitInfo.signal} stderr=${stderr}`,
    );
    assert.equal(
      fs.existsSync(getSidecarPanelStatusPath(ws.dataDir)),
      false,
      'graceful shutdown must clean up sidecar-panel.json',
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    ws.cleanup();
  }
});

test('sidecar subprocess: LEAD_MODE_SIDECAR_EXIT_ON_STDIN_END=1 exits gracefully on stdin end across platforms and hard-kill dead PID degrades safely', async () => {
  const ws = createTempWorkspace('lead-sidecar-stdin-exit-');
  const spawnSidecar = (extraEnv = {}, stdinMode = 'pipe') => {
    const child = spawn(process.execPath, [SIDECAR_MAIN_SCRIPT], {
      cwd: path.dirname(SIDECAR_MAIN_SCRIPT),
      env: {
        ...process.env,
        LEAD_MODE_DATA_DIR: ws.dataDir,
        ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: 'stdin-exit-token',
        ...extraEnv,
      },
      stdio: [stdinMode, 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timeout waiting for sidecar (stdout=${stdout}, stderr=${stderr})`));
      }, 5000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const m = stdout.match(/\[lead-panel-sidecar\] listening on 127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Sidecar exited early (code=${code}, stderr=${stderr})`));
      });
    });
    return { child, ready, getStderr: () => stderr };
  };

  let proc1 = null;
  let proc2 = null;
  try {
    // 1. Cross-platform stdin end graceful exit when LEAD_MODE_SIDECAR_EXIT_ON_STDIN_END=1
    proc1 = spawnSidecar({ LEAD_MODE_SIDECAR_EXIT_ON_STDIN_END: '1' }, 'pipe');
    const port1 = await proc1.ready;
    assert.ok(port1 > 0);
    assert.equal(readRunningSidecarPanel(ws.dataDir).running, true);

    const exit1Promise = new Promise((resolve) => {
      proc1.child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    proc1.child.stdin.end();
    const exit1 = await exit1Promise;
    assert.equal(
      exit1.code,
      0,
      `expected stdin end graceful exit 0, got code=${exit1.code} signal=${exit1.signal} stderr=${proc1.getStderr()}`,
    );
    assert.equal(fs.existsSync(getSidecarPanelStatusPath(ws.dataDir)), false);

    // 2. Hard termination (SIGKILL on POSIX / TerminateProcess on Windows) leaves stale file -> readRunningSidecarPanel detects dead PID
    proc2 = spawnSidecar({}, 'ignore');
    const port2 = await proc2.ready;
    assert.ok(port2 > 0);
    assert.equal(readRunningSidecarPanel(ws.dataDir).pid, proc2.child.pid);

    const exit2Promise = new Promise((resolve) => {
      proc2.child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    proc2.child.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    await exit2Promise;
    assert.deepEqual(readRunningSidecarPanel(ws.dataDir), { running: false, link: null });
  } finally {
    for (const proc of [proc1, proc2]) {
      if (proc && proc.child.exitCode === null && proc.child.signalCode === null) {
        proc.child.kill('SIGKILL');
      }
    }
    ws.cleanup();
  }
});

test('sidecar multi-instance registry: locked sidecar-panel.json tracks multiple live windows, prunes dead PIDs, and supports legacy format', async () => {
  const ws = createTempWorkspace('lead-sidecar-multi-inst-');
  const statusPath = getSidecarPanelStatusPath(ws.dataDir);
  const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
  });
  const exitedChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  const deadPid = exitedChild.pid;

  try {
    assert.ok(Number.isInteger(liveChild.pid) && liveChild.pid > 0);
    assert.equal(isPidDead(liveChild.pid), false);
    assert.equal(isPidDead(deadPid), true);

    // 1. Legacy single-record sidecar-panel.json (no instances array) stays backward compatible
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        sidecarId: SIDECAR_ID,
        viewPath: '/',
        title: 'Lead 看板',
        link: SIDECAR_OPEN_PANEL_LINK,
        pid: process.pid,
        port: 41001,
        startedAt: '2026-12-16T10:00:00Z',
      }),
      'utf8',
    );
    const legacyRead = readRunningSidecarPanel(ws.dataDir);
    assert.equal(legacyRead.running, true);
    assert.equal(legacyRead.pid, process.pid);
    assert.equal(legacyRead.port, 41001);
    assert.equal(legacyRead.instances.length, 1);

    // 2. Register dead PID then two live instances -> dead PID pruned when live instance writes
    writeSidecarPanelStatus({ pid: deadPid, port: 40999 }, ws.dataDir);
    writeSidecarPanelStatus({ pid: process.pid, port: 41001, startedAt: '2026-12-16T10:01:00Z' }, ws.dataDir);
    writeSidecarPanelStatus({ pid: liveChild.pid, port: 41002, startedAt: '2026-12-16T10:02:00Z' }, ws.dataDir);

    const onDisk = readJsonSafe(statusPath, null);
    assert.equal(onDisk.pid, liveChild.pid);
    assert.equal(onDisk.port, 41002);
    assert.deepEqual(
      onDisk.instances.map((i) => ({ pid: i.pid, port: i.port })),
      [
        { pid: process.pid, port: 41001 },
        { pid: liveChild.pid, port: 41002 },
      ],
    );

    const bothRunning = readRunningSidecarPanel(ws.dataDir);
    assert.equal(bothRunning.running, true);
    assert.equal(bothRunning.pid, liveChild.pid);
    assert.equal(bothRunning.port, 41002);
    assert.equal(bothRunning.instances.length, 2);

    // 3. Close instance 2 -> instance 1 remains running and becomes top-level active record
    assert.equal(clearSidecarPanelStatus(liveChild.pid, ws.dataDir), true);
    assert.ok(fs.existsSync(statusPath), 'file must remain while instance 1 is alive');
    const afterClose2 = readRunningSidecarPanel(ws.dataDir);
    assert.equal(afterClose2.running, true);
    assert.equal(afterClose2.pid, process.pid);
    assert.equal(afterClose2.port, 41001);
    assert.equal(afterClose2.instances.length, 1);

    // 4. Close instance 1 -> last alive instance removed, file deleted
    assert.equal(clearSidecarPanelStatus(process.pid, ws.dataDir), true);
    assert.equal(fs.existsSync(statusPath), false, 'file must be removed after last instance closes');
    assert.deepEqual(readRunningSidecarPanel(ws.dataDir), { running: false, link: null });
  } finally {
    if (liveChild.exitCode === null && liveChild.signalCode === null) {
      liveChild.kill('SIGKILL');
    }
    ws.cleanup();
  }
});

test('sidecar async agentapi runner: non-blocking HTTP during execution, timeout kills hung command, and invalid JSON reports clean error', async () => {
  const ws = createTempWorkspace('lead-sidecar-agentapi-');
  const token = 'async-agentapi-token';
  const fakeScriptDir = path.join(ws.root, 'fake-bin');
  fs.mkdirSync(fakeScriptDir, { recursive: true });
  // Cross-platform fake `agentapi` script executed as `node agentapi <subcmd> ...` via ANTIGRAVITY_AGENTAPI_EXE=process.execPath
  fs.writeFileSync(
    path.join(fakeScriptDir, 'agentapi'),
    `const msg = process.argv[process.argv.length - 1] || '';
if (msg === 'HANG') {
  setTimeout(() => { process.stdout.write('{"late":true}'); }, 5000);
} else if (msg === 'BAD_JSON') {
  process.stdout.write('{broken-json-output');
} else if (msg === 'SLOW_OK') {
  setTimeout(() => { process.stdout.write(JSON.stringify({ ok: true, msg })); }, 120);
} else {
  process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }));
}
`,
    'utf8',
  );

  const serverInfo = await startSidecarServer({
    port: 0,
    token,
    dataDir: ws.dataDir,
    appDataDir: ws.appDataDir,
    agentApiTimeoutMs: 250,
    agentApiCwd: fakeScriptDir,
    env: {
      LEAD_MODE_DATA_DIR: ws.dataDir,
      ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
      ANTIGRAVITY_AGENTAPI_EXE: process.execPath,
      PLUGIN_ROOT,
    },
  });

  try {
    // 1. Async non-blocking: /healthz answers quickly while SLOW_OK agentapi is running
    const slowReq = fetch(`${serverInfo.url}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ conversationId: 'conv-1', message: 'SLOW_OK' }),
    });
    const healthStart = Date.now();
    const healthRes = await fetch(`${serverInfo.url}/healthz`);
    const healthElapsed = Date.now() - healthStart;
    assert.equal(healthRes.status, 200);
    assert.ok(healthElapsed < 2000, `expected non-blocking /healthz, took ${healthElapsed}ms`);

    const slowRes = await slowReq;
    assert.equal(slowRes.status, 200);
    assert.deepEqual(await slowRes.json(), { ok: true, msg: 'SLOW_OK' });

    // 2. Hung agentapi times out after configured timeoutMs and returns HTTP 500 with timeout message
    const hangRes = await fetch(`${serverInfo.url}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ conversationId: 'conv-1', message: 'HANG' }),
    });
    assert.equal(hangRes.status, 500);
    const hangJson = await hangRes.json();
    assert.match(hangJson.error, /timed out/i);

    // 3. Invalid JSON stdout returns clean HTTP 500 error instead of crashing server
    const badJsonRes = await fetch(`${serverInfo.url}/_sidecar/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
      body: JSON.stringify({ conversationId: 'conv-1', message: 'BAD_JSON' }),
    });
    assert.equal(badJsonRes.status, 500);
    const badJson = await badJsonRes.json();
    assert.match(badJson.error, /invalid JSON/i);

    // 4. Direct createDefaultAgentApiRunner smoke check
    const runner = createDefaultAgentApiRunner(
      { ANTIGRAVITY_AGENTAPI_EXE: process.execPath },
      { timeoutMs: 2000, cwd: fakeScriptDir },
    );
    const directRes = await runner(['send-message', 'conv-1', 'HELLO']);
    assert.equal(directRes.ok, true);
    assert.deepEqual(directRes.argv, ['send-message', 'conv-1', 'HELLO']);
  } finally {
    await serverInfo.close();
    ws.cleanup();
  }
});

test('sidecar HTTP server: GET /api/swarm auth, method check, found:false, full snapshot, worker reverse lookup, and ETag incremental hit', async () => {
  const ws = createTempWorkspace('lead-sidecar-swarm-');
  const token = 'swarm-endpoint-token-456';
  const coordId = 'swarm-coord-http-1';
  const workerId = 'swarm-worker-http-1';

  const serverInfo = await startSidecarServer({
    port: 0,
    token,
    dataDir: ws.dataDir,
    appDataDir: ws.appDataDir,
    env: {
      LEAD_MODE_DATA_DIR: ws.dataDir,
      ANTIGRAVITY_APP_DATA_DIR: ws.appDataDir,
      PLUGIN_ROOT,
    },
  });

  try {
    // 1. 401 unauthorized when token missing or wrong
    const unauthRes = await fetch(`${serverInfo.url}/api/swarm?conversationId=${coordId}`);
    assert.equal(unauthRes.status, 401);
    assert.deepEqual(await unauthRes.json(), { error: 'unauthorized' });

    const badTokenRes = await fetch(`${serverInfo.url}/api/swarm?conversationId=${coordId}`, {
      headers: { 'X-Sidecar-Token': 'wrong-token' },
    });
    assert.equal(badTokenRes.status, 401);
    assert.deepEqual(await badTokenRes.json(), { error: 'unauthorized' });

    // 2. 405 Method Not Allowed for non-GET with valid token
    const postMethodRes = await fetch(`${serverInfo.url}/api/swarm?conversationId=${coordId}`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(postMethodRes.status, 405);
    assert.equal(postMethodRes.headers.get('allow'), 'GET');

    // 3. Non-swarm conversation & path traversal return 200 { found: false }
    const notSwarmRes = await fetch(
      `${serverInfo.url}/api/swarm?conversationId=plain-conv-001&token=${token}`,
    );
    assert.equal(notSwarmRes.status, 200);
    assert.equal(notSwarmRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await notSwarmRes.json(), {
      found: false,
      conversationId: 'plain-conv-001',
      swarmId: null,
      member: null,
    });

    const traversalRes = await fetch(
      `${serverInfo.url}/api/swarm?conversationId=${encodeURIComponent('../etc/passwd')}`,
      { headers: { 'X-Sidecar-Token': token } },
    );
    assert.equal(traversalRes.status, 200);
    const traversalJson = await traversalRes.json();
    assert.equal(traversalJson.found, false);
    assert.equal(traversalJson.swarmId, null);

    // 4. Seed real Swarm files under appDataDir/brain/<coordId>/.system_generated/swarm/
    const swarmDir = path.join(ws.appDataDir, 'brain', coordId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Sidecar Swarm Live',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            model: 'gemini-4-pro',
            channels: ['*'],
            last_read_seq: 2,
          },
          parser: {
            conversation_id: workerId,
            role: 'worker',
            model: 'gemini-4-flash',
            channels: ['main', 'backend'],
            last_read_seq: 1,
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${[
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          text: '@parser 实现 GET /api/swarm',
          time: '2026-12-16T12:00:00Z',
        }),
        JSON.stringify({
          seq: 2,
          agent: 'parser',
          channel: 'backend',
          text: '@coordinator 接口已就绪',
          time: '2026-12-16T12:01:00Z',
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: '打通 Swarm 看板接口', line: 'Sidecar 提供增量快照' },
        tasks: { parser: '完成 lib/swarm.mjs' },
      }),
      'utf8',
    );

    // Query as coordinator via X-Sidecar-Token
    const coordRes = await fetch(
      `${serverInfo.url}/api/swarm?conversationId=${coordId}&tail=1`,
      { headers: { 'X-Sidecar-Token': token } },
    );
    assert.equal(coordRes.status, 200);
    const coordSnap = await coordRes.json();
    assert.equal(coordSnap.found, true);
    assert.equal(coordSnap.unchanged, false);
    assert.equal(coordSnap.swarmId, coordId);
    assert.equal(coordSnap.member, 'coordinator');
    assert.equal(coordSnap.title, 'Sidecar Swarm Live');
    assert.equal(coordSnap.head, 2);
    assert.equal(coordSnap.totalMessages, 2);
    assert.equal(coordSnap.truncated, true);
    assert.equal(coordSnap.messages.length, 1);
    assert.equal(coordSnap.messages[0].seq, 2);
    assert.equal(coordSnap.overview.source, 'plan');
    assert.equal(coordSnap.overview.goalTitle, '打通 Swarm 看板接口');
    assert.equal(coordSnap.edges.length, 2);
    assert.ok(typeof coordSnap.etag === 'string' && coordSnap.etag.length > 0);

    // 5. ETag hit returns unchanged: true
    const etagHitRes = await fetch(
      `${serverInfo.url}/api/swarm?conversationId=${coordId}&tail=1&etag=${coordSnap.etag}`,
      { headers: { 'X-Sidecar-Token': token } },
    );
    assert.equal(etagHitRes.status, 200);
    assert.deepEqual(await etagHitRes.json(), {
      found: true,
      unchanged: true,
      etag: coordSnap.etag,
      conversationId: coordId,
      swarmId: coordId,
      member: 'coordinator',
    });

    // 6. Worker reverse lookup via ?token= query param
    const workerRes = await fetch(
      `${serverInfo.url}/api/swarm?conversationId=${workerId}&token=${token}`,
    );
    assert.equal(workerRes.status, 200);
    const workerSnap = await workerRes.json();
    assert.equal(workerSnap.found, true);
    assert.equal(workerSnap.unchanged, false);
    assert.equal(workerSnap.swarmId, coordId);
    assert.equal(workerSnap.member, 'parser');
    const parserEntry = workerSnap.members.find((m) => m.name === 'parser');
    assert.equal(parserEntry.isSelf, true);
    assert.equal(parserEntry.unread, 1);

    // 7. Mutate board.jsonl -> previous ETag misses and returns updated snapshot
    fs.appendFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({
        seq: 3,
        agent: 'coordinator',
        text: '@parser 验收通过',
        time: '2026-12-16T12:02:00Z',
      })}\n`,
      'utf8',
    );
    const updatedRes = await fetch(
      `${serverInfo.url}/api/swarm?conversationId=${coordId}&tail=1&etag=${coordSnap.etag}`,
      { headers: { 'X-Sidecar-Token': token } },
    );
    assert.equal(updatedRes.status, 200);
    const updatedSnap = await updatedRes.json();
    assert.equal(updatedSnap.found, true);
    assert.equal(updatedSnap.unchanged, false);
    assert.notEqual(updatedSnap.etag, coordSnap.etag);
    assert.equal(updatedSnap.head, 3);
    assert.equal(updatedSnap.messages[0].seq, 3);
  } finally {
    await serverInfo.close();
    ws.cleanup();
  }
});
