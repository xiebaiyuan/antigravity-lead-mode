import assert from 'node:assert/strict';
import test from 'node:test';
import {
  App,
  PROTOCOL_VERSION,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '../app/src/mcp-app-client.mjs';

function createMockBrowserEnv({ width = 420, height = 640 } = {}) {
  const listeners = new Map();
  const postedToParent = [];
  const styleProps = new Map();
  let observedNodes = [];
  let resizeCallback = null;
  let disconnected = false;

  const mockParent = {
    postMessage(msg, targetOrigin) {
      postedToParent.push({ msg, targetOrigin });
    },
  };

  const mockWindow = {
    innerWidth: width,
    parent: mockParent,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchMessage(data, source = mockParent) {
      const fns = listeners.get('message');
      if (!fns) return;
      for (const fn of [...fns]) {
        fn({ data, source });
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };

  const mockDocEl = {
    dataset: {},
    clientWidth: width,
    scrollHeight: height,
    style: {
      height: '',
      colorScheme: '',
      setProperty(k, v) {
        styleProps.set(k, v);
      },
    },
    getBoundingClientRect() {
      return { width, height: mockDocEl.scrollHeight };
    },
  };

  const mockDocument = {
    documentElement: mockDocEl,
    body: { nodeName: 'BODY' },
  };

  class MockResizeObserver {
    constructor(cb) {
      resizeCallback = cb;
      disconnected = false;
    }
    observe(node) {
      observedNodes.push(node);
    }
    disconnect() {
      disconnected = true;
    }
  }

  return {
    mockWindow,
    mockParent,
    mockDocument,
    mockDocEl,
    styleProps,
    postedToParent,
    MockResizeObserver,
    triggerResize(nextHeight, nextWidth) {
      if (typeof nextHeight === 'number') mockDocEl.scrollHeight = nextHeight;
      if (typeof nextWidth === 'number') mockWindow.innerWidth = nextWidth;
      if (resizeCallback) resizeCallback();
    },
    getResizeState() {
      return { observedNodes, disconnected };
    },
  };
}

async function withMockGlobals(env, fn) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.window = env.mockWindow;
  globalThis.document = env.mockDocument;
  globalThis.ResizeObserver = env.MockResizeObserver;
  globalThis.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};

  try {
    return await fn();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;

    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;

    if (prevRO === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevRO;

    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;

    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCancelRaf;
  }
}

test('mcp-app-client: PROTOCOL_VERSION matches SEP-1865 2026-01-26', () => {
  assert.equal(PROTOCOL_VERSION, '2026-01-26');
});

test('mcp-app-client: connect() performs ui/initialize handshake, stores host context/capabilities, sends initialized & auto-resize notifications', async () => {
  const env = createMockBrowserEnv({ width: 380, height: 520 });
  await withMockGlobals(env, async () => {
    const app = new App({ name: 'lead-inbox', version: '1.0.0' }, { tools: {} }, { autoResize: true });

    const connectPromise = app.connect();

    // Outbound ui/initialize request
    assert.equal(env.postedToParent.length, 1);
    const initMsg = env.postedToParent[0].msg;
    assert.equal(initMsg.jsonrpc, '2.0');
    assert.equal(initMsg.method, 'ui/initialize');
    assert.deepEqual(initMsg.params, {
      appInfo: { name: 'lead-inbox', version: '1.0.0' },
      appCapabilities: { tools: {} },
      protocolVersion: '2026-01-26',
    });

    // Simulate host initialize response
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      id: initMsg.id,
      result: {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'antigravity', version: '2.0.0' },
        hostCapabilities: { serverTools: {}, message: { text: {} }, openLinks: {} },
        hostContext: { theme: 'dark', styles: { variables: { '--color-text-primary': '#fff' } } },
      },
    });

    await connectPromise;

    assert.deepEqual(app.getHostCapabilities(), {
      serverTools: {},
      message: { text: {} },
      openLinks: {},
    });
    assert.deepEqual(app.getHostContext(), {
      theme: 'dark',
      styles: { variables: { '--color-text-primary': '#fff' } },
    });

    // Must have sent ui/notifications/initialized and initial ui/notifications/size-changed
    const methods = env.postedToParent.map((p) => p.msg.method);
    assert.deepEqual(methods, [
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/size-changed',
    ]);
    assert.deepEqual(env.postedToParent[2].msg.params, { width: 380, height: 520 });

    // Resize triggers new notification only when dimensions change
    env.triggerResize(520, 380);
    assert.equal(env.postedToParent.length, 3);
    env.triggerResize(700, 400);
    assert.equal(env.postedToParent.length, 4);
    assert.deepEqual(env.postedToParent[3].msg, {
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { width: 400, height: 700 },
    });

    app.destroy();
    assert.equal(env.getResizeState().disconnected, true);
    assert.equal(env.mockWindow.listenerCount('message'), 0);
  });
});

