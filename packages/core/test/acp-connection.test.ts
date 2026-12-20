import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpConnection } from '../src/agent/acp-connection.ts';

describe('AcpConnection', () => {
  let clientInput!: PassThrough;
  let agentOutput!: PassThrough;
  let connection!: AcpConnection;

  function setup(handlers: ConstructorParameters<typeof AcpConnection>[2] = {}) {
    clientInput = new PassThrough();
    agentOutput = new PassThrough();
    // Client writes to clientInput; agentOutput carries agent-to-client frames.
    connection = new AcpConnection(agentOutput, clientInput, handlers);
    return { sendFromAgent: (message: unknown) => agentOutput.write(JSON.stringify(message) + '\n') };
  }

  afterEach(() => {
    connection?.close();
    clientInput?.destroy();
    agentOutput?.destroy();
  });

  it('correlates JSON-RPC responses with requests', async () => {
    const { sendFromAgent } = setup();
    const response = connection.request<{ sessionId: string }>('session/new', { cwd: '/tmp' });
    // The transport writes to clientInput, so mirror its outgoing frame to the test's response stream.
    const request = await new Promise<Record<string, unknown>>((resolve) => {
      let buffer = ''; clientInput.on('data', (chunk) => { buffer += chunk.toString(); const line = buffer.split('\n')[0]; if (line) resolve(JSON.parse(line)); });
    });
    sendFromAgent({ jsonrpc: '2.0', id: request.id, result: { sessionId: 's-1' } });
    await expect(response).resolves.toEqual({ sessionId: 's-1' });
  });

  it('answers inbound ACP requests using the request handler', async () => {
    const handler = vi.fn(async () => ({ outcome: 'accepted' }));
    setup({ onRequest: handler });
    const output = new Promise<Record<string, unknown>>((resolve) => {
      let buffer = ''; clientInput.on('data', (chunk) => { buffer += chunk.toString(); const line = buffer.split('\n')[0]; if (line) resolve(JSON.parse(line)); });
    });
    agentOutput.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: {} }) + '\n');
    await expect(output).resolves.toEqual({ jsonrpc: '2.0', id: 9, result: { outcome: 'accepted' } });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: 9, method: 'session/request_permission' }));
  });

  it('dispatches notifications without treating them as requests', () => {
    const onNotification = vi.fn();
    setup({ onNotification });
    agentOutput.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } }) + '\n');
    expect(onNotification).toHaveBeenCalledWith(expect.objectContaining({ method: 'session/update' }));
  });

  it('rejects pending requests when the connection closes', async () => {
    setup();
    const response = connection.request('initialize', {}, 10_000);
    connection.close(new Error('child exited'));
    await expect(response).rejects.toThrow('child exited');
  });

  it('reports malformed agent output and ignores it', () => {
    const onProtocolError = vi.fn();
    setup({ onProtocolError });
    agentOutput.write('not-json\n');
    expect(onProtocolError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Invalid JSON from ACP agent' }), 'not-json');
  });

  it('contains notification-handler exceptions and reports them as protocol errors', async () => {
    const onProtocolError = vi.fn();
    const { sendFromAgent } = setup({
      onNotification: () => { throw new Error('consumer failed'); },
      onProtocolError,
    });
    agentOutput.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update' }) + '\n');
    expect(onProtocolError).toHaveBeenCalledWith(expect.objectContaining({ message: 'consumer failed' }), expect.any(String));
    const outgoing = new Promise<Record<string, unknown>>((resolve) => {
      clientInput.once('data', (chunk) => resolve(JSON.parse(chunk.toString().trim())));
    });
    const response = connection.request('still-open');
    const request = await outgoing;
    sendFromAgent({ jsonrpc: '2.0', id: request.id, result: 'ok' });
    await expect(response).resolves.toBe('ok');
  });

  it('returns a JSON-RPC error when an inbound request handler rejects', async () => {
    setup({ onRequest: async () => { throw new Error('permission handler failed'); } });
    const output = new Promise<Record<string, unknown>>((resolve) => {
      clientInput.once('data', (chunk) => resolve(JSON.parse(chunk.toString().trim())));
    });
    agentOutput.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/request_permission' }) + '\n');
    await expect(output).resolves.toMatchObject({
      jsonrpc: '2.0', id: 11,
      error: { code: -32000, message: 'permission handler failed' },
    });
  });

  it('rejects pending requests when either stdio stream errors', async () => {
    setup();
    const stdoutPending = connection.request('initialize', {}, 10_000);
    const stdoutRejection = expect(stdoutPending).rejects.toThrow('ACP stdout failed: read failed');
    agentOutput.emit('error', new Error('read failed'));
    await stdoutRejection;

    connection.close();
    setup();
    const stdinPending = connection.request('initialize', {}, 10_000);
    const stdinRejection = expect(stdinPending).rejects.toThrow('ACP stdin failed: write failed');
    clientInput.emit('error', new Error('write failed'));
    await stdinRejection;
  });
});
