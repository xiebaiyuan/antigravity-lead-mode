/**
 * Zero-dependency SEP-1865 MCP App JSON-RPC 2.0 over postMessage client.
 * Replaces @modelcontextprotocol/ext-apps + zod with a compact, browser-native implementation.
 */

export const PROTOCOL_VERSION = '2026-01-26';

const DEFAULT_TIMEOUT_MS = 15000;

export class App {
  constructor(appInfo, appCapabilities = {}, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this._appInfo = appInfo && typeof appInfo === 'object' ? appInfo : { name: 'mcp-app', version: '1.0.0' };
    this._appCapabilities = appCapabilities && typeof appCapabilities === 'object' ? appCapabilities : {};
    this._autoResize = opts.autoResize !== false;
    this._timeoutMs =
      Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;

    this._hostCapabilities = null;
    this._hostInfo = null;
    this._hostContext = null;
    this._connected = false;
    this._destroyed = false;
    this._nextId = 1;
    this._pending = new Map(); // id -> { resolve, reject, timer }
    this._targetWindow = null;
    this._hostWindow = null;
    this._messageListener = null;
    this._resizeObserver = null;
    this._resizeRaf = null;
    this._lastSize = { width: 0, height: 0 };

    this.ontoolinput = null;
    this.ontoolresult = null;
    this.ontoolcancelled = null;
    this.onhostcontextchanged = null;
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostContext() {
    return this._hostContext;
  }

  async connect(targetWindow = null) {
    if (this._connected) {
      throw new Error('MCP App client is already connected');
    }
    this._destroyed = false;

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    const target = targetWindow || win?.parent || null;
    if (!win || typeof win.addEventListener !== 'function') {
      throw new Error('Window event listener API is unavailable');
    }
    if (!target || typeof target.postMessage !== 'function') {
      throw new Error('Parent window postMessage transport is unavailable');
    }

    this._hostWindow = win;
    this._targetWindow = target;
    this._messageListener = (event) => this._handleMessage(event);
    win.addEventListener('message', this._messageListener);

    try {
      const result = await this.request('ui/initialize', {
        appInfo: this._appInfo,
        appCapabilities: this._appCapabilities,
        protocolVersion: PROTOCOL_VERSION,
      });

      if (!result || typeof result !== 'object') {
        throw new Error('Host returned invalid ui/initialize result');
      }

      this._hostCapabilities = result.hostCapabilities ?? null;
      this._hostInfo = result.hostInfo ?? null;
      this._hostContext = result.hostContext ?? null;
      this._connected = true;

      this._post({
        jsonrpc: '2.0',
        method: 'ui/notifications/initialized',
        params: {},
      });

      if (this._autoResize) {
        this._setupAutoResize();
      }

      return result;
    } catch (err) {
      this.destroy();
      throw err;
    }
  }

  request(method, params = {}, options = {}) {
    if (this._destroyed) {
      return Promise.reject(new Error('MCP App client has been destroyed'));
    }
    if (!this._targetWindow || typeof this._targetWindow.postMessage !== 'function') {
      return Promise.reject(new Error('MCP App client is not connected'));
    }

    const id = this._nextId++;
    const timeoutMs =
      Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : this._timeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) {
          reject(new Error(`MCP App request "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this._pending.set(id, { resolve, reject, timer });

      try {
        this._post({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  callServerTool(params, options) {
    return this.request('tools/call', params, options);
  }

  sendMessage(params, options) {
    return this.request('ui/message', params, options);
  }

  openLink(params, options) {
    return this.request('ui/open-link', params, options);
  }

  destroy() {
    this._destroyed = true;
    this._connected = false;

    if (this._hostWindow && this._messageListener && typeof this._hostWindow.removeEventListener === 'function') {
      this._hostWindow.removeEventListener('message', this._messageListener);
    }
    this._messageListener = null;

    if (this._resizeObserver) {
      try {
        this._resizeObserver.disconnect();
      } catch {
        // Ignore observer disconnect errors
      }
      this._resizeObserver = null;
    }

    if (this._resizeRaf !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = null;
    }

    const destroyErr = new Error('MCP App client destroyed');
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(destroyErr);
    }
    this._pending.clear();
    this._targetWindow = null;
    this._hostWindow = null;
  }

  _post(message) {
    if (!this._targetWindow || typeof this._targetWindow.postMessage !== 'function') {
      throw new Error('MCP App postMessage target is unavailable');
    }
    this._targetWindow.postMessage(message, '*');
  }

  _handleMessage(event) {
    if (this._destroyed) return;
    if (event?.source && this._targetWindow && event.source !== this._targetWindow) {
      return;
    }

    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return;
    }

    const hasMethod = typeof msg.method === 'string';
    const hasId = msg.id !== undefined && msg.id !== null;

    // 1. Response to an outbound request
    if (!hasMethod && hasId) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this._pending.delete(msg.id);

      if (msg.error !== undefined && msg.error !== null) {
        const errMsg =
          typeof msg.error?.message === 'string' && msg.error.message
            ? msg.error.message
            : typeof msg.error === 'string'
              ? msg.error
              : `JSON-RPC error (${msg.error?.code ?? 'unknown'})`;
        const err = new Error(errMsg);
        if (msg.error && typeof msg.error === 'object') {
          if (msg.error.code !== undefined) err.code = msg.error.code;
          if (msg.error.data !== undefined) err.data = msg.error.data;
        }
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Inbound request from host
    if (hasMethod && hasId) {
      if (msg.method === 'ping' || msg.method === 'ui/resource-teardown') {
        this._post({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        this._post({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
      return;
    }

    // 3. Inbound notification from host
    if (hasMethod && !hasId) {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      switch (msg.method) {
        case 'ui/notifications/tool-input':
          this.ontoolinput?.(params);
          break;
        case 'ui/notifications/tool-result':
          this.ontoolresult?.(params);
          break;
        case 'ui/notifications/tool-cancelled':
          this.ontoolcancelled?.(params);
          break;
        case 'ui/notifications/host-context-changed':
          this._hostContext = { ...(this._hostContext || {}), ...params };
          this.onhostcontextchanged?.(params);
          break;
        default:
          break;
      }
    }
  }

  _setupAutoResize() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const RO = typeof globalThis.ResizeObserver === 'function' ? globalThis.ResizeObserver : null;
    if (!doc?.documentElement || !RO) return;

    const measureAndNotify = () => {
      if (this._destroyed || !this._connected) return;
      const root = doc.documentElement;
      const prevHeight = root.style?.height ?? '';
      if (root.style) root.style.height = 'max-content';
      const rectHeight =
        typeof root.getBoundingClientRect === 'function'
          ? Math.ceil(root.getBoundingClientRect().height)
          : Math.ceil(root.scrollHeight || 0);
      if (root.style) root.style.height = prevHeight;

      const width = Math.ceil(this._hostWindow?.innerWidth || root.clientWidth || 0);
      if (width !== this._lastSize.width || rectHeight !== this._lastSize.height) {
        this._lastSize = { width, height: rectHeight };
        this._post({
          jsonrpc: '2.0',
          method: 'ui/notifications/size-changed',
          params: { width, height: rectHeight },
        });
      }
    };

    let rafPending = false;
    const schedule = () => {
      if (this._destroyed) return;
      if (typeof globalThis.requestAnimationFrame === 'function') {
        if (rafPending) return;
        rafPending = true;
        const rafId = globalThis.requestAnimationFrame(() => {
          rafPending = false;
          this._resizeRaf = null;
          measureAndNotify();
        });
        if (rafPending) {
          this._resizeRaf = rafId;
        }
      } else {
        measureAndNotify();
      }
    };

    schedule();
    const observer = new RO(schedule);
    observer.observe(doc.documentElement);
    if (doc.body) {
      observer.observe(doc.body);
    }
    this._resizeObserver = observer;
  }
}

export function applyDocumentTheme(theme) {
  if (typeof theme !== 'string' || !theme.trim()) return;
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  if (!doc?.documentElement) return;
  const value = theme.trim();
  if (doc.documentElement.dataset) {
    doc.documentElement.dataset.theme = value;
  } else if (typeof doc.documentElement.setAttribute === 'function') {
    doc.documentElement.setAttribute('data-theme', value);
  }
  if (doc.documentElement.style) {
    doc.documentElement.style.colorScheme = value;
  }
}

export function applyHostStyleVariables(vars, root = null) {
  const target =
    root || (typeof globalThis.document !== 'undefined' ? globalThis.document.documentElement : null);
  if (!vars || typeof vars !== 'object' || !target?.style || typeof target.style.setProperty !== 'function') {
    return;
  }
  for (const [key, value] of Object.entries(vars)) {
    if (key.startsWith('--') && typeof value === 'string') {
      target.style.setProperty(key, value);
    }
  }
}