test('mcp-app-client: connect() times out cleanly and cleans up listeners when host does not respond', async () => {
  const env = createMockBrowserEnv();
  await withMockGlobals(env, async () => {
    const app = new App({ name: 'lead-inbox', version: '1.0.0' }, {}, { autoResize: false, timeoutMs: 40 });
    await assert.rejects(app.connect(), /timed out after 40ms/);
    assert.equal(env.mockWindow.listenerCount('message'), 0);
    assert.equal(env.getResizeState().observedNodes.length, 0);
  });
});

test('mcp-app-client: handles inbound ping, ui/resource-teardown, unknown requests, and all 4 host notifications', async () => {
  const env = createMockBrowserEnv();
  await withMockGlobals(env, async () => {
    const app = new App({ name: 'lead-inbox', version: '1.0.0' }, {}, { autoResize: false });
    const received = {
      input: [],
      result: [],
      cancelled: [],
      context: [],
    };
    app.ontoolinput = (p) => received.input.push(p);
    app.ontoolresult = (p) => received.result.push(p);
    app.ontoolcancelled = (p) => received.cancelled.push(p);
    app.onhostcontextchanged = (p) => received.context.push(p);

    const p = app.connect();
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      id: env.postedToParent[0].msg.id,
      result: {
        protocolVersion: '2026-01-26',
        hostCapabilities: { serverTools: {} },
        hostContext: { theme: 'light', locale: 'zh-CN' },
      },
    });
    await p;

    // Ignore non-JSON-RPC messages & wrong-source messages
    env.mockWindow.dispatchMessage({ type: 'theme-change', payload: {} });
    env.mockWindow.dispatchMessage(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: 'spoofed' } },
      { otherWindow: true },
    );
    assert.equal(received.cancelled.length, 0);

    // Inbound ping -> {}
    env.mockWindow.dispatchMessage({ jsonrpc: '2.0', id: 'ping-1', method: 'ping', params: {} });
    assert.deepEqual(env.postedToParent[env.postedToParent.length - 1].msg, {
      jsonrpc: '2.0',
      id: 'ping-1',
      result: {},
    });

    // Inbound ui/resource-teardown -> {}
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      id: 'td-1',
      method: 'ui/resource-teardown',
      params: {},
    });
    assert.deepEqual(env.postedToParent[env.postedToParent.length - 1].msg, {
      jsonrpc: '2.0',
      id: 'td-1',
      result: {},
    });

    // Unknown inbound request -> JSON-RPC -32601 error
    env.mockWindow.dispatchMessage({ jsonrpc: '2.0', id: 'unk-1', method: 'unknown/method', params: {} });
    const unkResp = env.postedToParent[env.postedToParent.length - 1].msg;
    assert.equal(unkResp.id, 'unk-1');
    assert.equal(unkResp.error.code, -32601);

    // 4 inbound notifications
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-input',
      params: { arguments: { conversation_id: 'conv-1' } },
    });
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { active: true } },
    });
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-cancelled',
      params: { reason: 'user cancelled' },
    });
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'dark' },
    });

    assert.deepEqual(received.input, [{ arguments: { conversation_id: 'conv-1' } }]);
    assert.deepEqual(received.result, [{ structuredContent: { active: true } }]);
    assert.deepEqual(received.cancelled, [{ reason: 'user cancelled' }]);
    assert.deepEqual(received.context, [{ theme: 'dark' }]);
    // Host context merges new keys while preserving existing keys
    assert.deepEqual(app.getHostContext(), { theme: 'dark', locale: 'zh-CN' });

    app.destroy();
  });
});

