import { spawn, type ChildProcess } from 'node:child_process';
import { parseSSE } from '../providers/http.js';
import { childEnv } from '../util/env.js';
import { CancelledError, OrbitError } from '../util/errors.js';
import { prepareSpawn } from '../util/process.js';
import { createLogger } from '../util/logger.js';
import type { McpServerConfig } from '../config/schema.js';
import type { JSONSchema } from '../providers/provider.js';

const log = createLogger('mcp');

const PROTOCOL_VERSION = '2024-11-05';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: unknown;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: JSONSchema;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: { uri?: string; text?: string };
}

export interface McpCallResult {
  content: McpContentBlock[];
  isError: boolean;
}

/**
 * MCP tool client over stdio or Streamable HTTP.
 *
 * Implements the handshake, `tools/list` and `tools/call` — the surface Orbit
 * needs to expose a server's tools. Framing is newline-delimited JSON-RPC,
 * which is what stdio MCP servers speak.
 */
export class McpClient {
  readonly id: string;
  private readonly config: McpServerConfig;
  private child: ChildProcess | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer: NodeJS.Timeout }
  >();
  private serverInfo: { name?: string; version?: string } = {};
  private tools: McpToolDescriptor[] = [];
  private started = false;
  private closed = false;
  private readonly shutdown = new AbortController();
  private get modern(): boolean {
    return this.config.protocolVersion === '2026-07-28' || this.config.transport === 'http';
  }

  constructor(id: string, config: McpServerConfig) {
    this.id = id;
    this.config = config;
  }

  get name(): string {
    return this.serverInfo.name ?? this.id;
  }

  get isRunning(): boolean {
    return this.started && !this.closed;
  }

  listTools(): McpToolDescriptor[] {
    return this.tools;
  }

  /** Launch the server, complete the handshake, and cache its tool list. */
  async start(): Promise<McpToolDescriptor[]> {
    if (this.started) return this.tools;
    this.started = true;

    if (this.config.transport === 'http') return this.discover();
    // MCP servers are almost always launched with `npx`, which is a batch shim
    // on Windows and cannot be spawned directly.
    const prepared = prepareSpawn(this.config.command, this.config.args);

    try {
      this.child = spawn(prepared.command, prepared.args, {
        cwd: this.config.cwd,
        env: { ...childEnv(), ...this.config.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: prepared.verbatim,
      });
    } catch (error) {
      throw new OrbitError(`Could not start MCP server "${this.id}".`, {
        kind: 'config',
        detail: String(error),
        hints: [`Check the command: ${this.config.command}`],
      });
    }

    // A server that dies between calls turns the next write into EPIPE, which
    // would otherwise be an uncaught exception.
    this.child.stdin?.on('error', (error) => {
      log.warn('mcp stdin error', { id: this.id, error: error.message });
      this.closed = true;
      this.failAll(new OrbitError(`MCP server "${this.id}" closed its input: ${error.message}`, { kind: 'tool' }));
    });

    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => this.onData(chunk));

    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      // Servers use stderr for logs; keep it out of the UI but in the debug log.
      log.debug(`[${this.id}] ${chunk.trimEnd()}`);
    });

    this.child.on('error', (error) => {
      log.warn('mcp server error', { id: this.id, error: error.message });
      this.failAll(new OrbitError(`MCP server "${this.id}" failed: ${error.message}`, { kind: 'tool' }));
      this.closed = true;
    });

    this.child.on('close', (code) => {
      log.info('mcp server exited', { id: this.id, code });
      this.closed = true;
      this.failAll(new OrbitError(`MCP server "${this.id}" exited (code ${code}).`, { kind: 'tool' }));
    });

    if (this.modern) return this.discover();
    const initialize = (await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: 'orbit', version: '0.2.0' },
    })) as { serverInfo?: { name?: string; version?: string } };

    this.serverInfo = initialize?.serverInfo ?? {};
    this.notify('notifications/initialized', {});

    return this.discover();
  }

  private async discover(): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {}) as {
        tools: McpToolDescriptor[]; nextCursor?: string;
      };
      if (!Array.isArray(page?.tools)) throw new Error('Invalid MCP tool list.');
      tools.push(...page.tools.filter(tool => typeof tool?.name === 'string'));
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || seen.has(cursor) || seen.size >= 100)) {
        throw new Error('Invalid or excessive MCP pagination.');
      }
      if (cursor) seen.add(cursor);
    } while (cursor);
    this.tools = tools;

    log.info('mcp server ready', { id: this.id, name: this.name, tools: this.tools.length });
    return this.tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    const result = (await this.request('tools/call', { name, arguments: args }, signal)) as {
      content?: McpContentBlock[];
      isError?: boolean;
    };
    return {
      content: result?.content ?? [],
      isError: Boolean(result?.isError),
    };
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    if (!this.child || this.closed) { this.closed = true; return; }
    this.closed = true;
    this.failAll(new OrbitError('MCP server stopped.', { kind: 'tool' }));
    try {
      this.child.stdin?.end();
      this.child.kill();
    } catch {
      // Already gone.
    }
  }

  // ── transport ────────────────────────────────────────────────────────────

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleMessage(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private handleMessage(line: string): void {
    let message: JsonRpcResponse;
    try {
      message = JSON.parse(line) as JsonRpcResponse;
    } catch {
      log.debug('ignoring non-JSON line from mcp server', { id: this.id });
      return;
    }

    if (message.method !== undefined) {
      // A request or notification from the server. Its ids are the server's
      // own and must never be matched against ours.
      if (message.id !== undefined && message.id !== null) this.answerServerRequest(message);
      return;
    }
    if (typeof message.id !== 'number') return;

    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);

    if (message.error) {
      pending.reject(
        new OrbitError(`MCP server "${this.id}" returned an error.`, {
          kind: 'tool',
          detail: message.error.message,
        }),
      );
      return;
    }
    pending.resolve(message.result);
  }

  /** Orbit offers no client capabilities beyond ping; refuse the rest. */
  private answerServerRequest(message: JsonRpcResponse): void {
    if (!this.child?.stdin || this.closed) return;
    const reply =
      message.method === 'ping'
        ? { jsonrpc: '2.0', id: message.id, result: {} }
        : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
    this.child.stdin.write(`${JSON.stringify(reply)}\n`);
  }

  private async post(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(this.config.command);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
      throw new Error('Use an HTTPS MCP endpoint or a local HTTP server.');
    }
    const id = this.nextId++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) throw new CancelledError();
    signal?.addEventListener('abort', abort, { once: true });
    this.shutdown.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, this.config.timeoutMs);
    try {
      const name = (params as { name?: string }).name;
      const response = await fetch(url, {
        method: 'POST', signal: controller.signal, redirect: 'error',
        headers: {
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': method,
          ...(name ? { 'MCP-Name': name } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
      const read = (rpc: JsonRpcResponse) => {
        if (rpc.jsonrpc !== '2.0' || rpc.id !== id) throw new Error('Mismatched MCP response.');
        if (rpc.error) throw new Error(rpc.error.message);
        return rpc.result;
      };
      if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
        for await (const event of parseSSE(response, controller.signal)) {
          if (!event.data) continue;
          const rpc = JSON.parse(event.data) as JsonRpcResponse;
          if (rpc.id === id && !rpc.method) return read(rpc);
        }
        throw new Error('MCP stream ended without a result.');
      }
      return read(await response.json() as JsonRpcResponse);
    } catch (error) {
      if (signal?.aborted) throw new CancelledError();
      if (controller.signal.aborted) throw new Error('MCP request timed out or stopped.');
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
      signal?.removeEventListener('abort', abort);
      this.shutdown.signal.removeEventListener('abort', abort);
    }
  }

  private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.modern) params = {
      ...(params as object), _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'orbit', version: '0.2.0' },
      },
    };
    if (this.config.transport === 'http' && !this.closed) return this.post(method, params, signal);
    if (!this.child?.stdin || this.closed) {
      return Promise.reject(
        new OrbitError(`MCP server "${this.id}" is not running.`, { kind: 'tool' }),
      );
    }
    if (signal?.aborted) return Promise.reject(new CancelledError());

    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };

    return new Promise((resolveRaw, rejectRaw) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        this.notify('notifications/cancelled', { requestId: id, reason: 'Cancelled by the user' });
        rejectRaw(new CancelledError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const resolve = (value: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        resolveRaw(value);
      };
      const reject = (error: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        rejectRaw(error);
      };

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new OrbitError(`MCP server "${this.id}" did not respond to ${method}.`, {
            kind: 'tool',
            detail: `Timed out after ${Math.round(this.config.timeoutMs / 1000)}s.`,
            retryable: true,
          }),
        );
      }, this.config.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify(payload)}\n`);
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.child?.stdin || this.closed) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private failAll(error: unknown): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/** Flatten MCP content blocks into text the model can read. */
export function renderMcpContent(content: McpContentBlock[]): string {
  return content
    .map((block) => {
      if (block.type === 'text' && block.text) return block.text;
      if (block.type === 'resource') {
        return block.resource?.text ?? `[resource: ${block.resource?.uri ?? 'unknown'}]`;
      }
      if (block.type === 'image') return `[image returned by the server: ${block.mimeType ?? 'unknown type'}]`;
      return `[${block.type} content]`;
    })
    .filter(Boolean)
    .join('\n');
}
