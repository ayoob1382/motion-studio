import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export interface AcpRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: unknown;
}
export interface AcpNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}
export interface AcpResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout };

/**
 * Minimal newline-delimited JSON-RPC transport for an ACP stdio agent.
 *
 * This class deliberately knows nothing about permissions, filesystem access,
 * Motion Studio policy, or tool allowlists. Those must be enforced by the
 * production runner before an ACP backend can be enabled.
 */
export class AcpConnection {
  private readonly lines: ReadlineInterface;
  private readonly pending = new Map<string | number, Pending>();
  private nextId = 1;
  private closed = false;
  private readonly onRequest: (request: AcpRequest) => Promise<unknown> | unknown;
  private readonly onNotification: (notification: AcpNotification) => void;

  constructor(
    input: Readable,
    private readonly output: Writable,
    handlers: {
      onRequest?: (request: AcpRequest) => Promise<unknown> | unknown;
      onNotification?: (notification: AcpNotification) => void;
      onProtocolError?: (error: Error, line?: string) => void;
    } = {},
  ) {
    this.onRequest = handlers.onRequest ?? (() => { throw new Error('Unsupported ACP client request'); });
    this.onNotification = handlers.onNotification ?? (() => {});
    this.onProtocolError = handlers.onProtocolError ?? (() => {});
    // Register stream error handlers before readline: readline may emit its
    // close event while handling an input error, and that must not replace the
    // more useful underlying stream failure with the generic close reason.
    input.on('error', (error) => this.close(new Error(`ACP stdout failed: ${error.message}`)));
    output.on('error', (error) => this.close(new Error(`ACP stdin failed: ${error.message}`)));
    this.lines = createInterface({ input, crlfDelay: Infinity });
    // readline forwards input-stream failures through its own error event too.
    // Handle that event explicitly so it cannot become an uncaught exception.
    this.lines.on('error', (error) => this.close(new Error(`ACP stdout failed: ${error.message}`)));
    this.lines.on('line', (line) => this.receive(line));
    this.lines.on('close', () => this.close(new Error('ACP stdout closed')));
  }

  private readonly onProtocolError: (error: Error, line?: string) => void;

  /** A diagnostic callback must never be able to crash the runner's event loop. */
  private reportProtocolError(error: Error, line?: string): void {
    try { this.onProtocolError(error, line); } catch { /* diagnostics are isolated from the transport */ }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('ACP connection is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: string | number, code: number, message: string, data?: unknown): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  close(reason = new Error('ACP connection closed')): void {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(reason);
      this.pending.delete(id);
    }
  }

  private write(message: object): void {
    if (this.closed || !this.output.writable || this.output.destroyed) {
      throw new Error('ACP stdin is closed');
    }
    this.output.write(JSON.stringify(message) + '\n');
  }

  private receive(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.reportProtocolError(new Error('Invalid JSON from ACP agent'), line);
      return;
    }
    if (message.jsonrpc !== '2.0') {
      this.reportProtocolError(new Error('Unsupported JSON-RPC version from ACP agent'), line);
      return;
    }
    if (message.method !== undefined && (typeof message.method !== 'string' || !message.method)) {
      this.reportProtocolError(new Error('Invalid ACP method'), line);
      return;
    }
    if (typeof message.method === 'string') {
      if (message.id !== undefined && (typeof message.id === 'string' || typeof message.id === 'number')) {
        const request = message as unknown as AcpRequest;
        void Promise.resolve().then(() => this.onRequest(request)).then(
          (result) => {
            if (this.closed) return;
            try { this.respond(request.id, result); }
            catch (error) { this.close(error instanceof Error ? error : new Error(String(error))); }
          },
          (error) => {
            if (this.closed) return;
            try { this.respondError(request.id, -32000, error instanceof Error ? error.message : String(error)); }
            catch (writeError) { this.close(writeError instanceof Error ? writeError : new Error(String(writeError))); }
          },
        );
      } else {
        try { this.onNotification(message as unknown as AcpNotification); }
      catch (error) { this.reportProtocolError(error instanceof Error ? error : new Error(String(error)), line); }
      }
      return;
    }
    if (typeof message.id === 'string' || typeof message.id === 'number') {
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error && typeof message.error === 'object') {
        const detail = message.error as { message?: unknown; code?: unknown };
        item.reject(new Error(typeof detail.message === 'string' ? detail.message : 'ACP request failed'));
      } else {
        item.resolve(message.result);
      }
      return;
    }
    this.reportProtocolError(new Error('Unrecognized JSON-RPC message from ACP agent'), line);
  }
}
