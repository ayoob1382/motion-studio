import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { AcpConnection, type AcpNotification, type AcpRequest } from './acp-connection.ts';
import { AcpFilesystemProxy } from './acp-filesystem.ts';
import type { AgentRun, AgentRunner, AgentTurnRequest } from './runner.ts';
import type { AgentEvent } from '@motion-studio/shared';

type AcpPromptResult = { stopReason?: string };
type AcpSessionResult = { sessionId?: string };
type AcpMcpServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[]; tools: Set<string> };

function readJobMcpServers(path: string | undefined): AcpMcpServer[] {
  if (!path) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new Error('Cannot read the private Motion Studio MCP configuration: ' + (error instanceof Error ? error.message : String(error))); }
  if (!parsed || typeof parsed !== 'object' || !('mcpServers' in parsed) || !parsed.mcpServers || typeof parsed.mcpServers !== 'object') {
    throw new Error('Invalid Motion Studio MCP configuration: expected an mcpServers object');
  }
  const entries = Object.entries(parsed.mcpServers as Record<string, unknown>);
  if (entries.length > 1 || (entries.length === 1 && entries[0]?.[0] !== 'studio')) {
    throw new Error('Gemini ACP accepts only the launcher-scoped studio MCP server');
  }
  return entries.map(([name, value]) => {
    if (!value || typeof value !== 'object') throw new Error('Invalid MCP server configuration: ' + name);
    const server = value as { type?: unknown; command?: unknown; args?: unknown; env?: unknown };
    if (name !== 'studio' || server.type !== 'stdio' || typeof server.command !== 'string' || !isAbsolute(server.command) || !Array.isArray(server.args) || !server.args.every((x) => typeof x === 'string') || !server.env || typeof server.env !== 'object' || Array.isArray(server.env)) {
      throw new Error('Unsupported MCP server configuration: ' + name + '; only validated stdio servers are accepted');
    }
    const env = Object.entries(server.env as Record<string, unknown>).map(([key, val]) => {
      if (!key || typeof val !== 'string') throw new Error('Invalid environment entry in MCP server: ' + name);
      return { name: key, value: val };
    });
    const toolList = env.find((item) => item.name === 'MOTION_STUDIO_TOOLS')?.value;
    if (typeof toolList !== 'string') throw new Error('Launcher-generated studio MCP config is missing MOTION_STUDIO_TOOLS');
    const tools = toolList.split(',').map((item) => item.trim()).filter(Boolean);
    if (tools.some((tool) => !/^[a-z][a-z0-9_]{0,63}$/.test(tool)) || new Set(tools).size !== tools.length) {
      throw new Error('Launcher-generated studio MCP config contains an invalid tool allowlist');
    }
    // The MCP server always exposes approve for its own broker-mediated permission flow.
    tools.push('approve');
    return { name, command: server.command, args: server.args as string[], env, tools: new Set(tools) };
  });
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => {
    if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') return part.text;
    return '';
  }).filter(Boolean).join('\n');
  return '';
}

/**
 * Experimental Gemini CLI ACP runner.
 *
 * Safety boundary: this implementation advertises no native filesystem or terminal
 * capabilities. It attaches only the private, launcher-generated stdio MCP config;
 * the MCP server enforces the job-specific tool allowlist. Studio MCP permission
 * requests require structured metadata matching that allowlist; native filesystem
 * and terminal requests are rejected. Claude-specific sandbox settings and session
 * forking still fail closed, so this is not yet a production backend.
 */
export class GeminiAcpRunner implements AgentRunner {
  /** Gemini CLI uses its own Google sign-in; it must never acquire or rotate a Claude account lease. */
  readonly accountLease = 'none' as const;
  /** ACP adapter has no live-input/interrupt bridge yet; never expose Claude's live controls in its UI. */
  readonly liveControl = 'none' as const;
  constructor(
    private readonly command: string[] = ['gemini'],
    private readonly opts: { killGraceMs?: number; requestTimeoutMs?: number; turnTimeoutMs?: number; spawn?: typeof spawn } = {},
  ) {}

