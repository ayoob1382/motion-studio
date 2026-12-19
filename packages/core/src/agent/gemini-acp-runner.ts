import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { AcpConnection, type AcpNotification, type AcpRequest } from './acp-connection.ts';
import type { AgentRun, AgentRunner, AgentTurnRequest } from './runner.ts';
import type { AgentEvent } from '@motion-studio/shared';

type AcpPromptResult = { stopReason?: string };
type AcpSessionResult = { sessionId?: string };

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
 * Safety boundary: this first implementation advertises no filesystem or terminal
 * client capabilities, starts sessions without MCP servers, and rejects every
 * permission request. It is intentionally not wired into the platform default:
 * Motion Studio's policy/approval broker and job-scoped MCP allowlist still need
 * a protocol-level mapping before this runner can safely execute real jobs.
 */
export class GeminiAcpRunner implements AgentRunner {
  constructor(
    private readonly command: string[] = ['gemini'],
    private readonly opts: { killGraceMs?: number; requestTimeoutMs?: number; spawn?: typeof spawn } = {},
  ) {}

  start(req: AgentTurnRequest, onEvent: (event: AgentEvent) => void): AgentRun {
    const [bin, ...prefix] = this.command;
    if (!bin) throw new Error('Gemini ACP command is empty');
    const unsupported = [
      req.mcpConfigPath ? 'MCP configuration' : null,
      req.permissionPromptTool ? 'permission prompt tool' : null,
      req.settings ? 'sandbox/settings policy' : null,
      req.settingSources?.length ? 'setting sources' : null,
      req.allowedTools?.length ? 'allowed tool rules' : null,
      req.disallowedTools?.length ? 'denied tool rules' : null,
      req.forkSession ? 'session forking' : null,
    ].filter((value): value is string => value !== null);
    if (unsupported.length) {
      return {
        done: Promise.resolve({ status: 'failed', error: `Gemini ACP adapter refuses this run because it cannot yet enforce: ${unsupported.join(', ')}.`, startFailed: true }),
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
      // No tool can be authorized until the Motion Studio approval broker is mapped.
      if (request.method === 'session/request_permission') return { outcome: 'cancelled' };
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
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }, timeout);
        if (cancelled) return;
        const session = isValidSessionId(req.resumeSessionId)
          ? await connection.request<AcpSessionResult>('session/load', { sessionId: req.resumeSessionId, cwd: req.cwd, mcpServers: [] }, timeout)
          : await connection.request<AcpSessionResult>('session/new', { cwd: req.cwd, mcpServers: [], ...(req.addDirs?.length ? { additionalDirectories: req.addDirs } : {}) }, timeout);
        const resolvedSessionId = session.sessionId ?? req.resumeSessionId;
        if (typeof resolvedSessionId !== 'string' || !resolvedSessionId) throw new Error('Gemini ACP returned no session ID');
        sessionId = resolvedSessionId;
        emit({ kind: 'session', sessionId, ...(req.model ? { model: req.model } : {}) });
        if (cancelled) return;
        promptResult = await connection.request<AcpPromptResult>('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: req.prompt }],
        }, timeout);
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
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\\r\\n\\0]/.test(value);
}