test('mcp-app-client: callServerTool, sendMessage, openLink, custom request, JSON-RPC errors, and destroy rejection', async () => {
  const env = createMockBrowserEnv();
  await withMockGlobals(env, async () => {
    const app = new App({ name: 'lead-inbox', version: '1.0.0' }, {}, { autoResize: false, timeoutMs: 200 });
    const p = app.connect();
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      id: env.postedToParent[0].msg.id,
      result: { protocolVersion: '2026-01-26', hostCapabilities: {}, hostContext: {} },
    });
    await p;

    // 1. callServerTool
    const toolPromise = app.callServerTool({ name: 'lead_decision_list', arguments: { conversation_id: 'c1' } });
    const toolReq = env.postedToParent[env.postedToParent.length - 1].msg;
    assert.equal(toolReq.method, 'tools/call');
    assert.deepEqual(toolReq.params, { name: 'lead_decision_list', arguments: { conversation_id: 'c1' } });
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      id: toolReq.id,
      result: { structuredContent: { conversationId: 'c1', items: [] } },
    });
    assert.deepEqual(await toolPromise, { structuredContent: { conversationId: 'c1', items: [] } });

    // 2. sendMessage
    const msgPromise = app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'approved' }] });
    const msgReq = env.postedToParent[env.postedToParent.length - 1].msg;
    assert.equal(msgReq.method, 'ui/message');
    env.mockWindow.dispatchMessage({ jsonrpc: '2.0', id: msgReq.id, result: { isError: false } });
    assert.deepEqual(await msgPromise, { isError: false });

    // 3. openLink
    const linkPromise = app.openLink({ url: 'https://example.com' });
    const linkReq = env.postedToParent[env.postedToParent.length - 1].msg;
    assert.equal(linkReq.method, 'ui/open-link');
    env.mockWindow.dispatchMessage({ jsonrpc: '2.0', id: linkReq.id, result: {} });
    assert.deepEqual(await linkPromise, {});

    // 4. Custom request (toggle-aux-pane) with JSON-RPC error handling
    const auxPromise = app.request('com.google.antigravity/toggle-aux-pane', {
      tabType: 'fileView',
      uri: 'file:///tmp/demo.js',
    });
    const auxReq = env.postedToParent[env.postedToParent.length - 1].msg;
    assert.equal(auxReq.method, 'com.google.antigravity/toggle-aux-pane');
    env.mockWindow.dispatchMessage({
      jsonrpc: '2.0',
      id: auxReq.id,
      error: { code: -32000, message: 'Pane denied', data: { reason: 'policy' } },
    });
    await assert.rejects(auxPromise, (err) => {
      assert.equal(err.message, 'Pane denied');
      assert.equal(err.code, -32000);
      assert.deepEqual(err.data, { reason: 'policy' });
      return true;
    });

    // 5. Pending request rejected on destroy()
    const dangling = app.request('tools/call', { name: 'slow_tool' });
    app.destroy();
    await assert.rejects(dangling, /destroyed/);

    // Subsequent calls after destroy fail immediately
    await assert.rejects(app.request('tools/call', {}), /destroyed/);
  });
});

test('mcp-app-client: applyDocumentTheme and applyHostStyleVariables update root theme and --* custom properties', async () => {
  const env = createMockBrowserEnv();
  await withMockGlobals(env, async () => {
    applyDocumentTheme('dark');
    assert.equal(env.mockDocEl.dataset.theme, 'dark');
    assert.equal(env.mockDocEl.style.colorScheme, 'dark');

    applyDocumentTheme('  light  ');
    assert.equal(env.mockDocEl.dataset.theme, 'light');
    assert.equal(env.mockDocEl.style.colorScheme, 'light');

    // Blank / invalid theme is a no-op
    applyDocumentTheme('');
    applyDocumentTheme(null);
    assert.equal(env.mockDocEl.dataset.theme, 'light');

    // Default root (document.documentElement)
    applyHostStyleVariables({
      '--color-background-primary': '#111214',
      '--font-sans': 'Inter, sans-serif',
      'not-a-var': '#ff0000',
      '--non-string': 123,
      '--undef': undefined,
    });
    assert.equal(env.styleProps.get('--color-background-primary'), '#111214');
    assert.equal(env.styleProps.get('--font-sans'), 'Inter, sans-serif');
    assert.equal(env.styleProps.has('not-a-var'), false);
    assert.equal(env.styleProps.has('--non-string'), false);
    assert.equal(env.styleProps.has('--undef'), false);

    // Custom root target
    const customMap = new Map();
    const customRoot = { style: { setProperty: (k, v) => customMap.set(k, v) } };
    applyHostStyleVariables({ '--color-text-primary': '#fafafa', color: 'red' }, customRoot);
    assert.equal(customMap.get('--color-text-primary'), '#fafafa');
    assert.equal(customMap.has('color'), false);
  });
});
