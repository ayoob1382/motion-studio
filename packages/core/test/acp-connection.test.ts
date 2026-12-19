import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpConnection } from '../src/agent/acp-connection.ts';

describe('AcpConnection', () => {
  let clientInput: PassThrough;
  let agentOutput: PassThrough;
  let agentInput: PassThrough;
  let clientOutput: PassThrough;
  let connection: AcpConnection;

  function setup(handlers: ConstructorParameters<typeof AcpConnection>[2] = {}) {
    clientInput = new PassThrough();
    agentOutput = new PassThrough();
    agentInput = new PassThrough();
    clientOutput = new PassThrough();
    // Client writes to agentInput; agentOutput is what the client reads.
    connection = new AcpConnection(agentOutput, clientInput, handlers);
    const lines = createInterface({ input: clientOutput, crlfDelay: Infinity });
    return { lines, sendFromAgent: (message: unknown) => agentOutput.write(JSON.stringify(message) + '\\n') };
  }

  afterEach(() => {
    connection?.close();
    clientInput?.destroy();
    agentOutput?.destroy();
    agentInput?.destroy();
    clientOutput?.destroy();
  });

  it('correlates JSON-RPC responses with requests', async () => {
    const { sendFromAgent } = setup();
    const response = connection.request<{ sessionId: string }>('session/new', { cwd: '/tmp' });
    // The transport writes to clientInput, so mirror its outgoing frame to the test's response stream.
    const request = await new Promise<Record<string, unknown>>((resolve) => {
      const reader = createInterface({ input: clientInput, crlfDelay: Infinity });
      reader.once('line', (line) => { reader.close(); resolve(JSON.parse(line)); });
    });
    sendFromAgent({ jsonrpc: '2.0', id: request.id, result: { sessionId: 's-1' } });
    await expect(response).resolves.toEqual({ sessionId: 's-1' });
  });

  it('answers inbound ACP requests using the request handler', async () => {
    const handler = vi.fn(async () => ({ outcome: 'accepted' }));
    setup({ onRequest: handler });
    const output = new Promise<Record<string, unknown>>((resolve) => {
      const reader = createInterface({ input: clientInput, crlfDelay: Infinity });
      reader.once('line', (line) => { reader.close(); resolve(JSON.parse(line)); });
    });
    agentOutput.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: {} }) + '\\n');
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: 9, method: 'session/request_permission' }));
    await expect(output).resolves.toEqual({ jsonrpc: '2.0', id: 9, result: { outcome: 'accepted' } });
  });

  it('dispatches notifications without treating them as requests', () => {
    const onNotification = vi.fn();
    setup({ onNotification });
    agentOutput.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } }) + '\\n');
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
    agentOutput.write('not-json\\n');
    expect(onProtocolError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Invalid JSON from ACP agent' }), 'not-json');
  });
});
