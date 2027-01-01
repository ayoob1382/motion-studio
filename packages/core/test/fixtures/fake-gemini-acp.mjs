let sessionCwd;
let pendingPromptId;

import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { process.exitCode = 2; return; }
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-gemini', version: '1' }, agentCapabilities: { loadSession: true } } });
  } else if (message.method === 'session/new') {
    sessionCwd = message.params?.cwd;
    const servers = message.params?.mcpServers ?? [];
    const studio = servers.find((server) => server.name === 'studio');
    const hasTokenFile = studio?.env?.some((item) => item.name === 'MOTION_STUDIO_BRIDGE_TOKEN_FILE' && item.value === 'private-token-file') ?? false;
    const hasJobAllowlist = studio?.env?.some((item) => item.name === 'MOTION_STUDIO_TOOLS' && item.value === 'report_progress') ?? false;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params?.sessionId ?? 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `MCP:${studio?.name ?? 'none'}:${hasTokenFile}:${hasJobAllowlist}` } } } });
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params?.sessionId ?? 'fake-session-1' } });
  } else if (message.method === 'session/load') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params?.sessionId } });
  } else if (message.method === 'session/prompt') {
    if (message.params?.prompt?.[0]?.text?.startsWith('filesystem-write-denied-check:')) {
      pendingPromptId = message.id;
      const deniedPath = message.params.prompt[0].text.slice('filesystem-write-denied-check:'.length);
      send({ jsonrpc: '2.0', id: 'fake-fs-write-1', method: 'fs/write_text_file', params: {
        sessionId: message.params?.sessionId ?? 'fake-session-1', path: deniedPath, content: 'must not be written',
      } });
      return;
    }
    if (message.params?.prompt?.[0]?.text === 'filesystem-check' || message.params?.prompt?.[0]?.text?.startsWith('filesystem-denied-check:')) {
      pendingPromptId = message.id;
      const deniedPath = message.params?.prompt?.[0]?.text?.startsWith('filesystem-denied-check:')
        ? message.params.prompt[0].text.slice('filesystem-denied-check:'.length)
        : `${sessionCwd}/input.txt`;
      send({ jsonrpc: '2.0', id: 'fake-fs-read-1', method: 'fs/read_text_file', params: {
        sessionId: message.params?.sessionId ?? 'fake-session-1', path: deniedPath,
      } });
      return;
    }
    if (message.params?.prompt?.[0]?.text === 'permission-check' || message.params?.prompt?.[0]?.text === 'mcp-permission-check' || message.params?.prompt?.[0]?.text === 'mcp-permission-missing-meta' || message.params?.prompt?.[0]?.text === 'mcp-permission-unlisted' || message.params?.prompt?.[0]?.text === 'mcp-permission-other-server' || message.params?.prompt?.[0]?.text === 'mcp-permission-foreign-session') {
      const mode = message.params.prompt[0].text;
      const toolCall = { toolCallId: 'tool-1', title: mode === 'permission-check' ? 'run_shell_command' : 'MCP tool (studio)', kind: mode === 'permission-check' ? 'execute' : 'other', rawInput: mode === 'permission-check' ? { command: 'echo unsafe' } : { path: 'example.txt' } };
      if (mode === 'mcp-permission-check') toolCall._meta = { 'gemini-cli': { mcp: { server_name: 'studio', tool_name: 'report_progress' } } };
      if (mode === 'mcp-permission-missing-meta') toolCall._meta = { 'gemini-cli': { mcp: { server_name: 'studio' } } };
      if (mode === 'mcp-permission-unlisted') toolCall._meta = { 'gemini-cli': { mcp: { server_name: 'studio', tool_name: 'delete_project' } } };
      if (mode === 'mcp-permission-other-server') toolCall._meta = { 'gemini-cli': { mcp: { server_name: 'other', tool_name: 'report_progress' } } };
      send({ jsonrpc: '2.0', id: 'fake-permission-1', method: 'session/request_permission', params: {
        sessionId: mode === 'mcp-permission-foreign-session' ? 'foreign-session' : (message.params?.sessionId ?? 'fake-session-1'), toolCall,
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      } });
      setTimeout(() => send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }), 50);
      return;
    } else if (message.params?.prompt?.[0]?.text === 'slow-prompt') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params?.sessionId ?? 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Slow prompt completed' } } } });
        send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      }, 700);
      return;
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params?.sessionId ?? 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from fake ACP' } } } });
    }
    send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
  } else if (message.id === 'fake-fs-read-1') {
    if (message.error) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FS_READ_ERROR:${message.error.message}` } } } });
      send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FS_READ:${message.result?.content}` } } } });
      send({ jsonrpc: '2.0', id: 'fake-fs-write-1', method: 'fs/write_text_file', params: {
        sessionId: 'fake-session-1', path: `${sessionCwd}/output.txt`, content: 'written through ACP proxy',
      } });
    }
  } else if (message.id === 'fake-fs-write-1') {
    if (!message.error) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FS_WRITE:ok' } } } });
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FS_WRITE_ERROR:${message.error.message}` } } } });
    }
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
  } else if (message.id === 'fake-permission-1') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params?.sessionId ?? 'fake-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `PERMISSION:${message.result?.outcome?.outcome ?? 'missing'}` } } } });
  } else if (message.method === 'session/cancel') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
  }
});