  start(req: AgentTurnRequest, onEvent: (event: AgentEvent) => void): AgentRun {
    const [bin, ...prefix] = this.command;
    if (!bin) throw new Error('Gemini ACP command is empty');
    const unsupported = [
      req.settings ? 'sandbox/settings policy' : null,
      req.executionIsolation ? 'provider-neutral execution isolation policy' : null,
      req.filesystemPolicy && !req.filesystemPolicy.allowNetwork ? 'network isolation policy' : null,
      req.allowedTools?.length ? 'allowed tool rules' : null,
      req.disallowedTools?.length ? 'denied tool rules' : null,
      req.addDirs?.length ? 'additional read directories' : null,
      req.settingSources?.length ? 'setting sources' : null,
      req.forkSession ? 'session forking' : null,
    ].filter((value): value is string => value !== null);
    if (unsupported.length) {
      return {
        done: Promise.resolve({ status: 'failed', error: `Gemini ACP adapter refuses this run because it cannot yet enforce: ${unsupported.join(', ')}.`, startFailed: true }),
        cancel: () => {},
      };
    }
    let mcpServers: AcpMcpServer[];
    try { mcpServers = readJobMcpServers(req.mcpConfigPath); }
    catch (error) {
      return {
        done: Promise.resolve({ status: 'failed', error: error instanceof Error ? error.message : String(error), startFailed: true }),
        cancel: () => {},
      };
    }
    let cwdIsDir = false;
    try { cwdIsDir = statSync(req.cwd).isDirectory(); } catch { /* returned as a start failure */ }
    if (!cwdIsDir) {
      return {
        done: Promise.resolve({ status: 'failed', error: `Project folder does not exist: ${req.cwd}`, startFailed: true }),
        cancel: () => {},
      };
    }

    const posix = process.platform !== 'win32';
    const env: NodeJS.ProcessEnv = { ...process.env, ...req.env };
    for (const key of req.unsetEnv ?? []) delete env[key];
    let child: ChildProcess;
    try {
      child = (this.opts.spawn ?? spawn)(bin, [...prefix, '--acp'], {
        cwd: req.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: posix, env,
      });
    } catch (error) {
      return {
        done: Promise.resolve({ status: 'failed', error: error instanceof Error ? error.message : String(error), startFailed: true }),
        cancel: () => {},
      };
    }

    let sessionId: string | undefined;
    let filesystem: AcpFilesystemProxy | undefined;
    let cancelled = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let connection: AcpConnection | undefined;
    let promptResult: AcpPromptResult | undefined;
    const stderr: string[] = [];
    const emit = (event: AgentEvent) => { try { onEvent(event); } catch { /* listeners cannot crash the child process */ } };
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (posix && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* already exited */ }
    };
    const finish = (result: { status: 'succeeded' | 'failed' | 'cancelled'; error?: string; startFailed?: boolean }) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      connection?.close();
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), this.opts.killGraceMs ?? 1500);
      killTimer.unref?.();
      doneResolve({ ...result, ...(sessionId ? { sessionId } : {}) });
    };

    let doneResolve!: (result: Awaited<AgentRun['done']>) => void;
    const done = new Promise<Awaited<AgentRun['done']>>((resolve) => { doneResolve = resolve; });

    const onNotification = (notification: AcpNotification) => {
      if (notification.method !== 'session/update' || !notification.params || typeof notification.params !== 'object') return;
      const params = notification.params as { sessionId?: string; update?: Record<string, unknown> };
      if (typeof params.sessionId === 'string') sessionId = params.sessionId;
      const update = params.update;
      if (!update || typeof update.sessionUpdate !== 'string') return;
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === 'text' && typeof content.text === 'string') emit({ kind: 'text', text: content.text });
          break;
        }
        case 'tool_call': {
          const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
          const name = typeof update.title === 'string' ? update.title : 'ACP tool';
          if (id) emit({ kind: 'tool_use', id, name, input: update.rawInput ?? {} });
          break;
        }
        case 'tool_call_update': {
          const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
          if (id) emit({ kind: 'tool_result', toolUseId: id, isError: update.status === 'failed', content: textContent(update.content) });
          break;
        }
        case 'current_mode_update':
        case 'available_commands_update':
        case 'config_option_update':
        case 'session_info_update':
          break;
        default:
          emit({ kind: 'parse_error', line: JSON.stringify(update) });
      }
    };

    const onRequest = async (request: AcpRequest) => {
      if (request.method === 'fs/read_text_file') {
        if (!filesystem) throw new Error('ACP filesystem reads are not enabled for this job');
        try {
          return await filesystem.read((request.params ?? {}) as { sessionId?: unknown; path?: unknown; line?: unknown; limit?: unknown });
        } catch {
          // ACP errors are model-visible; never return host paths or raw filesystem diagnostics.
          throw new Error('ACP filesystem read denied or unavailable');
        }
      }
      if (request.method === 'fs/write_text_file') {
        if (!filesystem) throw new Error('ACP filesystem writes are not enabled for this job');
        try {
          return await filesystem.write((request.params ?? {}) as { sessionId?: unknown; path?: unknown; content?: unknown });
        } catch {
          // ACP errors are model-visible; never return host paths or raw filesystem diagnostics.
          throw new Error('ACP filesystem write denied or unavailable');
        }
      }
      if (request.method === 'session/request_permission') {
        // ACP metadata is the only accepted identity source. Never infer a tool from its display title.
        // The studio MCP server independently enforces this same launcher-generated allowlist and routes
        // sensitive operations through Motion Studio's bridge/ApprovalBroker.
        const params = request.params && typeof request.params === 'object' ? request.params as Record<string, unknown> : {};
        if (params.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } };
        const call = params.toolCall && typeof params.toolCall === 'object' ? params.toolCall as Record<string, unknown> : {};
        const meta = call._meta && typeof call._meta === 'object' ? call._meta as Record<string, unknown> : {};
        const gemini = meta['gemini-cli'] && typeof meta['gemini-cli'] === 'object' ? meta['gemini-cli'] as Record<string, unknown> : {};
        const mcp = gemini.mcp && typeof gemini.mcp === 'object' ? gemini.mcp as Record<string, unknown> : {};
        const serverName = mcp.server_name;
        const toolName = mcp.tool_name;
        const studio = mcpServers.find((server) => server.name === 'studio');
        const options = Array.isArray(params.options) ? params.options as Array<Record<string, unknown>> : [];
        const allow = options.find((option) => option.kind === 'allow_once' && typeof option.optionId === 'string' && option.optionId.length > 0);
        if (serverName === 'studio' && typeof toolName === 'string' && studio?.tools.has(toolName) && allow) {
          return { outcome: { outcome: 'selected', optionId: allow.optionId } };
        }
        return { outcome: { outcome: 'cancelled' } };
      }
      throw new Error(`Unsupported ACP client request: ${request.method}`);
    };

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const line = String(chunk);
      stderr.push(line);
      if (stderr.length > 20) stderr.shift();
      emit({ kind: 'stderr', text: line });
    });
    child.on('error', (error) => finish({ status: 'failed', error: error.message, startFailed: true }));
    child.on('exit', (code, signal) => {
      if (settled) return;
      const detail = stderr.join('').trim();
      finish(cancelled
        ? { status: 'cancelled' }
        : { status: 'failed', error: detail || `Gemini ACP exited before completing the turn (code=${code}, signal=${signal ?? 'none'}).` });
    });

    void (async () => {
      try {
        if (!child.stdin || !child.stdout) throw new Error('Gemini ACP did not expose stdin/stdout');
        connection = new AcpConnection(child.stdout, child.stdin, {
          onRequest,
          onNotification,
          onProtocolError: (error, line) => emit({ kind: 'parse_error', line: line ?? error.message }),
        });
        const timeout = this.opts.requestTimeoutMs ?? 30_000;
        await connection.request('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'motion-studio', version: '0.0.0' },
          clientCapabilities: { fs: { readTextFile: Boolean(req.filesystemPolicy?.readRoots.length), writeTextFile: Boolean(req.filesystemPolicy?.writeRoots.length) }, terminal: false },
        }, timeout);
        if (cancelled) return;
        const session = isValidSessionId(req.resumeSessionId)
          ? await connection.request<AcpSessionResult>('session/load', { sessionId: req.resumeSessionId, cwd: req.cwd, mcpServers }, timeout)
          : await connection.request<AcpSessionResult>('session/new', { cwd: req.cwd, mcpServers, ...(req.addDirs?.length ? { additionalDirectories: req.addDirs } : {}) }, timeout);
        const resolvedSessionId = session.sessionId ?? req.resumeSessionId;
        if (typeof resolvedSessionId !== 'string' || !resolvedSessionId) throw new Error('Gemini ACP returned no session ID');
        sessionId = resolvedSessionId;
        if (req.filesystemPolicy) filesystem = new AcpFilesystemProxy(req.filesystemPolicy, sessionId);
        emit({ kind: 'session', sessionId, ...(req.model ? { model: req.model } : {}) });
        if (cancelled) return;
        // A full agent turn can legitimately run much longer than ACP setup calls (rendering, tool chains, etc.).
        // Keep handshake/session requests bounded by requestTimeoutMs, but give the prompt its own turn budget.
        promptResult = await connection.request<AcpPromptResult>('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: req.prompt }],
        }, this.opts.turnTimeoutMs ?? 15 * 60_000);
        if (cancelled) return;
        const reason = promptResult.stopReason;
        if (reason === 'end_turn' || reason === 'max_tokens' || reason === 'max_turn_requests') {
          emit({ kind: 'result', ok: true, sessionId });
          finish({ status: 'succeeded' });
        } else if (reason === 'cancelled') {
          emit({ kind: 'result', ok: false, sessionId });
          finish({ status: 'cancelled' });
        } else {
          const error = reason === 'refusal' ? 'Gemini refused the request.' : `Gemini ACP returned an unsupported stop reason: ${String(reason)}`;
          emit({ kind: 'result', ok: false, sessionId, error });
          finish({ status: 'failed', error });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!settled) {
          emit({ kind: 'result', ok: false, ...(sessionId ? { sessionId } : {}), error: message });
          finish({ status: 'failed', error: message, startFailed: !sessionId });
        }
      }
    })();

    return {
      done,
      cancel: () => {
        if (settled) return;
        cancelled = true;
        if (connection && sessionId) {
          void connection.request('session/cancel', { sessionId }, 3000).catch(() => {});
        }
        kill('SIGTERM');
        killTimer = setTimeout(() => kill('SIGKILL'), this.opts.killGraceMs ?? 1500);
        killTimer.unref?.();
        finish({ status: 'cancelled' });
      },
      killGroup: () => kill('SIGKILL'),
    };
  }
}

function isValidSessionId(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\r\n\0]/.test(value);
}
