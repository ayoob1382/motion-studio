import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { process.exitCode = 2; return; }
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-gemini', version: '1' }, agentCapabilities: { loadSession: true } } });
  } else if (message.method === 'session/new') {
    const servers = message.params?.mcpServers ?? [];
    const studio = servers.find((server) => server.name === 'studio');
    const hasTokenFile = studio?.env?.some((item) => item.name === 'MOTION_STUDIO_BRIDGE_TOKEN_FILE' && item.value === 'private-token-file') ?? false;
    const hasJobAllowlist = studio?.env?.some((item) => item.name === 'MOTION_STUDIO_TOOLS' && item.value === 'read_file') ?? false;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `MCP:${studio?.name ?? 'none'}:${hasTokenFile}:${hasJobAllowlist}` } } } });
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fake-session-1' } });
  } else if (message.method === 'session/load') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
  } else if (message.method === 'session/prompt') {
    if (message.params?.prompt?.[0]?.text === 'permission-check') {
      send({ jsonrpc: '2.0', id: 'fake-permission-1', method: 'session/request_permission', params: {
        sessionId: 'fake-session-1', toolCall: { toolCallId: 'tool-1', title: 'run_shell_command', kind: 'execute', rawInput: { command: 'echo unsafe' } },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      } });
    } else if (message.params?.prompt?.[0]?.text === 'slow-prompt') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Slow prompt completed' } } } });
        send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      }, 700);
      return;
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from fake ACP' } } } });
    }
    send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
  } else if (message.id === 'fake-permission-1') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `PERMISSION:${message.result?.outcome?.outcome ?? 'missing'}` } } } });
  } else if (message.method === 'session/cancel') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
  }
});
