#!/usr/bin/env node
/**
 * Motion Studio Gemini ACP transport probe.
 *
 * This is deliberately a protocol spike, not a production AgentRunner. It checks
 * that the installed Gemini CLI can initialize ACP, create or resume a session, and
 * receive the same private stdio MCP server configuration used by Motion Studio.
 *
 * Usage:
 *   node scripts/spike/gemini-acp-probe.mjs --prompt "Reply with a short greeting"
 *   MOTION_STUDIO_MCP_CONFIG=/private/run.mcp.json node scripts/spike/gemini-acp-probe.mjs
 *
 * MOTION_STUDIO_GEMINI_COMMAND may override the executable as a JSON argv array.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const fail = (message) => { console.error(`[gemini-acp] ${message}`); process.exitCode = 1; };
const parseCommand = () => {
  const raw = process.env.MOTION_STUDIO_GEMINI_COMMAND;
  if (!raw) return ['gemini'];
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error('MOTION_STUDIO_GEMINI_COMMAND must be a JSON string array'); }
  if (!Array.isArray(value) || !value.length || !value.every((x) => typeof x === 'string' && x.length)) {
    throw new Error('MOTION_STUDIO_GEMINI_COMMAND must be a non-empty JSON string array');
  }
  return value;
};
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const prompt = arg('--prompt', 'Reply with a short greeting and do not modify any files.');
const resumeSessionId = arg('--resume-session', null);
const cwd = process.cwd();
const timeoutMs = Number(process.env.MOTION_STUDIO_ACP_TIMEOUT_MS) || 120_000;

function mcpServersFromConfig(config) {
  const source = config?.mcpServers ?? {};
  return Object.entries(source).map(([name, value]) => {
    if (!value || value.type !== 'stdio' || typeof value.command !== 'string' || !Array.isArray(value.args)) {
      throw new Error(`Unsupported MCP server config for "${name}": expected stdio command and args`);
    }
    const env = Object.entries(value.env ?? {}).map(([key, val]) => ({ name: key, value: String(val) }));
    return { name, command: value.command, args: value.args, env };
  });
}

async function main() {
  const [bin, ...prefix] = parseCommand();
  const mcpConfigPath = process.env.MOTION_STUDIO_MCP_CONFIG;
  const mcpServers = mcpConfigPath
    ? mcpServersFromConfig(JSON.parse(await readFile(mcpConfigPath, 'utf8')))
    : [];
  const child = spawn(bin, [...prefix, '--acp'], { cwd, stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
  const input = child.stdin;
  const lines = createInterface({ input: child.stdout });
  let nextId = 1;
  const pending = new Map();
  let activeSessionId;
  let completed = false;
  let timer;

  const send = (message) => {
    if (!input.writable || input.destroyed) throw new Error('Gemini ACP stdin is closed');
    input.write(JSON.stringify(message) + '\n');
  };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, method });
    send({ jsonrpc: '2.0', id, method, params });
  });
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const reject = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const finish = (error) => {
    if (completed) return;
    completed = true;
    clearTimeout(timer);
    for (const p of pending.values()) p.reject(error ?? new Error('ACP connection closed'));
    pending.clear();
    try { child.kill('SIGTERM'); } catch {}
  };

  lines.on('line', async (line) => {
    let message;
    try { message = JSON.parse(line); } catch {
      console.error('[gemini-acp] ignored non-JSON stdout line');
      return;
    }
    if (message.id !== undefined && message.method) {
      // This probe intentionally denies permissions and does not provide filesystem proxy access.
      if (message.method === 'session/request_permission') {
        const options = message.params?.options ?? [];
        const denied = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.name?.toLowerCase().includes('reject'));
        if (denied) reply(message.id, { outcome: { outcome: 'selected', optionId: denied.optionId } });
        else reply(message.id, { outcome: { outcome: 'cancelled' } });
      } else {
        reject(message.id, -32601, `Probe does not implement ${message.method}`);
      }
      return;
    }
    if (message.id !== undefined) {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.error) item.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      else item.resolve(message.result);
      return;
    }
    if (message.method === 'session/update') {
      const update = message.params?.update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        process.stdout.write(update.content.text);
      } else if (update?.sessionUpdate === 'tool_call') {
        console.error(`\n[gemini-acp] tool: ${update.title ?? update.name ?? 'unknown'}`);
      } else if (update?.sessionUpdate === 'tool_call_update') {
        console.error(`[gemini-acp] tool status: ${update.status ?? 'updated'}`);
      }
    }
  });

  child.once('error', (error) => finish(error));
  child.once('exit', (code, signal) => {
    if (!completed) finish(new Error(`Gemini CLI exited before the probe completed (code=${code}, signal=${signal ?? 'none'})`));
  });

  timer = setTimeout(() => finish(new Error('ACP probe timed out')), timeoutMs);
  try {
    const initialized = await request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'motion-studio-acp-probe', version: '0.1.0' },
      clientCapabilities: {},
    });
    console.error(`[gemini-acp] initialized: protocol=${initialized.protocolVersion}`);
    const created = resumeSessionId
      ? await request('session/load', { cwd, sessionId: resumeSessionId, mcpServers })
      : await request('session/new', { cwd, mcpServers });
    activeSessionId = created.sessionId ?? resumeSessionId;
    console.error(`[gemini-acp] session ${resumeSessionId ? 'resumed' : 'created'}: ${activeSessionId}`);
    console.error(`[gemini-acp] MCP servers attached: ${mcpServers.map((x) => x.name).join(', ') || '(none)'}`);
    const result = await request('session/prompt', {
      sessionId: activeSessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
    console.error(`\n[gemini-acp] prompt stop reason: ${result.stopReason}`);
    if (result.stopReason !== 'end_turn') throw new Error(`Prompt did not finish normally: ${result.stopReason}`);
    finish();
  } catch (error) {
    finish(error);
    throw error;
  }
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
